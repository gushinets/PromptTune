"""Durable purchased operations. Lock order: coherence -> bucket -> operation.

Expiry is a database publication fence, not a claim that the provider stopped.
Only pending, unexpired operations can save results or consume a unit.
"""

import asyncio
import hashlib
import json
import uuid
from datetime import timedelta

import anyio
from fastapi import HTTPException
from sqlalchemy import func, select, tuple_
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.schemas import ImproveRequest, ImproveResponse, RateLimitInfo
from app.api.validation import validate_improve_text_length
from app.config import settings
from app.db.models import PaidAllowance, PaidImprovement
from app.goals import normalize_goal_selection
from app.services import allowance_exhaustions
from app.services.errors import PaidOperationTerminalError, UpstreamBadResponseError
from app.services.llm import improve_text
from app.services.portal_access import PortalAccessService, check_authority_deadlines
from app.services.portal_auth import PortalIdentity, _invalid_session

# The lease bounds publication, including all internal provider retries.
OPERATION_LEASE = timedelta(minutes=15)


def _digest(value: object) -> str:
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, ensure_ascii=False).encode()
    ).hexdigest()


def _owner(model, identity):
    return [getattr(model, key) == value for key, value in identity.as_dict().items()]


def request_fingerprint(req: ImproveRequest) -> str:
    value = req.model_dump(exclude={"installation_id", "client_ts"})
    value["audience_mode"], value["goal"] = normalize_goal_selection(req.audience_mode, req.goal)
    return _digest(value)


class PaidImprovementService:
    def __init__(self, db: AsyncSession):
        self.db = db

    @staticmethod
    def _limits(quantity, consumed, reserved):
        remaining = max(0, quantity - consumed - reserved)
        return RateLimitInfo(
            quota_source="paid",
            remaining=remaining,
            total=quantity,
            pending_improvements=reserved,
            exhausted=consumed >= quantity,
            bonus_claimed=True,
            per_minute_remaining=remaining,
            per_minute_total=quantity,
            per_day_remaining=remaining,
            per_day_total=quantity,
        )

    async def balance(self, identity):
        authority = await PortalAccessService(self.db).admit(identity, identity.policy_revision)
        try:
            await PortalAccessService(self.db).lock_admission(authority)
            bucket_id = _digest([identity.as_dict(), authority.allowance_id])
            bucket = (
                await self.db.execute(
                    select(PaidAllowance)
                    .where(PaidAllowance.id == bucket_id)
                    .with_for_update()
                    .execution_options(populate_existing=True)
                )
            ).scalar_one_or_none()
            if bucket:
                bucket.quantity = authority.quantity
                await self._recover(bucket, await self._now())
            info = self._limits(
                authority.quantity,
                bucket.consumed if bucket else 0,
                bucket.reserved if bucket else 0,
            )
            check_authority_deadlines(authority, await self._now())
            await self.db.commit()
            return info
        except BaseException:
            await self.db.rollback()
            raise

    async def _key(self, identity, key):
        return (
            await self.db.execute(
                select(PaidImprovement).where(
                    *_owner(PaidImprovement, identity), PaidImprovement.idempotency_key == key
                )
            )
        ).scalar_one_or_none()

    async def status_by_key(self, identity: PortalIdentity, key: str) -> str:
        operation = await self._key(identity, key)
        if operation is None:
            raise HTTPException(404, "Paid improvement not found")
        if operation.status == "pending":
            operation = await self.get(identity, operation.id)
        return operation.status

    @staticmethod
    def _replay(operation, fingerprint):
        if operation.fingerprint != fingerprint:
            raise HTTPException(409, "Idempotency key already has different input")
        return operation, False

    async def start(self, identity: PortalIdentity, key: str, req: ImproveRequest):
        fingerprint = request_fingerprint(req)
        existing = await self._key(identity, key)
        if existing is not None:
            self._replay(existing, fingerprint)
            return await self.get(identity, existing.id), False
        await self.db.rollback()
        try:
            validate_improve_text_length(req.text)
            if not req.text.strip():
                raise HTTPException(422, "Prompt text is required")
            # PostgreSQL JSONB cannot represent U+0000 in any string field.
            # Validate after lookup so accepted work remains recoverable even
            # when non-fingerprinted client metadata has subsequently changed.
            if any(
                isinstance(value, str) and "\x00" in value for value in req.model_dump().values()
            ):
                raise HTTPException(422, "Request fields must not contain U+0000")
        except HTTPException as error:
            return await self._retire_refused_key(
                identity, key, req, error.status_code, error.detail
            )
        try:
            authority = await PortalAccessService(self.db).admit(identity, identity.policy_revision)
        except HTTPException as error:
            if isinstance(error.detail, dict) and error.detail.get("code") in (
                "paid_access_denied",
                "paid_access_disabled",
            ):
                return await self._retire_refused_key(
                    identity, key, req, error.status_code, error.detail["message"]
                )
            raise
        try:
            access = PortalAccessService(self.db)
            await access.lock_admission(authority)
            # Another process may have committed the same key during snapshot I/O.
            existing = await self._key(identity, key)
            if existing is not None:
                self._replay(existing, fingerprint)
                await self.db.commit()
                return await self.get(identity, existing.id), False
            bucket_id = _digest([identity.as_dict(), authority.allowance_id])
            await self.db.execute(
                insert(PaidAllowance)
                .values(
                    id=bucket_id,
                    **identity.as_dict(),
                    allowance_id=authority.allowance_id,
                    product_id=authority.product_id,
                    metric_key=authority.metric_key,
                    unit=authority.unit,
                    quantity=authority.quantity,
                    consumed=0,
                    reserved=0,
                )
                .on_conflict_do_nothing(index_elements=[PaidAllowance.id])
            )
            bucket = await self._bucket(bucket_id)
            if (bucket.product_id, bucket.metric_key, bucket.unit) != (
                authority.product_id,
                authority.metric_key,
                authority.unit,
            ):
                raise HTTPException(503, "Purchased allowance terms conflict")
            bucket.quantity = authority.quantity
            now = await self._now()
            await self._recover(bucket, now)
            if bucket.consumed + bucket.reserved >= authority.quantity:
                await self.db.commit()  # Retain recovered fences even on exhaustion.
                return await self._retire_refused_key(
                    identity, key, req, 429, "Purchased improvement quota exhausted or reserved"
                )
            operation = PaidImprovement(
                id=str(uuid.uuid4()),
                **identity.as_dict(),
                idempotency_key=key,
                fingerprint=fingerprint,
                bucket_id=bucket_id,
                allowance_id=authority.allowance_id,
                # Client timestamps are optional telemetry, not execution input.
                # Omit them so non-finite floats cannot make the JSONB write fail.
                request=req.model_dump(exclude={"client_ts"}),
                status="pending",
                expires_at=now + OPERATION_LEASE,
            )
            self.db.add(operation)
            bucket.reserved += 1
            await self.db.flush()
            check_authority_deadlines(authority, await self._now())
            await self.db.commit()
            return operation, True
        except BaseException:
            await self.db.rollback()
            raise

    async def _now(self):
        return (await self.db.execute(select(func.clock_timestamp()))).scalar_one()

    async def _bucket(self, bucket_id):
        return (
            await self.db.execute(
                select(PaidAllowance)
                .where(PaidAllowance.id == bucket_id)
                .with_for_update()
                .execution_options(populate_existing=True)
            )
        ).scalar_one()

    async def _recover(self, bucket, now):
        expired = (
            (
                await self.db.execute(
                    select(PaidImprovement)
                    .where(
                        PaidImprovement.bucket_id == bucket.id,
                        PaidImprovement.status == "pending",
                        PaidImprovement.expires_at <= now,
                    )
                    .with_for_update()
                )
            )
            .scalars()
            .all()
        )
        for operation in expired:
            operation.status = "expired"
            operation.finished_at = now
            bucket.reserved -= 1
        await self.db.flush()

    async def _owned(self, identity, operation_id):
        operation = (
            await self.db.execute(
                select(PaidImprovement).where(
                    PaidImprovement.id == operation_id, *_owner(PaidImprovement, identity)
                )
            )
        ).scalar_one_or_none()
        if operation is None:
            raise HTTPException(404, "Paid improvement not found")
        return operation

    async def get(self, identity: PortalIdentity, operation_id: str):
        try:
            operation = await self._owned(identity, operation_id)
            if operation.bucket_id is not None:
                bucket = await self._bucket(operation.bucket_id)
                await self._recover(bucket, await self._now())
            await self.db.refresh(operation)
            await self.db.commit()
            return operation
        except BaseException:
            await self.db.rollback()
            raise

    async def list(self, identity: PortalIdentity, limit: int = 50, before=None, before_id=None):
        query = select(PaidImprovement).where(*_owner(PaidImprovement, identity))
        if before is not None:
            query = query.where(
                tuple_(PaidImprovement.created_at, PaidImprovement.id) < tuple_(before, before_id)
                if before_id is not None
                else PaidImprovement.created_at < before
            )
        operations = (
            (
                await self.db.execute(
                    query.order_by(
                        PaidImprovement.created_at.desc(), PaidImprovement.id.desc()
                    ).limit(limit)
                )
            )
            .scalars()
            .all()
        )
        await self.db.commit()
        return operations

    async def _transition(self, identity, operation_id, status, result=None):
        try:
            operation = await self._owned(identity, operation_id)
            if operation.bucket_id is None:
                await self.db.commit()
                return operation
            bucket = await self._bucket(operation.bucket_id)
            now = await self._now()
            await self._recover(bucket, now)
            await self.db.refresh(operation, with_for_update=True)
            now = await self._now()
            if operation.status == "pending" and operation.expires_at <= now:
                # The lease can expire while awaiting the operation lock above.
                status, result = "expired", None
            if operation.status == "pending":
                bucket.reserved -= 1
                if status == "succeeded":
                    consumed_before = bucket.consumed
                    bucket.consumed += 1
                    if consumed_before < bucket.quantity <= bucket.consumed:
                        await allowance_exhaustions.enqueue_exhaustion(self.db, bucket, now)
                    result["rate_limit"] = self._limits(
                        bucket.quantity, bucket.consumed, bucket.reserved
                    ).model_dump(mode="json")
                    operation.result = result
                operation.status = status
                operation.finished_at = now
            await self.db.commit()
            return operation
        except BaseException:
            await self.db.rollback()
            raise

    async def finish(self, identity, operation_id, result: ImproveResponse):
        # Validate before the transaction that makes a result owner-visible.
        result = ImproveResponse.model_validate(result)
        if result.request_id != operation_id or not result.improved_text.strip():
            raise ValueError("Invalid paid improvement result")
        return await self._transition(
            identity, operation_id, "succeeded", result.model_dump(mode="json")
        )

    async def fail(self, identity, operation_id):
        return await self._transition(identity, operation_id, "failed")

    async def cancel(self, identity, operation_id):
        # The persisted fence is established before capacity is released.
        return await self._transition(identity, operation_id, "cancelled")

    async def cancel_key(self, identity, key, req):
        """A pre-admission tombstone fences a POST still fetching its authority."""
        try:
            await PortalAccessService(self.db)._locked(identity)
            now = await self._now()
            if identity.valid_until is not None and identity.valid_until <= now.timestamp():
                raise _invalid_session()
            existing = await self._key(identity, key)
            fingerprint = request_fingerprint(req)
            if existing is not None:
                self._replay(existing, fingerprint)
                return await self.cancel(identity, existing.id)
            # The coherence lock serializes distinct keys for this owner too.
            # These permanent, unmetered fences need a separate lifetime bound;
            # eviction would permit a delayed matching POST to execute later.
            fence_count = (
                await self.db.execute(
                    select(func.count())
                    .select_from(PaidImprovement)
                    .where(
                        *_owner(PaidImprovement, identity),
                        PaidImprovement.bucket_id.is_(None),
                    )
                )
            ).scalar_one()
            if fence_count >= settings.paid_compact_fence_limit:
                raise HTTPException(
                    429,
                    {
                        "code": "paid_fence_capacity_exhausted",
                        "message": "Paid cancellation fence capacity exhausted",
                    },
                )
            # Admission may already have validated this request on an instance
            # with a higher input limit. Cancellation must still fence that POST.
            # Keep its original fingerprint, but retain no unadmitted prompt text
            # or client metadata in unmetered history.
            mode, goal = normalize_goal_selection(req.audience_mode, req.goal)
            operation = PaidImprovement(
                id=str(uuid.uuid4()),
                **identity.as_dict(),
                idempotency_key=key,
                fingerprint=fingerprint,
                bucket_id=None,
                allowance_id=None,
                request={"text": "", "audience_mode": mode, "goal": goal},
                status="cancelled",
                expires_at=now,
                finished_at=now,
            )
            self.db.add(operation)
            await self.db.commit()
            return operation
        except BaseException:
            await self.db.rollback()
            raise

    async def _retire_refused_key(self, identity, key, req, status, message):
        """Publish proof of an unused key only after fencing concurrent admission."""
        try:
            await PortalAccessService(self.db)._locked(identity)
            existing = await self._key(identity, key)
            if existing is not None:
                self._replay(existing, request_fingerprint(req))
                await self.db.commit()
                return await self.get(identity, existing.id), False
            # The same lock as start/cancel excludes an admission racing this refusal.
            # A terminal tombstone makes discarding the client key safe permanently.
            await self.cancel_key(identity, key, req)
        except BaseException:
            await self.db.rollback()
            raise
        raise HTTPException(
            status,
            {
                "code": "paid_admission_refused",
                "key_retired": True,
                "idempotency_key": key,
                "message": message,
            },
        )

    async def execute(self, identity, operation):
        """No database transaction or connection is held during provider I/O."""
        operation_id = operation.id
        req = ImproveRequest.model_validate(operation.request)
        mode, goal = normalize_goal_selection(req.audience_mode, req.goal)
        try:
            completion = await improve_text(
                req.text,
                request_id=operation_id,
                installation_id=req.installation_id,
                site=req.site,
                audience_mode=mode,
                goal=goal,
            )
            try:
                result = ImproveResponse(
                    request_id=operation_id,
                    improved_text=completion.improved_text,
                    changes=completion.changes,
                    model=completion.model,
                    latency_ms=completion.latency_ms,
                )
                if not result.improved_text.strip():
                    raise ValueError("Empty result")
            except (ValueError, TypeError, AttributeError) as error:
                raise UpstreamBadResponseError("Invalid paid improvement result") from error
            return await self.finish(identity, operation_id, result)
        except asyncio.CancelledError:
            with anyio.CancelScope(shield=True):
                await self.db.rollback()
                await self.cancel(identity, operation_id)
            raise
        except Exception as error:
            # If a success commit's acknowledgement was lost, fail observes the
            # committed success and cannot refund or overwrite it.
            with anyio.CancelScope(shield=True):
                await self.db.rollback()
                terminal = await self.fail(identity, operation_id)
            if terminal.status in {"failed", "cancelled", "expired"}:
                raise PaidOperationTerminalError(
                    error,
                    idempotency_key=terminal.idempotency_key,
                    operation_id=terminal.id,
                    status=terminal.status,
                ) from error
            raise

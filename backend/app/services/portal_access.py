"""Purchased authority only. Atomic execution accounting is owned by ANY-957."""

import asyncio
import hashlib
import json
import os
import re
import ssl
from contextlib import suppress
from datetime import UTC, datetime
from typing import Annotated

import httpx
from asyncpg import PostgresError
from fastapi import HTTPException
from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, ValidationError
from sqlalchemy import func, select, text
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.db.models import PortalAccessState
from app.services.portal_auth import PortalIdentity, _invalid_session
from app.services.portal_capabilities import METRIC_KEY, PRODUCT_ID, UNIT
from app.services.portal_contracts import decode_contract_json

SAFE_MAX = 2**53 - 1
SNAPSHOT_TOTAL_TIMEOUT_SECONDS = 6
DATABASE_ERRORS = (SQLAlchemyError, OSError, TimeoutError, PostgresError)
Revision = Annotated[int, Field(strict=True, ge=0, le=SAFE_MAX)]
PolicyRevision = Annotated[int, Field(strict=True, ge=1, le=SAFE_MAX)]
CanonicalUUID = Annotated[
    str, Field(pattern=r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
]


def unavailable() -> HTTPException:
    return HTTPException(
        503, {"code": "paid_access_unavailable", "message": "Paid access is unavailable"}
    )


def denied() -> HTTPException:
    return HTTPException(
        403, {"code": "paid_access_denied", "message": "No active improvement package"}
    )


def _utc(value: object) -> datetime:
    if not isinstance(value, str) or not re.fullmatch(
        r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|\+00:00)", value
    ):
        raise ValueError("Expected an extended UTC timestamp")
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


UTCTimestamp = Annotated[datetime, BeforeValidator(_utc)]


class ContractModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)


class Grant(ContractModel):
    product_id: str
    valid_until: UTCTimestamp | None


class Allowance(ContractModel):
    allowance_id: CanonicalUUID
    product_id: str
    metric_key: str
    unit: str
    quantity: Revision


class AccessSnapshot(ContractModel):
    schema_version: Annotated[int, Field(strict=True, ge=3, le=3)]
    consumer_id: str
    consumer_policy_revision: PolicyRevision
    tenant_id: str
    region: str
    user_id: CanonicalUUID
    access_revision: Revision
    refresh_after: UTCTimestamp
    expires_at: UTCTimestamp
    grants: Annotated[list[Grant], Field(max_length=1)]
    allowances: Annotated[list[Allowance], Field(max_length=1)]

    def semantic_digest(self) -> str:
        # Scope/P/R are checked separately; timestamp-only refresh preserves semantics.
        semantic = {
            "grants": [grant.model_dump(mode="json") for grant in self.grants],
            "allowances": [allowance.model_dump(mode="json") for allowance in self.allowances],
        }
        return hashlib.sha256(
            json.dumps(semantic, sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest()


class PaidAuthority(BaseModel):
    """A checked allowance, not remaining capacity or a durable execution permit."""

    model_config = ConfigDict(frozen=True)
    consumer_id: str
    tenant_id: str
    region: str
    user_id: str
    consumer_policy_revision: int
    access_revision: int
    allowance_id: str
    product_id: str
    metric_key: str
    unit: str
    quantity: int
    expires_at: datetime
    grant_valid_until: datetime | None
    session_expires_at: datetime | None = Field(default=None, exclude=True)
    snapshot_digest: str = Field(exclude=True)


def check_authority_deadlines(authority: PaidAuthority, now: datetime) -> None:
    if authority.session_expires_at is not None and authority.session_expires_at <= now:
        raise _invalid_session()
    if authority.expires_at <= now or (
        authority.grant_valid_until is not None and authority.grant_valid_until <= now
    ):
        raise unavailable()


def _scope(identity: PortalIdentity) -> dict:
    scope = identity.as_dict()
    if (
        identity.consumer_id != settings.portal_consumer_id
        or identity.tenant_id != settings.portal_tenant_id
        or identity.region != settings.portal_region
        or not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", identity.user_id)
    ):
        raise unavailable()
    return scope


def parse_snapshot(data: object, identity: PortalIdentity, revision: int) -> AccessSnapshot:
    try:
        scope = _scope(identity)
        result = AccessSnapshot.model_validate(data)
        if any(getattr(result, key) != value for key, value in scope.items()):
            raise ValueError("Snapshot scope mismatch")
        if type(revision) is not int or result.consumer_policy_revision != revision:
            raise ValueError("Snapshot policy mismatch")
        if result.refresh_after > result.expires_at:
            raise ValueError("Invalid refresh deadline")
        if result.access_revision == 0 and (result.grants or result.allowances):
            raise ValueError("Revision zero cannot grant authority")
        if any(grant.product_id != PRODUCT_ID for grant in result.grants):
            raise ValueError("Foreign grant")
        if any(
            (item.product_id, item.metric_key, item.unit) != (PRODUCT_ID, METRIC_KEY, UNIT)
            for item in result.allowances
        ):
            raise ValueError("Foreign allowance")
        if result.allowances and not result.grants:
            raise ValueError("Allowance without supporting grant")
        return result
    except (ValidationError, ValueError, TypeError):
        raise unavailable() from None


async def fetch_snapshot(identity: PortalIdentity) -> object:
    if (
        not settings.portal_paid_access_enabled
        or not settings.portal_api_url
        or not settings.portal_service_key
    ):
        raise unavailable()
    _scope(identity)
    try:
        async with (
            asyncio.timeout(SNAPSHOT_TOTAL_TIMEOUT_SECONDS),
            httpx.AsyncClient(
                timeout=5,
                follow_redirects=False,
                trust_env=False,
                verify=snapshot_tls_verification(),
            ) as client,
            client.stream(
                "GET",
                f"{settings.portal_api_url.rstrip('/')}/internal/v1/access-snapshots/{identity.user_id}",
                params={"tenant_id": identity.tenant_id, "region": identity.region},
                headers={
                    "Authorization": f"Bearer {settings.portal_service_key}",
                    "Accept-Encoding": "identity",
                },
            ) as response,
        ):
            response.raise_for_status()
            if response.status_code != 200:
                raise ValueError("Expected complete snapshot")
            if response.headers.get("content-encoding", "identity").strip().lower() != "identity":
                raise ValueError("Encoded snapshot is not supported")
            body = bytearray()
            async for chunk in response.aiter_raw():
                if len(body) + len(chunk) > 262144:
                    raise ValueError("Snapshot exceeds limit")
                body.extend(chunk)
            return decode_contract_json(body)
    except (httpx.HTTPError, ValueError, OSError, TimeoutError, RecursionError):
        raise unavailable() from None


def snapshot_tls_verification() -> ssl.SSLContext | bool:
    # Keep explicit CA trust while suppressing ambient proxy discovery in HTTPX.
    cafile = os.environ.get("SSL_CERT_FILE") or None
    capath = os.environ.get("SSL_CERT_DIR") or None
    if cafile or capath:
        return ssl.create_default_context(cafile=cafile, capath=capath)
    return True


class PortalAccessService:
    def __init__(self, db: AsyncSession):
        self.db = db

    async def _rollback(self) -> None:
        # Connection/rollback outages must not obscure the safe refusal.
        with suppress(*DATABASE_ERRORS):
            await self.db.rollback()

    async def _locked(self, identity: PortalIdentity) -> PortalAccessState:
        scope = _scope(identity)
        await self.db.execute(text("SET LOCAL lock_timeout = '2s'"))
        await self.db.execute(
            insert(PortalAccessState)
            .values(
                **scope,
                policy_floor=0,
                access_floor=0,
            )
            .on_conflict_do_nothing()
        )
        return (
            await self.db.execute(
                select(PortalAccessState)
                .filter_by(**scope)
                .with_for_update()
                .execution_options(populate_existing=True)
            )
        ).scalar_one()

    async def observe_policy(self, identity: PortalIdentity, revision: int) -> int:
        if type(revision) is not int or not 1 <= revision <= SAFE_MAX:
            raise unavailable()
        try:
            state = await self._locked(identity)
            state.policy_floor = max(state.policy_floor, revision)
            observed_floor = state.policy_floor
            await self.db.commit()
            return observed_floor
        except DATABASE_ERRORS:
            await self._rollback()
            raise unavailable() from None

    async def invalidate(self, user_id: str, revision: int) -> None:
        if type(revision) is not int or not 0 <= revision <= SAFE_MAX:
            raise unavailable()
        identity = PortalIdentity(
            consumer_id=settings.portal_consumer_id,
            tenant_id=settings.portal_tenant_id,
            region=settings.portal_region,
            user_id=user_id,
        )
        try:
            state = await self._locked(identity)
            state.access_floor = max(state.access_floor, revision)
            await self.db.commit()
        except DATABASE_ERRORS:
            await self._rollback()
            raise unavailable() from None

    async def admit(self, identity: PortalIdentity, revision: int) -> PaidAuthority:
        """Refresh and inspect. Execution must recheck under its reservation transaction."""
        if not settings.portal_paid_access_enabled:
            raise HTTPException(
                503, {"code": "paid_access_disabled", "message": "Paid execution is disabled"}
            )
        if type(revision) is not int or revision != identity.policy_revision:
            raise unavailable()
        revision = identity.policy_revision
        session_deadline = (
            datetime.fromtimestamp(identity.valid_until, UTC)
            if identity.valid_until is not None
            else None
        )
        observed_floor = await self.observe_policy(identity, revision)
        if revision < observed_floor:
            if session_deadline is not None and session_deadline <= datetime.now(UTC):
                raise _invalid_session()
            raise unavailable()
        candidate = parse_snapshot(await fetch_snapshot(identity), identity, revision)
        digest = candidate.semantic_digest()
        try:
            state = await self._locked(identity)
            now = (await self.db.execute(select(func.clock_timestamp()))).scalar_one()
            if (
                candidate.consumer_policy_revision < state.policy_floor
                or candidate.access_revision < state.access_floor
                or candidate.expires_at <= now
                or (
                    state.snapshot_policy == revision
                    and state.snapshot_revision == candidate.access_revision
                    and state.snapshot_digest != digest
                )
            ):
                if session_deadline is not None and session_deadline <= now:
                    raise _invalid_session()
                raise unavailable()
            state.policy_floor = revision
            state.access_floor = candidate.access_revision
            state.snapshot_policy = revision
            state.snapshot_revision = candidate.access_revision
            state.snapshot_digest = digest
            # Observation is independent of the caller's lifetime. Commit coherent
            # revocations too before refusing an expired caller, fencing stale reads.
            await self.db.commit()
            now = (await self.db.execute(select(func.clock_timestamp()))).scalar_one()
            if session_deadline is not None and session_deadline <= now:
                raise _invalid_session()
            if candidate.expires_at <= now:
                raise unavailable()
            if not candidate.grants or not candidate.allowances:
                raise denied()
            grant, allowance = candidate.grants[0], candidate.allowances[0]
            if allowance.quantity == 0 or (
                grant.valid_until is not None and grant.valid_until <= now
            ):
                raise denied()
            authority = PaidAuthority(
                **identity.as_dict(),
                consumer_policy_revision=revision,
                access_revision=candidate.access_revision,
                **allowance.model_dump(),
                expires_at=min(
                    candidate.expires_at, datetime.fromtimestamp(identity.valid_until, UTC)
                )
                if identity.valid_until is not None
                else candidate.expires_at,
                grant_valid_until=grant.valid_until,
                session_expires_at=session_deadline,
                snapshot_digest=digest,
            )
            await self.lock_admission(authority)
            await self.db.commit()
            # The commit can cross a deadline. Sample UTC after that final await,
            # without opening another transaction or awaiting more DB work.
            check_authority_deadlines(authority, datetime.now(UTC))
            return authority
        except DATABASE_ERRORS:
            await self._rollback()
            raise unavailable() from None
        except HTTPException:
            await self._rollback()
            raise

    async def lock_admission(self, authority: PaidAuthority) -> None:
        """ANY-957: hold this row lock through reservation/job acceptance commit.

        Caller owns commit/rollback. This method never resets usage or reserves
        capacity; quantity is a ceiling. Call after fresh `admit`, before work.
        """
        identity = PortalIdentity(
            **{
                key: getattr(authority, key)
                for key in ("tenant_id", "region", "consumer_id", "user_id")
            }
        )
        state = await self._locked(identity)
        now = (await self.db.execute(select(func.clock_timestamp()))).scalar_one()
        check_authority_deadlines(authority, now)
        if (
            authority.consumer_policy_revision != state.policy_floor
            or authority.access_revision != state.access_floor
            or authority.snapshot_digest != state.snapshot_digest
        ):
            raise unavailable()

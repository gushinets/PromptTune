"""Transactional exhaustion events and at-least-once, leased Portal delivery."""

import asyncio
import logging
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass
from datetime import datetime, timedelta
from uuid import uuid4

import httpx
from sqlalchemy import func, or_, select
from sqlalchemy.dialects.postgresql import insert

from app.config import settings
from app.db.models import AllowanceExhaustionOutbox, PaidAllowance
from app.services.portal_access import DATABASE_ERRORS, snapshot_tls_verification

logger = logging.getLogger(__name__)
LEASE = timedelta(seconds=30)


async def enqueue_exhaustion(db, bucket: PaidAllowance, now: datetime) -> None:
    """Caller holds the bucket lock; this never commits independently of debit."""
    payload = {
        "schema_version": 1,
        "event_type": "allowance_exhausted",
        "tenant_id": bucket.tenant_id,
        "region": bucket.region,
        "user_id": bucket.user_id,
        "allowance_id": bucket.allowance_id,
        "product_id": bucket.product_id,
        "metric_key": bucket.metric_key,
        "unit": bucket.unit,
        "quantity": bucket.quantity,
        "occurred_at": now.isoformat(),
    }
    await db.execute(
        insert(AllowanceExhaustionOutbox)
        .values(
            id=str(uuid4()),
            consumer_id=bucket.consumer_id,
            tenant_id=bucket.tenant_id,
            region=bucket.region,
            user_id=bucket.user_id,
            allowance_id=bucket.allowance_id,
            event_type="allowance_exhausted",
            payload=payload,
            state="pending",
            attempt_count=0,
            next_attempt_at=now,
        )
        .on_conflict_do_nothing(constraint="uq_allowance_exhaustion_event")
    )


@dataclass(frozen=True)
class ExhaustionClaim:
    id: str
    token: str
    payload: dict


class ExhaustionDispatcher:
    def __init__(self, sessions, http: httpx.AsyncClient):
        self.sessions = sessions
        self.http = http
        # A dispatcher lifetime has one immutable destination and identity.
        self.consumer_id = settings.portal_consumer_id
        self.tenant_id = settings.portal_tenant_id
        self.region = settings.portal_region
        self.endpoint = (
            f"{(settings.portal_api_url or '').rstrip('/')}/internal/v1/allowance-exhaustions"
        )
        self.service_key = settings.portal_service_key

    def _scope(self):
        return (
            AllowanceExhaustionOutbox.consumer_id == self.consumer_id,
            AllowanceExhaustionOutbox.tenant_id == self.tenant_id,
            AllowanceExhaustionOutbox.region == self.region,
        )

    async def claim(self) -> ExhaustionClaim | None:
        async with self.sessions() as db, db.begin():
            row = (
                await db.scalars(
                    select(AllowanceExhaustionOutbox)
                    .where(
                        *self._scope(),
                        AllowanceExhaustionOutbox.state == "pending",
                        AllowanceExhaustionOutbox.next_attempt_at <= func.clock_timestamp(),
                        or_(
                            AllowanceExhaustionOutbox.lease_until.is_(None),
                            AllowanceExhaustionOutbox.lease_until <= func.clock_timestamp(),
                        ),
                    )
                    .order_by(
                        AllowanceExhaustionOutbox.next_attempt_at, AllowanceExhaustionOutbox.id
                    )
                    .limit(1)
                    .with_for_update(skip_locked=True)
                )
            ).one_or_none()
            if row is None:
                return None
            now = (await db.execute(select(func.clock_timestamp()))).scalar_one()
            row.claim_token = str(uuid4())
            row.lease_until = now + LEASE
            row.attempt_count += 1
            claim = ExhaustionClaim(row.id, row.claim_token, dict(row.payload))
        return claim

    async def acknowledge(self, claim: ExhaustionClaim, status: int | None) -> bool:
        async with self.sessions() as db, db.begin():
            row = (
                await db.scalars(
                    select(AllowanceExhaustionOutbox)
                    .where(
                        AllowanceExhaustionOutbox.id == claim.id,
                        *self._scope(),
                    )
                    .with_for_update()
                )
            ).one_or_none()
            now = (await db.execute(select(func.clock_timestamp()))).scalar_one()
            if (
                row is None
                or row.state != "pending"
                or row.claim_token != claim.token
                or row.lease_until is None
                or row.lease_until <= now
            ):
                return False
            row.claim_token = None
            row.lease_until = None
            if status == 204:
                row.state = "delivered"
                row.delivered_at = now
                row.last_error = None
            else:
                # Never store upstream bodies, exception strings or credentials.
                row.last_error = f"http_{status}" if status is not None else "transport_unavailable"
                if status is None or status == 429 or 500 <= status <= 599:
                    row.next_attempt_at = now + timedelta(
                        seconds=min(300, 5 * 2 ** min(row.attempt_count - 1, 6))
                    )
                else:
                    row.state = "parked"
        return True

    async def deliver_one(self) -> bool:
        claim = await self.claim()
        if claim is None:
            return False
        status = None
        # No session, transaction or row lock survives across this HTTP call.
        try:
            async with (
                asyncio.timeout(3),
                self.http.stream(
                    "POST",
                    self.endpoint,
                    json=claim.payload,
                    headers={
                        "Authorization": f"Bearer {self.service_key}",
                        "Accept-Encoding": "identity",
                    },
                    timeout=2,
                    follow_redirects=False,
                ) as response,
            ):
                status = response.status_code
        except (httpx.HTTPError, TimeoutError):
            pass
        await self.acknowledge(claim, status)
        return True


@asynccontextmanager
async def exhaustion_dispatcher_lifespan(sessions):
    # Initialize TLS, the HTTP pool and dispatcher before reporting API startup
    # success. An invalid CA path must not silently disable delivery until restart.
    async with httpx.AsyncClient(
        trust_env=False,
        verify=snapshot_tls_verification(),
        timeout=2,
        follow_redirects=False,
    ) as http:
        dispatcher = ExhaustionDispatcher(sessions, http)
        task = asyncio.create_task(run_exhaustion_dispatcher(dispatcher))
        try:
            yield
        finally:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task


async def run_exhaustion_dispatcher(dispatcher: ExhaustionDispatcher) -> None:
    while True:
        try:
            if await dispatcher.deliver_one():
                continue
        except DATABASE_ERRORS:
            logger.warning("Portal exhaustion delivery storage unavailable")
        await asyncio.sleep(1)

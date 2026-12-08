"""Read-only retained usage for Portal's V1 consumer."""

from typing import Annotated

from fastapi import HTTPException
from pydantic import Field, model_validator
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.db.models import PaidAllowance, PaidImprovement
from app.services.portal_access import DATABASE_ERRORS, SAFE_MAX, CanonicalUUID, ContractModel


class UsageQuery(ContractModel):
    user_id: CanonicalUUID
    allowance_ids: Annotated[list[CanonicalUUID], Field(min_length=1, max_length=100)]

    @model_validator(mode="after")
    def distinct_ids(self):
        if len(set(self.allowance_ids)) != len(self.allowance_ids):
            raise ValueError("Duplicate allowance IDs")
        return self


async def read_usage(db: AsyncSession, user_id: str, allowance_ids: list[str]) -> dict:
    try:
        # One statement supplies both row snapshots and read time. No bucket
        # creation, recovery, authority refresh or counter update on this path.
        # A crashed worker's expired reservation can remain in the bucket until
        # lazy recovery. Project only live leases, at the same time/snapshot as
        # the counters, so readback does not understate admissible capacity.
        active_reserved = (
            select(func.count())
            .select_from(PaidImprovement)
            .where(
                PaidImprovement.bucket_id == PaidAllowance.id,
                PaidImprovement.status == "pending",
                PaidImprovement.expires_at > func.statement_timestamp(),
            )
            .correlate(PaidAllowance)
            .scalar_subquery()
        )
        rows = (
            await db.execute(
                select(PaidAllowance, active_reserved, func.statement_timestamp()).where(
                    PaidAllowance.consumer_id == settings.portal_consumer_id,
                    PaidAllowance.tenant_id == settings.portal_tenant_id,
                    PaidAllowance.region == settings.portal_region,
                    PaidAllowance.user_id == user_id,
                    PaidAllowance.allowance_id.in_(allowance_ids),
                )
            )
        ).all()
        observed = {}
        for bucket, reserved, read_at in rows:
            if (
                any(
                    value < 0 or value > SAFE_MAX
                    for value in (bucket.quantity, bucket.consumed, reserved)
                )
                or bucket.consumed + reserved > bucket.quantity
            ):
                raise ValueError("Inconsistent retained usage")
            observed[bucket.allowance_id] = {
                "allowance_id": bucket.allowance_id,
                "status": "observed",
                "product_id": bucket.product_id,
                "metric_key": bucket.metric_key,
                "unit": bucket.unit,
                "quantity": bucket.quantity,
                "successful_used": bucket.consumed,
                "reserved": reserved,
                "remaining": max(bucket.quantity - bucket.consumed, 0),
                "available": max(bucket.quantity - bucket.consumed - reserved, 0),
                "read_at": read_at.isoformat(),
            }
        return {
            "schema_version": 1,
            "tenant_id": settings.portal_tenant_id,
            "region": settings.portal_region,
            "user_id": user_id,
            "items": [
                observed.get(identity, {"allowance_id": identity, "status": "unobserved"})
                for identity in allowance_ids
            ],
        }
    except (*DATABASE_ERRORS, ValueError):
        raise HTTPException(503, {"code": "usage_unavailable"}) from None

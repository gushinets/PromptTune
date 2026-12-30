import uuid
from datetime import datetime

from sqlalchemy import (
    JSON,
    BigInteger,
    CheckConstraint,
    DateTime,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    func,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

from app.quota_policy import BASE_MONTHLY_IMPROVEMENTS


class Base(DeclarativeBase):
    pass


class Installation(Base):
    __tablename__ = "installations"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    last_seen_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )
    first_user_agent: Mapped[str | None] = mapped_column(String(512))
    first_ip: Mapped[str | None] = mapped_column(String(45))


class PromptImprovement(Base):
    __tablename__ = "prompt_improvements"
    __table_args__ = (
        Index("ix_prompt_improvements_installation_created", "installation_id", "created_at"),
        Index("ix_prompt_improvements_created", "created_at"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    installation_id: Mapped[str] = mapped_column(String(64), index=True)
    client: Mapped[str | None] = mapped_column(String(64))
    client_version: Mapped[str | None] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    site: Mapped[str | None] = mapped_column(String(128))
    page_url: Mapped[str | None] = mapped_column(String(2048))
    original_text: Mapped[str] = mapped_column(Text)
    improved_text: Mapped[str] = mapped_column(Text)
    model: Mapped[str | None] = mapped_column(String(128))
    latency_ms: Mapped[int | None] = mapped_column(Integer)
    llm_meta: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    status: Mapped[str] = mapped_column(String(16), default="ok")
    error: Mapped[str | None] = mapped_column(Text)


class AnalyticsEvent(Base):
    __tablename__ = "analytics_events"
    __table_args__ = (
        Index("ix_analytics_events_event_name_occurred", "event_name", "occurred_at"),
        Index("ix_analytics_events_user_occurred", "user_id", "occurred_at"),
        Index("ix_analytics_events_user_event_occurred", "user_id", "event_name", "occurred_at"),
        Index("ix_analytics_events_session_occurred", "session_id", "occurred_at"),
    )

    event_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    event_name: Mapped[str] = mapped_column(String(64), index=True)
    user_id: Mapped[str] = mapped_column(String(64), index=True)
    session_id: Mapped[str | None] = mapped_column(String(64), index=True)
    occurred_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    received_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    extension_version: Mapped[str | None] = mapped_column(String(64))
    os: Mapped[str | None] = mapped_column(String(32))
    chrome_version: Mapped[str | None] = mapped_column(String(128))
    user_plan: Mapped[str | None] = mapped_column(String(32))
    source: Mapped[str | None] = mapped_column(String(32))
    properties: Mapped[dict | None] = mapped_column(JSONB, nullable=True)


class ImprovementQuota(Base):
    __tablename__ = "improvement_quotas"

    installation_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    anchor_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    period_start: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    next_reset_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    remaining: Mapped[int] = mapped_column(Integer, default=BASE_MONTHLY_IMPROVEMENTS)
    total: Mapped[int] = mapped_column(Integer, default=BASE_MONTHLY_IMPROVEMENTS)
    bonus_claimed: Mapped[bool] = mapped_column(default=False)
    email: Mapped[str | None] = mapped_column(String(254))
    email_verified: Mapped[bool] = mapped_column(default=False)
    challenge_digest: Mapped[str | None] = mapped_column(String(64))
    challenge_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    challenge_sent_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    challenge_attempts: Mapped[int] = mapped_column(Integer, default=0)


class EmailBonusClaim(Base):
    __tablename__ = "email_bonus_claims"

    email: Mapped[str] = mapped_column(String(254), primary_key=True)
    installation_id: Mapped[str] = mapped_column(String(64))
    claimed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class QuotaReservation(Base):
    __tablename__ = "quota_reservations"
    __table_args__ = (
        Index("ix_quota_reservations_installation_status", "installation_id", "status"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    installation_id: Mapped[str] = mapped_column(String(64))
    period_start: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    status: Mapped[str] = mapped_column(String(16), default="pending")


class PortalIdentityLink(Base):
    """Login history links installations to verified owners; guest events are unchanged."""

    __tablename__ = "portal_identity_links"
    __table_args__ = (Index("ix_portal_identity_links_owner", "tenant_id", "region", "user_id"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    installation_id: Mapped[str] = mapped_column(String(64), index=True)
    tenant_id: Mapped[str] = mapped_column(String(128))
    region: Mapped[str] = mapped_column(String(64))
    user_id: Mapped[str] = mapped_column(String(128))
    consumer_id: Mapped[str] = mapped_column(String(128))
    linked_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class PortalAccessState(Base):
    """Durable coherence, never cleared by cache eviction or session logout."""

    __tablename__ = "portal_access_states"
    __table_args__ = (
        CheckConstraint("policy_floor >= 0 AND access_floor >= 0", name="ck_portal_access_floors"),
    )

    consumer_id: Mapped[str] = mapped_column(String(128), primary_key=True)
    tenant_id: Mapped[str] = mapped_column(String(128), primary_key=True)
    region: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    policy_floor: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    access_floor: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    snapshot_policy: Mapped[int | None] = mapped_column(BigInteger)
    snapshot_revision: Mapped[int | None] = mapped_column(BigInteger)
    snapshot_digest: Mapped[str | None] = mapped_column(String(64))


class PaidAllowance(Base):
    """Retained purchased usage; snapshots never reset these counters."""

    __tablename__ = "paid_allowances"
    __table_args__ = (
        CheckConstraint(
            "consumed >= 0 AND reserved >= 0 AND quantity >= 0", name="ck_paid_counters"
        ),
        UniqueConstraint(
            "consumer_id",
            "tenant_id",
            "region",
            "user_id",
            "allowance_id",
            name="uq_paid_allowance_owner",
        ),
    )

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    consumer_id: Mapped[str] = mapped_column(String(128))
    tenant_id: Mapped[str] = mapped_column(String(128))
    region: Mapped[str] = mapped_column(String(64))
    user_id: Mapped[str] = mapped_column(String(36))
    allowance_id: Mapped[str] = mapped_column(String(36))
    product_id: Mapped[str] = mapped_column(String(128))
    metric_key: Mapped[str] = mapped_column(String(128))
    unit: Mapped[str] = mapped_column(String(64))
    quantity: Mapped[int] = mapped_column(BigInteger)
    consumed: Mapped[int] = mapped_column(BigInteger, default=0)
    reserved: Mapped[int] = mapped_column(BigInteger, default=0)


class AllowanceExhaustionOutbox(Base):
    """Immutable event plus independently mutable delivery state."""

    __tablename__ = "allowance_exhaustion_outbox"
    __table_args__ = (
        UniqueConstraint(
            "consumer_id",
            "tenant_id",
            "region",
            "user_id",
            "allowance_id",
            "event_type",
            name="uq_allowance_exhaustion_event",
        ),
        CheckConstraint("event_type = 'allowance_exhausted'", name="ck_exhaustion_type"),
        CheckConstraint("state IN ('pending', 'delivered', 'parked')", name="ck_exhaustion_state"),
        CheckConstraint("attempt_count >= 0", name="ck_exhaustion_attempts"),
        Index(
            "ix_exhaustion_dispatch",
            "consumer_id",
            "tenant_id",
            "region",
            "state",
            "next_attempt_at",
        ),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    consumer_id: Mapped[str] = mapped_column(String(128))
    tenant_id: Mapped[str] = mapped_column(String(128))
    region: Mapped[str] = mapped_column(String(64))
    user_id: Mapped[str] = mapped_column(String(36))
    allowance_id: Mapped[str] = mapped_column(String(36))
    event_type: Mapped[str] = mapped_column(String(32))
    payload: Mapped[dict] = mapped_column(JSONB)
    state: Mapped[str] = mapped_column(String(16), default="pending")
    attempt_count: Mapped[int] = mapped_column(Integer, default=0)
    next_attempt_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    claim_token: Mapped[str | None] = mapped_column(String(36))
    lease_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_error: Mapped[str | None] = mapped_column(String(64))
    delivered_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class PaidImprovement(Base):
    __tablename__ = "paid_improvements"
    __table_args__ = (
        UniqueConstraint(
            "consumer_id",
            "tenant_id",
            "region",
            "user_id",
            "idempotency_key",
            name="uq_paid_operation_owner_key",
        ),
        Index("ix_paid_operations_bucket_status", "bucket_id", "status"),
        Index(
            "ix_paid_operations_owner_created",
            "consumer_id",
            "tenant_id",
            "region",
            "user_id",
            "created_at",
        ),
        CheckConstraint(
            "status IN ('pending', 'succeeded', 'failed', 'cancelled', 'expired')",
            name="ck_paid_operation_status",
        ),
        CheckConstraint(
            "(status = 'succeeded') = (result IS NOT NULL)", name="ck_paid_operation_result"
        ),
        CheckConstraint(
            "(bucket_id IS NULL) = (allowance_id IS NULL) AND (bucket_id IS NOT NULL OR status = 'cancelled')",
            name="ck_paid_operation_reservation",
        ),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    consumer_id: Mapped[str] = mapped_column(String(128))
    tenant_id: Mapped[str] = mapped_column(String(128))
    region: Mapped[str] = mapped_column(String(64))
    user_id: Mapped[str] = mapped_column(String(36))
    idempotency_key: Mapped[str] = mapped_column(String(128))
    fingerprint: Mapped[str] = mapped_column(String(64))
    bucket_id: Mapped[str | None] = mapped_column(String(64))
    allowance_id: Mapped[str | None] = mapped_column(String(36))
    request: Mapped[dict] = mapped_column(JSONB)
    status: Mapped[str] = mapped_column(String(16))
    result: Mapped[dict | None] = mapped_column(JSONB)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))

"""Durable Portal exhaustion notifications, atomic with paid result publication.

Revision ID: 012
Revises: 011
"""

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision = "012"
down_revision = "011"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "allowance_exhaustion_outbox",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("consumer_id", sa.String(128), nullable=False),
        sa.Column("tenant_id", sa.String(128), nullable=False),
        sa.Column("region", sa.String(64), nullable=False),
        sa.Column("user_id", sa.String(36), nullable=False),
        sa.Column("allowance_id", sa.String(36), nullable=False),
        sa.Column("event_type", sa.String(32), nullable=False),
        sa.Column("payload", postgresql.JSONB(), nullable=False),
        sa.Column("state", sa.String(16), nullable=False),
        sa.Column("attempt_count", sa.Integer(), nullable=False),
        sa.Column(
            "next_attempt_at",
            sa.DateTime(timezone=True),
            nullable=False,
            server_default=sa.func.now(),
        ),
        sa.Column("claim_token", sa.String(36)),
        sa.Column("lease_until", sa.DateTime(timezone=True)),
        sa.Column("last_error", sa.String(64)),
        sa.Column("delivered_at", sa.DateTime(timezone=True)),
        sa.UniqueConstraint(
            "consumer_id",
            "tenant_id",
            "region",
            "user_id",
            "allowance_id",
            "event_type",
            name="uq_allowance_exhaustion_event",
        ),
        sa.CheckConstraint("event_type = 'allowance_exhausted'", name="ck_exhaustion_type"),
        sa.CheckConstraint(
            "state IN ('pending', 'delivered', 'parked')", name="ck_exhaustion_state"
        ),
        sa.CheckConstraint("attempt_count >= 0", name="ck_exhaustion_attempts"),
    )
    op.create_index(
        "ix_exhaustion_dispatch",
        "allowance_exhaustion_outbox",
        ["consumer_id", "tenant_id", "region", "state", "next_attempt_at"],
    )


def downgrade():
    op.execute("LOCK TABLE allowance_exhaustion_outbox IN ACCESS EXCLUSIVE MODE")
    op.execute("""
        DO $exhaustion_guard$
        BEGIN
            IF EXISTS (SELECT 1 FROM allowance_exhaustion_outbox) THEN
                RAISE EXCEPTION 'Cannot downgrade with retained exhaustion events';
            END IF;
        END;
        $exhaustion_guard$
    """)
    op.drop_table("allowance_exhaustion_outbox")

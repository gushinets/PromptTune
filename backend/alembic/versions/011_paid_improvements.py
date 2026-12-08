"""Durable purchased allowance ledger and idempotent improvement operations.

Revision ID: 011
Revises: 010
"""

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision = "011"
down_revision = "010"
branch_labels = None
depends_on = None


def owner_columns():
    return [
        sa.Column("consumer_id", sa.String(128), nullable=False),
        sa.Column("tenant_id", sa.String(128), nullable=False),
        sa.Column("region", sa.String(64), nullable=False),
        sa.Column("user_id", sa.String(36), nullable=False),
    ]


def upgrade():
    op.create_table(
        "paid_allowances",
        sa.Column("id", sa.String(64), primary_key=True),
        *owner_columns(),
        sa.Column("allowance_id", sa.String(36), nullable=False),
        sa.Column("product_id", sa.String(128), nullable=False),
        sa.Column("metric_key", sa.String(128), nullable=False),
        sa.Column("unit", sa.String(64), nullable=False),
        sa.Column("quantity", sa.BigInteger(), nullable=False),
        sa.Column("consumed", sa.BigInteger(), nullable=False),
        sa.Column("reserved", sa.BigInteger(), nullable=False),
        sa.CheckConstraint(
            "consumed >= 0 AND reserved >= 0 AND quantity >= 0", name="ck_paid_counters"
        ),
        sa.UniqueConstraint(
            "consumer_id",
            "tenant_id",
            "region",
            "user_id",
            "allowance_id",
            name="uq_paid_allowance_owner",
        ),
    )
    op.create_table(
        "paid_improvements",
        sa.Column("id", sa.String(36), primary_key=True),
        *owner_columns(),
        sa.Column("idempotency_key", sa.String(128), nullable=False),
        sa.Column("fingerprint", sa.String(64), nullable=False),
        sa.Column("bucket_id", sa.String(64)),
        sa.Column("allowance_id", sa.String(36)),
        sa.Column("request", postgresql.JSONB(), nullable=False),
        sa.Column("status", sa.String(16), nullable=False),
        sa.Column("result", postgresql.JSONB()),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("finished_at", sa.DateTime(timezone=True)),
        sa.UniqueConstraint(
            "consumer_id",
            "tenant_id",
            "region",
            "user_id",
            "idempotency_key",
            name="uq_paid_operation_owner_key",
        ),
        sa.CheckConstraint(
            "status IN ('pending', 'succeeded', 'failed', 'cancelled', 'expired')",
            name="ck_paid_operation_status",
        ),
        sa.CheckConstraint(
            "(status = 'succeeded') = (result IS NOT NULL)", name="ck_paid_operation_result"
        ),
        sa.CheckConstraint(
            "(bucket_id IS NULL) = (allowance_id IS NULL) AND (bucket_id IS NOT NULL OR status = 'cancelled')",
            name="ck_paid_operation_reservation",
        ),
    )
    op.create_index(
        "ix_paid_operations_bucket_status", "paid_improvements", ["bucket_id", "status"]
    )
    op.create_index(
        "ix_paid_operations_owner_created",
        "paid_improvements",
        ["consumer_id", "tenant_id", "region", "user_id", "created_at"],
    )


def downgrade():
    op.execute("LOCK TABLE paid_allowances, paid_improvements IN ACCESS EXCLUSIVE MODE")
    op.execute("""
        DO $paid_guard$
        BEGIN
            IF EXISTS (SELECT 1 FROM paid_allowances)
                OR EXISTS (SELECT 1 FROM paid_improvements) THEN
                RAISE EXCEPTION 'Cannot downgrade with retained purchased usage or results';
            END IF;
        END;
        $paid_guard$
    """)
    op.drop_table("paid_improvements")
    op.drop_table("paid_allowances")

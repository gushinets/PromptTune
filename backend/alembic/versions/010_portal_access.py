"""Durable Portal policy/access revision floors and semantic coherence.

Revision ID: 010
Revises: 009
"""

import sqlalchemy as sa

from alembic import op

revision = "010"
down_revision = "009"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "portal_access_states",
        sa.Column("consumer_id", sa.String(128), primary_key=True),
        sa.Column("tenant_id", sa.String(128), primary_key=True),
        sa.Column("region", sa.String(64), primary_key=True),
        sa.Column("user_id", sa.String(36), primary_key=True),
        sa.Column("policy_floor", sa.BigInteger(), nullable=False),
        sa.Column("access_floor", sa.BigInteger(), nullable=False),
        sa.Column("snapshot_policy", sa.BigInteger()),
        sa.Column("snapshot_revision", sa.BigInteger()),
        sa.Column("snapshot_digest", sa.String(64)),
        sa.CheckConstraint(
            "policy_floor >= 0 AND access_floor >= 0", name="ck_portal_access_floors"
        ),
    )


def downgrade():
    # Removing acknowledged floors can resurrect revoked authority on recovery.
    connection = op.get_bind()
    if connection.execute(sa.text("SELECT EXISTS (SELECT 1 FROM portal_access_states)")).scalar():
        raise RuntimeError("Cannot downgrade with retained Portal access state")
    op.drop_table("portal_access_states")

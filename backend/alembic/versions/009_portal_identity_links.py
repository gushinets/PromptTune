"""Verified portal identity to installation login history.

Revision ID: 009
Revises: 008
"""

import sqlalchemy as sa

from alembic import op

revision = "009"
down_revision = "008"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "portal_identity_links",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("installation_id", sa.String(64), nullable=False),
        sa.Column("tenant_id", sa.String(128), nullable=False),
        sa.Column("region", sa.String(64), nullable=False),
        sa.Column("user_id", sa.String(128), nullable=False),
        sa.Column("consumer_id", sa.String(128), nullable=False),
        sa.Column(
            "linked_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
    )
    op.create_index(
        "ix_portal_identity_links_installation_id", "portal_identity_links", ["installation_id"]
    )
    op.create_index(
        "ix_portal_identity_links_owner",
        "portal_identity_links",
        ["tenant_id", "region", "user_id"],
    )


def downgrade():
    op.drop_table("portal_identity_links")

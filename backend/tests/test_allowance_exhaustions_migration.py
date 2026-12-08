"""Outbox upgrades preserve ledgers and downgrades retain notification history."""

import importlib.util
from pathlib import Path

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import inspect, text

ROOT = Path(__file__).resolve().parents[1]


def migration():
    spec = importlib.util.spec_from_file_location(
        "exhaustion_migration", ROOT / "alembic/versions/012_allowance_exhaustions.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


async def test_outbox_online_upgrade_and_empty_downgrade(quota_sessions):
    def run(connection):
        with Operations.context(MigrationContext.configure(connection)):
            migration().downgrade()
            migration().upgrade()
        inspector = inspect(connection)
        assert {
            index["name"] for index in inspector.get_indexes("allowance_exhaustion_outbox")
        } == {
            "uq_allowance_exhaustion_event",
            "ix_exhaustion_dispatch",
        }
        assert "paid_allowances" in inspector.get_table_names()
        assert "paid_improvements" in inspector.get_table_names()

    async with quota_sessions.kw["bind"].begin() as connection:
        await connection.run_sync(run)


async def test_outbox_downgrade_refuses_retained_events(quota_sessions):
    engine = quota_sessions.kw["bind"]
    async with engine.begin() as connection:
        await connection.execute(
            text("""
            INSERT INTO allowance_exhaustion_outbox
                (id, consumer_id, tenant_id, region, user_id, allowance_id, event_type, payload, state, attempt_count)
            VALUES ('event', 'consumer', 'tenant', 'ru', 'owner', 'allowance', 'allowance_exhausted', '{}', 'delivered', 1)
        """)
        )

    def run(connection):
        with Operations.context(MigrationContext.configure(connection)):
            migration().downgrade()

    with pytest.raises(Exception, match="Cannot downgrade with retained exhaustion events"):
        async with engine.begin() as connection:
            await connection.run_sync(run)

    async with engine.connect() as connection:
        assert (
            await connection.execute(text("SELECT count(*) FROM allowance_exhaustion_outbox"))
        ).scalar_one() == 1

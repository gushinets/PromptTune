"""Execute the migration's online and generated-SQL guards on PostgreSQL."""

import asyncio
import importlib.util
import subprocess
import sys
from pathlib import Path

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import select, text
from sqlalchemy.exc import SQLAlchemyError

from app.config import settings
from app.db.models import PortalAccessState
from app.services.portal_access import PortalAccessService
from app.services.portal_auth import PortalIdentity

ROOT = Path(__file__).resolve().parents[1]
USER = "11111111-1111-4111-8111-111111111111"


@pytest.fixture
def migration010():
    spec = importlib.util.spec_from_file_location(
        "portal_access_migration", ROOT / "alembic/versions/010_portal_access.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def migration_owner(monkeypatch):
    monkeypatch.setattr(settings, "portal_consumer_id", "prompt-optimizer")
    monkeypatch.setattr(settings, "portal_tenant_id", "anytoolai")
    monkeypatch.setattr(settings, "portal_region", "ru")
    return PortalIdentity(
        consumer_id="prompt-optimizer", tenant_id="anytoolai", region="ru", user_id=USER
    )


def offline_downgrade_sql():
    result = subprocess.run(
        [sys.executable, "-m", "alembic", "downgrade", "010:009", "--sql"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert result.returncode == 0, result.stderr
    return result.stdout


async def test_offline_downgrade_sql_executes_for_empty_state(quota_sessions):
    sql = offline_downgrade_sql()
    engine = quota_sessions.kw["bind"]
    async with engine.connect() as connection:
        raw = await connection.get_raw_connection()
        native = raw.driver_connection
        await native.execute(
            "CREATE TEMP TABLE alembic_version (version_num varchar(32)); INSERT INTO alembic_version VALUES ('010')"
        )
        try:
            await native.execute(sql)
            assert await native.fetchval("SELECT version_num FROM alembic_version") == "009"
            assert await native.fetchval("SELECT to_regclass('portal_access_states')") is None
        finally:
            await native.execute("ROLLBACK; DROP TABLE IF EXISTS pg_temp.alembic_version")


async def test_offline_downgrade_sql_refuses_retained_floor(quota_sessions, migration_owner):
    sql = offline_downgrade_sql()
    async with quota_sessions() as db:
        await PortalAccessService(db).invalidate(USER, 8)
    engine = quota_sessions.kw["bind"]
    async with engine.connect() as connection:
        raw = await connection.get_raw_connection()
        native = raw.driver_connection
        with pytest.raises(Exception, match="Cannot downgrade with retained Portal access state"):
            await native.execute(sql)
        await native.execute("ROLLBACK")
    async with quota_sessions() as db:
        assert (await db.execute(select(PortalAccessState.access_floor))).scalar_one() == 8


async def test_downgrade_serializes_with_first_invalidation(
    quota_sessions, migration010, migration_owner
):
    engine = quota_sessions.kw["bind"]

    def run_downgrade(connection):
        with Operations.context(MigrationContext.configure(connection)):
            migration010.downgrade()

    async def downgrade():
        async with engine.begin() as connection:
            await connection.run_sync(run_downgrade)

    async with quota_sessions() as writer, quota_sessions() as observer:
        state = await PortalAccessService(writer)._locked(migration_owner)
        state.access_floor = 8
        await writer.flush()
        pending = asyncio.create_task(downgrade())
        try:
            async with asyncio.timeout(5):
                while True:
                    blocked = (
                        await observer.execute(
                            text("""
                        SELECT EXISTS (
                          SELECT 1 FROM pg_stat_activity
                          WHERE datname=current_database() AND wait_event_type='Lock'
                            AND query ILIKE '%portal_access_states%'
                        )
                    """)
                        )
                    ).scalar_one()
                    await observer.rollback()
                    if blocked:
                        break
                    if pending.done():
                        pending.result()
                        pytest.fail("Downgrade exited before waiting for the writer")
                    await asyncio.sleep(0.01)
            await observer.rollback()
            await writer.commit()  # The invalidation could now acknowledge R8.
            with pytest.raises(
                SQLAlchemyError, match="Cannot downgrade with retained Portal access state"
            ):
                await asyncio.wait_for(pending, 5)
        finally:
            pending.cancel()
            await asyncio.gather(pending, return_exceptions=True)
    async with quota_sessions() as db:
        assert (await db.execute(select(PortalAccessState.access_floor))).scalar_one() == 8

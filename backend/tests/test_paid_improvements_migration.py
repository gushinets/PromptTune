"""Exercise online migration and offline financial-data retention guard."""

import importlib.util
import subprocess
import sys
from pathlib import Path

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import inspect, text

ROOT = Path(__file__).resolve().parents[1]


def migration():
    spec = importlib.util.spec_from_file_location(
        "paid_migration", ROOT / "alembic/versions/011_paid_improvements.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


async def test_online_upgrade_and_empty_downgrade(quota_sessions):
    engine = quota_sessions.kw["bind"]

    def run(connection):
        with Operations.context(MigrationContext.configure(connection)):
            migration().downgrade()
            migration().upgrade()
        inspector = inspect(connection)
        assert {index["name"] for index in inspector.get_indexes("paid_improvements")} == {
            "uq_paid_operation_owner_key",
            "ix_paid_operations_bucket_status",
            "ix_paid_operations_owner_created",
        }
        assert {column["name"] for column in inspector.get_columns("paid_allowances")} >= {
            "allowance_id",
            "reserved",
            "consumed",
        }

    async with engine.begin() as connection:
        await connection.run_sync(run)


async def test_offline_downgrade_refuses_retained_usage(quota_sessions):
    output = subprocess.run(
        [sys.executable, "-m", "alembic", "downgrade", "011:010", "--sql"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert output.returncode == 0, output.stderr
    engine = quota_sessions.kw["bind"]
    async with engine.begin() as connection:
        await connection.execute(
            text("""
            INSERT INTO paid_allowances
                (id, consumer_id, tenant_id, region, user_id, allowance_id, product_id, metric_key, unit, quantity, consumed, reserved)
            VALUES ('bucket', 'consumer', 'tenant', 'ru', 'owner', 'allowance', 'product', 'metric', 'unit', 1, 1, 0)
        """)
        )
    async with engine.connect() as connection:
        raw = await connection.get_raw_connection()
        native = raw.driver_connection
        with pytest.raises(
            Exception, match="Cannot downgrade with retained purchased usage or results"
        ):
            await native.execute(output.stdout)
        await native.execute("ROLLBACK")

"""Optional acceptance with the independently implemented Portal V1 consumer."""

import json
import os
import subprocess
from pathlib import Path
from uuid import uuid4

import pytest

from tests.test_allowance_exhaustions import events, exhausted
from tests.test_paid_improvements import paid_owner as _paid_owner
from tests.test_portal_usage import HEADERS, PATH, seed
from tests.test_portal_usage import usage_config as _usage_config
from tests.test_portal_usage import usage_db as _usage_db

paid_owner = _paid_owner
usage_config = _usage_config
usage_db = _usage_db


def portal_accepts(kind, payload):
    configured = os.getenv("PORTAL_CONTRACT_REPO")
    if not configured:
        pytest.skip("PORTAL_CONTRACT_REPO required for actual Portal consumer acceptance")
    root = Path(configured).resolve()
    python = os.getenv("PORTAL_CONTRACT_PYTHON", str(root / ".venv/bin/python"))
    result = subprocess.run(
        [python, str(Path(__file__).with_name("portal_consumer_probe.py")), str(root), kind],
        input=json.dumps(payload),
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout)


async def test_actual_portal_usage_client_accepts_producer_response(
    client,
    usage_config,
    usage_db,
    quota_sessions,
):
    from tests.test_portal_access import ALLOWANCE

    await seed(quota_sessions)
    unknown = str(uuid4())
    response = await client.get(
        PATH + f"&allowance_id={ALLOWANCE}&allowance_id={unknown}", headers=HEADERS
    )
    assert response.status_code == 200
    parsed = portal_accepts("usage", response.json())
    observed, unobserved = parsed["items"]
    assert (
        observed["quantity"],
        observed["successful_used"],
        observed["reserved"],
        observed["remaining"],
        observed["available"],
    ) == (10, 3, 2, 7, 5)
    assert unobserved == {"allowance_id": unknown, "status": "unobserved"}


async def test_actual_portal_receiver_dto_accepts_durable_exhaustion(quota_sessions, paid_owner):
    operation = await exhausted(quota_sessions, paid_owner)
    payload = (await events(quota_sessions))[0].payload
    assert portal_accepts("exhaustion", payload) == {
        "allowance_id": operation.allowance_id,
        "quantity": 1,
        "event_type": "allowance_exhausted",
    }

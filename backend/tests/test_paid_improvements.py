"""Real PostgreSQL concurrency and recovery checks for purchased improvements."""

import asyncio
import json
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import select

from app.api.schemas import ImproveRequest, ImproveResponse
from app.config import settings
from app.services.portal_auth import PortalIdentity
from tests.test_portal_access import ALLOWANCE, USER, snapshot


@pytest.fixture
def paid_owner(monkeypatch):
    from app.services import portal_access

    monkeypatch.setattr(settings, "portal_consumer_id", "prompt-optimizer")
    monkeypatch.setattr(settings, "portal_tenant_id", "anytoolai")
    monkeypatch.setattr(settings, "portal_region", "ru")
    monkeypatch.setattr(settings, "portal_paid_access_enabled", True)

    async def fetch(identity):
        body = snapshot()
        body["allowances"][0]["quantity"] = 1
        return body

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    return PortalIdentity(
        consumer_id="prompt-optimizer",
        tenant_id="anytoolai",
        region="ru",
        user_id=USER,
        policy_revision=2,
    )


def request(text="original", installation_id="device-one"):
    return ImproveRequest(text=text, installation_id=installation_id, client="extension")


def result(operation_id):
    return ImproveResponse(
        request_id=operation_id, improved_text="validated result", changes=["Clearer"]
    )


async def start(sessions, owner, key, req=None):
    from app.services.paid_improvements import PaidImprovementService

    async with sessions() as db:
        return await PaidImprovementService(db).start(owner, key, req or request())


async def test_last_unit_shared_across_devices_and_service_instances(quota_sessions, paid_owner):
    async def attempt(device):
        try:
            return await start(
                quota_sessions, paid_owner, str(uuid4()), request(installation_id=device)
            )
        except HTTPException as error:
            assert error.status_code == 429
            return None

    attempts = await asyncio.gather(attempt("one"), attempt("two"))
    assert sum(value is not None for value in attempts) == 1


async def test_same_key_pending_replay_conflict_and_once_only_finish(quota_sessions, paid_owner):
    from app.db.models import PaidAllowance
    from app.services.paid_improvements import PaidImprovementService

    key = str(uuid4())
    first, fresh = await start(quota_sessions, paid_owner, key)
    assert fresh and first.status == "pending"
    replay, fresh = await start(quota_sessions, paid_owner, key)
    assert not fresh and replay.id == first.id
    with pytest.raises(HTTPException) as conflict:
        await start(quota_sessions, paid_owner, key, request("different"))
    assert conflict.value.status_code == 409
    async with quota_sessions() as db:
        service = PaidImprovementService(db)
        await service.finish(paid_owner, first.id, result(first.id))
        await service.finish(paid_owner, first.id, result(first.id))
        await service.cancel(paid_owner, first.id)
    # A new DB session models restart / lost response immediately after commit.
    replay, fresh = await start(quota_sessions, paid_owner, key)
    assert not fresh and replay.status == "succeeded"
    assert replay.result["improved_text"] == "validated result"
    async with quota_sessions() as db:
        bucket = (await db.execute(select(PaidAllowance))).scalar_one()
        assert (bucket.consumed, bucket.reserved) == (1, 0)
        assert bucket.allowance_id == ALLOWANCE


@pytest.mark.parametrize(
    ("initial_quantity", "updated_quantity", "consumed_before", "remaining_after"),
    [(1, 10, 0, 9), (3, 1, 1, 0)],
)
async def test_balance_refresh_updates_quantity_for_pending_completion(
    quota_sessions,
    paid_owner,
    monkeypatch,
    initial_quantity,
    updated_quantity,
    consumed_before,
    remaining_after,
):
    from app.db.models import PaidAllowance
    from app.services import portal_access
    from app.services.paid_improvements import PaidImprovementService

    state = {"quantity": initial_quantity, "revision": 7}

    async def fetch(identity):
        body = snapshot(access_revision=state["revision"])
        body["allowances"][0]["quantity"] = state["quantity"]
        return body

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    if consumed_before:
        consumed, _ = await start(quota_sessions, paid_owner, str(uuid4()))
        async with quota_sessions() as db:
            await PaidImprovementService(db).finish(paid_owner, consumed.id, result(consumed.id))
    pending, _ = await start(quota_sessions, paid_owner, str(uuid4()))
    state.update(quantity=updated_quantity, revision=8)
    async with quota_sessions() as db:
        balance = await PaidImprovementService(db).balance(paid_owner)
        assert balance.total == updated_quantity
        assert balance.pending_improvements == 1
    async with quota_sessions() as db:
        finished = await PaidImprovementService(db).finish(
            paid_owner, pending.id, result(pending.id)
        )
        assert finished.status == "succeeded"
        assert finished.result["rate_limit"]["total"] == updated_quantity
        assert finished.result["rate_limit"]["remaining"] == remaining_after
        bucket = (await db.execute(select(PaidAllowance))).scalar_one()
        assert (bucket.quantity, bucket.consumed, bucket.reserved) == (
            updated_quantity,
            consumed_before + 1,
            0,
        )


@pytest.mark.parametrize(
    "text", ["ok", "four", "private prompt " * 20000], ids=["valid", "oversized", "large"]
)
async def test_new_key_cancellation_stores_compact_tombstone_and_replays_original_input(
    paid_api, quota_sessions, paid_owner, monkeypatch, mock_litellm, text
):
    from app.db.models import PaidAllowance, PaidImprovement

    monkeypatch.setattr(settings, "prompt_input_max_chars", 3)
    payload = {
        **request(text).model_dump(),
        "audience_mode": "content",
        "goal": "email",
        "idempotency_key": str(uuid4()),
    }
    response = await paid_api.post("/v1/paid-improvements/cancel", json=payload)
    assert response.status_code == 200
    value = response.json()
    assert value["status"] == "cancelled" and value["original_text"] == ""
    assert (value["audience_mode"], value["goal"]) == ("content", "email")
    async with quota_sessions() as db:
        operation = (await db.execute(select(PaidImprovement))).scalar_one()
        assert operation.bucket_id is None and operation.result is None
        assert operation.request["text"] == ""
        assert len(json.dumps(operation.request)) < 128
        assert (await db.execute(select(PaidAllowance))).scalars().all() == []
    replay = await paid_api.post("/v1/paid-improvements", json=payload)
    assert replay.status_code == 200 and replay.json() == value
    assert (await paid_api.get("/v1/paid-improvements")).json() == [value]
    assert (await paid_api.get(f"/v1/paid-improvements/{value['operation_id']}")).json() == value
    assert (await paid_api.post("/v1/paid-improvements/cancel", json=payload)).json() == value
    for path in ("/v1/paid-improvements", "/v1/paid-improvements/cancel"):
        conflict = await paid_api.post(path, json={**payload, "text": "changed"})
        assert conflict.status_code == 409
    assert mock_litellm.await_count == 0


async def test_existing_key_cancellation_survives_input_limit_reduction(
    quota_sessions, paid_owner, monkeypatch
):
    from app.db.models import PaidAllowance
    from app.services.paid_improvements import PaidImprovementService

    key = str(uuid4())
    operation, _ = await start(quota_sessions, paid_owner, key)
    monkeypatch.setattr(settings, "prompt_input_max_chars", 1)
    async with quota_sessions() as db:
        service = PaidImprovementService(db)
        cancelled = await service.cancel_key(paid_owner, key, request())
        assert cancelled.id == operation.id and cancelled.status == "cancelled"
        late = await service.finish(paid_owner, operation.id, result(operation.id))
        assert late.status == "cancelled" and late.result is None
        bucket = (await db.execute(select(PaidAllowance))).scalar_one()
        assert (bucket.consumed, bucket.reserved) == (0, 0)


async def test_concurrent_same_key_has_one_executor(quota_sessions, paid_owner):
    key = str(uuid4())
    runs = await asyncio.gather(*[start(quota_sessions, paid_owner, key) for _ in range(5)])
    assert sum(fresh for _, fresh in runs) == 1
    assert len({op.id for op, _ in runs}) == 1


async def test_recovery_fences_late_completion_and_releases_once(quota_sessions, paid_owner):
    from app.db.models import PaidAllowance, PaidImprovement
    from app.services.paid_improvements import PaidImprovementService

    first, _ = await start(quota_sessions, paid_owner, str(uuid4()))
    async with quota_sessions() as db:
        operation = await db.get(PaidImprovement, first.id)
        operation.expires_at = datetime.now(UTC) - timedelta(seconds=1)
        await db.commit()
    second, _ = await start(quota_sessions, paid_owner, str(uuid4()))
    async with quota_sessions() as db:
        service = PaidImprovementService(db)
        late = await service.finish(paid_owner, first.id, result(first.id))
        assert late.status == "expired" and late.result is None
        await service.cancel(paid_owner, first.id)
        await service.finish(paid_owner, second.id, result(second.id))
        bucket = (await db.execute(select(PaidAllowance))).scalar_one()
        assert (bucket.consumed, bucket.reserved) == (1, 0)


async def test_failure_and_cancel_release_once(quota_sessions, paid_owner):
    from app.db.models import PaidAllowance
    from app.services.paid_improvements import PaidImprovementService

    op, _ = await start(quota_sessions, paid_owner, str(uuid4()))
    async with quota_sessions() as db:
        service = PaidImprovementService(db)
        await service.fail(paid_owner, op.id)
        await service.fail(paid_owner, op.id)
        await service.cancel(paid_owner, op.id)
    op, _ = await start(quota_sessions, paid_owner, str(uuid4()))
    async with quota_sessions() as db:
        service = PaidImprovementService(db)
        await service.cancel(paid_owner, op.id)
        late = await service.finish(paid_owner, op.id, result(op.id))
        assert late.status == "cancelled" and late.result is None
        bucket = (await db.execute(select(PaidAllowance))).scalar_one()
        assert (bucket.consumed, bucket.reserved) == (0, 0)


async def test_historical_replay_without_package_is_owner_only(
    quota_sessions, paid_owner, monkeypatch
):
    from app.services import portal_access
    from app.services.paid_improvements import PaidImprovementService

    key = str(uuid4())
    op, _ = await start(quota_sessions, paid_owner, key)
    async with quota_sessions() as db:
        await PaidImprovementService(db).finish(paid_owner, op.id, result(op.id))

    async def no_access(identity):
        return snapshot(access_revision=8, grants=[], allowances=[])

    monkeypatch.setattr(portal_access, "fetch_snapshot", no_access)
    replay, fresh = await start(quota_sessions, paid_owner, key, request(installation_id="another"))
    assert not fresh and replay.result["improved_text"] == "validated result"
    async with quota_sessions() as db:
        service = PaidImprovementService(db)
        assert (await service.get(paid_owner, op.id)).status == "succeeded"
        assert [item.id for item in await service.list(paid_owner)] == [op.id]
        foreign = replace(paid_owner, user_id=str(uuid4()))
        with pytest.raises(HTTPException) as error:
            await service.get(foreign, op.id)
        assert error.value.status_code == 404
        assert await service.list(foreign) == []


async def test_refresh_revocation_restore_and_new_package_keep_independent_usage(
    quota_sessions, paid_owner, monkeypatch
):
    from app.services import portal_access

    op, _ = await start(quota_sessions, paid_owner, str(uuid4()))
    from app.services.paid_improvements import PaidImprovementService

    async with quota_sessions() as db:
        await PaidImprovementService(db).finish(paid_owner, op.id, result(op.id))
    state = {"revision": 8, "allowance": ALLOWANCE, "empty": True}

    async def fetch(identity):
        body = snapshot(access_revision=state["revision"])
        body["allowances"][0].update(allowance_id=state["allowance"], quantity=1)
        if state["empty"]:
            body.update(grants=[], allowances=[])
        return body

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    with pytest.raises(HTTPException) as revoked:
        await start(quota_sessions, paid_owner, str(uuid4()))
    assert revoked.value.status_code == 403
    state.update(revision=9, empty=False)
    with pytest.raises(HTTPException) as exhausted:
        await start(quota_sessions, paid_owner, str(uuid4()))
    assert exhausted.value.status_code == 429
    state.update(revision=10, allowance=str(uuid4()))
    new, fresh = await start(quota_sessions, paid_owner, str(uuid4()))
    assert fresh and new.allowance_id != op.allowance_id


@pytest.fixture
def paid_api(client, quota_sessions, paid_owner):
    from app.dependencies import get_db
    from app.main import app
    from app.services.portal_auth import optional_portal_identity

    async def database():
        async with quota_sessions() as db:
            yield db

    app.dependency_overrides[get_db] = database
    app.dependency_overrides[optional_portal_identity] = lambda: paid_owner
    return client


async def test_paid_http_success_replay_history_conflict_and_auth(
    paid_api, mock_litellm, paid_owner
):
    from app.main import app
    from app.services.portal_auth import optional_portal_identity

    key = str(uuid4())
    payload = {**request().model_dump(), "idempotency_key": key}
    first = await paid_api.post("/v1/paid-improvements", json=payload)
    assert first.status_code == 200
    value = first.json()
    assert value["status"] == "succeeded"
    assert value["result"]["improved_text"] == "better result"
    assert datetime.fromisoformat(value["finished_at"]) >= datetime.fromisoformat(
        value["created_at"]
    )
    replay = await paid_api.post("/v1/paid-improvements", json=payload)
    assert replay.json() == value
    assert mock_litellm.await_count == 1
    assert (await paid_api.get("/v1/paid-improvements")).json()[0] == value
    url = f"/v1/paid-improvements/{value['operation_id']}"
    assert (await paid_api.get(url)).json() == value
    conflict = await paid_api.post("/v1/paid-improvements", json={**payload, "text": "changed"})
    assert conflict.status_code == 409
    app.dependency_overrides[optional_portal_identity] = lambda: replace(
        paid_owner, user_id=str(uuid4())
    )
    assert (await paid_api.get(url)).status_code == 404
    assert (await paid_api.post(url + "/cancel")).status_code == 404
    app.dependency_overrides[optional_portal_identity] = lambda: None
    assert (await paid_api.get(url)).status_code == 401
    assert (await paid_api.post("/v1/paid-improvements", json=payload)).status_code == 401


async def test_paid_status_by_key_is_status_only_and_owner_scoped(
    paid_api, quota_sessions, paid_owner
):
    from app.db.models import PaidAllowance
    from app.main import app
    from app.services.paid_improvements import PaidImprovementService
    from app.services.portal_auth import optional_portal_identity

    key = str(uuid4())
    url = f"/v1/paid-improvements/by-key/{key}/status"
    assert (await paid_api.get(url)).status_code == 404
    operation, _ = await start(quota_sessions, paid_owner, key)
    assert (await paid_api.get(url)).json() == {"idempotency_key": key, "status": "pending"}
    async with quota_sessions() as db:
        await PaidImprovementService(db).fail(paid_owner, operation.id)
    assert (await paid_api.get(url)).json() == {"idempotency_key": key, "status": "failed"}
    async with quota_sessions() as db:
        bucket = (await db.execute(select(PaidAllowance))).scalar_one()
        assert (bucket.consumed, bucket.reserved) == (0, 0)
    app.dependency_overrides[optional_portal_identity] = lambda: replace(
        paid_owner, user_id=str(uuid4())
    )
    assert (await paid_api.get(url)).status_code == 404
    app.dependency_overrides[optional_portal_identity] = lambda: None
    assert (await paid_api.get(url)).status_code == 401


@pytest.mark.parametrize(
    ("seconds_until_expiry", "expected_status", "reserved"),
    [(1, "pending", 1), (0, "expired", 0), (-1, "expired", 0)],
)
async def test_paid_status_by_key_releases_expired_reservations(
    paid_api,
    quota_sessions,
    paid_owner,
    monkeypatch,
    seconds_until_expiry,
    expected_status,
    reserved,
):
    from app.db.models import PaidAllowance, PaidImprovement
    from app.services.paid_improvements import PaidImprovementService

    key = str(uuid4())
    operation, _ = await start(quota_sessions, paid_owner, key)
    now = datetime.now(UTC)

    async def fixed_now(self):
        return now

    monkeypatch.setattr(PaidImprovementService, "_now", fixed_now)
    async with quota_sessions() as db:
        saved = await db.get(PaidImprovement, operation.id)
        saved.expires_at = now + timedelta(seconds=seconds_until_expiry)
        await db.commit()

    url = f"/v1/paid-improvements/by-key/{key}/status"
    responses = await asyncio.gather(paid_api.get(url), paid_api.get(url))
    for response in responses:
        assert response.status_code == 200
        assert response.json() == {"idempotency_key": key, "status": expected_status}

    async with quota_sessions() as db:
        saved = await db.get(PaidImprovement, operation.id)
        assert saved.status == expected_status
        assert saved.finished_at == (now if expected_status == "expired" else None)
        assert saved.result is None
        bucket = await db.get(PaidAllowance, saved.bucket_id)
        assert (bucket.consumed, bucket.reserved) == (0, reserved)


async def test_paid_http_inflight_replay_and_cancel_fence(paid_api, monkeypatch):
    from types import SimpleNamespace

    from app.services import paid_improvements

    entered, resume = asyncio.Event(), asyncio.Event()

    async def generate(*args, **kwargs):
        entered.set()
        await resume.wait()
        return SimpleNamespace(
            improved_text="late", changes=["Clearer"], model="test", latency_ms=1
        )

    monkeypatch.setattr(paid_improvements, "improve_text", generate)
    payload = {**request().model_dump(), "idempotency_key": str(uuid4())}
    pending = asyncio.create_task(paid_api.post("/v1/paid-improvements", json=payload))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        replay = await paid_api.post("/v1/paid-improvements", json=payload)
        assert replay.status_code == 202
        cancelled = await paid_api.post("/v1/paid-improvements/cancel", json=payload)
        assert cancelled.json()["status"] == "cancelled"
        resume.set()
        late = await asyncio.wait_for(pending, 5)
        assert late.json()["status"] == "cancelled"
        assert late.json()["result"] is None
    finally:
        resume.set()
        pending.cancel()
        await asyncio.gather(pending, return_exceptions=True)


@pytest.mark.parametrize("invalid", [False, True])
async def test_paid_http_model_failure_refunds_and_replay_never_calls_model(
    paid_api, monkeypatch, invalid
):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from app.services import paid_improvements
    from app.services.errors import UpstreamBadResponseError

    generate = AsyncMock(
        return_value=SimpleNamespace(improved_text=" ", changes=[], model="test", latency_ms=1)
    )
    if not invalid:
        generate.side_effect = UpstreamBadResponseError("bad result")
    monkeypatch.setattr(paid_improvements, "improve_text", generate)
    payload = {**request().model_dump(), "idempotency_key": str(uuid4())}
    first = await paid_api.post("/v1/paid-improvements", json=payload)
    assert first.status_code == 502
    replay = await paid_api.post("/v1/paid-improvements", json=payload)
    assert replay.json()["status"] == "failed"
    assert generate.await_count == 1


@pytest.mark.parametrize(
    ("error_type", "status", "message"),
    [
        ("UpstreamBadResponseError", 502, "provider failure"),
        ("UpstreamAuthError", 503, "provider failure"),
        ("UpstreamRateLimitError", 429, "provider failure"),
        ("UpstreamTimeoutError", 504, "provider failure"),
        ("RuntimeError", 502, "Paid improvement failed"),
    ],
)
async def test_paid_http_failure_proves_committed_terminal_owner_and_key(
    paid_api, monkeypatch, quota_sessions, paid_owner, error_type, status, message
):
    from app.db.models import PaidAllowance
    from app.main import app
    from app.services import errors, paid_improvements
    from app.services.portal_auth import optional_portal_identity

    exception = RuntimeError if error_type == "RuntimeError" else getattr(errors, error_type)

    async def fail_provider(*args, **kwargs):
        raise exception("private internals" if error_type == "RuntimeError" else message)

    monkeypatch.setattr(paid_improvements, "improve_text", fail_provider)
    key = str(uuid4())
    payload = {**request().model_dump(), "idempotency_key": key}
    response = await paid_api.post("/v1/paid-improvements", json=payload)
    assert response.status_code == status
    replay = await paid_api.post("/v1/paid-improvements", json=payload)
    operation_id = replay.json()["operation_id"]
    assert response.json()["detail"] == {
        "code": "paid_operation_terminal",
        "message": message,
        "idempotency_key": key,
        "operation_id": operation_id,
        "status": "failed",
    }
    async with quota_sessions() as db:
        bucket = (await db.execute(select(PaidAllowance))).scalar_one()
        assert (bucket.consumed, bucket.reserved) == (0, 0)
    app.dependency_overrides[optional_portal_identity] = lambda: replace(
        paid_owner, user_id=str(uuid4())
    )
    assert (await paid_api.get(f"/v1/paid-improvements/{operation_id}")).status_code == 404


async def test_failed_commit_never_proves_terminal_state(quota_sessions, paid_owner, monkeypatch):
    from app.services import paid_improvements
    from app.services.errors import UpstreamBadResponseError

    async def fail_provider(*args, **kwargs):
        raise UpstreamBadResponseError("provider failure")

    monkeypatch.setattr(paid_improvements, "improve_text", fail_provider)
    key = str(uuid4())
    async with quota_sessions() as db:
        service = paid_improvements.PaidImprovementService(db)
        op, _ = await service.start(paid_owner, key, request())

        async def rejected_commit():
            raise RuntimeError("commit failed")

        db.commit = rejected_commit
        with pytest.raises(RuntimeError, match="commit failed"):
            await service.execute(paid_owner, op)
    replay, fresh = await start(quota_sessions, paid_owner, key)
    assert not fresh and replay.status == "pending"


@pytest.mark.parametrize(
    ("transition", "commit_applied", "expected_status", "expected_usage"),
    [
        ("finish", True, "succeeded", (1, 0)),
        ("fail", True, "failed", (0, 0)),
        ("fail", False, "pending", (0, 1)),
    ],
)
async def test_paid_http_uncertain_commit_never_emits_terminal_proof(
    paid_api,
    mock_litellm,
    monkeypatch,
    quota_sessions,
    transition,
    commit_applied,
    expected_status,
    expected_usage,
):
    from httpx import ASGITransport, AsyncClient

    from app.db.models import PaidAllowance
    from app.main import app
    from app.services import paid_improvements
    from app.services.errors import UpstreamBadResponseError

    service_type = paid_improvements.PaidImprovementService
    original_transition = getattr(service_type, transition)

    async def ambiguous_transition(self, *args, **kwargs):
        original_commit = self.db.commit

        async def commit():
            if commit_applied:
                await original_commit()
            raise RuntimeError("commit acknowledgement unknown")

        self.db.commit = commit
        try:
            return await original_transition(self, *args, **kwargs)
        finally:
            self.db.commit = original_commit

    monkeypatch.setattr(service_type, transition, ambiguous_transition)
    if transition == "fail":

        async def fail_provider(*args, **kwargs):
            raise UpstreamBadResponseError("provider failure")

        monkeypatch.setattr(paid_improvements, "improve_text", fail_provider)
    key = str(uuid4())
    payload = {**request().model_dump(), "idempotency_key": key}
    async with AsyncClient(
        transport=ASGITransport(app=app, raise_app_exceptions=False), base_url="http://test"
    ) as client:
        response = await client.post("/v1/paid-improvements", json=payload)
    assert response.status_code == 500
    assert "paid_operation_terminal" not in response.text
    replay = await paid_api.post("/v1/paid-improvements", json=payload)
    assert replay.json()["status"] == expected_status
    async with quota_sessions() as db:
        bucket = (await db.execute(select(PaidAllowance))).scalar_one()
        assert (bucket.consumed, bucket.reserved) == expected_usage


async def test_invalid_result_never_consumes_or_becomes_visible(quota_sessions, paid_owner):
    from app.db.models import PaidAllowance
    from app.services.paid_improvements import PaidImprovementService

    op, _ = await start(quota_sessions, paid_owner, str(uuid4()))
    async with quota_sessions() as db:
        service = PaidImprovementService(db)
        with pytest.raises(ValueError):
            await service.finish(
                paid_owner, op.id, ImproveResponse(request_id=op.id, improved_text=" ")
            )
        await service.fail(paid_owner, op.id)
        bucket = (await db.execute(select(PaidAllowance))).scalar_one()
        assert (bucket.consumed, bucket.reserved) == (0, 0)


async def test_paid_limits_follow_reserved_and_spent_units(
    paid_api, mock_litellm, quota_sessions, paid_owner
):
    initial = await paid_api.get("/v1/paid-limits")
    assert initial.status_code == 200
    assert initial.json()["remaining"] == 1
    op, _ = await start(quota_sessions, paid_owner, str(uuid4()))
    reserved = (await paid_api.get("/v1/paid-limits")).json()
    assert reserved["remaining"] == 0 and reserved["pending_improvements"] == 1
    assert reserved["exhausted"] is False
    from app.services.paid_improvements import PaidImprovementService

    async with quota_sessions() as db:
        completed = await PaidImprovementService(db).finish(paid_owner, op.id, result(op.id))
        assert completed.result["rate_limit"]["quota_source"] == "paid"
    spent = (await paid_api.get("/v1/paid-limits")).json()
    assert spent["remaining"] == 0 and spent["exhausted"] is True


async def test_completion_crossing_lease_while_locking_cannot_publish(quota_sessions, paid_owner):
    from app.db.models import PaidAllowance, PaidImprovement
    from app.services.paid_improvements import PaidImprovementService

    op, _ = await start(quota_sessions, paid_owner, str(uuid4()))
    async with quota_sessions() as db:
        saved = await db.get(PaidImprovement, op.id)
        deadline = datetime.now(UTC) + timedelta(seconds=0.15)
        saved.expires_at = deadline
        await db.commit()
        refresh = db.refresh

        async def slow_lock(instance, *args, **kwargs):
            await refresh(instance, *args, **kwargs)
            if kwargs.get("with_for_update"):
                await asyncio.sleep(max(0, (deadline - datetime.now(UTC)).total_seconds()) + 0.02)

        db.refresh = slow_lock
        completed = await PaidImprovementService(db).finish(paid_owner, op.id, result(op.id))
        assert completed.status == "expired" and completed.result is None
        bucket = (await db.execute(select(PaidAllowance))).scalar_one()
        assert (bucket.consumed, bucket.reserved) == (0, 0)


async def test_lost_commit_acknowledgement_keeps_saved_success_and_one_charge(
    quota_sessions, paid_owner, mock_litellm
):
    from app.db.models import PaidAllowance
    from app.services.paid_improvements import PaidImprovementService

    key = str(uuid4())
    async with quota_sessions() as db:
        service = PaidImprovementService(db)
        op, _ = await service.start(paid_owner, key, request())
        commit = db.commit
        lose_ack = True

        async def ambiguous_commit():
            nonlocal lose_ack
            await commit()
            if lose_ack:
                lose_ack = False
                raise RuntimeError("commit acknowledgement lost")

        db.commit = ambiguous_commit
        with pytest.raises(RuntimeError, match="acknowledgement lost"):
            await service.execute(paid_owner, op)
    replay, fresh = await start(quota_sessions, paid_owner, key)
    assert not fresh and replay.status == "succeeded"
    assert replay.result["improved_text"] == "better result"
    async with quota_sessions() as db:
        bucket = (await db.execute(select(PaidAllowance))).scalar_one()
        assert (bucket.consumed, bucket.reserved) == (1, 0)


async def test_provider_retries_do_not_create_more_charges(paid_api, mock_litellm, quota_sessions):
    from copy import deepcopy

    from app.db.models import PaidAllowance

    good = mock_litellm.return_value
    empty = deepcopy(good)
    empty.choices[0].message.content = ""
    mock_litellm.side_effect = [empty, good]
    response = await paid_api.post(
        "/v1/paid-improvements", json={**request().model_dump(), "idempotency_key": str(uuid4())}
    )
    assert response.status_code == 200 and response.json()["status"] == "succeeded"
    assert mock_litellm.await_count == 2
    async with quota_sessions() as db:
        bucket = (await db.execute(select(PaidAllowance))).scalar_one()
        assert (bucket.consumed, bucket.reserved) == (1, 0)


async def test_history_cursor_keeps_results_with_equal_timestamps(quota_sessions, paid_owner):
    from app.db.models import PaidImprovement
    from app.services.paid_improvements import PaidImprovementService

    ids = []
    for _ in range(3):
        op, _ = await start(quota_sessions, paid_owner, str(uuid4()))
        ids.append(op.id)
        async with quota_sessions() as db:
            await PaidImprovementService(db).cancel(paid_owner, op.id)
    same = datetime(2026, 12, 1, tzinfo=UTC)
    async with quota_sessions() as db:
        for operation_id in ids:
            (await db.get(PaidImprovement, operation_id)).created_at = same
        await db.commit()
        service = PaidImprovementService(db)
        first = await service.list(paid_owner, 2)
        rest = await service.list(paid_owner, 2, first[-1].created_at, first[-1].id)
        assert len(first) == 2 and len(rest) == 1
        assert {op.id for op in first + rest} == set(ids)


async def test_key_cancellation_fences_request_still_fetching_authority(
    quota_sessions, paid_owner, monkeypatch
):
    from app.db.models import PaidAllowance
    from app.services import portal_access
    from app.services.paid_improvements import PaidImprovementService

    entered, resume = asyncio.Event(), asyncio.Event()
    original = portal_access.fetch_snapshot

    async def delayed(identity):
        value = await original(identity)
        entered.set()
        await resume.wait()
        return value

    monkeypatch.setattr(portal_access, "fetch_snapshot", delayed)
    key = str(uuid4())
    pending = asyncio.create_task(start(quota_sessions, paid_owner, key))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        async with quota_sessions() as db:
            cancelled = await PaidImprovementService(db).cancel_key(paid_owner, key, request())
            assert cancelled.status == "cancelled"
        resume.set()
        operation, fresh = await asyncio.wait_for(pending, 5)
        assert not fresh and operation.status == "cancelled"
        async with quota_sessions() as db:
            assert (await db.execute(select(PaidAllowance))).scalars().all() == []
    finally:
        resume.set()
        pending.cancel()
        await asyncio.gather(pending, return_exceptions=True)


async def test_cancel_during_portal_fetch_survives_rolling_text_limit_decrease(
    paid_api, quota_sessions, paid_owner, monkeypatch, mock_litellm
):
    from app.db.models import PaidAllowance, PaidImprovement
    from app.services import portal_access

    text = "private prompt " * 100
    monkeypatch.setattr(settings, "prompt_input_max_chars", len(text))
    entered, resume = asyncio.Event(), asyncio.Event()
    original = portal_access.fetch_snapshot

    async def delayed(identity):
        value = await original(identity)
        entered.set()
        await resume.wait()
        return value

    monkeypatch.setattr(portal_access, "fetch_snapshot", delayed)
    payload = {**request(text).model_dump(), "idempotency_key": str(uuid4())}
    pending = asyncio.create_task(paid_api.post("/v1/paid-improvements", json=payload))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        monkeypatch.setattr(settings, "prompt_input_max_chars", 3)
        cancelled = await paid_api.post("/v1/paid-improvements/cancel", json=payload)
        assert cancelled.status_code == 200
        value = cancelled.json()
        assert value["status"] == "cancelled" and value["original_text"] == ""
        # Observe the committed fence before the old instance resumes admission.
        async with quota_sessions() as db:
            operation = (await db.execute(select(PaidImprovement))).scalar_one()
            assert operation.status == "cancelled" and operation.request["text"] == ""
            assert len(json.dumps(operation.request)) < 128
            assert operation.bucket_id is None
            assert (await db.execute(select(PaidAllowance))).scalars().all() == []
        resume.set()
        late = await asyncio.wait_for(pending, 5)
        assert late.status_code == 200 and late.json() == value
        async with quota_sessions() as db:
            assert (await db.execute(select(PaidAllowance))).scalars().all() == []
        assert mock_litellm.await_count == 0
    finally:
        resume.set()
        pending.cancel()
        await asyncio.gather(pending, return_exceptions=True)


async def test_login_only_capability_is_distinct_from_paid_outage_and_keeps_replay(
    paid_api, paid_owner, quota_sessions, monkeypatch
):
    from app.services.paid_improvements import PaidImprovementService

    key = str(uuid4())
    op, _ = await start(quota_sessions, paid_owner, key)
    async with quota_sessions() as db:
        await PaidImprovementService(db).finish(paid_owner, op.id, result(op.id))
    monkeypatch.setattr(settings, "portal_paid_access_enabled", False)
    for path in ("/v1/paid-access", "/v1/paid-limits"):
        response = await paid_api.get(path)
        assert response.status_code == 503
        assert response.json()["detail"]["code"] == "paid_access_disabled"
    replay = await paid_api.post(
        "/v1/paid-improvements", json={**request().model_dump(), "idempotency_key": key}
    )
    assert replay.status_code == 200 and replay.json()["status"] == "succeeded"


async def test_exhaustion_refusal_retires_key_before_client_can_discard_it(
    paid_api, mock_litellm, quota_sessions, paid_owner
):
    from app.db.models import PaidImprovement

    assert (
        await paid_api.post(
            "/v1/paid-improvements",
            json={**request().model_dump(), "idempotency_key": str(uuid4())},
        )
    ).status_code == 200
    key = str(uuid4())
    payload = {**request().model_dump(), "idempotency_key": key}
    response = await paid_api.post("/v1/paid-improvements", json=payload)
    assert response.status_code == 429
    assert response.json()["detail"] == {
        "code": "paid_admission_refused",
        "key_retired": True,
        "idempotency_key": key,
        "message": "Purchased improvement quota exhausted or reserved",
    }
    replay = await paid_api.post("/v1/paid-improvements", json=payload)
    assert replay.status_code == 200 and replay.json()["status"] == "cancelled"
    async with quota_sessions() as db:
        op = (
            await db.execute(select(PaidImprovement).where(PaidImprovement.idempotency_key == key))
        ).scalar_one()
        assert op.bucket_id is None and op.result is None
    assert mock_litellm.await_count == 1


async def test_retired_refusal_fences_a_delayed_admission_after_capacity_is_freed(
    quota_sessions, paid_owner, monkeypatch
):
    from app.db.models import PaidAllowance
    from app.services import portal_access
    from app.services.paid_improvements import PaidImprovementService

    reserved, _ = await start(quota_sessions, paid_owner, str(uuid4()))
    entered, resume = asyncio.Event(), asyncio.Event()
    fetch = portal_access.fetch_snapshot
    first = True

    async def delayed(identity):
        nonlocal first
        value = await fetch(identity)
        if first:
            first = False
            entered.set()
            await resume.wait()
        return value

    monkeypatch.setattr(portal_access, "fetch_snapshot", delayed)
    key = str(uuid4())
    pending = asyncio.create_task(start(quota_sessions, paid_owner, key))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        with pytest.raises(HTTPException) as refused:
            await start(quota_sessions, paid_owner, key)
        assert refused.value.detail["key_retired"] is True
        async with quota_sessions() as db:
            await PaidImprovementService(db).cancel(paid_owner, reserved.id)
        resume.set()
        operation, fresh = await asyncio.wait_for(pending, 5)
        assert not fresh and operation.status == "cancelled"
        async with quota_sessions() as db:
            bucket = (await db.execute(select(PaidAllowance))).scalar_one()
            assert (bucket.consumed, bucket.reserved) == (0, 0)
    finally:
        resume.set()
        pending.cancel()
        await asyncio.gather(pending, return_exceptions=True)


async def test_admission_refusal_replays_existing_operation_instead_of_retiring_it(
    quota_sessions, paid_owner, monkeypatch
):
    from app.services import portal_access

    entered, resume = asyncio.Event(), asyncio.Event()
    fetch = portal_access.fetch_snapshot
    first = True

    async def delayed_denial(identity):
        nonlocal first
        if first:
            first = False
            entered.set()
            await resume.wait()
            return snapshot(access_revision=8, grants=[], allowances=[])
        return await fetch(identity)

    monkeypatch.setattr(portal_access, "fetch_snapshot", delayed_denial)
    key = str(uuid4())
    pending = asyncio.create_task(start(quota_sessions, paid_owner, key))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        accepted, fresh = await start(quota_sessions, paid_owner, key)
        assert fresh
        resume.set()
        replay, fresh = await asyncio.wait_for(pending, 5)
        assert not fresh and replay.id == accepted.id and replay.status == "pending"
    finally:
        resume.set()
        pending.cancel()
        await asyncio.gather(pending, return_exceptions=True)


async def test_length_refusal_retires_key_with_compact_fence(
    paid_api, quota_sessions, monkeypatch, mock_litellm
):
    from app.db.models import PaidAllowance, PaidImprovement

    monkeypatch.setattr(settings, "prompt_input_max_chars", 3)
    payload = {**request("private oversized prompt").model_dump(), "idempotency_key": str(uuid4())}
    response = await paid_api.post("/v1/paid-improvements", json=payload)
    assert response.status_code == 422
    assert response.json()["detail"]["key_retired"] is True
    async with quota_sessions() as db:
        fence = (await db.execute(select(PaidImprovement))).scalar_one()
        assert fence.bucket_id is None and fence.request["text"] == ""
        assert len(json.dumps(fence.request)) < 128
        assert (await db.execute(select(PaidAllowance))).scalars().all() == []
    replay = await paid_api.post("/v1/paid-improvements", json=payload)
    assert replay.status_code == 200 and replay.json()["status"] == "cancelled"
    assert mock_litellm.await_count == 0


async def test_lower_limit_refusal_rechecks_concurrently_accepted_key(
    quota_sessions, paid_owner, monkeypatch
):
    from app.services.paid_improvements import PaidImprovementService

    entered, resume = asyncio.Event(), asyncio.Event()
    lookup = PaidImprovementService._key
    first = True

    async def delayed_lookup(self, identity, key):
        nonlocal first
        operation = await lookup(self, identity, key)
        if first:
            first = False
            entered.set()
            await resume.wait()
        return operation

    monkeypatch.setattr(PaidImprovementService, "_key", delayed_lookup)
    key = str(uuid4())
    pending = asyncio.create_task(start(quota_sessions, paid_owner, key))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        accepted, fresh = await start(quota_sessions, paid_owner, key)
        assert fresh
        monkeypatch.setattr(settings, "prompt_input_max_chars", 1)
        resume.set()
        replay, fresh = await asyncio.wait_for(pending, 5)
        assert not fresh and replay.id == accepted.id and replay.status == "pending"
    finally:
        resume.set()
        pending.cancel()
        await asyncio.gather(pending, return_exceptions=True)


@pytest.mark.parametrize(
    "field", ["text", "installation_id", "client", "client_version", "site", "page_url"]
)
async def test_nul_request_fields_retire_without_jsonb_failure_or_reservation(
    paid_api, quota_sessions, mock_litellm, field
):
    from app.db.models import PaidAllowance, PaidImprovement

    payload = {**request().model_dump(), field: "private\x00value", "idempotency_key": str(uuid4())}
    response = await paid_api.post("/v1/paid-improvements", json=payload)
    assert response.status_code == 422
    assert response.json()["detail"]["key_retired"] is True
    async with quota_sessions() as db:
        fence = (await db.execute(select(PaidImprovement))).scalar_one()
        assert fence.bucket_id is None and fence.request["text"] == ""
        assert "private" not in json.dumps(fence.request)
        assert "\\u0000" not in json.dumps(fence.request)
        assert (await db.execute(select(PaidAllowance))).scalars().all() == []
    replay = await paid_api.post("/v1/paid-improvements", json=payload)
    assert replay.status_code == 200 and replay.json()["status"] == "cancelled"
    assert mock_litellm.await_count == 0


async def test_existing_key_replays_before_nul_metadata_validation(quota_sessions, paid_owner):
    key = str(uuid4())
    accepted, _ = await start(quota_sessions, paid_owner, key)
    replay, fresh = await start(
        quota_sessions, paid_owner, key, request(installation_id="device\x00replacement")
    )
    assert not fresh and replay.id == accepted.id


@pytest.mark.parametrize("client_ts", ["1e400", "-1e400", "NaN"])
async def test_nonfinite_client_timestamp_is_not_persisted(
    paid_api, quota_sessions, mock_litellm, client_ts
):
    from app.db.models import PaidImprovement

    payload = {**request().model_dump(), "idempotency_key": str(uuid4())}
    body = json.dumps(payload).replace('"client_ts": null', f'"client_ts": {client_ts}')
    response = await paid_api.post(
        "/v1/paid-improvements", content=body, headers={"Content-Type": "application/json"}
    )
    assert response.status_code == 200
    async with quota_sessions() as db:
        operation = (await db.execute(select(PaidImprovement))).scalar_one()
        assert "client_ts" not in operation.request
    replay = await paid_api.post("/v1/paid-improvements", json=payload)
    assert replay.json() == response.json()
    assert mock_litellm.await_count == 1


async def test_compact_fence_cap_is_atomic_and_keeps_known_operations_available(
    quota_sessions, paid_owner, monkeypatch
):
    from app.db.models import PaidImprovement
    from app.services.paid_improvements import PaidImprovementService

    monkeypatch.setattr(settings, "paid_compact_fence_limit", 2, raising=False)
    accepted_key = str(uuid4())
    accepted, _ = await start(quota_sessions, paid_owner, accepted_key)

    async def cancel_unseen():
        key = str(uuid4())
        async with quota_sessions() as db:
            try:
                return await PaidImprovementService(db).cancel_key(paid_owner, key, request())
            except HTTPException as error:
                assert error.status_code == 429
                assert error.detail["code"] == "paid_fence_capacity_exhausted"
                assert error.detail.get("key_retired") is not True
                return None

    outcomes = await asyncio.gather(*(cancel_unseen() for _ in range(6)))
    fences = [operation for operation in outcomes if operation is not None]
    assert len(fences) == 2
    async with quota_sessions() as db:
        stored = (await db.execute(select(PaidImprovement))).scalars().all()
        assert len(stored) == 3
        service = PaidImprovementService(db)
        assert (await service.get(paid_owner, accepted.id)).status == "pending"
        assert len(await service.list(paid_owner)) == 3
        assert (await service.cancel_key(paid_owner, accepted_key, request())).status == "cancelled"
        assert (
            await service.cancel_key(paid_owner, fences[0].idempotency_key, request())
        ).id == fences[0].id
    replay, fresh = await start(quota_sessions, paid_owner, accepted_key)
    assert not fresh and replay.id == accepted.id
    # The cap applies only to compact fences; paid capacity remains usable.
    replacement, fresh = await start(quota_sessions, paid_owner, str(uuid4()))
    assert fresh and replacement.status == "pending"


@pytest.mark.parametrize("refusal", ["length", "nul", "denied", "exhausted"])
async def test_refusal_at_fence_cap_has_no_false_retirement_proof(
    paid_api, quota_sessions, paid_owner, monkeypatch, refusal
):
    from app.db.models import PaidImprovement
    from app.services import portal_access
    from app.services.paid_improvements import PaidImprovementService

    monkeypatch.setattr(settings, "paid_compact_fence_limit", 1, raising=False)
    async with quota_sessions() as db:
        await PaidImprovementService(db).cancel_key(paid_owner, str(uuid4()), request())
    req = request()
    if refusal == "length":
        monkeypatch.setattr(settings, "prompt_input_max_chars", 1)
    elif refusal == "nul":
        req = request("private\x00text")
    elif refusal == "denied":

        async def no_access(identity):
            return snapshot(access_revision=8, grants=[], allowances=[])

        monkeypatch.setattr(portal_access, "fetch_snapshot", no_access)
    else:
        await start(quota_sessions, paid_owner, str(uuid4()))
    key = str(uuid4())
    response = await paid_api.post(
        "/v1/paid-improvements", json={**req.model_dump(), "idempotency_key": key}
    )
    assert response.status_code == 429
    assert response.json()["detail"]["code"] == "paid_fence_capacity_exhausted"
    assert response.json()["detail"].get("key_retired") is not True
    async with quota_sessions() as db:
        assert (
            await db.execute(select(PaidImprovement).where(PaidImprovement.idempotency_key == key))
        ).scalar_one_or_none() is None

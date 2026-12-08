"""Final debit and reliable, fenced Portal delivery on real PostgreSQL."""

import asyncio
import json
from datetime import timedelta
from uuid import uuid4

import httpx
import pytest
from sqlalchemy import select, update

from app.config import settings
from app.services.paid_improvements import PaidImprovementService
from tests.test_paid_improvements import paid_owner as _paid_owner
from tests.test_paid_improvements import result, start

paid_owner = _paid_owner


async def events(sessions):
    from app.db.models import AllowanceExhaustionOutbox

    async with sessions() as db:
        return (await db.scalars(select(AllowanceExhaustionOutbox))).all()


async def exhausted(sessions, owner):
    operation, _ = await start(sessions, owner, str(uuid4()))
    async with sessions() as db:
        await PaidImprovementService(db).finish(owner, operation.id, result(operation.id))
    return operation


async def test_last_success_creates_one_durable_event_with_original_tuple(
    quota_sessions, paid_owner
):
    operation = await exhausted(quota_sessions, paid_owner)
    async with quota_sessions() as db:
        await PaidImprovementService(db).finish(paid_owner, operation.id, result(operation.id))
        await PaidImprovementService(db).cancel(paid_owner, operation.id)
    rows = await events(quota_sessions)
    assert len(rows) == 1
    payload = rows[0].payload
    assert payload == {
        "schema_version": 1,
        "event_type": "allowance_exhausted",
        "tenant_id": "anytoolai",
        "region": "ru",
        "user_id": paid_owner.user_id,
        "allowance_id": operation.allowance_id,
        "product_id": "prompt_optimizer",
        "metric_key": "prompt_optimizer.improvements",
        "unit": "improvement",
        "quantity": 1,
        "occurred_at": rows[0].payload["occurred_at"],
    }
    assert payload["occurred_at"].endswith(("Z", "+00:00"))
    assert rows[0].state == "pending"


@pytest.mark.parametrize("terminal", ["fail", "cancel", "expire"])
async def test_reserving_last_unit_and_unsuccessful_terminal_never_emit(
    quota_sessions,
    paid_owner,
    terminal,
):
    from app.db.models import PaidImprovement

    operation, _ = await start(quota_sessions, paid_owner, str(uuid4()))
    assert await events(quota_sessions) == []
    async with quota_sessions() as db:
        service = PaidImprovementService(db)
        if terminal == "expire":
            await db.execute(
                update(PaidImprovement).values(
                    expires_at=operation.created_at - timedelta(seconds=1)
                )
            )
            await db.commit()
            await service.finish(paid_owner, operation.id, result(operation.id))
        else:
            await getattr(service, terminal)(paid_owner, operation.id)
    assert await events(quota_sessions) == []


async def test_outbox_failure_rolls_back_result_and_debit(quota_sessions, paid_owner, monkeypatch):
    from app.db.models import PaidAllowance
    from app.services import allowance_exhaustions

    operation, _ = await start(quota_sessions, paid_owner, str(uuid4()))

    async def unavailable(*args):
        raise RuntimeError("outbox unavailable")

    monkeypatch.setattr(allowance_exhaustions, "enqueue_exhaustion", unavailable)
    async with quota_sessions() as db:
        with pytest.raises(RuntimeError, match="outbox unavailable"):
            await PaidImprovementService(db).finish(paid_owner, operation.id, result(operation.id))
    async with quota_sessions() as db:
        bucket = (await db.scalars(select(PaidAllowance))).one()
        operation = await PaidImprovementService(db).get(paid_owner, operation.id)
        assert operation.status == "pending" and operation.result is None
        assert (bucket.consumed, bucket.reserved) == (0, 1)


@pytest.fixture
def delivery_config(monkeypatch, paid_owner):
    monkeypatch.setattr(settings, "portal_api_url", "https://portal.test")
    monkeypatch.setattr(settings, "portal_service_key", "forward-test-key")


async def make_due(sessions):
    from sqlalchemy import func

    from app.db.models import AllowanceExhaustionOutbox

    async with sessions() as db:
        await db.execute(
            update(AllowanceExhaustionOutbox).values(
                next_attempt_at=func.clock_timestamp() - timedelta(seconds=1),
                lease_until=func.clock_timestamp() - timedelta(seconds=1),
            )
        )
        await db.commit()


async def test_lost_ack_and_restart_redeliver_identical_event_without_new_debit(
    quota_sessions,
    paid_owner,
    delivery_config,
):
    from app.db.models import PaidAllowance
    from app.services.allowance_exhaustions import ExhaustionDispatcher

    await exhausted(quota_sessions, paid_owner)
    received = []

    async def portal(request):
        assert request.url == "https://portal.test/internal/v1/allowance-exhaustions"
        assert request.headers["authorization"] == "Bearer forward-test-key"
        received.append(json.loads(request.content))
        if len(received) == 1:
            # Portal durably accepted the event, but its ACK never reached us.
            raise httpx.ReadTimeout("lost ACK")
        return httpx.Response(204)

    async with httpx.AsyncClient(transport=httpx.MockTransport(portal)) as http:
        assert await ExhaustionDispatcher(quota_sessions, http).deliver_one()
        row = (await events(quota_sessions))[0]
        assert row.state == "pending" and row.attempt_count == 1
        assert not await ExhaustionDispatcher(quota_sessions, http).deliver_one()
        await make_due(quota_sessions)
        assert await ExhaustionDispatcher(quota_sessions, http).deliver_one()
        assert not await ExhaustionDispatcher(quota_sessions, http).deliver_one()
    assert len(received) == 2 and received[0] == received[1]
    assert (await events(quota_sessions))[0].state == "delivered"
    async with quota_sessions() as db:
        bucket = (await db.scalars(select(PaidAllowance))).one()
        assert (bucket.consumed, bucket.reserved) == (1, 0)


@pytest.mark.parametrize(
    "status,state",
    [
        (429, "pending"),
        (503, "pending"),
        (401, "parked"),
        (403, "parked"),
        (422, "parked"),
        (302, "parked"),
        (200, "parked"),
    ],
)
async def test_delivery_retries_transient_errors_and_parks_other_refusals(
    quota_sessions,
    paid_owner,
    delivery_config,
    status,
    state,
):
    from app.services.allowance_exhaustions import ExhaustionDispatcher

    await exhausted(quota_sessions, paid_owner)
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lambda req: httpx.Response(status))
    ) as http:
        assert await ExhaustionDispatcher(quota_sessions, http).deliver_one()
    row = (await events(quota_sessions))[0]
    assert row.state == state and row.attempt_count == 1
    assert row.last_error == f"http_{status}"


async def test_crashed_claim_is_recovered_and_old_ack_cannot_clear_new_claim(
    quota_sessions,
    paid_owner,
    delivery_config,
):
    from app.services.allowance_exhaustions import ExhaustionDispatcher

    await exhausted(quota_sessions, paid_owner)
    async with httpx.AsyncClient() as http:
        dispatcher = ExhaustionDispatcher(quota_sessions, http)
        first = await dispatcher.claim()
        assert first is not None
        assert await dispatcher.claim() is None
        await make_due(quota_sessions)
        second = await dispatcher.claim()
        assert second.token != first.token
        assert second.payload == first.payload
        assert not await dispatcher.acknowledge(first, 204)
        assert await dispatcher.acknowledge(second, 204)
    row = (await events(quota_sessions))[0]
    assert row.state == "delivered" and row.attempt_count == 2


async def test_concurrent_dispatchers_do_not_send_live_claim_twice(
    quota_sessions,
    paid_owner,
    delivery_config,
):
    from app.services.allowance_exhaustions import ExhaustionDispatcher

    await exhausted(quota_sessions, paid_owner)
    entered, release = asyncio.Event(), asyncio.Event()
    received = []

    async def portal(request):
        received.append(json.loads(request.content))
        entered.set()
        await release.wait()
        return httpx.Response(204)

    async with httpx.AsyncClient(transport=httpx.MockTransport(portal)) as http:
        first = asyncio.create_task(ExhaustionDispatcher(quota_sessions, http).deliver_one())
        await entered.wait()
        assert not await ExhaustionDispatcher(quota_sessions, http).deliver_one()
        release.set()
        await first
    assert len(received) == 1


async def test_dispatcher_never_claims_another_configured_owner(
    quota_sessions,
    paid_owner,
    delivery_config,
    monkeypatch,
):
    from app.services.allowance_exhaustions import ExhaustionDispatcher

    await exhausted(quota_sessions, paid_owner)
    monkeypatch.setattr(settings, "portal_consumer_id", "another-consumer")
    async with httpx.AsyncClient() as http:
        assert await ExhaustionDispatcher(quota_sessions, http).claim() is None


async def test_lifespan_starts_and_stops_enabled_dispatcher(monkeypatch):
    from app import main
    from app.services import allowance_exhaustions

    started, stopped = asyncio.Event(), asyncio.Event()
    clients = []

    async def worker(dispatcher):
        clients.append(dispatcher.http)
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            assert not dispatcher.http.is_closed
            stopped.set()

    monkeypatch.setattr(settings, "portal_exhaustion_delivery_enabled", True)
    monkeypatch.setattr(allowance_exhaustions, "run_exhaustion_dispatcher", worker)
    # Logging setup replaces global handlers; it is unrelated to worker custody
    # and would leak into other tests' caplog capture.
    monkeypatch.setattr(main, "setup_logging", lambda: None)
    monkeypatch.setattr(main, "setup_file_logging", lambda: None)
    async with main.lifespan(main.app):
        await asyncio.wait_for(started.wait(), timeout=1)
        assert not stopped.is_set()
    assert stopped.is_set()
    assert clients[0].is_closed


async def test_lifespan_refuses_startup_when_dispatcher_ca_file_is_missing(monkeypatch, tmp_path):
    from app import main

    monkeypatch.setattr(settings, "portal_exhaustion_delivery_enabled", True)
    monkeypatch.setenv("SSL_CERT_FILE", str(tmp_path / "missing-ca.pem"))
    monkeypatch.setattr(main, "setup_logging", lambda: None)
    monkeypatch.setattr(main, "setup_file_logging", lambda: None)
    with pytest.raises(FileNotFoundError):
        async with main.lifespan(main.app):
            pytest.fail("API reported startup success before dispatcher initialization")


async def test_disabled_dispatcher_does_not_initialize_tls(monkeypatch, tmp_path):
    from app import main

    monkeypatch.setattr(settings, "portal_exhaustion_delivery_enabled", False)
    monkeypatch.setenv("SSL_CERT_FILE", str(tmp_path / "missing-ca.pem"))
    monkeypatch.setattr(main, "setup_logging", lambda: None)
    monkeypatch.setattr(main, "setup_file_logging", lambda: None)
    async with main.lifespan(main.app):
        pass


async def test_concurrent_last_finalization_commits_one_debit_and_event(quota_sessions, paid_owner):
    from app.db.models import PaidAllowance

    operation, _ = await start(quota_sessions, paid_owner, str(uuid4()))

    async def finish():
        async with quota_sessions() as db:
            return await PaidImprovementService(db).finish(
                paid_owner, operation.id, result(operation.id)
            )

    finished = await asyncio.gather(finish(), finish())
    assert all(item.status == "succeeded" for item in finished)
    assert len(await events(quota_sessions)) == 1
    async with quota_sessions() as db:
        bucket = (await db.scalars(select(PaidAllowance))).one()
        assert (bucket.consumed, bucket.reserved) == (1, 0)


async def test_new_package_preserves_historical_usage_and_creates_no_false_event(
    quota_sessions,
    paid_owner,
    monkeypatch,
):
    from app.services import portal_access
    from app.services.portal_usage import read_usage
    from tests.test_portal_access import snapshot

    original = await exhausted(quota_sessions, paid_owner)
    original_event = (await events(quota_sessions))[0].payload
    new_allowance = str(uuid4())

    async def fetch(identity):
        body = snapshot(access_revision=8)
        body["allowances"][0].update(allowance_id=new_allowance, quantity=10)
        return body

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    pending, _ = await start(quota_sessions, paid_owner, str(uuid4()))
    assert len(await events(quota_sessions)) == 1
    async with quota_sessions() as db:
        usage = await read_usage(db, paid_owner.user_id, [original.allowance_id, new_allowance])
    assert [
        (
            item["quantity"],
            item["successful_used"],
            item["reserved"],
            item["remaining"],
            item["available"],
        )
        for item in usage["items"]
    ] == [
        (1, 1, 0, 0, 0),
        (10, 0, 1, 10, 9),
    ]
    async with quota_sessions() as db:
        await PaidImprovementService(db).cancel(paid_owner, pending.id)
    assert (await events(quota_sessions))[0].payload == original_event


async def test_lost_success_commit_ack_preserves_single_event_and_result(
    quota_sessions, paid_owner, monkeypatch
):
    from app.db.models import PaidAllowance

    operation, _ = await start(quota_sessions, paid_owner, str(uuid4()))
    async with quota_sessions() as db:
        commit = db.commit

        async def lost_ack():
            await commit()
            raise OSError("commit acknowledgement lost")

        monkeypatch.setattr(db, "commit", lost_ack)
        with pytest.raises(OSError, match="acknowledgement lost"):
            await PaidImprovementService(db).finish(paid_owner, operation.id, result(operation.id))
    async with quota_sessions() as db:
        replay = await PaidImprovementService(db).finish(
            paid_owner, operation.id, result(operation.id)
        )
        assert replay.status == "succeeded"
        bucket = (await db.scalars(select(PaidAllowance))).one()
        assert (bucket.consumed, bucket.reserved) == (1, 0)
    assert len(await events(quota_sessions)) == 1


async def test_last_two_successes_finish_concurrently_and_emit_only_final_edge(
    quota_sessions,
    paid_owner,
    monkeypatch,
):
    from app.db.models import PaidAllowance
    from app.services import portal_access
    from tests.test_portal_access import snapshot

    async def fetch(identity):
        body = snapshot()
        body["allowances"][0]["quantity"] = 2
        return body

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    operations = [await start(quota_sessions, paid_owner, str(uuid4())) for _ in range(2)]

    async def finish(operation):
        async with quota_sessions() as db:
            await PaidImprovementService(db).finish(paid_owner, operation.id, result(operation.id))

    await asyncio.gather(*(finish(operation) for operation, _ in operations))
    rows = await events(quota_sessions)
    assert len(rows) == 1 and rows[0].payload["quantity"] == 2
    async with quota_sessions() as db:
        bucket = (await db.scalars(select(PaidAllowance))).one()
        assert (bucket.consumed, bucket.reserved) == (2, 0)


async def test_quantity_shrink_already_at_limit_never_fabricates_exhaustion_edge(
    quota_sessions,
    paid_owner,
    monkeypatch,
):
    from app.services import portal_access
    from tests.test_portal_access import snapshot

    state = {"quantity": 2, "revision": 7}

    async def fetch(identity):
        body = snapshot(access_revision=state["revision"])
        body["allowances"][0]["quantity"] = state["quantity"]
        return body

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    await exhausted(quota_sessions, paid_owner)  # One of two units used.
    pending, _ = await start(quota_sessions, paid_owner, str(uuid4()))
    state.update(quantity=1, revision=8)
    async with quota_sessions() as db:
        await PaidImprovementService(db).balance(paid_owner)
        await PaidImprovementService(db).finish(paid_owner, pending.id, result(pending.id))
    assert await events(quota_sessions) == []


async def test_expired_claim_cannot_ack_without_a_replacement(
    quota_sessions, paid_owner, delivery_config
):
    from app.services.allowance_exhaustions import ExhaustionDispatcher

    await exhausted(quota_sessions, paid_owner)
    async with httpx.AsyncClient() as http:
        dispatcher = ExhaustionDispatcher(quota_sessions, http)
        claim = await dispatcher.claim()
        await make_due(quota_sessions)
        assert not await dispatcher.acknowledge(claim, 204)
    assert (await events(quota_sessions))[0].state == "pending"

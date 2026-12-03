import asyncio
import copy
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta

import pytest
from fastapi import HTTPException

from app.config import settings
from app.services.portal_auth import PortalIdentity

USER = "11111111-1111-4111-8111-111111111111"
ALLOWANCE = "22222222-2222-4222-8222-222222222222"


async def wait_for_reader_barrier(reader, barrier, timeout=5):
    waiter = asyncio.create_task(barrier.wait())
    try:
        done, _ = await asyncio.wait(
            {reader, waiter}, timeout=timeout, return_when=asyncio.FIRST_COMPLETED
        )
        if reader in done:
            reader.result()  # Surface an early failure instead of hanging on its barrier.
            pytest.fail("Reader completed before the barrier")
        if waiter not in done:
            pytest.fail("Reader did not reach the barrier before timeout")
    finally:
        waiter.cancel()
        await asyncio.gather(waiter, return_exceptions=True)


@asynccontextmanager
async def reader_at_barrier(operation, barrier, timeout=5):
    reader = asyncio.create_task(operation)
    try:
        await wait_for_reader_barrier(reader, barrier, timeout)
        yield reader
    finally:
        reader.cancel()
        await asyncio.gather(reader, return_exceptions=True)


def snapshot(**changes):
    now = datetime.now(UTC)
    return {
        "schema_version": 3,
        "consumer_id": "prompt-optimizer",
        "consumer_policy_revision": 2,
        "tenant_id": "anytoolai",
        "region": "ru",
        "user_id": USER,
        "access_revision": 7,
        "refresh_after": (now + timedelta(seconds=60)).isoformat(),
        "expires_at": (now + timedelta(seconds=300)).isoformat(),
        "grants": [{"product_id": "prompt_optimizer", "valid_until": None}],
        "allowances": [
            {
                "allowance_id": ALLOWANCE,
                "product_id": "prompt_optimizer",
                "metric_key": "prompt_optimizer.improvements",
                "unit": "improvement",
                "quantity": 137,
            }
        ],
        **changes,
    }


@pytest.fixture
def owner(monkeypatch):
    monkeypatch.setattr(settings, "portal_consumer_id", "prompt-optimizer")
    monkeypatch.setattr(settings, "portal_tenant_id", "anytoolai")
    monkeypatch.setattr(settings, "portal_region", "ru")
    monkeypatch.setattr(settings, "portal_paid_access_enabled", True, raising=False)
    return PortalIdentity(
        tenant_id="anytoolai",
        region="ru",
        user_id=USER,
        consumer_id="prompt-optimizer",
        policy_revision=2,
    )


def test_snapshot_accepts_portal_purchased_quantity(owner):
    from app.services.portal_access import parse_snapshot

    authority = parse_snapshot(snapshot(), owner, 2)
    assert authority.allowances[0].quantity == 137


@pytest.mark.parametrize(
    "field,value",
    [
        ("schema_version", 2),
        ("schema_version", True),
        ("consumer_id", "foreign"),
        ("tenant_id", "foreign"),
        ("region", "eu"),
        ("user_id", "33333333-3333-4333-8333-333333333333"),
        ("consumer_policy_revision", 1),
        ("consumer_policy_revision", True),
        ("access_revision", -1),
        ("access_revision", True),
        ("expires_at", "2026-01-01T10:00:00+03:00"),
        ("expires_at", "2026-01-01T10:00Z"),
        ("extra", "unknown"),
    ],
)
def test_snapshot_rejects_untrusted_envelope(owner, field, value):
    from app.services.portal_access import parse_snapshot

    with pytest.raises(HTTPException) as error:
        parse_snapshot(snapshot(**{field: value}), owner, 2)
    assert error.value.status_code == 503
    assert error.value.detail["code"] == "paid_access_unavailable"


@pytest.mark.parametrize(
    "field,value",
    [
        ("metric_key", "other.improvements"),
        ("unit", "token"),
        ("product_id", "foreign"),
        ("allowance_id", "bad"),
        ("quantity", True),
        ("quantity", -1),
        ("quantity", 2**53),
        ("quantity", "137"),
    ],
)
def test_snapshot_rejects_foreign_or_malformed_allowance(owner, field, value):
    from app.services.portal_access import parse_snapshot

    body = snapshot()
    body["allowances"][0][field] = value
    with pytest.raises(HTTPException) as error:
        parse_snapshot(body, owner, 2)
    assert error.value.status_code == 503


async def test_admission_without_package_is_denied_and_outage_is_distinct(
    quota_sessions, owner, monkeypatch
):
    from app.services import portal_access

    async def empty(_identity):
        return snapshot(grants=[], allowances=[])

    monkeypatch.setattr(portal_access, "fetch_snapshot", empty)
    async with quota_sessions() as db:
        service = portal_access.PortalAccessService(db)
        with pytest.raises(HTTPException) as denied:
            await service.admit(owner, 2)
        assert denied.value.status_code == 403
        assert denied.value.detail["code"] == "paid_access_denied"


async def test_invalidation_survives_new_service_and_stale_snapshot(
    quota_sessions, owner, monkeypatch
):
    from app.services import portal_access

    body = snapshot()

    async def fetch(_identity):
        return copy.deepcopy(body)

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    async with quota_sessions() as db:
        admitted = await portal_access.PortalAccessService(db).admit(owner, 2)
        assert admitted.allowance_id == ALLOWANCE
        assert admitted.quantity == 137
    async with quota_sessions() as db:
        await portal_access.PortalAccessService(db).invalidate(USER, 8)
        await portal_access.PortalAccessService(db).invalidate(USER, 7)
        await portal_access.PortalAccessService(db).invalidate(USER, 8)
    async with quota_sessions() as db:
        with pytest.raises(HTTPException) as stale:
            await portal_access.PortalAccessService(db).admit(owner, 2)
        assert stale.value.status_code == 503
    body.update(access_revision=8, grants=[], allowances=[])
    async with quota_sessions() as db:
        with pytest.raises(HTTPException) as revoked:
            await portal_access.PortalAccessService(db).admit(owner, 2)
        assert revoked.value.status_code == 403


async def test_same_revision_cannot_change_purchased_terms(quota_sessions, owner, monkeypatch):
    from app.services import portal_access

    body = snapshot()

    async def fetch(_identity):
        return copy.deepcopy(body)

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    async with quota_sessions() as db:
        service = portal_access.PortalAccessService(db)
        await service.admit(owner, 2)
        body["allowances"][0]["quantity"] = 999
        with pytest.raises(HTTPException) as conflict:
            await service.admit(owner, 2)
        assert conflict.value.status_code == 503


@pytest.mark.parametrize("expired,status", [(False, 503), (True, 401)])
async def test_observed_policy_survives_restart_and_denies_stale_request_without_fetch(
    quota_sessions, owner, monkeypatch, expired, status
):
    from dataclasses import replace

    from app.services import portal_access

    async def fetch(_identity):
        pytest.fail("A known-stale policy must not fetch a snapshot")

    caller = replace(
        owner,
        valid_until=(datetime.now(UTC) + timedelta(seconds=-1 if expired else 300)).timestamp(),
    )
    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    async with quota_sessions() as db:
        await portal_access.PortalAccessService(db).observe_policy(owner, 3)
    async with quota_sessions() as db:
        with pytest.raises(HTTPException) as stale:
            await portal_access.PortalAccessService(db).admit(caller, 2)
        assert stale.value.status_code == status


async def test_known_stale_policy_still_permits_identity_only_requests(
    quota_sessions, owner, monkeypatch
):
    import json
    import time
    from unittest.mock import AsyncMock

    from app.db import session as sessions
    from app.services import portal_access, portal_auth

    monkeypatch.setattr(sessions, "async_session_factory", quota_sessions)
    monkeypatch.setattr(portal_auth, "require_configured", lambda: None)
    monkeypatch.setattr(
        portal_auth,
        "portal_post",
        AsyncMock(
            return_value={
                "schema_version": 2,
                **owner.as_dict(),
                "consumer_policy_revision": 2,
                "valid_until": (datetime.now(UTC) + timedelta(seconds=300)).isoformat(),
            }
        ),
    )
    redis = AsyncMock()
    redis.get.return_value = json.dumps(
        {
            "expires_at": int(time.time()) + 300,
            "token": "test-delegation",
            "identity": owner.as_dict(),
            "consumer_policy_revision": 2,
        }
    )
    async with quota_sessions() as db:
        await portal_access.PortalAccessService(db).observe_policy(owner, 3)
    identity = await portal_auth.optional_portal_identity("Bearer local-session", redis)
    assert identity.as_dict() == owner.as_dict()
    assert identity.policy_revision == 2
    async with quota_sessions() as db:
        assert (await portal_access.PortalAccessService(db)._locked(owner)).policy_floor == 3


@pytest.mark.parametrize("status", [401, 403, 404, 429, 500, 503, 302])
async def test_portal_dependency_errors_never_look_like_quota_exhaustion(
    owner, monkeypatch, status
):
    import httpx

    from app.services import portal_access

    original = httpx.AsyncClient

    def respond(request):
        assert request.method == "GET"
        assert (
            str(request.url)
            == f"https://portal.test/internal/v1/access-snapshots/{USER}?tenant_id=anytoolai&region=ru"
        )
        assert request.headers["authorization"] == "Bearer forward-test-key"
        return httpx.Response(status, json={"secret": "must-not-leak"})

    monkeypatch.setattr(settings, "portal_api_url", "https://portal.test")
    monkeypatch.setattr(settings, "portal_service_key", "forward-test-key")
    monkeypatch.setattr(
        httpx, "AsyncClient", lambda **kw: original(transport=httpx.MockTransport(respond), **kw)
    )
    with pytest.raises(HTTPException) as error:
        await portal_access.fetch_snapshot(owner)
    assert error.value.status_code == 503
    assert error.value.detail["code"] == "paid_access_unavailable"
    assert "must-not-leak" not in str(error.value.detail)


async def test_paid_access_route_derives_owner_from_verified_identity(
    client, quota_sessions, owner, monkeypatch
):
    from app.dependencies import get_db
    from app.main import app
    from app.services import portal_access
    from app.services.portal_auth import require_portal_identity

    async def verified():
        return PortalIdentity(**owner.as_dict(), policy_revision=2)

    async def database():
        async with quota_sessions() as session:
            yield session

    async def fetch(identity):
        assert identity.as_dict() == owner.as_dict()
        return snapshot()

    app.dependency_overrides[require_portal_identity] = verified
    app.dependency_overrides[get_db] = database
    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    response = await client.get("/v1/paid-access?user_id=foreign")
    assert response.status_code == 200
    assert response.json()["user_id"] == USER
    assert response.json()["quantity"] == 137
    assert "snapshot_digest" not in response.json()
    assert response.headers["cache-control"] == "no-store"


async def test_paid_access_route_requires_login(client, mock_redis):
    response = await client.get("/v1/paid-access")
    assert response.status_code == 401


@pytest.mark.parametrize(
    "changes,expected",
    [
        ({"grants": [], "allowances": []}, 403),
        ({"expires_at": "2020-01-01T00:00:00Z", "refresh_after": "2020-01-01T00:00:00Z"}, 503),
        (
            {"grants": [{"product_id": "prompt_optimizer", "valid_until": "2020-01-01T00:00:00Z"}]},
            403,
        ),
    ],
)
async def test_admission_checks_active_deadlines(
    quota_sessions, owner, monkeypatch, changes, expected
):
    from app.services import portal_access

    async def fetch(_identity):
        return snapshot(**changes)

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    async with quota_sessions() as db:
        with pytest.raises(HTTPException) as error:
            await portal_access.PortalAccessService(db).admit(owner, 2)
        assert error.value.status_code == expected


async def test_refresh_may_change_timestamps_but_not_terms(quota_sessions, owner, monkeypatch):
    from app.services import portal_access

    async def fetch(_identity):
        return snapshot()

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    async with quota_sessions() as db:
        service = portal_access.PortalAccessService(db)
        first = await service.admit(owner, 2)
        second = await service.admit(owner, 2)
        assert second.allowance_id == first.allowance_id
        assert second.quantity == first.quantity == 137


async def test_invalidation_racing_snapshot_fetch_blocks_old_admission(
    quota_sessions, owner, monkeypatch
):
    import asyncio

    from app.services import portal_access

    fetched, resume = asyncio.Event(), asyncio.Event()

    async def fetch(_identity):
        body = snapshot()
        fetched.set()
        await resume.wait()
        return body

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    async with (
        quota_sessions() as reader,
        quota_sessions() as writer,
        reader_at_barrier(
            portal_access.PortalAccessService(reader).admit(owner, 2), fetched
        ) as task,
    ):
        await portal_access.PortalAccessService(writer).invalidate(USER, 8)
        resume.set()
        with pytest.raises(HTTPException) as error:
            await asyncio.wait_for(task, 5)
        assert error.value.status_code == 503


async def test_reservation_recheck_locks_out_invalidation_until_transaction_finishes(
    quota_sessions, owner, monkeypatch
):
    import asyncio

    from app.services import portal_access

    async def fetch(_identity):
        return snapshot()

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    async with quota_sessions() as reader, quota_sessions() as writer:
        service = portal_access.PortalAccessService(reader)
        authority = await service.admit(owner, 2)
        await service.lock_admission(authority)
        pending = asyncio.create_task(portal_access.PortalAccessService(writer).invalidate(USER, 8))
        # A separate transaction cannot acknowledge while admission owns the row.
        await asyncio.sleep(0.05)
        assert not pending.done()
        await reader.commit()
        await pending
        with pytest.raises(HTTPException):
            await service.lock_admission(authority)


async def test_admission_rechecks_expiry_after_row_lock_wait(quota_sessions, owner, monkeypatch):
    import asyncio

    from app.services import portal_access

    body = snapshot()
    fetched, resume, returned = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def fetch(_identity):
        fetched.set()
        await resume.wait()
        assert datetime.fromisoformat(body["expires_at"]) > datetime.now(UTC)
        returned.set()
        return body

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    async with quota_sessions() as reader, quota_sessions() as writer:
        async with reader_at_barrier(
            portal_access.PortalAccessService(reader).admit(owner, 2), fetched
        ) as task:
            await portal_access.PortalAccessService(writer)._locked(owner)
            deadline = datetime.now(UTC) + timedelta(seconds=0.2)
            body.update(expires_at=deadline.isoformat(), refresh_after=deadline.isoformat())
            resume.set()
            await wait_for_reader_barrier(task, returned)
            # The live response is now waiting for installation, not policy observation.
            await asyncio.sleep(max(0, (deadline - datetime.now(UTC)).total_seconds()) + 0.03)
            await writer.commit()
            with pytest.raises(HTTPException) as error:
                await asyncio.wait_for(task, 5)
            assert error.value.status_code == 503
        state = await portal_access.PortalAccessService(reader)._locked(owner)
        assert state.snapshot_revision is None  # An expired snapshot was never installed.


async def test_policy_is_observed_during_authentication_before_handler(
    quota_sessions, owner, monkeypatch
):
    import json
    import time
    from unittest.mock import AsyncMock

    from app.db import session as sessions
    from app.services import portal_auth
    from app.services.portal_access import PortalAccessService

    saved = {
        "expires_at": int(time.time()) + 300,
        "token": "test-delegation",
        "identity": owner.as_dict(),
        "consumer_policy_revision": 2,
    }
    redis = AsyncMock()
    redis.get.return_value = json.dumps(saved)
    monkeypatch.setattr(sessions, "async_session_factory", quota_sessions)
    monkeypatch.setattr(portal_auth, "require_configured", lambda: None)
    monkeypatch.setattr(
        portal_auth,
        "portal_post",
        AsyncMock(
            return_value={
                "schema_version": 2,
                **owner.as_dict(),
                "consumer_policy_revision": 2,
                "valid_until": (datetime.now(UTC) + timedelta(seconds=300)).isoformat(),
            }
        ),
    )
    identity = await portal_auth.optional_portal_identity("Bearer local-session", redis)
    assert identity.policy_revision == 2
    async with quota_sessions() as db:
        state = await PortalAccessService(db)._locked(owner)
        assert state.policy_floor == 2


@pytest.mark.parametrize(
    "raw",
    [b'{"schema_version":3,"schema_version":2}', b"{" + b" " * 262145 + b"}"],
    ids=["duplicate-json", "oversized-json"],
)
async def test_snapshot_rejects_ambiguous_or_oversized_json(owner, monkeypatch, raw):
    import httpx

    from app.services import portal_access

    original = httpx.AsyncClient
    monkeypatch.setattr(settings, "portal_api_url", "https://portal.test")
    monkeypatch.setattr(settings, "portal_service_key", "forward-test-key")
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kw: original(
            transport=httpx.MockTransport(
                lambda request: httpx.Response(200, stream=httpx.ByteStream(raw))
            ),
            **kw,
        ),
    )
    with pytest.raises(HTTPException) as error:
        await portal_access.fetch_snapshot(owner)
    assert error.value.status_code == 503


async def test_snapshot_total_deadline_bounds_slow_stream(owner, monkeypatch):
    import asyncio

    import httpx

    from app.services import portal_access

    class SlowBody(httpx.AsyncByteStream):
        async def __aiter__(self):
            for _ in range(10):
                await asyncio.sleep(0.01)
                yield b" "
            yield b"{}"

    original = httpx.AsyncClient
    monkeypatch.setattr(settings, "portal_api_url", "https://portal.test")
    monkeypatch.setattr(settings, "portal_service_key", "forward-test-key")
    monkeypatch.setattr(portal_access, "SNAPSHOT_TOTAL_TIMEOUT_SECONDS", 0.02, raising=False)
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kw: original(
            transport=httpx.MockTransport(lambda request: httpx.Response(200, stream=SlowBody())),
            **kw,
        ),
    )
    with pytest.raises(HTTPException) as error:
        await portal_access.fetch_snapshot(owner)
    assert error.value.status_code == 503


async def test_admission_cannot_outlive_verified_session(quota_sessions, owner, monkeypatch):
    import time

    from app.services import portal_access

    expired_owner = PortalIdentity(
        **owner.as_dict(), policy_revision=2, valid_until=time.time() - 1
    )

    async def fetch(_identity):
        return snapshot()

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    async with quota_sessions() as db:
        with pytest.raises(HTTPException):
            await portal_access.PortalAccessService(db).admit(expired_owner, 2)


def test_revision_zero_cannot_carry_paid_authority(owner):
    from app.services.portal_access import parse_snapshot

    with pytest.raises(HTTPException) as error:
        parse_snapshot(snapshot(access_revision=0), owner, 2)
    assert error.value.status_code == 503
    assert (
        parse_snapshot(
            snapshot(access_revision=0, grants=[], allowances=[]), owner, 2
        ).access_revision
        == 0
    )


@pytest.mark.parametrize("introspected_policy", [2, 3])
async def test_login_introspection_persists_policy_even_before_mismatch_refusal(
    quota_sessions, owner, monkeypatch, introspected_policy
):
    from unittest.mock import AsyncMock

    from app.db import session as sessions
    from app.services import portal_auth
    from app.services.portal_access import PortalAccessService

    deadline = (datetime.now(UTC) + timedelta(seconds=300)).isoformat()
    delegated = {
        "schema_version": 2,
        **owner.as_dict(),
        "consumer_policy_revision": 2,
        "access_token": "d" * 43,
        "token_type": "Bearer",
        "expires_at": deadline,
    }
    monkeypatch.setattr(sessions, "async_session_factory", quota_sessions)
    monkeypatch.setattr(
        portal_auth,
        "portal_post",
        AsyncMock(
            return_value={
                "schema_version": 2,
                **owner.as_dict(),
                "consumer_policy_revision": introspected_policy,
                "valid_until": deadline,
            }
        ),
    )
    if introspected_policy == 2:
        await portal_auth.prepare_session(delegated)
    else:
        with pytest.raises(HTTPException) as error:
            await portal_auth.prepare_session(delegated)
        assert error.value.status_code == 401
    async with quota_sessions() as db:
        state = await PortalAccessService(db)._locked(owner)
        assert state.policy_floor == introspected_policy


@pytest.mark.parametrize("operation", ["invalidate", "observe_policy", "admit"])
@pytest.mark.parametrize("rollback_fails", [False, True])
async def test_database_connection_outage_is_safe_503(
    owner, operation, rollback_fails, monkeypatch
):
    from unittest.mock import AsyncMock

    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

    from app.services.portal_access import PortalAccessService

    async def unavailable_connection():
        raise ConnectionRefusedError("private database failure")

    engine = create_async_engine("postgresql+asyncpg://", async_creator=unavailable_connection)
    try:
        async with async_sessionmaker(engine)() as db:
            if rollback_fails:
                monkeypatch.setattr(
                    db,
                    "rollback",
                    AsyncMock(side_effect=ConnectionRefusedError("private rollback failure")),
                )
            service = PortalAccessService(db)
            with pytest.raises(HTTPException) as error:
                if operation == "invalidate":
                    await service.invalidate(USER, 8)
                else:
                    await getattr(service, operation)(owner, 2)
            assert error.value.status_code == 503
            assert "private" not in str(error.value.detail)
    finally:
        await engine.dispose()


async def test_admission_cannot_substitute_verified_policy(quota_sessions, owner, monkeypatch):
    from app.services import portal_access

    verified = PortalIdentity(**owner.as_dict(), policy_revision=3)

    async def fetch(_identity):
        return snapshot()

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    async with quota_sessions() as db:
        with pytest.raises(HTTPException) as error:
            await portal_access.PortalAccessService(db).admit(verified, 2)
        assert error.value.status_code == 503


async def test_expired_local_handle_still_records_verified_new_policy(
    quota_sessions, owner, monkeypatch
):
    import json
    from unittest.mock import AsyncMock

    from app.db import session as sessions
    from app.services import portal_auth
    from app.services.portal_access import PortalAccessService

    clock = [1000.0]
    monkeypatch.setattr(portal_auth.time, "time", lambda: clock[0])
    redis = AsyncMock()
    redis.get.return_value = json.dumps(
        {
            "expires_at": 1001,
            "token": "test-delegation",
            "identity": owner.as_dict(),
            "consumer_policy_revision": 2,
        }
    )

    async def introspect(operation, payload):
        clock[0] = 1002
        return {
            "schema_version": 2,
            **owner.as_dict(),
            "consumer_policy_revision": 3,
            "valid_until": "9999-12-31T23:59:59Z",
        }

    monkeypatch.setattr(portal_auth, "portal_post", introspect)
    monkeypatch.setattr(portal_auth, "require_configured", lambda: None)
    monkeypatch.setattr(sessions, "async_session_factory", quota_sessions)
    async with quota_sessions() as db:
        await PortalAccessService(db).observe_policy(owner, 2)
    with pytest.raises(HTTPException) as error:
        await portal_auth.optional_portal_identity("Bearer local-session", redis)
    assert error.value.status_code == 401
    async with quota_sessions() as db:
        assert (await PortalAccessService(db)._locked(owner)).policy_floor == 3


@pytest.mark.parametrize("entrypoint", ["login", "protected"])
async def test_expired_delegation_observes_new_policy_before_refusal(
    quota_sessions, owner, monkeypatch, entrypoint
):
    import json
    import time
    from unittest.mock import AsyncMock

    from app.db import session as sessions
    from app.services import portal_access, portal_auth

    fetched, resume = asyncio.Event(), asyncio.Event()

    async def fetch(_identity):
        candidate = snapshot()
        fetched.set()
        await resume.wait()
        return candidate

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    monkeypatch.setattr(sessions, "async_session_factory", quota_sessions)
    monkeypatch.setattr(portal_auth, "require_configured", lambda: None)
    monkeypatch.setattr(
        portal_auth,
        "portal_post",
        AsyncMock(
            return_value={
                "schema_version": 2,
                **owner.as_dict(),
                "consumer_policy_revision": 3,
                "valid_until": "2020-01-01T00:00:00Z",
            }
        ),
    )
    redis = AsyncMock()
    redis.get.return_value = json.dumps(
        {
            "expires_at": int(time.time()) + 300,
            "token": "test-delegation",
            "identity": owner.as_dict(),
            "consumer_policy_revision": 2,
        }
    )
    async with (
        quota_sessions() as db,
        reader_at_barrier(
            portal_access.PortalAccessService(db).admit(owner, 2), fetched
        ) as pending,
    ):
        with pytest.raises(HTTPException) as expired:
            if entrypoint == "login":
                await portal_auth.prepare_session(
                    {
                        "schema_version": 2,
                        **owner.as_dict(),
                        "consumer_policy_revision": 2,
                        "access_token": "d" * 43,
                        "token_type": "Bearer",
                        "expires_at": (datetime.now(UTC) + timedelta(seconds=300)).isoformat(),
                    }
                )
            else:
                await portal_auth.optional_portal_identity("Bearer local-session", redis)
        assert expired.value.status_code == 401
        async with quota_sessions() as reader:
            assert (
                await portal_access.PortalAccessService(reader)._locked(owner)
            ).policy_floor == 3
        resume.set()
        with pytest.raises(HTTPException) as stale:
            await asyncio.wait_for(pending, 5)
        assert stale.value.status_code == 503


@pytest.mark.parametrize(
    "change,status",
    [
        ({"valid_until": "malformed"}, 503),
        ({"consumer_id": "foreign"}, 401),
        ({"schema_version": 1}, 503),
        ({"consumer_policy_revision": True}, 503),
    ],
)
async def test_untrusted_introspection_cannot_advance_policy_floor(
    quota_sessions, owner, monkeypatch, change, status
):
    import json
    import time
    from unittest.mock import AsyncMock

    from app.db import session as sessions
    from app.services import portal_access, portal_auth

    monkeypatch.setattr(sessions, "async_session_factory", quota_sessions)
    monkeypatch.setattr(portal_auth, "require_configured", lambda: None)
    monkeypatch.setattr(
        portal_auth,
        "portal_post",
        AsyncMock(
            return_value={
                "schema_version": 2,
                **owner.as_dict(),
                "consumer_policy_revision": 3,
                "valid_until": "2020-01-01T00:00:00Z",
                **change,
            }
        ),
    )
    redis = AsyncMock()
    redis.get.return_value = json.dumps(
        {
            "expires_at": int(time.time()) + 300,
            "token": "test-delegation",
            "identity": owner.as_dict(),
            "consumer_policy_revision": 2,
        }
    )
    async with quota_sessions() as db:
        await portal_access.PortalAccessService(db).observe_policy(owner, 2)
    with pytest.raises(HTTPException) as error:
        await portal_auth.optional_portal_identity("Bearer local-session", redis)
    assert error.value.status_code == status
    async with quota_sessions() as db:
        assert (await portal_access.PortalAccessService(db)._locked(owner)).policy_floor == 2


async def test_expired_caller_commits_revocation_before_refusing_stale_snapshot(
    quota_sessions, owner, monkeypatch
):
    from dataclasses import replace

    from app.services import portal_access

    fetched, resume = asyncio.Event(), asyncio.Event()
    live_owner = replace(owner, valid_until=(datetime.now(UTC) + timedelta(minutes=5)).timestamp())
    expiring_owner = replace(
        owner, valid_until=(datetime.now(UTC) + timedelta(seconds=0.1)).timestamp()
    )

    async def fetch(identity):
        if identity is live_owner:
            old = snapshot()
            fetched.set()
            await resume.wait()
            return old
        await asyncio.sleep(0.15)
        return snapshot(access_revision=8, grants=[], allowances=[])

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    async with (
        quota_sessions() as old_db,
        quota_sessions() as new_db,
        reader_at_barrier(
            portal_access.PortalAccessService(old_db).admit(live_owner, 2), fetched
        ) as pending,
    ):
        with pytest.raises(HTTPException) as expired:
            await portal_access.PortalAccessService(new_db).admit(expiring_owner, 2)
        assert expired.value.status_code == 401
        async with quota_sessions() as db:
            assert (await portal_access.PortalAccessService(db)._locked(owner)).access_floor == 8
        resume.set()
        with pytest.raises(HTTPException) as stale:
            await asyncio.wait_for(pending, 5)
        assert stale.value.status_code == 503


@pytest.mark.parametrize("entrypoint", ["login", "protected"])
async def test_extra_introspection_fields_preserve_policy_and_handle(
    quota_sessions, owner, monkeypatch, entrypoint
):
    import json
    import time
    from unittest.mock import AsyncMock

    from app.db import session as sessions
    from app.services import portal_access, portal_auth

    async def fetch(_identity):
        return snapshot()

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    monkeypatch.setattr(sessions, "async_session_factory", quota_sessions)
    monkeypatch.setattr(portal_auth, "require_configured", lambda: None)
    monkeypatch.setattr(
        portal_auth,
        "portal_post",
        AsyncMock(
            return_value={
                "schema_version": 2,
                **owner.as_dict(),
                "consumer_policy_revision": 3,
                "valid_until": "2020-01-01T00:00:00Z",
                "callback_url": "https://portal.test/callback",
            }
        ),
    )
    handle = portal_auth.session_key("local-session")
    saved = {
        handle: json.dumps(
            {
                "expires_at": int(time.time()) + 300,
                "token": "test-delegation",
                "identity": owner.as_dict(),
                "consumer_policy_revision": 2,
            }
        )
    }
    redis = AsyncMock()
    redis.get.side_effect = saved.get
    redis.delete.side_effect = lambda key: saved.pop(key, None)
    async with quota_sessions() as db:
        await portal_access.PortalAccessService(db).admit(owner, 2)
    with pytest.raises(HTTPException) as error:
        if entrypoint == "login":
            await portal_auth.prepare_session(
                {
                    "schema_version": 2,
                    **owner.as_dict(),
                    "consumer_policy_revision": 2,
                    "access_token": "d" * 43,
                    "token_type": "Bearer",
                    "expires_at": (datetime.now(UTC) + timedelta(seconds=300)).isoformat(),
                }
            )
        else:
            await portal_auth.optional_portal_identity("Bearer local-session", redis)
    assert error.value.status_code == 503
    assert handle in saved
    async with quota_sessions() as db:
        authority = await portal_access.PortalAccessService(db).admit(owner, 2)
        assert authority.consumer_policy_revision == 2


@pytest.mark.parametrize("entrypoint", ["login", "protected"])
@pytest.mark.parametrize("expired", [False, True])
@pytest.mark.parametrize(
    "duplicate_key", ["consumer_policy_revision", r"consumer_policy_revis\u0069on"]
)
async def test_duplicate_introspection_fields_never_poison_policy(
    quota_sessions, owner, monkeypatch, entrypoint, expired, duplicate_key
):
    import json
    import time
    from unittest.mock import AsyncMock

    import httpx

    from app.db import session as sessions
    from app.services import portal_access, portal_auth

    async def fetch(_identity):
        return snapshot()

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    monkeypatch.setattr(sessions, "async_session_factory", quota_sessions)
    monkeypatch.setattr(portal_auth, "require_configured", lambda: None)
    monkeypatch.setattr(settings, "portal_api_url", "https://portal.test")
    monkeypatch.setattr(settings, "portal_service_key", "test-forward-key")
    deadline = (datetime.now(UTC) + timedelta(seconds=300)).isoformat()
    body = {
        "schema_version": 2,
        **owner.as_dict(),
        "consumer_policy_revision": 2,
        "valid_until": "2020-01-01T00:00:00Z" if expired else deadline,
    }
    raw = json.dumps(body)[:-1] + ',"' + duplicate_key + '":3}'
    original = httpx.AsyncClient
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kw: original(
            transport=httpx.MockTransport(
                lambda request: httpx.Response(
                    200, content=raw, headers={"Content-Type": "application/json"}
                )
            ),
            **kw,
        ),
    )
    handle = portal_auth.session_key("local-session")
    saved = {
        handle: json.dumps(
            {
                "expires_at": int(time.time()) + 300,
                "token": "test-delegation",
                "identity": owner.as_dict(),
                "consumer_policy_revision": 2,
            }
        )
    }
    redis = AsyncMock()
    redis.get.side_effect = saved.get
    redis.delete.side_effect = lambda key: saved.pop(key, None)
    async with quota_sessions() as db:
        await portal_access.PortalAccessService(db).admit(owner, 2)
    with pytest.raises(HTTPException) as error:
        if entrypoint == "login":
            await portal_auth.prepare_session(
                {
                    "schema_version": 2,
                    **owner.as_dict(),
                    "consumer_policy_revision": 2,
                    "access_token": "d" * 43,
                    "token_type": "Bearer",
                    "expires_at": deadline,
                }
            )
        else:
            await portal_auth.optional_portal_identity("Bearer local-session", redis)
    assert error.value.status_code == 503
    assert handle in saved
    async with quota_sessions() as db:
        assert (
            await portal_access.PortalAccessService(db).admit(owner, 2)
        ).consumer_policy_revision == 2


@pytest.mark.parametrize("empty", [False, True])
async def test_session_expiring_during_snapshot_fetch_returns_401(
    quota_sessions, owner, monkeypatch, empty
):
    from app.services import portal_access

    deadline = datetime.now(UTC) + timedelta(seconds=0.1)
    verified = PortalIdentity(
        **owner.as_dict(), policy_revision=2, valid_until=deadline.timestamp()
    )

    async def fetch(_identity):
        import asyncio

        await asyncio.sleep(0.15)
        return snapshot(**({"grants": [], "allowances": []} if empty else {}))

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    async with quota_sessions() as db:
        with pytest.raises(HTTPException) as error:
            await portal_access.PortalAccessService(db).admit(verified, 2)
        assert error.value.status_code == 401


async def test_locked_admission_distinguishes_expired_session(quota_sessions, owner, monkeypatch):
    from app.services import portal_access

    verified = PortalIdentity(
        **owner.as_dict(),
        policy_revision=2,
        valid_until=(datetime.now(UTC) + timedelta(seconds=300)).timestamp(),
    )

    async def fetch(_identity):
        return snapshot()

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    async with quota_sessions() as db:
        service = portal_access.PortalAccessService(db)
        authority = await service.admit(verified, 2)
        authority = authority.model_copy(
            update={
                "session_expires_at": datetime.now(UTC) - timedelta(seconds=1),
            }
        )
        with pytest.raises(HTTPException) as error:
            await service.lock_admission(authority)
        assert error.value.status_code == 401


async def test_reader_barrier_surfaces_early_failure():
    async def fail_before_fetch():
        raise RuntimeError("policy observation failed")

    with pytest.raises(RuntimeError, match="policy observation failed"):
        async with reader_at_barrier(fail_before_fetch(), asyncio.Event()):
            pytest.fail("An unsuccessful reader cannot reach the test body")


async def test_reader_barrier_timeout_awaits_cancellation():
    stopped = asyncio.Event()

    async def stalled_reader():
        try:
            await asyncio.Event().wait()
        finally:
            stopped.set()

    with pytest.raises(pytest.fail.Exception, match="before timeout"):
        async with reader_at_barrier(stalled_reader(), asyncio.Event(), timeout=0.01):
            pytest.fail("A stalled reader cannot reach the test body")
    assert stopped.is_set()


async def test_snapshot_uses_explicit_ca_without_environment_proxies(owner, monkeypatch, tmp_path):
    import json
    import ssl
    import subprocess
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    from app.services import portal_access

    cert, key = tmp_path / "ca.pem", tmp_path / "server.key"
    subprocess.run(
        [
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=localhost",
            "-addext",
            "subjectAltName=DNS:localhost",
            "-keyout",
            str(key),
            "-out",
            str(cert),
        ],
        check=True,
        capture_output=True,
    )
    payload = json.dumps(snapshot()).encode()

    class SnapshotHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), SnapshotHandler)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.load_cert_chain(cert, key)
    server.socket = context.wrap_socket(server.socket, server_side=True)
    worker = threading.Thread(target=server.serve_forever, daemon=True)
    worker.start()
    try:
        monkeypatch.setattr(settings, "portal_api_url", f"https://localhost:{server.server_port}")
        monkeypatch.setattr(settings, "portal_service_key", "test-forward-key")
        monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:9")
        monkeypatch.setenv("ALL_PROXY", "http://127.0.0.1:9")
        monkeypatch.delenv("SSL_CERT_FILE", raising=False)
        monkeypatch.delenv("SSL_CERT_DIR", raising=False)
        with pytest.raises(HTTPException) as untrusted:
            await portal_access.fetch_snapshot(owner)
        assert untrusted.value.status_code == 503
        monkeypatch.setenv("SSL_CERT_FILE", str(cert))
        assert (await portal_access.fetch_snapshot(owner))["user_id"] == USER
        monkeypatch.setattr(settings, "portal_api_url", f"https://127.0.0.1:{server.server_port}")
        with pytest.raises(HTTPException) as wrong_hostname:
            await portal_access.fetch_snapshot(owner)
        assert wrong_hostname.value.status_code == 503
    finally:
        await asyncio.to_thread(server.shutdown)
        server.server_close()
        worker.join(timeout=2)


@pytest.mark.parametrize("kind", ["absent", "zero", "expired_grant"])
async def test_snapshot_expiring_during_commit_is_unavailable(
    quota_sessions, owner, monkeypatch, kind
):
    from app.services import portal_access

    body = snapshot()
    if kind == "absent":
        body.update(grants=[], allowances=[])
    elif kind == "zero":
        body["allowances"][0]["quantity"] = 0
    else:
        body["grants"][0]["valid_until"] = "2020-01-01T00:00:00Z"

    async def fetch(_identity):
        deadline = datetime.now(UTC) + timedelta(seconds=0.1)
        body.update(expires_at=deadline.isoformat(), refresh_after=deadline.isoformat())
        return body

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    async with quota_sessions() as db:
        commits = 0
        commit = db.commit

        async def delayed_installation_commit():
            nonlocal commits
            commits += 1
            if commits == 2:
                assert datetime.fromisoformat(body["expires_at"]) > datetime.now(UTC)
                await asyncio.sleep(0.15)
            await commit()

        monkeypatch.setattr(db, "commit", delayed_installation_commit)
        with pytest.raises(HTTPException) as error:
            await portal_access.PortalAccessService(db).admit(owner, 2)
        assert error.value.status_code == 503
        assert error.value.detail["code"] == "paid_access_unavailable"


@pytest.mark.parametrize("expires,status", [("session", 401), ("snapshot", 503), ("grant", 503)])
async def test_positive_admission_rechecks_deadlines_after_final_commit(
    quota_sessions, owner, monkeypatch, expires, status
):
    from dataclasses import replace

    from app.services import portal_access

    deadline = datetime.now(UTC) + timedelta(seconds=0.3)
    verified = replace(
        owner,
        valid_until=(
            deadline if expires == "session" else deadline + timedelta(minutes=5)
        ).timestamp(),
    )

    async def fetch(_identity):
        body = snapshot()
        if expires == "snapshot":
            body.update(expires_at=deadline.isoformat(), refresh_after=deadline.isoformat())
        elif expires == "grant":
            body["grants"][0]["valid_until"] = deadline.isoformat()
        return body

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    async with quota_sessions() as db:
        commits = 0
        commit = db.commit

        async def delayed_final_commit():
            nonlocal commits
            commits += 1
            if commits == 3:
                assert deadline > datetime.now(UTC)  # Only the last await crosses expiry.
                await asyncio.sleep(max(0, (deadline - datetime.now(UTC)).total_seconds()) + 0.03)
            await commit()

        monkeypatch.setattr(db, "commit", delayed_final_commit)
        with pytest.raises(HTTPException) as error:
            await portal_access.PortalAccessService(db).admit(verified, 2)
        assert error.value.status_code == status
        if status == 503:
            assert error.value.detail["code"] == "paid_access_unavailable"
        assert commits == 3


@pytest.mark.parametrize("encoding", ["gzip", "deflate", "br"])
async def test_snapshot_refuses_compression_before_reading_body(owner, monkeypatch, encoding):
    import httpx

    from app.services import portal_access

    class UnreadableBody(httpx.AsyncByteStream):
        async def __aiter__(self):
            pytest.fail("Encoded response must be rejected before reading or decoding")
            yield b""

    original = httpx.AsyncClient

    def respond(request):
        assert request.headers["accept-encoding"] == "identity"
        return httpx.Response(200, headers={"Content-Encoding": encoding}, stream=UnreadableBody())

    monkeypatch.setattr(settings, "portal_api_url", "https://portal.test")
    monkeypatch.setattr(settings, "portal_service_key", "forward-test-key")
    monkeypatch.setattr(
        httpx, "AsyncClient", lambda **kw: original(transport=httpx.MockTransport(respond), **kw)
    )
    with pytest.raises(HTTPException) as error:
        await portal_access.fetch_snapshot(owner)
    assert error.value.status_code == 503


async def test_snapshot_checks_raw_size_before_copying_transport_chunk(owner, monkeypatch):
    import tracemalloc

    import httpx

    from app.services import portal_access

    raw = b" " * (8 * 1024 * 1024)
    original = httpx.AsyncClient
    monkeypatch.setattr(settings, "portal_api_url", "https://portal.test")
    monkeypatch.setattr(settings, "portal_service_key", "forward-test-key")
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kw: original(
            transport=httpx.MockTransport(
                lambda request: httpx.Response(200, stream=httpx.ByteStream(raw))
            ),
            **kw,
        ),
    )
    tracemalloc.start()
    try:
        with pytest.raises(HTTPException) as error:
            await portal_access.fetch_snapshot(owner)
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert error.value.status_code == 503
    assert peak < 2 * 1024 * 1024

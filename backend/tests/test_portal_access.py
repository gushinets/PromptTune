import copy
from datetime import UTC, datetime, timedelta

import pytest
from fastapi import HTTPException

from app.config import settings
from app.services.portal_auth import PortalIdentity

USER = "11111111-1111-4111-8111-111111111111"
ALLOWANCE = "22222222-2222-4222-8222-222222222222"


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


async def test_observed_policy_survives_restart_and_denies_old_inflight_response(
    quota_sessions, owner, monkeypatch
):
    from app.services import portal_access

    async def fetch(_identity):
        return snapshot()

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    async with quota_sessions() as db:
        await portal_access.PortalAccessService(db).observe_policy(owner, 3)
    async with quota_sessions() as db:
        with pytest.raises(HTTPException) as stale:
            await portal_access.PortalAccessService(db).admit(owner, 2)
        assert stale.value.status_code == 503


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
    async with quota_sessions() as reader, quota_sessions() as writer:
        task = asyncio.create_task(portal_access.PortalAccessService(reader).admit(owner, 2))
        await fetched.wait()
        await portal_access.PortalAccessService(writer).invalidate(USER, 8)
        resume.set()
        with pytest.raises(HTTPException) as error:
            await task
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
    fetched = asyncio.Event()

    async def fetch(_identity):
        fetched.set()
        return body

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    async with quota_sessions() as reader, quota_sessions() as writer:
        await portal_access.PortalAccessService(reader).observe_policy(owner, 2)
        await portal_access.PortalAccessService(writer)._locked(owner)
        task = asyncio.create_task(portal_access.PortalAccessService(reader).admit(owner, 2))
        # admit's policy observation waits on the same lock, then fetches an expired document.
        deadline = datetime.now(UTC) + timedelta(seconds=0.1)
        body.update(expires_at=deadline.isoformat(), refresh_after=deadline.isoformat())
        await asyncio.sleep(0.15)
        await writer.commit()
        await fetched.wait()
        with pytest.raises(HTTPException) as error:
            await task
        assert error.value.status_code == 503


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
    "raw", [b'{"schema_version":3,"schema_version":2}', b"{" + b" " * 262145 + b"}"]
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
            transport=httpx.MockTransport(lambda request: httpx.Response(200, content=raw)), **kw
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

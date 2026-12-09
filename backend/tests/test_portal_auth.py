import base64
import hashlib
import time
from datetime import UTC, datetime
from unittest.mock import AsyncMock
from urllib.parse import parse_qs, urlparse

import pytest

from app.config import settings
from app.dependencies import get_redis
from app.main import app
from app.services.portal_auth import portal_post as real_portal_post

DELEGATED_TOKEN = "delegated-" + "d" * 43
STATE = "s" * 43
VERIFIER = "v" * 43
CHALLENGE = (
    base64.urlsafe_b64encode(hashlib.sha256(VERIFIER.encode()).digest()).decode().rstrip("=")
)
EXTENSION = "a" * 32
IDENTITY = {
    "tenant_id": "tenant",
    "region": "test",
    "user_id": "00000000-0000-4000-8000-000000000001",
    "consumer_id": "optimizer",
}


def utc_after(seconds=3600):
    return datetime.fromtimestamp(time.time() + seconds, UTC).isoformat()


def delegated_response(**changes):
    return {
        "schema_version": 2,
        "access_token": DELEGATED_TOKEN,
        "token_type": "Bearer",
        **IDENTITY,
        "consumer_policy_revision": 1,
        "expires_at": utc_after(),
        **changes,
    }


def introspection_response(**changes):
    return {
        "schema_version": 2,
        **IDENTITY,
        "consumer_policy_revision": 1,
        "valid_until": utc_after(),
        **changes,
    }


@pytest.fixture
async def auth(client, mock_db, monkeypatch):
    from contextlib import asynccontextmanager

    from app.api.v1 import auth as auth_routes

    @asynccontextmanager
    async def owned_session():
        yield mock_db

    monkeypatch.setattr(auth_routes, "async_session_factory", owned_session)
    from app.services import portal_auth

    for name, value in {
        "portal_api_url": "https://portal.test",
        "portal_authorize_url": "https://portal.test/authorize",
        "portal_service_key": "server-secret",
        "portal_consumer_id": "optimizer",
        "portal_tenant_id": "tenant",
        "portal_region": "test",
        "portal_callback_url": "https://api.test/v1/auth/callback",
        "allowed_origins": f"chrome-extension://{EXTENSION}",
    }.items():
        monkeypatch.setattr(settings, name, value)
    values = {}
    redis = AsyncMock()
    counters = {}

    async def count(
        _script, _numkeys, shared_key, ip_key, shared_max, _shared_seconds, ip_max, _ip_seconds
    ):
        if counters.get(shared_key, 0) >= shared_max:
            return 2
        if counters.get(ip_key, 0) >= ip_max:
            return 1
        counters[shared_key] = counters.get(shared_key, 0) + 1
        counters[ip_key] = counters.get(ip_key, 0) + 1
        return 0

    redis.eval.side_effect = count

    async def put(key, value, **kwargs):
        if kwargs.get("nx") and key in values:
            return False
        values[key] = value
        return True

    async def take(key):
        return values.pop(key, None)

    redis.set.side_effect = put
    redis.get.side_effect = lambda key: values.get(key)
    redis.getdel.side_effect = take

    async def delete(key):
        return values.pop(key, None)

    redis.delete.side_effect = delete
    app.dependency_overrides[get_redis] = lambda: redis

    async def portal_response(operation, payload):
        return delegated_response() if operation == "exchange" else introspection_response()

    post = AsyncMock(side_effect=portal_response)
    monkeypatch.setattr(portal_auth, "portal_post", post)
    return client, post, values


async def start(client, **changes):
    return await client.post(
        "/v1/auth/start",
        json={
            "state": STATE,
            "code_challenge": CHALLENGE,
            "extension_id": EXTENSION,
            **changes,
        },
    )


async def exchange(client, **changes):
    return await client.post(
        "/v1/auth/exchange",
        json={
            "state": STATE,
            "code": "one-time-code",
            "code_verifier": VERIFIER,
            "installation_id": "installation-one",
            **changes,
        },
    )


@pytest.mark.parametrize(
    "changes",
    [
        {"state": "private-state!"},
        {"code": "private-code" * 205},
        {"code_verifier": "private-verifier!"},
        {"installation_id": None},
    ],
)
async def test_exchange_validation_never_echoes_submitted_credentials(auth, changes):
    client, portal, _ = auth
    credentials = {
        "state": "private-state-" + "s" * 43,
        "code": "private-callback-code",
        "code_verifier": "private-verifier-" + "v" * 43,
        **changes,
    }
    response = await exchange(client, **credentials)
    assert response.status_code == 422
    for value in credentials.values():
        if isinstance(value, str):
            assert value not in response.text
    assert '"input"' not in response.text
    portal.assert_not_awaited()


async def test_exchange_missing_field_never_echoes_credentials_from_object_input(auth):
    client, portal, _ = auth
    credentials = {
        "state": STATE,
        "code": "private-callback-code",
        "code_verifier": VERIFIER,
    }
    response = await client.post("/v1/auth/exchange", json=credentials)
    assert response.status_code == 422
    for value in credentials.values():
        assert value not in response.text
    assert '"input"' not in response.text
    portal.assert_not_awaited()


@pytest.mark.parametrize(
    "token,valid",
    [
        ("a" * 42, False),
        ("a" * 43, True),
        ("a" * 41 + "==", True),
        ("a" * 40 + "+/~", True),
        ("a" * 42 + "!", False),
        ("a" * 21 + "=" + "a" * 21, False),
        ("a" * 512, True),
        ("a" * 513, False),
    ],
)
async def test_exchange_enforces_delegated_bearer_grammar_before_introspection(auth, token, valid):
    client, portal, _ = auth
    await start(client)
    portal.side_effect = [delegated_response(access_token=token), introspection_response()]
    response = await exchange(client)
    assert response.status_code == (200 if valid else 502)
    if valid:
        assert portal.await_args_list[1].args == ("introspect", {"access_token": token})
    else:
        assert portal.await_count == 1


async def test_auth_start_binds_fixed_callback_and_s256(auth):
    client, _, _ = auth
    response = await start(client)
    assert response.status_code == 200
    params = parse_qs(urlparse(response.json()["authorization_url"]).query)
    assert set(params) == {"consumer_id", "state", "code_challenge", "code_challenge_method"}
    assert params["consumer_id"] == ["optimizer"]
    assert params["state"] == [STATE]
    assert params["code_challenge_method"] == ["S256"]
    assert params["code_challenge"] == [CHALLENGE]
    assert (await start(client, extension_id="b" * 32)).status_code == 403
    assert (await start(client)).status_code == 409


async def test_callback_relays_only_to_initiating_extension_without_caching(auth, monkeypatch):
    client, _, _ = auth
    initiating_extension = "b" * 32
    monkeypatch.setattr(
        settings,
        "allowed_origins",
        f"chrome-extension://{EXTENSION},chrome-extension://{initiating_extension}",
    )
    assert (await start(client, extension_id=initiating_extension)).status_code == 200
    response = await client.post(
        "/v1/auth/callback/resolve",
        json={"state": STATE, "code": "code"},
        headers={"Origin": "http://test"},
    )
    assert response.status_code == 200
    target = urlparse(response.json()["redirect_url"])
    assert target.netloc == f"{initiating_extension}.chromiumapp.org"
    assert parse_qs(target.fragment) == {"state": [STATE], "code": ["code"]}
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["referrer-policy"] == "no-referrer"
    assert (
        await client.post(
            "/v1/auth/callback/resolve",
            json={"state": "f" * 43, "code": "code"},
            headers={"Origin": "http://test"},
        )
    ).status_code == 400


@pytest.mark.parametrize("changes", [{"state": "f" * 43}, {"code_verifier": "w" * 43}])
async def test_bad_attempt_cannot_exchange(auth, changes):
    client, portal, _ = auth
    await start(client)
    assert (await exchange(client, **changes)).status_code == 400
    portal.assert_not_awaited()


async def test_login_returns_opaque_session_and_durable_installation_link(auth, mock_db):
    client, portal, values = auth
    await start(client)
    response = await exchange(client)
    assert response.status_code == 200
    data = response.json()
    assert data["identity"] == IDENTITY
    assert DELEGATED_TOKEN not in response.text and "server-secret" not in response.text
    assert any(DELEGATED_TOKEN in value for value in values.values())
    from app.db.models import PortalIdentityLink

    links = [
        call.args[0]
        for call in mock_db.add.call_args_list
        if isinstance(call.args[0], PortalIdentityLink)
    ]
    assert links[0].installation_id == "installation-one"
    assert links[0].user_id == IDENTITY["user_id"]
    assert (await exchange(client)).status_code == 400
    assert portal.await_count == 2


@pytest.mark.parametrize(
    "scope",
    [
        {"schema_version": 1},
        {"tenant_id": "foreign"},
        {"region": "foreign"},
        {"consumer_id": "foreign"},
        {"user_id": ""},
    ],
)
async def test_untrusted_portal_scope_cannot_create_session(auth, mock_db, scope):
    client, portal, values = auth
    portal.side_effect = [
        delegated_response(),
        introspection_response(**scope),
    ]
    await start(client)
    expected = 503 if "schema_version" in scope or scope.get("user_id") == "" else 401
    assert (await exchange(client)).status_code == expected
    assert not any(key.startswith("portal:session:") for key in values)


async def test_revocation_is_checked_each_request_and_logout_invalidates_session(auth, mock_db):
    client, portal, _ = auth
    await start(client)
    data = (await exchange(client)).json()
    headers = {"Authorization": f"Bearer {data['session_token']}"}
    portal.side_effect = None
    portal.return_value = introspection_response()
    assert (await client.get("/v1/auth/session", headers=headers)).status_code == 200
    from fastapi import HTTPException

    portal.side_effect = HTTPException(401, "Portal session is invalid; sign in again")
    assert (await client.get("/v1/auth/session", headers=headers)).status_code == 401
    assert (await client.post("/v1/auth/logout", headers=headers)).status_code == 200
    assert (await client.get("/v1/auth/session", headers=headers)).status_code == 401


async def test_expired_attempt_and_unknown_session_fail_closed(auth, mock_db):
    client, _, _ = auth
    assert (await exchange(client)).status_code == 400
    assert (await client.get("/v1/auth/session")).status_code == 401
    assert (
        await client.get("/v1/auth/session", headers={"Authorization": "Bearer unknown"})
    ).status_code == 401


async def test_two_installations_share_canonical_owner_but_keep_distinct_installation_ids(
    auth, mock_db
):
    client, portal, _ = auth
    identities = []
    for installation, state in [("installation-one", STATE), ("installation-two", "t" * 43)]:
        portal.side_effect = [
            delegated_response(),
            introspection_response(),
        ]
        await start(client, state=state)
        response = await exchange(client, state=state, installation_id=installation)
        assert response.status_code == 200
        identities.append(response.json()["identity"])
    assert identities[0] == identities[1]
    from app.db.models import PortalIdentityLink

    assert {
        call.args[0].installation_id
        for call in mock_db.add.call_args_list
        if isinstance(call.args[0], PortalIdentityLink)
    } == {"installation-one", "installation-two"}


async def test_authenticated_improve_rejects_expired_session_before_guest_quota(auth, mock_db):
    client, _, _ = auth
    response = await client.post(
        "/v1/improve",
        headers={"Authorization": "Bearer expired"},
        json={"text": "test", "installation_id": "installation"},
    )
    assert response.status_code == 401
    mock_db.quota_reserve.assert_not_awaited()


async def test_rejected_portal_code_cannot_be_retried(auth, mock_db):
    from fastapi import HTTPException

    client, portal, _ = auth
    portal.side_effect = HTTPException(401, "Invalid code")
    await start(client)
    assert (await exchange(client)).status_code == 401
    assert (await exchange(client)).status_code == 400
    mock_db.add.assert_not_called()


@pytest.mark.parametrize(
    "expiry",
    [
        0,
        -1,
        True,
        "3600",
        None,
        "2030-01-01T00:00:00",
        "2030-01-01T03:00:00+03:00",
        "20300101T000000Z",
        "2030-01-01T00:00Z",
    ],
)
async def test_invalid_portal_expiry_does_not_create_session(auth, mock_db, expiry):
    client, portal, values = auth
    portal.side_effect = [delegated_response(expires_at=expiry), introspection_response()]
    await start(client)
    assert (await exchange(client)).status_code == 502
    assert not any(key.startswith("portal:session:") for key in values)


async def test_portal_http_adapter_uses_server_auth_and_consumer_scope(auth, monkeypatch):
    import json

    import httpx

    original_client = httpx.AsyncClient
    requests = []

    def respond(request):
        requests.append(request)
        assert str(request.url) == "https://portal.test/internal/v1/backend-sessions/exchange"
        assert request.headers["Authorization"] == "Bearer server-secret"
        assert json.loads(request.content) == {"code": "one-time", "code_verifier": VERIFIER}
        return httpx.Response(200, json=delegated_response())

    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kwargs: original_client(transport=httpx.MockTransport(respond), **kwargs),
    )
    data = await real_portal_post("exchange", {"code": "one-time", "code_verifier": VERIFIER})
    assert data["access_token"] == DELEGATED_TOKEN
    assert len(requests) == 1


@pytest.mark.parametrize(
    "status, expected", [(401, 503), (410, 503), (429, 503), (500, 503), (302, 503)]
)
async def test_portal_http_adapter_fails_closed_without_exposing_response_secrets(
    auth, monkeypatch, status, expected
):
    import httpx
    from fastapi import HTTPException

    original_client = httpx.AsyncClient

    def respond(request):
        return httpx.Response(
            status, text="private token or secret", headers={"Location": "https://foreign.test"}
        )

    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kwargs: original_client(transport=httpx.MockTransport(respond), **kwargs),
    )
    with pytest.raises(HTTPException) as error:
        await real_portal_post("introspect", {"access_token": DELEGATED_TOKEN})
    assert error.value.status_code == expected
    assert "private" not in error.value.detail


async def test_session_deadline_does_not_move_during_identity_commit(auth, mock_db, monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr("time.time", lambda: clock[0])

    async def slow_commit():
        clock[0] += 120

    mock_db.commit.side_effect = slow_commit
    client, _, values = auth
    await start(client)
    response = await exchange(client)
    assert response.status_code == 200
    assert response.json()["expires_at"] == 4600


async def test_logout_invalidates_a_live_session_without_portal_revocation(auth, mock_db):
    client, portal, _ = auth
    await start(client)
    data = (await exchange(client)).json()
    headers = {"Authorization": f"Bearer {data['session_token']}"}
    portal.side_effect = None
    portal.return_value = introspection_response()
    assert (await client.get("/v1/auth/session", headers=headers)).status_code == 200
    assert (await client.post("/v1/auth/logout", headers=headers)).status_code == 200
    assert (await client.get("/v1/auth/session", headers=headers)).status_code == 401


@pytest.mark.parametrize("extension_id", ["evil.test/path?x=", "b" * 32])
async def test_callback_rejects_unregistered_return_target_from_attempt(auth, extension_id):
    import json

    from app.api.v1.auth import attempt_key

    client, _, values = auth
    await start(client)
    values[attempt_key(STATE)] = json.dumps(
        {"extension_id": extension_id, "code_challenge": CHALLENGE}
    )
    response = await client.post(
        "/v1/auth/callback/resolve",
        json={"state": STATE, "code": "code"},
        headers={"Origin": "http://test"},
    )
    assert response.status_code == 400


async def test_auth_start_throttles_before_allocating_new_attempts(auth):
    client, _, values = auth
    replies = [await start(client, state=f"{index:043d}") for index in range(11)]
    assert [reply.status_code for reply in replies[:10]] == [200] * 10
    assert replies[10].status_code == 429
    assert replies[10].headers["Retry-After"]
    assert sum(key.startswith("portal:attempt:") for key in values) == 10


async def test_auth_start_global_capacity_refuses_without_allocating_per_ip_state(auth):
    client, _, values = auth
    redis = app.dependency_overrides[get_redis]()
    redis.eval.side_effect = None
    redis.eval.return_value = 2
    assert (await start(client)).status_code == 429
    assert not any(key.startswith("portal:attempt:") for key in values)
    assert redis.eval.await_count == 1


async def test_ip_rejected_retries_do_not_exhaust_other_users_login_capacity(auth, monkeypatch):
    import os
    import uuid

    import redis.asyncio as aioredis

    from app.api.v1.auth import attempt_key
    from app.services.abuse_limiter import _key

    url = os.getenv("ABUSE_TEST_REDIS_URL")
    if not url:
        pytest.skip("ABUSE_TEST_REDIS_URL required for Redis integration test")
    monkeypatch.setattr(settings, "ip_salt", str(uuid.uuid4()))
    from httpx import ASGITransport, AsyncClient

    states = [f"{uuid.uuid4().hex}{index:011d}" for index in range(6)]
    shared_key = _key("portal-start-global", "all")
    first_ip_key = _key("portal-start-ip", "127.0.0.1")
    other_ip_key = _key("portal-start-ip", "192.0.2.2")
    async with aioredis.from_url(url) as redis:
        app.dependency_overrides[get_redis] = lambda: redis
        try:
            # Keep both windows open throughout the test; rejected requests must
            # leave shared capacity untouched regardless of retry volume.
            await redis.set(shared_key, 10, ex=3600)
            await redis.set(first_ip_key, 10, ex=3600)
            async with AsyncClient(
                transport=ASGITransport(app=app, client=("127.0.0.1", 1234)),
                base_url="http://test",
            ) as first_client:
                for state in states[:-1]:
                    assert (await start(first_client, state=state)).status_code == 429
            assert await redis.get(shared_key) == b"10"
            assert await redis.get(first_ip_key) == b"10"
            async with AsyncClient(
                transport=ASGITransport(app=app, client=("192.0.2.2", 1234)),
                base_url="http://test",
            ) as other_client:
                assert (await start(other_client, state=states[-1])).status_code == 200
            assert await redis.get(shared_key) == b"11"
        finally:
            await redis.delete(
                shared_key, first_ip_key, other_ip_key, *(attempt_key(state) for state in states)
            )


async def test_auth_admission_is_atomic_at_shared_capacity_and_does_not_allocate_rejected_ip_keys(
    auth, monkeypatch
):
    import asyncio
    import os
    import uuid

    import redis.asyncio as aioredis

    from app.api.v1.auth import attempt_key
    from app.services.abuse_limiter import _key

    url = os.getenv("ABUSE_TEST_REDIS_URL")
    if not url:
        pytest.skip("ABUSE_TEST_REDIS_URL required for Redis integration test")
    monkeypatch.setattr(settings, "ip_salt", str(uuid.uuid4()))
    from httpx import ASGITransport, AsyncClient

    states = [f"{uuid.uuid4().hex}{index:011d}" for index in range(20)]
    ips = [f"192.0.2.{index + 1}" for index in range(20)]
    shared_key = _key("portal-start-global", "all")
    ip_keys = [_key("portal-start-ip", ip) for ip in ips]
    async with aioredis.from_url(url) as redis:
        app.dependency_overrides[get_redis] = lambda: redis
        try:
            await redis.set(shared_key, 999, ex=900)

            async def submit(state, ip):
                async with AsyncClient(
                    transport=ASGITransport(app=app, client=(ip, 1234)),
                    base_url="http://test",
                ) as client:
                    return await start(client, state=state)

            replies = await asyncio.gather(
                *(submit(state, ip) for state, ip in zip(states, ips, strict=True))
            )
            assert [reply.status_code for reply in replies].count(200) == 1
            assert [reply.status_code for reply in replies].count(429) == 19
            assert await redis.get(shared_key) == b"1000"
            assert sum(value is not None for value in await redis.mget(ip_keys)) == 1
        finally:
            await redis.delete(shared_key, *ip_keys, *(attempt_key(state) for state in states))


async def test_auth_start_ignores_forged_forwarding_headers(auth):
    import httpx

    _, _, values = auth
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app, client=("192.0.2.10", 1234)),
        base_url="http://test",
    ) as client:
        replies = [
            await client.post(
                "/v1/auth/start",
                headers={
                    "X-Forwarded-For": f"198.51.100.{index}",
                    "X-Real-IP": f"203.0.113.{index}",
                },
                json={
                    "state": f"{index:043d}",
                    "code_challenge": CHALLENGE,
                    "extension_id": EXTENSION,
                },
            )
            for index in range(11)
        ]
    assert [reply.status_code for reply in replies] == [200] * 10 + [429]
    assert sum(key.startswith("portal:attempt:") for key in values) == 10


async def test_auth_start_accepts_forwarded_peers_only_from_trusted_proxy(auth):
    import httpx
    from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware

    proxy_app = ProxyHeadersMiddleware(app, trusted_hosts=["192.0.2.1"])
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=proxy_app, client=("192.0.2.1", 1234)),
        base_url="http://test",
    ) as client:
        for index in range(11):
            response = await client.post(
                "/v1/auth/start",
                headers={"X-Forwarded-For": f"198.51.100.{index}"},
                json={
                    "state": f"{index:043d}",
                    "code_challenge": CHALLENGE,
                    "extension_id": EXTENSION,
                },
            )
            assert response.status_code == 200


@pytest.mark.parametrize("stage", ["commit", "publication"])
async def test_exchange_expired_during_persistence_cleans_session_and_requires_retry(
    auth, mock_db, monkeypatch, stage
):
    clock = [1000.0]
    monkeypatch.setattr("time.time", lambda: clock[0])

    async def slow_commit():
        clock[0] += 3600

    if stage == "commit":
        mock_db.commit.side_effect = slow_commit
    else:
        redis = app.dependency_overrides[get_redis]()
        put = redis.set.side_effect

        async def slow_write(key, value, **kwargs):
            result = await put(key, value, **kwargs)
            if key.startswith("portal:session:"):
                clock[0] += 3600
            return result

        redis.set.side_effect = slow_write
    client, _, values = auth
    await start(client)
    response = await exchange(client)
    assert response.status_code == 503
    assert not any(key.startswith("portal:session:") for key in values)


@pytest.mark.parametrize("stage", ["exchange", "introspect", "commit", "redis_set"])
async def test_exchange_overall_timeout_cleans_local_session(auth, mock_db, monkeypatch, stage):
    import asyncio

    from app.api.v1 import auth as auth_routes

    entered = asyncio.Event()
    budget = 12345
    monkeypatch.setattr(auth_routes, "EXCHANGE_TIMEOUT_SECONDS", budget)
    loop = asyncio.get_running_loop()
    call_later = loop.call_later
    timers = []

    def controlled_timer(delay, callback, *args, **kwargs):
        handle = call_later(delay, callback, *args, **kwargs)
        if delay == budget:
            timers.append((callback, args, handle))
        return handle

    monkeypatch.setattr(loop, "call_later", controlled_timer)
    client, portal, values = auth
    redis = app.dependency_overrides[get_redis]()
    if stage in ("exchange", "introspect"):

        async def stalled_portal(operation, payload):
            if operation == stage:
                entered.set()
                await asyncio.Event().wait()
            return delegated_response() if operation == "exchange" else introspection_response()

        portal.side_effect = stalled_portal
    elif stage == "commit":

        async def stalled_commit():
            entered.set()
            await asyncio.Event().wait()

        mock_db.commit.side_effect = stalled_commit
    else:
        put = redis.set.side_effect

        async def stalled_put(key, value, **kwargs):
            result = await put(key, value, **kwargs)
            if key.startswith("portal:session:"):
                entered.set()
                await asyncio.Event().wait()
            return result

        redis.set.side_effect = stalled_put
    await start(client)
    request = asyncio.create_task(exchange(client))
    try:
        await asyncio.wait_for(entered.wait(), 0.5)
        assert len(timers) == 1
        callback, args, handle = timers[0]
        handle.cancel()
        callback(*args)
        response = await asyncio.wait_for(request, 0.5)
        assert response.status_code == 503
        assert not any(key.startswith("portal:session:") for key in values)
    finally:
        request.cancel()
        await asyncio.gather(request, return_exceptions=True)
        for _, _, handle in timers:
            handle.cancel()


async def test_cancel_after_redis_write_waits_for_cleanup(auth, mock_db):
    import asyncio

    client, _, values = auth
    redis = app.dependency_overrides[get_redis]()
    written = asyncio.Event()
    cleanup_started = asyncio.Event()
    release_cleanup = asyncio.Event()
    put = redis.set.side_effect
    delete = redis.delete.side_effect

    async def interrupted_put(key, value, **kwargs):
        result = await put(key, value, **kwargs)
        if key.startswith("portal:session:"):
            written.set()
            await asyncio.Event().wait()
        return result

    async def delayed_delete(key):
        cleanup_started.set()
        await release_cleanup.wait()
        return await delete(key)

    redis.set.side_effect = interrupted_put
    redis.delete.side_effect = delayed_delete
    await start(client)
    task = asyncio.create_task(exchange(client))
    await asyncio.wait_for(written.wait(), 0.5)
    task.cancel()
    try:
        await asyncio.wait_for(cleanup_started.wait(), 0.5)
        assert not task.done()
    finally:
        release_cleanup.set()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert not any(key.startswith("portal:session:") for key in values)


async def test_exchange_deadline_is_shared_by_portal_calls_and_persistence(
    auth, mock_db, monkeypatch
):
    import asyncio

    from app.api.v1 import auth as auth_routes

    # Drive the response timer manually, after both upstream calls completed and
    # commit began. No short sleeps or scheduler-speed assumptions are involved.
    budget = 12345
    monkeypatch.setattr(auth_routes, "EXCHANGE_TIMEOUT_SECONDS", budget)
    loop = asyncio.get_running_loop()
    call_later = loop.call_later
    timers = []
    entered_commit = asyncio.Event()
    commit_cancelled = asyncio.Event()

    def controlled_timer(delay, callback, *args, **kwargs):
        handle = call_later(delay, callback, *args, **kwargs)
        if delay == budget:
            timers.append((callback, args, handle))
        return handle

    monkeypatch.setattr(loop, "call_later", controlled_timer)
    client, portal, values = auth
    stages = []

    async def immediate_portal(operation, payload):
        assert len(timers) == 1, "A single deadline must cover every stage"
        stages.append(operation)
        if operation == "exchange":
            return delegated_response()
        return introspection_response()

    async def commit():
        assert stages == ["exchange", "introspect"]
        assert len(timers) == 1, "Persistence must inherit the original deadline"
        entered_commit.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            commit_cancelled.set()
            raise

    portal.side_effect = immediate_portal
    mock_db.commit.side_effect = commit
    await start(client)
    request = asyncio.create_task(exchange(client))
    try:
        await asyncio.wait_for(entered_commit.wait(), 0.5)
        callback, args, handle = timers[0]
        handle.cancel()
        callback(*args)
        response = await asyncio.wait_for(request, 0.5)
        assert response.status_code == 503
        await asyncio.wait_for(commit_cancelled.wait(), 0.5)
        assert stages == ["exchange", "introspect"]
        assert not any(key.startswith("portal:session:") for key in values)
    finally:
        request.cancel()
        await asyncio.gather(request, return_exceptions=True)
        for _, _, handle in timers:
            handle.cancel()


async def test_far_future_absolute_expiry_is_capped(auth, mock_db):
    from app.services.portal_auth import SESSION_MAX_TTL

    client, portal, _ = auth
    portal.side_effect = [
        delegated_response(expires_at="9999-12-31T23:59:59Z"),
        introspection_response(valid_until="9999-12-31T23:59:59Z"),
    ]
    await start(client)
    response = await exchange(client)
    assert response.status_code == 200
    import time

    assert 0 < response.json()["expires_at"] - time.time() <= SESSION_MAX_TTL


@pytest.mark.parametrize("suppress_cancel", [False, True])
async def test_exchange_responds_before_database_cancellation_unwinds(
    auth, mock_db, monkeypatch, suppress_cancel
):
    import asyncio

    from app.api.v1 import auth as auth_routes

    budget = 12345
    monkeypatch.setattr(auth_routes, "EXCHANGE_TIMEOUT_SECONDS", budget)
    loop = asyncio.get_running_loop()
    call_later = loop.call_later
    timers = []

    def controlled_timer(delay, callback, *args, **kwargs):
        handle = call_later(delay, callback, *args, **kwargs)
        if delay == budget:
            timers.append((callback, args, handle))
        return handle

    monkeypatch.setattr(loop, "call_later", controlled_timer)
    from contextlib import asynccontextmanager

    closed = asyncio.Event()

    @asynccontextmanager
    async def owned_session():
        try:
            yield mock_db
        finally:
            closed.set()

    monkeypatch.setattr(auth_routes, "async_session_factory", owned_session)
    entered = asyncio.Event()
    cancelled = asyncio.Event()
    release = asyncio.Event()
    finished = asyncio.Event()

    async def stalled_commit():
        entered.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            cancelled.set()
            await release.wait()
            if not suppress_cancel:
                raise
        finally:
            finished.set()

    mock_db.commit.side_effect = stalled_commit
    client, _, values = auth
    await start(client)
    request = asyncio.create_task(exchange(client))
    try:
        await asyncio.wait_for(entered.wait(), 0.5)
        callback, args, handle = timers[0]
        handle.cancel()
        callback(*args)
        await asyncio.wait_for(cancelled.wait(), 0.5)
        done, _ = await asyncio.wait({request}, timeout=0.1)
        assert request in done, "HTTP response waited for database cancellation"
        assert request.result().status_code == 503
        assert not finished.is_set()
        assert not closed.is_set(), "Request must not close a session still in use"
        assert not any(key.startswith("portal:session:") for key in values)
    finally:
        for _, _, handle in timers:
            handle.cancel()
        release.set()
        await asyncio.wait_for(finished.wait(), 0.5)
        await request
        await asyncio.wait_for(
            asyncio.gather(*auth_routes._exchange_tasks, return_exceptions=True), 0.5
        )
    assert not any(key.startswith("portal:session:") for key in values)

    assert closed.is_set()
    redis = app.dependency_overrides[get_redis]()
    assert not any(call.args[0].startswith("portal:session:") for call in redis.set.call_args_list)


async def test_late_redis_publication_is_removed_after_timeout_response(auth, monkeypatch):
    import asyncio

    from app.api.v1 import auth as auth_routes

    budget = 12345
    monkeypatch.setattr(auth_routes, "EXCHANGE_TIMEOUT_SECONDS", budget)
    loop = asyncio.get_running_loop()
    call_later = loop.call_later
    timers = []

    def controlled_timer(delay, callback, *args, **kwargs):
        handle = call_later(delay, callback, *args, **kwargs)
        if delay == budget:
            timers.append((callback, args, handle))
        return handle

    monkeypatch.setattr(loop, "call_later", controlled_timer)
    client, _, values = auth
    redis = app.dependency_overrides[get_redis]()
    put = redis.set.side_effect
    entered = asyncio.Event()
    cancelled = asyncio.Event()
    release = asyncio.Event()
    written = asyncio.Event()

    async def delayed_write(key, value, **kwargs):
        if key.startswith("portal:session:"):
            entered.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled.set()
                await release.wait()
            result = await put(key, value, **kwargs)
            written.set()
            return result
        return await put(key, value, **kwargs)

    redis.set.side_effect = delayed_write
    await start(client)
    request = asyncio.create_task(exchange(client))
    try:
        await asyncio.wait_for(entered.wait(), 0.5)
        callback, args, handle = timers[0]
        handle.cancel()
        callback(*args)
        response = await asyncio.wait_for(request, 0.5)
        assert response.status_code == 503
        await asyncio.wait_for(cancelled.wait(), 0.5)
        assert redis.delete.await_count >= 1
        assert not written.is_set()
    finally:
        for _, _, handle in timers:
            handle.cancel()
        release.set()
        await request
        await asyncio.wait_for(
            asyncio.gather(*auth_routes._exchange_tasks, return_exceptions=True), 0.5
        )
    assert written.is_set()
    assert not any(key.startswith("portal:session:") for key in values)


async def test_v2_creation_uses_earliest_absolute_deadline_and_access_token_payload(
    auth, monkeypatch
):
    from app.services.portal_auth import prepare_session

    monkeypatch.setattr(time, "time", lambda: 1000.75)
    _, portal, _ = auth
    portal.side_effect = [introspection_response(valid_until="1970-01-01T00:25:00.900Z")]
    identity, expiry = await prepare_session(
        delegated_response(expires_at="1970-01-01T00:33:20.900Z")
    )
    assert identity.as_dict() == IDENTITY
    assert expiry == 1500
    portal.assert_awaited_once_with("introspect", {"access_token": DELEGATED_TOKEN})


@pytest.mark.parametrize(
    "field,value",
    [
        ("schema_version", None),
        ("schema_version", 1),
        ("schema_version", True),
        ("schema_version", 2.0),
        ("token_type", "bearer"),
        ("consumer_policy_revision", 0),
        ("consumer_policy_revision", True),
        ("consumer_policy_revision", 1.0),
        ("consumer_policy_revision", "1"),
        ("consumer_policy_revision", 2**53),
        ("user_id", "user"),
    ],
)
async def test_exchange_rejects_non_v2_or_invalid_identity_envelopes(auth, field, value):
    from fastapi import HTTPException

    from app.services.portal_auth import prepare_session

    _, portal, _ = auth
    portal.side_effect = [introspection_response()]
    with pytest.raises(HTTPException):
        await prepare_session(delegated_response(**{field: value}))


@pytest.mark.parametrize(
    "change",
    [
        {"consumer_policy_revision": 2},
        {"user_id": "00000000-0000-4000-8000-000000000002"},
        {"schema_version": 1},
        {"consumer_policy_revision": True},
        {"valid_until": "1970-01-01T00:00:00Z"},
        {"valid_until": None},
    ],
)
async def test_creation_rejects_introspection_identity_policy_and_deadline_changes(auth, change):
    from fastapi import HTTPException

    from app.services.portal_auth import prepare_session

    _, portal, _ = auth
    portal.side_effect = [introspection_response(**change)]
    with pytest.raises(HTTPException):
        await prepare_session(delegated_response())


@pytest.mark.parametrize(
    "change",
    [
        {"tenant_id": "foreign"},
        {"region": "foreign"},
        {"consumer_id": "foreign"},
        {"consumer_policy_revision": 2},
        {"user_id": "00000000-0000-4000-8000-000000000002"},
        {"valid_until": "1970-01-01T00:00:00Z"},
    ],
)
async def test_protected_request_rejects_changed_v2_authority_and_removes_session(auth, change):
    client, portal, values = auth
    await start(client)
    data = (await exchange(client)).json()
    portal.side_effect = None
    portal.return_value = introspection_response(**change)
    response = await client.get(
        "/v1/auth/session", headers={"Authorization": f"Bearer {data['session_token']}"}
    )
    assert response.status_code == 401
    assert not any(key.startswith("portal:session:") for key in values)


async def test_protected_request_does_not_extend_saved_absolute_deadline(auth, monkeypatch):
    import json

    from app.services.portal_auth import session_key

    client, portal, values = auth
    await start(client)
    data = (await exchange(client)).json()
    key = session_key(data["session_token"])
    saved = values[key]
    assert json.loads(saved)["consumer_policy_revision"] == 1
    portal.side_effect = None
    portal.return_value = introspection_response(valid_until="9999-12-31T23:59:59Z")
    headers = {"Authorization": f"Bearer {data['session_token']}"}
    assert (await client.get("/v1/auth/session", headers=headers)).status_code == 200
    assert values[key] == saved
    monkeypatch.setattr(time, "time", lambda: data["expires_at"])
    assert (await client.get("/v1/auth/session", headers=headers)).status_code == 401


async def test_protected_request_rechecks_saved_deadline_after_introspection(auth, monkeypatch):
    from app.services.portal_auth import session_key

    client, portal, values = auth
    clock = [1000.0]
    monkeypatch.setattr(time, "time", lambda: clock[0])
    await start(client)
    data = (await exchange(client)).json()
    key = session_key(data["session_token"])

    async def delayed_introspection(operation, payload):
        clock[0] = data["expires_at"]
        return introspection_response(valid_until="9999-12-31T23:59:59Z")

    portal.side_effect = delayed_introspection
    response = await client.get(
        "/v1/auth/session", headers={"Authorization": f"Bearer {data['session_token']}"}
    )
    assert response.status_code == 401
    assert key not in values


async def test_duplicate_refusal_codes_preserve_local_handle(auth, monkeypatch):
    import httpx

    from app.services import portal_auth

    client, _, values = auth
    await start(client)
    data = (await exchange(client)).json()
    key = portal_auth.session_key(data["session_token"])
    original = httpx.AsyncClient
    raw = b'{"detail":{"code":"service_unauthorized","code":"backend_delegation_expired"}}'
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kw: original(
            transport=httpx.MockTransport(
                lambda request: httpx.Response(
                    401, content=raw, headers={"Content-Type": "application/json"}
                )
            ),
            **kw,
        ),
    )
    monkeypatch.setattr(portal_auth, "portal_post", real_portal_post)
    response = await client.get(
        "/v1/auth/session", headers={"Authorization": f"Bearer {data['session_token']}"}
    )
    assert response.status_code == 503
    assert key in values


@pytest.mark.parametrize(
    "status,code", [(401, "service_unauthorized"), (403, "backend_session_forbidden")]
)
async def test_service_auth_failure_preserves_handle_until_portal_recovers(
    auth, monkeypatch, status, code
):
    import httpx

    from app.services import portal_auth
    from app.services.portal_auth import session_key

    client, _, values = auth
    await start(client)
    handle = (await exchange(client)).json()["session_token"]
    original_record = values[session_key(handle)]
    original_client = httpx.AsyncClient
    unavailable = True

    def respond(request):
        if unavailable:
            return httpx.Response(
                status, json={"detail": {"code": code, "private": "server-secret"}}
            )
        return httpx.Response(200, json=introspection_response())

    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kwargs: original_client(transport=httpx.MockTransport(respond), **kwargs),
    )
    monkeypatch.setattr(portal_auth, "portal_post", real_portal_post)
    headers = {"Authorization": f"Bearer {handle}"}
    response = await client.get("/v1/auth/session", headers=headers)
    assert response.status_code == 503
    assert "server-secret" not in response.text
    assert values[session_key(handle)] == original_record
    unavailable = False
    assert (await client.get("/v1/auth/session", headers=headers)).status_code == 200
    assert values[session_key(handle)] == original_record


@pytest.mark.parametrize("code", ["backend_parent_authority_invalid", "backend_delegation_expired"])
async def test_definitive_portal_session_refusal_removes_handle(auth, monkeypatch, code):
    import httpx

    from app.services import portal_auth
    from app.services.portal_auth import session_key

    client, _, values = auth
    await start(client)
    handle = (await exchange(client)).json()["session_token"]
    original_client = httpx.AsyncClient
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kwargs: original_client(
            transport=httpx.MockTransport(
                lambda request: httpx.Response(401, json={"detail": {"code": code}})
            ),
            **kwargs,
        ),
    )
    monkeypatch.setattr(portal_auth, "portal_post", real_portal_post)
    assert (
        await client.get("/v1/auth/session", headers={"Authorization": f"Bearer {handle}"})
    ).status_code == 401
    assert session_key(handle) not in values


@pytest.mark.parametrize(
    "operation,status,body,expected",
    [
        ("exchange", 401, {"detail": {"code": "backend_session_code_invalid"}}, 401),
        ("introspect", 401, {"detail": {"code": "backend_session_code_invalid"}}, 503),
        ("introspect", 401, {"detail": {"code": "unknown_refusal"}}, 503),
        ("introspect", 401, {"detail": "private"}, 503),
        ("introspect", 401, {"detail": {"code": []}}, 503),
        ("introspect", 401, [], 503),
        ("introspect", 404, {"detail": {"code": "backend_parent_authority_invalid"}}, 503),
        ("introspect", 403, {"detail": {"code": "backend_delegation_expired"}}, 503),
    ],
)
async def test_portal_refusal_classification_uses_only_definitive_operation_codes(
    auth, monkeypatch, operation, status, body, expected
):
    import httpx
    from fastapi import HTTPException

    original_client = httpx.AsyncClient
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kwargs: original_client(
            transport=httpx.MockTransport(lambda request: httpx.Response(status, json=body)),
            **kwargs,
        ),
    )
    with pytest.raises(HTTPException) as error:
        await real_portal_post(operation, {})
    assert error.value.status_code == expected
    assert "private" not in error.value.detail


@pytest.mark.parametrize(
    "change",
    [
        {"schema_version": 1},
        {"schema_version": True},
        {"schema_version": None},
        {"tenant_id": None},
        {"region": []},
        {"consumer_id": ""},
        {"user_id": "invalid-private-user"},
        {"consumer_policy_revision": True},
        {"consumer_policy_revision": 0},
        {"valid_until": None},
        {"valid_until": "private-malformed-date"},
        {"valid_until": "2099-01-01T00:00:00+01:00"},
        {"valid_until": "19700101T000000Z"},
        {"valid_until": "20990101T000000Z"},
        {"valid_until": "1970-01-01T00:00Z"},
        {"valid_until": "2099-01-01T000000Z"},
        {"valid_until": "1970-01-01T00:00:00,123Z"},
        {"valid_until": "2099-01-01T00:00:00-00:00"},
        {"valid_until": "2099-01-01T00:00:00+00:00:00"},
    ],
)
async def test_malformed_success_envelope_preserves_handle_until_recovery(
    auth, monkeypatch, change
):
    import httpx

    from app.services import portal_auth
    from app.services.portal_auth import session_key

    client, _, values = auth
    await start(client)
    handle = (await exchange(client)).json()["session_token"]
    original_record = values[session_key(handle)]
    original_client = httpx.AsyncClient
    malformed = True

    def respond(request):
        return httpx.Response(200, json=introspection_response(**(change if malformed else {})))

    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kwargs: original_client(transport=httpx.MockTransport(respond), **kwargs),
    )
    monkeypatch.setattr(portal_auth, "portal_post", real_portal_post)
    headers = {"Authorization": f"Bearer {handle}"}
    response = await client.get("/v1/auth/session", headers=headers)
    assert response.status_code == 503
    assert response.json() == {"detail": "Portal authentication is unavailable"}
    assert values[session_key(handle)] == original_record
    malformed = False
    assert (await client.get("/v1/auth/session", headers=headers)).status_code == 200
    assert values[session_key(handle)] == original_record


@pytest.mark.parametrize(
    "deadline",
    [
        "2099-01-01T00:00:00Z",
        "2099-01-01T00:00:00.123Z",
        "2099-01-01T00:00:00+00:00",
        "2099-01-01T00:00:00.123+00:00",
    ],
)
async def test_valid_utc_timestamp_forms_create_and_validate_session(auth, deadline):
    client, portal, _ = auth
    portal.side_effect = [
        delegated_response(expires_at=deadline),
        introspection_response(valid_until=deadline),
        introspection_response(valid_until=deadline),
    ]
    await start(client)
    response = await exchange(client)
    assert response.status_code == 200
    headers = {"Authorization": f"Bearer {response.json()['session_token']}"}
    assert (await client.get("/v1/auth/session", headers=headers)).status_code == 200


@pytest.mark.parametrize("paid_enabled", [False, True])
async def test_auth_config_links_only_prompt_optimizer_checkout(
    auth, client, monkeypatch, paid_enabled
):
    monkeypatch.setattr(settings, "portal_paid_access_enabled", paid_enabled)
    monkeypatch.setattr(settings, "portal_region", "ru")
    monkeypatch.setattr(
        settings, "portal_authorize_url", "https://portal.test/ru/backend/authorize"
    )
    response = await client.get("/v1/auth/config")
    assert response.status_code == 200
    assert response.json() == {
        "enabled": True,
        "purchase_url": "https://portal.test/ru/products/prompt_optimizer"
        if paid_enabled
        else None,
    }
    assert response.headers["cache-control"] == "no-store"


async def test_disabled_auth_config_has_no_checkout(client, monkeypatch):
    monkeypatch.setattr(settings, "portal_service_key", None)
    response = await client.get("/v1/auth/config")
    assert response.json() == {"enabled": False, "purchase_url": None}

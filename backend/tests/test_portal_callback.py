import json
from html.parser import HTMLParser
from unittest.mock import AsyncMock
from urllib.parse import parse_qs, urlparse

import pytest

from app.api.v1.auth import attempt_key
from app.config import settings
from app.dependencies import get_redis
from app.main import app

STATE = "s" * 43
EXTENSION = "a" * 32
ORIGIN = {"Origin": "http://test"}


@pytest.fixture
async def callback_client(client, monkeypatch):
    for key, value in {
        "portal_api_url": "https://portal.test",
        "portal_authorize_url": "https://portal.test/authorize",
        "portal_service_key": "server-secret",
        "portal_consumer_id": "optimizer",
        "portal_tenant_id": "tenant",
        "portal_region": "test",
        "portal_callback_url": "https://api.test/v1/auth/callback",
        "allowed_origins": f"chrome-extension://{EXTENSION}",
    }.items():
        monkeypatch.setattr(settings, key, value)
    values = {
        attempt_key(STATE): json.dumps({"extension_id": EXTENSION, "code_challenge": "c" * 43})
    }
    redis = AsyncMock()
    redis.get.side_effect = lambda key: values.get(key)
    redis.eval.return_value = 0
    redis.set.return_value = True
    app.dependency_overrides[get_redis] = lambda: redis
    return client, values


async def resolve(client, **body):
    return await client.post(
        "/v1/auth/callback/resolve",
        json={"state": STATE, "code": "one-time-code", **body},
        headers=ORIGIN,
    )


async def test_callback_serves_hardened_fragment_relay(callback_client):
    client, _ = callback_client
    response = await client.get("/v1/auth/callback")
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/html")
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["referrer-policy"] == "no-referrer"
    policy = response.headers["content-security-policy"]
    assert "'unsafe-inline'" not in policy
    assert "frame-ancestors 'none'" in policy
    assert "connect-src 'self'" in policy
    assert "script-src 'nonce-" in policy
    assert "one-time-code" not in response.text
    assert "Close this sign-in window, then try signing in again" in response.text

    class StatusParser(HTMLParser):
        def handle_starttag(self, tag, attrs):
            attributes = dict(attrs)
            if attributes.get("id") == "status":
                self.status = attributes

    status = StatusParser()
    status.feed(response.text)
    assert status.status["role"] == "status"
    assert status.status["aria-live"] == "polite"
    assert status.status["aria-atomic"] == "true"


async def test_callback_does_not_accept_legacy_query_secrets(callback_client):
    client, _ = callback_client
    response = await client.get("/v1/auth/callback?state=secret&code=secret")
    assert response.status_code == 400
    assert "secret" not in response.text
    assert response.headers["cache-control"] == "no-store"


async def test_resolve_uses_saved_extension_and_preserves_attempt_for_exchange(callback_client):
    client, values = callback_client
    response = await resolve(client)
    assert response.status_code == 200
    target = urlparse(response.json()["redirect_url"])
    assert target.scheme == "https"
    assert target.netloc == f"{EXTENSION}.chromiumapp.org"
    assert target.path == "/portal-callback"
    assert not target.query
    assert parse_qs(target.fragment) == {"state": [STATE], "code": ["one-time-code"]}
    assert attempt_key(STATE) in values
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["referrer-policy"] == "no-referrer"


async def test_resolve_cancellation_never_reflects_portal_error(callback_client):
    client, _ = callback_client
    response = await resolve(client, code=None, error="private portal detail")
    assert response.status_code == 200
    assert parse_qs(urlparse(response.json()["redirect_url"]).fragment) == {
        "state": [STATE],
        "error": ["access_denied"],
    }
    assert "private" not in response.text


@pytest.mark.parametrize(
    "body",
    [
        {"state": "short"},
        {"state": "x" * 129},
        {"state": "x" * 43},
        {"code": ""},
        {"code": "x" * 2049},
        {"code": None},
        {"error": "x" * 129},
        {"redirect_url": "https://evil.test"},
    ],
)
async def test_resolve_rejects_bad_or_expired_attempt_without_echo(callback_client, body):
    client, _ = callback_client
    response = await resolve(client, **body)
    assert response.status_code == 400
    assert response.json() == {"detail": "Invalid or expired login attempt"}
    assert response.headers["cache-control"] == "no-store"


@pytest.mark.parametrize(
    "saved",
    [
        "not-json",
        "[]",
        '{"extension_id":"https://evil.test"}',
        json.dumps({"extension_id": "b" * 32}),
    ],
)
async def test_resolve_rejects_malformed_or_unregistered_saved_target(callback_client, saved):
    client, values = callback_client
    values[attempt_key(STATE)] = saved
    response = await resolve(client)
    assert response.status_code == 400
    assert response.json() == {"detail": "Invalid or expired login attempt"}


@pytest.mark.parametrize("origin", [None, "https://evil.test", "http://test.evil.test", "null"])
async def test_resolve_requires_same_origin(callback_client, origin):
    client, _ = callback_client
    response = await client.post(
        "/v1/auth/callback/resolve",
        json={"state": STATE, "code": "code"},
        headers={"Origin": origin} if origin else {},
    )
    assert response.status_code == 400
    assert "redirect_url" not in response.text


async def test_start_uses_only_v2_authorize_query(callback_client):
    client, _ = callback_client
    response = await client.post(
        "/v1/auth/start",
        json={"state": "t" * 43, "code_challenge": "c" * 43, "extension_id": EXTENSION},
    )
    assert response.status_code == 200
    assert parse_qs(urlparse(response.json()["authorization_url"]).query) == {
        "consumer_id": ["optimizer"],
        "state": ["t" * 43],
        "code_challenge": ["c" * 43],
        "code_challenge_method": ["S256"],
    }


@pytest.mark.parametrize("body", [b'{"state":', b"[" * 2000 + b"]" * 2000, b"x" * 8193])
async def test_resolve_rejects_malformed_or_oversized_json(callback_client, body):
    client, _ = callback_client
    response = await client.post(
        "/v1/auth/callback/resolve",
        content=body,
        headers={**ORIGIN, "Content-Type": "application/json"},
    )
    assert response.status_code == 400
    assert response.json() == {"detail": "Invalid or expired login attempt"}


async def test_resolve_rejects_non_unicode_code_without_server_error(callback_client):
    client, _ = callback_client
    response = await client.post(
        "/v1/auth/callback/resolve",
        content=json.dumps({"state": STATE, "code": "\ud800"}),
        headers={**ORIGIN, "Content-Type": "application/json"},
    )
    assert response.status_code == 400
    assert response.json() == {"detail": "Invalid or expired login attempt"}

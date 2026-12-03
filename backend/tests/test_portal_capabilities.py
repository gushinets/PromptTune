import hashlib
import json

import pytest

from app.config import settings

PATH = "/internal/v1/capability-manifest?tenant_id=anytoolai&region=ru"


@pytest.fixture
def reverse_portal(monkeypatch):
    monkeypatch.setattr(settings, "portal_backend_service_key", "reverse-test-key", raising=False)
    monkeypatch.setattr(
        settings, "portal_backend_permissions", "manifest:read,access:invalidate", raising=False
    )
    monkeypatch.setattr(settings, "portal_tenant_id", "anytoolai")
    monkeypatch.setattr(settings, "portal_region", "ru")
    monkeypatch.setattr(settings, "portal_consumer_id", "prompt-optimizer")


async def test_portal_discovers_enabled_paid_capability(client, reverse_portal):
    response = await client.get(PATH, headers={"Authorization": "Bearer reverse-test-key"})
    assert response.status_code == 200
    body = response.json()
    assert body["schema_version"] == 1
    assert body["products"] == [{"product_id": "prompt_optimizer", "enabled": True}]
    assert body["usage_metrics"] == [
        {
            "product_id": "prompt_optimizer",
            "metric_key": "prompt_optimizer.improvements",
            "unit": "improvement",
            "enabled": True,
        }
    ]
    semantic = {
        key: body[key]
        for key in ("schema_version", "tenant_id", "region", "products", "usage_metrics")
    }
    digest = hashlib.sha256(
        json.dumps(semantic, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
    ).hexdigest()
    assert body["manifest_version"] == f"sha256:{digest}"
    assert response.headers["cache-control"] == "no-store"


@pytest.mark.parametrize(
    "authorization", [None, "Bearer", "Bearer forward-test-key", "Basic reverse-test-key"]
)
async def test_manifest_rejects_missing_or_foreign_credentials(
    client, reverse_portal, authorization
):
    headers = {"Authorization": authorization} if authorization else {}
    response = await client.get(PATH, headers=headers)
    assert response.status_code == 401
    assert response.headers["www-authenticate"] == "Bearer"
    assert response.headers["cache-control"] == "no-store"


@pytest.mark.parametrize(
    "suffix,headers",
    [
        ("?tenant_id=other&region=ru", {}),
        ("?tenant_id=anytoolai&region=other", {}),
        ("?tenant_id=anytoolai&region=ru", {"Origin": "https://portal.test"}),
    ],
)
async def test_manifest_rejects_foreign_scope_and_browser(client, reverse_portal, suffix, headers):
    response = await client.get(
        "/internal/v1/capability-manifest" + suffix,
        headers={"Authorization": "Bearer reverse-test-key", **headers},
    )
    assert response.status_code == 403


async def test_manifest_requires_explicit_permission(client, reverse_portal, monkeypatch):
    monkeypatch.setattr(settings, "portal_backend_permissions", "access:invalidate", raising=False)
    response = await client.get(PATH, headers={"Authorization": "Bearer reverse-test-key"})
    assert response.status_code == 403


async def test_manifest_refuses_duplicate_scope(client, reverse_portal):
    response = await client.get(
        PATH + "&region=ru", headers={"Authorization": "Bearer reverse-test-key"}
    )
    assert response.status_code == 422


async def test_invalidations_ack_only_committed_revision(client, reverse_portal, quota_sessions):
    from app.dependencies import get_db
    from app.main import app
    from app.services.portal_access import PortalAccessService

    async def database():
        async with quota_sessions() as session:
            yield session

    app.dependency_overrides[get_db] = database
    body = {
        "schema_version": 1,
        "tenant_id": "anytoolai",
        "region": "ru",
        "user_id": "11111111-1111-4111-8111-111111111111",
        "access_revision": 9,
    }
    for revision in (9, 8, 9):
        response = await client.post(
            "/internal/v1/access-invalidations",
            json={**body, "access_revision": revision},
            headers={"Authorization": "Bearer reverse-test-key"},
        )
        assert response.status_code == 204
        assert response.content == b""
        assert response.headers["cache-control"] == "no-store"
    async with quota_sessions() as db:
        from app.services.portal_auth import PortalIdentity

        state = await PortalAccessService(db)._locked(
            PortalIdentity(
                tenant_id="anytoolai",
                region="ru",
                consumer_id="prompt-optimizer",
                user_id=body["user_id"],
            )
        )
        assert state.access_floor == 9


@pytest.mark.parametrize(
    "patch",
    [
        {"schema_version": True},
        {"schema_version": 2},
        {"user_id": "bad"},
        {"access_revision": True},
        {"access_revision": -1},
        {"access_revision": 2**53},
        {"consumer_id": "foreign"},
    ],
)
async def test_invalidations_reject_bad_envelope_without_database(client, reverse_portal, patch):
    response = await client.post(
        "/internal/v1/access-invalidations",
        json={
            "schema_version": 1,
            "tenant_id": "anytoolai",
            "region": "ru",
            "user_id": "11111111-1111-4111-8111-111111111111",
            "access_revision": 9,
            **patch,
        },
        headers={"Authorization": "Bearer reverse-test-key"},
    )
    assert response.status_code == 422
    assert response.json() == {"detail": "Invalid access invalidation"}


async def test_invalidations_do_not_ack_failed_commit(client, reverse_portal, mock_db):
    from sqlalchemy.exc import OperationalError

    mock_db.execute.side_effect = OperationalError("query", {}, Exception("storage unavailable"))
    response = await client.post(
        "/internal/v1/access-invalidations",
        json={
            "schema_version": 1,
            "tenant_id": "anytoolai",
            "region": "ru",
            "user_id": "11111111-1111-4111-8111-111111111111",
            "access_revision": 9,
        },
        headers={"Authorization": "Bearer reverse-test-key"},
    )
    assert response.status_code == 503
    assert "storage unavailable" not in response.text


@pytest.mark.parametrize(
    "headers,scope,status",
    [
        ({}, "anytoolai", 401),
        ({"Authorization": "Bearer forward-test-key"}, "anytoolai", 401),
        ({"Authorization": "Bearer reverse-test-key", "Origin": "null"}, "anytoolai", 403),
        ({"Authorization": "Bearer reverse-test-key"}, "foreign", 403),
    ],
)
async def test_invalidations_require_reverse_identity_and_scope(
    client, reverse_portal, headers, scope, status
):
    response = await client.post(
        "/internal/v1/access-invalidations",
        json={
            "schema_version": 1,
            "tenant_id": scope,
            "region": "ru",
            "user_id": "11111111-1111-4111-8111-111111111111",
            "access_revision": 9,
        },
        headers=headers,
    )
    assert response.status_code == status
    if status == 401:
        assert response.headers["www-authenticate"] == "Bearer"


async def test_invalidations_reject_duplicate_members(client, reverse_portal):
    response = await client.post(
        "/internal/v1/access-invalidations",
        content=(
            '{"schema_version":1,"tenant_id":"anytoolai","region":"ru",'
            '"user_id":"11111111-1111-4111-8111-111111111111",'
            '"access_revision":9,"access_revision":1}'
        ),
        headers={"Authorization": "Bearer reverse-test-key", "Content-Type": "application/json"},
    )
    assert response.status_code == 422


async def test_invalidations_failed_commit_leaves_no_acknowledged_floor(
    client, reverse_portal, quota_sessions, monkeypatch
):
    from unittest.mock import AsyncMock

    from sqlalchemy import select
    from sqlalchemy.exc import OperationalError

    from app.db.models import PortalAccessState
    from app.dependencies import get_db
    from app.main import app

    async def database():
        async with quota_sessions() as session:
            monkeypatch.setattr(
                session,
                "commit",
                AsyncMock(side_effect=OperationalError("commit", {}, Exception("private failure"))),
            )
            yield session

    app.dependency_overrides[get_db] = database
    response = await client.post(
        "/internal/v1/access-invalidations",
        json={
            "schema_version": 1,
            "tenant_id": "anytoolai",
            "region": "ru",
            "user_id": "11111111-1111-4111-8111-111111111111",
            "access_revision": 9,
        },
        headers={"Authorization": "Bearer reverse-test-key"},
    )
    assert response.status_code == 503
    async with quota_sessions() as db:
        assert (await db.execute(select(PortalAccessState))).scalars().all() == []


@pytest.mark.parametrize(
    "path,method",
    [
        ("/internal/v1/capability-manifest", "GET"),
        ("/internal/v1/access-invalidations", "POST"),
    ],
)
async def test_internal_preflights_never_allow_browser_origins(client, path, method):
    origin = settings.allowed_origins_list[0]
    response = await client.options(
        path,
        headers={
            "Origin": origin,
            "Access-Control-Request-Method": method,
            "Access-Control-Request-Headers": "authorization,content-type",
        },
    )
    assert response.status_code == 403
    assert not any(key.startswith("access-control-allow-") for key in response.headers)
    assert response.headers["cache-control"] == "no-store"


@pytest.mark.parametrize(
    "path,cache", [("/v1/paid-access", "no-store"), ("/v1/auth/session", None)]
)
async def test_unhandled_authentication_failure_has_portal_cache_policy(
    client, mock_redis, monkeypatch, path, cache
):
    import httpx
    from redis.exceptions import ConnectionError

    from app.main import app
    from app.services import portal_auth

    monkeypatch.setattr(portal_auth, "require_configured", lambda: None)
    mock_redis.get.side_effect = ConnectionError("test Redis outage")
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app, raise_app_exceptions=False), base_url="http://test"
    ) as transport:
        response = await transport.get(path, headers={"Authorization": "Bearer local-session"})
    assert response.status_code == 500
    assert response.headers.get("cache-control") == cache


@pytest.mark.parametrize("second", ["Bearer foreign-key", "Bearer reverse-test-key"])
@pytest.mark.parametrize(
    "path,method", [(PATH, "GET"), ("/internal/v1/access-invalidations", "POST")]
)
async def test_internal_credentials_reject_multiple_authorization_headers(
    client, reverse_portal, second, path, method
):
    response = await client.request(
        method,
        path,
        headers=[
            ("Authorization", "Bearer reverse-test-key"),
            ("Authorization", second),
        ],
    )
    assert response.status_code == 401
    assert response.headers["www-authenticate"] == "Bearer"
    assert response.headers["cache-control"] == "no-store"


async def test_reverse_key_rotation_preserves_delivery_and_shared_permissions(
    client, reverse_portal, quota_sessions, monkeypatch
):
    from sqlalchemy import select

    from app.db.models import PortalAccessState
    from app.dependencies import get_db
    from app.main import app

    async def database():
        async with quota_sessions() as session:
            yield session

    app.dependency_overrides[get_db] = database
    previous, current = "p" * 64, "c" * 64
    body = {
        "schema_version": 1,
        "tenant_id": "anytoolai",
        "region": "ru",
        "user_id": "11111111-1111-4111-8111-111111111111",
        "access_revision": 8,
    }

    async def check_key(key, discovery_status, delivery_status):
        headers = {"Authorization": f"Bearer {key}"}
        discovery = await client.get(PATH, headers=headers)
        assert discovery.status_code == discovery_status
        delivery = await client.post(
            "/internal/v1/access-invalidations", json=body, headers=headers
        )
        assert delivery.status_code == delivery_status
        if discovery_status == 401:
            assert discovery.headers["www-authenticate"] == "Bearer"
            assert delivery.headers["www-authenticate"] == "Bearer"
        return discovery

    monkeypatch.setattr(settings, "portal_backend_service_key", previous)
    monkeypatch.setattr(settings, "portal_backend_previous_service_key", None, raising=False)
    initial = await check_key(previous, 200, 204)
    monkeypatch.setattr(settings, "portal_backend_service_key", current)
    monkeypatch.setattr(settings, "portal_backend_previous_service_key", previous, raising=False)
    for key in (current, previous):
        discovery = await check_key(key, 200, 204)
        assert discovery.json()["manifest_version"] == initial.json()["manifest_version"]
        denied_scope = await client.get(
            PATH.replace("tenant_id=anytoolai", "tenant_id=foreign"),
            headers={"Authorization": f"Bearer {key}"},
        )
        assert denied_scope.status_code == 403
    monkeypatch.setattr(settings, "portal_backend_permissions", "access:invalidate")
    for key in (current, previous):
        await check_key(key, 403, 204)
    monkeypatch.setattr(settings, "portal_backend_permissions", "manifest:read,access:invalidate")
    monkeypatch.setattr(settings, "portal_backend_previous_service_key", None, raising=False)
    await check_key(previous, 401, 401)
    await check_key(current, 200, 204)
    async with quota_sessions() as db:
        assert (await db.execute(select(PortalAccessState.access_floor))).scalar_one() == 8

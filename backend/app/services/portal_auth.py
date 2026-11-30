"""Payment Portal boundary. Delegated tokens never leave the backend."""

import hashlib
import json
import math
import secrets
import time
from dataclasses import dataclass

import httpx
from fastapi import Depends, Header, HTTPException

from app.config import settings
from app.dependencies import get_redis

ATTEMPT_TTL = 15 * 60
SESSION_MAX_TTL = 24 * 60 * 60


def configured() -> bool:
    return all(
        (
            settings.portal_api_url,
            settings.portal_authorize_url,
            settings.portal_service_key,
            settings.portal_consumer_id,
            settings.portal_tenant_id,
            settings.portal_region,
            settings.portal_callback_url,
        )
    )


def require_configured() -> None:
    if not configured():
        raise HTTPException(503, "Portal login is not configured")


def digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def session_key(token: str) -> str:
    return f"portal:session:{digest(token)}"


async def portal_post(operation: str, payload: dict) -> dict:
    require_configured()
    try:
        async with httpx.AsyncClient(timeout=10, follow_redirects=False) as client:
            response = await client.post(
                f"{settings.portal_api_url.rstrip('/')}/internal/v1/backend-sessions/{operation}",
                headers={"Authorization": f"Bearer {settings.portal_service_key}"},
                json={"consumer_id": settings.portal_consumer_id, **payload},
            )
        if response.status_code in (400, 401, 403, 404, 410):
            raise HTTPException(401, "Portal session is invalid; sign in again")
        response.raise_for_status()
        result = response.json()
        if not isinstance(result, dict):
            raise ValueError("Invalid portal response")
        return result
    except (httpx.HTTPError, ValueError) as exc:
        # Never include response bodies, codes, credentials or tokens in errors.
        raise HTTPException(503, "Portal authentication is unavailable") from exc


@dataclass(frozen=True)
class PortalIdentity:
    tenant_id: str
    region: str
    user_id: str
    consumer_id: str

    def as_dict(self) -> dict[str, str]:
        return vars(self)


def verified_identity(data: dict) -> PortalIdentity:
    if (
        data.get("active") is not True
        or data.get("tenant_id") != settings.portal_tenant_id
        or data.get("region") != settings.portal_region
        or data.get("consumer_id") != settings.portal_consumer_id
        or not isinstance(data.get("user_id"), str)
        or not data["user_id"].strip()
        or len(data["user_id"]) > 128
    ):
        raise HTTPException(401, "Portal session is invalid; sign in again")
    return PortalIdentity(**{key: data[key] for key in PortalIdentity.__annotations__})


async def create_session(
    redis, delegated: dict, *, local_token: str | None = None
) -> tuple[str, PortalIdentity, int]:
    token = delegated.get("access_token")
    ttl = delegated.get("expires_in")
    if (
        not isinstance(token, str)
        or not token
        or isinstance(ttl, bool)
        or not isinstance(ttl, (int, float))
        or not math.isfinite(ttl)
        or ttl < 1
    ):
        raise HTTPException(502, "Invalid portal session response")
    identity = verified_identity(await portal_post("introspect", {"token": token}))
    ttl = min(int(ttl), SESSION_MAX_TTL)
    local_token = local_token or secrets.token_urlsafe(32)
    expires_at = int(time.time()) + ttl
    await redis.set(
        session_key(local_token),
        json.dumps(
            {
                "token": token,
                "identity": identity.as_dict(),
            }
        ),
        exat=expires_at,
    )
    return local_token, identity, expires_at


async def optional_portal_identity(
    authorization: str | None = Header(default=None),
    redis=Depends(get_redis),
) -> PortalIdentity | None:
    if authorization is None:
        return None
    token = bearer_token(authorization)
    require_configured()
    raw = await redis.get(session_key(token))
    if raw is None:
        raise HTTPException(401, "Session expired; sign in again")
    saved = json.loads(raw)
    try:
        identity = verified_identity(await portal_post("introspect", {"token": saved["token"]}))
        if identity.as_dict() != saved["identity"]:
            raise HTTPException(401, "Portal identity changed; sign in again")
    except HTTPException as exc:
        if exc.status_code == 401:
            await redis.delete(session_key(token))
        raise
    return identity


def bearer_token(authorization: str | None) -> str:
    scheme, _, token = (authorization or "").partition(" ")
    if scheme.lower() != "bearer" or not token or len(token) > 256:
        raise HTTPException(401, "Sign in required")
    return token


async def require_portal_identity(
    identity: PortalIdentity | None = Depends(optional_portal_identity),
) -> PortalIdentity:
    if identity is None:
        raise HTTPException(401, "Sign in required")
    return identity

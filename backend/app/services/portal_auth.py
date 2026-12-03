"""Payment Portal boundary. Delegated tokens never leave the backend."""

import hashlib
import json
import re
import time
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta
from uuid import UUID

import httpx
from fastapi import Depends, Header, HTTPException

from app.config import settings
from app.dependencies import get_redis
from app.services.portal_contracts import decode_contract_json

ATTEMPT_TTL = 15 * 60
SESSION_MAX_TTL = 24 * 60 * 60
IDENTITY_FIELDS = ("tenant_id", "region", "user_id", "consumer_id")
INTROSPECTION_FIELDS = frozenset(
    {"schema_version", *IDENTITY_FIELDS, "consumer_policy_revision", "valid_until"}
)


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
                json=payload,
            )
        if response.status_code == 401:
            # Only these operation-specific refusals prove user authority invalid.
            # Service-key/permission errors and unknown failures are dependencies:
            # returning 401 would delete an otherwise recoverable local handle.
            refusals = {
                "exchange": {"backend_session_code_invalid", "backend_parent_authority_invalid"},
                "introspect": {"backend_delegation_expired", "backend_parent_authority_invalid"},
            }
            try:
                body = decode_contract_json(response.content)
            except (ValueError, RecursionError):
                body = None
            detail = body.get("detail") if isinstance(body, dict) else None
            code = detail.get("code") if isinstance(detail, dict) else None
            if isinstance(code, str) and code in refusals.get(operation, set()):
                raise HTTPException(401, "Portal session is invalid; sign in again")
        response.raise_for_status()
        result = decode_contract_json(response.content)
        if not isinstance(result, dict):
            raise ValueError("Invalid portal response")
        return result
    except (httpx.HTTPError, ValueError, RecursionError) as exc:
        # Never include response bodies, codes, credentials or tokens in errors.
        raise HTTPException(503, "Portal authentication is unavailable") from exc


@dataclass(frozen=True)
class PortalIdentity:
    tenant_id: str
    region: str
    user_id: str
    consumer_id: str
    policy_revision: int = 1
    valid_until: float | None = field(default=None, compare=False)

    def as_dict(self) -> dict[str, str]:
        return {key: getattr(self, key) for key in IDENTITY_FIELDS}


def _invalid_session() -> HTTPException:
    return HTTPException(401, "Portal session is invalid; sign in again")


def policy_revision(data: dict) -> int:
    revision = data.get("consumer_policy_revision")
    if type(revision) is not int or not 1 <= revision <= 2**53 - 1:
        raise _invalid_session()
    return revision


def _response_identity(data: dict) -> PortalIdentity:
    if (
        not isinstance(data, dict)
        or type(data.get("schema_version")) is not int
        or data["schema_version"] != 2
        or any(not isinstance(data.get(key), str) or not data[key] for key in IDENTITY_FIELDS)
    ):
        raise _invalid_session()
    try:
        if str(UUID(data["user_id"])) != data["user_id"]:
            raise ValueError
    except ValueError:
        raise _invalid_session() from None
    policy_revision(data)
    return PortalIdentity(
        **{key: data[key] for key in IDENTITY_FIELDS}, policy_revision=policy_revision(data)
    )


def _verify_scope(identity: PortalIdentity) -> PortalIdentity:
    if (
        identity.tenant_id != settings.portal_tenant_id
        or identity.region != settings.portal_region
        or identity.consumer_id != settings.portal_consumer_id
    ):
        raise _invalid_session()
    return identity


def verified_identity(data: dict) -> PortalIdentity:
    return _verify_scope(_response_identity(data))


def _parse_deadline(value: object) -> float:
    if not isinstance(value, str) or not re.fullmatch(
        r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|\+00:00)",
        value,
    ):
        raise ValueError
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.utcoffset() != timedelta(0):
        raise ValueError
    return parsed.timestamp()


def absolute_deadline(value: object) -> float:
    try:
        deadline = _parse_deadline(value)
    except (ValueError, OverflowError):
        raise _invalid_session() from None
    if deadline <= time.time():
        raise _invalid_session()
    return deadline


async def introspection_authority(data: dict) -> tuple[PortalIdentity, float]:
    # Validate the entire envelope before interpreting authority. Unsupported or
    # malformed success responses cannot prove revocation of a saved handle.
    try:
        if not isinstance(data, dict) or data.keys() != INTROSPECTION_FIELDS:
            raise ValueError("Invalid introspection fields")
        identity = _response_identity(data)
        deadline = _parse_deadline(data.get("valid_until"))
    except (HTTPException, ValueError, OverflowError):
        raise HTTPException(503, "Portal authentication is unavailable") from None
    _verify_scope(identity)
    # P belongs to the authenticated service principal, independently of the
    # delegated user's deadline. Retain it even when the user has just expired.
    await observe_portal_policy(identity)
    if deadline <= time.time():
        raise _invalid_session()
    return identity, deadline


async def prepare_session(delegated: dict) -> tuple[PortalIdentity, int]:
    # Fix the cap before upstream I/O so time spent introspecting cannot extend it.
    cap = time.time() + SESSION_MAX_TTL
    try:
        token = delegated.get("access_token")
        if (
            not isinstance(token, str)
            or not 43 <= len(token) <= 512
            or re.fullmatch(r"[A-Za-z0-9._~+/-]+=*", token) is None
            or delegated.get("token_type") != "Bearer"
        ):
            raise _invalid_session()
        identity = verified_identity(delegated)
        exchange_deadline = absolute_deadline(delegated.get("expires_at"))
    except HTTPException:
        raise HTTPException(502, "Invalid portal session response") from None
    introspected = await portal_post("introspect", {"access_token": token})
    introspected_identity, introspected_deadline = await introspection_authority(introspected)
    if introspected_identity != identity or policy_revision(introspected) != policy_revision(
        delegated
    ):
        raise _invalid_session()
    expires_at = int(min(exchange_deadline, introspected_deadline, cap))
    if expires_at <= time.time():
        raise _invalid_session()
    return identity, expires_at


async def observe_portal_policy(identity: PortalIdentity) -> None:
    if settings.portal_paid_access_enabled:
        # This observation belongs to authenticated authority, independently of
        # whether exchange/local-session matching or a later handler succeeds.
        from app.db.session import async_session_factory
        from app.services.portal_access import PortalAccessService

        async with async_session_factory() as db:
            await PortalAccessService(db).observe_policy(identity, identity.policy_revision)


async def store_session(
    redis, delegated: dict, identity: PortalIdentity, expires_at: int, local_token: str
):
    await redis.set(
        session_key(local_token),
        json.dumps(
            {
                "token": delegated["access_token"],
                "identity": identity.as_dict(),
                "consumer_policy_revision": policy_revision(delegated),
                "expires_at": expires_at,
            }
        ),
        exat=expires_at,
    )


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
    try:
        saved = json.loads(raw)
        if (
            not isinstance(saved, dict)
            or type(saved.get("expires_at")) is not int
            or saved["expires_at"] <= time.time()
        ):
            raise _invalid_session()
        introspected = await portal_post("introspect", {"access_token": saved["token"]})
        identity, valid_until = await introspection_authority(introspected)
        identity = replace(identity, valid_until=min(saved["expires_at"], valid_until))
        if identity.valid_until <= time.time():
            raise _invalid_session()
        if identity.as_dict() != saved["identity"] or policy_revision(
            introspected
        ) != policy_revision(saved):
            raise _invalid_session()
    except (ValueError, KeyError, TypeError):
        await redis.delete(session_key(token))
        raise _invalid_session() from None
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

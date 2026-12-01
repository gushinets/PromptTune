import asyncio
import base64
import hashlib
import json
import secrets
import time
from urllib.parse import urlencode

import anyio
from fastapi import APIRouter, Depends, Header, HTTPException, Query, Response
from fastapi.responses import RedirectResponse
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.db.models import PortalIdentityLink
from app.dependencies import get_db, get_redis, get_resolved_client_ip
from app.services import portal_auth
from app.services.abuse_limiter import admit_login_start
from app.services.portal_auth import (
    ATTEMPT_TTL,
    PortalIdentity,
    bearer_token,
    configured,
    create_session,
    digest,
    require_configured,
    require_portal_identity,
    session_key,
)

router = APIRouter(prefix="/auth")
# Leave room for cleanup and transport within Chrome MV3’s 30-second fetch window.
EXCHANGE_TIMEOUT_SECONDS = 24
SESSION_CLEANUP_TIMEOUT_SECONDS = 2
OPAQUE_PATTERN = r"^[A-Za-z0-9_-]{43,128}$"


class StartRequest(BaseModel):
    state: str = Field(pattern=OPAQUE_PATTERN)
    code_challenge: str = Field(pattern=r"^[A-Za-z0-9_-]{43}$")
    extension_id: str = Field(pattern=r"^[a-p]{32}$")


class ExchangeRequest(BaseModel):
    state: str = Field(pattern=OPAQUE_PATTERN)
    code: str = Field(min_length=1, max_length=2048)
    code_verifier: str = Field(pattern=r"^[A-Za-z0-9._~-]{43,128}$")
    installation_id: str = Field(min_length=1, max_length=64)


def attempt_key(state: str) -> str:
    return f"portal:attempt:{digest(state)}"


@router.get("/config")
async def auth_config(response: Response):
    response.headers["Cache-Control"] = "no-store"
    return {"enabled": configured()}


@router.post("/start")
async def start(
    req: StartRequest,
    response: Response,
    redis=Depends(get_redis),
    ip: str = Depends(get_resolved_client_ip),
):
    require_configured()
    if f"chrome-extension://{req.extension_id}" not in settings.allowed_origins_list:
        raise HTTPException(403, "Extension is not registered")
    await admit_login_start(redis, ip, attempt_ttl=ATTEMPT_TTL)
    saved = await redis.set(
        attempt_key(req.state),
        json.dumps(
            {
                "extension_id": req.extension_id,
                "code_challenge": req.code_challenge,
            }
        ),
        ex=ATTEMPT_TTL,
        nx=True,
    )
    if not saved:
        raise HTTPException(409, "Login attempt already exists")
    response.headers["Cache-Control"] = "no-store"
    query = urlencode(
        {
            "consumer_id": settings.portal_consumer_id,
            "redirect_uri": settings.portal_callback_url,
            "response_type": "code",
            "state": req.state,
            "code_challenge": req.code_challenge,
            "code_challenge_method": "S256",
        }
    )
    return {"authorization_url": f"{settings.portal_authorize_url}?{query}"}


@router.get("/callback")
async def callback(
    state: str = Query(min_length=1, max_length=128),
    code: str | None = Query(default=None, min_length=1, max_length=2048),
    error: str | None = Query(default=None, max_length=128),
    redis=Depends(get_redis),
):
    require_configured()
    raw = await redis.get(attempt_key(state))
    if raw is None or (not code and not error):
        raise HTTPException(400, "Invalid or expired login attempt")
    attempt = json.loads(raw)
    # Select a server-owned URL by exact configured origin; Redis/client text
    # never becomes the redirect host, even if a saved attempt is malformed.
    redirects = {
        origin.removeprefix(
            "chrome-extension://"
        ): f"https://{origin.removeprefix('chrome-extension://')}.chromiumapp.org/portal-callback"
        for origin in settings.allowed_origins_list
        if origin.startswith("chrome-extension://")
        and len(origin.removeprefix("chrome-extension://")) == 32
        and all(char in "abcdefghijklmnop" for char in origin.removeprefix("chrome-extension://"))
    }
    target = redirects.get(attempt.get("extension_id"))
    if target is None:
        raise HTTPException(400, "Extension is no longer registered")
    params = {"state": state}
    # Forward only a generic cancellation marker, never arbitrary error descriptions.
    params.update({"error": "access_denied"} if error else {"code": code})
    return RedirectResponse(
        f"{target}#{urlencode(params)}",
        status_code=303,
        headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"},
    )


@router.post("/exchange")
async def exchange(
    req: ExchangeRequest,
    response: Response,
    redis=Depends(get_redis),
    db: AsyncSession = Depends(get_db),
):
    require_configured()
    # Know the cleanup key before persistence can be cancelled after Redis SET.
    token = secrets.token_urlsafe(32)
    try:
        async with asyncio.timeout(EXCHANGE_TIMEOUT_SECONDS):
            # Atomic consumption also prevents concurrent exchange/replay across API workers.
            raw = await redis.getdel(attempt_key(req.state))
            challenge = (
                base64.urlsafe_b64encode(hashlib.sha256(req.code_verifier.encode()).digest())
                .decode()
                .rstrip("=")
            )
            if raw is None or not secrets.compare_digest(
                json.loads(raw)["code_challenge"], challenge
            ):
                raise HTTPException(400, "Invalid or expired login attempt")
            delegated = await portal_auth.portal_post(
                "exchange",
                {
                    "code": req.code,
                    "code_verifier": req.code_verifier,
                    "redirect_uri": settings.portal_callback_url,
                },
            )
            token, identity, expires_at = await create_session(redis, delegated, local_token=token)
            db.add(
                PortalIdentityLink(
                    installation_id=req.installation_id,
                    **identity.as_dict(),
                )
            )
            await db.commit()
            if time.time() >= expires_at:
                raise HTTPException(503, "Login session expired; please try again")
    except BaseException as exc:
        # Starlette can cancel the request's AnyIO scope on disconnect. Shield
        # cleanup from that scope, but give unavailable Redis only two seconds.
        with anyio.CancelScope(shield=True):
            try:
                async with asyncio.timeout(SESSION_CLEANUP_TIMEOUT_SECONDS):
                    await redis.delete(session_key(token))
            except Exception:
                pass
        if isinstance(exc, TimeoutError):
            raise HTTPException(503, "Portal authentication timed out; please try again") from exc
        raise
    response.headers["Cache-Control"] = "no-store"
    return {
        "session_token": token,
        "identity": identity.as_dict(),
        "expires_at": expires_at,
    }


@router.get("/session")
async def session(response: Response, identity: PortalIdentity = Depends(require_portal_identity)):
    response.headers["Cache-Control"] = "no-store"
    return {"identity": identity.as_dict()}


@router.post("/logout")
async def logout(
    response: Response, authorization: str | None = Header(default=None), redis=Depends(get_redis)
):
    await redis.delete(session_key(bearer_token(authorization)))
    response.headers["Cache-Control"] = "no-store"
    return {"ok": True}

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

from app.config import settings
from app.db.models import PortalIdentityLink
from app.db.session import async_session_factory
from app.dependencies import get_redis, get_resolved_client_ip
from app.services import portal_auth
from app.services.abuse_limiter import admit_login_start
from app.services.portal_auth import (
    ATTEMPT_TTL,
    PortalIdentity,
    bearer_token,
    configured,
    digest,
    prepare_session,
    require_configured,
    require_portal_identity,
    session_key,
    store_session,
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


# Retain operations until their owned DB session has finished unwinding.
_exchange_tasks: set[asyncio.Task] = set()


def _exchange_done(task: asyncio.Task) -> None:
    _exchange_tasks.discard(task)
    if not task.cancelled():
        task.exception()  # Retrieve failures even if the request has already timed out.


async def _delete_session(redis, token: str) -> None:
    with anyio.CancelScope(shield=True):
        try:
            async with asyncio.timeout(SESSION_CLEANUP_TIMEOUT_SECONDS):
                await redis.delete(session_key(token))
        except Exception:
            pass


@router.post("/exchange")
async def exchange(req: ExchangeRequest, response: Response, redis=Depends(get_redis)):
    require_configured()
    token = secrets.token_urlsafe(32)
    abandoned = asyncio.Event()
    deadline = asyncio.get_running_loop().time() + EXCHANGE_TIMEOUT_SECONDS

    def check_deadline():
        if abandoned.is_set() or asyncio.get_running_loop().time() >= deadline:
            raise TimeoutError

    async def operation():
        try:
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
            identity, expires_at = await prepare_session(delegated)
            check_deadline()
            # This task alone owns the session, including cancellation/close.
            # A request timeout never closes a session still in use by commit.
            async with async_session_factory() as db:
                db.add(
                    PortalIdentityLink(installation_id=req.installation_id, **identity.as_dict())
                )
                await db.commit()
            check_deadline()
            if time.time() >= expires_at:
                raise HTTPException(503, "Login session expired; please try again")
            # Never publish credentials before persistence and DB close complete.
            await store_session(redis, delegated, identity, expires_at, token)
            check_deadline()
            if time.time() >= expires_at:
                raise HTTPException(503, "Login session expired; please try again")
            return {
                "session_token": token,
                "identity": identity.as_dict(),
                "expires_at": expires_at,
            }
        finally:
            # Also remove a Redis write that finishes after request-side cleanup.
            if abandoned.is_set():
                await _delete_session(redis, token)

    task = asyncio.create_task(operation())
    _exchange_tasks.add(task)
    task.add_done_callback(_exchange_done)
    try:
        # Unlike wait_for/timeout, wait does not await cancellation unwind.
        done, _ = await asyncio.wait({task}, timeout=EXCHANGE_TIMEOUT_SECONDS)
        if not done:
            raise TimeoutError
        result = task.result()
    except BaseException as exc:
        abandoned.set()
        task.cancel()
        await _delete_session(redis, token)
        if isinstance(exc, TimeoutError):
            raise HTTPException(503, "Portal authentication timed out; please try again") from exc
        raise
    response.headers["Cache-Control"] = "no-store"
    return result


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

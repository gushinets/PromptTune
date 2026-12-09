import asyncio
import base64
import hashlib
import json
import re
import secrets
import time
from urllib.parse import quote, urlencode, urlsplit, urlunsplit

import anyio
from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import HTMLResponse, JSONResponse
from fastapi.routing import APIRoute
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


class ExchangeRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def safe_handler(request: Request):
            try:
                return await handler(request)
            except RequestValidationError:
                # Validation input can contain callback codes and PKCE secrets.
                return JSONResponse(
                    {"detail": "Invalid exchange request"},
                    status_code=422,
                    headers={"Cache-Control": "no-store"},
                )

        return safe_handler


router = APIRouter(prefix="/auth")
exchange_router = APIRouter(route_class=ExchangeRoute)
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
    enabled = configured()
    purchase_url = None
    if enabled and settings.portal_paid_access_enabled:
        portal = urlsplit(settings.portal_authorize_url)
        purchase_url = urlunsplit(
            (
                portal.scheme,
                portal.netloc,
                f"/{quote(settings.portal_region, safe='')}/products/prompt_optimizer",
                "",
                "",
            )
        )
    return {"enabled": enabled, "purchase_url": purchase_url}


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
            "state": req.state,
            "code_challenge": req.code_challenge,
            "code_challenge_method": "S256",
        }
    )
    return {"authorization_url": f"{settings.portal_authorize_url}?{query}"}


CALLBACK_HEADERS = {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
}


def _invalid_callback():
    # Never echo validation input: it can contain a Portal code or private error.
    return JSONResponse(
        {"detail": "Invalid or expired login attempt"},
        status_code=400,
        headers=CALLBACK_HEADERS,
    )


@router.get("/callback")
async def callback(request: Request):
    if request.url.query:
        return _invalid_callback()
    require_configured()
    nonce = secrets.token_urlsafe(24)
    # The fragment never reaches this handler. Remove it synchronously, before
    # parsing or starting any asynchronous operation, including the resolver.
    html = """<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="referrer" content="no-referrer"><title>Complete sign in</title></head>
<body><p id="status" role="status" aria-live="polite" aria-atomic="true">Completing sign in…</p><script nonce="NONCE">
(() => {
  const fragment = window.location.hash;
  try {
    window.history.replaceState(null, '', window.location.pathname);
    const params = new URLSearchParams(fragment.slice(1));
    if ([...params.keys()].some(key => !['state', 'code', 'error'].includes(key)) ||
        ['state', 'code', 'error'].some(key => params.getAll(key).length > 1)) {
      throw new Error();
    }
    const payload = {state: params.get('state'), code: params.get('code'), error: params.get('error')};
    (async () => {
      const response = await fetch('/v1/auth/callback/resolve', {
        method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
        referrerPolicy: 'no-referrer', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(payload)
      });
      if (!response.ok) throw new Error();
      const result = await response.json();
      window.location.replace(result.redirect_url);
    })().catch(fail);
  } catch (_) { fail(); }
  function fail() {
    document.getElementById('status').textContent = 'Sign in could not be completed. Close this sign-in window, then try signing in again.';
  }
})();
</script></body></html>""".replace("NONCE", nonce)
    return HTMLResponse(
        html,
        headers={
            **CALLBACK_HEADERS,
            "Content-Security-Policy": (
                f"default-src 'none'; script-src 'nonce-{nonce}'; connect-src 'self'; "
                "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
            ),
        },
    )


@router.post("/callback/resolve")
async def resolve_callback(request: Request, redis=Depends(get_redis)):
    require_configured()
    # A browser POST from the relay always carries Origin. Accept only the
    # callback's own origin; extension CORS permission does not authorize this API.
    origin = f"{request.url.scheme}://{request.url.netloc}"
    if request.headers.get("origin") != origin or request.url.query:
        return _invalid_callback()
    if request.headers.get("content-type", "").split(";", 1)[0].strip() != "application/json":
        return _invalid_callback()
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > 8192:
            return _invalid_callback()
    try:
        payload = json.loads(body)
    except (ValueError, UnicodeDecodeError, RecursionError):
        return _invalid_callback()
    if not isinstance(payload, dict) or set(payload) - {"state", "code", "error"}:
        return _invalid_callback()
    state, code, error = (payload.get(key) for key in ("state", "code", "error"))
    if not isinstance(state, str) or re.fullmatch(OPAQUE_PATTERN, state) is None:
        return _invalid_callback()
    if code is not None and (not isinstance(code, str) or not 1 <= len(code) <= 2048):
        return _invalid_callback()
    if error is not None and (not isinstance(error, str) or not 1 <= len(error) <= 128):
        return _invalid_callback()
    if (code is None) == (error is None):
        return _invalid_callback()
    raw = await redis.get(attempt_key(state))
    try:
        attempt = json.loads(raw) if raw is not None else None
    except (ValueError, TypeError, UnicodeDecodeError):
        return _invalid_callback()
    if not isinstance(attempt, dict):
        return _invalid_callback()
    # Select a server-owned URL by exact configured origin; saved text never
    # becomes the redirect host, even if a stored attempt is malformed.
    redirects = {
        origin.removeprefix(
            "chrome-extension://"
        ): f"https://{origin.removeprefix('chrome-extension://')}.chromiumapp.org/portal-callback"
        for origin in settings.allowed_origins_list
        if re.fullmatch(r"chrome-extension://[a-p]{32}", origin)
    }
    extension_id = attempt.get("extension_id")
    target = redirects.get(extension_id) if isinstance(extension_id, str) else None
    if target is None:
        return _invalid_callback()
    params = {"state": state}
    params.update({"error": "access_denied"} if error else {"code": code})
    try:
        fragment = urlencode(params)
    except UnicodeEncodeError:
        return _invalid_callback()
    # Exchange alone atomically consumes the attempt and validates its PKCE proof.
    return JSONResponse({"redirect_url": f"{target}#{fragment}"}, headers=CALLBACK_HEADERS)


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


@exchange_router.post("/exchange")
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


router.include_router(exchange_router)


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

import asyncio
from contextlib import asynccontextmanager, suppress

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.types import ASGIApp

from app.api.router import api_router
from app.config import settings
from app.db.session import async_session_factory, engine
from app.logging_config import setup_logging
from app.middleware.logging import LoggingMiddleware
from app.middleware.portal_boundary import PortalBoundaryMiddleware
from app.middleware.request_id import RequestIdMiddleware
from app.services.allowance_exhaustions import run_exhaustion_dispatcher
from app.services.errors import (
    PaidOperationTerminalError,
    UpstreamAuthError,
    UpstreamBadResponseError,
    UpstreamRateLimitError,
    UpstreamServiceError,
    UpstreamTimeoutError,
)
from app.services.llm import close_litellm_http_clients, setup_file_logging


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Startup
    setup_logging()
    setup_file_logging()
    dispatcher = (
        asyncio.create_task(run_exhaustion_dispatcher(async_session_factory))
        if settings.portal_exhaustion_delivery_enabled
        else None
    )
    try:
        yield
    finally:
        if dispatcher is not None:
            dispatcher.cancel()
            with suppress(asyncio.CancelledError):
                await dispatcher
        await close_litellm_http_clients()
        await engine.dispose()


class PromptTuneApp(FastAPI):
    def build_middleware_stack(self) -> ASGIApp:
        # Wrap ServerErrorMiddleware too: its generated 500s need the same policy.
        return PortalBoundaryMiddleware(super().build_middleware_stack())


app = PromptTuneApp(
    title="PromptOptimizer API",
    version="0.1.0",
    lifespan=lifespan,
)

# Middleware (order matters: outermost first)
app.add_middleware(LoggingMiddleware)
app.add_middleware(RequestIdMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.allowed_origins_list,
    allow_methods=["POST", "GET"],
    allow_headers=["*"],
)


def _upstream_status_code(exc: UpstreamServiceError) -> int:
    if isinstance(exc, UpstreamAuthError):
        return 503
    if isinstance(exc, UpstreamRateLimitError):
        return 429
    if isinstance(exc, UpstreamTimeoutError):
        return 504
    if isinstance(exc, UpstreamBadResponseError):
        return 502
    return 502


@app.exception_handler(UpstreamServiceError)
async def handle_upstream_error(_: Request, exc: UpstreamServiceError) -> JSONResponse:
    return JSONResponse(
        status_code=_upstream_status_code(
            exc.cause if isinstance(exc, PaidOperationTerminalError) else exc
        ),
        content={
            "detail": exc.detail if isinstance(exc, PaidOperationTerminalError) else str(exc),
            "error_code": exc.error_code,
        },
    )


app.include_router(api_router)

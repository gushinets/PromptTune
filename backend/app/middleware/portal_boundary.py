"""Portal response policy outside FastAPI's error and CORS middleware."""

from starlette.datastructures import MutableHeaders
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send


class PortalBoundaryMiddleware:
    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        internal = scope["path"].startswith("/internal/")
        if internal and any(key.lower() == b"origin" for key, _ in scope["headers"]):
            response = JSONResponse(
                {"detail": "Browser requests are not allowed"},
                status_code=403,
                headers={"Cache-Control": "no-store"},
            )
            await response(scope, receive, send)
            return
        if (
            not internal
            and scope["path"] not in ("/v1/paid-access", "/v1/paid-limits")
            and not scope["path"].startswith("/v1/paid-improvements")
        ):
            await self.app(scope, receive, send)
            return

        async def send_no_store(message: Message) -> None:
            if message["type"] == "http.response.start":
                MutableHeaders(scope=message)["Cache-Control"] = "no-store"
            await send(message)

        await self.app(scope, receive, send_no_store)

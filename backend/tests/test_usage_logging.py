"""Usage access logs must not associate account and allowance identifiers."""

import logging

import pytest
from starlette.requests import Request
from starlette.responses import Response

from app.middleware.logging import LoggingMiddleware


@pytest.mark.parametrize("status", [200, 401, 403, 422, 503, 500])
async def test_usage_logs_path_template_for_success_refusal_and_exception(caplog, status):
    user_id = "11111111-1111-4111-8111-111111111111"
    allowance_id = "22222222-2222-4222-8222-222222222222"
    path = f"/internal/v1/usage/{user_id}"
    request = Request(
        {
            "type": "http",
            "method": "GET",
            "path": path,
            "query_string": f"tenant_id=anytoolai&region=ru&allowance_id={allowance_id}".encode(),
            "headers": [],
        }
    )
    middleware = LoggingMiddleware(app=None)
    caplog.set_level(logging.INFO, logger="prompttune.access")

    async def handler(request):
        if status == 500:
            raise RuntimeError("storage unavailable")
        return Response(status_code=status)

    if status == 500:
        with pytest.raises(RuntimeError, match="storage unavailable"):
            await middleware.dispatch(request, handler)
    else:
        response = await middleware.dispatch(request, handler)
        assert response.status_code == status

    messages = [record.getMessage() for record in caplog.records]
    assert any(f"GET /internal/v1/usage/{{user_id}} {status}" in message for message in messages)
    assert user_id not in caplog.text
    assert allowance_id not in caplog.text
    if status == 500:
        assert any(
            "/internal/v1/usage/{user_id} unhandled_error" in message for message in messages
        )

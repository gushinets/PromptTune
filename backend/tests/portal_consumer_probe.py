"""Run actual Portal consumer code in its own interpreter/import namespace.

Usage: <portal-python> portal_consumer_probe.py <portal-repo> <usage|exhaustion>
The producer response/event is supplied as JSON on stdin. All credentials are
synthetic; Portal's own test configuration prevents ambient account/DB access.
"""

import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from uuid import UUID


async def probe(root, kind, body):
    sys.path[:0] = [str(root / "apps/api"), str(root)]
    from apps.api.tests.support.settings import configure_api_test_environment

    configure_api_test_environment()

    if kind == "exhaustion":
        from app.domains.billing.allowance_exhaustion import AllowanceExhaustion

        event = AllowanceExhaustion.model_validate(body)
        return {
            "allowance_id": event.allowance_id,
            "quantity": event.quantity,
            "event_type": event.event_type,
        }

    import httpx
    from app.domains.catalog.contracts import SourceProvenance
    from app.infrastructure.preflight import PreflightAdmission, PreflightPolicy
    from app.integrations.kernel.client import PlatformKernelClient
    from pydantic import SecretStr

    requested = [item["allowance_id"] for item in body["items"]]

    def producer(request):
        assert request.url.path == f"/internal/v1/usage/{body['user_id']}"
        assert request.url.params.get_list("allowance_id") == requested
        assert request.url.params["tenant_id"] == body["tenant_id"]
        assert request.url.params["region"] == body["region"]
        assert request.headers["authorization"] == "Bearer synthetic-reverse-key"
        return httpx.Response(200, json=body)

    config = SimpleNamespace(
        kernel_base_url="https://producer.test",
        kernel_service_token=SecretStr("synthetic-reverse-key"),
        instance_tenant_id=body["tenant_id"],
        instance_region=body["region"],
        preflight_max_active=1,
        kernel_connect_timeout_seconds=1,
        kernel_read_timeout_seconds=2,
        kernel_max_response_bytes=262144,
    )
    client = PlatformKernelClient(
        config,
        provenance=SourceProvenance.CONFIGURED_SOURCE,
        transport=httpx.MockTransport(producer),
    )
    admission = PreflightAdmission(PreflightPolicy(5, 0.25, 1, 0))
    try:
        async with admission.operation() as budget:
            parsed = await client.fetch_usage(
                UUID(body["user_id"]),
                tuple(UUID(value) for value in requested),
                budget=budget,
            )
        return parsed.model_dump(mode="json")
    finally:
        await client.aclose()
        await admission.aclose()


if __name__ == "__main__":
    print(json.dumps(asyncio.run(probe(Path(sys.argv[1]), sys.argv[2], json.load(sys.stdin)))))

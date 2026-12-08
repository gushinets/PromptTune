"""Exercise the production log encoders with a disposable Caddy instance.

Set CADDY_TEST_IMAGE to a locally available Caddy Docker image to enable.
Only listeners and upstream handlers are replaced; log configuration is retained.
"""

import json
import os
import subprocess
import time
from pathlib import Path

import httpx
import pytest


def docker(*args):
    result = subprocess.run(["docker", *args], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    return result.stdout.strip()


@pytest.mark.parametrize(
    "upstream_error,initial_reset", [(False, False), (True, False), (True, True)]
)
def test_caddy_omits_identifying_uri_from_access_and_error_logs(
    tmp_path,
    monkeypatch,
    upstream_error,
    initial_reset,
):
    image = os.getenv("CADDY_TEST_IMAGE")
    if not image:
        pytest.skip("CADDY_TEST_IMAGE required for actual Caddy log encoding tests")
    if initial_reset:
        # Docker can accept a connection before Caddy has bound its listener.
        # Reproduce the CI reset once, then use real HTTP for all subsequent I/O.
        get = httpx.Client.get
        reset_pending = True

        def reset_once(client, *args, **kwargs):
            nonlocal reset_pending
            if reset_pending:
                reset_pending = False
                raise httpx.ReadError("Connection reset by peer during container startup")
            return get(client, *args, **kwargs)

        monkeypatch.setattr(httpx.Client, "get", reset_once)
    caddy_dir = Path(__file__).resolve().parents[2] / "infra/caddy"
    config = json.loads(
        docker(
            "run",
            "--rm",
            "-v",
            f"{caddy_dir}:/source:ro",
            image,
            "caddy",
            "adapt",
            "--config",
            "/source/Caddyfile",
            "--adapter",
            "caddyfile",
        )
    )
    config["admin"] = {"disabled": True}
    for server in config["apps"]["http"]["servers"].values():
        server["listen"] = [":8080"]
        server["automatic_https"] = {"disable": True}

    def replace_upstream(node):
        if isinstance(node, dict):
            if node.get("handler") == "reverse_proxy":
                if upstream_error:
                    node["upstreams"] = [{"dial": "127.0.0.1:1"}]
                else:
                    node.clear()
                    node.update(
                        handler="static_response",
                        status_code=200,
                        headers={"Location": ["https://portal.test/?code=callback-code-secret"]},
                    )
                return
            for value in node.values():
                replace_upstream(value)
        elif isinstance(node, list):
            for value in node:
                replace_upstream(value)

    replace_upstream(config["apps"]["http"])
    (tmp_path / "caddy.json").write_text(json.dumps(config))
    container = docker(
        "run",
        "--rm",
        "-d",
        "-p",
        "127.0.0.1::8080",
        "-v",
        f"{tmp_path}:/test:ro",
        image,
        "caddy",
        "run",
        "--config",
        "/test/caddy.json",
    )
    user_id = "11111111-1111-4111-8111-111111111111"
    allowance_id = "22222222-2222-4222-8222-222222222222"
    try:
        address = docker("port", container, "8080/tcp").splitlines()[0]
        with httpx.Client(trust_env=False, timeout=1) as http:
            deadline = time.monotonic() + 10
            while True:
                try:
                    response = http.get(
                        f"http://{address}/internal/v1/usage/{user_id}",
                        params=[
                            ("tenant_id", "anytoolai"),
                            ("region", "ru"),
                            ("allowance_id", allowance_id),
                            ("allowance_id", allowance_id),
                        ],
                        headers={"Host": "api.anytoolai.store"},
                    )
                    break
                except httpx.TransportError:
                    # The published port can briefly refuse, reset or time out
                    # before Caddy is ready. Retry only inside this startup bound.
                    assert time.monotonic() < deadline, docker("logs", container)
                    time.sleep(0.05)
        assert response.status_code == (502 if upstream_error else 200)
        # URI omission also preserves the callback credential protections, and
        # Location must stay redacted from responses that carry relay secrets.
        with httpx.Client(trust_env=False, timeout=1) as http:
            callback = http.get(
                f"http://{address}/v1/auth/callback?code=callback-code-secret&state=callback-state-secret",
                headers={"Host": "api.anytoolai.store"},
            )
        assert callback.status_code == (502 if upstream_error else 200)
        deadline = time.monotonic() + 5
        while (logs := docker("logs", container)).count("http.log.access") < 2:
            assert time.monotonic() < deadline, logs
            time.sleep(0.05)
        if upstream_error:
            assert logs.count("http.log.error") >= 2
        assert user_id not in logs
        assert allowance_id not in logs
        assert "tenant_id=anytoolai" not in logs
        assert "callback-code-secret" not in logs
        assert "callback-state-secret" not in logs
    finally:
        docker("rm", "-f", container)

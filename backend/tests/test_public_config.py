import pytest
from httpx import AsyncClient

from app.config import BotConfig, settings
from app.dependencies import get_db, get_redis
from app.main import app

EXPECTED_FREE_QUOTA = {
    "limit_count": 50,
    "unit": "improvement",
    "period": "monthly",
    "scope": "installation",
}


@pytest.mark.asyncio
async def test_anonymous_config_is_repeatable_without_storage(client: AsyncClient, monkeypatch):
    async def unexpected_storage_access():
        pytest.fail("Public config must not request a database or Redis connection")

    app.dependency_overrides[get_db] = unexpected_storage_access
    app.dependency_overrides[get_redis] = unexpected_storage_access
    monkeypatch.setattr(settings, "prompt_input_max_chars", 30000)
    for _ in range(2):
        response = await client.get("/v1/config")
        assert response.status_code == 200
        assert response.json() == {
            "prompt_input_max_chars": 30000,
            "free_quota": EXPECTED_FREE_QUOTA,
        }

    monkeypatch.setattr(settings, "prompt_input_max_chars", 12345)
    assert (await client.get("/v1/config")).json() == {
        "prompt_input_max_chars": 12345,
        "free_quota": EXPECTED_FREE_QUOTA,
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("length, status", [(30000, 200), (30001, 422)])
async def test_default_limit_matches_improve_acceptance_boundary(
    client: AsyncClient, monkeypatch, mock_litellm, mock_db, mock_redis, length, status
):
    monkeypatch.delenv("PROMPT_INPUT_MAX_CHARS", raising=False)
    monkeypatch.setattr(
        settings, "prompt_input_max_chars", BotConfig.from_env().prompt_input_max_chars
    )
    assert (await client.get("/v1/config")).json() == {
        "prompt_input_max_chars": 30000,
        "free_quota": EXPECTED_FREE_QUOTA,
    }
    response = await client.post(
        "/v1/improve",
        json={"text": "x" * length, "installation_id": "test-inst-1", "client": "extension"},
    )
    assert response.status_code == status

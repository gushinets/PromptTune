import pytest

from app.config import BotConfig, _clean_env_value


def test_clean_env_value_strips_inline_comments():
    assert _clean_env_value("OPENAI # comment") == "OPENAI"
    assert _clean_env_value(" value ") == "value"


@pytest.mark.parametrize(
    "change",
    [
        {"portal_backend_service_key": "f" * 64},
        {"portal_backend_permissions": "usage:write"},
        {"portal_backend_service_key": None},
        {"portal_backend_service_key": "invalid key"},
        {"portal_paid_access_enabled": True, "portal_backend_permissions": "manifest:read"},
    ],
)
def test_portal_integration_refuses_unsafe_directional_configuration(change):
    from dataclasses import replace

    from app.config import settings

    config = replace(
        settings,
        portal_api_url="https://portal.test",
        portal_authorize_url="https://portal.test/authorize",
        portal_callback_url="https://api.test/v1/auth/callback",
        portal_consumer_id="prompt-optimizer",
        portal_tenant_id="anytoolai",
        portal_region="ru",
        portal_service_key="f" * 64,
        portal_backend_service_key="r" * 64,
        portal_backend_permissions="manifest:read,access:invalidate",
        portal_paid_access_enabled=False,
    )
    config = replace(config, **change)
    with pytest.raises(ValueError):
        config.validate()


@pytest.mark.parametrize(
    "key,valid",
    [
        ("a", False),
        ("a" * 31, False),
        ("a" * 32, True),
        ("a" * 256, True),
        ("a" * 257, False),
        ("a" * 32 + "=", True),
        ("a" * 32 + "==", True),
        ("a" * 32 + "===", False),
        ("a" * 31 + "=", False),
        ("a" * 32 + " b", False),
        ("a" * 32 + "é", False),
    ],
)
def test_reverse_key_matches_portal_registry_contract(key, valid):
    from dataclasses import replace

    from app.config import settings

    config = replace(
        settings,
        portal_api_url="https://portal.test",
        portal_authorize_url="https://portal.test/authorize",
        portal_callback_url="https://api.test/v1/auth/callback",
        portal_consumer_id="prompt-optimizer",
        portal_tenant_id="anytoolai",
        portal_region="ru",
        portal_service_key="f" * 64,
        portal_backend_service_key=key,
        portal_backend_permissions="manifest:read,access:invalidate",
        portal_paid_access_enabled=True,
    )
    if valid:
        config.validate()
    else:
        with pytest.raises(ValueError, match="PORTAL_BACKEND_SERVICE_KEY"):
            config.validate()


@pytest.fixture
def portal_rotation_environment(monkeypatch):
    for name, value in {
        "PORTAL_API_URL": "https://portal.test",
        "PORTAL_AUTHORIZE_URL": "https://portal.test/authorize",
        "PORTAL_CALLBACK_URL": "https://api.test/v1/auth/callback",
        "PORTAL_CONSUMER_ID": "prompt-optimizer",
        "PORTAL_TENANT_ID": "anytoolai",
        "PORTAL_REGION": "ru",
        "PORTAL_SERVICE_KEY": "f" * 64,
        "PORTAL_BACKEND_SERVICE_KEY": "c" * 64,
        "PORTAL_BACKEND_PREVIOUS_SERVICE_KEY": "p" * 64,
        "PORTAL_BACKEND_PERMISSIONS": "manifest:read,access:invalidate",
        "PORTAL_PAID_ACCESS_ENABLED": "true",
    }.items():
        monkeypatch.setenv(name, value)


def test_reverse_rotation_loads_both_slots(portal_rotation_environment):
    config = BotConfig.from_env()
    config.validate()
    assert config.portal_backend_service_key == "c" * 64
    assert config.portal_backend_previous_service_key == "p" * 64


@pytest.mark.parametrize(
    "previous",
    ["p" * 31, "p" * 257, "p" * 32 + "===", "invalid key", "p" * 32 + "é", "c" * 64, "f" * 64],
)
def test_reverse_rotation_rejects_bad_or_reused_previous_key(
    portal_rotation_environment, monkeypatch, previous
):
    monkeypatch.setenv("PORTAL_BACKEND_PREVIOUS_SERVICE_KEY", previous)
    with pytest.raises(ValueError):
        BotConfig.from_env().validate()


def test_reverse_previous_slot_requires_current_key(portal_rotation_environment, monkeypatch):
    monkeypatch.setenv("PORTAL_BACKEND_SERVICE_KEY", "")
    monkeypatch.setenv("PORTAL_BACKEND_PERMISSIONS", "")
    monkeypatch.setenv("PORTAL_PAID_ACCESS_ENABLED", "false")
    with pytest.raises(ValueError):
        BotConfig.from_env().validate()


def test_from_env_reads_openai_backend(monkeypatch):
    monkeypatch.setenv("LLM_BACKEND", "OPENAI")
    monkeypatch.setenv("OPENAI_API_KEY", "sk-test")
    monkeypatch.setenv("LLM_REASONING_EFFORT", "high")
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)

    config = BotConfig.from_env()

    assert config.llm_backend == "OPENAI"
    assert config.llm_reasoning_effort == "high"
    assert config.get_provider_api_key() == "sk-test"
    assert config.provider_config_error() is None


def test_provider_config_error_reports_missing_selected_key(monkeypatch):
    monkeypatch.setenv("LLM_BACKEND", "OPENAI")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.setenv("OPENROUTER_API_KEY", "unused")

    config = BotConfig.from_env()

    assert config.provider_config_error() == "OPENAI_API_KEY is required when LLM_BACKEND=OPENAI"


def test_prompt_and_completion_limits_defaults(monkeypatch):
    monkeypatch.delenv("PROMPT_INPUT_MAX_CHARS", raising=False)
    monkeypatch.delenv("PROMPT_OUTPUT_MAX_CHARS", raising=False)
    monkeypatch.delenv("LLM_COMPLETION_TOKENS", raising=False)
    monkeypatch.delenv("LLM_COMPLETION_TOKENS_RETRY_MAX", raising=False)

    config = BotConfig.from_env()

    assert config.prompt_input_max_chars == 30000
    assert config.prompt_output_max_chars == 12000
    assert config.llm_completion_tokens == 8192
    assert config.llm_completion_tokens_retry_max == 12288


def test_validate_rejects_retry_budget_lower_than_normal():
    config = BotConfig.from_env()
    config.llm_completion_tokens = 9000
    config.llm_completion_tokens_retry_max = 8000

    try:
        config.validate()
    except ValueError as exc:
        assert "LLM_COMPLETION_TOKENS_RETRY_MAX must be greater than or equal" in str(exc)
    else:
        raise AssertionError("Expected ValueError")


def test_validate_rejects_empty_installation_id_salt():
    config = BotConfig.from_env()
    config.installation_id_salt = ""

    try:
        config.validate()
    except ValueError as exc:
        assert str(exc) == "INSTALLATION_ID_SALT must not be empty"
    else:
        raise AssertionError("Expected ValueError")


def test_validate_rejects_empty_ip_salt():
    config = BotConfig.from_env()
    config.ip_salt = ""

    try:
        config.validate()
    except ValueError as exc:
        assert str(exc) == "IP_SALT must not be empty"
    else:
        raise AssertionError("Expected ValueError")


def test_from_env_rejects_invalid_analytics_enabled_value(monkeypatch):
    monkeypatch.setenv("ANALYTICS_ENABLED", "flase")

    try:
        BotConfig.from_env()
    except ValueError as exc:
        assert "ANALYTICS_ENABLED must be a boolean-like value" in str(exc)
    else:
        raise AssertionError("Expected ValueError")


@pytest.mark.parametrize("allowed_origins", ["*", "https://app.example.com,*"])
def test_validate_rejects_wildcard_cors_origin(monkeypatch, allowed_origins: str):
    monkeypatch.setenv("ALLOWED_ORIGINS", allowed_origins)

    config = BotConfig.from_env()

    with pytest.raises(ValueError, match=r"ALLOWED_ORIGINS must not contain wildcard \(\*\)"):
        config.validate()


def test_ip_throttle_defaults_and_environment(monkeypatch):
    monkeypatch.delenv("FREE_REQ_PER_IP_MIN", raising=False)
    assert BotConfig.from_env().free_req_per_ip_min == 50
    monkeypatch.setenv("FREE_REQ_PER_IP_MIN", "75")
    assert BotConfig.from_env().free_req_per_ip_min == 75


@pytest.mark.parametrize("value", [0, -1])
def test_ip_throttle_must_be_positive(monkeypatch, value):
    monkeypatch.setenv("FREE_REQ_PER_IP_MIN", str(value))
    with pytest.raises(ValueError, match="FREE_REQ_PER_IP_MIN must be positive"):
        BotConfig.from_env().validate()


def _local_portal(monkeypatch, app_env="development", allow=True, host="127.0.0.1"):
    for key, value in {
        "APP_ENV": app_env,
        "PORTAL_ALLOW_LOOPBACK_HTTP": str(allow).lower(),
        "PORTAL_API_URL": f"http://{host}:39669",
        "PORTAL_AUTHORIZE_URL": f"http://{host}:39669/ru/backend/authorize",
        "PORTAL_CALLBACK_URL": f"http://{host}:8099/v1/auth/callback",
        "PORTAL_SERVICE_KEY": "local-test-key",
        "PORTAL_CONSUMER_ID": "prompt-optimizer",
        "PORTAL_TENANT_ID": "anytoolai",
        "PORTAL_REGION": "ru",
    }.items():
        monkeypatch.setenv(key, value)
    return BotConfig.from_env()


@pytest.mark.parametrize("host", ["localhost", "127.0.0.1", "127.0.0.2", "[::1]"])
def test_explicit_local_portal_http_in_development(monkeypatch, host):
    _local_portal(monkeypatch, host=host).validate()


@pytest.mark.parametrize(
    "app_env,allow,host",
    [
        ("production", True, "localhost"),
        ("development", False, "localhost"),
        ("development", True, "example.com"),
        ("development", True, "localhost.example.com"),
        ("development", True, "192.168.1.1"),
    ],
)
def test_local_http_portal_cannot_weaken_production_or_public_urls(
    monkeypatch, app_env, allow, host
):
    with pytest.raises(ValueError):
        _local_portal(monkeypatch, app_env, allow, host).validate()


@pytest.mark.parametrize("field", ["portal_api_url", "portal_authorize_url", "portal_callback_url"])
@pytest.mark.parametrize("delimiter", ["?", "#"])
def test_portal_urls_reject_empty_query_and_fragment(monkeypatch, field, delimiter):
    config = _local_portal(monkeypatch)
    setattr(config, field, getattr(config, field) + delimiter)
    with pytest.raises(ValueError, match="Portal URLs"):
        config.validate()


def test_portal_callback_rejects_path_parameters(monkeypatch):
    config = _local_portal(monkeypatch)
    config.portal_callback_url += ";legacy"
    with pytest.raises(ValueError, match="PORTAL_CALLBACK_URL"):
        config.validate()


def test_portal_region_accepts_database_column_limit(monkeypatch):
    config = _local_portal(monkeypatch)
    config.portal_region = "r" * 64
    config.validate()


def test_portal_region_rejects_over_database_column_limit(monkeypatch):
    config = _local_portal(monkeypatch)
    config.portal_region = "r" * 65
    with pytest.raises(ValueError, match="PORTAL_REGION"):
        config.validate()


@pytest.mark.parametrize("field", ["portal_tenant_id", "portal_consumer_id"])
def test_portal_identity_scope_accepts_database_column_limit(monkeypatch, field):
    config = _local_portal(monkeypatch)
    setattr(config, field, "s" * 128)
    config.validate()


@pytest.mark.parametrize("field", ["portal_tenant_id", "portal_consumer_id"])
def test_portal_identity_scope_rejects_over_database_column_limit(monkeypatch, field):
    config = _local_portal(monkeypatch)
    setattr(config, field, "s" * 129)
    with pytest.raises(ValueError, match=field.upper()):
        config.validate()


def test_usage_read_permission_is_supported(monkeypatch):
    config = _local_portal(monkeypatch)
    config.portal_backend_service_key = "r" * 64
    config.portal_backend_permissions = "usage:read"
    config.validate()


def test_exhaustion_delivery_requires_configured_portal(monkeypatch):
    config = BotConfig.from_env()
    config.portal_exhaustion_delivery_enabled = True
    for field in (
        "portal_api_url",
        "portal_service_key",
        "portal_consumer_id",
        "portal_tenant_id",
        "portal_region",
    ):
        setattr(config, field, None)
    with pytest.raises(ValueError, match="Exhaustion delivery requires configured Portal"):
        config.validate()


def test_exhaustion_delivery_setting_loads_from_environment(monkeypatch):
    monkeypatch.setenv("PORTAL_EXHAUSTION_DELIVERY_ENABLED", "true")
    assert BotConfig.from_env().portal_exhaustion_delivery_enabled is True

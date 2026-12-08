import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

BACKEND_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_ENV_FILE = BACKEND_ROOT / ".env"


def _load_env() -> None:
    env_files: list[Path] = [DEFAULT_ENV_FILE]

    seen: set[Path] = set()
    for env_file in env_files:
        resolved = env_file.expanduser().resolve()
        if resolved in seen or not resolved.exists():
            continue
        load_dotenv(resolved, override=False)
        seen.add(resolved)


def _clean_env_value(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = value.strip()
    if " #" in cleaned:
        cleaned = cleaned.split(" #", 1)[0].rstrip()
    return cleaned


def _get_env(name: str, default: str | None = None) -> str | None:
    value = os.getenv(name)
    if value is None:
        return default
    cleaned = _clean_env_value(value)
    if cleaned == "":
        return default
    return cleaned


def _get_int_env(name: str, default: int) -> int:
    value = _get_env(name)
    if value is None:
        return default
    return int(value)


def _get_float_env(name: str, default: float) -> float:
    value = _get_env(name)
    if value is None:
        return default
    return float(value)


def _get_optional_float_env(name: str) -> float | None:
    value = _get_env(name)
    if value is None:
        return None
    return float(value)


def _get_bool_env(name: str, default: bool) -> bool:
    value = _get_env(name)
    if value is None:
        return default

    normalized = value.strip().lower()
    if normalized in {"1", "true", "yes", "y", "on"}:
        return True
    if normalized in {"0", "false", "no", "n", "off"}:
        return False
    raise ValueError(
        f"{name} must be a boolean-like value: "
        "'1/0', 'true/false', 'yes/no', 'on/off'. Got: {value}"
    )


_load_env()


@dataclass
class BotConfig:
    """Configuration for PromptTune application."""

    database_url: str
    redis_url: str
    llm_backend: str
    llm_model: str
    openai_api_key: str | None
    openrouter_api_key: str | None
    free_req_per_day: int
    free_req_per_min: int
    prompt_input_max_chars: int
    prompt_output_max_chars: int
    llm_completion_tokens: int
    llm_completion_tokens_retry_max: int
    llm_max_retries: int
    llm_temperature: float | None
    allowed_origins: str
    llm_request_timeout_seconds: float
    openrouter_site_url: str | None
    openrouter_app_name: str | None
    installation_id_salt: str
    ip_salt: str
    analytics_enabled: bool
    analytics_retention_months: int
    analytics_ingest_req_per_min: int

    app_env: str = "production"
    portal_allow_loopback_http: bool = False
    portal_api_url: str | None = None
    portal_authorize_url: str | None = None
    portal_service_key: str | None = None
    portal_consumer_id: str | None = None
    portal_tenant_id: str | None = None
    portal_region: str | None = None
    portal_callback_url: str | None = None
    portal_backend_service_key: str | None = None
    portal_backend_previous_service_key: str | None = None
    portal_backend_permissions: str = ""
    portal_paid_access_enabled: bool = False
    portal_exhaustion_delivery_enabled: bool = False
    paid_compact_fence_limit: int = 1024
    llm_reasoning_effort: str | None = None
    free_req_per_ip_min: int = 50
    smtp_host: str | None = None
    smtp_port: int = 587
    smtp_username: str | None = None
    smtp_password: str | None = None
    smtp_from: str | None = None
    smtp_starttls: bool = True
    smtp_ssl: bool = False
    email_code_secret: str | None = None

    @classmethod
    def from_env(cls) -> "BotConfig":
        """Load configuration from environment variables."""
        llm_backend = (_get_env("LLM_BACKEND", "OPENROUTER") or "OPENROUTER").upper()
        llm_model = _get_env("LLM_MODEL", "gpt-4o-mini") or "gpt-4o-mini"

        return cls(
            app_env=_get_env("APP_ENV", "production") or "production",
            portal_allow_loopback_http=_get_bool_env("PORTAL_ALLOW_LOOPBACK_HTTP", False),
            portal_api_url=_get_env("PORTAL_API_URL"),
            portal_authorize_url=_get_env("PORTAL_AUTHORIZE_URL"),
            portal_service_key=_get_env("PORTAL_SERVICE_KEY"),
            portal_consumer_id=_get_env("PORTAL_CONSUMER_ID"),
            portal_tenant_id=_get_env("PORTAL_TENANT_ID"),
            portal_region=_get_env("PORTAL_REGION"),
            portal_callback_url=_get_env("PORTAL_CALLBACK_URL"),
            portal_backend_service_key=_get_env("PORTAL_BACKEND_SERVICE_KEY"),
            portal_backend_previous_service_key=_get_env("PORTAL_BACKEND_PREVIOUS_SERVICE_KEY"),
            portal_backend_permissions=_get_env("PORTAL_BACKEND_PERMISSIONS", "") or "",
            portal_paid_access_enabled=_get_bool_env("PORTAL_PAID_ACCESS_ENABLED", False),
            portal_exhaustion_delivery_enabled=_get_bool_env(
                "PORTAL_EXHAUSTION_DELIVERY_ENABLED", False
            ),
            paid_compact_fence_limit=_get_int_env("PAID_COMPACT_FENCE_LIMIT", 1024),
            database_url=_get_env(
                "DATABASE_URL",
                "postgresql+asyncpg://prompttune:prompttune@localhost:5432/prompttune",
            )
            or "postgresql+asyncpg://prompttune:prompttune@localhost:5432/prompttune",
            redis_url=_get_env("REDIS_URL", "redis://localhost:6379/0")
            or "redis://localhost:6379/0",
            llm_backend=llm_backend,
            llm_model=llm_model,
            openai_api_key=_get_env("OPENAI_API_KEY"),
            openrouter_api_key=_get_env("OPENROUTER_API_KEY"),
            free_req_per_day=_get_int_env("FREE_REQ_PER_DAY", 50),
            free_req_per_min=_get_int_env("FREE_REQ_PER_MIN", 10),
            free_req_per_ip_min=_get_int_env("FREE_REQ_PER_IP_MIN", 50),
            prompt_input_max_chars=_get_int_env("PROMPT_INPUT_MAX_CHARS", 30000),
            prompt_output_max_chars=_get_int_env("PROMPT_OUTPUT_MAX_CHARS", 12000),
            llm_completion_tokens=_get_int_env("LLM_COMPLETION_TOKENS", 8192),
            llm_completion_tokens_retry_max=_get_int_env("LLM_COMPLETION_TOKENS_RETRY_MAX", 12288),
            llm_max_retries=_get_int_env("LLM_MAX_RETRIES", 2),
            llm_temperature=_get_optional_float_env("LLM_TEMPERATURE"),
            llm_reasoning_effort=_get_env("LLM_REASONING_EFFORT"),
            allowed_origins=_get_env(
                "ALLOWED_ORIGINS",
                "chrome-extension://fbageijibmjblopdbgpdcpkojhnjjbpe",
            )
            or "chrome-extension://fbageijibmjblopdbgpdcpkojhnjjbpe",
            llm_request_timeout_seconds=_get_float_env("LLM_REQUEST_TIMEOUT_SECONDS", 60.0),
            openrouter_site_url=_get_env("OPENROUTER_SITE_URL"),
            openrouter_app_name=_get_env("OPENROUTER_APP_NAME"),
            installation_id_salt=_get_env("INSTALLATION_ID_SALT", "prompttune-installation")
            or "prompttune-installation",
            ip_salt=_get_env("IP_SALT", "prompttune-ip") or "prompttune-ip",
            smtp_host=_get_env("SMTP_HOST"),
            smtp_port=_get_int_env("SMTP_PORT", 587),
            smtp_username=_get_env("SMTP_USERNAME"),
            smtp_password=_get_env("SMTP_PASSWORD"),
            smtp_from=_get_env("SMTP_FROM"),
            smtp_starttls=_get_bool_env("SMTP_STARTTLS", True),
            smtp_ssl=_get_bool_env("SMTP_SSL", False),
            email_code_secret=_get_env("EMAIL_CODE_SECRET"),
            analytics_enabled=_get_bool_env("ANALYTICS_ENABLED", True),
            analytics_retention_months=_get_int_env("ANALYTICS_RETENTION_MONTHS", 13),
            analytics_ingest_req_per_min=_get_int_env("ANALYTICS_INGEST_REQ_PER_MIN", 120),
        )

    def validate(self) -> None:
        """Validate configuration consistency and business rules."""
        if self.paid_compact_fence_limit < 1:
            raise ValueError("PAID_COMPACT_FENCE_LIMIT must be positive")
        portal_values = (
            self.portal_api_url,
            self.portal_authorize_url,
            self.portal_service_key,
            self.portal_consumer_id,
            self.portal_tenant_id,
            self.portal_region,
            self.portal_callback_url,
        )
        if self.portal_exhaustion_delivery_enabled and not all(portal_values):
            raise ValueError("Exhaustion delivery requires configured Portal identity")
        permissions = set(self.portal_backend_permissions.split(",")) - {""}
        if permissions - {"manifest:read", "access:invalidate", "usage:read"}:
            raise ValueError("Unknown PORTAL_BACKEND_PERMISSIONS")
        if (
            self.portal_backend_service_key
            or self.portal_backend_previous_service_key
            or permissions
            or self.portal_paid_access_enabled
        ) and not all(portal_values):
            raise ValueError("Portal backend integration requires configured Portal identity")
        if self.portal_paid_access_enabled and "access:invalidate" not in permissions:
            raise ValueError("Paid access requires access:invalidate permission")
        if self.portal_backend_previous_service_key and not self.portal_backend_service_key:
            raise ValueError(
                "PORTAL_BACKEND_PREVIOUS_SERVICE_KEY requires PORTAL_BACKEND_SERVICE_KEY"
            )
        if self.portal_backend_service_key or self.portal_backend_previous_service_key:
            import re

            for name, value in (
                ("PORTAL_BACKEND_SERVICE_KEY", self.portal_backend_service_key),
                ("PORTAL_BACKEND_PREVIOUS_SERVICE_KEY", self.portal_backend_previous_service_key),
            ):
                if value and not re.fullmatch(r"[A-Za-z0-9._~+/-]{32,256}={0,2}", value):
                    raise ValueError(f"Invalid {name}")
            keys = [
                key
                for key in (
                    self.portal_service_key,
                    self.portal_backend_service_key,
                    self.portal_backend_previous_service_key,
                )
                if key
            ]
            if len(keys) != len(set(keys)):
                raise ValueError("Portal directional and rotation service keys must differ")
        if permissions and not self.portal_backend_service_key:
            raise ValueError("PORTAL_BACKEND_PERMISSIONS requires a reverse service key")
        if any(portal_values):
            from urllib.parse import urlsplit

            if not all(portal_values):
                raise ValueError("All PORTAL_* authentication settings must be configured together")
            import ipaddress

            if self.portal_allow_loopback_http and self.app_env not in {"development", "test"}:
                raise ValueError("Loopback Portal HTTP is restricted to development/test")
            for value in (self.portal_api_url, self.portal_authorize_url, self.portal_callback_url):
                parsed = urlsplit(value)
                try:
                    loopback = (
                        parsed.hostname == "localhost"
                        or ipaddress.ip_address(parsed.hostname or "").is_loopback
                    )
                except ValueError:
                    loopback = False
                local_http = (
                    self.portal_allow_loopback_http and parsed.scheme == "http" and loopback
                )
                try:
                    _ = parsed.port
                except ValueError as exc:
                    raise ValueError("Invalid Portal URL port") from exc
                if (
                    (parsed.scheme != "https" and not local_http)
                    or not parsed.hostname
                    or parsed.username
                    or parsed.password
                    or "?" in value
                    or "#" in value
                ):
                    raise ValueError(
                        "Portal URLs must be fixed HTTPS URLs without credentials or query"
                    )
            if len(self.portal_tenant_id) > 128:
                raise ValueError("PORTAL_TENANT_ID must not exceed 128 characters")
            if len(self.portal_consumer_id) > 128:
                raise ValueError("PORTAL_CONSUMER_ID must not exceed 128 characters")
            if len(self.portal_region) > 64:
                raise ValueError("PORTAL_REGION must not exceed 64 characters")
            if urlsplit(self.portal_callback_url).path != "/v1/auth/callback":
                raise ValueError("PORTAL_CALLBACK_URL must point to /v1/auth/callback")
        if self.llm_backend not in ("OPENAI", "OPENROUTER"):
            raise ValueError(
                f"LLM_BACKEND must be one of: OPENAI, OPENROUTER. Got: {self.llm_backend}"
            )

        if self.free_req_per_day <= 0:
            raise ValueError(f"FREE_REQ_PER_DAY must be positive. Got: {self.free_req_per_day}")
        if self.free_req_per_min <= 0:
            raise ValueError(f"FREE_REQ_PER_MIN must be positive. Got: {self.free_req_per_min}")
        if self.free_req_per_ip_min <= 0:
            raise ValueError(
                f"FREE_REQ_PER_IP_MIN must be positive. Got: {self.free_req_per_ip_min}"
            )
        if self.prompt_input_max_chars <= 0:
            raise ValueError(
                f"PROMPT_INPUT_MAX_CHARS must be positive. Got: {self.prompt_input_max_chars}"
            )
        if self.prompt_output_max_chars <= 0:
            raise ValueError(
                f"PROMPT_OUTPUT_MAX_CHARS must be positive. Got: {self.prompt_output_max_chars}"
            )
        if self.llm_completion_tokens <= 0:
            raise ValueError(
                f"LLM_COMPLETION_TOKENS must be positive. Got: {self.llm_completion_tokens}"
            )
        if self.llm_completion_tokens_retry_max <= 0:
            raise ValueError(
                "LLM_COMPLETION_TOKENS_RETRY_MAX must be positive. "
                f"Got: {self.llm_completion_tokens_retry_max}"
            )
        if self.llm_completion_tokens_retry_max < self.llm_completion_tokens:
            raise ValueError(
                "LLM_COMPLETION_TOKENS_RETRY_MAX must be greater than or equal to "
                f"LLM_COMPLETION_TOKENS. Got: {self.llm_completion_tokens_retry_max} < "
                f"{self.llm_completion_tokens}"
            )
        if self.llm_max_retries <= 0:
            raise ValueError(f"LLM_MAX_RETRIES must be positive. Got: {self.llm_max_retries}")
        if self.llm_temperature is not None and not (0 <= self.llm_temperature <= 2):
            raise ValueError(
                f"LLM_TEMPERATURE must be in range [0, 2]. Got: {self.llm_temperature}"
            )
        if self.llm_request_timeout_seconds <= 0:
            raise ValueError(
                "LLM_REQUEST_TIMEOUT_SECONDS must be positive. "
                f"Got: {self.llm_request_timeout_seconds}"
            )
        if "*" in self.allowed_origins_list:
            raise ValueError("ALLOWED_ORIGINS must not contain wildcard (*)")
        if not self.installation_id_salt:
            raise ValueError("INSTALLATION_ID_SALT must not be empty")
        if not self.ip_salt:
            raise ValueError("IP_SALT must not be empty")
        if self.analytics_retention_months <= 0:
            raise ValueError(
                "ANALYTICS_RETENTION_MONTHS must be positive. "
                f"Got: {self.analytics_retention_months}"
            )
        if self.analytics_ingest_req_per_min <= 0:
            raise ValueError(
                "ANALYTICS_INGEST_REQ_PER_MIN must be positive. "
                f"Got: {self.analytics_ingest_req_per_min}"
            )

    def litellm_model_id(self) -> str:
        """Model string passed to LiteLLM (provider-prefixed)."""
        if self.llm_backend == "OPENAI":
            if "/" not in self.llm_model:
                return f"openai/{self.llm_model}"
            return self.llm_model
        if self.llm_model.startswith("openrouter/"):
            return self.llm_model
        if "/" not in self.llm_model:
            return f"openrouter/openai/{self.llm_model}"
        return f"openrouter/{self.llm_model}"

    def get_provider_api_key(self) -> str | None:
        if self.llm_backend == "OPENAI":
            return self.openai_api_key
        if self.llm_backend == "OPENROUTER":
            return self.openrouter_api_key
        return None

    def provider_config_error(self) -> str | None:
        if self.llm_backend == "OPENAI" and not self.openai_api_key:
            return "OPENAI_API_KEY is required when LLM_BACKEND=OPENAI"
        if self.llm_backend == "OPENROUTER" and not self.openrouter_api_key:
            return "OPENROUTER_API_KEY is required when LLM_BACKEND=OPENROUTER"
        return None

    @property
    def allowed_origins_list(self) -> list[str]:
        if self.allowed_origins.strip() == "*":
            return ["*"]
        return [origin.strip() for origin in self.allowed_origins.split(",") if origin.strip()]


def _apply_openrouter_litellm_env(cfg: BotConfig) -> None:
    """LiteLLM OpenRouter integration reads OR_SITE_URL / OR_APP_NAME from the environment."""
    if cfg.llm_backend != "OPENROUTER":
        return
    os.environ["OR_SITE_URL"] = cfg.openrouter_site_url or "https://prompttune.local"
    os.environ["OR_APP_NAME"] = cfg.openrouter_app_name or "PromptTune"


settings = BotConfig.from_env()
settings.validate()
_apply_openrouter_litellm_env(settings)

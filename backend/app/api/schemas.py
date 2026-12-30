from datetime import datetime
from enum import StrEnum
from typing import Any, Literal

from pydantic import AwareDatetime, BaseModel, Field

from app.goals import AudienceMode, ImproveGoal
from app.quota_policy import BASE_MONTHLY_IMPROVEMENTS


class ImproveRequest(BaseModel):
    text: str
    audience_mode: AudienceMode | None = None
    goal: ImproveGoal | None = None
    installation_id: str = Field(..., max_length=64)
    client: str | None = Field(None, max_length=64)
    client_version: str | None = Field(None, max_length=64)
    site: str | None = Field(None, max_length=128)
    page_url: str | None = Field(None, max_length=2048)
    client_ts: float | None = None


class RateLimitInfo(BaseModel):
    quota_source: Literal["installation", "paid"] = "installation"
    pending_improvements: int = 0
    exhausted: bool | None = None
    email_bonus_outcome: Literal["awarded", "already_claimed"] | None = None
    remaining: int = BASE_MONTHLY_IMPROVEMENTS
    total: int = BASE_MONTHLY_IMPROVEMENTS
    next_reset_at: datetime | None = None
    bonus_claimed: bool = False
    email_verified: bool = False
    email: str | None = None
    verification_pending: bool = False
    verification_resend_at: datetime | None = None
    # Deprecated aliases, now monthly, for extension rollout compatibility.
    per_minute_remaining: int
    per_day_remaining: int
    per_minute_total: int
    per_day_total: int


class ImproveResponse(BaseModel):
    request_id: str
    improved_text: str
    changes: list[str] | None = Field(default=None, max_length=5)
    model: str | None = Field(default=None, max_length=128)
    latency_ms: int | None = None
    rate_limit: RateLimitInfo | None = None


class PaidImproveRequest(ImproveRequest):
    idempotency_key: str = Field(..., min_length=16, max_length=128, pattern=r"^[A-Za-z0-9_-]+$")


class PaidOperationResponse(BaseModel):
    operation_id: str
    idempotency_key: str
    allowance_id: str | None
    status: Literal["pending", "succeeded", "failed", "cancelled", "expired"]
    created_at: datetime
    finished_at: datetime | None = None
    expires_at: datetime
    original_text: str
    audience_mode: AudienceMode
    goal: ImproveGoal
    result: ImproveResponse | None


class SavePromptRequest(BaseModel):
    installation_id: str = Field(..., max_length=64)
    client: str = Field(..., max_length=64)
    client_version: str | None = Field(None, max_length=64)
    original_text: str
    improved_text: str
    site: str | None = Field(None, max_length=128)
    page_url: str | None = Field(None, max_length=2048)
    meta: dict | None = None


class SavePromptResponse(BaseModel):
    prompt_id: str


class AnalyticsEventName(StrEnum):
    extension_installed = "extension_installed"
    onboarding_completed = "onboarding_completed"
    onboarding_abandoned = "onboarding_abandoned"
    first_prompt_submitted = "first_prompt_submitted"
    first_result_copied = "first_result_copied"
    popup_opened = "popup_opened"
    prompt_submitted = "prompt_submitted"
    result_displayed = "result_displayed"
    result_copied = "result_copied"
    result_regenerated = "result_regenerated"
    upgrade_clicked = "upgrade_clicked"
    api_error = "api_error"
    extension_disabled = "extension_disabled"
    uninstall_reason_submitted = "uninstall_reason_submitted"


class AnalyticsEventSource(StrEnum):
    background = "background"
    popup = "popup"
    sidepanel = "sidepanel"
    content = "content"
    forms_import = "forms_import"


class AnalyticsEventIn(BaseModel):
    event_id: str = Field(..., min_length=1, max_length=36)
    name: AnalyticsEventName
    user_id: str = Field(..., min_length=1, max_length=64)
    session_id: str | None = Field(default=None, max_length=64)
    occurred_at: AwareDatetime
    extension_version: str | None = Field(default=None, max_length=64)
    os: str | None = Field(default=None, max_length=32)
    chrome_version: str | None = Field(default=None, max_length=128)
    user_plan: str | None = Field(default=None, max_length=32)
    source: AnalyticsEventSource
    properties: dict[str, Any] = Field(default_factory=dict)


class AnalyticsBatchRequest(BaseModel):
    events: list[AnalyticsEventIn] = Field(..., min_length=1, max_length=50)


class AnalyticsBatchResponse(BaseModel):
    accepted: int
    deduplicated: int
    rejected: list[dict[str, str]] = Field(default_factory=list)


class EmailBonusRequest(BaseModel):
    installation_id: str = Field(..., min_length=1, max_length=64)
    email: str = Field(..., min_length=3, max_length=254)


class EmailBonusConfirm(BaseModel):
    installation_id: str = Field(..., min_length=1, max_length=64)
    code: str = Field(..., pattern=r"^\d{6}$")


class RegisterInstallationRequest(BaseModel):
    installation_id: str = Field(..., min_length=1, max_length=64)
    installed_at: AwareDatetime

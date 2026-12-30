from typing import Literal

from fastapi import APIRouter
from pydantic import BaseModel, PositiveInt

from app import quota_policy
from app.config import settings

router = APIRouter()


class FreeQuota(BaseModel):
    limit_count: PositiveInt
    unit: Literal["improvement"]
    period: Literal["monthly"]
    scope: Literal["installation"]


class PublicConfig(BaseModel):
    prompt_input_max_chars: int
    free_quota: FreeQuota


@router.get("/config", response_model=PublicConfig)
async def get_public_config() -> PublicConfig:
    return PublicConfig(
        prompt_input_max_chars=settings.prompt_input_max_chars,
        free_quota=FreeQuota(
            limit_count=quota_policy.BASE_MONTHLY_IMPROVEMENTS,
            unit="improvement",
            period="monthly",
            scope="installation",
        ),
    )

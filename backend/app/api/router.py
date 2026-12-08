from fastapi import APIRouter

from app.api.internal import router as internal_router
from app.api.v1.analytics import router as analytics_router
from app.api.v1.auth import router as auth_router
from app.api.v1.health import router as health_router
from app.api.v1.improve import router as improve_router
from app.api.v1.limits import router as limits_router
from app.api.v1.paid_access import router as paid_access_router
from app.api.v1.paid_improvements import router as paid_improvements_router
from app.api.v1.prompts import router as prompts_router
from app.api.v1.public_config import router as public_config_router

api_router = APIRouter()
api_router.include_router(internal_router)
api_router.include_router(health_router, tags=["health"])
api_router.include_router(improve_router, prefix="/v1", tags=["improve"])
api_router.include_router(prompts_router, prefix="/v1", tags=["prompts"])
api_router.include_router(limits_router, prefix="/v1", tags=["limits"])
api_router.include_router(paid_access_router, prefix="/v1", tags=["paid-access"])
api_router.include_router(paid_improvements_router, prefix="/v1", tags=["paid-improvements"])
api_router.include_router(analytics_router, prefix="/v1", tags=["analytics"])

api_router.include_router(public_config_router, prefix="/v1", tags=["config"])

api_router.include_router(auth_router, prefix="/v1", tags=["auth"])

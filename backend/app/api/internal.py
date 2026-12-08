"""Service-only reverse Portal boundary; user session credentials are insufficient."""

import secrets
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import Field, ValidationError
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.dependencies import get_db
from app.services.portal_access import (
    CanonicalUUID,
    ContractModel,
    PortalAccessService,
    Revision,
)
from app.services.portal_capabilities import capability_manifest
from app.services.portal_contracts import decode_contract_json
from app.services.portal_usage import UsageQuery, read_usage

router = APIRouter(prefix="/internal/v1", tags=["portal-internal"])


def require_portal_service(request: Request, permission: str) -> None:
    if "origin" in request.headers:
        raise HTTPException(403, "Browser requests are not allowed")
    authorization = request.headers.getlist("authorization")
    if len(authorization) != 1:
        raise HTTPException(
            401, "Invalid service credentials", headers={"WWW-Authenticate": "Bearer"}
        )
    scheme, _, token = authorization[0].partition(" ")
    authenticated = False
    if settings.portal_backend_service_key and scheme.lower() == "bearer" and token.isascii():
        for expected in (
            settings.portal_backend_service_key,
            settings.portal_backend_previous_service_key,
        ):
            if expected:
                authenticated |= secrets.compare_digest(token, expected)
    if not authenticated:
        raise HTTPException(
            401, "Invalid service credentials", headers={"WWW-Authenticate": "Bearer"}
        )
    if permission not in settings.portal_backend_permissions.split(","):
        raise HTTPException(403, "Service permission denied")


def require_scope(tenant_id: str, region: str) -> None:
    if tenant_id != settings.portal_tenant_id or region != settings.portal_region:
        raise HTTPException(403, "Service scope denied")


@router.get("/usage/{user_id}")
async def usage(user_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    require_portal_service(request, "usage:read")
    if any(len(request.query_params.getlist(key)) != 1 for key in ("tenant_id", "region")):
        raise HTTPException(422, "Exactly one tenant_id and region are required")
    try:
        query = UsageQuery.model_validate(
            {"user_id": user_id, "allowance_ids": request.query_params.getlist("allowance_id")}
        )
    except ValidationError:
        raise HTTPException(
            422, "Expected 1–100 distinct canonical allowance UUIDs and user UUID"
        ) from None
    require_scope(request.query_params["tenant_id"], request.query_params["region"])
    return await read_usage(db, query.user_id, query.allowance_ids)


@router.get("/capability-manifest")
async def manifest(request: Request):
    require_portal_service(request, "manifest:read")
    if any(len(request.query_params.getlist(key)) != 1 for key in ("tenant_id", "region")):
        raise HTTPException(422, "Exactly one tenant_id and region are required")
    require_scope(request.query_params["tenant_id"], request.query_params["region"])
    return capability_manifest()


class AccessInvalidation(ContractModel):
    schema_version: Annotated[int, Field(strict=True, ge=1, le=1)]
    tenant_id: Annotated[str, Field(min_length=1, max_length=128)]
    region: Annotated[str, Field(min_length=1, max_length=64)]
    user_id: CanonicalUUID
    access_revision: Revision


@router.post("/access-invalidations", status_code=204)
async def invalidate(request: Request, db: AsyncSession = Depends(get_db)):
    require_portal_service(request, "access:invalidate")
    body = bytearray()
    try:
        async for chunk in request.stream():
            body.extend(chunk)
            if len(body) > 4096:
                raise ValueError("Invalidation exceeds limit")
        invalidation = AccessInvalidation.model_validate(decode_contract_json(body))
    except (ValidationError, ValueError, RecursionError):
        raise HTTPException(422, "Invalid access invalidation") from None
    require_scope(invalidation.tenant_id, invalidation.region)
    await PortalAccessService(db).invalidate(invalidation.user_id, invalidation.access_revision)
    return Response(status_code=204)

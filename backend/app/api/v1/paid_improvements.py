"""Owner-scoped paid execution and historical results independent of current grants."""

from fastapi import APIRouter, Depends, Path, Query, Response
from pydantic import AwareDatetime
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.schemas import ImproveRequest, PaidImproveRequest, PaidOperationResponse, RateLimitInfo
from app.dependencies import get_db
from app.goals import normalize_goal_selection
from app.services.paid_improvements import PaidImprovementService
from app.services.portal_auth import PortalIdentity, require_portal_identity

router = APIRouter()


@router.get("/paid-limits", response_model=RateLimitInfo)
async def limits(
    identity: PortalIdentity = Depends(require_portal_identity),
    db: AsyncSession = Depends(get_db),
):
    return await PaidImprovementService(db).balance(identity)


def present(operation):
    mode, goal = normalize_goal_selection(
        operation.request.get("audience_mode"), operation.request.get("goal")
    )
    return PaidOperationResponse(
        operation_id=operation.id,
        idempotency_key=operation.idempotency_key,
        allowance_id=operation.allowance_id,
        status=operation.status,
        created_at=operation.created_at,
        finished_at=operation.finished_at,
        expires_at=operation.expires_at,
        original_text=operation.request["text"],
        audience_mode=mode,
        goal=goal,
        result=operation.result,
    )


@router.post("/paid-improvements", response_model=PaidOperationResponse)
async def improve(
    req: PaidImproveRequest,
    response: Response,
    identity: PortalIdentity = Depends(require_portal_identity),
    db: AsyncSession = Depends(get_db),
):
    service = PaidImprovementService(db)
    operation, fresh = await service.start(
        identity, req.idempotency_key, ImproveRequest.model_validate(req.model_dump())
    )
    if fresh:
        operation = await service.execute(identity, operation)
    if operation.status == "pending":
        response.status_code = 202
        response.headers["Retry-After"] = "1"
    return present(operation)


@router.get("/paid-improvements", response_model=list[PaidOperationResponse])
async def history(
    limit: int = Query(50, ge=1, le=100),
    before: AwareDatetime | None = None,
    before_id: str | None = Query(None, max_length=36),
    identity: PortalIdentity = Depends(require_portal_identity),
    db: AsyncSession = Depends(get_db),
):
    return [
        present(op)
        for op in await PaidImprovementService(db).list(identity, limit, before, before_id)
    ]


@router.post("/paid-improvements/cancel", response_model=PaidOperationResponse)
async def cancel_by_key(
    req: PaidImproveRequest,
    identity: PortalIdentity = Depends(require_portal_identity),
    db: AsyncSession = Depends(get_db),
):
    return present(
        await PaidImprovementService(db).cancel_key(
            identity, req.idempotency_key, ImproveRequest.model_validate(req.model_dump())
        )
    )


@router.get("/paid-improvements/{operation_id}", response_model=PaidOperationResponse)
async def get_result(
    operation_id: str,
    identity: PortalIdentity = Depends(require_portal_identity),
    db: AsyncSession = Depends(get_db),
):
    return present(await PaidImprovementService(db).get(identity, operation_id))


@router.get("/paid-improvements/by-key/{idempotency_key}/status")
async def status_by_key(
    idempotency_key: str = Path(min_length=16, max_length=128, pattern=r"^[A-Za-z0-9_-]+$"),
    identity: PortalIdentity = Depends(require_portal_identity),
    db: AsyncSession = Depends(get_db),
) -> dict[str, str]:
    status = await PaidImprovementService(db).status_by_key(identity, idempotency_key)
    return {"idempotency_key": idempotency_key, "status": status}


@router.post("/paid-improvements/{operation_id}/cancel", response_model=PaidOperationResponse)
async def cancel(
    operation_id: str,
    identity: PortalIdentity = Depends(require_portal_identity),
    db: AsyncSession = Depends(get_db),
):
    return present(await PaidImprovementService(db).cancel(identity, operation_id))

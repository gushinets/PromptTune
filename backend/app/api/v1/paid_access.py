"""Observational purchased admission check; does not execute or consume quota."""

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.dependencies import get_db
from app.services.portal_access import PaidAuthority, PortalAccessService
from app.services.portal_auth import PortalIdentity, require_portal_identity

router = APIRouter()


@router.get("/paid-access", response_model=PaidAuthority)
async def paid_access(
    identity: PortalIdentity = Depends(require_portal_identity),
    db: AsyncSession = Depends(get_db),
):
    return await PortalAccessService(db).admit(identity, identity.policy_revision)

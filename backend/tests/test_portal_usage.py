"""Portal readback must never manufacture or mutate purchased usage."""

from datetime import timedelta
from uuid import uuid4

import pytest
from sqlalchemy import func, select, update

from app.config import settings
from app.db.models import PaidAllowance, PaidImprovement
from app.dependencies import get_db
from app.main import app
from tests.test_paid_improvements import paid_owner as _paid_owner
from tests.test_portal_access import ALLOWANCE, USER

paid_owner = _paid_owner

HEADERS = {"Authorization": "Bearer reverse-test-key"}
PATH = f"/internal/v1/usage/{USER}?tenant_id=anytoolai&region=ru"


@pytest.fixture
def usage_config(monkeypatch):
    monkeypatch.setattr(settings, "portal_backend_service_key", "reverse-test-key")
    monkeypatch.setattr(settings, "portal_backend_permissions", "usage:read")
    monkeypatch.setattr(settings, "portal_consumer_id", "prompt-optimizer")
    monkeypatch.setattr(settings, "portal_tenant_id", "anytoolai")
    monkeypatch.setattr(settings, "portal_region", "ru")


@pytest.fixture
def usage_db(quota_sessions):
    async def database():
        async with quota_sessions() as session:
            yield session

    app.dependency_overrides[get_db] = database


async def seed(sessions, **overrides):
    values = dict(
        id=str(uuid4()),
        consumer_id="prompt-optimizer",
        tenant_id="anytoolai",
        region="ru",
        user_id=USER,
        allowance_id=ALLOWANCE,
        product_id="prompt_optimizer",
        metric_key="prompt_optimizer.improvements",
        unit="improvement",
        quantity=10,
        consumed=3,
        reserved=2,
    )
    values.update(overrides)
    async with sessions() as db:
        db.add(PaidAllowance(**values))
        # Model the operations that own these live reservations, as admission
        # does in production. Readback derives active reserves from their leases.
        for _ in range(values["reserved"]):
            db.add(
                PaidImprovement(
                    id=str(uuid4()),
                    **{
                        key: values[key]
                        for key in ("consumer_id", "tenant_id", "region", "user_id", "allowance_id")
                    },
                    idempotency_key=str(uuid4()),
                    fingerprint="0" * 64,
                    bucket_id=values["id"],
                    request={},
                    status="pending",
                    expires_at=func.clock_timestamp() + timedelta(minutes=15),
                )
            )
        await db.commit()


async def test_usage_arithmetic_and_repeated_get_is_read_only(
    client,
    usage_config,
    usage_db,
    quota_sessions,
):
    await seed(quota_sessions)
    for _ in range(2):
        response = await client.get(PATH + f"&allowance_id={ALLOWANCE}", headers=HEADERS)
        assert response.status_code == 200
        assert response.headers["cache-control"] == "no-store"
        body = response.json()
        assert {k: body[k] for k in ("schema_version", "tenant_id", "region", "user_id")} == {
            "schema_version": 1,
            "tenant_id": "anytoolai",
            "region": "ru",
            "user_id": USER,
        }
        item = body["items"][0]
        assert {
            k: item[k]
            for k in ("quantity", "successful_used", "reserved", "remaining", "available")
        } == {
            "quantity": 10,
            "successful_used": 3,
            "reserved": 2,
            "remaining": 7,
            "available": 5,
        }
        assert item["status"] == "observed"
        assert item["read_at"].endswith(("Z", "+00:00"))
    async with quota_sessions() as db:
        bucket = (await db.execute(select(PaidAllowance))).scalar_one()
        assert (bucket.quantity, bucket.consumed, bucket.reserved) == (10, 3, 2)


@pytest.mark.parametrize("foreign", ["user_id", "consumer_id", "tenant_id", "region"])
async def test_foreign_and_unknown_allowances_are_indistinguishable(
    client,
    usage_config,
    usage_db,
    quota_sessions,
    foreign,
):
    await seed(quota_sessions, **{foreign: str(uuid4())})
    unknown = str(uuid4())
    response = await client.get(
        PATH + f"&allowance_id={unknown}&allowance_id={ALLOWANCE}",
        headers=HEADERS,
    )
    assert response.status_code == 200
    assert response.json()["items"] == [
        {"allowance_id": unknown, "status": "unobserved"},
        {"allowance_id": ALLOWANCE, "status": "unobserved"},
    ]


@pytest.mark.parametrize(
    "consumed,reserved,remaining,available", [(9, 1, 1, 0), (10, 0, 0, 0), (0, 0, 10, 10)]
)
async def test_temporary_last_reservation_is_distinct_from_exhaustion(
    client,
    usage_config,
    usage_db,
    quota_sessions,
    consumed,
    reserved,
    remaining,
    available,
):
    await seed(quota_sessions, consumed=consumed, reserved=reserved)
    response = await client.get(PATH + f"&allowance_id={ALLOWANCE}", headers=HEADERS)
    assert response.status_code == 200
    item = response.json()["items"][0]
    assert (item["successful_used"], item["reserved"], item["remaining"], item["available"]) == (
        consumed,
        reserved,
        remaining,
        available,
    )


@pytest.mark.parametrize(
    "suffix",
    [
        "",
        "&allowance_id=bad",
        f"&allowance_id={ALLOWANCE}&allowance_id={ALLOWANCE}",
        f"&allowance_id={ALLOWANCE}&region=ru",
        f"&allowance_id={ALLOWANCE}&tenant_id=anytoolai",
        "".join(f"&allowance_id={uuid4()}" for _ in range(101)),
    ],
)
async def test_usage_rejects_malformed_query_before_storage(client, usage_config, suffix):
    response = await client.get(PATH + suffix, headers=HEADERS)
    assert response.status_code == 422


@pytest.mark.parametrize(
    "headers,status",
    [
        ({}, 401),
        ({"Authorization": "Bearer foreign"}, 401),
        ({**HEADERS, "Origin": "https://portal.test"}, 403),
    ],
)
async def test_usage_service_boundary(client, usage_config, headers, status):
    response = await client.get(PATH + f"&allowance_id={ALLOWANCE}", headers=headers)
    assert response.status_code == status
    assert response.headers["cache-control"] == "no-store"


async def test_usage_requires_permission_and_matching_scope(client, usage_config, monkeypatch):
    response = await client.get(
        PATH.replace("region=ru", "region=foreign") + f"&allowance_id={ALLOWANCE}", headers=HEADERS
    )
    assert response.status_code == 403
    monkeypatch.setattr(settings, "portal_backend_permissions", "manifest:read")
    response = await client.get(PATH + f"&allowance_id={ALLOWANCE}", headers=HEADERS)
    assert response.status_code == 403


async def test_usage_storage_failure_is_not_zero(client, usage_config):
    from unittest.mock import AsyncMock

    from sqlalchemy.exc import OperationalError

    async def broken_db():
        session = AsyncMock()
        session.execute.side_effect = OperationalError("read", {}, Exception("offline"))
        yield session

    app.dependency_overrides[get_db] = broken_db
    response = await client.get(PATH + f"&allowance_id={ALLOWANCE}", headers=HEADERS)
    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "usage_unavailable"


async def test_real_reservation_release_changes_only_availability(
    client,
    usage_config,
    usage_db,
    quota_sessions,
    paid_owner,
    monkeypatch,
):
    from app.services import portal_access
    from app.services.paid_improvements import PaidImprovementService
    from tests.test_paid_improvements import result, start
    from tests.test_portal_access import snapshot

    async def fetch(identity):
        body = snapshot()
        body["allowances"][0]["quantity"] = 10
        return body

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    operations = []
    for _ in range(5):
        operation, _ = await start(quota_sessions, paid_owner, str(uuid4()))
        operations.append(operation)
    for operation in operations[:3]:
        async with quota_sessions() as db:
            await PaidImprovementService(db).finish(paid_owner, operation.id, result(operation.id))
    before = (await client.get(PATH + f"&allowance_id={ALLOWANCE}", headers=HEADERS)).json()[
        "items"
    ][0]
    assert (
        before["successful_used"],
        before["reserved"],
        before["remaining"],
        before["available"],
    ) == (3, 2, 7, 5)
    async with quota_sessions() as db:
        await PaidImprovementService(db).cancel(paid_owner, operations[-1].id)
    after = (await client.get(PATH + f"&allowance_id={ALLOWANCE}", headers=HEADERS)).json()[
        "items"
    ][0]
    assert (
        after["successful_used"],
        after["reserved"],
        after["remaining"],
        after["available"],
    ) == (3, 1, 7, 6)


async def test_quantity_reduction_conflicting_with_portal_contract_is_unavailable(
    client,
    usage_config,
    usage_db,
    quota_sessions,
):
    # V1 Portal rejects overdrawn observed rows. Do not invent a larger purchased
    # quantity or erase actual successes to make a shrunken package look valid.
    await seed(quota_sessions, quantity=1, consumed=2, reserved=0)
    response = await client.get(PATH + f"&allowance_id={ALLOWANCE}", headers=HEADERS)
    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "usage_unavailable"


async def test_expired_last_unit_is_available_before_recovery_without_mutating_ledger(
    client,
    usage_config,
    usage_db,
    quota_sessions,
    paid_owner,
):
    from app.services.paid_improvements import PaidImprovementService
    from tests.test_paid_improvements import result, start

    operation, _ = await start(quota_sessions, paid_owner, str(uuid4()))
    async with quota_sessions() as db:
        await db.execute(
            update(PaidImprovement)
            .where(PaidImprovement.id == operation.id)
            .values(
                expires_at=func.clock_timestamp() - timedelta(seconds=1),
            )
        )
        await db.commit()
    for _ in range(2):
        response = await client.get(PATH + f"&allowance_id={ALLOWANCE}", headers=HEADERS)
        assert response.status_code == 200
        item = response.json()["items"][0]
        assert (
            item["successful_used"],
            item["reserved"],
            item["remaining"],
            item["available"],
        ) == (0, 0, 1, 1)
    async with quota_sessions() as db:
        bucket = (await db.scalars(select(PaidAllowance))).one()
        retained = await db.get(PaidImprovement, operation.id)
        # Usage GET projects live capacity without running lazy recovery.
        assert (bucket.consumed, bucket.reserved, retained.status) == (0, 1, "pending")
        late = await PaidImprovementService(db).finish(
            paid_owner, operation.id, result(operation.id)
        )
        assert late.status == "expired" and late.result is None


async def test_usage_counts_only_live_pending_reservations_in_mixed_ledger(
    client,
    usage_config,
    usage_db,
    quota_sessions,
    paid_owner,
    monkeypatch,
):
    from app.services import portal_access
    from app.services.paid_improvements import PaidImprovementService
    from tests.test_paid_improvements import result, start
    from tests.test_portal_access import snapshot

    async def fetch(identity):
        body = snapshot()
        body["allowances"][0]["quantity"] = 10
        return body

    monkeypatch.setattr(portal_access, "fetch_snapshot", fetch)
    operations = []
    for _ in range(7):
        operation, _ = await start(quota_sessions, paid_owner, str(uuid4()))
        operations.append(operation)
    async with quota_sessions() as db:
        service = PaidImprovementService(db)
        for operation in operations[:3]:
            await service.finish(paid_owner, operation.id, result(operation.id))
        await service.fail(paid_owner, operations[3].id)
        await service.cancel(paid_owner, operations[4].id)
        await db.execute(
            update(PaidImprovement)
            .where(PaidImprovement.id == operations[5].id)
            .values(
                expires_at=func.clock_timestamp() - timedelta(seconds=1),
            )
        )
        await db.commit()
    response = await client.get(PATH + f"&allowance_id={ALLOWANCE}", headers=HEADERS)
    assert response.status_code == 200
    item = response.json()["items"][0]
    assert (item["successful_used"], item["reserved"], item["remaining"], item["available"]) == (
        3,
        1,
        7,
        6,
    )
    async with quota_sessions() as db:
        bucket = (await db.scalars(select(PaidAllowance))).one()
        expired = await db.get(PaidImprovement, operations[5].id)
        active = await db.get(PaidImprovement, operations[6].id)
        assert (bucket.consumed, bucket.reserved) == (3, 2)
        assert expired.status == active.status == "pending"

"""Prompt Optimizer's stable technical identity, independent of commercial quantity."""

import hashlib
import json
from datetime import UTC, datetime

from app.config import settings

PRODUCT_ID = "prompt_optimizer"
METRIC_KEY = "prompt_optimizer.improvements"
UNIT = "improvement"


def capability_manifest() -> dict:
    semantic = {
        "schema_version": 1,
        "tenant_id": settings.portal_tenant_id,
        "region": settings.portal_region,
        "products": [{"product_id": PRODUCT_ID, "enabled": True}],
        "usage_metrics": [
            {
                "metric_key": METRIC_KEY,
                "product_id": PRODUCT_ID,
                "unit": UNIT,
                "enabled": True,
            }
        ],
    }
    encoded = json.dumps(semantic, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return {
        **semantic,
        "manifest_version": "sha256:" + hashlib.sha256(encoded.encode()).hexdigest(),
        "generated_at": datetime.now(UTC).isoformat(),
    }

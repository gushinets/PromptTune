import { throwIfBackgroundFailed } from "./background-error";
import type { ImproveResponse } from "./types";

type RateLimitInfo = NonNullable<ImproveResponse["rate_limit"]>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function normalizeChanges(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;

  const normalized = value
    .filter((line): line is string => typeof line === "string")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, 5);

  return normalized.length > 0 ? normalized : undefined;
}

function toImproveResponse(value: Record<string, unknown>): ImproveResponse | null {
  if (typeof value.request_id !== "string" || typeof value.improved_text !== "string") {
    return null;
  }

  const response: ImproveResponse = {
    request_id: value.request_id,
    improved_text: value.improved_text,
  };

  if (typeof value.account_epoch === "string") response.account_epoch = value.account_epoch;
  if (
    isRecord(value.paid_receipt) &&
    typeof value.paid_receipt.journal_key === "string" &&
    typeof value.paid_receipt.idempotency_key === "string" &&
    value.paid_receipt.operation_id === value.request_id
  ) {
    response.paid_receipt = {
      journal_key: value.paid_receipt.journal_key,
      idempotency_key: value.paid_receipt.idempotency_key,
      operation_id: value.paid_receipt.operation_id,
    };
  }
  if ("rate_limit" in value && isRateLimitInfo(value.rate_limit)) {
    response.rate_limit = value.rate_limit;
  }

  if (
    typeof value.completed_at === "number" &&
    Number.isFinite(value.completed_at) &&
    value.completed_at >= 0
  ) {
    response.completed_at = value.completed_at;
  }
  const changes = normalizeChanges(value.changes);
  if (changes) {
    response.changes = changes;
  }
  if (typeof value.model === "string") {
    response.model = value.model;
  }
  if (typeof value.latency_ms === "number") {
    response.latency_ms = value.latency_ms;
  }

  return response;
}

function isRateLimitInfo(value: unknown): value is RateLimitInfo {
  return (
    isRecord(value) &&
    typeof value.per_minute_remaining === "number" &&
    typeof value.per_day_remaining === "number" &&
    typeof value.per_minute_total === "number" &&
    typeof value.per_day_total === "number"
  );
}

export function extractImproveResponse(value: unknown): ImproveResponse | null {
  if (isRecord(value)) {
    const direct = toImproveResponse(value);
    if (direct) {
      return direct;
    }
  }

  if (isRecord(value) && "payload" in value && isRecord(value.payload)) {
    return toImproveResponse(value.payload);
  }

  return null;
}

export function extractRateLimitResponse(value: unknown): RateLimitInfo | null {
  throwIfBackgroundFailed(value);
  if (isRateLimitInfo(value)) {
    return value;
  }

  if (isRecord(value) && "rate_limit" in value && isRateLimitInfo(value.rate_limit)) {
    return value.rate_limit;
  }

  if (isRecord(value) && "payload" in value && isRecord(value.payload)) {
    const payload = value.payload;
    if ("rate_limit" in payload && isRateLimitInfo(payload.rate_limit)) {
      return payload.rate_limit;
    }
  }

  return null;
}

export function describeUnexpectedBackgroundResponse(value: unknown): string {
  if (value === undefined) {
    return "Unexpected response from background: no response.";
  }

  if (value === null) {
    return "Unexpected response from background: null response.";
  }

  if (!isRecord(value)) {
    return `Unexpected response from background: ${String(value)}`;
  }

  const keys = Object.keys(value);
  if (keys.length === 0) {
    return "Unexpected response from background: empty object.";
  }

  return `Unexpected response from background: keys=${keys.join(", ")}`;
}

/** Zero availability can be temporary while another surface owns a reservation. */
export function isPeriodQuotaExhausted(info: RateLimitInfo): boolean {
  return (
    (info.remaining ?? info.per_day_remaining) <= 0 &&
    // Paid exhaustion describes committed usage, even if other work is reserved.
    ((info.quota_source === "paid" && info.exhausted === true) ||
      (info.exhausted !== false && (info.pending_improvements ?? 0) === 0))
  );
}

export function canOfferInstallationEmailBonus(info: RateLimitInfo): boolean {
  return info.quota_source !== "paid" && !info.bonus_claimed && isPeriodQuotaExhausted(info);
}

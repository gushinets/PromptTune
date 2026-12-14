import type { ImproveResponse, RateLimitInfo } from "./types";

/** A delivery receipt proves paid provenance even when bundled quota is absent or older. */
export function getResultQuotaSource(
  result: Pick<ImproveResponse, "paid_receipt" | "rate_limit"> | undefined,
): RateLimitInfo["quota_source"] {
  return result?.paid_receipt ? "paid" : result?.rate_limit?.quota_source;
}

export class ApiError extends Error {
  readonly status: number;
  readonly detail: string;

  constructor(
    status: number,
    detail: string,
    readonly quota_source?: "paid",
    readonly code?: string,
    // Executed request provenance for analytics; quota_source describes paid admission refusals.
    readonly request_quota_source?: "installation",
  ) {
    const safeDetail = detail.trim() || "Request failed";
    super(`API ${status}: ${safeDetail}`);
    this.name = "ApiError";
    this.status = status;
    this.detail = safeDetail;
  }
}

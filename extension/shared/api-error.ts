export class ApiError extends Error {
  readonly status: number;
  readonly detail: string;

  constructor(
    status: number,
    detail: string,
    readonly quota_source?: "paid",
    readonly code?: string,
  ) {
    const safeDetail = detail.trim() || "Request failed";
    super(`API ${status}: ${safeDetail}`);
    this.name = "ApiError";
    this.status = status;
    this.detail = safeDetail;
  }
}

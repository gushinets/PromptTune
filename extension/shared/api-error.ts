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

export class PortalSessionReplacedError extends Error {
  constructor() {
    super("Account session changed");
    this.name = "PortalSessionReplacedError";
  }
}

const packageRecheckFailures = new WeakSet<object>();

function canObservePackage(error: unknown): error is object {
  return (
    !!error &&
    typeof error === "object" &&
    !(error instanceof PortalSessionReplacedError) &&
    !("name" in error && error.name === "AbortError")
  );
}

/** Require fresh package proof without changing the failure's class or HTTP classification. */
export function markPackageRecheckRequired<T>(error: T): T {
  if (canObservePackage(error)) packageRecheckFailures.add(error);
  return error;
}

export function requiresPackageRecheck(error: unknown): boolean {
  return !!error && typeof error === "object" && packageRecheckFailures.has(error);
}

const verifiedPaidAbsenceFailures = new WeakSet<object>();

/** Retain the successful authority observation without reclassifying the installation failure. */
export function markVerifiedPaidAbsence<T>(error: T): T {
  if (canObservePackage(error)) verifiedPaidAbsenceFailures.add(error);
  return error;
}

export function hasVerifiedPaidAbsence(error: unknown): boolean {
  return !!error && typeof error === "object" && verifiedPaidAbsenceFailures.has(error);
}

/** A marked401 came from a request that carried account credentials. */
export function requiresAccountRecheck(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401 && requiresPackageRecheck(error);
}

export class ApiError extends Error {
  readonly status: number;
  readonly detail: string;

  constructor(
    status: number,
    detail: string,
    readonly quota_source?: "paid",
    readonly code?: string,
    // Executed request provenance. quota_source describes paid admission refusals.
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

export class PaidRecoveryError extends ApiError {
  constructor(code: "paid_recovery_missing" | "paid_recovery_window_unavailable") {
    super(
      409,
      code === "paid_recovery_missing"
        ? "The original paid operation is no longer available for recovery"
        : "Paid recovery requires a verified browser window",
      undefined,
      code,
    );
  }
}

const paidRecoveryKeys = new WeakMap<object, string>();

export function markPaidRecovery<T>(error: T, key: string | undefined): T {
  if (
    key &&
    error &&
    typeof error === "object" &&
    !("name" in error && error.name === "AbortError")
  )
    paidRecoveryKeys.set(error, key);
  return error;
}

export function getPaidRecoveryKey(error: unknown): string | undefined {
  return error && typeof error === "object" ? paidRecoveryKeys.get(error) : undefined;
}

const paidContextFailures = new WeakSet<object>();

export function markPaidContextRequired<T>(error: T): T {
  if (error && typeof error === "object" && !("name" in error && error.name === "AbortError"))
    paidContextFailures.add(error);
  return error;
}

export function requiresPaidContext(error: unknown): boolean {
  return !!error && typeof error === "object" && paidContextFailures.has(error);
}

const packageRecheckFailures = new WeakSet<object>();

function canObservePackage(error: unknown): error is object {
  return (
    !!error &&
    typeof error === "object" &&
    !(error instanceof PortalSessionReplacedError) &&
    !(error instanceof PaidRecoveryError) &&
    !("name" in error && error.name === "AbortError")
  );
}

const installationRequestFailures = new WeakSet<object>();

export function markInstallationRequest<T>(error: T): T {
  if (canObservePackage(error)) installationRequestFailures.add(error);
  return error;
}

export function getRequestQuotaSource(error: unknown): "installation" | undefined {
  if (error instanceof ApiError && error.request_quota_source) return error.request_quota_source;
  if (error && typeof error === "object" && installationRequestFailures.has(error))
    return "installation";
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

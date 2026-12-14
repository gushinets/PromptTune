import {
  ApiError,
  PortalSessionReplacedError,
  getPaidRecoveryKey,
  markPaidRecovery,
  markPaidContextRequired,
  requiresPaidContext,
  requiresPackageRecheck,
  markPackageRecheckRequired,
  hasVerifiedPaidAbsence,
  markVerifiedPaidAbsence,
  getRequestQuotaSource,
  markInstallationRequest,
} from "./api-error";

type FailureMetadata = {
  package_recheck_required?: true;
  verified_paid_absence?: true;
  request_quota_source?: "installation";
};

export type BackgroundErrorResponse = {
  account_epoch?: string;
  paid_context_ineligible?: boolean;
  paid_recovery_key?: string;
  paid_context_required?: true;
  type: "IMPROVE_ERROR" | "LIMITS_ERROR";
  error:
    | (FailureMetadata & {
        kind: "api";
        status: number;
        detail: string;
        quota_source?: "paid";
        code?: string;
      })
    | { kind: "aborted" }
    | { kind: "session-replaced" }
    | (FailureMetadata & {
        kind: "error";
        name: string;
        message: string;
      });
};

/** Return plain data: runtime messaging does not preserve custom Error fields. */
export function serializeBackgroundError(
  error: unknown,
  type: BackgroundErrorResponse["type"] = "IMPROVE_ERROR",
): BackgroundErrorResponse {
  const key = getPaidRecoveryKey(error);
  const recovery = {
    ...(key ? { paid_recovery_key: key } : {}),
    ...(requiresPaidContext(error) ? { paid_context_required: true as const } : {}),
  };
  if (error instanceof PortalSessionReplacedError)
    return { type, ...recovery, error: { kind: "session-replaced" } };
  const quotaSource = getRequestQuotaSource(error);
  const metadata: FailureMetadata = {
    ...(requiresPackageRecheck(error) ? { package_recheck_required: true } : {}),
    ...(hasVerifiedPaidAbsence(error) ? { verified_paid_absence: true } : {}),
    ...(quotaSource ? { request_quota_source: quotaSource } : {}),
  };
  if (error instanceof ApiError) {
    return {
      type,
      ...recovery,
      error: {
        kind: "api",
        ...metadata,
        status: error.status,
        detail: error.detail,
        ...(error.quota_source ? { quota_source: error.quota_source } : {}),
        ...(error.code ? { code: error.code } : {}),
      },
    };
  }
  if (error && typeof error === "object" && "name" in error && error.name === "AbortError") {
    return { type, error: { kind: "aborted" } };
  }
  return {
    type,
    ...recovery,
    error: {
      kind: "error",
      ...metadata,
      name: error instanceof Error ? error.name : "Error",
      message: error instanceof Error ? error.message : String(error),
    },
  };
}

export function throwIfBackgroundFailed(response: unknown): void {
  if (
    !response ||
    typeof response !== "object" ||
    !("type" in response) ||
    (response.type !== "IMPROVE_ERROR" && response.type !== "LIMITS_ERROR")
  )
    return;
  const { error, paid_recovery_key, paid_context_required } = response as BackgroundErrorResponse;
  const key = typeof paid_recovery_key === "string" ? paid_recovery_key : undefined;
  const restorePaidRetry = <T>(restored: T): T => {
    if (paid_context_required === true) markPaidContextRequired(restored);
    return markPaidRecovery(restored, key);
  };
  if (error.kind === "aborted") throw new DOMException("Aborted", "AbortError");
  if (error.kind === "session-replaced") throw restorePaidRetry(new PortalSessionReplacedError());
  const restored =
    error.kind === "api"
      ? new ApiError(
          error.status,
          error.detail,
          error.quota_source,
          error.code,
          error.request_quota_source,
        )
      : new Error(error.message);
  if (error.kind === "error") {
    restored.name = error.name;
    if (error.request_quota_source === "installation") markInstallationRequest(restored);
  }
  restorePaidRetry(restored);
  if (error.verified_paid_absence === true) markVerifiedPaidAbsence(restored);
  throw error.package_recheck_required === true ? markPackageRecheckRequired(restored) : restored;
}

export function backgroundAccountEpoch(response: unknown): string | undefined {
  if (!response || typeof response !== "object" || !("account_epoch" in response)) return;
  return typeof response.account_epoch === "string" ? response.account_epoch : undefined;
}

export function backgroundPaidContextIneligible(response: unknown): boolean | undefined {
  if (
    response &&
    typeof response === "object" &&
    "type" in response &&
    (response.type === "IMPROVE_ERROR" ||
      response.type === "LIMITS_ERROR" ||
      response.type === "IMPROVE_RESULT") &&
    "paid_context_ineligible" in response &&
    typeof response.paid_context_ineligible === "boolean"
  )
    return response.paid_context_ineligible;
}

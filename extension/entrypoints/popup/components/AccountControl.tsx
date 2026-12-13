import browser from "webextension-polyfill";
import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { useT } from "@shared/i18n";
import { BACKEND_MODE } from "@shared/constants";
import { sendViewMessage } from "@shared/paid-context";
import type { PaidOperation, RateLimitInfo } from "@shared/types";
import { PaidHistory } from "./PaidHistory";

interface Status {
  enabled: boolean | null;
  signedIn: boolean;
  sessionUnavailable?: boolean;
  pending: boolean;
  userId?: string;
  purchaseUrl?: string;
  purchaseContextUnavailable?: true;
  paid_context_ineligible?: boolean;
}

function getCheckoutUrl(status: Status | null): string | undefined {
  if (
    status?.enabled !== true ||
    status.pending ||
    status.sessionUnavailable ||
    status.purchaseContextUnavailable ||
    (status.userId && !status.signedIn)
  )
    return undefined;
  return status.purchaseUrl;
}

export interface AccountControlHandle {
  cancelPendingPurchase: () => void;
  refreshStatus: () => void;
  recheckSession: () => void;
}

export function AccountControl({
  ref,
  disabled = false,
  epoch,
  onOpenPaid,
  onOpenPaidIntent,
  sessionRecheckPending = false,
  quota,
  paidContextIneligible = quota?.paid_context_ineligible,
  verifiedPackageAbsence = false,
  quotaUnavailable = false,
  quotaLookupPending = false,
  onRetryQuota,
  beginWindowCheck,
  onStatusUnavailable,
  onStatusAvailable,
}: {
  ref?: Ref<AccountControlHandle>;
  quota?: RateLimitInfo | null;
  paidContextIneligible?: boolean | null;
  verifiedPackageAbsence?: boolean;
  quotaUnavailable?: boolean;
  quotaLookupPending?: boolean;
  onRetryQuota?: () => void;
  beginWindowCheck?: () => (ineligible: boolean) => boolean;
  onStatusUnavailable?: (knownAccount: boolean) => void;
  onStatusAvailable?: (purchaseContextRecovered: boolean, signedIn: boolean) => void;
  disabled?: boolean;
  epoch?: string;
  onOpenPaid?: (operation: PaidOperation) => void;
  onOpenPaidIntent?: () => () => boolean;
  sessionRecheckPending?: boolean;
}) {
  const t = useT();
  const [status, setStatus] = useState<Status | null>(null);
  const [purchaseFailed, setPurchaseFailed] = useState(false);
  const [openingPurchase, setOpeningPurchase] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<"AUTH_LOGIN" | "AUTH_LOGOUT" | null>(null);
  const statusRequest = useRef(0);
  const epochRef = useRef(epoch);
  epochRef.current = epoch;
  const contextObservation = useRef({ epoch, ineligible: paidContextIneligible });
  const purchaseContextNeedsRecovery = useRef(false);
  const knownAccount = useRef(false);
  const beginWindowCheckRef = useRef(beginWindowCheck);
  beginWindowCheckRef.current = beginWindowCheck;
  const onStatusUnavailableRef = useRef(onStatusUnavailable);
  onStatusUnavailableRef.current = onStatusUnavailable;
  const onStatusAvailableRef = useRef(onStatusAvailable);
  onStatusAvailableRef.current = onStatusAvailable;
  const mounted = useRef(false);
  const purchaseIntent = useRef<{ opening: boolean; userId?: string } | null>(null);
  const [purchaseValidation, setPurchaseValidation] = useState<{
    request: number;
    intent: NonNullable<typeof purchaseIntent.current>;
    url: string;
  } | null>(null);
  const clearPurchase = useCallback(() => {
    purchaseIntent.current = null;
    setOpeningPurchase(false);
  }, []);
  const cancelPendingPurchase = useCallback(() => {
    if (purchaseIntent.current?.opening === false) clearPurchase();
  }, [clearPurchase]);
  const invalidateStatus = useCallback(() => {
    ++statusRequest.current;
    purchaseContextNeedsRecovery.current = false;
    clearPurchase();
  }, [clearPurchase]);
  const refresh = useCallback(async () => {
    const request = ++statusRequest.current;
    const expectedEpoch = epochRef.current;
    const isCurrent = () =>
      mounted.current && request === statusRequest.current && expectedEpoch === epochRef.current;
    try {
      let observeWindow: ReturnType<NonNullable<typeof beginWindowCheck>> | undefined;
      const value = (await sendViewMessage(
        {
          type: "AUTH_STATUS",
          ...(expectedEpoch === undefined ? {} : { account_epoch: expectedEpoch }),
        },
        () => {
          observeWindow = beginWindowCheckRef.current?.();
          return true;
        },
      )) as (Partial<Status> & { ok?: boolean }) | undefined;
      if (
        !value ||
        value.ok === false ||
        (typeof value.enabled !== "boolean" && value.enabled !== null) ||
        typeof value.signedIn !== "boolean" ||
        typeof value.pending !== "boolean" ||
        (value.userId !== undefined && typeof value.userId !== "string") ||
        (value.purchaseUrl !== undefined && typeof value.purchaseUrl !== "string") ||
        (value.purchaseContextUnavailable !== undefined &&
          value.purchaseContextUnavailable !== true) ||
        (value.paid_context_ineligible !== undefined &&
          typeof value.paid_context_ineligible !== "boolean") ||
        (value.sessionUnavailable !== undefined && typeof value.sessionUnavailable !== "boolean")
      ) {
        throw new Error("Account status unavailable");
      }
      if (isCurrent()) {
        const next = value as Status;
        const checkoutUrl = getCheckoutUrl(next);
        const ineligible = next.purchaseContextUnavailable ? true : next.paid_context_ineligible;
        const windowRecovered = ineligible !== undefined && observeWindow?.(ineligible) === true;
        setStatus(next);
        knownAccount.current = next.signedIn || !!next.userId;
        if (next.purchaseContextUnavailable || windowRecovered)
          purchaseContextNeedsRecovery.current = true;
        // A retained identity without a live session is not fresh paid authority.
        // Pending account publication and disabled auth do not prove session loss.
        if (
          next.enabled === null ||
          next.sessionUnavailable === true ||
          (next.enabled === true && !next.pending && !next.signedIn && !!next.userId)
        )
          onStatusUnavailableRef.current?.(knownAccount.current);
        else if (!next.pending) {
          const purchaseContextRecovered =
            purchaseContextNeedsRecovery.current && (ineligible === false || !!checkoutUrl);
          if (purchaseContextRecovered) purchaseContextNeedsRecovery.current = false;
          onStatusAvailableRef.current?.(purchaseContextRecovered, next.signedIn);
        }
        const intent = purchaseIntent.current;
        if (intent && !intent.opening) {
          if (checkoutUrl && next.userId === intent.userId)
            setPurchaseValidation({ request, intent, url: checkoutUrl });
          // A later recovery refresh must not complete an already rejected click.
          else clearPurchase();
        }
      }
    } catch (error) {
      if (isCurrent()) {
        onStatusUnavailableRef.current?.(knownAccount.current);
        setStatus((current) => ({
          ...(current ?? { signedIn: false, pending: false }),
          enabled: null,
          purchaseUrl: undefined,
          purchaseContextUnavailable: undefined,
        }));
        const intent = purchaseIntent.current;
        if (intent && !intent.opening) {
          clearPurchase();
          setPurchaseFailed(true);
        }
      }
      throw error;
    }
  }, [clearPurchase]);
  const refreshStatus = useCallback(() => {
    if (mounted.current) void refresh().catch(() => undefined);
  }, [refresh]);
  const recheckSession = useCallback(() => {
    // Fence older status replies and purchase validation before React commits.
    invalidateStatus();
    onStatusUnavailableRef.current?.(true);
    if (!mounted.current) return;
    setStatus((current) => current && { ...current, signedIn: false, sessionUnavailable: true });
    refreshStatus();
  }, [invalidateStatus, refreshStatus]);
  useImperativeHandle(ref, () => ({ cancelPendingPurchase, refreshStatus, recheckSession }), [
    cancelPendingPurchase,
    refreshStatus,
    recheckSession,
  ]);
  useEffect(() => {
    if (BACKEND_MODE !== "fastapi" || import.meta.env.FIREFOX) return;
    mounted.current = true;
    const refreshQuietly = () => {
      void refresh().catch(() => undefined);
    };
    refreshQuietly();
    window.addEventListener("focus", refreshQuietly);
    return () => {
      mounted.current = false;
      invalidateStatus();
      window.removeEventListener("focus", refreshQuietly);
    };
  }, [refresh, invalidateStatus, epoch]);
  useEffect(() => {
    const previous = contextObservation.current;
    const ineligible = paidContextIneligible;
    if (previous.epoch !== epoch) {
      contextObservation.current = { epoch, ineligible };
      return;
    }
    // Only accepted, explicit context observations trigger recovery. Missing
    // quota during a lookup does not prove eligibility or consume the transition.
    if (typeof ineligible !== "boolean") return;
    contextObservation.current = { epoch, ineligible };
    if (
      previous.ineligible === true &&
      !ineligible &&
      !status?.purchaseUrl &&
      BACKEND_MODE === "fastapi" &&
      !import.meta.env.FIREFOX
    )
      void refresh().catch(() => undefined);
  }, [paidContextIneligible, epoch, refresh, status?.purchaseUrl]);
  useEffect(() => {
    if (!status?.pending) return;
    let canceled = false;
    let timer: number;
    const poll = async () => {
      await refresh().catch(() => undefined);
      if (!canceled) timer = window.setTimeout(() => void poll(), 1500);
    };
    timer = window.setTimeout(() => void poll(), 1500);
    return () => {
      canceled = true;
      window.clearTimeout(timer);
    };
  }, [status?.pending, refresh]);
  const unavailable = status?.enabled === null || status?.sessionUnavailable === true;
  const purchaseContextUnavailable = status?.purchaseContextUnavailable === true;
  const retryStatus = !status?.pending && (unavailable || purchaseContextUnavailable);
  useEffect(() => {
    if (!retryStatus) return;
    let canceled = false;
    let retries = 0;
    let timer: number;
    const retry = async () => {
      await refresh().catch(() => undefined);
      if (!canceled && ++retries < 3) timer = window.setTimeout(() => void retry(), 1500);
    };
    timer = window.setTimeout(() => void retry(), 1500);
    return () => {
      canceled = true;
      window.clearTimeout(timer);
    };
  }, [epoch, retryStatus, refresh]);
  const visible = status !== null && (status.enabled !== false || !!status.userId);
  const perform = async (type: "AUTH_LOGIN" | "AUTH_LOGOUT") => {
    invalidateStatus();
    setBusy(true);
    setFailed(null);
    try {
      const result = (await browser.runtime.sendMessage({ type })) as { ok?: boolean } | undefined;
      if (!mounted.current) return;
      if (!result?.ok) setFailed(type);
      await refresh().catch(() => undefined);
    } catch {
      if (mounted.current) setFailed(type);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const retry = () => {
    if (!quotaLookupPending) onRetryQuota?.();
    void refresh().catch(() => undefined);
  };
  const contextIneligible = paidContextIneligible === true;
  const packageCheckDisabled = !verifiedPackageAbsence && quota?.paid_access_status === "disabled";
  const purchaseBlocked = contextIneligible || quotaUnavailable || packageCheckDisabled;
  const checkoutUrl = getCheckoutUrl(status);
  const canRetryContext = contextIneligible && !!checkoutUrl && !!onRetryQuota;
  const packageUnavailable =
    quotaLookupPending ||
    quotaUnavailable ||
    (!verifiedPackageAbsence &&
      quota?.quota_source !== "paid" &&
      quota?.paid_capability_absent !== true);
  const canPurchase =
    !!checkoutUrl &&
    !purchaseBlocked &&
    !disabled &&
    !busy &&
    (!status?.signedIn || !packageUnavailable);
  const purchase = () => {
    if (!canPurchase || purchaseIntent.current) return;
    purchaseIntent.current = { opening: false, userId: status?.userId };
    setOpeningPurchase(true);
    setPurchaseFailed(false);
    // Focus/poll refreshes may supersede this request. Only the latest reply
    // publishes validation, which is consumed after the editor commits quota.
    void refresh().catch(() => undefined);
  };
  useEffect(() => {
    if (purchaseBlocked) {
      cancelPendingPurchase();
      return;
    }
    if (
      !purchaseValidation ||
      !mounted.current ||
      purchaseValidation.request !== statusRequest.current ||
      purchaseValidation.intent !== purchaseIntent.current ||
      purchaseValidation.intent.opening
    )
      return;
    const { intent, url } = purchaseValidation;
    // Authorization must use this commit's account and editor eligibility.
    // A runtime reply can arrive before a queued parent quota update renders.
    if (!canPurchase) {
      clearPurchase();
      return;
    }
    intent.opening = true;
    void browser.tabs
      .create({ url })
      .catch(() => {
        if (mounted.current && purchaseIntent.current === intent) setPurchaseFailed(true);
      })
      .finally(() => {
        if (mounted.current && purchaseIntent.current === intent) clearPurchase();
      });
  }, [purchaseBlocked, purchaseValidation, canPurchase, cancelPendingPurchase, clearPurchase]);
  const showPackage = (status?.signedIn || (visible && contextIneligible)) && !unavailable && !busy;
  return (
    <div className={visible ? "account-control" : undefined}>
      <div className={visible ? "account-control-row" : undefined}>
        <span role="status" aria-live="polite" aria-atomic="true">
          {!visible
            ? ""
            : unavailable
              ? t.accountUnavailable
              : status?.signedIn
                ? t.accountSignedIn
                : status?.userId
                  ? t.accountReauthRequired
                  : t.accountGuest}
        </span>
        {status && visible && (
          <div>
            {unavailable && (
              <button type="button" disabled={disabled || busy} onClick={retry}>
                {t.accountRetry}
              </button>
            )}
            <button
              type="button"
              disabled={disabled || busy || status.pending || !status.enabled || unavailable}
              onClick={() => void perform("AUTH_LOGIN")}
            >
              {busy || status.pending
                ? t.accountPending
                : status?.userId
                  ? t.accountSignInAgain
                  : t.accountSignIn}
            </button>
            {status.userId && (
              <button
                type="button"
                disabled={disabled || busy}
                onClick={() => void perform("AUTH_LOGOUT")}
              >
                {t.accountSignOut}
              </button>
            )}
          </div>
        )}
      </div>
      {visible && status?.userId && (
        <p className="account-identity">{t.accountIdentity(status.userId)}</p>
      )}
      <div role="status" aria-live="polite" aria-atomic="true" className="package-status">
        {showPackage &&
          (contextIneligible ? (
            purchaseContextUnavailable ? null : (
              t.packageContextIneligible
            )
          ) : quotaLookupPending ? (
            t.packageChecking
          ) : quotaUnavailable ? (
            t.packageUnavailable
          ) : packageCheckDisabled ? (
            t.packageNotChecked
          ) : packageUnavailable ? (
            t.packageUnavailable
          ) : verifiedPackageAbsence || quota?.quota_source !== "paid" ? (
            t.packageNoPackage
          ) : (
            <>
              <p>
                {t.packageBalance(
                  quota.remaining ?? quota.per_day_remaining,
                  quota.total ?? quota.per_day_total,
                )}
              </p>
              {!!quota.pending_improvements && (
                <p>{t.packageReserved(quota.pending_improvements)}</p>
              )}
              {(quota.remaining ?? quota.per_day_remaining) === 0 && (
                <p>{quota.exhausted === true ? t.paidQuotaExhausted : t.quotaPending}</p>
              )}
            </>
          ))}
      </div>
      {showPackage && !contextIneligible && onRetryQuota && (
        <button type="button" disabled={disabled || busy || quotaLookupPending} onClick={retry}>
          {quotaLookupPending
            ? t.packageChecking
            : quotaUnavailable || packageUnavailable || packageCheckDisabled
              ? t.accountRetry
              : t.accountRefresh}
        </button>
      )}
      {visible && status?.purchaseUrl && (
        <button
          type="button"
          disabled={!canPurchase || openingPurchase}
          onClick={() => void purchase()}
        >
          {t.packageBuy}
        </button>
      )}
      {visible &&
        (purchaseContextUnavailable || canRetryContext) &&
        !unavailable &&
        !status?.pending && (
          <>
            {purchaseContextUnavailable && (
              <p role="status">{t.packagePurchaseContextUnavailable}</p>
            )}
            <button
              type="button"
              disabled={disabled || busy || (canRetryContext && quotaLookupPending)}
              onClick={canRetryContext ? retry : () => void refresh().catch(() => undefined)}
            >
              {t.packagePurchaseRetry}
            </button>
          </>
        )}
      {visible && !status?.userId && status?.purchaseUrl && <p>{t.packageGuestBonus}</p>}
      {purchaseFailed && <p role="status">{t.packagePurchaseError}</p>}
      {status && visible && failed && (
        <p role="status">
          {failed === "AUTH_LOGOUT" ? t.accountLogoutError : t.accountError}
          {failed === "AUTH_LOGIN" && !status.userId && status.enabled !== null
            ? ` ${t.accountGuestContinue}`
            : ""}
        </p>
      )}
      {status?.signedIn &&
        !unavailable &&
        !sessionRecheckPending &&
        epoch !== undefined &&
        onOpenPaid && (
          <PaidHistory
            key={`${epoch}:${status.userId}`}
            epoch={epoch}
            disabled={disabled || busy || status.pending}
            onOpen={onOpenPaid}
            onOpenIntent={onOpenPaidIntent}
            onSessionRejected={recheckSession}
          />
        )}
    </div>
  );
}

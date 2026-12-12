import browser from "webextension-polyfill";
import { useCallback, useEffect, useRef, useState } from "react";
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
}

export function AccountControl({
  disabled = false,
  epoch,
  onOpenPaid,
  onOpenPaidIntent,
  quota,
  quotaUnavailable = false,
  quotaLookupPending = false,
  onRetryQuota,
  onStatusUnavailable,
  onStatusAvailable,
  statusRefreshRequest = 0,
}: {
  quota?: RateLimitInfo | null;
  quotaUnavailable?: boolean;
  quotaLookupPending?: boolean;
  onRetryQuota?: () => void;
  onStatusUnavailable?: () => void;
  onStatusAvailable?: () => void;
  statusRefreshRequest?: number;
  disabled?: boolean;
  epoch?: string;
  onOpenPaid?: (operation: PaidOperation) => void;
  onOpenPaidIntent?: () => () => boolean;
}) {
  const t = useT();
  const [status, setStatus] = useState<Status | null>(null);
  const [purchaseFailed, setPurchaseFailed] = useState(false);
  const [openingPurchase, setOpeningPurchase] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<"AUTH_LOGIN" | "AUTH_LOGOUT" | null>(null);
  const statusRequest = useRef(0);
  const contextObservation = useRef({ epoch, ineligible: quota?.paid_context_ineligible });
  const onStatusUnavailableRef = useRef(onStatusUnavailable);
  onStatusUnavailableRef.current = onStatusUnavailable;
  const onStatusAvailableRef = useRef(onStatusAvailable);
  onStatusAvailableRef.current = onStatusAvailable;
  const mounted = useRef(false);
  const purchaseIntent = useRef<{ opening: boolean } | null>(null);
  const [purchaseValidation, setPurchaseValidation] = useState<{
    request: number;
    intent: NonNullable<typeof purchaseIntent.current>;
    status?: Status;
    failed?: boolean;
  } | null>(null);
  const invalidateStatus = useCallback(() => {
    ++statusRequest.current;
    purchaseIntent.current = null;
    setOpeningPurchase(false);
  }, []);
  const refresh = useCallback(async () => {
    const request = ++statusRequest.current;
    try {
      const value = (await sendViewMessage({ type: "AUTH_STATUS" })) as
        | (Partial<Status> & { ok?: boolean })
        | undefined;
      if (
        !value ||
        value.ok === false ||
        (typeof value.enabled !== "boolean" && value.enabled !== null) ||
        typeof value.signedIn !== "boolean" ||
        typeof value.pending !== "boolean" ||
        (value.userId !== undefined && typeof value.userId !== "string") ||
        (value.purchaseUrl !== undefined && typeof value.purchaseUrl !== "string") ||
        (value.sessionUnavailable !== undefined && typeof value.sessionUnavailable !== "boolean")
      ) {
        throw new Error("Account status unavailable");
      }
      if (mounted.current && request === statusRequest.current) {
        setStatus(value as Status);
        // A retained identity without a live session is not fresh paid authority.
        // Pending account publication and disabled auth do not prove session loss.
        if (
          value.enabled === null ||
          value.sessionUnavailable === true ||
          (value.enabled === true && !value.pending && !value.signedIn && !!value.userId)
        )
          onStatusUnavailableRef.current?.();
        else if (!value.pending) onStatusAvailableRef.current?.();
        const intent = purchaseIntent.current;
        if (intent && !intent.opening)
          setPurchaseValidation({ request, intent, status: value as Status });
        return value as Status;
      }
      return null;
    } catch (error) {
      if (mounted.current && request === statusRequest.current) {
        onStatusUnavailableRef.current?.();
        setStatus((current) => ({
          ...(current ?? { signedIn: false, pending: false }),
          enabled: null,
          purchaseUrl: undefined,
        }));
        const intent = purchaseIntent.current;
        if (intent && !intent.opening) setPurchaseValidation({ request, intent, failed: true });
      }
      throw error;
    }
  }, []);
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
    if (!statusRefreshRequest || BACKEND_MODE !== "fastapi" || import.meta.env.FIREFOX) return;
    void refresh().catch(() => undefined);
  }, [statusRefreshRequest, refresh]);
  useEffect(() => {
    const previous = contextObservation.current;
    const ineligible = quota?.paid_context_ineligible;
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
      BACKEND_MODE === "fastapi" &&
      !import.meta.env.FIREFOX
    )
      void refresh().catch(() => undefined);
  }, [quota?.paid_context_ineligible, epoch, refresh]);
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
  useEffect(() => {
    if (!unavailable) return;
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
  }, [unavailable, refresh]);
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
  const contextIneligible = quota?.paid_context_ineligible === true;
  const packageUnavailable =
    quotaLookupPending ||
    quotaUnavailable ||
    !quota ||
    (quota.quota_source !== "paid" && quota.paid_capability_absent !== true);
  const canPurchase =
    status?.enabled === true &&
    !contextIneligible &&
    !disabled &&
    !busy &&
    !status.pending &&
    !unavailable &&
    !quotaUnavailable &&
    (!status.signedIn || !packageUnavailable) &&
    quota?.paid_access_status !== "disabled" &&
    (!status.userId || status.signedIn);
  const purchase = () => {
    if (!canPurchase || purchaseIntent.current) return;
    purchaseIntent.current = { opening: false };
    setOpeningPurchase(true);
    setPurchaseFailed(false);
    // Focus/poll refreshes may supersede this request. Only the latest reply
    // publishes validation, which is consumed after the editor commits quota.
    void refresh().catch(() => undefined);
  };
  useEffect(() => {
    if (
      !purchaseValidation ||
      !mounted.current ||
      purchaseValidation.request !== statusRequest.current ||
      purchaseValidation.intent !== purchaseIntent.current ||
      purchaseValidation.intent.opening
    )
      return;
    const { intent, status: fresh, failed } = purchaseValidation;
    // Authorization must use this commit's account and editor eligibility.
    // A runtime reply can arrive before a queued parent quota update renders.
    if (failed || !canPurchase || !fresh?.purchaseUrl) {
      purchaseIntent.current = null;
      setOpeningPurchase(false);
      if (failed) setPurchaseFailed(true);
      return;
    }
    intent.opening = true;
    void browser.tabs
      .create({ url: fresh.purchaseUrl })
      .catch(() => {
        if (mounted.current && purchaseIntent.current === intent) setPurchaseFailed(true);
      })
      .finally(() => {
        if (mounted.current && purchaseIntent.current === intent) {
          purchaseIntent.current = null;
          setOpeningPurchase(false);
        }
      });
  }, [purchaseValidation, canPurchase]);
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
            t.packageContextIneligible
          ) : quotaLookupPending ? (
            t.packageChecking
          ) : quotaUnavailable ? (
            t.packageUnavailable
          ) : quota?.paid_access_status === "disabled" ? (
            t.packageNotChecked
          ) : packageUnavailable ? (
            t.packageUnavailable
          ) : quota?.quota_source !== "paid" ? (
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
            : quotaUnavailable || packageUnavailable || quota?.paid_access_status === "disabled"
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
      {status?.signedIn && epoch !== undefined && onOpenPaid && (
        <PaidHistory
          key={`${epoch}:${status.userId}`}
          epoch={epoch}
          disabled={disabled || busy || status.pending}
          onOpen={onOpenPaid}
          onOpenIntent={onOpenPaidIntent}
        />
      )}
    </div>
  );
}

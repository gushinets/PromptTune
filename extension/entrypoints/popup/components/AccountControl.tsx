import browser from "webextension-polyfill";
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@shared/i18n";
import { BACKEND_MODE } from "@shared/constants";
import type { PaidOperation } from "@shared/types";
import { PaidHistory } from "./PaidHistory";

interface Status {
  enabled: boolean | null;
  signedIn: boolean;
  sessionUnavailable?: boolean;
  pending: boolean;
  userId?: string;
}

export function AccountControl({
  disabled = false,
  epoch,
  onOpenPaid,
  onOpenPaidIntent,
}: {
  disabled?: boolean;
  epoch?: string;
  onOpenPaid?: (operation: PaidOperation) => void;
  onOpenPaidIntent?: () => () => boolean;
}) {
  const t = useT();
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<"AUTH_LOGIN" | "AUTH_LOGOUT" | null>(null);
  const statusRequest = useRef(0);
  const mounted = useRef(false);
  const invalidateStatus = useCallback(() => {
    ++statusRequest.current;
  }, []);
  const refresh = useCallback(async () => {
    const request = ++statusRequest.current;
    try {
      const value = (await browser.runtime.sendMessage({ type: "AUTH_STATUS" })) as
        | (Partial<Status> & { ok?: boolean })
        | undefined;
      if (
        !value ||
        value.ok === false ||
        (typeof value.enabled !== "boolean" && value.enabled !== null) ||
        typeof value.signedIn !== "boolean" ||
        typeof value.pending !== "boolean" ||
        (value.userId !== undefined && typeof value.userId !== "string") ||
        (value.sessionUnavailable !== undefined && typeof value.sessionUnavailable !== "boolean")
      ) {
        throw new Error("Account status unavailable");
      }
      if (mounted.current && request === statusRequest.current) {
        setStatus(value as Status);
      }
    } catch (error) {
      if (mounted.current && request === statusRequest.current)
        setStatus((current) => ({
          ...(current ?? { signedIn: false, pending: false }),
          enabled: null,
        }));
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
  }, [refresh, invalidateStatus]);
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
              <button
                type="button"
                disabled={disabled || busy}
                onClick={() => void refresh().catch(() => undefined)}
              >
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

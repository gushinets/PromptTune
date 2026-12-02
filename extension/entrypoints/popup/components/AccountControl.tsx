import browser from "webextension-polyfill";
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@shared/i18n";
import { BACKEND_MODE } from "@shared/constants";

interface Status {
  enabled: boolean;
  signedIn: boolean;
  pending: boolean;
  userId?: string;
}

export function AccountControl({ disabled = false }: { disabled?: boolean }) {
  const t = useT();
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const statusRequest = useRef(0);
  const mounted = useRef(false);
  const invalidateStatus = useCallback(() => {
    ++statusRequest.current;
  }, []);
  const refresh = useCallback(async () => {
    const request = ++statusRequest.current;
    const value = (await browser.runtime.sendMessage({ type: "AUTH_STATUS" })) as
      | Status
      | undefined;
    if (
      mounted.current &&
      request === statusRequest.current &&
      value &&
      typeof value.enabled === "boolean"
    ) {
      setStatus(value);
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
  if (!status || (!status.enabled && !status.userId)) return null;
  const perform = async (type: "AUTH_LOGIN" | "AUTH_LOGOUT") => {
    invalidateStatus();
    setBusy(true);
    setFailed(false);
    try {
      const result = (await browser.runtime.sendMessage({ type })) as { ok?: boolean } | undefined;
      if (!mounted.current) return;
      if (!result?.ok) setFailed(true);
      await refresh();
    } catch {
      if (mounted.current) setFailed(true);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  return (
    <div className="account-control">
      <div className="account-control-row">
        <span>{status.signedIn ? t.accountSignedIn : t.accountGuest}</span>
        <div>
          <button
            type="button"
            disabled={disabled || busy || status.pending || !status.enabled}
            onClick={() => void perform("AUTH_LOGIN")}
          >
            {busy || status.pending
              ? t.accountPending
              : status.userId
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
      </div>
      {failed && <p role="status">{t.accountError}</p>}
    </div>
  );
}

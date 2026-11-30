import browser from "webextension-polyfill";
import { useEffect, useState } from "react";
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
  useEffect(() => {
    if (BACKEND_MODE !== "fastapi" || import.meta.env.FIREFOX) return;
    let active = true;
    const refresh = () => {
      void browser.runtime
        .sendMessage({ type: "AUTH_STATUS" })
        .then((raw) => {
          const value = raw as Status | undefined;
          if (active && value && typeof value.enabled === "boolean") setStatus(value);
        })
        .catch(() => undefined);
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.removeEventListener("focus", refresh);
    };
  }, []);
  useEffect(() => {
    if (!status?.pending) return;
    const timer = window.setInterval(() => {
      void browser.runtime
        .sendMessage({ type: "AUTH_STATUS" })
        .then((value) => {
          const next = value as Status | undefined;
          if (next) setStatus(next);
        })
        .catch(() => undefined);
    }, 1500);
    return () => window.clearInterval(timer);
  }, [status?.pending]);
  if (!status || (!status.enabled && !status.userId)) return null;
  const perform = async (type: "AUTH_LOGIN" | "AUTH_LOGOUT") => {
    setBusy(true);
    setFailed(false);
    try {
      const result = (await browser.runtime.sendMessage({ type })) as { ok?: boolean } | undefined;
      if (!result?.ok) setFailed(true);
      const value = (await browser.runtime.sendMessage({ type: "AUTH_STATUS" })) as
        | Status
        | undefined;
      if (value) setStatus(value);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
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

import browser from "webextension-polyfill";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { AUTH_EPOCH_KEY } from "./portal-session";

const AccountEpochContext = createContext<string | undefined>(undefined);
export function useAccountEpoch(): string | undefined {
  return useContext(AccountEpochContext);
}

/** Do not mount editors until stale account state from a browser restart is cleared. */
export function AccountBoundary({ children }: { children: ReactNode }) {
  const [epoch, setEpoch] = useState("");
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let active = true;
    void browser.runtime
      .sendMessage({ type: "AUTH_INIT" })
      .then(async (raw) => {
        const result = raw as { ok?: boolean } | undefined;
        if (!result?.ok) return;
        const data = await browser.storage.local.get(AUTH_EPOCH_KEY);
        if (active) {
          setEpoch((data[AUTH_EPOCH_KEY] as string | undefined) ?? "");
          setReady(true);
        }
      })
      .catch(() => undefined);
    const changed = (changes: Record<string, unknown>, area: string) => {
      if (area === "local" && AUTH_EPOCH_KEY in changes) {
        // Destroy the entire editor context, including asynchronous save callbacks.
        window.location.reload();
      }
    };
    browser.storage.onChanged.addListener(changed);
    return () => {
      active = false;
      browser.storage.onChanged.removeListener(changed);
    };
  }, []);
  return ready ? (
    <AccountEpochContext.Provider value={epoch}>{children}</AccountEpochContext.Provider>
  ) : null;
}

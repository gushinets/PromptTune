import browser from "webextension-polyfill";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import {
  AUTH_EPOCH_KEY,
  AUTH_TRANSITION_KEY,
  AUTH_GUEST_RECOVERY_KEY,
  AUTH_RECOVERY_KEY,
  assertAccountEpoch,
  withPortalAccountLock,
} from "./portal-session";
import { useT } from "./i18n";

const AccountEpochContext = createContext<string | undefined>(undefined);
export function useAccountEpoch(): string | undefined {
  return useContext(AccountEpochContext);
}

/** Initialize custody before loading any prompt and block editors on recoverable failures. */
export function AccountBoundary({
  children,
  load,
}: {
  children?: ReactNode;
  load?: (epoch: string) => Promise<ReactNode>;
}) {
  const t = useT();
  const [epoch, setEpoch] = useState("");
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [content, setContent] = useState<ReactNode>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    let invalidated = false;
    let mountedEpoch: string | undefined;
    setState("loading");
    const changed = (changes: Record<string, unknown>, area: string) => {
      if (
        (area === "local" &&
          [AUTH_EPOCH_KEY, AUTH_TRANSITION_KEY, AUTH_GUEST_RECOVERY_KEY].some(
            (key) => key in changes,
          )) ||
        (area === "session" && AUTH_RECOVERY_KEY in changes)
      ) {
        // Epoch writes are tentative until account publication (or rollback) settles.
        void withPortalAccountLock(async () => {
          if (!active || invalidated || mountedEpoch === undefined) return;
          const data = await browser.storage.local.get(AUTH_EPOCH_KEY);
          const committedEpoch = (data[AUTH_EPOCH_KEY] as string | undefined) ?? "";
          await assertAccountEpoch(committedEpoch);
          if (active && !invalidated && committedEpoch !== mountedEpoch) {
            invalidated = true;
            setState("loading");
            window.location.reload();
          }
        }).catch(() => {
          // Unresolved recovery must stop edits/autosave and expose AUTH_INIT retry.
          // Settled same-epoch rollbacks pass validation and retain the editor.
          if (active && !invalidated && mountedEpoch !== undefined) setState("error");
        });
      }
    };
    browser.storage.onChanged.addListener(changed);
    void (async () => {
      try {
        const result = (await browser.runtime.sendMessage({ type: "AUTH_INIT" })) as
          | { ok?: boolean }
          | undefined;
        if (!result?.ok) throw new Error("Initialization unavailable");
        await withPortalAccountLock(async () => {
          const data = await browser.storage.local.get(AUTH_EPOCH_KEY);
          const initialEpoch = (data[AUTH_EPOCH_KEY] as string | undefined) ?? "";
          const loaded = load ? await load(initialEpoch) : null;
          await assertAccountEpoch(initialEpoch);
          if (active && !invalidated) {
            mountedEpoch = initialEpoch;
            setEpoch(initialEpoch);
            setContent(loaded);
            setState("ready");
          }
        });
      } catch {
        if (active && !invalidated) setState("error");
      }
    })();
    return () => {
      active = false;
      browser.storage.onChanged.removeListener(changed);
    };
  }, [load, attempt]);
  if (state === "error")
    return (
      <div className="account-control" role="alert">
        <p>{t.accountInitError}</p>
        <button type="button" onClick={() => setAttempt((value) => value + 1)}>
          {t.btnRetry}
        </button>
      </div>
    );
  return state === "ready" ? (
    <AccountEpochContext.Provider value={epoch}>
      {load ? content : children}
    </AccountEpochContext.Provider>
  ) : null;
}

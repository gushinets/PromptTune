import browser, { type Runtime } from "webextension-polyfill";
import { assertAccountEpoch, withPortalAccountLock } from "./portal-session";

export const ACCOUNT_INSERTION_PORT = "prompttune-account-insertion";

/** Background holds publication until content finishes its synchronous DOM write. */
export function registerAccountInsertion(port: Runtime.Port): void {
  let closed = false;
  let requested = false;
  let release: (() => void) | undefined;
  port.onDisconnect.addListener(() => {
    closed = true;
    release?.();
  });
  port.onMessage.addListener((message: unknown) => {
    if (requested || closed) return;
    requested = true;
    const epoch = (message as { account_epoch?: unknown } | null)?.account_epoch;
    void withPortalAccountLock(async () => {
      if (closed) return;
      if (typeof epoch !== "string") throw new Error("Account state unavailable");
      await assertAccountEpoch(epoch);
      if (closed) return;
      await new Promise<void>((resolve) => {
        release = resolve;
        port.postMessage({ ready: true, account_epoch: epoch });
      });
    }).catch(() => {
      port.disconnect();
    });
  });
}

/** The callback must stay synchronous: insert and release run in the same event. */
export function withContentAccountInsertion(
  epoch: string,
  insert: () => boolean,
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const port = browser.runtime.connect({ name: ACCOUNT_INSERTION_PORT });
    let completed = false;
    port.onDisconnect.addListener(() => {
      if (!completed) reject(new Error("Account insertion unavailable"));
    });
    port.onMessage.addListener((raw: unknown) => {
      const message = raw as { ready?: boolean; account_epoch?: string } | null;
      if (completed) return;
      completed = true;
      try {
        if (message?.ready !== true || message.account_epoch !== epoch)
          throw new Error("Account insertion unavailable");
        resolve(insert());
      } catch (error) {
        reject(error);
      } finally {
        port.disconnect();
      }
    });
    try {
      port.postMessage({ account_epoch: epoch });
    } catch (error) {
      completed = true;
      port.disconnect();
      reject(error);
    }
  });
}

import browser, { type Runtime } from "webextension-polyfill";
import { assertAccountEpoch, withPortalAccountLock } from "./portal-session";

export const ACCOUNT_INSERTION_PORT = "prompttune-account-insertion";
export const ACCOUNT_INSERTION_TTL_MS = 2000;
interface Grant {
  type: "request" | "offer" | "accept" | "commit" | "complete" | "cancel";
  id: string;
  account_epoch?: string;
  expires_at?: number;
}

/** A revocable two-phase grant bounds the publication lock even if content stalls. */
export function registerAccountInsertion(port: Runtime.Port): void {
  let phase: "waiting" | "validating" | "offered" | "committed" | "closed" = "waiting";
  let id: string | undefined;
  let epoch: string | undefined;
  let deadline = Date.now() + ACCOUNT_INSERTION_TTL_MS;
  let release: (() => void) | undefined;
  const close = () => {
    if (phase === "closed") return;
    phase = "closed";
    clearTimeout(timer);
    // Revoke before releasing the account lock. A queued grant is also bounded
    // by its deadline in content, independently of disconnect delivery order.
    try {
      port.postMessage({ type: "cancel", id });
    } catch {
      /* Disconnected. */
    }
    port.disconnect();
    release?.();
  };
  const timer = setTimeout(close, ACCOUNT_INSERTION_TTL_MS);
  port.onDisconnect.addListener(close);
  const send = (type: "offer" | "commit") => {
    if (Date.now() >= deadline) {
      close();
      return;
    }
    try {
      port.postMessage({ type, id, account_epoch: epoch, expires_at: deadline });
    } catch {
      close();
    }
  };
  const isClosed = () => phase === "closed";
  port.onMessage.addListener((raw: unknown) => {
    if (isClosed()) return;
    const message = raw as Grant | null;
    if (phase !== "waiting") {
      if (!message || message.id !== id) {
        close();
        return;
      }
      if (message.type === "accept" && phase === "offered") {
        phase = "committed";
        send("commit");
      } else if (message.type === "complete" && phase === "committed") close();
      else close();
      return;
    }
    if (
      message?.type !== "request" ||
      typeof message.id !== "string" ||
      typeof message.account_epoch !== "string" ||
      !Number.isFinite(message.expires_at)
    ) {
      close();
      return;
    }
    id = message.id;
    epoch = message.account_epoch;
    deadline = Math.min(deadline, message.expires_at!);
    phase = "validating";
    void withPortalAccountLock(async () => {
      if (isClosed() || Date.now() >= deadline) {
        close();
        return;
      }
      await assertAccountEpoch(epoch!);
      if (isClosed() || Date.now() >= deadline) {
        close();
        return;
      }
      await new Promise<void>((resolve) => {
        release = resolve;
        phase = "offered";
        send("offer");
      });
    }).catch(close);
  });
}

/** Only a live commit can run the synchronous insertion; every exit is terminal. */
export function withContentAccountInsertion(
  epoch: string,
  insert: (assertLive: () => void) => boolean,
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const port = browser.runtime.connect({ name: ACCOUNT_INSERTION_PORT });
    const id = crypto.randomUUID();
    let phase: "waiting" | "accepted" | "closed" = "waiting";
    let deadline = Date.now() + ACCOUNT_INSERTION_TTL_MS;
    const close = (error?: unknown, result?: boolean) => {
      if (phase === "closed") return;
      phase = "closed";
      clearTimeout(timer);
      port.disconnect();
      if (error) reject(error);
      else resolve(result ?? false);
    };
    const unavailable = () => close(new Error("Account insertion unavailable"));
    const timer = setTimeout(unavailable, ACCOUNT_INSERTION_TTL_MS);
    port.onDisconnect.addListener(unavailable);
    port.onMessage.addListener((raw: unknown) => {
      if (phase === "closed") return;
      const message = raw as Grant | null;
      if (message?.type === "cancel") {
        unavailable();
        return;
      }
      if (
        message?.id !== id ||
        message.account_epoch !== epoch ||
        !Number.isFinite(message.expires_at) ||
        message.expires_at! > deadline ||
        Date.now() >= message.expires_at!
      ) {
        unavailable();
        return;
      }
      deadline = message.expires_at!;
      try {
        if (phase === "waiting" && message.type === "offer") {
          phase = "accepted";
          port.postMessage({ type: "accept", id });
        } else if (phase === "accepted" && message.type === "commit") {
          // No await may separate this expiry check from the synchronous write.
          const result = insert(() => {
            if (phase === "closed" || Date.now() >= deadline)
              throw new Error("Account insertion unavailable");
          });
          port.postMessage({ type: "complete", id });
          close(undefined, result);
        } else unavailable();
      } catch (error) {
        close(error);
      }
    });
    try {
      port.postMessage({ type: "request", id, account_epoch: epoch, expires_at: deadline });
    } catch (error) {
      close(error);
    }
  });
}

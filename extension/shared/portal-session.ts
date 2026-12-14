import browser from "webextension-polyfill";
import { PortalSessionReplacedError } from "./api-error";

export const AUTH_SESSION_KEY = "portal_auth_session";
export const AUTH_OWNER_KEY = "portal_auth_owner";
export const AUTH_EPOCH_KEY = "portal_auth_epoch";
export const AUTH_TRANSITION_KEY = "portal_auth_transition";
export const AUTH_RECOVERY_KEY = "portal_auth_recovery";
export const AUTH_GUEST_RECOVERY_KEY = "portal_auth_guest_recovery";
export const AUTH_ATTEMPT_KEY = "portal_auth_attempt";

export interface PortalIdentity {
  tenant_id: string;
  region: string;
  user_id: string;
  consumer_id: string;
}

export interface PortalSession {
  session_token: string;
  identity: PortalIdentity;
  expires_at: number;
}

export async function getPortalSession(): Promise<PortalSession | null> {
  const data = await browser.storage.session.get(AUTH_SESSION_KEY);
  return (data[AUTH_SESSION_KEY] as PortalSession | undefined) ?? null;
}

export async function portalHeaders(expectedEpoch?: string): Promise<Record<string, string>> {
  return withPortalAccountLock<Record<string, string>>(async () => {
    await assertAccountReady();
    if (expectedEpoch !== undefined) await assertAccountEpoch(expectedEpoch);
    const session = await getPortalSession();
    // Send even an expired local token: the backend must reject it rather than
    // silently turn a requested authenticated operation into a guest operation.
    const headers: Record<string, string> = {};
    if (session) headers.Authorization = `Bearer ${session.session_token}`;
    return headers;
  });
}

/** A rejection of older credentials must not revoke a replacement session. */
export async function assertPortalAuthorizationCurrent(
  authorization: string,
  expectedEpoch?: string,
) {
  const current = await portalHeaders(expectedEpoch);
  if (!current.Authorization) throw new DOMException("Account session changed", "AbortError");
  if (current.Authorization !== authorization) throw new PortalSessionReplacedError();
}

export async function activeLibraryKey(): Promise<string> {
  return withPortalAccountLock(activeLibraryKeyUnlocked);
}

/** Caller must hold the portal account lock through the library operation. */
export async function activeLibraryKeyUnlocked(): Promise<string> {
  await assertAccountReady();
  const data = await browser.storage.local.get(AUTH_OWNER_KEY);
  return typeof data[AUTH_OWNER_KEY] === "string"
    ? `portal_library_${data[AUTH_OWNER_KEY]}`
    : "library";
}

let accountQueue: Promise<unknown> = Promise.resolve();
export async function withPortalAccountLock<T>(operation: () => Promise<T>): Promise<T> {
  if (navigator.locks) return await navigator.locks.request("prompttune-account", operation);
  const result = accountQueue.then(operation);
  accountQueue = result.catch(() => undefined);
  return result;
}

export async function assertAccountEpoch(expected: string): Promise<void> {
  await assertAccountReady();
  const data = await browser.storage.local.get([AUTH_EPOCH_KEY, AUTH_TRANSITION_KEY]);
  if (data[AUTH_TRANSITION_KEY]) throw new Error("Account recovery required");
  if ((data[AUTH_EPOCH_KEY] ?? "") !== expected) throw new Error("Account changed");
}

export async function assertAccountReady(): Promise<void> {
  const saved = await browser.storage.session.get(AUTH_RECOVERY_KEY);
  const recovery = saved[AUTH_RECOVERY_KEY] as { phase?: unknown } | undefined;
  if (recovery?.phase === "pending") throw new Error("Account recovery required");
  const data = await browser.storage.local.get([AUTH_TRANSITION_KEY, AUTH_GUEST_RECOVERY_KEY]);
  const guest = data[AUTH_GUEST_RECOVERY_KEY] as { phase?: unknown } | undefined;
  if (data[AUTH_TRANSITION_KEY] || guest?.phase === "pending")
    throw new Error("Account recovery required");
}

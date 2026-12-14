import browser from "webextension-polyfill";
import { API_BASE_URL } from "./constants";
import type { PaidContext } from "./paid-context";
import { isPortalAuthorizeUrlAllowed, isPortalPurchaseUrlAllowed } from "./portal-url";
import {
  getInstallationId,
  POPUP_DRAFT_PREFIX,
  POPUP_HANDOFF_KEY,
  withOptimizerStorageLock,
} from "./storage";
import {
  AUTH_ATTEMPT_KEY,
  AUTH_RECOVERY_KEY,
  AUTH_GUEST_RECOVERY_KEY,
  AUTH_TRANSITION_KEY,
  AUTH_EPOCH_KEY,
  AUTH_OWNER_KEY,
  AUTH_SESSION_KEY,
  getPortalSession,
  assertAccountEpoch,
  assertAccountReady,
  withPortalAccountLock,
  type PortalSession,
} from "./portal-session";

export { AUTH_ATTEMPT_KEY, AUTH_SESSION_KEY } from "./portal-session";
const ATTEMPT_TTL_MS = 15 * 60 * 1000;
const AUTH_REQUEST_TIMEOUT_MS = 15_000;
// Exchange waits for two 10-second Portal calls and local Redis/DB persistence.
// Backend: 24 seconds of work plus at most 2 seconds of cleanup.
// Finish client cleanup before Chrome MV3’s 30-second fetch lifetime.
const AUTH_EXCHANGE_TIMEOUT_MS = 28_000;
interface PkceAttempt {
  phase?: "completed";
  state: string;
  verifier: string;
  challenge: string;
  createdAt: number;
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export async function createPkceAttempt(): Promise<PkceAttempt> {
  const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
  );
  return { state, verifier, challenge, createdAt: Date.now() };
}

class AuthRequestError extends Error {
  constructor(readonly status: number) {
    super(status === 401 ? "Sign in again" : "Portal login unavailable");
  }
}

async function authRequest<T>(path: string, body?: unknown, token?: string): Promise<T> {
  const response = await fetch(`${API_BASE_URL}/v1/auth/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(
      path === "exchange" ? AUTH_EXCHANGE_TIMEOUT_MS : AUTH_REQUEST_TIMEOUT_MS,
    ),
    cache: "no-store",
  });
  if (!response.ok) throw new AuthRequestError(response.status);
  return response.json() as Promise<T>;
}

let transitionQueue: Promise<unknown> = Promise.resolve();
function withAccountTransition<T>(operation: () => Promise<T>): Promise<T> {
  const result = transitionQueue.then(operation);
  transitionQueue = result.catch(() => undefined);
  return result;
}

interface AccountRecovery {
  phase?: "pending" | "committed" | "restored";
  guestRecoveryId?: string;
  session: PortalSession | null;
  owner: string | null;
  epoch: string;
  browserSession: string;
  transient?: Record<string, unknown>;
}

interface GuestRecovery {
  id: string;
  phase: "pending" | "committed" | "restored";
  epoch?: string;
  transient?: Record<string, unknown>;
}

async function restoreAccount(previous: AccountRecovery): Promise<void> {
  liveAccountRevision++;
  if (previous.session) await browser.storage.session.set({ [AUTH_SESSION_KEY]: previous.session });
  else await browser.storage.session.remove(AUTH_SESSION_KEY);
  await browser.storage.session.set({ optimizer_browser_session: previous.browserSession });
  // Publish ownership and unblock access together, after credentials are restored.
  await browser.storage.local.set({
    ...previous.transient,
    [AUTH_OWNER_KEY]: previous.owner,
    [AUTH_EPOCH_KEY]: previous.epoch,
    [AUTH_TRANSITION_KEY]: false,
    ...(previous.guestRecoveryId
      ? { [AUTH_GUEST_RECOVERY_KEY]: { id: previous.guestRecoveryId, phase: "restored" } }
      : {}),
  });
  // Restoration is complete even if best-effort journal deletion later fails.
  await browser.storage.session.set({ [AUTH_RECOVERY_KEY]: { ...previous, phase: "restored" } });
  await browser.storage.session.remove(AUTH_RECOVERY_KEY).catch(() => undefined);
  if (previous.guestRecoveryId)
    await browser.storage.local.remove(AUTH_GUEST_RECOVERY_KEY).catch(() => undefined);
  // Text captured after recovery began still belongs to the unresolved view.
  liveAccountRevision++;
}

// Native context-menu text is already captured when the background receives it.
// Track live publication before its first storage await, including the pre-marker gap.
let liveAccountRevision = 0;
let liveAccountPublications = 0;

function assertLiveSession(session: PortalSession | null): void {
  if (session && (!Number.isFinite(session.expires_at) || session.expires_at * 1000 <= Date.now()))
    throw new Error("Login session expired; please try again");
}

async function changeOwner(session: PortalSession | null, recovery = false): Promise<void> {
  if (!recovery) {
    liveAccountRevision++;
    liveAccountPublications++;
  }
  try {
    return await withPortalAccountLock(() =>
      withOptimizerStorageLock(async () => {
        const data = await browser.storage.local.get(null);
        const guestPending = data[AUTH_GUEST_RECOVERY_KEY] as GuestRecovery | undefined;
        if (data[AUTH_TRANSITION_KEY] || guestPending?.phase === "pending")
          throw new Error("Account recovery required");
        const sessionData = await browser.storage.session.get([
          AUTH_SESSION_KEY,
          AUTH_RECOVERY_KEY,
          "optimizer_browser_session",
        ]);
        if ((sessionData[AUTH_RECOVERY_KEY] as AccountRecovery | undefined)?.phase === "pending")
          throw new Error("Account recovery required");
        assertLiveSession(session);
        let owner: string | null = null;
        if (session) {
          const { tenant_id, region, user_id } = session.identity;
          owner = base64url(
            new Uint8Array(
              await crypto.subtle.digest(
                "SHA-256",
                new TextEncoder().encode(JSON.stringify([tenant_id, region, user_id])),
              ),
            ),
          );
          assertLiveSession(session);
        }
        const sameOwner = session !== null && owner === data[AUTH_OWNER_KEY];
        const sensitive = Object.keys(data).filter(
          (key) =>
            key.startsWith(POPUP_DRAFT_PREFIX) ||
            key.startsWith(POPUP_HANDOFF_KEY) ||
            key.startsWith("optimizer_panel_") ||
            key.startsWith("optimizer_selection_") ||
            key === "popup_session_draft" ||
            key === "pending_library_saves",
        );
        const previous: AccountRecovery = {
          transient: Object.fromEntries(sensitive.map((key) => [key, data[key]])),
          session: (sessionData[AUTH_SESSION_KEY] as PortalSession | undefined) ?? null,
          owner: (data[AUTH_OWNER_KEY] as string | undefined) ?? null,
          epoch: (data[AUTH_EPOCH_KEY] as string | undefined) ?? "",
          browserSession:
            (sessionData.optimizer_browser_session as string | undefined) ?? crypto.randomUUID(),
        };
        // Only anonymous guest work needs a durable backup; never copy credentials
        // or authenticated-account recovery records into storage.local.
        if (session && previous.owner === null) previous.guestRecoveryId = crypto.randomUUID();
        await browser.storage.session.set({
          [AUTH_RECOVERY_KEY]: { ...previous, phase: "pending" },
        });
        // Persist guest work before its first destructive write. The public marker
        // and backup are written together, so a browser restart can recover safely.
        try {
          await browser.storage.local.set({
            [AUTH_TRANSITION_KEY]: true,
            ...(previous.guestRecoveryId
              ? {
                  [AUTH_GUEST_RECOVERY_KEY]: {
                    id: previous.guestRecoveryId,
                    phase: "pending",
                    epoch: previous.epoch,
                    transient: previous.transient,
                  },
                }
              : {}),
          });
        } catch (error) {
          // Rejected writes can publish. Discard recovery only when a read proves
          // that neither the marker nor the durable backup was published.
          try {
            const published = await browser.storage.local.get([
              AUTH_TRANSITION_KEY,
              AUTH_GUEST_RECOVERY_KEY,
            ]);
            if (!published[AUTH_TRANSITION_KEY] && !published[AUTH_GUEST_RECOVERY_KEY])
              await browser.storage.session.remove(AUTH_RECOVERY_KEY);
          } catch {
            // Preserve the journal when publication is uncertain.
          }
          throw error;
        }
        try {
          if (!sameOwner && sensitive.length) await browser.storage.local.remove(sensitive);
          if (session) {
            assertLiveSession(session);
            await browser.storage.session.set({ [AUTH_SESSION_KEY]: session });
            assertLiveSession(session);
          } else await browser.storage.session.remove(AUTH_SESSION_KEY);
          if (!sameOwner)
            await browser.storage.session.set({ optimizer_browser_session: crypto.randomUUID() });
          assertLiveSession(session);
          await browser.storage.local.set({
            ...(!sameOwner
              ? { [AUTH_OWNER_KEY]: owner, [AUTH_EPOCH_KEY]: crypto.randomUUID() }
              : {}),
            [AUTH_TRANSITION_KEY]: false,
          });
          // Storage acknowledgments can consume the last milliseconds of validity.
          // Keep this inside rollback handling, including the final publication await.
          assertLiveSession(session);
          // Distinguish an unfinished transition from harmless failed journal cleanup.
          await browser.storage.session.set({
            [AUTH_RECOVERY_KEY]: { ...previous, phase: "committed" },
          });
          assertLiveSession(session);
          // Guest publication also requires a durable commit. Drop the payload
          // atomically; committed leftovers must never replay old work.
          if (previous.guestRecoveryId)
            await browser.storage.local.set({
              [AUTH_GUEST_RECOVERY_KEY]: { id: previous.guestRecoveryId, phase: "committed" },
            });
          assertLiveSession(session);
        } catch (error) {
          // An expiry check can fail after a commit acknowledgment. Re-arm recovery
          // before compensating writes so a failed rollback remains discoverable.
          await browser.storage.local
            .set({
              [AUTH_TRANSITION_KEY]: true,
              ...(previous.guestRecoveryId
                ? {
                    [AUTH_GUEST_RECOVERY_KEY]: {
                      id: previous.guestRecoveryId,
                      phase: "pending",
                      epoch: previous.epoch,
                      transient: previous.transient,
                    },
                  }
                : {}),
            })
            .catch(() => undefined);
          await browser.storage.session
            .set({ [AUTH_RECOVERY_KEY]: { ...previous, phase: "pending" } })
            .catch(() => undefined);
          await restoreAccount(previous).catch(() => undefined);
          throw error;
        }
        await browser.storage.session.remove(AUTH_RECOVERY_KEY).catch(() => undefined);
        if (previous.guestRecoveryId)
          await browser.storage.local.remove(AUTH_GUEST_RECOVERY_KEY).catch(() => undefined);
      }),
    );
  } finally {
    if (!recovery) liveAccountPublications--;
  }
}

let loginInFlight: Promise<void> | null = null;
let loginGeneration = 0;
// Retain terminal states when storage cleanup is unavailable.
const terminalAttempts = new Map<string, number>();
let persistedAttemptInvalidated = false;

function markAttemptTerminal(attempt: PkceAttempt): void {
  for (const [state, expiresAt] of terminalAttempts)
    if (expiresAt < Date.now()) terminalAttempts.delete(state);
  terminalAttempts.set(attempt.state, attempt.createdAt + ATTEMPT_TTL_MS);
}

export function loginToPortal(): Promise<void> {
  if (loginInFlight) return loginInFlight;
  const generation = loginGeneration;
  const assertCurrent = () => {
    if (generation !== loginGeneration) throw new Error("Login canceled");
  };
  const operation = async () => {
    const attempt = await createPkceAttempt();
    assertCurrent();
    try {
      await browser.storage.session.set({ [AUTH_ATTEMPT_KEY]: attempt });
      assertCurrent();
      persistedAttemptInvalidated = false;
      const { authorization_url } = await authRequest<{ authorization_url: string }>("start", {
        state: attempt.state,
        code_challenge: attempt.challenge,
        extension_id: browser.runtime.id,
      });
      assertCurrent();
      if (
        !isPortalAuthorizeUrlAllowed(
          authorization_url,
          API_BASE_URL,
          import.meta.env.VITE_PORTAL_ALLOW_LOOPBACK_HTTP === "true",
        )
      )
        throw new Error("Invalid portal URL");
      const callback = await browser.identity.launchWebAuthFlow({
        url: authorization_url,
        interactive: true,
      });
      assertCurrent();
      if (!callback) throw new Error("Login canceled");
      await finishPortalLogin(callback);
    } finally {
      // Closing or failing the native flow consumes its callback even when
      // deletion fails. Retain both worker and persisted terminal evidence.
      markAttemptTerminal(attempt);
      await browser.storage.session
        .set({ [AUTH_ATTEMPT_KEY]: { ...attempt, phase: "completed" } })
        .catch(() => undefined);
      await browser.storage.session.remove(AUTH_ATTEMPT_KEY).catch(() => undefined);
    }
  };
  loginInFlight = operation().finally(() => {
    loginInFlight = null;
  });
  return loginInFlight;
}

export async function finishPortalLogin(callback: string): Promise<void> {
  const generation = loginGeneration;
  const data = await browser.storage.session.get(AUTH_ATTEMPT_KEY);
  const attempt = data[AUTH_ATTEMPT_KEY] as PkceAttempt | undefined;
  const url = new URL(callback);
  const redirect = new URL(browser.identity.getRedirectURL("portal-callback"));
  const params = new URLSearchParams(url.hash.slice(1));
  if (
    !attempt ||
    attempt.phase === "completed" ||
    persistedAttemptInvalidated ||
    terminalAttempts.has(attempt.state) ||
    generation !== loginGeneration ||
    Date.now() - attempt.createdAt > ATTEMPT_TTL_MS ||
    url.origin !== redirect.origin ||
    url.pathname !== redirect.pathname ||
    params.get("state") !== attempt.state ||
    params.has("error") ||
    !params.get("code")
  ) {
    throw new Error("Invalid or canceled login attempt");
  }
  const session = await authRequest<PortalSession>("exchange", {
    state: attempt.state,
    code: params.get("code"),
    code_verifier: attempt.verifier,
    installation_id: await getInstallationId(),
  });
  await withAccountTransition(async () => {
    // Every failure after exchange must revoke the unpublished handle, including
    // failures while reading the attempt before it can be consumed.
    try {
      const latest = await browser.storage.session.get(AUTH_ATTEMPT_KEY);
      const currentAttempt = latest[AUTH_ATTEMPT_KEY] as PkceAttempt | undefined;
      if (
        generation !== loginGeneration ||
        currentAttempt?.state !== attempt.state ||
        currentAttempt.phase === "completed" ||
        terminalAttempts.has(attempt.state)
      )
        throw new Error("Login canceled");
      markAttemptTerminal(attempt);
      await browser.storage.session.set({
        [AUTH_ATTEMPT_KEY]: { ...attempt, phase: "completed" },
      });
      if (generation !== loginGeneration) throw new Error("Login canceled");
      await changeOwner(session);
    } catch (error) {
      await authRequest("logout", {}, session.session_token).catch(() => undefined);
      throw error;
    }
    await browser.storage.session.remove(AUTH_ATTEMPT_KEY).catch(() => undefined);
  });
}

export async function logoutFromPortal(): Promise<void> {
  // Invalidate login starts synchronously, including PKCE/storage awaits before
  // an attempt exists for the serialized logout to remove.
  loginGeneration++;
  const session = await withAccountTransition(async () => {
    // Revocation is best effort; a failed credential read must not prevent
    // invalidating callbacks or clearing this browser's account access.
    const current = await getPortalSession().catch(() => null);
    const data = await browser.storage.session.get(AUTH_ATTEMPT_KEY).catch(() => {
      // An unreadable attempt cannot establish custody after logout. Keep this
      // worker fail-closed until a fresh native login persists a new attempt.
      persistedAttemptInvalidated = true;
      return {} as Record<string, unknown>;
    });
    const attempt = data[AUTH_ATTEMPT_KEY] as PkceAttempt | undefined;
    if (attempt) markAttemptTerminal(attempt);
    // A terminal sentinel also invalidates an unreadable persisted attempt.
    if (attempt || persistedAttemptInvalidated)
      await browser.storage.session
        .set({ [AUTH_ATTEMPT_KEY]: { ...attempt, phase: "completed" } })
        .catch(() => undefined);
    await browser.storage.session.remove(AUTH_ATTEMPT_KEY).catch(() => undefined);
    // Clear local access even if the network/portal is unavailable.
    await changeOwner(null);
    return current;
  });
  if (session) await authRequest("logout", {}, session.session_token).catch(() => undefined);
}

export async function portalStatus({
  purchaseContext = "ineligible",
}: { purchaseContext?: PaidContext } = {}): Promise<{
  enabled: boolean | null;
  signedIn: boolean;
  sessionUnavailable: boolean;
  pending: boolean;
  userId?: string;
  purchaseUrl?: string;
  purchaseContextUnavailable?: true;
}> {
  const config = await authRequest<{ enabled: boolean; purchase_url?: unknown }>("config").catch(
    () => ({
      enabled: null,
      purchase_url: undefined,
    }),
  );
  const purchaseUrl =
    config.enabled &&
    isPortalPurchaseUrlAllowed(
      config.purchase_url,
      API_BASE_URL,
      import.meta.env.VITE_PORTAL_ALLOW_LOOPBACK_HTTP === "true",
    )
      ? config.purchase_url
      : undefined;
  // Config and validation can outlive a login/logout, including same-owner refresh.
  // Retry changed samples; under continuous publication report a pending state.
  for (let sample = 0; ; sample++) {
    const revision = liveAccountRevision;
    const session = await getPortalSession();
    let signedIn = false;
    let sessionUnavailable = false;
    if (session && session.expires_at * 1000 > Date.now()) {
      try {
        await authRequest("session", undefined, session.session_token);
        signedIn = true;
      } catch (error) {
        sessionUnavailable = !(error instanceof AuthRequestError && error.status === 401);
        /* Retain credentials until explicit login/logout; never fall back silently. */
      }
    }
    const attempt = await browser.storage.session.get(AUTH_ATTEMPT_KEY);
    const latest = await getPortalSession();
    const changed =
      revision !== liveAccountRevision || session?.session_token !== latest?.session_token;
    if (changed && sample < 2) continue;
    const pending = attempt[AUTH_ATTEMPT_KEY] as PkceAttempt | undefined;
    return {
      enabled: config.enabled,
      ...(purchaseUrl && purchaseContext === "eligible" ? { purchaseUrl } : {}),
      ...(purchaseUrl && purchaseContext === "unavailable"
        ? { purchaseContextUnavailable: true }
        : {}),
      signedIn: !changed && signedIn && !!session && session.expires_at * 1000 > Date.now(),
      sessionUnavailable: !changed && sessionUnavailable,
      pending:
        changed ||
        !!liveAccountPublications ||
        !!loginInFlight ||
        (!!pending &&
          pending.phase !== "completed" &&
          !persistedAttemptInvalidated &&
          !terminalAttempts.has(pending.state) &&
          Date.now() - pending.createdAt < ATTEMPT_TTL_MS),
      ...(latest ? { userId: latest.identity.user_id } : {}),
    };
  }
}

async function initializePortalView(): Promise<void> {
  await withPortalAccountLock(async () => {
    const status = await browser.storage.local.get(AUTH_TRANSITION_KEY);
    const saved = await browser.storage.session.get(AUTH_RECOVERY_KEY);
    const recovery = saved[AUTH_RECOVERY_KEY] as AccountRecovery | undefined;
    const guestData = await browser.storage.local.get(AUTH_GUEST_RECOVERY_KEY);
    const guest = guestData[AUTH_GUEST_RECOVERY_KEY] as GuestRecovery | undefined;
    if (guest?.phase === "pending") {
      if (
        typeof guest.id !== "string" ||
        typeof guest.epoch !== "string" ||
        !guest.transient ||
        typeof guest.transient !== "object" ||
        Array.isArray(guest.transient)
      )
        throw new Error("Account recovery required");
      await restoreAccount(
        recovery?.guestRecoveryId === guest.id
          ? recovery
          : {
              session: null,
              owner: null,
              epoch: guest.epoch,
              browserSession: crypto.randomUUID(),
              transient: guest.transient,
              guestRecoveryId: guest.id,
            },
      );
    } else if (status[AUTH_TRANSITION_KEY] || recovery?.phase === "pending") {
      await restoreAccount(
        recovery ?? {
          session: null,
          owner: null,
          epoch: crypto.randomUUID(),
          browserSession: crypto.randomUUID(),
        },
      );
    }
  });
  await assertAccountReady();
  const data = await browser.storage.local.get(AUTH_OWNER_KEY);
  if (data[AUTH_OWNER_KEY] && !(await getPortalSession())) {
    liveAccountRevision++;
    await changeOwner(null, true);
    liveAccountRevision++;
  }
}

/** Called before mounting any extension view, including after a browser restart. */
export async function preparePortalView(): Promise<void> {
  await withAccountTransition(initializePortalView);
}

/** Preserve native-click custody across queued initialization and live publication. */
export function preparePortalSelection(): Promise<string> {
  const revision = liveAccountRevision;
  if (liveAccountPublications) return Promise.reject(new Error("Account changed"));
  return withAccountTransition(async () => {
    if (revision !== liveAccountRevision || liveAccountPublications)
      throw new Error("Account changed");
    // Neither a marker nor a pending private journal can establish provenance
    // for text captured before recovery, even when the public marker is false.
    await assertAccountReady();
    // A cold browser can still recover stale ownership to guest inside this queue.
    await initializePortalView();
    const data = await browser.storage.local.get(AUTH_EPOCH_KEY);
    const epoch = (data[AUTH_EPOCH_KEY] as string | undefined) ?? "";
    await assertAccountEpoch(epoch);
    return epoch;
  });
}

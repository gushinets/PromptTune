import { ACCOUNT_INSERTION_PORT, registerAccountInsertion } from "@shared/account-insertion";
import {
  createInstallationRegistrar,
  INSTALLATION_REGISTRATION_ALARM,
  INSTALLATION_TIMESTAMP_ALARM_PREFIX,
} from "@shared/installation-registration";
import {
  loginToPortal,
  logoutFromPortal,
  portalStatus,
  preparePortalView,
  preparePortalSelection,
} from "@shared/portal-auth";
import {
  AUTH_EPOCH_KEY,
  getPortalSession,
  assertAccountEpoch,
  withPortalAccountLock,
} from "@shared/portal-session";
import browser from "webextension-polyfill";
import { requireEmailConsent } from "@shared/email-consent";
import { openQuotaWindow } from "@shared/quota-window";
import { apiClient, ApiError } from "@shared/api-client";
import { PaidRecoveryError } from "@shared/api-error";
import { allowsPaidWork, resolvePaidContext } from "@shared/paid-context";
import { paidImprovements, USER_CANCELLED_IMPROVEMENT } from "@shared/paid-improvements";
import { serializeBackgroundError } from "@shared/background-error";
import { ANALYTICS_ENABLED, BACKEND_MODE, STORAGE_KEYS, WELCOME_PAGE_URL } from "@shared/constants";
import { getInstallationId } from "@shared/storage";
import type { Message } from "@shared/messages";
import type { ImproveOwnerInput } from "@shared/improve-owner";
import { isOptimizerRequestContext } from "@shared/goal-options";
import {
  openOptimizerPanel,
  closePanelForRollback,
  confirmPanelHandoff,
  pendingPanelHandoffs,
} from "@shared/panel-handoff";
import { IMPROVE_OWNER_PORT } from "@shared/messages";
import type {
  AnalyticsEventName,
  AnalyticsEventOut,
  AnalyticsProperties,
  AnalyticsSessionState,
  AnalyticsSource,
  AnalyticsTrackPayload,
} from "@shared/analytics-types";

import {
  openSelection,
  SELECTION_MENU_ID,
  SELECTION_CLEANUP_ALARM,
  cleanupExpiredHandoffs,
  ensureSelectionCleanupAlarm,
} from "@shared/selection";

type MessageSender = browser.Runtime.MessageSender;

const SESSION_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_QUEUE_ITEMS = 500;
const ANALYTICS_BATCH_SIZE = 50;
const MAX_REQUEST_OWNERS = 128;
const FIREFOX_ANALYTICS_PERMISSION = {
  data_collection: ["technicalAndInteraction" as const],
};
type FirefoxRuntimeState = "firefox" | "other" | "unknown";

function detectChromeMajor(): string {
  const match = navigator.userAgent.match(/(?:Chrome|Chromium)\/(\d+)/i);
  return match?.[1] ?? "unknown";
}

function mapPlatformOs(os: string): string {
  if (os === "mac") return "mac";
  if (os === "win") return "win";
  if (os === "linux") return "linux";
  if (os === "android") return "android";
  if (os === "cros") return "cros";
  return "unknown";
}

export default defineBackground(() => {
  const client = "extension";
  const clientVersion = browser.runtime.getManifest().version;
  const registerInstallation = createInstallationRegistrar();
  const retryInstallationRegistration = () => registerInstallation().catch(() => undefined);
  const pendingRequests = new Map<string, AbortController>();
  const pendingRequestEpochs = new Map<string, string>();
  const pendingPaidCancellations = new Map<string, () => Promise<void>>();
  type RequestOwner = {
    controller: AbortController;
    started: boolean;
    sender?: MessageSender;
    recoveryInput?: ImproveOwnerInput;
    cancellation?: Promise<void>;
    recoverySnapshot?: Promise<{ cancel: () => Promise<void> } | { error: unknown }>;
  };
  // Live ports own bounded admission slots; disconnect always frees their slot.
  const requestOwners = new Map<string, RequestOwner>();
  const isExplicitlyCancelled = (owner: RequestOwner) =>
    owner.controller.signal.aborted &&
    owner.controller.signal.reason?.message === USER_CANCELLED_IMPROVEMENT;
  const ownsSender = (owner: RequestOwner, sender?: MessageSender) =>
    !owner.sender ||
    (owner.sender.url === sender?.url &&
      owner.sender.tab?.id === sender?.tab?.id &&
      owner.sender.frameId === sender?.frameId &&
      (owner.sender as MessageSender & { documentId?: string }).documentId ===
        (sender as (MessageSender & { documentId?: string }) | undefined)?.documentId);

  browser.runtime.onConnect.addListener((port) => {
    if (port.name === ACCOUNT_INSERTION_PORT) {
      registerAccountInsertion(port);
      return;
    }
    if (port.name !== IMPROVE_OWNER_PORT) return;
    let requestId: string | null = null;
    let portOwner: RequestOwner | undefined;
    let disconnected = false;
    port.onDisconnect.addListener(() => {
      if (disconnected) return;
      disconnected = true;
      if (!requestId) return;
      const owner = requestOwners.get(requestId);
      if (!owner || owner !== portOwner) return;
      owner.controller.abort();
      requestOwners.delete(requestId);
    });
    port.onMessage.addListener((raw: unknown) => {
      if (disconnected || requestId) return;
      const id = (raw as { client_request_id?: unknown } | null)?.client_request_id;
      if (
        typeof id !== "string" ||
        !id ||
        requestOwners.has(id) ||
        pendingRequests.has(id) ||
        requestOwners.size >= MAX_REQUEST_OWNERS
      ) {
        disconnected = true;
        port.disconnect();
        return;
      }
      const rawInput = (raw as { recovery_input?: unknown }).recovery_input;
      let recoveryInput: ImproveOwnerInput | undefined;
      if (rawInput !== undefined) {
        const input = rawInput as Partial<ImproveOwnerInput> | null;
        if (
          !input ||
          typeof input.text !== "string" ||
          typeof input.account_epoch !== "string" ||
          (input.paid_recovery_key !== undefined &&
            (typeof input.paid_recovery_key !== "string" || !input.paid_recovery_key)) ||
          (input.paid_context_required !== undefined && input.paid_context_required !== true) ||
          !isOptimizerRequestContext({
            mode: input.audience_mode ?? "ai",
            goal: input.goal ?? "general",
          })
        ) {
          disconnected = true;
          port.disconnect();
          return;
        }
        recoveryInput = {
          text: input.text.trim(),
          account_epoch: input.account_epoch,
          audience_mode: input.audience_mode ?? "ai",
          goal: input.goal ?? "general",
          ...(input.paid_recovery_key ? { paid_recovery_key: input.paid_recovery_key } : {}),
          ...(input.paid_context_required ? { paid_context_required: true } : {}),
        };
      }
      requestId = id;
      portOwner = {
        controller: new AbortController(),
        started: false,
        sender: port.sender,
        recoveryInput,
        // Capture even absence before ready/window resolution. Consume rejection
        // immediately, but never execute cancellation before verified privacy.
        recoverySnapshot: recoveryInput
          ? paidImprovements
              .bindRecoveryCancellation(
                recoveryInput,
                recoveryInput.account_epoch,
                recoveryInput.paid_recovery_key,
              )
              .then(
                (cancel) => ({ cancel }),
                (error: unknown) => ({ error }),
              )
          : undefined,
      };
      requestOwners.set(id, portOwner);
      port.postMessage({ ready: true, client_request_id: id });
    });
  });

  let sessionOpChain: Promise<void> = Promise.resolve();
  let queueOpChain: Promise<void> = Promise.resolve();
  let firefoxRuntimeStatePromise: Promise<FirefoxRuntimeState> | null = null;
  let flushInFlight = false;
  let flushPending = false;

  const enqueueSessionOp = async <T>(op: () => Promise<T>): Promise<T> => {
    let resolveOut: (value: T) => void;
    let rejectOut: (reason?: unknown) => void;
    const out = new Promise<T>((resolve, reject) => {
      resolveOut = resolve;
      rejectOut = reject;
    });

    sessionOpChain = sessionOpChain
      .then(async () => {
        try {
          resolveOut(await op());
        } catch (err) {
          rejectOut(err);
        }
      })
      .catch(() => undefined);

    return out;
  };

  const enqueueQueueOp = async <T>(op: () => Promise<T>): Promise<T> => {
    let resolveOut: (value: T) => void;
    let rejectOut: (reason?: unknown) => void;
    const out = new Promise<T>((resolve, reject) => {
      resolveOut = resolve;
      rejectOut = reject;
    });

    queueOpChain = queueOpChain
      .then(async () => {
        try {
          resolveOut(await op());
        } catch (err) {
          rejectOut(err);
        }
      })
      .catch(() => undefined);

    return out;
  };

  async function getSessionState(): Promise<AnalyticsSessionState | null> {
    const data = await browser.storage.local.get(STORAGE_KEYS.ANALYTICS_SESSION_STATE);
    return (
      (data[STORAGE_KEYS.ANALYTICS_SESSION_STATE] as AnalyticsSessionState | undefined) ?? null
    );
  }

  async function setSessionState(state: AnalyticsSessionState): Promise<void> {
    await browser.storage.local.set({ [STORAGE_KEYS.ANALYTICS_SESSION_STATE]: state });
  }

  async function ensureSessionUnlocked(now = new Date()): Promise<AnalyticsSessionState> {
    const current = await getSessionState();
    const nowMs = now.getTime();

    if (!current || nowMs - new Date(current.last_activity_at).getTime() > SESSION_TIMEOUT_MS) {
      const next: AnalyticsSessionState = {
        session_id: crypto.randomUUID(),
        session_started_at: now.toISOString(),
        last_activity_at: now.toISOString(),
        session_prompt_n: 0,
      };
      await setSessionState(next);
      return next;
    }

    const next: AnalyticsSessionState = {
      ...current,
      last_activity_at: now.toISOString(),
    };
    await setSessionState(next);
    return next;
  }

  async function ensureAnalyticsSession(now = new Date()): Promise<AnalyticsSessionState> {
    return enqueueSessionOp(async () => ensureSessionUnlocked(now));
  }

  async function incrementSessionPromptCount(now = new Date()): Promise<AnalyticsSessionState> {
    return enqueueSessionOp(async () => {
      const state = await ensureSessionUnlocked(now);
      const next: AnalyticsSessionState = {
        ...state,
        session_prompt_n: state.session_prompt_n + 1,
        last_activity_at: now.toISOString(),
      };
      await setSessionState(next);
      return next;
    });
  }

  async function getQueue(): Promise<AnalyticsEventOut[]> {
    const data = await browser.storage.local.get(STORAGE_KEYS.ANALYTICS_QUEUE);
    return (data[STORAGE_KEYS.ANALYTICS_QUEUE] as AnalyticsEventOut[] | undefined) ?? [];
  }

  async function setQueue(queue: AnalyticsEventOut[]): Promise<void> {
    await browser.storage.local.set({ [STORAGE_KEYS.ANALYTICS_QUEUE]: queue });
  }

  async function enqueueEvent(event: AnalyticsEventOut): Promise<void> {
    await enqueueQueueOp(async () => {
      const queue = await getQueue();
      queue.push(event);
      const next = queue.slice(-MAX_QUEUE_ITEMS);
      await setQueue(next);
    });
  }

  async function clearAnalyticsQueue(): Promise<void> {
    await enqueueQueueOp(async () => setQueue([]));
  }

  async function markFirstEvent(
    storageKey: string,
  ): Promise<{ isFirst: boolean; timeSinceInstallMin?: number }> {
    return enqueueSessionOp(async () => {
      const markerData = await browser.storage.local.get(storageKey);
      if (markerData[storageKey]) {
        return { isFirst: false };
      }

      const installData = await browser.storage.local.get(STORAGE_KEYS.INSTALL_AT);
      const installAt = installData[STORAGE_KEYS.INSTALL_AT] as string | undefined;
      const timeSinceInstallMin =
        installAt !== undefined
          ? Math.max(0, Math.floor((Date.now() - new Date(installAt).getTime()) / 60000))
          : undefined;

      await browser.storage.local.set({ [storageKey]: new Date().toISOString() });
      return { isFirst: true, timeSinceInstallMin };
    });
  }

  async function incrementTotalUses(): Promise<number> {
    return enqueueSessionOp(async () => {
      const totalUsesData = await browser.storage.local.get(STORAGE_KEYS.TOTAL_USES);
      const totalUses = Number(totalUsesData[STORAGE_KEYS.TOTAL_USES] ?? 0) + 1;
      await browser.storage.local.set({ [STORAGE_KEYS.TOTAL_USES]: totalUses });
      return totalUses;
    });
  }

  async function getFirefoxRuntimeState(): Promise<FirefoxRuntimeState> {
    if (!import.meta.env.FIREFOX) return "other";

    firefoxRuntimeStatePromise ??= (async () => {
      try {
        const browserInfo = await browser.runtime.getBrowserInfo();
        return browserInfo.name.toLowerCase().includes("firefox") ? "firefox" : "other";
      } catch {
        return "unknown";
      }
    })();

    return firefoxRuntimeStatePromise;
  }

  async function canTrackAnalytics(): Promise<boolean> {
    if (!ANALYTICS_ENABLED) return false;

    const firefoxRuntimeState = await getFirefoxRuntimeState();
    if (firefoxRuntimeState === "unknown") return false;
    if (firefoxRuntimeState === "other") return true;

    try {
      return await browser.permissions.contains(FIREFOX_ANALYTICS_PERMISSION);
    } catch {
      return false;
    }
  }

  async function flushAnalytics(): Promise<void> {
    if (!(await canTrackAnalytics())) {
      await clearAnalyticsQueue();
      return;
    }

    if (flushInFlight) {
      flushPending = true;
      return;
    }
    flushInFlight = true;
    try {
      while (true) {
        const queue = await enqueueQueueOp(async () => getQueue());
        if (!queue.length) {
          // Re-check once before exiting: an event may be enqueued while this flush is in-flight.
          const latestQueue = await enqueueQueueOp(async () => getQueue());
          if (!latestQueue.length) return;
          continue;
        }

        const batch = queue.slice(0, ANALYTICS_BATCH_SIZE);
        if (!(await canTrackAnalytics())) {
          await clearAnalyticsQueue();
          return;
        }

        let sentEventIds = new Set<string>();
        try {
          await apiClient.events(batch);
          // Backend handled each batch item terminally on 200
          // (accepted, deduplicated, or rejected).
          sentEventIds = new Set(batch.map((event) => event.event_id));
        } catch (error) {
          if (
            error instanceof ApiError &&
            error.status >= 400 &&
            error.status < 500 &&
            error.status !== 429
          ) {
            for (const event of batch) {
              try {
                if (!(await canTrackAnalytics())) {
                  await clearAnalyticsQueue();
                  return;
                }
                await apiClient.events([event]);
                // Single-item 200 is terminal as well, including rejected.
                sentEventIds.add(event.event_id);
              } catch (singleError) {
                if (
                  singleError instanceof ApiError &&
                  singleError.status >= 400 &&
                  singleError.status < 500 &&
                  singleError.status !== 429
                ) {
                  sentEventIds.add(event.event_id);
                  continue;
                }
                throw singleError;
              }
            }
          } else {
            throw error;
          }
        }

        await enqueueQueueOp(async () => {
          const current = await getQueue();
          // Remove only actually sent events by id, preserving unsent entries.
          await setQueue(current.filter((event) => !sentEventIds.has(event.event_id)));
        });
      }
    } catch {
      // Keep queue for later retry.
    } finally {
      flushInFlight = false;
      if (flushPending) {
        flushPending = false;
        void flushAnalytics();
      }
    }
  }

  browser.permissions.onRemoved.addListener((permissions) => {
    if (permissions.data_collection?.includes("technicalAndInteraction")) {
      void clearAnalyticsQueue();
    }
  });

  async function buildEvent(
    name: AnalyticsEventName,
    properties: AnalyticsProperties,
    source: AnalyticsSource,
    options?: { promptSubmitted?: boolean },
  ): Promise<AnalyticsEventOut> {
    const installationId = await getInstallationId();
    const platform = await browser.runtime.getPlatformInfo();
    const session = options?.promptSubmitted
      ? await incrementSessionPromptCount()
      : await ensureAnalyticsSession();

    const eventProperties: AnalyticsProperties = { ...properties };
    if (options?.promptSubmitted) {
      eventProperties.session_prompt_n = session.session_prompt_n;
    }

    return {
      event_id: crypto.randomUUID(),
      name,
      user_id: installationId,
      session_id: session.session_id,
      occurred_at: new Date().toISOString(),
      extension_version: clientVersion,
      os: mapPlatformOs(platform.os),
      chrome_version: detectChromeMajor(),
      user_plan:
        properties.quota_source === "paid"
          ? "paid"
          : properties.quota_source === "installation"
            ? "free"
            : (await getPortalSession())
              ? "signed_in"
              : "free",
      source,
      properties: eventProperties,
    };
  }

  async function track(payload: AnalyticsTrackPayload): Promise<void> {
    if (!(await canTrackAnalytics())) return;
    const source = payload.context?.source ?? "background";
    const event = await buildEvent(payload.name, payload.properties ?? {}, source);
    await enqueueEvent(event);
    await flushAnalytics();

    if (payload.name === "result_copied") {
      const first = await markFirstEvent(STORAGE_KEYS.FIRST_RESULT_COPIED_AT);
      if (first.isFirst) {
        const firstEvent = await buildEvent(
          "first_result_copied",
          {
            ...(first.timeSinceInstallMin !== undefined
              ? { time_since_install_min: first.timeSinceInstallMin }
              : {}),
            quota_source: payload.properties?.quota_source,
          },
          source,
        );
        await enqueueEvent(firstEvent);
        await flushAnalytics();
      }
    }
  }

  const cleanupSelections = async () => {
    try {
      await ensureSelectionCleanupAlarm();
      await cleanupExpiredHandoffs();
    } catch {
      // Retain the scheduled alarm so transient storage failures can be retried.
    }
  };
  void ensureSelectionCleanupAlarm().catch(() => undefined);
  browser.runtime.onStartup.addListener(async () => {
    await cleanupSelections();
    await retryInstallationRegistration();
  });
  browser.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm.name === SELECTION_CLEANUP_ALARM) await cleanupSelections();
    if (
      alarm.name === INSTALLATION_REGISTRATION_ALARM ||
      alarm.name.startsWith(INSTALLATION_TIMESTAMP_ALARM_PREFIX)
    )
      await retryInstallationRegistration();
  });

  let selectionMenuRegistered = false;
  const registerSelectionMenu = () => {
    if (selectionMenuRegistered) return;
    browser.contextMenus.create({
      id: SELECTION_MENU_ID,
      title: "Prompt Optimizer",
      contexts: ["selection"],
    });
    selectionMenuRegistered = true;
  };
  // Firefox MV2's persistent background does not retain menus across restarts.
  if (import.meta.env.FIREFOX) registerSelectionMenu();

  browser.runtime.onInstalled.addListener(async (details) => {
    const installAt = new Date().toISOString();
    const initialized =
      details.reason === "install"
        ? registerInstallation.initialize(installAt).catch(() => undefined)
        : null;
    registerSelectionMenu();
    if (details.reason === "install") {
      void browser.tabs.create({ url: WELCOME_PAGE_URL }).catch(() => undefined);
    }
    await initialized;
    await cleanupSelections();
    if (details.reason !== "install") return;

    await retryInstallationRegistration();

    if (await canTrackAnalytics()) {
      await track({
        name: "extension_installed",
        context: { source: "background" },
        properties: { install_source: "unknown" },
      });
    }
  });

  browser.contextMenus.onClicked.addListener(async (info, tab) => {
    if (info.menuItemId !== SELECTION_MENU_ID || !info.selectionText?.trim()) return;
    try {
      // Private clicks only open an explanation and never hand text to account storage.
      const accountEpoch = tab?.incognito ? undefined : await preparePortalSelection();
      await openSelection(info.selectionText, tab?.id, tab?.incognito ?? false, accountEpoch);
    } catch (error) {
      console.error("Could not open Prompt Optimizer", error);
    }
  });

  void flushAnalytics();

  browser.runtime.onMessage.addListener(async (raw: unknown, sender: MessageSender) => {
    const msg = raw as Message;

    switch (msg.type) {
      case "AUTH_INIT":
      case "AUTH_STATUS":
      case "AUTH_LOGIN":
      case "AUTH_LOGOUT": {
        const source = sender.url?.split("?")[0];
        if (
          source !== browser.runtime.getURL("popup.html") &&
          source !== browser.runtime.getURL("sidepanel.html")
        )
          throw new Error("Invalid authentication sender");
        try {
          if (msg.type === "AUTH_INIT") {
            await preparePortalView();
            return { ok: true };
          }
          if (msg.type === "AUTH_STATUS") {
            const epoch = msg.account_epoch;
            if (epoch !== undefined) await withPortalAccountLock(() => assertAccountEpoch(epoch));
            const purchaseContext = await resolvePaidContext(sender, msg.source_window_id);
            const status = await portalStatus({ purchaseContext });
            // Session and window checks can outlive an account switch in another view.
            if (epoch !== undefined) await withPortalAccountLock(() => assertAccountEpoch(epoch));
            return { ...status, paid_context_ineligible: purchaseContext !== "eligible" };
          }
          if (msg.type === "AUTH_LOGIN") {
            await loginToPortal();
            await withPortalAccountLock(async () => {
              const data = await browser.storage.local.get(AUTH_EPOCH_KEY);
              const epoch = data[AUTH_EPOCH_KEY] ?? "";
              // Requests begun under the newly published owner remain live.
              for (const [id, request] of pendingRequests) {
                if (pendingRequestEpochs.get(id) !== epoch) request.abort();
              }
            });
          } else {
            for (const request of pendingRequests.values()) request.abort();
            await logoutFromPortal();
          }
          return { ok: true };
        } catch {
          return { ok: false };
        }
      }

      case "GET_PENDING_PANEL_HANDOFFS": {
        if (sender.url !== browser.runtime.getURL("sidepanel.html")) return { intents: [] };
        return { intents: pendingPanelHandoffs(msg.windowId) };
      }
      case "CONFIRM_PANEL_HANDOFF": {
        if (sender.url !== browser.runtime.getURL("sidepanel.html")) return { committed: false };
        return confirmPanelHandoff(msg.windowId, msg.id);
      }
      case "CLOSE_PANEL_FOR_ROLLBACK": {
        if (sender.url !== browser.runtime.getURL("sidepanel.html"))
          return { closed: false, current: false };
        return closePanelForRollback(msg.windowId, msg.requestId, msg.failedHandoffId);
      }
      case "OPEN_OPTIMIZER_PANEL": {
        if (sender.url?.split("?")[0] !== browser.runtime.getURL("popup.html"))
          throw new Error("Invalid panel sender");
        return openOptimizerPanel(msg);
      }

      case "TRACK_EVENT": {
        await track(msg.payload);
        return { ok: true };
      }

      case "TRACK_EVENTS": {
        for (const event of msg.payload.events) {
          await track(event);
        }
        return { ok: true };
      }

      case "FLUSH_ANALYTICS": {
        if (await canTrackAnalytics()) {
          await flushAnalytics();
        }
        return { ok: true };
      }

      case "ASSERT_ACCOUNT_EPOCH": {
        return withPortalAccountLock(async () => {
          if (typeof msg.account_epoch !== "string") throw new Error("Account state unavailable");
          await assertAccountEpoch(msg.account_epoch);
          return { ok: true };
        });
      }

      case "GET_ACCOUNT_EPOCH": {
        // Validate the command's original custody across the content/worker hop.
        return withPortalAccountLock(async () => {
          if (typeof msg.account_epoch !== "string") throw new Error("Account state unavailable");
          await assertAccountEpoch(msg.account_epoch);
          const recoveryKey = msg.paid_recovery_key;
          const delivered =
            typeof recoveryKey === "string" &&
            !!recoveryKey &&
            (await paidImprovements.wasHistoryDelivered(msg.account_epoch, recoveryKey));
          return {
            account_epoch: msg.account_epoch,
            ...(delivered ? { paid_recovery_delivered: true } : {}),
          };
        });
      }

      case "GET_PROMPT_LIMIT": {
        return apiClient.promptInputLimit(true);
      }

      case "PAID_HISTORY":
      case "PAID_REOPEN": {
        try {
          if (!(await allowsPaidWork(sender, msg.source_window_id)))
            throw new Error("Paid history unavailable in this context");
          await preparePortalView();
          await assertAccountEpoch(msg.account_epoch);
          const value =
            msg.type === "PAID_HISTORY"
              ? { operations: await paidImprovements.history(msg.account_epoch, msg.before) }
              : { operation: await paidImprovements.reopen(msg.operation_id, msg.account_epoch) };
          await withPortalAccountLock(() => assertAccountEpoch(msg.account_epoch));
          return { ...value, account_epoch: msg.account_epoch };
        } catch (error) {
          return serializeBackgroundError(error);
        }
      }

      case "CANCEL_IMPROVE": {
        const owner = requestOwners.get(msg.payload.client_request_id);
        if (owner && !ownsSender(owner, sender)) return { canceled: false };
        if (owner && msg.payload.cancel_paid) {
          owner.controller.abort(new DOMException(USER_CANCELLED_IMPROVEMENT, "AbortError"));
        }
        pendingRequests
          .get(msg.payload.client_request_id)
          ?.abort(
            msg.payload.cancel_paid
              ? new DOMException(USER_CANCELLED_IMPROVEMENT, "AbortError")
              : undefined,
          );
        const activeCancel = pendingPaidCancellations.get(msg.payload.client_request_id);
        if (
          msg.payload.cancel_paid &&
          (activeCancel || (await allowsPaidWork(sender, msg.source_window_id)))
        ) {
          // Capture the owner in this handler: the popup may disappear while its
          // exact recovery target is being cancelled. Never rediscover a target.
          if (owner) {
            owner.cancellation ??= (async () => {
              try {
                if (owner.recoveryInput)
                  await assertAccountEpoch(owner.recoveryInput.account_epoch);
                if (activeCancel) await activeCancel();
                else if (owner.recoverySnapshot) {
                  const snapshot = await owner.recoverySnapshot;
                  if ("error" in snapshot) throw snapshot.error;
                  await snapshot.cancel();
                }
              } catch {
                // Unknown outcomes retain the journal for later recovery.
              } finally {
                if (
                  !pendingRequests.has(msg.payload.client_request_id) &&
                  requestOwners.get(msg.payload.client_request_id) === owner
                )
                  requestOwners.delete(msg.payload.client_request_id);
              }
            })();
            await owner.cancellation;
          } else {
            await activeCancel?.().catch(() => undefined);
          }
        }
        return { canceled: true };
      }

      case "ACK_PAID_RESULT": {
        try {
          await paidImprovements.acknowledge(msg.receipt, msg.account_epoch);
          return { ok: true };
        } catch {
          return { ok: false };
        }
      }

      case "ACK_PAID_HISTORY": {
        const source = sender.url?.split(/[?#]/)[0];
        if (
          source !== browser.runtime.getURL("popup.html") &&
          source !== browser.runtime.getURL("sidepanel.html")
        )
          return { ok: false };
        try {
          await paidImprovements.acknowledgeHistory(msg.receipt, msg.account_epoch);
          return { ok: true };
        } catch {
          return { ok: false };
        }
      }

      case "HAS_PAID_RECOVERY": {
        try {
          if (!(await allowsPaidWork(sender, msg.source_window_id)))
            return { recoverable: false, account_epoch: msg.account_epoch };
          await assertAccountEpoch(msg.account_epoch);
          const key = await paidImprovements.getRecoveryKey(msg, msg.account_epoch);
          await assertAccountEpoch(msg.account_epoch);
          return {
            recoverable: !!key,
            account_epoch: msg.account_epoch,
            ...(key ? { paid_recovery_key: key } : {}),
          };
        } catch {
          return { recoverable: false };
        }
      }

      case "IMPROVE_REQUEST": {
        // Paid receipts are acknowledged separately by the receiving surface.
        const recoveryKey = msg.payload.paid_recovery_key;
        const requirePaidContext = msg.payload.paid_context_required === true;
        if (recoveryKey !== undefined && (typeof recoveryKey !== "string" || !recoveryKey))
          throw new Error("Invalid paid recovery key");
        const requestKey = msg.payload.client_request_id ?? crypto.randomUUID();
        if (pendingRequests.has(requestKey)) throw new Error("Duplicate improve request");
        const owner = msg.payload.owner_required ? requestOwners.get(requestKey) : undefined;
        if (
          msg.payload.owner_required &&
          (!owner ||
            owner.started ||
            !ownsSender(owner, sender) ||
            (owner.recoveryInput &&
              (owner.recoveryInput.account_epoch !== (msg.payload.account_epoch ?? "") ||
                owner.recoveryInput.text !== msg.payload.text.trim() ||
                owner.recoveryInput.audience_mode !== (msg.payload.audience_mode ?? "ai") ||
                owner.recoveryInput.goal !== (msg.payload.goal ?? "general") ||
                owner.recoveryInput.paid_recovery_key !== recoveryKey ||
                (owner.recoveryInput.paid_context_required === true) !== requirePaidContext)) ||
            owner.controller.signal.aborted)
        )
          throw new Error("Improve request owner unavailable");
        if (owner) owner.started = true;
        const controller = owner?.controller ?? new AbortController();
        pendingRequests.set(requestKey, controller);
        const authEpoch = msg.payload.account_epoch ?? "";
        pendingRequestEpochs.set(requestKey, authEpoch);
        let contextIneligible: boolean | undefined;
        try {
          const allowPaid = await allowsPaidWork(sender, msg.source_window_id);
          if (BACKEND_MODE === "fastapi") contextIneligible = !allowPaid;
          await preparePortalView();
          await assertAccountEpoch(authEpoch);
          if ((recoveryKey || requirePaidContext) && (!allowPaid || BACKEND_MODE !== "fastapi"))
            throw new PaidRecoveryError("paid_recovery_window_unavailable");
          if (allowPaid) {
            let cancel: () => Promise<void>;
            if (owner?.recoverySnapshot) {
              const snapshot = await owner.recoverySnapshot;
              if ("error" in snapshot) throw snapshot.error;
              cancel = snapshot.cancel;
            } else if (owner && isExplicitlyCancelled(owner)) {
              // An old protocol claim supplied no original target. Never let a
              // cancelled claim discover and cancel a newer operation now.
              cancel = async () => {};
            } else {
              cancel = await paidImprovements.bindRecoveryCancellation(
                { ...msg.payload, text: msg.payload.text.trim() },
                authEpoch,
                recoveryKey,
              );
            }
            pendingPaidCancellations.set(requestKey, cancel);
            if (
              controller.signal.aborted &&
              controller.signal.reason?.message === USER_CANCELLED_IMPROVEMENT
            )
              await cancel();
          }
          controller.signal.throwIfAborted();
          if (BACKEND_MODE === "fastapi" && !recoveryKey) {
            await apiClient.promptInputLimit(true);
            try {
              apiClient.validateImproveInput(msg.payload.text);
            } catch (error) {
              if (
                !(error instanceof ApiError) ||
                error.status !== 422 ||
                !allowPaid ||
                !(await paidImprovements.hasRecovery(
                  { ...msg.payload, text: msg.payload.text.trim() },
                  authEpoch,
                ))
              )
                throw error;
            }
          }
          controller.signal.throwIfAborted();

          if (!allowPaid) await registerInstallation();
          const installationId = await getInstallationId();
          const trimmed = msg.payload.text.trim();

          if (!trimmed) {
            throw new Error("Prompt text is required");
          }

          if (await canTrackAnalytics()) {
            try {
              const promptEvent = await buildEvent(
                "prompt_submitted",
                {
                  prompt_length: trimmed.length,
                  site: msg.payload.site,
                  view_mode: msg.payload.analytics_context?.view_mode,
                },
                msg.payload.analytics_context?.source ?? "background",
                { promptSubmitted: true },
              );
              await enqueueEvent(promptEvent);

              const firstPrompt = await markFirstEvent(STORAGE_KEYS.FIRST_PROMPT_SUBMITTED_AT);
              if (firstPrompt.isFirst) {
                const firstPromptEvent = await buildEvent(
                  "first_prompt_submitted",
                  firstPrompt.timeSinceInstallMin !== undefined
                    ? {
                        time_since_install_min: firstPrompt.timeSinceInstallMin,
                        site: msg.payload.site,
                      }
                    : { site: msg.payload.site },
                  msg.payload.analytics_context?.source ?? "background",
                );
                await enqueueEvent(firstPromptEvent);
              }

              await incrementTotalUses();
              void flushAnalytics();
            } catch (analyticsError) {
              console.warn("Analytics failed during prompt_submitted tracking", analyticsError);
            }
          }

          controller.signal.throwIfAborted();
          const startedAt = Date.now();
          try {
            const result = await apiClient.improve(
              {
                text: trimmed,
                audience_mode: msg.payload.audience_mode,
                goal: msg.payload.goal,
                installation_id: installationId,
                client,
                client_version: clientVersion,
                site: msg.payload.site,
                page_url: msg.payload.page_url,
                client_ts: Date.now() / 1000,
              },
              controller.signal,
              typeof authEpoch === "string" ? authEpoch : "",
              {
                allowPaid,
                ...(allowPaid ? { beforeInstallation: registerInstallation } : {}),
                ...(recoveryKey ? { paidRecoveryKey: recoveryKey } : {}),
                ...(requirePaidContext ? { requirePaidContext: true } : {}),
              },
            );

            controller.signal.throwIfAborted();
            await withPortalAccountLock(() => assertAccountEpoch(authEpoch));
            controller.signal.throwIfAborted();
            if (result.rate_limit) {
              result.rate_limit.paid_context_ineligible = !allowPaid;
            }
            result.account_epoch = typeof authEpoch === "string" ? authEpoch : "";
            result.completed_at ??= Date.now();
            if (typeof result.latency_ms !== "number") {
              result.latency_ms = Date.now() - startedAt;
            }

            return {
              type: "IMPROVE_RESULT",
              payload: result,
              ...(!result.rate_limit && contextIneligible !== undefined
                ? { paid_context_ineligible: contextIneligible }
                : {}),
            };
          } catch (error: unknown) {
            if ((await canTrackAnalytics()) && error instanceof ApiError) {
              try {
                const apiErrorEvent = await buildEvent(
                  "api_error",
                  {
                    endpoint: "/v1/improve",
                    quota_source:
                      error.quota_source ??
                      error.request_quota_source ??
                      (["paid_operation_terminal", "paid_admission_refused"].includes(
                        error.code ?? "",
                      )
                        ? "paid"
                        : undefined),
                    status: error.status,
                    error_code: error.detail,
                    error_type:
                      error.status === 429
                        ? "rate_limit"
                        : error.status === 401 || error.status === 403
                          ? "auth"
                          : error.status >= 500
                            ? "upstream"
                            : error.status === 422
                              ? "validation"
                              : "unknown",
                  },
                  msg.payload.analytics_context?.source ?? "background",
                );
                await enqueueEvent(apiErrorEvent);
                void flushAnalytics().catch((analyticsError) => {
                  console.warn("Analytics failed during api_error tracking", analyticsError);
                });
              } catch (analyticsError) {
                console.warn("Analytics failed during api_error tracking", analyticsError);
              }
            }
            throw error;
          }
        } catch (error) {
          if (authEpoch !== undefined) {
            try {
              await withPortalAccountLock(() => assertAccountEpoch(authEpoch));
            } catch {
              return serializeBackgroundError(new DOMException("Account changed", "AbortError"));
            }
          }
          const response = serializeBackgroundError(error);
          if (response.error.kind === "aborted") return response;
          return {
            ...response,
            ...(contextIneligible === undefined
              ? {}
              : { paid_context_ineligible: contextIneligible }),
            ...(error instanceof ApiError && error.status === 429
              ? { account_epoch: authEpoch }
              : {}),
          };
        } finally {
          pendingRequests.delete(requestKey);
          pendingRequestEpochs.delete(requestKey);
          pendingPaidCancellations.delete(requestKey);
          // A connected view can still be resolving privacy for its verified
          // Cancel. Keep its exact snapshot until consumed or the port closes.
          if (
            owner &&
            requestOwners.get(requestKey) === owner &&
            (!owner.recoverySnapshot || owner.cancellation)
          )
            requestOwners.delete(requestKey);
        }
      }

      case "SHOW_QUOTA": {
        const epoch = msg.payload.account_epoch ?? msg.payload.result?.account_epoch ?? "";
        await assertAccountEpoch(epoch);
        if (!sender.tab) throw new Error("Quota window requires a source tab");
        await openQuotaWindow(
          msg.payload.original,
          msg.payload.result,
          sender.tab,
          msg.payload.goal,
          epoch,
          msg.payload.paid_refusal === true,
        );
        return { ok: true };
      }
      case "REQUEST_EMAIL_BONUS": {
        await requireEmailConsent();
        await registerInstallation();
        const installationId = await getInstallationId();
        await requireEmailConsent();
        return apiClient.requestEmailBonus(installationId, msg.email);
      }
      case "CONFIRM_EMAIL_BONUS": {
        await requireEmailConsent();
        await registerInstallation();
        const installationId = await getInstallationId();
        await requireEmailConsent();
        return apiClient.confirmEmailBonus(installationId, msg.code);
      }
      case "GET_LIMITS": {
        const epoch = msg.account_epoch;
        let contextIneligible: boolean | undefined;
        try {
          await preparePortalView();
          if (epoch !== undefined) await withPortalAccountLock(() => assertAccountEpoch(epoch));
          const allowPaid =
            msg.installation_only !== true && (await allowsPaidWork(sender, msg.source_window_id));
          if (msg.installation_only !== true) contextIneligible = !allowPaid;
          if (!allowPaid) await registerInstallation();
          const installationId = await getInstallationId();
          const rate_limit = await apiClient.limits(installationId, {
            allowPaid,
            ...(epoch === undefined ? {} : { accountEpoch: epoch }),
            ...(allowPaid ? { beforeInstallation: registerInstallation } : {}),
          });
          if (epoch !== undefined) await withPortalAccountLock(() => assertAccountEpoch(epoch));
          return {
            type: "LIMITS_RESULT",
            payload: {
              rate_limit: {
                ...rate_limit,
                paid_context_ineligible: msg.installation_only !== true && !allowPaid,
              },
            },
          };
        } catch (error) {
          // Failed installation counters can carry paid proof, so errors must
          // pass the same account boundary as successful replies.
          if (epoch !== undefined) {
            try {
              await withPortalAccountLock(() => assertAccountEpoch(epoch));
            } catch (accountError) {
              return serializeBackgroundError(accountError, "LIMITS_ERROR");
            }
          }
          return {
            ...serializeBackgroundError(error, "LIMITS_ERROR"),
            ...(contextIneligible === undefined
              ? {}
              : { paid_context_ineligible: contextIneligible }),
          };
        }
      }

      case "OPEN_AND_PASTE": {
        await assertAccountEpoch(msg.payload.account_epoch ?? "");
        const tab = await browser.tabs.create({ url: msg.payload.url });
        browser.tabs.onUpdated.addListener(function listener(tabId, info) {
          if (tabId === tab.id && info.status === "complete") {
            browser.tabs.onUpdated.removeListener(listener);
            browser.tabs.sendMessage(tabId, {
              type: "PASTE_TEXT",
              payload: { text: msg.payload.text, account_epoch: msg.payload.account_epoch ?? "" },
            });
          }
        });
        return { success: true };
      }
    }
  });

  browser.commands.onCommand.addListener(async (command, commandTab) => {
    if (command === "improve-active-field") {
      try {
        // Capture the command origin before account preparation can yield to a tab switch.
        const tab =
          commandTab ?? (await browser.tabs.query({ active: true, currentWindow: true }))[0];
        // Recover cold-start guest ownership before content captures composer text.
        const epoch = await preparePortalSelection();
        if (tab?.id) {
          await withPortalAccountLock(() => assertAccountEpoch(epoch));
          await browser.tabs.sendMessage(tab.id, {
            type: "IMPROVE_ACTIVE_FIELD",
            account_epoch: epoch,
          });
        }
      } catch {
        // Account custody can change while dispatching or validating the command.
      }
    }
  });
});

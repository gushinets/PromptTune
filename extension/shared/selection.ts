import { AUTH_EPOCH_KEY, assertAccountEpoch } from "./portal-session";
import { extractRateLimitResponse } from "./response-utils";
import type { RateLimitInfo } from "./types";
import browser from "webextension-polyfill";
import { ensureBrowserSessionId, getBrowserSessionId } from "./browser-target";
import { LIMITS, STORAGE_KEYS } from "./constants";
import {
  POPUP_DRAFT_PREFIX,
  POPUP_HANDOFF_KEY,
  setOptimizerHandoff,
  withOptimizerStorageLock,
  migrateLegacyPopupDraft,
  readLocalEntries,
  getPopupSessionDraftById,
  initializePopupSessionDraft,
  type PopupSessionDraft,
} from "./storage";
import { PANEL_HANDOFF_PREFIX } from "./panel-handoff";

export const SELECTION_MENU_ID = "optimize-selection";
export const SELECTION_CLEANUP_ALARM = "optimizer-selection-cleanup";
const SELECTION_KEY_PREFIX = "optimizer_selection_";

export interface PromptSelection {
  accountEpoch?: string;
  text: string;
  sourceTabId?: number;
  sourceSessionId?: string;
  draftSessionId?: string;
  draftCreatedAt?: number;
}

/** Open an isolated optimizer window without placing selected text in its URL. */
export async function openSelection(
  text: string,
  sourceTabId?: number,
  incognito = false,
  expectedAccountEpoch?: string,
): Promise<void> {
  // The optimizer persists drafts in shared local storage, so private selections cannot enter it.
  if (incognito) {
    await browser.windows.create({
      url: `${browser.runtime.getURL("popup.html")}?privateSelectionBlocked=1`,
      incognito: false,
      type: "popup",
      width: 380,
      height: 320,
    });
    return;
  }
  const accountEpoch =
    expectedAccountEpoch ??
    ((await browser.storage.local.get(AUTH_EPOCH_KEY))[AUTH_EPOCH_KEY] as string | undefined) ??
    "";
  const sourceSessionId = sourceTabId !== undefined ? await ensureBrowserSessionId() : undefined;
  const draftSessionId = crypto.randomUUID();
  const draftCreatedAt = Date.now();
  const key = `${SELECTION_KEY_PREFIX}${draftSessionId}`;
  await setOptimizerHandoff(key, {
    accountEpoch,
    text,
    sourceTabId,
    sourceSessionId,
    draftSessionId,
    draftCreatedAt,
    expiresAt: Date.now() + LIMITS.HANDOFF_TTL_MS,
  });
  try {
    await browser.windows.create({
      url: `${browser.runtime.getURL("popup.html")}?selection=${key}&session=${draftSessionId}`,
      type: "popup",
      width: 380,
      height: 660,
    });
  } catch (error) {
    await browser.storage.local.remove(key);
    throw error;
  }
}

/** Read the addressed payload; retain it until the initial draft is committed. */
export async function readSelection(search: string): Promise<PromptSelection | undefined> {
  const key = new URLSearchParams(search).get("selection");
  if (!key?.startsWith(SELECTION_KEY_PREFIX)) return;
  let value: (Partial<PromptSelection> & { expiresAt?: number }) | undefined;
  try {
    const data = await browser.storage.local.get(key);
    value = data[key] as typeof value;
  } catch {
    return;
  }
  if (!isLiveHandoff(value, Date.now()) || typeof value?.text !== "string" || !value.text.trim()) {
    await browser.storage.local.remove(key).catch(() => undefined);
    return;
  }
  try {
    await assertAccountEpoch(value.accountEpoch ?? "");
  } catch {
    return;
  }
  return {
    ...(typeof value.accountEpoch === "string" ? { accountEpoch: value.accountEpoch } : {}),
    text: value.text,
    ...(typeof value.draftSessionId === "string" ? { draftSessionId: value.draftSessionId } : {}),
    ...(typeof value.draftCreatedAt === "number" ? { draftCreatedAt: value.draftCreatedAt } : {}),
    sourceTabId: typeof value.sourceTabId === "number" ? value.sourceTabId : undefined,
    ...(typeof value.sourceSessionId === "string"
      ? { sourceSessionId: value.sourceSessionId }
      : {}),
  };
}

/** Stable identity shared by the URL loader and replacement-prompt recovery. */
export function getSelectionSessionId(search: string): string | undefined {
  const params = new URLSearchParams(search);
  const key = params.get("selection");
  if (!key?.startsWith(SELECTION_KEY_PREFIX)) return;
  const id = key.slice(SELECTION_KEY_PREFIX.length);
  if (!id || (params.has("session") && params.get("session") !== id)) return;
  return id;
}

/** Keep the session identity after its one-shot selection payload has been consumed. */
export async function loadSelectionSession(search: string): Promise<{
  initialSelection?: PromptSelection;
  initialDraft?: PopupSessionDraft;
  initialQuota?: RateLimitInfo;
  initialQuotaAccountEpoch?: string;
  quotaOnly?: boolean;
  quotaReturnTarget?: { tabId: number; sessionId: string };
}> {
  const params = new URLSearchParams(search);
  const privateQuotaLaunch = params.get("quota") === "1" && !params.has("selection");
  const tabId = Number(params.get("returnTab"));
  const returnTargetProps =
    params.get("quota") === "1" &&
    params.has("returnTab") &&
    Number.isSafeInteger(tabId) &&
    tabId >= 0 &&
    params.get("returnSession")
      ? { quotaReturnTarget: { tabId, sessionId: params.get("returnSession")! } }
      : {};
  const quotaOnlyProps = privateQuotaLaunch
    ? {
        quotaOnly: true,
        ...returnTargetProps,
      }
    : {};
  const quotaOnlyKey = params.get("quotaHandoff") ?? "";
  const quotaOnlyLaunch =
    params.get("quota") === "1" &&
    quotaOnlyKey.startsWith(SELECTION_KEY_PREFIX) &&
    quotaOnlyKey.length > SELECTION_KEY_PREFIX.length;
  const id = quotaOnlyLaunch
    ? quotaOnlyKey.slice(SELECTION_KEY_PREFIX.length)
    : getSelectionSessionId(search);
  if (!id) return quotaOnlyProps;
  const key = `${SELECTION_KEY_PREFIX}${id}`;
  const quotaHandoff =
    params.get("quota") === "1"
      ? await browser.storage.local
          .get(key)
          .then(async (data) => {
            const payload = data[key] as
              | {
                  quota?: unknown;
                  sourceSessionId?: string;
                  quotaOnly?: boolean;
                  accountEpoch?: string;
                }
              | undefined;
            if (!isLiveHandoff(payload, Date.now())) return null;
            const info = extractRateLimitResponse(payload?.quota);
            return info && payload?.sourceSessionId === (await getBrowserSessionId())
              ? {
                  info,
                  quotaOnly: payload?.quotaOnly === true,
                  accountEpoch: payload?.accountEpoch ?? "",
                }
              : null;
          })
          .catch(() => null)
      : null;
  const initialQuota = {
    ...(quotaHandoff
      ? { initialQuota: quotaHandoff.info, initialQuotaAccountEpoch: quotaHandoff.accountEpoch }
      : {}),
    ...returnTargetProps,
  };
  if (quotaOnlyLaunch || quotaHandoff?.quotaOnly) {
    await browser.storage.local.remove(key).catch(() => undefined);
    return { ...initialQuota, ...quotaOnlyProps };
  }
  const draft = await getPopupSessionDraftById(id).catch(() => null);
  if (draft) {
    await browser.storage.local.remove(key).catch(() => undefined);
    return { initialDraft: draft, ...initialQuota };
  }
  const selection = await readSelection(search);
  if (!selection) {
    const committed = await getPopupSessionDraftById(id).catch(() => null);
    return committed ? { initialDraft: committed, ...initialQuota } : {};
  }
  const initialSelection = {
    ...selection,
    draftSessionId: id,
    draftCreatedAt:
      typeof selection.draftCreatedAt === "number" && Number.isFinite(selection.draftCreatedAt)
        ? selection.draftCreatedAt
        : Date.now(),
  };
  try {
    const initial = await initializePopupSessionDraft({
      ...(selection.accountEpoch !== undefined ? { accountEpoch: selection.accountEpoch } : {}),
      draftSessionId: id,
      draftCreatedAt: initialSelection.draftCreatedAt,
      sourceTabId: selection.sourceTabId,
      sourceSessionId: selection.sourceSessionId,
      ...(selection.sourceTabId !== undefined
        ? {
            standaloneTarget: {
              tabId: selection.sourceTabId,
              sessionId: selection.sourceSessionId,
            },
          }
        : {}),
      activeTab: "improve",
      optimizer_screen: "input",
      original: selection.text,
      improved: "",
      changes: [],
      goal: null,
      lastRequestId: null,
      lastRequestContextKey: null,
      lastModel: null,
      lastLatencyMs: null,
      attemptN: 0,
    });
    await browser.storage.local.remove(key).catch(() => undefined);
    return initial.created
      ? { initialSelection, ...initialQuota }
      : { initialDraft: initial.draft, ...initialQuota };
  } catch {
    // The window remains usable; its payload stays available for reload/retry until expiry.
    return { initialSelection, ...initialQuota };
  }
}

/** Expired and legacy handoffs must never be restored or retained indefinitely. */
function isLiveHandoff(value: unknown, now: number): boolean {
  if (!value || typeof value !== "object") return false;
  const expiresAt = (value as { expiresAt?: unknown }).expiresAt;
  return typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > now;
}

/** Remove expired handoffs and drafts while preserving live sessions and library entries. */
export async function cleanupExpiredHandoffs(): Promise<void> {
  await withOptimizerStorageLock(async () => {
    const data = await readLocalEntries(
      (key) =>
        key.startsWith(SELECTION_KEY_PREFIX) ||
        key.startsWith(PANEL_HANDOFF_PREFIX) ||
        key === POPUP_HANDOFF_KEY ||
        key.startsWith(`${POPUP_HANDOFF_KEY}_`) ||
        key.startsWith(POPUP_DRAFT_PREFIX) ||
        key === STORAGE_KEYS.POPUP_SESSION_DRAFT,
    );
    await migrateLegacyPopupDraft(data);
    const now = Date.now();
    const staleKeys = Object.keys(data).filter(
      (key) =>
        ((key.startsWith(SELECTION_KEY_PREFIX) ||
          key.startsWith(PANEL_HANDOFF_PREFIX) ||
          key === POPUP_HANDOFF_KEY ||
          key.startsWith(`${POPUP_HANDOFF_KEY}_`)) &&
          !isLiveHandoff(data[key], now)) ||
        ((key.startsWith(POPUP_DRAFT_PREFIX) || key === STORAGE_KEYS.POPUP_SESSION_DRAFT) &&
          (!data[key] ||
            typeof data[key] !== "object" ||
            typeof (data[key] as { updatedAt?: unknown }).updatedAt !== "number" ||
            !Number.isFinite((data[key] as { updatedAt: number }).updatedAt) ||
            now - (data[key] as { updatedAt: number }).updatedAt > LIMITS.POPUP_SESSION_TTL_MS)),
    );
    if (staleKeys.length) await browser.storage.local.remove(staleKeys);
  });
}

/** Ensure cleanup survives background worker suspension without resetting an existing alarm. */
export async function ensureSelectionCleanupAlarm(): Promise<void> {
  if (!(await browser.alarms.get(SELECTION_CLEANUP_ALARM))) {
    await browser.alarms.create(SELECTION_CLEANUP_ALARM, { periodInMinutes: 1 });
  }
}

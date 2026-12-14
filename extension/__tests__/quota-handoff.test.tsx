import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { AccountBoundary } from "@shared/account-boundary";
import { App } from "../entrypoints/popup/App";
import { openQuotaWindow } from "../shared/quota-window";
import { loadSelectionSession } from "../shared/selection";
import { AUTH_EPOCH_KEY } from "../shared/portal-session";
import { setPopupSessionDraft } from "../shared/storage";
import { SidepanelApp } from "../entrypoints/sidepanel/SidepanelApp";
import {
  openOptimizerPanel,
  confirmPanelHandoff,
  type OpenOptimizerPanel,
} from "../shared/panel-handoff";

let state: Record<string, unknown>, host: HTMLDivElement, root: Root;
const quota = {
  remaining: 0,
  total: 50,
  pending_improvements: 0,
  exhausted: true,
  bonus_claimed: false,
  email_verified: false,
  next_reset_at: "2027-01-05T21:00:00Z",
  per_day_remaining: 0,
  per_day_total: 50,
  per_minute_remaining: 9,
  per_minute_total: 10,
};
beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(window, "close").mockImplementation(() => {});
  state = { installation_id: "i", audience_mode: "ai", library: [] };
  vi.mocked(browser.storage.local.get).mockImplementation(async () => ({ ...state }));
  vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
    Object.assign(state, values);
  });
  vi.mocked(browser.storage.local.remove).mockImplementation(async (keys) => {
    for (const key of [keys].flat()) delete state[key];
  });
  vi.mocked(browser.storage.session.get).mockResolvedValue({
    optimizer_browser_session: "test-session",
  });
  vi.mocked(browser.runtime.getManifest).mockReturnValue({ version: "0.1.0" } as never);
  vi.mocked(browser.runtime.getURL).mockImplementation((path) => path);
  vi.mocked(browser.windows.create).mockResolvedValue({ id: 7 } as never);
  vi.mocked(browser.tabs.query).mockResolvedValue([]);
  vi.mocked(browser.tabs.get).mockResolvedValue({ id: 42, url: "https://chatgpt.com" } as never);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  window.history.replaceState({}, "", "/");
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function loadHotkeyQuotaWindow(incognito = false) {
  await openQuotaWindow("Rejected hotkey prompt", undefined, { id: 42, incognito } as never);
  const options = vi.mocked(browser.windows.create).mock.calls.at(-1)![0]!;
  const search = new URL(String(options.url), "https://extension.test").search;
  window.history.replaceState({}, "", `/popup.html${search}`);
  return loadSelectionSession(search);
}

function deferLimits() {
  const replies: ((value: unknown) => void)[] = [];
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
    const { type } = raw as { type: string };
    if (type === "AUTH_STATUS") return { enabled: true, signedIn: false, pending: false };
    if (type === "GET_LIMITS") return new Promise((resolve) => replies.push(resolve));
    return { ok: true };
  });
  return replies;
}

const exhaustedInstallation = { ...quota, quota_source: "installation" };

it.each(["new draft", "restored guest result", "restored paid result", "private"] as const)(
  "opens the guest offer after a delayed hotkey refusal lookup with %s",
  async (launch) => {
    const restoresResult = launch === "restored guest result" || launch === "restored paid result";
    if (restoresResult) {
      await setPopupSessionDraft({
        draftSessionId: "previous",
        draftCreatedAt: Date.now(),
        audienceMode: "ai",
        optimizer_screen: "result",
        activeTab: "improve",
        original: "Previous prompt",
        improved: "Previous result",
        changes: [],
        goal: "general",
        resultQuotaSource: launch === "restored paid result" ? "paid" : "installation",
        lastRequestId: "previous",
        lastRequestContextKey: "ai|general|Previous prompt",
        lastModel: null,
        lastLatencyMs: null,
        attemptN: 1,
        resultCompletedAt: Date.now(),
      });
    }
    const replies = deferLimits();
    const session = await loadHotkeyQuotaWindow(launch === "private");
    expect(session.initialQuota).toBeUndefined();
    expect(session.initialDraft?.improved).toBe(
      restoresResult ? "Previous result" : launch === "new draft" ? "" : undefined,
    );
    await act(async () => root.render(<App {...session} />));
    if (restoresResult)
      expect(host.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe(
        "Previous result",
      );
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => replies[0]!({ rate_limit: exhaustedInstallation }));
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain(
      "Get 50 more improvements?",
    );
  },
);

it.each([false, true])("keeps the launch offer through an auth retry (focus=%s)", async (focus) => {
  const replies = deferLimits();
  const session = await loadHotkeyQuotaWindow();
  await act(async () => root.render(<App {...session} />));
  await act(async () =>
    replies[0]!({
      type: "LIMITS_ERROR",
      error: { kind: "api", status: 401, detail: "Unauthorized", package_recheck_required: true },
    }),
  );
  expect(replies).toHaveLength(2);
  if (focus) {
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(replies).toHaveLength(3);
    await act(async () => replies[1]!({ rate_limit: exhaustedInstallation }));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  }
  await act(async () => replies.at(-1)!({ rate_limit: exhaustedInstallation }));
  expect(host.querySelector('[role="dialog"]')).not.toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
  await act(async () => window.dispatchEvent(new Event("focus")));
  await act(async () => replies.at(-1)!({ rate_limit: exhaustedInstallation }));
  expect(host.querySelector('[role="dialog"]')).toBeNull();
});

it("keeps the offer on an explicit retry after the launch lookup fails", async () => {
  const replies = deferLimits();
  const session = await loadHotkeyQuotaWindow();
  await act(async () => root.render(<App {...session} />));
  await act(async () =>
    replies[0]!({ type: "LIMITS_ERROR", error: { kind: "api", status: 503, detail: "Offline" } }),
  );
  const retry = [...host.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Retry limits"),
  );
  expect(retry).toBeDefined();
  await act(async () => retry!.click());
  expect(replies).toHaveLength(2);
  await act(async () => replies[1]!({ rate_limit: exhaustedInstallation }));
  expect(host.querySelector('[role="dialog"]')).not.toBeNull();
});

it("does not revive a regular hotkey offer when the launch draft belongs to the old account", async () => {
  const replies = deferLimits();
  await loadHotkeyQuotaWindow();
  state[AUTH_EPOCH_KEY] = "new-account";
  const load = async () => <App {...await loadSelectionSession(window.location.search)} />;
  await act(async () => root.render(<AccountBoundary load={load} />));
  await act(async () => replies[0]!({ rate_limit: exhaustedInstallation }));
  expect(host.textContent).not.toContain("Rejected hotkey prompt");
  expect(host.querySelector('[role="dialog"]')).toBeNull();
});

it.each(
  [
    { outcome: "available", first: { remaining: 1, per_day_remaining: 1 } },
    { outcome: "reserved", first: { pending_improvements: 1, exhausted: false } },
    { outcome: "temporarily unavailable capacity", first: { exhausted: false } },
    { outcome: "claimed bonus", first: { bonus_claimed: true } },
    { outcome: "paid exhaustion", first: { quota_source: "paid" } },
  ].flatMap((entry) => [false, true].map((incognito) => ({ ...entry, incognito }))),
)(
  "does not open a launch offer after first observing $outcome (private=$incognito)",
  async ({ first, incognito }) => {
    const replies = deferLimits();
    const session = await loadHotkeyQuotaWindow(incognito);
    await act(async () => root.render(<App {...session} />));
    await act(async () => replies[0]!({ rate_limit: { ...exhaustedInstallation, ...first } }));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () => replies[1]!({ rate_limit: exhaustedInstallation }));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  },
);

it("retires the launch offer once the user edits the restored prompt", async () => {
  const replies = deferLimits();
  const session = await loadHotkeyQuotaWindow();
  await act(async () => root.render(<App {...session} />));
  await act(async () => {
    const prompt = host.querySelector<HTMLTextAreaElement>(".original-textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      prompt,
      "New user prompt",
    );
    prompt.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => replies[0]!({ rate_limit: exhaustedInstallation }));
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(host.querySelector(".btn-upgrade")).not.toBeNull();
});

it("keeps a late launch snapshot silent after a new paid Improve starts", async () => {
  const replies = deferLimits();
  const respond = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
    if ((raw as { type: string }).type === "IMPROVE_REQUEST")
      return {
        request_id: "new-paid-result",
        improved_text: "New paid result",
        paid_receipt: {
          journal_key: "journal",
          idempotency_key: "key",
          operation_id: "new-paid-result",
        },
      };
    return respond(raw);
  });
  const session = await loadHotkeyQuotaWindow();
  await act(async () => root.render(<App {...session} />));
  await act(async () => host.querySelector<HTMLButtonElement>(".btn-improve")!.click());
  expect(host.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe(
    "New paid result",
  );
  expect(replies).toHaveLength(2);
  await act(async () => replies[0]!({ rate_limit: exhaustedInstallation }));
  await act(async () => replies[1]!({ rate_limit: exhaustedInstallation }));
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(host.querySelector(".btn-upgrade")).not.toBeNull();
});

it.each(
  (["refusal", "receipt", "exhausted paid quota"] as const).flatMap((outcome) =>
    [false, true].map((incognito) => ({ outcome, incognito })),
  ),
)(
  "keeps the automatic email offer closed for a hotkey $outcome (private=$incognito)",
  async ({ outcome, incognito }) => {
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      if ((raw as { type: string }).type === "GET_LIMITS") return { rate_limit: quota };
      return { ok: true };
    });
    const result =
      outcome === "refusal"
        ? undefined
        : {
            request_id: "paid-result",
            improved_text: "Delivered paid result",
            paid_receipt: {
              journal_key: "journal",
              idempotency_key: "key",
              operation_id: "paid-result",
            },
            rate_limit: {
              ...quota,
              quota_source: outcome === "receipt" ? ("installation" as const) : ("paid" as const),
            },
          };
    await openQuotaWindow(
      "Original",
      result,
      { id: 42, incognito } as never,
      "general",
      "",
      outcome === "refusal",
    );
    const options = vi.mocked(browser.windows.create).mock.calls.at(-1)![0]!;
    const search = new URL(String(options.url), "https://extension.test").search;
    window.history.replaceState({}, "", `/popup.html${search}`);
    const session = await loadSelectionSession(search);
    await act(async () => root.render(<App {...session} />));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    if (outcome === "receipt") expect(session.initialQuota).toBeUndefined();
    if (!incognito && result)
      expect(host.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe(
        result.improved_text,
      );
  },
);

it.each(["slow", "failed"])(
  "shows the hotkey's offer immediately from the successful response while quota refresh is %s",
  async (mode) => {
    let release!: (value: unknown) => void;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
      if ((message as { type?: string }).type === "GET_LIMITS") {
        if (mode === "failed") throw new Error("Failed to fetch");
        return new Promise((resolve) => {
          release = resolve;
        });
      }
      return { ok: true };
    });
    await openQuotaWindow(
      "Original",
      { request_id: "last", improved_text: "Final hotkey result", rate_limit: quota },
      { id: 42 } as never,
    );
    const options = vi.mocked(browser.windows.create).mock.calls.at(-1)![0]!;
    const session = await loadSelectionSession(
      new URL(String(options.url), "https://extension.test").search,
    );
    expect(session).toMatchObject({ initialQuota: quota });
    await act(async () => root.render(<App {...session} />));
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain(
      "Get 50 more improvements?",
    );
    expect((host.querySelector(".improved-textarea") as HTMLTextAreaElement)?.value).toBe(
      "Final hotkey result",
    );
    if (mode === "slow") {
      await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
      await act(async () => release(quota));
      expect(host.querySelector('[role="dialog"]')).toBeNull();
      expect(
        [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("Copy"))
          ?.disabled,
      ).toBe(false);
    }
  },
);

it.each([
  { mode: "expired", incognito: false },
  { mode: "other-session", incognito: false },
  { mode: "expired", incognito: true },
  { mode: "other-session", incognito: true },
])(
  "does not seed a quota snapshot that is $mode (private=$incognito)",
  async ({ mode, incognito }) => {
    vi.useFakeTimers();
    try {
      await openQuotaWindow(
        "Original",
        { request_id: "last", improved_text: "Final result", rate_limit: quota },
        { id: 42, incognito } as never,
      );
      const options = vi.mocked(browser.windows.create).mock.calls.at(-1)![0]!;
      if (mode === "expired") vi.advanceTimersByTime(5 * 60 * 1000 + 1);
      else
        vi.mocked(browser.storage.session.get).mockResolvedValue({
          optimizer_browser_session: "other-session",
        });
      const session = await loadSelectionSession(
        new URL(String(options.url), "https://extension.test").search,
      );
      expect(session.initialQuota).toBeUndefined();
      expect(session.initialDraft?.improved).toBe(incognito ? undefined : "Final result");
    } finally {
      vi.useRealTimers();
    }
  },
);

it.each(["slow", "failed"])(
  "seeds private quota without page text when refresh is %s",
  async (mode) => {
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
      if ((message as { type?: string }).type === "GET_LIMITS") {
        if (mode === "failed") throw new Error("Failed to fetch");
        return new Promise(() => {});
      }
      return { ok: true };
    });
    await openQuotaWindow(
      "Private original",
      {
        request_id: "private-request",
        improved_text: "Private result",
        rate_limit: { ...quota, email: "excluded@example.com" },
      },
      { id: 42, incognito: true } as never,
    );
    const writes = JSON.stringify(vi.mocked(browser.storage.local.set).mock.calls);
    expect(writes).not.toContain("Private original");
    expect(writes).not.toContain("Private result");
    expect(writes).not.toContain("private-request");
    expect(writes).not.toContain("excluded@example.com");
    expect(writes).not.toContain("sourceTabId");
    expect(Object.keys(state).some((key) => key.startsWith("optimizer_draft_"))).toBe(false);
    const options = vi.mocked(browser.windows.create).mock.calls.at(-1)![0]!;
    const search = new URL(String(options.url), "https://extension.test").search;
    window.history.replaceState({}, "", `/popup.html${search}`);
    const session = await loadSelectionSession(window.location.search);
    expect(session).toMatchObject({ initialQuota: quota, quotaOnly: true });
    expect(await loadSelectionSession(search)).toMatchObject({ quotaOnly: true });
    expect((await loadSelectionSession(search)).initialQuota).toBeUndefined();
    await act(async () => root.render(<App {...session} />));
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain(
      "Get 50 more improvements?",
    );
    expect(host.textContent).not.toContain("Private original");
    expect(host.textContent).not.toContain("Private result");
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    expect(host.querySelector(".error-toast")).toBeNull();
  },
);

it("shows the private renewal date after the bonus when refresh fails", async () => {
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
    if ((message as { type?: string }).type === "GET_LIMITS") throw new Error("offline");
    return { ok: true };
  });
  const claimed = { ...quota, bonus_claimed: true, email_verified: true };
  await openQuotaWindow(
    "Private original",
    {
      request_id: "private-request",
      improved_text: "Private result",
      rate_limit: claimed,
    },
    { id: 42, incognito: true } as never,
  );
  const options = vi.mocked(browser.windows.create).mock.calls.at(-1)![0]!;
  const search = new URL(String(options.url), "https://extension.test").search;
  window.history.replaceState({}, "", `/popup.html${search}`);
  const session = await loadSelectionSession(window.location.search);
  expect(session).toMatchObject({ initialQuota: claimed, quotaOnly: true });
  await act(async () => root.render(<App {...session} />));
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(host.querySelector(".upgrade-banner")?.textContent).toContain("2027");
  expect(host.querySelector(".error-toast")).toBeNull();
});

it("removes the private quota handoff when its window cannot open", async () => {
  vi.mocked(browser.windows.create).mockRejectedValueOnce(new Error("window unavailable"));
  await expect(
    openQuotaWindow(
      "Private original",
      {
        request_id: "private-request",
        improved_text: "Private result",
        rate_limit: quota,
      },
      { id: 42, incognito: true } as never,
    ),
  ).rejects.toThrow("window unavailable");
  expect(Object.keys(state).some((key) => key.startsWith("optimizer_selection_"))).toBe(false);
});

it("keeps private quota windows out of regular drafts and returns to their source tab", async () => {
  await setPopupSessionDraft({
    draftSessionId: "regular",
    draftCreatedAt: Date.now(),
    activeTab: "improve",
    original: "Regular prompt",
    improved: "Unrelated regular result",
    changes: [],
    goal: "general",
    lastRequestId: "regular",
    lastRequestContextKey: null,
    lastModel: null,
    lastLatencyMs: null,
    attemptN: 1,
  });
  const before = JSON.stringify(state);
  const close = vi.spyOn(window, "close").mockImplementation(() => {});
  Object.assign(browser.tabs, { update: vi.fn().mockResolvedValue({}) });
  Object.assign(browser.windows, { update: vi.fn().mockResolvedValue({}) });
  vi.mocked(browser.tabs.get).mockResolvedValue({ id: 42, windowId: 9, incognito: true } as never);
  vi.mocked(browser.runtime.sendMessage).mockRejectedValue(new Error("offline"));
  await openQuotaWindow(
    "Private original",
    { request_id: "private", improved_text: "Private result", rate_limit: quota },
    { id: 42, incognito: true } as never,
  );
  const options = vi.mocked(browser.windows.create).mock.calls.at(-1)![0]!;
  const session = await loadSelectionSession(
    new URL(String(options.url), "https://extension.test").search,
  );
  await act(async () => root.render(<App {...session} />));
  expect(host.querySelector(".improved-textarea")).toBeNull();
  expect(host.querySelector("textarea")).toBeNull();
  expect(JSON.stringify(state)).toBe(before);
  await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
  expect(browser.tabs.update).toHaveBeenCalledWith(42, { active: true });
  expect(browser.windows.update).toHaveBeenCalledWith(9, { focused: true });
  expect(close).toHaveBeenCalledOnce();
});

it.each([
  { scenario: "monthly renewal", remaining: 50, bonus_claimed: false },
  { scenario: "bonus claimed elsewhere", remaining: 0, bonus_claimed: true },
])("closes a private bonus offer after $scenario", async (fresh) => {
  let release!: (value: unknown) => void;
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
    if ((message as { type?: string }).type === "GET_LIMITS")
      return new Promise((resolve) => {
        release = resolve;
      });
    return { ok: true };
  });
  await act(async () => root.render(<App quotaOnly initialQuota={quota} />));
  expect(host.querySelector('[role="dialog"]')).not.toBeNull();
  await act(async () =>
    release({
      ...quota,
      remaining: fresh.remaining,
      per_day_remaining: fresh.remaining,
      bonus_claimed: fresh.bonus_claimed,
    }),
  );
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(host.querySelector(".btn-upgrade")).toBeNull();
});

it("shows the Moscow renewal day when the browser's default timezone is New York", async () => {
  const formatDate = Date.prototype.toLocaleDateString;
  vi.spyOn(Date.prototype, "toLocaleDateString").mockImplementation(function (
    this: Date,
    locales,
    options,
  ) {
    return formatDate.call(this, locales ?? "en-US", { timeZone: "America/New_York", ...options });
  });
  vi.mocked(browser.runtime.sendMessage).mockRejectedValue(new Error("offline"));
  await act(async () =>
    root.render(<App quotaOnly initialQuota={{ ...quota, bonus_claimed: true }} />),
  );
  expect(host.querySelector(".upgrade-banner")?.textContent).toContain("1/6/2027");
});

it.each(
  [
    { binding: "unbound toolbar", previous: {}, target: 42 },
    {
      binding: "standalone target",
      previous: { standaloneTarget: { tabId: 99, sessionId: "test-session" } },
      target: 99,
    },
    {
      binding: "source tab",
      previous: { sourceTabId: 99, sourceSessionId: "test-session" },
      target: 99,
    },
  ].flatMap((entry) => [false, true].map((viaPanel) => ({ ...entry, viaPanel }))),
)(
  "inserts a restored result with $binding into the correct tab (viaPanel=$viaPanel)",
  async ({ previous, target, viaPanel }) => {
    await setPopupSessionDraft({
      draftSessionId: "toolbar",
      draftCreatedAt: Date.now(),
      audienceMode: "ai",
      optimizer_screen: "result",
      activeTab: "improve",
      original: "Toolbar prompt",
      improved: "Toolbar result",
      changes: [],
      goal: "general",
      result_context: { mode: "ai", goal: "general" },
      lastRequestId: "toolbar",
      lastRequestContextKey: "ai|general|Toolbar prompt",
      lastModel: null,
      lastLatencyMs: null,
      attemptN: 1,
      ...previous,
    });
    const sessionState: Record<string, unknown> = { optimizer_browser_session: "test-session" };
    vi.mocked(browser.storage.session.get).mockImplementation(async () => ({ ...sessionState }));
    vi.mocked(browser.storage.session.set).mockImplementation(async (values) => {
      Object.assign(sessionState, values);
    });
    vi.mocked(browser.storage.session.remove).mockImplementation(async (keys) => {
      for (const key of [keys].flat()) delete sessionState[key];
    });
    Object.assign(browser, { sidePanel: { open: vi.fn().mockResolvedValue(undefined) } });
    vi.mocked(browser.windows.getCurrent).mockResolvedValue({ id: 7 } as never);
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const msg = raw as { type?: string; windowId: number; id: string };
      if (msg.type === "GET_LIMITS") return quota;
      if (msg.type === "OPEN_OPTIMIZER_PANEL") return openOptimizerPanel(raw as OpenOptimizerPanel);
      if (msg.type === "CONFIRM_PANEL_HANDOFF") return confirmPanelHandoff(msg.windowId, msg.id);
      return { ok: true };
    });
    vi.mocked(browser.tabs.sendMessage).mockResolvedValue({ success: true });
    vi.mocked(browser.tabs.get).mockImplementation(
      async (id) => ({ id, windowId: 7, url: "https://chatgpt.com" }) as never,
    );
    vi.mocked(browser.tabs.query).mockResolvedValue([{ id: 7, url: "popup.html" }] as never);
    for (const tabId of [11, 42]) {
      await openQuotaWindow("Rejected hotkey", undefined, { id: tabId } as never);
      const options = vi.mocked(browser.windows.create).mock.calls.at(-1)![0]!;
      const search = new URL(String(options.url), "https://extension.test").search;
      window.history.replaceState({}, "", `/popup.html${search}`);
      const session = await loadSelectionSession(search);
      await act(async () => root.render(<App {...session} />));
      await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
      if (tabId === 11) {
        if (viaPanel) {
          await act(async () =>
            host.querySelector<HTMLButtonElement>(".layout-toggle-btn")!.click(),
          );
          expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
            expect.objectContaining({ type: "OPEN_OPTIMIZER_PANEL" }),
          );
          await act(async () => root.unmount());
          root = createRoot(host);
          window.history.replaceState({}, "", "/sidepanel.html");
          vi.mocked(browser.tabs.get).mockClear();
          await act(async () => root.render(<SidepanelApp />));
          expect(host.querySelector(".result-screen")?.textContent).toContain("Toolbar result");
          expect(browser.tabs.get).toHaveBeenCalledWith(target === 42 ? 11 : target);
        }
        // The first window is closed without inserting; its autosave must not bind the result.
        await act(async () => root.unmount());
        root = createRoot(host);
      }
    }
    const insert = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "Insert",
    )!;
    await act(async () => insert.click());
    expect(browser.tabs.sendMessage).toHaveBeenCalledWith(target, {
      type: "PASTE_TEXT",
      payload: { text: "Toolbar result", account_epoch: "" },
    });
  },
);

it.each(
  ["account-a", "account-b"].flatMap((currentEpoch) =>
    [false, true].map((online) => ({ currentEpoch, online })),
  ),
)(
  "keeps quota handoff custody when opened by $currentEpoch (online=$online)",
  async ({ currentEpoch, online }) => {
    state.portal_auth_epoch = "account-a";
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
      if ((message as { type?: string }).type === "GET_LIMITS") {
        if (online) return { rate_limit: exhaustedInstallation };
        throw new Error("offline");
      }
      return { ok: true };
    });
    await openQuotaWindow(
      "private",
      { rate_limit: quota } as never,
      { incognito: true } as never,
      "general",
      "account-a",
    );
    const options = vi.mocked(browser.windows.create).mock.calls.at(-1)![0]!;
    const session = await loadSelectionSession(
      new URL(String(options.url), "https://extension.test").search,
    );
    expect(session).toMatchObject({ initialQuotaAccountEpoch: "account-a" });
    state.portal_auth_epoch = currentEpoch;
    await act(async () =>
      root.render(
        <AccountBoundary>
          <App {...session} />
        </AccountBoundary>,
      ),
    );
    if (currentEpoch === "account-a") {
      expect(host.querySelector('[role="dialog"]')?.textContent).toContain(
        "Get 50 more improvements?",
      );
    } else {
      expect(host.querySelector('[role="dialog"]')).toBeNull();
      const manualOffer = host.querySelector<HTMLButtonElement>(".btn-upgrade");
      if (online) {
        expect(manualOffer).not.toBeNull();
        await act(async () => manualOffer!.click());
        expect(host.querySelector('[role="dialog"]')).not.toBeNull();
      } else {
        expect(manualOffer).toBeNull();
      }
    }
  },
);

it.each(["committed", "delayed", "failed"])(
  "acknowledges a quota-window paid result only after its matching draft is %s",
  async (mode) => {
    const receipt = {
      journal_key: "paid_operation_owner_input",
      idempotency_key: "last-key",
      operation_id: "paid-last",
    };
    vi.mocked(browser.runtime.sendMessage).mockResolvedValue({ ok: true });
    await openQuotaWindow(
      "Original",
      {
        request_id: "paid-last",
        improved_text: "Paid last result",
        paid_receipt: receipt,
        rate_limit: quota,
      },
      { id: 42, incognito: false } as never,
    );
    expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "ACK_PAID_RESULT" }),
    );
    const options = vi.mocked(browser.windows.create).mock.calls.at(-1)![0]!;
    const session = await loadSelectionSession(
      new URL(String(options.url), "https://extension.test").search,
    );
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const write = vi.mocked(browser.storage.local.set).getMockImplementation()!;
    vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
      if (
        Object.values(values).some(
          (value) => (value as { improved?: string })?.improved === "Paid last result",
        )
      ) {
        if (mode === "failed") throw new Error("draft failed");
        if (mode === "delayed") await gate;
      }
      return write(values);
    });
    const ack = () =>
      vi
        .mocked(browser.runtime.sendMessage)
        .mock.calls.filter(([msg]) => (msg as { type: string }).type === "ACK_PAID_RESULT");
    await act(async () => root.render(<App {...session} />));
    expect((host.querySelector(".improved-textarea") as HTMLTextAreaElement).value).toBe(
      "Paid last result",
    );
    if (mode !== "committed") expect(ack()).toHaveLength(0);
    if (mode === "delayed") await act(async () => release());
    if (mode !== "failed")
      expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
        type: "ACK_PAID_RESULT",
        account_epoch: "",
        receipt,
      });
  },
);

it("retains the paid receipt without acknowledging when quota-window creation fails", async () => {
  const receipt = {
    journal_key: "paid_operation_owner_input",
    idempotency_key: "last-key",
    operation_id: "paid-last",
  };
  vi.mocked(browser.windows.create).mockRejectedValueOnce(new Error("window unavailable"));
  await expect(
    openQuotaWindow(
      "Original",
      {
        request_id: "paid-last",
        improved_text: "Paid last result",
        paid_receipt: receipt,
        rate_limit: quota,
      },
      { id: 42, incognito: false } as never,
    ),
  ).rejects.toThrow("window unavailable");
  expect(Object.values(state)).toContainEqual(
    expect.objectContaining({
      paidReceipt: receipt,
      lastRequestId: "paid-last",
      improved: "Paid last result",
    }),
  );
  expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
    expect.objectContaining({ type: "ACK_PAID_RESULT" }),
  );
});

it.each(["installation", "paid"] as const)(
  "retains %s result provenance through the hotkey quota window",
  async (quota_source) => {
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      if ((raw as { type: string }).type === "GET_LIMITS") return { rate_limit: quota };
      return { ok: true };
    });
    await openQuotaWindow(
      "Original",
      {
        request_id: "hotkey-result",
        improved_text: "Hotkey result",
        rate_limit: { ...quota, quota_source },
        ...(quota_source === "paid"
          ? {
              paid_receipt: {
                journal_key: "journal",
                idempotency_key: "key",
                operation_id: "hotkey-result",
              },
            }
          : {}),
      },
      { id: 42 } as never,
    );
    const options = vi.mocked(browser.windows.create).mock.calls.at(-1)![0]!;
    const session = await loadSelectionSession(
      new URL(String(options.url), "https://extension.test").search,
    );
    expect(session.initialDraft?.resultQuotaSource).toBe(quota_source);
    await act(async () => root.render(<App {...session} />));
    const close = host.querySelector<HTMLButtonElement>("[data-close]");
    if (close) await act(async () => close.click());
    const clipboard = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal(
      "navigator",
      Object.assign(Object.create(navigator), { clipboard: { writeText: clipboard } }),
    );
    const copy = [...host.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Copy"),
    );
    expect(copy).toBeDefined();
    await act(async () => copy!.click());
    expect(clipboard).toHaveBeenCalledWith("Hotkey result");
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "TRACK_EVENT",
        payload: expect.objectContaining({
          name: "result_copied",
          properties: expect.objectContaining({ quota_source }),
        }),
      }),
    );
  },
);

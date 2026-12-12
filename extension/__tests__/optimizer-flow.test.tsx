import { openOptimizerPanel, type OpenOptimizerPanel } from "../shared/panel-handoff";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { App } from "../entrypoints/popup/App";
import type { PopupSessionDraft } from "../shared/storage";

let root: Root;
let host: HTMLDivElement;
async function typeOriginal(value: string) {
  await act(async () => {
    const field = host.querySelector(".original-textarea") as HTMLTextAreaElement;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      field,
      value,
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function button(label: string) {
  const result =
    label === "Improve"
      ? host.querySelector<HTMLButtonElement>(".btn-improve")
      : Array.from(host.querySelectorAll("button")).find((item) =>
          item.textContent?.includes(label),
        );
  if (!result) throw new Error(`Missing action ${label}`);
  return result;
}
async function click(label: string) {
  await act(async () => {
    button(label).click();
  });
}
beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(browser.storage.session.set).mockResolvedValue(undefined);
  vi.mocked(browser.storage.session.remove).mockResolvedValue(undefined);
  vi.mocked(browser.storage.session.get).mockResolvedValue({
    optimizer_browser_session: "test-session",
  });
  vi.mocked(browser.tabs.query).mockResolvedValue([]);
  vi.mocked(browser.tabs.get).mockResolvedValue({ id: 42, url: "https://example.com" } as never);
  vi.mocked(browser.storage.local.set).mockResolvedValue(undefined);
  vi.mocked(browser.storage.local.remove).mockResolvedValue(undefined);
  vi.mocked(browser.runtime.getManifest).mockReturnValue({ version: "0.1.0" } as ReturnType<
    typeof browser.runtime.getManifest
  >);
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    installation_id: "i",
    audience_mode: "ai",
    library: [],
  });
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) => {
    if ((message as { type?: string }).type === "GET_PROMPT_LIMIT")
      return { max_chars: 30000, fallback: false };
    return { ok: true };
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<App />);
  });
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([
  ["popup", "explicit"],
  ["sidepanel", "explicit"],
  ["popup", "legacy"],
  ["sidepanel", "legacy"],
] as const)(
  "restores and saves a transferred draft despite an audience-mode read failure (%s, %s mode)",
  async (viewMode, modeSource) => {
    const draft: PopupSessionDraft = {
      draftSessionId: "transferred-result",
      draftCreatedAt: Date.now(),
      sourceTabId: 42,
      sourceSessionId: "test-session",
      audienceMode: "ai",
      optimizer_screen: "result",
      result_context: { mode: "ai", goal: "general" },
      activeTab: "improve",
      original: "Transferred original",
      improved: "Transferred result",
      changes: ["Preserved change"],
      goal: "general",
      goalIsUserSelected: true,
      lastRequestId: "transferred-request",
      lastRequestContextKey: "ai|general|Transferred original",
      lastModel: "test-model",
      lastLatencyMs: 123,
      attemptN: 2,
    };
    if (modeSource === "legacy") delete draft.audienceMode;
    const key = "optimizer_draft_transferred-result";
    const state: Record<string, unknown> = {
      audience_mode: "ai",
      library: [],
      [key]: { ...draft, updatedAt: Date.now() },
    };
    vi.mocked(browser.storage.local.get).mockImplementation(async (keys) => {
      if (keys === "audience_mode") throw new Error("Mode read unavailable");
      return { ...state };
    });
    vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
      Object.assign(state, values);
    });
    await act(async () => {
      root.render(<App key="transferred" viewMode={viewMode} initialDraft={draft} />);
    });
    expect(host.querySelector(".result-screen")?.textContent).toContain("Transferred result");
    expect(host.textContent).toContain("Preserved change");
    expect(state[key]).toMatchObject({ ...draft, audienceMode: "ai" });
    const writes = vi
      .mocked(browser.storage.local.set)
      .mock.calls.map(([values]) => values[key])
      .filter(Boolean);
    expect(writes.length).toBeGreaterThan(0);
    for (const written of writes) expect(written).toMatchObject({ ...draft, audienceMode: "ai" });
  },
);

it("shows input, processing and result screens with edit and new actions", async () => {
  let finish!: (value: unknown) => void;
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) =>
    (message as { type?: string }).type === "IMPROVE_REQUEST"
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : { ok: true },
  );
  await typeOriginal("Write a letter");
  await click("Improve");
  expect(host.querySelector(".processing-screen")).not.toBeNull();
  await act(async () => {
    finish({
      type: "IMPROVE_RESULT",
      payload: {
        request_id: "r",
        improved_text: "Improved letter prompt",
        changes: ["Clarified the goal"],
      },
    });
  });
  expect(host.querySelector(".result-screen")?.hasAttribute("hidden")).toBe(false);
  expect(host.querySelector(".improved-textarea")?.textContent).toBe("Improved letter prompt");
  await act(async () => {
    host.querySelector<HTMLButtonElement>('.mode-toggle button[data-mode="ai"]')!.click();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }));
  });
  expect(host.querySelector(".result-screen")?.hasAttribute("hidden")).toBe(false);
  expect(
    vi
      .mocked(browser.runtime.sendMessage)
      .mock.calls.filter(([message]) => (message as { type?: string }).type === "IMPROVE_REQUEST"),
  ).toHaveLength(1);
  await click("Edit original");
  const lastDraft = vi
    .mocked(browser.storage.local.set)
    .mock.calls.flatMap(([data]) => Object.entries(data))
    .filter(([key]) => key.startsWith("optimizer_draft_"))
    .at(-1)?.[1] as { optimizer_screen?: string };
  expect(lastDraft.optimizer_screen).toBe("input");
  expect(host.querySelector(".prompt-form")?.hasAttribute("hidden")).toBe(false);
  expect((host.querySelector(".original-textarea") as HTMLTextAreaElement).value).toBe(
    "Write a letter",
  );
  await click("Improve");
  await act(async () => {
    finish({
      type: "IMPROVE_RESULT",
      payload: { request_id: "r2", improved_text: "Second result" },
    });
  });
  await click("New");
  expect((host.querySelector(".original-textarea") as HTMLTextAreaElement).value).toBe("");
  expect(host.querySelector(".result-screen")).toBeNull();
});

it("cancels the real request and ignores a late response", async () => {
  let finish!: (value: unknown) => void;
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) =>
    (message as { type?: string }).type === "IMPROVE_REQUEST"
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : { ok: true },
  );
  await typeOriginal("Keep my original");
  await click("Improve");
  await click("Cancel");
  expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
    expect.objectContaining({ type: "CANCEL_IMPROVE" }),
  );
  expect((host.querySelector(".original-textarea") as HTMLTextAreaElement).value).toBe(
    "Keep my original",
  );
  await act(async () => {
    finish({
      type: "IMPROVE_RESULT",
      payload: { request_id: "late", improved_text: "Discard me" },
    });
  });
  expect(host.textContent).not.toContain("Discard me");
  expect(host.querySelector(".processing-screen")).toBeNull();
});

it("submits with Ctrl+Enter from the input screen", async () => {
  await typeOriginal("Keyboard prompt");
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
    );
  });
  expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
    expect.objectContaining({ type: "IMPROVE_REQUEST" }),
  );
});

it("keeps a new request active when a canceled request finishes late", async () => {
  const finishes: ((value: unknown) => void)[] = [];
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) =>
    (message as { type?: string }).type === "IMPROVE_REQUEST"
      ? new Promise((resolve) => finishes.push(resolve))
      : { ok: true },
  );
  await typeOriginal("First prompt");
  await click("Improve");
  await click("Cancel");
  await typeOriginal("Second prompt");
  await click("Improve");
  await act(async () => {
    finishes[0]!({ type: "IMPROVE_RESULT", payload: { request_id: "old", improved_text: "Old" } });
  });
  expect(host.querySelector(".processing-screen")).not.toBeNull();
  await act(async () => {
    finishes[1]!({
      type: "IMPROVE_RESULT",
      payload: { request_id: "new", improved_text: "New result" },
    });
  });
  expect(host.querySelector(".improved-textarea")?.textContent).toBe("New result");
});

it.each([false, undefined, {}])(
  "requires positive insertion acknowledgement: %j",
  async (acknowledgement) => {
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) =>
      (message as { type?: string }).type === "IMPROVE_REQUEST"
        ? { type: "IMPROVE_RESULT", payload: { request_id: "r", improved_text: "Result" } }
        : { ok: true },
    );
    vi.mocked(browser.tabs.query).mockResolvedValue([
      { id: 1, index: 0, highlighted: true, active: true, pinned: false, incognito: false },
    ]);
    vi.mocked(browser.tabs.sendMessage).mockResolvedValue(
      acknowledgement === false ? { success: false } : acknowledgement,
    );
    await typeOriginal("Prompt");
    await click("Improve");
    await click("Insert");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("No supported input field");
    expect(button("Insert").textContent).not.toContain("Inserted");
    expect(
      vi
        .mocked(browser.runtime.sendMessage)
        .mock.calls.some(
          ([message]) =>
            (message as { payload?: { name?: string } }).payload?.name === "result_copied",
        ),
    ).toBe(false);
  },
);

it("uses the exact selected text instead of a previous result and improves it on demand", async () => {
  await act(async () => root.unmount());
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    audience_mode: "ai",
    library: [],
    popup_session_draft: {
      updatedAt: Date.now(),
      activeTab: "library",
      original: "old",
      improved: "old result",
      changes: [],
      goal: "general",
      lastRequestId: "old-id",
      lastRequestContextKey: null,
      lastModel: null,
      lastLatencyMs: null,
      attemptN: 1,
    },
  });
  root = createRoot(host);
  await act(async () => {
    root.render(
      <App
        initialSelection={{
          text: "  Выделенный 👋\nфрагмент  ",
          sourceTabId: 42,
          sourceSessionId: "test-session",
        }}
      />,
    );
  });
  expect(host.querySelector(".original-textarea")).not.toBeNull();
  expect((host.querySelector(".original-textarea") as HTMLTextAreaElement).value).toBe(
    "  Выделенный 👋\nфрагмент  ",
  );
  expect(host.querySelector(".result-screen")).toBeNull();
  expect(
    vi
      .mocked(browser.runtime.sendMessage)
      .mock.calls.some(([msg]) => (msg as { type?: string }).type === "IMPROVE_REQUEST"),
  ).toBe(false);
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) =>
    (message as { type: string }).type === "IMPROVE_REQUEST"
      ? {
          type: "IMPROVE_RESULT",
          payload: { request_id: "selection-result", improved_text: "Better selection" },
        }
      : { ok: true },
  );
  await click("Improve");
  expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "IMPROVE_REQUEST",
      payload: expect.objectContaining({ text: "Выделенный 👋\nфрагмент" }),
    }),
  );
  expect(host.querySelector(".result-screen")?.textContent).toContain("Better selection");
  vi.mocked(browser.tabs.sendMessage).mockResolvedValue({ success: true });
  await click("Insert");
  expect(browser.tabs.sendMessage).toHaveBeenCalledWith(42, {
    type: "PASTE_TEXT",
    payload: { text: "Better selection", account_epoch: "" },
  });
});

it("restores a selected result in the panel and keeps Insert bound after tab switches", async () => {
  await act(async () => root.unmount());
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    audience_mode: "ai",
    library: [],
    popup_session_draft: {
      updatedAt: Date.now(),
      activeTab: "improve",
      optimizer_screen: "result",
      original: "Selected",
      improved: "Selected result",
      sourceTabId: 42,
      sourceSessionId: "test-session",
      changes: [],
      goal: "general",
      lastRequestId: "selection-result",
      lastRequestContextKey: "ai|general|Selected",
      lastModel: null,
      lastLatencyMs: null,
      attemptN: 1,
    },
  });
  vi.mocked(browser.tabs.query).mockResolvedValue([{ id: 99, url: "https://claude.ai" }] as never);
  vi.mocked(browser.tabs.sendMessage).mockResolvedValue({ success: true });
  root = createRoot(host);
  await act(async () => root.render(<App viewMode="sidepanel" />));
  await act(async () => {
    const activated = vi.mocked(browser.tabs.onActivated.addListener).mock.calls.at(-1)![0];
    activated({ tabId: 99, windowId: 7 });
  });
  await click("Insert");
  expect(browser.tabs.sendMessage).toHaveBeenCalledWith(42, {
    type: "PASTE_TEXT",
    payload: { text: "Selected result", account_epoch: "" },
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 2100));
  });
  expect(button("Insert").disabled).toBe(false);
  vi.mocked(browser.tabs.sendMessage).mockClear();
  vi.mocked(browser.tabs.get).mockRejectedValue(new Error("Source tab closed"));
  await click("Insert");
  expect(host.textContent).toContain("original browser session has ended");
  expect(browser.tabs.sendMessage).not.toHaveBeenCalled();
  expect(browser.tabs.sendMessage).not.toHaveBeenCalledWith(99, expect.anything());
});

it("clears a restored selection's source binding when starting a new prompt", async () => {
  await act(async () => root.unmount());
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    audience_mode: "ai",
    library: [],
    popup_session_draft: {
      updatedAt: Date.now(),
      activeTab: "improve",
      optimizer_screen: "result",
      original: "Selected",
      improved: "Selected result",
      sourceTabId: 42,
      sourceSessionId: "test-session",
      changes: [],
      goal: "general",
      lastRequestId: "selection-result",
      lastRequestContextKey: "ai|general|Selected",
      lastModel: null,
      lastLatencyMs: null,
      attemptN: 1,
    },
  });
  vi.mocked(browser.tabs.query).mockResolvedValue([{ id: 99 }] as never);
  vi.mocked(browser.tabs.get).mockRejectedValue(new Error("Source tab closed"));
  vi.mocked(browser.tabs.sendMessage).mockResolvedValue({ success: true });
  root = createRoot(host);
  await act(async () => root.render(<App />));
  await click("New");
  await typeOriginal("A new prompt");
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) =>
    (message as { type: string }).type === "IMPROVE_REQUEST"
      ? {
          type: "IMPROVE_RESULT",
          payload: { request_id: "new-result", improved_text: "New result" },
        }
      : { ok: true },
  );
  await click("Improve");
  await click("Insert");
  expect(browser.tabs.sendMessage).toHaveBeenCalledWith(99, {
    type: "PASTE_TEXT",
    payload: { text: "New result", account_epoch: "" },
  });
  const saved = vi
    .mocked(browser.storage.local.set)
    .mock.calls.flatMap(([data]) => Object.entries(data))
    .filter(([key]) => key.startsWith("optimizer_draft_"))
    .at(-1)?.[1];
  expect(saved).toMatchObject({ sourceTabId: undefined, original: "A new prompt" });
});

it("keeps the normal browser target after New in a standalone selection window", async () => {
  await act(async () => root.unmount());
  vi.mocked(browser.tabs.query).mockResolvedValue([
    { id: 100, windowId: 100, url: "chrome-extension://test/popup.html" },
  ] as never);
  vi.mocked(browser.tabs.get).mockResolvedValue({
    id: 42,
    windowId: 7,
    url: "https://chatgpt.com",
  } as never);
  vi.mocked(browser.tabs.sendMessage).mockResolvedValue({ success: true });
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) =>
    (message as { type: string }).type === "OPEN_OPTIMIZER_PANEL"
      ? openOptimizerPanel(message as OpenOptimizerPanel)
      : (message as { type: string }).type === "IMPROVE_REQUEST"
        ? { type: "IMPROVE_RESULT", payload: { request_id: "r", improved_text: "Result" } }
        : { ok: true },
  );
  root = createRoot(host);
  await act(async () =>
    root.render(
      <App
        initialSelection={{ text: "First", sourceTabId: 42, sourceSessionId: "test-session" }}
      />,
    ),
  );
  await click("Improve");
  await click("New");
  await typeOriginal("Second");
  await click("Improve");
  await click("Insert");
  expect(browser.tabs.sendMessage).toHaveBeenCalledWith(42, {
    type: "PASTE_TEXT",
    payload: { text: "Result", account_epoch: "" },
  });
  const open = vi.fn().mockResolvedValue(undefined);
  Object.assign(browser, { sidePanel: { open } });
  vi.spyOn(window, "close").mockImplementation(() => {});
  await act(async () => host.querySelector<HTMLButtonElement>(".layout-toggle-btn")!.click());
  expect(open).toHaveBeenCalledWith({ windowId: 7 });
  expect(browser.tabs.sendMessage).not.toHaveBeenCalledWith(100, expect.anything());
});

it("refuses a restored source tab when its browser session has ended, even if the ID is reused", async () => {
  await act(async () => root.unmount());
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    audience_mode: "ai",
    library: [],
    popup_session_draft: {
      updatedAt: Date.now(),
      activeTab: "improve",
      optimizer_screen: "result",
      original: "Old selected text",
      improved: "Old result",
      sourceTabId: 42,
      sourceSessionId: "previous-session",
      changes: [],
      goal: "general",
      lastRequestId: "old",
      lastRequestContextKey: "ai|general|Old selected text",
      lastModel: null,
      lastLatencyMs: null,
      attemptN: 1,
    },
  });
  vi.mocked(browser.tabs.get).mockResolvedValue({
    id: 42,
    windowId: 9,
    url: "https://claude.ai/new-conversation",
  } as never);
  vi.mocked(browser.tabs.sendMessage).mockResolvedValue({ success: true });
  root = createRoot(host);
  await act(async () => root.render(<App />));
  await click("Insert");
  expect(browser.tabs.sendMessage).not.toHaveBeenCalled();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    "original browser session has ended",
  );
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Copy");
});

it("retains the paid result source for displayed and copied events after reopening", async () => {
  await act(async () => root.unmount());
  const draft: PopupSessionDraft = {
    audienceMode: "ai",
    activeTab: "improve",
    original: "Original",
    improved: "Paid result",
    changes: [],
    goal: "general",
    lastRequestId: "paid-result",
    lastRequestContextKey: null,
    lastModel: null,
    lastLatencyMs: null,
    attemptN: 1,
    resultQuotaSource: "paid",
  };
  const clipboard = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal(
    "navigator",
    Object.assign(Object.create(navigator), { clipboard: { writeText: clipboard } }),
  );
  root = createRoot(host);
  await act(async () => root.render(<App initialDraft={draft} />));
  await click("Copy");
  expect(clipboard).toHaveBeenCalledWith("Paid result");
  expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "TRACK_EVENT",
      payload: expect.objectContaining({
        name: "result_copied",
        properties: expect.objectContaining({ quota_source: "paid" }),
      }),
    }),
  );
  vi.unstubAllGlobals();
});

it.each(["popup", "sidepanel"] as const)(
  "refreshes a confirmed purchase from the server on return to %s",
  async (viewMode) => {
    await act(async () => root.unmount());
    let paid = false;
    const quota = () => ({
      quota_source: paid ? "paid" : "installation",
      paid_capability_absent: !paid,
      remaining: paid ? 12 : 4,
      total: paid ? 15 : 50,
      pending_improvements: paid ? 1 : 0,
      exhausted: false,
      per_day_remaining: paid ? 12 : 4,
      per_day_total: paid ? 15 : 50,
      per_minute_remaining: 3,
      per_minute_total: 3,
    });
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const msg = raw as { type: string };
      if (msg.type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (msg.type === "AUTH_STATUS")
        return {
          enabled: true,
          signedIn: true,
          pending: false,
          userId: "purchase-owner",
          purchaseUrl: "https://portal.test/ru/products/prompt_optimizer",
        };
      if (msg.type === "GET_LIMITS")
        return { type: "LIMITS_RESULT", payload: { rate_limit: quota() } };
      return { ok: true };
    });
    root = createRoot(host);
    await act(async () => root.render(<App viewMode={viewMode} />));
    expect(host.textContent).toContain("No purchased package");
    await click("Buy Prompt Optimizer package");
    // Closing/canceling checkout and returning without server confirmation grants nothing.
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.textContent).toContain("No purchased package");
    expect(host.textContent).not.toContain("Purchased: 15");
    paid = true;
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.textContent).toContain("Available: 12 · Purchased: 15");
    expect(host.textContent).toContain("Temporarily reserved: 1");
  },
);

it.each(["focus", "retry"])(
  "hides stale paid availability after a failed %s lookup",
  async (trigger) => {
    await act(async () => root.unmount());
    let unavailable = false;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const msg = raw as { type: string };
      if (msg.type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (msg.type === "AUTH_STATUS")
        return { enabled: true, signedIn: true, pending: false, userId: "owner" };
      if (msg.type === "GET_LIMITS")
        return unavailable
          ? { invalid: true }
          : {
              rate_limit: {
                quota_source: "paid",
                remaining: 12,
                total: 15,
                exhausted: false,
                per_day_remaining: 12,
                per_day_total: 15,
                per_minute_remaining: 12,
                per_minute_total: 15,
              },
            };
      return { ok: true };
    });
    root = createRoot(host);
    await act(async () => root.render(<App />));
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("12/15");
    unavailable = true;
    if (trigger === "focus") await act(async () => window.dispatchEvent(new Event("focus")));
    else await click("Refresh");
    expect(host.textContent).toContain("Package data unavailable");
    expect(host.querySelector(".rate-limit-badge")?.textContent).not.toContain("12/15");
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("—");
  },
);

it.each([
  ["focus", true],
  ["retry", true],
  ["focus", false],
  ["retry", false],
] as const)(
  "hides stale zero-balance banner after %s failure (exhausted=%s)",
  async (trigger, exhausted) => {
    await act(async () => root.unmount());
    let unavailable = false;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS")
        return { enabled: true, signedIn: true, pending: false, userId: "owner" };
      if (type === "GET_LIMITS") {
        if (unavailable) throw new Error("offline");
        return {
          rate_limit: {
            quota_source: "paid",
            remaining: 0,
            total: 15,
            pending_improvements: exhausted ? 0 : 2,
            exhausted,
            per_day_remaining: 0,
            per_day_total: 15,
            per_minute_remaining: 0,
            per_minute_total: 15,
          },
        };
      }
      return { ok: true };
    });
    root = createRoot(host);
    await act(async () => root.render(<App />));
    expect(host.querySelector(".upgrade-banner")).not.toBeNull();
    expect(host.querySelector(".rate-limit-badge")?.classList.contains("exhausted")).toBe(true);
    unavailable = true;
    if (trigger === "focus") await act(async () => window.dispatchEvent(new Event("focus")));
    else await click("Refresh");
    expect(host.textContent).toContain("Package data unavailable");
    expect(host.querySelector(".upgrade-banner")).toBeNull();
    expect(host.querySelector(".rate-limit-badge")?.classList.contains("exhausted")).toBe(false);
    expect(host.querySelector(".rate-limit-badge")?.classList.contains("warning")).toBe(false);
  },
);

it.each(["absent", "disabled"] as const)(
  "preserves paid lookup status %s through email request and confirmation",
  async (paid_access_status) => {
    await act(async () => root.unmount());
    const quota = {
      quota_source: "installation",
      remaining: 0,
      total: 50,
      exhausted: true,
      per_day_remaining: 0,
      per_day_total: 50,
      per_minute_remaining: 0,
      per_minute_total: 50,
    };
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS")
        return { enabled: true, signedIn: true, pending: false, userId: "owner" };
      if (type === "GET_LIMITS")
        return {
          rate_limit: {
            ...quota,
            paid_access_status,
            paid_capability_absent: paid_access_status === "absent",
          },
        };
      if (type === "REQUEST_EMAIL_BONUS")
        return { rate_limit: { ...quota, verification_pending: true, email: "guest@example.com" } };
      if (type === "CONFIRM_EMAIL_BONUS")
        return {
          rate_limit: {
            ...quota,
            remaining: 50,
            per_day_remaining: 50,
            exhausted: false,
            bonus_claimed: true,
            email_verified: true,
          },
        };
      return { ok: true };
    });
    root = createRoot(host);
    await act(async () => root.render(<App />));
    const expected =
      paid_access_status === "absent"
        ? "No purchased package"
        : "The paid package cannot be checked right now";
    expect(host.textContent).toContain(expected);
    await click("Get 50 more improvements?");
    const input = async (label: string, value: string) => {
      await act(async () => {
        const field = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          field,
          value,
        );
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    const submit = async () => {
      await act(async () =>
        host
          .querySelector("form")!
          .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
      );
    };
    await input("Email", "guest@example.com");
    await submit();
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("Confirm your email");
    expect(host.textContent).toContain(expected);
    expect(host.textContent).not.toContain("Package data unavailable");
    await input("Verification code", "123456");
    await submit();
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.textContent).toContain(expected);
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("50/50");
  },
);

it.each(["paid", "outage"] as const)(
  "does not replace newer %s status with a delayed email reply",
  async (next) => {
    await act(async () => root.unmount());
    let phase = "initial";
    let finishEmail!: (value: unknown) => void;
    const quota = {
      quota_source: "installation",
      remaining: 0,
      total: 50,
      exhausted: true,
      per_day_remaining: 0,
      per_day_total: 50,
      per_minute_remaining: 0,
      per_minute_total: 50,
    };
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS")
        return { enabled: true, signedIn: true, pending: false, userId: "owner" };
      if (type === "REQUEST_EMAIL_BONUS")
        return new Promise((resolve) => {
          finishEmail = resolve;
        });
      if (type === "GET_LIMITS") {
        if (phase === "outage") throw new Error("offline");
        return {
          rate_limit:
            phase === "paid"
              ? {
                  ...quota,
                  quota_source: "paid",
                  remaining: 10,
                  total: 15,
                  per_day_remaining: 10,
                  per_day_total: 15,
                  exhausted: false,
                }
              : { ...quota, paid_capability_absent: true, paid_access_status: "absent" },
        };
      }
      return { ok: true };
    });
    root = createRoot(host);
    await act(async () => root.render(<App />));
    await click("Get 50 more improvements?");
    await act(async () => {
      const field = host.querySelector<HTMLInputElement>('input[aria-label="Email"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field,
        "guest@example.com",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      host
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    phase = next;
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () => finishEmail({ rate_limit: { ...quota, verification_pending: true } }));
    if (next === "paid") {
      expect(host.textContent).toContain("Available: 10 · Purchased: 15");
      expect(host.textContent).not.toContain("No purchased package");
    } else {
      expect(host.textContent).toContain("Package data unavailable");
      // The late email reply supplies fresh installation quota independently.
      expect(host.querySelector(".upgrade-banner")?.textContent).toContain("free improvements");
    }
  },
);

it.each([
  ["popup", "paid"],
  ["sidepanel", "paid"],
  ["sidepanel", "revoked"],
] as const)(
  "keeps newer package state while a late installation result is revalidated (%s, %s)",
  async (viewMode, after) => {
    await act(async () => root.unmount());
    const installation = {
      quota_source: "installation",
      paid_access_status: "absent",
      paid_capability_absent: true,
      remaining: 4,
      total: 50,
      exhausted: false,
      per_day_remaining: 4,
      per_day_total: 50,
      per_minute_remaining: 4,
      per_minute_total: 50,
    };
    const paid = {
      ...installation,
      quota_source: "paid",
      paid_access_status: undefined,
      paid_capability_absent: false,
      remaining: 12,
      total: 15,
      per_day_remaining: 12,
      per_day_total: 15,
    };
    let phase = "initial";
    let finishImprove!: (value: unknown) => void;
    let finishQuota!: (value: unknown) => void;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS")
        return { enabled: true, signedIn: true, pending: false, userId: "owner" };
      if (type === "IMPROVE_REQUEST")
        return new Promise((resolve) => {
          finishImprove = resolve;
        });
      if (type === "GET_LIMITS") {
        if (phase === "revalidate")
          return new Promise((resolve) => {
            finishQuota = resolve;
          });
        return { rate_limit: phase === "paid" ? paid : installation };
      }
      return { ok: true };
    });
    root = createRoot(host);
    await act(async () => root.render(<App viewMode={viewMode} />));
    await typeOriginal("Original");
    await click("Improve");
    expect(finishImprove).toBeTypeOf("function");
    phase = "paid";
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.textContent).toContain("Available: 12 · Purchased: 15");
    phase = "revalidate";
    await act(async () =>
      finishImprove({
        type: "IMPROVE_RESULT",
        payload: {
          request_id: "installation-result",
          improved_text: "Installation result",
          rate_limit: { ...installation, remaining: 3, per_day_remaining: 3 },
        },
      }),
    );
    expect(host.textContent).toContain("Checking package…");
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("12/15");
    expect(host.textContent).not.toContain("No purchased package");
    expect(host.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe(
      "Installation result",
    );
    expect(finishQuota).toBeTypeOf("function");
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "TRACK_EVENT",
        payload: expect.objectContaining({
          name: "result_displayed",
          properties: expect.objectContaining({ quota_source: "installation" }),
        }),
      }),
    );
    await act(async () =>
      finishQuota({
        rate_limit:
          after === "paid" ? { ...paid, remaining: 9, per_day_remaining: 9 } : installation,
      }),
    );
    if (after === "paid") expect(host.textContent).toContain("Available: 9 · Purchased: 15");
    else {
      expect(host.textContent).toContain("No purchased package");
      expect(host.textContent).not.toContain("Purchased: 15");
    }
    const clipboard = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal(
      "navigator",
      Object.assign(Object.create(navigator), { clipboard: { writeText: clipboard } }),
    );
    try {
      await click("Copy");
      expect(clipboard).toHaveBeenCalledWith("Installation result");
      expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "TRACK_EVENT",
          payload: expect.objectContaining({
            name: "result_copied",
            properties: expect.objectContaining({ quota_source: "installation" }),
          }),
        }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it.each([
  [false, "popup"],
  [false, "sidepanel"],
  [true, "popup"],
  [true, "sidepanel"],
] as const)(
  "keeps checkout recovery after email confirmation restores installation quota (account=%s, %s)",
  async (account, viewMode) => {
    await act(async () => root.unmount());
    let unavailable = false;
    let confirmed = false;
    const quota = {
      quota_source: "installation",
      remaining: 0,
      total: 50,
      exhausted: true,
      per_day_remaining: 0,
      per_day_total: 50,
      per_minute_remaining: 0,
      per_minute_total: 50,
    };
    const confirmedQuota = {
      ...quota,
      remaining: 50,
      per_day_remaining: 50,
      bonus_claimed: true,
      email_verified: true,
      exhausted: false,
    };
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS")
        return {
          enabled: true,
          signedIn: account,
          pending: false,
          purchaseUrl: "https://portal.test/ru/products/prompt_optimizer",
          ...(account ? { userId: "owner" } : {}),
        };
      if (type === "GET_LIMITS") {
        if (unavailable) throw new Error("offline");
        return {
          rate_limit: {
            ...(confirmed ? confirmedQuota : quota),
            ...(account ? { paid_access_status: "absent", paid_capability_absent: true } : {}),
          },
        };
      }
      if (type === "REQUEST_EMAIL_BONUS")
        return { rate_limit: { ...quota, email: "guest@example.com", verification_pending: true } };
      if (type === "CONFIRM_EMAIL_BONUS") {
        confirmed = true;
        return { rate_limit: confirmedQuota };
      }
      return { ok: true };
    });
    root = createRoot(host);
    await act(async () => root.render(<App viewMode={viewMode} />));
    await click("Get 50 more improvements?");
    const input = async (label: string, value: string) => {
      await act(async () => {
        const field = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          field,
          value,
        );
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    const submit = async () => {
      await act(async () =>
        host
          .querySelector("form")!
          .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
      );
    };
    await input("Email", "guest@example.com");
    await submit();
    unavailable = true;
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("—");
    await input("Verification code", "123456");
    await submit();
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("50/50");
    expect(host.querySelector(".rate-limit-badge")?.textContent).not.toContain("unavailable");
    if (account) expect(host.textContent).toContain("Package data unavailable");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    if (!account) expect(button("Sign in").disabled).toBe(false);
    await typeOriginal("Use the confirmed guest quota");
    expect(button("Improve").disabled).toBe(false);
    expect(button("Retry limits").disabled).toBe(false);
    unavailable = false;
    await click("Retry limits");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("50/50");
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(
      [...host.querySelectorAll("button")].some((item) => item.textContent === "Retry limits"),
    ).toBe(false);
  },
);

it.each([
  ["none", false],
  ["focus", false],
  ["poll", false],
  ["none", true],
  ["focus", true],
  ["poll", true],
] as const)(
  "lets a guest resume email verification with a later %s refresh failure (dismiss before reply=%s)",
  async (trigger, dismissBeforeReply) => {
    await act(async () => root.unmount());
    if (trigger === "poll") vi.useFakeTimers();
    let unavailable = false;
    let finishEmail!: () => void;
    const quota = {
      quota_source: "installation",
      remaining: 0,
      total: 50,
      exhausted: true,
      per_day_remaining: 0,
      per_day_total: 50,
      per_minute_remaining: 0,
      per_minute_total: 50,
    };
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") return { enabled: true, signedIn: false, pending: false };
      if (type === "GET_LIMITS") {
        if (unavailable) throw new Error("offline");
        return { rate_limit: quota };
      }
      if (type === "REQUEST_EMAIL_BONUS") {
        const pending = {
          rate_limit: { ...quota, email: "guest@example.com", verification_pending: true },
        };
        if (dismissBeforeReply)
          return new Promise((resolve) => {
            finishEmail = () => resolve(pending);
          });
        return pending;
      }
      if (type === "CONFIRM_EMAIL_BONUS")
        return {
          rate_limit: {
            ...quota,
            remaining: 50,
            per_day_remaining: 50,
            exhausted: false,
            email_verified: true,
            bonus_claimed: true,
          },
        };
      return { ok: true };
    });
    root = createRoot(host);
    await act(async () => root.render(<App viewMode="sidepanel" />));
    await click("Get 50 more improvements?");
    unavailable = true;
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector(".upgrade-banner")).toBeNull();
    const input = async (label: string, value: string) => {
      await act(async () => {
        const field = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          field,
          value,
        );
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    const submit = async () => {
      await act(async () =>
        host
          .querySelector("form")!
          .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
      );
    };
    await input("Email", "guest@example.com");
    await submit();
    if (dismissBeforeReply) {
      await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
      await act(async () => finishEmail());
    } else {
      expect(host.querySelector('[role="dialog"]')?.textContent).toContain("Confirm your email");
      await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    }
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector(".upgrade-banner")).not.toBeNull();
    expect(host.querySelector(".upgrade-banner")?.textContent).toContain(
      "Get 50 more improvements?",
    );
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("0/50");
    if (trigger !== "none") {
      if (trigger === "focus") await act(async () => window.dispatchEvent(new Event("focus")));
      else await act(async () => vi.advanceTimersByTime(60_000));
      expect(host.querySelector(".upgrade-banner")).toBeNull();
      expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("—");
      expect(
        [...host.querySelectorAll("button")].find(
          (button) => button.textContent === "Confirm email",
        ),
      ).toBeDefined();
      await click("Confirm email");
    } else {
      await click("Get 50 more improvements?");
    }
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("Confirm your email");
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("guest@example.com");
    await input("Verification code", "123456");
    await submit();
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("50/50");
    expect(host.querySelector(".upgrade-banner")).toBeNull();
    expect(
      [...host.querySelectorAll("button")].find((button) => button.textContent === "Confirm email"),
    ).toBeUndefined();
  },
);

it("does not replace a newer email challenge with a dismissed request's older reply", async () => {
  await act(async () => root.unmount());
  const quota = {
    quota_source: "installation",
    remaining: 0,
    total: 50,
    exhausted: true,
    per_day_remaining: 0,
    per_day_total: 50,
    per_minute_remaining: 0,
    per_minute_total: 50,
  };
  const replies: Array<() => void> = [];
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
    const { type, email } = raw as { type: string; email?: string };
    if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
    if (type === "AUTH_STATUS") return { enabled: true, signedIn: false, pending: false };
    if (type === "GET_LIMITS") return { rate_limit: quota };
    if (type === "REQUEST_EMAIL_BONUS")
      return new Promise((resolve) => {
        replies.push(() =>
          resolve({ rate_limit: { ...quota, email, verification_pending: true } }),
        );
      });
    return { ok: true };
  });
  root = createRoot(host);
  await act(async () => root.render(<App viewMode="sidepanel" />));
  const request = async (email: string) => {
    await click("Get 50 more improvements?");
    await act(async () => {
      const field = host.querySelector<HTMLInputElement>('input[aria-label="Email"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, email);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      host
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
  };
  const close = async () => {
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
  };
  await request("older@example.com");
  await close();
  await request("newer@example.com");
  await act(async () => replies[1]!());
  await close();
  await act(async () => replies[0]!());
  await click("Get 50 more improvements?");
  expect(host.querySelector('[role="dialog"]')?.textContent).toContain("Confirm your email");
  expect(host.querySelector('[role="dialog"]')?.textContent).toContain("newer@example.com");
  expect(host.querySelector('[role="dialog"]')?.textContent).not.toContain("older@example.com");
});

it.each([false, true])(
  "keeps an accepted email challenge when a retry is rate-limited (first reply before rejection=%s)",
  async (firstReplyBeforeRejection) => {
    await act(async () => root.unmount());
    let unavailable = false;
    const quota = {
      quota_source: "installation",
      remaining: 0,
      total: 50,
      exhausted: true,
      per_day_remaining: 0,
      per_day_total: 50,
      per_minute_remaining: 0,
      per_minute_total: 50,
    };
    let requestCount = 0;
    let finishFirst!: () => void;
    let rejectRetry!: () => void;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") return { enabled: true, signedIn: false, pending: false };
      if (type === "GET_LIMITS") {
        if (unavailable) throw new Error("offline");
        return { rate_limit: quota };
      }
      if (type === "REQUEST_EMAIL_BONUS") {
        if (++requestCount === 1)
          return new Promise((resolve) => {
            finishFirst = () =>
              resolve({
                rate_limit: { ...quota, email: "guest@example.com", verification_pending: true },
              });
          });
        return new Promise((_resolve, reject) => {
          rejectRetry = () => reject(new Error("API 429: Please wait 60 seconds"));
        });
      }
      if (type === "CONFIRM_EMAIL_BONUS")
        return {
          rate_limit: {
            ...quota,
            remaining: 50,
            per_day_remaining: 50,
            exhausted: false,
            bonus_claimed: true,
            email_verified: true,
          },
        };
      return { ok: true };
    });
    root = createRoot(host);
    await act(async () => root.render(<App viewMode="sidepanel" />));
    const input = async (label: string, value: string) => {
      await act(async () => {
        const field = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          field,
          value,
        );
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    const submit = async () => {
      await act(async () =>
        host
          .querySelector("form")!
          .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
      );
    };
    await click("Get 50 more improvements?");
    await input("Email", "guest@example.com");
    await submit();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    await click("Get 50 more improvements?");
    await input("Email", "guest@example.com");
    await submit();
    if (firstReplyBeforeRejection) await act(async () => finishFirst());
    await act(async () => rejectRetry());
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("Please wait 60 seconds");
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    if (!firstReplyBeforeRejection) await act(async () => finishFirst());
    unavailable = true;
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(
      [...host.querySelectorAll("button")].find((button) => button.textContent === "Confirm email"),
    ).toBeDefined();
    await click("Confirm email");
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("Confirm your email");
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("guest@example.com");
    await input("Verification code", "123456");
    await submit();
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("50/50");
  },
);

it.each(["focus", "poll"] as const)(
  "lets an exhausted guest retry unavailable limits after a %s failure before requesting email",
  async (trigger) => {
    await act(async () => root.unmount());
    if (trigger === "poll") vi.useFakeTimers();
    let unavailable = false;
    const quota = {
      quota_source: "installation",
      remaining: 0,
      total: 50,
      exhausted: true,
      per_day_remaining: 0,
      per_day_total: 50,
      per_minute_remaining: 0,
      per_minute_total: 50,
    };
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") return { enabled: true, signedIn: false, pending: false };
      if (type === "GET_LIMITS") {
        if (unavailable) throw new Error("offline");
        return { rate_limit: quota };
      }
      return { ok: true };
    });
    root = createRoot(host);
    await act(async () => root.render(<App viewMode="sidepanel" />));
    expect(host.querySelector(".upgrade-banner")).not.toBeNull();
    unavailable = true;
    if (trigger === "focus") await act(async () => window.dispatchEvent(new Event("focus")));
    else await act(async () => vi.advanceTimersByTime(60_000));
    expect(host.querySelector(".upgrade-banner")).toBeNull();
    expect(host.querySelector<HTMLButtonElement>(".btn-improve")?.disabled).toBe(true);
    expect(
      [...host.querySelectorAll("button")].find((button) => button.textContent === "Retry limits"),
    ).toBeDefined();
    unavailable = false;
    await click("Retry limits");
    expect(
      [...host.querySelectorAll("button")].find((button) => button.textContent === "Retry limits"),
    ).toBeUndefined();
    await click("Get 50 more improvements?");
    expect(host.querySelector('[role="dialog"] input[aria-label="Email"]')).not.toBeNull();
  },
);

it.each([
  ["focus", "balance"],
  ["focus", "disabled"],
  ["focus", "outage"],
  ["poll", "balance"],
  ["initial", "balance"],
] as const)(
  "keeps a newer package observation when a paid result arrives (%s, %s)",
  async (trigger, observed) => {
    await act(async () => root.unmount());
    if (trigger === "poll") vi.useFakeTimers();
    const initial = {
      quota_source: "paid" as const,
      remaining: 7,
      total: 10,
      exhausted: false,
      bonus_claimed: true,
      per_day_remaining: 7,
      per_day_total: 10,
      per_minute_remaining: 7,
      per_minute_total: 10,
    };
    const newer =
      observed === "disabled"
        ? {
            ...initial,
            quota_source: "installation",
            paid_access_status: "disabled",
            paid_capability_absent: false,
            remaining: 20,
            total: 50,
            per_day_remaining: 20,
            per_day_total: 50,
          }
        : { ...initial, remaining: 5, per_day_remaining: 5 };
    let phase = "initial";
    let finishInitial!: (value: unknown) => void;
    let finishImprove!: (value: unknown) => void;
    let finishQuota!: (value: unknown) => void;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS")
        return { enabled: true, signedIn: true, pending: false, userId: "owner" };
      if (type === "IMPROVE_REQUEST")
        return new Promise((resolve) => {
          finishImprove = resolve;
        });
      if (type === "GET_LIMITS") {
        if (phase === "hold")
          return new Promise((resolve) => {
            finishQuota = resolve;
          });
        if (phase === "initial")
          return trigger === "initial"
            ? new Promise((resolve) => {
                finishInitial = resolve;
              })
            : { rate_limit: initial };
        if (observed === "outage") throw new Error("offline");
        return { rate_limit: newer };
      }
      return { ok: true };
    });
    root = createRoot(host);
    await act(async () => root.render(<App viewMode="sidepanel" initialQuota={initial} />));
    await typeOriginal("Original");
    await click("Improve");
    expect(finishImprove).toBeTypeOf("function");
    phase = "newer";
    if (trigger === "initial") await act(async () => finishInitial({ rate_limit: newer }));
    else if (trigger === "focus") await act(async () => window.dispatchEvent(new Event("focus")));
    else await act(async () => vi.advanceTimersByTime(60_000));
    const expectNewer = (pending = false) => {
      if (observed === "balance") {
        expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("5/10");
        expect(host.textContent).toContain(
          pending ? "Checking package…" : "Available: 5 · Purchased: 10",
        );
      } else if (observed === "disabled")
        expect(host.textContent).toContain(
          pending ? "Checking package…" : "The paid package cannot be checked right now",
        );
      else {
        expect(host.textContent).toContain(
          pending ? "Checking package…" : "Package data unavailable",
        );
        expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("—");
      }
    };
    expectNewer();
    phase = "hold";
    await act(async () =>
      finishImprove({
        type: "IMPROVE_RESULT",
        payload: {
          request_id: "paid-result",
          improved_text: "Paid result",
          paid_receipt: {
            journal_key: "journal",
            idempotency_key: "key",
            operation_id: "paid-result",
          },
          rate_limit: { ...initial, remaining: 6, per_day_remaining: 6 },
        },
      }),
    );
    expect(host.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe(
      "Paid result",
    );
    expectNewer(true);
    expect(host.textContent).not.toContain("Available: 6 · Purchased: 10");
    expect(finishQuota).toBeTypeOf("function");
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "TRACK_EVENT",
        payload: expect.objectContaining({
          name: "result_displayed",
          properties: expect.objectContaining({ quota_source: "paid" }),
        }),
      }),
    );
    await act(async () =>
      finishQuota({ rate_limit: { ...initial, remaining: 4, per_day_remaining: 4 } }),
    );
    expect(host.textContent).toContain("Available: 4 · Purchased: 10");
  },
);

it("revalidates paid quota when an initial lookup is still outstanding at submission", async () => {
  await act(async () => root.unmount());
  const quota = {
    quota_source: "paid" as const,
    remaining: 7,
    total: 10,
    exhausted: false,
    bonus_claimed: true,
    per_day_remaining: 7,
    per_day_total: 10,
    per_minute_remaining: 7,
    per_minute_total: 10,
  };
  const lookups: Array<(value: unknown) => void> = [];
  let finishImprove!: (value: unknown) => void;
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
    const { type } = raw as { type: string };
    if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
    if (type === "AUTH_STATUS")
      return { enabled: true, signedIn: true, pending: false, userId: "owner" };
    if (type === "GET_LIMITS")
      return new Promise((resolve) => {
        lookups.push(resolve);
      });
    if (type === "IMPROVE_REQUEST")
      return new Promise((resolve) => {
        finishImprove = resolve;
      });
    return { ok: true };
  });
  root = createRoot(host);
  await act(async () => root.render(<App viewMode="sidepanel" initialQuota={quota} />));
  await typeOriginal("Original");
  await click("Improve");
  await act(async () =>
    finishImprove({
      type: "IMPROVE_RESULT",
      payload: {
        request_id: "paid-result",
        improved_text: "Paid result",
        paid_receipt: {
          journal_key: "journal",
          idempotency_key: "key",
          operation_id: "paid-result",
        },
        rate_limit: { ...quota, remaining: 6, per_day_remaining: 6 },
      },
    }),
  );
  expect(host.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe("Paid result");
  expect(lookups).toHaveLength(2);
  await act(async () =>
    lookups[0]!({ rate_limit: { ...quota, remaining: 5, per_day_remaining: 5 } }),
  );
  expect(host.textContent).not.toContain("Available: 5 · Purchased: 10");
  await act(async () =>
    lookups[1]!({ rate_limit: { ...quota, remaining: 4, per_day_remaining: 4 } }),
  );
  expect(host.textContent).toContain("Available: 4 · Purchased: 10");
});

it.each([
  ["focus", "paid", false],
  ["poll", "paid", false],
  ["focus", "absent", false],
  ["poll", "absent", false],
  ["focus", "paid", true],
  ["poll", "paid", true],
] as const)(
  "revalidates package state after a dismissed email reply supersedes a pending %s lookup (%s, metadata only=%s)",
  async (trigger, outcome, metadataOnly) => {
    await act(async () => root.unmount());
    if (trigger === "poll") vi.useFakeTimers();
    const installation = {
      quota_source: "installation" as const,
      paid_access_status: "absent" as const,
      paid_capability_absent: true,
      remaining: 0,
      total: 50,
      exhausted: true,
      per_day_remaining: 0,
      per_day_total: 50,
      per_minute_remaining: 10,
      per_minute_total: 10,
    };
    const paid = {
      ...installation,
      quota_source: "paid" as const,
      paid_access_status: undefined,
      paid_capability_absent: undefined,
      remaining: 12,
      total: 15,
      per_day_remaining: 12,
      per_day_total: 15,
      exhausted: false,
    };
    let finishEmail!: (value: unknown) => void;
    const lookups: ((value: unknown) => void)[] = [];
    let initial = true;
    let settleIntermediate = false;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS")
        return {
          enabled: true,
          signedIn: true,
          pending: false,
          userId: "buyer",
          purchaseUrl: "https://portal.test/ru/products/prompt_optimizer",
        };
      if (type === "GET_LIMITS") {
        if (initial) {
          initial = false;
          return { rate_limit: installation };
        }
        if (settleIntermediate) {
          settleIntermediate = false;
          return { rate_limit: { ...installation } };
        }
        return new Promise((resolve) => lookups.push(resolve));
      }
      if (type === "REQUEST_EMAIL_BONUS")
        return new Promise((resolve) => {
          finishEmail = resolve;
        });
      return { ok: true };
    });
    root = createRoot(host);
    await act(async () => root.render(<App viewMode="sidepanel" />));
    await typeOriginal("Improve after purchasing capacity");
    await click("Get 50 more improvements?");
    await act(async () => {
      const field = host.querySelector<HTMLInputElement>('input[aria-label="Email"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field,
        "buyer@example.com",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      host
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    if (metadataOnly) {
      settleIntermediate = true;
      await act(async () => window.dispatchEvent(new Event("focus")));
    }
    if (trigger === "focus") await act(async () => window.dispatchEvent(new Event("focus")));
    else await act(async () => vi.advanceTimersByTime(60_000));
    expect(lookups).toHaveLength(1);
    await act(async () =>
      finishEmail({
        rate_limit: {
          ...installation,
          email: "buyer@example.com",
          verification_pending: true,
        },
      }),
    );
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(lookups).toHaveLength(2);
    expect(host.textContent).toContain("Checking package…");
    expect(host.textContent).not.toContain("No purchased package");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    await click("Buy Prompt Optimizer package");
    expect(browser.tabs.create).not.toHaveBeenCalled();
    await click("Get 50 more improvements?");
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("Confirm your email");
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("buyer@example.com");
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    await act(async () =>
      lookups[0]!({ rate_limit: { ...paid, remaining: 13, per_day_remaining: 13 } }),
    );
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("0/50");
    await act(async () =>
      lookups[1]!({
        rate_limit:
          outcome === "paid"
            ? paid
            : { ...installation, email: "buyer@example.com", verification_pending: true },
      }),
    );
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain(
      outcome === "paid" ? "12/15" : "0/50",
    );
    if (outcome === "paid") expect(host.textContent).not.toContain("No purchased package");
    expect(button("Improve").disabled).toBe(outcome !== "paid");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
  },
);

it.each([
  ["popup", "focus", false, false],
  ["sidepanel", "focus", false, false],
  ["popup", "poll", false, false],
  ["sidepanel", "poll", false, false],
  ["sidepanel", "focus", true, false],
  ["sidepanel", "poll", true, false],
  ["popup", "focus", false, true],
  ["sidepanel", "poll", false, true],
] as const)(
  "keeps renewed installation quota when a dismissed email reply arrives after %s %s (later outage=%s, outstanding read=%s)",
  async (viewMode, trigger, laterOutage, outstandingRead) => {
    await act(async () => root.unmount());
    if (trigger === "poll") vi.useFakeTimers();
    const expired = {
      quota_source: "installation" as const,
      remaining: 0,
      total: 50,
      exhausted: true,
      next_reset_at: "2027-01-15T21:00:00Z",
      per_day_remaining: 0,
      per_day_total: 50,
      per_minute_remaining: 10,
      per_minute_total: 10,
    };
    const renewed = {
      ...expired,
      remaining: 50,
      per_day_remaining: 50,
      exhausted: false,
      next_reset_at: "2027-02-15T21:00:00Z",
    };
    let current = expired;
    let offline = false;
    let deferLookups = false;
    const lookups: ((value: unknown) => void)[] = [];
    let finishEmail!: (value: unknown) => void;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") return { enabled: true, signedIn: false, pending: false };
      if (type === "GET_LIMITS") {
        if (deferLookups) return new Promise((resolve) => lookups.push(resolve));
        if (offline) throw new Error("offline");
        return { rate_limit: current };
      }
      if (type === "REQUEST_EMAIL_BONUS")
        return new Promise((resolve) => {
          finishEmail = resolve;
        });
      return { ok: true };
    });
    root = createRoot(host);
    await act(async () => root.render(<App viewMode={viewMode} />));
    await typeOriginal("Use the renewed monthly allowance");
    await click("Get 50 more improvements?");
    await act(async () => {
      const field = host.querySelector<HTMLInputElement>('input[aria-label="Email"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field,
        "guest@example.com",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      host
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    current = renewed;
    if (trigger === "focus") await act(async () => window.dispatchEvent(new Event("focus")));
    else await act(async () => vi.advanceTimersByTime(60_000));
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("50/50");
    if (laterOutage) {
      offline = true;
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("—");
    }
    if (outstandingRead) {
      deferLookups = true;
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(lookups).toHaveLength(1);
    }
    const improveDisabled = button("Improve").disabled;
    if (!laterOutage) expect(improveDisabled).toBe(false);
    const lookupCount = vi
      .mocked(browser.runtime.sendMessage)
      .mock.calls.filter(([raw]) => (raw as { type: string }).type === "GET_LIMITS").length;
    await act(async () =>
      finishEmail({
        rate_limit: {
          ...expired,
          email: "guest@example.com",
          verification_pending: true,
          verification_resend_at: "2027-01-15T21:01:00Z",
        },
      }),
    );
    if (outstandingRead) {
      await act(async () =>
        lookups[0]!({
          rate_limit: {
            ...renewed,
            email: null,
            verification_pending: false,
            verification_resend_at: null,
          },
        }),
      );
    }
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain(
      laterOutage ? "—" : "50/50",
    );
    expect(button("Improve").disabled).toBe(improveDisabled);
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    await click("Confirm email");
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("guest@example.com");
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("Confirm your email");
    expect(
      vi
        .mocked(browser.runtime.sendMessage)
        .mock.calls.filter(([raw]) => (raw as { type: string }).type === "GET_LIMITS"),
    ).toHaveLength(lookupCount + (outstandingRead ? 1 : 0));
    if (outstandingRead) {
      await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
      await act(async () =>
        lookups[1]!({
          rate_limit: {
            ...renewed,
            email: "guest@example.com",
            verification_pending: true,
          },
        }),
      );
      expect(host.querySelector('[role="dialog"]')).toBeNull();
      await click("Confirm email");
      expect(host.querySelector('[role="dialog"]')?.textContent).toContain("Confirm your email");
      expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("50/50");
    }
  },
);

it.each([
  ["popup", "focus", "renewal"],
  ["sidepanel", "focus", "renewal"],
  ["popup", "poll", "renewal"],
  ["sidepanel", "poll", "renewal"],
  ["popup", "focus", "confirmation"],
  ["sidepanel", "focus", "confirmation"],
  ["popup", "poll", "confirmation"],
  ["sidepanel", "poll", "confirmation"],
] as const)(
  "accepts fresh email quota after an older %s %s lookup settles (%s)",
  async (viewMode, trigger, outcome) => {
    await act(async () => root.unmount());
    if (trigger === "poll") vi.useFakeTimers();
    const expired = {
      quota_source: "installation" as const,
      remaining: 0,
      total: 50,
      exhausted: true,
      next_reset_at: "2027-01-15T21:00:00Z",
      per_day_remaining: 0,
      per_day_total: 50,
      per_minute_remaining: 10,
      per_minute_total: 10,
    };
    let finishEmail!: (value: unknown) => void;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") return { enabled: true, signedIn: false, pending: false };
      // Each accepted read is a new DTO, as in production.
      if (type === "GET_LIMITS") return { rate_limit: { ...expired } };
      if (type === "REQUEST_EMAIL_BONUS")
        return new Promise((resolve) => {
          finishEmail = resolve;
        });
      return { ok: true };
    });
    root = createRoot(host);
    await act(async () => root.render(<App viewMode={viewMode} />));
    await typeOriginal("Use the allowance renewed during mail delivery");
    await click("Get 50 more improvements?");
    await act(async () => {
      const field = host.querySelector<HTMLInputElement>('input[aria-label="Email"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field,
        "guest@example.com",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      host
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    if (trigger === "focus") await act(async () => window.dispatchEvent(new Event("focus")));
    else await act(async () => vi.advanceTimersByTime(60_000));
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("0/50");
    expect(button("Improve").disabled).toBe(true);
    await act(async () =>
      finishEmail({
        rate_limit: {
          ...expired,
          remaining: 50,
          per_day_remaining: 50,
          exhausted: false,
          total: outcome === "confirmation" ? 100 : 50,
          per_day_total: outcome === "confirmation" ? 100 : 50,
          next_reset_at:
            outcome === "confirmation" ? expired.next_reset_at : "2027-02-15T21:00:00Z",
          email: "guest@example.com",
          verification_pending: outcome !== "confirmation",
          bonus_claimed: outcome === "confirmation",
          email_verified: outcome === "confirmation",
        },
      }),
    );
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain(
      outcome === "confirmation" ? "50/100" : "50/50",
    );
    if (outcome === "renewal") {
      expect(host.querySelector('[role="dialog"]')?.textContent).toContain("Confirm your email");
      await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    }
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(button("Improve").disabled).toBe(false);
    if (outcome === "renewal") {
      await click("Confirm email");
      expect(host.querySelector('[role="dialog"]')?.textContent).toContain("guest@example.com");
      expect(host.querySelector('[role="dialog"]')?.textContent).toContain("Confirm your email");
    } else {
      expect(host.querySelector(".upgrade-banner")).toBeNull();
      expect(
        [...host.querySelectorAll("button")].some((item) => item.textContent === "Confirm email"),
      ).toBe(false);
    }
  },
);

it.each(["popup", "sidepanel"] as const)(
  "closes an older-period confirmed email reply while newer counters are revalidated in %s",
  async (viewMode) => {
    await act(async () => root.unmount());
    const expired = {
      quota_source: "installation" as const,
      remaining: 0,
      total: 50,
      exhausted: true,
      per_day_remaining: 0,
      per_day_total: 50,
      per_minute_remaining: 10,
      per_minute_total: 10,
      next_reset_at: "2027-01-15T21:00:00Z",
    };
    let quotaReads = 0;
    let finishEmail!: (value: unknown) => void;
    let finishQuota!: (value: unknown) => void;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") return { enabled: true, signedIn: false, pending: false };
      if (type === "GET_LIMITS") {
        if (++quotaReads === 1) return expired;
        if (quotaReads === 2) return { ...expired, next_reset_at: "2027-02-15T21:00:00Z" };
        return new Promise((resolve) => {
          finishQuota = resolve;
        });
      }
      if (type === "REQUEST_EMAIL_BONUS")
        return new Promise((resolve) => {
          finishEmail = resolve;
        });
      return { ok: true };
    });
    root = createRoot(host);
    await act(async () => root.render(<App viewMode={viewMode} />));
    await click("Get 50 more improvements?");
    await act(async () => {
      const field = host.querySelector<HTMLInputElement>('input[aria-label="Email"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field,
        "guest@example.com",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      host
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () =>
      finishEmail({
        ...expired,
        remaining: 50,
        total: 100,
        per_day_remaining: 50,
        per_day_total: 100,
        exhausted: false,
        bonus_claimed: true,
        email_verified: true,
        email: "guest@example.com",
        verification_pending: false,
      }),
    );
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("0/50");
    expect(finishQuota).toBeTypeOf("function");
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector(".upgrade-banner")).not.toBeNull();
    expect(
      [...host.querySelectorAll("button")].some((item) => item.textContent === "Confirm email"),
    ).toBe(false);
    await act(async () => finishQuota({ ok: false }));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector(".upgrade-banner")).toBeNull();
    expect(button("Retry limits")).toBeDefined();
  },
);

it.each([
  ["popup", "paid"],
  ["sidepanel", "paid"],
  ["popup", "absent"],
  ["sidepanel", "absent"],
  ["popup", "outage"],
  ["sidepanel", "outage"],
] as const)(
  "revalidates an in-flight package lookup after email confirmation in %s (%s)",
  async (viewMode, outcome) => {
    await act(async () => root.unmount());
    const installation = {
      quota_source: "installation" as const,
      paid_access_status: "absent" as const,
      paid_capability_absent: true,
      remaining: 0,
      total: 50,
      exhausted: true,
      per_day_remaining: 0,
      per_day_total: 50,
      per_minute_remaining: 10,
      per_minute_total: 10,
    };
    const confirmed = {
      ...installation,
      remaining: 50,
      total: 100,
      per_day_remaining: 50,
      per_day_total: 100,
      exhausted: false,
      bonus_claimed: true,
      email_verified: true,
      email: "buyer@example.com",
      verification_pending: false,
    };
    const paid = {
      ...confirmed,
      quota_source: "paid" as const,
      paid_access_status: undefined,
      paid_capability_absent: undefined,
      remaining: 12,
      total: 15,
      per_day_remaining: 12,
      per_day_total: 15,
    };
    let initial = true;
    const lookups: ((value: unknown) => void)[] = [];
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS")
        return {
          enabled: true,
          signedIn: true,
          userId: "buyer",
          pending: false,
          purchaseUrl: "https://portal.test/ru/products/prompt_optimizer",
        };
      if (type === "GET_LIMITS") {
        if (initial) {
          initial = false;
          return { rate_limit: installation };
        }
        return new Promise((resolve) => lookups.push(resolve));
      }
      if (type === "REQUEST_EMAIL_BONUS")
        return {
          rate_limit: {
            ...installation,
            email: "buyer@example.com",
            verification_pending: true,
          },
        };
      if (type === "CONFIRM_EMAIL_BONUS") return { rate_limit: confirmed };
      return { ok: true };
    });
    root = createRoot(host);
    await act(async () => root.render(<App viewMode={viewMode} />));
    await typeOriginal("Use the purchased balance");
    await click("Get 50 more improvements?");
    const input = async (label: string, value: string) => {
      await act(async () => {
        const field = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          field,
          value,
        );
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    const submit = async () => {
      await act(async () =>
        host
          .querySelector("form")!
          .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
      );
    };
    await input("Email", "buyer@example.com");
    await submit();
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(lookups).toHaveLength(1);
    await input("Verification code", "123456");
    await submit();
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("50/100");
    expect(button("Improve").disabled).toBe(false);
    expect(lookups).toHaveLength(2);
    expect(host.textContent).toContain("Checking package…");
    expect(host.textContent).not.toContain("No purchased package");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    await act(async () => lookups[0]!({ rate_limit: paid }));
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("50/100");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    await act(async () =>
      lookups[1]!(
        outcome === "outage"
          ? { ok: false }
          : {
              rate_limit:
                outcome === "paid" ? { ...paid, remaining: 11, per_day_remaining: 11 } : confirmed,
            },
      ),
    );
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector(".upgrade-banner")).toBeNull();
    if (outcome === "paid") {
      expect(host.textContent).toContain("Available: 11 · Purchased: 15");
      expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("11/15");
    } else if (outcome === "absent") {
      expect(host.textContent).toContain("No purchased package");
      expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("50/100");
    } else {
      expect(host.textContent).toContain("Package data unavailable");
      expect(button("Retry limits")).toBeDefined();
    }
    expect(button("Buy Prompt Optimizer package").disabled).toBe(outcome === "outage");
  },
);

it.each([
  ["popup", "focus"],
  ["sidepanel", "focus"],
  ["popup", "poll"],
  ["sidepanel", "poll"],
] as const)(
  "pauses checkout while a late installation result replaces a %s %s package lookup",
  async (viewMode, trigger) => {
    await act(async () => root.unmount());
    if (trigger === "poll") vi.useFakeTimers();
    const installation = {
      quota_source: "installation" as const,
      paid_access_status: "absent" as const,
      paid_capability_absent: true,
      remaining: 1,
      total: 50,
      exhausted: false,
      per_day_remaining: 1,
      per_day_total: 50,
      per_minute_remaining: 10,
      per_minute_total: 10,
    };
    const paid = {
      ...installation,
      quota_source: "paid" as const,
      paid_access_status: undefined,
      paid_capability_absent: undefined,
      remaining: 12,
      total: 15,
      per_day_remaining: 12,
      per_day_total: 15,
    };
    let initial = true;
    let finishImprove!: (value: unknown) => void;
    const lookups: ((value: unknown) => void)[] = [];
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS")
        return {
          enabled: true,
          signedIn: true,
          userId: "buyer",
          pending: false,
          purchaseUrl: "https://portal.test/ru/products/prompt_optimizer",
        };
      if (type === "GET_LIMITS") {
        if (initial) {
          initial = false;
          return { rate_limit: installation };
        }
        return new Promise((resolve) => lookups.push(resolve));
      }
      if (type === "IMPROVE_REQUEST")
        return new Promise((resolve) => {
          finishImprove = resolve;
        });
      return { ok: true };
    });
    root = createRoot(host);
    await act(async () => root.render(<App viewMode={viewMode} />));
    await typeOriginal("Keep the last free result after purchasing a package");
    await click("Improve");
    if (trigger === "focus") await act(async () => window.dispatchEvent(new Event("focus")));
    else await act(async () => vi.advanceTimersByTime(60_000));
    expect(lookups).toHaveLength(1);
    await act(async () =>
      finishImprove({
        request_id: "last-free-result",
        improved_text: "Useful installation result",
        rate_limit: { ...installation, remaining: 0, per_day_remaining: 0, exhausted: true },
      }),
    );
    expect(host.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe(
      "Useful installation result",
    );
    expect(lookups).toHaveLength(2);
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain(
      "Get 50 more improvements?",
    );
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    expect(host.textContent).toContain("Checking package…");
    expect(host.textContent).not.toContain("No purchased package");
    await act(async () => lookups[0]!({ rate_limit: paid }));
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    await click("Buy Prompt Optimizer package");
    expect(browser.tabs.create).not.toHaveBeenCalled();
    await act(async () =>
      lookups[1]!({ rate_limit: { ...paid, remaining: 11, per_day_remaining: 11 } }),
    );
    expect(host.textContent).toContain("Available: 11 · Purchased: 15");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe(
      "Useful installation result",
    );
  },
);

it.each([
  ["popup", "api"],
  ["sidepanel", "api"],
  ["popup", "transport"],
  ["sidepanel", "transport"],
  ["popup", "invalid"],
  ["sidepanel", "invalid"],
  ["popup", "superseded"],
  ["sidepanel", "superseded"],
] as const)(
  "handles a failed Improve quota check without stale checkout in %s (%s)",
  async (viewMode, failure) => {
    await act(async () => root.unmount());
    const reserved = {
      quota_source: "installation" as const,
      paid_access_status: "absent" as const,
      paid_capability_absent: true,
      remaining: 0,
      total: 50,
      exhausted: false,
      pending_improvements: 1,
      per_day_remaining: 0,
      per_day_total: 50,
      per_minute_remaining: 10,
      per_minute_total: 10,
    };
    const paid = {
      ...reserved,
      quota_source: "paid" as const,
      paid_access_status: undefined,
      paid_capability_absent: undefined,
      remaining: 12,
      total: 15,
      per_day_remaining: 12,
      per_day_total: 15,
      pending_improvements: 0,
    };
    let quotaReads = 0;
    let rejectOld!: (reason: unknown) => void;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS")
        return {
          enabled: true,
          signedIn: true,
          userId: "buyer",
          pending: false,
          purchaseUrl: "https://portal.test/ru/products/prompt_optimizer",
        };
      if (type === "GET_LIMITS") {
        if (++quotaReads === 1) return { rate_limit: reserved };
        if (quotaReads > 2) return { rate_limit: paid };
        if (failure === "superseded")
          return new Promise((_resolve, reject) => {
            rejectOld = reject;
          });
        if (failure === "transport") throw new Error("Failed to fetch");
        if (failure === "invalid") return { ok: true };
        return {
          type: "LIMITS_ERROR",
          error: { kind: "api", status: 503, detail: "Package service unavailable" },
        };
      }
      return { ok: true };
    });
    root = createRoot(host);
    await act(async () => root.render(<App viewMode={viewMode} />));
    await typeOriginal("Check reserved capacity before executing");
    expect(button("Improve").disabled).toBe(false);
    await click("Improve");
    if (failure === "superseded") {
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(host.textContent).toContain("Available: 12 · Purchased: 15");
      await act(async () => rejectOld(new Error("Failed to fetch")));
      expect(host.textContent).toContain("Available: 12 · Purchased: 15");
      expect(host.textContent).not.toContain("Package data unavailable");
      expect(host.querySelector(".error-toast")).toBeNull();
      expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
    } else {
      expect(host.textContent).toContain("Package data unavailable");
      expect(host.textContent).not.toContain("No purchased package");
      expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("—");
      expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
      await click("Buy Prompt Optimizer package");
      expect(browser.tabs.create).not.toHaveBeenCalled();
      await click("Retry limits");
      expect(host.textContent).toContain("Available: 12 · Purchased: 15");
      expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
    }
    expect(
      vi
        .mocked(browser.runtime.sendMessage)
        .mock.calls.some(([raw]) => (raw as { type: string }).type === "IMPROVE_REQUEST"),
    ).toBe(false);
  },
);

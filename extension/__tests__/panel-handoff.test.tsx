import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { LIMITS } from "../shared/constants";
import {
  expectPanelHandoff,
  expectedPanelHandoffs,
  confirmPanelHandoff,
  panelHandoffCommitKey,
} from "../shared/panel-handoff";
import { SidepanelApp } from "../entrypoints/sidepanel/SidepanelApp";

let sessionState: Record<string, unknown>;
let host: HTMLDivElement;
let root: Root;
const selected = {
  browserSessionId: "test-session",
  id: "selection-session",
  expiresAt: Date.now() + 300000,
  draft: {
    sourceTabId: 42,
    sourceSessionId: "test-session",
    optimizer_screen: "result",
    result_context: { mode: "ai", goal: "general" },
    activeTab: "improve",
    original: "Selected text",
    improved: "Improved selection",
    changes: [],
    goal: "general",
    lastRequestId: "selected-result",
    lastRequestContextKey: "ai|general|Selected text",
    lastModel: null,
    lastLatencyMs: null,
    attemptN: 1,
  },
};

async function change(key: string, value: unknown) {
  await act(async () => {
    const listener = vi.mocked(browser.storage.onChanged.addListener).mock.calls.at(-1)![0];
    listener({ [key]: { newValue: value } }, "local");
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionState = { optimizer_browser_session: "test-session" };
  vi.mocked(browser.storage.session.remove).mockImplementation(async (keys) => {
    for (const key of [keys].flat()) delete sessionState[key];
  });
  vi.mocked(browser.storage.session.set).mockImplementation(async (values) => {
    Object.assign(sessionState, values);
  });
  vi.mocked(browser.storage.session.get).mockImplementation(async () => ({ ...sessionState }));
  vi.mocked(browser.windows.getCurrent).mockResolvedValue({ id: 7 } as never);
  vi.mocked(browser.tabs.get).mockResolvedValue({ id: 42, url: "https://chatgpt.com" } as never);
  vi.mocked(browser.tabs.query).mockResolvedValue([{ id: 99, url: "https://claude.ai" }] as never);
  vi.mocked(browser.tabs.sendMessage).mockResolvedValue({ success: true });
  vi.mocked(browser.storage.local.get).mockResolvedValue({ audience_mode: "ai", library: [] });
  vi.mocked(browser.storage.local.set).mockResolvedValue(undefined);
  vi.mocked(browser.storage.local.remove).mockResolvedValue(undefined);
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) => {
    const msg = message as { type?: string; windowId: number; id: string };
    if (msg.type === "CONFIRM_PANEL_HANDOFF") return confirmPanelHandoff(msg.windowId, msg.id);
    if (msg.type === "AUTH_STATUS") return { enabled: false, signedIn: false, pending: false };
    return msg.type === "CLOSE_PANEL_FOR_ROLLBACK" ? { closed: false } : { ok: true };
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

it("loads a handoff when a new panel starts and retains the source for Insert", async () => {
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    audience_mode: "ai",
    library: [],
    "optimizer_panel_handoff_7_selection-session": selected,
  });
  await act(async () => root.render(<SidepanelApp />));
  expect(host.querySelector(".result-screen")?.textContent).toContain("Improved selection");
  expect(browser.storage.local.remove).toHaveBeenCalledWith(
    "optimizer_panel_handoff_7_selection-session",
  );
  await act(async () => {
    Array.from(host.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Insert"))!
      .click();
  });
  expect(browser.tabs.sendMessage).toHaveBeenCalledWith(42, {
    type: "PASTE_TEXT",
    payload: { text: "Improved selection", account_epoch: "" },
  });
});

it("updates an already-open panel only for handoffs addressed to its window", async () => {
  await act(async () => root.render(<SidepanelApp />));
  await change("optimizer_panel_handoff_8_other-session", selected);
  expect(host.querySelector(".result-screen")).toBeNull();
  await change("optimizer_panel_handoff_7_selection-session", selected);
  expect(host.querySelector(".result-screen")?.textContent).toContain("Improved selection");
  // A second selection must replace the displayed session, rather than restore its old result.
  await change("optimizer_panel_handoff_7_second-selection", {
    browserSessionId: "test-session",
    id: "second-selection",
    expiresAt: Date.now() + 300000,
    draft: {
      ...selected.draft,
      original: "Second selection",
      improved: "",
      optimizer_screen: "input",
    },
  });
  expect(host.querySelector(".result-screen")).toBeNull();
  expect((host.querySelector("textarea") as HTMLTextAreaElement).value).toBe("Second selection");
});

it("renders the normal app when the initial handoff read fails", async () => {
  vi.mocked(browser.storage.local.get).mockRejectedValueOnce(new Error("storage failed"));
  await act(async () => root.render(<SidepanelApp />));
  expect(host.querySelector(".original-textarea")).not.toBeNull();
  await change("optimizer_panel_handoff_7_selection-session", selected);
  expect(host.querySelector(".result-screen")?.textContent).toContain("Improved selection");
});

it.each(["expired", "legacy"])(
  "does not restore a %s panel handoff at startup or from an event",
  async (kind) => {
    const stale = { ...selected, expiresAt: kind === "expired" ? Date.now() - 1 : undefined };
    vi.mocked(browser.storage.local.get).mockResolvedValue({
      audience_mode: "ai",
      library: [],
      "optimizer_panel_handoff_7_selection-session": stale,
    });
    await act(async () => root.render(<SidepanelApp />));
    expect(host.querySelector(".result-screen")).toBeNull();
    expect((host.querySelector("textarea") as HTMLTextAreaElement).value).toBe("");
    await change("optimizer_panel_handoff_7_selection-session", selected);
    expect(host.querySelector(".result-screen")?.textContent).toContain("Improved selection");
    await change("optimizer_panel_handoff_7_selection-session", {
      ...stale,
      draft: { ...selected.draft, improved: "Stale result" },
    });
    expect(host.querySelector(".result-screen")?.textContent).toContain("Improved selection");
    expect(host.querySelector(".result-screen")?.textContent).not.toContain("Stale result");
  },
);

it("takes the newest pending handoff and retires older payloads so reopening cannot replay them", async () => {
  const olderKey = "optimizer_panel_handoff_7_older";
  const newerKey = "optimizer_panel_handoff_7_newer";
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    audience_mode: "ai",
    library: [],
    [olderKey]: { ...selected, id: "older", expiresAt: Date.now() + 60000 },
    [newerKey]: {
      ...selected,
      id: "newer",
      expiresAt: Date.now() + 300000,
      draft: { ...selected.draft, improved: "Newest result" },
    },
    optimizer_panel_handoff_8_other: { ...selected },
  });
  await act(async () => root.render(<SidepanelApp />));
  expect(host.querySelector(".result-screen")?.textContent).toContain("Newest result");
  expect(browser.storage.local.remove).toHaveBeenCalledWith(newerKey);
  expect(browser.storage.local.remove).toHaveBeenCalledWith([olderKey]);
  expect(browser.storage.local.remove).not.toHaveBeenCalledWith([
    "optimizer_panel_handoff_8_other",
  ]);
});

it("does not let cleanup deletion events discard a live handoff during startup", async () => {
  let finishRead!: (value: Record<string, unknown>) => void;
  let initialRead = true;
  vi.mocked(browser.storage.local.get).mockImplementation(async (key) => {
    if (key === null && initialRead) {
      initialRead = false;
      return new Promise((resolve) => {
        finishRead = resolve;
      });
    }
    return { audience_mode: "ai", library: [] };
  });
  await act(async () => root.render(<SidepanelApp />));
  await change("optimizer_panel_handoff_7_expired", undefined);
  await act(async () =>
    finishRead({
      optimizer_panel_handoff_7_live: selected,
      optimizer_panel_handoff_7_expired: { ...selected, expiresAt: Date.now() - 1 },
    }),
  );
  expect(host.querySelector(".result-screen")?.textContent).toContain("Improved selection");
});

it.each(["rejected", "accepted", "unavailable"])(
  "reconciles a committed startup handoff after a newer live transfer is %s",
  async (outcome) => {
    const key = "optimizer_panel_handoff_7_committedA";
    const data: Record<string, unknown> = {
      audience_mode: "ai",
      library: [],
      [key]: { ...selected, requiresConfirmation: true },
    };
    await browser.storage.session.set({
      [panelHandoffCommitKey(7, selected.id)]: {
        browserSessionId: "test-session",
        expiresAt: Date.now() + 300000,
      },
    });
    let finishRead!: () => void;
    let firstRead = true;
    vi.mocked(browser.storage.local.get).mockImplementation(async (keys) => {
      if (keys === null && firstRead) {
        firstRead = false;
        return new Promise((resolve) => (finishRead = () => resolve({ ...data })));
      }
      return { ...data };
    });
    vi.mocked(browser.storage.local.remove).mockImplementation(async (keys) => {
      for (const key of [keys].flat()) delete data[key];
    });
    const send = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
    let finishConfirmation!: () => void;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) => {
      const msg = message as { type?: string; id?: string };
      if (msg.type === "CONFIRM_PANEL_HANDOFF" && msg.id === "provisionalB")
        return new Promise((resolve, reject) => {
          finishConfirmation = () => {
            if (outcome === "unavailable") reject(new Error("Confirmation unavailable"));
            else resolve({ committed: outcome === "accepted" });
          };
        });
      return send(message as never);
    });
    await act(async () => root.render(<SidepanelApp />));
    await change("optimizer_panel_handoff_7_provisionalB", {
      ...selected,
      id: "provisionalB",
      requiresConfirmation: true,
      draft: { ...selected.draft, improved: "B result" },
    });
    await act(async () => finishRead());
    expect(data[key]).toBeDefined();
    expect(host.querySelector(".result-screen")).toBeNull();
    await act(async () => finishConfirmation());
    if (outcome === "unavailable") {
      expect(data[key]).toBeDefined();
      expect([...host.querySelectorAll("button")].some((b) => b.textContent === "Retry")).toBe(
        true,
      );
    } else {
      expect(host.querySelector(".result-screen")?.textContent).toContain(
        outcome === "accepted" ? "B result" : "Improved selection",
      );
    }
  },
);

it("preserves a fallback snapshot when an intervening live confirmation is unavailable", async () => {
  const key = "optimizer_panel_handoff_7_committedA";
  const liveKey = "optimizer_panel_handoff_7_unavailableB";
  const data: Record<string, unknown> = {
    audience_mode: "ai",
    library: [],
    [key]: { ...selected, requiresConfirmation: true },
    optimizer_panel_handoff_7_rejectedX: {
      ...selected,
      id: "rejectedX",
      requiresConfirmation: true,
      expiresAt: selected.expiresAt + 1,
    },
  };
  await browser.storage.session.set({
    [panelHandoffCommitKey(7, selected.id)]: {
      browserSessionId: "test-session",
      expiresAt: Date.now() + 300000,
    },
  });
  vi.mocked(browser.storage.local.get).mockImplementation(async () => ({ ...data }));
  vi.mocked(browser.storage.local.remove).mockImplementation(async (keys) => {
    for (const key of [keys].flat()) delete data[key];
  });
  const send = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
  let rejectSnapshot!: () => void;
  let failLive!: () => void;
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) => {
    const msg = message as { type?: string; id?: string };
    if (msg.type === "CONFIRM_PANEL_HANDOFF" && msg.id === "rejectedX")
      return new Promise((resolve) => (rejectSnapshot = () => resolve({ committed: false })));
    if (msg.type === "CONFIRM_PANEL_HANDOFF" && msg.id === "unavailableB")
      return new Promise((_, reject) => (failLive = () => reject(new Error("Unavailable"))));
    return send(message as never);
  });
  await act(async () => root.render(<SidepanelApp />));
  data[liveKey] = { ...selected, id: "unavailableB", requiresConfirmation: true };
  await change(liveKey, data[liveKey]);
  await act(async () => rejectSnapshot());
  expect(data[key]).toBeDefined();
  await act(async () => failLive());
  expect(data[key]).toBeDefined();
  expect(data[liveKey]).toBeDefined();
  expect(host.querySelector(".result-screen")).toBeNull();
  expect([...host.querySelectorAll("button")].some((b) => b.textContent === "Retry")).toBe(true);
});

it("retries the initial read to recover a handoff written before subscription", async () => {
  vi.mocked(browser.storage.local.get).mockRejectedValueOnce(new Error("temporary read failure"));
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    audience_mode: "ai",
    library: [],
    "optimizer_panel_handoff_7_selection-session": selected,
  });
  await act(async () => root.render(<SidepanelApp />));
  expect(host.querySelector(".result-screen")?.textContent).toContain("Improved selection");
});

it("shows a recoverable error instead of an unrelated draft when both initial reads fail", async () => {
  vi.mocked(browser.storage.local.get)
    .mockRejectedValueOnce(new Error("read failed"))
    .mockRejectedValueOnce(new Error("retry failed"));
  await act(async () => root.render(<SidepanelApp />));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    "Could not load the transferred prompt",
  );
  expect(host.querySelector("textarea")).toBeNull();
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    audience_mode: "ai",
    library: [],
    "optimizer_panel_handoff_7_selection-session": selected,
  });
  await act(async () => host.querySelector("button")!.click());
  expect(host.querySelector(".result-screen")?.textContent).toContain("Improved selection");
});

it("keeps two active browser windows on their own transferred sessions", async () => {
  await act(async () => root.render(<SidepanelApp />));
  const secondHost = document.createElement("div");
  document.body.appendChild(secondHost);
  const secondRoot = createRoot(secondHost);
  vi.mocked(browser.windows.getCurrent).mockResolvedValue({ id: 8 } as never);
  try {
    await act(async () => secondRoot.render(<SidepanelApp />));
    const listeners = vi
      .mocked(browser.storage.onChanged.addListener)
      .mock.calls.map(([listener]) => listener);
    const deliver = async (key: string, value: unknown) => {
      await act(async () => {
        for (const listener of listeners) listener({ [key]: { newValue: value } }, "local");
      });
    };
    await deliver("optimizer_panel_handoff_7_first", selected);
    await deliver("optimizer_panel_handoff_8_second", {
      ...selected,
      id: "second",
      draft: { ...selected.draft, improved: "Window eight result" },
    });
    expect(host.querySelector(".result-screen")?.textContent).toContain("Improved selection");
    expect(secondHost.querySelector(".result-screen")?.textContent).toContain(
      "Window eight result",
    );
  } finally {
    await act(async () => secondRoot.unmount());
    secondHost.remove();
  }
});

it("preserves the addressed panel when native rollback close is unavailable", async () => {
  const close = vi.spyOn(window, "close").mockImplementation(() => {});
  await act(async () => root.render(<SidepanelApp />));
  await change("optimizer_panel_handoff_7_selection-session", selected);
  const listener = vi.mocked(browser.runtime.onMessage.addListener).mock.calls.at(-1)![0];
  await listener({ type: "PANEL_HANDOFF_FAILED", windowId: 8 }, {} as never, vi.fn());
  expect(close).not.toHaveBeenCalled();
  await act(async () =>
    listener(
      {
        type: "PANEL_HANDOFF_FAILED",
        windowId: 7,
        openedAfter: 0,
        failedHandoffId: "selection-session",
      },
      {} as never,
      vi.fn(),
    ),
  );
  expect(close).not.toHaveBeenCalled();
  expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
    expect.objectContaining({ type: "CLOSE_PANEL_FOR_ROLLBACK", windowId: 7 }),
  );
});

it("closes a newly opened panel after a rejected handoff write even during delayed startup", async () => {
  let finishWindow!: (value: { id: number }) => void;
  vi.mocked(browser.windows.getCurrent).mockReturnValue(
    new Promise((resolve) => {
      finishWindow = resolve;
    }) as never,
  );
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) => {
    if ((message as { type?: string }).type === "CONFIRM_PANEL_HANDOFF") {
      const msg = message as { windowId: number; id: string };
      return confirmPanelHandoff(msg.windowId, msg.id);
    }
    if ((message as { type?: string }).type === "CLOSE_PANEL_FOR_ROLLBACK") {
      const { closePanelForRollback } = await import("../shared/panel-handoff");
      const msg = message as { windowId: number; requestId: string; failedHandoffId: string };
      return closePanelForRollback(msg.windowId, msg.requestId, msg.failedHandoffId);
    }
    for (const [listener] of vi.mocked(browser.runtime.onMessage.addListener).mock.calls) {
      const result = listener(message, {} as never, vi.fn());
      if (result !== undefined) await result;
    }
    // Emulate the background listener winning the direct response channel.
    return undefined;
  });
  const close = vi.fn().mockResolvedValue(undefined);
  Object.assign(browser, { sidePanel: { close } });
  const { requestPanelRollback } = await import("../shared/panel-handoff");
  const { setOptimizerHandoff } = await import("../shared/storage");
  vi.mocked(browser.storage.local.set).mockRejectedValueOnce(new Error("Handoff write failed"));
  await expect(setOptimizerHandoff("optimizer_panel_handoff_7_failed-A", selected)).rejects.toThrow(
    "Handoff write failed",
  );
  const cleanup = requestPanelRollback(7, 0, "failed-A");
  try {
    await act(async () => root.render(<SidepanelApp />));
    expect(close).not.toHaveBeenCalled();
    await act(async () => finishWindow({ id: 7 }));
    expect(close).toHaveBeenCalledOnce();
    const requests = vi
      .mocked(browser.runtime.sendMessage)
      .mock.calls.filter(
        ([msg]) => (msg as { type?: string }).type === "PANEL_HANDOFF_FAILED",
      ).length;
    await act(async () => {
      await browser.runtime.sendMessage({ type: "PANEL_READY", windowId: 7 });
    });
    expect(close).toHaveBeenCalledOnce();
    expect(
      vi
        .mocked(browser.runtime.sendMessage)
        .mock.calls.filter(([msg]) => (msg as { type?: string }).type === "PANEL_HANDOFF_FAILED"),
    ).toHaveLength(requests);
  } finally {
    cleanup();
  }
});

it("preserves an already-open panel and its edits when another optimizer's transfer fails", async () => {
  const close = vi.spyOn(window, "close").mockImplementation(() => {});
  await act(async () => root.render(<SidepanelApp />));
  await act(async () => {
    const field = host.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      field,
      "Previous panel edits",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const listener = vi.mocked(browser.runtime.onMessage.addListener).mock.calls.at(-1)![0];
  await act(async () => {
    await listener(
      { type: "PANEL_HANDOFF_FAILED", windowId: 7, openedAfter: Date.now() + 1000 },
      {} as never,
      vi.fn(),
    );
  });
  expect(close).not.toHaveBeenCalled();
  expect((host.querySelector("textarea") as HTMLTextAreaElement).value).toBe(
    "Previous panel edits",
  );
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("previous session");
});

it("preserves a different accepted handoff when an older failed transfer rolls back", async () => {
  const close = vi.spyOn(window, "close").mockImplementation(() => {});
  await act(async () => root.render(<SidepanelApp />));
  await change("optimizer_panel_handoff_7_selection-session", selected);
  const listener = vi.mocked(browser.runtime.onMessage.addListener).mock.calls.at(-1)![0];
  await act(async () => {
    await listener(
      { type: "PANEL_HANDOFF_FAILED", windowId: 7, openedAfter: 0, failedHandoffId: "failed-A" },
      {} as never,
      vi.fn(),
    );
  });
  expect(close).not.toHaveBeenCalled();
  expect(host.querySelector(".result-screen")?.textContent).toContain("Improved selection");
});

it("rechecks transfer ownership after a delayed rollback acknowledgement", async () => {
  const close = vi.spyOn(window, "close").mockImplementation(() => {});
  await act(async () => root.render(<SidepanelApp />));
  await change("optimizer_panel_handoff_7_failed-A", { ...selected, id: "failed-A" });
  let acknowledge!: () => void;
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) => {
    if ((message as { type?: string }).type === "CONFIRM_PANEL_HANDOFF") {
      const msg = message as { windowId: number; id: string };
      return confirmPanelHandoff(msg.windowId, msg.id);
    }
    if ((message as { type?: string }).type === "PANEL_ROLLBACK_ACK")
      return new Promise<void>((resolve) => {
        acknowledge = resolve;
      });
    return { ok: true };
  });
  const listener = vi.mocked(browser.runtime.onMessage.addListener).mock.calls.at(-1)![0];
  let handled!: unknown;
  await act(async () => {
    handled = listener(
      { type: "PANEL_HANDOFF_FAILED", windowId: 7, openedAfter: 0, failedHandoffId: "failed-A" },
      {} as never,
      vi.fn(),
    );
  });
  await change("optimizer_panel_handoff_7_new-B", {
    ...selected,
    id: "new-B",
    draft: { ...selected.draft, improved: "B result" },
  });
  await act(async () => {
    acknowledge();
    await handled;
  });
  expect(close).not.toHaveBeenCalled();
  expect(host.querySelector(".result-screen")?.textContent).toContain("B result");
});

it.each(["previous-browser", undefined])(
  "does not accept stale or unversioned panel transfers after window ID reuse (%s)",
  async (staleSession) => {
    vi.mocked(browser.storage.local.get).mockResolvedValue({
      audience_mode: "ai",
      library: [],
      optimizer_panel_handoff_7_old: { ...selected, browserSessionId: staleSession },
    });
    await act(async () => root.render(<SidepanelApp />));
    expect(host.textContent).not.toContain("Improved selection");
    await change("optimizer_panel_handoff_7_old", { ...selected, browserSessionId: staleSession });
    expect(host.textContent).not.toContain("Improved selection");
  },
);

it("loads a panel handoff without a full-store scan or unrelated payloads in its snapshot", async () => {
  const data: Record<string, unknown> = {
    audience_mode: "ai",
    library: [
      { id: "library-entry", createdAt: 1, original: "l".repeat(6 * 1024 * 1024), improved: "" },
    ],
    pending_library_saves: [{ original: "p".repeat(1024 * 1024) }],
    optimizer_panel_handoff_7_selection: selected,
    optimizer_panel_handoff_8_other: {
      ...selected,
      draft: { ...selected.draft, improved: "Other window" },
    },
  };
  Object.assign(browser.storage.local, { getKeys: vi.fn(async () => Object.keys(data)) });
  vi.mocked(browser.storage.local.get).mockImplementation(async (keys) => {
    if (keys === null || keys === undefined)
      throw new Error("Full-store scan during panel startup");
    if (
      Array.isArray(keys) &&
      keys.some(
        (key) =>
          key === "library" ||
          key === "pending_library_saves" ||
          key.startsWith("optimizer_panel_handoff_8_"),
      )
    )
      throw new Error("Unrelated payload in handoff snapshot");
    return Object.fromEntries([keys].flat().map((key) => [key, data[key as string]]));
  });
  try {
    await act(async () => root.render(<SidepanelApp />));
    expect(host.textContent).toContain("Improved selection");
    expect(host.textContent).not.toContain("Other window");
    expect(browser.storage.local.get).toHaveBeenCalledWith(["optimizer_panel_handoff_7_selection"]);
  } finally {
    Reflect.deleteProperty(browser.storage.local, "getKeys");
  }
});

it.each(["expired", "removed"])(
  "does not mount an unrelated draft after failed reads and a %s transfer on Retry",
  async (state) => {
    vi.mocked(browser.storage.session.get).mockResolvedValue({
      optimizer_browser_session: "test-session",
      optimizer_panel_intent_7_expected: { createdAt: Date.now() },
    });
    vi.mocked(browser.storage.local.get)
      .mockRejectedValueOnce(new Error("Read failed"))
      .mockRejectedValueOnce(new Error("Retry read failed"));
    await act(async () => root.render(<SidepanelApp />));
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    vi.mocked(browser.storage.local.get).mockResolvedValue({
      audience_mode: "ai",
      library: [],
      ...(state === "expired"
        ? { optimizer_panel_handoff_7_old: { ...selected, expiresAt: Date.now() - 1 } }
        : {}),
      optimizer_draft_other: {
        ...selected.draft,
        original: "Unrelated B",
        improved: "Unrelated B result",
        draftSessionId: "other",
        draftCreatedAt: Date.now(),
        updatedAt: Date.now(),
      },
    });
    await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(host.querySelector(".popup-container")).toBeNull();
    expect(host.textContent).not.toContain("Unrelated B");
    await change("optimizer_panel_handoff_7_recovered", selected);
    expect(host.querySelector(".result-screen")?.textContent).toContain("Improved selection");
  },
);

it("can retry an ordinary panel into a fresh editor without substituting another draft", async () => {
  vi.mocked(browser.storage.local.get)
    .mockRejectedValueOnce(new Error("read failed"))
    .mockRejectedValueOnce(new Error("retry failed"));
  await act(async () => root.render(<SidepanelApp />));
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    audience_mode: "ai",
    library: [],
    optimizer_draft_other: {
      ...selected.draft,
      original: "Other session B",
      improved: "Other result B",
      draftSessionId: "b",
      draftCreatedAt: Date.now(),
      updatedAt: Date.now(),
    },
  });
  await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
  expect(host.querySelector(".popup-container")).not.toBeNull();
  expect(host.querySelector<HTMLTextAreaElement>(".original-textarea")!.value).toBe("");
  expect(host.textContent).not.toContain("Other session B");
});

it("keeps an existing editor when transfer intent is queued but the transfer never commits", async () => {
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    audience_mode: "ai",
    library: [],
    optimizer_panel_handoff_7_initial: selected,
  });
  await act(async () => root.render(<SidepanelApp />));
  const incoming = {
    ...selected,
    id: "failed-open",
    draft: { ...selected.draft, improved: "Must not replace prior editor" },
  };
  await act(async () => {
    const listener = vi.mocked(browser.storage.onChanged.addListener).mock.calls.at(-1)![0];
    listener({ optimizer_panel_intent_7_failed: { newValue: incoming } }, "session");
    listener({ optimizer_panel_intent_7_failed: { newValue: undefined } }, "session");
  });
  expect(host.querySelector(".result-screen")?.textContent).toContain("Improved selection");
  expect(host.textContent).not.toContain("Must not replace prior editor");
});

it("timestamps transfer intent before opening the panel", async () => {
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now);
  await expectPanelHandoff(7, "new-transfer");
  expect(browser.storage.session.set).toHaveBeenCalledWith({
    "optimizer_panel_intent_7_new-transfer": { createdAt: now },
  });
});

it("prunes abandoned intents after the handoff lifetime and grace while retaining live transfers", async () => {
  const now = Date.now();
  vi.mocked(browser.storage.session.get).mockResolvedValue({
    optimizer_browser_session: "test-session",
    optimizer_panel_intent_7_expired: { createdAt: now - LIMITS.HANDOFF_TTL_MS - 61000 },
    optimizer_panel_intent_7_publishing: { createdAt: now - LIMITS.HANDOFF_TTL_MS - 30000 },
    optimizer_panel_intent_7_fresh: { createdAt: now },
    optimizer_panel_intent_7_legacy: true,
    optimizer_panel_intent_7_invalid: { createdAt: "invalid" },
    optimizer_panel_intent_8_expired: { createdAt: 0 },
    optimizer_panel_commit_7_expired: { expiresAt: now - 1 },
    optimizer_panel_commit_7_fresh: { expiresAt: now + 1000 },
  });
  const pending = await expectedPanelHandoffs(7);
  expect(pending).toEqual([
    { key: "optimizer_panel_intent_7_publishing", expiresAt: now + 30000 },
    { key: "optimizer_panel_intent_7_fresh", expiresAt: now + LIMITS.HANDOFF_TTL_MS + 60000 },
  ]);
  expect(browser.storage.session.remove).toHaveBeenCalledWith([
    "optimizer_panel_intent_7_expired",
    "optimizer_panel_intent_7_legacy",
    "optimizer_panel_intent_7_invalid",
    "optimizer_panel_commit_7_expired",
  ]);
});

it.each(["missing", "read-failed"])(
  "lets Retry leave %s transfer recovery after its intent lifetime without restoring another draft",
  async (failure) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    vi.mocked(browser.storage.session.get).mockResolvedValue({
      optimizer_browser_session: "test-session",
      optimizer_panel_intent_7_abandoned: { createdAt: now },
    });
    if (failure === "read-failed")
      vi.mocked(browser.storage.local.get)
        .mockRejectedValueOnce(new Error("read failed"))
        .mockRejectedValueOnce(new Error("retry read failed"));
    await act(async () => root.render(<SidepanelApp />));
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    vi.mocked(browser.storage.local.get).mockResolvedValue({
      audience_mode: "ai",
      library: [],
      optimizer_draft_other: {
        ...selected.draft,
        original: "Other session B",
        draftSessionId: "b",
        draftCreatedAt: now,
        updatedAt: now,
      },
    });
    clock.mockReturnValue(now + LIMITS.HANDOFF_TTL_MS + 30000);
    await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    vi.mocked(browser.storage.session.get).mockResolvedValue({
      optimizer_browser_session: "test-session",
    });
    await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    clock.mockReturnValue(now + LIMITS.HANDOFF_TTL_MS + 61000);
    await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
    expect(host.querySelector(".popup-container")).not.toBeNull();
    expect(host.querySelector<HTMLTextAreaElement>(".original-textarea")!.value).toBe("");
    expect(host.textContent).not.toContain("Other session B");
  },
);

it("starts fresh if an observed intent expires during the initial storage read", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  vi.mocked(browser.storage.session.get).mockResolvedValue({
    optimizer_browser_session: "test-session",
    optimizer_panel_intent_7_slow: { createdAt: now },
  });
  vi.mocked(browser.storage.local.get).mockImplementation(async () => {
    clock.mockReturnValue(now + LIMITS.HANDOFF_TTL_MS + 61000);
    return {
      audience_mode: "ai",
      library: [],
      optimizer_draft_other: {
        ...selected.draft,
        original: "Other session B",
        draftSessionId: "b",
        draftCreatedAt: now,
        updatedAt: now,
      },
    };
  });
  await act(async () => root.render(<SidepanelApp />));
  expect(host.querySelector(".popup-container")).not.toBeNull();
  expect(host.querySelector<HTMLTextAreaElement>(".original-textarea")?.value).toBe("");
  expect(host.textContent).not.toContain("Other session B");
});

it("cancels unacknowledged rollback A before opening panel B and delivers B's handoff", async () => {
  const { openOptimizerPanel } = await import("../shared/panel-handoff");
  const close = vi.spyOn(window, "close").mockImplementation(() => {});
  const listeners = new Set<Parameters<typeof browser.runtime.onMessage.addListener>[0]>();
  vi.mocked(browser.runtime.onMessage.addListener).mockImplementation((listener) => {
    listeners.add(listener);
  });
  vi.mocked(browser.runtime.onMessage.removeListener).mockImplementation((listener) => {
    listeners.delete(listener);
  });
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) => {
    if ((message as { type?: string }).type === "CONFIRM_PANEL_HANDOFF") {
      const msg = message as { windowId: number; id: string };
      return confirmPanelHandoff(msg.windowId, msg.id);
    }
    for (const listener of [...listeners]) await listener(message, {} as never, vi.fn());
    return undefined;
  });
  vi.mocked(browser.tabs.get).mockResolvedValue({ id: 42, windowId: 7 } as never);
  const open = vi.fn().mockResolvedValue(undefined);
  Object.assign(browser, { sidePanel: { open } });
  vi.mocked(browser.storage.local.set).mockRejectedValueOnce(new Error("A write failed"));
  await expect(
    openOptimizerPanel({
      type: "OPEN_OPTIMIZER_PANEL",
      windowId: 7,
      tabId: 42,
      draft: selected.draft as never,
    }),
  ).rejects.toThrow("A write failed");
  let finishOpen!: () => void;
  open.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finishOpen = resolve;
      }),
  );
  const transferringB = openOptimizerPanel({
    type: "OPEN_OPTIMIZER_PANEL",
    windowId: 7,
    tabId: 42,
    draft: { ...selected.draft, improved: "B result" } as never,
  });
  await act(async () => root.render(<SidepanelApp />));
  expect(close).not.toHaveBeenCalled();
  await act(async () => {
    finishOpen();
    await transferringB;
  });
  const [key, handoff] = vi
    .mocked(browser.storage.local.set)
    .mock.calls.flatMap(([values]) => Object.entries(values))
    .findLast(([key]) => key.startsWith("optimizer_panel_handoff_7_"))!;
  await change(key, handoff);
  expect(close).not.toHaveBeenCalled();
  expect(host.querySelector(".result-screen")?.textContent).toContain("B result");
});

it("expires a rollback when its panel never acknowledges it", async () => {
  vi.useFakeTimers();
  const { requestPanelRollback } = await import("../shared/panel-handoff");
  const cleanup = requestPanelRollback(7, Date.now(), "abandoned-A");
  try {
    const listener = vi.mocked(browser.runtime.onMessage.addListener).mock.calls.at(-1)![0];
    await vi.advanceTimersByTimeAsync(30001);
    vi.mocked(browser.runtime.sendMessage).mockClear();
    await listener({ type: "PANEL_READY", windowId: 7 }, {} as never, vi.fn());
    expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
    expect(browser.runtime.onMessage.removeListener).toHaveBeenCalledWith(listener);
  } finally {
    cleanup();
    vi.useRealTimers();
  }
});

it("rejects an in-flight rollback after a new attempt starts before its acknowledgement completes", async () => {
  const { requestPanelRollback, closePanelForRollback, openOptimizerPanel } =
    await import("../shared/panel-handoff");
  const close = vi.spyOn(window, "close").mockImplementation(() => {});
  const cleanup = requestPanelRollback(7, 0, "failed-A");
  const failed = vi
    .mocked(browser.runtime.sendMessage)
    .mock.calls.find(
      ([message]) => (message as { type?: string }).type === "PANEL_HANDOFF_FAILED",
    )![0];
  await act(async () => root.render(<SidepanelApp />));
  let acknowledge!: () => void;
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) => {
    if ((message as { type?: string }).type === "CONFIRM_PANEL_HANDOFF") {
      const msg = message as { windowId: number; id: string };
      return confirmPanelHandoff(msg.windowId, msg.id);
    }
    const msg = message as {
      type?: string;
      windowId: number;
      requestId?: string;
      failedHandoffId?: string;
    };
    if (msg.type === "PANEL_ROLLBACK_ACK")
      return new Promise<void>((resolve) => {
        acknowledge = resolve;
      });
    if (msg.type === "CLOSE_PANEL_FOR_ROLLBACK")
      return closePanelForRollback(msg.windowId, msg.requestId, msg.failedHandoffId);
    return { ok: true };
  });
  const listener = vi.mocked(browser.runtime.onMessage.addListener).mock.calls.at(-1)![0];
  let handling: unknown;
  await act(async () => {
    handling = listener(failed, {} as never, vi.fn());
  });
  let finishOpen!: () => void;
  const closeNative = vi.fn().mockResolvedValue(undefined);
  Object.assign(browser, {
    sidePanel: {
      close: closeNative,
      open: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishOpen = resolve;
          }),
      ),
    },
  });
  vi.mocked(browser.tabs.get).mockResolvedValue({ id: 42, windowId: 7 } as never);
  const transferringB = openOptimizerPanel({
    type: "OPEN_OPTIMIZER_PANEL",
    windowId: 7,
    tabId: 42,
    draft: selected.draft as never,
  });
  try {
    await act(async () => {
      acknowledge();
      await handling;
    });
    expect(close).not.toHaveBeenCalled();
    expect(closeNative).not.toHaveBeenCalled();
    await act(async () => {
      finishOpen();
      await transferringB;
    });
  } finally {
    cleanup();
  }
});

it("does not schedule rollback A if a newer attempt finishes while A is still opening", async () => {
  const { openOptimizerPanel } = await import("../shared/panel-handoff");
  let finishA!: () => void;
  Object.assign(browser, {
    sidePanel: {
      open: vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              finishA = resolve;
            }),
        )
        .mockResolvedValue(undefined),
    },
  });
  vi.mocked(browser.tabs.get).mockResolvedValue({ id: 42, windowId: 7 } as never);
  const message = {
    type: "OPEN_OPTIMIZER_PANEL" as const,
    windowId: 7,
    tabId: 42,
    draft: selected.draft as never,
  };
  const attemptA = openOptimizerPanel(message);
  await openOptimizerPanel(message);
  finishA();
  await expect(attemptA).rejects.toThrow("Source changed");
  expect(
    vi
      .mocked(browser.runtime.sendMessage)
      .mock.calls.some(
        ([message]) => (message as { type?: string }).type === "PANEL_HANDOFF_FAILED",
      ),
  ).toBe(false);
  expect(
    vi
      .mocked(browser.storage.local.set)
      .mock.calls.filter(([values]) =>
        Object.keys(values).some((key) => key.startsWith("optimizer_panel_handoff_")),
      ),
  ).toHaveLength(1);
});

it("does not publish A after B completes while A's source lookup is pending", async () => {
  const { openOptimizerPanel } = await import("../shared/panel-handoff");
  Object.assign(browser, { sidePanel: { open: vi.fn().mockResolvedValue(undefined) } });
  let finishLookup!: (tab: { id: number; windowId: number }) => void;
  vi.mocked(browser.tabs.get)
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishLookup = resolve;
        }) as never,
    )
    .mockResolvedValue({ id: 42, windowId: 7 } as never);
  const message = {
    type: "OPEN_OPTIMIZER_PANEL" as const,
    windowId: 7,
    tabId: 42,
    draft: selected.draft as never,
  };
  const attemptA = openOptimizerPanel(message);
  for (let i = 0; i < 10 && !finishLookup; i++) await Promise.resolve();
  expect(finishLookup).toBeDefined();
  await openOptimizerPanel(message);
  finishLookup({ id: 42, windowId: 7 });
  await expect(attemptA).rejects.toThrow();
  expect(
    vi
      .mocked(browser.storage.local.set)
      .mock.calls.filter(([values]) =>
        Object.keys(values).some((key) => key.startsWith("optimizer_panel_handoff_")),
      ),
  ).toHaveLength(1);
});

it("submits native rollback close before B opens even if the close response arrives after B", async () => {
  const { requestPanelRollback, closePanelForRollback, openOptimizerPanel } =
    await import("../shared/panel-handoff");
  const closeWindow = vi.spyOn(window, "close").mockImplementation(() => {});
  const order: string[] = [];
  const closeNative = vi.fn(async () => {
    order.push("close-A");
  });
  const open = vi.fn(async () => {
    order.push("open-B");
  });
  Object.assign(browser, { sidePanel: { open, close: closeNative } });
  const cleanup = requestPanelRollback(7, 0, "failed-A");
  const failed = vi
    .mocked(browser.runtime.sendMessage)
    .mock.calls.find(
      ([message]) => (message as { type?: string }).type === "PANEL_HANDOFF_FAILED",
    )![0];
  await act(async () => root.render(<SidepanelApp />));
  let deliverResponse!: () => void;
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) => {
    if ((message as { type?: string }).type === "CONFIRM_PANEL_HANDOFF") {
      const msg = message as { windowId: number; id: string };
      return confirmPanelHandoff(msg.windowId, msg.id);
    }
    const msg = message as {
      type?: string;
      windowId: number;
      requestId?: string;
      failedHandoffId?: string;
    };
    if (msg.type === "CLOSE_PANEL_FOR_ROLLBACK") {
      const response = await closePanelForRollback(
        msg.windowId,
        msg.requestId,
        msg.failedHandoffId,
      );
      await new Promise<void>((resolve) => {
        deliverResponse = resolve;
      });
      return response;
    }
    return { ok: true };
  });
  const listener = vi.mocked(browser.runtime.onMessage.addListener).mock.calls.at(-1)![0];
  let handling: unknown;
  await act(async () => {
    handling = listener(failed, {} as never, vi.fn());
  });
  expect(closeNative).toHaveBeenCalledOnce();
  vi.mocked(browser.tabs.get).mockResolvedValue({ id: 42, windowId: 7 } as never);
  try {
    await act(async () => {
      await openOptimizerPanel({
        type: "OPEN_OPTIMIZER_PANEL",
        windowId: 7,
        tabId: 42,
        draft: selected.draft as never,
      });
    });
    await act(async () => {
      deliverResponse();
      await handling;
    });
    expect(order).toEqual(["close-A", "open-B"]);
    expect(closeNative).toHaveBeenCalledOnce();
    expect(closeWindow).not.toHaveBeenCalled();
  } finally {
    cleanup();
  }
});

it("keeps a usable failure notice when Chrome supports open but has no native panel close", async () => {
  const { openOptimizerPanel, closePanelForRollback, requestPanelRollback } =
    await import("../shared/panel-handoff");
  const closeWindow = vi.spyOn(window, "close").mockImplementation(() => {});
  const open = vi.fn().mockResolvedValue(undefined);
  Object.assign(browser, { sidePanel: { open } });
  vi.mocked(browser.tabs.get).mockResolvedValue({ id: 42, windowId: 7 } as never);
  vi.mocked(browser.storage.local.set).mockRejectedValueOnce(new Error("Handoff write failed"));
  await expect(
    openOptimizerPanel({
      type: "OPEN_OPTIMIZER_PANEL",
      windowId: 7,
      tabId: 42,
      draft: selected.draft as never,
    }),
  ).rejects.toThrow("Handoff write failed");
  expect(open).toHaveBeenCalledWith({ windowId: 7 });
  const failed = vi
    .mocked(browser.runtime.sendMessage)
    .mock.calls.find(
      ([message]) => (message as { type?: string }).type === "PANEL_HANDOFF_FAILED",
    )![0];
  await act(async () => root.render(<SidepanelApp />));
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) => {
    if ((message as { type?: string }).type === "CONFIRM_PANEL_HANDOFF") {
      const msg = message as { windowId: number; id: string };
      return confirmPanelHandoff(msg.windowId, msg.id);
    }
    const msg = message as {
      type?: string;
      windowId: number;
      requestId?: string;
      failedHandoffId?: string;
    };
    if (msg.type === "CLOSE_PANEL_FOR_ROLLBACK")
      return closePanelForRollback(msg.windowId, msg.requestId, msg.failedHandoffId);
    return { ok: true };
  });
  const listener = vi.mocked(browser.runtime.onMessage.addListener).mock.calls.at(-1)![0];
  await act(async () => {
    await listener(failed, {} as never, vi.fn());
  });
  expect(closeWindow).not.toHaveBeenCalled();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("previous session");
  expect(host.querySelector(".popup-container")).not.toBeNull();
  // Retire the unacknowledged test request using the same per-window replacement path.
  await act(async () => {
    const cleanup = requestPanelRollback(7, Date.now(), "test-cleanup");
    cleanup();
  });
});

it.each(["during-read", "read-failure", "after-read"])(
  "opens a fresh preserved editor when an observed transfer fails %s without native close",
  async (timing) => {
    const { requestPanelRollback, closePanelForRollback } = await import("../shared/panel-handoff");
    Object.assign(browser, { sidePanel: { open: vi.fn().mockResolvedValue(undefined) } });
    const close = vi.spyOn(window, "close").mockImplementation(() => {});
    const now = Date.now();
    vi.mocked(browser.storage.session.get).mockResolvedValue({
      optimizer_browser_session: "test-session",
      optimizer_panel_intent_7_failedA: { createdAt: now },
    });
    const unrelated = {
      audience_mode: "ai",
      library: [],
      optimizer_draft_other: {
        ...selected.draft,
        original: "Unrelated B",
        draftSessionId: "b",
        draftCreatedAt: now,
        updatedAt: now,
      },
    };
    vi.mocked(browser.storage.local.get).mockResolvedValue(unrelated);
    let finishRead: ((value: Record<string, unknown>) => void) | undefined;
    let failRead: ((error: Error) => void) | undefined;
    if (timing !== "after-read")
      vi.mocked(browser.storage.local.get).mockReturnValueOnce(
        new Promise((resolve, reject) => {
          finishRead = resolve;
          failRead = reject;
        }),
      );
    await act(async () => root.render(<SidepanelApp />));
    const listener = vi.mocked(browser.runtime.onMessage.addListener).mock.calls.at(-1)![0];
    const cleanup = requestPanelRollback(7, 0, "failedA");
    const failed = vi
      .mocked(browser.runtime.sendMessage)
      .mock.calls.findLast(
        ([message]) => (message as { type?: string }).type === "PANEL_HANDOFF_FAILED",
      )![0];
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) => {
      if ((message as { type?: string }).type === "CONFIRM_PANEL_HANDOFF") {
        const msg = message as { windowId: number; id: string };
        return confirmPanelHandoff(msg.windowId, msg.id);
      }
      const msg = message as {
        type?: string;
        windowId: number;
        requestId?: string;
        failedHandoffId?: string;
      };
      if (msg.type === "CLOSE_PANEL_FOR_ROLLBACK")
        return closePanelForRollback(msg.windowId, msg.requestId, msg.failedHandoffId);
      return { ok: true };
    });
    try {
      await act(async () => {
        await listener(failed, {} as never, vi.fn());
      });
      expect(close).not.toHaveBeenCalled();
      expect(host.querySelector(".popup-container")).not.toBeNull();
      expect(host.querySelector('[role="alert"]')?.textContent).toContain("previous session");
      const field = host.querySelector<HTMLTextAreaElement>(".original-textarea")!;
      expect(field.value).toBe("");
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
          field,
          "Recovery prompt",
        );
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      if (timing === "read-failure") {
        vi.mocked(browser.storage.local.get).mockRejectedValueOnce(new Error("Retry read failed"));
        await act(async () => failRead!(new Error("Read failed")));
      } else if (finishRead) await act(async () => finishRead!(unrelated));
      expect(host.querySelector<HTMLTextAreaElement>(".original-textarea")!.value).toBe(
        "Recovery prompt",
      );
      expect(host.querySelector('[role="alert"]')?.textContent).toContain("previous session");
      expect(host.textContent).not.toContain("Unrelated B");
    } finally {
      cleanup();
      if (finishRead) await act(async () => finishRead!(unrelated));
    }
  },
);

it("retires only failed A across Retry and continues waiting for B", async () => {
  const { requestPanelRollback, closePanelForRollback } = await import("../shared/panel-handoff");
  Object.assign(browser, { sidePanel: { open: vi.fn().mockResolvedValue(undefined) } });
  const now = Date.now();
  vi.mocked(browser.storage.session.get).mockResolvedValue({
    optimizer_browser_session: "test-session",
    optimizer_panel_intent_7_failedA: { createdAt: now },
    optimizer_panel_intent_7_liveB: { createdAt: now },
  });
  await act(async () => root.render(<SidepanelApp />));
  const listener = vi.mocked(browser.runtime.onMessage.addListener).mock.calls.at(-1)![0];
  const cleanup = requestPanelRollback(7, 0, "failedA");
  const failed = vi
    .mocked(browser.runtime.sendMessage)
    .mock.calls.findLast(
      ([message]) => (message as { type?: string }).type === "PANEL_HANDOFF_FAILED",
    )![0];
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) => {
    if ((message as { type?: string }).type === "CONFIRM_PANEL_HANDOFF") {
      const msg = message as { windowId: number; id: string };
      return confirmPanelHandoff(msg.windowId, msg.id);
    }
    const msg = message as {
      type?: string;
      windowId: number;
      requestId?: string;
      failedHandoffId?: string;
    };
    if (msg.type === "CLOSE_PANEL_FOR_ROLLBACK")
      return closePanelForRollback(msg.windowId, msg.requestId, msg.failedHandoffId);
    return { ok: true };
  });
  vi.mocked(browser.storage.session.remove).mockRejectedValueOnce(
    new Error("Intent cleanup failed"),
  );
  try {
    await act(async () => {
      await listener(failed, {} as never, vi.fn());
    });
    expect(host.querySelector(".popup-container")).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
    await change("optimizer_panel_handoff_7_failedA", { ...selected, id: "failedA" });
    expect(host.querySelector(".popup-container")).toBeNull();
    await change("optimizer_panel_handoff_7_liveB", {
      ...selected,
      id: "liveB",
      draft: { ...selected.draft, improved: "B result" },
    });
    expect(host.querySelector(".result-screen")?.textContent).toContain("B result");
  } finally {
    cleanup();
  }
});

it.each(["removed", "moved", "superseded"])(
  "retires publication A when its source is %s during the handoff write",
  async (changeType) => {
    const { openOptimizerPanel, requestPanelRollback } = await import("../shared/panel-handoff");
    Object.assign(browser, { sidePanel: { open: vi.fn().mockResolvedValue(undefined) } });
    vi.mocked(browser.tabs.get).mockResolvedValue({ id: 42, windowId: 7 } as never);
    let finishWrite!: () => void;
    let wrote!: () => void;
    const started = new Promise<void>((resolve) => {
      wrote = resolve;
    });
    let firstKey = "";
    vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
      const key = Object.keys(values).find((key) => key.startsWith("optimizer_panel_handoff_"));
      if (key && !firstKey) {
        firstKey = key;
        wrote();
        await new Promise<void>((resolve) => {
          finishWrite = resolve;
        });
      }
    });
    const msg = {
      type: "OPEN_OPTIMIZER_PANEL" as const,
      windowId: 7,
      tabId: 42,
      draft: selected.draft as never,
    };
    const a = openOptimizerPanel(msg);
    await started;
    let b: Promise<unknown> | undefined;
    if (changeType === "removed")
      vi.mocked(browser.tabs.onRemoved.addListener).mock.calls.at(-1)![0](42, {
        windowId: 7,
        isWindowClosing: false,
      });
    else if (changeType === "moved")
      vi.mocked(browser.tabs.onAttached.addListener).mock.calls.at(-1)![0](42, {
        newWindowId: 8,
        newPosition: 0,
      });
    else
      b = openOptimizerPanel({
        ...msg,
        draft: { ...selected.draft, improved: "B result" } as never,
      });
    finishWrite();
    await expect(a).rejects.toThrow();
    if (b) await b;
    expect(browser.storage.local.remove).toHaveBeenCalledWith(firstKey);
    const failures = vi
      .mocked(browser.runtime.sendMessage)
      .mock.calls.filter(
        ([message]) => (message as { type?: string }).type === "PANEL_HANDOFF_FAILED",
      );
    expect(failures).toHaveLength(changeType === "superseded" ? 0 : 1);
    if (b) {
      const last = vi
        .mocked(browser.storage.local.set)
        .mock.calls.flatMap(([values]) => Object.entries(values))
        .filter(([key]) => key.startsWith("optimizer_panel_handoff_"))
        .at(-1)!;
      expect(last[0]).not.toBe(firstKey);
      expect(browser.storage.local.remove).not.toHaveBeenCalledWith(last[0]);
    }
    const cleanup = requestPanelRollback(7, Date.now(), "test-cleanup");
    cleanup();
  },
);

it("preserves the preceding editor when provisional A is superseded and B then fails", async () => {
  const { openOptimizerPanel, closePanelForRollback, requestPanelRollback } =
    await import("../shared/panel-handoff");
  Object.assign(browser, { sidePanel: { open: vi.fn().mockResolvedValue(undefined) } });
  vi.mocked(browser.tabs.get).mockResolvedValue({ id: 42, windowId: 7 } as never);
  await act(async () => root.render(<SidepanelApp />));
  await act(async () => {
    const field = host.querySelector<HTMLTextAreaElement>(".original-textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      field,
      "Preceding editor",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const panelMessage = vi.mocked(browser.runtime.onMessage.addListener).mock.calls.at(-1)![0];
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) => {
    if ((message as { type?: string }).type === "CONFIRM_PANEL_HANDOFF") {
      const msg = message as { windowId: number; id: string };
      return confirmPanelHandoff(msg.windowId, msg.id);
    }
    const msg = message as {
      type?: string;
      windowId: number;
      requestId?: string;
      failedHandoffId?: string;
    };
    if (msg.type === "CLOSE_PANEL_FOR_ROLLBACK")
      return closePanelForRollback(msg.windowId, msg.requestId, msg.failedHandoffId);
    return panelMessage(message, {} as never, vi.fn());
  });
  let release!: () => void;
  let signal!: () => void;
  const publishing = new Promise<void>((resolve) => {
    signal = resolve;
  });
  let first = true;
  vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
    const entry = Object.entries(values).find(([key]) =>
      key.startsWith("optimizer_panel_handoff_"),
    );
    if (!entry) return;
    if (!first) throw new Error("B publication failed");
    first = false;
    const listener = vi.mocked(browser.storage.onChanged.addListener).mock.calls.at(-1)![0];
    listener({ [entry[0]]: { newValue: entry[1] } }, "local");
    signal();
    await new Promise<void>((resolve) => {
      release = resolve;
    });
  });
  const msg = {
    type: "OPEN_OPTIMIZER_PANEL" as const,
    windowId: 7,
    tabId: 42,
    draft: selected.draft as never,
  };
  let a!: Promise<unknown>;
  await act(async () => {
    a = openOptimizerPanel(msg);
    await publishing;
  });
  expect(host.querySelector<HTMLTextAreaElement>(".original-textarea")?.value).toBe(
    "Preceding editor",
  );
  expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
    expect.objectContaining({ type: "CONFIRM_PANEL_HANDOFF" }),
  );
  let b!: Promise<unknown>;
  await act(async () => {
    b = openOptimizerPanel({ ...msg, draft: { ...selected.draft, original: "B text" } as never });
  });
  await act(async () => {
    release();
    const results = await Promise.allSettled([a, b]);
    expect(results.every((result) => result.status === "rejected")).toBe(true);
  });
  expect(host.querySelector<HTMLTextAreaElement>(".original-textarea")?.value).toBe(
    "Preceding editor",
  );
  await act(async () => {
    const cleanup = requestPanelRollback(7, Date.now(), "test-cleanup");
    cleanup();
  });
});

it("restores a committed handoff from its browser-session receipt without a live publisher", async () => {
  const receipt = panelHandoffCommitKey(7, selected.id);
  await browser.storage.session.set({
    [receipt]: { browserSessionId: "test-session", expiresAt: Date.now() + 300000 },
  });
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    audience_mode: "ai",
    library: [],
    optimizer_panel_handoff_7_committed: { ...selected, requiresConfirmation: true },
  });
  await act(async () => root.render(<SidepanelApp />));
  expect(host.querySelector(".result-screen")?.textContent).toContain("Improved selection");
  expect(browser.storage.session.get).toHaveBeenCalledWith(receipt);
  expect(browser.storage.session.remove).toHaveBeenCalledWith([receipt]);
});

it("ignores an uncommitted stored handoff instead of restoring another session", async () => {
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    audience_mode: "ai",
    library: [],
    optimizer_panel_handoff_7_uncommitted: { ...selected, requiresConfirmation: true },
    optimizer_draft_other: {
      ...selected.draft,
      original: "Unrelated B",
      draftSessionId: "b",
      draftCreatedAt: Date.now(),
      updatedAt: Date.now(),
    },
  });
  await act(async () => root.render(<SidepanelApp />));
  expect(host.querySelector<HTMLTextAreaElement>(".original-textarea")?.value).toBe("");
  expect(host.textContent).not.toContain("Unrelated B");
  expect(host.querySelector(".result-screen")).toBeNull();
});

it("does not accept a receipt before the publisher finishes its final ownership check", async () => {
  const { openOptimizerPanel, requestPanelRollback } = await import("../shared/panel-handoff");
  Object.assign(browser, { sidePanel: { open: vi.fn().mockResolvedValue(undefined) } });
  vi.mocked(browser.tabs.get).mockResolvedValue({ id: 42, windowId: 7 } as never);
  await act(async () => root.render(<SidepanelApp />));
  await act(async () => {
    const field = host.querySelector<HTMLTextAreaElement>(".original-textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      field,
      "Preceding editor",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
    const entry = Object.entries(values).find(([key]) =>
      key.startsWith("optimizer_panel_handoff_"),
    );
    if (entry)
      vi.mocked(browser.storage.onChanged.addListener).mock.calls.at(-1)![0](
        { [entry[0]]: { newValue: entry[1] } },
        "local",
      );
  });
  let release!: () => void;
  let signal!: () => void;
  const publishingReceipt = new Promise<void>((resolve) => {
    signal = resolve;
  });
  vi.mocked(browser.storage.session.set).mockImplementation(async (values) => {
    Object.assign(sessionState, values);
    if (Object.keys(values).some((key) => key.startsWith("optimizer_panel_commit_"))) {
      signal();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
  });
  let publication!: Promise<unknown>;
  await act(async () => {
    publication = openOptimizerPanel({
      type: "OPEN_OPTIMIZER_PANEL",
      windowId: 7,
      tabId: 42,
      draft: selected.draft as never,
    });
    await publishingReceipt;
  });
  expect(host.querySelector<HTMLTextAreaElement>(".original-textarea")?.value).toBe(
    "Preceding editor",
  );
  vi.mocked(browser.tabs.onRemoved.addListener).mock.calls.at(-1)![0](42, {
    windowId: 7,
    isWindowClosing: false,
  });
  await act(async () => {
    release();
    await expect(publication).rejects.toThrow("confirmation");
  });
  expect(host.querySelector<HTMLTextAreaElement>(".original-textarea")?.value).toBe(
    "Preceding editor",
  );
  await act(async () => {
    const cleanup = requestPanelRollback(7, Date.now(), "test-cleanup");
    cleanup();
  });
});

it.each(["success", "failure"])(
  "blocks unrelated restore while an opening intent write is pending, then handles %s",
  async (outcome) => {
    const handoffs = await import("../shared/panel-handoff");
    Object.assign(browser, { sidePanel: { open: vi.fn().mockResolvedValue(undefined) } });
    vi.mocked(browser.tabs.get).mockResolvedValue({ id: 42, windowId: 7 } as never);
    vi.mocked(browser.storage.local.get).mockResolvedValue({
      audience_mode: "ai",
      library: [],
      optimizer_draft_other: {
        ...selected.draft,
        original: "Unrelated B",
        draftSessionId: "b",
        draftCreatedAt: Date.now(),
        updatedAt: Date.now(),
      },
    });
    vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
      const entry = Object.entries(values).find(([key]) =>
        key.startsWith("optimizer_panel_handoff_"),
      );
      if (entry)
        vi.mocked(browser.storage.onChanged.addListener).mock.calls.at(-1)![0](
          { [entry[0]]: { newValue: entry[1] } },
          "local",
        );
    });
    let releaseIntent!: () => void;
    vi.mocked(browser.storage.session.set).mockImplementation(async (values) => {
      if (Object.keys(values).some((key) => key.startsWith("optimizer_panel_intent_"))) {
        await new Promise<void>((resolve) => {
          releaseIntent = resolve;
        });
        if (outcome === "failure") throw new Error("Intent write failed");
      }
      Object.assign(sessionState, values);
    });
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) => {
      const msg = message as {
        type: string;
        windowId: number;
        id: string;
        requestId: string;
        failedHandoffId: string;
      };
      if (msg.type === "GET_PENDING_PANEL_HANDOFFS")
        return { intents: handoffs.pendingPanelHandoffs(msg.windowId) };
      if (msg.type === "CONFIRM_PANEL_HANDOFF")
        return handoffs.confirmPanelHandoff(msg.windowId, msg.id);
      if (msg.type === "CLOSE_PANEL_FOR_ROLLBACK")
        return handoffs.closePanelForRollback(msg.windowId, msg.requestId, msg.failedHandoffId);
      if (msg.type === "PANEL_HANDOFF_FAILED") {
        // The rollback retry listener is registered immediately after the panel receiver.
        const panelListener = vi
          .mocked(browser.runtime.onMessage.addListener)
          .mock.calls.at(-2)![0];
        return panelListener(message, {} as never, vi.fn());
      }
      return { ok: true };
    });
    const publication = handoffs.openOptimizerPanel({
      type: "OPEN_OPTIMIZER_PANEL",
      windowId: 7,
      tabId: 42,
      draft: selected.draft as never,
    });
    const settled = publication.catch((error: unknown) => error);
    try {
      await act(async () => root.render(<SidepanelApp />));
      expect(host.querySelector(".popup-container")).toBeNull();
      expect(host.querySelector(".original-textarea")).toBeNull();
      await act(async () => {
        releaseIntent();
        await settled;
      });
      if (outcome === "success") {
        expect(host.querySelector(".result-screen")?.textContent).toContain("Improved selection");
      } else {
        expect(host.querySelector<HTMLTextAreaElement>(".original-textarea")?.value).toBe("");
        expect(host.querySelector('[role="alert"]')?.textContent).toContain("previous session");
      }
      expect(host.textContent).not.toContain("Unrelated B");
    } finally {
      releaseIntent();
      await act(async () => {
        await settled;
      });
      await act(async () => {
        const cleanup = handoffs.requestPanelRollback(7, Date.now(), "test-cleanup");
        cleanup();
      });
    }
  },
);

it("waits for an opening failure retained before the panel subscribed", async () => {
  const handoffs = await import("../shared/panel-handoff");
  Object.assign(browser, { sidePanel: { open: vi.fn().mockResolvedValue(undefined) } });
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    audience_mode: "ai",
    library: [],
    optimizer_draft_other: {
      ...selected.draft,
      original: "Unrelated B",
      draftSessionId: "b",
      draftCreatedAt: Date.now(),
      updatedAt: Date.now(),
    },
  });
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) => {
    const msg = message as {
      type: string;
      windowId: number;
      requestId: string;
      failedHandoffId: string;
    };
    if (msg.type === "GET_PENDING_PANEL_HANDOFFS")
      return { intents: handoffs.pendingPanelHandoffs(msg.windowId) };
    if (msg.type === "CLOSE_PANEL_FOR_ROLLBACK")
      return handoffs.closePanelForRollback(msg.windowId, msg.requestId, msg.failedHandoffId);
    return { ok: true };
  });
  const cleanup = handoffs.requestPanelRollback(7, 0, "failed-before-mount");
  const failure = vi.mocked(browser.runtime.sendMessage).mock.calls.at(-1)![0];
  try {
    await act(async () => root.render(<SidepanelApp />));
    expect(host.querySelector(".popup-container")).toBeNull();
    const receiver = vi.mocked(browser.runtime.onMessage.addListener).mock.calls.at(-1)![0];
    await act(async () => {
      await receiver(failure, {} as never, vi.fn());
    });
    expect(host.querySelector<HTMLTextAreaElement>(".original-textarea")?.value).toBe("");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("previous session");
    expect(host.textContent).not.toContain("Unrelated B");
  } finally {
    cleanup();
  }
});

it("restores the ordinary panel draft when the background has no pending opening", async () => {
  const { pendingPanelHandoffs } = await import("../shared/panel-handoff");
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    audience_mode: "ai",
    library: [],
    optimizer_draft_other: {
      ...selected.draft,
      optimizer_screen: "input",
      original: "Ordinary restored prompt",
      draftSessionId: "ordinary",
      draftCreatedAt: Date.now(),
      updatedAt: Date.now(),
    },
  });
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) => {
    const msg = message as { type: string; windowId: number };
    return msg.type === "GET_PENDING_PANEL_HANDOFFS"
      ? { intents: pendingPanelHandoffs(msg.windowId) }
      : { ok: true };
  });
  await act(async () => root.render(<SidepanelApp />));
  expect(host.querySelector<HTMLTextAreaElement>(".original-textarea")?.value).toBe(
    "Ordinary restored prompt",
  );
});

it("does not let an inactive startup read delete a new handoff after Retry", async () => {
  const key = "optimizer_panel_handoff_7_after-retry";
  const data: Record<string, unknown> = { audience_mode: "ai", library: [] };
  let finishOldRead!: () => void;
  let finishRetryRead!: () => void;
  const getKeys = vi
    .fn()
    .mockImplementationOnce(
      () => new Promise<string[]>((resolve) => (finishOldRead = () => resolve(Object.keys(data)))),
    )
    .mockImplementationOnce(
      () =>
        new Promise<string[]>((resolve) => (finishRetryRead = () => resolve(Object.keys(data)))),
    )
    .mockImplementation(async () => Object.keys(data));
  Object.assign(browser.storage.local, { getKeys });
  vi.mocked(browser.storage.local.get).mockImplementation(async () => ({ ...data }));
  vi.mocked(browser.storage.local.remove).mockImplementation(async (keys) => {
    for (const key of [keys].flat()) delete data[key];
  });
  const send = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) => {
    if ((message as { type?: string }).type === "CONFIRM_PANEL_HANDOFF")
      throw new Error("Confirmation temporarily unavailable");
    return send(message as never);
  });
  try {
    await act(async () => root.render(<SidepanelApp />));
    expect(finishOldRead).toBeDefined();
    await change("optimizer_panel_handoff_7_failed", {
      ...selected,
      id: "failed",
      requiresConfirmation: true,
    });
    const retry = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Retry",
    );
    await act(async () => retry!.click());
    expect(finishRetryRead).toBeDefined();
    // Publication happens after the old listener was removed and before the new read resolves.
    data[key] = selected;
    await act(async () => finishOldRead());
    expect(data[key]).toBeDefined();
    await act(async () => finishRetryRead());
    expect(host.querySelector(".result-screen")?.textContent).toContain("Improved selection");
  } finally {
    Reflect.deleteProperty(browser.storage.local, "getKeys");
  }
});

it.each([
  ["startup", "reject"],
  ["startup", "missing-response"],
  ["live", "reject"],
  ["live", "missing-response"],
] as const)(
  "keeps an unavailable %s confirmation recoverable on Retry (%s)",
  async (phase, failure) => {
    const key = "optimizer_panel_handoff_7_retry-confirmation";
    const receipt = panelHandoffCommitKey(7, selected.id);
    await browser.storage.session.set({
      [receipt]: { browserSessionId: "test-session", expiresAt: Date.now() + 300000 },
    });
    const data: Record<string, unknown> = { audience_mode: "ai", library: [] };
    vi.mocked(browser.storage.local.get).mockImplementation(async () => ({ ...data }));
    vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
      Object.assign(data, values);
    });
    vi.mocked(browser.storage.local.remove).mockImplementation(async (keys) => {
      for (const key of [keys].flat()) delete data[key];
    });
    if (phase === "live") {
      await act(async () => root.render(<SidepanelApp />));
      await act(async () => {
        const field = host.querySelector<HTMLTextAreaElement>(".original-textarea")!;
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
          field,
          "Preceding editor",
        );
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    const preceding = host.querySelector<HTMLTextAreaElement>(".original-textarea");
    data[key] = { ...selected, requiresConfirmation: true };
    const send = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
    let first = true;
    let finish!: () => void;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) => {
      if ((message as { type?: string }).type === "CONFIRM_PANEL_HANDOFF") {
        if (first) {
          first = false;
          if (failure === "missing-response") return undefined;
          throw new Error("Receipt read unavailable");
        }
        return new Promise((resolve) => {
          finish = () => {
            resolve(send(message as never));
          };
        });
      }
      return send(message as never);
    });
    if (phase === "startup") await act(async () => root.render(<SidepanelApp />));
    else await change(key, data[key]);
    expect(data[key]).toBeDefined();
    expect(browser.storage.local.remove).not.toHaveBeenCalledWith([key]);
    const retry = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Retry",
    );
    expect(retry).toBeDefined();
    if (phase === "live") {
      expect(host.querySelector(".original-textarea")).toBe(preceding);
      expect(preceding!.value).toBe("Preceding editor");
    }
    await act(async () => retry!.click());
    expect(data[key]).toBeDefined();
    if (phase === "live") expect(host.querySelector(".original-textarea")).toBe(preceding);
    await act(async () => finish());
    expect(host.querySelector(".result-screen")?.textContent).toContain("Improved selection");
    expect(data[key]).toBeUndefined();
    expect(sessionState[receipt]).toBeUndefined();
  },
);

it("accepts the next confirmed live transfer after a confirmation error", async () => {
  const firstKey = "optimizer_panel_handoff_7_unavailableA";
  const secondKey = "optimizer_panel_handoff_7_confirmedB";
  const data: Record<string, unknown> = { audience_mode: "ai", library: [] };
  vi.mocked(browser.storage.local.get).mockImplementation(async () => ({ ...data }));
  vi.mocked(browser.storage.local.remove).mockImplementation(async (keys) => {
    for (const key of [keys].flat()) delete data[key];
  });
  await act(async () => root.render(<SidepanelApp />));
  const send = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) => {
    const msg = message as { type?: string; id?: string };
    if (msg.type === "CONFIRM_PANEL_HANDOFF" && msg.id === "unavailableA")
      throw new Error("Confirmation failed");
    return send(message as never);
  });
  data[firstKey] = { ...selected, id: "unavailableA", requiresConfirmation: true };
  await change(firstKey, data[firstKey]);
  expect(
    [...host.querySelectorAll("button")].some((button) => button.textContent === "Retry"),
  ).toBe(true);
  await browser.storage.session.set({
    [panelHandoffCommitKey(7, "confirmedB")]: {
      browserSessionId: "test-session",
      expiresAt: Date.now() + 300000,
    },
  });
  data[secondKey] = {
    ...selected,
    id: "confirmedB",
    requiresConfirmation: true,
    draft: { ...selected.draft, improved: "B result" },
  };
  await change(secondKey, data[secondKey]);
  expect(host.querySelector(".result-screen")?.textContent).toContain("B result");
  expect(
    [...host.querySelectorAll("button")].some((button) => button.textContent === "Retry"),
  ).toBe(false);
  expect(data[firstKey]).toBeUndefined();
});

it("keeps the recovery editor empty after a startup failure in a signed-in account", async () => {
  const { AccountBoundary } = await import("@shared/account-boundary");
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    portal_auth_epoch: "account-a",
    audience_mode: "ai",
    library: [],
    popup_session_draft: { ...selected.draft, accountEpoch: "account-a", updatedAt: Date.now() },
  });
  vi.mocked(browser.windows.getCurrent).mockRejectedValueOnce(new Error("Window unavailable"));
  await act(async () =>
    root.render(
      <AccountBoundary>
        <SidepanelApp />
      </AccountBoundary>,
    ),
  );
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
  expect(host.querySelector<HTMLTextAreaElement>(".original-textarea")?.value).toBe("");
  expect(host.textContent).not.toContain("Improved selection");
});

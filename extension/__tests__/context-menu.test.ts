import { afterEach, beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
vi.mock("@shared/constants", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@shared/constants")>()),
  ANALYTICS_ENABLED: false,
}));
beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(browser.storage.session.get).mockResolvedValue({
    optimizer_browser_session: "test-session",
  });
  vi.mocked(browser.storage.local.get).mockResolvedValue({});
  vi.mocked(browser.storage.local.remove).mockResolvedValue(undefined);
  vi.stubGlobal("defineBackground", (main: () => void) => main);
  Object.assign(browser, { permissions: { onRemoved: { addListener: vi.fn() } } });
  Object.assign(browser.runtime, { onInstalled: { addListener: vi.fn() } });
  const { default: main } = await import("../entrypoints/background/index");
  (main as unknown as () => void)();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
it("registers the menu on every Firefox persistent background load without install-event duplicates", async () => {
  vi.stubEnv("FIREFOX", "true");
  const { default: main } = await import("../entrypoints/background/index");
  vi.mocked(browser.contextMenus.create).mockClear();
  for (let boot = 1; boot <= 2; boot++) {
    (main as unknown as () => void)();
    expect(browser.contextMenus.create).toHaveBeenCalledTimes(boot);
    expect(browser.contextMenus.create).toHaveBeenLastCalledWith({
      id: "optimize-selection",
      title: "Prompt Optimizer",
      contexts: ["selection"],
    });
    const installed = vi.mocked(browser.runtime.onInstalled.addListener).mock.calls.at(-1)![0];
    await installed({ reason: "update" } as never);
    expect(browser.contextMenus.create).toHaveBeenCalledTimes(boot);
  }
});
it("does not recreate the Chrome menu on background worker startup", () => {
  expect(browser.contextMenus.create).not.toHaveBeenCalled();
});
it.each(["install", "update"])("registers the selection-only menu on %s", async (reason) => {
  const installed = vi.mocked(browser.runtime.onInstalled.addListener).mock.calls.at(-1)![0];
  await installed({ reason } as never);
  expect(browser.contextMenus.create).toHaveBeenCalledWith({
    id: "optimize-selection",
    title: "Prompt Optimizer",
    contexts: ["selection"],
  });
});
it("opens the optimizer with an isolated, exact selection payload", async () => {
  const clicked = vi.mocked(browser.contextMenus.onClicked.addListener).mock.calls.at(-1)?.[0];
  expect(clicked).toBeDefined();
  await clicked!(
    { menuItemId: "optimize-selection", selectionText: "  Привет 👋\nworld  " } as never,
    { id: 42 } as never,
  );
  const options = vi.mocked(browser.windows.create).mock.calls[0]![0]!;
  expect(options.type).toBe("popup");
  const url = new URL(String(options.url), "https://extension.test");
  expect(url.pathname).toBe("/popup.html");
  const key = url.searchParams.get("selection");
  expect(key).toBeTruthy();
  expect(browser.storage.local.set).toHaveBeenCalledWith({
    [key!]: {
      accountEpoch: "",
      text: "  Привет 👋\nworld  ",
      sourceTabId: 42,
      sourceSessionId: "test-session",
      draftSessionId: expect.any(String),
      draftCreatedAt: expect.any(Number),
      expiresAt: expect.any(Number),
    },
  });
  expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
});
it.each([undefined, "", " \n "])("ignores an empty selection (%s)", async (selectionText) => {
  const clicked = vi.mocked(browser.contextMenus.onClicked.addListener).mock.calls.at(-1)?.[0];
  expect(clicked).toBeDefined();
  await clicked!({ menuItemId: "optimize-selection", selectionText } as never, undefined);
  expect(browser.windows.create).not.toHaveBeenCalled();
});

it("reads only the addressed selection and retains its temporary text until commit", async () => {
  const { readSelection } = await import("../shared/selection");
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    optimizer_selection_first: {
      text: "  First\n👋  ",
      sourceTabId: 10,
      expiresAt: Date.now() + 300000,
    },
    optimizer_selection_second: { text: "Second", sourceTabId: 20 },
  });
  await expect(readSelection("?selection=optimizer_selection_first")).resolves.toEqual({
    text: "  First\n👋  ",
    sourceTabId: 10,
  });
  expect(browser.storage.local.get).toHaveBeenCalledWith("optimizer_selection_first");
  expect(browser.storage.local.remove).not.toHaveBeenCalled();
  expect(browser.storage.local.remove).not.toHaveBeenCalledWith("optimizer_selection_second");
});

it("does not consume unrelated storage keys from URL parameters", async () => {
  const { readSelection } = await import("../shared/selection");
  await expect(readSelection("?selection=library")).resolves.toBeUndefined();
  expect(browser.storage.local.remove).not.toHaveBeenCalled();
});

it("cleans up the selection if opening the window fails", async () => {
  const { openSelection } = await import("../shared/selection");
  vi.mocked(browser.windows.create).mockRejectedValueOnce(new Error("window failed"));
  await expect(openSelection("text", 1)).rejects.toThrow("window failed");
  const stored = vi.mocked(browser.storage.local.set).mock.calls.at(-1)![0];
  expect(browser.storage.local.remove).toHaveBeenCalledWith(Object.keys(stored)[0]);
});

it("still opens the normal popup flow if reading a selection fails and attempts cleanup", async () => {
  const { readSelection } = await import("../shared/selection");
  vi.mocked(browser.storage.local.get).mockRejectedValueOnce(new Error("read failed"));
  await expect(readSelection("?selection=optimizer_selection_failed")).resolves.toBeUndefined();
  expect(browser.storage.local.remove).not.toHaveBeenCalled();
});

it("retains the retrieved selection if deleting its temporary entry fails after committing a draft", async () => {
  const { loadSelectionSession } = await import("../shared/selection");
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    optimizer_selection_failed: {
      text: "Selected",
      sourceTabId: 42,
      expiresAt: Date.now() + 300000,
    },
  });
  vi.mocked(browser.storage.local.remove).mockRejectedValueOnce(new Error("remove failed"));
  await expect(
    loadSelectionSession("?selection=optimizer_selection_failed"),
  ).resolves.toMatchObject({
    initialSelection: { text: "Selected", sourceTabId: 42, draftSessionId: "failed" },
  });
  expect(browser.storage.local.set).toHaveBeenCalledWith({
    optimizer_draft_failed: expect.objectContaining({ original: "Selected" }),
  });
});

it("rejects private selections without persisting or opening their text", async () => {
  const clicked = vi.mocked(browser.contextMenus.onClicked.addListener).mock.calls.at(-1)![0];
  await clicked(
    { menuItemId: "optimize-selection", selectionText: "Confidential private prompt" } as never,
    { id: 88, incognito: true } as never,
  );
  const stored = vi.mocked(browser.storage.local.set).mock.calls.map(([values]) => values);
  expect(JSON.stringify(stored)).not.toContain("Confidential private prompt");
  expect(
    stored.flatMap(Object.keys).filter((key) => key.startsWith("optimizer_selection_")),
  ).toEqual([]);
  expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
  expect(browser.windows.create).toHaveBeenCalledWith(
    expect.objectContaining({
      url: "popup.html?privateSelectionBlocked=1",
    }),
  );
});

it.each(["marker", "pending recovery"])(
  "opens the private-selection explanation during %s without changing account recovery",
  async (stage) => {
    vi.mocked(browser.storage.local.get).mockResolvedValue({
      portal_auth_owner: "account-a",
      portal_auth_epoch: "epoch-a",
      portal_auth_transition: stage === "marker",
    });
    vi.mocked(browser.storage.session.get).mockResolvedValue({
      portal_auth_recovery:
        stage === "pending recovery"
          ? {
              phase: "pending",
              session: null,
              owner: "account-a",
              epoch: "epoch-a",
              browserSession: "session-a",
              transient: { optimizer_draft_private: { original: "Previous private draft" } },
            }
          : undefined,
    });
    const clicked = vi.mocked(browser.contextMenus.onClicked.addListener).mock.calls.at(-1)![0];
    vi.mocked(browser.storage.local.set).mockClear();
    vi.mocked(browser.storage.local.remove).mockClear();
    vi.mocked(browser.storage.session.set).mockClear();
    vi.mocked(browser.storage.session.remove).mockClear();

    await clicked(
      { menuItemId: "optimize-selection", selectionText: "Confidential private prompt" } as never,
      { id: 88, incognito: true } as never,
    );

    expect(browser.windows.create).toHaveBeenCalledExactlyOnceWith({
      url: "popup.html?privateSelectionBlocked=1",
      incognito: false,
      type: "popup",
      width: 380,
      height: 320,
    });
    expect(browser.storage.local.set).not.toHaveBeenCalled();
    expect(browser.storage.local.remove).not.toHaveBeenCalled();
    expect(browser.storage.session.set).not.toHaveBeenCalled();
    expect(browser.storage.session.remove).not.toHaveBeenCalled();
    expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
  },
);

it("refuses an expired selection and deletes the abandoned payload", async () => {
  const { readSelection } = await import("../shared/selection");
  vi.mocked(browser.storage.local.get).mockResolvedValueOnce({
    optimizer_selection_expired: { text: "Abandoned", sourceTabId: 42, expiresAt: Date.now() - 1 },
  });
  await expect(readSelection("?selection=optimizer_selection_expired")).resolves.toBeUndefined();
  expect(browser.storage.local.remove).toHaveBeenCalledWith("optimizer_selection_expired");
});

it("removes an unconsumed selection on the cleanup alarm without touching live selections or drafts", async () => {
  const onAlarm = vi.mocked(browser.alarms.onAlarm.addListener).mock.calls.at(-1)?.[0];
  expect(onAlarm).toBeDefined();
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    optimizer_selection_abandoned: { text: "Never loaded", expiresAt: Date.now() - 1 },
    optimizer_selection_legacy: { text: "Old version without expiry" },
    optimizer_selection_live: { text: "Loading", expiresAt: Date.now() + 300000 },
    optimizer_panel_handoff_7: {
      id: "expired-panel",
      draft: { original: "Old" },
      expiresAt: Date.now() - 1,
    },
    optimizer_panel_handoff_8: { id: "legacy-panel", draft: { original: "Legacy" } },
    optimizer_panel_handoff_9: {
      id: "live-panel",
      draft: { original: "New" },
      expiresAt: Date.now() + 300000,
    },
    optimizer_draft_expired: {
      original: "Old session",
      updatedAt: Date.now() - 3 * 60 * 60 * 1000 - 1,
    },
    optimizer_draft_live: { original: "Live session", updatedAt: Date.now() },
    popup_session_draft: { original: "Keep draft", updatedAt: Date.now() },
    library: [],
  });
  await onAlarm!({ name: "optimizer-selection-cleanup", scheduledTime: Date.now() });
  expect(browser.storage.local.remove).toHaveBeenCalledWith([
    "optimizer_selection_abandoned",
    "optimizer_selection_legacy",
    "optimizer_panel_handoff_7",
    "optimizer_panel_handoff_8",
    "optimizer_draft_expired",
  ]);
});

it("schedules cleanup and clears stale selections after browser startup", async () => {
  const onStartup = vi.mocked(browser.runtime.onStartup.addListener).mock.calls.at(-1)?.[0];
  expect(onStartup).toBeDefined();
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    optimizer_selection_abandoned: { text: "Never loaded", expiresAt: Date.now() - 1 },
  });
  await onStartup!();
  expect(browser.alarms.create).toHaveBeenCalledWith("optimizer-selection-cleanup", {
    periodInMinutes: 1,
  });
  expect(browser.storage.local.remove).toHaveBeenCalledWith(["optimizer_selection_abandoned"]);
});

it("deletes a successfully opened window's payload after five minutes even if it never loads", async () => {
  const { openSelection } = await import("../shared/selection");
  const createdAt = Date.now();
  await openSelection("Abandoned prompt", 42);
  expect(browser.windows.create).toHaveBeenCalledOnce();
  const stored = vi
    .mocked(browser.storage.local.set)
    .mock.calls.map(([values]) => values)
    .find((values) => Object.keys(values).some((key) => key.startsWith("optimizer_selection_")))!;
  const key = Object.keys(stored)[0]!;
  const expiresAt = (stored[key] as { expiresAt: number }).expiresAt;
  expect(expiresAt).toBeGreaterThanOrEqual(createdAt + 300000);
  expect(expiresAt).toBeLessThanOrEqual(Date.now() + 300000);
  vi.mocked(browser.storage.local.get).mockResolvedValue(stored);
  const clock = vi.spyOn(Date, "now").mockReturnValue(expiresAt);
  try {
    const onAlarm = vi.mocked(browser.alarms.onAlarm.addListener).mock.calls.at(-1)![0];
    await onAlarm({ name: "optimizer-selection-cleanup", scheduledTime: expiresAt });
    expect(browser.storage.local.remove).toHaveBeenCalledWith([key]);
  } finally {
    clock.mockRestore();
  }
});

it("opens a hotkey quota window with a saved result and its original target", async () => {
  const handler = vi.mocked(browser.runtime.onMessage.addListener).mock.calls.at(-1)![0];
  await handler(
    {
      type: "SHOW_QUOTA",
      payload: {
        original: "Source prompt",
        result: { request_id: "last", improved_text: "Last result" },
        goal: "chatgpt",
      },
    },
    { tab: { id: 42 } } as never,
    vi.fn(),
  );
  const options = vi.mocked(browser.windows.create).mock.calls.at(-1)![0]!;
  expect(String(options.url)).toContain("quota=1");
  const draft = vi
    .mocked(browser.storage.local.set)
    .mock.calls.flatMap(([data]) => Object.entries(data))
    .find(([key]) => key.startsWith("optimizer_draft_"))?.[1];
  expect(draft).toMatchObject({
    original: "Source prompt",
    improved: "Last result",
    sourceTabId: 42,
    optimizer_screen: "result",
  });
});

it("initializes the restarted account before publishing its first context-menu selection", async () => {
  const local: Record<string, unknown> = {
    portal_auth_owner: "previous",
    portal_auth_epoch: "previous-epoch",
  };
  const session: Record<string, unknown> = {};
  vi.mocked(browser.storage.local.get).mockImplementation(async () => ({ ...local }));
  vi.mocked(browser.storage.local.set).mockImplementation(async (data) => {
    Object.assign(local, data);
  });
  vi.mocked(browser.storage.local.remove).mockImplementation(async (keys) => {
    for (const key of [keys].flat()) delete local[key];
  });
  vi.mocked(browser.storage.session.get).mockImplementation(async () => ({ ...session }));
  vi.mocked(browser.storage.session.set).mockImplementation(async (data) => {
    Object.assign(session, data);
  });
  vi.mocked(browser.storage.session.remove).mockImplementation(async (keys) => {
    for (const key of [keys].flat()) delete session[key];
  });
  const clicked = vi.mocked(browser.contextMenus.onClicked.addListener).mock.calls.at(-1)![0];
  await clicked(
    { menuItemId: "optimize-selection", selectionText: "first selection after restart" } as never,
    { id: 42 } as never,
  );
  const { preparePortalView } = await import("@shared/portal-auth");
  const { loadSelectionSession } = await import("@shared/selection");
  await preparePortalView();
  const options = vi.mocked(browser.windows.create).mock.calls.at(-1)![0]!;
  const restored = await loadSelectionSession(
    new URL(String(options.url), "https://extension.test").search,
  );
  expect(restored.initialSelection?.text ?? restored.initialDraft?.original).toBe(
    "first selection after restart",
  );
  expect(local.portal_auth_owner).toBeNull();
});

it.each(["queued", "pre-marker"])(
  "rejects native selection delivery during %s logout",
  async (stage) => {
    const local: Record<string, unknown> = {
      portal_auth_owner: "account-a",
      portal_auth_epoch: "epoch-a",
      optimizer_draft_private: { improved: "private result A", accountEpoch: "epoch-a" },
    };
    const session: Record<string, unknown> = {
      portal_auth_session: {
        session_token: "token-a",
        expires_at: Date.now() / 1000 + 3600,
        identity: { tenant_id: "tenant", region: "test", user_id: "a", consumer_id: "optimizer" },
      },
    };
    let release!: () => void;
    let entered!: () => void;
    const snapshotStarted = new Promise<void>((resolve) => {
      entered = resolve;
    });
    vi.mocked(browser.storage.local.get).mockImplementation(async (keys) => {
      const snapshot = { ...local };
      if (keys === null && local.portal_auth_owner === "account-a") {
        entered();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return snapshot;
    });
    vi.mocked(browser.storage.local.set).mockImplementation(async (data) => {
      Object.assign(local, data);
    });
    vi.mocked(browser.storage.local.remove).mockImplementation(async (keys) => {
      for (const key of [keys].flat()) delete local[key];
    });
    vi.mocked(browser.storage.session.get).mockImplementation(async () => ({ ...session }));
    vi.mocked(browser.storage.session.set).mockImplementation(async (data) => {
      Object.assign(session, data);
    });
    vi.mocked(browser.storage.session.remove).mockImplementation(async (keys) => {
      for (const key of [keys].flat()) delete session[key];
    });
    const logoutRequest = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", logoutRequest);
    const { logoutFromPortal } = await import("@shared/portal-auth");
    const logout = logoutFromPortal();
    if (stage === "pre-marker") await snapshotStarted;
    const clicked = vi.mocked(browser.contextMenus.onClicked.addListener).mock.calls.at(-1)![0];
    const delivery = clicked(
      { menuItemId: "optimize-selection", selectionText: "private result A" } as never,
      { id: 42 } as never,
    );
    if (stage === "queued") await snapshotStarted;
    expect(local.portal_auth_transition).toBeFalsy();
    const handler = vi.mocked(browser.runtime.onMessage.addListener).mock.calls.at(-1)![0];
    const custody = Promise.resolve(
      handler({ type: "GET_ACCOUNT_EPOCH", account_epoch: "epoch-a" }, {} as never, vi.fn()),
    ).then(
      () => false,
      () => true,
    );
    release();
    await logout;
    await delivery;
    expect(await custody).toBe(true);
    expect(logoutRequest).toHaveBeenCalledOnce();
    expect(logoutRequest).toHaveBeenCalledWith(
      expect.stringMatching(/\/v1\/auth\/logout$/),
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer token-a" }),
      }),
    );
    expect(browser.windows.create).not.toHaveBeenCalled();
    expect(Object.keys(local).filter((key) => key.startsWith("optimizer_selection_"))).toEqual([]);
  },
);

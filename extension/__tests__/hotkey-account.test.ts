// @vitest-environment-options {"url":"https://chatgpt.com/"}
import { webcrypto } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { createPortPair } from "./port-mock";
vi.mock("@shared/constants", async (original) => ({
  ...(await original<typeof import("@shared/constants")>()),
  ANALYTICS_ENABLED: false,
}));
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  "epoch request",
  "command delivery",
  "final insertion",
  "paste insertion",
  "unchanged account",
  "cold browser",
])("preserves shortcut custody during %s", async (stage) => {
  vi.clearAllMocks();
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("defineBackground", (main: () => void) => main);
  vi.stubGlobal("defineContentScript", (script: unknown) => script);
  Object.assign(browser, { permissions: { onRemoved: { addListener: vi.fn() } } });
  Object.assign(browser.runtime, {
    onInstalled: { addListener: vi.fn() },
    onConnect: { addListener: vi.fn() },
  });
  const local: Record<string, unknown> = {
    installation_id: "i",
    portal_auth_owner: "owner-a",
    portal_auth_epoch: "epoch-a",
  };
  const session: Record<string, unknown> = {
    portal_auth_session: {
      session_token: "token-a",
      expires_at: Date.now() / 1000 + 3600,
      identity: { tenant_id: "tenant", region: "test", user_id: "a", consumer_id: "optimizer" },
    },
  };
  let insertionReady = false;
  let pauseInsertion: (() => Promise<void>) | undefined;
  vi.mocked(browser.storage.local.get).mockImplementation(async (keys) => {
    const snapshot = { ...local };
    if (
      (stage === "final insertion" || stage === "paste insertion") &&
      insertionReady &&
      Array.isArray(keys) &&
      keys.includes("portal_auth_transition")
    ) {
      insertionReady = false;
      await pauseInsertion?.();
    }
    return snapshot;
  });
  vi.mocked(browser.storage.session.get).mockImplementation(async () => ({ ...session }));
  for (const [area, values] of [
    [browser.storage.local, local],
    [browser.storage.session, session],
  ] as const) {
    vi.mocked(area.set).mockImplementation(async (data) => {
      Object.assign(values, data);
    });
    vi.mocked(area.remove).mockImplementation(async (keys) => {
      for (const key of [keys].flat()) delete values[key];
    });
  }
  if (stage === "cold browser") delete session.portal_auth_session;
  const fetcher = vi.fn(
    async (url: string) =>
      new Response(
        JSON.stringify(
          url.endsWith("/v1/improve")
            ? { request_id: "wrong", improved_text: "guest result" }
            : url.endsWith("/v1/paid-access")
              ? { detail: { code: "paid_access_denied" } }
              : url.endsWith("/v1/config")
                ? { prompt_input_max_chars: 30000 }
                : {},
        ),
        url.endsWith("/v1/paid-access") ? { status: 403 } : { status: 200 },
      ),
  );
  vi.stubGlobal("fetch", fetcher);
  const { default: background } = await import("../entrypoints/background/index");
  (background as unknown as () => void)();
  const backgroundHandler = vi.mocked(browser.runtime.onMessage.addListener).mock.calls.at(-1)![0];
  vi.mocked(browser.runtime.connect).mockImplementation((options) => {
    const { client, server } = createPortPair(options?.name);
    vi.mocked(browser.runtime.onConnect.addListener).mock.calls.at(-1)![0](server);
    return client;
  });
  const { default: content } = await import("../entrypoints/content/index");
  const listeners = vi.spyOn(document, "addEventListener");
  (content as unknown as { main: () => void }).main();
  const contentHandler = vi.mocked(browser.runtime.onMessage.addListener).mock.calls.at(-1)![0];
  const field = document.createElement("textarea");
  field.id = "prompt-textarea";
  field.value = "account-a private composer";
  document.body.append(field);
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg) => {
    if (stage === "epoch request" && (msg as { type: string }).type === "GET_ACCOUNT_EPOCH") {
      entered();
      await gate;
    }
    const result = await backgroundHandler(msg, { url: location.href } as never, vi.fn());
    if ((msg as { type: string }).type === "ASSERT_ACCOUNT_EPOCH") insertionReady = true;
    return result;
  });
  vi.mocked(browser.tabs.query).mockResolvedValue([{ id: 42 }] as never);
  vi.mocked(browser.tabs.sendMessage).mockImplementation(async (_tab, msg) => {
    if (stage === "command delivery") {
      entered();
      await gate;
    }
    return contentHandler(msg, {} as never, vi.fn());
  });
  pauseInsertion = async () => {
    entered();
    await gate;
  };
  const command = vi.mocked(browser.commands.onCommand.addListener).mock.calls.at(-1)![0];
  const pending = Promise.resolve(
    stage === "paste insertion"
      ? contentHandler(
          { type: "PASTE_TEXT", payload: { text: "private paste", account_epoch: "epoch-a" } },
          {} as never,
          vi.fn(),
        )
      : command("improve-active-field", undefined),
  ).catch(() => undefined);
  try {
    const changed =
      stage === "epoch request" ||
      stage === "command delivery" ||
      stage === "final insertion" ||
      stage === "paste insertion";
    if (changed) {
      await waiting;
      await backgroundHandler(
        { type: "AUTH_LOGOUT" },
        { url: browser.runtime.getURL("popup.html") } as never,
        vi.fn(),
      );
      release();
    }
    await pending;
    expect(fetcher.mock.calls.some(([url]) => url.endsWith("/v1/improve"))).toBe(
      !changed || stage === "final insertion",
    );
    expect(field.value).toBe(changed ? "account-a private composer" : "guest result");
    if (stage !== "paste insertion")
      expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
        type: "GET_ACCOUNT_EPOCH",
        account_epoch: stage === "cold browser" ? local.portal_auth_epoch : "epoch-a",
      });
    if (stage === "cold browser") {
      expect(local.portal_auth_epoch).not.toBe("epoch-a");
      expect(local.portal_auth_owner).toBeNull();
    }
  } finally {
    release();
    await pending;
    for (const [type, listener] of listeners.mock.calls)
      document.removeEventListener(type, listener as EventListener);
  }
});

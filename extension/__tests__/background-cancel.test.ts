import { afterEach, beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { createPortPair } from "./port-mock";
vi.mock("@shared/constants", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@shared/constants")>()),
  ANALYTICS_ENABLED: false,
}));
let handle: (message: unknown) => Promise<unknown>;
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal("defineBackground", (main: () => void) => main);
  Object.assign(browser, { permissions: { onRemoved: { addListener: vi.fn() } } });
  Object.assign(browser.runtime, {
    onInstalled: { addListener: vi.fn() },
    onConnect: { addListener: vi.fn() },
  });
  vi.mocked(browser.storage.local.get).mockResolvedValue({ installation_id: "i" });
  vi.mocked(browser.storage.local.set).mockResolvedValue(undefined);
  vi.mocked(browser.storage.local.remove).mockResolvedValue(undefined);
  const { default: main } = await import("../entrypoints/background/index");
  (main as unknown as () => void)();
  handle = vi
    .mocked(browser.runtime.onMessage.addListener)
    .mock.calls.at(-1)?.[0] as unknown as typeof handle;
});
afterEach(() => vi.unstubAllGlobals());

async function claimOwner(id: string) {
  const { client, server } = createPortPair();
  const connect = vi.mocked(browser.runtime.onConnect.addListener).mock.calls.at(-1)?.[0];
  expect(connect).toBeTypeOf("function");
  connect!(server);
  client.postMessage({ client_request_id: id });
  await Promise.resolve();
  return client;
}

it("rejects an owned request if its document disconnected before submission", async () => {
  const port = await claimOwner("gone");
  port.disconnect();
  await Promise.resolve();
  global.fetch = vi.fn();
  await expect(
    handle({
      type: "IMPROVE_REQUEST",
      payload: { text: "short", client_request_id: "gone", owner_required: true },
    }),
  ).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

it("aborts the actual HTTP request when the owner disconnects without React cleanup", async () => {
  const port = await claimOwner("owned");
  let started!: () => void;
  const posted = new Promise<void>((resolve) => {
    started = resolve;
  });
  let signal: AbortSignal | undefined;
  global.fetch = vi.fn().mockImplementation(async (url, options?: RequestInit) => {
    if (String(url).endsWith("/v1/config"))
      return { ok: true, json: async () => ({ prompt_input_max_chars: 30000 }) };
    signal = options?.signal ?? undefined;
    started();
    return new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    });
  });
  const work = handle({
    type: "IMPROVE_REQUEST",
    payload: { text: "short", client_request_id: "owned", owner_required: true },
  }).catch((error) => error);
  await posted;
  port.disconnect();
  expect(await work).toMatchObject({ type: "IMPROVE_ERROR", error: { kind: "aborted" } });
  expect(signal?.aborted).toBe(true);
});

it("does not POST if the owner disconnects during configuration lookup", async () => {
  const port = await claimOwner("config-owner");
  let finish!: (value: unknown) => void;
  global.fetch = vi.fn().mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const work = handle({
    type: "IMPROVE_REQUEST",
    payload: { text: "short", client_request_id: "config-owner", owner_required: true },
  }).catch((error) => error);
  port.disconnect();
  await Promise.resolve();
  finish({ ok: true, json: async () => ({ prompt_input_max_chars: 30000 }) });
  expect(await work).toMatchObject({ type: "IMPROVE_ERROR", error: { kind: "aborted" } });
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("/v1/improve"))).toBe(
    false,
  );
});
it("disconnecting one surface does not cancel another surface's request", async () => {
  const first = await claimOwner("first");
  const second = await claimOwner("second");
  const signals = new Map<string, AbortSignal>();
  let started!: () => void;
  const posted = new Promise<void>((resolve) => {
    started = resolve;
  });
  global.fetch = vi.fn().mockImplementation(async (url, options?: RequestInit) => {
    if (String(url).endsWith("/v1/config"))
      return { ok: true, json: async () => ({ prompt_input_max_chars: 30000 }) };
    const signal = options!.signal!;
    signals.set(JSON.parse(String(options!.body)).text, signal);
    if (signals.size === 2) started();
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    });
  });
  const run = (id: string) =>
    handle({
      type: "IMPROVE_REQUEST",
      payload: { text: id, client_request_id: id, owner_required: true },
    }).catch((error) => error);
  const workA = run("first");
  const workB = run("second");
  await posted;
  first.disconnect();
  expect(await workA).toMatchObject({ type: "IMPROVE_ERROR", error: { kind: "aborted" } });
  expect(signals.get("second")?.aborted).toBe(false);
  second.disconnect();
  expect(await workB).toMatchObject({ type: "IMPROVE_ERROR", error: { kind: "aborted" } });
});

it("aborts the actual improve HTTP request when the UI cancels", async () => {
  let started!: () => void;
  const posted = new Promise<void>((resolve) => {
    started = resolve;
  });
  let signal: AbortSignal | undefined;
  global.fetch = vi.fn().mockImplementation(async (url, options?: RequestInit) => {
    if (String(url).endsWith("/v1/config"))
      return { ok: true, json: async () => ({ prompt_input_max_chars: 30000 }) };
    signal = options?.signal ?? undefined;
    started();
    return new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    });
  });
  const work = handle({
    type: "IMPROVE_REQUEST",
    payload: { text: "short", client_request_id: "r1" },
  }).catch((error) => error);
  await posted;
  await handle({ type: "CANCEL_IMPROVE", payload: { client_request_id: "r1" } });
  expect(signal?.aborted).toBe(true);
  expect(await work).toMatchObject({ type: "IMPROVE_ERROR", error: { kind: "aborted" } });
});
it("does not POST if cancellation arrives during configuration lookup", async () => {
  let finishConfig!: (value: unknown) => void;
  global.fetch = vi.fn().mockReturnValue(
    new Promise((resolve) => {
      finishConfig = resolve;
    }),
  );
  const work = handle({
    type: "IMPROVE_REQUEST",
    payload: { text: "short", client_request_id: "r2" },
  }).catch((error) => error);
  await handle({ type: "CANCEL_IMPROVE", payload: { client_request_id: "r2" } });
  finishConfig({ ok: true, json: async () => ({ prompt_input_max_chars: 30000 }) });
  expect(await work).toMatchObject({ type: "IMPROVE_ERROR", error: { kind: "aborted" } });
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("/v1/improve"))).toBe(
    false,
  );
});

it("returns the submitted account epoch with a live quota error", async () => {
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    installation_id: "i",
    portal_auth_epoch: "account-a",
  });
  global.fetch = vi.fn().mockImplementation(async (url) => {
    if (String(url).endsWith("/v1/config"))
      return { ok: true, json: async () => ({ prompt_input_max_chars: 30000 }) };
    return {
      ok: false,
      status: 429,
      statusText: "Too many requests",
      text: async () => JSON.stringify({ detail: "Monthly improvement quota exhausted" }),
    };
  });
  expect(
    await handle({
      type: "IMPROVE_REQUEST",
      payload: { text: "private original", account_epoch: "account-a" },
    }),
  ).toMatchObject({
    type: "IMPROVE_ERROR",
    account_epoch: "account-a",
    error: { kind: "api", status: 429 },
  });
});

it("does not return an actionable quota error from the previous account", async () => {
  let epoch = "account-a";
  vi.mocked(browser.storage.local.get).mockImplementation(async () => ({
    installation_id: "i",
    portal_auth_epoch: epoch,
  }));
  global.fetch = vi.fn().mockImplementation(async (url) => {
    if (String(url).endsWith("/v1/config"))
      return { ok: true, json: async () => ({ prompt_input_max_chars: 30000 }) };
    epoch = "account-b";
    return {
      ok: false,
      status: 429,
      statusText: "Too many requests",
      text: async () => JSON.stringify({ detail: "Monthly improvement quota exhausted" }),
    };
  });
  expect(
    await handle({
      type: "IMPROVE_REQUEST",
      payload: { text: "private original", account_epoch: "account-a" },
    }),
  ).toMatchObject({ type: "IMPROVE_ERROR", error: { kind: "aborted" } });
});

it("starts the first hotkey request as guest after browser session storage was reset", async () => {
  const local: Record<string, unknown> = {
    installation_id: "i",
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
  global.fetch = vi.fn().mockImplementation(async (url) => {
    if (String(url).endsWith("/v1/config"))
      return { ok: true, json: async () => ({ prompt_input_max_chars: 30000 }) };
    return {
      ok: false,
      status: 429,
      statusText: "Too many requests",
      text: async () => JSON.stringify({ detail: "Monthly improvement quota exhausted" }),
    };
  });
  const prepared = (await handle({ type: "GET_ACCOUNT_EPOCH" })) as { account_epoch: string };
  const response = (await handle({
    type: "IMPROVE_REQUEST",
    payload: { text: "first hotkey after restart", account_epoch: prepared.account_epoch },
  })) as { account_epoch: string };
  const { preparePortalView } = await import("@shared/portal-auth");
  await preparePortalView();
  expect(response.account_epoch).toBe(local.portal_auth_epoch);
  expect(response.account_epoch).not.toBe("previous-epoch");
});

it("rejects text submitted under the old account while account initialization waits", async () => {
  let epoch = "account-a";
  let release!: () => void;
  let initializing = false;
  vi.mocked(browser.storage.local.get).mockImplementation(async (keys) => {
    if (keys === "portal_auth_transition" && !initializing) {
      initializing = true;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return { installation_id: "i", portal_auth_epoch: epoch };
  });
  global.fetch = vi.fn();
  const work = handle({
    type: "IMPROVE_REQUEST",
    payload: { text: "account-a private text", account_epoch: "account-a" },
  });
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  epoch = "account-b";
  release();
  expect(await work).toMatchObject({ type: "IMPROVE_ERROR", error: { kind: "aborted" } });
  expect(fetch).not.toHaveBeenCalled();
});

it("rejects a completed result while account publication is in progress", async () => {
  const local: Record<string, unknown> = { installation_id: "i", portal_auth_epoch: "account-a" };
  vi.mocked(browser.storage.local.get).mockImplementation(async () => ({ ...local }));
  global.fetch = vi.fn().mockImplementation(async (url) => {
    if (String(url).endsWith("/v1/config"))
      return { ok: true, json: async () => ({ prompt_input_max_chars: 30000 }) };
    local.portal_auth_transition = true;
    return {
      ok: true,
      json: async () => ({ request_id: "result", improved_text: "private result" }),
    };
  });
  expect(
    await handle({
      type: "IMPROVE_REQUEST",
      payload: { text: "private", account_epoch: "account-a" },
    }),
  ).toMatchObject({ type: "IMPROVE_ERROR", error: { kind: "aborted" } });
});

it("retains source custody across the new-tab load before paste delivery", async () => {
  vi.mocked(browser.storage.local.get).mockResolvedValue({ portal_auth_epoch: "account-a" });
  vi.mocked(browser.tabs.create).mockResolvedValue({ id: 77 } as never);
  expect(
    await handle({
      type: "OPEN_AND_PASTE",
      payload: { url: "https://chatgpt.com", text: "private-a", account_epoch: "account-a" },
    }),
  ).toEqual({ success: true });
  const listener = vi.mocked(browser.tabs.onUpdated.addListener).mock.calls.at(-1)![0];
  vi.mocked(browser.storage.local.get).mockResolvedValue({ portal_auth_epoch: "account-b" });
  listener(77, { status: "complete" }, {} as never);
  expect(browser.tabs.sendMessage).toHaveBeenCalledWith(77, {
    type: "PASTE_TEXT",
    payload: { text: "private-a", account_epoch: "account-a" },
  });
});

it("rejects content custody validation while a private journal needs recovery", async () => {
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    portal_auth_epoch: "a",
    portal_auth_transition: false,
  });
  vi.mocked(browser.storage.session.get).mockResolvedValue({
    portal_auth_recovery: { phase: "pending" },
  });
  await expect(handle({ type: "ASSERT_ACCOUNT_EPOCH", account_epoch: "a" })).rejects.toThrow(
    "recovery required",
  );
  expect(browser.storage.session.set).not.toHaveBeenCalled();
  const writtenKeys = vi
    .mocked(browser.storage.local.set)
    .mock.calls.flatMap(([values]) => Object.keys(values));
  expect(writtenKeys.filter((key) => key.startsWith("portal_auth_"))).toEqual([]);
});

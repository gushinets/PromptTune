import { apiClient } from "@shared/api-client";
import { withPortalAccountLock } from "@shared/portal-session";
import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { createPortPair } from "./port-mock";
vi.mock("@shared/constants", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@shared/constants")>()),
  ANALYTICS_ENABLED: false,
}));
let handle: (message: unknown, sender?: { url: string }) => Promise<unknown>;
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal("crypto", webcrypto);
  vi.mocked(browser.storage.session.get).mockResolvedValue({
    optimizer_browser_session: "test-session",
  });
  vi.mocked(browser.storage.session.set).mockResolvedValue(undefined);
  vi.mocked(browser.storage.session.remove).mockResolvedValue(undefined);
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
  const { preparePortalSelection } = await import("@shared/portal-auth");
  const epoch = await preparePortalSelection();
  const prepared = (await handle({ type: "GET_ACCOUNT_EPOCH", account_epoch: epoch })) as {
    account_epoch: string;
  };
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

function authFixture() {
  const local: Record<string, unknown> = { installation_id: "i", portal_auth_epoch: "guest" };
  const session: Record<string, unknown> = { optimizer_browser_session: "browser" };
  for (const [area, values] of [
    [browser.storage.local, local],
    [browser.storage.session, session],
  ] as const) {
    vi.mocked(area.get).mockImplementation(async () => ({ ...values }));
    vi.mocked(area.set).mockImplementation(async (data) => {
      Object.assign(values, data);
    });
    vi.mocked(area.remove).mockImplementation(async (keys) => {
      for (const key of [keys].flat()) delete values[key];
    });
  }
  const redirect = "https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback";
  const launch = vi.fn(async () => {
    const state = (session.portal_auth_attempt as { state: string }).state;
    return `${redirect}#state=${state}&code=valid`;
  });
  Object.assign(browser, {
    identity: { launchWebAuthFlow: launch, getRedirectURL: () => redirect },
  });
  const requests = new Map<
    string,
    { signal: AbortSignal; finish: (response?: Response) => void }
  >();
  const start = vi.fn(
    async () =>
      new Response(JSON.stringify({ authorization_url: "https://portal.test/authorize" })),
  );
  global.fetch = vi.fn().mockImplementation(async (url, options?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (path === "/v1/config")
      return new Response(JSON.stringify({ prompt_input_max_chars: 30000 }));
    if (path === "/v1/auth/start") return start();
    if (path === "/v1/paid-access" || path === "/v1/paid-limits")
      return new Response(JSON.stringify({ detail: { code: "paid_access_denied" } }), {
        status: 403,
      });
    if (path === "/v1/auth/exchange")
      return new Response(
        JSON.stringify({
          session_token: "token",
          expires_at: Date.now() / 1000 + 3600,
          identity: {
            tenant_id: "tenant",
            region: "test",
            user_id: "user",
            consumer_id: "optimizer",
          },
        }),
      );
    if (path === "/v1/auth/logout") return new Response("{}");
    if (path !== "/v1/improve") throw new Error(`Unexpected request: ${path}`);
    return new Promise((resolve, reject) => {
      const signal = options!.signal!;
      requests.set(JSON.parse(String(options!.body)).text, {
        signal,
        finish: (response) =>
          resolve(
            response ??
              new Response(JSON.stringify({ request_id: "result", improved_text: "improved" })),
          ),
      });
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    });
  });
  const improve = (text: string) =>
    handle({
      type: "IMPROVE_REQUEST",
      payload: { text, client_request_id: text, account_epoch: local.portal_auth_epoch },
    });
  const auth = (type: "AUTH_LOGIN" | "AUTH_LOGOUT") =>
    handle({ type }, { url: browser.runtime.getURL("popup.html") });
  return { local, session, launch, start, requests, improve, auth };
}

it.each(["canceled", "start failure"])(
  "keeps pending guest improvement alive after login %s",
  async (failure) => {
    const fixture = authFixture();
    const work = fixture.improve("guest work");
    await vi.waitFor(() => expect(fixture.requests.has("guest work")).toBe(true));
    if (failure === "canceled") fixture.launch.mockRejectedValueOnce(new Error("Canceled"));
    else fixture.start.mockRejectedValueOnce(new Error("Unavailable"));
    expect(await fixture.auth("AUTH_LOGIN")).toEqual({ ok: false });
    expect(fixture.requests.get("guest work")!.signal.aborted).toBe(false);
    fixture.requests.get("guest work")!.finish();
    expect(await work).toMatchObject({
      type: "IMPROVE_RESULT",
      payload: { account_epoch: "guest" },
    });
  },
);

it("cancels the previous owner's requests after successful login", async () => {
  const fixture = authFixture();
  let finishLogin!: (value: string) => void;
  fixture.launch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishLogin = resolve;
      }),
  );
  const work = fixture.improve("guest work");
  await vi.waitFor(() => expect(fixture.requests.has("guest work")).toBe(true));
  const login = fixture.auth("AUTH_LOGIN");
  await vi.waitFor(() => expect(finishLogin).toBeTypeOf("function"));
  expect(fixture.requests.get("guest work")!.signal.aborted).toBe(false);
  const state = (fixture.session.portal_auth_attempt as { state: string }).state;
  finishLogin(`${browser.identity.getRedirectURL("portal-callback")}#state=${state}&code=valid`);
  expect(await login).toEqual({ ok: true });
  expect(fixture.requests.get("guest work")!.signal.aborted).toBe(true);
  expect(await work).toMatchObject({ type: "IMPROVE_ERROR", error: { kind: "aborted" } });
});

it("still cancels pending improvements immediately on logout", async () => {
  const fixture = authFixture();
  const work = fixture.improve("guest work");
  await vi.waitFor(() => expect(fixture.requests.has("guest work")).toBe(true));
  expect(await fixture.auth("AUTH_LOGOUT")).toEqual({ ok: true });
  expect(fixture.requests.get("guest work")!.signal.aborted).toBe(true);
  expect(await work).toMatchObject({ type: "IMPROVE_ERROR", error: { kind: "aborted" } });
});

it.each(["success", "quota"])(
  "waits for same-owner credential publication before returning %s",
  async (kind) => {
    const fixture = authFixture();
    let settled = false;
    const work = fixture.improve("live work").then((response) => {
      settled = true;
      return response;
    });
    await vi.waitFor(() => expect(fixture.requests.has("live work")).toBe(true));
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const publication = withPortalAccountLock(async () => {
      fixture.local.portal_auth_transition = true;
      fixture.session.portal_auth_recovery = { phase: "pending" };
      entered();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      fixture.local.portal_auth_transition = false;
      delete fixture.session.portal_auth_recovery;
    });
    await started;
    fixture.requests.get("live work")!.finish(
      kind === "quota"
        ? new Response(JSON.stringify({ detail: "Monthly improvement quota exhausted" }), {
            status: 429,
          })
        : undefined,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);
    release();
    await publication;
    expect(await work).toMatchObject(
      kind === "quota"
        ? { type: "IMPROVE_ERROR", account_epoch: "guest", error: { kind: "api", status: 429 } }
        : { type: "IMPROVE_RESULT", payload: { account_epoch: "guest" } },
    );
  },
);

it("keeps new-owner requests started while successful login cleanup is pending", async () => {
  const fixture = authFixture();
  let releaseCleanup!: () => void;
  let attemptRemovals = 0;
  vi.mocked(browser.storage.session.remove).mockImplementation(async (keys) => {
    if (
      [keys].flat().includes("portal_auth_attempt") &&
      fixture.session.portal_auth_session &&
      ++attemptRemovals === 2
    ) {
      await new Promise<void>((resolve) => {
        releaseCleanup = resolve;
      });
    }
    for (const key of [keys].flat()) delete fixture.session[key];
  });
  const login = fixture.auth("AUTH_LOGIN");
  await vi.waitFor(() => expect(releaseCleanup).toBeTypeOf("function"));
  const work = fixture.improve("new owner work");
  await vi.waitFor(() => expect(fixture.requests.has("new owner work")).toBe(true));
  releaseCleanup();
  expect(await login).toEqual({ ok: true });
  expect(fixture.requests.get("new owner work")!.signal.aborted).toBe(false);
  fixture.requests.get("new owner work")!.finish();
  expect(await work).toMatchObject({
    type: "IMPROVE_RESULT",
    payload: { account_epoch: fixture.local.portal_auth_epoch },
  });
});

it.each([false, true])(
  "keeps command origin while account preparation waits (tab supplied: %s)",
  async (supplied) => {
    const local: Record<string, unknown> = { installation_id: "i", portal_auth_epoch: "guest" };
    let release!: () => void;
    let paused = false;
    vi.mocked(browser.storage.local.get).mockImplementation(async () => {
      if (!paused) {
        paused = true;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return { ...local };
    });
    vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
      Object.assign(local, values);
    });
    let activeTab = 11;
    vi.mocked(browser.tabs.query).mockImplementation(async () => [{ id: activeTab }] as never);
    const command = vi.mocked(browser.commands.onCommand.addListener).mock.calls.at(-1)![0];
    const pending = command("improve-active-field", supplied ? ({ id: 11 } as never) : undefined);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    activeTab = 22;
    release();
    await pending;
    expect(browser.tabs.sendMessage).toHaveBeenCalledWith(11, {
      type: "IMPROVE_ACTIVE_FIELD",
      account_epoch: "guest",
    });
    if (supplied) expect(browser.tabs.query).not.toHaveBeenCalled();
  },
);

it.each([
  { completed_at: 1796515320000, expected: 1796515320000 },
  { completed_at: undefined, expected: 1796601600000 },
])(
  "uses generation time for background results with local fallback ($completed_at)",
  async ({ completed_at, expected }) => {
    vi.spyOn(Date, "now").mockReturnValue(1796601600000);
    vi.spyOn(apiClient, "improve").mockResolvedValue({
      request_id: "old-operation",
      improved_text: "saved paid result",
      completed_at,
    });
    global.fetch = vi.fn().mockImplementation(async (url) => {
      if (String(url).endsWith("/v1/config"))
        return new Response(JSON.stringify({ prompt_input_max_chars: 30000 }));
      return new Response("{}");
    });
    try {
      expect(
        await handle({ type: "IMPROVE_REQUEST", payload: { text: "original" } }),
      ).toMatchObject({
        type: "IMPROVE_RESULT",
        payload: { completed_at: expected },
      });
    } finally {
      vi.restoreAllMocks();
    }
  },
);

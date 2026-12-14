import { beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { AUTH_EPOCH_KEY, AUTH_OWNER_KEY, AUTH_SESSION_KEY } from "@shared/portal-session";
import { apiClient } from "@shared/api-client";
import {
  ApiError,
  hasVerifiedPaidAbsence,
  PortalSessionReplacedError,
  requiresAccountRecheck,
  requiresPackageRecheck,
} from "@shared/api-error";
import { paidImprovements } from "@shared/paid-improvements";
import { createPortPair } from "./port-mock";
import { serializeBackgroundError, throwIfBackgroundFailed } from "@shared/background-error";

const identity = {
  consumer_id: "prompt-optimizer",
  tenant_id: "anytoolai",
  region: "ru",
  user_id: "owner-a",
};
const req = {
  text: "original",
  audience_mode: "ai" as const,
  goal: "general" as const,
  installation_id: "device",
  client: "extension",
};
let local: Record<string, unknown>;
let session: Record<string, unknown>;
let keys: string[];
let paths: string[];
const reply = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const operation = (key: string, status = "succeeded") => ({
  operation_id: "op-one",
  idempotency_key: key,
  allowance_id: "package-one",
  status,
  original_text: "original",
  audience_mode: "ai",
  goal: "general",
  created_at: "2026-12-06T00:00:00Z",
  expires_at: "2026-12-06T00:15:00Z",
  result: status === "succeeded" ? { request_id: "op-one", improved_text: "paid result" } : null,
});

it("cancels the original journal while an owned toolbar retry waits for config", async () => {
  network(async () => {
    throw new TypeError("lost response");
  });
  await expect(apiClient.improve(req, undefined, "epoch-a")).rejects.toThrow("lost response");
  const originalKey = keys[0];
  let entered!: () => void;
  const configEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let finish!: () => void;
  const configGate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const cancellations: string[] = [];
  const previous = global.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === "/v1/config") {
        entered();
        await configGate;
        return reply({ prompt_input_max_chars: 10000 });
      }
      if (path === "/v1/paid-improvements/cancel") {
        const key = JSON.parse(init?.body as string).idempotency_key;
        cancellations.push(key);
        return reply(operation(key, "cancelled"));
      }
      return previous(url, init);
    }),
  );
  vi.stubGlobal("defineBackground", (main: () => void) => main);
  Object.assign(browser, { permissions: { onRemoved: { addListener: vi.fn() } } });
  Object.assign(browser.runtime, {
    onInstalled: { addListener: vi.fn() },
    onConnect: { addListener: vi.fn() },
  });
  const priorGet = browser.windows.get;
  browser.windows.get = vi.fn().mockResolvedValue({ id: 21, incognito: false });
  const { default: main } = await import("../entrypoints/background/index");
  (main as unknown as () => void)();
  const handle = vi
    .mocked(browser.runtime.onMessage.addListener)
    .mock.calls.at(-1)![0] as unknown as (message: unknown, sender?: unknown) => Promise<unknown>;
  const { client, server } = createPortPair();
  vi.mocked(browser.runtime.onConnect.addListener).mock.calls.at(-1)![0](server);
  client.postMessage({ client_request_id: "preflight-retry" });
  await Promise.resolve();
  const sender = { url: browser.runtime.getURL("popup.html") };
  const work = handle(
    {
      type: "IMPROVE_REQUEST",
      source_window_id: 21,
      payload: {
        ...req,
        account_epoch: "epoch-a",
        client_request_id: "preflight-retry",
        owner_required: true,
      },
    },
    sender,
  );
  try {
    await configEntered;
    await handle(
      {
        type: "CANCEL_IMPROVE",
        payload: { client_request_id: "preflight-retry", cancel_paid: true },
      },
      sender,
    );
    expect(cancellations).toEqual([originalKey]);
    expect(Object.keys(local).filter((key) => key.startsWith("paid_operation_"))).toHaveLength(0);
  } finally {
    finish();
    browser.windows.get = priorGet;
    client.disconnect();
  }
  expect(await work).toMatchObject({ type: "IMPROVE_ERROR", error: { kind: "aborted" } });
  expect(keys).toEqual([originalKey]);
});

beforeEach(() => {
  vi.restoreAllMocks();
  local = { [AUTH_EPOCH_KEY]: "epoch-a", [AUTH_OWNER_KEY]: "owner-a" };
  session = {
    [AUTH_SESSION_KEY]: { session_token: "token-a", identity, expires_at: Date.now() / 1000 + 300 },
  };
  const read = (store: Record<string, unknown>, key: unknown) =>
    typeof key === "string"
      ? { [key]: store[key] }
      : Array.isArray(key)
        ? Object.fromEntries(key.map((k) => [k, store[k]]))
        : store;
  vi.mocked(browser.storage.local.get).mockImplementation(async (key) => read(local, key));
  vi.mocked(browser.storage.session.get).mockImplementation(async (key) => read(session, key));
  vi.mocked(browser.storage.local.set).mockImplementation(async (value) => {
    Object.assign(local, value);
  });
  vi.mocked(browser.storage.session.set).mockImplementation(async (value) => {
    Object.assign(session, value);
  });
  vi.mocked(browser.storage.local.remove).mockImplementation(async (keys) => {
    for (const key of [keys].flat()) delete local[key];
  });
  keys = [];
  paths = [];
});

function checkpoint() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function abortListenerEntered(signal: AbortSignal) {
  const entered = checkpoint();
  const original = signal.addEventListener.bind(signal);
  vi.spyOn(signal, "addEventListener").mockImplementation((type, listener, options) => {
    original(type, listener, options);
    if (type === "abort") entered.resolve();
  });
  return entered.promise;
}

function network(paid: (key: string, signal: AbortSignal) => Promise<Response>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      paths.push(path);
      if (path === "/v1/config") return reply({ prompt_input_max_chars: 10000 });
      if (path === "/v1/events")
        return reply({
          accepted: JSON.parse(init?.body as string).events.length,
          deduplicated: 0,
          rejected: [],
        });
      if (path === "/v1/paid-access") return reply({ allowance_id: "package-one" });
      if (path === "/v1/paid-limits")
        return reply({
          quota_source: "paid",
          remaining: 0,
          total: 1,
          per_minute_remaining: 0,
          per_minute_total: 1,
          per_day_remaining: 0,
          per_day_total: 1,
        });
      if (path === "/v1/paid-improvements/op-one") return reply(operation(keys.at(-1)!));
      if (path === "/v1/paid-improvements") {
        expect(init?.headers).toMatchObject({ Authorization: "Bearer token-a" });
        const body = JSON.parse(init?.body as string);
        keys.push(body.idempotency_key);
        return paid(body.idempotency_key, init?.signal as AbortSignal);
      }
      throw new Error(`Unexpected route ${path}`);
    }),
  );
}

it("keeps a durable key through a lost response and worker reload", async () => {
  network(async () => {
    throw new TypeError("lost response after commit");
  });
  await expect(apiClient.improve(req, undefined, "epoch-a")).rejects.toThrow("lost response");
  const firstKey = keys[0];
  expect(typeof firstKey).toBe("string");
  vi.resetModules();
  const restarted = (await import("@shared/api-client")).apiClient;
  network(async (key) => reply(operation(key)));
  expect(
    (
      await restarted.improve(
        {
          ...req,
          client_ts: 123,
          client_version: "new-version",
          site: "new-site",
          page_url: "https://new-site/",
        },
        undefined,
        "epoch-a",
      )
    ).improved_text,
  ).toBe("paid result");
  expect(keys).toEqual([firstKey, firstKey]);
  const delivered = await restarted.improve(req, undefined, "epoch-a");
  await paidImprovements.acknowledge(delivered.paid_receipt!, "epoch-a");
  // An intentional new improvement after a known success gets a new key.
  await restarted.improve(req, undefined, "epoch-a");
  expect(keys).toHaveLength(3);
  expect(keys[2]).not.toBe(firstKey);
});

it("does not contact the model endpoint if journaling fails", async () => {
  network(async (key) => reply(operation(key)));
  vi.mocked(browser.storage.local.set).mockRejectedValueOnce(new Error("storage full"));
  await expect(apiClient.improve(req, undefined, "epoch-a")).rejects.toThrow("storage full");
  expect(paths).not.toContain("/v1/paid-improvements");
});

it("recovers an unresolved operation even after the current package disappears", async () => {
  network(async () => {
    throw new TypeError("lost");
  });
  await expect(apiClient.improve(req, undefined, "epoch-a")).rejects.toThrow("lost");
  paths = [];
  network(async (key) => reply(operation(key)));
  await apiClient.improve(req, undefined, "epoch-a");
  expect(paths).not.toContain("/v1/paid-access");
});

it("keeps changed inputs and different owners separate", async () => {
  network(async () => {
    throw new TypeError("lost");
  });
  await expect(apiClient.improve(req, undefined, "epoch-a")).rejects.toThrow("lost");
  await expect(
    apiClient.improve({ ...req, text: "changed" }, undefined, "epoch-a"),
  ).rejects.toThrow("lost");
  expect(keys[1]).not.toBe(keys[0]);
  session = {
    [AUTH_SESSION_KEY]: { session_token: "token-a", identity: { ...identity, user_id: "owner-b" } },
  };
  await expect(apiClient.improve(req, undefined, "epoch-a")).rejects.toThrow("lost");
  expect(keys[2]).not.toBe(keys[0]);
});

it("never falls back to installation quota when the paid POST is exhausted", async () => {
  network(async () => reply({ detail: "exhausted" }, 429));
  await expect(apiClient.improve(req, undefined, "epoch-a")).rejects.toThrow("429");
  expect(paths).toContain("/v1/paid-improvements");
  expect(paths).not.toContain("/v1/improve");
});

const malformedPaidPayloads = [
  null,
  [],
  ["unknown"],
  "unknown",
  42,
  true,
  {},
  { allowance_id: 42 },
  { allowance_id: "" },
  { per_minute_remaining: 1, per_minute_total: 1, per_day_remaining: "1", per_day_total: 1 },
].map((payload) => ({ payload }));

it.each(malformedPaidPayloads)(
  "rejects malformed successful paid access $payload without installation fallback",
  async ({ payload }) => {
    network(async (key) => reply(operation(key)));
    const previous = global.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname;
        if (path === "/v1/paid-access" || path === "/v1/improve") {
          paths.push(path);
          return path === "/v1/paid-access"
            ? reply(payload)
            : reply({ request_id: "legacy", improved_text: "fallback" });
        }
        return previous(url, init);
      }),
    );
    await expect(apiClient.improve(req, undefined, "epoch-a")).rejects.toMatchObject({
      status: 502,
    });
    expect(paths).toContain("/v1/paid-access");
    expect(paths).not.toContain("/v1/improve");
    expect(keys).toHaveLength(0);
  },
);

it.each(malformedPaidPayloads)(
  "rejects malformed successful paid limits $payload without installation fallback",
  async ({ payload }) => {
    network(async (key) => reply(operation(key)));
    const previous = global.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname;
        if (path === "/v1/paid-limits" || path === "/v1/limits") {
          paths.push(path);
          return path === "/v1/paid-limits" ? reply(payload) : reply({});
        }
        return previous(url, init);
      }),
    );
    await expect(apiClient.limits("device")).rejects.toMatchObject({ status: 502 });
    expect(paths).toContain("/v1/paid-limits");
    expect(paths).not.toContain("/v1/limits");
  },
);

it.each(malformedPaidPayloads)(
  "delivers a paid result while omitting malformed quota enrichment $payload",
  async ({ payload }) => {
    network(async (key) => reply(operation(key)));
    const previous = global.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) =>
        new URL(url).pathname === "/v1/paid-limits" ? reply(payload) : previous(url, init),
      ),
    );
    const result = await apiClient.improve(req, undefined, "epoch-a");
    expect(result.improved_text).toBe("paid result");
    expect(result.paid_receipt).toBeDefined();
    expect(result.rate_limit).toBeUndefined();
    expect(paths).not.toContain("/v1/improve");
    expect(paths).not.toContain("/v1/limits");
  },
);

it("never falls back to installation quota on a paid access outage", async () => {
  network(async (key) => reply(operation(key)));
  const previous = global.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === "/v1/paid-access" || path === "/v1/improve") {
        paths.push(path);
        return reply({ detail: "unavailable" }, 503);
      }
      return previous(url, init);
    }),
  );
  await expect(apiClient.improve(req, undefined, "epoch-a")).rejects.toThrow("503");
  expect(paths).toContain("/v1/paid-access");
  expect(paths).not.toContain("/v1/improve");
  expect(keys).toHaveLength(0);
});

it("polls the same pending operation and only returns the saved result", async () => {
  network(async (key) => reply(operation(key, "pending"), 202));
  const previous = global.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (new URL(url).pathname === "/v1/paid-improvements/op-one")
        return reply(operation(keys[0]!));
      return previous(url, init);
    }),
  );
  expect((await apiClient.improve(req, undefined, "epoch-a")).improved_text).toBe("paid result");
  expect(keys).toHaveLength(1);
});

it.each([
  { finished_at: "2026-12-06T00:02:00Z", expected: 1796515320000 },
  { finished_at: null, expected: 1796515200000 },
])(
  "preserves server completion time across paid receipt replay ($finished_at)",
  async ({ finished_at, expected }) => {
    const savedOperation = (key: string) => ({ ...operation(key), finished_at });
    network(async (key) => reply(savedOperation(key)));
    const previous = global.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (new URL(url).pathname === "/v1/paid-improvements/op-one")
          return reply(savedOperation(keys[0]!));
        return previous(url, init);
      }),
    );

    const first = await apiClient.improve(req, undefined, "epoch-a");
    const replay = await apiClient.improve(req, undefined, "epoch-a");

    expect(first.completed_at).toBe(expected);
    expect(replay.completed_at).toBe(expected);
    expect(keys).toHaveLength(1);
  },
);

it("keeps a terminal receipt until the caller acknowledges delivery", async () => {
  network(async (key) => reply(operation(key)));
  await apiClient.improve(req, undefined, "epoch-a");
  expect(Object.keys(local).filter((key) => key.startsWith("paid_operation_"))).toHaveLength(1);
  vi.resetModules();
  const restarted = (await import("@shared/api-client")).apiClient;
  const recovered = await restarted.improve(req, undefined, "epoch-a");
  expect(recovered.improved_text).toBe("paid result");
  expect(keys).toHaveLength(1);
  await paidImprovements.acknowledge(recovered.paid_receipt!, "epoch-a");
  expect(Object.keys(local).filter((key) => key.startsWith("paid_operation_"))).toHaveLength(0);
});

it("replays a receipt when acknowledgement storage removal failed", async () => {
  network(async (key) => reply(operation(key)));
  const first = await apiClient.improve(req, undefined, "epoch-a");
  vi.mocked(browser.storage.local.remove).mockRejectedValueOnce(new Error("storage unavailable"));
  await expect(paidImprovements.acknowledge(first.paid_receipt!, "epoch-a")).rejects.toThrow(
    "storage unavailable",
  );
  const replay = await apiClient.improve(req, undefined, "epoch-a");
  expect(replay.request_id).toBe(first.request_id);
  expect(keys).toHaveLength(1);
  await paidImprovements.acknowledge(replay.paid_receipt!, "epoch-a");
  await apiClient.improve(req, undefined, "epoch-a");
  expect(keys).toHaveLength(2);
  expect(keys[1]).not.toBe(keys[0]);
  // An old ACK cannot delete the new operation's receipt.
  await paidImprovements.acknowledge(first.paid_receipt!, "epoch-a");
  expect(Object.keys(local).filter((key) => key.startsWith("paid_operation_"))).toHaveLength(1);
});

it("coalesces overlapping calls while authority lookup waits", async () => {
  network(async (key) => reply(operation(key)));
  const previous = global.fetch;
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let lookups = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (new URL(url).pathname === "/v1/paid-access" && ++lookups === 1) {
        entered();
        await gate;
      }
      return previous(url, init);
    }),
  );
  const first = apiClient.improve(req, undefined, "epoch-a");
  await waiting;
  const secondController = new AbortController();
  const secondEntered = abortListenerEntered(secondController.signal);
  const second = apiClient.improve(req, secondController.signal, "epoch-a");
  await secondEntered;
  expect(lookups).toBe(1);
  expect(keys).toHaveLength(0);
  release();
  const results = await Promise.all([first, second]);
  expect(results[0].request_id).toBe(results[1].request_id);
  expect(lookups).toBe(1);
  expect(keys).toHaveLength(1);
});

it("resumes paid work after the current input limit decreases while rejecting new oversized work", async () => {
  network(async () => {
    throw new TypeError("lost");
  });
  const long = { ...req, text: "x".repeat(1500) };
  await expect(apiClient.improve(long, undefined, "epoch-a")).rejects.toThrow("lost");
  const key = keys[0];
  network(async (key) => reply(operation(key)));
  const previous = global.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) =>
      new URL(url).pathname === "/v1/config"
        ? reply({ prompt_input_max_chars: 1000 })
        : previous(url, init),
    ),
  );
  await apiClient.promptInputLimit(true);
  expect((await apiClient.improve(long, undefined, "epoch-a")).improved_text).toBe("paid result");
  expect(keys).toEqual([key, key]);
  await expect(
    apiClient.improve({ ...long, text: "y".repeat(1500) }, undefined, "epoch-a"),
  ).rejects.toThrow("422");
  expect(keys).toHaveLength(2);
});

it("uses current paid limits instead of the saved result's old quota snapshot", async () => {
  network(async (key) =>
    reply({
      ...operation(key),
      result: {
        request_id: "op-one",
        improved_text: "paid result",
        rate_limit: { remaining: 9, total: 10 },
      },
    }),
  );
  const value = await apiClient.improve(req, undefined, "epoch-a");
  expect(value.rate_limit?.remaining).toBe(0);
});

it("keeps a paid result available when the current paid limits lookup is unavailable", async () => {
  network(async (key) => reply(operation(key)));
  const previous = global.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) =>
      new URL(url).pathname === "/v1/paid-limits"
        ? reply({ detail: "outage" }, 503)
        : previous(url, init),
    ),
  );
  const value = await apiClient.improve(req, undefined, "epoch-a");
  expect(value.improved_text).toBe("paid result");
  expect(value.rate_limit).toBeUndefined();
  expect(value.paid_receipt).toBeDefined();
});

it("does not cancel shared work when one of its two callers disconnects", async () => {
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  network(async (key) => {
    entered();
    await gate;
    return reply(operation(key));
  });
  const first = apiClient.improve(req, undefined, "epoch-a");
  await waiting;
  const controller = new AbortController();
  const secondEntered = abortListenerEntered(controller.signal);
  const second = apiClient.improve(req, controller.signal, "epoch-a");
  await secondEntered;
  controller.abort(new DOMException("Disconnected", "AbortError"));
  await expect(second).rejects.toThrow("Disconnected");
  release();
  expect((await first).improved_text).toBe("paid result");
  expect(keys).toHaveLength(1);
});

it("rejects acknowledging another owner's receipt", async () => {
  network(async (key) => reply(operation(key)));
  const result = await apiClient.improve(req, undefined, "epoch-a");
  session = {
    [AUTH_SESSION_KEY]: { session_token: "token-a", identity: { ...identity, user_id: "owner-b" } },
  };
  await expect(paidImprovements.acknowledge(result.paid_receipt!, "epoch-a")).rejects.toThrow(
    "Invalid paid receipt",
  );
  expect(Object.keys(local).filter((key) => key.startsWith("paid_operation_"))).toHaveLength(1);
});

it("explicit cancellation persists a server fence using the unresolved key", async () => {
  const controller = new AbortController();
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  network(async (_key, signal) => {
    entered();
    return new Promise<Response>((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      }),
    );
  });
  const previous = global.fetch;
  let cancelledKey: string | undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (new URL(url).pathname === "/v1/paid-improvements/cancel") {
        expect(init?.signal?.aborted).toBe(false);
        cancelledKey = JSON.parse(init?.body as string).idempotency_key;
        return reply(operation(cancelledKey!, "cancelled"));
      }
      return previous(url, init);
    }),
  );
  const work = apiClient.improve(req, controller.signal, "epoch-a");
  await waiting;
  controller.abort(new DOMException("User cancelled improvement", "AbortError"));
  await expect(work).rejects.toThrow("User cancelled");
  expect(cancelledKey).toBe(keys[0]);
  expect(Object.keys(local).filter((key) => key.startsWith("paid_operation_"))).toHaveLength(0);
});

it("background admission preserves paid recovery after lowering the input limit", async () => {
  network(async () => {
    throw new TypeError("lost response");
  });
  await apiClient.promptInputLimit(true);
  const savedInput = { ...req, text: "x".repeat(1500) };
  await expect(apiClient.improve(savedInput, undefined, "epoch-a")).rejects.toThrow(
    "lost response",
  );
  const originalKey = keys[0];
  network(async (key) => reply(operation(key)));
  const previous = global.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) =>
      new URL(url).pathname === "/v1/config"
        ? reply({ prompt_input_max_chars: 1000 })
        : previous(url, init),
    ),
  );
  vi.stubGlobal("defineBackground", (main: () => void) => main);
  Object.assign(browser, { permissions: { onRemoved: { addListener: vi.fn() } } });
  const priorPlatform = browser.runtime.getPlatformInfo;
  Object.assign(browser.runtime, {
    onInstalled: { addListener: vi.fn() },
    getPlatformInfo: vi.fn().mockResolvedValue({ os: "mac", arch: "arm", nacl_arch: "arm" }),
  });
  try {
    const { default: main } = await import("../entrypoints/background/index");
    (main as unknown as () => void)();
    const handle = vi
      .mocked(browser.runtime.onMessage.addListener)
      .mock.calls.at(-1)![0] as unknown as (message: unknown, sender?: unknown) => Promise<unknown>;
    const result = await handle(
      {
        type: "IMPROVE_REQUEST",
        payload: {
          text: savedInput.text,
          audience_mode: "ai",
          goal: "general",
          client_request_id: "recovery",
          account_epoch: "epoch-a",
        },
      },
      { tab: { id: 42, incognito: false } },
    );
    expect(result).toMatchObject({
      type: "IMPROVE_RESULT",
      payload: { improved_text: "paid result", paid_receipt: { idempotency_key: originalKey } },
    });
    expect(keys).toEqual([originalKey, originalKey]);
  } finally {
    browser.runtime.getPlatformInfo = priorPlatform;
  }
});

it("keeps login-only signed-in improvement and quota on installation endpoints", async () => {
  network(async (key) => reply(operation(key)));
  const previous = global.fetch;
  const quota = {
    remaining: 7,
    total: 50,
    per_minute_remaining: 7,
    per_minute_total: 50,
    per_day_remaining: 7,
    per_day_total: 50,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (["/v1/paid-access", "/v1/paid-limits"].includes(path))
        return reply({ detail: { code: "paid_access_disabled" } }, 503);
      if (path === "/v1/improve")
        return reply({ request_id: "legacy", improved_text: "installation result" });
      if (path === "/v1/limits") return reply(quota);
      return previous(url, init);
    }),
  );
  expect((await apiClient.improve(req, undefined, "epoch-a")).request_id).toBe("legacy");
  expect((await apiClient.limits("device")).remaining).toBe(7);
  expect(keys).toHaveLength(0);
  expect(Object.keys(local).filter((key) => key.startsWith("paid_operation_"))).toHaveLength(0);
});

it("recovers an existing paid journal rather than falling back when paid capability is disabled", async () => {
  network(async () => {
    throw new TypeError("lost response");
  });
  await expect(apiClient.improve(req, undefined, "epoch-a")).rejects.toThrow("lost response");
  const key = keys[0];
  network(async (key) => reply(operation(key)));
  const previous = global.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) =>
      ["/v1/paid-access", "/v1/paid-limits"].includes(new URL(url).pathname)
        ? reply({ detail: { code: "paid_access_disabled" } }, 503)
        : previous(url, init),
    ),
  );
  expect((await apiClient.improve(req, undefined, "epoch-a")).improved_text).toBe("paid result");
  expect(keys).toEqual([key, key]);
  expect(paths).not.toContain("/v1/improve");
});

it("retires only a server-fenced unused key so later input can use installation quota", async () => {
  network(async (key) =>
    reply(
      {
        detail: {
          code: "paid_admission_refused",
          key_retired: true,
          idempotency_key: key,
          message: "exhausted",
        },
      },
      429,
    ),
  );
  await expect(apiClient.improve(req, undefined, "epoch-a")).rejects.toThrow("429");
  expect(Object.keys(local).filter((key) => key.startsWith("paid_operation_"))).toHaveLength(0);
  network(async () => {
    throw new Error("must not execute paid work");
  });
  const previous = global.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === "/v1/paid-access") return reply({ detail: { code: "paid_access_denied" } }, 403);
      if (path === "/v1/improve")
        return reply({ request_id: "legacy", improved_text: "fallback result" });
      return previous(url, init);
    }),
  );
  expect((await apiClient.improve(req, undefined, "epoch-a")).request_id).toBe("legacy");
});

it("does not discard a journal on an ambiguous or mismatched refusal", async () => {
  network(async () =>
    reply(
      {
        detail: {
          code: "paid_admission_refused",
          key_retired: true,
          idempotency_key: "foreign-key",
        },
      },
      429,
    ),
  );
  await expect(apiClient.improve(req, undefined, "epoch-a")).rejects.toThrow("429");
  expect(Object.keys(local).filter((key) => key.startsWith("paid_operation_"))).toHaveLength(1);
});

it("acknowledges history delivery by owner and key even when the POST reply was lost", async () => {
  network(async () => {
    throw new TypeError("lost response");
  });
  await expect(apiClient.improve(req, undefined, "epoch-a")).rejects.toThrow("lost response");
  const key = keys[0]!;
  await paidImprovements.acknowledgeHistory(
    {
      operation_id: "op-one",
      idempotency_key: key,
      original_text: req.text,
      audience_mode: "ai",
      goal: "general",
      status: "succeeded",
    },
    "epoch-a",
  );
  expect(Object.keys(local).filter((key) => key.startsWith("paid_operation_"))).toHaveLength(0);
  network(async (key) => reply(operation(key)));
  await apiClient.improve(req, undefined, "epoch-a");
  expect(keys).toHaveLength(2);
  expect(keys[1]).not.toBe(key);
});

it.each(
  (["ACK_PAID_RESULT", "ACK_PAID_HISTORY"] as const).flatMap((type) =>
    (
      [
        "retained",
        "already removed",
        "replaced",
        "operation mismatch",
        "failed write",
        "failed removal",
      ] as const
    ).map((state) => ({ type, state })),
  ),
)(
  "confirms a delivery to the hotkey through $type with a $state journal",
  async ({ type, state }) => {
    network(async (key) => reply(operation(key)));
    const result = await apiClient.improve(req, undefined, "epoch-a");
    const journal = result.paid_receipt!;
    if (state === "already removed") delete local[journal.journal_key];
    if (state === "replaced") local[journal.journal_key] = { key: "unrelated-key", request: req };
    if (state === "failed write")
      vi.mocked(browser.storage.session.set).mockRejectedValueOnce(
        new Error("Session storage failed"),
      );
    if (state === "failed removal")
      vi.mocked(browser.storage.local.remove).mockRejectedValueOnce(
        new Error("Local storage failed"),
      );

    vi.stubGlobal("defineBackground", (main: () => void) => main);
    Object.assign(browser, { permissions: { onRemoved: { addListener: vi.fn() } } });
    Object.assign(browser.runtime, { onInstalled: { addListener: vi.fn() } });
    const { default: main } = await import("../entrypoints/background/index");
    (main as unknown as () => void)();
    const handle = vi
      .mocked(browser.runtime.onMessage.addListener)
      .mock.calls.at(-1)![0] as unknown as (message: unknown, sender: unknown) => Promise<unknown>;
    const source = { url: "https://chatgpt.com/" };
    const check = () =>
      handle(
        {
          type: "GET_ACCOUNT_EPOCH",
          account_epoch: "epoch-a",
          paid_recovery_key: journal.idempotency_key,
        },
        source,
      );
    const receipt = {
      ...journal,
      operation_id: state === "operation mismatch" ? "unrelated-operation" : journal.operation_id,
    };
    const ack = {
      type,
      account_epoch: "epoch-a",
      receipt:
        type === "ACK_PAID_RESULT"
          ? receipt
          : {
              ...receipt,
              original_text: req.text,
              goal: req.goal,
              audience_mode: req.audience_mode,
              status: "succeeded",
            },
    };
    expect(await check()).toEqual({ account_epoch: "epoch-a" });
    if (type === "ACK_PAID_HISTORY") {
      expect(await handle(ack, source)).toEqual({ ok: false });
      expect(await check()).toEqual({ account_epoch: "epoch-a" });
    }
    const confirmed =
      state !== "operation mismatch" && state !== "failed write" && state !== "failed removal";
    const acknowledge = () => handle(ack, { url: browser.runtime.getURL("sidepanel.html") });
    expect(await acknowledge()).toEqual({
      ok: confirmed,
    });
    expect(await check()).toEqual({
      account_epoch: "epoch-a",
      ...(confirmed ? { paid_recovery_delivered: true } : {}),
    });
    if (state === "replaced")
      expect(local[journal.journal_key]).toMatchObject({ key: "unrelated-key" });
    if (state === "operation mismatch") expect(local[journal.journal_key]).toBeDefined();
    if (state === "failed removal" || state === "failed write") {
      expect(local[journal.journal_key]).toBeDefined();
      const replay = await apiClient.improve(req, undefined, "epoch-a", {
        paidRecoveryKey: journal.idempotency_key,
      });
      expect(replay.request_id).toBe(result.request_id);
      expect(keys).toEqual([journal.idempotency_key]);
      expect(await acknowledge()).toEqual({ ok: true });
      expect(await check()).toEqual({ account_epoch: "epoch-a", paid_recovery_delivered: true });
      expect(local[journal.journal_key]).toBeUndefined();
    }
    local[AUTH_EPOCH_KEY] = "epoch-b";
    expect(
      await handle(
        {
          type: "GET_ACCOUNT_EPOCH",
          account_epoch: "epoch-b",
          paid_recovery_key: journal.idempotency_key,
        },
        source,
      ),
    ).toEqual({ account_epoch: "epoch-b" });
  },
);

it.each([
  { action: "list", status: 401 },
  { action: "older page", status: 401 },
  { action: "reopen", status: 401 },
  { action: "list", status: 503 },
  { action: "reopen", status: 404 },
])(
  "preserves authenticated $action $status through the background transport",
  async ({ action, status }) => {
    const fetch = vi.fn(async () => reply({ detail: "Paid history request failed" }, status));
    vi.stubGlobal("fetch", fetch);
    const request =
      action === "reopen"
        ? paidImprovements.reopen("op-one", "epoch-a")
        : paidImprovements.history(
            "epoch-a",
            action === "older page"
              ? { created_at: "2026-12-01T10:00:00Z", operation_id: "latest" }
              : undefined,
          );
    const error = await request.catch((error: unknown) => error);
    expect(error).toBeInstanceOf(ApiError);
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining("/v1/paid-improvements"),
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: expect.any(String) }),
      }),
    );
    expect(() => throwIfBackgroundFailed(serializeBackgroundError(error))).toThrow(
      expect.objectContaining({ status }),
    );
    try {
      throwIfBackgroundFailed(serializeBackgroundError(error));
    } catch (restored) {
      expect(requiresAccountRecheck(restored)).toBe(status === 401);
    }
  },
);

it.each(["new token", "new account"] as const)(
  "does not report session rejection for a paid history 401 superseded by %s",
  async (change) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        if (change === "new token")
          session[AUTH_SESSION_KEY] = {
            ...(session[AUTH_SESSION_KEY] as object),
            session_token: "replacement",
          };
        else local[AUTH_EPOCH_KEY] = "epoch-b";
        return reply({ detail: "Previous session rejected" }, 401);
      }),
    );
    const error = await paidImprovements.history("epoch-a").catch((error: unknown) => error);
    expect(serializeBackgroundError(error).error.kind).toBe(
      change === "new token" ? "session-replaced" : "error",
    );
    expect(requiresAccountRecheck(error)).toBe(false);
  },
);

it.each([false, true])(
  "only reports a Save 401 for a current token (replaced=%s)",
  async (replaced) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (new URL(url).pathname === "/v1/config") return reply({ prompt_input_max_chars: 10000 });
        expect(init?.headers).toMatchObject({ Authorization: "Bearer token-a" });
        if (replaced)
          session[AUTH_SESSION_KEY] = {
            ...(session[AUTH_SESSION_KEY] as object),
            session_token: "replacement",
          };
        return reply({ detail: "Save session rejected" }, 401);
      }),
    );
    const error = await apiClient
      .savePrompt(
        {
          installation_id: "device",
          client: "extension",
          original_text: "Saved prompt",
          improved_text: "Saved result",
        },
        "epoch-a",
      )
      .catch((error: unknown) => error);
    expect(serializeBackgroundError(error).error.kind).toBe(replaced ? "session-replaced" : "api");
    expect(requiresAccountRecheck(error)).toBe(!replaced);
  },
);

it.each(["access check", "paid submission"])(
  "returns a retryable session outcome from a rejected %s and keeps any original recovery key",
  async (stage) => {
    let replaced = false;
    const submissions: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname;
        if (path === "/v1/config") return reply({ prompt_input_max_chars: 10000 });
        if (path === "/v1/paid-limits")
          return reply({
            quota_source: "paid",
            per_minute_remaining: 1,
            per_minute_total: 1,
            per_day_remaining: 0,
            per_day_total: 1,
          });
        if (path === "/v1/paid-improvements")
          submissions.push(JSON.parse(init?.body as string).idempotency_key);
        const failingPath = stage === "access check" ? "/v1/paid-access" : "/v1/paid-improvements";
        if (path === failingPath && !replaced) {
          expect(init?.headers).toMatchObject({ Authorization: "Bearer token-a" });
          replaced = true;
          session[AUTH_SESSION_KEY] = {
            ...(session[AUTH_SESSION_KEY] as object),
            session_token: "replacement",
          };
          return reply({ detail: "Old session expired" }, 401);
        }
        expect(init?.headers).toMatchObject({
          Authorization: replaced ? "Bearer replacement" : "Bearer token-a",
        });
        if (path === "/v1/paid-access") return reply({ allowance_id: "package-one" });
        if (path === "/v1/paid-improvements") return reply(operation(submissions.at(-1)!));
        throw new Error(`Unexpected call ${path}`);
      }),
    );
    const error = await apiClient
      .improve(req, undefined, "epoch-a")
      .catch((error: unknown) => error);
    const wire = serializeBackgroundError(error);
    expect(wire.error.kind).toBe("session-replaced");
    expect(() => throwIfBackgroundFailed(wire)).toThrow(PortalSessionReplacedError);
    expect(requiresPackageRecheck(error)).toBe(false);
    expect(wire.paid_context_required).toBe(stage === "access check" ? true : undefined);
    expect(submissions).toHaveLength(stage === "access check" ? 0 : 1);
    const recovered = await apiClient.improve(req, undefined, "epoch-a");
    expect(recovered.improved_text).toBe("paid result");
    expect(submissions).toHaveLength(stage === "access check" ? 1 : 2);
    expect(new Set(submissions).size).toBe(1);
  },
);

it.each(["failed", "cancelled", "expired", "compact cancellation"])(
  "reconciles an abandoned journal with a confirmed %s history entry",
  async (status) => {
    network(async () => {
      throw new TypeError("lost response");
    });
    await expect(apiClient.improve(req, undefined, "epoch-a")).rejects.toThrow("lost response");
    const key = keys[0]!;
    const storageKey = Object.keys(local).find((key) => key.startsWith("paid_operation_"))!;
    // Another owner's journal and an entry outside this page remain recoverable.
    const otherOwnerKey = `paid_operation_${"f".repeat(64)}_${storageKey.slice(-64)}`;
    const unlistedKey = `${storageKey.slice(0, -64)}${"f".repeat(64)}`;
    local[otherOwnerKey] = structuredClone(local[storageKey]);
    local[unlistedKey] = { key: "unlisted", request: req };
    const confirmed =
      status === "compact cancellation"
        ? { ...operation(key, "cancelled"), original_text: "" }
        : operation(key, status);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply([confirmed])));
    expect(await paidImprovements.history("epoch-a")).toHaveLength(1);
    expect(local[storageKey]).toBeUndefined();
    expect(local[otherOwnerKey]).toBeDefined();
    expect(local[unlistedKey]).toBeDefined();
    network(async (nextKey) => reply(operation(nextKey)));
    const fetchNext = global.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (new URL(url).pathname === `/v1/paid-improvements/by-key/${key}/status`)
          return reply({ idempotency_key: key, status: confirmed.status });
        return fetchNext(url, init);
      }),
    );
    const error = await apiClient
      .improve(req, undefined, "epoch-a", { paidRecoveryKey: key })
      .catch((error: unknown) => error);
    expect(error).toMatchObject({ code: "paid_operation_terminal" });
    expect(serializeBackgroundError(error).error).toMatchObject({
      code: "paid_operation_terminal",
      package_recheck_required: true,
    });
    expect(keys).toEqual([key]);
    await apiClient.improve(req, undefined, "epoch-a");
    expect(keys).toHaveLength(2);
    expect(keys[1]).not.toBe(key);
  },
);

it.each(["acknowledged in history", "replaced journal", "unverified window", "matching journal"])(
  "keeps retry attached to the original paid key with a %s",
  async (scenario) => {
    network(async () => {
      throw new TypeError("Lost paid response");
    });
    const error = await apiClient.improve(req, undefined, "epoch-a").catch((err: unknown) => err);
    const wire = serializeBackgroundError(error);
    const originalKey = keys[0]!;
    const journalKey = Object.keys(local).find((key) => key.startsWith("paid_operation_"))!;
    expect(wire).toMatchObject({ paid_recovery_key: originalKey });
    if (scenario === "acknowledged in history")
      await paidImprovements.acknowledgeHistory(
        {
          operation_id: "op-one",
          idempotency_key: originalKey,
          original_text: req.text,
          audience_mode: "ai",
          goal: "general",
          status: "succeeded",
        },
        "epoch-a",
      );
    if (scenario === "replaced journal")
      local[journalKey] = { key: "another-operation", request: req };
    const before = structuredClone(local[journalKey]);
    network(async (key) => reply(operation(key)));
    const retry = apiClient.improve(req, undefined, "epoch-a", {
      paidRecoveryKey: originalKey,
      allowPaid: scenario !== "unverified window",
    });
    if (scenario === "matching journal") {
      expect((await retry).improved_text).toBe("paid result");
      expect(keys).toEqual([originalKey, originalKey]);
    } else {
      await expect(retry).rejects.toMatchObject({
        code:
          scenario === "unverified window"
            ? "paid_recovery_window_unavailable"
            : "paid_recovery_missing",
      });
      expect(local[journalKey]).toEqual(before);
      expect(keys).toEqual([originalKey]);
      expect(paths).not.toContain("/v1/improve");
    }
  },
);

it("cannot join or cancel a replacement flight from a stale paid retry", async () => {
  const submitted = checkpoint();
  const finish = checkpoint();
  network(async (key) => {
    submitted.resolve();
    await finish.promise;
    return reply(operation(key));
  });
  const active = apiClient.improve(req, undefined, "epoch-a");
  try {
    await submitted.promise;
    const cancellation = await paidImprovements.bindRecoveryCancellation(req, "epoch-a", "old-key");
    await cancellation();
    await expect(
      apiClient.improve(req, undefined, "epoch-a", { paidRecoveryKey: "old-key" }),
    ).rejects.toMatchObject({ code: "paid_recovery_missing" });
    expect(keys).toHaveLength(1);
    expect(paths).not.toContain("/v1/paid-improvements/cancel");
  } finally {
    finish.resolve();
    await expect(active).resolves.toMatchObject({ improved_text: "paid result" });
  }
});

it.each([
  "exact replacement",
  "ordinary replacement",
  "new operation",
  "exact replacement during cancellation of the old lookup",
] as const)("keeps an old status lookup out of the way of %s", async (kind) => {
  network(async () => {
    throw new TypeError("Lost original response");
  });
  await expect(apiClient.improve(req, undefined, "epoch-a")).rejects.toThrow(
    "Lost original response",
  );
  const oldKey = keys[0]!;
  const storageKey = Object.keys(local).find((key) => key.startsWith("paid_operation_"))!;
  const replacementKey = "replacement-operation-key";
  const hasReplacement = kind !== "new operation";
  const cancelLookup = kind === "exact replacement during cancellation of the old lookup";
  if (hasReplacement)
    local[storageKey] = {
      key: replacementKey,
      request: req,
      operation: operation(replacementKey),
    };
  else delete local[storageKey];

  const checkingOldStatus = checkpoint();
  const releaseOldStatus = checkpoint();
  const releaseReplacement = checkpoint();
  let replacementSignal: AbortSignal | undefined | null;
  network(async (key) => reply(operation(key)));
  const fetchNext = global.fetch;
  const fetched = vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === `/v1/paid-improvements/by-key/${oldKey}/status`) {
      checkingOldStatus.resolve();
      await releaseOldStatus.promise;
      return reply({ idempotency_key: oldKey, status: "failed" });
    }
    if (hasReplacement && path === "/v1/paid-improvements/op-one") {
      replacementSignal = init?.signal;
      if (cancelLookup) await releaseReplacement.promise;
      return reply(operation(replacementKey));
    }
    return fetchNext(url, init);
  });
  vi.stubGlobal("fetch", fetched);
  const staleController = new AbortController();
  const stale = apiClient.improve(req, staleController.signal, "epoch-a", {
    paidRecoveryKey: oldKey,
  });
  const staleResult = expect(stale).rejects.toMatchObject(
    cancelLookup ? { name: "AbortError" } : { code: "paid_operation_terminal" },
  );
  let active: Promise<unknown> | undefined;
  try {
    await checkingOldStatus.promise;
    active = apiClient.improve(req, undefined, "epoch-a", {
      ...(kind === "exact replacement" || cancelLookup ? { paidRecoveryKey: replacementKey } : {}),
    });
    const finished = vi.fn();
    void active.then(finished, () => undefined);
    if (cancelLookup) {
      await vi.waitFor(() => expect(replacementSignal).toBeDefined());
      staleController.abort(new DOMException("User cancelled improvement", "AbortError"));
      releaseOldStatus.resolve();
      await staleResult;
      expect(replacementSignal?.aborted).toBe(false);
      releaseReplacement.resolve();
    }
    await vi.waitFor(
      () =>
        expect(finished).toHaveBeenCalledWith(
          expect.objectContaining({ improved_text: "paid result" }),
        ),
      { timeout: 1500 },
    );
    expect(await active).toMatchObject({
      paid_receipt: { idempotency_key: hasReplacement ? replacementKey : keys[1] },
    });
  } finally {
    if (cancelLookup) staleController.abort();
    releaseOldStatus.resolve();
    releaseReplacement.resolve();
    await staleResult;
    await active?.catch(() => undefined);
  }
  expect(keys).toHaveLength(hasReplacement ? 1 : 2);
  if (!hasReplacement) expect(keys[1]).not.toBe(oldKey);
  const requested = fetched.mock.calls.map(([url]) => new URL(url).pathname);
  expect(requested).not.toContain("/v1/improve");
  expect(requested).not.toContain("/v1/paid-improvements/cancel");
});

it.each(["pending", "succeeded", "wrong key", "missing", "unavailable"])(
  "does not unlock fresh work when the old operation status is %s",
  async (kind) => {
    network(async () => {
      throw new TypeError("Lost paid response");
    });
    await expect(apiClient.improve(req, undefined, "epoch-a")).rejects.toThrow(
      "Lost paid response",
    );
    const key = keys[0]!;
    const storageKey = Object.keys(local).find((key) => key.startsWith("paid_operation_"))!;
    delete local[storageKey];
    const status = vi.fn(async () => {
      if (kind === "missing") return reply({}, 404);
      if (kind === "unavailable") return reply({}, 503);
      return reply({
        idempotency_key: kind === "wrong key" ? "another-key" : key,
        status: kind === "wrong key" ? "failed" : kind,
      });
    });
    vi.stubGlobal("fetch", status);
    await expect(
      apiClient.improve(req, undefined, "epoch-a", { paidRecoveryKey: key }),
    ).rejects.toMatchObject({ code: "paid_recovery_missing" });
    expect(status).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(`/by-key/${key}/status`),
      expect.objectContaining({ method: "GET" }),
    );
    expect(local[storageKey]).toBeUndefined();
    expect(keys).toEqual([key]);
  },
);

it("joins two exact retries while the first is still reading the paid journal", async () => {
  network(async () => {
    throw new TypeError("Lost paid response");
  });
  await expect(apiClient.improve(req, undefined, "epoch-a")).rejects.toThrow("Lost paid response");
  const key = keys[0]!;
  network(async (paidKey) => reply(operation(paidKey)));
  const bothHashing = checkpoint();
  const gate = [checkpoint(), checkpoint()];
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  let hashing = 0;
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (...args) => {
    const encoded = args[1] as Uint8Array;
    if (new TextDecoder().decode(encoded).includes(req.text)) {
      const current = gate[hashing++];
      if (hashing === 2) bothHashing.resolve();
      await current?.promise;
    }
    return digest(...args);
  });
  const reading = checkpoint();
  const finishRead = checkpoint();
  const get = vi.mocked(browser.storage.local.get).getMockImplementation()!;
  vi.mocked(browser.storage.local.get).mockImplementation(async (name) => {
    if (typeof name === "string" && name.startsWith("paid_operation_")) {
      reading.resolve();
      await finishRead.promise;
    }
    return get(name);
  });
  const first = apiClient.improve(req, undefined, "epoch-a", { paidRecoveryKey: key });
  await vi.waitFor(() => expect(hashing).toBe(1));
  const signal = new AbortController().signal;
  const waiting = abortListenerEntered(signal);
  const second = apiClient.improve(req, signal, "epoch-a", { paidRecoveryKey: key });
  const completed = Promise.allSettled([first, second]);
  await bothHashing.promise;
  gate[0]!.resolve();
  await reading.promise;
  gate[1]!.resolve();
  await Promise.race([waiting, second.catch(() => undefined)]);
  finishRead.resolve();
  expect(await completed).toEqual([
    { status: "fulfilled", value: expect.objectContaining({ improved_text: "paid result" }) },
    { status: "fulfilled", value: expect.objectContaining({ improved_text: "paid result" }) },
  ]);
  expect(keys).toEqual([key, key]);
});

it("fetches a known pending operation on pinned retry without posting an improvement", async () => {
  network(async () => {
    throw new TypeError("Lost paid response");
  });
  await expect(apiClient.improve(req, undefined, "epoch-a")).rejects.toThrow("Lost paid response");
  const key = keys[0]!;
  const journal = Object.values(local).find(
    (value) => (value as { key?: string } | undefined)?.key === key,
  ) as { operation?: ReturnType<typeof operation> };
  journal.operation = operation(key, "pending");
  paths = [];
  network(async () => {
    throw new Error("Paid recovery must only fetch the existing operation");
  });
  expect(
    await apiClient.improve(req, undefined, "epoch-a", { paidRecoveryKey: key }),
  ).toMatchObject({ improved_text: "paid result", paid_receipt: { idempotency_key: key } });
  expect(paths).toContain("/v1/paid-improvements/op-one");
  expect(paths).not.toContain("/v1/paid-improvements");
});

it.each([
  "pending",
  "succeeded",
  "replacement",
  "operation mismatch",
  "saved success",
  "owner changed",
  "malformed page",
])("keeps the journal when history contains %s", async (kind) => {
  network(async () => {
    throw new TypeError("lost response");
  });
  await expect(apiClient.improve(req, undefined, "epoch-a")).rejects.toThrow("lost response");
  const key = keys[0]!;
  const storageKey = Object.keys(local).find((key) => key.startsWith("paid_operation_"))!;
  const saved = local[storageKey] as { key: string; operation?: ReturnType<typeof operation> };
  if (kind === "replacement") saved.key = "new-key";
  if (kind === "operation mismatch")
    saved.operation = { ...operation(key, "pending"), operation_id: "different-op" };
  if (kind === "saved success") saved.operation = operation(key);
  const snapshot = structuredClone(local[storageKey]);
  const status = ["pending", "succeeded"].includes(kind) ? kind : "failed";
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      if (kind === "owner changed") local[AUTH_EPOCH_KEY] = "epoch-b";
      return reply([operation(key, status), ...(kind === "malformed page" ? [{}] : [])]);
    }),
  );
  if (["owner changed", "malformed page"].includes(kind))
    await expect(paidImprovements.history("epoch-a")).rejects.toThrow();
  else await paidImprovements.history("epoch-a");
  expect(local[storageKey]).toEqual(snapshot);
});

it("waits for a cancelled flight to settle before starting an immediate retry", async () => {
  const controller = new AbortController();
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let posts = 0;
  network(async (key, signal) => {
    if (++posts === 1) {
      entered();
      return new Promise<Response>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        }),
      );
    }
    return reply(operation(key));
  });
  let cancelEntered!: () => void;
  const cancelling = new Promise<void>((resolve) => {
    cancelEntered = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const previous = global.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (new URL(url).pathname === "/v1/paid-improvements/cancel") {
        cancelEntered();
        await gate;
        return reply(operation(JSON.parse(init?.body as string).idempotency_key, "cancelled"));
      }
      return previous(url, init);
    }),
  );
  const first = apiClient.improve(req, controller.signal, "epoch-a");
  const firstRejected = expect(first).rejects.toThrow("User cancelled");
  await waiting;
  controller.abort(new DOMException("User cancelled improvement", "AbortError"));
  await cancelling;
  const retryController = new AbortController();
  const retryEntered = abortListenerEntered(retryController.signal);
  const retry = apiClient.improve(req, retryController.signal, "epoch-a");
  const retried = expect(retry).resolves.toMatchObject({ improved_text: "paid result" });
  await retryEntered;
  expect(posts).toBe(1);
  expect(keys).toHaveLength(1);
  release();
  await firstRejected;
  await retried;
  expect(keys).toHaveLength(2);
  expect(keys[1]).not.toBe(keys[0]);
});

it("keeps signed-in incognito hotkey input out of durable paid storage using the trusted sender", async () => {
  network(async (key) => reply(operation(key)));
  const previous = global.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) =>
      new URL(url).pathname === "/v1/improve"
        ? reply({ request_id: "private-legacy", improved_text: "private result" })
        : previous(url, init),
    ),
  );
  vi.stubGlobal("defineBackground", (main: () => void) => main);
  Object.assign(browser, { permissions: { onRemoved: { addListener: vi.fn() } } });
  const priorPlatform = browser.runtime.getPlatformInfo;
  Object.assign(browser.runtime, {
    onInstalled: { addListener: vi.fn() },
    getPlatformInfo: vi.fn().mockResolvedValue({ os: "mac", arch: "arm", nacl_arch: "arm" }),
  });
  try {
    const { default: main } = await import("../entrypoints/background/index");
    (main as unknown as () => void)();
    const handle = vi
      .mocked(browser.runtime.onMessage.addListener)
      .mock.calls.at(-1)![0] as unknown as (message: unknown, sender: unknown) => Promise<unknown>;
    const result = await handle(
      {
        type: "IMPROVE_REQUEST",
        payload: {
          text: "private unique composer input",
          page_url: "https://example.test/private/path",
          account_epoch: "epoch-a",
          incognito: false,
        },
      },
      { tab: { id: 42, incognito: true } },
    );
    expect(result).toMatchObject({
      type: "IMPROVE_RESULT",
      payload: { request_id: "private-legacy" },
    });
    expect(keys).toHaveLength(0);
    expect(paths).not.toContain("/v1/paid-access");
    expect(JSON.stringify(local)).not.toContain("private unique composer input");
    expect(JSON.stringify(local)).not.toContain("https://example.test/private/path");
  } finally {
    browser.runtime.getPlatformInfo = priorPlatform;
  }
});

it("omits unsupported metadata before writing the exact durable paid request", async () => {
  const received: Array<Record<string, unknown>> = [];
  network(async (key) => reply(operation(key)));
  const previous = global.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (new URL(url).pathname === "/v1/paid-improvements") {
        const body = JSON.parse(init?.body as string);
        received.push(body);
        if ((body.page_url?.length ?? 0) > 2048) return reply({ detail: "page_url too long" }, 422);
        if (received.length === 1) throw new TypeError("lost response");
        return reply(operation(body.idempotency_key));
      }
      return previous(url, init);
    }),
  );
  await expect(
    apiClient.improve(
      {
        ...req,
        page_url: "https://example.test/" + "x".repeat(2200),
        site: "s".repeat(129),
        client_version: "v".repeat(65),
      },
      undefined,
      "epoch-a",
    ),
  ).rejects.toThrow("lost response");
  expect(
    (await apiClient.improve({ ...req, page_url: "https://short.test/" }, undefined, "epoch-a"))
      .improved_text,
  ).toBe("paid result");
  expect(received[0]).not.toHaveProperty("page_url");
  expect(received[0]).not.toHaveProperty("site");
  expect(received[0]).not.toHaveProperty("client_version");
  expect(received[1]).toEqual(received[0]);
});

it("keeps later retries behind the entire pending cancellation fence", async () => {
  const controller = new AbortController();
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let finishAbort!: () => void;
  const abortCleanup = new Promise<void>((resolve) => {
    finishAbort = resolve;
  });
  let count = 0;
  network(async (key, signal) => {
    if (++count === 1) {
      entered();
      return new Promise<Response>((_resolve, reject) =>
        signal.addEventListener(
          "abort",
          () => {
            void abortCleanup.then(() => reject(signal.reason));
          },
          { once: true },
        ),
      );
    }
    return reply(operation(key));
  });
  const previous = global.fetch;
  let cancelEntered!: () => void;
  const cancelling = new Promise<void>((resolve) => {
    cancelEntered = resolve;
  });
  let finishCancel!: () => void;
  const fence = new Promise<void>((resolve) => {
    finishCancel = resolve;
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (new URL(url).pathname === "/v1/paid-improvements/cancel") {
        cancelEntered();
        await fence;
        return reply(operation(JSON.parse(init?.body as string).idempotency_key, "cancelled"));
      }
      return previous(url, init);
    }),
  );
  const first = apiClient.improve({ ...req, text: "fence barrier" }, controller.signal, "epoch-a");
  const disconnected = expect(first).rejects.toThrow("Disconnected");
  await waiting;
  controller.abort(new DOMException("Disconnected", "AbortError"));
  await disconnected;
  const secondController = new AbortController();
  const secondEntered = abortListenerEntered(secondController.signal);
  const second = apiClient.improve(
    { ...req, text: "fence barrier" },
    secondController.signal,
    "epoch-a",
  );
  const cancelled = expect(second).rejects.toThrow("User cancelled");
  await secondEntered;
  secondController.abort(new DOMException("User cancelled improvement", "AbortError"));
  finishAbort();
  await cancelling;
  const thirdController = new AbortController();
  const thirdEntered = abortListenerEntered(thirdController.signal);
  const third = apiClient.improve(
    { ...req, text: "fence barrier" },
    thirdController.signal,
    "epoch-a",
  );
  await thirdEntered;
  try {
    expect(keys).toHaveLength(1);
  } finally {
    finishCancel();
  }
  await cancelled;
  expect((await third).improved_text).toBe("paid result");
  expect(keys).toHaveLength(2);
  expect(keys[1]).not.toBe(keys[0]);
});

it("delivers a paid result even when the completion cache exceeds storage quota", async () => {
  network(async (key) => reply(operation(key)));
  vi.mocked(browser.storage.local.set).mockImplementation(async (value) => {
    if (
      Object.values(value).some(
        (item) => (item as { operation?: { status?: string } })?.operation?.status === "succeeded",
      )
    )
      throw new DOMException("full", "QuotaExceededError");
    Object.assign(local, value);
  });
  const first = await apiClient.improve(req, undefined, "epoch-a");
  expect(first.improved_text).toBe("paid result");
  const key = keys[0];
  expect((await apiClient.improve(req, undefined, "epoch-a")).improved_text).toBe("paid result");
  expect(keys).toEqual([key, key]);
  await paidImprovements.acknowledge(first.paid_receipt!, "epoch-a");
  expect(Object.keys(local).filter((key) => key.startsWith("paid_operation_"))).toHaveLength(0);
});

it("bounds quota enrichment even when its transport never settles", async () => {
  vi.useFakeTimers();
  network(async (key) => reply(operation(key)));
  const previous = global.fetch;
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: (response: Response) => void;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (new URL(url).pathname === "/v1/paid-limits") {
        entered();
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      }
      return previous(url, init);
    }),
  );
  let delivered: Awaited<ReturnType<typeof apiClient.improve>> | undefined;
  const work = apiClient
    .improve({ ...req, text: "quota timeout" }, undefined, "epoch-a")
    .then((value) => {
      delivered = value;
      return value;
    });
  try {
    await waiting;
    await vi.advanceTimersByTimeAsync(2100);
    expect(delivered?.improved_text).toBe("paid result");
    expect(delivered?.rate_limit).toBeUndefined();
    expect(delivered?.paid_receipt).toBeDefined();
  } finally {
    release(reply({ remaining: 0 }));
    await work.catch(() => undefined);
    vi.useRealTimers();
  }
});

it("carries explicit cancellation through a prior disconnected flight to its original key", async () => {
  const original = new AbortController();
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const cleanup = new Promise<void>((resolve) => {
    release = resolve;
  });
  network(async (_key, signal) => {
    entered();
    return new Promise<Response>((_resolve, reject) =>
      signal.addEventListener(
        "abort",
        () => {
          void cleanup.then(() => reject(signal.reason));
        },
        { once: true },
      ),
    );
  });
  const previous = global.fetch;
  const cancellations: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (new URL(url).pathname === "/v1/paid-improvements/cancel") {
        const key = JSON.parse(init?.body as string).idempotency_key;
        cancellations.push(key);
        return reply(operation(key, "cancelled"));
      }
      return previous(url, init);
    }),
  );
  const first = apiClient.improve(
    { ...req, text: "cancel during cleanup" },
    original.signal,
    "epoch-a",
  );
  const disconnected = expect(first).rejects.toThrow("Disconnected");
  await waiting;
  original.abort(new DOMException("Disconnected", "AbortError"));
  await disconnected;
  const retryController = new AbortController();
  const retryEntered = abortListenerEntered(retryController.signal);
  const retry = apiClient.improve(
    { ...req, text: "cancel during cleanup" },
    retryController.signal,
    "epoch-a",
  );
  const cancelled = expect(retry).rejects.toThrow("User cancelled");
  await retryEntered;
  retryController.abort(new DOMException("User cancelled improvement", "AbortError"));
  release();
  await cancelled;
  expect(cancellations).toEqual([keys[0]]);
  expect(Object.keys(local).filter((key) => key.startsWith("paid_operation_"))).toHaveLength(0);
});

it.each(["normal", "private", "unknown"])(
  "routes a tab-less %s popup using trusted runtime context metadata",
  async (mode) => {
    network(async (key) => reply(operation(key)));
    const previous = global.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) =>
        new URL(url).pathname === "/v1/improve"
          ? reply({ request_id: "legacy-popup", improved_text: "installation result" })
          : previous(url, init),
      ),
    );
    vi.stubGlobal("defineBackground", (main: () => void) => main);
    Object.assign(browser, { permissions: { onRemoved: { addListener: vi.fn() } } });
    const priorPlatform = browser.runtime.getPlatformInfo,
      priorContexts = browser.runtime.getContexts;
    Object.assign(browser.runtime, {
      onInstalled: { addListener: vi.fn() },
      getPlatformInfo: vi.fn().mockResolvedValue({ os: "mac", arch: "arm", nacl_arch: "arm" }),
      getContexts: vi.fn().mockResolvedValue(
        mode === "unknown"
          ? []
          : [
              {
                documentId: "popup-document",
                documentUrl: browser.runtime.getURL("popup.html"),
                incognito: mode === "private",
              },
            ],
      ),
    });
    try {
      const { default: main } = await import("../entrypoints/background/index");
      (main as unknown as () => void)();
      const handle = vi
        .mocked(browser.runtime.onMessage.addListener)
        .mock.calls.at(-1)![0] as unknown as (
        message: unknown,
        sender: unknown,
      ) => Promise<unknown>;
      const value = await handle(
        {
          type: "IMPROVE_REQUEST",
          payload: { text: "popup sensitive input", account_epoch: "epoch-a", incognito: false },
        },
        { documentId: "popup-document", url: browser.runtime.getURL("popup.html") },
      );
      expect(value).toMatchObject({
        type: "IMPROVE_RESULT",
        payload: { request_id: mode === "normal" ? "op-one" : "legacy-popup" },
      });
      if (mode !== "normal") {
        expect(keys).toHaveLength(0);
        expect(JSON.stringify(local)).not.toContain("popup sensitive input");
      }
    } finally {
      browser.runtime.getPlatformInfo = priorPlatform;
      browser.runtime.getContexts = priorContexts;
    }
  },
);

it("preflight cancellation aborts and awaits an existing shared paid flight", async () => {
  let entered!: () => void;
  const posted = new Promise<void>((resolve) => {
    entered = resolve;
  });
  network(async () => {
    throw new Error("overridden below");
  });
  const previous = global.fetch;
  let first = true;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === "/v1/paid-improvements" && first) {
        first = false;
        keys.push(JSON.parse(init?.body as string).idempotency_key);
        entered();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        });
      }
      if (path === "/v1/paid-improvements/cancel")
        return reply(operation(JSON.parse(init?.body as string).idempotency_key, "cancelled"));
      if (path === "/v1/paid-improvements") {
        const key = JSON.parse(init?.body as string).idempotency_key;
        keys.push(key);
        return reply(operation(key));
      }
      return previous(url, init);
    }),
  );
  const work = apiClient.improve({ ...req, text: "shared preflight cancel" }, undefined, "epoch-a");
  const cancelled = expect(work).rejects.toThrow("User cancelled");
  await posted;
  const cancel = await paidImprovements.bindRecoveryCancellation(
    { ...req, text: "shared preflight cancel" },
    "epoch-a",
  );
  await cancel();
  await cancelled;
  expect(
    (await apiClient.improve({ ...req, text: "shared preflight cancel" }, undefined, "epoch-a"))
      .improved_text,
  ).toBe("paid result");
  expect(keys).toHaveLength(2);
  expect(keys[1]).not.toBe(keys[0]);
});

it("cancels distinct captured journal keys independently and waits for every fence", async () => {
  const input = { ...req, text: "distinct cancellation identities" };
  network(async () => {
    throw new TypeError("lost response");
  });
  await expect(paidImprovements.improve(input, undefined, "epoch-a")).rejects.toThrow(
    "lost response",
  );
  const oldKey = keys[0];
  if (oldKey === undefined) throw new Error("Initial operation was not journaled");
  const cancelOld = await paidImprovements.bindRecoveryCancellation(input, "epoch-a");
  await paidImprovements.acknowledgeHistory(
    {
      operation_id: "op-one",
      idempotency_key: oldKey,
      original_text: input.text,
      audience_mode: "ai",
      goal: "general",
      status: "succeeded",
    },
    "epoch-a",
  );
  const posted = checkpoint();
  const cleanup = checkpoint();
  const controller = new AbortController();
  network(async (_key, signal) => {
    posted.resolve();
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener(
        "abort",
        () => {
          void cleanup.promise.then(() => reject(signal.reason));
        },
        { once: true },
      );
    });
  });
  const work = paidImprovements.improve(input, controller.signal, "epoch-a");
  const disconnected = expect(work).rejects.toThrow("Disconnected");
  await posted.promise;
  const newKey = keys[1];
  controller.abort(new DOMException("Disconnected", "AbortError"));
  await disconnected;
  const retryController = new AbortController();
  const retryEntered = abortListenerEntered(retryController.signal);
  const retry = paidImprovements.improve(input, retryController.signal, "epoch-a");
  const cancelled = expect(retry).rejects.toThrow("User cancelled");
  await retryEntered;
  const previous = global.fetch;
  const oldEntered = checkpoint();
  const finishOld = checkpoint();
  const newEntered = checkpoint();
  const finishNew = checkpoint();
  const cancellations: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (new URL(url).pathname === "/v1/paid-improvements/cancel") {
        const key = JSON.parse(init?.body as string).idempotency_key;
        cancellations.push(key);
        (key === oldKey ? oldEntered : newEntered).resolve();
        await (key === oldKey ? finishOld : finishNew).promise;
        return reply(operation(key, "cancelled"));
      }
      if (new URL(url).pathname === "/v1/paid-improvements") {
        const key = JSON.parse(init?.body as string).idempotency_key;
        keys.push(key);
        return reply(operation(key));
      }
      return previous(url, init);
    }),
  );
  const oldCancellation = cancelOld();
  await oldEntered.promise;
  retryController.abort(new DOMException("User cancelled improvement", "AbortError"));
  cleanup.resolve();
  finishOld.resolve();
  await oldCancellation;
  // With the broken input-only coalescing, the retry finishes without cancelling its own key.
  await Promise.race([newEntered.promise, cancelled]);
  try {
    expect(cancellations).toEqual([oldKey, newKey]);
    const thirdController = new AbortController();
    const thirdEntered = abortListenerEntered(thirdController.signal);
    const third = paidImprovements.improve(input, thirdController.signal, "epoch-a");
    await thirdEntered;
    expect(keys).toHaveLength(2);
    finishNew.resolve();
    expect((await third)?.improved_text).toBe("paid result");
    await cancelled;
  } finally {
    finishNew.resolve();
    await cancelled;
  }
});

it("keeps cancellation during cleanup credentials bound to the previous flight", async () => {
  const input = { ...req, text: "cancel during cleanup credentials" };
  const original = new AbortController();
  const posted = checkpoint();
  const cleanup = checkpoint();
  let attempts = 0;
  network(async (key, signal) => {
    if (++attempts > 1) return reply(operation(key));
    posted.resolve();
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener(
        "abort",
        () => {
          void cleanup.promise.then(() => reject(signal.reason));
        },
        { once: true },
      );
    });
  });
  const previous = global.fetch;
  const cancellations: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (new URL(url).pathname === "/v1/paid-improvements/cancel") {
        const key = JSON.parse(init?.body as string).idempotency_key;
        cancellations.push(key);
        return reply(operation(key, "cancelled"));
      }
      return previous(url, init);
    }),
  );
  const first = paidImprovements.improve(input, original.signal, "epoch-a");
  const disconnected = expect(first).rejects.toThrow("Disconnected");
  await posted.promise;
  original.abort(new DOMException("Disconnected", "AbortError"));
  await disconnected;
  const replacementController = new AbortController();
  const replacementEntered = abortListenerEntered(replacementController.signal);
  const replacement = paidImprovements.improve(input, replacementController.signal, "epoch-a");
  // Attach immediately so the deliberately broken implementation cannot leak a rejection.
  const replacementOutcome = replacement.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  await replacementEntered;
  const retryController = new AbortController();
  const retryEntered = abortListenerEntered(retryController.signal);
  const retry = paidImprovements.improve(input, retryController.signal, "epoch-a");
  const cancelled = expect(retry).rejects.toThrow("User cancelled");
  await retryEntered;
  const credentialsEntered = checkpoint();
  const credentialsGate = checkpoint();
  const sessionGet = vi.mocked(browser.storage.session.get).getMockImplementation()!;
  let credentialReads = 0;
  vi.mocked(browser.storage.session.get).mockImplementation(async (key) => {
    if (key === AUTH_SESSION_KEY && ++credentialReads === 2) {
      credentialsEntered.resolve();
      await credentialsGate.promise;
    }
    return sessionGet(key);
  });
  cleanup.resolve();
  await credentialsEntered.promise;
  retryController.abort(new DOMException("User cancelled improvement", "AbortError"));
  credentialsGate.resolve();
  await cancelled;
  expect(await replacementOutcome).toMatchObject({ value: { improved_text: "paid result" } });
  expect(cancellations).toEqual([keys[0]]);
});

it("does not attach a cancellation delayed by input hashing to a replacement flight", async () => {
  const input = { ...req, text: "cancel during initial input hashing" };
  const hashing = checkpoint();
  const hashGate = checkpoint();
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  let hashes = 0;
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (algorithm, data) => {
    if (++hashes === 1) {
      hashing.resolve();
      await hashGate.promise;
    }
    return digest(algorithm, data);
  });
  network(async () => {
    throw new Error("overridden below");
  });
  const previous = global.fetch;
  const posted = checkpoint();
  const cancellations: string[] = [];
  let finish!: () => void;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === "/v1/paid-improvements") {
        const key = JSON.parse(init?.body as string).idempotency_key;
        keys.push(key);
        return new Promise<Response>((resolve, reject) => {
          finish = () => resolve(reply(operation(key)));
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
          posted.resolve();
        });
      }
      if (path === "/v1/paid-improvements/cancel") {
        const key = JSON.parse(init?.body as string).idempotency_key;
        cancellations.push(key);
        return reply(operation(key, "cancelled"));
      }
      return previous(url, init);
    }),
  );
  const controller = new AbortController();
  const stale = paidImprovements.improve(input, controller.signal, "epoch-a");
  const cancelled = expect(stale).rejects.toThrow("User cancelled");
  await hashing.promise;
  controller.abort(new DOMException("User cancelled improvement", "AbortError"));
  const replacement = paidImprovements.improve(input, undefined, "epoch-a");
  const replacementOutcome = replacement.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  await posted.promise;
  hashGate.resolve();
  await cancelled;
  finish();
  expect(await replacementOutcome).toMatchObject({ value: { improved_text: "paid result" } });
  expect(cancellations).toEqual([]);
  expect(keys).toHaveLength(1);
});

it.each([false, true])(
  "keeps delayed owner cancellation bound to the registration snapshot (existing=%s)",
  async (existing) => {
    const input = { ...req, text: "snapshot cancellation target" };
    network(async (key) => reply(operation(key)));
    let originalKey: string | undefined;
    if (existing) {
      await apiClient.improve(input, undefined, "epoch-a");
      originalKey = keys[0];
    }
    vi.stubGlobal("defineBackground", (main: () => void) => main);
    Object.assign(browser, { permissions: { onRemoved: { addListener: vi.fn() } } });
    Object.assign(browser.runtime, {
      onInstalled: { addListener: vi.fn() },
      onConnect: { addListener: vi.fn() },
    });
    const priorGet = browser.windows.get;
    const priorPlatform = browser.runtime.getPlatformInfo;
    browser.runtime.getPlatformInfo = vi
      .fn()
      .mockResolvedValue({ os: "mac", arch: "arm", nacl_arch: "arm" });
    browser.windows.get = vi.fn().mockResolvedValue({ id: 21, incognito: false });
    const { default: main } = await import("../entrypoints/background/index");
    (main as unknown as () => void)();
    const handle = vi
      .mocked(browser.runtime.onMessage.addListener)
      .mock.calls.at(-1)![0] as unknown as (message: unknown, sender?: unknown) => Promise<unknown>;
    const sender = { url: browser.runtime.getURL("sidepanel.html") };
    const { client, server } = createPortPair();
    Object.assign(server, { sender });
    vi.mocked(browser.runtime.onConnect.addListener).mock.calls.at(-1)![0](server);
    client.postMessage({
      client_request_id: "old-window-wait",
      recovery_input: {
        text: input.text,
        audience_mode: "ai",
        goal: "general",
        account_epoch: "epoch-a",
      },
    });
    await Promise.resolve();
    // Registration must capture before this subsequently queued account operation.
    await (await import("@shared/portal-session")).withPortalAccountLock(async () => {});
    await handle(
      {
        type: "CANCEL_IMPROVE",
        payload: { client_request_id: "old-window-wait", cancel_paid: true },
      },
      sender,
    );
    if (existing) {
      const journalKey = Object.keys(local).find((key) => key.startsWith("paid_operation_"))!;
      await paidImprovements.acknowledge(
        { journal_key: journalKey, idempotency_key: originalKey!, operation_id: "op-one" },
        "epoch-a",
      );
    }
    const entered = checkpoint();
    const finish = checkpoint();
    const cancellations: string[] = [];
    const previous = global.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname;
        if (path === "/v1/paid-improvements/cancel") {
          const key = JSON.parse(init?.body as string).idempotency_key;
          cancellations.push(key);
          return reply(operation(key, "cancelled"));
        }
        if (path === "/v1/paid-improvements") {
          const key = JSON.parse(init?.body as string).idempotency_key;
          keys.push(key);
          entered.resolve();
          await Promise.race([
            finish.promise,
            new Promise<void>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
                once: true,
              });
            }),
          ]);
          return reply(operation(key));
        }
        return previous(url, init);
      }),
    );
    const replacement = handle(
      {
        type: "IMPROVE_REQUEST",
        payload: { ...input, account_epoch: "epoch-a", client_request_id: "hotkey-replacement" },
      },
      { tab: { id: 42, incognito: false } },
    );
    try {
      await entered.promise;
      await handle(
        {
          type: "CANCEL_IMPROVE",
          source_window_id: 21,
          payload: { client_request_id: "old-window-wait", cancel_paid: true },
        },
        sender,
      );
      client.disconnect();
      await Promise.resolve();
      await expect(
        handle(
          {
            type: "IMPROVE_REQUEST",
            source_window_id: 21,
            payload: {
              ...input,
              account_epoch: "epoch-a",
              client_request_id: "old-window-wait",
              owner_required: true,
            },
          },
          sender,
        ),
      ).rejects.toThrow("owner unavailable");
      expect(cancellations).toEqual(existing ? [originalKey] : []);
    } finally {
      finish.resolve();
      browser.windows.get = priorGet;
      browser.runtime.getPlatformInfo = priorPlatform;
    }
    expect(await replacement).toMatchObject({
      type: "IMPROVE_RESULT",
      payload: { improved_text: "paid result" },
    });
  },
);

it("snapshots absence under the account lock before later journal creation can pass hashing", async () => {
  const paid = (await import("@shared/paid-improvements")).paidImprovements;
  const { withPortalAccountLock } = await import("@shared/portal-session");
  const input = { ...req, text: "atomic snapshot absence" };
  network(async (key) => reply(operation(key)));
  const first = await paid.improve(input, undefined, "epoch-a");
  if (!first?.paid_receipt) throw new Error("receipt missing");
  const storageKey = first.paid_receipt.journal_key;
  await paid.acknowledge(first.paid_receipt, "epoch-a");
  const hashEntered = checkpoint();
  const releaseHash = checkpoint();
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, "digest").mockImplementationOnce(async (...args) => {
    hashEntered.resolve();
    await releaseHash.promise;
    return digest(...args);
  });
  const snapshot = paid.bindRecoveryCancellation(input, "epoch-a");
  await hashEntered.promise;
  const later = withPortalAccountLock(async () => {
    await browser.storage.local.set({
      [storageKey]: { key: "new-key-after-snapshot", request: input },
    });
  });
  releaseHash.resolve();
  const cancel = await snapshot;
  await later;
  const previous = global.fetch;
  const cancellations: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (new URL(url).pathname === "/v1/paid-improvements/cancel") {
        const key = JSON.parse(init?.body as string).idempotency_key;
        cancellations.push(key);
        return reply(operation(key, "cancelled"));
      }
      return previous(url, init);
    }),
  );
  await cancel();
  expect(cancellations).toEqual([]);
  expect(local[storageKey]).toMatchObject({ key: "new-key-after-snapshot" });
});

it("preserves a fenced paid admission refusal through the JSON background error channel", async () => {
  network(async (key) =>
    reply(
      {
        detail: {
          code: "paid_admission_refused",
          key_retired: true,
          idempotency_key: key,
          message: "Package expired",
        },
      },
      403,
    ),
  );
  const error = await apiClient.improve(req, undefined, "epoch-a").catch((error: unknown) => error);
  expect(error).toMatchObject({ status: 403, code: "paid_admission_refused" });
  const serialized = JSON.parse(JSON.stringify(serializeBackgroundError(error)));
  expect(serialized.error).toMatchObject({
    kind: "api",
    status: 403,
    code: "paid_admission_refused",
  });
  expect(() => throwIfBackgroundFailed(serialized)).toThrow(
    expect.objectContaining({ status: 403, code: "paid_admission_refused" }),
  );
});

it.each(["failed", "cancelled", "expired"])(
  "releases the exact journal after committed %s proof",
  async (status) => {
    network(async (key) =>
      reply(
        {
          detail: {
            code: "paid_operation_terminal",
            idempotency_key: key,
            operation_id: "op-one",
            status,
            message: "Provider failed",
          },
        },
        502,
      ),
    );
    await expect(apiClient.improve(req, undefined, "epoch-a")).rejects.toMatchObject({
      status: 502,
    });
    expect(Object.keys(local).filter((key) => key.startsWith("paid_operation_"))).toHaveLength(0);
  },
);

it.each(["unmarked", "wrong-key", "pending", "succeeded", "missing-id"])(
  "retains recovery for %s terminal proof",
  async (kind) => {
    network(async (key) =>
      reply(
        {
          detail: {
            code: kind === "unmarked" ? "upstream_error" : "paid_operation_terminal",
            idempotency_key: kind === "wrong-key" ? "other" : key,
            operation_id: kind === "missing-id" ? undefined : "op-one",
            status: kind === "pending" || kind === "succeeded" ? kind : "failed",
            message: "Provider failed",
          },
        },
        502,
      ),
    );
    await expect(apiClient.improve(req, undefined, "epoch-a")).rejects.toMatchObject({
      status: 502,
    });
    expect(Object.keys(local).filter((key) => key.startsWith("paid_operation_"))).toHaveLength(1);
  },
);

it("does not remove a replacement journal when older failure proof arrives", async () => {
  network(async (key) => {
    const storageKey = Object.keys(local).find((key) => key.startsWith("paid_operation_"))!;
    local[storageKey] = { key: "replacement-key", request: req };
    return reply(
      {
        detail: {
          code: "paid_operation_terminal",
          idempotency_key: key,
          operation_id: "op-one",
          status: "failed",
          message: "Provider failed",
        },
      },
      502,
    );
  });
  await expect(apiClient.improve(req, undefined, "epoch-a")).rejects.toMatchObject({ status: 502 });
  expect(Object.values(local)).toContainEqual({ key: "replacement-key", request: req });
});

it("keeps recovery if the owner epoch changes before failure proof arrives", async () => {
  network(async (key) => {
    local[AUTH_EPOCH_KEY] = "epoch-b";
    return reply(
      {
        detail: {
          code: "paid_operation_terminal",
          idempotency_key: key,
          operation_id: "op-one",
          status: "failed",
          message: "Provider failed",
        },
      },
      502,
    );
  });
  await expect(apiClient.improve(req, undefined, "epoch-a")).rejects.toThrow();
  expect(Object.keys(local).filter((key) => key.startsWith("paid_operation_"))).toHaveLength(1);
});

it("keeps storage available after many confirmed failures with large CJK prompts", async () => {
  vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
    const bytes = new TextEncoder().encode(JSON.stringify({ ...local, ...values })).byteLength;
    if (bytes > 10 * 1024 * 1024)
      throw new DOMException("Chrome storage quota exceeded", "QuotaExceededError");
    Object.assign(local, values);
  });
  network(async (key) =>
    reply(
      {
        detail: {
          code: "paid_operation_terminal",
          idempotency_key: key,
          operation_id: "op-one",
          status: "failed",
          message: "Provider failed",
        },
      },
      502,
    ),
  );
  for (let index = 0; index < 115; index++) {
    await expect(
      paidImprovements.improve(
        { ...req, text: `${index}:` + "文".repeat(29900) },
        undefined,
        "epoch-a",
      ),
    ).rejects.toMatchObject({ status: 502 });
  }
  expect(Object.keys(local).filter((key) => key.startsWith("paid_operation_"))).toHaveLength(0);
  network(async (key) => reply(operation(key)));
  expect(
    (await paidImprovements.improve({ ...req, text: "fresh request" }, undefined, "epoch-a"))
      ?.improved_text,
  ).toBe("paid result");
});

it.each([
  [403, "paid_access_denied"],
  [503, "paid_access_disabled"],
] as const)(
  "keeps verified package absence in successful installation quota (%s)",
  async (status, code) => {
    const quota = {
      quota_source: "installation",
      remaining: 6,
      total: 50,
      per_minute_remaining: 6,
      per_minute_total: 50,
      per_day_remaining: 6,
      per_day_total: 50,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        switch (new URL(url).pathname) {
          case "/v1/config":
            return reply({ prompt_input_max_chars: 10000 });
          case "/v1/paid-access":
            return reply({ detail: { code } }, status);
          case "/v1/improve":
            return reply({
              request_id: "installation-result",
              improved_text: "Result",
              rate_limit: quota,
            });
          default:
            throw new Error("Unexpected route");
        }
      }),
    );
    const result = await apiClient.improve(req, undefined, "epoch-a");
    expect(result.rate_limit).toEqual({
      ...quota,
      paid_capability_absent: status === 403,
      paid_access_status: status === 403 ? "absent" : "disabled",
    });
    const improveFetch = global.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (new URL(url).pathname === "/v1/paid-limits") return reply({ detail: { code } }, status);
        if (new URL(url).pathname === "/v1/limits") return reply(quota);
        return improveFetch(url, init);
      }),
    );
    expect(await apiClient.limits("device")).toEqual({
      ...quota,
      paid_capability_absent: status === 403,
      paid_access_status: status === 403 ? "absent" : "disabled",
    });
    expect(keys).toHaveLength(0);
  },
);

it("does not claim package absence when paid lookup is bypassed", async () => {
  const quota = {
    quota_source: "installation",
    remaining: 6,
    total: 50,
    per_minute_remaining: 6,
    per_minute_total: 50,
    per_day_remaining: 6,
    per_day_total: 50,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = new URL(url).pathname;
      if (path === "/v1/config") return reply({ prompt_input_max_chars: 10000 });
      if (path === "/v1/limits") return reply(quota);
      if (path === "/v1/improve")
        return reply({
          request_id: "installation-result",
          improved_text: "Result",
          rate_limit: quota,
        });
      throw new Error(`Unexpected route ${path}`);
    }),
  );
  const result = await apiClient.improve(req, undefined, "epoch-a", { allowPaid: false });
  expect(result.rate_limit).toEqual(quota);
  expect(result.rate_limit).not.toHaveProperty("paid_capability_absent");
  expect(await apiClient.limits("device", { allowPaid: false })).toEqual(quota);
  expect(vi.mocked(fetch).mock.calls.map(([url]) => new URL(String(url)).pathname)).not.toContain(
    "/v1/paid-limits",
  );
});

it.each([
  { outcome: "rate limited", marker: "paid_access_denied", expected: true },
  { outcome: "offline", marker: "paid_access_denied", expected: true },
  { outcome: "registration failed", marker: "paid_access_denied", expected: true },
  { outcome: "disabled paid lookup", marker: "paid_access_disabled", expected: false },
  { outcome: "canceled", marker: "paid_access_denied", expected: false },
])(
  "separates package authority from installation counters when $outcome",
  async ({ outcome, marker, expected }) => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (new URL(url).pathname === "/v1/paid-limits") {
        expect(init?.headers).toMatchObject({ Authorization: "Bearer token-a" });
        return reply({ detail: { code: marker } }, marker === "paid_access_denied" ? 403 : 503);
      }
      if (outcome === "offline") throw new TypeError("Failed to fetch");
      if (outcome === "canceled") throw new DOMException("Aborted", "AbortError");
      return reply({ detail: "Too many requests" }, 429);
    });
    vi.stubGlobal("fetch", fetch);
    const beforeInstallation = vi.fn(async () => {
      if (outcome === "registration failed") throw new Error("Saving installation failed");
    });
    const error = await apiClient
      .limits("device", { accountEpoch: "epoch-a", beforeInstallation })
      .catch((error: unknown) => error);
    expect(hasVerifiedPaidAbsence(error)).toBe(expected);
    const serialized = serializeBackgroundError(error, "LIMITS_ERROR");
    try {
      throwIfBackgroundFailed(serialized);
    } catch (restored) {
      expect(hasVerifiedPaidAbsence(restored)).toBe(expected);
    }
    expect(beforeInstallation).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(outcome === "registration failed" ? 1 : 2);
  },
);

it.each([502, 429])(
  "attributes a proven terminal paid failure to paid analytics without marking a quota refusal (%s)",
  async (status) => {
    vi.stubEnv("FIREFOX", "true");
    network(async (key) =>
      reply(
        {
          detail: {
            code: "paid_operation_terminal",
            idempotency_key: key,
            operation_id: "op-one",
            status: "failed",
            message: "Provider failed",
          },
        },
        status,
      ),
    );
    vi.stubGlobal("defineBackground", (main: () => void) => main);
    Object.assign(browser, {
      permissions: { onRemoved: { addListener: vi.fn() }, contains: vi.fn(async () => true) },
    });
    Object.assign(browser.runtime, {
      onInstalled: { addListener: vi.fn() },
      getBrowserInfo: vi.fn(async () => ({ name: "Firefox" })),
      getPlatformInfo: vi.fn(async () => ({ os: "mac", arch: "arm" })),
    });
    Object.assign(browser.windows, { get: vi.fn(async () => ({ id: 21, incognito: false })) });
    const liveApiClient = (await import("@shared/api-client")).apiClient;
    const events = vi
      .spyOn(liveApiClient, "events")
      .mockResolvedValue({ accepted: 1, deduplicated: 0, rejected: [] });
    try {
      const { default: main } = await import("../entrypoints/background/index");
      (main as unknown as () => void)();
      const handle = vi.mocked(browser.runtime.onMessage.addListener).mock.calls.at(-1)![0];
      const result = await handle(
        {
          type: "IMPROVE_REQUEST",
          source_window_id: 21,
          payload: {
            text: req.text,
            audience_mode: "ai",
            goal: "general",
            account_epoch: "epoch-a",
          },
        },
        { url: "popup.html" },
        vi.fn(),
      );
      expect(result).toMatchObject({
        type: "IMPROVE_ERROR",
        error: { status, code: "paid_operation_terminal" },
      });
      expect((result as { error: { quota_source?: string } }).error.quota_source).toBeUndefined();
      await vi.waitFor(() => {
        const sent = events.mock.calls.flatMap(([batch]) => batch);
        expect(sent.find((event) => event.name === "api_error")).toMatchObject({
          user_plan: "paid",
          properties: { quota_source: "paid", status },
        });
      });
      expect(paths).not.toContain("/v1/improve");
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  },
);

it.each([
  ["poll", "failed"],
  ["poll", "expired"],
  ["replay", "failed"],
  ["replay", "expired"],
] as const)(
  "attributes a terminal paid operation observed by %s to paid analytics (%s)",
  async (mode, terminalStatus) => {
    vi.stubEnv("FIREFOX", "true");
    const liveApiClient = (await import("@shared/api-client")).apiClient;
    if (mode === "replay") {
      network(async () => {
        throw new TypeError("lost response");
      });
      await expect(liveApiClient.improve(req, undefined, "epoch-a")).rejects.toThrow(
        "lost response",
      );
    }
    network(async (key) =>
      reply(
        operation(key, mode === "poll" ? "pending" : terminalStatus),
        mode === "poll" ? 202 : 200,
      ),
    );
    if (mode === "poll") {
      const previous = global.fetch;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
          const path = new URL(url).pathname;
          if (path === "/v1/paid-improvements/op-one") {
            paths.push(path);
            return reply(operation(keys.at(-1)!, terminalStatus));
          }
          return previous(url, init);
        }),
      );
    }
    vi.stubGlobal("defineBackground", (main: () => void) => main);
    Object.assign(browser, {
      permissions: { onRemoved: { addListener: vi.fn() }, contains: vi.fn(async () => true) },
    });
    Object.assign(browser.runtime, {
      onInstalled: { addListener: vi.fn() },
      getBrowserInfo: vi.fn(async () => ({ name: "Firefox" })),
      getPlatformInfo: vi.fn(async () => ({ os: "mac", arch: "arm" })),
    });
    Object.assign(browser.windows, { get: vi.fn(async () => ({ id: 21, incognito: false })) });
    const events = vi
      .spyOn(liveApiClient, "events")
      .mockResolvedValue({ accepted: 1, deduplicated: 0, rejected: [] });
    try {
      const { default: main } = await import("../entrypoints/background/index");
      (main as unknown as () => void)();
      const handle = vi.mocked(browser.runtime.onMessage.addListener).mock.calls.at(-1)![0];
      const result = await handle(
        {
          type: "IMPROVE_REQUEST",
          source_window_id: 21,
          payload: {
            text: req.text,
            audience_mode: "ai",
            goal: "general",
            account_epoch: "epoch-a",
          },
        },
        { url: "popup.html" },
        vi.fn(),
      );
      expect(result).toMatchObject({ type: "IMPROVE_ERROR", error: { status: 409 } });
      expect((result as { error: { quota_source?: string } }).error.quota_source).toBeUndefined();
      await vi.waitFor(() => {
        const sent = events.mock.calls.flatMap(([batch]) => batch);
        expect(sent.find((event) => event.name === "api_error")).toMatchObject({
          user_plan: "paid",
          properties: { quota_source: "paid", status: 409 },
        });
      });
      if (mode === "replay") expect(keys[1]).toBe(keys[0]);
      expect(paths).not.toContain("/v1/improve");
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  },
);

it.each(["access", "limits"] as const)(
  "preserves paid %s lookup origin through background messaging for HTTP, transport and malformed responses",
  async (lookup) => {
    for (const failure of ["http", "transport", "json", "dto"] as const) {
      const transportError = new TypeError("Network unavailable");
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          if (failure === "transport") throw transportError;
          if (failure === "http") return reply({ detail: "Portal unavailable" }, 503);
          if (failure === "json") return new Response("not json");
          return reply({});
        }),
      );
      const error = await (
        lookup === "access"
          ? paidImprovements.improve({ ...req, text: `lookup ${failure}` }, undefined, "epoch-a")
          : paidImprovements.limits("epoch-a")
      ).catch((error: unknown) => error);
      expect(requiresPackageRecheck(error)).toBe(true);
      if (failure === "http" || failure === "dto") {
        expect(error).toBeInstanceOf(ApiError);
        expect(error).toMatchObject({ status: failure === "http" ? 503 : 502 });
        expect((error as ApiError).quota_source).toBeUndefined();
      }
      if (failure === "transport") expect(error).toBe(transportError);
      if (failure === "json") expect(error).toBeInstanceOf(SyntaxError);
      const wire = JSON.parse(
        JSON.stringify(
          serializeBackgroundError(error, lookup === "access" ? "IMPROVE_ERROR" : "LIMITS_ERROR"),
        ),
      );
      expect(wire.error.package_recheck_required).toBe(true);
      try {
        throwIfBackgroundFailed(wire);
        throw new Error("Expected background failure");
      } catch (restored) {
        expect(requiresPackageRecheck(restored)).toBe(true);
        if (error instanceof ApiError) expect(restored).toMatchObject({ status: error.status });
        else
          expect(restored).toMatchObject({
            name: (error as Error).name,
            message: (error as Error).message,
          });
      }
    }
  },
);

it("does not require package rechecks for aborts or unrelated background errors", async () => {
  const aborted = new DOMException("Aborted", "AbortError");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw aborted;
    }),
  );
  const abortError = await paidImprovements.limits("epoch-a").catch((error: unknown) => error);
  expect(abortError).toBe(aborted);
  expect(requiresPackageRecheck(abortError)).toBe(false);
  for (const error of [
    abortError,
    new ApiError(503, "Unknown origin"),
    new Error("Unknown origin"),
  ]) {
    expect(requiresPackageRecheck(error)).toBe(false);
    const wire = JSON.parse(JSON.stringify(serializeBackgroundError(error)));
    expect(wire.error).not.toHaveProperty("package_recheck_required");
    try {
      throwIfBackgroundFailed(wire);
    } catch (restored) {
      expect(requiresPackageRecheck(restored)).toBe(false);
    }
  }
});

it.each(["admission", "terminal", "provider", "network"] as const)(
  "requires fresh package proof after a verified paid route %s failure",
  async (kind) => {
    network(async (key) => {
      if (kind === "network") throw new TypeError("Paid provider disconnected");
      if (kind === "terminal") return reply(operation(key, "failed"));
      if (kind === "provider") return reply({ detail: "Provider unavailable" }, 503);
      return reply(
        {
          detail: {
            code: "paid_admission_refused",
            key_retired: true,
            idempotency_key: key,
            message: "Package expired",
          },
        },
        503,
      );
    });
    const error = await paidImprovements
      .improve(req, undefined, "epoch-a")
      .catch((error: unknown) => error);
    expect(requiresPackageRecheck(error)).toBe(true);
    const wire = JSON.parse(JSON.stringify(serializeBackgroundError(error)));
    expect(wire.error.package_recheck_required).toBe(true);
    expect(wire.error.quota_source).toBeUndefined();
    try {
      throwIfBackgroundFailed(wire);
    } catch (restored) {
      expect(requiresPackageRecheck(restored)).toBe(true);
    }
  },
);

it.each(
  (["disabled", "absent", "guest"] as const).flatMap((lookup) =>
    (["api", "unauthorized", "network", "abort"] as const).map((kind) => ({ lookup, kind })),
  ),
)(
  "preserves package observations on an installation $kind failure after $lookup lookup",
  async ({ lookup, kind }) => {
    if (lookup === "guest") {
      local = {};
      session = {};
    }
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const path = new URL(url).pathname;
        if (path === "/v1/config") return reply({ prompt_input_max_chars: 10000 });
        if (path === "/v1/paid-access")
          return reply(
            {
              detail: {
                code: lookup === "disabled" ? "paid_access_disabled" : "paid_access_denied",
              },
            },
            lookup === "disabled" ? 503 : 403,
          );
        if (path === "/v1/improve") {
          if (kind === "network") throw new TypeError("Failed to fetch");
          if (kind === "abort") throw new DOMException("Aborted", "AbortError");
          return kind === "unauthorized"
            ? reply({ detail: "Session expired" }, 401)
            : reply({ detail: "Provider unavailable" }, 503);
        }
        throw new Error(`Unexpected route ${path}`);
      }),
    );
    const error = await apiClient
      .improve(req, undefined, lookup === "guest" ? undefined : "epoch-a")
      .catch((error: unknown) => error);
    if (kind === "api" || kind === "unauthorized")
      expect(error).toMatchObject({ status: kind === "unauthorized" ? 401 : 503 });
    else expect(error).toMatchObject({ name: kind === "abort" ? "AbortError" : "TypeError" });
    expect(requiresPackageRecheck(error)).toBe(
      (lookup === "disabled" && kind !== "abort") ||
        (lookup !== "guest" && kind === "unauthorized"),
    );
    const wire = JSON.parse(JSON.stringify(serializeBackgroundError(error)));
    expect(wire.error.verified_paid_absence === true).toBe(lookup === "absent" && kind !== "abort");
    expect(wire.error.request_quota_source).toBe(kind === "abort" ? undefined : "installation");
    if (kind === "api" || kind === "unauthorized")
      expect(wire.error).toMatchObject({
        kind: "api",
        status: kind === "unauthorized" ? 401 : 503,
        detail: kind === "unauthorized" ? "Session expired" : "Provider unavailable",
      });
    try {
      throwIfBackgroundFailed(wire);
    } catch (restored) {
      expect(serializeBackgroundError(restored)).toEqual(wire);
    }
  },
);

it("does not mark concurrent local input validation failures as needing package proof", async () => {
  const entered = checkpoint();
  const release = checkpoint();
  let inputHashes = 0;
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (algorithm, data) => {
    const result = await digest(algorithm, data);
    if (new TextDecoder().decode(data as ArrayBuffer).includes("original")) {
      if (++inputHashes === 2) entered.resolve();
      await release.promise;
    }
    return result;
  });
  const validationError = new ApiError(422, "Input exceeds local limit");
  const validate = () => {
    throw validationError;
  };
  // Every subscriber supplies the same production validation contract. Either
  // may create the flight; crypto completion order must not alter the outcome.
  const first = paidImprovements
    .improve(req, undefined, "epoch-a", validate)
    .catch((error: unknown) => error);
  const second = paidImprovements
    .improve(req, undefined, "epoch-a", validate)
    .catch((error: unknown) => error);
  await entered.promise;
  release.resolve();
  const errors = await Promise.all([first, second]);
  expect(errors).toEqual([validationError, validationError]);
  for (const error of errors) expect(requiresPackageRecheck(error)).toBe(false);
});

it.each(["recovery", "improve"] as const)(
  "requires fresh package proof when %s credentials fail before entering a flight",
  async (route) => {
    for (const failure of ["missing-session", "session-storage"] as const) {
      session = {};
      if (failure === "session-storage") {
        vi.mocked(browser.storage.session.get).mockRejectedValueOnce(
          new Error("Session storage unavailable"),
        );
      }
      const error = await (
        route === "recovery"
          ? paidImprovements.bindRecoveryCancellation(req, "epoch-a")
          : paidImprovements.improve(req, undefined, "epoch-a")
      ).catch((error: unknown) => error);
      if (failure === "missing-session") expect(error).toMatchObject({ status: 401 });
      else expect(error).toMatchObject({ message: "Session storage unavailable" });
      expect(requiresPackageRecheck(error)).toBe(true);
      const wire = JSON.parse(JSON.stringify(serializeBackgroundError(error)));
      expect(wire.error.package_recheck_required).toBe(true);
      try {
        throwIfBackgroundFailed(wire);
      } catch (restored) {
        expect(requiresPackageRecheck(restored)).toBe(true);
      }
    }
  },
);

it.each([
  ["recovery", "journal-read"],
  ["recovery", "hash"],
  ["improve", "hash"],
] as const)(
  "requires fresh package proof when authenticated %s preparation fails at %s",
  async (route, failure) => {
    const preparationError = new Error("Paid preparation unavailable");
    if (failure === "hash") {
      vi.spyOn(crypto.subtle, "digest").mockRejectedValueOnce(preparationError);
    } else {
      const get = vi.mocked(browser.storage.local.get).getMockImplementation()!;
      vi.mocked(browser.storage.local.get).mockImplementation(async (key) => {
        if (typeof key === "string" && key.startsWith("paid_operation_")) throw preparationError;
        return get(key);
      });
    }
    const error = await (
      route === "recovery"
        ? paidImprovements.bindRecoveryCancellation(req, "epoch-a")
        : paidImprovements.improve(req, undefined, "epoch-a")
    ).catch((error: unknown) => error);
    expect(error).toBe(preparationError);
    expect(requiresPackageRecheck(error)).toBe(true);
    const wire = JSON.parse(JSON.stringify(serializeBackgroundError(error)));
    expect(wire.error.package_recheck_required).toBe(true);
    try {
      throwIfBackgroundFailed(wire);
    } catch (restored) {
      expect(requiresPackageRecheck(restored)).toBe(true);
    }
  },
);

it.each([false, true])(
  "marks a save401 only when authentication was sent (authenticated=%s)",
  async (authenticated) => {
    if (!authenticated) {
      local = {};
      session = {};
    }
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const path = new URL(url).pathname;
        if (path === "/v1/config") return reply({ prompt_input_max_chars: 10000 });
        if (path === "/v1/prompts") return reply({ detail: "Session expired" }, 401);
        throw new Error(`Unexpected route ${path}`);
      }),
    );
    const error = await apiClient
      .savePrompt(
        {
          installation_id: "device",
          client: "extension",
          original_text: "original",
          improved_text: "improved",
        },
        authenticated ? "epoch-a" : undefined,
      )
      .catch((error: unknown) => error);
    expect(error).toMatchObject({ status: 401, detail: "Session expired" });
    expect(requiresPackageRecheck(error)).toBe(authenticated);
  },
);

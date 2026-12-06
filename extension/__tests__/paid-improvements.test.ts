import { beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { AUTH_EPOCH_KEY, AUTH_OWNER_KEY, AUTH_SESSION_KEY } from "@shared/portal-session";
import { apiClient } from "@shared/api-client";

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
  vi.mocked(browser.storage.local.remove).mockImplementation(async (keys) => {
    for (const key of [keys].flat()) delete local[key];
  });
  keys = [];
  paths = [];
});

function network(paid: (key: string) => Promise<Response>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      paths.push(path);
      if (path === "/v1/config") return reply({ prompt_input_max_chars: 10000 });
      if (path === "/v1/paid-access") return reply({ allowance_id: "package-one" });
      if (path === "/v1/paid-improvements") {
        expect(init?.headers).toMatchObject({ Authorization: "Bearer token-a" });
        const body = JSON.parse(init?.body as string);
        keys.push(body.idempotency_key);
        return paid(body.idempotency_key);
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
  // An intentional new improvement after a known success gets a new key.
  await restarted.improve(req, undefined, "epoch-a");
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

it("never falls back to installation quota on paid access outage or exhaustion", async () => {
  network(async () => reply({ detail: "exhausted" }, 429));
  await expect(apiClient.improve(req, undefined, "epoch-a")).rejects.toThrow("429");
  expect(paths).not.toContain("/v1/improve");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => reply({ detail: "unavailable" }, 503)),
  );
  await expect(apiClient.improve({ ...req, text: "other" }, undefined, "epoch-a")).rejects.toThrow(
    "503",
  );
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

it("reclaims the request journal once a terminal result is confirmed", async () => {
  network(async (key) => reply(operation(key)));
  await apiClient.improve(req, undefined, "epoch-a");
  expect(Object.keys(local).filter((key) => key.startsWith("paid_operation_"))).toHaveLength(0);
});

it("explicit cancellation persists a server fence using the unresolved key", async () => {
  const controller = new AbortController();
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  network(async () => {
    entered();
    return new Promise<Response>((_resolve, reject) =>
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), {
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

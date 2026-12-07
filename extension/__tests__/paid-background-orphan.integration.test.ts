import { afterEach, beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { AUTH_EPOCH_KEY, AUTH_OWNER_KEY, AUTH_SESSION_KEY } from "@shared/portal-session";
import { apiClient } from "@shared/api-client";
import { createPortPair } from "./port-mock";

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
});

function network(paid: (key: string) => Promise<Response>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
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
        return paid(body.idempotency_key);
      }
      throw new Error(`Unexpected route ${path}`);
    }),
  );
}

afterEach(() => vi.unstubAllGlobals());

it("finishes an orphaned lost-ack cancellation while disconnects free all 128 owner slots", async () => {
  network(async () => {
    throw new TypeError("lost acknowledgement after commit");
  });
  await expect(apiClient.improve(req, undefined, "epoch-a")).rejects.toThrow(
    "lost acknowledgement",
  );
  const originalKey = keys[0];
  const cancellations: string[] = [];
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const previous = global.fetch;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (new URL(url).pathname === "/v1/paid-improvements/cancel") {
        const key = JSON.parse(init?.body as string).idempotency_key;
        cancellations.push(key);
        await gate;
        return reply(operation(key, "cancelled"));
      }
      return previous(url, init);
    }),
  );
  vi.stubGlobal("defineBackground", (main: () => void) => main);
  Object.assign(browser, { permissions: { onRemoved: { addListener: vi.fn() } } });
  Object.assign(browser.runtime, { onInstalled: { addListener: vi.fn() } });
  Object.assign(browser.windows, { get: vi.fn(async (id) => ({ id, incognito: false })) });
  const { default: main } = await import("../entrypoints/background/index");
  (main as unknown as () => void)();
  const handle = vi
    .mocked(browser.runtime.onMessage.addListener)
    .mock.calls.at(-1)![0] as unknown as (message: unknown, sender?: unknown) => Promise<unknown>;
  const sender = { url: "popup.html", documentId: "view-a" };
  async function claim(id: string) {
    const { client, server } = createPortPair();
    Object.assign(server, { sender });
    vi.mocked(browser.runtime.onConnect.addListener).mock.calls.at(-1)![0](server);
    client.postMessage({
      client_request_id: id,
      recovery_input: { text: "original", account_epoch: "epoch-a" },
    });
    await Promise.resolve();
    expect(server.postMessage).toHaveBeenCalledWith({ ready: true, client_request_id: id });
    return client;
  }
  const first = await claim("orphan");
  const cancellation = handle(
    {
      type: "CANCEL_IMPROVE",
      source_window_id: 21,
      payload: { client_request_id: "orphan", cancel_paid: true },
    },
    sender,
  );
  await vi.waitFor(() => expect(cancellations).toEqual([originalKey]));
  first.disconnect();
  await Promise.resolve();
  // Repeated popup resets with only the fast, unverified abort never consume
  // the journal and cannot accumulate admission slots.
  for (let index = 0; index < 129; index++) {
    const port = await claim(`reset-${index}`);
    await handle(
      {
        type: "CANCEL_IMPROVE",
        payload: { client_request_id: `reset-${index}`, cancel_paid: true },
      },
      sender,
    );
    port.disconnect();
    await Promise.resolve();
  }
  const replacement = await claim("orphan");
  const live = [replacement];
  for (let index = 0; index < 127; index++) live.push(await claim(`live-${index}`));
  expect(Object.keys(local).filter((key) => key.startsWith("paid_operation_"))).toHaveLength(1);
  finish();
  await cancellation;
  expect(Object.keys(local).filter((key) => key.startsWith("paid_operation_"))).toHaveLength(0);
  expect(keys).toEqual([originalKey]);
  expect(cancellations).toEqual([originalKey]);
  // Completion of the old callback must not remove the same-ID replacement.
  expect(
    await handle(
      {
        type: "CANCEL_IMPROVE",
        source_window_id: 21,
        payload: { client_request_id: "orphan", cancel_paid: true },
      },
      { ...sender, documentId: "other" },
    ),
  ).toEqual({ canceled: false });
  for (const port of live) port.disconnect();
});

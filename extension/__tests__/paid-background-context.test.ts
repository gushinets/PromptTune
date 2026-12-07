import { afterEach, beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { apiClient } from "@shared/api-client";
import { assertAccountEpoch } from "@shared/portal-session";
import { preparePortalView } from "@shared/portal-auth";
import { paidImprovements } from "@shared/paid-improvements";
import { createPortPair } from "./port-mock";
vi.mock("@shared/constants", async (original) => ({
  ...(await original<typeof import("@shared/constants")>()),
  ANALYTICS_ENABLED: false,
}));
vi.mock("@shared/portal-auth", () => ({ preparePortalView: vi.fn() }));
vi.mock("@shared/portal-session", () => ({
  AUTH_EPOCH_KEY: "portal_auth_epoch",
  assertAccountEpoch: vi.fn(async () => undefined),
  withPortalAccountLock: async (run: () => unknown) => run(),
}));
vi.mock("@shared/paid-improvements", () => ({
  USER_CANCELLED_IMPROVEMENT: "User cancelled improvement",
  paidImprovements: {
    history: vi.fn(async () => []),
    reopen: vi.fn(async () => ({ operation_id: "saved" })),
    bindRecoveryCancellation: vi.fn(),
  },
}));
let handle: (message: unknown, sender?: unknown) => Promise<unknown>;
const sender = { url: "popup.html", documentId: "view-a" };
const cancelJournal = vi.fn(async () => undefined);
beforeEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.stubGlobal("defineBackground", (main: () => void) => main);
  Object.assign(browser, { permissions: { onRemoved: { addListener: vi.fn() } } });
  Object.assign(browser.runtime, { onInstalled: { addListener: vi.fn() } });
  Object.assign(browser.windows, { get: vi.fn(async (id) => ({ id, incognito: false })) });
  vi.mocked(paidImprovements.bindRecoveryCancellation).mockResolvedValue(cancelJournal);
  const { default: main } = await import("../entrypoints/background/index");
  (main as unknown as () => void)();
  handle = vi
    .mocked(browser.runtime.onMessage.addListener)
    .mock.calls.at(-1)![0] as unknown as typeof handle;
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it.each(["PAID_HISTORY", "PAID_REOPEN"])(
  "blocks %s before touching paid operations in private or unknown contexts",
  async (type) => {
    for (const context of [{ tab: { incognito: true } }, {}, { url: "popup.html" }])
      await handle({ type, account_epoch: "epoch-a", operation_id: "saved" }, context);
    expect(paidImprovements.history).not.toHaveBeenCalled();
    expect(paidImprovements.reopen).not.toHaveBeenCalled();
    expect(preparePortalView).not.toHaveBeenCalled();
  },
);
it.each(["PAID_HISTORY", "PAID_REOPEN"])(
  "allows %s from a resolved normal toolbar window",
  async (type) => {
    expect(
      await handle(
        { type, account_epoch: "epoch-a", operation_id: "saved", source_window_id: 21 },
        { url: "popup.html" },
      ),
    ).toMatchObject({ account_epoch: "epoch-a" });
    expect(
      type === "PAID_HISTORY" ? paidImprovements.history : paidImprovements.reopen,
    ).toHaveBeenCalledOnce();
  },
);
async function owner(id: string, accepted = true, capture = true) {
  const { client, server } = createPortPair();
  Object.assign(server, { sender });
  vi.mocked(browser.runtime.onConnect.addListener).mock.calls.at(-1)![0](server);
  client.postMessage({
    client_request_id: id,
    ...(capture ? { recovery_input: { text: " original ", account_epoch: "epoch-a" } } : {}),
  });
  await Promise.resolve();
  if (accepted)
    expect(server.postMessage).toHaveBeenCalledWith({ ready: true, client_request_id: id });
  else expect(server.postMessage).not.toHaveBeenCalled();
  return client;
}
const improve = (id: string) => ({
  type: "IMPROVE_REQUEST",
  source_window_id: 21,
  payload: {
    text: " original ",
    account_epoch: "epoch-a",
    client_request_id: id,
    owner_required: true,
  },
});
const cancel = (id: string) => ({
  type: "CANCEL_IMPROVE",
  payload: { client_request_id: id, cancel_paid: true },
});
it("binds and invokes journal cancellation when explicit Cancel precedes delayed toolbar submission and disconnect", async () => {
  const model = vi.spyOn(apiClient, "improve");
  const config = vi.spyOn(apiClient, "promptInputLimit");
  const port = await owner("early");
  await handle(cancel("early"), sender);
  port.disconnect();
  await Promise.resolve();
  const result = await handle(improve("early"), sender);
  expect(paidImprovements.bindRecoveryCancellation).toHaveBeenCalledWith(
    expect.objectContaining({ text: "original", account_epoch: "epoch-a" }),
    "epoch-a",
  );
  expect(cancelJournal).toHaveBeenCalledOnce();
  expect(model).not.toHaveBeenCalled();
  expect(config).not.toHaveBeenCalled();
  expect(result).toMatchObject({ type: "IMPROVE_ERROR", error: { kind: "aborted" } });
  // Consuming the delayed cancellation must release ownership capacity.
  const next = await owner("early");
  next.disconnect();
  await Promise.resolve();
  expect(cancelJournal).toHaveBeenCalledOnce();
});
it("does not invoke captured journal cancellation after an ordinary owner disconnect", async () => {
  const port = await owner("closed");
  port.disconnect();
  await Promise.resolve();
  await expect(handle(improve("closed"), sender)).rejects.toThrow("owner unavailable");
  expect(cancelJournal).not.toHaveBeenCalled();
});
it("does not retain an explicit cancellation from another document", async () => {
  const port = await owner("spoofed");
  await handle(cancel("spoofed"), { ...sender, documentId: "other" });
  port.disconnect();
  await Promise.resolve();
  await expect(handle(improve("spoofed"), sender)).rejects.toThrow("owner unavailable");
  expect(cancelJournal).not.toHaveBeenCalled();
});
it("retains an explicit cancellation across arbitrarily delayed window resolution", async () => {
  vi.useFakeTimers();
  const port = await owner("expired");
  await handle(cancel("expired"), sender);
  port.disconnect();
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await handle(improve("expired"), sender)).toMatchObject({
    type: "IMPROVE_ERROR",
    error: { kind: "aborted" },
  });
  expect(cancelJournal).toHaveBeenCalledOnce();
});

it("does not consume another document's retained cancellation", async () => {
  const port = await owner("custody");
  await handle(cancel("custody"), sender);
  port.disconnect();
  await Promise.resolve();
  await expect(handle(improve("custody"), { ...sender, documentId: "other" })).rejects.toThrow(
    "owner unavailable",
  );
  expect(cancelJournal).not.toHaveBeenCalled();
  expect(await handle(improve("custody"), sender)).toMatchObject({
    type: "IMPROVE_ERROR",
    error: { kind: "aborted" },
  });
  expect(cancelJournal).toHaveBeenCalledOnce();
});

it("does not execute a retained cancellation under a stale account epoch", async () => {
  const port = await owner("stale");
  await handle(cancel("stale"), sender);
  port.disconnect();
  await Promise.resolve();
  vi.mocked(assertAccountEpoch).mockRejectedValueOnce(
    new DOMException("Account changed", "AbortError"),
  );
  expect(await handle(improve("stale"), sender)).toMatchObject({
    type: "IMPROVE_ERROR",
    error: { kind: "aborted" },
  });
  expect(cancelJournal).not.toHaveBeenCalled();
});

it("bounds retained owner entries without evicting an authorized cancellation", async () => {
  const first = await owner("retained");
  await handle(cancel("retained"), sender);
  first.disconnect();
  await Promise.resolve();
  const live = [];
  for (let index = 0; index < 127; index++) live.push(await owner(`live-${index}`));
  const excess = await owner("over-capacity", false);
  await expect(handle(improve("over-capacity"), sender)).rejects.toThrow("owner unavailable");
  expect(await handle(improve("retained"), sender)).toMatchObject({
    type: "IMPROVE_ERROR",
    error: { kind: "aborted" },
  });
  expect(cancelJournal).toHaveBeenCalledOnce();
  const replacement = await owner("replacement");
  replacement.disconnect();
  excess.disconnect();
  for (const port of live) port.disconnect();
});

it("does not remember cancellation for an unregistered request ID", async () => {
  await handle(cancel("unregistered"), sender);
  const port = await owner("unregistered");
  port.disconnect();
  await Promise.resolve();
  await expect(handle(improve("unregistered"), sender)).rejects.toThrow("owner unavailable");
  expect(cancelJournal).not.toHaveBeenCalled();
});

it("does not let a completed owner's late disconnect affect a reused request ID", async () => {
  const first = await owner("reused");
  await handle(cancel("reused"), sender);
  await handle(improve("reused"), sender);
  const second = await owner("reused");
  first.disconnect();
  await Promise.resolve();
  await handle(cancel("reused"), sender);
  expect(await handle(improve("reused"), sender)).toMatchObject({
    type: "IMPROVE_ERROR",
    error: { kind: "aborted" },
  });
  expect(cancelJournal).toHaveBeenCalledTimes(2);
  second.disconnect();
});

it.each(["PAID_HISTORY", "PAID_REOPEN"])(
  "blocks %s from a resolved private toolbar window",
  async (type) => {
    vi.mocked(browser.windows.get).mockResolvedValue({ id: 21, incognito: true } as never);
    await handle(
      { type, account_epoch: "epoch-a", operation_id: "saved", source_window_id: 21 },
      { url: "popup.html" },
    );
    expect(paidImprovements.history).not.toHaveBeenCalled();
    expect(paidImprovements.reopen).not.toHaveBeenCalled();
    expect(preparePortalView).not.toHaveBeenCalled();
  },
);

it.each(["text", "audience_mode", "goal", "account_epoch"])(
  "does not consume the captured owner when submission changes %s",
  async (field) => {
    const port = await owner("input-custody");
    await handle(cancel("input-custody"), sender);
    const request = improve("input-custody");
    Object.assign(request.payload, {
      [field]: field === "audience_mode" ? "content" : field === "goal" ? "chatgpt" : "different",
    });
    await expect(handle(request, sender)).rejects.toThrow("owner unavailable");
    expect(cancelJournal).not.toHaveBeenCalled();
    expect(await handle(improve("input-custody"), sender)).toMatchObject({
      type: "IMPROVE_ERROR",
      error: { kind: "aborted" },
    });
    expect(cancelJournal).toHaveBeenCalledOnce();
    port.disconnect();
  },
);

it("does not bind a late legacy Cancel to a newer journal when the claim had no input", async () => {
  const port = await owner("legacy-cancel", true, false);
  await handle(cancel("legacy-cancel"), sender);
  expect(await handle(improve("legacy-cancel"), sender)).toMatchObject({
    type: "IMPROVE_ERROR",
    error: { kind: "aborted" },
  });
  expect(paidImprovements.bindRecoveryCancellation).not.toHaveBeenCalled();
  expect(cancelJournal).not.toHaveBeenCalled();
  port.disconnect();
});

it("does not invoke a captured cancellation in a private hosting window", async () => {
  const port = await owner("private-cancel");
  await handle(cancel("private-cancel"), sender);
  vi.mocked(browser.windows.get).mockResolvedValue({ id: 21, incognito: true } as never);
  expect(await handle(improve("private-cancel"), sender)).toMatchObject({
    type: "IMPROVE_ERROR",
    error: { kind: "aborted" },
  });
  expect(cancelJournal).not.toHaveBeenCalled();
  port.disconnect();
});

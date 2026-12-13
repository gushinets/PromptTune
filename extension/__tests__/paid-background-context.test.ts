import { afterEach, beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { apiClient } from "@shared/api-client";
import { ApiError, markVerifiedPaidAbsence } from "@shared/api-error";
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
const cancelJournal = vi.fn(async (): Promise<void> => undefined);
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
it.each([
  { window: undefined, installationOnly: false, paid: false, verified: false },
  { window: 21, installationOnly: false, paid: false, verified: true },
  { window: 21, installationOnly: true, paid: false, verified: false },
  { window: 21, installationOnly: false, paid: true, verified: false },
])("preserves the API capability observation after a context-gated lookup: %j", async (context) => {
  const limits = vi.spyOn(apiClient, "limits").mockResolvedValue({
    quota_source: context.paid ? "paid" : "installation",
    ...(context.verified ? { paid_access_status: "absent", paid_capability_absent: true } : {}),
    per_day_remaining: 4,
    per_day_total: 5,
    per_minute_remaining: 4,
    per_minute_total: 5,
  });
  const response = await handle(
    {
      type: "GET_LIMITS",
      source_window_id: context.window,
      installation_only: context.installationOnly,
    },
    sender,
  );
  expect(limits).toHaveBeenCalledWith(expect.any(String), {
    allowPaid: context.window !== undefined && !context.installationOnly,
    ...(context.window !== undefined && !context.installationOnly
      ? { beforeInstallation: expect.any(Function) }
      : {}),
  });
  expect(response).toEqual({
    type: "LIMITS_RESULT",
    payload: {
      rate_limit: {
        ...(await limits.mock.results[0]!.value),
        paid_context_ineligible: context.window === undefined && !context.installationOnly,
      },
    },
  });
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

it.each(["private", "unresolved", "eligible"])(
  "requires paid context for an exact retry in a %s window",
  async (context) => {
    const improve = vi.spyOn(apiClient, "improve").mockResolvedValue({
      request_id: "original-delivery",
      improved_text: "Saved",
    });
    const response = await handle(
      {
        type: "IMPROVE_REQUEST",
        ...(context === "eligible" ? { source_window_id: 21 } : {}),
        payload: {
          text: "Original",
          account_epoch: "epoch-a",
          paid_recovery_key: "original-key",
        },
      },
      context === "private" ? { tab: { incognito: true } } : sender,
    );
    if (context === "eligible") {
      expect(response).toMatchObject({ type: "IMPROVE_RESULT" });
      expect(improve).toHaveBeenCalledWith(
        expect.objectContaining({ text: "Original" }),
        expect.anything(),
        "epoch-a",
        expect.objectContaining({ allowPaid: true, paidRecoveryKey: "original-key" }),
      );
    } else {
      expect(response).toMatchObject({
        type: "IMPROVE_ERROR",
        error: { code: "paid_recovery_window_unavailable" },
      });
      expect(improve).not.toHaveBeenCalled();
      expect(paidImprovements.bindRecoveryCancellation).not.toHaveBeenCalled();
    }
  },
);

it.each(["private", "unresolved", "eligible", "aborted", "changed account"] as const)(
  "reports window eligibility on failed Improve in %s",
  async (context) => {
    vi.spyOn(apiClient, "improve").mockImplementation(async () => {
      if (context === "aborted") throw new DOMException("Cancelled", "AbortError");
      if (context === "changed account")
        vi.mocked(assertAccountEpoch).mockRejectedValueOnce(new Error("Account changed"));
      throw new ApiError(503, "Unavailable");
    });
    const response = await handle(
      {
        type: "IMPROVE_REQUEST",
        ...(context === "unresolved" ? {} : { source_window_id: 21 }),
        payload: { text: "Original", account_epoch: "epoch-a" },
      },
      context === "private" ? { tab: { incognito: true } } : sender,
    );
    if (context === "aborted" || context === "changed account") {
      expect(response).toMatchObject({ type: "IMPROVE_ERROR", error: { kind: "aborted" } });
      expect(response).not.toHaveProperty("paid_context_ineligible");
    } else {
      expect(response).toMatchObject({
        type: "IMPROVE_ERROR",
        paid_context_ineligible: context !== "eligible",
        error: { kind: "api", status: 503 },
      });
    }
  },
);

it("keeps window evidence when a successful installation Improve omits quota", async () => {
  vi.spyOn(apiClient, "improve").mockResolvedValue({
    request_id: "improved",
    improved_text: "Result",
  });
  await expect(
    handle(
      { type: "IMPROVE_REQUEST", payload: { text: "Original", account_epoch: "epoch-a" } },
      { tab: { incognito: true } },
    ),
  ).resolves.toMatchObject({
    type: "IMPROVE_RESULT",
    paid_context_ineligible: true,
    payload: { improved_text: "Result" },
  });
});

it("reports missing exact recovery even if a new request would exceed the input limit", async () => {
  const validate = vi.spyOn(apiClient, "validateImproveInput").mockImplementation(() => {
    throw new ApiError(422, "Input length limit changed");
  });
  const execute = vi
    .spyOn(apiClient, "improve")
    .mockRejectedValue(
      new ApiError(409, "Original operation unavailable", undefined, "paid_recovery_missing"),
    );
  const response = await handle(
    {
      type: "IMPROVE_REQUEST",
      source_window_id: 21,
      payload: { text: "Original", account_epoch: "epoch-a", paid_recovery_key: "original-key" },
    },
    sender,
  );

  expect(response).toMatchObject({
    type: "IMPROVE_ERROR",
    error: { code: "paid_recovery_missing" },
  });
  expect(validate).not.toHaveBeenCalled();
  expect(execute).toHaveBeenCalledOnce();
});

it("does not run an installation improvement for a paid preflight retry without a resolved window", async () => {
  const execute = vi
    .spyOn(apiClient, "improve")
    .mockResolvedValue({ request_id: "id", improved_text: "Unexpected result" });
  const message = {
    type: "IMPROVE_REQUEST",
    source_window_id: 21,
    payload: { text: "Original", account_epoch: "epoch-a", paid_context_required: true },
  };
  vi.mocked(browser.windows.get).mockRejectedValueOnce(new Error("Window temporarily unavailable"));
  await expect(handle(message, sender)).resolves.toMatchObject({
    type: "IMPROVE_ERROR",
    error: { code: "paid_recovery_window_unavailable" },
  });
  expect(execute).not.toHaveBeenCalled();
  expect(paidImprovements.bindRecoveryCancellation).not.toHaveBeenCalled();
  await expect(handle(message, sender)).resolves.toMatchObject({ type: "IMPROVE_RESULT" });
  expect(execute).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ text: "Original" }),
    expect.anything(),
    "epoch-a",
    expect.objectContaining({ allowPaid: true, requirePaidContext: true }),
  );
});

it.each([false, true])(
  "returns partial package authority only while the GET_LIMITS account still matches (changed=%s)",
  async (changed) => {
    const limits = vi.spyOn(apiClient, "limits").mockImplementation(async () => {
      if (changed)
        vi.mocked(assertAccountEpoch).mockRejectedValueOnce(new Error("Account changed"));
      throw markVerifiedPaidAbsence(new ApiError(429, "Installation limits unavailable"));
    });
    const result = await handle(
      { type: "GET_LIMITS", account_epoch: "epoch-a", source_window_id: 21 },
      sender,
    );
    expect(limits).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.objectContaining({ allowPaid: true, accountEpoch: "epoch-a" }),
    );
    expect(assertAccountEpoch).toHaveBeenCalledTimes(2);
    if (changed)
      expect(result).toMatchObject({
        type: "LIMITS_ERROR",
        error: { kind: "error", message: "Account changed" },
      });
    else
      expect(result).toMatchObject({
        type: "LIMITS_ERROR",
        error: { kind: "api", status: 429, verified_paid_absence: true },
      });
  },
);

it.each([false, true])(
  "ships window context on a failed full read, without inventing scope for installation-only=%s",
  async (installationOnly) => {
    vi.spyOn(apiClient, "limits").mockRejectedValue(
      new ApiError(429, "Installation limits unavailable"),
    );
    const result = await handle(
      { type: "GET_LIMITS", account_epoch: "epoch-a", installation_only: installationOnly },
      { tab: { incognito: true } },
    );
    expect(result).toMatchObject({
      type: "LIMITS_ERROR",
      error: { kind: "api", status: 429 },
    });
    if (installationOnly) expect(result).not.toHaveProperty("paid_context_ineligible");
    else expect(result).toHaveProperty("paid_context_ineligible", true);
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
  source_window_id: 21,
  payload: { client_request_id: id, cancel_paid: true },
});
it("binds paid recovery execution and cancellation to the same owner claim", async () => {
  const { client, server } = createPortPair();
  Object.assign(server, { sender });
  vi.mocked(browser.runtime.onConnect.addListener).mock.calls.at(-1)![0](server);
  client.postMessage({
    client_request_id: "pinned",
    recovery_input: {
      text: "original",
      account_epoch: "epoch-a",
      paid_recovery_key: "operation-a",
    },
  });
  await Promise.resolve();
  expect(paidImprovements.bindRecoveryCancellation).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ text: "original" }),
    "epoch-a",
    "operation-a",
  );
  const intended = improve("pinned");
  await expect(
    handle(
      {
        ...intended,
        payload: { ...intended.payload, paid_recovery_key: "operation-b" },
      },
      sender,
    ),
  ).rejects.toThrow("owner unavailable");
  await handle(cancel("pinned"), sender);
  expect(cancelJournal).toHaveBeenCalledOnce();
  client.disconnect();
});
it("executes explicit cancellation without a delayed submission and immediately frees the owner", async () => {
  const model = vi.spyOn(apiClient, "improve");
  const config = vi.spyOn(apiClient, "promptInputLimit");
  const port = await owner("early");
  await handle(cancel("early"), sender);
  expect(cancelJournal).toHaveBeenCalledOnce();
  await expect(handle(improve("early"), sender)).rejects.toThrow("owner unavailable");
  const next = await owner("early");
  port.disconnect();
  await handle(cancel("early"), sender);
  expect(cancelJournal).toHaveBeenCalledTimes(2);
  expect(model).not.toHaveBeenCalled();
  expect(config).not.toHaveBeenCalled();
  next.disconnect();
});
it("does not invoke captured journal cancellation after an ordinary owner disconnect", async () => {
  const port = await owner("closed");
  port.disconnect();
  await Promise.resolve();
  await expect(handle(improve("closed"), sender)).rejects.toThrow("owner unavailable");
  expect(cancelJournal).not.toHaveBeenCalled();
});
it("does not release or execute another document's owner", async () => {
  const port = await owner("custody");
  expect(await handle(cancel("custody"), { ...sender, documentId: "other" })).toEqual({
    canceled: false,
  });
  await owner("custody", false);
  expect(cancelJournal).not.toHaveBeenCalled();
  await handle(cancel("custody"), sender);
  expect(cancelJournal).toHaveBeenCalledOnce();
  port.disconnect();
});
it("does not execute a captured cancellation under a stale account epoch", async () => {
  const port = await owner("stale");
  vi.mocked(assertAccountEpoch).mockRejectedValueOnce(
    new DOMException("Account changed", "AbortError"),
  );
  await handle(cancel("stale"), sender);
  expect(cancelJournal).not.toHaveBeenCalled();
  port.disconnect();
});
it("frees disconnected owners while a background cancellation is still pending", async () => {
  let finish!: () => void;
  cancelJournal.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const first = await owner("pending");
  const cancellation = handle(cancel("pending"), sender);
  await vi.waitFor(() => expect(cancelJournal).toHaveBeenCalledOnce());
  first.disconnect();
  await Promise.resolve();
  const live = [];
  for (let index = 0; index < 128; index++) live.push(await owner(`live-${index}`));
  await owner("over-capacity", false);
  await expect(handle(improve("pending"), sender)).rejects.toThrow("owner unavailable");
  finish();
  await cancellation;
  for (const port of live) port.disconnect();
});
it("does not remember cancellation for an unregistered request ID", async () => {
  await handle(cancel("unregistered"), sender);
  const port = await owner("unregistered");
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    installation_id: "i",
    registered_installation_id: "i",
    install_at: "2026-01-01T00:00:00Z",
  });
  vi.spyOn(apiClient, "promptInputLimit").mockResolvedValue({ max_chars: 30000, fallback: false });
  const submit = vi
    .spyOn(apiClient, "improve")
    .mockResolvedValue({ request_id: "new-live-owner", improved_text: "accepted" });
  vi.spyOn(apiClient, "registerInstallation").mockResolvedValue({ registered: true });
  Object.assign(browser.runtime, {
    getPlatformInfo: vi.fn().mockResolvedValue({ os: "mac", arch: "arm" }),
  });
  expect(await handle(improve("unregistered"), sender)).toMatchObject({
    type: "IMPROVE_RESULT",
    payload: { request_id: "new-live-owner", improved_text: "accepted" },
  });
  expect(submit).toHaveBeenCalledOnce();
  expect(cancelJournal).not.toHaveBeenCalled();
  port.disconnect();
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
    const request = improve("input-custody");
    Object.assign(request.payload, {
      [field]: field === "audience_mode" ? "content" : field === "goal" ? "chatgpt" : "different",
    });
    await expect(handle(request, sender)).rejects.toThrow("owner unavailable");
    expect(cancelJournal).not.toHaveBeenCalled();
    await handle(cancel("input-custody"), sender);
    expect(cancelJournal).toHaveBeenCalledOnce();
    port.disconnect();
  },
);

it("does not bind a late legacy Cancel to a newer journal when the claim had no input", async () => {
  const port = await owner("legacy-cancel", true, false);
  await handle(cancel("legacy-cancel"), sender);
  await expect(handle(improve("legacy-cancel"), sender)).rejects.toThrow("owner unavailable");
  expect(paidImprovements.bindRecoveryCancellation).not.toHaveBeenCalled();
  expect(cancelJournal).not.toHaveBeenCalled();
  port.disconnect();
});

it("does not invoke a captured cancellation in a private hosting window", async () => {
  const port = await owner("private-cancel");
  vi.mocked(browser.windows.get).mockResolvedValue({ id: 21, incognito: true } as never);
  await handle(cancel("private-cancel"), sender);
  port.disconnect();
  await Promise.resolve();
  await expect(handle(improve("private-cancel"), sender)).rejects.toThrow("owner unavailable");
  expect(cancelJournal).not.toHaveBeenCalled();
  port.disconnect();
});

it("preserves the live owner after a fast unverified abort for the verified cancellation", async () => {
  const port = await owner("verify-later");
  await handle(
    { type: "CANCEL_IMPROVE", payload: { client_request_id: "verify-later", cancel_paid: true } },
    sender,
  );
  expect(cancelJournal).not.toHaveBeenCalled();
  await handle(cancel("verify-later"), sender);
  expect(cancelJournal).toHaveBeenCalledOnce();
  const replacement = await owner("verify-later");
  port.disconnect();
  replacement.disconnect();
});

it("retains captured recovery after an unresolved-window request exits until verified Cancel consumes it", async () => {
  const port = await owner("unresolved-recovery");
  vi.mocked(browser.windows.get).mockResolvedValueOnce(undefined as never);
  let entered!: () => void;
  const configuring = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.spyOn(apiClient, "promptInputLimit").mockImplementation(async () => {
    entered();
    await gate;
    return { max_chars: 30000, fallback: false };
  });
  const work = handle(improve("unresolved-recovery"), sender);
  await configuring;
  await handle(
    {
      type: "CANCEL_IMPROVE",
      payload: { client_request_id: "unresolved-recovery", cancel_paid: true },
    },
    sender,
  );
  expect(cancelJournal).not.toHaveBeenCalled();
  release();
  expect(await work).toMatchObject({ type: "IMPROVE_ERROR", error: { kind: "aborted" } });
  await handle(cancel("unresolved-recovery"), sender);
  expect(cancelJournal).toHaveBeenCalledOnce();
  const replacement = await owner("unresolved-recovery");
  port.disconnect();
  replacement.disconnect();
});

it("retains disabled paid lookup without claiming package absence", async () => {
  vi.spyOn(apiClient, "limits").mockResolvedValue({
    quota_source: "installation",
    paid_access_status: "disabled",
    paid_capability_absent: false,
    per_day_remaining: 4,
    per_day_total: 5,
    per_minute_remaining: 4,
    per_minute_total: 5,
  });
  expect(await handle({ type: "GET_LIMITS", source_window_id: 21 }, sender)).toMatchObject({
    type: "LIMITS_RESULT",
    payload: { rate_limit: { paid_access_status: "disabled", paid_capability_absent: false } },
  });
});

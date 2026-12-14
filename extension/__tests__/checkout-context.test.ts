import { afterEach, beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { apiClient } from "@shared/api-client";
import { AUTH_EPOCH_KEY } from "@shared/portal-session";

vi.mock("@shared/constants", async (original) => ({
  ...(await original<typeof import("@shared/constants")>()),
  ANALYTICS_ENABLED: false,
}));

let handle: (message: unknown, sender: unknown) => Promise<unknown>;
const purchaseUrl = "https://portal.test/ru/products/prompt_optimizer";
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal("defineBackground", (main: () => void) => main);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ enabled: true, purchase_url: purchaseUrl }))),
  );
  vi.mocked(browser.storage.session.get).mockResolvedValue({});
  vi.mocked(browser.storage.local.get).mockResolvedValue({ installation_id: "installation" });
  Object.assign(browser, { permissions: { onRemoved: { addListener: vi.fn() } } });
  Object.assign(browser.runtime, { onInstalled: { addListener: vi.fn() } });
  const { default: main } = await import("../entrypoints/background/index");
  (main as unknown as () => void)();
  handle = vi
    .mocked(browser.runtime.onMessage.addListener)
    .mock.calls.at(-1)![0] as unknown as typeof handle;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([false, true])(
  "offers checkout only when the ordinary toolbar popup can execute paid work (incognito=%s)",
  async (incognito) => {
    Object.assign(browser.windows, { get: vi.fn(async (id) => ({ id, incognito })) });
    const sender = { url: browser.runtime.getURL("popup.html") };
    for (let validation = 0; validation < 2; validation++) {
      const status = await handle({ type: "AUTH_STATUS", source_window_id: 21 }, sender);
      expect(status).toMatchObject({
        enabled: true,
        signedIn: false,
        paid_context_ineligible: incognito,
      });
      if (incognito) {
        expect(status).not.toHaveProperty("purchaseUrl");
        expect(status).not.toHaveProperty("purchaseContextUnavailable");
      } else expect(status).toHaveProperty("purchaseUrl", purchaseUrl);
    }
    const limits = vi.spyOn(apiClient, "limits").mockResolvedValue({
      quota_source: "installation",
      per_day_remaining: 5,
      per_day_total: 50,
      per_minute_remaining: 5,
      per_minute_total: 10,
    });
    const result = await handle({ type: "GET_LIMITS", source_window_id: 21 }, sender);
    expect(result).toMatchObject({
      payload: { rate_limit: { paid_context_ineligible: incognito } },
    });
    const installationOnly = await handle(
      { type: "GET_LIMITS", source_window_id: 21, installation_only: true },
      sender,
    );
    expect(installationOnly).toMatchObject({
      payload: { rate_limit: { paid_context_ineligible: false } },
    });
    expect(limits).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ allowPaid: !incognito }),
    );
  },
);

it.each(["popup", "sidepanel"])(
  "distinguishes unresolved %s checkout from a private window",
  async (page) => {
    const sender = { url: browser.runtime.getURL(`${page}.html`) };
    const status = await handle({ type: "AUTH_STATUS" }, sender);
    expect(status).not.toHaveProperty("purchaseUrl");
    expect(status).toHaveProperty("purchaseContextUnavailable", true);
    expect(status).toHaveProperty("paid_context_ineligible", true);

    Object.assign(browser.windows, {
      get: vi.fn().mockRejectedValueOnce(new Error("Window closed")),
    });
    expect(await handle({ type: "AUTH_STATUS", source_window_id: 21 }, sender)).toMatchObject({
      purchaseContextUnavailable: true,
    });
  },
);

it("does not ask for a window retry when checkout is not configured", async () => {
  vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ enabled: true })));
  const status = await handle(
    { type: "AUTH_STATUS" },
    { url: browser.runtime.getURL("popup.html") },
  );
  expect(status).not.toHaveProperty("purchaseUrl");
  expect(status).not.toHaveProperty("purchaseContextUnavailable");
  expect(status).toHaveProperty("paid_context_ineligible", true);
});

it("does not return checkout status to an editor whose account changed during validation", async () => {
  let epoch = "old-account";
  vi.mocked(browser.storage.local.get).mockImplementation(async () => ({
    [AUTH_EPOCH_KEY]: epoch,
  }));
  Object.assign(browser.windows, { get: vi.fn(async (id) => ({ id, incognito: false })) });
  vi.mocked(fetch).mockImplementationOnce(async () => {
    epoch = "new-account";
    return new Response(JSON.stringify({ enabled: true, purchase_url: purchaseUrl }));
  });
  const sender = { url: browser.runtime.getURL("sidepanel.html") };
  const request = { type: "AUTH_STATUS", source_window_id: 21, account_epoch: "old-account" };
  expect(await handle(request, sender)).toEqual({ ok: false });
  expect(await handle({ ...request, account_epoch: "new-account" }, sender)).toMatchObject({
    purchaseUrl,
  });
});

it("does not return limits to an editor whose account changed during the lookup", async () => {
  let epoch = "old-account";
  vi.mocked(browser.storage.local.get).mockImplementation(async () => ({
    [AUTH_EPOCH_KEY]: epoch,
  }));
  Object.assign(browser.windows, { get: vi.fn(async (id) => ({ id, incognito: false })) });
  vi.spyOn(apiClient, "limits").mockImplementation(async () => {
    epoch = "new-account";
    return {
      quota_source: "paid",
      per_day_remaining: 5,
      per_day_total: 50,
      per_minute_remaining: 5,
      per_minute_total: 10,
    };
  });
  const sender = { url: browser.runtime.getURL("sidepanel.html") };
  const request = { type: "GET_LIMITS", source_window_id: 21, account_epoch: "old-account" };
  expect(await handle(request, sender)).toMatchObject({ type: "LIMITS_ERROR" });
  expect(await handle({ ...request, account_epoch: "new-account" }, sender)).toMatchObject({
    type: "LIMITS_RESULT",
    payload: { rate_limit: { quota_source: "paid" } },
  });
});

it("explains fail-closed package lookup in an unresolved toolbar context", async () => {
  vi.spyOn(apiClient, "limits").mockResolvedValue({
    quota_source: "installation",
    per_day_remaining: 5,
    per_day_total: 50,
    per_minute_remaining: 5,
    per_minute_total: 10,
  });
  expect(
    await handle({ type: "GET_LIMITS" }, { url: browser.runtime.getURL("popup.html") }),
  ).toMatchObject({
    payload: { rate_limit: { paid_context_ineligible: true } },
  });
});

it.each([false, true])(
  "keeps signed-in session status independent of toolbar privacy (incognito=%s)",
  async (incognito) => {
    Object.assign(browser.windows, { get: vi.fn(async (id) => ({ id, incognito })) });
    vi.mocked(browser.storage.session.get).mockResolvedValue({
      portal_auth_session: {
        session_token: "session-token",
        expires_at: Date.now() / 1000 + 3600,
        identity: { user_id: "buyer", tenant_id: "tenant", region: "ru", consumer_id: "consumer" },
      },
    });
    const status = await handle(
      { type: "AUTH_STATUS", source_window_id: 21 },
      { url: browser.runtime.getURL("popup.html") },
    );
    expect(status).toMatchObject({
      enabled: true,
      signedIn: true,
      sessionUnavailable: false,
      userId: "buyer",
    });
    if (incognito) expect(status).not.toHaveProperty("purchaseUrl");
    else expect(status).toHaveProperty("purchaseUrl", purchaseUrl);
    vi.spyOn(apiClient, "limits").mockResolvedValue({
      quota_source: "installation",
      ...(!incognito ? { paid_access_status: "absent", paid_capability_absent: true } : {}),
      per_day_remaining: 5,
      per_day_total: 50,
      per_minute_remaining: 5,
      per_minute_total: 10,
    });
    expect(
      await handle(
        { type: "GET_LIMITS", source_window_id: 21 },
        { url: browser.runtime.getURL("popup.html") },
      ),
    ).toMatchObject({
      payload: {
        rate_limit: {
          paid_context_ineligible: incognito,
          ...(!incognito ? { paid_capability_absent: true } : {}),
        },
      },
    });
  },
);

it.each([false, true])(
  "carries context eligibility through successful installation improvements (incognito=%s)",
  async (incognito) => {
    Object.assign(browser.windows, { get: vi.fn(async (id) => ({ id, incognito })) });
    vi.spyOn(apiClient, "promptInputLimit").mockResolvedValue({
      max_chars: 30000,
      fallback: false,
    });
    vi.spyOn(apiClient, "improve").mockResolvedValue({
      request_id: "result",
      improved_text: "improved",
      rate_limit: {
        quota_source: "installation",
        per_day_remaining: 4,
        per_day_total: 50,
        per_minute_remaining: 4,
        per_minute_total: 10,
      },
    });
    expect(
      await handle(
        {
          type: "IMPROVE_REQUEST",
          source_window_id: 21,
          payload: { text: "original", account_epoch: "" },
        },
        { url: browser.runtime.getURL("popup.html") },
      ),
    ).toMatchObject({
      type: "IMPROVE_RESULT",
      payload: { rate_limit: { paid_context_ineligible: incognito } },
    });
  },
);

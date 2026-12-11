import { afterEach, beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { apiClient } from "@shared/api-client";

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
      expect(status).toMatchObject({ enabled: true, signedIn: false });
      if (incognito) expect(status).not.toHaveProperty("purchaseUrl");
      else expect(status).toHaveProperty("purchaseUrl", purchaseUrl);
    }
    const limits = vi.spyOn(apiClient, "limits").mockResolvedValue({
      quota_source: "installation",
      per_day_remaining: 5,
      per_day_total: 50,
      per_minute_remaining: 5,
      per_minute_total: 10,
    });
    await handle({ type: "GET_LIMITS", source_window_id: 21 }, sender);
    expect(limits).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ allowPaid: !incognito }),
    );
  },
);

it("does not offer checkout from an unresolved toolbar context", async () => {
  expect(
    await handle({ type: "AUTH_STATUS" }, { url: browser.runtime.getURL("popup.html") }),
  ).not.toHaveProperty("purchaseUrl");
});

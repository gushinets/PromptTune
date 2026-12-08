import { afterEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { apiClient, ApiError } from "@shared/api-client";
import { paidImprovements } from "@shared/paid-improvements";

vi.mock("@shared/constants", async (original) => ({
  ...(await original<typeof import("@shared/constants")>()),
  ANALYTICS_ENABLED: true,
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each([false, true])(
  "returns registration refusal before analytics settles (upload fails=%s)",
  async (fails) => {
    vi.stubEnv("FIREFOX", "true");
    vi.stubGlobal("defineBackground", (main: () => void) => main);
    let consent = false;
    Object.assign(browser, {
      permissions: {
        onRemoved: { addListener: vi.fn() },
        contains: vi.fn(async () => consent),
      },
    });
    Object.assign(browser.runtime, {
      onInstalled: { addListener: vi.fn() },
      getBrowserInfo: vi.fn(async () => ({ name: "Firefox" })),
      getPlatformInfo: vi.fn(async () => ({ os: "mac", arch: "arm" })),
    });
    Object.assign(browser.windows, {
      get: vi.fn(async () => ({ id: 21, incognito: false })),
    });
    const local: Record<string, unknown> = {
      installation_id: "fresh-device",
      install_at: "2026-12-08T00:00:00.000Z",
    };
    vi.mocked(browser.storage.local.get).mockImplementation(async () => ({ ...local }));
    vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
      Object.assign(local, values);
    });
    vi.spyOn(apiClient, "promptInputLimit").mockResolvedValue({
      max_chars: 30000,
      fallback: false,
    });
    vi.spyOn(paidImprovements, "improve").mockResolvedValue(null);
    vi.spyOn(apiClient, "registerInstallation").mockImplementation(async () => {
      // Enable collection after the submission, so this upload contains the refusal.
      consent = true;
      throw new ApiError(429, "IP registration limit");
    });
    let finish!: () => void;
    const upload = new Promise<{ accepted: number; deduplicated: number; rejected: [] }>(
      (resolve, reject) => {
        finish = () =>
          fails
            ? reject(new Error("events offline"))
            : resolve({ accepted: 1, deduplicated: 0, rejected: [] });
      },
    );
    const events = vi.spyOn(apiClient, "events").mockReturnValue(upload);
    void upload.catch(() => undefined);
    const { default: main } = await import("../entrypoints/background/index");
    (main as unknown as () => void)();
    const handle = vi.mocked(browser.runtime.onMessage.addListener).mock.calls.at(-1)![0];
    let settled = false;
    const work = Promise.resolve(
      handle(
        {
          type: "IMPROVE_REQUEST",
          source_window_id: 21,
          payload: { text: "original", account_epoch: "" },
        },
        { url: "popup.html" },
        vi.fn(),
      ),
    ).then((response) => {
      settled = true;
      return response;
    });
    try {
      await vi.waitFor(() =>
        expect(events).toHaveBeenCalledWith(
          expect.arrayContaining([
            expect.objectContaining({
              name: "api_error",
              properties: expect.objectContaining({ status: 429 }),
            }),
          ]),
        ),
      );
      await vi.waitFor(() => expect(settled).toBe(true));
      expect(await work).toMatchObject({
        type: "IMPROVE_ERROR",
        error: { status: 429, detail: "IP registration limit" },
      });
    } finally {
      finish();
      await work;
    }
  },
);

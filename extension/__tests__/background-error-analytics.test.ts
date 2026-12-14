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

it.each([
  ["paid", true, "paid"],
  ["installation", true, "free"],
  [undefined, true, "signed_in"],
  [undefined, false, "free"],
] as const)(
  "labels analytics source %s (account=%s) as %s",
  async (quota_source, account, plan) => {
    vi.stubEnv("FIREFOX", "true");
    vi.stubGlobal("defineBackground", (main: () => void) => main);
    Object.assign(browser, {
      permissions: { onRemoved: { addListener: vi.fn() }, contains: vi.fn(async () => true) },
    });
    Object.assign(browser.runtime, {
      onInstalled: { addListener: vi.fn() },
      getBrowserInfo: vi.fn(async () => ({ name: "Firefox" })),
      getPlatformInfo: vi.fn(async () => ({ os: "mac", arch: "arm" })),
    });
    const local: Record<string, unknown> = { installation_id: "device" };
    vi.mocked(browser.storage.local.get).mockImplementation(async () => ({ ...local }));
    vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
      Object.assign(local, values);
    });
    vi.mocked(browser.storage.session.get).mockResolvedValue(
      account ? { portal_auth_session: { identity: { user_id: "account" } } } : {},
    );
    const events = vi
      .spyOn(apiClient, "events")
      .mockResolvedValue({ accepted: 1, deduplicated: 0, rejected: [] });
    const { default: main } = await import("../entrypoints/background/index");
    (main as unknown as () => void)();
    const handle = vi.mocked(browser.runtime.onMessage.addListener).mock.calls.at(-1)![0];
    await handle(
      {
        type: "TRACK_EVENT",
        payload: {
          name: "result_copied",
          properties: { quota_source },
          context: { source: "popup" },
        },
      },
      { url: "popup.html" },
      vi.fn(),
    );
    const sent = events.mock.calls.flatMap(([batch]) => batch);
    expect(sent.find((event) => event.name === "result_copied")).toMatchObject({ user_plan: plan });
    expect(sent.find((event) => event.name === "first_result_copied")).toMatchObject({
      user_plan: plan,
    });
  },
);

it("retains known paid provenance in quota refusal analytics", async () => {
  vi.stubEnv("FIREFOX", "true");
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
  const local: Record<string, unknown> = { installation_id: "device" };
  vi.mocked(browser.storage.local.get).mockImplementation(async () => ({ ...local }));
  vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
    Object.assign(local, values);
  });
  vi.mocked(browser.storage.session.get).mockResolvedValue({});
  vi.spyOn(apiClient, "promptInputLimit").mockResolvedValue({ max_chars: 30000, fallback: false });
  vi.spyOn(paidImprovements, "bindRecoveryCancellation").mockResolvedValue(async () => {});
  vi.spyOn(apiClient, "improve").mockRejectedValue(
    new ApiError(429, "Paid quota exhausted", "paid", "paid_admission_refused"),
  );
  const events = vi
    .spyOn(apiClient, "events")
    .mockResolvedValue({ accepted: 1, deduplicated: 0, rejected: [] });
  const { default: main } = await import("../entrypoints/background/index");
  (main as unknown as () => void)();
  const handle = vi.mocked(browser.runtime.onMessage.addListener).mock.calls.at(-1)![0];
  const result = await handle(
    {
      type: "IMPROVE_REQUEST",
      source_window_id: 21,
      payload: { text: "original", account_epoch: "" },
    },
    { url: "popup.html" },
    vi.fn(),
  );
  expect(result).toMatchObject({
    type: "IMPROVE_ERROR",
    error: { status: 429, quota_source: "paid" },
  });
  await vi.waitFor(() => {
    const sent = events.mock.calls.flatMap(([batch]) => batch);
    expect(sent.find((event) => event.name === "api_error")).toMatchObject({
      user_plan: "paid",
      properties: { quota_source: "paid", status: 429 },
    });
  });
});

it.each([
  ["absent", 429, "installation", "free"],
  ["disabled", 429, "installation", "free"],
  ["outage", 503, undefined, "signed_in"],
  ["paid-refusal", 503, "paid", "paid"],
  ["paid-outage", 503, undefined, "signed_in"],
  ["unverified-paid-refusal", 503, undefined, "signed_in"],
] as const)(
  "attributes signed-in API errors to the executed route (paid lookup=%s)",
  async (lookup, status, quotaSource, plan) => {
    vi.stubEnv("FIREFOX", "true");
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
    const local: Record<string, unknown> = {
      installation_id: "device",
      registered_installation_id: "device",
      portal_auth_owner: "account",
      portal_auth_epoch: "epoch-a",
    };
    vi.mocked(browser.storage.local.get).mockImplementation(async () => ({ ...local }));
    vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
      Object.assign(local, values);
    });
    vi.mocked(browser.storage.session.get).mockResolvedValue({
      portal_auth_session: {
        session_token: "account-token",
        identity: {
          user_id: "account",
          tenant_id: "anytoolai",
          consumer_id: "prompt-optimizer",
          region: "ru",
        },
        expires_at: Date.now() / 1000 + 300,
      },
    });
    const paths: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname;
        paths.push(path);
        if (path === "/v1/config")
          return new Response(JSON.stringify({ prompt_input_max_chars: 30000 }));
        if (path === "/v1/paid-access" && lookup.includes("paid-"))
          return new Response(JSON.stringify({ allowance_id: "allowance" }));
        if (path === "/v1/paid-improvements") {
          const { idempotency_key } = JSON.parse(String(init?.body));
          return new Response(
            JSON.stringify({
              detail: {
                code: lookup === "paid-outage" ? "service_unavailable" : "paid_admission_refused",
                message: "Paid service unavailable",
                key_retired: true,
                idempotency_key:
                  lookup === "unverified-paid-refusal" ? "different-key" : idempotency_key,
              },
            }),
            { status: 503 },
          );
        }
        if (path === "/v1/paid-access")
          return new Response(
            JSON.stringify({
              detail: {
                code:
                  lookup === "absent"
                    ? "paid_access_denied"
                    : lookup === "disabled"
                      ? "paid_access_disabled"
                      : "service_unavailable",
                message: "Paid access unavailable",
              },
            }),
            { status: lookup === "absent" ? 403 : 503 },
          );
        if (path === "/v1/improve")
          return new Response(JSON.stringify({ detail: "Monthly installation limit reached" }), {
            status: 429,
          });
        throw new Error(`Unexpected route ${path}`);
      }),
    );
    const events = vi
      .spyOn(apiClient, "events")
      .mockResolvedValue({ accepted: 1, deduplicated: 0, rejected: [] });
    const { default: main } = await import("../entrypoints/background/index");
    (main as unknown as () => void)();
    const handle = vi.mocked(browser.runtime.onMessage.addListener).mock.calls.at(-1)![0];
    const result = await handle(
      {
        type: "IMPROVE_REQUEST",
        source_window_id: 21,
        payload: { text: "original", account_epoch: "epoch-a" },
      },
      { url: "popup.html" },
      vi.fn(),
    );
    expect(result).toMatchObject({ type: "IMPROVE_ERROR", error: { status } });
    // Route attribution must not turn a non-admission error into paid exhaustion in the UI.
    expect((result as { error: { quota_source?: string } }).error.quota_source).toBeUndefined();
    expect(paths.includes("/v1/improve")).toBe(lookup === "absent" || lookup === "disabled");
    expect(paths.includes("/v1/paid-improvements")).toBe(lookup.includes("paid-"));
    await vi.waitFor(() => {
      const sent = events.mock.calls.flatMap(([batch]) => batch);
      expect(sent.find((event) => event.name === "api_error")).toMatchObject({
        user_plan: plan,
        properties: { quota_source: quotaSource, status },
      });
    });
  },
);

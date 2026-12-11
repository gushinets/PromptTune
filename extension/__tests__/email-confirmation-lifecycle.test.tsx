import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { App } from "../entrypoints/popup/App";
import type { RateLimitInfo } from "../shared/types";

let root: Root;
let host: HTMLDivElement;
let finishConfirmation: (value: unknown) => void;
let currentQuota: RateLimitInfo;
let revalidation: ((value: unknown) => void) | undefined;
let holdLookups: boolean;
const exhausted: RateLimitInfo = {
  quota_source: "installation",
  remaining: 0,
  total: 50,
  exhausted: true,
  per_day_remaining: 0,
  per_day_total: 50,
  per_minute_remaining: 10,
  per_minute_total: 10,
  next_reset_at: "2027-01-15T21:00:00Z",
  email: "guest@example.com",
  verification_pending: true,
};
const confirmed: RateLimitInfo = {
  ...exhausted,
  remaining: 50,
  total: 100,
  per_day_remaining: 50,
  per_day_total: 100,
  exhausted: false,
  email_verified: true,
  bonus_claimed: true,
  verification_pending: false,
};
function button(label: string) {
  const result = [...host.querySelectorAll("button")].find((item) =>
    item.textContent?.includes(label),
  );
  if (!result) throw new Error(`Missing action ${label}`);
  return result;
}
async function startConfirmation() {
  await act(async () => button("Get 50 more improvements?").click());
  await act(async () => {
    const field = host.querySelector<HTMLInputElement>('input[aria-label="Verification code"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      field,
      "123456",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}
beforeEach(() => {
  vi.clearAllMocks();
  currentQuota = exhausted;
  holdLookups = false;
  revalidation = undefined;
  vi.mocked(browser.storage.session.set).mockResolvedValue(undefined);
  vi.mocked(browser.storage.session.remove).mockResolvedValue(undefined);
  vi.mocked(browser.storage.session.get).mockResolvedValue({
    optimizer_browser_session: "test-session",
  });
  vi.mocked(browser.storage.local.set).mockResolvedValue(undefined);
  vi.mocked(browser.storage.local.remove).mockResolvedValue(undefined);
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    installation_id: "i",
    audience_mode: "ai",
    library: [],
  });
  vi.mocked(browser.tabs.query).mockResolvedValue([]);
  vi.mocked(browser.runtime.getManifest).mockReturnValue({ version: "0.1.0" } as ReturnType<
    typeof browser.runtime.getManifest
  >);
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
    const { type } = raw as { type: string };
    if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
    if (type === "AUTH_STATUS") return { enabled: true, signedIn: false, pending: false };
    if (type === "GET_LIMITS") {
      if (holdLookups)
        return new Promise((resolve) => {
          revalidation = resolve;
        });
      return { rate_limit: currentQuota };
    }
    if (type === "CONFIRM_EMAIL_BONUS")
      return new Promise((resolve) => {
        finishConfirmation = resolve;
      });
    return { ok: true };
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});
it.each(["popup", "sidepanel"] as const)(
  "publishes confirmation after dismissing its modal in %s",
  async (viewMode) => {
    await act(async () => root.render(<App viewMode={viewMode} />));
    await startConfirmation();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    await act(async () => finishConfirmation(confirmed));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("50/100");
    expect(host.querySelector(".upgrade-banner")).toBeNull();
  },
);
it.each(["popup", "sidepanel"] as const)(
  "preserves a newer exhausted period when an older confirmation settles in %s",
  async (viewMode) => {
    await act(async () => root.render(<App viewMode={viewMode} />));
    await startConfirmation();
    currentQuota = { ...exhausted, next_reset_at: "2027-02-15T21:00:00Z" };
    await act(async () => window.dispatchEvent(new Event("focus")));
    holdLookups = true;
    await act(async () => finishConfirmation(confirmed));
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("0/50");
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(
      [...host.querySelectorAll("button")].some((item) =>
        item.textContent?.includes("Get 50 more improvements?"),
      ),
    ).toBe(false);
    expect(revalidation).toBeTypeOf("function");
    await act(async () =>
      revalidation!({
        rate_limit: {
          ...currentQuota,
          bonus_claimed: true,
          email_verified: true,
          verification_pending: false,
        },
      }),
    );
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("0/50");
  },
);
it("does not publish an old editor's confirmation into its replacement", async () => {
  await act(async () => root.render(<App key="old" />));
  await startConfirmation();
  await act(async () => root.render(<App key="new" />));
  await act(async () => finishConfirmation(confirmed));
  expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("0/50");
  expect(button("Get 50 more improvements?")).toBeDefined();
});

it("keeps spending observed after confirmation instead of restoring the earlier allowance", async () => {
  await act(async () => root.render(<App />));
  await startConfirmation();
  currentQuota = { ...confirmed, remaining: 49, per_day_remaining: 49 };
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  await act(async () => finishConfirmation(confirmed));
  expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("49/100");
});

it("publishes a terminal confirmation after a newer challenge request was accepted", async () => {
  const sendMessage = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
    if ((raw as { type: string }).type === "REQUEST_EMAIL_BONUS")
      return { rate_limit: { ...exhausted, email: "new@example.com" } };
    return sendMessage(raw);
  });
  await act(async () => root.render(<App />));
  await startConfirmation();
  await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
  await act(async () => button("Get 50 more improvements?").click());
  await act(async () => button("Change email").click());
  await act(async () => {
    const field = host.querySelector<HTMLInputElement>('input[aria-label="Email"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      field,
      "new@example.com",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(host.querySelector('[role="dialog"]')?.textContent).toContain("new@example.com");
  await act(async () => finishConfirmation(confirmed));
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("50/100");
  expect(host.querySelector(".upgrade-banner")).toBeNull();
});

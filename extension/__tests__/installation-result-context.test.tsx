import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { App } from "../entrypoints/popup/App";
import type { RateLimitInfo } from "../shared/types";

let root: Root;
let host: HTMLDivElement;
const initial: RateLimitInfo = {
  quota_source: "installation",
  paid_access_status: "absent",
  paid_capability_absent: true,
  remaining: 1,
  total: 50,
  exhausted: false,
  per_day_remaining: 1,
  per_day_total: 50,
  per_minute_remaining: 10,
  per_minute_total: 10,
  next_reset_at: "2027-02-15T21:00:00Z",
  bonus_claimed: false,
  email_verified: false,
};
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(browser.storage.session.get).mockResolvedValue({
    optimizer_browser_session: "test-session",
  });
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    installation_id: "i",
    audience_mode: "ai",
    library: [],
  });
  vi.mocked(browser.storage.local.set).mockResolvedValue(undefined);
  vi.mocked(browser.storage.local.remove).mockResolvedValue(undefined);
  vi.mocked(browser.storage.session.set).mockResolvedValue(undefined);
  vi.mocked(browser.storage.session.remove).mockResolvedValue(undefined);
  vi.mocked(browser.tabs.query).mockResolvedValue([]);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});
async function startImprove(viewMode: "popup" | "sidepanel" = "popup") {
  await act(async () => root.render(<App viewMode={viewMode} />));
  await act(async () => {
    const field = host.querySelector<HTMLTextAreaElement>(".original-textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      field,
      "Keep a delayed installation result",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => host.querySelector<HTMLButtonElement>(".btn-improve")!.click());
}

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    [
      {
        observation: "fresh private/unknown",
        initialContext: false,
        resultContext: true,
        newerContext: undefined,
        expectedContext: true,
      },
      {
        observation: "fresh eligible",
        initialContext: true,
        resultContext: false,
        newerContext: undefined,
        expectedContext: false,
      },
      {
        observation: "newer eligible",
        initialContext: true,
        resultContext: true,
        newerContext: false,
        expectedContext: false,
      },
      {
        observation: "newer private/unknown",
        initialContext: false,
        resultContext: false,
        newerContext: true,
        expectedContext: true,
      },
    ].map((scenario) => ({ viewMode, ...scenario })),
  ),
)(
  "keeps $observation context authority for a $viewMode installation result",
  async ({ viewMode, initialContext, resultContext, newerContext, expectedContext }) => {
    const submitted: RateLimitInfo = {
      ...initial,
      remaining: 4,
      per_day_remaining: 4,
      paid_context_ineligible: initialContext,
    };
    let quotaReads = 0;
    let finishImprove!: (value: unknown) => void;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS")
        return {
          enabled: true,
          signedIn: true,
          userId: "owner",
          pending: false,
          purchaseUrl: "https://portal.test/ru/products/prompt_optimizer",
        };
      if (type === "GET_LIMITS")
        return {
          rate_limit: {
            ...submitted,
            paid_context_ineligible: ++quotaReads === 1 ? initialContext : newerContext,
          },
        };
      if (type === "IMPROVE_REQUEST")
        return new Promise((resolve) => {
          finishImprove = resolve;
        });
      return { ok: true };
    });
    await startImprove(viewMode);
    if (newerContext !== undefined) await act(async () => window.dispatchEvent(new Event("focus")));
    const resultQuota = {
      ...submitted,
      remaining: 3,
      per_day_remaining: 3,
      paid_context_ineligible: resultContext,
    };
    delete resultQuota.paid_access_status;
    delete resultQuota.paid_capability_absent;
    await act(async () =>
      finishImprove({
        request_id: "context-result",
        improved_text: "Independent useful result",
        rate_limit: resultQuota,
      }),
    );
    expect(host.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe(
      "Independent useful result",
    );
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("3/50");
    const buy = [...host.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Buy Prompt Optimizer package"),
    )!;
    expect(buy.disabled).toBe(expectedContext);
    expect(host.querySelector(".package-status")?.textContent).toContain(
      expectedContext ? "Open a regular browser window" : "No purchased package",
    );
    expect(
      [...host.querySelectorAll("button")].some((button) =>
        button.textContent?.includes("Refresh"),
      ),
    ).toBe(!expectedContext);
    await act(async () => buy.click());
    if (expectedContext) expect(browser.tabs.create).not.toHaveBeenCalled();
    expect(quotaReads).toBe(newerContext === undefined ? 1 : 2);
  },
);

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
async function startImprove() {
  await act(async () => root.render(<App />));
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

it.each([
  "confirmed bonus",
  "bonus omitted",
  "newer result without bonus",
  "renewed period",
  "newer spending",
  "refunded capacity",
] as const)(
  "retains %s quota when an older installation result arrives and fences earlier reads",
  async (change) => {
    const overlap = change === "newer spending" || change === "refunded capacity";
    const bonus = change !== "renewed period" && !overlap;
    const currentRemaining = overlap ? 5 : 50;
    const freshRemaining = change === "refunded capacity" ? 9 : currentRemaining - 1;
    const submitted = overlap ? { ...initial, remaining: 10, per_day_remaining: 10 } : initial;
    const current: RateLimitInfo = {
      ...initial,
      remaining: currentRemaining,
      per_day_remaining: currentRemaining,
      total: bonus ? 100 : 50,
      per_day_total: bonus ? 100 : 50,
      bonus_claimed: bonus,
      email_verified: bonus,
      next_reset_at: change === "renewed period" ? "2027-02-16T21:00:00Z" : initial.next_reset_at,
    };
    const stale: RateLimitInfo = {
      ...initial,
      remaining: overlap ? 9 : 0,
      per_day_remaining: overlap ? 9 : 0,
      exhausted: !overlap,
    };
    if (change === "bonus omitted") {
      delete stale.bonus_claimed;
      delete stale.email_verified;
    }
    if (change === "newer result without bonus") stale.next_reset_at = "2027-02-16T21:00:00Z";
    let quotaReads = 0;
    let finishImprove!: (value: unknown) => void;
    const lookups: ((value: unknown) => void)[] = [];
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS")
        return { enabled: true, signedIn: true, userId: "owner", pending: false };
      if (type === "GET_LIMITS") {
        if (++quotaReads === 1) return { rate_limit: submitted };
        if (quotaReads === 2) return { rate_limit: current };
        return new Promise((resolve) => lookups.push(resolve));
      }
      if (type === "IMPROVE_REQUEST")
        return new Promise((resolve) => {
          finishImprove = resolve;
        });
      return { ok: true };
    });
    await startImprove();
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () =>
      finishImprove({
        request_id: "delayed-free",
        improved_text: "Useful result",
        rate_limit: stale,
      }),
    );
    expect(host.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe(
      "Useful result",
    );
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain(
      `${currentRemaining}/${bonus ? 100 : 50}`,
    );
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(lookups).toHaveLength(2);
    await act(async () => lookups[0]!({ rate_limit: stale }));
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain(
      `${currentRemaining}/${bonus ? 100 : 50}`,
    );
    await act(async () =>
      lookups[1]!({
        rate_limit: {
          ...current,
          remaining: freshRemaining,
          per_day_remaining: freshRemaining,
        },
      }),
    );
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain(
      `${freshRemaining}/${bonus ? 100 : 50}`,
    );
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  },
);
it("applies a current installation result's legitimate quota debit", async () => {
  const confirmed: RateLimitInfo = {
    ...initial,
    remaining: 50,
    per_day_remaining: 50,
    total: 100,
    per_day_total: 100,
    bonus_claimed: true,
    email_verified: true,
  };
  delete confirmed.paid_access_status;
  delete confirmed.paid_capability_absent;
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
    const { type } = raw as { type: string };
    if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
    if (type === "AUTH_STATUS") return { enabled: true, signedIn: false, pending: false };
    if (type === "GET_LIMITS") return { rate_limit: confirmed };
    if (type === "IMPROVE_REQUEST")
      return {
        request_id: "current-free",
        improved_text: "Current result",
        rate_limit: { ...confirmed, remaining: 49, per_day_remaining: 49 },
      };
    return { ok: true };
  });
  await startImprove();
  expect(host.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe(
    "Current result",
  );
  expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("49/100");
  expect(host.querySelector('[role="dialog"]')).toBeNull();
});

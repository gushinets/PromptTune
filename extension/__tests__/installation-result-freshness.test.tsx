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

function action(label: string) {
  const button = [...host.querySelectorAll("button")].find((item) =>
    item.textContent?.includes(label),
  );
  if (!button) throw new Error(`Missing action ${label}`);
  return button;
}
async function enter(field: string, value: string) {
  await act(async () => {
    const input = host.querySelector<HTMLInputElement>(`input[aria-label="${field}"]`)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it.each([
  ...(["popup", "sidepanel"] as const).flatMap((viewMode) =>
    [false, true].flatMap((signedIn) =>
      [0, 1].flatMap((remaining) =>
        (["address", "resend"] as const).map((change) => ({
          viewMode,
          signedIn,
          remaining,
          change,
          legacy: false,
        })),
      ),
    ),
  ),
  {
    viewMode: "popup" as const,
    signedIn: false,
    remaining: 1,
    change: "address" as const,
    legacy: true,
  },
])(
  "retains a replacement challenge after a delayed $viewMode result ($signedIn, $remaining, $change, legacy=$legacy)",
  async ({ viewMode, signedIn, remaining, change, legacy }) => {
    const old: RateLimitInfo = {
      ...initial,
      quota_source: legacy ? undefined : "installation",
      paid_access_status: signedIn ? "absent" : undefined,
      paid_capability_absent: signedIn ? true : undefined,
      email: "old@example.com",
      verification_pending: true,
      verification_resend_at: "1970-01-01T00:00:00Z",
    };
    const replacement: RateLimitInfo = {
      ...old,
      email: change === "address" ? "new@example.com" : "old@example.com",
      verification_resend_at: "2027-01-02T00:00:00Z",
    };
    let finishImprove!: (value: unknown) => void;
    const reads: ((value: unknown) => void)[] = [];
    let initialRead = true;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS")
        return {
          enabled: true,
          signedIn,
          pending: false,
          ...(signedIn ? { userId: "owner" } : {}),
        };
      if (type === "GET_LIMITS") {
        if (initialRead) {
          initialRead = false;
          return { rate_limit: old };
        }
        return new Promise((resolve) => reads.push(resolve));
      }
      if (type === "IMPROVE_REQUEST")
        return new Promise((resolve) => {
          finishImprove = resolve;
        });
      if (type === "REQUEST_EMAIL_BONUS") return { rate_limit: replacement };
      return { ok: true };
    });
    await startImprove(viewMode);
    await act(async () => action("Confirm email").click());
    if (change === "address") {
      await act(async () => action("Change email").click());
      await enter("Email", "new@example.com");
      await act(async () =>
        host
          .querySelector("form")!
          .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
      );
    } else await act(async () => action("Send a new code").click());
    await enter("Verification code", "123");
    await act(async () =>
      finishImprove({
        request_id: "old-challenge-result",
        improved_text: "Delivered result",
        rate_limit: { ...old, remaining, per_day_remaining: remaining, exhausted: remaining === 0 },
      }),
    );
    expect(host.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe(
      "Delivered result",
    );
    expect(
      host.querySelector<HTMLInputElement>('input[aria-label="Verification code"]')?.value,
    ).toBe("123");
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain(replacement.email);
    expect(reads).toHaveLength(1);
    await act(async () =>
      reads[0]!({
        rate_limit: {
          ...replacement,
          remaining,
          per_day_remaining: remaining,
          exhausted: remaining === 0,
        },
      }),
    );
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain(`${remaining}/50`);
    expect(
      host.querySelector<HTMLInputElement>('input[aria-label="Verification code"]')?.value,
    ).toBe("123");
  },
);

it.each(["inactive challenge", "terminal credit"] as const)(
  "keeps %s authority when an overlapping installation result arrives",
  async (change) => {
    const pending = {
      ...initial,
      paid_access_status: undefined,
      paid_capability_absent: undefined,
      email: "guest@example.com",
      verification_pending: true,
      verification_resend_at: "2027-01-01T00:00:00Z",
    };
    let finishImprove!: (value: unknown) => void;
    const reads: ((value: unknown) => void)[] = [];
    let quotaReads = 0;
    const observed = { ...pending, verification_pending: change !== "inactive challenge" };
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") return { enabled: true, signedIn: false, pending: false };
      if (type === "GET_LIMITS") {
        if (++quotaReads === 1) return { rate_limit: pending };
        if (quotaReads === 2) return { rate_limit: observed };
        return new Promise((resolve) => reads.push(resolve));
      }
      if (type === "IMPROVE_REQUEST")
        return new Promise((resolve) => {
          finishImprove = resolve;
        });
      return { ok: true };
    });
    await startImprove();
    await act(async () => action("Confirm email").click());
    await act(async () => window.dispatchEvent(new Event("focus")));
    const result =
      change === "terminal credit"
        ? {
            ...pending,
            bonus_claimed: true,
            email_verified: true,
            verification_pending: false,
            remaining: 50,
            per_day_remaining: 50,
            total: 100,
            per_day_total: 100,
          }
        : { ...pending, remaining: 0, per_day_remaining: 0, exhausted: true };
    await act(async () =>
      finishImprove({ request_id: "overlap", improved_text: "Delivered", rate_limit: result }),
    );
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(
      [...host.querySelectorAll("button")].some((button) =>
        button.textContent?.includes("Confirm email"),
      ),
    ).toBe(false);
    if (change === "terminal credit") {
      expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("50/100");
      expect(reads).toHaveLength(0);
    } else {
      expect(reads).toHaveLength(1);
      await act(async () =>
        reads[0]!({
          rate_limit: { ...observed, remaining: 0, per_day_remaining: 0, exhausted: true },
        }),
      );
      expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("0/50");
      expect(host.querySelector('[role="dialog"]')).toBeNull();
    }
  },
);

it.each(["popup", "sidepanel"] as const)(
  "replaces a guest %s lookup invalidated by an installation result",
  async (viewMode) => {
    const pending = {
      ...initial,
      paid_access_status: undefined,
      paid_capability_absent: undefined,
      email: "old@example.com",
      verification_pending: true,
      verification_resend_at: "1970-01-01T00:00:00Z",
    };
    const newest = {
      ...pending,
      email: "new@example.com",
      remaining: 0,
      per_day_remaining: 0,
      exhausted: true,
      verification_resend_at: "2027-01-02T00:00:00Z",
    };
    let finishImprove!: (value: unknown) => void;
    const reads: ((value: unknown) => void)[] = [];
    let initialRead = true;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") return { enabled: true, signedIn: false, pending: false };
      if (type === "GET_LIMITS") {
        if (initialRead) {
          initialRead = false;
          return { rate_limit: pending };
        }
        return new Promise((resolve) => reads.push(resolve));
      }
      if (type === "IMPROVE_REQUEST")
        return new Promise((resolve) => {
          finishImprove = resolve;
        });
      return { ok: true };
    });
    await startImprove(viewMode);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(reads).toHaveLength(1);
    await act(async () =>
      finishImprove({ request_id: "old-guest", improved_text: "Delivered", rate_limit: pending }),
    );
    expect(host.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe("Delivered");
    expect(reads).toHaveLength(2);
    await act(async () => reads[0]!({ rate_limit: pending }));
    await act(async () => reads[1]!({ rate_limit: newest }));
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("0/50");
    await act(async () => action("Get 50 more improvements?").click());
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("new@example.com");
  },
);

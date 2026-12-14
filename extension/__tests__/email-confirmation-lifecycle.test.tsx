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
async function enterEmail(value: string) {
  await act(async () => {
    const field = host.querySelector<HTMLInputElement>('input[aria-label="Email"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function submitEmailForm() {
  await act(async () =>
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
}
function delayEmailSend() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: Error) => void;
  const previous = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
    if ((raw as { type: string }).type === "REQUEST_EMAIL_BONUS")
      return new Promise((accept, refuse) => {
        resolve = accept;
        reject = refuse;
      });
    return previous(raw);
  });
  return {
    succeed: (quota = currentQuota) => resolve({ rate_limit: quota }),
    fail: (message = "Delivery failed") => reject(new Error(message)),
  };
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
  vi.useRealTimers();
});
it.each([
  ["popup", "focus"],
  ["sidepanel", "focus"],
  ["popup", "poll"],
  ["sidepanel", "poll"],
] as const)(
  "preserves a resumed pending code through healthy %s %s refreshes",
  async (viewMode, refresh) => {
    vi.useFakeTimers();
    currentQuota = {
      ...exhausted,
      remaining: 50,
      per_day_remaining: 50,
      exhausted: false,
      verification_resend_at: "2027-01-01T00:00:00Z",
    };
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => button("Confirm email").click());
    await act(async () => {
      const field = host.querySelector<HTMLInputElement>('input[aria-label="Verification code"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "123");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const refreshQuota = async () => {
      currentQuota = { ...currentQuota };
      await act(async () => {
        if (refresh === "focus") window.dispatchEvent(new Event("focus"));
        else await vi.advanceTimersByTimeAsync(60_000);
      });
    };
    await refreshQuota();
    expect(
      host.querySelector<HTMLInputElement>('input[aria-label="Verification code"]')?.value,
    ).toBe("123");
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    await refreshQuota();
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => button("Confirm email").click());
    currentQuota = confirmed;
    await refreshQuota();
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  },
);

it.each(["popup", "sidepanel"] as const)(
  "closes an automatic offer when capacity returns in %s",
  async (viewMode) => {
    window.history.replaceState(null, "", "?quota=1");
    try {
      await act(async () => root.render(<App viewMode={viewMode} />));
      expect(host.querySelector('[role="dialog"]')).not.toBeNull();
      currentQuota = { ...exhausted, remaining: 50, per_day_remaining: 50, exhausted: false };
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(host.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      window.history.replaceState(null, "", "/");
    }
  },
);
it.each([
  ["popup", "focus"],
  ["sidepanel", "focus"],
  ["popup", "poll"],
  ["sidepanel", "poll"],
] as const)(
  "preserves a code entered into an automatic offer through healthy %s %s refreshes",
  async (viewMode, refresh) => {
    vi.useFakeTimers();
    window.history.replaceState(null, "", "?quota=1");
    try {
      await act(async () => root.render(<App viewMode={viewMode} />));
      await act(async () => {
        const field = host.querySelector<HTMLInputElement>(
          'input[aria-label="Verification code"]',
        )!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          field,
          "123",
        );
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      currentQuota = { ...exhausted, remaining: 50, per_day_remaining: 50, exhausted: false };
      await act(async () => {
        if (refresh === "focus") window.dispatchEvent(new Event("focus"));
        else await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(
        host.querySelector<HTMLInputElement>('input[aria-label="Verification code"]')?.value,
      ).toBe("123");
    } finally {
      window.history.replaceState(null, "", "/");
    }
  },
);

it.each(["popup", "sidepanel"] as const)(
  "keeps an automatic offer engaged by a challenge request after renewal in %s",
  async (viewMode) => {
    currentQuota = { ...exhausted, verification_pending: false, email: undefined };
    const previous = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      if ((raw as { type: string }).type === "REQUEST_EMAIL_BONUS") {
        currentQuota = { ...exhausted, remaining: 50, per_day_remaining: 50, exhausted: false };
        return { rate_limit: currentQuota };
      }
      return previous(raw);
    });
    window.history.replaceState(null, "", "?quota=1");
    try {
      await act(async () => root.render(<App viewMode={viewMode} />));
      await act(async () => {
        const field = host.querySelector<HTMLInputElement>('input[aria-label="Email"]')!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          field,
          "guest@example.com",
        );
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () =>
        host
          .querySelector("form")!
          .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
      );
      expect(
        host.querySelector<HTMLInputElement>('input[aria-label="Verification code"]'),
      ).not.toBeNull();
      expect(host.querySelector('[role="dialog"]')?.textContent).toContain("guest@example.com");
    } finally {
      window.history.replaceState(null, "", "/");
    }
  },
);
it.each(["popup", "sidepanel"] as const)(
  "retires a resumed form when a different challenge supersedes it in %s",
  async (viewMode) => {
    currentQuota = { ...exhausted, remaining: 50, per_day_remaining: 50, exhausted: false };
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => button("Confirm email").click());
    currentQuota = { ...currentQuota, email: "replacement@example.com" };
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => button("Confirm email").click());
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("replacement@example.com");
  },
);

it.each(["popup", "sidepanel"] as const)(
  "keeps an explicitly changed email challenge open with renewed capacity in %s",
  async (viewMode) => {
    currentQuota = { ...exhausted, remaining: 50, per_day_remaining: 50, exhausted: false };
    const previous = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      if ((raw as { type: string }).type === "REQUEST_EMAIL_BONUS") {
        currentQuota = { ...currentQuota, email: "new@example.com" };
        return { rate_limit: currentQuota };
      }
      return previous(raw);
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => button("Confirm email").click());
    await act(async () => button("Change email").click());
    await act(async () => {
      const field = host.querySelector<HTMLInputElement>('input[aria-label="Email"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field,
        "new@example.com",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      host
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    expect(
      host.querySelector<HTMLInputElement>('input[aria-label="Verification code"]'),
    ).not.toBeNull();
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("new@example.com");
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
  },
);
it.each([
  ["popup", "focus"],
  ["sidepanel", "focus"],
  ["popup", "poll"],
  ["sidepanel", "poll"],
] as const)(
  "keeps an owned changed-email send busy when %s %s observes it before delivery",
  async (viewMode, refresh) => {
    vi.useFakeTimers();
    currentQuota = { ...exhausted, remaining: 50, per_day_remaining: 50, exhausted: false };
    const send = delayEmailSend();
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => button("Confirm email").click());
    await act(async () => button("Change email").click());
    const entered = viewMode === "popup" ? "  NeW@EXAMPLE.COM  " : "  NE\u0301W@ＦＯＯ.example  ";
    await enterEmail(entered);
    await submitEmailForm();
    currentQuota = {
      ...currentQuota,
      email: viewMode === "popup" ? "new@example.com" : "néw@foo.example",
      verification_resend_at: "2027-01-02T00:00:00Z",
    };
    await act(async () => {
      if (refresh === "focus") window.dispatchEvent(new Event("focus"));
      else await vi.advanceTimersByTimeAsync(60_000);
    });
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Email"]');
    expect(input?.value).toBe(entered);
    expect(input?.readOnly).toBe(true);
    expect(host.querySelector('button[type="submit"]')?.getAttribute("aria-disabled")).toBe("true");
    await act(async () => send.succeed());
    expect(host.querySelector('input[aria-label="Verification code"]')).not.toBeNull();
    currentQuota = { ...currentQuota, verification_resend_at: "2027-01-02T03:00:00+03:00" };
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
  },
);

it.each(["popup", "sidepanel"] as const)(
  "keeps an owned IDNA-normalized domain through %s refresh and delivery",
  async (viewMode) => {
    currentQuota = { ...exhausted, remaining: 50, per_day_remaining: 50, exhausted: false };
    const send = delayEmailSend();
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => button("Confirm email").click());
    await act(async () => button("Change email").click());
    await enterEmail("guest@FOΣ-foo.com");
    await submitEmailForm();
    currentQuota = {
      ...currentQuota,
      email: "guest@foσ-foo.com",
      verification_resend_at: "2027-01-02T00:00:00Z",
    };
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.readOnly).toBe(true);
    await act(async () => send.succeed());
    expect(host.querySelector('input[aria-label="Verification code"]')).not.toBeNull();
    currentQuota = { ...currentQuota, email: "guest@xn--fo-foo-c1e.com" };
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
  },
);

it.each(["initial", "resend", "failure"] as const)(
  "retains an early observed own challenge for %s",
  async (scenario) => {
    currentQuota = {
      ...exhausted,
      remaining: 50,
      per_day_remaining: 50,
      exhausted: false,
      verification_pending: scenario !== "initial",
      verification_resend_at: new Date(0).toISOString(),
    };
    if (scenario === "initial")
      currentQuota = { ...currentQuota, ...exhausted, verification_pending: false };
    const send = delayEmailSend();
    await act(async () => root.render(<App />));
    await act(async () =>
      button(scenario === "initial" ? "Get 50 more improvements?" : "Confirm email").click(),
    );
    if (scenario === "resend")
      await act(async () =>
        host.querySelector<HTMLButtonElement>(".email-bonus-secondary button")!.click(),
      );
    else {
      if (scenario !== "initial") await act(async () => button("Change email").click());
      await enterEmail("new@example.com");
      await submitEmailForm();
    }
    currentQuota = {
      ...currentQuota,
      email: scenario === "resend" ? "guest@example.com" : "new@example.com",
      verification_pending: true,
      verification_resend_at: "2027-01-02T00:00:00Z",
    };
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    if (scenario === "failure") {
      // Delivery failure clears the persisted challenge before the HTTP error
      // reaches this editor. A concurrent lookup can see that cleanup first.
      currentQuota = { ...currentQuota, verification_pending: false };
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.readOnly).toBe(
        true,
      );
    }
    await act(async () => (scenario === "failure" ? send.fail() : send.succeed()));
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    if (scenario === "failure") {
      expect(host.querySelector('[role="alert"]')?.textContent).toBe("Delivery failed");
      expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.readOnly).toBe(
        false,
      );
      currentQuota = {
        ...currentQuota,
        verification_pending: true,
        verification_resend_at: "2027-01-02T00:02:00Z",
      };
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(host.querySelector('[role="dialog"]')).toBeNull();
    } else expect(host.querySelector('input[aria-label="Verification code"]')).not.toBeNull();
  },
);

it.each(["same address", "different address", "expired"] as const)(
  "preserves a newer observed challenge against a delayed send reply (%s)",
  async (change) => {
    const send = delayEmailSend();
    await act(async () => root.render(<App />));
    await act(async () => button("Get 50 more improvements?").click());
    await act(async () => button("Change email").click());
    await enterEmail("new@example.com");
    await submitEmailForm();
    const delivered = {
      ...exhausted,
      email: "new@example.com",
      verification_resend_at: "2027-01-02T00:00:00Z",
    };
    currentQuota = delivered;
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    currentQuota = {
      ...delivered,
      email: change === "different address" ? "external@example.com" : delivered.email,
      verification_pending: change !== "expired",
      verification_resend_at:
        change === "expired" ? delivered.verification_resend_at : "2027-01-02T00:02:00Z",
    };
    await act(async () => window.dispatchEvent(new Event("focus")));
    if (change === "expired") expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    else expect(host.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => send.succeed(delivered));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => button("Get 50 more improvements?").click());
    if (change === "expired")
      expect(host.querySelector('input[aria-label="Email"]')).not.toBeNull();
    else {
      expect(host.querySelector(".email-bonus-address")?.textContent).toBe(currentQuota.email);
      // Reopening retains the observed deadline, not the older reply's one.
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    }
  },
);

it.each(["rejected", "pending", "confirmed"] as const)(
  "keeps overlapping send ownership when the older request settles %s",
  async (outcome) => {
    vi.useFakeTimers();
    const first = delayEmailSend();
    await act(async () => root.render(<App />));
    await act(async () => button("Get 50 more improvements?").click());
    await act(async () => button("Change email").click());
    await enterEmail("first@example.com");
    await submitEmailForm();
    const firstPending = {
      ...exhausted,
      email: "first@example.com",
      verification_resend_at: new Date(Date.now() + 60_000).toISOString(),
    };
    currentQuota = firstPending;
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    await act(async () => vi.advanceTimersByTimeAsync(60_001));
    await act(async () => button("Get 50 more improvements?").click());
    await act(async () => button("Change email").click());
    await enterEmail("second@example.com");
    const second = delayEmailSend();
    await submitEmailForm();
    if (outcome === "rejected") await act(async () => first.fail());
    currentQuota = {
      ...firstPending,
      email: "second@example.com",
      verification_resend_at: new Date(Date.now() + 60_000).toISOString(),
    };
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.value).toBe(
      "second@example.com",
    );
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.readOnly).toBe(true);
    await act(async () => second.succeed());
    expect(host.querySelector(".email-bonus-address")?.textContent).toBe("second@example.com");
    if (outcome === "pending") await act(async () => first.succeed(firstPending));
    if (outcome === "confirmed") {
      await act(async () => first.succeed(confirmed));
      expect(host.querySelector('[role="dialog"]')).toBeNull();
      expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("50/100");
    } else
      expect(host.querySelector(".email-bonus-address")?.textContent).toBe("second@example.com");
  },
);

it.each([
  ["popup", "pending"],
  ["sidepanel", "pending"],
  ["popup", "succeeded"],
  ["sidepanel", "succeeded"],
  ["popup", "rejected"],
  ["sidepanel", "rejected"],
  ["popup", "draft"],
  ["sidepanel", "draft"],
] as const)(
  "keeps a newer %s email form's own %s outcome when a dismissed send succeeds",
  async (viewMode, outcome) => {
    const first = delayEmailSend();
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => button("Get 50 more improvements?").click());
    await act(async () => button("Change email").click());
    await enterEmail("first@example.com");
    await submitEmailForm();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    await act(async () => button("Get 50 more improvements?").click());
    await act(async () => button("Change email").click());
    await enterEmail("second@example.com");
    const second = delayEmailSend();
    if (outcome !== "draft") await submitEmailForm();
    const cooldown = "Please wait 60 seconds before requesting another code";
    if (outcome === "rejected") await act(async () => second.fail(cooldown));
    currentQuota = {
      ...exhausted,
      email: "first@example.com",
      verification_resend_at: "2027-01-02T00:00:00Z",
    };
    await act(async () => first.succeed());
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.value).toBe(
      "second@example.com",
    );
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.readOnly).toBe(
      outcome === "pending" || outcome === "succeeded",
    );
    if (outcome === "succeeded") {
      currentQuota = {
        ...currentQuota,
        email: "second@example.com",
        verification_resend_at: "2027-01-02T00:02:00Z",
      };
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.readOnly).toBe(
        true,
      );
      await act(async () => second.succeed());
      expect(host.querySelector(".email-bonus-address")?.textContent).toBe("second@example.com");
      return;
    }
    if (outcome === "pending") await act(async () => second.fail(cooldown));
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.value).toBe(
      "second@example.com",
    );
    if (outcome !== "draft")
      expect(host.querySelector('[role="alert"]')?.textContent).toBe(cooldown);
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    await act(async () => button("Get 50 more improvements?").click());
    expect(host.querySelector(".email-bonus-address")?.textContent).toBe("first@example.com");
  },
);

it.each([
  ["popup", "focus"],
  ["sidepanel", "focus"],
  ["popup", "poll"],
  ["sidepanel", "poll"],
] as const)(
  "retires an accepted %s code when %s observes the dismissed send committing later",
  async (viewMode, refresh) => {
    vi.useFakeTimers();
    const first = delayEmailSend();
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => button("Get 50 more improvements?").click());
    await act(async () => button("Change email").click());
    await enterEmail("first@example.com");
    await submitEmailForm();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    await act(async () => button("Get 50 more improvements?").click());
    await act(async () => button("Change email").click());
    await enterEmail("second@example.com");
    const second = delayEmailSend();
    await submitEmailForm();
    currentQuota = {
      ...exhausted,
      email: "second@example.com",
      verification_resend_at: new Date(Date.now() + 60_000).toISOString(),
    };
    await act(async () => second.succeed());
    await act(async () => {
      const field = host.querySelector<HTMLInputElement>('input[aria-label="Verification code"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "123");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => vi.advanceTimersByTimeAsync(60_001));
    currentQuota = {
      ...currentQuota,
      email: "first@example.com",
      verification_resend_at: new Date(Date.now() + 60_000).toISOString(),
    };
    await act(async () => {
      if (refresh === "focus") window.dispatchEvent(new Event("focus"));
      else await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => button("Get 50 more improvements?").click());
    expect(host.querySelector(".email-bonus-address")?.textContent).toBe("first@example.com");
    expect(
      host.querySelector<HTMLInputElement>('input[aria-label="Verification code"]')?.value,
    ).toBe("");
    // Even when the accepted B form could not borrow A's baseline, observing A
    // must freeze that send's identity against a subsequent external resend.
    currentQuota = {
      ...currentQuota,
      verification_resend_at: new Date(Date.now() + 120_000).toISOString(),
    };
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => first.succeed());
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  },
);

it.each([
  ["popup", "code"],
  ["sidepanel", "code"],
  ["popup", "resending code"],
  ["sidepanel", "resending code"],
  ["popup", "failed resend"],
  ["sidepanel", "failed resend"],
  ["popup", "email"],
  ["sidepanel", "email"],
  ["popup", "continued email"],
  ["sidepanel", "continued email"],
] as const)(
  "reconciles the reopened %s %s phase when a dismissed send commits later",
  async (viewMode, stage) => {
    vi.useFakeTimers();
    const first = delayEmailSend();
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => button("Get 50 more improvements?").click());
    await act(async () => button("Change email").click());
    await enterEmail("first@example.com");
    await submitEmailForm();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    await act(async () => button("Get 50 more improvements?").click());
    await act(async () => button("Change email").click());
    await enterEmail("second@example.com");
    const second = delayEmailSend();
    await submitEmailForm();
    currentQuota = {
      ...exhausted,
      email: "second@example.com",
      verification_resend_at: new Date(Date.now() + 60_000).toISOString(),
    };
    await act(async () => second.succeed());
    if (stage !== "continued email") {
      await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
      await act(async () => button("Get 50 more improvements?").click());
    }
    const editingEmail = stage === "email" || stage === "continued email";
    if (editingEmail) {
      await act(async () => button("Change email").click());
      await enterEmail("draft@example.com");
    } else
      await act(async () => {
        const field = host.querySelector<HTMLInputElement>(
          'input[aria-label="Verification code"]',
        )!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          field,
          "123",
        );
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    await act(async () => vi.advanceTimersByTimeAsync(60_001));
    let resend: ReturnType<typeof delayEmailSend> | undefined;
    if (stage === "resending code" || stage === "failed resend") {
      resend = delayEmailSend();
      await act(async () =>
        host.querySelector<HTMLButtonElement>(".email-bonus-secondary button")!.click(),
      );
      if (stage === "failed resend") await act(async () => resend!.fail("Resend failed"));
    }
    currentQuota = {
      ...currentQuota,
      email: "first@example.com",
      verification_resend_at: new Date(Date.now() + 60_000).toISOString(),
    };
    await act(async () => window.dispatchEvent(new Event("focus")));
    if (!editingEmail) {
      expect(host.querySelector('[role="dialog"]')).toBeNull();
      await act(async () => button("Get 50 more improvements?").click());
      expect(host.querySelector(".email-bonus-address")?.textContent).toBe("first@example.com");
      expect(
        host.querySelector<HTMLInputElement>('input[aria-label="Verification code"]')?.value,
      ).toBe("");
    } else
      expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.value).toBe(
        "draft@example.com",
      );
    if (stage === "resending code") await act(async () => resend!.fail("Resend failed"));
    await act(async () => first.succeed());
    if (editingEmail)
      expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.value).toBe(
        "draft@example.com",
      );
  },
);

it.each([
  ["popup", "focus", "before"],
  ["sidepanel", "focus", "before"],
  ["popup", "poll", "before"],
  ["sidepanel", "poll", "before"],
  ["popup", "focus", "after"],
  ["sidepanel", "focus", "after"],
] as const)(
  "retains the newer %s rejected draft when %s observes a dismissed send %s its reply",
  async (viewMode, refresh, responseOrder) => {
    vi.useFakeTimers();
    const first = delayEmailSend();
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => button("Get 50 more improvements?").click());
    await act(async () => button("Change email").click());
    await enterEmail("first@example.com");
    await submitEmailForm();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    await act(async () => button("Get 50 more improvements?").click());
    await act(async () => button("Change email").click());
    await enterEmail("second@example.com");
    const second = delayEmailSend();
    await submitEmailForm();
    const cooldown = "Please wait 60 seconds before requesting another code";
    await act(async () => second.fail(cooldown));
    currentQuota = {
      ...exhausted,
      email: "first@example.com",
      verification_resend_at: "2027-01-02T00:00:00Z",
    };
    if (responseOrder === "after") await act(async () => first.succeed());
    await act(async () => {
      if (refresh === "focus") window.dispatchEvent(new Event("focus"));
      else await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.value).toBe(
      "second@example.com",
    );
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(cooldown);
    if (responseOrder === "before") await act(async () => first.succeed());
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.value).toBe(
      "second@example.com",
    );
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(cooldown);
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    await act(async () => button("Get 50 more improvements?").click());
    expect(host.querySelector(".email-bonus-address")?.textContent).toBe("first@example.com");
  },
);

it.each([
  ["popup", "replacement"],
  ["sidepanel", "replacement"],
  ["popup", "expired"],
  ["sidepanel", "expired"],
] as const)(
  "does not reopen the retired %s challenge on an offering retry that observes %s",
  async (viewMode, change) => {
    await act(async () => root.render(<App viewMode={viewMode} />));
    const previous = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      if ((raw as { type: string }).type === "GET_LIMITS") throw new Error("Unavailable");
      return previous(raw);
    });
    await act(async () => window.dispatchEvent(new Event("focus")));
    holdLookups = true;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(previous);
    await act(async () => button("Retry limits").click());
    await act(async () => button("Confirm email").click());
    await act(async () => {
      const field = host.querySelector<HTMLInputElement>('input[aria-label="Verification code"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "123");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    currentQuota = {
      ...exhausted,
      email: change === "replacement" ? "replacement@example.com" : exhausted.email,
      verification_pending: change !== "expired",
    };
    await act(async () => revalidation!({ rate_limit: currentQuota }));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => button("Get 50 more improvements?").click());
    if (change === "replacement") {
      expect(host.querySelector(".email-bonus-address")?.textContent).toBe(
        "replacement@example.com",
      );
      expect(
        host.querySelector<HTMLInputElement>('input[aria-label="Verification code"]')?.value,
      ).toBe("");
    } else expect(host.querySelector('input[aria-label="Email"]')).not.toBeNull();
  },
);

it.each([
  ["popup", "replacement"],
  ["sidepanel", "replacement"],
  ["popup", "expired"],
  ["sidepanel", "expired"],
  ["popup", "confirmed"],
  ["sidepanel", "confirmed"],
] as const)(
  "reconciles a newer %s draft for %s after observing its dismissed owner",
  async (viewMode, outcome) => {
    const first = delayEmailSend();
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => button("Get 50 more improvements?").click());
    await act(async () => button("Change email").click());
    await enterEmail("first@example.com");
    await submitEmailForm();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    const firstPending = {
      ...exhausted,
      email: "first@example.com",
      verification_resend_at: "2027-01-02T00:00:00Z",
    };
    currentQuota = firstPending;
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => button("Get 50 more improvements?").click());
    await act(async () => button("Change email").click());
    await enterEmail("second@example.com");
    currentQuota =
      outcome === "confirmed"
        ? confirmed
        : {
            ...firstPending,
            verification_pending: outcome !== "expired",
            verification_resend_at:
              outcome === "expired" ? firstPending.verification_resend_at : "2027-01-02T00:02:00Z",
          };
    await act(async () => window.dispatchEvent(new Event("focus")));
    if (outcome === "expired") {
      // Same-identity inactivity may be this still-unsettled local send's cleanup.
      // Retain the email draft rather than treating it as invalid code entry.
      expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.value).toBe(
        "second@example.com",
      );
      await act(async () => first.succeed(firstPending));
      expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.value).toBe(
        "second@example.com",
      );
      return;
    }
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => first.succeed(firstPending));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    if (outcome !== "confirmed") {
      await act(async () => button("Get 50 more improvements?").click());
      expect(host.querySelector(".email-bonus-address")?.textContent).toBe("first@example.com");
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    }
  },
);

it.each([
  ["popup", "before"],
  ["sidepanel", "before"],
  ["popup", "after"],
  ["sidepanel", "after"],
] as const)(
  "keeps a newer %s error when the dismissed send fails %s that outcome",
  async (viewMode, failureOrder) => {
    const first = delayEmailSend();
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => button("Get 50 more improvements?").click());
    await act(async () => button("Change email").click());
    await enterEmail("first@example.com");
    await submitEmailForm();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    await act(async () => button("Get 50 more improvements?").click());
    await act(async () => button("Change email").click());
    await enterEmail("second@example.com");
    const second = delayEmailSend();
    await submitEmailForm();
    currentQuota = {
      ...exhausted,
      email: "first@example.com",
      verification_resend_at: "2027-01-02T00:00:00Z",
    };
    await act(async () => window.dispatchEvent(new Event("focus")));
    if (failureOrder === "before") await act(async () => first.fail("First delivery failed"));
    await act(async () => second.fail("Second delivery refused"));
    if (failureOrder === "after") await act(async () => first.fail("First delivery failed"));
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.value).toBe(
      "second@example.com",
    );
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Second delivery refused");
    // A's delivery failure clears the digest but retains this local identity.
    currentQuota = { ...currentQuota, verification_pending: false };
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.value).toBe(
      "second@example.com",
    );
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Second delivery refused");
    currentQuota = { ...currentQuota, verification_resend_at: "2027-01-03T00:00:00Z" };
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  },
);

it.each(["popup", "sidepanel"] as const)(
  "retires an untouched automatic %s code form when its challenge expires",
  async (viewMode) => {
    await act(async () => root.render(<App viewMode={viewMode} initialQuota={exhausted} />));
    expect(host.querySelector('input[aria-label="Verification code"]')).not.toBeNull();
    currentQuota = { ...exhausted, verification_pending: false };
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => button("Get 50 more improvements?").click());
    expect(host.querySelector('input[aria-label="Email"]')).not.toBeNull();
  },
);

it.each([
  ["popup", "accepted"],
  ["sidepanel", "accepted"],
  ["popup", "external"],
  ["sidepanel", "external"],
  ["popup", "confirmed"],
  ["sidepanel", "confirmed"],
] as const)(
  "preserves the newer %s %s outcome against a dismissed send reply",
  async (viewMode, outcome) => {
    const first = delayEmailSend();
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => button("Get 50 more improvements?").click());
    await act(async () => button("Change email").click());
    await enterEmail("first@example.com");
    await submitEmailForm();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    await act(async () => button("Get 50 more improvements?").click());
    await act(async () => button("Change email").click());
    await enterEmail("second@example.com");
    const second = delayEmailSend();
    await submitEmailForm();
    const firstPending = {
      ...exhausted,
      email: "first@example.com",
      verification_resend_at: "2027-01-02T00:00:00Z",
    };
    currentQuota =
      outcome === "confirmed"
        ? confirmed
        : {
            ...exhausted,
            email: outcome === "accepted" ? "second@example.com" : "external@example.com",
            verification_resend_at: "2027-01-02T00:02:00Z",
          };
    await act(async () => window.dispatchEvent(new Event("focus")));
    if (outcome === "accepted") {
      expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.readOnly).toBe(
        true,
      );
      await act(async () => second.succeed());
    } else expect(host.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => first.succeed(firstPending));
    if (outcome === "confirmed") {
      expect(host.querySelector('[role="dialog"]')).toBeNull();
      expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("50/100");
    } else {
      if (outcome === "external")
        await act(async () => button("Get 50 more improvements?").click());
      expect(host.querySelector(".email-bonus-address")?.textContent).toBe(
        outcome === "accepted" ? "second@example.com" : "external@example.com",
      );
    }
  },
);

it("keeps a precommit rejected send's previous challenge but releases its intent", async () => {
  const send = delayEmailSend();
  await act(async () => root.render(<App />));
  await act(async () => button("Get 50 more improvements?").click());
  await act(async () => button("Change email").click());
  await enterEmail("new@example.com");
  await submitEmailForm();
  await act(async () => send.fail());
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.value).toBe(
    "new@example.com",
  );
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("Delivery failed");
  currentQuota = {
    ...exhausted,
    email: "new@example.com",
    verification_resend_at: "2027-01-02T00:00:00Z",
  };
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(host.querySelector('[role="dialog"]')).toBeNull();
});

it("retires an owned form when its send reply observes an external challenge", async () => {
  const send = delayEmailSend();
  await act(async () => root.render(<App />));
  await act(async () => button("Get 50 more improvements?").click());
  await act(async () => button("Change email").click());
  await enterEmail("new@example.com");
  await submitEmailForm();
  currentQuota = {
    ...exhausted,
    email: "external@example.com",
    verification_resend_at: "2027-01-02T00:00:00Z",
  };
  await act(async () => send.succeed());
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  await act(async () => button("Get 50 more improvements?").click());
  expect(host.querySelector(".email-bonus-address")?.textContent).toBe("external@example.com");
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

it.each([
  ["popup", "service"],
  ["sidepanel", "service"],
  ["popup", "quota"],
  ["sidepanel", "quota"],
] as const)(
  "keeps a later Improve error when confirmation settles in %s (%s)",
  async (viewMode, failure) => {
    const previous = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      if ((raw as { type: string }).type === "IMPROVE_REQUEST")
        return {
          type: "IMPROVE_ERROR",
          error: {
            kind: "api",
            status: failure === "quota" ? 429 : 503,
            detail:
              failure === "quota" ? "Monthly improvement quota exhausted" : "Provider unavailable",
          },
        };
      return previous(raw);
    });
    currentQuota = { ...exhausted, exhausted: false, pending_improvements: 1 };
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => {
      const field = host.querySelector<HTMLTextAreaElement>(".original-textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        field,
        "Resolve an earlier quota error",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    currentQuota = exhausted;
    await act(async () => host.querySelector<HTMLButtonElement>(".btn-improve")!.click());
    expect(host.querySelector(".error-toast.error-rate-limit")).not.toBeNull();
    await startConfirmation();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    currentQuota = confirmed;
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () => {
      const field = host.querySelector<HTMLTextAreaElement>(".original-textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        field,
        "Improve after server confirmation",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    if (failure === "quota")
      currentQuota = { ...confirmed, remaining: 0, per_day_remaining: 0, exhausted: true };
    await act(async () => host.querySelector<HTMLButtonElement>(".btn-improve")!.click());
    const message = host.querySelector(".error-toast-message")?.textContent;
    expect(message).toBeTruthy();
    await act(async () => finishConfirmation(confirmed));
    expect(host.querySelector(".error-toast-message")?.textContent).toBe(message);
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain(
      failure === "quota" ? "0/100" : "50/100",
    );
  },
);

it.each(["popup", "sidepanel"] as const)(
  "clears only a quota error resolved by its confirmation in %s",
  async (viewMode) => {
    currentQuota = { ...exhausted, exhausted: false, pending_improvements: 1 };
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => {
      const field = host.querySelector<HTMLTextAreaElement>(".original-textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        field,
        "Retry a reserved allowance",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    currentQuota = exhausted;
    await act(async () => host.querySelector<HTMLButtonElement>(".btn-improve")!.click());
    expect(host.querySelector(".error-toast.error-rate-limit")).not.toBeNull();
    await startConfirmation();
    await act(async () => finishConfirmation(confirmed));
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("50/100");
    expect(host.querySelector(".error-toast")).toBeNull();
  },
);

it.each(["popup", "sidepanel"] as const)(
  "waits for renewed capacity before clearing an owned quota error in %s",
  async (viewMode) => {
    currentQuota = { ...exhausted, exhausted: false, pending_improvements: 1 };
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => {
      const field = host.querySelector<HTMLTextAreaElement>(".original-textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        field,
        "Resolve the prior quota refusal",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    currentQuota = exhausted;
    await act(async () => host.querySelector<HTMLButtonElement>(".btn-improve")!.click());
    const message = host.querySelector(".error-toast-message")?.textContent;
    expect(message).toBeTruthy();
    await startConfirmation();
    currentQuota = { ...exhausted, next_reset_at: "2027-02-15T21:00:00Z" };
    await act(async () => window.dispatchEvent(new Event("focus")));
    holdLookups = true;
    await act(async () => finishConfirmation(confirmed));
    expect(host.querySelector(".error-toast-message")?.textContent).toBe(message);
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("0/50");
    await act(async () =>
      revalidation!({
        rate_limit: {
          ...confirmed,
          next_reset_at: currentQuota.next_reset_at,
        },
      }),
    );
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("50/100");
    expect(host.querySelector(".error-toast")).toBeNull();
  },
);

it("retains both error owners when confirmations settle in reverse order", async () => {
  const enterOriginal = async (value: string) => {
    await act(async () => {
      const field = host.querySelector<HTMLTextAreaElement>(".original-textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        field,
        value,
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  currentQuota = { ...exhausted, exhausted: false, pending_improvements: 1 };
  await act(async () => root.render(<App viewMode="sidepanel" />));
  await enterOriginal("First quota error");
  currentQuota = exhausted;
  await act(async () => host.querySelector<HTMLButtonElement>(".btn-improve")!.click());
  await startConfirmation();
  const finishFirst = finishConfirmation;
  await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
  const nextReset = "2027-02-15T21:00:00Z";
  currentQuota = {
    ...exhausted,
    next_reset_at: nextReset,
    exhausted: false,
    pending_improvements: 1,
  };
  await act(async () => window.dispatchEvent(new Event("focus")));
  await enterOriginal("Second quota error");
  currentQuota = { ...exhausted, next_reset_at: nextReset };
  await act(async () => host.querySelector<HTMLButtonElement>(".btn-improve")!.click());
  expect(host.querySelector(".error-toast.error-rate-limit")).not.toBeNull();
  await startConfirmation();
  holdLookups = true;
  await act(async () => finishConfirmation(confirmed));
  await act(async () => finishFirst(confirmed));
  expect(host.querySelector(".error-toast.error-rate-limit")).not.toBeNull();
  await act(async () => revalidation!({ rate_limit: { ...confirmed, next_reset_at: nextReset } }));
  expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("50/100");
  expect(host.querySelector(".error-toast")).toBeNull();
});

it.each([
  ["popup", "request"],
  ["sidepanel", "request"],
  ["popup", "confirmation"],
  ["sidepanel", "confirmation"],
] as const)(
  "keeps healthy guest checkout after %s email %s replaces a pending read",
  async (viewMode, operation) => {
    const previous = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      if ((raw as { type: string }).type === "AUTH_STATUS")
        return {
          enabled: true,
          signedIn: false,
          pending: false,
          purchaseUrl: "https://portal.test/ru/products/prompt_optimizer",
        };
      return previous(raw);
    });
    const send = operation === "request" ? delayEmailSend() : null;
    await act(async () => root.render(<App viewMode={viewMode} />));
    expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
    if (send) {
      await act(async () => button("Get 50 more improvements?").click());
      await act(async () => button("Change email").click());
      await enterEmail("new@example.com");
      await submitEmailForm();
    } else await startConfirmation();
    holdLookups = true;
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
    await act(async () => {
      if (send) send.succeed({ ...exhausted, email: "new@example.com" });
      else finishConfirmation(confirmed);
    });
    if (send) await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
  },
);

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    (["pending", "inactive", "other address", "confirmed"] as const).map((replacement) => ({
      viewMode,
      replacement,
    })),
  ),
)(
  "keeps an edited failed-delivery draft when cleanup is first observed afterward in $viewMode before $replacement",
  async ({ viewMode, replacement }) => {
    currentQuota = { ...exhausted, email: undefined, verification_pending: false };
    const send = delayEmailSend();
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => button("Get 50 more improvements?").click());
    await enterEmail("failed@example.com");
    await submitEmailForm();
    await act(async () => send.fail("API 503: Could not deliver email"));
    await enterEmail("corrected@example.com");
    currentQuota = {
      ...currentQuota,
      email: "failed@example.com",
      verification_resend_at: "2027-01-02T00:00:00Z",
    };
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.value).toBe(
      "corrected@example.com",
    );
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "API 503: Could not deliver email",
    );
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.value).toBe(
      "corrected@example.com",
    );
    currentQuota =
      replacement === "confirmed"
        ? confirmed
        : {
            ...currentQuota,
            email: replacement === "other address" ? "external@example.com" : "failed@example.com",
            verification_pending: replacement === "pending",
            verification_resend_at: "2027-01-03T00:00:00Z",
          };
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  },
);

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    [false, true].map((metadataOnly) => ({ viewMode, metadataOnly })),
  ),
)(
  "attributes a newer accepted same-address reply to its own form in $viewMode (metadataOnly=$metadataOnly)",
  async ({ viewMode, metadataOnly }) => {
    currentQuota = { ...exhausted, email: undefined, verification_pending: false };
    const first = delayEmailSend();
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => button("Get 50 more improvements?").click());
    await enterEmail("same@example.com");
    await submitEmailForm();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    await act(async () => button("Get 50 more improvements?").click());
    await enterEmail("same@example.com");
    const second = delayEmailSend();
    await submitEmailForm();
    if (metadataOnly) {
      currentQuota = { ...currentQuota };
      await act(async () => window.dispatchEvent(new Event("focus")));
    }
    currentQuota = {
      ...currentQuota,
      email: "same@example.com",
      verification_pending: true,
      verification_resend_at: "2027-01-02T00:00:00Z",
    };
    await act(async () => second.succeed());
    expect(
      host.querySelector<HTMLInputElement>('input[aria-label="Verification code"]'),
    ).not.toBeNull();
    expect(host.querySelector(".email-bonus-address")?.textContent).toBe("same@example.com");
    await act(async () => first.fail("API 429: Please wait"));
    expect(
      host.querySelector<HTMLInputElement>('input[aria-label="Verification code"]'),
    ).not.toBeNull();
    expect(host.querySelector('[role="alert"]')).toBeNull();
  },
);

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    (["before", "after"] as const).flatMap((lookupOrder) =>
      (["same form", "reopened", "dismissed pending"] as const).map((form) => ({
        viewMode,
        lookupOrder,
        form,
      })),
    ),
  ),
)(
  "keeps a corrected $viewMode address when earlier delivery cleanup arrives $lookupOrder retry rejection ($form)",
  async ({ viewMode, lookupOrder, form }) => {
    currentQuota = { ...exhausted, email: undefined, verification_pending: false };
    const first = delayEmailSend();
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => button("Get 50 more improvements?").click());
    await enterEmail("failed@example.com");
    await submitEmailForm();
    if (form !== "dismissed pending")
      await act(async () => first.fail("API 503: Could not deliver email"));
    if (form !== "same form") {
      await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
      await act(async () => button("Get 50 more improvements?").click());
    }
    await enterEmail("corrected@example.com");
    const retry = delayEmailSend();
    await submitEmailForm();
    if (form === "dismissed pending")
      await act(async () => first.fail("API 503: Could not deliver email"));
    const cooldown = "API 429: Please wait 60 seconds";
    if (lookupOrder === "after") await act(async () => retry.fail(cooldown));
    currentQuota = {
      ...currentQuota,
      email: "failed@example.com",
      verification_resend_at: "2027-01-02T00:00:00Z",
    };
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.value).toBe(
      "corrected@example.com",
    );
    if (lookupOrder === "before") await act(async () => retry.fail(cooldown));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(cooldown);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.value).toBe(
      "corrected@example.com",
    );
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(cooldown);
  },
);

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    (["before", "after"] as const).map((failureOrder) => ({ viewMode, failureOrder })),
  ),
)(
  "retires earlier failed cleanup after an accepted replacement in $viewMode (failure=$failureOrder)",
  async ({ viewMode, failureOrder }) => {
    currentQuota = { ...exhausted, email: undefined, verification_pending: false };
    const first = delayEmailSend();
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => button("Get 50 more improvements?").click());
    await enterEmail("failed@example.com");
    await submitEmailForm();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    await act(async () => button("Get 50 more improvements?").click());
    await enterEmail("accepted@example.com");
    const second = delayEmailSend();
    await submitEmailForm();
    if (failureOrder === "before") await act(async () => first.fail("API 503: Delivery failed"));
    currentQuota = {
      ...currentQuota,
      email: "accepted@example.com",
      verification_pending: true,
      verification_resend_at: "2027-01-02T00:00:00Z",
    };
    await act(async () => second.succeed());
    if (failureOrder === "after") await act(async () => first.fail("API 503: Delivery failed"));
    expect(
      host.querySelector<HTMLInputElement>('input[aria-label="Verification code"]'),
    ).not.toBeNull();
    await act(async () => button("Change email").click());
    await enterEmail("draft@example.com");
    currentQuota = {
      ...currentQuota,
      email: "failed@example.com",
      verification_pending: false,
      verification_resend_at: "2027-01-03T00:00:00Z",
    };
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  },
);

it.each(["popup", "sidepanel"] as const)(
  "freezes failed cleanup identity while its %s form is dismissed",
  async (viewMode) => {
    currentQuota = { ...exhausted, email: undefined, verification_pending: false };
    const first = delayEmailSend();
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => button("Get 50 more improvements?").click());
    await enterEmail("failed@example.com");
    await submitEmailForm();
    await act(async () => first.fail("API 503: Delivery failed"));
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    currentQuota = {
      ...currentQuota,
      email: "failed@example.com",
      verification_resend_at: "2027-01-02T00:00:00Z",
    };
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () => button("Get 50 more improvements?").click());
    await enterEmail("draft@example.com");
    const retry = delayEmailSend();
    await submitEmailForm();
    await act(async () => retry.fail("API 429: Please wait"));
    currentQuota = { ...currentQuota, verification_resend_at: "2027-01-03T00:00:00Z" };
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  },
);

const deliveryOrders = [
  ["delivery", "retry", "lookup"],
  ["delivery", "lookup", "retry"],
  ["retry", "delivery", "lookup"],
  ["retry", "lookup", "delivery"],
  ["lookup", "delivery", "retry"],
  ["lookup", "retry", "delivery"],
] as const;
it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    deliveryOrders.map((order) => ({ viewMode, order })),
  ),
)("keeps an email draft through $viewMode cleanup order $order", async ({ viewMode, order }) => {
  currentQuota = { ...exhausted, email: undefined, verification_pending: false };
  const first = delayEmailSend();
  await act(async () => root.render(<App viewMode={viewMode} />));
  await act(async () => button("Get 50 more improvements?").click());
  await enterEmail("first@example.com");
  await submitEmailForm();
  await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
  currentQuota = {
    ...currentQuota,
    email: "first@example.com",
    verification_pending: true,
    verification_resend_at: "2027-01-02T00:00:00Z",
  };
  await act(async () => window.dispatchEvent(new Event("focus")));
  await act(async () => button("Get 50 more improvements?").click());
  await act(async () => button("Change email").click());
  await enterEmail("second@example.com");
  const second = delayEmailSend();
  await submitEmailForm();
  currentQuota = { ...currentQuota, verification_pending: false };
  for (const event of order) {
    await act(async () => {
      if (event === "delivery") first.fail("API 503: Delivery failed");
      else if (event === "retry") second.fail("API 429: Please wait");
      else window.dispatchEvent(new Event("focus"));
    });
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.value).toBe(
      "second@example.com",
    );
  }
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("API 429: Please wait");
});

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    [0, 4].map((remaining) => ({ viewMode, remaining })),
  ),
)(
  "keeps an unsent $viewMode draft when dismissed cleanup is observed before its error (remaining=$remaining)",
  async ({ viewMode, remaining }) => {
    currentQuota = { ...exhausted, email: undefined, verification_pending: false };
    const first = delayEmailSend();
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => button("Get 50 more improvements?").click());
    await enterEmail("first@example.com");
    await submitEmailForm();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    currentQuota = {
      ...currentQuota,
      email: "first@example.com",
      verification_pending: true,
      verification_resend_at: "2027-01-02T00:00:00Z",
      remaining,
      per_day_remaining: remaining,
      exhausted: remaining === 0,
    };
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () =>
      button(remaining ? "Confirm email" : "Get 50 more improvements?").click(),
    );
    await act(async () => button("Change email").click());
    await enterEmail("draft@example.com");
    currentQuota = { ...currentQuota, verification_pending: false };
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.value).toBe(
      "draft@example.com",
    );
    await act(async () => first.fail("API 503: Delivery failed"));
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.value).toBe(
      "draft@example.com",
    );
  },
);

it.each(["popup", "sidepanel"] as const)(
  "retires invalid %s code entry when own resend cleanup arrives while sending",
  async (viewMode) => {
    currentQuota = { ...exhausted, verification_resend_at: "1970-01-01T00:00:00Z" };
    const send = delayEmailSend();
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => button("Get 50 more improvements?").click());
    await act(async () => {
      const code = host.querySelector<HTMLInputElement>('input[aria-label="Verification code"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(code, "123");
      code.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Send a new code").click());
    currentQuota = { ...currentQuota, verification_pending: false };
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(
      host.querySelector<HTMLInputElement>('input[aria-label="Verification code"]'),
    ).toBeNull();
    await act(async () => send.fail("API 503: Delivery failed"));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  },
);

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    [false, true].map((metadataOnly) => ({ viewMode, metadataOnly })),
  ),
)(
  "uses a different-address snapshot in an earlier $viewMode reply as an observation of the newer send (metadataOnly=$metadataOnly)",
  async ({ viewMode, metadataOnly }) => {
    currentQuota = { ...exhausted, email: undefined, verification_pending: false };
    const first = delayEmailSend();
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => button("Get 50 more improvements?").click());
    await enterEmail("first@example.com");
    await submitEmailForm();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    await act(async () => button("Get 50 more improvements?").click());
    await enterEmail("second@example.com");
    const second = delayEmailSend();
    await submitEmailForm();
    if (metadataOnly) await act(async () => window.dispatchEvent(new Event("focus")));
    currentQuota = {
      ...currentQuota,
      email: "second@example.com",
      verification_pending: true,
      verification_resend_at: "2027-01-02T00:00:00Z",
    };
    await act(async () => first.succeed());
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Email"]')?.value).toBe(
      "second@example.com",
    );
    await act(async () => second.succeed());
    expect(
      host.querySelector<HTMLInputElement>('input[aria-label="Verification code"]'),
    ).not.toBeNull();
    expect(host.querySelector(".email-bonus-address")?.textContent).toBe("second@example.com");
  },
);

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    (["older first", "newer first"] as const).flatMap((replyOrder) =>
      [false, true].map((externalReplacement) => ({ viewMode, replyOrder, externalReplacement })),
    ),
  ),
)(
  "uses the known deadline to reconcile a same-address resend in $viewMode ($replyOrder, external=$externalReplacement)",
  async ({ viewMode, replyOrder, externalReplacement }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-01T00:00:00Z"));
    currentQuota = { ...exhausted, email: undefined, verification_pending: false };
    const first = delayEmailSend();
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => button("Get 50 more improvements?").click());
    await enterEmail("same@example.com");
    await submitEmailForm();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    currentQuota = {
      ...currentQuota,
      email: "same@example.com",
      verification_pending: true,
      verification_resend_at: "2027-01-01T00:01:00Z",
    };
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () => vi.advanceTimersByTimeAsync(60_001));
    await act(async () => button("Get 50 more improvements?").click());
    await act(async () => {
      const field = host.querySelector<HTMLInputElement>('input[aria-label="Verification code"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "123");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const second = delayEmailSend();
    await act(async () => button("Send a new code").click());
    currentQuota = { ...currentQuota, verification_resend_at: "2027-01-01T00:02:00Z" };
    await act(async () => (replyOrder === "older first" ? first.succeed() : second.succeed()));
    expect(
      host.querySelector<HTMLInputElement>('input[aria-label="Verification code"]'),
    ).not.toBeNull();
    if (externalReplacement) {
      currentQuota = { ...currentQuota, verification_resend_at: "2027-01-01T00:03:00Z" };
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(host.querySelector('[role="dialog"]')).toBeNull();
      await act(async () => (replyOrder === "older first" ? second.succeed() : first.succeed()));
      expect(host.querySelector('[role="dialog"]')).toBeNull();
      return;
    }
    await act(async () => (replyOrder === "older first" ? second.succeed() : first.succeed()));
    expect(
      host.querySelector<HTMLInputElement>('input[aria-label="Verification code"]')?.value,
    ).toBe("");
    expect(host.querySelector(".email-bonus-address")?.textContent).toBe("same@example.com");
    expect(host.querySelector('[role="alert"]')).toBeNull();
  },
);

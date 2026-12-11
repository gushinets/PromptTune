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

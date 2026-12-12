import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { App } from "../entrypoints/popup/App";

const paid = {
  quota_source: "paid",
  remaining: 12,
  total: 15,
  per_day_remaining: 12,
  per_day_total: 15,
  per_minute_remaining: 10,
  per_minute_total: 10,
};
const installation = {
  ...paid,
  quota_source: "installation",
  paid_capability_absent: true,
  paid_access_status: "absent",
  remaining: 4,
  total: 50,
  per_day_remaining: 4,
  per_day_total: 50,
};
const signedIn = {
  enabled: true,
  signedIn: true,
  userId: "buyer",
  pending: false,
  purchaseUrl: "https://portal.test/ru/products/prompt_optimizer",
};
let root: Root, host: HTMLDivElement;
function button(label: string) {
  const result = [...host.querySelectorAll("button")].find((item) =>
    item.textContent?.includes(label),
  );
  if (!result) throw new Error(`Missing ${label}`);
  return result;
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(browser.runtime.getManifest).mockReturnValue({ version: "0.1.0" } as ReturnType<
    typeof browser.runtime.getManifest
  >);
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    installation_id: "i",
    audience_mode: "ai",
    library: [],
  });
  vi.mocked(browser.storage.session.get).mockResolvedValue({
    optimizer_browser_session: "session",
  });
  vi.mocked(browser.tabs.query).mockResolvedValue([]);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    ["click", "focus"].map((trigger) => ({ viewMode, trigger })),
  ),
)(
  "revokes paid freshness after $trigger session loss and fences earlier reads in $viewMode",
  async ({ viewMode, trigger }) => {
    let status = signedIn;
    let reads = 0;
    let finishOldRead!: (value: unknown) => void;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") return status;
      if (type === "GET_LIMITS") {
        if (++reads === 2 && trigger === "focus")
          return new Promise((resolve) => {
            finishOldRead = resolve;
          });
        return { rate_limit: paid };
      }
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("12/15");
    status = { ...signedIn, signedIn: false };
    await act(async () => {
      if (trigger === "click") button("Buy Prompt Optimizer package").click();
      else window.dispatchEvent(new Event("focus"));
    });
    expect(host.textContent).toContain("Sign in required");
    expect(browser.tabs.create).not.toHaveBeenCalled();
    expect(host.querySelector(".rate-limit-badge")?.textContent).not.toContain("12/15");
    if (trigger === "focus") await act(async () => finishOldRead({ rate_limit: paid }));
    expect(host.querySelector(".rate-limit-badge")?.textContent).not.toContain("12/15");
    status = signedIn;
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("12/15");
    expect(host.textContent).toContain("Available: 12 · Purchased: 15");
  },
);

it.each(["popup", "sidepanel"] as const)(
  "keeps installation quota usable after guest status in %s",
  async (viewMode) => {
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") return { ...signedIn, signedIn: false, userId: undefined };
      if (type === "GET_LIMITS") return { rate_limit: installation };
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("4/50");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
  },
);

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    [false, true].flatMap((hasInstallation) =>
      ["paid", "installation"].map((returnedSource) => ({
        viewMode,
        hasInstallation,
        returnedSource,
      })),
    ),
  ),
)(
  "fences pre-loss $returnedSource publication with installation=$hasInstallation in $viewMode without losing independent quota",
  async ({ viewMode, hasInstallation, returnedSource }) => {
    let holdReads = !hasInstallation;
    let finishStatus!: (value: unknown) => void;
    let finishLimits!: (value: unknown) => void;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") {
        if (holdReads)
          return new Promise((resolve) => {
            finishStatus = resolve;
          });
        return signedIn;
      }
      if (type === "GET_LIMITS") {
        if (holdReads)
          return new Promise((resolve) => {
            finishLimits = resolve;
          });
        return { rate_limit: hasInstallation ? installation : paid };
      }
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    if (hasInstallation) {
      expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("4/50");
      holdReads = true;
      await act(async () => window.dispatchEvent(new Event("focus")));
    }
    await act(async () => finishStatus({ ...signedIn, signedIn: false }));
    await act(async () =>
      finishLimits({ rate_limit: returnedSource === "paid" ? paid : installation }),
    );
    expect(host.querySelector(".rate-limit-badge")?.textContent).not.toContain("12/15");
    if (hasInstallation || returnedSource === "installation") {
      expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("4/50");
      expect(host.querySelector(".rate-limit-badge")?.getAttribute("title")).not.toMatch(
        /unavailable/i,
      );
    }
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "AUTH_STATUS") return signedIn;
      if (type === "GET_LIMITS") return { rate_limit: paid };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      return { ok: true };
    });
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("12/15");
    expect(host.textContent).toContain("Available: 12 · Purchased: 15");
  },
);

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    [false, true].flatMap((hasInstallation) =>
      (["paid", "installation"] as const).flatMap((staleSource) =>
        [false, true].map((recheckFails) => ({
          viewMode,
          hasInstallation,
          staleSource,
          recheckFails,
        })),
      ),
    ),
  ),
)(
  "rechecks package after auth recovery in $viewMode (saved=$hasInstallation, stale=$staleSource, failure=$recheckFails)",
  async ({ viewMode, hasInstallation, staleSource, recheckFails }) => {
    vi.useFakeTimers();
    const guestQuota = { ...installation, remaining: 47, per_day_remaining: 47 };
    const purchased = {
      ...paid,
      remaining: 100,
      total: 100,
      per_day_remaining: 100,
      per_day_total: 100,
    };
    let failStatus = !hasInstallation;
    let holdLimits = !hasInstallation;
    const limits: ((value: unknown) => void)[] = [];
    let limitReads = 0;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") {
        if (failStatus) {
          failStatus = false;
          throw new Error("API 503: Account temporarily unavailable");
        }
        return signedIn;
      }
      if (type === "GET_LIMITS") {
        limitReads++;
        if (!holdLimits) return { rate_limit: guestQuota };
        return new Promise((resolve) => limits.push(resolve));
      }
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    if (hasInstallation) {
      expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("47/50");
      expect(host.textContent).toContain("No purchased package");
      failStatus = true;
      holdLimits = true;
      await act(async () => window.dispatchEvent(new Event("focus")));
    }
    expect(limits).toHaveLength(1);
    await act(async () =>
      limits[0]!({ rate_limit: staleSource === "paid" ? purchased : guestQuota }),
    );
    if (hasInstallation || staleSource === "installation")
      expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("47/50");
    const readsBeforeRecovery = limitReads;
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(limitReads).toBe(readsBeforeRecovery + 1);
    expect(limits).toHaveLength(2);
    expect(host.textContent).not.toContain("No purchased package");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    await act(async () => limits[1]!(recheckFails ? { ok: false } : { rate_limit: purchased }));
    if (recheckFails) {
      expect(host.textContent).toContain("Package data unavailable");
      expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
      const readsBeforeRetry = limitReads;
      await act(async () => button("Retry").click());
      expect(limitReads).toBe(readsBeforeRetry + 1);
      await act(async () => limits[2]!({ rate_limit: purchased }));
    }
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("100/100");
    expect(host.textContent).toContain("Available: 100 · Purchased: 100");
    expect(host.textContent).not.toContain("No purchased package");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
    const settledReads = limitReads;
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(limitReads).toBe(settledReads);
  },
);

it.each(["popup", "sidepanel"] as const)(
  "revalidates the account before retrying unavailable limits in %s",
  async (viewMode) => {
    vi.useFakeTimers();
    let statusReads = 0;
    let limitsReads = 0;
    let finishStatus!: (status: unknown) => void;
    let finishLimits!: (result: unknown) => void;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") {
        if (++statusReads <= 4) throw new Error("Account temporarily unavailable");
        return new Promise((resolve) => {
          finishStatus = resolve;
        });
      }
      if (type === "GET_LIMITS") {
        if (++limitsReads === 1) return { rate_limit: installation };
        return new Promise((resolve) => {
          finishLimits = resolve;
        });
      }
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(statusReads).toBe(4);
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("4/50");
    await act(async () => button("Retry limits").click());
    expect(statusReads).toBe(5);
    expect(limitsReads).toBe(1);
    await act(async () => finishStatus(signedIn));
    expect(limitsReads).toBe(2);
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    await act(async () => finishLimits({ rate_limit: paid }));
    expect(host.textContent).toContain("Available: 12 · Purchased: 15");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
  },
);

it.each(["popup", "sidepanel"] as const)(
  "recovers independent limits on demand while account status is still unavailable in %s",
  async (viewMode) => {
    vi.useFakeTimers();
    let quotaAvailable = false;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") throw new Error("Account temporarily unavailable");
      if (type === "GET_LIMITS")
        return quotaAvailable ? { rate_limit: installation } : { ok: false };
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(host.querySelector(".rate-limit-badge")?.textContent).not.toContain("4/50");
    quotaAvailable = true;
    await act(async () => button("Retry limits").click());
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("4/50");
    expect(host.textContent).toContain("Account temporarily unavailable");
    expect(host.textContent).not.toContain("No purchased package");
  },
);

it.each(["popup", "sidepanel"] as const)(
  "shows the installation debit and email bonus after paid access is revoked in %s",
  async (viewMode) => {
    vi.useFakeTimers();
    let accountAvailable = true;
    let paidAccess = true;
    let remaining = 1;
    const installationQuota = () => ({
      ...installation,
      remaining,
      per_day_remaining: remaining,
      exhausted: remaining === 0,
      bonus_claimed: false,
      email_verified: false,
    });
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") {
        if (!accountAvailable) return { ...signedIn, signedIn: false, sessionUnavailable: true };
        return signedIn;
      }
      if (type === "GET_LIMITS") return { rate_limit: paidAccess ? paid : installationQuota() };
      if (type === "IMPROVE_REQUEST") {
        remaining--;
        return {
          request_id: "installation-result",
          improved_text: "Delivered installation result",
          rate_limit: installationQuota(),
        };
      }
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    const badge = () => host.querySelector(".rate-limit-badge")?.textContent;
    expect(badge()).toContain("12/15");
    accountAvailable = false;
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(badge()).not.toContain("12/15");

    paidAccess = false;
    await act(async () => vi.advanceTimersByTimeAsync(50_000));
    expect(badge()).toContain("1/50");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    expect(host.textContent).not.toContain("No purchased package");
    await act(async () => {
      const field = host.querySelector<HTMLTextAreaElement>(".original-textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        field,
        "Use the remaining installation improvement",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>(".btn-improve")!.click());
    expect(host.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe(
      "Delivered installation result",
    );
    expect(badge()).toContain("0/50");
    expect(button("Get 50 more improvements?")).toBeDefined();
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    expect(browser.tabs.create).not.toHaveBeenCalled();

    accountAvailable = true;
    await act(async () => button("Retry limits").click());
    expect(host.textContent).toContain("No purchased package");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
  },
);

it.each(["popup", "sidepanel"] as const)(
  "retries the installation quota while a hidden paid snapshot and account outage remain in %s",
  async (viewMode) => {
    vi.useFakeTimers();
    let accountAvailable = true;
    let quotaReads = 0;
    let finishRetry: ((value: unknown) => void) | undefined;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") {
        if (!accountAvailable) return { ...signedIn, signedIn: false, sessionUnavailable: true };
        return signedIn;
      }
      if (type === "GET_LIMITS") {
        if (++quotaReads <= 2) return { rate_limit: paid };
        return new Promise((resolve) => {
          finishRetry = resolve;
        });
      }
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    accountAvailable = false;
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(host.querySelector(".rate-limit-badge")?.textContent).not.toContain("12/15");
    await act(async () => button("Retry limits").click());
    expect(finishRetry).toBeTypeOf("function");
    await act(async () => finishRetry!({ rate_limit: installation }));
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("4/50");
    expect(host.textContent).toContain("Account temporarily unavailable");
    expect(host.textContent).not.toContain("No purchased package");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
  },
);

it.each(["popup", "sidepanel"] as const)(
  "waits for pending account publication before recovering package in %s",
  async (viewMode) => {
    vi.useFakeTimers();
    let statusReads = 0;
    let limitReads = 0;
    let finishLimits!: (value: unknown) => void;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") {
        if (++statusReads === 1) throw new Error("Account unavailable");
        if (statusReads === 2) return { ...signedIn, signedIn: false, pending: true };
        return signedIn;
      }
      if (type === "GET_LIMITS") {
        if (++limitReads === 1) return { rate_limit: installation };
        return new Promise((resolve) => {
          finishLimits = resolve;
        });
      }
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(limitReads).toBe(1);
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(limitReads).toBe(2);
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    await act(async () => finishLimits({ rate_limit: paid }));
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("12/15");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
  },
);

it.each(["popup", "sidepanel"] as const)(
  "rechecks package after explicit reauthentication without focus in %s",
  async (viewMode) => {
    let status = signedIn;
    let limitReads = 0;
    let finishLimits!: (value: unknown) => void;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") return status;
      if (type === "AUTH_LOGIN") {
        status = signedIn;
        return { ok: true };
      }
      if (type === "GET_LIMITS") {
        if (++limitReads === 1) return { rate_limit: paid };
        return new Promise((resolve) => {
          finishLimits = resolve;
        });
      }
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    status = { ...signedIn, signedIn: false };
    await act(async () => button("Buy Prompt Optimizer package").click());
    expect(host.querySelector(".rate-limit-badge")?.textContent).not.toContain("12/15");
    await act(async () => button("Sign in again").click());
    expect(limitReads).toBe(2);
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    await act(async () =>
      finishLimits({ rate_limit: { ...paid, remaining: 9, per_day_remaining: 9 } }),
    );
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("9/15");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
  },
);

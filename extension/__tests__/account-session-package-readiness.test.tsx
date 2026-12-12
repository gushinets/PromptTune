import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { App } from "../entrypoints/popup/App";
import { AccountBoundary } from "../shared/account-boundary";
import { AUTH_EPOCH_KEY } from "../shared/portal-session";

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
const limitsRefusal = (status: number, authenticated = true) => ({
  type: "LIMITS_ERROR",
  error: {
    kind: "api",
    status,
    detail: "Limits unavailable",
    ...(authenticated ? { package_recheck_required: true } : {}),
  },
});
const sessionReplaced = { type: "LIMITS_ERROR", error: { kind: "session-replaced" } };
const countersRefused = {
  type: "LIMITS_ERROR",
  error: {
    kind: "api",
    status: 429,
    detail: "Too many requests",
    verified_paid_absence: true,
  },
};
let root: Root, host: HTMLDivElement;
function button(label: string) {
  const result = [...host.querySelectorAll("button")].find((item) =>
    item.textContent?.includes(label),
  );
  if (!result) throw new Error(`Missing ${label}`);
  return result;
}
function badge() {
  return host.querySelector(".rate-limit-badge")?.textContent;
}
async function submitImprove() {
  await act(async () => {
    const field = host.querySelector<HTMLTextAreaElement>(".original-textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      field,
      "Use the current improvement allowance",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => host.querySelector<HTMLButtonElement>(".btn-improve")!.click());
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
    (["replaced", "replaced twice", "aborted", "superseded"] as const).map((outcome) => ({
      viewMode,
      outcome,
    })),
  ),
)(
  "retries only the current replaced-token limits read in $viewMode ($outcome)",
  async ({ viewMode, outcome }) => {
    let first = true;
    const reads: ((value: unknown) => void)[] = [];
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "AUTH_STATUS") return signedIn;
      if (type === "GET_LIMITS") {
        if (first) {
          first = false;
          return { rate_limit: paid };
        }
        return new Promise((resolve) => reads.push(resolve));
      }
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    expect(badge()).toContain("12/15");
    await act(async () => window.dispatchEvent(new Event("focus")));
    if (outcome === "superseded") {
      await act(async () => window.dispatchEvent(new Event("focus")));
      await act(async () =>
        reads[1]!({ rate_limit: { ...paid, remaining: 9, per_day_remaining: 9 } }),
      );
    }
    await act(async () =>
      reads[0]!(
        outcome === "aborted"
          ? { type: "LIMITS_ERROR", error: { kind: "aborted" } }
          : sessionReplaced,
      ),
    );
    if (outcome === "aborted") {
      expect(reads).toHaveLength(1);
      expect(badge()).toContain("12/15");
    } else {
      expect(reads).toHaveLength(2);
      if (outcome !== "superseded") {
        expect(badge()).toContain("12/15");
        expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
        await act(async () =>
          reads[1]!(
            outcome === "replaced twice"
              ? sessionReplaced
              : { rate_limit: { ...paid, remaining: 9, per_day_remaining: 9 } },
          ),
        );
        expect(reads).toHaveLength(2);
      }
      if (outcome === "replaced twice") {
        expect(badge()).not.toContain("12/15");
        expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
      } else {
        expect(badge()).toContain("9/15");
        expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
      }
    }
  },
);

it.each(["popup", "sidepanel"] as const)(
  "offers an explicit retry of Improve after the same account receives a replacement token in %s",
  async (viewMode) => {
    let attempts = 0;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "AUTH_STATUS") return signedIn;
      if (type === "GET_LIMITS") return { rate_limit: paid };
      if (type === "IMPROVE_REQUEST")
        return ++attempts === 1
          ? { ...sessionReplaced, type: "IMPROVE_ERROR" }
          : { request_id: "retry", improved_text: "Retried improvement", rate_limit: paid };
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    await submitImprove();
    expect(attempts).toBe(1);
    expect(host.querySelector(".error-toast")?.textContent).toContain("Your session was refreshed");
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(badge()).toContain("12/15");
    await act(async () => host.querySelector<HTMLButtonElement>(".error-toast-retry")!.click());
    expect(attempts).toBe(2);
    expect(host.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe(
      "Retried improvement",
    );
  },
);

it("does not retry a replaced-token response after the view's account changed", async () => {
  let epoch = "first-account";
  vi.mocked(browser.storage.local.get).mockImplementation(async () => ({
    [AUTH_EPOCH_KEY]: epoch,
    installation_id: "i",
    audience_mode: "ai",
    library: [],
  }));
  const reads: ((value: unknown) => void)[] = [];
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
    const { type, account_epoch } = raw as { type: string; account_epoch?: string };
    if (type === "AUTH_STATUS") return signedIn;
    if (type === "GET_LIMITS") {
      expect(account_epoch).toBe("first-account");
      return new Promise((resolve) => reads.push(resolve));
    }
    return { ok: true };
  });
  await act(async () =>
    root.render(
      <AccountBoundary>
        <App />
      </AccountBoundary>,
    ),
  );
  expect(reads).toHaveLength(1);
  epoch = "second-account";
  await act(async () => reads[0]!(sessionReplaced));
  expect(reads).toHaveLength(1);
  expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
});

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    (
      [
        "empty",
        "previous paid",
        "exhausted paid",
        "previous ineligible",
        "account became unavailable",
      ] as const
    ).map((initial) => ({ initial, viewMode })),
  ),
)(
  "keeps the package observation separate from failed counters in $viewMode ($initial)",
  async ({ initial, viewMode }) => {
    let first = true;
    let auth = signedIn;
    let finish!: (value: unknown) => void;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "AUTH_STATUS") return auth;
      if (type === "GET_LIMITS") {
        if (first && initial !== "empty") {
          first = false;
          return {
            rate_limit:
              initial === "previous ineligible"
                ? {
                    ...installation,
                    paid_capability_absent: false,
                    paid_context_ineligible: true,
                  }
                : initial === "exhausted paid"
                  ? { ...paid, remaining: 0, per_day_remaining: 0 }
                  : paid,
          };
        }
        return new Promise((resolve) => {
          finish = resolve;
        });
      }
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    if (initial !== "empty") {
      if (initial === "account became unavailable")
        auth = { ...signedIn, signedIn: false, sessionUnavailable: true } as typeof signedIn;
      await act(async () => window.dispatchEvent(new Event("focus")));
    }
    await act(async () => finish(countersRefused));
    expect(badge()).not.toMatch(/12\/15|0\/50/);
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    if (initial === "account became unavailable") {
      expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
      expect(host.textContent).not.toContain("No purchased package");
    } else {
      expect(host.textContent).toContain("No purchased package");
      expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
      await act(async () => button("Buy Prompt Optimizer package").click());
      expect(browser.tabs.create).toHaveBeenCalledExactlyOnceWith({ url: signedIn.purchaseUrl });
    }
  },
);

it("blocks checkout during a new paid check while an installation-only retry is pending", async () => {
  let healthy = true;
  let first = true;
  const full: ((value: unknown) => void)[] = [];
  const independent: ((value: unknown) => void)[] = [];
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
    const { type, installation_only } = raw as { type: string; installation_only?: boolean };
    if (type === "AUTH_STATUS")
      return healthy ? signedIn : { ...signedIn, sessionUnavailable: true };
    if (type === "GET_LIMITS") {
      if (first) {
        first = false;
        return { rate_limit: paid };
      }
      return new Promise((resolve) => (installation_only ? independent : full).push(resolve));
    }
    return { ok: true };
  });
  await act(async () => root.render(<App />));
  healthy = false;
  await act(async () => window.dispatchEvent(new Event("focus")));
  healthy = true;
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(independent).toHaveLength(1);
  expect(full).toHaveLength(2);
  await act(async () => full[1]!(countersRefused));
  expect(independent).toHaveLength(2);
  expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(full).toHaveLength(3);
  expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
  await act(async () => independent[1]!({ rate_limit: installation }));
  expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
  await act(async () => full[2]!({ rate_limit: paid }));
  expect(badge()).toContain("12/15");
  expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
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
  "recovers an independent installation counter when the first paid response cannot publish in %s",
  async (viewMode) => {
    vi.useFakeTimers();
    let accountReady = false;
    const reads: boolean[] = [];
    const zero = {
      ...installation,
      remaining: 0,
      per_day_remaining: 0,
      exhausted: true,
      paid_capability_absent: undefined,
      paid_access_status: undefined,
    };
    let approvedImprove = false;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type, installation_only } = raw as { type: string; installation_only?: boolean };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") {
        return accountReady ? signedIn : { ...signedIn, signedIn: false, sessionUnavailable: true };
      }
      if (type === "GET_LIMITS") {
        reads.push(installation_only === true);
        if (installation_only) return { rate_limit: zero };
        return reads.length === 1 || accountReady ? { rate_limit: paid } : limitsRefusal(503);
      }
      if (type === "IMPROVE_REQUEST") {
        expect(installation_only).toBeUndefined();
        approvedImprove = true;
        return { request_id: "paid-result", improved_text: "Delivered", rate_limit: paid };
      }
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(badge()).toContain("Limits unavailable");
    expect(badge()).not.toContain("12/15");
    await act(async () => button("Retry limits").click());
    expect(reads).toEqual([false, true]);
    expect(badge()).toContain("0/50");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    expect(host.textContent).not.toContain("No purchased package");
    await submitImprove();
    expect(approvedImprove).toBe(true);
    expect(host.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe("Delivered");
    expect(badge()).toContain("0/50");
    accountReady = true;
    await act(async () => button("Retry limits").click());
    expect(reads.at(-1)).toBe(false);
    expect(badge()).toContain("12/15");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
  },
);

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    (["expired", "still signed in", "unmarked", "older reply"] as const).map((outcome) => ({
      viewMode,
      outcome,
    })),
  ),
)("handles a limits401 in $viewMode ($outcome)", async ({ viewMode, outcome }) => {
  vi.useFakeTimers();
  let statusReads = 0;
  let packageReads = 0;
  let finishOldRead: ((value: unknown) => void) | undefined;
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
    const { type, installation_only } = raw as { type: string; installation_only?: boolean };
    if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
    if (type === "AUTH_STATUS") {
      ++statusReads;
      return outcome === "expired" && statusReads > 1 ? { ...signedIn, signedIn: false } : signedIn;
    }
    if (type === "GET_LIMITS") {
      if (installation_only) return { rate_limit: installation };
      ++packageReads;
      if (packageReads === 1 || (outcome === "older reply" && packageReads === 3))
        return { rate_limit: paid };
      if (outcome === "older reply")
        return new Promise((resolve) => {
          finishOldRead = resolve;
        });
      return limitsRefusal(401, outcome !== "unmarked");
    }
    return { ok: true };
  });
  await act(async () => root.render(<App viewMode={viewMode} />));
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  if (outcome === "older reply") {
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () => finishOldRead!(limitsRefusal(401)));
    expect(statusReads).toBe(2);
    expect(badge()).toContain("12/15");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
    return;
  }
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(statusReads).toBe(outcome === "unmarked" ? 1 : 2);
  expect(packageReads).toBe(outcome === "still signed in" ? 3 : 2);
  expect(badge()).not.toContain("12/15");
  expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
  if (outcome === "expired") expect(host.textContent).toContain("Sign in required");
});

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    (["none", "paid", "failure", "revoked paid", "session outage"] as const).flatMap((newer) =>
      (["absent", "disabled", "ineligible"] as const).map((fallback) => ({
        viewMode,
        newer,
        fallback,
      })),
    ),
  ),
)(
  "uses a $fallback installation result in $viewMode unless paid proof is newer ($newer)",
  async ({ viewMode, newer, fallback }) => {
    const newerPaid = newer === "paid";
    let status: typeof signedIn & { sessionUnavailable?: boolean } = signedIn;
    let reads = 0;
    let finishImprove!: (value: unknown) => void;
    let finishRecheck!: (value: unknown) => void;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") return status;
      if (type === "GET_LIMITS") {
        if (++reads === 1) return { rate_limit: paid };
        if ((newerPaid || newer === "revoked paid") && reads === 2)
          return { rate_limit: { ...paid, remaining: 11, per_day_remaining: 11 } };
        if ((newer === "failure" && reads === 2) || (newer === "revoked paid" && reads === 3))
          return limitsRefusal(503);
        return new Promise((resolve) => {
          finishRecheck = resolve;
        });
      }
      if (type === "IMPROVE_REQUEST")
        return new Promise((resolve) => {
          finishImprove = resolve;
        });
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    await submitImprove();
    if (newer === "session outage")
      status = { ...signedIn, signedIn: false, sessionUnavailable: true };
    if (newer !== "none") await act(async () => window.dispatchEvent(new Event("focus")));
    if (newer === "revoked paid") {
      expect(badge()).toContain("11/15");
      await act(async () => window.dispatchEvent(new Event("focus")));
    }
    await act(async () =>
      finishImprove({
        request_id: "installation-result",
        improved_text: "Delivered",
        rate_limit: {
          ...installation,
          paid_access_status: fallback === "ineligible" ? undefined : fallback,
          paid_capability_absent: fallback === "absent",
          paid_context_ineligible: fallback === "ineligible",
          remaining: 0,
          per_day_remaining: 0,
          exhausted: true,
        },
      }),
    );
    expect(badge()).toContain(newerPaid ? "11/15" : "0/50");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    expect(host.querySelector("[role=dialog]") !== null).toBe(!newerPaid);
    await act(async () => finishRecheck(newerPaid ? { rate_limit: paid } : limitsRefusal(503)));
    expect(badge()).toContain(newerPaid ? "12/15" : "0/50");
    if (!newerPaid) expect(button("Get 50 more improvements?")).toBeDefined();
  },
);

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    (
      [
        "paid refusal",
        "paid receipt",
        "paid last unit",
        "receipt with installation counters",
        "installation refusal",
      ] as const
    ).map((outcome) => ({ viewMode, outcome })),
  ),
)(
  "only opens an email offer for installation usage in $viewMode ($outcome)",
  async ({ viewMode, outcome }) => {
    const exhausted = { ...installation, remaining: 0, per_day_remaining: 0, exhausted: true };
    const receipt = { journal_key: "journal", idempotency_key: "key", operation_id: "paid-result" };
    const staysSignedIn =
      outcome === "paid last unit" || outcome === "receipt with installation counters";
    let starting = true;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS")
        return starting || staysSignedIn
          ? signedIn
          : { ...signedIn, signedIn: false, sessionUnavailable: true };
      if (type === "GET_LIMITS") return { rate_limit: starting ? paid : exhausted };
      if (type === "IMPROVE_REQUEST") {
        if (outcome === "paid refusal" || outcome === "installation refusal") {
          const isPaid = outcome === "paid refusal";
          return {
            type: "IMPROVE_ERROR",
            error: {
              kind: "api",
              status: 429,
              detail: isPaid ? "Paid units are reserved" : "Monthly improvement quota exhausted",
              ...(isPaid
                ? {
                    quota_source: "paid",
                    code: "paid_admission_refused",
                    package_recheck_required: true,
                  }
                : {}),
            },
          };
        }
        return {
          request_id: "paid-result",
          improved_text: "Delivered",
          paid_receipt: receipt,
          ...(outcome === "paid last unit"
            ? { rate_limit: { ...paid, remaining: 0, per_day_remaining: 0, exhausted: true } }
            : outcome === "receipt with installation counters"
              ? { rate_limit: exhausted }
              : {}),
        };
      }
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => {
      starting = false;
      if (!staysSignedIn) window.dispatchEvent(new Event("focus"));
    });
    await submitImprove();
    expect(host.querySelector("[role=dialog]") !== null).toBe(outcome === "installation refusal");
    expect(badge()).toContain(outcome === "paid last unit" ? "0/15" : "0/50");
  },
);

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    (["package error", "discarded paid reply", "superseded paid reply"] as const).map(
      (outcome) => ({ viewMode, outcome }),
    ),
  ),
)(
  "retains the independent limits attempt in $viewMode after a $outcome",
  async ({ viewMode, outcome }) => {
    let first = true;
    let status: typeof signedIn & { sessionUnavailable?: boolean } = signedIn;
    let holdStatus = false;
    let finishStatus!: (value: unknown) => void;
    let finishImprove!: (value: unknown) => void;
    const fullReads: ((value: unknown) => void)[] = [];
    const installationReads: ((value: unknown) => void)[] = [];
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type, installation_only } = raw as { type: string; installation_only?: boolean };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") {
        if (!holdStatus) return status;
        return new Promise((resolve) => {
          finishStatus = resolve;
        });
      }
      if (type === "GET_LIMITS") {
        if (first) {
          first = false;
          return { rate_limit: paid };
        }
        return new Promise((resolve) =>
          (installation_only ? installationReads : fullReads).push(resolve),
        );
      }
      if (type === "IMPROVE_REQUEST")
        return new Promise((resolve) => {
          finishImprove = resolve;
        });
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    status = { ...signedIn, signedIn: false, sessionUnavailable: true };
    await act(async () => window.dispatchEvent(new Event("focus")));
    holdStatus = outcome !== "package error";
    await act(async () => button("Retry limits").click());
    expect(installationReads).toHaveLength(1);
    if (outcome !== "package error") {
      status = signedIn;
      holdStatus = false;
      await act(async () => finishStatus(signedIn));
      if (outcome === "superseded paid reply")
        await act(async () => window.dispatchEvent(new Event("focus")));
    }
    await submitImprove();
    status = { ...signedIn, signedIn: false, sessionUnavailable: true };
    await act(async () =>
      finishImprove({
        ...limitsRefusal(outcome === "package error" ? 503 : 401),
        type: "IMPROVE_ERROR",
      }),
    );
    if (outcome !== "package error") {
      await act(async () => fullReads.at(-1)!({ rate_limit: paid }));
      expect(installationReads).toHaveLength(2);
      await act(async () => installationReads[1]!({ rate_limit: installation }));
      await act(async () =>
        installationReads[0]!({ rate_limit: { ...installation, remaining: 3 } }),
      );
    } else {
      await act(async () => installationReads[0]!({ rate_limit: installation }));
    }
    expect(badge()).toContain("4/50");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    expect(host.querySelector("[role=dialog]")).toBeNull();
  },
);

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    [false, true].map((paidAfterRefusal) => ({ viewMode, paidAfterRefusal })),
  ),
)(
  "restores an installation offer only for the current Improve in $viewMode ($paidAfterRefusal)",
  async ({ viewMode, paidAfterRefusal }) => {
    let accountAvailable = false;
    let fullReads = 0;
    let improves = 0;
    const installationReads: ((value: unknown) => void)[] = [];
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type, installation_only } = raw as { type: string; installation_only?: boolean };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS")
        return accountAvailable
          ? signedIn
          : { ...signedIn, signedIn: false, sessionUnavailable: true };
      if (type === "GET_LIMITS") {
        if (installation_only) return new Promise((resolve) => installationReads.push(resolve));
        return ++fullReads === 1 ? { rate_limit: paid } : limitsRefusal(503);
      }
      if (type === "IMPROVE_REQUEST") {
        if (++improves === 1)
          return {
            type: "IMPROVE_ERROR",
            error: { kind: "api", status: 429, detail: "Monthly improvement quota exhausted" },
          };
        return {
          request_id: "paid-result",
          improved_text: "Delivered",
          paid_receipt: {
            journal_key: "journal",
            idempotency_key: "key",
            operation_id: "paid-result",
          },
        };
      }
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    await submitImprove();
    if (paidAfterRefusal) await submitImprove();
    expect(host.querySelector("[role=dialog]")).toBeNull();
    expect(installationReads.length).toBeGreaterThan(0);
    accountAvailable = true;
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () =>
      installationReads.at(-1)!({
        rate_limit: { ...installation, remaining: 0, per_day_remaining: 0, exhausted: true },
      }),
    );
    expect(badge()).toContain("0/50");
    expect(host.querySelector("[role=dialog]") !== null).toBe(!paidAfterRefusal);
  },
);

it.each(["popup", "sidepanel"] as const)(
  "can retry independent limits before the first full lookup settles in %s",
  async (viewMode) => {
    let finishInitial!: (value: unknown) => void;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type, installation_only } = raw as { type: string; installation_only?: boolean };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") return { ...signedIn, signedIn: false, sessionUnavailable: true };
      if (type === "GET_LIMITS") {
        if (installation_only) return { rate_limit: installation };
        return new Promise((resolve) => {
          finishInitial = resolve;
        });
      }
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    expect(badge()).toContain("Loading limits");
    await act(async () => button("Retry limits").click());
    expect(badge()).toContain("4/50");
    await act(async () => finishInitial({ rate_limit: paid }));
    expect(badge()).toContain("4/50");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
  },
);

it.each(["popup", "sidepanel"] as const)(
  "checks account status again when an explicit Improve confirms session loss in %s",
  async (viewMode) => {
    vi.useFakeTimers();
    let statusReads = 0;
    let refusedImprove = false;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") {
        ++statusReads;
        return { ...signedIn, signedIn: false, sessionUnavailable: !refusedImprove };
      }
      if (type === "GET_LIMITS") return { rate_limit: installation };
      if (type === "IMPROVE_REQUEST") {
        refusedImprove = true;
        return { ...limitsRefusal(401), type: "IMPROVE_ERROR" };
      }
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(statusReads).toBe(4);
    await submitImprove();
    expect(statusReads).toBe(5);
    expect(host.textContent).toContain("Sign in required");
    expect(badge()).toContain("4/50");
  },
);

it.each(["popup", "sidepanel"] as const)(
  "recovers installation counters when a full recheck supersedes the manual read and fails in %s",
  async (viewMode) => {
    let firstRead = true;
    let authDown = false;
    let finishStatus: ((value: unknown) => void) | undefined;
    const installationReads: ((value: unknown) => void)[] = [];
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type, installation_only } = raw as { type: string; installation_only?: boolean };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") {
        if (!authDown) return signedIn;
        return new Promise((resolve) => {
          finishStatus = resolve;
        });
      }
      if (type === "GET_LIMITS") {
        if (firstRead) {
          firstRead = false;
          return { rate_limit: paid };
        }
        if (!installation_only) return limitsRefusal(503);
        return new Promise((resolve) => installationReads.push(resolve));
      }
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    authDown = true;
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () =>
      finishStatus!({ ...signedIn, signedIn: false, sessionUnavailable: true }),
    );
    await act(async () => button("Retry limits").click());
    expect(installationReads).toHaveLength(1);
    await act(async () => finishStatus!(signedIn));
    expect(installationReads).toHaveLength(2);
    await act(async () => installationReads[1]!({ rate_limit: installation }));
    await act(async () => installationReads[0]!({ rate_limit: { ...installation, remaining: 5 } }));
    expect(badge()).toContain("4/50");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    expect(host.textContent).not.toContain("No purchased package");
  },
);

it.each(["popup", "sidepanel"] as const)(
  "does not enforce an older installation zero while a known account is recovering in %s",
  async (viewMode) => {
    let firstRead = true;
    let authDown = false;
    let improves = 0;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") {
        if (authDown) throw new Error("Account temporarily unavailable");
        return signedIn;
      }
      if (type === "GET_LIMITS") {
        if (!firstRead) return new Promise(() => {});
        firstRead = false;
        return {
          rate_limit: { ...installation, remaining: 0, per_day_remaining: 0, exhausted: true },
        };
      }
      if (type === "IMPROVE_REQUEST") {
        ++improves;
        return { request_id: "improve", improved_text: "Delivered", rate_limit: paid };
      }
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    expect(host.querySelector<HTMLButtonElement>(".btn-improve")?.disabled).toBe(true);
    authDown = true;
    await act(async () => window.dispatchEvent(new Event("focus")));
    await submitImprove();
    expect(improves).toBe(1);
    expect(button("Retry limits")).toBeDefined();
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

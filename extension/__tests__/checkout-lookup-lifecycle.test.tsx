import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { App } from "../entrypoints/popup/App";

let root: Root, host: HTMLDivElement;
const installation = {
  quota_source: "installation" as const,
  paid_access_status: "absent" as const,
  paid_capability_absent: true,
  remaining: 4,
  total: 50,
  exhausted: false,
  per_day_remaining: 4,
  per_day_total: 50,
  per_minute_remaining: 10,
  per_minute_total: 10,
};
const paid = {
  ...installation,
  quota_source: "paid" as const,
  paid_access_status: undefined,
  paid_capability_absent: undefined,
  remaining: 12,
  total: 15,
  per_day_remaining: 12,
  per_day_total: 15,
};
function button(label: string) {
  const item =
    label === "Improve"
      ? host.querySelector<HTMLButtonElement>(".btn-improve")
      : [...host.querySelectorAll("button")].find((item) => item.textContent?.includes(label));
  if (!item) throw new Error(`Missing ${label}`);
  return item;
}
const click = async (label: string) => {
  await act(async () => button(label).click());
};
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
function messages(signedIn: boolean, getLimits: () => unknown) {
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
    const { type } = raw as { type: string };
    if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
    if (type === "AUTH_STATUS")
      return {
        enabled: true,
        signedIn,
        pending: false,
        ...(signedIn ? { userId: "buyer" } : {}),
        purchaseUrl: "https://portal.test/ru/products/prompt_optimizer",
      };
    if (type === "GET_LIMITS") return getLimits();
    return { ok: true };
  });
}
async function input() {
  await act(async () => {
    const field = host.querySelector<HTMLTextAreaElement>(".original-textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      field,
      "Use current capacity",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it.each([
  ["popup", "focus", true],
  ["sidepanel", "focus", true],
  ["popup", "poll", true],
  ["sidepanel", "poll", true],
  ["popup", "retry", true],
  ["sidepanel", "retry", true],
  ["popup", "focus", false],
  ["sidepanel", "focus", false],
  ["popup", "poll", false],
  ["sidepanel", "poll", false],
] as const)(
  "tracks pending %s %s package reads without blocking guests (signedIn=%s)",
  async (viewMode, trigger, signedIn) => {
    if (trigger === "poll") vi.useFakeTimers();
    let initial = true;
    let finish!: (value: unknown) => void;
    messages(signedIn, () => {
      if (initial) {
        initial = false;
        return { rate_limit: installation };
      }
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
    if (trigger === "focus") await act(async () => window.dispatchEvent(new Event("focus")));
    else if (trigger === "poll") await act(async () => vi.advanceTimersByTime(60_000));
    else await click("Refresh");
    expect(finish).toBeTypeOf("function");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(signedIn);
    if (signedIn) expect(host.textContent).not.toContain("No purchased package");
    await click("Buy Prompt Optimizer package");
    expect(browser.tabs.create).toHaveBeenCalledTimes(signedIn ? 0 : 1);
    await act(async () => finish({ rate_limit: signedIn ? paid : installation }));
    expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
    if (signedIn) expect(host.textContent).toContain("Available: 12 · Purchased: 15");
  },
);

it.each(["popup", "sidepanel"] as const)(
  "does not let an older read finish clear newer pending checkout in %s",
  async (viewMode) => {
    let initial = true;
    const reads: ((value: unknown) => void)[] = [];
    messages(true, () => {
      if (initial) {
        initial = false;
        return { rate_limit: installation };
      }
      return new Promise((resolve) => reads.push(resolve));
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(reads).toHaveLength(2);
    await act(async () => reads[0]!({ rate_limit: paid }));
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    expect(host.textContent).not.toContain("Available: 12 · Purchased: 15");
    await act(async () => reads[1]!({ rate_limit: installation }));
    expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
    expect(host.textContent).toContain("No purchased package");
  },
);

it.each([
  ["popup", false],
  ["sidepanel", false],
  ["popup", true],
  ["sidepanel", true],
] as const)(
  "settles quota-read ownership independently of a canceled Improve in %s (failed=%s)",
  async (viewMode, failed) => {
    let initial = true;
    let finish!: (value: unknown) => void;
    messages(true, () => {
      if (initial) {
        initial = false;
        return {
          rate_limit: {
            ...installation,
            remaining: 0,
            per_day_remaining: 0,
            pending_improvements: 1,
          },
        };
      }
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    await input();
    await click("Improve");
    await click("Cancel");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    await act(async () => finish(failed ? { ok: false } : { rate_limit: paid }));
    expect(host.querySelector(".error-toast")).toBeNull();
    expect(button("Buy Prompt Optimizer package").disabled).toBe(failed);
    if (failed) expect(host.textContent).toContain("Package data unavailable");
    else expect(host.textContent).toContain("Available: 12 · Purchased: 15");
    expect(
      vi
        .mocked(browser.runtime.sendMessage)
        .mock.calls.some(([raw]) => (raw as { type: string }).type === "IMPROVE_REQUEST"),
    ).toBe(false);
  },
);

it.each(["popup", "sidepanel"] as const)(
  "rechecks pending package readiness when focus supersedes a Buy validation in %s",
  async (viewMode) => {
    let quotaReads = 0;
    let statuses = 0;
    let finishQuota!: (value: unknown) => void;
    let finishOldStatus!: (value: unknown) => void;
    const status = {
      enabled: true,
      signedIn: true,
      userId: "buyer",
      pending: false,
      purchaseUrl: "https://portal.test/ru/products/prompt_optimizer",
    };
    messages(true, () => {
      if (++quotaReads === 1) return { rate_limit: installation };
      return new Promise((resolve) => {
        finishQuota = resolve;
      });
    });
    const previous = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      if ((raw as { type: string }).type === "AUTH_STATUS") {
        if (++statuses === 2)
          return new Promise((resolve) => {
            finishOldStatus = resolve;
          });
        return status;
      }
      return previous(raw);
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    await click("Buy Prompt Optimizer package");
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(browser.tabs.create).not.toHaveBeenCalled();
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    await act(async () => finishOldStatus(status));
    expect(browser.tabs.create).not.toHaveBeenCalled();
    await act(async () => finishQuota({ rate_limit: installation }));
    expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
    await click("Buy Prompt Optimizer package");
    expect(browser.tabs.create).toHaveBeenCalledOnce();
  },
);

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    [false, true].flatMap((signedIn) =>
      [false, true].map((priorFailure) => ({ viewMode, signedIn, priorFailure })),
    ),
  ),
)(
  "keeps healthy $viewMode guest checkout during replacement reads ($signedIn, failed=$priorFailure)",
  async ({ viewMode, signedIn, priorFailure }) => {
    const quota = {
      ...installation,
      paid_access_status: signedIn ? ("absent" as const) : undefined,
      paid_capability_absent: signedIn ? true : undefined,
    };
    let queries = 0;
    const reads: ((value: unknown) => void)[] = [];
    messages(signedIn, () => {
      if (++queries === 1) return { rate_limit: quota };
      if (priorFailure && queries === 2) throw new Error("Lookup failed");
      return new Promise((resolve) => reads.push(resolve));
    });
    const previous = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      if ((raw as { type: string }).type === "IMPROVE_REQUEST")
        return {
          request_id: "guest-result",
          improved_text: "Delivered",
          rate_limit: { ...quota, remaining: 3, per_day_remaining: 3 },
        };
      return previous(raw);
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    await input();
    if (priorFailure) await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(reads).toHaveLength(1);
    await click("Improve");
    expect(host.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe("Delivered");
    expect(reads).toHaveLength(2);
    expect(button("Buy Prompt Optimizer package").disabled).toBe(signedIn || priorFailure);
    await click("Buy Prompt Optimizer package");
    expect(browser.tabs.create).toHaveBeenCalledTimes(signedIn || priorFailure ? 0 : 1);
    await act(async () => reads[0]!({ rate_limit: paid }));
    expect(button("Buy Prompt Optimizer package").disabled).toBe(signedIn || priorFailure);
    await act(async () =>
      reads[1]!({ rate_limit: { ...quota, remaining: 3, per_day_remaining: 3 } }),
    );
    expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
  },
);

it.each(["popup", "sidepanel"] as const)(
  "does not reopen a dismissed email offer on account Refresh in %s",
  async (viewMode) => {
    const exhausted = {
      ...installation,
      remaining: 0,
      per_day_remaining: 0,
      exhausted: true,
      bonus_claimed: false,
      email_verified: false,
    };
    messages(true, () => ({ rate_limit: exhausted }));
    await act(async () => root.render(<App viewMode={viewMode} />));
    await click("Get 50 more improvements?");
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-close]")!.click());
    await click("Refresh");
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("0/50");
  },
);

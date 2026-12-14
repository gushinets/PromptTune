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
const cases = [
  { name: "entitlement HTTP", status: 503, required: true },
  { name: "entitlement transport", status: 0, required: true },
  { name: "invalid entitlement", status: 502, required: true },
  { name: "paid admission refusal", status: 503, code: "paid_admission_refused", required: true },
  { name: "disabled fallback execution", status: 503, required: true },
  { name: "paid provider error", status: 503, required: true },
  { name: "paid session expired", status: 401, required: true },
  { name: "local validation", status: 422, required: false },
  { name: "verified absence installation error", status: 503, required: false },
];
function failure(value: (typeof cases)[number]) {
  return {
    type: "IMPROVE_ERROR",
    error: {
      ...(value.status
        ? { kind: "api", status: value.status, detail: "Request unavailable", code: value.code }
        : { kind: "error", name: "TypeError", message: "Failed to fetch" }),
      ...(value.required ? { package_recheck_required: true } : {}),
      ...(value.name === "verified absence installation error"
        ? { verified_paid_absence: true }
        : {}),
    },
  };
}
function button(label: string) {
  const item =
    label === "Improve"
      ? host.querySelector<HTMLButtonElement>(".btn-improve")
      : [...host.querySelectorAll("button")].find((item) => item.textContent?.includes(label));
  if (!item) throw new Error(`Missing ${label}`);
  return item;
}
async function click(label: string) {
  await act(async () => button(label).click());
}
async function input() {
  await act(async () => {
    const field = host.querySelector<HTMLTextAreaElement>(".original-textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      field,
      "Use only verified capacity",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function messages(getLimits: () => unknown, improve: () => unknown) {
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
    const { type } = raw as { type: string };
    if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
    if (type === "AUTH_STATUS")
      return {
        enabled: true,
        signedIn: true,
        userId: "buyer",
        pending: false,
        purchaseUrl: "https://portal.test/ru/products/prompt_optimizer",
      };
    if (type === "GET_LIMITS") return getLimits();
    if (type === "IMPROVE_REQUEST") return improve();
    return { ok: true };
  });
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
});

it.each(
  cases.flatMap((value) =>
    (["popup", "sidepanel"] as const).flatMap((viewMode) =>
      [false, true].map((paidSnapshot) => ({ ...value, viewMode, paidSnapshot })),
    ),
  ),
)(
  "handles package readiness after $name in $viewMode (paid snapshot=$paidSnapshot)",
  async (value) => {
    let quotaReads = 0;
    messages(
      () => ({
        rate_limit: ++quotaReads === 1 ? (value.paidSnapshot ? paid : installation) : paid,
      }),
      () => failure(value),
    );
    await act(async () => root.render(<App viewMode={value.viewMode} />));
    await input();
    await click("Improve");
    expect(host.querySelector(".error-toast")).not.toBeNull();
    expect(host.querySelector(".error-toast.error-rate-limit")).toBeNull();
    // A current healthy AUTH_STATUS authorizes a fresh quota read after401.
    // Retained expired sessions are covered separately below.
    if (value.status === 401) {
      expect(quotaReads).toBe(2);
      expect(host.textContent).toContain("Available: 12 · Purchased: 15");
      expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
      return;
    }
    const recheck = value.required;
    expect(button("Buy Prompt Optimizer package").disabled).toBe(recheck);
    const badge = host.querySelector<HTMLButtonElement>(".rate-limit-badge")!;
    if (recheck && value.paidSnapshot) {
      expect(badge.textContent).toContain("—");
      expect(badge.textContent).not.toContain("12/15");
      expect(badge.title).toMatch(/unavailable/i);
      expect(host.querySelector(".rate-limit-badge .sr-only")?.textContent).toBe(badge.title);
      await act(async () => badge.focus());
      expect(host.querySelector('[role="tooltip"]')?.textContent).toMatch(
        /couldn't load your current balance/i,
      );
      expect(host.querySelector('[role="tooltip"]')?.textContent).not.toContain("12");
    } else {
      expect(badge.textContent).toContain(value.paidSnapshot ? "12/15" : "4/50");
    }
    if (recheck) {
      expect(host.textContent).toContain("Package data unavailable");
      expect(host.textContent).not.toContain("No purchased package");
      await click("Buy Prompt Optimizer package");
      expect(browser.tabs.create).not.toHaveBeenCalled();
      await click("Retry limits");
      expect(host.textContent).toContain("Available: 12 · Purchased: 15");
      expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
    } else
      expect(host.textContent).toContain(
        value.paidSnapshot ? "Available: 12 · Purchased: 15" : "No purchased package",
      );
  },
);

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    [
      { marked: false, intervening: false },
      { marked: true, intervening: false },
      { marked: true, intervening: true },
    ].map((scenario) => ({ viewMode, ...scenario })),
  ),
)(
  "refreshes released paid capacity after exact recovery in $viewMode (marked=$marked, intervening=$intervening)",
  async ({ viewMode, marked, intervening }) => {
    let quotaReads = 0;
    let attempts = 0;
    let finishRefresh!: (value: unknown) => void;
    let finishRecovery!: (value: unknown) => void;
    const readsBeforeTerminal = intervening ? 2 : 1;
    messages(
      () =>
        ++quotaReads <= readsBeforeTerminal
          ? {
              rate_limit: {
                ...paid,
                remaining: 0,
                per_day_remaining: 0,
                pending_improvements: 1,
              },
            }
          : new Promise((resolve) => {
              finishRefresh = resolve;
            }),
      () => {
        if (++attempts === 1)
          return {
            ...failure({ name: "network", status: 0, required: false }),
            paid_recovery_key: "expired-key",
          };
        if (attempts === 3) return { request_id: "new", improved_text: "New improvement" };
        return new Promise((resolve) => {
          finishRecovery = resolve;
        });
      },
    );
    await act(async () => root.render(<App viewMode={viewMode} />));
    await input();
    await click("Improve");
    expect(host.textContent).toContain("Available: 0");
    await act(async () => host.querySelector<HTMLButtonElement>(".error-toast-retry")!.click());
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "IMPROVE_REQUEST",
        payload: expect.objectContaining({ paid_recovery_key: "expired-key" }),
      }),
    );
    if (intervening) await act(async () => window.dispatchEvent(new Event("focus")));
    expect(quotaReads).toBe(readsBeforeTerminal);
    await act(async () =>
      finishRecovery(
        failure({
          name: "terminal",
          status: 409,
          code: "paid_operation_terminal",
          required: marked,
        }),
      ),
    );
    expect(host.querySelector(".error-toast")?.textContent).toContain("ended without a result");
    expect(host.textContent).not.toContain("Available: 0");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    expect(quotaReads).toBe(readsBeforeTerminal + 1);
    await act(async () =>
      finishRefresh({ rate_limit: { ...paid, remaining: 1, per_day_remaining: 1 } }),
    );
    expect(host.textContent).toContain("Available: 1 · Purchased: 15");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
    expect(button("Improve").disabled).toBe(false);
    await click("Improve");
    const requests = vi
      .mocked(browser.runtime.sendMessage)
      .mock.calls.map(([message]) => message as { type: string; payload?: object })
      .filter(({ type }) => type === "IMPROVE_REQUEST");
    expect(requests).toHaveLength(3);
    expect(requests[2]?.payload).not.toHaveProperty("paid_recovery_key");
  },
);

it.each(["popup", "sidepanel"] as const)(
  "fences a package read sampled before a paid failure in %s",
  async (viewMode) => {
    let quotaReads = 0;
    let finishOldRead!: (value: unknown) => void;
    let finishImprove!: (value: unknown) => void;
    messages(
      () => {
        if (++quotaReads === 1) return { rate_limit: installation };
        if (quotaReads === 2)
          return new Promise((resolve) => {
            finishOldRead = resolve;
          });
        return { rate_limit: paid };
      },
      () =>
        new Promise((resolve) => {
          finishImprove = resolve;
        }),
    );
    await act(async () => root.render(<App viewMode={viewMode} />));
    await input();
    await click("Improve");
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () => finishImprove(failure(cases[0]!)));
    await act(async () => finishOldRead({ rate_limit: installation }));
    expect(host.textContent).toContain("Package data unavailable");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    await click("Buy Prompt Optimizer package");
    expect(browser.tabs.create).not.toHaveBeenCalled();
    await click("Retry limits");
    expect(host.textContent).toContain("Available: 12 · Purchased: 15");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
  },
);

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    [503, 429].map((status) => ({ viewMode, status })),
  ),
)(
  "retires a conflicting paid snapshot while the verified absence $status error recheck is pending in $viewMode",
  async ({ viewMode, status }) => {
    let quotaReads = 0;
    let finishRecheck!: (value: unknown) => void;
    messages(
      () =>
        ++quotaReads === 1
          ? { rate_limit: paid }
          : new Promise((resolve) => {
              finishRecheck = resolve;
            }),
      () =>
        failure({
          ...cases.find((value) => value.name === "verified absence installation error")!,
          status,
        }),
    );
    await act(async () => root.render(<App viewMode={viewMode} />));
    await input();
    await click("Improve");
    expect(quotaReads).toBe(2);
    expect(host.querySelector(".rate-limit-badge")?.textContent).not.toContain("12/15");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    const originalToast = host.querySelector(".error-toast")?.textContent;
    expect(originalToast).toBeTruthy();
    await act(async () => finishRecheck({ rate_limit: installation }));
    expect(host.textContent).toContain("No purchased package");
    expect(host.querySelector(".error-toast")?.textContent).toBe(originalToast);
  },
);

it.each(["popup", "sidepanel"] as const)(
  "preserves a newer package observation when an earlier verified absence execution fails in %s",
  async (viewMode) => {
    let quotaReads = 0;
    let finishImprove!: (value: unknown) => void;
    messages(
      () => ({
        rate_limit: ++quotaReads === 1 ? paid : { ...paid, remaining: 9, per_day_remaining: 9 },
      }),
      () =>
        new Promise((resolve) => {
          finishImprove = resolve;
        }),
    );
    await act(async () => root.render(<App viewMode={viewMode} />));
    await input();
    await click("Improve");
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("9/15");
    await act(async () =>
      finishImprove(
        failure(cases.find((value) => value.name === "verified absence installation error")!),
      ),
    );
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("9/15");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
    expect(quotaReads).toBe(2);
  },
);

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    (["earlier reply", "late earlier reply", "later reply"] as const).flatMap((order) =>
      [429, 503].map((status) => ({ viewMode, order, status })),
    ),
  ),
)(
  "orders a paid $status refusal against an $order in $viewMode",
  async ({ viewMode, order, status }) => {
    const sampledBalance = { ...paid, remaining: 1, per_day_remaining: 1 };
    const reads: ((value: unknown) => void)[] = [];
    let queries = 0;
    let refuseImprove!: (value: unknown) => void;
    messages(
      () => {
        if (++queries === 1) return { rate_limit: paid };
        return new Promise((resolve) => reads.push(resolve));
      },
      () =>
        new Promise((resolve) => {
          refuseImprove = resolve;
        }),
    );
    const badge = () => host.querySelector<HTMLButtonElement>(".rate-limit-badge")!;
    const later = order === "later reply";
    await act(async () => root.render(<App viewMode={viewMode} />));
    await input();
    if (!later) await act(async () => window.dispatchEvent(new Event("focus")));
    await click("Improve");
    if (later) await act(async () => window.dispatchEvent(new Event("focus")));
    expect(reads).toHaveLength(1);
    if (order !== "late earlier reply") {
      await act(async () => reads[0]!({ rate_limit: sampledBalance }));
      expect(badge().textContent).toContain("1/15");
    }
    await act(async () =>
      refuseImprove({
        type: "IMPROVE_ERROR",
        error: {
          kind: "api",
          status,
          detail: "Paid admission refused",
          code: "paid_admission_refused",
          package_recheck_required: true,
          ...(status === 429 ? { quota_source: "paid" } : {}),
        },
      }),
    );
    if (order === "late earlier reply")
      await act(async () => reads[0]!({ rate_limit: sampledBalance }));
    if (later) expect(badge().textContent).toContain("1/15");
    else {
      expect(badge().textContent).toContain("—");
      expect(badge().title).toMatch(/unavailable/i);
      expect(host.textContent).not.toContain("Available: 1 · Purchased: 15");
      expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    }
    if (status === 429 || later) {
      expect(reads).toHaveLength(2);
      await act(async () =>
        reads[1]!({
          rate_limit: { ...sampledBalance, remaining: 0, per_day_remaining: 0, exhausted: true },
        }),
      );
      expect(badge().textContent).toContain("0/15");
    }
  },
);

it.each(["popup", "sidepanel"] as const)(
  "retires a late older paid balance when Improve has verified package absence in %s",
  async (viewMode) => {
    let quotaReads = 0;
    let finishOlder!: (value: unknown) => void;
    let finishImprove!: (value: unknown) => void;
    let finishRecheck!: (value: unknown) => void;
    messages(
      () => {
        if (++quotaReads === 1) return { rate_limit: paid };
        return new Promise((resolve) => {
          if (quotaReads === 2) finishOlder = resolve;
          else finishRecheck = resolve;
        });
      },
      () =>
        new Promise((resolve) => {
          finishImprove = resolve;
        }),
    );
    await act(async () => root.render(<App viewMode={viewMode} />));
    await input();
    await act(async () => window.dispatchEvent(new Event("focus")));
    await click("Improve");
    const badge = () => host.querySelector(".rate-limit-badge")?.textContent;
    await act(async () =>
      finishOlder({ rate_limit: { ...paid, remaining: 9, per_day_remaining: 9 } }),
    );
    expect(badge()).toContain("9/15");
    await act(async () =>
      finishImprove(
        failure(cases.find((value) => value.name === "verified absence installation error")!),
      ),
    );
    expect(quotaReads).toBe(3);
    expect(badge()).not.toContain("9/15");
    await act(async () => finishRecheck({ rate_limit: installation }));
    expect(badge()).toContain("4/50");
  },
);

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    (["initial read", "earlier refresh", "later refresh"] as const).map((timing) => ({
      viewMode,
      timing,
    })),
  ),
)(
  "orders a pending paid lookup against failed installation Improve in $viewMode ($timing)",
  async ({ viewMode, timing }) => {
    const reads: ((value: unknown) => void)[] = [];
    let finishImprove!: (value: unknown) => void;
    messages(
      () =>
        new Promise((resolve) => {
          reads.push(resolve);
        }),
      () =>
        new Promise((resolve) => {
          finishImprove = resolve;
        }),
    );
    await act(async () => root.render(<App viewMode={viewMode} />));
    await input();
    if (timing !== "initial read") await act(async () => reads[0]!({ rate_limit: installation }));
    if (timing === "earlier refresh")
      await act(async () => window.dispatchEvent(new Event("focus")));
    await click("Improve");
    if (timing === "later refresh") await act(async () => window.dispatchEvent(new Event("focus")));
    const pending = reads.at(-1)!;
    const count = reads.length;
    await act(async () =>
      finishImprove(
        failure(cases.find((value) => value.name === "verified absence installation error")!),
      ),
    );
    const later = timing === "later refresh";
    expect(reads.length).toBe(count + (later ? 0 : 1));
    const badge = () => host.querySelector(".rate-limit-badge")?.textContent;
    await act(async () => pending({ rate_limit: { ...paid, paid_context_ineligible: false } }));
    if (later) expect(badge()).toContain("12/15");
    else {
      expect(badge()).not.toContain("12/15");
      await act(async () => reads.at(-1)!({ rate_limit: installation }));
      expect(badge()).toContain("4/50");
    }
  },
);

it.each(["popup", "sidepanel"] as const)(
  "only describes a paid refusal as reserved when limits prove it in %s",
  async (viewMode) => {
    let reads = 0;
    let finish!: (value: unknown) => void;
    messages(
      () =>
        ++reads === 1
          ? { rate_limit: paid }
          : new Promise((resolve) => {
              finish = resolve;
            }),
      () => ({
        type: "IMPROVE_ERROR",
        error: { kind: "api", status: 429, detail: "Reserved or exhausted", quota_source: "paid" },
      }),
    );
    await act(async () => root.render(<App viewMode={viewMode} />));
    await input();
    await click("Improve");
    const toast = () => host.querySelector(".error-toast")?.textContent;
    const unavailable = {
      type: "LIMITS_ERROR",
      error: { kind: "api", status: 503, detail: "Unavailable" },
    };
    expect(toast()).toContain("Checking package");
    await act(async () => finish(unavailable));
    expect(toast()).toContain("Package data unavailable");
    await click("Retry limits");
    expect(reads).toBe(3);
    await act(async () =>
      finish({
        rate_limit: {
          ...paid,
          remaining: 0,
          per_day_remaining: 0,
          exhausted: false,
          pending_improvements: 1,
        },
      }),
    );
    expect(toast()).toContain("Improvements are still processing");
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () => finish(unavailable));
    expect(toast()).toContain("Package data unavailable");
    await click("Retry limits");
    await act(async () =>
      finish({ rate_limit: { ...paid, remaining: 0, per_day_remaining: 0, exhausted: true } }),
    );
    expect(toast()).toContain("Your purchased improvements have been used");
  },
);

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    (["paid", "absent", "outage"] as const).flatMap((newer) =>
      [false, true].map((recheckFails) => ({ viewMode, newer, recheckFails })),
    ),
  ),
)(
  "rechecks an older marked failure without discarding $newer proof in $viewMode (failure=$recheckFails)",
  async ({ viewMode, newer, recheckFails }) => {
    let quotaReads = 0;
    let finishImprove!: (value: unknown) => void;
    let finishRecheck!: (value: unknown) => void;
    messages(
      () => {
        if (++quotaReads === 1)
          return {
            rate_limit: {
              ...installation,
              paid_access_status: "disabled",
              paid_capability_absent: false,
            },
          };
        if (quotaReads === 2)
          return newer === "outage"
            ? { ok: false }
            : { rate_limit: newer === "paid" ? paid : installation };
        return new Promise((resolve) => {
          finishRecheck = resolve;
        });
      },
      () =>
        new Promise((resolve) => {
          finishImprove = resolve;
        }),
    );
    await act(async () => root.render(<App viewMode={viewMode} />));
    await input();
    await click("Improve");
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () =>
      finishImprove(failure(cases.find((value) => value.name === "disabled fallback execution")!)),
    );
    expect(quotaReads).toBe(3);
    if (newer === "paid")
      expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("12/15");
    if (newer === "absent")
      expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("4/50");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    const message = host.querySelector(".error-toast")?.textContent;
    await act(async () => finishRecheck(recheckFails ? { ok: false } : { rate_limit: paid }));
    expect(button("Buy Prompt Optimizer package").disabled).toBe(recheckFails);
    expect(host.querySelector(".error-toast")?.textContent).toBe(message);
    if (recheckFails) expect(host.textContent).toContain("Package data unavailable");
    else expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("12/15");
  },
);

it.each(["popup", "sidepanel"] as const)(
  "refreshes account state after an authenticated installation401 in %s",
  async (viewMode) => {
    let status = {
      enabled: true,
      signedIn: true,
      userId: "buyer",
      pending: false,
      purchaseUrl: "https://portal.test/ru/products/prompt_optimizer",
    };
    let statuses = 0;
    let quotaReads = 0;
    let finishRecheck!: (value: unknown) => void;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") {
        statuses++;
        return status;
      }
      if (type === "GET_LIMITS") {
        if (++quotaReads === 1) return { rate_limit: installation };
        return new Promise((resolve) => {
          finishRecheck = resolve;
        });
      }
      if (type === "IMPROVE_REQUEST") {
        status = { ...status, signedIn: false };
        return {
          type: "IMPROVE_ERROR",
          error: {
            kind: "api",
            status: 401,
            detail: "Session expired",
            package_recheck_required: true,
            verified_paid_absence: true,
          },
        };
      }
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    await input();
    await click("Improve");
    expect(statuses).toBe(2);
    expect(host.textContent).toContain("Sign in required");
    expect(host.textContent).not.toContain("No purchased package");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("4/50");
    status = { ...status, signedIn: true };
    await click("Sign in again");
    expect(quotaReads).toBe(2);
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    await act(async () => finishRecheck({ rate_limit: paid }));
    expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("12/15");
  },
);

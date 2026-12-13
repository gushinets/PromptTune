import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { App } from "../entrypoints/popup/App";
import { AccountControl } from "../entrypoints/popup/components/AccountControl";
import type { RateLimitInfo } from "../shared/types";

const quota: RateLimitInfo = {
  quota_source: "installation",
  paid_access_status: "absent",
  paid_capability_absent: true,
  paid_context_ineligible: true,
  remaining: 4,
  total: 50,
  per_day_remaining: 4,
  per_day_total: 50,
  per_minute_remaining: 10,
  per_minute_total: 10,
  bonus_claimed: false,
  email_verified: false,
};
const url = "https://portal.test/ru/products/prompt_optimizer";
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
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
  vi.useRealTimers();
  vi.restoreAllMocks();
});
function buyButton() {
  return [...host.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Buy Prompt Optimizer package"),
  );
}

it.each([
  ["popup", false, "automatic"],
  ["sidepanel", false, "manual"],
  ["popup", true, "manual"],
  ["sidepanel", true, "automatic"],
] as const)(
  "recovers when only Buy could not resolve the window in %s (signedIn=%s, %s)",
  async (viewMode, signedIn, recovery) => {
    const status = {
      enabled: true,
      signedIn,
      pending: false,
      ...(signedIn ? { userId: "owner" } : {}),
    };
    let statusReads = 0;
    let windowAvailable = true;
    const checkoutAt = (read: number) => `https://portal-${read}.test/ru/products/prompt_optimizer`;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "GET_LIMITS")
        return { rate_limit: { ...quota, paid_context_ineligible: !windowAvailable } };
      if (type === "AUTH_STATUS") {
        ++statusReads;
        return windowAvailable
          ? { ...status, purchaseUrl: checkoutAt(statusReads) }
          : { ...status, purchaseContextUnavailable: true };
      }
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    expect(buyButton()?.disabled).toBe(false);
    windowAvailable = false;
    await act(async () => buyButton()!.click());
    expect(buyButton()).toBeUndefined();
    expect(host.textContent).toContain("Could not verify the browser window");
    expect(host.textContent).not.toContain("Account unavailable");
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("4/50");
    expect(browser.tabs.create).not.toHaveBeenCalled();

    if (recovery === "manual") {
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(statusReads).toBe(5);
      windowAvailable = true;
      await act(async () =>
        [...host.querySelectorAll("button")]
          .find((button) => button.textContent === "Check purchase availability")!
          .click(),
      );
    } else {
      windowAvailable = true;
      await act(async () => vi.advanceTimersByTimeAsync(1500));
    }
    expect(buyButton()?.disabled).toBe(false);
    expect(host.textContent).not.toContain("Could not verify the browser window");
    expect(browser.tabs.create).not.toHaveBeenCalled();
    await act(async () => buyButton()!.click());
    expect(browser.tabs.create).toHaveBeenCalledExactlyOnceWith({
      url: checkoutAt(statusReads),
    });
  },
);

it.each(["popup", "sidepanel"] as const)(
  "refreshes limits when the checkout window recovers in %s, fencing older limits replies",
  async (viewMode) => {
    let windowAvailable = false;
    const reads: ((value: unknown) => void)[] = [];
    const ready = { rate_limit: { ...quota, paid_context_ineligible: false } };
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "GET_LIMITS") return new Promise((resolve) => reads.push(resolve));
      if (type === "AUTH_STATUS")
        return windowAvailable
          ? { ...guest, purchaseUrl: url }
          : { ...guest, purchaseContextUnavailable: true };
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => reads[0]!({ rate_limit: quota }));
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(reads).toHaveLength(2);
    windowAvailable = true;
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(reads).toHaveLength(3);
    expect(buyButton()?.disabled).toBe(true);
    await act(async () => reads[2]!(ready));
    await act(async () => reads[1]!({ rate_limit: quota }));
    expect(buyButton()?.disabled).toBe(false);
    expect(browser.tabs.create).not.toHaveBeenCalled();
  },
);

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    [false, true].flatMap((signedIn) =>
      (["result", "periodic GET"] as const).map((source) => ({ viewMode, signedIn, source })),
    ),
  ),
)(
  "recovers missing checkout after $source eligibility recovery ($viewMode, signedIn=$signedIn)",
  async ({ viewMode, signedIn, source }) => {
    let statusReads = 0;
    let quotaReads = 0;
    let finishImprove!: (value: unknown) => void;
    let finishCheckout!: (value: unknown) => void;
    const status = {
      enabled: true,
      signedIn,
      pending: false,
      ...(signedIn ? { userId: "owner" } : {}),
    };
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") {
        statusReads++;
        if (statusReads === 1) return status;
        if (statusReads === 2) return { ...status, purchaseUrl: url };
        return new Promise((resolve) => {
          finishCheckout = resolve;
        });
      }
      if (type === "GET_LIMITS")
        return { rate_limit: { ...quota, paid_context_ineligible: ++quotaReads === 1 } };
      if (type === "IMPROVE_REQUEST")
        return new Promise((resolve) => {
          finishImprove = resolve;
        });
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    expect(buyButton()).toBeUndefined();
    expect(host.querySelector(".package-status")?.textContent).toContain(
      "Open a regular browser window",
    );
    expect(statusReads).toBe(1);
    if (source === "result") {
      await act(async () => {
        const field = host.querySelector<HTMLTextAreaElement>(".original-textarea")!;
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
          field,
          "Recover ordinary context",
        );
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => host.querySelector<HTMLButtonElement>(".btn-improve")!.click());
      await act(async () =>
        finishImprove({
          request_id: "recovered-context",
          improved_text: "Recovered result",
          rate_limit: {
            ...quota,
            remaining: 3,
            per_day_remaining: 3,
            paid_context_ineligible: false,
          },
        }),
      );
      expect(host.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe(
        "Recovered result",
      );
    } else await act(async () => vi.advanceTimersByTime(60_000));
    expect(buyButton()).toBeDefined();
    expect(buyButton()!.disabled).toBe(false);
    expect(statusReads).toBe(2);
    expect(browser.tabs.create).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(120_000));
    expect(statusReads).toBe(2);
    await act(async () => buyButton()!.click());
    expect(browser.tabs.create).not.toHaveBeenCalled();
    expect(statusReads).toBe(3);
    await act(async () => finishCheckout({ ...status, purchaseUrl: `${url}?fresh=1` }));
    expect(browser.tabs.create).toHaveBeenCalledExactlyOnceWith({ url: `${url}?fresh=1` });
  },
);

function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const guest = { enabled: true, signedIn: false, pending: false };
const eligible = { ...quota, paid_context_ineligible: false };
const paidQuota: RateLimitInfo = {
  ...eligible,
  quota_source: "paid",
  paid_access_status: undefined,
  paid_capability_absent: false,
  remaining: 12,
  total: 15,
  per_day_remaining: 12,
  per_day_total: 15,
};
const packageOutage = {
  type: "LIMITS_ERROR",
  paid_context_ineligible: false,
  error: { kind: "api", status: 503, detail: "Paid limits unavailable" },
};
const packageDisabled = {
  rate_limit: {
    ...eligible,
    paid_access_status: "disabled",
    paid_capability_absent: false,
  },
} satisfies { rate_limit: RateLimitInfo };
const signedInOffer = { ...guest, signedIn: true, userId: "owner", purchaseUrl: url };
function deferStatuses() {
  const requests: ReturnType<typeof deferred>[] = [];
  vi.mocked(browser.runtime.sendMessage).mockImplementation((raw) => {
    if ((raw as { type: string }).type !== "AUTH_STATUS") return Promise.resolve({ ok: true });
    const request = deferred();
    requests.push(request);
    return request.promise;
  });
  return requests;
}

function deferEditorReads() {
  const statuses: ReturnType<typeof deferred>[] = [];
  const limits: ReturnType<typeof deferred>[] = [];
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
    const { type } = raw as { type: string };
    if (type !== "GET_LIMITS" && type !== "AUTH_STATUS") return { ok: true };
    const next = deferred();
    (type === "GET_LIMITS" ? limits : statuses).push(next);
    return next.promise;
  });
  return { statuses, limits };
}

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    (["unresolved", "private", "private while pending"] as const).map((restriction) => ({
      viewMode,
      restriction,
    })),
  ),
)(
  "hides the paid balance when Buy discovers a $restriction window in $viewMode",
  async ({ viewMode, restriction }) => {
    const { statuses, limits } = deferEditorReads();
    const paid = paidQuota;
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => {
      statuses[0]!.resolve({ ...signedInOffer, paid_context_ineligible: false });
      limits[0]!.resolve({ rate_limit: paid });
    });
    const badge = () => host.querySelector<HTMLButtonElement>(".rate-limit-badge")!;
    expect(badge().textContent).toContain("12/15");
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    // The pending pre-loss quota read prevents a new signed-in Buy, so settle it
    // before making the request whose window check discovers the restriction.
    await act(async () => limits[1]!.resolve({ rate_limit: paid }));
    await act(async () => buyButton()!.click());
    await act(async () =>
      statuses[1]!.resolve({
        ...signedInOffer,
        purchaseUrl: undefined,
        ...(restriction === "unresolved"
          ? { purchaseContextUnavailable: true }
          : { paid_context_ineligible: true }),
      }),
    );
    expect(badge().textContent).not.toContain("12/15");
    expect(badge().title).not.toContain("12 improvements");
    expect(host.textContent).not.toContain("Available: 12 · Purchased: 15");
    expect(browser.tabs.create).not.toHaveBeenCalled();

    if (restriction === "unresolved")
      await act(async () =>
        [...host.querySelectorAll("button")]
          .find((button) => button.textContent === "Check purchase availability")!
          .click(),
      );
    else await act(async () => window.dispatchEvent(new Event("focus")));
    const pending = restriction === "private while pending";
    await act(async () =>
      statuses[2]!.resolve({ ...signedInOffer, pending, paid_context_ineligible: false }),
    );
    expect(badge().textContent).not.toContain("12/15");
    expect(buyButton()?.disabled).toBe(true);
    if (pending) {
      expect(limits).toHaveLength(3);
      await act(async () => vi.advanceTimersByTimeAsync(1500));
      await act(async () =>
        statuses[3]!.resolve({ ...signedInOffer, paid_context_ineligible: false }),
      );
    }
    if (restriction !== "unresolved") {
      expect(limits).toHaveLength(4);
      await act(async () => limits[2]!.resolve({ rate_limit: paid }));
      expect(badge().textContent).not.toContain("12/15");
    }
    await act(async () =>
      limits.at(-1)!.resolve({
        rate_limit: { ...paid, remaining: 8, per_day_remaining: 8 },
      }),
    );
    expect(badge().textContent).toContain("8/15");
    expect(buyButton()?.disabled).toBe(false);
    expect(browser.tabs.create).not.toHaveBeenCalled();
  },
);

it("preserves a paid balance sampled by a later lookup when Buy's window reply is stale", async () => {
  const { statuses, limits } = deferEditorReads();
  await act(async () => root.render(<App viewMode="sidepanel" />));
  await act(async () => {
    statuses[0]!.resolve(signedInOffer);
    limits[0]!.resolve({ rate_limit: paidQuota });
  });
  await act(async () => buyButton()!.click());
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  await act(async () =>
    limits[1]!.resolve({
      rate_limit: { ...paidQuota, remaining: 8, per_day_remaining: 8 },
    }),
  );
  await act(async () =>
    statuses[1]!.resolve({
      ...signedInOffer,
      purchaseUrl: undefined,
      purchaseContextUnavailable: true,
      paid_context_ineligible: true,
    }),
  );
  expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("8/15");
  expect(browser.tabs.create).not.toHaveBeenCalled();
});

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    (["installation counters", "limits error", "limits reply first"] as const).map((outcome) => ({
      viewMode,
      outcome,
    })),
  ),
)(
  "rechecks a window mismatch during Refresh in $viewMode ($outcome)",
  async ({ viewMode, outcome }) => {
    const { statuses, limits } = deferEditorReads();
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => {
      statuses[0]!.resolve({ ...signedInOffer, paid_context_ineligible: false });
      limits[0]!.resolve({ rate_limit: paidQuota });
    });
    await act(async () => {
      const field = host.querySelector<HTMLTextAreaElement>(".original-textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        field,
        "Improve this",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "Refresh")!
        .click(),
    );
    const resolveStatus = () =>
      statuses[1]!.resolve({ ...signedInOffer, paid_context_ineligible: false });
    const resolveLimits = () =>
      limits[1]!.resolve(
        outcome === "limits error"
          ? {
              ...packageOutage,
              paid_context_ineligible: true,
            }
          : {
              rate_limit: {
                ...quota,
                remaining: 0,
                per_day_remaining: 0,
                exhausted: true,
                paid_access_status: undefined,
                paid_capability_absent: false,
              },
            },
      );
    if (outcome === "limits reply first") {
      await act(async () => resolveLimits());
      await act(async () => resolveStatus());
    } else {
      await act(async () => resolveStatus());
      await act(async () => resolveLimits());
      expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("12/15");
      expect(host.textContent).not.toContain("Package data unavailable");
    }
    expect(host.querySelector<HTMLButtonElement>(".btn-improve")?.disabled).toBe(false);
    expect(limits).toHaveLength(3);
    await act(async () =>
      limits[2]!.resolve({
        rate_limit: { ...paidQuota, remaining: 9, per_day_remaining: 9 },
      }),
    );
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("9/15");
    expect(buyButton()?.disabled).toBe(false);
    expect(browser.tabs.create).not.toHaveBeenCalled();
  },
);

const checkoutBlocks = [
  {
    signal: "window restriction",
    response: { rate_limit: quota },
    notice: "Only installation quota is available",
    retry: "Check purchase availability",
    accounts: [false, true],
  },
  {
    signal: "package outage",
    response: packageOutage,
    notice: "Package data unavailable",
    retry: "Retry",
    accounts: [true],
  },
  {
    signal: "disabled package check",
    response: packageDisabled,
    notice: "The paid package cannot be checked right now",
    retry: "Retry",
    accounts: [true],
  },
] as const;

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    checkoutBlocks.flatMap(({ accounts, ...block }) =>
      accounts.flatMap((signedIn) =>
        (["focus", "manual check", "one commit"] as const).map((recovery) => ({
          ...block,
          viewMode,
          signedIn,
          recovery,
        })),
      ),
    ),
  ),
)(
  "requires a fresh Buy after $signal in $viewMode ($recovery, signedIn=$signedIn)",
  async ({ response, notice, retry, viewMode, signedIn, recovery }) => {
    const { statuses, limits } = deferEditorReads();
    const offer = signedIn ? signedInOffer : { ...guest, purchaseUrl: url };
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => {
      statuses[0]!.resolve(offer);
      limits[0]!.resolve({ rate_limit: eligible });
    });
    await act(async () => buyButton()!.click());
    expect(statuses).toHaveLength(2);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(limits).toHaveLength(2);

    if (recovery === "one commit") {
      await act(async () => {
        limits[1]!.resolve(response);
        await vi.advanceTimersByTimeAsync(0);
        window.dispatchEvent(new Event("focus"));
        await vi.advanceTimersByTimeAsync(0);
        limits[2]!.resolve({ rate_limit: eligible });
        statuses[2]!.resolve(offer);
      });
    } else {
      await act(async () => limits[1]!.resolve(response));
      expect(host.querySelector(".package-status")?.textContent).toContain(notice);
      expect(buyButton()?.disabled).toBe(true);
      await act(async () => {
        if (recovery === "focus") window.dispatchEvent(new Event("focus"));
        else
          [...host.querySelectorAll("button")]
            .find((button) => button.textContent === retry)!
            .click();
      });
      await act(async () => limits[2]!.resolve({ rate_limit: eligible }));
      await act(async () => statuses[2]!.resolve(offer));
    }
    await act(async () => statuses[1]!.resolve(offer));
    expect(browser.tabs.create).not.toHaveBeenCalled();
    expect(buyButton()?.disabled).toBe(false);
    await act(async () => buyButton()!.click());
    await act(async () => statuses[3]!.resolve({ ...offer, purchaseUrl: `${url}?fresh=1` }));
    expect(browser.tabs.create).toHaveBeenCalledExactlyOnceWith({ url: `${url}?fresh=1` });
  },
);

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    checkoutBlocks.map(({ signal, response }) => ({ viewMode, signal, response })),
  ),
)(
  "keeps a current Buy when an older lookup reports $signal in $viewMode",
  async ({ viewMode, response }) => {
    const { statuses, limits } = deferEditorReads();
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => {
      statuses[0]!.resolve(signedInOffer);
      limits[0]!.resolve({ rate_limit: eligible });
    });
    await act(async () => buyButton()!.click());
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () => limits[2]!.resolve({ rate_limit: eligible }));
    await act(async () => limits[1]!.resolve(response));
    await act(async () => statuses[2]!.resolve(signedInOffer));
    await act(async () => statuses[1]!.resolve(signedInOffer));
    expect(browser.tabs.create).toHaveBeenCalledExactlyOnceWith({ url });
  },
);

it.each([
  ["the limits lookup is still pending", undefined],
  [
    "only installation counters failed after confirmed package absence",
    { ...packageOutage, error: { ...packageOutage.error, verified_paid_absence: true } },
  ],
] as const)("keeps a current Buy when %s", async (_, response) => {
  const { statuses, limits } = deferEditorReads();
  await act(async () => root.render(<App viewMode="popup" />));
  await act(async () => {
    statuses[0]!.resolve(signedInOffer);
    limits[0]!.resolve({ rate_limit: eligible });
  });
  await act(async () => buyButton()!.click());
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(browser.tabs.create).not.toHaveBeenCalled();
  await act(async () => limits[1]!.resolve(response ?? { rate_limit: eligible }));
  await act(async () => statuses[1]!.resolve(signedInOffer));
  expect(browser.tabs.create).toHaveBeenCalledExactlyOnceWith({ url });
});

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    (
      [
        "none",
        "earlier paid",
        "late earlier paid",
        "stale counters",
        "later paid",
        "later absence",
      ] as const
    ).map((lookup) => ({ viewMode, lookup })),
  ),
)(
  "orders an Improve result with disabled access against $lookup in $viewMode",
  async ({ viewMode, lookup }) => {
    const { statuses, limits } = deferEditorReads();
    const result = deferred();
    const send = vi.mocked(browser.runtime.sendMessage);
    const read = send.getMockImplementation()!;
    send.mockImplementation((raw) =>
      (raw as { type: string }).type === "IMPROVE_REQUEST" ? result.promise : read(raw),
    );
    const paidQuota: RateLimitInfo = {
      ...eligible,
      quota_source: "paid",
      paid_access_status: undefined,
      paid_capability_absent: false,
      remaining: 1,
      total: 15,
      per_day_remaining: 1,
      per_day_total: 15,
    };
    const earlier =
      lookup === "earlier paid" || lookup === "late earlier paid" || lookup === "stale counters";
    const later = lookup === "later paid" || lookup === "later absence";
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => {
      statuses[0]!.resolve(signedInOffer);
      limits[0]!.resolve({ rate_limit: eligible });
    });
    await act(async () => {
      const field = host.querySelector<HTMLTextAreaElement>(".original-textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        field,
        "Improve while checkout is being checked",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => buyButton()!.click());
    if (earlier) await act(async () => vi.advanceTimersByTimeAsync(60_000));
    await act(async () => host.querySelector<HTMLButtonElement>(".btn-improve")!.click());
    expect(
      send.mock.calls.some(([raw]) => (raw as { type: string }).type === "IMPROVE_REQUEST"),
    ).toBe(true);
    if (later) await act(async () => vi.advanceTimersByTimeAsync(60_000));
    if (lookup !== "none" && lookup !== "late earlier paid")
      await act(async () =>
        limits[1]!.resolve({
          rate_limit:
            lookup === "stale counters"
              ? {
                  ...eligible,
                  remaining: 1,
                  per_day_remaining: 1,
                  next_reset_at: "2027-02-01T00:00:00Z",
                }
              : lookup === "later absence"
                ? eligible
                : paidQuota,
        }),
      );
    await act(async () =>
      result.resolve({
        request_id: "installation-result",
        improved_text: "Delivered",
        rate_limit: { ...packageDisabled.rate_limit, next_reset_at: "2027-01-01T00:00:00Z" },
      }),
    );
    expect(host.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe("Delivered");
    if (lookup === "late earlier paid")
      await act(async () => limits[1]!.resolve({ rate_limit: paidQuota }));
    if (lookup === "stale counters")
      expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("1/50");
    await act(async () => limits.at(-1)!.resolve({ rate_limit: eligible }));
    await act(async () => statuses[1]!.resolve(signedInOffer));
    expect(browser.tabs.create).toHaveBeenCalledTimes(later ? 1 : 0);
    expect(buyButton()?.disabled).toBe(false);
    if (!later) {
      await act(async () => buyButton()!.click());
      await act(async () =>
        statuses[2]!.resolve({ ...signedInOffer, purchaseUrl: `${url}?fresh=1` }),
      );
      expect(browser.tabs.create).toHaveBeenCalledExactlyOnceWith({ url: `${url}?fresh=1` });
    }
  },
);

it("keeps Buy disabled through window recovery while the requested tab opens", async () => {
  const requests = deferStatuses();
  const offer = { ...guest, purchaseUrl: url };
  const opening = deferred();
  vi.mocked(browser.tabs.create).mockImplementationOnce(
    () => opening.promise as ReturnType<typeof browser.tabs.create>,
  );
  await act(async () => root.render(<AccountControl quota={eligible} />));
  await act(async () => requests[0]!.resolve(offer));
  await act(async () => buyButton()!.click());
  await act(async () => requests[1]!.resolve(offer));
  expect(browser.tabs.create).toHaveBeenCalledExactlyOnceWith({ url });

  await act(async () => root.render(<AccountControl quota={quota} />));
  await act(async () => root.render(<AccountControl quota={eligible} />));
  expect(buyButton()?.disabled).toBe(true);
  await act(async () => opening.resolve({}));
  expect(buyButton()?.disabled).toBe(false);
  expect(browser.tabs.create).toHaveBeenCalledExactlyOnceWith({ url });
});

it.each([
  ["outage", { quota: eligible, quotaUnavailable: true }],
  ["disabled check", { quota: packageDisabled.rate_limit }],
] as const)("retires Buy when the account control observes a package %s", async (_, blocked) => {
  const requests = deferStatuses();
  await act(async () => root.render(<AccountControl quota={eligible} />));
  await act(async () => requests[0]!.resolve(signedInOffer));
  await act(async () => buyButton()!.click());
  await act(async () => root.render(<AccountControl {...blocked} />));
  expect(buyButton()?.disabled).toBe(true);
  await act(async () => root.render(<AccountControl quota={eligible} />));
  await act(async () => requests[1]!.resolve(signedInOffer));
  expect(browser.tabs.create).not.toHaveBeenCalled();
  expect(buyButton()?.disabled).toBe(false);
});

it.each([
  ["unresolved window", { ...guest, purchaseContextUnavailable: true }],
  ["status failure", { ok: false }],
  ["disabled auth", { ...guest, enabled: false, purchaseUrl: url }],
  ["pending publication", { ...guest, pending: true, purchaseUrl: url }],
  ["expired session", { ...guest, userId: "owner", purchaseUrl: url }],
  ["session outage", { ...guest, sessionUnavailable: true, purchaseUrl: url }],
] as const)(
  "does not reuse Buy after %s and a newer status in the same commit",
  async (_, failure) => {
    const requests = deferStatuses();
    await act(async () => root.render(<AccountControl quota={eligible} />));
    const offer = { ...guest, purchaseUrl: url };
    await act(async () => requests[0]!.resolve(offer));
    await act(async () => buyButton()!.click());
    await act(async () => {
      requests[1]!.resolve(failure);
      await vi.advanceTimersByTimeAsync(0);
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(0);
      requests[2]!.resolve(offer);
    });
    expect(browser.tabs.create).not.toHaveBeenCalled();
    expect(buyButton()?.disabled).toBe(false);
  },
);

it("retains the ineligible observation through missing quota and refreshes once even if checkout stays absent", async () => {
  const requests = deferStatuses();
  await act(async () => root.render(<AccountControl quota={quota} />));
  await act(async () => requests[0]!.resolve(guest));
  await act(async () => root.render(<AccountControl quota={null} quotaLookupPending />));
  await act(async () =>
    root.render(<AccountControl quota={{ ...quota, paid_context_ineligible: undefined }} />),
  );
  expect(requests).toHaveLength(1);
  await act(async () => root.render(<AccountControl quota={eligible} />));
  expect(requests).toHaveLength(2);
  await act(async () => requests[1]!.resolve(guest));
  await act(async () => root.render(<AccountControl quota={{ ...eligible, remaining: 3 }} />));
  await act(async () => vi.advanceTimersByTime(60_000));
  expect(requests).toHaveLength(2);
  expect(buyButton()).toBeUndefined();
  // Another real loss and recovery gets one fresh opportunity.
  await act(async () => root.render(<AccountControl quota={quota} />));
  await act(async () => root.render(<AccountControl quota={eligible} />));
  expect(requests).toHaveLength(3);
  await act(async () => requests[2]!.resolve({ ...guest, purchaseUrl: url }));
  expect(buyButton()?.disabled).toBe(false);
});

it.each(["focus", "epoch", "unmount"] as const)(
  "ignores a context recovery reply superseded by %s",
  async (signal) => {
    const requests = deferStatuses();
    const unavailable = vi.fn();
    await act(async () =>
      root.render(<AccountControl quota={quota} epoch="a" onStatusUnavailable={unavailable} />),
    );
    await act(async () => requests[0]!.resolve(guest));
    await act(async () =>
      root.render(<AccountControl quota={eligible} epoch="a" onStatusUnavailable={unavailable} />),
    );
    expect(requests).toHaveLength(2);
    if (signal === "focus") {
      await act(async () => window.dispatchEvent(new Event("focus")));
      await act(async () => requests[2]!.resolve({ ...guest, purchaseUrl: `${url}?latest=1` }));
    } else if (signal === "epoch") {
      await act(async () =>
        root.render(
          <AccountControl quota={eligible} epoch="b" onStatusUnavailable={unavailable} />,
        ),
      );
      expect(requests).toHaveLength(3);
      await act(async () => requests[2]!.resolve({ ...guest, purchaseUrl: `${url}?latest=1` }));
    } else await act(async () => root.render(null));
    await act(async () => requests[1]!.resolve({ ...guest, enabled: null }));
    expect(unavailable).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain("Account unavailable");
    if (signal !== "unmount") expect(buyButton()?.disabled).toBe(false);
    expect(browser.tabs.create).not.toHaveBeenCalled();
  },
);

it("uses the epoch mount refresh without duplicating a simultaneous eligibility recovery", async () => {
  const requests = deferStatuses();
  await act(async () => root.render(<AccountControl quota={quota} epoch="a" />));
  await act(async () => requests[0]!.resolve(guest));
  await act(async () => root.render(<AccountControl quota={eligible} epoch="b" />));
  expect(requests).toHaveLength(2);
  await act(async () => requests[1]!.resolve({ ...guest, purchaseUrl: url }));
  expect(buyButton()?.disabled).toBe(false);
});

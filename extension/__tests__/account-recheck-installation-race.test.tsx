import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { App } from "../entrypoints/popup/App";
import { AccountBoundary } from "../shared/account-boundary";
import { ApiError, markPackageRecheckRequired } from "../shared/api-error";
import { save, type PopupSessionDraft } from "../shared/storage";

vi.mock("../shared/storage", async (original) => ({
  ...(await original<typeof import("../shared/storage")>()),
  save: vi.fn(),
}));
const installation = {
  quota_source: "installation",
  paid_access_status: "absent",
  paid_capability_absent: true,
  paid_context_ineligible: false,
  remaining: 4,
  total: 50,
  per_day_remaining: 4,
  per_day_total: 50,
  per_minute_remaining: 10,
  per_minute_total: 10,
};
const paid = {
  quota_source: "paid",
  remaining: 12,
  total: 15,
  per_day_remaining: 12,
  per_day_total: 15,
  per_minute_remaining: 10,
  per_minute_total: 10,
};
const saved = {
  operation_id: "saved",
  idempotency_key: "saved-key",
  allowance_id: "paid-package",
  status: "succeeded",
  original_text: "Saved paid prompt",
  audience_mode: "ai",
  goal: "general",
  created_at: "2026-12-01T10:00:00Z",
  result: { request_id: "saved", improved_text: "Saved paid result" },
};
const signedIn = {
  enabled: true,
  signedIn: true,
  userId: "buyer",
  pending: false,
  purchaseUrl: "https://portal.test/ru/products/prompt_optimizer",
};
const draft: PopupSessionDraft = {
  lastModel: null,
  lastLatencyMs: null,
  attemptN: 1,
  audienceMode: "ai",
  optimizer_screen: "result",
  result_context: { mode: "ai", goal: "general" },
  activeTab: "improve",
  original: "Original prompt",
  improved: "Improved prompt",
  changes: [],
  goal: "general",
  lastRequestId: "result-request",
  lastRequestContextKey: "ai|general|Original prompt",
};
let root: Root, host: HTMLDivElement;
function button(text: string) {
  const found = [...host.querySelectorAll("button")].find((item) =>
    item.textContent?.includes(text),
  );
  if (!found) throw new Error(`Missing ${text}`);
  return found;
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.mocked(browser.runtime.getManifest).mockReturnValue({ version: "0.1.0" } as never);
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

const buy = "Buy Prompt Optimizer package";
const history = "Paid improvement history";
const serializedRefusal = (status: number, authenticated = true) => ({
  type: "IMPROVE_ERROR",
  error: {
    kind: "api",
    status,
    detail: "Paid request failed",
    ...(authenticated && { package_recheck_required: true }),
  },
});

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    (["list", "collapsed list", "superseded list", "older page", "reopen", "Improve"] as const).map(
      (action) => ({ viewMode, action }),
    ),
  ),
)(
  "cancels checkout and requires fresh paid proof after a $action 401 in $viewMode",
  async ({ viewMode, action }) => {
    const statuses: ((value: unknown) => void)[] = [];
    const quotas: ((value: unknown) => void)[] = [];
    let firstStatus = true;
    let firstQuota = true;
    let refused = action === "list";
    let finishRefusal!: (value: unknown) => void;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type, installation_only } = raw as { type: string; installation_only?: boolean };
      if (type === "AUTH_STATUS") {
        if (firstStatus) {
          firstStatus = false;
          return signedIn;
        }
        return new Promise((resolve) => statuses.push(resolve));
      }
      if (type === "GET_LIMITS") {
        if (installation_only) return { rate_limit: installation };
        if (firstQuota) {
          firstQuota = false;
          return { rate_limit: paid };
        }
        return new Promise((resolve) => quotas.push(resolve));
      }
      if (type === "PAID_HISTORY" && !refused) {
        return {
          account_epoch: "",
          operations:
            action === "older page"
              ? Array.from({ length: 50 }, (_, index) => ({
                  ...saved,
                  operation_id: String(index),
                }))
              : [saved],
        };
      }
      if (["PAID_HISTORY", "PAID_REOPEN", "IMPROVE_REQUEST"].includes(type))
        return new Promise((resolve) => {
          finishRefusal = resolve;
        });
      return { ok: true };
    });
    await act(async () =>
      root.render(
        <AccountBoundary>
          <App viewMode={viewMode} />
        </AccountBoundary>,
      ),
    );
    const badge = () => host.querySelector(".rate-limit-badge")?.textContent;
    expect(badge()).toContain("12/15");
    if (action === "older page" || action === "reopen")
      await act(async () => button(history).click());
    if (action === "Improve") {
      await act(async () => {
        const field = host.querySelector<HTMLTextAreaElement>(".original-textarea")!;
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
          field,
          "Try a new paid improvement",
        );
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    await act(async () => button(buy).click());
    expect(statuses).toHaveLength(1);
    refused = true;
    await act(async () => {
      if (action === "Improve") host.querySelector<HTMLButtonElement>(".btn-improve")!.click();
      else
        button(
          action === "reopen"
            ? saved.original_text
            : action === "older page"
              ? "Older results"
              : history,
        ).click();
    });
    if (action === "collapsed list" || action === "superseded list")
      await act(async () => button(history).click());
    if (action === "superseded list") {
      refused = false;
      await act(async () => button(history).click());
    }
    // Both replies may settle in one React batch. The older success must not
    // trigger a quota refresh or approve the pending purchase.
    await act(async () => {
      finishRefusal(serializedRefusal(401));
      await Promise.resolve();
      statuses[0]!(signedIn);
    });
    expect(statuses).toHaveLength(2);
    expect(quotas).toHaveLength(0);
    expect(badge()).not.toContain("12/15");
    expect(host.textContent).not.toContain("Available: 12");
    expect(button(buy).disabled).toBe(true);
    expect(browser.tabs.create).not.toHaveBeenCalled();

    await act(async () => statuses[1]!(signedIn));
    expect(quotas).toHaveLength(1);
    expect(badge()).not.toContain("12/15");
    expect(button(buy).disabled).toBe(true);
    await act(async () =>
      quotas[0]!({ rate_limit: { ...paid, remaining: 9, per_day_remaining: 9 } }),
    );
    expect(badge()).toContain("9/15");
    expect(browser.tabs.create).not.toHaveBeenCalled();
    expect(button(buy).disabled).toBe(false);
    await act(async () => button(buy).click());
    await act(async () => statuses[2]!(signedIn));
    expect(browser.tabs.create).toHaveBeenCalledExactlyOnceWith({ url: signedIn.purchaseUrl });
  },
);

it.each(["unmarked 401", "marked 403", "offline"])(
  "does not revoke a current checkout for %s history",
  async (scenario) => {
    let firstStatus = true;
    let finishCheckout!: (value: unknown) => void;
    let finishHistory!: (value: unknown) => void;
    let historyReads = 0;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "AUTH_STATUS") {
        if (firstStatus) {
          firstStatus = false;
          return signedIn;
        }
        return new Promise((resolve) => {
          finishCheckout = resolve;
        });
      }
      if (type === "GET_LIMITS") return { rate_limit: paid };
      if (type === "PAID_HISTORY") {
        if (++historyReads > 1) return { account_epoch: "", operations: [saved] };
        if (scenario === "offline") throw new Error("Offline");
        return new Promise((resolve) => {
          finishHistory = resolve;
        });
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
    await act(async () => button(buy).click());
    await act(async () => button(history).click());
    if (scenario !== "offline")
      await act(async () =>
        finishHistory(
          serializedRefusal(scenario === "marked 403" ? 403 : 401, scenario !== "unmarked 401"),
        ),
      );
    await act(async () => finishCheckout(signedIn));
    expect(browser.tabs.create).toHaveBeenCalledExactlyOnceWith({ url: signedIn.purchaseUrl });
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("12/15");
  },
);

it("keeps history and checkout unavailable when the full retry also rejects the session", async () => {
  let quotaReads = 0;
  let statusReads = 0;
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
    const { type } = raw as { type: string };
    if (type === "AUTH_STATUS") {
      statusReads++;
      return signedIn;
    }
    if (type === "GET_LIMITS")
      return ++quotaReads === 1
        ? { rate_limit: paid }
        : { ...serializedRefusal(401), type: "LIMITS_ERROR" };
    return { ok: true };
  });
  await act(async () =>
    root.render(
      <AccountBoundary>
        <App />
      </AccountBoundary>,
    ),
  );
  expect(button(history).disabled).toBe(false);
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(quotaReads).toBe(3);
  expect(statusReads).toBe(3);
  expect(host.querySelector(".paid-history")).toBeNull();
  expect(button(buy).disabled).toBe(true);
  expect(host.querySelector(".rate-limit-badge")?.textContent).not.toContain("12/15");
});

it.each(["response", "draft binding"] as const)(
  "does not resume a paid reopen waiting for its $phase across session rejection and recovery",
  async (phase) => {
    let quotaReads = 0;
    let finishReopen!: (value: unknown) => void;
    const operation = { account_epoch: "", operation: saved };
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "AUTH_STATUS") return signedIn;
      if (type === "GET_LIMITS") {
        if (++quotaReads === 2) return { ...serializedRefusal(401), type: "LIMITS_ERROR" };
        return { rate_limit: paid };
      }
      if (type === "PAID_HISTORY") return { account_epoch: "", operations: [saved] };
      if (type === "PAID_REOPEN") {
        if (phase === "draft binding") return operation;
        return new Promise((resolve) => {
          finishReopen = resolve;
        });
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
    await act(async () => button(history).click());
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    let finishBinding!: () => void;
    const binding = new Promise<void>((resolve) => {
      finishBinding = resolve;
    });
    const hashing = vi.spyOn(crypto.subtle, "digest").mockImplementationOnce(async (...args) => {
      await binding;
      return digest(...args);
    });
    await act(async () => button(saved.original_text).click());
    expect(hashing.mock.calls.length).toBe(phase === "draft binding" ? 1 : 0);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(quotaReads).toBe(3);
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("12/15");
    await act(async () => {
      if (phase === "response") finishReopen(operation);
      finishBinding();
      await Promise.all(hashing.mock.results.map(({ value }) => value));
    });
    expect(host.querySelector(".improved-textarea")).toBeNull();
    expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "ACK_PAID_HISTORY" }),
    );
  },
);

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    (["Improve", "Save"] as const).flatMap((action) =>
      [false, true].flatMap((readAfterLoss) =>
        [false, true].map((expired) => ({ viewMode, action, readAfterLoss, expired })),
      ),
    ),
  ),
)(
  "keeps checkout revoked after $action 401 in $viewMode (read after loss=$readAfterLoss, expired=$expired)",
  async ({ viewMode, action, readAfterLoss, expired }) => {
    let checkingAccount = false;
    let finishStatus!: (value: unknown) => void;
    const reads: ((value: unknown) => void)[] = [];
    let quotaReads = 0;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") {
        if (checkingAccount)
          return new Promise((resolve) => {
            finishStatus = resolve;
          });
        return signedIn;
      }
      if (type === "GET_LIMITS") {
        if (++quotaReads === 1) return { rate_limit: installation };
        return new Promise((resolve) => reads.push(resolve));
      }
      if (type === "IMPROVE_REQUEST") {
        checkingAccount = true;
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
    vi.mocked(save).mockImplementation(async () => {
      checkingAccount = true;
      throw markPackageRecheckRequired(new ApiError(401, "Session expired"));
    });
    await act(async () =>
      root.render(<App viewMode={viewMode} initialDraft={action === "Save" ? draft : undefined} />),
    );
    expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
    if (!readAfterLoss) await act(async () => window.dispatchEvent(new Event("focus")));
    if (action === "Improve") {
      await act(async () => {
        const field = host.querySelector<HTMLTextAreaElement>(".original-textarea")!;
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
          field,
          "Keep independent installation counters",
        );
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    await act(async () =>
      host
        .querySelector<HTMLButtonElement>(
          action === "Improve" ? ".btn-improve" : 'button[title="Save to library"]',
        )!
        .click(),
    );
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    if (readAfterLoss) await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(reads).toHaveLength(1);
    await act(async () =>
      reads[0]!({ rate_limit: { ...installation, remaining: 3, per_day_remaining: 3 } }),
    );
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("3/50");
    expect(host.textContent).not.toContain("No purchased package");
    expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    expect(host.querySelector(".error-toast")?.textContent).toContain("Session expired");
    await act(async () => button("Buy Prompt Optimizer package").click());
    expect(browser.tabs.create).not.toHaveBeenCalled();
    await act(async () => finishStatus({ ...signedIn, signedIn: !expired }));
    if (expired) {
      expect(host.textContent).toContain("Sign in required");
      expect(reads).toHaveLength(1);
      expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
    } else {
      expect(reads).toHaveLength(2);
      expect(button("Buy Prompt Optimizer package").disabled).toBe(true);
      await act(async () => reads[1]!({ rate_limit: installation }));
      expect(host.textContent).toContain("No purchased package");
      expect(button("Buy Prompt Optimizer package").disabled).toBe(false);
    }
  },
);

it.each(["popup", "sidepanel"] as const)(
  "does not publish paid result authority while account recovery is unresolved in %s",
  async (viewMode) => {
    let statusReads = 0;
    const paid = {
      ...installation,
      quota_source: "paid",
      remaining: 12,
      per_day_remaining: 12,
      total: 15,
      per_day_total: 15,
    };
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") {
        if (++statusReads === 1) return signedIn;
        throw new Error("Account check unavailable");
      }
      if (type === "GET_LIMITS") return { rate_limit: installation };
      if (type === "IMPROVE_REQUEST")
        return { request_id: "paid-result", improved_text: "Delivered result", rate_limit: paid };
      return { ok: true };
    });
    await act(async () => root.render(<App viewMode={viewMode} />));
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () => {
      const field = host.querySelector<HTMLTextAreaElement>(".original-textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        field,
        "Keep account authority separate",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>(".btn-improve")!.click());
    expect(host.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe(
      "Delivered result",
    );
    expect(host.querySelector(".rate-limit-badge")?.textContent).not.toContain("12/15");
    const buy = [...host.querySelectorAll("button")].find((item) =>
      item.textContent?.includes("Buy Prompt Optimizer package"),
    );
    expect(buy?.disabled ?? true).toBe(true);
  },
);

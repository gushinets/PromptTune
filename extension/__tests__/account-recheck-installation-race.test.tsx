import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { App } from "../entrypoints/popup/App";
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

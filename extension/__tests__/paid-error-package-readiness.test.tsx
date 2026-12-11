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
  { name: "terminal paid operation", status: 409, code: "paid_operation_terminal", required: true },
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
      (value.required || value.name === "local validation" ? [false, true] : [false]).map(
        (paidSnapshot) => ({ ...value, viewMode, paidSnapshot }),
      ),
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
    expect(button("Buy Prompt Optimizer package").disabled).toBe(value.required);
    const badge = host.querySelector<HTMLButtonElement>(".rate-limit-badge")!;
    if (value.required && value.paidSnapshot) {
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
    if (value.required) {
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

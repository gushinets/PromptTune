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

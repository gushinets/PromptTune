import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { App } from "../entrypoints/popup/App";
import { ApiError } from "../shared/api-client";
import { markPackageRecheckRequired } from "../shared/api-error";
import { save, type PopupSessionDraft } from "../shared/storage";

vi.mock("../shared/storage", async (original) => ({
  ...(await original<typeof import("../shared/storage")>()),
  save: vi.fn(),
}));
let root: Root;
let host: HTMLDivElement;
let rejectSave: (reason: unknown) => void;
const draft: PopupSessionDraft = {
  lastModel: null,
  lastLatencyMs: null,
  attemptN: 1,
  draftSessionId: "saved-result",
  draftCreatedAt: Date.now(),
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
async function click(selector: string) {
  await act(async () => host.querySelector<HTMLButtonElement>(selector)!.click());
}
async function startSave() {
  await click('button[title="Save to library"]');
  expect(save).toHaveBeenCalledOnce();
}
beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(save).mockImplementation(
    () =>
      new Promise((_, reject) => {
        rejectSave = reject;
      }),
  );
  vi.mocked(browser.storage.session.set).mockResolvedValue(undefined);
  vi.mocked(browser.storage.session.remove).mockResolvedValue(undefined);
  vi.mocked(browser.storage.session.get).mockResolvedValue({
    optimizer_browser_session: "session",
  });
  vi.mocked(browser.storage.local.set).mockResolvedValue(undefined);
  vi.mocked(browser.storage.local.remove).mockResolvedValue(undefined);
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    installation_id: "i",
    audience_mode: "ai",
    library: [],
  });
  vi.mocked(browser.tabs.query).mockResolvedValue([]);
  vi.mocked(browser.runtime.getManifest).mockReturnValue({ version: "0.1.0" } as never);
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
    const { type } = raw as { type: string };
    if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
    if (type === "AUTH_STATUS") return { enabled: true, signedIn: false, pending: false };
    if (type === "GET_LIMITS")
      return {
        rate_limit: {
          quota_source: "installation",
          remaining: 5,
          total: 50,
          per_day_remaining: 5,
          per_day_total: 50,
          per_minute_remaining: 10,
          per_minute_total: 10,
        },
      };
    if (type === "IMPROVE_REQUEST") throw new Error("New Improve failed");
    return { ok: true };
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(<App initialDraft={draft} />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});
it("does not show an old save failure after New", async () => {
  await startSave();
  await click(".btn-new");
  await act(async () => rejectSave(new Error("Old save failed")));
  expect(host.textContent).not.toContain("Old save failed");
});
it("preserves a newer Improve failure when the previous result's save fails", async () => {
  await startSave();
  await click(".btn-edit");
  await click(".btn-improve");
  expect(host.textContent).toContain("New Improve failed");
  await act(async () => rejectSave(new Error("Old save failed")));
  expect(host.textContent).toContain("New Improve failed");
  expect(host.textContent).not.toContain("Old save failed");
});
it("does not recover quota for a save from a replaced editor", async () => {
  await startSave();
  await act(async () => root.render(<App key="replacement" />));
  const lookups = () =>
    vi
      .mocked(browser.runtime.sendMessage)
      .mock.calls.filter(([raw]) => (raw as { type: string }).type === "GET_LIMITS").length;
  const before = lookups();
  await act(async () => rejectSave(new ApiError(429, "monthly improvement quota exhausted")));
  expect(lookups()).toBe(before);
});
it("shows a save failure while its result still owns the editor", async () => {
  await startSave();
  await act(async () => rejectSave(new Error("Current save failed")));
  expect(host.textContent).toContain("Current save failed");
});
it("does not offer an Improve retry for a network failure while saving", async () => {
  await startSave();
  await act(async () => rejectSave(new Error("Failed to fetch")));
  expect(host.textContent).toContain("Check your internet and try again");
  expect(host.querySelector(".error-toast-retry")).toBeNull();
});
it.each([
  { viewMode: "popup" as const, dismiss: false },
  { viewMode: "popup" as const, dismiss: true },
  { viewMode: "sidepanel" as const, dismiss: false },
  { viewMode: "sidepanel" as const, dismiss: true },
])(
  "reports a failed save retry in $viewMode (dismiss first error: $dismiss)",
  async ({ viewMode, dismiss }) => {
    await act(async () => root.render(<App viewMode={viewMode} initialDraft={draft} />));
    await startSave();
    await act(async () => rejectSave(new Error("First save failed")));
    expect(host.textContent).toContain("First save failed");
    await click('button[title="Save to library"]');
    expect(save).toHaveBeenCalledTimes(2);
    if (dismiss) {
      await click(".error-toast-dismiss");
      expect(host.querySelector('[role="alert"]')).toBeNull();
    }
    await act(async () => rejectSave(new Error("Retry save failed")));
    expect(host.textContent).toContain("Retry save failed");
    expect(host.textContent).not.toContain("First save failed");
  },
);
it.each(["popup", "sidepanel"] as const)(
  "keeps an old save failure suppressed after dismissing a newer Improve error in %s",
  async (viewMode) => {
    await act(async () => root.render(<App viewMode={viewMode} initialDraft={draft} />));
    await startSave();
    await click(".btn-edit");
    await click(".btn-improve");
    expect(host.textContent).toContain("New Improve failed");
    await click(".error-toast-dismiss");
    await act(async () => rejectSave(new Error("Old save failed")));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).not.toContain("Old save failed");
  },
);
it.each([false, true])(
  "reports a save failure across Library navigation (return: %s)",
  async (returnToResult) => {
    await startSave();
    await click(".tab-bar button:nth-child(2)");
    if (returnToResult) await click(".tab-bar button:first-child");
    await act(async () => rejectSave(new Error("Current save failed")));
    expect(host.textContent).toContain("Current save failed");
    if (!returnToResult) {
      await click(".tab-bar button:first-child");
      expect(host.textContent).toContain("Current save failed");
    }
  },
);
it("keeps save ownership while editing the original and choosing another goal", async () => {
  await startSave();
  await click(".btn-edit");
  const textarea = host.querySelector<HTMLTextAreaElement>(".original-textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      textarea,
      "Edited original",
    );
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(textarea.value).toBe("Edited original");
  await click('input[value="claude"]');
  await click(".email-bonus-return");
  await act(async () => rejectSave(new Error("Current save failed")));
  expect(host.textContent).toContain("Current save failed");
  expect(host.textContent).toContain("Improved prompt");
});
it("ignores a save failure after changing mode removes its result", async () => {
  await startSave();
  await click('[data-mode="content"]');
  await act(async () => rejectSave(new Error("Old save failed")));
  expect(host.textContent).not.toContain("Old save failed");
});
it("ignores a save failure after restoring a replacement result in the same editor", async () => {
  await startSave();
  await act(async () =>
    root.render(<App initialDraft={{ ...draft, improved: "Replacement result" }} />),
  );
  await act(async () => rejectSave(new Error("Old save failed")));
  expect(host.textContent).toContain("Replacement result");
  expect(host.textContent).not.toContain("Old save failed");
});

it.each(
  (["popup", "sidepanel"] as const).flatMap((viewMode) =>
    [false, true].map((replaceResult) => ({ viewMode, replaceResult })),
  ),
)(
  "refreshes account state for an authenticated save 401 in $viewMode (new result=$replaceResult)",
  async ({ viewMode, replaceResult }) => {
    let signedIn = true;
    let statuses = 0;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const { type } = raw as { type: string };
      if (type === "GET_PROMPT_LIMIT") return { max_chars: 30000, fallback: false };
      if (type === "AUTH_STATUS") {
        statuses++;
        return {
          enabled: true,
          signedIn,
          userId: "owner",
          pending: false,
          purchaseUrl: "https://portal.test/ru/products/prompt_optimizer",
        };
      }
      if (type === "GET_LIMITS")
        return {
          rate_limit: {
            quota_source: "installation",
            paid_access_status: "absent",
            paid_capability_absent: true,
            remaining: 5,
            per_day_remaining: 5,
            total: 50,
            per_day_total: 50,
            per_minute_remaining: 10,
            per_minute_total: 10,
          },
        };
      return { ok: true };
    });
    await act(async () =>
      root.render(<App key="authenticated-save" viewMode={viewMode} initialDraft={draft} />),
    );
    await startSave();
    if (replaceResult) await click(".btn-new");
    signedIn = false;
    await act(async () =>
      rejectSave(markPackageRecheckRequired(new ApiError(401, "Session expired"))),
    );
    expect(statuses).toBe(2);
    expect(host.textContent).toContain("Sign in required");
    expect(host.querySelector(".error-toast") !== null).toBe(!replaceResult);
    expect(host.querySelector(".rate-limit-badge")?.textContent).toContain("5/50");
  },
);

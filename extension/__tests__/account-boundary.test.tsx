import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { AccountBoundary } from "@shared/account-boundary";
import { App } from "../entrypoints/popup/App";
import type { PopupSessionDraft } from "@shared/storage";

let host: HTMLDivElement;
let root: Root;
let epoch: string;
const draft: PopupSessionDraft = {
  accountEpoch: "account-a",
  draftSessionId: "restored",
  audienceMode: "ai",
  activeTab: "improve",
  original: "private original",
  improved: "private result",
  changes: [],
  goal: "general",
  lastRequestId: "result",
  lastRequestContextKey: "ai|general|private original",
  lastModel: null,
  lastLatencyMs: null,
  attemptN: 1,
};
beforeEach(() => {
  vi.clearAllMocks();
  epoch = "account-b";
  vi.mocked(browser.storage.local.get).mockImplementation(async () => ({
    portal_auth_epoch: epoch,
    audience_mode: "ai",
  }));
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
    if ((message as { type: string }).type === "AUTH_INIT") return { ok: true };
    return undefined;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

it.each(["refused", "message", "storage"])(
  "offers retry after %s initialization failure without mounting the editor",
  async (failure) => {
    if (failure === "refused")
      vi.mocked(browser.runtime.sendMessage).mockResolvedValueOnce({ ok: false });
    if (failure === "message")
      vi.mocked(browser.runtime.sendMessage).mockRejectedValueOnce(new Error("offline"));
    if (failure === "storage")
      vi.mocked(browser.storage.local.get).mockRejectedValueOnce(new Error("storage"));
    await act(async () =>
      root.render(
        <AccountBoundary>
          <span data-editor>editor</span>
        </AccountBoundary>,
      ),
    );
    expect(host.querySelector("[data-editor]")).toBeNull();
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    await act(async () => host.querySelector("button")!.click());
    expect(host.querySelector("[data-editor]")?.textContent).toBe("editor");
  },
);

it("loads selection content only after initialization and rejects a changed epoch", async () => {
  let release!: (value: React.ReactNode) => void;
  const load = vi.fn(
    () =>
      new Promise<React.ReactNode>((resolve) => {
        release = resolve;
      }),
  );
  await act(async () => root.render(<AccountBoundary load={load} />));
  expect(load).toHaveBeenCalledWith("account-b");
  epoch = "account-c";
  await act(async () => release(<span>private old selection</span>));
  expect(host.textContent).not.toContain("private old selection");
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
});

it("never restores or republishes an initial draft belonging to another account", async () => {
  await act(async () =>
    root.render(
      <AccountBoundary>
        <App initialDraft={draft} />
      </AccountBoundary>,
    ),
  );
  expect(host.textContent).not.toContain("private result");
  const editor = host.querySelector<HTMLTextAreaElement>(".original-textarea");
  expect(editor).not.toBeNull();
  expect(editor!.value).toBe("");
  const writes = JSON.stringify(vi.mocked(browser.storage.local.set).mock.calls);
  expect(writes).not.toContain("private original");
  expect(writes).not.toContain("private result");
});

it("retains the saved epoch for a same-account draft", async () => {
  epoch = "account-a";
  await act(async () =>
    root.render(
      <AccountBoundary>
        <App initialDraft={draft} />
      </AccountBoundary>,
    ),
  );
  expect(host.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe(
    "private result",
  );
  const writes = vi
    .mocked(browser.storage.local.set)
    .mock.calls.flatMap(([value]) => Object.values(value));
  expect(writes.some((value) => (value as PopupSessionDraft)?.accountEpoch === "account-a")).toBe(
    true,
  );
});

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

it.each(["journal", "expiry", "success"])(
  "settles login %s before deciding whether to discard the mounted editor",
  async (outcome) => {
    const { webcrypto } = await import("node:crypto");
    vi.stubGlobal("crypto", webcrypto);
    const reload = vi.fn();
    const realWindow = window;
    vi.stubGlobal(
      "window",
      new Proxy(realWindow, {
        get(target, key) {
          return key === "location" ? { reload } : Reflect.get(target, key, target);
        },
      }),
    );
    Object.assign(browser, {
      identity: { getRedirectURL: () => "https://extension.test/portal-callback" },
    });
    const local: Record<string, unknown> = {
      installation_id: "i",
      portal_auth_epoch: "guest",
      portal_auth_owner: null,
      audience_mode: "ai",
    };
    const loginState = crypto.randomUUID();
    const session: Record<string, unknown> = {
      optimizer_browser_session: "browser",
      portal_auth_attempt: { state: loginState, verifier: "verifier", createdAt: Date.now() },
    };
    const expiresAt = Date.now() / 1000 + 3600;
    const now = vi.spyOn(Date, "now");
    const listeners = new Set<Parameters<typeof browser.storage.onChanged.addListener>[0]>();
    vi.mocked(browser.storage.onChanged.addListener).mockImplementation((listener) => {
      listeners.add(listener);
    });
    vi.mocked(browser.storage.onChanged.removeListener).mockImplementation((listener) => {
      listeners.delete(listener);
    });
    for (const [area, values] of [
      [browser.storage.local, local],
      [browser.storage.session, session],
    ] as const) {
      vi.mocked(area.get).mockImplementation(async () => ({ ...values }));
      vi.mocked(area.remove).mockImplementation(async (keys) => {
        for (const key of [keys].flat()) delete values[key];
      });
      vi.mocked(area.set).mockImplementation(async (data) => {
        if (
          area === browser.storage.session &&
          (data.portal_auth_recovery as { phase?: string })?.phase === "committed" &&
          outcome === "journal"
        )
          throw new Error("journal commit failed");
        Object.assign(values, data);
        if (area === browser.storage.local && "portal_auth_epoch" in data) {
          for (const listener of listeners)
            listener({ portal_auth_epoch: { newValue: data.portal_auth_epoch } }, "local");
          if (outcome === "expiry" && data.portal_auth_owner)
            now.mockReturnValue((expiresAt + 1) * 1000);
        }
      });
    }
    let finish!: (value: unknown) => void;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
      const type = (message as { type: string }).type;
      if (type === "IMPROVE_REQUEST")
        return new Promise((resolve) => {
          finish = resolve;
        });
      if (type === "GET_LIMITS")
        return {
          type: "LIMITS_RESULT",
          payload: {
            rate_limit: {
              per_day_remaining: 10,
              per_day_total: 10,
              per_minute_remaining: 5,
              per_minute_total: 5,
            },
          },
        };
      return { ok: true };
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              session_token: "token",
              expires_at: expiresAt,
              identity: {
                tenant_id: "tenant",
                region: "test",
                user_id: "user",
                consumer_id: "optimizer",
              },
            }),
          ),
      ),
    );
    try {
      await act(async () =>
        root.render(
          <AccountBoundary>
            <App
              initialDraft={{ ...draft, accountEpoch: "guest", improved: "", lastRequestId: null }}
            />
          </AccountBoundary>,
        ),
      );
      const editor = host.querySelector<HTMLTextAreaElement>(".original-textarea")!;
      await act(async () => host.querySelector<HTMLButtonElement>(".btn-improve")!.click());
      expect(finish).toBeTypeOf("function");
      const { finishPortalLogin } = await import("@shared/portal-auth");
      await act(async () => {
        const login = finishPortalLogin(
          `https://extension.test/portal-callback#state=${loginState}&code=valid`,
        );
        if (outcome === "success") await login;
        else await expect(login).rejects.toThrow();
      });
      if (outcome === "success") {
        expect(reload).toHaveBeenCalledTimes(1);
        expect(host.querySelector(".original-textarea")).toBeNull();
      } else {
        expect(reload).not.toHaveBeenCalled();
        expect(host.querySelector(".original-textarea")).toBe(editor);
        expect(editor.value).toBe("private original");
        expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: "CANCEL_IMPROVE" }),
        );
        await act(async () =>
          finish({
            type: "IMPROVE_RESULT",
            payload: {
              request_id: "live-result",
              improved_text: "surviving result",
              account_epoch: "guest",
            },
          }),
        );
        expect(host.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe(
          "surviving result",
        );
      }
    } finally {
      now.mockRestore();
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  },
);

it.each(["epoch", "marker", "journal"])(
  "blocks a mounted editor with Retry for unresolved %s recovery",
  async (trigger) => {
    let pending = false;
    vi.mocked(browser.storage.session.get).mockImplementation(async () =>
      pending ? { portal_auth_recovery: { phase: "pending" } } : {},
    );
    await act(async () =>
      root.render(
        <AccountBoundary>
          <span data-editor>mounted editor</span>
        </AccountBoundary>,
      ),
    );
    expect(host.querySelector("[data-editor]")).not.toBeNull();
    const changed = vi.mocked(browser.storage.onChanged.addListener).mock.calls.at(-1)![0];
    pending = true;
    await act(async () => {
      if (trigger === "epoch") changed({ portal_auth_epoch: { newValue: epoch } }, "local");
      else if (trigger === "marker")
        changed({ portal_auth_transition: { newValue: true } }, "local");
      else changed({ portal_auth_recovery: { newValue: { phase: "pending" } } }, "session");
    });
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(host.querySelector("[data-editor]")).toBeNull();
    pending = false;
    await act(async () => host.querySelector("button")!.click());
    expect(host.querySelector("[data-editor]")).not.toBeNull();
  },
);

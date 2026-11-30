import { getAll } from "@shared/storage";
import { webcrypto } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import {
  createPkceAttempt,
  finishPortalLogin,
  loginToPortal,
  logoutFromPortal,
  AUTH_SESSION_KEY,
  AUTH_ATTEMPT_KEY,
} from "@shared/portal-auth";

const identity = { tenant_id: "tenant", region: "test", user_id: "user", consumer_id: "optimizer" };
let stored: Record<string, unknown>;
let local: Record<string, unknown>;
const launch = vi.fn();
const request = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("fetch", request);
  stored = {};
  local = { installation_id: "installation", library: [{ id: "guest" }] };
  vi.mocked(browser.storage.session.get).mockImplementation(async () => ({ ...stored }));
  vi.mocked(browser.storage.session.set).mockImplementation(async (data) => {
    Object.assign(stored, data);
  });
  vi.mocked(browser.storage.session.remove).mockImplementation(async (keys) => {
    for (const key of [keys].flat()) delete stored[key];
  });
  vi.mocked(browser.storage.local.get).mockImplementation(async () => ({ ...local }));
  vi.mocked(browser.storage.local.set).mockImplementation(async (data) => {
    Object.assign(local, data);
  });
  vi.mocked(browser.storage.local.remove).mockImplementation(async (keys) => {
    for (const key of [keys].flat()) delete local[key];
  });
  Object.assign(browser, {
    identity: {
      launchWebAuthFlow: launch,
      getRedirectURL: () =>
        "https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback",
    },
  });
  Object.assign(browser.runtime, { id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
  request.mockResolvedValue(
    new Response(JSON.stringify({ authorization_url: "https://portal.test/authorize" }), {
      status: 200,
    }),
  );
});

describe("portal authentication", () => {
  it("creates fresh state/verifier and RFC7636 S256 challenges", async () => {
    const first = await createPkceAttempt();
    const second = await createPkceAttempt();
    expect(first.state).not.toBe(second.state);
    expect(first.verifier).not.toBe(second.verifier);
    expect(first.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const digest = await webcrypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(first.verifier),
    );
    expect(first.challenge).toBe(Buffer.from(digest).toString("base64url"));
  });

  it("persists the attempt before launching a popup-independent identity flow", async () => {
    launch.mockImplementation(async () => {
      expect(stored[AUTH_ATTEMPT_KEY]).toBeDefined();
      throw new Error("User canceled");
    });
    await expect(loginToPortal()).rejects.toThrow();
    expect(stored[AUTH_SESSION_KEY]).toBeUndefined();
    expect(stored[AUTH_ATTEMPT_KEY]).toBeUndefined();
    expect(local.installation_id).toBe("installation");
    expect(local.library).toEqual([{ id: "guest" }]);
  });

  it("rejects foreign state and callback origin without exchanging a code", async () => {
    const attempt = await createPkceAttempt();
    stored[AUTH_ATTEMPT_KEY] = attempt;
    await expect(
      finishPortalLogin(
        "https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=foreign",
      ),
    ).rejects.toThrow();
    await expect(
      finishPortalLogin(`https://evil.test/portal-callback#code=x&state=${attempt.state}`),
    ).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it("completes using the persisted verifier and isolates the previous library", async () => {
    const attempt = await createPkceAttempt();
    stored[AUTH_ATTEMPT_KEY] = attempt;
    request.mockResolvedValue(
      new Response(
        JSON.stringify({ session_token: "opaque", identity, expires_at: Date.now() / 1000 + 3600 }),
        { status: 200 },
      ),
    );
    await finishPortalLogin(
      `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`,
    );
    expect(stored[AUTH_SESSION_KEY]).toMatchObject({ session_token: "opaque", identity });
    expect(stored[AUTH_ATTEMPT_KEY]).toBeUndefined();
    expect(await getAll()).toEqual([]);
    expect(local.library).toEqual([{ id: "guest" }]);
    expect(JSON.parse(request.mock.calls[0]![1].body).code_verifier).toBe(attempt.verifier);
  });

  it("rejects expired attempts", async () => {
    const attempt = await createPkceAttempt();
    stored[AUTH_ATTEMPT_KEY] = { ...attempt, createdAt: 0 };
    await expect(
      finishPortalLogin(
        `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`,
      ),
    ).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it("logout clears credentials/results, restores guest library, and retains installation identity", async () => {
    stored[AUTH_SESSION_KEY] = {
      session_token: "opaque",
      identity,
      expires_at: Date.now() / 1000 + 3600,
    };
    local.portal_auth_owner = "previous-owner";
    local.portal_library_previous_owner = [{ id: "account" }];
    local.library = [{ id: "guest" }];
    local.optimizer_draft_private = { improved: "private result" };

    request.mockResolvedValue(new Response("{}", { status: 200 }));
    await logoutFromPortal();
    expect(stored[AUTH_SESSION_KEY]).toBeUndefined();
    expect(local.optimizer_draft_private).toBeUndefined();
    expect(local.library).toEqual([{ id: "guest" }]);
    expect(local.installation_id).toBe("installation");
  });
});

it("canceled login cannot restore an account after logout during exchange", async () => {
  const attempt = await createPkceAttempt();
  stored[AUTH_ATTEMPT_KEY] = attempt;
  let complete!: (response: Response) => void;
  request.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        complete = resolve;
      }),
  );
  const pending = finishPortalLogin(
    `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`,
  );
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  await logoutFromPortal();
  request.mockResolvedValue(new Response("{}", { status: 200 }));
  complete(
    new Response(
      JSON.stringify({ session_token: "late", identity, expires_at: Date.now() / 1000 + 3600 }),
      { status: 200 },
    ),
  );
  await expect(pending).rejects.toThrow("Login canceled");
  expect(stored[AUTH_SESSION_KEY]).toBeUndefined();
});

it("keeps equal user IDs in different portal regions in separate libraries", async () => {
  for (const region of ["one", "two"]) {
    const attempt = await createPkceAttempt();
    stored[AUTH_ATTEMPT_KEY] = attempt;
    request.mockResolvedValue(
      new Response(
        JSON.stringify({
          session_token: "opaque",
          identity: { ...identity, region },
          expires_at: Date.now() / 1000 + 3600,
        }),
        { status: 200 },
      ),
    );
    await finishPortalLogin(
      `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`,
    );
    if (region === "one") {
      const key = `portal_library_${local.portal_auth_owner}`;
      local[key] = [{ id: "private-region-one" }];
      expect(await getAll()).toEqual([{ id: "private-region-one" }]);
    } else expect(await getAll()).toEqual([]);
  }
});

it("refuses a stale editor autosave after the account epoch changed", async () => {
  const { setPopupSessionDraft } = await import("@shared/storage");
  local.portal_auth_epoch = "new-account";
  await setPopupSessionDraft({
    accountEpoch: "previous-account",
    draftSessionId: "private",
    activeTab: "improve",
    original: "private prompt",
    improved: "private result",
    changes: [],
    goal: null,
    lastRequestId: null,
    lastRequestContextKey: null,
    lastModel: null,
    lastLatencyMs: null,
    attemptN: 0,
  });
  expect(local.optimizer_draft_private).toBeUndefined();
});

it("clears stale account drafts after the browser session storage was reset", async () => {
  const { preparePortalView } = await import("@shared/portal-auth");
  local.portal_auth_owner = "previous-account";
  local.optimizer_panel_handoff_7_private = { improved: "private result" };
  local.optimizer_selection_private = { text: "private prompt" };
  await preparePortalView();
  expect(local.portal_auth_owner).toBeUndefined();
  expect(local.optimizer_panel_handoff_7_private).toBeUndefined();
  expect(local.optimizer_selection_private).toBeUndefined();
  expect(local.library).toEqual([{ id: "guest" }]);
});

it("rejects stale result handoffs and quota snapshots after logout", async () => {
  const { setOptimizerHandoff, initializePopupSessionDraft } = await import("@shared/storage");
  local.portal_auth_epoch = "new-account";
  const draft = {
    accountEpoch: "previous-account",
    draftSessionId: "old",
    activeTab: "improve" as const,
    original: "private",
    improved: "private result",
    changes: [],
    goal: null,
    lastRequestId: null,
    lastRequestContextKey: null,
    lastModel: null,
    lastLatencyMs: null,
    attemptN: 0,
  };
  await expect(setOptimizerHandoff("optimizer_panel_handoff_private", { draft })).rejects.toThrow(
    "Account changed",
  );
  await expect(initializePopupSessionDraft(draft)).rejects.toThrow("Account changed");
  expect(local.optimizer_panel_handoff_private).toBeUndefined();
  expect(local.optimizer_draft_old).toBeUndefined();
});

it("does not put a stale editor result in the newly selected library", async () => {
  const { save } = await import("@shared/storage");
  local.portal_auth_epoch = "new-account";
  await expect(
    save({ original: "private", improved: "private result" }, undefined, "previous-account"),
  ).rejects.toThrow("Account changed");
  expect(local.library).toEqual([{ id: "guest" }]);
});

it("does not publish a stale quota selection containing the previous original", async () => {
  const { setOptimizerHandoff } = await import("@shared/storage");
  local.portal_auth_epoch = "new-account";
  await expect(
    setOptimizerHandoff("optimizer_selection_private", {
      accountEpoch: "previous-account",
      text: "private original",
      expiresAt: Date.now() + 1000,
    }),
  ).rejects.toThrow("Account changed");
  expect(local.optimizer_selection_private).toBeUndefined();
});

import { getAll } from "@shared/storage";
import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import {
  createPkceAttempt,
  finishPortalLogin,
  loginToPortal,
  logoutFromPortal,
  portalStatus,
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
    await expect(loginToPortal()).rejects.toThrow("User canceled");
    expect(launch).toHaveBeenCalledTimes(1);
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
  expect(local.portal_auth_owner).toBeNull();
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

it("restores the previous credentials and owner if publishing the new owner fails", async () => {
  const previous = {
    session_token: "previous",
    identity: { ...identity, user_id: "previous" },
    expires_at: Date.now() / 1000 + 3600,
  };
  stored[AUTH_SESSION_KEY] = previous;
  local.portal_auth_owner = "previous-owner";
  local.portal_auth_epoch = "previous-epoch";
  const attempt = await createPkceAttempt();
  stored[AUTH_ATTEMPT_KEY] = attempt;
  let fail = true;
  vi.mocked(browser.storage.local.set).mockImplementation(async (data) => {
    if (fail && "portal_auth_owner" in data) {
      fail = false;
      throw new Error("Storage failed");
    }
    Object.assign(local, data);
  });
  request.mockResolvedValue(
    new Response(
      JSON.stringify({ session_token: "new", identity, expires_at: Date.now() / 1000 + 3600 }),
      { status: 200 },
    ),
  );
  await expect(
    finishPortalLogin(
      `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`,
    ),
  ).rejects.toThrow("Storage failed");
  expect(stored[AUTH_SESSION_KEY]).toEqual(previous);
  expect(local.portal_auth_owner).toBe("previous-owner");
  expect(local.portal_auth_epoch).toBe("previous-epoch");
});

it("blocks access after a failed rollback and recovers the previous account on retry", async () => {
  const { portalHeaders } = await import("@shared/portal-session");
  const { preparePortalView } = await import("@shared/portal-auth");
  const previous = { session_token: "previous", identity, expires_at: Date.now() / 1000 + 3600 };
  stored[AUTH_SESSION_KEY] = previous;
  local.portal_auth_owner = "previous-owner";
  local.portal_auth_epoch = "previous-epoch";
  const attempt = await createPkceAttempt();
  stored[AUTH_ATTEMPT_KEY] = attempt;
  request.mockResolvedValue(
    new Response(
      JSON.stringify({ session_token: "new", identity, expires_at: Date.now() / 1000 + 3600 }),
      { status: 200 },
    ),
  );
  vi.mocked(browser.storage.local.set).mockImplementation(async (data) => {
    if ("portal_auth_owner" in data) throw new Error("Storage unavailable");
    Object.assign(local, data);
  });
  await expect(
    finishPortalLogin(
      `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`,
    ),
  ).rejects.toThrow();
  await expect(portalHeaders()).rejects.toThrow("Account recovery required");
  await expect(getAll()).rejects.toThrow("Account recovery required");
  vi.mocked(browser.storage.local.set).mockImplementation(async (data) => {
    Object.assign(local, data);
  });
  await preparePortalView();
  expect(await portalHeaders("previous-epoch")).toEqual({ Authorization: "Bearer previous" });
  expect(local.portal_auth_owner).toBe("previous-owner");
});

it("rejects stale input-only quota drafts after the account changes", async () => {
  const { openQuotaWindow } = await import("@shared/quota-window");
  local.portal_auth_epoch = "new-account";
  await expect(
    openQuotaWindow(
      "private old original",
      undefined,
      { id: 42 } as never,
      "general",
      "previous-account",
    ),
  ).rejects.toThrow("Account changed");
  expect(JSON.stringify(local)).not.toContain("private old original");
  expect(browser.windows.create).not.toHaveBeenCalled();
});

it("keeps a failed first login on the guest path without sending the new token", async () => {
  const { portalHeaders } = await import("@shared/portal-session");
  const attempt = await createPkceAttempt();
  stored[AUTH_ATTEMPT_KEY] = attempt;
  let fail = true;
  vi.mocked(browser.storage.local.set).mockImplementation(async (data) => {
    if (fail && "portal_auth_owner" in data) {
      fail = false;
      throw new Error("Storage failed");
    }
    Object.assign(local, data);
  });
  request.mockResolvedValue(
    new Response(
      JSON.stringify({ session_token: "new", identity, expires_at: Date.now() / 1000 + 3600 }),
      { status: 200 },
    ),
  );
  await expect(
    finishPortalLogin(
      `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`,
    ),
  ).rejects.toThrow();
  expect(await portalHeaders("")).toEqual({});
  expect(await getAll()).toEqual([{ id: "guest" }]);
});

it("skips a newer foreign-account draft when restoring the current account", async () => {
  const { getPopupSessionDraft } = await import("@shared/storage");
  const template = {
    activeTab: "improve",
    original: "private original",
    improved: "private result",
    changes: [],
    goal: null,
    lastRequestId: null,
    lastRequestContextKey: null,
    lastModel: null,
    lastLatencyMs: null,
    attemptN: 0,
    updatedAt: Date.now(),
  };
  local.portal_auth_epoch = "current-account";
  local.optimizer_draft_foreign = {
    ...template,
    draftSessionId: "foreign",
    draftCreatedAt: 200,
    accountEpoch: "foreign-account",
  };
  local.optimizer_draft_current = {
    ...template,
    original: "current original",
    draftSessionId: "current",
    draftCreatedAt: 100,
    accountEpoch: "current-account",
  };
  expect((await getPopupSessionDraft(false))?.original).toBe("current original");
});

it.each(["session", "browser-session", "owner"])(
  "restores transient records when the %s publication fails",
  async (failure) => {
    const transient = {
      optimizer_draft_unsaved: {
        original: "unsaved original",
        improved: "unsaved result",
        accountEpoch: "",
      },
      optimizer_selection_handoff: { text: "selected original", accountEpoch: "" },
      pending_library_saves: [
        { id: "save-in-flight", original: "reserved original", improved: "reserved result" },
      ],
    };
    Object.assign(local, transient);
    const attempt = await createPkceAttempt();
    stored[AUTH_ATTEMPT_KEY] = attempt;
    let fail = true;
    vi.mocked(browser.storage.local.set).mockImplementation(async (data) => {
      if (fail && failure === "owner" && "portal_auth_owner" in data) {
        fail = false;
        throw new Error("Publication failed");
      }
      Object.assign(local, data);
    });
    vi.mocked(browser.storage.session.set).mockImplementation(async (data) => {
      if (
        fail &&
        ((failure === "session" && AUTH_SESSION_KEY in data) ||
          (failure === "browser-session" && "optimizer_browser_session" in data))
      ) {
        fail = false;
        throw new Error("Publication failed");
      }
      Object.assign(stored, data);
    });
    request.mockResolvedValue(
      new Response(
        JSON.stringify({ session_token: "new", identity, expires_at: Date.now() / 1000 + 3600 }),
        { status: 200 },
      ),
    );
    await expect(
      finishPortalLogin(
        `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`,
      ),
    ).rejects.toThrow("Publication failed");
    for (const [key, value] of Object.entries(transient)) expect(local[key]).toEqual(value);
  },
);

describe("authentication request deadlines", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Model Chrome timeout signals with the test clock; Node's native timeout
    // otherwise uses real timers, independent of Vitest's virtual clock.
    vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
      const controller = new AbortController();
      setTimeout(
        () => controller.abort(new DOMException("Request timed out", "TimeoutError")),
        milliseconds,
      );
      return controller.signal;
    });
    launch.mockImplementation(async () => {
      const attempt = stored[AUTH_ATTEMPT_KEY] as { state: string };
      return `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`;
    });
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function delayedReply(value: unknown, delay: number, signal: AbortSignal): Promise<Response> {
    return new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      setTimeout(() => resolve(new Response(JSON.stringify(value), { status: 200 })), delay);
    });
  }

  function startDelayedLogin(delay: number) {
    request.mockImplementation(async (url: string, options: RequestInit) => {
      if (url.endsWith("/exchange"))
        return delayedReply(
          {
            session_token: "delayed-session",
            identity,
            expires_at: Date.now() / 1000 + 3600,
          },
          delay,
          options.signal!,
        );
      return new Response(JSON.stringify({ authorization_url: "https://portal.test/authorize" }), {
        status: 200,
      });
    });
    return loginToPortal().then(
      () => ({ ok: true }),
      (error: Error) => ({ ok: false, name: error.name }),
    );
  }

  it.each([16_000, 24_000])(
    "completes login when exchange and persistence take %s ms",
    async (delay) => {
      const result = startDelayedLogin(delay);
      await vi.waitFor(() =>
        expect(request.mock.calls.some(([url]) => String(url).endsWith("/exchange"))).toBe(true),
      );
      await vi.advanceTimersByTimeAsync(delay);
      expect(await result).toEqual({ ok: true });
      expect(stored[AUTH_SESSION_KEY]).toMatchObject({
        session_token: "delayed-session",
        identity,
      });
      expect(stored[AUTH_ATTEMPT_KEY]).toBeUndefined();
    },
  );

  it("retains a bounded deadline and cleans up a hanging exchange", async () => {
    const result = startDelayedLogin(60_000);
    await vi.waitFor(() =>
      expect(request.mock.calls.some(([url]) => String(url).endsWith("/exchange"))).toBe(true),
    );
    await vi.advanceTimersByTimeAsync(27_000);
    expect(stored[AUTH_ATTEMPT_KEY]).toBeDefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await result).toEqual({ ok: false, name: "TimeoutError" });
    expect(stored[AUTH_ATTEMPT_KEY]).toBeUndefined();
    expect(stored[AUTH_SESSION_KEY]).toBeUndefined();
    expect(local.library).toEqual([{ id: "guest" }]);
  });

  it("keeps the shorter deadline for ordinary auth status requests", async () => {
    const { portalStatus } = await import("@shared/portal-auth");
    request.mockImplementation((_, options: RequestInit) =>
      delayedReply({ enabled: true }, 20_000, options.signal!),
    );
    const result = portalStatus();
    await vi.waitFor(() => expect(request).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await result).enabled).toBeNull();
  });
});

it.each(["cancel", "expired callback"])(
  "keeps an expired native flow pending until %s, then creates a fresh attempt",
  async (completion) => {
    const clock = vi.spyOn(Date, "now");
    const initialTime = Date.now();
    clock.mockReturnValue(initialTime);
    let close!: (callback: string) => void;
    let cancel!: (error: Error) => void;
    launch.mockImplementationOnce(
      () =>
        new Promise<string>((resolve, reject) => {
          close = resolve;
          cancel = reject;
        }),
    );
    request.mockImplementation(
      async (url: string) =>
        new Response(
          JSON.stringify(
            url.endsWith("/config")
              ? { enabled: true }
              : { authorization_url: "https://portal.test/authorize" },
          ),
          { status: 200 },
        ),
    );
    const first = loginToPortal();
    const firstResult = first.catch((error: Error) => error);
    try {
      await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
      const old = stored[AUTH_ATTEMPT_KEY] as { state: string; verifier: string };
      clock.mockReturnValue(initialTime + 16 * 60 * 1000);
      expect(await portalStatus()).toMatchObject({ enabled: true, pending: true });
      expect(loginToPortal()).toBe(first);
      expect(launch).toHaveBeenCalledTimes(1);
      if (completion === "cancel") cancel(new Error("User canceled"));
      else
        close(
          `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${old.state}`,
        );
      expect(await firstResult).toBeInstanceOf(Error);
      expect(stored[AUTH_ATTEMPT_KEY]).toBeUndefined();
      expect(await portalStatus()).toMatchObject({ pending: false });
      expect(request.mock.calls.some(([url]) => String(url).endsWith("/exchange"))).toBe(false);
      launch.mockImplementationOnce(async () => {
        const fresh = stored[AUTH_ATTEMPT_KEY] as { state: string; verifier: string };
        expect(fresh.state).not.toBe(old.state);
        expect(fresh.verifier).not.toBe(old.verifier);
        throw new Error("Second window closed");
      });
      await expect(loginToPortal()).rejects.toThrow("Second window closed");
      expect(launch).toHaveBeenCalledTimes(2);
      expect(request.mock.calls.filter(([url]) => String(url).endsWith("/start"))).toHaveLength(2);
    } finally {
      cancel?.(new Error("Test cleanup"));
      await firstResult;
      clock.mockRestore();
    }
  },
);

it("reports a settled login when its native window closes during the config request", async () => {
  let cancel!: (error: Error) => void;
  launch.mockImplementationOnce(
    () =>
      new Promise<string>((_, reject) => {
        cancel = reject;
      }),
  );
  const login = loginToPortal().catch((error: Error) => error);
  let releaseConfig!: () => void;
  const configStarted = new Promise<void>((resolve) => {
    request.mockImplementation(async (url: string) => {
      if (url.endsWith("/config")) {
        resolve();
        await new Promise<void>((release) => {
          releaseConfig = release;
        });
        return new Response(JSON.stringify({ enabled: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ authorization_url: "https://portal.test/authorize" }), {
        status: 200,
      });
    });
  });
  try {
    await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
    const status = portalStatus();
    await configStarted;
    cancel(new Error("Window closed"));
    await login;
    releaseConfig();
    expect(await status).toMatchObject({ enabled: true, pending: false });
  } finally {
    cancel?.(new Error("Test cleanup"));
    releaseConfig?.();
    await login;
  }
});

it.each(["transport", "publication lock"])(
  "preserves the current account when a login session expires during %s",
  async (stage) => {
    const clock = vi.spyOn(Date, "now");
    const now = Date.now();
    clock.mockReturnValue(now);
    const draft = { original: "guest private draft", accountEpoch: "guest-epoch" };
    local.portal_auth_epoch = "guest-epoch";
    local.optimizer_draft_kept = draft;
    const attempt = await createPkceAttempt();
    stored[AUTH_ATTEMPT_KEY] = attempt;
    const exchangeSession = { session_token: "short-lived", identity, expires_at: now / 1000 + 2 };
    request.mockImplementation(async (url: string) => {
      if (url.endsWith("/exchange")) {
        if (stage === "transport") clock.mockReturnValue(now + 3000);
        return new Response(JSON.stringify(exchangeSession), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });
    const get = vi.mocked(browser.storage.local.get).getMockImplementation()!;
    vi.mocked(browser.storage.local.get).mockImplementation(async (keys) => {
      if (stage === "publication lock" && keys === null) clock.mockReturnValue(now + 3000);
      return get(keys);
    });
    try {
      await expect(
        finishPortalLogin(
          `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`,
        ),
      ).rejects.toThrow("expired");
      expect(local.optimizer_draft_kept).toEqual(draft);
      expect(local.portal_auth_epoch).toBe("guest-epoch");
      expect(local.portal_auth_owner).toBeUndefined();
      expect(stored[AUTH_SESSION_KEY]).toBeUndefined();
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("/logout"),
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: "Bearer short-lived" }),
        }),
      );
    } finally {
      clock.mockRestore();
    }
  },
);

it.each(["credentials", "nonce", "publication", "commit", "durable commit"])(
  "rolls back a login expiring during the final %s write",
  async (stage) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_999);
    const draft = { original: "guest private draft", accountEpoch: "guest-epoch" };
    local.portal_auth_epoch = "guest-epoch";
    local.optimizer_draft_kept = draft;
    stored.optimizer_browser_session = "previous-browser-session";
    const attempt = await createPkceAttempt();
    stored[AUTH_ATTEMPT_KEY] = attempt;
    const sessionWrite = vi.mocked(browser.storage.session.set).getMockImplementation()!;
    const localWrite = vi.mocked(browser.storage.local.set).getMockImplementation()!;
    let expired = false;
    const expire = () => {
      if (!expired) {
        expired = true;
        clock.mockReturnValue(1_001_001);
      }
    };
    vi.mocked(browser.storage.session.set).mockImplementation(async (values) => {
      await sessionWrite(values);
      if (
        (stage === "credentials" && AUTH_SESSION_KEY in values) ||
        (stage === "nonce" && "optimizer_browser_session" in values) ||
        (stage === "commit" &&
          (values.portal_auth_recovery as { phase?: string } | undefined)?.phase === "committed")
      )
        expire();
    });
    vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
      await localWrite(values);
      if (
        (stage === "publication" &&
          typeof values.portal_auth_owner === "string" &&
          values.portal_auth_transition === false) ||
        (stage === "durable commit" &&
          (values.portal_auth_guest_recovery as { phase?: string } | undefined)?.phase ===
            "committed")
      )
        expire();
    });
    request.mockImplementation(
      async (url: string) =>
        new Response(
          JSON.stringify(
            url.endsWith("/exchange")
              ? { session_token: "expiring-handle", identity, expires_at: 1001 }
              : {},
          ),
          { status: 200 },
        ),
    );
    try {
      await expect(
        finishPortalLogin(
          `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`,
        ),
      ).rejects.toThrow("expired");
      expect(expired).toBe(true);
      expect(local.optimizer_draft_kept).toEqual(draft);
      expect(local.portal_auth_epoch).toBe("guest-epoch");
      expect(local.portal_auth_owner).toBeNull();
      expect(local.portal_auth_transition).toBe(false);
      expect(stored[AUTH_SESSION_KEY]).toBeUndefined();
      expect(stored.optimizer_browser_session).toBe("previous-browser-session");
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining("/logout"),
        expect.objectContaining({
          headers: expect.objectContaining({ Authorization: "Bearer expiring-handle" }),
        }),
      );
    } finally {
      clock.mockRestore();
    }
  },
);

it.each(["publication", "commit", "durable commit"])(
  "recovers a failed expiry rollback after %s cleared its marker",
  async (stage) => {
    const { preparePortalView } = await import("@shared/portal-auth");
    const { assertAccountEpoch, AUTH_RECOVERY_KEY } = await import("@shared/portal-session");
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_999);
    const draft = { original: "guest private draft", accountEpoch: "guest-epoch" };
    local.portal_auth_epoch = "guest-epoch";
    local.optimizer_draft_kept = draft;
    stored.optimizer_browser_session = "previous-browser-session";
    const attempt = await createPkceAttempt();
    stored[AUTH_ATTEMPT_KEY] = attempt;
    const write = vi.mocked(browser.storage.local.set).getMockImplementation()!;
    let published = false;
    let failedRestore = false;
    vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
      if (published && !failedRestore && values.optimizer_draft_kept) {
        failedRestore = true;
        throw new Error("Temporary storage failure during rollback");
      }
      await write(values);
      if (typeof values.portal_auth_owner === "string" && values.portal_auth_transition === false) {
        published = true;
        if (stage === "publication") clock.mockReturnValue(1_001_001);
      }
      if (
        stage === "durable commit" &&
        (values.portal_auth_guest_recovery as { phase?: string } | undefined)?.phase === "committed"
      )
        clock.mockReturnValue(1_001_001);
    });
    const writeSession = vi.mocked(browser.storage.session.set).getMockImplementation()!;
    vi.mocked(browser.storage.session.set).mockImplementation(async (values) => {
      await writeSession(values);
      if (
        stage === "commit" &&
        (values[AUTH_RECOVERY_KEY] as { phase?: string } | undefined)?.phase === "committed"
      )
        clock.mockReturnValue(1_001_001);
    });
    request.mockImplementation(
      async (url: string) =>
        new Response(
          JSON.stringify(
            url.endsWith("/exchange")
              ? { session_token: "expired-handle", identity, expires_at: 1001 }
              : {},
          ),
          { status: 200 },
        ),
    );
    try {
      await expect(
        finishPortalLogin(
          `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`,
        ),
      ).rejects.toThrow("expired");
      expect(failedRestore).toBe(true);
      expect(stored[AUTH_RECOVERY_KEY]).toBeDefined();
      const blocked = await assertAccountEpoch(String(local.portal_auth_epoch)).then(
        () => false,
        () => true,
      );
      if (stage === "durable commit") stored = {};
      await preparePortalView();
      expect(local.optimizer_draft_kept).toEqual(draft);
      expect(local.portal_auth_epoch).toBe("guest-epoch");
      expect(local.portal_auth_owner).toBeNull();
      expect(stored[AUTH_SESSION_KEY]).toBeUndefined();
      expect(stored[AUTH_RECOVERY_KEY]).toBeUndefined();
      expect(blocked).toBe(true);
    } finally {
      clock.mockRestore();
    }
  },
);

it("does not replay the previous account after successful publication journal cleanup fails", async () => {
  const { preparePortalView } = await import("@shared/portal-auth");
  const { AUTH_RECOVERY_KEY } = await import("@shared/portal-session");
  local.portal_auth_epoch = "guest-epoch";
  local.optimizer_draft_kept = { original: "previous guest draft", accountEpoch: "guest-epoch" };
  const attempt = await createPkceAttempt();
  stored[AUTH_ATTEMPT_KEY] = attempt;
  const remove = vi.mocked(browser.storage.session.remove).getMockImplementation()!;
  vi.mocked(browser.storage.session.remove).mockImplementation(async (keys) => {
    if ([keys].flat().includes(AUTH_RECOVERY_KEY)) throw new Error("Cleanup unavailable");
    await remove(keys);
  });
  request.mockResolvedValue(
    new Response(
      JSON.stringify({
        session_token: "live-handle",
        identity,
        expires_at: Date.now() / 1000 + 3600,
      }),
      { status: 200 },
    ),
  );
  await finishPortalLogin(
    `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`,
  );
  expect(stored[AUTH_RECOVERY_KEY]).toBeDefined();
  const epoch = local.portal_auth_epoch;
  await preparePortalView();
  expect(stored[AUTH_SESSION_KEY]).toMatchObject({ session_token: "live-handle" });
  expect(local.portal_auth_epoch).toBe(epoch);
  const { assertAccountEpoch } = await import("@shared/portal-session");
  await expect(assertAccountEpoch(String(epoch))).resolves.toBeUndefined();
  expect(local.optimizer_draft_kept).toBeUndefined();
});

it("rejects captured selection custody while a journal still needs recovery", async () => {
  const { preparePortalSelection, preparePortalView } = await import("@shared/portal-auth");
  const { AUTH_RECOVERY_KEY } = await import("@shared/portal-session");
  local.portal_auth_owner = "unresolved-owner";
  local.portal_auth_epoch = "unresolved-epoch";
  local.portal_auth_transition = false;
  const draft = { original: "previous guest draft", accountEpoch: "guest-epoch" };
  stored[AUTH_RECOVERY_KEY] = {
    phase: "pending",
    session: null,
    owner: null,
    epoch: "guest-epoch",
    browserSession: "previous-browser-session",
    transient: { optimizer_draft_kept: draft },
  };
  await expect(preparePortalSelection()).rejects.toThrow("recovery required");
  expect(local.portal_auth_epoch).toBe("unresolved-epoch");
  expect(stored[AUTH_RECOVERY_KEY]).toBeDefined();
  await preparePortalView();
  expect(local.optimizer_draft_kept).toEqual(draft);
  expect(local.portal_auth_epoch).toBe("guest-epoch");
});

it.each(["success", "expires during credentials"])(
  "keeps same-owner work and custody on reauthentication: %s",
  async (outcome) => {
    const owner = Buffer.from(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(
          JSON.stringify([identity.tenant_id, identity.region, identity.user_id]),
        ),
      ),
    ).toString("base64url");
    const oldSession = {
      session_token: "previous-expired",
      identity,
      expires_at: Date.now() / 1000 - 10,
    };
    stored[AUTH_SESSION_KEY] = oldSession;
    stored.optimizer_browser_session = "same-browser-session";
    local.portal_auth_owner = owner;
    local.portal_auth_epoch = "same-owner-epoch";
    local.optimizer_draft_kept = {
      original: "unfinished prompt",
      improved: "unsaved result",
      accountEpoch: "same-owner-epoch",
    };
    local.optimizer_selection_kept = {
      text: "selected prompt",
      accountEpoch: "same-owner-epoch",
      sourceSessionId: "same-browser-session",
    };
    local.pending_library_saves = [{ id: "pending-save" }];
    const before = structuredClone(local);
    const attempt = await createPkceAttempt();
    stored[AUTH_ATTEMPT_KEY] = attempt;
    const fresh = {
      session_token: "renewed-handle",
      identity,
      expires_at: Date.now() / 1000 + 3600,
    };
    const clock = vi.spyOn(Date, "now");
    const write = vi.mocked(browser.storage.session.set).getMockImplementation()!;
    vi.mocked(browser.storage.session.set).mockImplementation(async (values) => {
      await write(values);
      if (
        outcome !== "success" &&
        (values[AUTH_SESSION_KEY] as { session_token?: string } | undefined)?.session_token ===
          fresh.session_token
      )
        clock.mockReturnValue((fresh.expires_at + 1) * 1000);
    });
    request.mockImplementation(
      async (url: string) =>
        new Response(JSON.stringify(url.endsWith("/exchange") ? fresh : {}), { status: 200 }),
    );
    try {
      const login = finishPortalLogin(
        `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`,
      );
      if (outcome === "success") {
        await login;
        expect(stored[AUTH_SESSION_KEY]).toEqual(fresh);
        expect(browser.storage.local.remove).not.toHaveBeenCalled();
        expect(
          vi
            .mocked(browser.storage.local.set)
            .mock.calls.some(([values]) => "portal_auth_epoch" in values),
        ).toBe(false);
      } else {
        await expect(login).rejects.toThrow("expired");
        expect(stored[AUTH_SESSION_KEY]).toEqual(oldSession);
        expect(request).toHaveBeenCalledWith(
          expect.stringContaining("/logout"),
          expect.objectContaining({
            headers: expect.objectContaining({ Authorization: "Bearer renewed-handle" }),
          }),
        );
      }
      expect(local).toMatchObject(before);
      expect(stored.optimizer_browser_session).toBe("same-browser-session");
    } finally {
      clock.mockRestore();
    }
  },
);

it.each(["credentials", "commit"])(
  "recovers guest work after browser restart during %s publication",
  async (stage) => {
    const { preparePortalView } = await import("@shared/portal-auth");
    const { AUTH_RECOVERY_KEY } = await import("@shared/portal-session");
    const draft = { original: "guest work before restart", accountEpoch: "guest-epoch" };
    local.portal_auth_epoch = "guest-epoch";
    local.optimizer_draft_kept = draft;
    stored.optimizer_browser_session = "old-browser-nonce";
    const attempt = await createPkceAttempt();
    stored[AUTH_ATTEMPT_KEY] = attempt;
    const write = vi.mocked(browser.storage.session.set).getMockImplementation()!;
    let crashState: Record<string, unknown> | undefined;
    vi.mocked(browser.storage.session.set).mockImplementation(async (values) => {
      if (
        !crashState &&
        ((stage === "credentials" && AUTH_SESSION_KEY in values) ||
          (stage === "commit" &&
            (values[AUTH_RECOVERY_KEY] as { phase?: string } | undefined)?.phase === "committed"))
      ) {
        crashState = structuredClone(local);
        throw new Error("Simulated browser shutdown");
      }
      await write(values);
    });
    request.mockImplementation(
      async (url: string) =>
        new Response(
          JSON.stringify(
            url.endsWith("/exchange")
              ? {
                  session_token: "new-secret-handle",
                  identity,
                  expires_at: Date.now() / 1000 + 3600,
                }
              : {},
          ),
          { status: 200 },
        ),
    );
    await expect(
      finishPortalLogin(
        `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`,
      ),
    ).rejects.toThrow("Simulated browser shutdown");
    expect(crashState).toBeDefined();
    local = crashState!;
    stored = {}; // Chrome browser restart clears storage.session, unlike worker suspension.
    const durable = Object.entries(local).find(
      ([key]) => key === "portal_auth_guest_recovery",
    )?.[1];
    expect(durable).toBeDefined();
    expect(JSON.stringify(durable)).not.toContain("session_token");
    expect(JSON.stringify(durable)).not.toContain("new-secret-handle");
    await preparePortalView();
    expect(local.optimizer_draft_kept).toEqual(draft);
    expect(local.portal_auth_epoch).toBe("guest-epoch");
    expect(local.portal_auth_owner).toBeNull();
    expect(stored[AUTH_SESSION_KEY]).toBeUndefined();
    expect(stored.optimizer_browser_session).not.toBe("old-browser-nonce");
  },
);

it("does not block or replay a completed restoration when journal deletion fails", async () => {
  const { preparePortalView } = await import("@shared/portal-auth");
  const { assertAccountEpoch, AUTH_RECOVERY_KEY } = await import("@shared/portal-session");
  stored[AUTH_RECOVERY_KEY] = {
    phase: "pending",
    session: null,
    owner: null,
    epoch: "guest-epoch",
    browserSession: "browser",
    transient: {
      optimizer_draft_kept: { original: "old guest draft", accountEpoch: "guest-epoch" },
    },
  };
  local.portal_auth_transition = true;
  const remove = vi.mocked(browser.storage.session.remove).getMockImplementation()!;
  vi.mocked(browser.storage.session.remove).mockImplementation(async (keys) => {
    if ([keys].flat().includes(AUTH_RECOVERY_KEY)) throw new Error("Cleanup unavailable");
    await remove(keys);
  });
  await preparePortalView();
  await expect(assertAccountEpoch("guest-epoch")).resolves.toBeUndefined();
  expect(stored[AUTH_RECOVERY_KEY]).toMatchObject({ phase: "restored" });
  local.optimizer_draft_kept = {
    original: "newer edit after recovery",
    accountEpoch: "guest-epoch",
  };
  await preparePortalView();
  expect(local.optimizer_draft_kept).toMatchObject({ original: "newer edit after recovery" });
});

it("does not replay a committed durable guest backup after cleanup failure and browser restart", async () => {
  const { preparePortalView } = await import("@shared/portal-auth");
  const { AUTH_GUEST_RECOVERY_KEY } = await import("@shared/portal-session");
  local.portal_auth_epoch = "guest-epoch";
  local.optimizer_draft_kept = { original: "obsolete guest draft", accountEpoch: "guest-epoch" };
  const attempt = await createPkceAttempt();
  stored[AUTH_ATTEMPT_KEY] = attempt;
  const remove = vi.mocked(browser.storage.local.remove).getMockImplementation()!;
  vi.mocked(browser.storage.local.remove).mockImplementation(async (keys) => {
    if ([keys].flat().includes(AUTH_GUEST_RECOVERY_KEY)) throw new Error("Cleanup unavailable");
    await remove(keys);
  });
  request.mockImplementation(
    async (url: string) =>
      new Response(
        JSON.stringify(
          url.endsWith("/exchange")
            ? { session_token: "accepted-handle", identity, expires_at: Date.now() / 1000 + 3600 }
            : {},
        ),
        { status: 200 },
      ),
  );
  await finishPortalLogin(
    `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`,
  );
  expect(local[AUTH_GUEST_RECOVERY_KEY]).toMatchObject({ phase: "committed" });
  expect(JSON.stringify(local[AUTH_GUEST_RECOVERY_KEY])).not.toContain("obsolete guest draft");
  stored = {};
  await preparePortalView();
  expect(local.optimizer_draft_kept).toBeUndefined();
  expect(local.portal_auth_owner).toBeNull();
});

it.each(["PKCE", "attempt persistence", "authorization request", "native callback"])(
  "cancels a login started before logout during %s",
  async (stage) => {
    let release!: () => void;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const digest = webcrypto.subtle.digest.bind(webcrypto.subtle);
    const spy = vi.spyOn(webcrypto.subtle, "digest").mockImplementation(async (...args) => {
      if (stage === "PKCE") {
        entered();
        await paused;
      }
      return digest(...args);
    });
    const write = vi.mocked(browser.storage.session.set).getMockImplementation()!;
    vi.mocked(browser.storage.session.set).mockImplementation(async (values) => {
      if (stage === "attempt persistence" && AUTH_ATTEMPT_KEY in values) {
        entered();
        await paused;
      }
      await write(values);
    });
    request.mockImplementation(async (url: string) => {
      if (url.endsWith("/start")) {
        if (stage === "authorization request") {
          entered();
          await paused;
        }
        return new Response(
          JSON.stringify({ authorization_url: "https://portal.test/authorize" }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          session_token: "late-login",
          identity,
          expires_at: Date.now() / 1000 + 3600,
        }),
        { status: 200 },
      );
    });
    launch.mockImplementation(async () => {
      const attempt = stored[AUTH_ATTEMPT_KEY] as { state: string };
      if (stage === "native callback") {
        entered();
        await paused;
      }
      return `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`;
    });
    const login = loginToPortal().then(
      () => null,
      (error: Error) => error,
    );
    try {
      await reached;
      await logoutFromPortal();
      release();
      expect(await login).toMatchObject({ message: "Login canceled" });
      expect(launch).toHaveBeenCalledTimes(stage === "native callback" ? 1 : 0);
      expect(stored[AUTH_ATTEMPT_KEY]).toBeUndefined();
      expect(stored[AUTH_SESSION_KEY]).toBeUndefined();
      expect(local.portal_auth_owner).toBeNull();
      expect(request.mock.calls.some(([url]) => (url as string).endsWith("/exchange"))).toBe(false);
      await loginToPortal();
      expect(stored[AUTH_SESSION_KEY]).toMatchObject({ session_token: "late-login" });
    } finally {
      release();
      await login;
      spy.mockRestore();
    }
  },
);

it.each(["unpublished", "uncertain", "read failure"])(
  "handles rejected transition marker writes: %s",
  async (mode) => {
    const { AUTH_RECOVERY_KEY, assertAccountReady } = await import("@shared/portal-session");
    const attempt = await createPkceAttempt();
    stored[AUTH_ATTEMPT_KEY] = attempt;
    request.mockResolvedValue(
      new Response(
        JSON.stringify({ session_token: "live", identity, expires_at: Date.now() / 1000 + 3600 }),
      ),
    );
    vi.mocked(browser.storage.local.set).mockImplementation(async (data) => {
      if (data.portal_auth_transition === true) {
        if (mode === "uncertain") Object.assign(local, data);
        if (mode === "read failure")
          vi.mocked(browser.storage.local.get).mockRejectedValue(new Error("Read unavailable"));
        throw new Error("Marker write rejected");
      }
      Object.assign(local, data);
    });
    await expect(
      finishPortalLogin(
        `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`,
      ),
    ).rejects.toThrow("Marker write rejected");
    if (mode === "unpublished") {
      expect(stored[AUTH_RECOVERY_KEY]).toBeUndefined();
      await expect(assertAccountReady()).resolves.toBeUndefined();
    } else {
      expect(stored[AUTH_RECOVERY_KEY]).toMatchObject({ phase: "pending" });
      await expect(assertAccountReady()).rejects.toThrow("recovery required");
    }
  },
);

it.each(["callback", "native flow"])(
  "keeps successful login terminal when attempt deletion fails: %s",
  async (flow) => {
    const attempt = await createPkceAttempt();
    stored[AUTH_ATTEMPT_KEY] = attempt;
    request.mockImplementation(
      async (url: string) =>
        new Response(
          JSON.stringify(
            url.endsWith("/config")
              ? { enabled: true }
              : { session_token: "live", identity, expires_at: Date.now() / 1000 + 3600 },
          ),
        ),
    );
    vi.mocked(browser.storage.session.remove).mockImplementation(async (keys) => {
      for (const key of [keys].flat()) {
        if (key === AUTH_ATTEMPT_KEY) throw new Error("Deletion unavailable");
        delete stored[key];
      }
    });
    let callback = `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`;
    if (flow === "native flow") {
      launch.mockImplementationOnce(async () => {
        const current = stored[AUTH_ATTEMPT_KEY] as { state: string };
        callback = `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${current.state}`;
        return callback;
      });
      const response = request.getMockImplementation()!;
      request.mockImplementation(async (url: string, init?: RequestInit) =>
        url.endsWith("/start")
          ? new Response(JSON.stringify({ authorization_url: "https://portal.test/authorize" }))
          : response(url, init),
      );
      await expect(loginToPortal()).resolves.toBeUndefined();
    } else {
      await expect(finishPortalLogin(callback)).resolves.toBeUndefined();
    }
    expect(await portalStatus()).toMatchObject({ signedIn: true, pending: false });
    const exchanges = request.mock.calls.filter(([url]) => url.endsWith("/exchange")).length;
    await expect(finishPortalLogin(callback)).rejects.toThrow("Invalid or canceled");
    expect(request.mock.calls.filter(([url]) => url.endsWith("/exchange"))).toHaveLength(exchanges);
  },
);

it("samples the refreshed same-owner credential after delayed config", async () => {
  stored[AUTH_SESSION_KEY] = { session_token: "expired", identity, expires_at: 1 };
  let release!: () => void;
  let started!: () => void;
  const configStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  request.mockImplementation(async (url: string) => {
    if (url.endsWith("/config")) {
      started();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return new Response(JSON.stringify({ enabled: true }));
    }
    return new Response("{}");
  });
  const status = portalStatus();
  await configStarted;
  stored[AUTH_SESSION_KEY] = {
    session_token: "refreshed",
    identity,
    expires_at: Date.now() / 1000 + 3600,
  };
  release();
  expect(await status).toMatchObject({ signedIn: true, pending: false, userId: "user" });
});

it("distinguishes unavailable config from disabled authentication", async () => {
  request.mockRejectedValue(new Error("Offline"));
  expect(await portalStatus()).toMatchObject({ enabled: null, signedIn: false });
});

it.each([503, 429, "network"] as const)(
  "retains the account and reports retryable session validation failure: %s",
  async (failure) => {
    const session = { session_token: "retained", identity, expires_at: Date.now() / 1000 + 3600 };
    stored[AUTH_SESSION_KEY] = session;
    let unavailable = true;
    request.mockImplementation(async (url: string) => {
      if (url.endsWith("/config")) return new Response(JSON.stringify({ enabled: true }));
      if (unavailable) {
        if (failure === "network") throw new TypeError("Failed to fetch");
        return new Response("{}", { status: failure });
      }
      return new Response("{}");
    });
    expect(await portalStatus()).toMatchObject({
      enabled: true,
      signedIn: false,
      pending: false,
      userId: "user",
      sessionUnavailable: true,
    });
    expect(stored[AUTH_SESSION_KEY]).toEqual(session);
    unavailable = false;
    expect(await portalStatus()).toMatchObject({
      enabled: true,
      signedIn: true,
      userId: "user",
      sessionUnavailable: false,
    });
    expect(stored[AUTH_SESSION_KEY]).toEqual(session);
  },
);

it.each(["unauthorized", "expired"])(
  "requires reauthentication for %s credentials without discarding them",
  async (failure) => {
    const session = {
      session_token: "retained",
      identity,
      expires_at: failure === "expired" ? 1 : Date.now() / 1000 + 3600,
    };
    stored[AUTH_SESSION_KEY] = session;
    request.mockImplementation(async (url: string) =>
      url.endsWith("/config")
        ? new Response(JSON.stringify({ enabled: true }))
        : new Response("{}", { status: 401 }),
    );
    expect(await portalStatus()).toMatchObject({
      enabled: true,
      signedIn: false,
      userId: "user",
      sessionUnavailable: false,
    });
    expect(stored[AUTH_SESSION_KEY]).toEqual(session);
  },
);

it("revokes the exchanged credential when consuming its attempt fails", async () => {
  const attempt = await createPkceAttempt();
  stored[AUTH_ATTEMPT_KEY] = attempt;
  const set = vi.mocked(browser.storage.session.set).getMockImplementation()!;
  vi.mocked(browser.storage.session.set).mockImplementation(async (data) => {
    if ((data[AUTH_ATTEMPT_KEY] as { phase?: string } | undefined)?.phase === "completed")
      throw new Error("Attempt consumption failed");
    await set(data);
  });
  const revoked: string[] = [];
  request.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/logout")) {
      revoked.push((init?.headers as Record<string, string>).Authorization!);
      return new Response("{}");
    }
    return new Response(
      JSON.stringify({ session_token: "unused", identity, expires_at: Date.now() / 1000 + 3600 }),
    );
  });
  await expect(
    finishPortalLogin(
      `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`,
    ),
  ).rejects.toThrow("Attempt consumption failed");
  expect(stored[AUTH_SESSION_KEY]).toBeUndefined();
  expect(revoked).toEqual(["Bearer unused"]);
});

it("does not publish two queued callbacks when terminal attempt cleanup fails", async () => {
  const attempt = await createPkceAttempt();
  stored[AUTH_ATTEMPT_KEY] = attempt;
  const remove = vi.mocked(browser.storage.session.remove).getMockImplementation()!;
  vi.mocked(browser.storage.session.remove).mockImplementation(async (keys) => {
    if ([keys].flat().includes(AUTH_ATTEMPT_KEY)) throw new Error("Cleanup unavailable");
    await remove(keys);
  });
  let handles = 0;
  const revoked: string[] = [];
  request.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/logout")) {
      revoked.push((init?.headers as Record<string, string>).Authorization!);
      return new Response("{}");
    }
    return new Response(
      JSON.stringify({
        session_token: `handle-${++handles}`,
        identity,
        expires_at: Date.now() / 1000 + 3600,
      }),
    );
  });
  const callback = `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`;
  const results = await Promise.allSettled([
    finishPortalLogin(callback),
    finishPortalLogin(callback),
  ]);
  expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
  expect(stored[AUTH_SESSION_KEY]).toMatchObject({ session_token: "handle-1" });
  expect(revoked).toEqual(["Bearer handle-2"]);
});

it("revokes an exchange exactly once when its queued attempt read fails", async () => {
  const attempt = await createPkceAttempt();
  stored[AUTH_ATTEMPT_KEY] = attempt;
  const read = vi.mocked(browser.storage.session.get).getMockImplementation()!;
  let attemptReads = 0;
  vi.mocked(browser.storage.session.get).mockImplementation(async (keys) => {
    if (keys === AUTH_ATTEMPT_KEY && ++attemptReads === 2) throw new Error("Attempt read failed");
    return read(keys);
  });
  const revoked: string[] = [];
  request.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/logout")) {
      revoked.push((init?.headers as Record<string, string>).Authorization!);
      return new Response("{}");
    }
    return new Response(
      JSON.stringify({
        session_token: "unused-read",
        identity,
        expires_at: Date.now() / 1000 + 3600,
      }),
    );
  });
  await expect(
    finishPortalLogin(
      `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`,
    ),
  ).rejects.toThrow("Attempt read failed");
  expect(stored[AUTH_SESSION_KEY]).toBeUndefined();
  expect(revoked).toEqual(["Bearer unused-read"]);
});

it.each([false, true])(
  "logout invalidates callbacks despite failed attempt deletion (exchange waiting: %s)",
  async (waiting) => {
    const attempt = await createPkceAttempt();
    stored[AUTH_ATTEMPT_KEY] = attempt;
    stored[AUTH_SESSION_KEY] = {
      session_token: "previous",
      identity,
      expires_at: Date.now() / 1000 + 3600,
    };
    local.portal_auth_owner = "previous-owner";
    const remove = vi.mocked(browser.storage.session.remove).getMockImplementation()!;
    vi.mocked(browser.storage.session.remove).mockImplementation(async (keys) => {
      if ([keys].flat().includes(AUTH_ATTEMPT_KEY)) throw new Error("Attempt deletion failed");
      await remove(keys);
    });
    let release!: () => void;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const revoked: string[] = [];
    request.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/exchange")) {
        entered();
        await paused;
        return new Response(
          JSON.stringify({ session_token: "late", identity, expires_at: Date.now() / 1000 + 3600 }),
        );
      }
      if (url.endsWith("/logout"))
        revoked.push((init?.headers as Record<string, string>).Authorization!);
      return new Response("{}");
    });
    const callback = `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`;
    const pending = waiting ? finishPortalLogin(callback).catch((error: Error) => error) : null;
    if (waiting) await reached;
    try {
      await expect(logoutFromPortal()).resolves.toBeUndefined();
      expect(stored[AUTH_SESSION_KEY]).toBeUndefined();
      expect(local.portal_auth_owner).toBeNull();
    } finally {
      release();
    }
    if (pending) expect(await pending).toMatchObject({ message: "Login canceled" });
    const exchanges = request.mock.calls.filter(([url]) => url.endsWith("/exchange")).length;
    await expect(finishPortalLogin(callback)).rejects.toThrow("Invalid or canceled");
    expect(request.mock.calls.filter(([url]) => url.endsWith("/exchange"))).toHaveLength(exchanges);
    expect(revoked).toEqual(waiting ? ["Bearer previous", "Bearer late"] : ["Bearer previous"]);
  },
);

it.each(["validation", "final sample"])(
  "does not report a credential that expires during %s as signed in",
  async (stage) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const session = { session_token: "expires", identity, expires_at: (now + 1000) / 1000 };
    stored[AUTH_SESSION_KEY] = session;
    request.mockImplementation(async (url: string) => {
      if (stage === "validation" && url.endsWith("/session")) clock.mockReturnValue(now + 1001);
      return new Response(JSON.stringify({ enabled: true }));
    });
    const read = vi.mocked(browser.storage.session.get).getMockImplementation()!;
    vi.mocked(browser.storage.session.get).mockImplementation(async (keys) => {
      if (stage === "final sample" && keys === AUTH_ATTEMPT_KEY) clock.mockReturnValue(now + 1001);
      return read(keys);
    });
    try {
      expect(await portalStatus()).toMatchObject({ signedIn: false, sessionUnavailable: false });
      expect(stored[AUTH_SESSION_KEY]).toEqual(session);
    } finally {
      clock.mockRestore();
    }
  },
);

it("rejects native selection queued behind account recovery and admits a subsequent stable click", async () => {
  const { preparePortalView, preparePortalSelection } = await import("@shared/portal-auth");
  local.portal_auth_owner = "unresolved-owner";
  local.portal_auth_epoch = "unresolved-epoch";
  stored.portal_auth_recovery = {
    phase: "pending",
    session: null,
    owner: null,
    epoch: "guest-epoch",
    browserSession: "guest-browser",
  };
  const initialization = preparePortalView();
  const selection = preparePortalSelection().catch((error: Error) => error);
  await initialization;
  expect(await selection).toMatchObject({ message: "Account changed" });
  await expect(preparePortalSelection()).resolves.toBe("guest-epoch");
});

it("rejects native text captured while queued recovery is restoring credentials", async () => {
  const { preparePortalView, preparePortalSelection } = await import("@shared/portal-auth");
  stored.portal_auth_recovery = {
    phase: "pending",
    session: null,
    owner: null,
    epoch: "guest-epoch",
    browserSession: "guest-browser",
  };
  let release!: () => void;
  const paused = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const reached = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const write = vi.mocked(browser.storage.session.set).getMockImplementation()!;
  vi.mocked(browser.storage.session.set).mockImplementation(async (values) => {
    if (values.optimizer_browser_session === "guest-browser") {
      entered();
      await paused;
    }
    await write(values);
  });
  const initialization = preparePortalView();
  await reached;
  const selection = preparePortalSelection().catch((error: Error) => error);
  release();
  await initialization;
  expect(await selection).toMatchObject({ message: "Account changed" });
  await expect(preparePortalSelection()).resolves.toBe("guest-epoch");
});

it("clears access and rejects persisted callbacks when logout cannot read or delete the attempt", async () => {
  const attempt = await createPkceAttempt();
  stored[AUTH_ATTEMPT_KEY] = attempt;
  stored[AUTH_SESSION_KEY] = {
    session_token: "previous",
    identity,
    expires_at: Date.now() / 1000 + 3600,
  };
  local.portal_auth_owner = "previous-owner";
  const read = vi.mocked(browser.storage.session.get).getMockImplementation()!;
  vi.mocked(browser.storage.session.get).mockImplementation(async (keys) => {
    if (keys === AUTH_ATTEMPT_KEY) throw new Error("Attempt read failed");
    return read(keys);
  });
  const remove = vi.mocked(browser.storage.session.remove).getMockImplementation()!;
  vi.mocked(browser.storage.session.remove).mockImplementation(async (keys) => {
    if ([keys].flat().includes(AUTH_ATTEMPT_KEY)) throw new Error("Attempt removal failed");
    await remove(keys);
  });
  request.mockResolvedValue(new Response("{}"));
  await expect(logoutFromPortal()).resolves.toBeUndefined();
  expect(stored[AUTH_SESSION_KEY]).toBeUndefined();
  expect(local.portal_auth_owner).toBeNull();
  vi.mocked(browser.storage.session.get).mockImplementation(read);
  request.mockClear();
  await expect(
    finishPortalLogin(
      `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`,
    ),
  ).rejects.toThrow("Invalid or canceled");
  expect(request).not.toHaveBeenCalled();
  request.mockImplementation(
    async (url: string) =>
      new Response(
        JSON.stringify(
          url.endsWith("/start")
            ? { authorization_url: "https://portal.test/authorize" }
            : { session_token: "fresh", identity, expires_at: Date.now() / 1000 + 3600 },
        ),
      ),
  );
  launch.mockImplementationOnce(async () => {
    const fresh = stored[AUTH_ATTEMPT_KEY] as { state: string };
    return `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=fresh&state=${fresh.state}`;
  });
  await expect(loginToPortal()).resolves.toBeUndefined();
  expect(stored[AUTH_SESSION_KEY]).toMatchObject({ session_token: "fresh" });
});

it.each([false, true])(
  "settles a canceled native attempt when cleanup fails (terminal write fails: %s)",
  async (writeFails) => {
    const canceled = new Error("Native window canceled");
    let attempt!: { state: string };
    launch.mockImplementationOnce(async () => {
      attempt = stored[AUTH_ATTEMPT_KEY] as { state: string };
      throw canceled;
    });
    request.mockImplementation(
      async (url: string) =>
        new Response(
          JSON.stringify(
            url.endsWith("/config")
              ? { enabled: true }
              : { authorization_url: "https://portal.test/authorize" },
          ),
        ),
    );
    const write = vi.mocked(browser.storage.session.set).getMockImplementation()!;
    vi.mocked(browser.storage.session.set).mockImplementation(async (values) => {
      if (writeFails && (values[AUTH_ATTEMPT_KEY] as { phase?: string } | undefined)?.phase)
        throw new Error("Terminal write failed");
      await write(values);
    });
    vi.mocked(browser.storage.session.remove).mockRejectedValueOnce(new Error("Removal failed"));
    await expect(loginToPortal()).rejects.toBe(canceled);
    expect(await portalStatus()).toMatchObject({ signedIn: false, pending: false });
    if (!writeFails) expect(stored[AUTH_ATTEMPT_KEY]).toMatchObject({ phase: "completed" });
    const callback = `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`;
    await expect(finishPortalLogin(callback)).rejects.toThrow("Invalid or canceled");
    expect(request.mock.calls.some(([url]) => url.endsWith("/exchange"))).toBe(false);
    launch.mockImplementationOnce(async () => {
      expect((stored[AUTH_ATTEMPT_KEY] as { state: string }).state).not.toBe(attempt.state);
      throw new Error("Fresh window closed");
    });
    await expect(loginToPortal()).rejects.toThrow("Fresh window closed");
    expect(launch).toHaveBeenCalledTimes(2);
  },
);

it("clears local access when the initial logout credential read fails", async () => {
  const attempt = await createPkceAttempt();
  stored[AUTH_ATTEMPT_KEY] = attempt;
  stored[AUTH_SESSION_KEY] = {
    session_token: "previous",
    identity,
    expires_at: Date.now() / 1000 + 3600,
  };
  local.portal_auth_owner = "previous-owner";
  local.optimizer_draft_private = { original: "private" };
  local.optimizer_panel_handoff_7_private = { improved: "private" };
  local.optimizer_selection_private = { text: "private" };
  const read = vi.mocked(browser.storage.session.get).getMockImplementation()!;
  let failed = false;
  vi.mocked(browser.storage.session.get).mockImplementation(async (keys) => {
    if (keys === AUTH_SESSION_KEY && !failed) {
      failed = true;
      throw new Error("Credential read failed");
    }
    return read(keys);
  });
  const remove = vi.mocked(browser.storage.session.remove).getMockImplementation()!;
  vi.mocked(browser.storage.session.remove).mockImplementation(async (keys) => {
    if ([keys].flat().includes(AUTH_ATTEMPT_KEY)) throw new Error("Attempt removal failed");
    await remove(keys);
  });
  await expect(logoutFromPortal()).resolves.toBeUndefined();
  expect(stored[AUTH_SESSION_KEY]).toBeUndefined();
  expect(local.portal_auth_owner).toBeNull();
  expect(local.optimizer_draft_private).toBeUndefined();
  expect(local.optimizer_panel_handoff_7_private).toBeUndefined();
  expect(local.optimizer_selection_private).toBeUndefined();
  request.mockClear();
  await expect(
    finishPortalLogin(
      `https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.chromiumapp.org/portal-callback#code=x&state=${attempt.state}`,
    ),
  ).rejects.toThrow("Invalid or canceled");
  expect(request).not.toHaveBeenCalled();
});

it("exposes the product checkout URL without changing guest authority", async () => {
  request.mockImplementation(
    async () =>
      new Response(
        JSON.stringify({
          enabled: true,
          purchase_url: "https://portal.test/ru/products/prompt_optimizer",
        }),
      ),
  );
  expect(await portalStatus()).not.toHaveProperty("purchaseUrl");
  expect(await portalStatus({ allowPurchase: true })).toMatchObject({
    signedIn: false,
    purchaseUrl: "https://portal.test/ru/products/prompt_optimizer",
  });
  expect(stored[AUTH_SESSION_KEY]).toBeUndefined();
});

it.each([
  "javascript:alert(1)",
  "https://portal.test/ru/auth-checkout?product=other",
  "https://portal.test/ru/products/prompt_optimizer&token=secret",
  "https://portal.test/ru/products/prompt_optimizer#paid",
])("does not expose invalid checkout %s", async (purchase_url) => {
  request.mockResolvedValue(new Response(JSON.stringify({ enabled: true, purchase_url })));
  expect((await portalStatus({ allowPurchase: true })) as unknown).not.toHaveProperty(
    "purchaseUrl",
  );
});

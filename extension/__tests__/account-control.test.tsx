import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { AccountControl } from "../entrypoints/popup/components/AccountControl";

vi.mock("@shared/constants", () => ({ BACKEND_MODE: "fastapi" }));
vi.mock("@shared/i18n", () => ({
  useT: () => ({
    accountSignedIn: "Signed in",
    accountGuest: "Guest",
    accountPending: "Pending",
    accountSignInAgain: "Sign in again",
    accountSignIn: "Sign in",
    accountSignOut: "Sign out",
    accountError: "Login failed",
    accountLogoutError: "Sign out failed",
    accountGuestContinue: "You can continue as a guest",
    accountReauthRequired: "Sign in required",
    accountUnavailable: "Account unavailable",
    accountRetry: "Retry",
  }),
}));

interface Status {
  enabled: boolean | null;
  signedIn: boolean;
  pending: boolean;
  sessionUnavailable?: boolean;
  userId?: string;
}
const signedIn: Status = { enabled: true, signedIn: true, pending: false, userId: "user-a" };
const guest: Status = { enabled: true, signedIn: false, pending: false };
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
let host: HTMLDivElement;
let root: Root;
let requests: ReturnType<typeof deferred<unknown>>[];
let logout: ReturnType<typeof deferred<{ ok: boolean }>>;
beforeEach(() => {
  vi.stubEnv("FIREFOX", "");
  vi.useFakeTimers();
  requests = [];
  logout = deferred();
  vi.mocked(browser.runtime.sendMessage).mockImplementation((message) => {
    if ((message as { type: string }).type === "AUTH_LOGOUT") return logout.promise;
    if ((message as { type: string }).type === "AUTH_STATUS") {
      const request = deferred<unknown>();
      requests.push(request);
      return request.promise;
    }
    return Promise.resolve({ ok: true });
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
async function mount() {
  await act(async () => root.render(<AccountControl />));
  await act(async () => requests[0]!.resolve(signedIn));
}
async function focus() {
  await act(async () => window.dispatchEvent(new Event("focus")));
}
function signOut() {
  [...host.querySelectorAll("button")].find((button) => button.textContent === "Sign out")!.click();
}

it("keeps the newest focus status when older requests finish later", async () => {
  await mount();
  await focus();
  await focus();
  await act(async () => requests[2]!.resolve(guest));
  await act(async () => requests[1]!.resolve(signedIn));
  expect(host.textContent).toContain("Guest");
  expect(host.textContent).not.toContain("Sign out");
});

it("ignores a pending poll that finishes after the logout refresh", async () => {
  await act(async () => root.render(<AccountControl />));
  await act(async () => requests[0]!.resolve({ ...signedIn, pending: true }));
  await act(async () => vi.advanceTimersByTime(1500));
  await act(async () => signOut());
  await act(async () => logout.resolve({ ok: true }));
  await act(async () => requests[2]!.resolve(guest));
  await act(async () => requests[1]!.resolve(signedIn));
  expect(host.textContent).toContain("Guest");
  expect(host.textContent).not.toContain("Sign out");
});

it("invalidates an older focus request as soon as logout starts", async () => {
  await mount();
  await focus();
  await act(async () => signOut());
  await act(async () => requests[1]!.resolve({ ...guest, enabled: false }));
  expect(host.textContent).toContain("Signed in");
  expect(host.querySelector("button")?.disabled).toBe(true);
  await act(async () => logout.resolve({ ok: true }));
  await act(async () => requests[2]!.resolve(guest));
  expect(host.textContent).toContain("Guest");
});

it("ignores status from the discarded StrictMode effect", async () => {
  await act(async () =>
    root.render(
      <StrictMode>
        <AccountControl />
      </StrictMode>,
    ),
  );
  await act(async () => requests[1]!.resolve(guest));
  await act(async () => requests[0]!.resolve(signedIn));
  expect(host.textContent).toContain("Guest");
  expect(host.textContent).not.toContain("Sign out");
});

it("accepts a slow pending poll without spawning requests that supersede it", async () => {
  await act(async () => root.render(<AccountControl />));
  await act(async () => requests[0]!.resolve({ ...signedIn, pending: true }));
  await act(async () => vi.advanceTimersByTime(1500));
  await act(async () => vi.advanceTimersByTime(6000));
  expect(requests).toHaveLength(2);
  await act(async () => requests[1]!.resolve(guest));
  expect(host.textContent).toContain("Guest");
  expect(host.textContent).not.toContain("Pending");
});

it("shows reauthentication instead of guest for retained expired credentials", async () => {
  await act(async () => root.render(<AccountControl />));
  await act(async () => requests[0]!.resolve({ ...signedIn, signedIn: false }));
  expect(host.textContent).toContain("Sign in required");
  expect(host.textContent).not.toContain("Guest");
  expect(host.textContent).not.toContain("Retry");
  expect(
    [...host.querySelectorAll("button")].find((button) => button.textContent === "Sign in again")
      ?.disabled,
  ).toBe(false);
});

it("reports failed logout without promising guest access", async () => {
  await mount();
  await act(async () => signOut());
  await act(async () => logout.resolve({ ok: false }));
  await act(async () => requests[1]!.resolve(signedIn));
  expect(host.textContent).toContain("Sign out failed");
  expect(host.textContent).not.toContain("Login failed");
  expect(host.textContent).not.toContain("continue as a guest");
});

it("recovers unavailable config with bounded retries and a manual Retry", async () => {
  await act(async () => root.render(<AccountControl />));
  await act(async () => requests[0]!.resolve({ ...guest, enabled: null }));
  expect(host.textContent).toContain("Retry");
  for (let retry = 1; retry <= 3; retry++) {
    await act(async () => vi.advanceTimersByTime(1500));
    await act(async () => requests[retry]!.resolve({ ...guest, enabled: null }));
  }
  await act(async () => vi.advanceTimersByTime(15000));
  expect(requests).toHaveLength(4);
  await act(async () =>
    [...host.querySelectorAll("button")].find((button) => button.textContent === "Retry")!.click(),
  );
  await act(async () => requests[4]!.resolve(guest));
  expect(host.textContent).toContain("Guest");
  expect(host.textContent).not.toContain("Retry");
});

it("offers Retry after the initial status transport fails", async () => {
  vi.mocked(browser.runtime.sendMessage).mockRejectedValueOnce(new Error("Disconnected"));
  await act(async () => root.render(<AccountControl />));
  expect(host.textContent).toContain("Account unavailable");
  expect(host.textContent).toContain("Retry");
  await act(async () => vi.advanceTimersByTime(1500));
  await act(async () => requests[0]!.resolve(guest));
  expect(host.textContent).toContain("Guest");
});

it("retries temporary session outages without requiring reauthentication or offering guest access", async () => {
  const unavailable: Status = { ...signedIn, signedIn: false, sessionUnavailable: true };
  await act(async () => root.render(<AccountControl />));
  await act(async () => requests[0]!.resolve(unavailable));
  expect(host.textContent).toContain("Account unavailable");
  expect(host.textContent).toContain("Retry");
  expect(host.textContent).not.toContain("Sign in required");
  expect(host.textContent).not.toContain("Guest");
  expect(
    [...host.querySelectorAll("button")].find((button) => button.textContent === "Sign in again")
      ?.disabled,
  ).toBe(true);
  for (let retry = 1; retry <= 3; retry++) {
    await act(async () => vi.advanceTimersByTime(1500));
    await act(async () => requests[retry]!.resolve(unavailable));
  }
  await act(async () => vi.advanceTimersByTime(15000));
  expect(requests).toHaveLength(4);
  await act(async () =>
    [...host.querySelectorAll("button")].find((button) => button.textContent === "Retry")!.click(),
  );
  await act(async () => requests[4]!.resolve(signedIn));
  expect(host.textContent).toContain("Signed in");
  expect(host.textContent).not.toContain("Retry");
});

it.each([true, false])(
  "limits guest continuation after login failure to actual guests: retained=%s",
  async (retained) => {
    await act(async () => root.render(<AccountControl />));
    await act(async () =>
      requests[0]!.resolve(retained ? { ...signedIn, signedIn: false } : guest),
    );
    vi.mocked(browser.runtime.sendMessage).mockResolvedValueOnce({ ok: false });
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find((button) => button.textContent === (retained ? "Sign in again" : "Sign in"))!
        .click(),
    );
    await act(async () =>
      requests[1]!.resolve(retained ? { ...signedIn, signedIn: false } : guest),
    );
    expect(host.textContent).toContain("Login failed");
    expect(host.textContent?.includes("continue as a guest")).toBe(!retained);
  },
);

it("ignores a stale failed status request after a newer success", async () => {
  await act(async () => root.render(<AccountControl />));
  await focus();
  await act(async () => requests[1]!.resolve(signedIn));
  await act(async () => requests[0]!.reject(new Error("Old request disconnected")));
  expect(host.textContent).toContain("Signed in");
  expect(host.textContent).not.toContain("Retry");
  expect(host.querySelector("button")?.disabled).toBe(false);
});

it.each(["AUTH_LOGIN", "AUTH_LOGOUT"])(
  "shows unavailable status without an action error after successful %s",
  async (type) => {
    await mount();
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find(
          (button) => button.textContent === (type === "AUTH_LOGIN" ? "Sign in again" : "Sign out"),
        )!
        .click(),
    );
    if (type === "AUTH_LOGOUT") await act(async () => logout.resolve({ ok: true }));
    await act(async () => requests[1]!.reject(new Error("Status disconnected")));
    expect(host.textContent).toContain("Account unavailable");
    expect(host.textContent).toContain("Retry");
    expect(host.textContent).not.toContain("Login failed");
    expect(host.textContent).not.toContain("Sign out failed");
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "Retry")!
        .click(),
    );
    await act(async () => requests[2]!.resolve(type === "AUTH_LOGIN" ? signedIn : guest));
    expect(host.textContent).toContain(type === "AUTH_LOGIN" ? "Signed in" : "Guest");
    expect(host.textContent).not.toContain("Retry");
  },
);

it("offers bounded retries after explicit initial status failure", async () => {
  await act(async () => root.render(<AccountControl />));
  await act(async () => requests[0]!.resolve({ ok: false, error: "storage failed" }));
  expect(host.textContent).toContain("Account unavailable");
  expect(host.textContent).toContain("Retry");
  for (let retry = 1; retry <= 3; retry++) {
    await act(async () => vi.advanceTimersByTime(1500));
    await act(async () => requests[retry]!.resolve({ ok: false }));
  }
  await act(async () => vi.advanceTimersByTime(15000));
  expect(requests).toHaveLength(4);
  await act(async () =>
    [...host.querySelectorAll("button")].find((button) => button.textContent === "Retry")!.click(),
  );
  await act(async () => requests[4]!.resolve(guest));
  expect(host.textContent).toContain("Guest");
  expect(host.textContent).not.toContain("Retry");
});

it.each([{ ok: false }, undefined, null, {}, { enabled: true }, "invalid"])(
  "marks stale signed-in status unavailable after an invalid reply: %j",
  async (reply) => {
    await mount();
    await focus();
    await act(async () => requests[1]!.resolve(reply));
    expect(host.textContent).toContain("Account unavailable");
    expect(host.textContent).not.toContain("Signed in");
    expect(host.textContent).toContain("Retry");
    expect(host.textContent).toContain("Sign out");
  },
);

it("ignores an older explicit status failure after a newer success", async () => {
  await act(async () => root.render(<AccountControl />));
  await focus();
  await act(async () => requests[1]!.resolve(signedIn));
  await act(async () => requests[0]!.resolve({ ok: false }));
  expect(host.textContent).toContain("Signed in");
  expect(host.textContent).not.toContain("Retry");
});

it("updates the existing polite live region across asynchronous account states", async () => {
  await act(async () => root.render(<AccountControl />));
  const region = host.querySelector('[role="status"]');
  expect(region).not.toBeNull();
  expect(region!.getAttribute("aria-live")).toBe("polite");
  expect(region!.getAttribute("aria-atomic")).toBe("true");
  expect(region!.textContent).toBe("");
  await act(async () => requests[0]!.resolve(guest));
  expect(region!.textContent).toBe("Guest");
  for (const [value, text] of [
    [signedIn, "Signed in"],
    [{ ...signedIn, signedIn: false }, "Sign in required"],
    [{ ...signedIn, signedIn: false, sessionUnavailable: true }, "Account unavailable"],
    [guest, "Guest"],
  ] as const) {
    await focus();
    await act(async () => requests.at(-1)!.resolve(value));
    expect(host.querySelector('[role="status"]')).toBe(region);
    expect(region!.textContent).toBe(text);
  }
});

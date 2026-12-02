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
    accountError: "Account error",
  }),
}));

interface Status {
  enabled: boolean;
  signedIn: boolean;
  pending: boolean;
  userId?: string;
}
const signedIn: Status = { enabled: true, signedIn: true, pending: false, userId: "user-a" };
const guest: Status = { enabled: true, signedIn: false, pending: false };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
let host: HTMLDivElement;
let root: Root;
let requests: ReturnType<typeof deferred<Status>>[];
let logout: ReturnType<typeof deferred<{ ok: boolean }>>;
beforeEach(() => {
  vi.stubEnv("FIREFOX", "");
  vi.useFakeTimers();
  requests = [];
  logout = deferred();
  vi.mocked(browser.runtime.sendMessage).mockImplementation((message) => {
    if ((message as { type: string }).type === "AUTH_LOGOUT") return logout.promise;
    if ((message as { type: string }).type === "AUTH_STATUS") {
      const request = deferred<Status>();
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

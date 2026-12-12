import { act, StrictMode, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import type { RateLimitInfo } from "@shared/types";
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
    accountRefresh: "Refresh",
    accountIdentity: (id: string) => `Account: ${id}`,
    packageBuy: "Buy Prompt Optimizer package",
    packagePurchaseError: "Could not open purchase",
    packageNoPackage: "No purchased package",
    packageUnavailable: "Package unavailable",
    packageChecking: "Checking package…",
    packageContextIneligible:
      "Only installation quota is available in this context. Open a regular browser window to use a paid package.",
    packageNotChecked: "Paid package cannot be checked right now",
    packageBalance: (remaining: number, total: number) =>
      `Available ${remaining}; purchased ${total}`,
    packageReserved: (n: number) => `Reserved ${n}`,
    paidQuotaExhausted: "Package exhausted",
    quotaPending: "Units temporarily reserved",
    packageGuestBonus: "Email bonus is free guest quota, not a purchase",
  }),
}));

interface Status {
  enabled: boolean | null;
  signedIn: boolean;
  pending: boolean;
  sessionUnavailable?: boolean;
  userId?: string;
  purchaseUrl?: string;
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
  vi.mocked(browser.tabs.create).mockClear();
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

const paidQuota: RateLimitInfo = {
  quota_source: "paid",
  remaining: 7,
  total: 10,
  pending_improvements: 2,
  exhausted: false,
  per_day_remaining: 7,
  per_day_total: 10,
  per_minute_remaining: 7,
  per_minute_total: 10,
};
async function mountPackage(quota: RateLimitInfo | null, unavailable = false, onRetry = vi.fn()) {
  await act(async () =>
    root.render(
      <AccountControl quota={quota} quotaUnavailable={unavailable} onRetryQuota={onRetry} />,
    ),
  );
  await act(async () =>
    requests[0]!.resolve({
      ...signedIn,
      purchaseUrl: "https://portal.test/ru/products/prompt_optimizer",
    }),
  );
}
it("shows verified account and server purchased, available and reserved quantities", async () => {
  await mountPackage(paidQuota);
  expect(host.textContent).toContain("Account: user-a");
  expect(host.textContent).toContain("Available 7; purchased 10");
  expect(host.textContent).toContain("Reserved 2");
});
it.each([
  [{ ...paidQuota, remaining: 0 }, "Units temporarily reserved"],
  [{ ...paidQuota, remaining: 0, exhausted: true }, "Package exhausted"],
])("distinguishes reservation and exhaustion %j", async (quota, message) => {
  await mountPackage(quota);
  expect(host.textContent).toContain(message);
});
it("hides stale balance on an outage and retries server status", async () => {
  const retry = vi.fn();
  await mountPackage(paidQuota, true, retry);
  expect(host.textContent).toContain("Package unavailable");
  expect(host.textContent).not.toContain("Available 7");
  await act(async () =>
    [...host.querySelectorAll("button")].find((b) => b.textContent === "Retry")!.click(),
  );
  expect(retry).toHaveBeenCalledOnce();
});
it("shows verified absence separately from failed balance lookup", async () => {
  await mountPackage({ ...paidQuota, quota_source: "installation", paid_capability_absent: true });
  expect(host.textContent).toContain("No purchased package");
  expect(host.textContent).not.toContain("Available 7");
});
it("opens product checkout without changing the displayed entitlement", async () => {
  await mountPackage({ ...paidQuota, quota_source: "installation", paid_capability_absent: true });
  await act(async () =>
    [...host.querySelectorAll("button")]
      .find((b) => b.textContent === "Buy Prompt Optimizer package")!
      .click(),
  );
  expect(browser.tabs.create).not.toHaveBeenCalled();
  await act(async () => requests.at(-1)!.resolve(readyToBuy));
  expect(browser.tabs.create).toHaveBeenCalledWith({
    url: "https://portal.test/ru/products/prompt_optimizer",
  });
  expect(host.textContent).toContain("No purchased package");
  expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
    expect.objectContaining({ type: "IMPROVE_REQUEST" }),
  );
});
it("clears package and identity when fresh status becomes guest", async () => {
  await mountPackage(paidQuota);
  await focus();
  await act(async () => requests.at(-1)!.resolve(guest));
  expect(host.textContent).not.toContain("Available 7");
  expect(host.textContent).not.toContain("Account: user-a");
});

it("reports failed purchase navigation without changing authority", async () => {
  vi.mocked(browser.tabs.create).mockRejectedValueOnce(new Error("Tab unavailable"));
  await mountPackage(paidQuota);
  await act(async () =>
    [...host.querySelectorAll("button")]
      .find((b) => b.textContent === "Buy Prompt Optimizer package")!
      .click(),
  );
  await act(async () => requests.at(-1)!.resolve(readyToBuy));
  expect(host.textContent).toContain("Could not open purchase");
  expect(host.textContent).toContain("Available 7; purchased 10");
});

it("does not claim absence when the paid lookup is disabled", async () => {
  await mountPackage({
    ...paidQuota,
    quota_source: "installation",
    paid_access_status: "disabled",
    paid_capability_absent: false,
  });
  expect(host.textContent).toContain("Paid package cannot be checked right now");
  expect(host.textContent).not.toContain("No purchased package");
  expect(host.textContent).not.toContain("Available 7");
});

const readyToBuy: Status = {
  ...signedIn,
  purchaseUrl: "https://portal.test/ru/products/prompt_optimizer",
};
function buyButton() {
  return [...host.querySelectorAll("button")].find(
    (button) => button.textContent === "Buy Prompt Optimizer package",
  );
}

it.each([
  ["paid balance", paidQuota],
  [
    "verified absence",
    { ...paidQuota, quota_source: "installation", paid_capability_absent: true },
  ],
] as const)(
  "blocks signed-in checkout while refreshing %s until the lookup completes",
  async (_label, quota) => {
    await mountPackage(quota);
    await act(async () => root.render(<AccountControl quota={quota} quotaLookupPending />));
    expect(host.textContent).toContain("Checking package…");
    expect(host.textContent).not.toContain("No purchased package");
    expect(host.textContent).not.toContain("Available 7");
    expect(buyButton()!.disabled).toBe(true);
    const statusRequests = requests.length;
    await act(async () => buyButton()!.click());
    expect(requests).toHaveLength(statusRequests);
    expect(browser.tabs.create).not.toHaveBeenCalled();

    await act(async () => root.render(<AccountControl quota={quota} quotaLookupPending={false} />));
    expect(buyButton()!.disabled).toBe(false);
    await act(async () => buyButton()!.click());
    await act(async () => requests.at(-1)!.resolve(readyToBuy));
    expect(browser.tabs.create).toHaveBeenCalledExactlyOnceWith({ url: readyToBuy.purchaseUrl });
  },
);

it("keeps guest checkout available during a package lookup", async () => {
  const guestOffer = { ...guest, purchaseUrl: readyToBuy.purchaseUrl };
  await act(async () => root.render(<AccountControl quotaLookupPending />));
  await act(async () => requests[0]!.resolve(guestOffer));
  expect(buyButton()!.disabled).toBe(false);
  await act(async () => buyButton()!.click());
  await act(async () => requests.at(-1)!.resolve(guestOffer));
  expect(browser.tabs.create).toHaveBeenCalledExactlyOnceWith({ url: guestOffer.purchaseUrl });
});

it("revokes checkout when a package lookup starts during purchase validation", async () => {
  await mountPackage(paidQuota);
  await act(async () => buyButton()!.click());
  await act(async () => root.render(<AccountControl quota={paidQuota} quotaLookupPending />));
  await act(async () => requests.at(-1)!.resolve(readyToBuy));
  expect(browser.tabs.create).not.toHaveBeenCalled();
  expect(buyButton()!.disabled).toBe(true);
});

it("requires a completed package lookup when fresh guest checkout validation becomes signed in", async () => {
  await act(async () => root.render(<AccountControl quota={paidQuota} quotaLookupPending />));
  await act(async () => requests[0]!.resolve({ ...guest, purchaseUrl: readyToBuy.purchaseUrl }));
  await act(async () => buyButton()!.click());
  await act(async () => requests.at(-1)!.resolve(readyToBuy));
  expect(browser.tabs.create).not.toHaveBeenCalled();
  expect(buyButton()!.disabled).toBe(true);
});

it.each([
  ["paid balance", paidQuota, "Available 7; purchased 10"],
  [
    "verified absence",
    { ...paidQuota, quota_source: "installation", paid_capability_absent: true },
    "No purchased package",
  ],
] as const)(
  "waits for initial GET_LIMITS before signed-in checkout with %s",
  async (_label, readyQuota, message) => {
    const limits = deferred<RateLimitInfo>();
    const sendMessage = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
    vi.mocked(browser.runtime.sendMessage).mockImplementation((request, ...args) => {
      if ((request as { type: string }).type === "GET_LIMITS") return limits.promise;
      return sendMessage(request, ...args);
    });
    function InitialLimits() {
      const [quota, setQuota] = useState<RateLimitInfo | null>(null);
      useEffect(() => {
        void browser.runtime.sendMessage({ type: "GET_LIMITS" }).then((value) => {
          setQuota(value as RateLimitInfo);
        });
      }, []);
      return <AccountControl quota={quota} />;
    }
    await act(async () => root.render(<InitialLimits />));
    await act(async () => requests[0]!.resolve(readyToBuy));
    await focus();
    await act(async () => requests[1]!.resolve(readyToBuy));
    expect(host.textContent).toContain("Package unavailable");
    expect(buyButton()!.disabled).toBe(true);
    await act(async () => buyButton()!.click());
    expect(requests).toHaveLength(2);
    expect(browser.tabs.create).not.toHaveBeenCalled();

    await act(async () => limits.resolve(readyQuota));
    expect(host.textContent).toContain(message);
    expect(buyButton()!.disabled).toBe(false);
    await act(async () => buyButton()!.click());
    await act(async () => requests.at(-1)!.resolve(readyToBuy));
    expect(browser.tabs.create).toHaveBeenCalledExactlyOnceWith({
      url: readyToBuy.purchaseUrl,
    });
  },
);

it("blocks signed-in checkout when quota does not verify paid capability", async () => {
  await mountPackage({ ...paidQuota, quota_source: "installation" });
  expect(host.textContent).toContain("Package unavailable");
  expect(buyButton()!.disabled).toBe(true);
  await act(async () => buyButton()!.click());
  expect(browser.tabs.create).not.toHaveBeenCalled();
});

it.each(["disabled", "quota-outage", "account-outage"] as const)(
  "blocks a cached purchase URL after %s",
  async (signal) => {
    await mountPackage(paidQuota);
    vi.mocked(browser.tabs.create).mockClear();
    if (signal === "account-outage") {
      await focus();
      await act(async () => requests.at(-1)!.reject(new Error("offline")));
    } else {
      await act(async () =>
        root.render(
          <AccountControl
            quota={
              signal === "disabled"
                ? { ...paidQuota, quota_source: "installation", paid_access_status: "disabled" }
                : paidQuota
            }
            quotaUnavailable={signal === "quota-outage"}
          />,
        ),
      );
    }
    const button = buyButton();
    expect(!button || button.disabled).toBe(true);
    if (button) await act(async () => button.click());
    expect(browser.tabs.create).not.toHaveBeenCalled();
  },
);

it.each([{ ...signedIn }, { ...readyToBuy, sessionUnavailable: true }])(
  "requires fresh purchase readiness before navigating: %j",
  async (freshStatus) => {
    await mountPackage(paidQuota);
    vi.mocked(browser.tabs.create).mockClear();
    await act(async () => buyButton()!.click());
    expect(browser.tabs.create).not.toHaveBeenCalled();
    await act(async () => requests.at(-1)!.resolve(freshStatus));
    expect(browser.tabs.create).not.toHaveBeenCalled();
  },
);

it("does not navigate when purchase readiness refresh fails", async () => {
  await mountPackage(paidQuota);
  vi.mocked(browser.tabs.create).mockClear();
  await act(async () => buyButton()!.click());
  expect(browser.tabs.create).not.toHaveBeenCalled();
  await act(async () => requests.at(-1)!.reject(new Error("offline")));
  expect(browser.tabs.create).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Could not open purchase");
});

it("rechecks a disabled quota signal received during purchase validation", async () => {
  await mountPackage(paidQuota);
  vi.mocked(browser.tabs.create).mockClear();
  await act(async () => buyButton()!.click());
  expect(browser.tabs.create).not.toHaveBeenCalled();
  await act(async () =>
    root.render(
      <AccountControl
        quota={{ ...paidQuota, quota_source: "installation", paid_access_status: "disabled" }}
      />,
    ),
  );
  await act(async () => requests.at(-1)!.resolve(readyToBuy));
  expect(browser.tabs.create).not.toHaveBeenCalled();
});

it("includes the hosting window when requesting account status", async () => {
  vi.mocked(browser.windows.getCurrent).mockResolvedValueOnce({
    id: 17,
    incognito: false,
  } as browser.Windows.Window);
  await act(async () => root.render(<AccountControl epoch="current-account" />));
  expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
    type: "AUTH_STATUS",
    source_window_id: 17,
    account_epoch: "current-account",
  });
  await act(async () => requests[0]!.resolve(guest));
  expect(host.textContent).toContain("Guest");
});

it("requires a new Buy click when the accepted account identity changes", async () => {
  await mountPackage(paidQuota);
  await act(async () => buyButton()!.click());
  await act(async () => requests.at(-1)!.resolve({ ...readyToBuy, userId: "user-b" }));
  expect(browser.tabs.create).not.toHaveBeenCalled();
});

it("requires package readiness if guest checkout validation becomes signed in", async () => {
  await act(async () => root.render(<AccountControl quota={null} />));
  await act(async () => requests[0]!.resolve({ ...guest, purchaseUrl: readyToBuy.purchaseUrl }));
  await act(async () => buyButton()!.click());
  await act(async () => requests.at(-1)!.resolve(readyToBuy));
  expect(browser.tabs.create).not.toHaveBeenCalled();
  expect(buyButton()!.disabled).toBe(true);
});

it("retains guest checkout after a fresh readiness response", async () => {
  await act(async () => root.render(<AccountControl />));
  const guestOffer = { ...guest, purchaseUrl: readyToBuy.purchaseUrl };
  await act(async () => requests[0]!.resolve(guestOffer));
  await act(async () => buyButton()!.click());
  expect(browser.tabs.create).not.toHaveBeenCalled();
  await act(async () => requests.at(-1)!.resolve(guestOffer));
  expect(browser.tabs.create).toHaveBeenCalledWith({ url: guestOffer.purchaseUrl });
});

it("ignores purchase validation superseded by a failed account refresh", async () => {
  await mountPackage(paidQuota);
  await act(async () => buyButton()!.click());
  const validation = requests.at(-1)!;
  await focus();
  await act(async () => requests.at(-1)!.reject(new Error("offline")));
  await act(async () => validation.resolve(readyToBuy));
  expect(browser.tabs.create).not.toHaveBeenCalled();
});

it.each(["validation-first", "focus-first"] as const)(
  "finishes a purchase using the latest healthy focus status: %s",
  async (order) => {
    await mountPackage(paidQuota);
    await act(async () => buyButton()!.click());
    const validation = requests.at(-1)!;
    await focus();
    const latest = requests.at(-1)!;
    if (order === "validation-first") {
      await act(async () => validation.resolve(readyToBuy));
      expect(browser.tabs.create).not.toHaveBeenCalled();
    }
    await act(async () =>
      latest.resolve({ ...readyToBuy, purchaseUrl: "https://portal.test/latest-checkout" }),
    );
    expect(browser.tabs.create).toHaveBeenCalledExactlyOnceWith({
      url: "https://portal.test/latest-checkout",
    });
    if (order === "focus-first") await act(async () => validation.resolve(readyToBuy));
    expect(browser.tabs.create).toHaveBeenCalledTimes(1);
    expect(host.textContent).not.toContain("Could not open purchase");
  },
);

it("uses a newer healthy status when the superseded purchase refresh fails", async () => {
  await mountPackage(paidQuota);
  await act(async () => buyButton()!.click());
  const validation = requests.at(-1)!;
  await focus();
  await act(async () => validation.reject(new Error("Old request disconnected")));
  expect(browser.tabs.create).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain("Could not open purchase");
  await act(async () => requests.at(-1)!.resolve(readyToBuy));
  expect(browser.tabs.create).toHaveBeenCalledExactlyOnceWith({
    url: "https://portal.test/ru/products/prompt_optimizer",
  });
});

it.each(
  (["validation-first", "focus-first"] as const).flatMap((order) =>
    [
      { ...readyToBuy, enabled: false },
      { ...readyToBuy, signedIn: false },
      { ...readyToBuy, pending: true },
      { ...readyToBuy, sessionUnavailable: true },
      { ...signedIn },
    ].map((revoked) => ({ order, revoked })),
  ),
)(
  "keeps a superseded purchase blocked after latest readiness revocation: $order $revoked",
  async ({ order, revoked }) => {
    await mountPackage(paidQuota);
    await act(async () => buyButton()!.click());
    const validation = requests.at(-1)!;
    await focus();
    const latest = requests.at(-1)!;
    if (order === "validation-first") await act(async () => validation.resolve(readyToBuy));
    await act(async () => latest.resolve(revoked));
    if (order === "focus-first") await act(async () => validation.resolve(readyToBuy));
    expect(browser.tabs.create).not.toHaveBeenCalled();
    expect(!buyButton() || buyButton()!.disabled).toBe(true);
  },
);

it.each(["validation-first", "focus-first"] as const)(
  "reports a latest status failure while a superseded purchase awaits validation: %s",
  async (order) => {
    await mountPackage(paidQuota);
    await act(async () => buyButton()!.click());
    const validation = requests.at(-1)!;
    await focus();
    const latest = requests.at(-1)!;
    if (order === "validation-first") await act(async () => validation.resolve(readyToBuy));
    await act(async () => latest.reject(new Error("Latest request disconnected")));
    if (order === "focus-first") await act(async () => validation.resolve(readyToBuy));
    expect(browser.tabs.create).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Could not open purchase");
    expect(host.textContent).toContain("Account unavailable");
  },
);

it("cancels a pending purchase when the account epoch changes", async () => {
  await mountPackage(paidQuota);
  await act(async () => buyButton()!.click());
  const validation = requests.at(-1)!;
  await act(async () => root.render(<AccountControl quota={paidQuota} epoch="new-account" />));
  await act(async () => requests.at(-1)!.resolve(readyToBuy));
  await act(async () => validation.resolve(readyToBuy));
  expect(browser.tabs.create).not.toHaveBeenCalled();
});

it("cancels a pending purchase when the component unmounts", async () => {
  await mountPackage(paidQuota);
  await act(async () => buyButton()!.click());
  const validation = requests.at(-1)!;
  await act(async () => root.render(null));
  await act(async () => validation.resolve(readyToBuy));
  expect(browser.tabs.create).not.toHaveBeenCalled();
});

it.each(["disabled", "quota-outage", "paid-disabled", "quota-pending", "unverified"] as const)(
  "rechecks %s while a purchase waits for a superseding focus refresh",
  async (signal) => {
    await mountPackage(paidQuota);
    await act(async () => buyButton()!.click());
    const validation = requests.at(-1)!;
    await focus();
    const latest = requests.at(-1)!;
    await act(async () => validation.resolve(readyToBuy));
    await act(async () =>
      root.render(
        <AccountControl
          disabled={signal === "disabled"}
          quotaUnavailable={signal === "quota-outage"}
          quota={
            signal === "paid-disabled"
              ? { ...paidQuota, paid_access_status: "disabled" }
              : signal === "quota-pending"
                ? null
                : signal === "unverified"
                  ? { ...paidQuota, quota_source: "installation" }
                  : paidQuota
          }
        />,
      ),
    );
    await act(async () => latest.resolve(readyToBuy));
    expect(browser.tabs.create).not.toHaveBeenCalled();
  },
);

it("cancels a pending purchase when logout invalidates account status", async () => {
  await mountPackage(paidQuota);
  await act(async () => buyButton()!.click());
  const validation = requests.at(-1)!;
  await act(async () => signOut());
  await act(async () => logout.resolve({ ok: true }));
  await act(async () => requests.at(-1)!.resolve(readyToBuy));
  await act(async () => validation.resolve(readyToBuy));
  expect(browser.tabs.create).not.toHaveBeenCalled();
});

it.each([false, true])(
  "explains installation-only context without retry or checkout (signedIn=%s)",
  async (authenticated) => {
    const retry = vi.fn();
    const quota = {
      ...paidQuota,
      quota_source: "installation" as const,
      paid_context_ineligible: true,
    };
    await act(async () => root.render(<AccountControl quota={quota} onRetryQuota={retry} />));
    await act(async () =>
      requests[0]!.resolve({
        ...(authenticated ? signedIn : guest),
        purchaseUrl: "https://portal.test/ru/products/prompt_optimizer",
      }),
    );
    expect(host.textContent).toContain("Only installation quota is available in this context");
    expect(host.textContent).not.toContain("Package unavailable");
    expect(host.textContent).not.toContain("No purchased package");
    expect(
      [...host.querySelectorAll("button")].find((b) => b.textContent === "Retry"),
    ).toBeUndefined();
    expect(
      [...host.querySelectorAll("button")].find((b) => b.textContent === "Refresh"),
    ).toBeUndefined();
    expect(
      [...host.querySelectorAll("button")].find(
        (b) => b.textContent === (authenticated ? "Sign in again" : "Sign in"),
      ),
    ).toBeDefined();
    const buy = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Buy Prompt Optimizer package",
    );
    if (buy) expect(buy.disabled).toBe(true);
    expect(browser.tabs.create).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
  },
);

it.each(
  (["quota-first", "status-first"] as const).flatMap((order) =>
    (
      [
        "pending",
        "paid-disabled",
        "ineligible",
        "unverified",
        "outage",
        "disabled",
        "healthy",
        "guest",
      ] as const
    ).map((signal) => ({ order, signal })),
  ),
)(
  "checks the committed editor after same-turn $signal revocation and $order validation",
  async ({ order, signal }) => {
    vi.useRealTimers();
    type EditorState = {
      quota: RateLimitInfo;
      quotaLookupPending?: boolean;
      quotaUnavailable?: boolean;
      disabled?: boolean;
    };
    let publish!: (state: EditorState) => void;
    function Editor() {
      const [state, setState] = useState<EditorState>({ quota: paidQuota });
      useEffect(() => {
        publish = setState;
      }, []);
      return <AccountControl {...state} />;
    }
    await act(async () => root.render(<Editor />));
    const offer =
      signal === "guest" ? { ...guest, purchaseUrl: readyToBuy.purchaseUrl } : readyToBuy;
    await act(async () => requests[0]!.resolve(offer));
    await act(async () => buyButton()!.click());
    const validation = requests.at(-1)!;
    const next: EditorState = {
      quota:
        signal === "paid-disabled"
          ? { ...paidQuota, paid_access_status: "disabled" }
          : signal === "ineligible"
            ? { ...paidQuota, paid_context_ineligible: true }
            : signal === "unverified"
              ? { ...paidQuota, quota_source: "installation" }
              : paidQuota,
      quotaLookupPending: signal === "pending" || signal === "guest",
      quotaUnavailable: signal === "outage",
      disabled: signal === "disabled",
    };
    // Runtime replies and editor updates may arrive within one browser task.
    // Keep this outside act: it must not flush the parent before the reply.
    const warnings = vi.spyOn(console, "error").mockImplementation(() => {});
    if (order === "status-first") validation.resolve(offer);
    publish(next);
    if (order === "quota-first") validation.resolve(offer);
    const allowed = signal === "healthy" || signal === "guest";
    await vi.waitFor(() => expect(buyButton()!.disabled).toBe(!allowed), { interval: 1 });
    await act(async () => {});
    warnings.mockRestore();
    expect(
      warnings.mock.calls.every(([message]) => String(message).includes("not wrapped in act")),
    ).toBe(true);
    expect(browser.tabs.create).toHaveBeenCalledTimes(allowed ? 1 : 0);
  },
);

it.each([
  ["paid balance", paidQuota],
  [
    "verified absence",
    { ...paidQuota, quota_source: "installation" as const, paid_capability_absent: true },
  ],
])("offers manual Refresh for healthy %s", async (_label, quota) => {
  const retry = vi.fn();
  await mountPackage(quota, false, retry);
  expect(host.textContent).not.toContain("Retry");
  await act(async () =>
    [...host.querySelectorAll("button")]
      .find((button) => button.textContent === "Refresh")!
      .click(),
  );
  expect(retry).toHaveBeenCalledOnce();
  expect(requests).toHaveLength(2);
});

it.each([
  ["unverified", { ...paidQuota, quota_source: "installation" as const }, false],
  ["disabled", { ...paidQuota, paid_access_status: "disabled" as const }, false],
])("offers Retry when package authority is %s", async (_label, quota, quotaLookupPending) => {
  await act(async () =>
    root.render(
      <AccountControl
        quota={quota}
        quotaLookupPending={quotaLookupPending}
        onRetryQuota={vi.fn()}
      />,
    ),
  );
  await act(async () => requests[0]!.resolve(readyToBuy));
  expect(host.textContent).toContain("Retry");
  expect(host.textContent).not.toContain("Refresh");
});

it.each(["logout", "epoch", "unmount", "newer-focus"] as const)(
  "cancels a queued healthy purchase reply when %s arrives before commit",
  async (signal) => {
    vi.useRealTimers();
    let publish!: (state: { epoch?: string; visible: boolean }) => void;
    function Editor() {
      const [state, setState] = useState<{ epoch?: string; visible: boolean }>({ visible: true });
      useEffect(() => {
        publish = setState;
      }, []);
      return state.visible ? <AccountControl quota={paidQuota} epoch={state.epoch} /> : null;
    }
    await act(async () => root.render(<Editor />));
    await act(async () => requests[0]!.resolve(readyToBuy));
    await act(async () => buyButton()!.click());
    const validation = requests.at(-1)!;
    const warnings = vi.spyOn(console, "error").mockImplementation(() => {});
    validation.resolve(readyToBuy);
    if (signal === "logout") signOut();
    else if (signal === "newer-focus") window.dispatchEvent(new Event("focus"));
    else publish({ epoch: "new-account", visible: signal !== "unmount" });
    await vi.waitFor(
      () => {
        if (signal === "unmount") expect(host.childElementCount).toBe(0);
        else if (signal === "logout") expect(buyButton()!.disabled).toBe(true);
        else expect(requests).toHaveLength(3);
      },
      { interval: 1 },
    );
    await act(async () => {});
    warnings.mockRestore();
    expect(browser.tabs.create).not.toHaveBeenCalled();
    if (signal === "newer-focus") {
      await act(async () =>
        requests.at(-1)!.resolve({ ...readyToBuy, purchaseUrl: "https://portal.test/newest" }),
      );
      expect(browser.tabs.create).toHaveBeenCalledExactlyOnceWith({
        url: "https://portal.test/newest",
      });
    } else if (signal === "epoch") {
      await act(async () => requests.at(-1)!.resolve(readyToBuy));
      expect(browser.tabs.create).not.toHaveBeenCalled();
      expect(buyButton()!.disabled).toBe(false);
    }
  },
);

it.each([false, true])(
  "shows a checking state without a duplicate package retry (priorFailure=%s)",
  async (priorFailure) => {
    const retry = vi.fn();
    await mountPackage(paidQuota, priorFailure, retry);
    await act(async () =>
      root.render(
        <AccountControl
          quota={paidQuota}
          quotaUnavailable={priorFailure}
          quotaLookupPending
          onRetryQuota={retry}
        />,
      ),
    );
    expect(host.querySelector(".package-status")?.textContent).toBe("Checking package…");
    expect(host.querySelector(".package-status")?.textContent).not.toContain("unavailable");
    const checking = [...host.querySelectorAll("button")].find(
      (button) => button.textContent === "Checking package…",
    );
    expect(checking?.disabled).toBe(true);
    expect(
      [...host.querySelectorAll("button")].some((button) => button.textContent === "Retry"),
    ).toBe(false);
    const statusReads = requests.length;
    await act(async () => checking!.click());
    expect(retry).not.toHaveBeenCalled();
    expect(requests).toHaveLength(statusReads);
    expect(buyButton()!.disabled).toBe(true);
    await act(async () =>
      root.render(<AccountControl quota={paidQuota} quotaUnavailable onRetryQuota={retry} />),
    );
    expect(host.querySelector(".package-status")?.textContent).toBe("Package unavailable");
    const failedRetry = [...host.querySelectorAll("button")].find(
      (button) => button.textContent === "Retry",
    )!;
    expect(failedRetry.disabled).toBe(false);
    await act(async () => failedRetry.click());
    expect(retry).toHaveBeenCalledOnce();
  },
);

it.each([
  { name: "expired retained session", value: { ...signedIn, signedIn: false } },
  {
    name: "session unavailable",
    value: { ...signedIn, signedIn: false, sessionUnavailable: true },
  },
  { name: "config unavailable", value: { ...signedIn, enabled: null } },
  { name: "malformed status", value: { signedIn: false } },
])("publishes latest $name authority failure from the initial refresh", async ({ value }) => {
  const unavailable = vi.fn();
  await act(async () => root.render(<AccountControl onStatusUnavailable={unavailable} />));
  await act(async () => requests[0]!.resolve(value));
  expect(unavailable).toHaveBeenCalledTimes(1);
});

it("does not publish stale, replaced-epoch, or unmounted status failures", async () => {
  const unavailable = vi.fn();
  await act(async () =>
    root.render(<AccountControl epoch="a" onStatusUnavailable={unavailable} />),
  );
  await focus();
  await act(async () => requests[1]!.resolve(signedIn));
  await act(async () => requests[0]!.reject(new Error("old failure")));
  expect(unavailable).not.toHaveBeenCalled();
  await focus();
  await act(async () =>
    root.render(<AccountControl epoch="b" onStatusUnavailable={unavailable} />),
  );
  await act(async () => requests[2]!.resolve({ ...signedIn, signedIn: false }));
  expect(unavailable).not.toHaveBeenCalled();
  await act(async () => root.render(null));
  await act(async () => requests[3]!.reject(new Error("unmounted failure")));
  expect(unavailable).not.toHaveBeenCalled();
});

it("does not report guest, pending publication, or disabled auth as a session failure", async () => {
  const unavailable = vi.fn();
  await act(async () => root.render(<AccountControl onStatusUnavailable={unavailable} />));
  await act(async () => requests[0]!.resolve(guest));
  await focus();
  await act(async () => requests[1]!.resolve({ ...signedIn, signedIn: false, pending: true }));
  await focus();
  await act(async () => requests[2]!.resolve({ ...signedIn, enabled: false }));
  expect(unavailable).not.toHaveBeenCalled();
});

it("publishes a current rejected refresh and uses the latest callback without restarting status", async () => {
  const first = vi.fn();
  const latest = vi.fn();
  await act(async () => root.render(<AccountControl onStatusUnavailable={first} />));
  await act(async () => requests[0]!.resolve(signedIn));
  await act(async () => root.render(<AccountControl onStatusUnavailable={latest} />));
  expect(requests).toHaveLength(1);
  await focus();
  await act(async () => requests[1]!.reject(new Error("current failure")));
  expect(first).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledTimes(1);
});

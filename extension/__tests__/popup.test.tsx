import { openOptimizerPanel, type OpenOptimizerPanel } from "../shared/panel-handoff";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { ApiError, apiClient } from "@shared/api-client";
import {
  compactPopupPaidHistoryDelivery,
  POPUP_DRAFT_PREFIX,
  isPopupSessionDraft,
  type PopupSessionDraft,
} from "@shared/storage";
import { FEATURES, LIMITS } from "@shared/constants";
import { AccountBoundary } from "@shared/account-boundary";
import { App } from "../entrypoints/popup/App";
import { createPortPair } from "./port-mock";
import { en } from "@shared/i18n/en";
import { ru } from "@shared/i18n/ru";

function flushEffects() {
  return act(async () => {
    await Promise.resolve();
  });
}

async function waitForEffects(assertion: () => void) {
  await vi.waitFor(async () => {
    await flushEffects();
    assertion();
  });
}

function findButton(container: HTMLElement, text: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll("button")).find((button) =>
    button.textContent?.includes(text),
  );

  if (!(match instanceof HTMLButtonElement)) {
    throw new Error(`Button not found: ${text}`);
  }

  return match;
}

async function savedHistoryDraft(): Promise<PopupSessionDraft> {
  const draft: PopupSessionDraft = {
    accountEpoch: "",
    draftSessionId: "saved-history",
    draftCreatedAt: Date.now(),
    activeTab: "improve",
    original: "saved prompt",
    improved: "saved result",
    audienceMode: "ai",
    goal: "general",
    changes: [],
    lastRequestId: "saved-op",
    lastRequestContextKey: "ai|general|saved prompt",
    lastModel: null,
    lastLatencyMs: null,
    attemptN: 0,
    paidHistoryDelivery: {
      requestId: "saved-op",
      text: "saved result",
      receipt: {
        operation_id: "saved-op",
        idempotency_key: "saved-key",
        original_text: "saved prompt",
        audience_mode: "ai",
        goal: "general",
        status: "succeeded",
      },
    },
  };
  draft.paidHistoryDelivery = await compactPopupPaidHistoryDelivery(draft);
  return draft;
}

function getImproveButton(container: HTMLElement): HTMLButtonElement {
  const match = container.querySelector(".btn-improve");
  if (!(match instanceof HTMLButtonElement)) {
    throw new Error("Improve action button not found.");
  }

  return match;
}

function selectGoal(container: HTMLElement, goal: string) {
  const radio = container.querySelector(`input[type="radio"][value="${goal}"]`);
  if (!(radio instanceof HTMLInputElement)) {
    throw new Error(`Goal radio not found: ${goal}`);
  }

  radio.click();
}

async function selectMode(container: HTMLElement, mode: "ai" | "content") {
  const target =
    container.querySelector(`.mode-toggle button[data-mode="${mode}"]`) ??
    container.querySelector(`.mode-onboarding-card[data-mode="${mode}"]`);
  if (!(target instanceof HTMLButtonElement)) throw new Error(`Mode action not found: ${mode}`);
  await act(async () => {
    target.click();
    await Promise.resolve();
  });
}

async function setOriginalPrompt(container: HTMLElement, value: string) {
  const originalField = container.querySelector("textarea");
  if (!(originalField instanceof HTMLTextAreaElement)) {
    throw new Error("Original prompt field not found.");
  }

  await act(async () => {
    const valueSetter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set;

    if (!valueSetter) {
      throw new Error("Textarea value setter not found.");
    }

    valueSetter.call(originalField, value);
    originalField.dispatchEvent(new Event("input", { bubbles: true }));
    originalField.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("App", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(browser.storage.session.remove).mockResolvedValue(undefined);
    vi.mocked(browser.storage.session.set).mockResolvedValue(undefined);
    vi.mocked(browser.storage.session.get).mockResolvedValue({
      optimizer_browser_session: "test-session",
    });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-16T12:00:00.000Z"));
    vi.mocked(browser.storage.local.get).mockResolvedValue({
      installation_id: "install-1",
      library: [],
      audience_mode: "ai",
    });
    vi.mocked(browser.storage.local.set).mockResolvedValue(undefined);
    vi.mocked(browser.storage.local.remove).mockResolvedValue(undefined);
    vi.mocked(browser.runtime.getManifest).mockReturnValue({
      version: "0.1.0",
    } as ReturnType<typeof browser.runtime.getManifest>);
    vi.mocked(browser.tabs.query).mockResolvedValue([] as never);
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg: unknown) => {
      const typed = msg as { type?: string };
      if (typed.type === "OPEN_OPTIMIZER_PANEL")
        return openOptimizerPanel(msg as OpenOptimizerPanel);
      if (typed.type === "GET_LIMITS") {
        return {
          type: "LIMITS_RESULT",
          payload: {
            rate_limit: {
              per_minute_remaining: 4,
              per_day_remaining: 10,
              per_minute_total: 5,
              per_day_total: 10,
            },
          },
        };
      }
      return { ok: true };
    });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([false, true])(
    "registers recovery before window lookup and respects cancellation (cancel=%s)",
    async (cancel) => {
      await act(async () => root.render(<App />));
      await flushEffects();
      await selectMode(container, "content");
      await act(async () => selectGoal(container, "seo_article"));
      await setOriginalPrompt(container, "  recover this article  ");
      await flushEffects();

      const { client, server } = createPortPair();
      const registrations: unknown[] = [];
      server.onMessage.addListener((message: unknown) => {
        registrations.push(message);
        server.postMessage({
          ready: true,
          client_request_id: (message as { client_request_id: string }).client_request_id,
        });
      });
      vi.mocked(browser.runtime.connect).mockReturnValueOnce(client);
      let releaseWindow!: () => void;
      vi.mocked(browser.windows.getCurrent).mockClear();
      vi.mocked(browser.windows.getCurrent).mockResolvedValue({
        id: 7,
        incognito: false,
        focused: true,
        alwaysOnTop: false,
      });
      vi.mocked(browser.windows.getCurrent).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseWindow = () =>
              resolve({ id: 7, incognito: false, focused: true, alwaysOnTop: false });
          }),
      );
      await act(async () => getImproveButton(container).click());
      await flushEffects();
      expect(browser.windows.getCurrent).toHaveBeenCalledTimes(1);
      expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "IMPROVE_REQUEST" }),
      );
      expect(registrations).toEqual([
        {
          client_request_id: expect.any(String),
          recovery_input: {
            text: "recover this article",
            audience_mode: "content",
            goal: "seo_article",
            account_epoch: "",
          },
        },
      ]);
      if (cancel) await act(async () => findButton(container, "Cancel").click());
      await act(async () => releaseWindow());
      await flushEffects();
      if (cancel) {
        expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: "IMPROVE_REQUEST" }),
        );
        const registeredId = (registrations[0] as { client_request_id: string }).client_request_id;
        expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
          type: "CANCEL_IMPROVE",
          payload: { client_request_id: registeredId, cancel_paid: true },
        });
        expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
          type: "CANCEL_IMPROVE",
          source_window_id: 7,
          payload: { client_request_id: registeredId, cancel_paid: true },
        });
      } else {
        expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "IMPROVE_REQUEST",
            payload: expect.objectContaining({ text: "recover this article" }),
          }),
        );
      }
    },
  );

  it.each([
    "before READY",
    "before READY continuation",
    "lost raw acknowledgement",
    "lost verified acknowledgement",
  ])("handles owner registration during explicit cancellation: %s", async (timing) => {
    vi.mocked(browser.windows.getCurrent).mockResolvedValue({
      id: 7,
      incognito: false,
      focused: true,
      alwaysOnTop: false,
    });
    await act(async () => root.render(<App />));
    await flushEffects();
    await setOriginalPrompt(container, "captured prompt");
    const { client, server } = createPortPair();
    let registration!: { client_request_id: string; recovery_input: { text: string } };
    server.onMessage.addListener((message) => {
      registration = message as typeof registration;
    });
    vi.mocked(browser.runtime.connect).mockReturnValueOnce(client);
    await act(async () => getImproveButton(container).click());
    expect(registration.recovery_input.text).toBe("captured prompt");
    const normal = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
    const events: string[] = [];
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
      const { type, source_window_id } = message as {
        type: string;
        source_window_id?: number;
      };
      if (type === "CANCEL_IMPROVE") {
        expect(
          (message as { payload: { client_request_id: string } }).payload.client_request_id,
        ).toBe(registration.client_request_id);
        events.push(source_window_id === undefined ? "raw abort" : "verified cancel");
        if (timing === "lost raw acknowledgement" && source_window_id === undefined)
          throw new Error("message unavailable");
        if (timing === "lost verified acknowledgement" && source_window_id !== undefined)
          throw new Error("message unavailable");
        return { canceled: true };
      }
      if (type === "IMPROVE_REQUEST") {
        events.push("unexpected submission");
        return { type: "IMPROVE_ERROR", error: { kind: "abort", message: "cancelled" } };
      }
      return normal(message);
    });
    if (timing !== "before READY continuation") {
      await act(async () => findButton(container, "Cancel").click());
      expect(client.disconnect).not.toHaveBeenCalled();
      await setOriginalPrompt(container, "newer prompt");
      await act(async () =>
        server.postMessage({ ready: true, client_request_id: registration.client_request_id }),
      );
    } else {
      client.onMessage.addListener(() => findButton(container, "Cancel").click());
      await act(async () =>
        server.postMessage({ ready: true, client_request_id: registration.client_request_id }),
      );
    }
    await flushEffects();
    expect(events).toEqual(["raw abort", "verified cancel"]);
    expect(client.disconnect).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".error-toast")).toBeNull();
    expect(getImproveButton(container).disabled).toBe(false);
  });

  it("keeps the submitted owner alive until source-verified cancellation finishes", async () => {
    vi.mocked(browser.windows.getCurrent).mockResolvedValue({
      id: 7,
      incognito: false,
      focused: true,
      alwaysOnTop: false,
    });
    await act(async () => root.render(<App />));
    await flushEffects();
    await setOriginalPrompt(container, "captured prompt");
    const { client, server } = createPortPair();
    let registeredId!: string;
    server.onMessage.addListener((message) => {
      registeredId = (message as { client_request_id: string }).client_request_id;
      server.postMessage({
        ready: true,
        client_request_id: (message as { client_request_id: string }).client_request_id,
      });
    });
    vi.mocked(browser.runtime.connect).mockReturnValueOnce(client);
    let completeImprove!: (value: unknown) => void;
    const normal = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
      const { type, source_window_id } = message as { type: string; source_window_id?: number };
      if (type === "IMPROVE_REQUEST")
        return new Promise((resolve) => {
          completeImprove = resolve;
        });
      if (type === "CANCEL_IMPROVE") {
        expect(
          (message as { payload: { client_request_id: string } }).payload.client_request_id,
        ).toBe(registeredId);
        if (source_window_id === undefined)
          completeImprove({
            type: "IMPROVE_ERROR",
            error: { kind: "abort", message: "cancelled" },
          });
        return { canceled: true };
      }
      return normal(message);
    });
    await act(async () => getImproveButton(container).click());
    let releaseWindow!: () => void;
    vi.mocked(browser.windows.getCurrent).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseWindow = () =>
            resolve({ id: 7, incognito: false, focused: true, alwaysOnTop: false });
        }),
    );
    await act(async () => findButton(container, "Cancel").click());
    await flushEffects();
    expect(client.disconnect).not.toHaveBeenCalled();
    await act(async () => releaseWindow());
    await flushEffects();
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
      type: "CANCEL_IMPROVE",
      source_window_id: 7,
      payload: { client_request_id: registeredId, cancel_paid: true },
    });
    expect(client.disconnect).toHaveBeenCalledTimes(1);
  });

  it("describes available paid improvements without free monthly renewal copy", async () => {
    const normal = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
      if ((message as { type: string }).type === "AUTH_STATUS")
        return { enabled: true, signedIn: true, pending: false, userId: "paid-owner" };
      if ((message as { type: string }).type === "GET_LIMITS")
        return {
          type: "LIMITS_RESULT",
          payload: {
            rate_limit: {
              quota_source: "paid",
              remaining: 7,
              total: 10,
              next_reset_at: "2027-01-01T00:00:00Z",
              per_day_remaining: 7,
              per_day_total: 10,
              per_minute_remaining: 4,
              per_minute_total: 5,
            },
          },
        };
      return normal(message);
    });
    await act(async () => root.render(<App />));
    await flushEffects();
    await act(async () =>
      (container.querySelector(".rate-limit-badge") as HTMLButtonElement).focus(),
    );
    expect(container.querySelector(".rate-limit-badge")?.textContent).not.toContain("month");
    const tooltip = container.querySelector(".rate-limit-tooltip");
    expect(tooltip?.textContent).toContain("7 improvements available.");
    expect(tooltip?.textContent).not.toMatch(/free|month|renew|2027/i);
  });

  it.each([
    { pending: 0, exhausted: true },
    { pending: 1, exhausted: false },
    { pending: 1, exhausted: true },
  ])(
    "shows purchased balance copy with $pending pending and exhausted=$exhausted",
    async ({ pending, exhausted }) => {
      const normal = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
      vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
        if ((message as { type: string }).type === "AUTH_STATUS")
          return { enabled: true, signedIn: true, pending: false, userId: "paid-owner" };
        if ((message as { type: string }).type === "GET_LIMITS")
          return {
            type: "LIMITS_RESULT",
            payload: {
              rate_limit: {
                quota_source: "paid",
                remaining: 0,
                total: 10,
                pending_improvements: pending,
                exhausted,
                per_day_remaining: 0,
                per_day_total: 10,
                per_minute_remaining: 4,
                per_minute_total: 5,
              },
            },
          };
        return normal(message);
      });
      await act(async () => root.render(<App />));
      await flushEffects();
      const banner = container.querySelector(".upgrade-banner");
      expect(banner?.textContent).toContain(
        exhausted
          ? "Your purchased improvements have been used"
          : "Improvements are still processing",
      );
      expect(banner?.textContent).not.toMatch(/free|month|Get 50 more/i);
      expect(banner?.querySelector(".btn-upgrade")).toBeNull();
      await act(async () =>
        (container.querySelector(".rate-limit-badge") as HTMLButtonElement).focus(),
      );
      const tooltip = container.querySelector(".rate-limit-tooltip");
      expect(tooltip?.textContent).toContain("0 improvements available.");
      expect(tooltip?.textContent).not.toMatch(/free|month|renew/i);
    },
  );

  it.each([
    { pending: 0, exhausted: true },
    { pending: 1, exhausted: false },
    { pending: 1, exhausted: true },
  ])(
    "refreshes a paid refusal with $pending pending and exhausted=$exhausted",
    async ({ pending, exhausted }) => {
      let limits = 0;
      const normal = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
      vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
        if ((message as { type: string }).type === "AUTH_STATUS")
          return { enabled: true, signedIn: true, pending: false, userId: "paid-buyer" };
        const type = (message as { type: string }).type;
        if (type === "GET_LIMITS") {
          limits++;
          return {
            type: "LIMITS_RESULT",
            payload: {
              rate_limit: {
                quota_source: "paid",
                remaining: limits === 1 ? 1 : 0,
                total: 1,
                pending_improvements: limits === 1 ? 0 : pending,
                exhausted: limits > 1 && exhausted,
                per_day_remaining: limits === 1 ? 1 : 0,
                per_day_total: 1,
                per_minute_remaining: 1,
                per_minute_total: 1,
              },
            },
          };
        }
        if (type === "IMPROVE_REQUEST")
          return {
            type: "IMPROVE_ERROR",
            error: {
              kind: "api",
              status: 429,
              detail: "Purchased improvement quota exhausted or reserved",
              quota_source: "paid",
            },
          };
        return normal(message);
      });
      await act(async () => root.render(<App />));
      await flushEffects();
      await setOriginalPrompt(container, "original");
      const before = limits;
      await act(async () => getImproveButton(container).click());
      await flushEffects();
      expect(limits).toBeGreaterThan(before);
      expect(container.textContent).not.toContain("Too many requests. Please try again shortly.");
      expect(container.querySelector(".error-toast")?.textContent).toContain(
        exhausted
          ? "Your purchased improvements have been used"
          : "Improvements are still processing",
      );
      const banner = container.querySelector(".upgrade-banner");
      expect(banner?.textContent).toContain(
        exhausted
          ? "Your purchased improvements have been used"
          : "Improvements are still processing",
      );
      expect(banner?.textContent).not.toMatch(/free|month|Get 50 more/i);
      expect(banner?.querySelector(".btn-upgrade")).toBeNull();
      expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe("original");
    },
  );

  it.each([
    { source: "paid", exhausted: true, expected: "Your purchased improvements have been used" },
    { source: "paid", exhausted: false, expected: "Improvements are still processing" },
    {
      source: "installation",
      exhausted: true,
      expected: "You've used all 1 improvements this month.",
    },
  ])(
    "uses refreshed $source quota copy when preflight returns exhausted=$exhausted",
    async ({ source, exhausted, expected }) => {
      let lookups = 0;
      const normal = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
      vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
        if ((message as { type: string }).type === "AUTH_STATUS")
          return { enabled: true, signedIn: true, pending: false, userId: "paid-buyer" };
        if ((message as { type: string }).type === "GET_LIMITS") {
          lookups++;
          return {
            type: "LIMITS_RESULT",
            payload: {
              rate_limit: {
                quota_source: lookups === 1 ? "installation" : source,
                remaining: 0,
                total: 1,
                pending_improvements: lookups === 1 || !exhausted ? 1 : 0,
                exhausted: lookups > 1 && exhausted,
                bonus_claimed: true,
                per_day_remaining: 0,
                per_day_total: 1,
                per_minute_remaining: 1,
                per_minute_total: 1,
              },
            },
          };
        }
        return normal(message);
      });
      await act(async () => root.render(<App />));
      await flushEffects();
      await setOriginalPrompt(container, "original");
      expect(getImproveButton(container).disabled).toBe(false);
      const before = lookups;
      await act(async () => getImproveButton(container).click());
      await flushEffects();
      expect(lookups).toBeGreaterThan(before);
      expect(container.querySelector(".error-toast")?.textContent).toContain(expected);
      if (source === "paid") {
        expect(container.querySelector(".error-toast")?.textContent).not.toContain("month");
        expect(container.querySelector(".upgrade-banner")?.textContent).toContain(expected);
      }
      expect(
        vi
          .mocked(browser.runtime.sendMessage)
          .mock.calls.some(([msg]) => (msg as { type: string }).type === "IMPROVE_REQUEST"),
      ).toBe(false);
      expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe("original");
    },
  );

  it.each([
    { remaining: 4, pending: 0, exhausted: false, expected: null, verified: true },
    {
      remaining: 0,
      pending: 0,
      exhausted: true,
      expected: "You've used all 5 improvements this month.",
      verified: true,
    },
    {
      remaining: 0,
      pending: 1,
      exhausted: false,
      expected: "Improvements are still processing",
      verified: true,
    },
    {
      remaining: 4,
      pending: 0,
      exhausted: false,
      expected: "Package data unavailable",
      verified: false,
    },
  ])(
    "reconciles a paid refusal with refreshed installation balance $remaining/5 and $pending pending",
    async ({ remaining, pending, exhausted, expected, verified }) => {
      let lookups = 0;
      const normal = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
      vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
        if ((message as { type: string }).type === "AUTH_STATUS")
          return { enabled: true, signedIn: true, pending: false, userId: "paid-buyer" };
        const { type } = message as { type: string };
        if (type === "GET_LIMITS") {
          lookups++;
          return {
            type: "LIMITS_RESULT",
            payload: {
              rate_limit: {
                quota_source: lookups === 1 ? "paid" : "installation",
                paid_capability_absent: lookups > 1 && verified,
                remaining: lookups === 1 ? 1 : remaining,
                total: lookups === 1 ? 1 : 5,
                pending_improvements: lookups === 1 ? 0 : pending,
                exhausted: lookups > 1 && exhausted,
                bonus_claimed: true,
                per_day_remaining: lookups === 1 ? 1 : remaining,
                per_day_total: lookups === 1 ? 1 : 5,
                per_minute_remaining: 1,
                per_minute_total: 1,
              },
            },
          };
        }
        if (type === "IMPROVE_REQUEST")
          return {
            type: "IMPROVE_ERROR",
            error: {
              kind: "api",
              status: 429,
              detail: "Paid quota exhausted",
              quota_source: "paid",
            },
          };
        return normal(message);
      });
      await act(async () => root.render(<App />));
      await flushEffects();
      await setOriginalPrompt(container, "original");
      await act(async () => getImproveButton(container).click());
      await flushEffects();
      expect(lookups).toBe(2);
      if (expected)
        expect(container.querySelector(".error-toast")?.textContent).toContain(expected);
      else expect(container.querySelector(".error-toast")).toBeNull();
      expect(container.querySelector(".rate-limit-badge")?.textContent).toContain(`${remaining}/5`);
      expect(getImproveButton(container).disabled).toBe(remaining === 0 && exhausted);
      expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe("original");
    },
  );

  it("retries typed paid admission refusals with the same input and a new request", async () => {
    const normal = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
    const requests: { payload: { client_request_id: string; text: string } }[] = [];
    let lookups = 0;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
      const { type } = message as { type: string };
      if (type === "GET_LIMITS") lookups++;
      if (type === "IMPROVE_REQUEST") {
        requests.push(message as (typeof requests)[number]);
        if (requests.length === 1)
          return {
            type: "IMPROVE_ERROR",
            error: {
              kind: "api",
              status: 403,
              detail: "The paid package has expired",
              code: "paid_admission_refused",
            },
          };
        return {
          type: "IMPROVE_RESULT",
          payload: { request_id: "retried-free", improved_text: "Recovered result" },
        };
      }
      return normal(message);
    });
    await act(async () => root.render(<App />));
    await flushEffects();
    await setOriginalPrompt(container, "original retained");
    await act(async () => getImproveButton(container).click());
    expect(container.querySelector(".error-toast")?.textContent).toContain(
      en.errorPaidAccessMessage,
    );
    expect(container.querySelector(".error-auth")).toBeNull();
    expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe(
      "original retained",
    );
    expect(lookups).toBe(2);
    await act(async () =>
      (container.querySelector(".error-toast-retry") as HTMLButtonElement).click(),
    );
    expect(requests).toHaveLength(2);
    expect(requests[1]!.payload.client_request_id).not.toBe(requests[0]!.payload.client_request_id);
    expect(requests[1]!.payload.text).toBe(requests[0]!.payload.text);
    expect((container.querySelector(".improved-textarea") as HTMLTextAreaElement).value).toBe(
      "Recovered result",
    );
    expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "AUTH_LOGOUT" }),
    );
    expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "AUTH_LOGIN" }),
    );
  });

  it("keeps a newer error when paid admission limit recovery completes", async () => {
    let release!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    const normal = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
    let lookups = 0;
    let requests = 0;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
      const { type } = message as { type: string };
      if (type === "GET_LIMITS" && ++lookups > 1) return pending;
      if (type === "IMPROVE_REQUEST") {
        if (++requests === 1)
          return {
            type: "IMPROVE_ERROR",
            error: {
              kind: "api",
              status: 403,
              detail: "The paid package has expired",
              code: "paid_admission_refused",
            },
          };
        throw new Error("Failed to fetch");
      }
      return normal(message);
    });
    await act(async () => root.render(<App />));
    await flushEffects();
    await setOriginalPrompt(container, "original retained");
    await act(async () => getImproveButton(container).click());
    await act(async () =>
      (container.querySelector(".error-toast-retry") as HTMLButtonElement).click(),
    );
    expect(container.querySelector(".error-toast")?.textContent).toContain(en.errorNetworkMessage);
    await act(async () =>
      release({
        type: "LIMITS_RESULT",
        payload: {
          rate_limit: {
            quota_source: "installation",
            remaining: 7,
            total: 10,
            per_day_remaining: 7,
            per_day_total: 10,
            per_minute_remaining: 4,
            per_minute_total: 5,
          },
        },
      }),
    );
    expect(container.querySelector(".error-toast")?.textContent).toContain(en.errorNetworkMessage);
    expect(container.querySelector(".rate-limit-badge")?.textContent).toContain("7/10");
  });

  it("keeps genuine untyped 403 responses as authentication errors", async () => {
    const normal = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) =>
      (message as { type: string }).type === "IMPROVE_REQUEST"
        ? { type: "IMPROVE_ERROR", error: { kind: "api", status: 403, detail: "Login is invalid" } }
        : normal(message),
    );
    await act(async () => root.render(<App />));
    await flushEffects();
    await setOriginalPrompt(container, "original");
    await act(async () => getImproveButton(container).click());
    expect(container.querySelector(".error-auth")?.textContent).toContain(en.errorAuthMessage);
    expect(container.querySelector(".error-toast-retry")).toBeNull();
  });

  it.each([en, ru])("explains paid admission expiry and retry in each locale", (strings) => {
    expect(strings.errorPaidAccessMessage).toMatch(/package|пакет/i);
    expect(strings.errorPaidAccessMessage).toMatch(/try again|повтор/i);
    expect(strings.errorPaidAccessMessage).not.toMatch(/login|reinstall|логин|переустанов/i);
  });

  it.each(["paid", "installation"])(
    "keeps a newer network error when an older paid refusal refresh returns %s quota",
    async (source) => {
      let release!: (value: unknown) => void;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      let lookups = 0;
      let requests = 0;
      const normal = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
      vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
        if ((message as { type: string }).type === "AUTH_STATUS")
          return { enabled: true, signedIn: true, pending: false, userId: "paid-buyer" };
        const { type } = message as { type: string };
        if (type === "GET_LIMITS" && ++lookups > 1) return gate;
        if (type === "IMPROVE_REQUEST") {
          if (++requests === 1)
            return {
              type: "IMPROVE_ERROR",
              error: {
                kind: "api",
                status: 429,
                detail: "Reserved",
                quota_source: "paid",
              },
            };
          throw new Error("Failed to fetch");
        }
        return normal(message);
      });
      await act(async () => root.render(<App />));
      await flushEffects();
      await setOriginalPrompt(container, "original");
      await act(async () => getImproveButton(container).click());
      await act(async () => getImproveButton(container).click());
      expect(container.querySelector(".error-toast")?.textContent).toContain("Connection failed");
      await act(async () =>
        release({
          type: "LIMITS_RESULT",
          payload: {
            rate_limit: {
              quota_source: source,
              remaining: 7,
              total: 10,
              per_day_remaining: 7,
              per_day_total: 10,
              per_minute_remaining: 4,
              per_minute_total: 5,
            },
          },
        }),
      );
      expect(container.querySelector(".error-toast")?.textContent).toContain("Connection failed");
      expect(findButton(container, "Retry")).toBeTruthy();
      expect(container.querySelector(".rate-limit-badge")?.textContent).toContain("7/10");
    },
  );

  it.each([
    { refresh: "focus", available: true, supersede: false, newerError: false },
    { refresh: "periodic", available: false, supersede: false, newerError: false },
    { refresh: "focus", available: true, supersede: true, newerError: false },
    { refresh: "focus", available: true, supersede: false, newerError: true },
  ])(
    "reconciles a pending refusal on $refresh updates (available=$available, supersede=$supersede, newerError=$newerError)",
    async ({ refresh, available, supersede, newerError }) => {
      let lookups = 0;
      let requests = 0;
      let release!: (value: unknown) => void;
      const pending = new Promise((resolve) => {
        release = resolve;
      });
      const quota = (remaining: number, exhausted = false) => ({
        type: "LIMITS_RESULT",
        payload: {
          rate_limit: {
            quota_source: "paid",
            remaining,
            total: 1,
            pending_improvements: remaining ? 0 : 1,
            exhausted,
            per_day_remaining: remaining,
            per_day_total: 1,
            per_minute_remaining: 1,
            per_minute_total: 1,
          },
        },
      });
      const normal = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
      vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
        if ((message as { type: string }).type === "AUTH_STATUS")
          return { enabled: true, signedIn: true, pending: false, userId: "paid-owner" };
        const { type } = message as { type: string };
        if (type === "GET_LIMITS") {
          ++lookups;
          if (lookups === 1) return quota(1);
          if (lookups === 2) return supersede ? pending : quota(0);
          return quota(available ? 1 : 0, !available);
        }
        if (type === "IMPROVE_REQUEST") {
          if (++requests > 1) throw new Error("Failed to fetch");
          return {
            type: "IMPROVE_ERROR",
            error: {
              kind: "api",
              status: 429,
              detail: "Reserved",
              quota_source: "paid",
            },
          };
        }
        return normal(message);
      });
      await act(async () => root.render(<App />));
      await flushEffects();
      await setOriginalPrompt(container, "original");
      await act(async () => getImproveButton(container).click());
      expect(container.querySelector(".error-toast")?.textContent).toContain(
        supersede ? "Checking package" : "Improvements are still processing",
      );
      if (newerError) await act(async () => getImproveButton(container).click());
      await act(async () => {
        if (refresh === "focus") window.dispatchEvent(new Event("focus"));
        else await vi.advanceTimersByTimeAsync(60_000);
      });
      if (newerError)
        expect(container.querySelector(".error-toast")?.textContent).toContain("Connection failed");
      else if (available) expect(container.querySelector(".error-toast")).toBeNull();
      else
        expect(container.querySelector(".error-toast")?.textContent).toContain(
          "Your purchased improvements have been used",
        );
      if (supersede) {
        await act(async () => release(quota(0)));
        expect(container.querySelector(".error-toast")).toBeNull();
        expect(container.querySelector(".rate-limit-badge")?.textContent).toContain("1/1");
      }
    },
  );

  it("restores content without overwriting its saved draft when receipt hashing fails", async () => {
    const draft = await savedHistoryDraft();
    vi.spyOn(crypto.subtle, "digest").mockRejectedValue(new Error("digest unavailable"));
    await act(async () => root.render(<App initialDraft={draft} />));
    await waitForEffects(() =>
      expect(container.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe(
        "saved result",
      ),
    );
    expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("saved prompt");
    expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "ACK_PAID_HISTORY" }),
    );
    const draftWrites = vi
      .mocked(browser.storage.local.set)
      .mock.calls.flatMap(([values]) => Object.values(values))
      .filter((value) => (value as PopupSessionDraft)?.draftSessionId === draft.draftSessionId);
    expect(draftWrites).toEqual([]);
  });

  it.each(["navigation", "replacement"])(
    "does not let a delayed draft restore undo %s",
    async (action) => {
      const draft = await savedHistoryDraft();
      const digest = crypto.subtle.digest.bind(crypto.subtle);
      let release!: () => Promise<void>;
      const digestSpy = vi.spyOn(crypto.subtle, "digest").mockImplementationOnce(
        (algorithm, data) =>
          new Promise((resolve) => {
            release = async () => {
              const hash = await digest(algorithm, data);
              digestSpy.mockResolvedValue(hash);
              resolve(hash);
            };
          }),
      );
      await act(async () => root.render(<App initialDraft={draft} />));
      expect(release).toBeTypeOf("function");
      if (action === "navigation") {
        await act(async () => findButton(container, "Library").click());
        const search = container.querySelector<HTMLInputElement>(".search-bar input")!;
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
            search,
            "keep search",
          );
          search.dispatchEvent(new Event("input", { bubbles: true }));
          search.dispatchEvent(new Event("change", { bubbles: true }));
        });
      } else {
        await act(async () =>
          root.render(
            <App
              initialDraft={{
                ...draft,
                accountEpoch: "new-owner",
                original: "new prompt",
                improved: "new result",
                paidHistoryDelivery: undefined,
                lastRequestId: "new-op",
              }}
            />,
          ),
        );
        await waitForEffects(() =>
          expect(container.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe(
            "new result",
          ),
        );
      }
      await act(async () => release());
      await flushEffects();
      if (action === "navigation") {
        expect(container.querySelector(".tab.active")?.textContent).toContain("Library");
        expect(container.querySelector<HTMLInputElement>(".search-bar input")?.value).toBe(
          "keep search",
        );
      } else {
        expect(container.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe(
          "new result",
        );
        expect(container.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("new prompt");
        expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: "ACK_PAID_HISTORY" }),
        );
      }
    },
  );

  it("blocks paid history until delayed initial draft restoration completes", async () => {
    let restore!: (value: Record<string, unknown>) => void;
    const delayed = new Promise<Record<string, unknown>>((resolve) => {
      restore = resolve;
    });
    const get = vi.mocked(browser.storage.local.get).getMockImplementation()!;
    vi.mocked(browser.storage.local.get).mockImplementation((keys) =>
      keys === "audience_mode" ? delayed : get(keys),
    );
    await mountPaidHistory();
    const history = findButton(container, "Paid improvement history");
    expect(history.disabled).toBe(true);
    await act(async () => history.click());
    expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "PAID_HISTORY" }),
    );
    await act(async () => restore({ audience_mode: "ai" }));
    expect(findButton(container, "Paid improvement history").disabled).toBe(false);
    await act(async () => findButton(container, "Paid improvement history").click());
    await act(async () => findButton(container, "history prompt").click());
    await waitForEffects(() =>
      expect(container.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe(
        "history result",
      ),
    );
  });

  async function mountPaidHistory(reopen?: () => Promise<unknown>) {
    const saved = {
      operation_id: "history-op",
      idempotency_key: "history-key",
      allowance_id: "old-package",
      status: "succeeded",
      original_text: "history prompt",
      audience_mode: "content",
      goal: "seo_article",
      created_at: "2026-12-01T00:00:00Z",
      finished_at: "2026-12-01T00:10:00Z",
      expires_at: "2026-12-01T00:15:00Z",
      result: { request_id: "history-op", improved_text: "history result" },
    };
    const normal = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
      const { type } = message as { type: string };
      if (type === "AUTH_STATUS")
        return { enabled: true, signedIn: true, pending: false, userId: "owner" };
      if (type === "PAID_HISTORY") return { operations: [saved], account_epoch: "" };
      if (type === "PAID_REOPEN")
        return reopen ? reopen() : { operation: saved, account_epoch: "" };
      return normal(message);
    });
    await act(async () =>
      root.render(
        <App
          initialDraft={{
            accountEpoch: "",
            activeTab: "improve",
            original: "fresh prompt B",
            improved: "",
            changes: [],
            goal: "general",
            goalIsUserSelected: false,
            audienceMode: "ai",
            lastRequestId: null,
            lastRequestContextKey: null,
            lastModel: null,
            lastLatencyMs: null,
            attemptN: 0,
          }}
        />,
      ),
    );
    await flushEffects();
    await act(async () => findButton(container, "Paid improvement history").click());
    return saved;
  }

  it("keeps a newer saved draft when a delayed history reopen completes", async () => {
    let release!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    const saved = await mountPaidHistory(() => pending);
    await act(async () => findButton(container, "history prompt").click());
    await setOriginalPrompt(container, "newer saved draft");
    await flushEffects();
    await act(async () => release({ operation: saved, account_epoch: "" }));
    await flushEffects();
    expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe(
      "newer saved draft",
    );
    expect(container.querySelector(".improved-textarea")).toBeNull();
    expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "ACK_PAID_HISTORY" }),
    );
    const writes = vi.mocked(browser.storage.local.set).mock.calls;
    expect(writes.some(([value]) => JSON.stringify(value).includes("newer saved draft"))).toBe(
      true,
    );
    expect(JSON.stringify(writes.at(-1))).not.toContain("history result");
  });

  it("keeps Library search when a delayed history reopen completes after tab navigation", async () => {
    let release!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    const saved = await mountPaidHistory(() => pending);
    await act(async () => findButton(container, "history prompt").click());
    await act(async () => findButton(container, "Library").click());
    const search = container.querySelector(".search-bar input") as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        search,
        "keep my search",
      );
      search.dispatchEvent(new Event("input", { bubbles: true }));
      search.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => release({ operation: saved, account_epoch: "" }));
    await flushEffects();
    expect(container.querySelector(".tab.active")?.textContent).toContain("Library");
    expect((container.querySelector(".search-bar input") as HTMLInputElement)?.value).toBe(
      "keep my search",
    );
    expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "ACK_PAID_HISTORY" }),
    );
  });

  it.each([false, true])(
    "settles a delayed Library reopen after search changes=%s",
    async (changed) => {
      let release!: (value: unknown) => void;
      const pending = new Promise((resolve) => {
        release = resolve;
      });
      const saved = await mountPaidHistory(() => pending);
      vi.spyOn(crypto.subtle, "digest").mockResolvedValue(new ArrayBuffer(32));
      await act(async () => findButton(container, "Library").click());
      await act(async () => findButton(container, "history prompt").click());
      const search = container.querySelector(".search-bar input") as HTMLInputElement;
      if (changed)
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
            search,
            "keep my search",
          );
          search.dispatchEvent(new Event("input", { bubbles: true }));
          search.dispatchEvent(new Event("change", { bubbles: true }));
        });
      await act(async () => release({ operation: saved, account_epoch: "" }));
      await flushEffects();
      if (!changed) {
        await waitForEffects(() =>
          expect(container.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe(
            "history result",
          ),
        );
        return;
      }
      expect(container.querySelector(".tab.active")?.textContent).toContain("Library");
      expect((container.querySelector(".search-bar input") as HTMLInputElement)?.value).toBe(
        "keep my search",
      );
      expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "ACK_PAID_HISTORY" }),
      );
    },
  );

  it("supersedes a history result still hashing when a newer reopen begins", async () => {
    let saved: Awaited<ReturnType<typeof mountPaidHistory>>;
    let calls = 0;
    saved = await mountPaidHistory(async () =>
      ++calls === 1 ? { operation: saved, account_epoch: "" } : new Promise(() => {}),
    );
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    let release!: () => Promise<void>;
    vi.spyOn(crypto.subtle, "digest").mockImplementationOnce(
      (algorithm, data) =>
        new Promise((resolve) => {
          release = async () => resolve(await digest(algorithm, data));
        }),
    );
    await act(async () => findButton(container, "history prompt").click());
    expect(release).toBeTypeOf("function");
    await act(async () => findButton(container, "Paid improvement history").click());
    await act(async () => findButton(container, "history prompt").click());
    await act(async () => release());
    await flushEffects();
    expect(container.querySelector(".improved-textarea")).toBeNull();
    expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe(
      "fresh prompt B",
    );
    expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "ACK_PAID_HISTORY" }),
    );
  });

  it("preserves a reopened operation's saved goal across a mode change", async () => {
    const saved = await mountPaidHistory();
    expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "ACK_PAID_HISTORY" }),
    );
    await act(async () => findButton(container, "history prompt").click());
    await waitForEffects(() =>
      expect(container.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe(
        "history result",
      ),
    );
    expect(
      (container.querySelector('input[value="seo_article"]') as HTMLInputElement).checked,
    ).toBe(true);
    expect((container.querySelector(".improved-textarea") as HTMLTextAreaElement).value).toBe(
      "history result",
    );
    await waitForEffects(() =>
      expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
        type: "ACK_PAID_HISTORY",
        account_epoch: "",
        receipt: {
          operation_id: saved.operation_id,
          idempotency_key: saved.idempotency_key,
          original_text: saved.original_text,
          audience_mode: saved.audience_mode,
          goal: saved.goal,
          status: saved.status,
        },
      }),
    );
  });

  it.each([
    "matching",
    "request",
    "operation",
    "text",
    "input",
    "mode",
    "goal",
    "malformed",
    "owner",
  ])(
    "restores only a matching history receipt after a serialized draft transfer: %s",
    async (variant) => {
      let serialized = "";
      vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
        const draft = Object.values(values).find(
          (value) => (value as { lastRequestId?: string })?.lastRequestId === "history-op",
        );
        if (draft) {
          serialized = JSON.stringify(draft);
          throw new Error("disk full");
        }
      });
      await mountPaidHistory();
      await act(async () => findButton(container, "history prompt").click());
      await flushEffects();
      const ack = expect.objectContaining({ type: "ACK_PAID_HISTORY" });
      expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(ack);
      await waitForEffects(() => expect(serialized).not.toBe(""));
      await act(async () => root.unmount());
      root = createRoot(container);
      await act(async () => root.render(<App initialDraft={JSON.parse(serialized)} />));
      await flushEffects();
      expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(ack);
      await act(async () => root.unmount());
      root = createRoot(container);
      vi.mocked(browser.storage.local.set).mockResolvedValue(undefined);
      const transferred = JSON.parse(serialized);
      if (variant === "request") transferred.lastRequestId = "other-operation";
      if (variant === "operation")
        transferred.paidHistoryDelivery.receipt.operation_id = "other-operation";
      if (variant === "text") transferred.improved = "other result";
      if (variant === "input") transferred.original = "other prompt";
      if (variant === "mode") transferred.audienceMode = "ai";
      if (variant === "goal") transferred.goal = "general";
      if (variant === "malformed") transferred.paidHistoryDelivery.receipt.status = "pending";
      if (variant === "owner") transferred.accountEpoch = "other-owner";
      await act(async () =>
        root.render(
          <AccountBoundary>
            <App initialDraft={transferred} />
          </AccountBoundary>,
        ),
      );
      await flushEffects();
      if (variant === "matching") {
        await waitForEffects(() => expect(browser.runtime.sendMessage).toHaveBeenCalledWith(ack));
        expect((container.querySelector(".improved-textarea") as HTMLTextAreaElement).value).toBe(
          "history result",
        );
      } else {
        expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(ack);
        if (variant === "owner") expect(container.querySelector(".improved-textarea")).toBeNull();
      }
    },
  );

  it("keeps an edited history draft valid without acknowledging its unmatched pending receipt", async () => {
    let failWrites = true;
    let committed: PopupSessionDraft | undefined;
    vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
      const draft = Object.values(values).find(
        (value) => (value as PopupSessionDraft)?.lastRequestId === "history-op",
      ) as PopupSessionDraft | undefined;
      if (!draft) return;
      if (failWrites) throw new Error("disk full");
      committed = structuredClone(draft);
    });
    await mountPaidHistory();
    await act(async () => findButton(container, "history prompt").click());
    await waitForEffects(() =>
      expect(container.querySelector<HTMLTextAreaElement>(".improved-textarea")?.value).toBe(
        "history result",
      ),
    );
    const ack = expect.objectContaining({ type: "ACK_PAID_HISTORY" });
    expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(ack);
    failWrites = false;
    await act(async () => selectGoal(container, "general"));
    await flushEffects();
    await waitForEffects(() => expect(committed?.goal).toBe("general"));
    expect(committed?.improved).toBe("history result");
    expect(committed?.resultCompletedAt).toBe(Date.parse("2026-12-01T00:10:00Z"));
    expect(isPopupSessionDraft(committed)).toBe(true);
    expect(committed?.paidHistoryDelivery).toBeUndefined();
    expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(ack);
  });

  it("acknowledges a paid result only after receiving and applying it", async () => {
    const normal = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
    const receipt = {
      journal_key: "paid_operation_owner_input",
      idempotency_key: "key",
      operation_id: "paid-op",
    };
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
      const { type } = message as { type: string };
      if (type === "IMPROVE_REQUEST")
        return {
          type: "IMPROVE_RESULT",
          payload: {
            request_id: "paid-op",
            improved_text: "accepted paid result",
            paid_receipt: receipt,
          },
        };
      return normal(message);
    });
    await act(async () => root.render(<App />));
    await flushEffects();
    await setOriginalPrompt(container, "original");
    expect(
      vi
        .mocked(browser.runtime.sendMessage)
        .mock.calls.some(([msg]) => (msg as { type: string }).type === "ACK_PAID_RESULT"),
    ).toBe(false);
    await act(async () => getImproveButton(container).click());
    expect((container.querySelector(".improved-textarea") as HTMLTextAreaElement).value).toBe(
      "accepted paid result",
    );
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
      type: "ACK_PAID_RESULT",
      account_epoch: "",
      receipt,
    });
  });

  it.each([
    { source: "result", toolbar: false },
    { source: "history", toolbar: false },
    { source: "result", toolbar: true },
    { source: "history", toolbar: true },
  ])(
    "retries a rejected $source ACK after reopening with toolbar=$toolbar",
    async ({ source, toolbar }) => {
      let serialized: PopupSessionDraft | undefined;
      const requestId = source === "history" ? "history-op" : "paid-op";
      vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
        const draft = Object.values(values).find(
          (value) => (value as PopupSessionDraft)?.lastRequestId === requestId,
        ) as PopupSessionDraft | undefined;
        if (draft) serialized = JSON.parse(JSON.stringify(draft));
      });
      if (source === "history") await mountPaidHistory();
      const normal = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
      let acceptsAck = false;
      const ackType = source === "history" ? "ACK_PAID_HISTORY" : "ACK_PAID_RESULT";
      vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
        const type = (message as { type: string }).type;
        if (type === ackType) return { ok: acceptsAck };
        if (type === "IMPROVE_REQUEST")
          return {
            request_id: "paid-op",
            improved_text: "paid draft result",
            paid_receipt: {
              journal_key: "paid_operation_owner_input",
              idempotency_key: "key",
              operation_id: "paid-op",
            },
          };
        return normal(message);
      });
      if (source === "history") {
        await act(async () => findButton(container, "history prompt").click());
      } else {
        await act(async () => root.render(<App />));
        await flushEffects();
        await setOriginalPrompt(container, "original");
        await act(async () => getImproveButton(container).click());
      }
      await waitForEffects(() =>
        expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
          expect.objectContaining({ type: ackType }),
        ),
      );
      await act(async () => findButton(container, "Library").click());
      await waitForEffects(() => expect(serialized?.activeTab).toBe("library"));
      expect(
        source === "history" ? serialized?.paidHistoryDelivery : serialized?.paidReceipt,
      ).toBeDefined();
      await act(async () => root.unmount());
      root = createRoot(container);
      acceptsAck = true;
      vi.mocked(browser.runtime.sendMessage).mockClear();
      if (toolbar) {
        const get = vi.mocked(browser.storage.local.get).getMockImplementation()!;
        const saved = { ...serialized, updatedAt: Date.now() };
        vi.mocked(browser.storage.local.get).mockImplementation(async (keys) => {
          const data = await get(keys);
          return keys === null
            ? { ...data, [`${POPUP_DRAFT_PREFIX}${serialized!.draftSessionId}`]: saved }
            : data;
        });
      }
      vi.mocked(browser.storage.local.set).mockClear();
      await act(async () =>
        root.render(
          toolbar ? (
            <AccountBoundary>
              <App />
            </AccountBoundary>
          ) : (
            <App initialDraft={serialized} />
          ),
        ),
      );
      await waitForEffects(() =>
        expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
          expect.objectContaining({ type: ackType }),
        ),
      );
      if (toolbar)
        expect(
          vi
            .mocked(browser.storage.local.set)
            .mock.calls.flatMap(([values]) => Object.values(values))
            .filter((value) => (value as PopupSessionDraft)?.lastRequestId === requestId),
        ).toEqual([]);
    },
  );

  it.each(["result", "history"])(
    "acknowledges %s delivery only after the committed draft write finishes",
    async (source) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const requestId = source === "history" ? "history-op" : "paid-op";
      vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
        if (
          Object.values(values).some(
            (value) => (value as { lastRequestId?: string })?.lastRequestId === requestId,
          )
        )
          await gate;
      });
      if (source === "history") {
        await mountPaidHistory();
        await act(async () => findButton(container, "history prompt").click());
      } else {
        const normal = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
        vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) =>
          (message as { type: string }).type === "IMPROVE_REQUEST"
            ? {
                request_id: "paid-op",
                improved_text: "paid draft result",
                paid_receipt: {
                  journal_key: "paid_operation_owner_input",
                  idempotency_key: "key",
                  operation_id: "paid-op",
                },
              }
            : normal(message),
        );
        await act(async () => root.render(<App />));
        await flushEffects();
        await setOriginalPrompt(container, "original");
        await act(async () => getImproveButton(container).click());
      }
      const ack = expect.objectContaining({
        type: source === "history" ? "ACK_PAID_HISTORY" : "ACK_PAID_RESULT",
      });
      try {
        expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(ack);
      } finally {
        await act(async () => release());
      }
      await flushEffects();
      await waitForEffects(() => expect(browser.runtime.sendMessage).toHaveBeenCalledWith(ack));
    },
  );

  it("retains the paid receipt if the popup closes before its draft write finishes", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
      if (
        Object.values(values).some(
          (value) => (value as { lastRequestId?: string })?.lastRequestId === "paid-op",
        )
      )
        await gate;
    });
    const normal = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) =>
      (message as { type: string }).type === "IMPROVE_REQUEST"
        ? {
            request_id: "paid-op",
            improved_text: "paid draft result",
            paid_receipt: {
              journal_key: "paid_operation_owner_input",
              idempotency_key: "key",
              operation_id: "paid-op",
            },
          }
        : normal(message),
    );
    await act(async () => root.render(<App />));
    await flushEffects();
    await setOriginalPrompt(container, "original");
    await act(async () => getImproveButton(container).click());
    try {
      await act(async () => root.unmount());
      root = createRoot(container);
    } finally {
      await act(async () => release());
    }
    await flushEffects();
    expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "ACK_PAID_RESULT" }),
    );
  });

  it("retains the paid receipt when its committed result draft cannot be saved", async () => {
    vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
      if (
        Object.values(values).some(
          (value) => (value as { lastRequestId?: string })?.lastRequestId === "paid-op",
        )
      )
        throw new DOMException("full", "QuotaExceededError");
    });
    const normal = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) =>
      (message as { type: string }).type === "IMPROVE_REQUEST"
        ? {
            request_id: "paid-op",
            improved_text: "paid draft result",
            paid_receipt: {
              journal_key: "paid_operation_owner_input",
              idempotency_key: "key",
              operation_id: "paid-op",
            },
          }
        : normal(message),
    );
    await act(async () => root.render(<App />));
    await flushEffects();
    await setOriginalPrompt(container, "original");
    await act(async () => getImproveButton(container).click());
    expect((container.querySelector(".improved-textarea") as HTMLTextAreaElement).value).toBe(
      "paid draft result",
    );
    expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "ACK_PAID_RESULT" }),
    );
  });

  it("does not ACK when a transient epoch read silently skips the result draft", async () => {
    let armed = false;
    vi.mocked(browser.storage.local.get).mockImplementation(async (key) => {
      if (armed && Array.isArray(key) && key.includes("portal_auth_epoch")) {
        armed = false;
        throw new Error("transient epoch lookup");
      }
      return { installation_id: "install-1", library: [], audience_mode: "ai" };
    });
    const normal = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
      if ((message as { type: string }).type !== "IMPROVE_REQUEST") return normal(message);
      armed = true;
      return {
        request_id: "paid-op",
        improved_text: "paid result without draft",
        paid_receipt: {
          journal_key: "paid_operation_owner_input",
          idempotency_key: "key",
          operation_id: "paid-op",
        },
      };
    });
    await act(async () => root.render(<App />));
    await flushEffects();
    await setOriginalPrompt(container, "original");
    vi.mocked(browser.storage.local.set).mockClear();
    await act(async () => getImproveButton(container).click());
    expect((container.querySelector(".improved-textarea") as HTMLTextAreaElement).value).toBe(
      "paid result without draft",
    );
    expect(
      vi
        .mocked(browser.storage.local.set)
        .mock.calls.some(([value]) =>
          Object.values(value).some(
            (item) => (item as { lastRequestId?: string })?.lastRequestId === "paid-op",
          ),
        ),
    ).toBe(false);
    expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "ACK_PAID_RESULT" }),
    );
  });

  it("allows an over-limit paid recovery while blocking new oversized input", async () => {
    let submitted = 0;
    let restrictedWindow = false;
    const normal = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
      const msg = message as { type: string; text?: string };
      if (msg.type === "GET_PROMPT_LIMIT") return { max_chars: 3, fallback: false };
      if (msg.type === "AUTH_STATUS") return { enabled: true, signedIn: true, pending: false };
      if (msg.type === "GET_LIMITS")
        return {
          rate_limit: {
            quota_source: "installation",
            per_day_remaining: 5,
            per_day_total: 5,
            per_minute_remaining: 5,
            per_minute_total: 5,
            paid_context_ineligible: restrictedWindow,
          },
        };
      if (msg.type === "HAS_PAID_RECOVERY")
        return {
          paid_recovery_key: msg.text === "old long input" ? "original-key" : undefined,
          account_epoch: "",
        };
      if (msg.type === "IMPROVE_REQUEST") {
        submitted++;
        return {
          type: "IMPROVE_RESULT",
          payload: { request_id: "old-paid", improved_text: "recovered result" },
        };
      }
      return normal(message);
    });
    await act(async () => root.render(<App />));
    await flushEffects();
    await setOriginalPrompt(container, "new long input");
    expect(getImproveButton(container).disabled).toBe(true);
    await setOriginalPrompt(container, "old long input");
    await flushEffects();
    expect(getImproveButton(container).disabled).toBe(false);
    restrictedWindow = true;
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(getImproveButton(container).disabled).toBe(true);
    await act(async () => getImproveButton(container).click());
    expect(submitted).toBe(0);
    restrictedWindow = false;
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () => getImproveButton(container).click());
    expect(submitted).toBe(1);
  });

  it("discards a delayed history reopen once a new improvement has started", async () => {
    let reopen!: (value: unknown) => void;
    const delayed = new Promise((resolve) => {
      reopen = resolve;
    });
    const saved = await mountPaidHistory(() => delayed);
    await act(async () => findButton(container, "history prompt").click());
    const normal = vi.mocked(browser.runtime.sendMessage).getMockImplementation()!;
    let complete!: (value: unknown) => void;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) =>
      (message as { type: string }).type === "IMPROVE_REQUEST"
        ? new Promise((resolve) => {
            complete = resolve;
          })
        : normal(message),
    );
    await act(async () => getImproveButton(container).click());
    await act(async () => reopen({ operation: saved, account_epoch: "" }));
    expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe(
      "fresh prompt B",
    );
    expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "ACK_PAID_HISTORY" }),
    );
    await act(async () =>
      complete({
        type: "IMPROVE_RESULT",
        payload: { request_id: "fresh-op", improved_text: "fresh result B" },
      }),
    );
    expect((container.querySelector(".improved-textarea") as HTMLTextAreaElement).value).toBe(
      "fresh result B",
    );
  });

  it("can replay a paid operation when the package's last unit is already spent", async () => {
    let submitted = 0;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message: unknown) => {
      const { type } = message as { type: string };
      if (type === "GET_LIMITS")
        return {
          type: "LIMITS_RESULT",
          payload: {
            rate_limit: {
              quota_source: "paid",
              remaining: 0,
              total: 1,
              exhausted: true,
              per_minute_remaining: 0,
              per_minute_total: 1,
              per_day_remaining: 0,
              per_day_total: 1,
            },
          },
        };
      if (type === "IMPROVE_REQUEST") {
        submitted++;
        return {
          type: "IMPROVE_RESULT",
          payload: { request_id: "paid-op", improved_text: "Recovered paid result" },
        };
      }
      return { ok: true };
    });
    await act(async () => root.render(<App />));
    await flushEffects();
    await setOriginalPrompt(container, "original paid input");
    expect(getImproveButton(container).disabled).toBe(false);
    await act(async () => getImproveButton(container).click());
    expect(submitted).toBe(1);
    expect((container.querySelector(".improved-textarea") as HTMLTextAreaElement).value).toBe(
      "Recovered paid result",
    );
  });

  it.each([
    { total: 0, visible: "5", description: "5 this month" },
    { total: 50, visible: "5/50", description: "5/50 this month" },
  ])(
    "renders the quota badge consistently for total=$total",
    async ({ total, visible, description }) => {
      vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg: unknown) =>
        (msg as { type?: string }).type === "GET_LIMITS"
          ? {
              type: "LIMITS_RESULT",
              payload: {
                rate_limit: {
                  per_minute_remaining: 5,
                  per_minute_total: 5,
                  per_day_remaining: 5,
                  per_day_total: total,
                },
              },
            }
          : { ok: true },
      );
      await act(async () => {
        root.render(<App />);
      });
      await flushEffects();
      const badge = container.querySelector(".rate-limit-badge");
      expect(badge?.querySelector('[aria-hidden="true"]')?.textContent).toBe(visible);
      expect(badge?.querySelector(".sr-only")?.textContent).toBe(description);
      expect(badge?.getAttribute("title")).toBe(description);
    },
  );

  it("recovers from a temporary 429 after cancel when the refunded quota becomes available", async () => {
    let remaining = 1;
    let improvements = 0;
    let finishCanceled!: (value: unknown) => void;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg: unknown) => {
      const type = (msg as { type?: string }).type;
      if (type === "GET_LIMITS")
        return {
          type: "LIMITS_RESULT",
          payload: {
            rate_limit: {
              per_day_remaining: remaining,
              per_day_total: 1,
              per_minute_remaining: remaining,
              per_minute_total: 5,
            },
          },
        };
      if (type === "IMPROVE_REQUEST") {
        improvements++;
        if (improvements === 1) {
          remaining = 0;
          return new Promise((resolve) => {
            finishCanceled = resolve;
          });
        }
        if (remaining === 0) throw new ApiError(429, "Monthly improvement quota exhausted");
        return {
          type: "IMPROVE_RESULT",
          payload: { request_id: "after-refund", improved_text: "Recovered result" },
        };
      }
      return { ok: true };
    });
    await act(async () => {
      root.render(<App />);
    });
    await flushEffects();
    await setOriginalPrompt(container, "Keep my original");
    await act(async () => {
      getImproveButton(container).click();
    });
    await act(async () => {
      findButton(container, "Cancel").click();
      finishCanceled(undefined);
    });
    // The backend has observed abort but has not refunded its last reservation yet.
    await act(async () => {
      getImproveButton(container).click();
    });
    expect(improvements).toBe(2);
    expect(container.querySelector(".upgrade-banner")).not.toBeNull();
    // While quota is still zero, retry checks the server rather than POSTing again.
    await act(async () => {
      getImproveButton(container).click();
    });
    expect(improvements).toBe(2);
    remaining = 1;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      getImproveButton(container).click();
    });
    expect(improvements).toBe(3);
    expect((container.querySelector(".improved-textarea") as HTMLTextAreaElement)?.value).toBe(
      "Recovered result",
    );
    expect(container.querySelector(".upgrade-banner")).toBeNull();
    expect(container.querySelector(".error-toast")).toBeNull();
  });

  it("does not submit after canceling a pending quota refresh or on duplicate clicks", async () => {
    let queries = 0;
    let finishRefresh!: (value: unknown) => void;
    const limits = (remaining: number) => ({
      type: "LIMITS_RESULT",
      payload: {
        rate_limit: {
          per_day_remaining: remaining,
          per_day_total: 1,
          per_minute_remaining: remaining,
          per_minute_total: 5,
        },
      },
    });
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg: unknown) => {
      if ((msg as { type?: string }).type === "GET_LIMITS") {
        queries++;
        return queries === 1
          ? limits(0)
          : new Promise((resolve) => {
              finishRefresh = resolve;
            });
      }
      return { ok: true };
    });
    await act(async () => {
      root.render(<App />);
    });
    await flushEffects();
    await setOriginalPrompt(container, "Keep my prompt");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }));
    });
    expect(queries).toBe(2);
    await act(async () => {
      findButton(container, "Cancel").click();
      finishRefresh(limits(1));
    });
    expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "IMPROVE_REQUEST" }),
    );
    expect(container.querySelector(".processing-screen")).toBeNull();
    expect((container.querySelector(".original-textarea") as HTMLTextAreaElement).value).toBe(
      "Keep my prompt",
    );
  });

  it.each(["exhausted", "failed"])(
    "preserves a successful result when exhausted-quota revalidation is %s",
    async (outcome) => {
      let queries = 0;
      const quota = {
        per_day_remaining: 0,
        per_day_total: 1,
        per_minute_remaining: 4,
        per_minute_total: 5,
      };
      vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg: unknown) => {
        const type = (msg as { type?: string }).type;
        if (type === "GET_LIMITS") {
          if (++queries > 1 && outcome === "failed") throw new Error("Failed to fetch");
          return {
            type: "LIMITS_RESULT",
            payload: { rate_limit: { ...quota, per_day_remaining: queries === 1 ? 1 : 0 } },
          };
        }
        if (type === "IMPROVE_REQUEST")
          return {
            type: "IMPROVE_RESULT",
            payload: {
              request_id: "last-success",
              improved_text: "Keep this successful result",
              changes: ["Keep this explanation"],
              rate_limit: quota,
            },
          };
        return { ok: true };
      });
      await act(async () => {
        root.render(<App />);
      });
      await flushEffects();
      await setOriginalPrompt(container, "Original | prompt");
      await act(async () => {
        getImproveButton(container).click();
      });
      await act(async () => {
        findButton(container, "Edit original").click();
      });
      await setOriginalPrompt(container, "Edited original prompt");
      expect(getImproveButton(container).disabled).toBe(true);
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }));
      });
      expect(
        vi
          .mocked(browser.runtime.sendMessage)
          .mock.calls.filter(([msg]) => (msg as { type?: string }).type === "IMPROVE_REQUEST"),
      ).toHaveLength(1);
      expect((container.querySelector(".improved-textarea") as HTMLTextAreaElement)?.value).toBe(
        "Keep this successful result",
      );
      expect(container.textContent).toContain("Keep this explanation");
      expect((container.querySelector(".result-screen") as HTMLElement).hidden).toBe(false);
      expect(findButton(container, "Copy").closest("[hidden]")).toBeNull();
      expect(findButton(container, "Save to Library").closest("[hidden]")).toBeNull();
      expect(findButton(container, "Copy").disabled).toBe(false);
      expect(findButton(container, "Save to Library").disabled).toBe(false);
      expect((container.querySelector(".original-textarea") as HTMLTextAreaElement).value).toBe(
        "Edited original prompt",
      );
      const draft = vi
        .mocked(browser.storage.local.set)
        .mock.calls.flatMap(([data]) => Object.entries(data))
        .filter(([key]) => key.startsWith("optimizer_draft_"))
        .at(-1)?.[1] as {
        improved: string;
        changes: string[];
        optimizer_screen: string;
      };
      expect(draft).toMatchObject({
        improved: "Keep this successful result",
        changes: ["Keep this explanation"],
        optimizer_screen: "result",
      });
      await act(async () => {
        root.unmount();
      });
      const restoredData: Record<string, unknown> = {
        installation_id: "i",
        audience_mode: "ai",
        library: [],
        popup_session_draft: { ...draft, updatedAt: Date.now() },
      };
      vi.mocked(browser.storage.local.get).mockImplementation(async () => ({ ...restoredData }));
      vi.mocked(browser.storage.local.set).mockImplementation(async (value) => {
        Object.assign(restoredData, value);
      });
      root = createRoot(container);
      await act(async () => {
        root.render(<App />);
      });
      await flushEffects();
      expect((container.querySelector(".result-screen") as HTMLElement).hidden).toBe(false);
      expect(findButton(container, "Copy").closest("[hidden]")).toBeNull();
      expect(findButton(container, "Save to Library").closest("[hidden]")).toBeNull();
      const saveSpy = vi.spyOn(apiClient, "savePrompt").mockResolvedValue({ prompt_id: "saved" });
      await act(async () => {
        findButton(container, "Save to Library").click();
      });
      expect(saveSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          original_text: "Original | prompt",
          improved_text: "Keep this successful result",
        }),
        undefined,
      );
      expect(restoredData.library).toEqual([
        expect.objectContaining({
          original: "Original | prompt",
          improved: "Keep this successful result",
        }),
      ]);
      expect(container.textContent).toContain("Saved!");
    },
  );

  it("keeps the submitted goal during processing and after sidepanel tab switches", async () => {
    let finish!: (value: unknown) => void;
    vi.mocked(browser.tabs.query).mockResolvedValue([
      { id: 1, url: "https://claude.ai/new" },
    ] as never);
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg: unknown) =>
      (msg as { type?: string }).type === "IMPROVE_REQUEST"
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : { ok: true },
    );
    await act(async () => {
      root.render(<App viewMode="sidepanel" />);
    });
    await flushEffects();
    await setOriginalPrompt(container, "Optimize for Claude");
    await act(async () => {
      getImproveButton(container).click();
    });
    const activation = vi.mocked(browser.tabs.onActivated.addListener).mock.calls[0]![0];
    vi.mocked(browser.tabs.query).mockResolvedValue([
      { id: 2, url: "https://chatgpt.com" },
    ] as never);
    await act(async () => {
      activation({ tabId: 2, windowId: 1 });
    });
    expect(container.querySelector(".processing-context")?.textContent).toContain("Claude");
    expect(container.querySelector(".processing-context")?.textContent).not.toContain("ChatGPT");
    await act(async () => {
      finish({
        type: "IMPROVE_RESULT",
        payload: { request_id: "claude-result", improved_text: "Claude-optimized prompt" },
      });
    });
    vi.mocked(browser.tabs.query).mockResolvedValue([
      { id: 3, url: "https://www.perplexity.ai" },
    ] as never);
    await act(async () => {
      activation({ tabId: 3, windowId: 1 });
    });
    expect(container.querySelector(".goal-badge")?.textContent).toBe("Claude");
    const draft = vi
      .mocked(browser.storage.local.set)
      .mock.calls.flatMap(([data]) => Object.entries(data))
      .filter(([key]) => key.startsWith("optimizer_draft_"))
      .at(-1)?.[1];
    expect(draft).toMatchObject({
      goal: "perplexity",
      result_context: { mode: "ai", goal: "claude" },
    });
    await act(async () => {
      findButton(container, "Edit original").click();
    });
    expect((container.querySelector('input[value="perplexity"]') as HTMLInputElement).checked).toBe(
      true,
    );
  });

  it.each([true, false])(
    "restores the completed request's goal separately from the next-input goal (saved context: %s)",
    async (hasSavedContext) => {
      vi.mocked(browser.storage.local.get).mockResolvedValue({
        installation_id: "i",
        audience_mode: "ai",
        library: [],
        popup_session_draft: {
          activeTab: "improve",
          optimizer_screen: "result",
          original: "Original",
          improved: "Claude result",
          changes: [],
          goal: "chatgpt",
          result_context: hasSavedContext ? { mode: "ai", goal: "claude" } : undefined,
          lastRequestId: "r",
          lastRequestContextKey: "ai|claude|Original",
          lastModel: null,
          lastLatencyMs: null,
          attemptN: 1,
          updatedAt: Date.now(),
        },
      });
      await act(async () => {
        root.render(<App viewMode="sidepanel" />);
      });
      await flushEffects();
      expect(container.querySelector(".goal-badge")?.textContent).toBe("Claude");
      expect((container.querySelector('input[value="chatgpt"]') as HTMLInputElement).checked).toBe(
        true,
      );
    },
  );

  it.each(["popup", "sidepanel"] as const)(
    "prevents a mid-flight switch from %s without relying on unmount",
    async (viewMode) => {
      const close = vi.spyOn(window, "close").mockImplementation(() => {});
      const open = vi.fn().mockResolvedValue(undefined);
      Object.assign(browser, { sidePanel: { open } });
      vi.mocked(browser.tabs.query).mockResolvedValue([{ id: 1, windowId: 1 }] as never);
      vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg: unknown) =>
        (msg as { type?: string }).type === "IMPROVE_REQUEST"
          ? new Promise(() => {})
          : { ok: true },
      );
      await act(async () => {
        root.render(<App viewMode={viewMode} />);
      });
      await flushEffects();
      await setOriginalPrompt(container, "Pending prompt");
      await act(async () => {
        getImproveButton(container).click();
      });
      const toggle = container.querySelector(".layout-toggle-btn") as HTMLButtonElement;
      expect(toggle.disabled).toBe(true);
      await act(async () => {
        toggle.click();
      });
      expect(close).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    },
  );

  it("blocks submission while a popup-to-panel transition is pending", async () => {
    let finishOpen!: () => void;
    const close = vi.spyOn(window, "close").mockImplementation(() => {});
    Object.assign(browser, {
      sidePanel: {
        open: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              finishOpen = resolve;
            }),
        ),
      },
    });
    vi.mocked(browser.tabs.query).mockResolvedValue([{ id: 1, windowId: 1 }] as never);
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg: unknown) =>
      (msg as { type?: string }).type === "OPEN_OPTIMIZER_PANEL"
        ? openOptimizerPanel(msg as OpenOptimizerPanel)
        : (msg as { type?: string }).type === "IMPROVE_REQUEST"
          ? new Promise(() => {})
          : { ok: true },
    );
    await act(async () => {
      root.render(<App />);
    });
    await flushEffects();
    await setOriginalPrompt(container, "Pending prompt");
    await act(async () => {
      (container.querySelector(".layout-toggle-btn") as HTMLButtonElement).click();
    });
    await act(async () => {
      getImproveButton(container).click();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }));
    });
    expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "IMPROVE_REQUEST" }),
    );
    expect(getImproveButton(container).disabled).toBe(true);
    await act(async () => {
      finishOpen();
    });
    expect(close).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".processing-screen")).toBeNull();
  });

  it.each(["popup", "sidepanel"] as const)(
    "locks input edits during a deferred %s surface transfer",
    async (viewMode) => {
      const close = vi.spyOn(window, "close").mockImplementation(() => {});
      let finish!: () => void;
      Object.assign(browser, {
        sidePanel: {
          open: vi.fn(
            () =>
              new Promise<void>((resolve) => {
                finish = resolve;
              }),
          ),
        },
      });
      vi.mocked(browser.windows.getCurrent).mockResolvedValue({ id: 7 } as never);
      vi.mocked(browser.tabs.query).mockResolvedValue([{ id: 1, windowId: 7 }] as never);
      await act(async () => root.render(<App viewMode={viewMode} />));
      await flushEffects();
      await setOriginalPrompt(container, "Prompt A");
      if (viewMode === "sidepanel")
        vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
          if (Object.keys(values).some((key) => key.startsWith("optimizer_popup_handoff_")))
            await new Promise<void>((resolve) => {
              finish = resolve;
            });
        });
      await act(async () =>
        (container.querySelector(".layout-toggle-btn") as HTMLButtonElement).click(),
      );
      try {
        const field = container.querySelector<HTMLTextAreaElement>(".original-textarea")!;
        expect(field.readOnly || field.disabled).toBe(true);
        await setOriginalPrompt(container, "Prompt B");
        expect(field.value).toBe("Prompt A");
        expect((container.querySelector(".tab-bar button") as HTMLButtonElement).disabled).toBe(
          true,
        );
      } finally {
        await act(async () => finish());
      }
      expect(close).toHaveBeenCalledOnce();
      const handoff = vi
        .mocked(browser.storage.local.set)
        .mock.calls.flatMap(([values]) => Object.entries(values))
        .find(([key]) =>
          key.startsWith(
            viewMode === "popup" ? "optimizer_panel_handoff_" : "optimizer_popup_handoff_",
          ),
        );
      expect(handoff?.[1]).toMatchObject({ draft: { original: "Prompt A" } });
    },
  );

  it.each(["popup", "sidepanel"] as const)(
    "locks result editing and actions during a deferred %s result transfer",
    async (viewMode) => {
      const close = vi.spyOn(window, "close").mockImplementation(() => {});
      const previousOpenAndPaste = FEATURES.OPEN_AND_PASTE;
      Object.assign(FEATURES, { OPEN_AND_PASTE: true });
      const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
      const savePrompt = vi
        .spyOn(apiClient, "savePrompt")
        .mockResolvedValue({ prompt_id: "saved" });
      let finish!: () => void;
      Object.assign(browser, {
        sidePanel: {
          open: vi.fn(
            () =>
              new Promise<void>((resolve) => {
                finish = resolve;
              }),
          ),
        },
      });
      vi.mocked(browser.windows.getCurrent).mockResolvedValue({ id: 7 } as never);
      vi.mocked(browser.tabs.query).mockResolvedValue([{ id: 1, windowId: 7 }] as never);
      const initialDraft = {
        activeTab: "improve" as const,
        original: "Prompt A",
        improved: "Result A",
        changes: [],
        goal: "general" as const,
        lastRequestId: "r",
        lastRequestContextKey: "ai|general|Prompt A",
        lastModel: null,
        lastLatencyMs: null,
        attemptN: 1,
      };
      await act(async () => root.render(<App viewMode={viewMode} initialDraft={initialDraft} />));
      await flushEffects();
      if (viewMode === "sidepanel")
        vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
          if (Object.keys(values).some((key) => key.startsWith("optimizer_popup_handoff_")))
            await new Promise<void>((resolve) => {
              finish = resolve;
            });
        });
      await act(async () =>
        (container.querySelector(".layout-toggle-btn") as HTMLButtonElement).click(),
      );
      try {
        const edit = container.querySelector<HTMLButtonElement>(".btn-edit")!;
        const startNew = container.querySelector<HTMLButtonElement>(".btn-new")!;
        expect(edit.disabled).toBe(true);
        expect(startNew.disabled).toBe(true);
        const actions = [
          ...container.querySelectorAll<HTMLButtonElement>(".action-bar button, .site-icon-btn"),
        ];
        expect(actions).toHaveLength(8);
        expect(actions.every((button) => button.disabled)).toBe(true);
        await act(async () => {
          actions.forEach((button) => button.click());
        });
        expect(writeText).not.toHaveBeenCalled();
        expect(savePrompt).not.toHaveBeenCalled();
        expect(browser.tabs.sendMessage).not.toHaveBeenCalled();
        expect(
          vi
            .mocked(browser.runtime.sendMessage)
            .mock.calls.some(
              ([message]) => (message as { type?: string }).type === "OPEN_AND_PASTE",
            ),
        ).toBe(false);
        await act(async () => {
          edit.click();
          startNew.click();
        });
        expect(container.querySelector(".result-screen")?.textContent).toContain("Result A");
      } finally {
        await act(async () => finish());
        Object.assign(FEATURES, { OPEN_AND_PASTE: previousOpenAndPaste });
        if (clipboardDescriptor) Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
        else Reflect.deleteProperty(navigator, "clipboard");
      }
      expect(close).toHaveBeenCalledOnce();
      const handoff = vi
        .mocked(browser.storage.local.set)
        .mock.calls.flatMap(([values]) => Object.entries(values))
        .find(([key]) =>
          key.startsWith(
            viewMode === "popup" ? "optimizer_panel_handoff_" : "optimizer_popup_handoff_",
          ),
        );
      expect(handoff?.[1]).toMatchObject({ draft: { original: "Prompt A", improved: "Result A" } });
    },
  );

  it.each(["claude", "chatgpt"] as const)(
    "waits for %s source detection before selection submission by click or shortcut",
    async (site) => {
      let finish!: (tab: { id: number; windowId: number; url: string }) => void;
      vi.mocked(browser.tabs.get).mockReturnValue(
        new Promise((resolve) => {
          finish = resolve;
        }) as never,
      );
      await act(async () =>
        root.render(
          <App
            initialSelection={{
              text: "Selected prompt",
              sourceTabId: 42,
              sourceSessionId: "test-session",
            }}
          />,
        ),
      );
      await flushEffects();
      try {
        await act(async () => {
          getImproveButton(container).click();
          window.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
          );
        });
        expect(
          vi
            .mocked(browser.runtime.sendMessage)
            .mock.calls.some(
              ([message]) => (message as { type?: string }).type === "IMPROVE_REQUEST",
            ),
        ).toBe(false);
        expect(getImproveButton(container).disabled).toBe(true);
      } finally {
        await act(async () =>
          finish({
            id: 42,
            windowId: 7,
            url: site === "chatgpt" ? "https://chatgpt.com/" : "https://claude.ai/",
          }),
        );
      }
      expect(getImproveButton(container).disabled).toBe(false);
      await act(async () => getImproveButton(container).click());
      expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "IMPROVE_REQUEST",
          payload: expect.objectContaining({
            text: "Selected prompt",
            goal: site,
            site: site === "chatgpt" ? "chatgpt.com" : "claude.ai",
          }),
        }),
      );
    },
  );

  it("allows general optimization when the source closes before initial detection completes", async () => {
    let finish!: (tab: { id: number; windowId: number; url: string }) => void;
    vi.mocked(browser.tabs.get).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }) as never,
    );
    await act(async () =>
      root.render(
        <App
          initialSelection={{
            text: "Keep selected text",
            sourceTabId: 42,
            sourceSessionId: "test-session",
          }}
        />,
      ),
    );
    await flushEffects();
    expect(getImproveButton(container).disabled).toBe(true);
    const removed = vi.mocked(browser.tabs.onRemoved.addListener).mock.calls.at(-1)![0];
    await act(async () => removed(42, { windowId: 7, isWindowClosing: false }));
    await act(async () => finish({ id: 42, windowId: 7, url: "https://claude.ai/" }));
    expect(getImproveButton(container).disabled).toBe(false);
    expect((container.querySelector(".original-textarea") as HTMLTextAreaElement).value).toBe(
      "Keep selected text",
    );
    await act(async () => getImproveButton(container).click());
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "IMPROVE_REQUEST",
        payload: expect.objectContaining({
          text: "Keep selected text",
          goal: "general",
          site: undefined,
        }),
      }),
    );
  });

  it.each(["popup", "sidepanel"] as const)(
    "blocks %s submission while a relevant source navigation is being resolved",
    async (viewMode) => {
      vi.mocked(browser.tabs.get).mockResolvedValue({
        id: 42,
        windowId: 7,
        url: "https://chatgpt.com/",
      } as never);
      await act(async () =>
        root.render(
          <App
            viewMode={viewMode}
            initialSelection={{
              text: "Selected prompt",
              sourceTabId: 42,
              sourceSessionId: "test-session",
            }}
          />,
        ),
      );
      const updated = vi.mocked(browser.tabs.onUpdated.addListener).mock.calls.at(-1)![0];
      const reads = vi.mocked(browser.tabs.get).mock.calls.length;
      await act(async () => updated(99, { url: "https://claude.ai/" }, { id: 99 } as never));
      expect(browser.tabs.get).toHaveBeenCalledTimes(reads);
      expect(getImproveButton(container).disabled).toBe(false);
      let finish!: (tab: { id: number; windowId: number; url: string }) => void;
      vi.mocked(browser.tabs.get).mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }) as never,
      );
      await act(async () => {
        updated(42, { url: "https://claude.ai/" }, { id: 42, windowId: 7 } as never);
        getImproveButton(container).click();
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
        );
      });
      try {
        await act(async () => {
          getImproveButton(container).click();
          window.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
          );
        });
        expect(getImproveButton(container).disabled).toBe(true);
        expect(
          vi
            .mocked(browser.runtime.sendMessage)
            .mock.calls.some(([msg]) => (msg as { type?: string }).type === "IMPROVE_REQUEST"),
        ).toBe(false);
      } finally {
        await act(async () => finish({ id: 42, windowId: 7, url: "https://claude.ai/" }));
      }
      await act(async () => getImproveButton(container).click());
      expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "IMPROVE_REQUEST",
          payload: expect.objectContaining({ site: "claude.ai", goal: "claude" }),
        }),
      );
    },
  );

  it.each(["popup", "sidepanel"] as const)(
    "waits for Save before switching from %s",
    async (viewMode) => {
      const close = vi.spyOn(window, "close").mockImplementation(() => {});
      const open = vi.fn().mockResolvedValue(undefined);
      Object.assign(browser, { sidePanel: { open } });
      vi.mocked(browser.tabs.query).mockResolvedValue([
        { id: 1, windowId: 7, url: "https://chatgpt.com/" },
      ] as never);
      const draft = {
        activeTab: "improve" as const,
        original: "Prompt",
        improved: "Result",
        changes: [],
        goal: "general" as const,
        lastRequestId: "r",
        lastRequestContextKey: "ai|general|Prompt",
        lastModel: null,
        lastLatencyMs: null,
        attemptN: 1,
      };
      await act(async () => root.render(<App viewMode={viewMode} initialDraft={draft} />));
      let finish!: (value: { prompt_id: string }) => void;
      const saving = vi.spyOn(apiClient, "savePrompt").mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      await act(async () => {
        findButton(container, "Save to Library").click();
        // Also cover the handler guard before React paints the disabled toggle.
        container.querySelector<HTMLButtonElement>(".layout-toggle-btn")!.click();
      });
      try {
        expect(saving).toHaveBeenCalledOnce();
        const toggle = container.querySelector<HTMLButtonElement>(".layout-toggle-btn")!;
        expect(toggle.disabled).toBe(true);
        await act(async () => {
          toggle.click();
          findButton(container, "Save to Library").click();
        });
        expect(open).not.toHaveBeenCalled();
        expect(close).not.toHaveBeenCalled();
        expect(saving).toHaveBeenCalledOnce();
        expect(
          vi
            .mocked(browser.storage.local.set)
            .mock.calls.some(([values]) =>
              Object.keys(values).some((key) => key.startsWith("optimizer_popup_handoff_")),
            ),
        ).toBe(false);
      } finally {
        await act(async () => finish({ prompt_id: "saved" }));
      }
      expect(container.querySelector<HTMLButtonElement>(".layout-toggle-btn")!.disabled).toBe(
        false,
      );
    },
  );

  it.each(["auto", "structured"] as const)(
    "preserves %s goal provenance through reload and source navigation",
    async (choice) => {
      vi.mocked(browser.tabs.get).mockResolvedValue({
        id: 42,
        windowId: 7,
        url: "https://chatgpt.com/",
      } as never);
      await act(async () =>
        root.render(
          <App
            initialSelection={{
              text: "Selected prompt",
              sourceTabId: 42,
              sourceSessionId: "test-session",
            }}
          />,
        ),
      );
      if (choice !== "auto") await act(async () => selectGoal(container, choice));
      const draft = vi
        .mocked(browser.storage.local.set)
        .mock.calls.flatMap(([values]) => Object.entries(values))
        .filter(([key]) => key.startsWith("optimizer_draft_"))
        .at(-1)![1] as import("../shared/storage").PopupSessionDraft;
      await act(async () => root.unmount());
      root = createRoot(container);
      await act(async () => root.render(<App initialDraft={draft} />));
      vi.mocked(browser.tabs.get).mockResolvedValue({
        id: 42,
        windowId: 7,
        url: "https://claude.ai/",
      } as never);
      const updated = vi.mocked(browser.tabs.onUpdated.addListener).mock.calls.at(-1)![0];
      await act(async () =>
        updated(42, { url: "https://claude.ai/" }, { id: 42, windowId: 7 } as never),
      );
      expect(
        (
          container.querySelector(
            `input[value="${choice === "auto" ? "claude" : choice}"]`,
          ) as HTMLInputElement
        ).checked,
      ).toBe(true);
      expect(draft).toHaveProperty("goalIsUserSelected", choice !== "auto");
      await act(async () => getImproveButton(container).click());
      expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "IMPROVE_REQUEST",
          payload: expect.objectContaining({
            site: "claude.ai",
            goal: choice === "auto" ? "claude" : choice,
          }),
        }),
      );
    },
  );

  it.each(["navigation", "activation"])(
    "waits for sidepanel active-tab %s without reacting to another window",
    async (trigger) => {
      vi.mocked(browser.tabs.query).mockResolvedValue([
        { id: 1, windowId: 7, url: "https://chatgpt.com/" },
      ] as never);
      await act(async () => root.render(<App viewMode="sidepanel" />));
      await setOriginalPrompt(container, "Prompt");
      const updated = vi.mocked(browser.tabs.onUpdated.addListener).mock.calls.at(-1)![0];
      const activated = vi.mocked(browser.tabs.onActivated.addListener).mock.calls.at(-1)![0];
      const reads = vi.mocked(browser.tabs.query).mock.calls.length;
      await act(async () => {
        updated(99, { url: "https://claude.ai/" }, { id: 99, windowId: 8 } as never);
        activated({ tabId: 99, windowId: 8 });
      });
      expect(browser.tabs.query).toHaveBeenCalledTimes(reads);
      expect(getImproveButton(container).disabled).toBe(false);
      let finish!: (tabs: never) => void;
      vi.mocked(browser.tabs.query).mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }) as never,
      );
      await act(async () => {
        if (trigger === "navigation")
          updated(1, { url: "https://claude.ai/" }, { id: 1, windowId: 7 } as never);
        else activated({ tabId: 2, windowId: 7 });
      });
      expect(getImproveButton(container).disabled).toBe(true);
      await act(async () =>
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
        ),
      );
      expect(
        vi
          .mocked(browser.runtime.sendMessage)
          .mock.calls.some(([msg]) => (msg as { type?: string }).type === "IMPROVE_REQUEST"),
      ).toBe(false);
      await act(async () =>
        finish([
          { id: trigger === "navigation" ? 1 : 2, windowId: 7, url: "https://claude.ai/" },
        ] as never),
      );
      await act(async () => getImproveButton(container).click());
      expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "IMPROVE_REQUEST",
          payload: expect.objectContaining({ goal: "claude", site: "claude.ai" }),
        }),
      );
    },
  );

  it("re-resolves a newly active tab if it navigates before its first query returns", async () => {
    vi.mocked(browser.tabs.query).mockResolvedValue([
      { id: 1, windowId: 7, url: "https://chatgpt.com/" },
    ] as never);
    await act(async () => root.render(<App viewMode="sidepanel" />));
    await setOriginalPrompt(container, "Prompt");
    let finishOld!: (value: never) => void;
    let finishNew!: (value: never) => void;
    vi.mocked(browser.tabs.query)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finishOld = resolve;
        }) as never,
      )
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finishNew = resolve;
        }) as never,
      );
    const activated = vi.mocked(browser.tabs.onActivated.addListener).mock.calls.at(-1)![0];
    const updated = vi.mocked(browser.tabs.onUpdated.addListener).mock.calls.at(-1)![0];
    await act(async () => activated({ tabId: 2, windowId: 7 }));
    const reads = vi.mocked(browser.tabs.query).mock.calls.length;
    await act(async () =>
      updated(2, { url: "https://claude.ai/" }, { id: 2, windowId: 7, active: true } as never),
    );
    expect(browser.tabs.query).toHaveBeenCalledTimes(reads + 1);
    await act(async () =>
      finishOld([{ id: 2, windowId: 7, url: "https://chatgpt.com/" }] as never),
    );
    expect(getImproveButton(container).disabled).toBe(true);
    await act(async () => finishNew([{ id: 2, windowId: 7, url: "https://claude.ai/" }] as never));
    await act(async () => getImproveButton(container).click());
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "IMPROVE_REQUEST",
        payload: expect.objectContaining({ site: "claude.ai", goal: "claude" }),
      }),
    );
  });

  it("blocks the side-panel toggle until its transferred draft finishes restoring", async () => {
    const close = vi.spyOn(window, "close").mockImplementation(() => {});
    vi.mocked(browser.windows.getCurrent).mockResolvedValue({ id: 7 } as never);
    let finishMode!: () => void;
    vi.mocked(browser.storage.local.get).mockImplementation(async (key) => {
      if (key === "audience_mode") {
        await new Promise<void>((resolve) => {
          finishMode = resolve;
        });
        return { audience_mode: "ai" };
      }
      return { library: [] };
    });
    const initialDraft = {
      activeTab: "improve" as const,
      original: "Transferred A",
      improved: "Transferred result A",
      changes: [],
      goal: "general" as const,
      lastRequestId: "a",
      lastRequestContextKey: "ai|general|Transferred A",
      lastModel: null,
      lastLatencyMs: null,
      attemptN: 1,
    };
    await act(async () => root.render(<App viewMode="sidepanel" initialDraft={initialDraft} />));
    const toggle = container.querySelector<HTMLButtonElement>(".layout-toggle-btn")!;
    try {
      expect(toggle.disabled).toBe(true);
      await act(async () => toggle.click());
      expect(close).not.toHaveBeenCalled();
      expect(
        vi
          .mocked(browser.storage.local.set)
          .mock.calls.some(([values]) =>
            Object.keys(values).some((key) => key.startsWith("optimizer_popup_handoff_")),
          ),
      ).toBe(false);
    } finally {
      await act(async () => finishMode());
    }
    expect(toggle.disabled).toBe(false);
    await act(async () => toggle.click());
    const handoff = vi
      .mocked(browser.storage.local.set)
      .mock.calls.flatMap(([values]) => Object.entries(values))
      .find(([key]) => key.startsWith("optimizer_popup_handoff_"));
    expect(handoff?.[1]).toMatchObject({
      draft: { original: "Transferred A", improved: "Transferred result A" },
    });
    expect(close).toHaveBeenCalledOnce();
  });

  it("allows submission again if opening the sidepanel fails", async () => {
    Object.assign(browser, {
      sidePanel: { open: vi.fn().mockRejectedValue(new Error("Open failed")) },
    });
    vi.mocked(browser.tabs.query).mockResolvedValue([{ id: 1, windowId: 1 }] as never);
    await act(async () => {
      root.render(<App />);
    });
    await flushEffects();
    await setOriginalPrompt(container, "Retry prompt");
    await act(async () => {
      (container.querySelector(".layout-toggle-btn") as HTMLButtonElement).click();
    });
    expect(getImproveButton(container).disabled).toBe(false);
    expect(container.querySelector<HTMLTextAreaElement>(".original-textarea")!.readOnly).toBe(
      false,
    );
    await act(async () => {
      getImproveButton(container).click();
    });
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "IMPROVE_REQUEST" }),
    );
  });

  it("explains a closed source tab without closing or retargeting the selection", async () => {
    const close = vi.spyOn(window, "close").mockImplementation(() => {});
    const open = vi.fn().mockResolvedValue(undefined);
    Object.assign(browser, { sidePanel: { open } });
    vi.mocked(browser.tabs.get).mockRejectedValue(new Error("No tab with id: 42"));
    await act(async () => {
      root.render(
        <App
          initialSelection={{
            text: "Selected text",
            sourceTabId: 42,
            sourceSessionId: "test-session",
          }}
        />,
      );
    });
    await flushEffects();
    await act(async () => {
      (container.querySelector(".layout-toggle-btn") as HTMLButtonElement).click();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Could not open the side panel",
    );
    expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe(
      "Selected text",
    );
    expect(close).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(browser.tabs.query).not.toHaveBeenCalled();
  });

  it("hands the selected session and source tab to the target window before closing", async () => {
    const close = vi.spyOn(window, "close").mockImplementation(() => {});
    const open = vi.fn().mockResolvedValue(undefined);
    Object.assign(browser, { sidePanel: { open } });
    vi.mocked(browser.tabs.get).mockResolvedValue({ id: 42, windowId: 7 } as never);
    await act(async () => {
      root.render(
        <App
          initialSelection={{
            text: "Selected text",
            sourceTabId: 42,
            sourceSessionId: "test-session",
          }}
        />,
      );
    });
    await flushEffects();
    await act(async () => {
      (container.querySelector(".layout-toggle-btn") as HTMLButtonElement).click();
    });
    expect(open).toHaveBeenCalledWith({ windowId: 7 });
    const handoff = vi
      .mocked(browser.storage.local.set)
      .mock.calls.flatMap(([values]) => Object.entries(values))
      .find(([key]) => key.startsWith("optimizer_panel_handoff_7_"));
    expect(handoff).toBeDefined();
    expect(handoff![1]).toEqual(
      expect.objectContaining({
        expiresAt: Date.now() + 300000,
        draft: expect.objectContaining({ original: "Selected text", sourceTabId: 42 }),
      }),
    );
    expect(handoff![0]).toBe(`optimizer_panel_handoff_7_${(handoff![1] as { id: string }).id}`);
    expect(close).toHaveBeenCalledOnce();
  });

  it("finishes the background handoff after Chrome unmounts the toolbar popup", async () => {
    let finishOpen!: () => void;
    Object.assign(browser, {
      sidePanel: {
        open: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              finishOpen = resolve;
            }),
        ),
      },
    });
    vi.spyOn(window, "close").mockImplementation(() => {});
    vi.mocked(browser.tabs.query).mockResolvedValue([{ id: 1, windowId: 7 }] as never);
    await act(async () => root.render(<App />));
    await flushEffects();
    await setOriginalPrompt(container, "Survive toolbar destruction");
    await act(async () =>
      (container.querySelector(".layout-toggle-btn") as HTMLButtonElement).click(),
    );
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "OPEN_OPTIMIZER_PANEL",
        draft: expect.objectContaining({ original: "Survive toolbar destruction" }),
      }),
    );
    await act(async () => root.unmount());
    await act(async () => finishOpen());
    expect(
      vi
        .mocked(browser.storage.local.set)
        .mock.calls.flatMap(([values]) => Object.entries(values))
        .find(([key]) => key.startsWith("optimizer_panel_handoff_7_"))?.[1],
    ).toMatchObject({ draft: { original: "Survive toolbar destruction" } });
  });

  it("shows a layout failure while the Library tab remains open", async () => {
    const open = vi.fn().mockRejectedValue(new Error("Panel unavailable"));
    Object.assign(browser, { sidePanel: { open } });
    vi.mocked(browser.tabs.query).mockResolvedValue([{ id: 1, windowId: 7 }] as never);
    await act(async () => root.render(<App />));
    await flushEffects();
    await act(async () => findButton(container, "Library").click());
    await act(async () =>
      (container.querySelector(".layout-toggle-btn") as HTMLButtonElement).click(),
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Could not open the side panel",
    );
    expect(container.querySelector(".tab.active")?.textContent).toContain("Library");
  });

  it("closes the opened panel if persisting its selected session fails and keeps the optimizer open", async () => {
    const closeWindow = vi.spyOn(window, "close").mockImplementation(() => {});
    const open = vi.fn().mockResolvedValue(undefined);
    const closePanel = vi.fn().mockResolvedValue(undefined);
    Object.assign(browser, { sidePanel: { open, close: closePanel } });
    vi.mocked(browser.tabs.get).mockResolvedValue({ id: 42, windowId: 7 } as never);
    await act(async () =>
      root.render(
        <App
          initialSelection={{ text: "Keep me", sourceTabId: 42, sourceSessionId: "test-session" }}
        />,
      ),
    );
    await flushEffects();
    vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
      if (Object.keys(values).some((key) => key.startsWith("optimizer_panel_handoff_")))
        throw new Error("write failed");
    });
    await act(async () =>
      (container.querySelector(".layout-toggle-btn") as HTMLButtonElement).click(),
    );
    expect(open).toHaveBeenCalledWith({ windowId: 7 });
    expect(closePanel).not.toHaveBeenCalled();
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "PANEL_HANDOFF_FAILED",
        windowId: 7,
        openedAfter: expect.any(Number),
      }),
    );
    expect(closeWindow).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Could not open the side panel",
    );
    expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe("Keep me");
  });

  it("calls sidePanel.open synchronously from the click using the prevalidated target", async () => {
    const open = vi.fn().mockResolvedValue(undefined);
    Object.assign(browser, { sidePanel: { open } });
    vi.spyOn(window, "close").mockImplementation(() => {});
    vi.mocked(browser.tabs.query).mockResolvedValue([{ id: 1, windowId: 7 }] as never);
    await act(async () => root.render(<App />));
    await flushEffects();
    await act(async () => {
      (container.querySelector(".layout-toggle-btn") as HTMLButtonElement).click();
      expect(open).toHaveBeenCalledWith({ windowId: 7 });
      expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: "OPEN_OPTIMIZER_PANEL" }),
      );
    });
  });

  it("keeps the validated source usable while an unrelated update triggers a pending refresh", async () => {
    const open = vi.fn().mockResolvedValue(undefined);
    Object.assign(browser, { sidePanel: { open } });
    vi.spyOn(window, "close").mockImplementation(() => {});
    vi.mocked(browser.tabs.get).mockResolvedValue({ id: 42, windowId: 7 } as never);
    await act(async () =>
      root.render(
        <App
          initialSelection={{ text: "Selected", sourceTabId: 42, sourceSessionId: "test-session" }}
        />,
      ),
    );
    await flushEffects();
    let finish!: (value: { id: number; windowId: number }) => void;
    vi.mocked(browser.tabs.get).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }) as never,
    );
    const updated = vi.mocked(browser.tabs.onUpdated.addListener).mock.calls.at(-1)![0];
    await act(async () => updated(99, { status: "loading" }, { id: 99 } as never));
    const toggle = container.querySelector(".layout-toggle-btn") as HTMLButtonElement;
    expect(toggle.disabled).toBe(false);
    await act(async () => {
      toggle.click();
      expect(open).toHaveBeenCalledWith({ windowId: 7 });
    });
    await act(async () => finish({ id: 42, windowId: 7 }));
  });

  it("disables the popup layout toggle until its first target validation finishes", async () => {
    let finish!: (value: { id: number; windowId: number }[]) => void;
    vi.mocked(browser.tabs.query).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }) as never,
    );
    await act(async () => root.render(<App />));
    await flushEffects();
    const toggle = container.querySelector(".layout-toggle-btn") as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    await act(async () => finish([{ id: 1, windowId: 7 }]));
    expect(toggle.disabled).toBe(false);
  });

  it("keeps the optimizer open and rolls back if its source closes while the panel is opening", async () => {
    const closeWindow = vi.spyOn(window, "close").mockImplementation(() => {});
    let finishOpen!: () => void;
    const open = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishOpen = resolve;
        }),
    );
    Object.assign(browser, { sidePanel: { open } });
    vi.mocked(browser.tabs.get).mockResolvedValue({ id: 42, windowId: 7 } as never);
    await act(async () =>
      root.render(
        <App
          initialSelection={{
            text: "Keep this selection",
            sourceTabId: 42,
            sourceSessionId: "test-session",
          }}
        />,
      ),
    );
    await flushEffects();
    await act(async () =>
      (container.querySelector(".layout-toggle-btn") as HTMLButtonElement).click(),
    );
    const removed = vi.mocked(browser.tabs.onRemoved.addListener).mock.calls.at(-1)![0];
    await act(async () => removed(42, { windowId: 7, isWindowClosing: false }));
    await act(async () => finishOpen());
    expect(closeWindow).not.toHaveBeenCalled();
    expect(
      vi
        .mocked(browser.storage.local.set)
        .mock.calls.some(([values]) =>
          Object.keys(values).some((key) => key.startsWith("optimizer_panel_handoff_")),
        ),
    ).toBe(false);
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "PANEL_HANDOFF_FAILED", windowId: 7 }),
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Could not open the side panel",
    );
    expect((container.querySelector("textarea") as HTMLTextAreaElement).value).toBe(
      "Keep this selection",
    );
  });

  it("uses the new browser window immediately when the source tab moves during revalidation", async () => {
    const open = vi.fn().mockResolvedValue(undefined);
    Object.assign(browser, { sidePanel: { open } });
    vi.spyOn(window, "close").mockImplementation(() => {});
    vi.mocked(browser.tabs.get).mockResolvedValue({ id: 42, windowId: 7 } as never);
    await act(async () =>
      root.render(
        <App
          initialSelection={{ text: "Selected", sourceTabId: 42, sourceSessionId: "test-session" }}
        />,
      ),
    );
    await flushEffects();
    let finish!: (value: { id: number; windowId: number }) => void;
    vi.mocked(browser.tabs.get).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }) as never,
    );
    const attached = vi.mocked(browser.tabs.onAttached.addListener).mock.calls.at(-1)![0];
    await act(async () => attached(42, { newWindowId: 8, newPosition: 0 }));
    await act(async () => {
      (container.querySelector(".layout-toggle-btn") as HTMLButtonElement).click();
      expect(open).toHaveBeenCalledWith({ windowId: 8 });
    });
    await act(async () => finish({ id: 42, windowId: 8 }));
  });

  it("does not resurrect a source removed before its initial validation resolves", async () => {
    vi.spyOn(window, "close").mockImplementation(() => {});
    const open = vi.fn().mockResolvedValue(undefined);
    Object.assign(browser, { sidePanel: { open } });
    let finish!: (value: { id: number; windowId: number }) => void;
    vi.mocked(browser.tabs.get).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }) as never,
    );
    await act(async () =>
      root.render(
        <App
          initialSelection={{ text: "Selected", sourceTabId: 42, sourceSessionId: "test-session" }}
        />,
      ),
    );
    await flushEffects();
    const removed = vi.mocked(browser.tabs.onRemoved.addListener).mock.calls.at(-1)![0];
    await act(async () => removed(42, { windowId: 7, isWindowClosing: false }));
    await act(async () => finish({ id: 42, windowId: 7 }));
    await act(async () =>
      (container.querySelector(".layout-toggle-btn") as HTMLButtonElement).click(),
    );
    expect(open).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Could not open the side panel",
    );
  });

  it("hands an ordinary popup's own session to the panel even when a newer draft exists", async () => {
    const open = vi.fn().mockResolvedValue(undefined);
    Object.assign(browser, { sidePanel: { open } });
    vi.spyOn(window, "close").mockImplementation(() => {});
    vi.mocked(browser.tabs.query).mockResolvedValue([{ id: 1, windowId: 7 }] as never);
    const older = {
      draftSessionId: "older",
      draftCreatedAt: 100,
      activeTab: "improve" as const,
      original: "Current ordinary prompt",
      improved: "",
      changes: [],
      goal: "general" as const,
      lastRequestId: null,
      lastRequestContextKey: null,
      lastModel: null,
      lastLatencyMs: null,
      attemptN: 0,
    };
    vi.mocked(browser.storage.local.get).mockResolvedValue({
      audience_mode: "ai",
      library: [],
      optimizer_draft_newer: {
        ...older,
        draftSessionId: "newer",
        draftCreatedAt: 200,
        original: "Other session",
        updatedAt: Date.now(),
      },
    });
    await act(async () => root.render(<App initialDraft={older} />));
    await flushEffects();
    await act(async () =>
      (container.querySelector(".layout-toggle-btn") as HTMLButtonElement).click(),
    );
    const handoff = vi
      .mocked(browser.storage.local.set)
      .mock.calls.flatMap(([data]) => Object.entries(data))
      .find(([key]) => key.startsWith("optimizer_panel_handoff_7_"))?.[1];
    expect(handoff).toMatchObject({
      draft: {
        draftSessionId: "older",
        original: "Current ordinary prompt",
        sourceTabId: undefined,
        sourceSessionId: undefined,
      },
    });
  });

  it("blocks oversized pastes and allows exactly 30000 Unicode characters", async () => {
    await act(async () => {
      root.render(<App />);
    });
    await flushEffects();
    await setOriginalPrompt(container, "x".repeat(1000000));
    expect(container.querySelector(".prompt-length-counter")?.textContent).toBe(
      "1 000 000 / 30 000",
    );
    expect(getImproveButton(container).disabled).toBe(true);
    await setOriginalPrompt(container, "x".repeat(30001));
    expect(container.querySelector(".prompt-length-counter")?.textContent).toBe("30 001 / 30 000");
    expect(container.querySelector("textarea")?.getAttribute("aria-invalid")).toBe("true");
    expect(container.textContent).toContain("Shorten it or split it into parts");
    expect(getImproveButton(container).disabled).toBe(true);
    await act(async () => {
      getImproveButton(container).click();
    });
    expect(
      vi
        .mocked(browser.runtime.sendMessage)
        .mock.calls.filter(([msg]) => (msg as { type?: string }).type === "IMPROVE_REQUEST"),
    ).toHaveLength(0);
    await setOriginalPrompt(container, "😀".repeat(30000));
    expect(container.querySelector(".prompt-length-counter")?.textContent).toBe("30 000 / 30 000");
    expect(getImproveButton(container).disabled).toBe(false);
    await act(async () => {
      getImproveButton(container).click();
    });
    expect(vi.mocked(browser.runtime.sendMessage)).toHaveBeenCalledWith(
      expect.objectContaining({ type: "IMPROVE_REQUEST" }),
    );
  });

  it("uses the configured backend limit", async () => {
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg: unknown) =>
      (msg as { type?: string }).type === "GET_PROMPT_LIMIT"
        ? { max_chars: 12, fallback: false }
        : { ok: true },
    );
    await act(async () => {
      root.render(<App />);
    });
    await flushEffects();
    await setOriginalPrompt(container, "x".repeat(13));
    expect(container.querySelector(".prompt-length-counter")?.textContent).toBe("13 / 12");
    expect(getImproveButton(container).disabled).toBe(true);
  });

  it.each([
    new ApiError(422, "Input text exceeds maximum length of 10 characters."),
    new Error("API 422: Input text exceeds maximum length of 10 characters."),
  ])("explains backend length rejection and updates the limit: %s", async (error) => {
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg: unknown) => {
      if ((msg as { type?: string }).type === "IMPROVE_REQUEST") throw error;
      return { ok: true };
    });
    await act(async () => {
      root.render(<App />);
    });
    await flushEffects();
    await setOriginalPrompt(container, "x".repeat(11));
    await act(async () => {
      getImproveButton(container).click();
    });
    expect(container.textContent).toContain("Shorten it or split it into parts");
    expect(getImproveButton(container).disabled).toBe(true);
    await setOriginalPrompt(container, "x".repeat(10));
    expect(getImproveButton(container).disabled).toBe(false);
    expect(container.textContent).not.toContain("Shorten it or split it into parts");
  });

  it("refreshes the limit in an existing side panel after activation", async () => {
    let limit = 8000;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg: unknown) =>
      (msg as { type?: string }).type === "GET_PROMPT_LIMIT"
        ? { max_chars: limit, fallback: false }
        : { ok: true },
    );
    await act(async () => {
      root.render(<App viewMode="sidepanel" />);
    });
    await flushEffects();
    await setOriginalPrompt(container, "x".repeat(9000));
    expect(getImproveButton(container).disabled).toBe(true);
    limit = 30000;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(container.querySelector(".prompt-length-counter")?.textContent).toBe("9 000 / 30 000");
    expect(getImproveButton(container).disabled).toBe(false);
    limit = 8000;
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(getImproveButton(container).disabled).toBe(true);
  });

  it("blocks saving an oversized original after improving a short prompt", async () => {
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg: unknown) =>
      (msg as { type?: string }).type === "IMPROVE_REQUEST"
        ? {
            type: "IMPROVE_RESULT",
            payload: { request_id: "r", improved_text: "Better prompt" },
          }
        : { ok: true },
    );
    const saveSpy = vi.spyOn(apiClient, "savePrompt").mockResolvedValue({ prompt_id: "p" });
    await act(async () => {
      root.render(<App />);
    });
    await flushEffects();
    await setOriginalPrompt(container, "Short prompt");
    await act(async () => {
      getImproveButton(container).click();
    });
    await setOriginalPrompt(container, "x".repeat(30001));
    expect(findButton(container, "Save to Library").disabled).toBe(true);
    expect(findButton(container, "Copy").disabled).toBe(false);
    await act(async () => {
      findButton(container, "Save to Library").click();
    });
    expect(saveSpy).not.toHaveBeenCalled();
    await setOriginalPrompt(container, "x".repeat(30000));
    expect(findButton(container, "Save to Library").disabled).toBe(false);
    await act(async () => {
      findButton(container, "Save to Library").click();
    });
    expect(saveSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    { field: "original_text", counter: "11 / 10", disabled: true },
    { field: "improved_text", counter: "11 / 30 000", disabled: false },
  ])(
    "handles a save-length rejection for $field without confusing input and output limits",
    async ({ field, counter, disabled }) => {
      vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg: unknown) => {
        if ((msg as { type?: string }).type === "GET_PROMPT_LIMIT")
          return { max_chars: 30000, fallback: true };
        if ((msg as { type?: string }).type === "IMPROVE_REQUEST")
          return {
            type: "IMPROVE_RESULT",
            payload: { request_id: "r", improved_text: "Better prompt" },
          };
        return { ok: true };
      });
      const detail = `${field} exceeds maximum length of 10 characters.`;
      const saveSpy = vi
        .spyOn(apiClient, "savePrompt")
        .mockRejectedValueOnce(new ApiError(422, detail));
      await act(async () => {
        root.render(<App />);
      });
      await flushEffects();
      await setOriginalPrompt(container, "x".repeat(11));
      await act(async () => {
        getImproveButton(container).click();
      });
      await act(async () => {
        findButton(container, "Save to Library").click();
      });
      expect(container.querySelector(".prompt-length-counter")?.textContent).toBe(counter);
      expect(findButton(container, "Save to Library").disabled).toBe(disabled);
      expect(findButton(container, "Copy").disabled).toBe(false);
      expect(container.textContent).not.toContain("Saved!");
      if (field === "original_text") {
        expect(container.textContent).toContain("Shorten it or split it into parts");
        expect(getImproveButton(container).disabled).toBe(true);
        await act(async () => {
          window.dispatchEvent(new Event("focus"));
        });
        expect(container.querySelector(".prompt-length-counter")?.textContent).toBe("11 / 10");
        expect(findButton(container, "Save to Library").disabled).toBe(true);
        await act(async () => {
          findButton(container, "Save to Library").click();
        });
        expect(saveSpy).toHaveBeenCalledTimes(1);
        await setOriginalPrompt(container, "x".repeat(10));
        expect(findButton(container, "Save to Library").disabled).toBe(false);
        expect(container.textContent).not.toContain("Shorten it or split it into parts");
      } else {
        expect(container.textContent).toContain(detail);
        expect(container.textContent).not.toContain("Shorten it or split it into parts");
        expect(getImproveButton(container).disabled).toBe(false);
      }
    },
  );

  it("keeps an authoritative limit on fallback refresh but applies later successful configuration", async () => {
    let limitResponse = { max_chars: 10, fallback: false };
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg: unknown) =>
      (msg as { type?: string }).type === "GET_PROMPT_LIMIT" ? limitResponse : { ok: true },
    );
    await act(async () => {
      root.render(<App />);
    });
    await flushEffects();
    await setOriginalPrompt(container, "x".repeat(11));
    expect(getImproveButton(container).disabled).toBe(true);
    limitResponse = { max_chars: 30000, fallback: true };
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(container.querySelector(".prompt-length-counter")?.textContent).toBe("11 / 10");
    expect(getImproveButton(container).disabled).toBe(true);
    limitResponse = { max_chars: 30000, fallback: false };
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(container.querySelector(".prompt-length-counter")?.textContent).toBe("11 / 30 000");
    expect(getImproveButton(container).disabled).toBe(false);
  });

  it("uses a fallback limit when a new popup has no authoritative value", async () => {
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg: unknown) =>
      (msg as { type?: string }).type === "GET_PROMPT_LIMIT"
        ? { max_chars: 12, fallback: true }
        : { ok: true },
    );
    await act(async () => {
      root.render(<App />);
    });
    await flushEffects();
    await setOriginalPrompt(container, "x".repeat(13));
    expect(container.querySelector(".prompt-length-counter")?.textContent).toBe("13 / 12");
    expect(getImproveButton(container).disabled).toBe(true);
  });

  it("does not apply a successful config response that predates a 422", async () => {
    let resolveOld!: (value: unknown) => void;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg: unknown) => {
      if ((msg as { type?: string }).type === "GET_PROMPT_LIMIT")
        return new Promise((resolve) => {
          resolveOld = resolve;
        });
      if ((msg as { type?: string }).type === "IMPROVE_REQUEST")
        throw new ApiError(422, "Input text exceeds maximum length of 8000 characters.");
      return { ok: true };
    });
    await act(async () => {
      root.render(<App />);
    });
    await flushEffects();
    await setOriginalPrompt(container, "x".repeat(9000));
    await act(async () => {
      getImproveButton(container).click();
    });
    expect(container.querySelector(".prompt-length-counter")?.textContent).toBe("9 000 / 8 000");
    await act(async () => {
      resolveOld({ max_chars: 30000, fallback: false });
    });
    expect(container.querySelector(".prompt-length-counter")?.textContent).toBe("9 000 / 8 000");
    expect(getImproveButton(container).disabled).toBe(true);
  });

  it("revalidates a restored result before saving while the initial config is pending", async () => {
    vi.mocked(browser.storage.local.get).mockResolvedValue({
      installation_id: "i",
      audience_mode: "ai",
      library: [],
      popup_session_draft: {
        activeTab: "improve",
        original: "x".repeat(9000),
        improved: "Better prompt",
        changes: [],
        goal: "general",
        lastRequestId: "r",
        lastRequestContextKey: null,
        lastModel: null,
        lastLatencyMs: null,
        attemptN: 1,
        updatedAt: Date.now(),
      },
    });
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg: unknown) =>
      (msg as { type?: string }).type === "GET_PROMPT_LIMIT" ? new Promise(() => {}) : { ok: true },
    );
    let resolveConfig!: (value: unknown) => void;
    global.fetch = vi.fn().mockReturnValue(
      new Promise((resolve) => {
        resolveConfig = resolve;
      }),
    );
    await act(async () => {
      root.render(<App />);
    });
    await flushEffects();
    await act(async () => {
      findButton(container, "Save to Library").click();
    });
    const callsBefore = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    await act(async () => {
      resolveConfig({ ok: true, json: async () => ({ prompt_input_max_chars: 8000 }) });
    });
    expect(callsBefore).toEqual(["https://api.anytoolai.store/v1/config"]);
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("/v1/prompts"))).toBe(
      false,
    );
    expect(container.querySelector(".prompt-length-counter")?.textContent).toBe("9 000 / 8 000");
    expect(findButton(container, "Save to Library").disabled).toBe(true);
  });

  it("handles a local quota failure without sending or duplicating a remote save", async () => {
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg: unknown) =>
      (msg as { type?: string }).type === "IMPROVE_REQUEST"
        ? { type: "IMPROVE_RESULT", payload: { request_id: "r", improved_text: "Better prompt" } }
        : { ok: true },
    );
    const remote = vi.spyOn(apiClient, "savePrompt").mockResolvedValue({ prompt_id: "p" });
    vi.mocked(browser.storage.local.set).mockImplementation(async (data) => {
      if ("library" in data || "pending_library_saves" in data) throw new Error("QUOTA_BYTES");
    });
    await act(async () => {
      root.render(<App />);
    });
    await flushEffects();
    await setOriginalPrompt(container, "short");
    await act(async () => {
      getImproveButton(container).click();
    });
    await act(async () => {
      findButton(container, "Save to Library").click();
    });
    expect(container.textContent).toContain("Could not save the prompt on this device");
    expect(container.textContent).not.toContain("Saved!");
    await act(async () => {
      findButton(container, "Save to Library").click();
    });
    expect(remote).not.toHaveBeenCalled();
  });

  it("allows improve requests after a limits lookup failure", async () => {
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg: unknown) => {
      const typed = msg as { type?: string };
      if (typed.type === "GET_LIMITS") throw new Error("limits lookup failed");
      if (typed.type === "IMPROVE_REQUEST") {
        return {
          type: "IMPROVE_RESULT",
          payload: {
            request_id: "req-1",
            improved_text: "Improved prompt",
            changes: [
              "Clarified the user goal and output format.",
              "Added constraints to reduce ambiguity.",
              "Specified concrete success criteria for the answer.",
            ],
          },
        };
      }
      return { ok: true };
    });

    await act(async () => {
      root.render(<App />);
    });
    await flushEffects();

    await setOriginalPrompt(container, "Original prompt");
    expect(getImproveButton(container).disabled).toBe(false);

    await act(async () => {
      getImproveButton(container).click();
      await Promise.resolve();
    });
    await flushEffects();

    expect(vi.mocked(browser.runtime.sendMessage)).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "IMPROVE_REQUEST",
      }),
    );

    const improvedField = container.querySelector(".improved-textarea");
    expect(improvedField).toBeInstanceOf(HTMLTextAreaElement);
    expect((improvedField as HTMLTextAreaElement).value).toBe("Improved prompt");
    expect(container.textContent).toContain("Why it changed");
    expect(container.textContent).toContain("Clarified the user goal and output format.");
    expect(container.textContent).toContain("Limits unavailable");
    expect(container.textContent).not.toContain("You've used all free improvements today.");

    const details = container.querySelector(".improvements-details");
    expect(details).toBeInstanceOf(HTMLDetailsElement);
    expect((details as HTMLDetailsElement).open).toBe(false);

    await act(async () => {
      const el = details as HTMLDetailsElement;
      el.open = true;
      el.dispatchEvent(new Event("toggle"));
    });
    await flushEffects();

    await setOriginalPrompt(container, "Original prompt edited");
    const detailsRequeried = container.querySelector(".improvements-details");
    expect(detailsRequeried).toBeInstanceOf(HTMLDetailsElement);
    expect((detailsRequeried as HTMLDetailsElement).open).toBe(true);
  });

  it("opens the email offer from the exhausted banner without external navigation", async () => {
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg: unknown) =>
      (msg as { type?: string }).type === "GET_LIMITS"
        ? {
            per_minute_remaining: 5,
            per_minute_total: 5,
            per_day_remaining: 0,
            per_day_total: 50,
          }
        : { ok: true },
    );
    await act(async () => root.render(<App />));
    await act(async () => findButton(container, "Get 50 more improvements?").click());
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain(
      "Get 50 more improvements?",
    );
    expect(browser.tabs.create).not.toHaveBeenCalled();
  });

  it("describes a monthly package in the quota tooltip", async () => {
    await act(async () => root.render(<App />));
    await act(async () =>
      (container.querySelector(".rate-limit-badge") as HTMLButtonElement).focus(),
    );
    expect(container.querySelector(".rate-limit-tooltip")?.textContent).toContain(
      "improvements left this month",
    );
    expect(container.querySelector(".rate-limit-tooltip")?.textContent).toContain(
      "Monthly package",
    );
    expect(browser.tabs.create).not.toHaveBeenCalled();
  });

  it.each([4, 5])("routes a %i-star rating to the Chrome Web Store review page", async (star) => {
    await act(async () => {
      root.render(<App />);
    });
    await flushEffects();

    const highRatingStar = container.querySelector(`[aria-label="Rate ${star} stars"]`);
    expect(highRatingStar).toBeInstanceOf(HTMLElement);

    await act(async () => {
      (highRatingStar as HTMLElement).click();
      await Promise.resolve();
    });

    expect(browser.tabs.create).toHaveBeenCalledWith({
      url: "https://chromewebstore.google.com/detail/prompt-optimizer-%E2%80%93-improv/fbageijibmjblopdbgpdcpkojhnjjbpe/reviews",
    });
  });

  it.each([1, 2, 3])("routes a %i-star rating to the product feedback form", async (star) => {
    await act(async () => {
      root.render(<App />);
    });
    await flushEffects();

    const lowRatingStar = container.querySelector(
      `[aria-label="Rate ${star} star${star > 1 ? "s" : ""}"]`,
    );
    expect(lowRatingStar).toBeInstanceOf(HTMLElement);

    await act(async () => {
      (lowRatingStar as HTMLElement).click();
      await Promise.resolve();
    });

    expect(browser.tabs.create).toHaveBeenCalledWith({
      url: expect.stringContaining("https://docs.google.com/forms/d/e/"),
    });
  });

  it("does not show a saved state when the save request fails", async () => {
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg: unknown) => {
      const typed = msg as { type?: string };
      if (typed.type === "GET_LIMITS") {
        return {
          type: "LIMITS_RESULT",
          payload: {
            rate_limit: {
              per_minute_remaining: 4,
              per_day_remaining: 10,
              per_minute_total: 5,
              per_day_total: 10,
            },
          },
        };
      }
      if (typed.type === "IMPROVE_REQUEST") {
        return {
          type: "IMPROVE_RESULT",
          payload: {
            request_id: "req-2",
            improved_text: "Improved prompt",
          },
        };
      }
      return { ok: true };
    });

    const savePromptSpy = vi
      .spyOn(apiClient, "savePrompt")
      .mockRejectedValue(new ApiError(429, "rate limit exceeded"));

    await act(async () => {
      root.render(<App />);
    });
    await flushEffects();

    await setOriginalPrompt(container, "Original prompt");
    expect(getImproveButton(container).disabled).toBe(false);

    await act(async () => {
      getImproveButton(container).click();
      await Promise.resolve();
    });
    await flushEffects();
    expect(findButton(container, "Save to Library").disabled).toBe(false);

    await act(async () => {
      findButton(container, "Save to Library").click();
      await Promise.resolve();
    });
    await flushEffects();

    expect(savePromptSpy).toHaveBeenCalledTimes(1);
    expect(findButton(container, "Save").textContent).toContain("Save to Library");
    expect(container.textContent).not.toContain("Saved!");
    expect(container.textContent).toContain("Too many requests. Please try again shortly.");
    const libraryWrites = vi
      .mocked(browser.storage.local.set)
      .mock.calls.filter(([data]) => "library" in data);
    expect(libraryWrites).toHaveLength(0);
    expect(browser.storage.local.set).toHaveBeenCalledWith({ pending_library_saves: [] });
  });

  it("sends selected mode and goal in improve requests", async () => {
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg: unknown) => {
      const typed = msg as { type?: string; payload?: Record<string, unknown> };
      if (typed.type === "GET_LIMITS") {
        return {
          type: "LIMITS_RESULT",
          payload: {
            rate_limit: {
              per_minute_remaining: 4,
              per_day_remaining: 10,
              per_minute_total: 5,
              per_day_total: 10,
            },
          },
        };
      }
      if (typed.type === "IMPROVE_REQUEST") {
        return {
          type: "IMPROVE_RESULT",
          payload: {
            request_id: "req-3",
            improved_text: "Improved for SEO",
          },
        };
      }
      return { ok: true };
    });

    await act(async () => {
      root.render(<App />);
    });
    await flushEffects();

    await setOriginalPrompt(container, "Original prompt");
    await selectMode(container, "content");
    await flushEffects();
    await act(async () => {
      selectGoal(container, "seo_article");
    });

    await act(async () => {
      getImproveButton(container).click();
      await Promise.resolve();
    });
    await flushEffects();

    expect(vi.mocked(browser.runtime.sendMessage)).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "IMPROVE_REQUEST",
        payload: expect.objectContaining({
          text: "Original prompt",
          audience_mode: "content",
          goal: "seo_article",
        }),
      }),
    );
  });

  it("inserts improved text into the active tab", async () => {
    vi.mocked(browser.tabs.sendMessage).mockResolvedValue({ success: true });
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg: unknown) => {
      const typed = msg as { type?: string };
      if (typed.type === "GET_LIMITS") {
        return {
          type: "LIMITS_RESULT",
          payload: {
            rate_limit: {
              per_minute_remaining: 4,
              per_day_remaining: 10,
              per_minute_total: 5,
              per_day_total: 10,
            },
          },
        };
      }
      if (typed.type === "IMPROVE_REQUEST") {
        return {
          type: "IMPROVE_RESULT",
          payload: {
            request_id: "req-4",
            improved_text: "Improved prompt",
          },
        };
      }
      return { ok: true };
    });
    vi.mocked(browser.tabs.query)
      .mockResolvedValueOnce([{ id: 777, url: "https://chatgpt.com/" }] as never)
      .mockResolvedValueOnce([{ id: 123 }] as never);

    await act(async () => {
      root.render(<App />);
    });
    await flushEffects();

    await setOriginalPrompt(container, "Original prompt");
    await act(async () => {
      getImproveButton(container).click();
      await Promise.resolve();
    });
    await flushEffects();

    await act(async () => {
      findButton(container, "Insert").click();
      await Promise.resolve();
    });
    await flushEffects();

    expect(vi.mocked(browser.tabs.query)).toHaveBeenLastCalledWith({
      active: true,
      currentWindow: true,
    });
    expect(vi.mocked(browser.tabs.sendMessage)).toHaveBeenCalledWith(123, {
      type: "PASTE_TEXT",
      payload: { text: "Improved prompt", account_epoch: "" },
    });
    expect(container.textContent).toContain("Inserted!");
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "TRACK_EVENT",
        payload: expect.objectContaining({ name: "result_copied" }),
      }),
    );
  });

  it("auto-detects AI goal from active tab hostname", async () => {
    vi.mocked(browser.tabs.query).mockResolvedValue([
      { id: 77, url: "https://claude.ai/new" },
    ] as never);
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg: unknown) => {
      const typed = msg as { type?: string };
      if (typed.type === "GET_LIMITS") {
        return {
          type: "LIMITS_RESULT",
          payload: {
            rate_limit: {
              per_minute_remaining: 4,
              per_day_remaining: 10,
              per_minute_total: 5,
              per_day_total: 10,
            },
          },
        };
      }
      if (typed.type === "IMPROVE_REQUEST") {
        return {
          type: "IMPROVE_RESULT",
          payload: {
            request_id: "req-5",
            improved_text: "Improved for Claude",
          },
        };
      }
      return { ok: true };
    });

    await act(async () => {
      root.render(<App />);
    });
    await flushEffects();

    await setOriginalPrompt(container, "Original prompt");
    await act(async () => {
      getImproveButton(container).click();
      await Promise.resolve();
    });
    await flushEffects();

    expect(vi.mocked(browser.runtime.sendMessage)).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "IMPROVE_REQUEST",
        payload: expect.objectContaining({
          text: "Original prompt",
          audience_mode: "ai",
          goal: "claude",
        }),
      }),
    );
  });

  it("refreshes active tab context while rendered as a side panel", async () => {
    vi.mocked(browser.tabs.query)
      .mockResolvedValueOnce([{ id: 77, url: "https://chatgpt.com/" }] as never)
      .mockResolvedValueOnce([{ id: 88, url: "https://claude.ai/new" }] as never);
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (msg: unknown) => {
      const typed = msg as { type?: string };
      if (typed.type === "GET_LIMITS") {
        return {
          type: "LIMITS_RESULT",
          payload: {
            rate_limit: {
              per_minute_remaining: 4,
              per_day_remaining: 10,
              per_minute_total: 5,
              per_day_total: 10,
            },
          },
        };
      }
      if (typed.type === "IMPROVE_REQUEST") {
        return {
          type: "IMPROVE_RESULT",
          payload: {
            request_id: "req-6",
            improved_text: "Improved for current tab",
          },
        };
      }
      return { ok: true };
    });

    await act(async () => {
      root.render(<App viewMode="sidepanel" />);
    });
    await flushEffects();

    const activationListener = vi.mocked(browser.tabs.onActivated.addListener).mock.calls[0]?.[0];
    expect(activationListener).toBeTypeOf("function");

    await act(async () => {
      activationListener!({ tabId: 88, windowId: 1 });
      await Promise.resolve();
    });
    await flushEffects();

    await setOriginalPrompt(container, "Original prompt");
    await act(async () => {
      getImproveButton(container).click();
      await Promise.resolve();
    });
    await flushEffects();

    expect(vi.mocked(browser.runtime.sendMessage)).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "IMPROVE_REQUEST",
        payload: expect.objectContaining({
          text: "Original prompt",
          audience_mode: "ai",
          goal: "claude",
          site: "claude.ai",
        }),
      }),
    );
  });

  it("shows onboarding and persists selected mode when missing", async () => {
    vi.mocked(browser.storage.local.get).mockResolvedValue({
      installation_id: "install-1",
      library: [],
    });
    vi.mocked(browser.runtime.sendMessage).mockResolvedValue({
      type: "LIMITS_RESULT",
      payload: {
        rate_limit: {
          per_minute_remaining: 4,
          per_day_remaining: 10,
          per_minute_total: 5,
          per_day_total: 10,
        },
      },
    });

    await act(async () => {
      root.render(<App />);
    });
    await flushEffects();

    expect(container.textContent).toContain("Choose mode to continue");
    await selectMode(container, "ai");
    await flushEffects();

    expect(browser.storage.local.set).toHaveBeenCalledWith({ audience_mode: "ai" });
    expect(container.textContent).toContain("AI Mode");
  });

  it("does not restore an expired popup session draft", async () => {
    vi.mocked(browser.storage.local.get).mockResolvedValue({
      installation_id: "install-1",
      library: [],
      audience_mode: "ai",
      popup_session_draft: {
        activeTab: "improve",
        original: "Old original",
        improved: "Old improved",
        changes: [],
        goal: "general",
        lastRequestId: null,
        lastRequestContextKey: null,
        lastModel: null,
        lastLatencyMs: null,
        attemptN: 1,
        updatedAt: new Date("2026-06-16T12:00:00.000Z").getTime() - LIMITS.POPUP_SESSION_TTL_MS - 1,
      },
    });

    await act(async () => {
      root.render(<App />);
    });
    await flushEffects();

    const originalField = container.querySelector("textarea");
    expect(originalField).toBeInstanceOf(HTMLTextAreaElement);
    expect((originalField as HTMLTextAreaElement).value).toBe("");
    expect(container.textContent).not.toContain("Old improved");
    expect(vi.mocked(browser.storage.local.remove)).toHaveBeenCalledWith("popup_session_draft");
  });
});

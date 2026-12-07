import { afterEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { allowsPaidWork, sendViewMessage } from "@shared/paid-context";

afterEach(() => vi.restoreAllMocks());

it.each([false, true])(
  "uses the hosted toolbar window when Chrome supplies no tab/document ID (private=%s)",
  async (incognito) => {
    const priorGet = browser.windows.get;
    Object.assign(browser.windows, { get: vi.fn().mockResolvedValue({ id: 21, incognito }) });
    try {
      expect(await allowsPaidWork({ url: browser.runtime.getURL("popup.html") }, 21)).toBe(
        !incognito,
      );
      expect(browser.windows.get).toHaveBeenCalledWith(21);
      // A private content tab cannot spoof a public popup's hosting window.
      expect(await allowsPaidWork({ tab: { id: 1, incognito: true } } as never, 21)).toBe(false);
    } finally {
      browser.windows.get = priorGet;
    }
  },
);

it("relays getCurrent from the view and never guesses the background's focused window", async () => {
  const priorCurrent = browser.windows.getCurrent;
  Object.assign(browser.windows, {
    getCurrent: vi.fn().mockResolvedValue({ id: 21, incognito: false }),
  });
  vi.mocked(browser.runtime.sendMessage).mockResolvedValue({ ok: true });
  try {
    await sendViewMessage({ type: "GET_LIMITS" });
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
      type: "GET_LIMITS",
      source_window_id: 21,
    });
  } finally {
    browser.windows.getCurrent = priorCurrent;
  }
});

it.each([false, true])(
  "checks cancellation after hosting-window lookup (lookup failure=%s)",
  async (fails) => {
    const priorCurrent = browser.windows.getCurrent;
    let release!: (value: never) => void;
    const lookup = new Promise((resolve, reject) => {
      release = fails ? reject : resolve;
    });
    Object.assign(browser.windows, { getCurrent: vi.fn().mockReturnValue(lookup) });
    vi.mocked(browser.runtime.sendMessage).mockClear();
    let active = true;
    const pending = sendViewMessage({ type: "IMPROVE_REQUEST" }, () => active);
    active = false;
    release((fails ? new Error("unavailable") : { id: 21, incognito: false }) as never);
    try {
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
    } finally {
      browser.windows.getCurrent = priorCurrent;
    }
  },
);

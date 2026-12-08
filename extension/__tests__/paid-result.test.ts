import { afterEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { acknowledgePaidHistory, acknowledgePaidResult } from "@shared/paid-result";

afterEach(() => vi.restoreAllMocks());
it.each([{ ok: true }, { ok: false }, undefined])(
  "confirms receipt delivery only on successful ACK: %j",
  async (response) => {
    vi.mocked(browser.runtime.sendMessage).mockResolvedValue(response);
    expect(
      await acknowledgePaidResult({ paid_receipt: { operation_id: "op" } } as never, "epoch"),
    ).toBe(response?.ok === true);
    expect(await acknowledgePaidHistory({ operation_id: "op" } as never, "epoch")).toBe(
      response?.ok === true,
    );
  },
);
it("retains failed transport acknowledgements", async () => {
  vi.mocked(browser.runtime.sendMessage).mockRejectedValue(new Error("lost ACK"));
  expect(
    await acknowledgePaidResult({ paid_receipt: { operation_id: "op" } } as never, "epoch"),
  ).toBe(false);
  expect(await acknowledgePaidHistory({ operation_id: "op" } as never, "epoch")).toBe(false);
});

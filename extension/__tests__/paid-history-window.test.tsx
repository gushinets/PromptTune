import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { PaidHistory } from "../entrypoints/popup/components/PaidHistory";

it("relays the actual toolbar hosting window with history and reopen messages", async () => {
  vi.mocked(browser.windows.getCurrent).mockResolvedValue({ id: 21, incognito: false } as never);
  const saved = {
    operation_id: "saved",
    status: "succeeded",
    original_text: "saved prompt",
    result: { request_id: "saved", improved_text: "paid answer" },
  };
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
    const msg = message as { type: string };
    return {
      account_epoch: "epoch-a",
      ...(msg.type === "PAID_HISTORY" ? { operations: [saved] } : { operation: saved }),
    };
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<PaidHistory epoch="epoch-a" onOpen={vi.fn()} />));
    await act(async () => host.querySelector("button")!.click());
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
      type: "PAID_HISTORY",
      account_epoch: "epoch-a",
      source_window_id: 21,
    });
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "saved prompt")!
        .click(),
    );
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
      type: "PAID_REOPEN",
      account_epoch: "epoch-a",
      operation_id: "saved",
      source_window_id: 21,
    });
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
  }
});

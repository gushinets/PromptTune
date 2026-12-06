import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { PaidHistory } from "../entrypoints/popup/components/PaidHistory";

it("reopens a historical result through owner-checked background messages", async () => {
  const saved = {
    operation_id: "old-op",
    idempotency_key: "old-key",
    allowance_id: "old-package",
    status: "succeeded",
    original_text: "old prompt",
    audience_mode: "ai",
    goal: "general",
    created_at: "2026-12-01T10:00:00Z",
    expires_at: "2026-12-01T10:15:00Z",
    result: { request_id: "old-op", improved_text: "paid answer" },
  };
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
    const msg = message as { type: string; account_epoch: string; operation_id?: string };
    expect(msg.account_epoch).toBe("owner-epoch");
    if (msg.type === "PAID_HISTORY") return { operations: [saved], account_epoch: "owner-epoch" };
    expect(msg.operation_id).toBe("old-op");
    return { operation: saved, account_epoch: "owner-epoch" };
  });
  const onOpen = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<PaidHistory epoch="owner-epoch" onOpen={onOpen} />));
    await act(async () => host.querySelector("button")!.click());
    expect(host.textContent).toContain("old prompt");
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find((button) => button.textContent?.includes("old prompt"))!
        .click(),
    );
    expect(onOpen).toHaveBeenCalledWith(saved);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("discards a history response that belongs to a different account epoch", async () => {
  vi.mocked(browser.runtime.sendMessage).mockResolvedValue({
    operations: [
      {
        operation_id: "foreign-op",
        idempotency_key: "foreign-key",
        allowance_id: "foreign-package",
        status: "succeeded",
        original_text: "foreign private prompt",
        audience_mode: "ai",
        goal: "general",
        created_at: "2026-12-01T10:00:00Z",
        expires_at: "2026-12-01T10:15:00Z",
        result: { request_id: "foreign-op", improved_text: "foreign result" },
      },
    ],
    account_epoch: "foreign",
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<PaidHistory epoch="owner-epoch" onOpen={vi.fn()} />));
    await act(async () => host.querySelector("button")!.click());
    expect(host.textContent).not.toContain("foreign private prompt");
  } finally {
    await act(async () => root.unmount());
  }
});

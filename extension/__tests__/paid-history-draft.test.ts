import { expect, it } from "vitest";
import {
  compactPopupPaidHistoryDelivery,
  getPopupPaidHistoryReceipt,
  isPopupSessionDraft,
  type PopupSessionDraft,
} from "@shared/storage";

function historyDraft(): PopupSessionDraft {
  const original = "😀".repeat(100_000);
  return {
    accountEpoch: "owner-epoch",
    activeTab: "improve",
    audienceMode: "ai",
    goal: "general",
    original,
    improved: "completed result",
    changes: [],
    lastRequestId: "operation",
    lastRequestContextKey: `ai|general|${original}`,
    lastModel: null,
    lastLatencyMs: null,
    attemptN: 1,
    paidHistoryDelivery: {
      requestId: "operation",
      text: "completed result",
      receipt: {
        operation_id: "operation",
        idempotency_key: "key",
        original_text: original,
        audience_mode: "ai",
        goal: "general",
        status: "succeeded",
      },
    },
  };
}
it("compacts a maximum-size emoji history draft below the shared draft budget and reconstructs its ACK", async () => {
  const draft = historyDraft();
  const expected = draft.paidHistoryDelivery!.receipt;
  draft.paidHistoryDelivery = await compactPopupPaidHistoryDelivery(draft);
  expect(new TextEncoder().encode(JSON.stringify(draft)).byteLength).toBeLessThan(1024 * 1024);
  expect(JSON.stringify(draft.paidHistoryDelivery)).not.toContain("😀");
  expect(isPopupSessionDraft(draft)).toBe(true);
  expect(await getPopupPaidHistoryReceipt(JSON.parse(JSON.stringify(draft)))).toEqual(expected);
});
it.each(["original", "improved", "accountEpoch", "lastRequestId", "goal", "audienceMode", "key"])(
  "rejects changed compact history identity: %s",
  async (field) => {
    const draft = historyDraft();
    draft.paidHistoryDelivery = await compactPopupPaidHistoryDelivery(draft);
    const changed = JSON.parse(JSON.stringify(draft));
    if (field === "key") changed.paidHistoryDelivery.receipt.idempotency_key = "other";
    else changed[field] = "other";
    expect(await getPopupPaidHistoryReceipt(changed)).toBeNull();
  },
);
it("still validates legacy full history receipts before compacting", async () => {
  const draft = historyDraft();
  expect(await getPopupPaidHistoryReceipt(draft)).toEqual(draft.paidHistoryDelivery!.receipt);
  draft.original = "changed";
  expect(await getPopupPaidHistoryReceipt(draft)).toBeNull();
});

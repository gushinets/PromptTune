import browser from "webextension-polyfill";
import type { ImproveResponse } from "./types";

/** Called by the receiving UI only after accepting the paid result. */
export async function acknowledgePaidResult(result: ImproveResponse, epoch: string): Promise<void> {
  if (!result.paid_receipt) return;
  try {
    await browser.runtime.sendMessage({
      type: "ACK_PAID_RESULT",
      account_epoch: epoch,
      receipt: result.paid_receipt,
    });
  } catch {
    /* Lost acknowledgement keeps the receipt recoverable. */
  }
}

import browser from "webextension-polyfill";
import type { ImproveResponse, PaidHistoryReceipt } from "./types";

/** Called by the receiving UI only after accepting the paid result. */
export async function acknowledgePaidResult(
  result: ImproveResponse,
  epoch: string,
): Promise<boolean> {
  if (!result.paid_receipt) return false;
  try {
    const response = await browser.runtime.sendMessage({
      type: "ACK_PAID_RESULT",
      account_epoch: epoch,
      receipt: result.paid_receipt,
    });
    return !!response && typeof response === "object" && "ok" in response && response.ok === true;
  } catch {
    /* Lost acknowledgement keeps the receipt recoverable. */
    return false;
  }
}

export async function acknowledgePaidHistory(
  receipt: PaidHistoryReceipt,
  epoch: string,
): Promise<boolean> {
  try {
    const response = await browser.runtime.sendMessage({
      type: "ACK_PAID_HISTORY",
      account_epoch: epoch,
      receipt,
    });
    return !!response && typeof response === "object" && "ok" in response && response.ok === true;
  } catch {
    /* The original journal remains recoverable if this ACK is lost. */
    return false;
  }
}

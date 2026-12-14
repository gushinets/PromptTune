import { withContentAccountInsertion } from "@shared/account-insertion";
import { AUTH_EPOCH_KEY, AUTH_TRANSITION_KEY } from "@shared/portal-session";
import browser from "webextension-polyfill";
import { getAdapter } from "@adapters/registry";
import { trackEvent } from "@shared/analytics";
import { extractImproveResponse, isPeriodQuotaExhausted } from "@shared/response-utils";
import {
  ApiError,
  getPaidRecoveryKey,
  getRequestQuotaSource,
  PortalSessionReplacedError,
  requiresAccountRecheck,
  requiresPackageRecheck,
  requiresPaidContext,
} from "@shared/api-error";
import {
  getPaidAccessMessage,
  getPaidHotkeyMessage,
  getPaidRecoveryMessage,
  getSessionReplacedMessage,
} from "@shared/paid-access-message";
import { acknowledgePaidResult } from "@shared/paid-result";
import { getResultQuotaSource } from "@shared/result-quota-source";
import { throwIfBackgroundFailed, backgroundAccountEpoch } from "@shared/background-error";
import { sha256 } from "@shared/sha256";
import type { Message } from "@shared/messages";
import type { ImproveGoal } from "@shared/types";

function detectAiGoalFromHostname(hostname: string): ImproveGoal {
  const host = hostname.toLowerCase();
  if (host === "chatgpt.com" || host.endsWith(".chatgpt.com")) return "chatgpt";
  if (host === "claude.ai" || host.endsWith(".claude.ai")) return "claude";
  if (host === "perplexity.ai" || host.endsWith(".perplexity.ai")) return "perplexity";
  return "general";
}

function sameFieldText(actual: string, expected: string): boolean {
  const normalize = (text: string) => text.replace(/\r\n?/g, "\n");
  return normalize(actual) === normalize(expected);
}

async function assertContentAccountEpoch(epoch: string): Promise<void> {
  // Private session journals are visible only to trusted extension contexts.
  const response = (await browser.runtime.sendMessage({
    type: "ASSERT_ACCOUNT_EPOCH",
    account_epoch: epoch,
  })) as { ok?: boolean } | undefined;
  if (response?.ok !== true) throw new Error("Account state unavailable");
  // Recheck public custody after the message hop, immediately before insertion.
  if ((await readCommittedAccountEpoch()) !== epoch) throw new Error("Account changed");
}

async function readCommittedAccountEpoch(): Promise<string | undefined> {
  const data = await browser.storage.local.get([AUTH_EPOCH_KEY, AUTH_TRANSITION_KEY]);
  if (data[AUTH_TRANSITION_KEY]) return;
  const epoch = data[AUTH_EPOCH_KEY] ?? "";
  if (typeof epoch === "string") return epoch;
}

function canInsertIntoField(field: HTMLElement | null): field is HTMLElement {
  if (!field?.isConnected) return false;
  if (field instanceof HTMLTextAreaElement) {
    return !field.disabled && !field.readOnly;
  }
  if (field instanceof HTMLInputElement) {
    return ["text", "search"].includes(field.type) && !field.disabled && !field.readOnly;
  }
  return (
    field.isContentEditable ||
    field.getAttribute("contenteditable") === "true" ||
    field.getAttribute("contenteditable") === "plaintext-only"
  );
}

export default defineContentScript({
  matches: [
    "https://chatgpt.com/*",
    "https://claude.ai/*",
    "https://www.perplexity.ai/*",
    "https://groq.com/*",
    "https://chat.deepseek.com/*",
  ],
  main() {
    let lastFocusedField: HTMLElement | null = null;

    // Track the last focused editable field
    document.addEventListener("focusin", (e) => {
      const target = e.target as HTMLElement;
      if (
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLInputElement ||
        target.getAttribute("contenteditable") === "true"
      ) {
        lastFocusedField = target;
      }
    });

    const adapter = getAdapter(location.hostname);
    let recovery: { epoch: string; entries: Map<string, { key?: string }> } | undefined;
    let accountStorageRevision = 0;
    const activeInputs = new Set<string>();

    browser.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !(AUTH_EPOCH_KEY in changes || AUTH_TRANSITION_KEY in changes))
        return;
      const revision = ++accountStorageRevision;
      const current = recovery;
      if (!current) return;
      void readCommittedAccountEpoch()
        .then((epoch) => {
          if (
            revision !== accountStorageRevision ||
            current !== recovery ||
            epoch === undefined ||
            epoch === current.epoch
          )
            return;
          current.entries.clear();
          recovery = undefined;
        })
        .catch(() => undefined);
    });

    // Listen for messages from background
    browser.runtime.onMessage.addListener(async (raw: unknown) => {
      const msg = raw as Message;

      switch (msg.type) {
        case "PASTE_TEXT": {
          const field = adapter.findEditableField() ?? lastFocusedField;
          if (!canInsertIntoField(field)) return { success: false };
          const capturedText = adapter.getText(field);
          try {
            await assertContentAccountEpoch(msg.payload.account_epoch ?? "");
            const inserted = await withContentAccountInsertion(
              msg.payload.account_epoch ?? "",
              (assertLive) => {
                if (!canInsertIntoField(field) || adapter.getText(field) !== capturedText)
                  return false;
                assertLive();
                adapter.setText(field, msg.payload.text);
                return true;
              },
            );
            if (!inserted) return { success: false };
            // Allow controlled editors to reconcile before acknowledging the visible value.
            await new Promise((resolve) => setTimeout(resolve, 0));
            return {
              success: canInsertIntoField(field) && adapter.getText(field) === msg.payload.text,
            };
          } catch {
            return { success: false };
          }
        }

        case "IMPROVE_ACTIVE_FIELD": {
          const field = adapter.findEditableField() ?? lastFocusedField;
          if (!field) {
            // Simple UX: inform the user they need to focus a field first
            // without breaking the page UX.
            try {
              alert("Focus an input field first, then use the improve command.");
            } catch {
              // In case alerts are blocked, fail silently.
            }
            return;
          }
          if (!canInsertIntoField(field) || typeof msg.account_epoch !== "string") return;
          // The command binds custody before dispatch; never obtain a new owner
          // for composer text already captured when this listener runs.
          const submittedEpoch = msg.account_epoch;
          const text = adapter.getText(field);
          if (!text.trim()) return;
          const goal = detectAiGoalFromHostname(location.hostname);
          const activeInput = JSON.stringify([submittedEpoch, text.trim(), goal]);
          // Hold the duplicate guard through key derivation and delivery acknowledgment.
          if (activeInputs.has(activeInput)) return;
          activeInputs.add(activeInput);
          try {
            const input = await sha256(activeInput);
            const pendingRecoveryKey =
              recovery?.epoch === submittedEpoch ? recovery.entries.get(input)?.key : undefined;
            const account = (await browser.runtime.sendMessage({
              type: "GET_ACCOUNT_EPOCH",
              account_epoch: submittedEpoch,
              ...(pendingRecoveryKey ? { paid_recovery_key: pendingRecoveryKey } : {}),
            })) as { account_epoch?: string; paid_recovery_delivered?: true } | undefined;
            throwIfBackgroundFailed(account);
            if (account?.account_epoch !== submittedEpoch)
              throw new Error("Account state unavailable");
            const revision = accountStorageRevision;
            const committedEpoch = await readCommittedAccountEpoch();
            if (
              committedEpoch !== submittedEpoch ||
              revision !== accountStorageRevision ||
              !canInsertIntoField(field)
            )
              return;

            if (recovery?.epoch !== submittedEpoch) {
              recovery?.entries.clear();
              recovery = { epoch: submittedEpoch, entries: new Map() };
            }
            const submittedRecovery = recovery;
            const paidRecovery = submittedRecovery.entries;
            if (pendingRecoveryKey && account.paid_recovery_delivered === true)
              paidRecovery.delete(input);
            const paidRetry = paidRecovery.get(input);
            const recoveryKey = paidRetry?.key;
            let response: unknown;
            try {
              response = await browser.runtime.sendMessage({
                type: "IMPROVE_REQUEST",
                payload: {
                  text,
                  account_epoch: submittedEpoch,
                  audience_mode: "ai",
                  goal,
                  ...(recoveryKey ? { paid_recovery_key: recoveryKey } : {}),
                  ...(paidRetry && !recoveryKey ? { paid_context_required: true } : {}),
                  site: location.hostname,
                  page_url: location.href,
                  analytics_context: { source: "content" },
                },
              });
              throwIfBackgroundFailed(response);
            } catch (error) {
              const retryKey = recoveryKey ?? getPaidRecoveryKey(error);
              const code = error instanceof ApiError ? error.code : undefined;
              const rejectedSession = requiresAccountRecheck(error);
              const unavailable = !(error instanceof ApiError) || error.status >= 500;
              const missing = code === "paid_recovery_missing";
              const unavailableWindow = code === "paid_recovery_window_unavailable";
              const terminal = code === "paid_operation_terminal";
              if (recovery === submittedRecovery) {
                if (terminal || code === "paid_admission_refused") {
                  paidRecovery.delete(input);
                } else if (retryKey || paidRetry || requiresPaidContext(error)) {
                  paidRecovery.set(input, { key: retryKey });
                }
              }
              const recoveryMessage = terminal
                ? "terminal"
                : missing
                  ? "missing"
                  : unavailableWindow
                    ? "window"
                    : undefined;
              let message: string | undefined;
              if (error instanceof PortalSessionReplacedError)
                message = getSessionReplacedMessage();
              else if (recoveryMessage) message = getPaidRecoveryMessage(recoveryMessage);
              else if (rejectedSession) message = getPaidHotkeyMessage("sessionRejected");
              else if (unavailable && getRequestQuotaSource(error) === "installation")
                message = getPaidHotkeyMessage(
                  error instanceof ApiError ||
                    (error instanceof Error && error.name === "SyntaxError")
                    ? "serviceUnavailable"
                    : "networkFailure",
                );
              else if (unavailable && (requiresPackageRecheck(error) || requiresPaidContext(error)))
                message = getPaidHotkeyMessage("packageUnavailable");
              else if (
                error instanceof ApiError &&
                error.status === 403 &&
                code === "paid_admission_refused"
              )
                message = getPaidAccessMessage();
              if (message) {
                try {
                  await assertContentAccountEpoch(submittedEpoch);
                } catch {
                  return;
                }
                if (canInsertIntoField(field) && sameFieldText(adapter.getText(field), text))
                  alert(message);
                return;
              }
              const detail = String(error).toLowerCase();
              const paidRefusal =
                (error instanceof ApiError && error.quota_source === "paid") ||
                detail.includes("purchased improvement quota exhausted or reserved");
              if (
                (error instanceof ApiError
                  ? error.status === 429
                  : /\bAPI 429\b/i.test(String(error))) &&
                (paidRefusal ||
                  detail.includes("monthly improvement quota exhausted") ||
                  detail.includes("temporarily reserved by pending requests"))
              ) {
                await browser.runtime.sendMessage({
                  type: "SHOW_QUOTA",
                  payload: {
                    original: text,
                    ...(paidRefusal ? { paid_refusal: true } : {}),
                    account_epoch: backgroundAccountEpoch(response) ?? submittedEpoch,
                    goal: detectAiGoalFromHostname(location.hostname),
                  },
                });
                return;
              }
              throw error;
            }
            const result = extractImproveResponse(response);

            if (result?.improved_text.trim()) {
              if (recovery === submittedRecovery && result.paid_receipt)
                paidRecovery.set(input, { key: result.paid_receipt.idempotency_key });
              const quotaSource = getResultQuotaSource(result);
              try {
                await assertContentAccountEpoch(result.account_epoch ?? submittedEpoch);
              } catch {
                return;
              }
              const inserted = await withContentAccountInsertion(
                result.account_epoch ?? submittedEpoch,
                (assertLive) => {
                  if (!canInsertIntoField(field) || adapter.getText(field) !== text) return false;
                  assertLive();
                  adapter.setText(field, result.improved_text);
                  return true;
                },
              ).catch(() => false);
              if (inserted) await new Promise((resolve) => setTimeout(resolve, 0));
              let retained =
                inserted &&
                canInsertIntoField(field) &&
                sameFieldText(adapter.getText(field), result.improved_text);
              if (retained) {
                try {
                  await assertContentAccountEpoch(result.account_epoch ?? submittedEpoch);
                } catch {
                  return;
                }
                // Account validation can yield while a controlled editor reconciles.
                retained =
                  canInsertIntoField(field) &&
                  sameFieldText(adapter.getText(field), result.improved_text);
              }
              if (retained) {
                const acknowledgment = acknowledgePaidResult(
                  result,
                  result.account_epoch ?? submittedEpoch,
                );
                void trackEvent(
                  "result_displayed",
                  {
                    request_id: result.request_id,
                    quota_source: quotaSource,
                    model: result.model,
                    latency_ms: result.latency_ms,
                  },
                  "content",
                );
                void trackEvent(
                  "result_copied",
                  {
                    request_id: result.request_id,
                    quota_source: quotaSource,
                    copy_method: "hotkey_auto_insert",
                    model: result.model,
                    latency_ms: result.latency_ms,
                  },
                  "content",
                );
                if ((await acknowledgment) || !result.paid_receipt) paidRecovery.delete(input);
              }
              const quota = result.rate_limit;
              if (
                quota &&
                (quotaSource !== "paid" || quota.quota_source === "paid") &&
                isPeriodQuotaExhausted(quota)
              ) {
                try {
                  await assertContentAccountEpoch(result.account_epoch ?? submittedEpoch);
                } catch {
                  return;
                }
                await browser.runtime.sendMessage({
                  type: "SHOW_QUOTA",
                  payload: {
                    original: text,
                    result,
                    account_epoch: result.account_epoch ?? submittedEpoch,
                    goal: detectAiGoalFromHostname(location.hostname),
                  },
                });
              }
            }
          } finally {
            activeInputs.delete(activeInput);
          }
          break;
        }
      }
    });

    // Mount toolbar (V2) if adapter supports it
    const container = adapter.findComposerContainer();
    if (container) {
      adapter.mountToolbar(container);
    }
  },
});

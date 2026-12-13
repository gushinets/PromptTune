import type {
  AudienceMode,
  ImproveGoal,
  ImproveResponse,
  RateLimitInfo,
  PaidReceipt,
  PaidHistoryReceipt,
} from "./types";
import type { AnalyticsTrackPayload, AnalyticsTrackContext } from "./analytics-types";

export const IMPROVE_OWNER_PORT = "prompttune-improve-owner";

export type Message =
  | { type: "AUTH_STATUS"; source_window_id?: number; account_epoch?: string }
  | { type: "AUTH_LOGIN" | "AUTH_LOGOUT" | "AUTH_INIT" }
  | {
      type: "PAID_HISTORY";
      source_window_id?: number;
      account_epoch: string;
      before?: { created_at: string; operation_id: string };
    }
  | { type: "PAID_REOPEN"; account_epoch: string; operation_id: string; source_window_id?: number }
  | { type: "ACK_PAID_RESULT"; account_epoch: string; receipt: PaidReceipt }
  | { type: "ACK_PAID_HISTORY"; account_epoch: string; receipt: PaidHistoryReceipt }
  | {
      type: "HAS_PAID_RECOVERY";
      source_window_id?: number;
      account_epoch: string;
      text: string;
      audience_mode?: AudienceMode;
      goal?: ImproveGoal;
    }
  | { type: "GET_PENDING_PANEL_HANDOFFS"; windowId: number }
  | { type: "CONFIRM_PANEL_HANDOFF"; windowId: number; id: string }
  | {
      type: "CLOSE_PANEL_FOR_ROLLBACK";
      windowId: number;
      requestId?: string;
      failedHandoffId?: string;
    }
  | import("./panel-handoff").OpenOptimizerPanel
  | {
      type: "IMPROVE_REQUEST";
      source_window_id?: number;
      payload: {
        text: string;
        account_epoch?: string;
        client_request_id?: string;
        owner_required?: boolean;
        paid_recovery_key?: string;
        paid_context_required?: true;
        audience_mode?: AudienceMode;
        goal?: ImproveGoal;
        site?: string;
        page_url?: string;
        analytics_context?: AnalyticsTrackContext & {
          view_mode?: "popup" | "sidepanel";
          attempt_n?: number;
        };
      };
    }
  | {
      type: "CANCEL_IMPROVE";
      source_window_id?: number;
      payload: { client_request_id: string; cancel_paid?: boolean };
    }
  | { type: "IMPROVE_RESULT"; payload: ImproveResponse; paid_context_ineligible?: boolean }
  | { type: "GET_ACCOUNT_EPOCH"; account_epoch: string; paid_recovery_key?: string }
  | { type: "ASSERT_ACCOUNT_EPOCH"; account_epoch: string }
  | { type: "GET_PROMPT_LIMIT" }
  | {
      type: "GET_LIMITS";
      installation_only?: boolean;
      source_window_id?: number;
      account_epoch?: string;
    }
  | {
      type: "SHOW_QUOTA";
      payload: {
        original: string;
        result?: ImproveResponse;
        paid_refusal?: true;
        goal?: ImproveGoal;
        account_epoch?: string;
      };
    }
  | { type: "REQUEST_EMAIL_BONUS"; email: string }
  | { type: "CONFIRM_EMAIL_BONUS"; code: string }
  | {
      type: "LIMITS_RESULT";
      payload: {
        rate_limit?: RateLimitInfo;
      };
    }
  | { type: "PASTE_TEXT"; payload: { text: string; account_epoch: string } }
  | { type: "OPEN_AND_PASTE"; payload: { url: string; text: string; account_epoch: string } }
  | { type: "IMPROVE_ACTIVE_FIELD"; account_epoch: string }
  | { type: "TRACK_EVENT"; payload: AnalyticsTrackPayload }
  | { type: "TRACK_EVENTS"; payload: { events: AnalyticsTrackPayload[] } }
  | { type: "FLUSH_ANALYTICS" };

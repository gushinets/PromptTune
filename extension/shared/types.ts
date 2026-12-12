export type AudienceMode = "ai" | "content";

export type AiImproveGoal =
  | "general"
  | "chatgpt"
  | "claude"
  | "perplexity"
  | "structured"
  | "deep_research";

export type ContentImproveGoal =
  | "general"
  | "seo_article"
  | "product_description"
  | "ad_copy"
  | "email"
  | "landing_page";

export type ImproveGoal = AiImproveGoal | ContentImproveGoal;

export interface OptimizerRequestContext {
  mode: AudienceMode;
  goal: ImproveGoal;
}

export interface ImproveRequest {
  text: string;
  audience_mode?: AudienceMode;
  goal?: ImproveGoal;
  installation_id: string;
  client: string;
  client_version?: string;
  site?: string;
  page_url?: string;
  client_ts?: number;
}

export interface ImproveResponse {
  paid_receipt?: PaidReceipt;
  account_epoch?: string;
  /** Server completion time for paid work, otherwise extension receipt time, in milliseconds. */
  completed_at?: number;
  request_id: string;
  improved_text: string;
  changes?: string[];
  model?: string;
  latency_ms?: number;
  rate_limit?: RateLimitInfo;
}

export interface PaidReceipt {
  journal_key: string;
  idempotency_key: string;
  operation_id: string;
}

export interface PaidOperation {
  operation_id: string;
  idempotency_key: string;
  allowance_id: string | null;
  status: "pending" | "succeeded" | "failed" | "cancelled" | "expired";
  created_at: string;
  finished_at?: string | null;
  expires_at: string;
  original_text: string;
  audience_mode: AudienceMode;
  goal: ImproveGoal;
  result: ImproveResponse | null;
}

export type PaidHistoryReceipt = Pick<
  PaidOperation,
  "operation_id" | "idempotency_key" | "original_text" | "audience_mode" | "goal" | "status"
>;

export interface SavePromptRequest {
  installation_id: string;
  client: string;
  client_version?: string;
  original_text: string;
  improved_text: string;
  site?: string;
  page_url?: string;
  meta?: Record<string, unknown>;
}

export interface SavePromptResponse {
  prompt_id: string;
}

export interface PromptInputLimit {
  max_chars: number;
  // True when the latest lookup failed or returned invalid configuration.
  fallback: boolean;
}

export interface RateLimitInfo {
  quota_source?: "installation" | "paid";
  /** Paid lookup outcome; disabled is not evidence that the account has no package. */
  paid_access_status?: "absent" | "disabled";
  /** Background checked paid capability and confirmed package absence. */
  paid_capability_absent?: boolean;
  /** Verified sender cannot use paid work; separate from explicit guest quota reads. */
  paid_context_ineligible?: boolean;
  pending_improvements?: number;
  exhausted?: boolean | null;
  email_bonus_outcome?: "awarded" | "already_claimed" | null;
  remaining?: number;
  total?: number;
  next_reset_at?: string | null;
  bonus_claimed?: boolean;
  email_verified?: boolean;
  email?: string | null;
  verification_pending?: boolean;
  verification_resend_at?: string | null;
  // Deprecated aliases during server/extension rollout; these mirror monthly quota.
  per_minute_remaining: number;
  per_day_remaining: number;
  per_minute_total: number;
  per_day_total: number;
}

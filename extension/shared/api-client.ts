import { assertPortalAuthorizationCurrent, portalHeaders } from "./portal-session";
import { paidImprovements } from "./paid-improvements";
import {
  ApiError,
  markPackageRecheckRequired,
  markInstallationRequest,
  markVerifiedPaidAbsence,
  PaidRecoveryError,
} from "./api-error";
export { ApiError } from "./api-error";
import { countPromptCharacters, parseInputLengthError } from "./prompt-length";
import {
  API_BASE_URL,
  N8N_WEBHOOK_URL,
  BACKEND_MODE,
  DEFAULT_PROMPT_INPUT_MAX_CHARS,
} from "./constants";
import type {
  RateLimitInfo,
  ImproveRequest,
  ImproveResponse,
  PromptInputLimit,
  SavePromptRequest,
  SavePromptResponse,
} from "./types";
import type { AnalyticsEventOut } from "./analytics-types";

function withPaidFallback(
  info: RateLimitInfo,
  status: RateLimitInfo["paid_access_status"],
): RateLimitInfo {
  return status && info.quota_source === "installation"
    ? { ...info, paid_access_status: status, paid_capability_absent: status === "absent" }
    : info;
}

function extractErrorDetail(raw: string, fallback: string): string {
  const text = raw.trim();
  if (!text) return fallback;

  try {
    const parsed = JSON.parse(text) as { detail?: unknown };
    if (typeof parsed.detail === "string" && parsed.detail.trim()) {
      return parsed.detail.trim();
    }
  } catch {
    // ignore non-JSON responses and surface plain text as-is
  }

  return text;
}

async function post<TReq, TRes>(
  path: string,
  body: TReq,
  signal?: AbortSignal,
  expectedEpoch?: string,
): Promise<TRes> {
  const authHeaders =
    path === "/v1/improve" || path === "/v1/prompts" ? await portalHeaders(expectedEpoch) : {};
  const installationRequest = path === "/v1/improve";
  const propagate = (error: unknown): never => {
    throw installationRequest ? markInstallationRequest(error) : error;
  };
  const res = await fetch(`${API_BASE_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  }).catch(propagate);

  if (!res.ok) {
    const rawDetail = await res.text().catch(() => res.statusText);
    const error = new ApiError(
      res.status,
      extractErrorDetail(rawDetail, res.statusText),
      undefined,
      undefined,
      installationRequest ? "installation" : undefined,
    );
    if (res.status === 401 && typeof authHeaders.Authorization === "string") {
      await assertPortalAuthorizationCurrent(authHeaders.Authorization, expectedEpoch);
      throw markPackageRecheckRequired(error);
    }
    throw error;
  }

  return res.json().catch(propagate);
}

async function get<TRes>(
  path: string,
  query: Record<string, string>,
  signal?: AbortSignal,
): Promise<TRes> {
  const url = new URL(`${API_BASE_URL}${path}`);
  for (const [k, v] of Object.entries(query)) {
    url.searchParams.set(k, v);
  }

  const res = await fetch(url.toString(), { method: "GET", ...(signal ? { signal } : {}) });
  if (!res.ok) {
    const rawDetail = await res.text().catch(() => res.statusText);
    throw new ApiError(res.status, extractErrorDetail(rawDetail, res.statusText));
  }
  return res.json();
}

async function improveViaN8n(req: ImproveRequest, signal?: AbortSignal): Promise<ImproveResponse> {
  const res = await fetch(N8N_WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: req.text, goal: req.goal }),
    ...(signal ? { signal } : {}),
  });

  if (!res.ok) {
    const rawDetail = await res.text().catch(() => res.statusText);
    throw new ApiError(res.status, extractErrorDetail(rawDetail, res.statusText));
  }

  const data: { improved_prompt: string; model: string } = await res.json();
  return {
    request_id: crypto.randomUUID(),
    improved_text: data.improved_prompt,
  };
}

let promptInputMaxChars: number = DEFAULT_PROMPT_INPUT_MAX_CHARS;
let promptLimitFetchedAt: number | null = null;
let promptLimitFallback = true;
let promptLimitRevision = 0;
let pendingPromptLimit: { revision: number; promise: Promise<PromptInputLimit> } | null = null;

function rememberInputLengthError(error: unknown): void {
  if (!(error instanceof ApiError) || error.status !== 422) return;
  const limit = parseInputLengthError(error.detail);
  if (limit === null) return;
  promptLimitRevision++;
  promptInputMaxChars = limit;
  promptLimitFallback = false;
  promptLimitFetchedAt = Date.now();
}
const PROMPT_LIMIT_CACHE_MS = 60_000;
const PROMPT_CONFIG_TIMEOUT_MS = 3_000;

export const apiClient = {
  async promptInputLimit(refresh = false): Promise<PromptInputLimit> {
    if (BACKEND_MODE !== "fastapi") return { max_chars: promptInputMaxChars, fallback: true };
    if (!refresh && pendingPromptLimit?.revision === promptLimitRevision)
      return pendingPromptLimit.promise;
    if (
      !refresh &&
      promptLimitFetchedAt !== null &&
      Date.now() - promptLimitFetchedAt < PROMPT_LIMIT_CACHE_MS
    ) {
      return { max_chars: promptInputMaxChars, fallback: promptLimitFallback };
    }
    const revision = ++promptLimitRevision;
    const lookup = (async (): Promise<PromptInputLimit> => {
      let fallback = true;
      let nextLimit = promptInputMaxChars;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), PROMPT_CONFIG_TIMEOUT_MS);
      try {
        const config = await get<{ prompt_input_max_chars?: number }>(
          "/v1/config",
          {},
          controller.signal,
        );
        const limit = config.prompt_input_max_chars;
        if (typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0) {
          nextLimit = limit;
          fallback = false;
        }
      } catch {
        // Older, unavailable or stalled servers: retain the last known limit.
      } finally {
        clearTimeout(timeout);
      }
      if (revision === promptLimitRevision) {
        promptInputMaxChars = nextLimit;
        promptLimitFetchedAt = Date.now();
        promptLimitFallback = fallback;
      } else if (pendingPromptLimit && pendingPromptLimit.revision > revision) {
        return pendingPromptLimit.promise;
      }
      return { max_chars: promptInputMaxChars, fallback: promptLimitFallback };
    })();
    pendingPromptLimit = { revision, promise: lookup };
    try {
      return await lookup;
    } finally {
      if (pendingPromptLimit?.promise === lookup) pendingPromptLimit = null;
    }
  },

  validateImproveInput(text: string): void {
    if (BACKEND_MODE !== "fastapi") return;
    if (countPromptCharacters(text) > promptInputMaxChars) {
      throw new ApiError(
        422,
        `Input text exceeds maximum length of ${promptInputMaxChars} characters.`,
      );
    }
  },

  async improve(
    req: ImproveRequest,
    signal?: AbortSignal,
    expectedEpoch?: string,
    options: {
      allowPaid?: boolean;
      beforeInstallation?: () => Promise<void>;
      paidRecoveryKey?: string;
      requirePaidContext?: boolean;
    } = {},
  ): Promise<ImproveResponse> {
    signal?.throwIfAborted();
    if (
      (options.paidRecoveryKey || options.requirePaidContext) &&
      (options.allowPaid === false || BACKEND_MODE !== "fastapi")
    )
      throw new PaidRecoveryError("paid_recovery_window_unavailable");
    if (BACKEND_MODE === "n8n") {
      return improveViaN8n(req, signal);
    }
    if (!options.paidRecoveryKey) await apiClient.promptInputLimit();
    signal?.throwIfAborted();
    const request = { ...req };
    for (const [field, limit] of [
      ["page_url", 2048],
      ["site", 128],
      ["client_version", 64],
    ] as const) {
      const value = request[field];
      if (value !== undefined && (typeof value !== "string" || Array.from(value).length > limit))
        delete request[field];
    }
    let paidStatus: RateLimitInfo["paid_access_status"];
    try {
      const paid =
        options.allowPaid === false
          ? null
          : await paidImprovements.improve(
              request,
              signal,
              expectedEpoch,
              () => apiClient.validateImproveInput(req.text),
              (status) => {
                paidStatus = status;
              },
              options.paidRecoveryKey,
            );
      if (paid) return paid;
      if (options.paidRecoveryKey) throw new PaidRecoveryError("paid_recovery_missing");
      apiClient.validateImproveInput(req.text);
      await options.beforeInstallation?.();
      signal?.throwIfAborted();
      const result = await post<ImproveRequest, ImproveResponse>(
        "/v1/improve",
        request,
        signal,
        expectedEpoch,
      );
      if (result.rate_limit) result.rate_limit = withPaidFallback(result.rate_limit, paidStatus);
      return result;
    } catch (error) {
      rememberInputLengthError(error);
      throw paidStatus === "disabled"
        ? markPackageRecheckRequired(error)
        : paidStatus === "absent"
          ? markVerifiedPaidAbsence(error)
          : error;
    }
  },

  async savePrompt(req: SavePromptRequest, expectedEpoch?: string): Promise<SavePromptResponse> {
    if (BACKEND_MODE === "fastapi") {
      await apiClient.promptInputLimit(true);
      apiClient.validateImproveInput(req.original_text);
    }
    try {
      return await post<SavePromptRequest, SavePromptResponse>(
        "/v1/prompts",
        req,
        undefined,
        expectedEpoch,
      );
    } catch (error) {
      if (BACKEND_MODE === "fastapi") rememberInputLengthError(error);
      throw error;
    }
  },

  registerInstallation(
    installation_id: string,
    installed_at: string,
  ): Promise<{ registered: boolean }> {
    return post(
      "/v1/installations",
      { installation_id, installed_at },
      AbortSignal.timeout(10_000),
    );
  },

  async limits(
    installation_id: string,
    options: {
      allowPaid?: boolean;
      accountEpoch?: string;
      beforeInstallation?: () => Promise<void>;
    } = {},
  ): Promise<RateLimitInfo> {
    if (BACKEND_MODE !== "fastapi") {
      return Promise.resolve({
        per_minute_remaining: 0,
        per_day_remaining: 0,
        per_minute_total: 0,
        per_day_total: 0,
      });
    }

    let paidStatus: RateLimitInfo["paid_access_status"];
    const paid =
      options.allowPaid === false
        ? null
        : await paidImprovements.limits(options.accountEpoch, (status) => {
            paidStatus = status;
          });
    if (paid) return paid;
    try {
      await options.beforeInstallation?.();
      return withPaidFallback(
        await get<RateLimitInfo>("/v1/limits", { installation_id }),
        paidStatus,
      );
    } catch (error) {
      throw paidStatus === "absent" ? markVerifiedPaidAbsence(error) : error;
    }
  },

  requestEmailBonus(installation_id: string, email: string): Promise<{ sent: boolean }> {
    return post("/v1/email/request", { installation_id, email });
  },

  confirmEmailBonus(installation_id: string, code: string): Promise<RateLimitInfo> {
    return post("/v1/email/confirm", { installation_id, code });
  },

  events(events: AnalyticsEventOut[]): Promise<{
    accepted: number;
    deduplicated: number;
    rejected: Array<{ event_id: string; reason: string }>;
  }> {
    if (BACKEND_MODE !== "fastapi") {
      return Promise.resolve({ accepted: 0, deduplicated: 0, rejected: [] });
    }
    return post("/v1/events", { events });
  },
};

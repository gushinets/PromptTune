import browser from "webextension-polyfill";
import { API_BASE_URL } from "./constants";
import { ApiError } from "./api-error";
import {
  AUTH_OWNER_KEY,
  assertAccountEpoch,
  assertAccountReady,
  getPortalSession,
  withPortalAccountLock,
} from "./portal-session";
import type { ImproveRequest, ImproveResponse, PaidOperation, RateLimitInfo } from "./types";

interface Journal {
  key: string;
  request: ImproveRequest;
  operation?: PaidOperation;
}

export const USER_CANCELLED_IMPROVEMENT = "User cancelled improvement";

function identityKey(identity: {
  consumer_id: string;
  tenant_id: string;
  region: string;
  user_id: string;
}): string {
  return JSON.stringify([
    identity.consumer_id,
    identity.tenant_id,
    identity.region,
    identity.user_id,
  ]);
}

async function credentials(epoch?: string, owner?: string) {
  return withPortalAccountLock(async () => {
    await assertAccountReady();
    if (epoch !== undefined) await assertAccountEpoch(epoch);
    const session = await getPortalSession();
    if (!session) {
      if (owner || (await browser.storage.local.get(AUTH_OWNER_KEY))[AUTH_OWNER_KEY])
        throw new ApiError(401, "Sign in again to recover paid improvements");
      return null;
    }
    const current = identityKey(session.identity);
    if (owner !== undefined && owner !== current) throw new Error("Account changed");
    return { owner: current, headers: { Authorization: `Bearer ${session.session_token}` } };
  });
}

async function digest(value: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function call(
  path: string,
  owner: string,
  epoch?: string,
  signal?: AbortSignal,
  body?: unknown,
) {
  signal?.throwIfAborted();
  const auth = await credentials(epoch, owner);
  if (!auth) throw new ApiError(401, "Sign in required");
  const response = await fetch(`${API_BASE_URL}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json", ...auth.headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) {
    let detail = "Paid improvement request failed";
    let code: unknown;
    try {
      const data = await response.json();
      if (typeof data.detail === "string") detail = data.detail;
      else if (data.detail && typeof data.detail === "object") code = data.detail.code;
    } catch {
      /* A non-JSON outage is still an outage. */
    }
    // Only the explicit verified-absence code permits legacy installation quota.
    if (
      ["/v1/paid-access", "/v1/paid-limits"].includes(path) &&
      response.status === 403 &&
      code === "paid_access_denied"
    )
      return null;
    throw new ApiError(response.status, detail);
  }
  const value: unknown = await response.json();
  await credentials(epoch, owner);
  return value;
}

function parseOperation(value: unknown): PaidOperation {
  const op = value as PaidOperation | null;
  if (
    !op ||
    typeof op.operation_id !== "string" ||
    typeof op.idempotency_key !== "string" ||
    !["pending", "succeeded", "failed", "cancelled", "expired"].includes(op.status) ||
    (op.status === "succeeded" &&
      (!op.result ||
        typeof op.result.improved_text !== "string" ||
        !op.result.improved_text.trim()))
  ) {
    throw new ApiError(502, "Invalid paid operation response");
  }
  return op;
}

function pause(signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, 1000);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export const paidImprovements = {
  async limits(epoch?: string): Promise<RateLimitInfo | null> {
    const auth = await credentials(epoch);
    if (!auth) return null;
    return (await call("/v1/paid-limits", auth.owner, epoch)) as RateLimitInfo | null;
  },
  async improve(
    req: ImproveRequest,
    signal?: AbortSignal,
    epoch?: string,
  ): Promise<ImproveResponse | null> {
    const auth = await credentials(epoch);
    if (!auth) return null;
    const input = JSON.stringify([req.text, req.audience_mode ?? "ai", req.goal ?? "general"]);
    const storageKey = `paid_operation_${await digest(auth.owner)}_${await digest(input)}`;
    let journal = await withPortalAccountLock(async () => {
      await assertAccountReady();
      if (epoch !== undefined) await assertAccountEpoch(epoch);
      const saved = (await browser.storage.local.get(storageKey))[storageKey] as
        | Journal
        | undefined;
      return saved && (!saved.operation || saved.operation.status === "pending")
        ? saved
        : undefined;
    });
    if (!journal) {
      const authority = await call("/v1/paid-access", auth.owner, epoch, signal);
      if (authority === null) return null;
      if (!authority || typeof (authority as { allowance_id?: unknown }).allowance_id !== "string")
        throw new ApiError(503, "Purchased access is unavailable");
      journal = await withPortalAccountLock(async () => {
        await assertAccountReady();
        if (epoch !== undefined) await assertAccountEpoch(epoch);
        const saved = (await browser.storage.local.get(storageKey))[storageKey] as
          | Journal
          | undefined;
        if (saved && (!saved.operation || saved.operation.status === "pending")) return saved;
        const created: Journal = { key: crypto.randomUUID(), request: req };
        // A failed journal write MUST prevent the execution POST.
        await browser.storage.local.set({ [storageKey]: created });
        return created;
      });
    }
    try {
      let operation = parseOperation(
        await call("/v1/paid-improvements", auth.owner, epoch, signal, {
          ...journal.request,
          idempotency_key: journal.key,
        }),
      );
      while (true) {
        if (operation.idempotency_key !== journal.key)
          throw new ApiError(502, "Paid operation key mismatch");
        await credentials(epoch, auth.owner);
        await withPortalAccountLock(async () => {
          if (epoch !== undefined) await assertAccountEpoch(epoch);
          const saved = (await browser.storage.local.get(storageKey))[storageKey] as
            | Journal
            | undefined;
          if (saved?.key === journal.key)
            await browser.storage.local.set({ [storageKey]: { ...journal, operation } });
          if (saved?.key === journal.key && operation.status !== "pending") {
            // Server history is the durable result store. Do not accumulate paid
            // prompts/results against the extension's shared storage budget.
            await browser.storage.local.remove(storageKey);
          }
        });
        if (operation.status !== "pending") break;
        await pause(signal);
        operation = parseOperation(
          await call(
            `/v1/paid-improvements/${encodeURIComponent(operation.operation_id)}`,
            auth.owner,
            epoch,
            signal,
          ),
        );
      }
      if (operation.status !== "succeeded" || !operation.result)
        throw new ApiError(
          409,
          `Paid improvement ${operation.status}; retry to start a new operation`,
        );
      signal?.throwIfAborted();
      return operation.result;
    } catch (error) {
      if (signal?.aborted && signal.reason?.message === USER_CANCELLED_IMPROVEMENT) {
        try {
          const cancelled = parseOperation(
            await call(
              "/v1/paid-improvements/cancel",
              auth.owner,
              epoch,
              AbortSignal.timeout(5000),
              {
                ...journal.request,
                idempotency_key: journal.key,
              },
            ),
          );
          if (cancelled.idempotency_key === journal.key && cancelled.status !== "pending") {
            await withPortalAccountLock(async () => {
              if (epoch !== undefined) await assertAccountEpoch(epoch);
              const saved = (await browser.storage.local.get(storageKey))[storageKey] as
                | Journal
                | undefined;
              if (saved?.key === journal.key) await browser.storage.local.remove(storageKey);
            });
          }
        } catch {
          /* Unconfirmed cancellation retains the key for outcome recovery. */
        }
      }
      throw error;
    }
  },

  async history(
    epoch: string,
    before?: { created_at: string; operation_id: string },
  ): Promise<PaidOperation[]> {
    const auth = await credentials(epoch);
    if (!auth) return [];
    const query = before
      ? `?${new URLSearchParams({ before: before.created_at, before_id: before.operation_id })}`
      : "";
    const value = await call(`/v1/paid-improvements${query}`, auth.owner, epoch);
    if (!Array.isArray(value)) throw new ApiError(502, "Invalid paid history");
    return value.map(parseOperation);
  },

  async reopen(operationId: string, epoch: string): Promise<PaidOperation> {
    const auth = await credentials(epoch);
    if (!auth) throw new ApiError(401, "Sign in required");
    return parseOperation(
      await call(`/v1/paid-improvements/${encodeURIComponent(operationId)}`, auth.owner, epoch),
    );
  },
};

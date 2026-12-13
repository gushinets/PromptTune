import browser from "webextension-polyfill";
import { API_BASE_URL } from "./constants";
import {
  ApiError,
  markPaidContextRequired,
  markPackageRecheckRequired,
  markPaidRecovery,
  PaidRecoveryError,
  PortalSessionReplacedError,
} from "./api-error";
import {
  AUTH_OWNER_KEY,
  assertAccountEpoch,
  assertAccountReady,
  assertPortalAuthorizationCurrent,
  getPortalSession,
  withPortalAccountLock,
} from "./portal-session";
import type {
  ImproveRequest,
  ImproveResponse,
  PaidOperation,
  PaidReceipt,
  PaidHistoryReceipt,
  RateLimitInfo,
} from "./types";

interface Journal {
  key: string;
  request: ImproveRequest;
  operation?: PaidOperation;
}

function paidDeliveryKey(epoch: string, idempotencyKey: string): string {
  return `paid_history_delivery_${JSON.stringify([epoch, idempotencyKey])}`;
}

async function confirmPaidDelivery(
  journalKey: string,
  receipt: Pick<PaidReceipt, "idempotency_key" | "operation_id">,
  epoch: string,
): Promise<void> {
  await withPortalAccountLock(async () => {
    await assertAccountEpoch(epoch);
    const saved = (await browser.storage.local.get(journalKey))[journalKey] as Journal | undefined;
    const matches = saved?.key === receipt.idempotency_key;
    if (matches && saved.operation && saved.operation.operation_id !== receipt.operation_id)
      throw new Error("Paid receipt does not match the saved operation");

    // Keep exact recovery available if recording delivery fails. A marker
    // only completes delivery once the matching journal has been removed.
    await browser.storage.session.set({
      [paidDeliveryKey(epoch, receipt.idempotency_key)]: journalKey,
    });
    if (matches) await browser.storage.local.remove(journalKey);
  });
}

class AdmissionRefused extends ApiError {
  constructor(
    status: number,
    message: string,
    readonly key: string,
  ) {
    super(status, message, status === 429 ? "paid" : undefined, "paid_admission_refused");
  }
}

class TerminalOperationFailure extends ApiError {
  constructor(
    status: number,
    message: string,
    readonly key: string,
    readonly operationId: string,
  ) {
    super(status, message, undefined, "paid_operation_terminal");
  }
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

async function credentialsUnlocked(epoch?: string, owner?: string) {
  try {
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
  } catch (error) {
    throw markPackageRecheckRequired(error);
  }
}

async function credentials(epoch?: string, owner?: string) {
  return withPortalAccountLock(() => credentialsUnlocked(epoch, owner));
}

async function digest(value: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const VERIFIED_PAID_ABSENCE = Symbol("verified paid absence");
const PAID_LOOKUP_DISABLED = Symbol("paid lookup disabled");
type PaidFallbackStatus = NonNullable<RateLimitInfo["paid_access_status"]>;
type PaidAttemptOutcome =
  | ImproveResponse
  | typeof VERIFIED_PAID_ABSENCE
  | typeof PAID_LOOKUP_DISABLED
  | null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRateLimitInfo(value: unknown): value is RateLimitInfo {
  return (
    isRecord(value) &&
    typeof value.per_minute_remaining === "number" &&
    typeof value.per_day_remaining === "number" &&
    typeof value.per_minute_total === "number" &&
    typeof value.per_day_total === "number"
  );
}

async function call(
  path: string,
  owner: string,
  epoch?: string,
  signal?: AbortSignal,
  body?: unknown,
) {
  try {
    return await paidRequest(path, owner, epoch, signal, body);
  } catch (error) {
    if (path === "/v1/paid-access" || path === "/v1/paid-limits")
      throw markPackageRecheckRequired(error);
    throw error;
  }
}

async function paidRequest(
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
      else if (data.detail && typeof data.detail === "object") {
        code = data.detail.code;
        if (typeof data.detail.message === "string") detail = data.detail.message;
        if (
          path === "/v1/paid-improvements" &&
          code === "paid_operation_terminal" &&
          ["failed", "cancelled", "expired"].includes(data.detail.status) &&
          typeof data.detail.idempotency_key === "string" &&
          data.detail.idempotency_key === (body as { idempotency_key?: string })?.idempotency_key &&
          typeof data.detail.operation_id === "string" &&
          data.detail.operation_id.trim()
        ) {
          throw new TerminalOperationFailure(
            response.status,
            detail,
            data.detail.idempotency_key,
            data.detail.operation_id,
          );
        }
        if (
          path === "/v1/paid-improvements" &&
          [403, 422, 429, 503].includes(response.status) &&
          code === "paid_admission_refused" &&
          data.detail.key_retired === true &&
          typeof data.detail.idempotency_key === "string" &&
          data.detail.idempotency_key === (body as { idempotency_key?: string })?.idempotency_key
        ) {
          throw new AdmissionRefused(response.status, detail, data.detail.idempotency_key);
        }
      }
    } catch (error) {
      if (error instanceof AdmissionRefused || error instanceof TerminalOperationFailure)
        throw error;
      /* A non-JSON outage is still an outage. */
    }
    // Both permit installation execution, but only denial verifies package absence.
    if (["/v1/paid-access", "/v1/paid-limits"].includes(path)) {
      if (response.status === 403 && code === "paid_access_denied") return VERIFIED_PAID_ABSENCE;
      if (response.status === 503 && code === "paid_access_disabled") return PAID_LOOKUP_DISABLED;
    }
    const error = new ApiError(response.status, detail);
    if (response.status === 401) {
      await assertPortalAuthorizationCurrent(auth.headers.Authorization, epoch);
      throw markPackageRecheckRequired(error);
    }
    throw error;
  }
  const value: unknown = await response.json();
  await credentials(epoch, owner);
  if (
    path === "/v1/paid-access" &&
    (!isRecord(value) || typeof value.allowance_id !== "string" || !value.allowance_id.trim())
  )
    throw new ApiError(502, "Invalid paid access response");
  if (path === "/v1/paid-limits" && !isRateLimitInfo(value))
    throw new ApiError(502, "Invalid paid limits response");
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

async function unavailableRecovery(
  key: string,
  owner: string,
  epoch: string | undefined,
  signal: AbortSignal | undefined,
): Promise<ApiError> {
  const proof = await call(
    `/v1/paid-improvements/by-key/${encodeURIComponent(key)}/status`,
    owner,
    epoch,
    signal,
  ).catch((error: unknown) => {
    signal?.throwIfAborted();
    if (
      error instanceof PortalSessionReplacedError ||
      (error instanceof ApiError && error.status === 401)
    )
      throw error;
    // Unknown, including an API version without this read, is never terminal proof.
    return undefined;
  });
  signal?.throwIfAborted();
  if (
    isRecord(proof) &&
    proof.idempotency_key === key &&
    (proof.status === "failed" || proof.status === "cancelled" || proof.status === "expired")
  )
    return new ApiError(
      409,
      `Paid improvement ${proof.status}`,
      undefined,
      "paid_operation_terminal",
    );
  return new PaidRecoveryError("paid_recovery_missing");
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

type LogicalInput = Pick<ImproveRequest, "text" | "audience_mode" | "goal">;

async function journalKey(owner: string, req: LogicalInput): Promise<string> {
  try {
    const input = JSON.stringify([req.text, req.audience_mode ?? "ai", req.goal ?? "general"]);
    return `paid_operation_${await digest(owner)}_${await digest(input)}`;
  } catch (error) {
    throw markPackageRecheckRequired(error);
  }
}

function readJournal(key: string, epoch?: string): Promise<Journal | undefined> {
  return withPortalAccountLock(async () => {
    await assertAccountReady();
    if (epoch !== undefined) await assertAccountEpoch(epoch);
    return (await browser.storage.local.get(key))[key] as Journal | undefined;
  }).catch((error: unknown) => {
    throw markPackageRecheckRequired(error);
  });
}

interface Flight {
  controller: AbortController;
  waiters: number;
  promise: Promise<PaidAttemptOutcome>;
  journalRead: Promise<Journal | undefined>;
  journal?: Journal;
  cancelAttempted?: boolean;
  packageRecheckOnFailure?: boolean;
}
const flights = new Map<string, Flight>();
const cancellationFences = new Map<string, Map<string | Flight, Promise<void>>>();

function withCancellationFence(
  key: string,
  identity: string | Flight,
  operation: () => Promise<void>,
): Promise<void> {
  let fences = cancellationFences.get(key);
  if (!fences) {
    fences = new Map();
    cancellationFences.set(key, fences);
  }
  const existing = fences.get(identity);
  if (existing) return existing;
  const outstanding = fences;
  const fence = Promise.resolve()
    .then(operation)
    .finally(() => {
      outstanding.delete(identity);
      if (outstanding.size === 0 && cancellationFences.get(key) === outstanding)
        cancellationFences.delete(key);
    });
  outstanding.set(identity, fence);
  return fence;
}

function cancelFlight(flight: Flight, owner: string, key: string, epoch?: string): Promise<void> {
  return withCancellationFence(key, flight.journal?.key ?? flight, async () => {
    await flight.promise.catch(() => undefined);
    if (!flight.cancelAttempted && flight.journal) {
      flight.cancelAttempted = true;
      await cancelJournal(flight.journal, owner, key, epoch);
    }
  });
}

async function quotaForResult(
  owner: string,
  epoch: string | undefined,
  signal: AbortSignal,
): Promise<unknown> {
  const controller = new AbortController();
  let rejectDeadline!: (reason: unknown) => void;
  const deadline = new Promise<never>((_resolve, reject) => {
    rejectDeadline = reject;
  });
  const abort = (reason: unknown) => {
    controller.abort(reason);
    rejectDeadline(reason);
  };
  const onAbort = () => abort(signal.reason);
  const timer = setTimeout(
    () => abort(new DOMException("Quota lookup timed out", "TimeoutError")),
    2000,
  );
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    return await Promise.race([call("/v1/paid-limits", owner, epoch, controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

async function cancelJournal(
  journal: Journal,
  owner: string,
  storageKey: string,
  epoch?: string,
): Promise<void> {
  try {
    const cancelled = parseOperation(
      await call("/v1/paid-improvements/cancel", owner, epoch, AbortSignal.timeout(5000), {
        ...journal.request,
        idempotency_key: journal.key,
      }),
    );
    if (
      cancelled.idempotency_key === journal.key &&
      cancelled.status !== "pending" &&
      cancelled.status !== "succeeded"
    ) {
      await withPortalAccountLock(async () => {
        if (epoch !== undefined) await assertAccountEpoch(epoch);
        const saved = (await browser.storage.local.get(storageKey))[storageKey] as
          | Journal
          | undefined;
        if (saved?.key === journal.key) await browser.storage.local.remove(storageKey);
      });
    }
  } catch {
    /* An unconfirmed cancellation keeps this exact journal recoverable. */
  }
}

function waitForCleanup(
  promise: Promise<unknown>,
  signal?: AbortSignal,
  onExplicit?: () => Promise<void>,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let aborting = false;
    const abort = () => {
      aborting = true;
      signal?.removeEventListener("abort", abort);
      if (signal?.reason?.message === USER_CANCELLED_IMPROVEMENT && onExplicit) {
        void onExplicit().then(
          () => reject(signal.reason),
          () => reject(signal.reason),
        );
      } else reject(signal?.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    const settled = () => {
      signal?.removeEventListener("abort", abort);
      if (!aborting) resolve();
    };
    void promise.then(settled, settled);
  });
}

function subscribe(
  flight: Flight,
  signal: AbortSignal | undefined,
  onExplicit: () => Promise<void>,
): Promise<PaidAttemptOutcome> {
  flight.waiters++;
  return new Promise((resolve, reject) => {
    let settled = false;
    const release = () => {
      if (settled) return false;
      settled = true;
      signal?.removeEventListener("abort", abort);
      flight.waiters--;
      return true;
    };
    const abort = () => {
      if (!release()) return;
      const cancellation =
        signal?.reason?.message === USER_CANCELLED_IMPROVEMENT ? onExplicit() : undefined;
      if (flight.waiters === 0 || signal?.reason?.message === USER_CANCELLED_IMPROVEMENT)
        flight.controller.abort(signal?.reason);
      // Await explicit cancellation's server fence before reporting completion.
      if (signal?.reason?.message === USER_CANCELLED_IMPROVEMENT)
        void cancellation!.then(
          () => reject(signal.reason),
          () => reject(signal.reason),
        );
      else reject(signal?.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    flight.promise.then(
      (value) => {
        if (release()) resolve(value);
      },
      (error) => {
        if (release()) reject(error);
      },
    );
  });
}

async function runPaid(
  req: ImproveRequest,
  auth: { owner: string },
  storageKey: string,
  signal: AbortSignal,
  epoch: string | undefined,
  validateNew: () => void,
  flight: Flight,
  recoveryKey?: string,
): Promise<PaidAttemptOutcome> {
  flight.packageRecheckOnFailure = true;
  let journal = await flight.journalRead;
  if (!journal) {
    try {
      validateNew();
    } catch (error) {
      flight.packageRecheckOnFailure = false;
      throw error;
    }
    const authority = await call("/v1/paid-access", auth.owner, epoch, signal).catch(
      (error: unknown) => {
        throw markPaidContextRequired(error);
      },
    );
    if (authority === VERIFIED_PAID_ABSENCE || authority === PAID_LOOKUP_DISABLED) return authority;
    journal = await withPortalAccountLock(async () => {
      await assertAccountReady();
      if (epoch !== undefined) await assertAccountEpoch(epoch);
      const saved = (await browser.storage.local.get(storageKey))[storageKey] as
        | Journal
        | undefined;
      if (saved) return saved;
      const created: Journal = { key: crypto.randomUUID(), request: req };
      flight.journal = created;
      // A failed journal write MUST prevent the execution POST.
      await browser.storage.local.set({ [storageKey]: created });
      return created;
    });
  }
  flight.journal = journal;
  try {
    let operation =
      journal.operation && (recoveryKey || journal.operation.status === "succeeded")
        ? parseOperation(
            await call(
              `/v1/paid-improvements/${encodeURIComponent(journal.operation.operation_id)}`,
              auth.owner,
              epoch,
              signal,
            ),
          )
        : parseOperation(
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
        if (saved?.key === journal.key) {
          try {
            await browser.storage.local.set({ [storageKey]: { ...journal, operation } });
          } catch {
            /* The original durable key still recovers this result from the server. */
          }
        }
        if (
          saved?.key === journal.key &&
          operation.status !== "pending" &&
          operation.status !== "succeeded"
        ) {
          // Unsuccessful terminal work cannot incur another charge.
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
        undefined,
        "paid_operation_terminal",
      );
    signal?.throwIfAborted();
    const result = { ...operation.result };
    result.completed_at = Date.parse(operation.finished_at ?? operation.created_at);
    delete result.rate_limit;
    // A receipt's stored quota belongs to its completion time, not this read.
    // An unavailable or expired package must not hide an already paid result.
    try {
      const limits = await quotaForResult(auth.owner, epoch, signal);
      if (isRateLimitInfo(limits)) result.rate_limit = limits;
    } catch {
      /* Leave quota absent; the caller can refresh independently. */
    }
    signal?.throwIfAborted();
    result.paid_receipt = {
      journal_key: storageKey,
      idempotency_key: journal.key,
      operation_id: operation.operation_id,
    };
    return result;
  } catch (error) {
    if (
      (error instanceof AdmissionRefused || error instanceof TerminalOperationFailure) &&
      error.key === journal.key
    ) {
      await withPortalAccountLock(async () => {
        await credentialsUnlocked(epoch, auth.owner);
        const saved = (await browser.storage.local.get(storageKey))[storageKey] as
          | Journal
          | undefined;
        if (
          saved?.key === journal.key &&
          (!(error instanceof TerminalOperationFailure) ||
            !saved.operation ||
            (saved.operation.operation_id === error.operationId &&
              saved.operation.status !== "succeeded"))
        )
          await browser.storage.local.remove(storageKey);
      });
    }
    if (signal?.aborted && signal.reason?.message === USER_CANCELLED_IMPROVEMENT) {
      flight.cancelAttempted = true;
      await cancelJournal(journal, auth.owner, storageKey, epoch);
    }
    // Admission refusals and confirmed terminal operations already settle this key.
    // Any other failure after recording it must recover this exact operation.
    const settled =
      (error instanceof AdmissionRefused && error.key === journal.key) ||
      (error instanceof TerminalOperationFailure && error.key === journal.key) ||
      (error instanceof ApiError && error.code === "paid_operation_terminal");
    throw settled ? error : markPaidRecovery(error, journal.key);
  }
}

export const paidImprovements = {
  async bindRecoveryCancellation(
    req: LogicalInput,
    epoch: string,
    recoveryKey?: string,
  ): Promise<() => Promise<void>> {
    // Enqueue the entire snapshot before yielding: later journal creation must
    // not overtake auth/hash reads and become this cancellation's target.
    const captured = await withPortalAccountLock(async () => {
      const auth = await credentialsUnlocked(epoch);
      if (!auth) return null;
      const key = await journalKey(auth.owner, req);
      const journal = (await browser.storage.local.get(key))[key] as Journal | undefined;
      if (recoveryKey && journal?.key !== recoveryKey) return null;
      return { auth, key, journal };
    }).catch((error: unknown) => {
      throw markPackageRecheckRequired(error);
    });
    if (!captured) return async () => {};
    const { auth, key, journal } = captured;
    return journal
      ? () =>
          withCancellationFence(key, journal.key, async () => {
            const flight = flights.get(key);
            const saved = await withPortalAccountLock(async () => {
              await assertAccountEpoch(epoch);
              return (await browser.storage.local.get(key))[key] as Journal | undefined;
            });
            if (
              flight &&
              (flight.journal?.key === journal.key ||
                (!flight.journal && saved?.key === journal.key))
            ) {
              flight.controller.abort(new DOMException(USER_CANCELLED_IMPROVEMENT, "AbortError"));
              await flight.promise.catch(() => undefined);
              if (flight.cancelAttempted) return;
            }
            await cancelJournal(journal, auth.owner, key, epoch);
          })
      : async () => {};
  },
  async acknowledgeHistory(receipt: PaidHistoryReceipt, epoch: string): Promise<void> {
    const auth = await credentials(epoch);
    if (
      !auth ||
      receipt.status !== "succeeded" ||
      !receipt.idempotency_key ||
      !receipt.operation_id
    )
      throw new Error("Invalid paid history receipt");
    const key = await journalKey(auth.owner, {
      text: receipt.original_text,
      audience_mode: receipt.audience_mode,
      goal: receipt.goal,
    });
    await confirmPaidDelivery(key, receipt, epoch);
  },
  async wasDelivered(epoch: string, idempotencyKey: string): Promise<boolean> {
    const key = paidDeliveryKey(epoch, idempotencyKey);
    try {
      const journalKey: unknown = (await browser.storage.session.get(key))[key];
      // Earlier history confirmations wrote true after removing the journal.
      if (journalKey === true) return true;
      if (typeof journalKey !== "string") return false;
      const saved = (await browser.storage.local.get(journalKey))[journalKey] as
        | Journal
        | undefined;
      return saved?.key !== idempotencyKey;
    } catch {
      return false;
    }
  },
  async limits(
    epoch?: string,
    onFallback?: (status: PaidFallbackStatus) => void,
  ): Promise<RateLimitInfo | null> {
    const auth = await credentials(epoch);
    if (!auth) return null;
    const limits = await call("/v1/paid-limits", auth.owner, epoch);
    if (limits === VERIFIED_PAID_ABSENCE || limits === PAID_LOOKUP_DISABLED) {
      onFallback?.(limits === VERIFIED_PAID_ABSENCE ? "absent" : "disabled");
      return null;
    }
    return limits as RateLimitInfo;
  },
  async getRecoveryKey(req: LogicalInput, epoch?: string): Promise<string | undefined> {
    const auth = await credentials(epoch);
    if (!auth) return undefined;
    const key = await journalKey(auth.owner, req);
    return withPortalAccountLock(async () => {
      if (epoch !== undefined) await assertAccountEpoch(epoch);
      const saved = (await browser.storage.local.get(key))[key] as Journal | undefined;
      if (
        saved &&
        (!saved.operation ||
          saved.operation.status === "pending" ||
          saved.operation.status === "succeeded")
      )
        return saved.key;
      return undefined;
    });
  },
  async hasRecovery(req: LogicalInput, epoch?: string): Promise<boolean> {
    return !!(await paidImprovements.getRecoveryKey(req, epoch));
  },

  async acknowledge(receipt: PaidReceipt, epoch: string): Promise<void> {
    const auth = await credentials(epoch);
    if (!auth) throw new ApiError(401, "Sign in required");
    const prefix = `paid_operation_${await digest(auth.owner)}_`;
    if (
      !receipt ||
      !receipt.idempotency_key ||
      !receipt.operation_id ||
      !receipt.journal_key.startsWith(prefix) ||
      !/^[a-f0-9]{64}$/.test(receipt.journal_key.slice(prefix.length))
    )
      throw new Error("Invalid paid receipt");
    await confirmPaidDelivery(receipt.journal_key, receipt, epoch);
  },

  async improve(
    req: ImproveRequest,
    signal?: AbortSignal,
    epoch?: string,
    validateNew: () => void = () => {},
    onFallback?: (status: PaidFallbackStatus) => void,
    recoveryKey?: string,
  ): Promise<ImproveResponse | null> {
    signal?.throwIfAborted();
    const auth = await credentials(epoch);
    if (!auth) {
      if (recoveryKey) throw new PaidRecoveryError("paid_recovery_missing");
      return null;
    }
    const key = await journalKey(auth.owner, req);
    signal?.throwIfAborted();
    let flight: Flight | undefined;
    let verifiedJournalRead: Promise<Journal | undefined> | undefined;
    while (true) {
      const fences = cancellationFences.get(key);
      const fence = fences ? Promise.all(fences.values()).then(() => {}) : undefined;
      const previous = flights.get(key);
      if (recoveryKey && previous) {
        let journal = previous.journal;
        if (!journal) {
          await waitForCleanup(previous.journalRead, signal);
          journal = await previous.journalRead;
          if (flights.get(key) !== previous || cancellationFences.get(key) !== fences) continue;
        }
        if (journal?.key !== recoveryKey)
          throw await unavailableRecovery(recoveryKey, auth.owner, epoch, signal);
      }
      if (!fence && !previous?.controller.signal.aborted) {
        if (recoveryKey && !previous) {
          // A status-only lookup must never occupy the execution slot for this input.
          const journalRead = readJournal(key, epoch);
          await waitForCleanup(journalRead, signal);
          const journal = await journalRead;
          signal?.throwIfAborted();
          if (journal?.key !== recoveryKey)
            throw await unavailableRecovery(recoveryKey, auth.owner, epoch, signal);
          if (flights.has(key) || cancellationFences.has(key)) continue;
          verifiedJournalRead = journalRead;
        }
        flight = previous;
        break;
      }
      await waitForCleanup(
        fence ?? previous!.promise,
        signal,
        () => fence ?? cancelFlight(previous!, auth.owner, key, epoch),
      );
      signal?.throwIfAborted();
      await waitForCleanup(
        credentials(epoch, auth.owner),
        signal,
        () => fence ?? cancelFlight(previous!, auth.owner, key, epoch),
      );
      signal?.throwIfAborted();
    }
    if (!flight) {
      const controller = new AbortController();
      const created: Flight = {
        controller,
        waiters: 0,
        promise: Promise.resolve(null),
        journalRead: verifiedJournalRead ?? readJournal(key, epoch),
      };
      created.promise = Promise.resolve()
        .then(() =>
          runPaid(req, auth, key, controller.signal, epoch, validateNew, created, recoveryKey),
        )
        .catch((error: unknown) => {
          throw created.packageRecheckOnFailure ? markPackageRecheckRequired(error) : error;
        })
        .finally(() => {
          if (flights.get(key) === created) flights.delete(key);
        });
      flight = created;
      flights.set(key, flight);
    }
    const result = await subscribe(flight, signal, () =>
      cancelFlight(flight!, auth.owner, key, epoch),
    );
    signal?.throwIfAborted();
    await credentials(epoch, auth.owner);
    if (result === VERIFIED_PAID_ABSENCE || result === PAID_LOOKUP_DISABLED) {
      onFallback?.(result === VERIFIED_PAID_ABSENCE ? "absent" : "disabled");
      return null;
    }
    return result ? { ...result } : null;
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
    const operations = value.map(parseOperation);
    const terminal = new Map(
      operations
        .filter((operation) => ["failed", "cancelled", "expired"].includes(operation.status))
        .map((operation) => [operation.idempotency_key, operation]),
    );
    if (terminal.size) {
      const prefix = `paid_operation_${await digest(auth.owner)}_`;
      await withPortalAccountLock(async () => {
        await credentialsUnlocked(epoch, auth.owner);
        const journals = await browser.storage.local.get(null);
        const retired: string[] = [];
        for (const [key, value] of Object.entries(journals)) {
          if (!key.startsWith(prefix) || !/^[a-f0-9]{64}$/.test(key.slice(prefix.length))) continue;
          const saved = value as Journal | undefined;
          const operation = saved && terminal.get(saved.key);
          if (
            operation &&
            (!saved?.operation ||
              (saved.operation.operation_id === operation.operation_id &&
                saved.operation.status !== "succeeded"))
          )
            retired.push(key);
        }
        if (retired.length) await browser.storage.local.remove(retired);
      });
    }
    return operations;
  },

  async reopen(operationId: string, epoch: string): Promise<PaidOperation> {
    const auth = await credentials(epoch);
    if (!auth) throw new ApiError(401, "Sign in required");
    return parseOperation(
      await call(`/v1/paid-improvements/${encodeURIComponent(operationId)}`, auth.owner, epoch),
    );
  },
};

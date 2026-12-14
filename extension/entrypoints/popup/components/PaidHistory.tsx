import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { requiresAccountRecheck } from "@shared/api-error";
import { throwIfBackgroundFailed } from "@shared/background-error";
import { sendViewMessage } from "@shared/paid-context";
import { useT } from "@shared/i18n";
import type { PaidOperation } from "@shared/types";

export function PaidHistory({
  epoch,
  disabled = false,
  onOpen,
  onOpenIntent,
  onSessionRejected,
}: {
  epoch: string;
  disabled?: boolean;
  onOpen: (operation: PaidOperation) => void;
  onOpenIntent?: () => () => boolean;
  onSessionRejected?: () => void;
}) {
  const t = useT();
  const contentId = useId();
  const [expanded, setExpanded] = useState(false);
  const [operations, setOperations] = useState<PaidOperation[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const revision = useRef(0);
  const accountLifetime = useRef(0);
  const invalidate = useCallback(() => {
    revision.current++;
  }, []);
  useLayoutEffect(
    () => () => {
      accountLifetime.current++;
      invalidate();
    },
    [epoch, invalidate],
  );
  useEffect(() => {
    invalidate();
    setOperations(null);
    setHasMore(false);
    setFailed(false);
    setBusy(false);
    setExpanded(false);
  }, [epoch, invalidate]);
  useLayoutEffect(() => {
    if (!disabled || !busy) return;
    invalidate();
    if (operations === null) setExpanded(false);
    setBusy(false);
  }, [disabled, busy, operations, invalidate]);

  const load = async (operationId?: string, more = false) => {
    const isOpenCurrent = operationId ? onOpenIntent?.() : undefined;
    const ticket = ++revision.current;
    const lifetime = accountLifetime.current;
    setBusy(true);
    setFailed(false);
    try {
      const response = (await sendViewMessage(
        operationId
          ? { type: "PAID_REOPEN", account_epoch: epoch, operation_id: operationId }
          : {
              type: "PAID_HISTORY",
              account_epoch: epoch,
              ...(more
                ? {
                    before: {
                      created_at: operations!.at(-1)!.created_at,
                      operation_id: operations!.at(-1)!.operation_id,
                    },
                  }
                : {}),
            },
        () => ticket === revision.current,
      )) as
        | {
            account_epoch?: string;
            operations?: PaidOperation[];
            operation?: PaidOperation;
          }
        | undefined;
      throwIfBackgroundFailed(response);
      if (ticket !== revision.current) return;
      if (!response || response.account_epoch !== epoch) throw new Error("History unavailable");
      if (operationId) {
        if (response.operation?.status !== "succeeded" || !response.operation.result)
          throw new Error("Result unavailable");
        if (isOpenCurrent && !isOpenCurrent()) return;
        onOpen(response.operation);
        setOperations(null);
        setExpanded(false);
      } else {
        if (!Array.isArray(response.operations)) throw new Error("History unavailable");
        setHasMore(response.operations.length === 50);
        setOperations(more ? [...(operations ?? []), ...response.operations] : response.operations);
      }
    } catch (error) {
      // Closing the list retires its UI update. The dispatched request can
      // still report that this view's session has been rejected.
      if (
        lifetime === accountLifetime.current &&
        onSessionRejected &&
        requiresAccountRecheck(error)
      ) {
        invalidate();
        setBusy(false);
        setOperations(null);
        setHasMore(false);
        setExpanded(false);
        onSessionRejected();
      } else if (ticket === revision.current) setFailed(true);
    } finally {
      if (ticket === revision.current) setBusy(false);
    }
  };

  return (
    <div className="paid-history">
      <button
        type="button"
        disabled={disabled}
        aria-expanded={expanded}
        aria-controls={contentId}
        onClick={() => {
          if (expanded) {
            invalidate();
            setBusy(false);
            setExpanded(false);
          } else {
            setExpanded(true);
            void load();
          }
        }}
      >
        {t.paidHistory}
      </button>
      <div id={contentId} hidden={!expanded}>
        {operations && (
          <div>
            {!hasMore && operations.filter((op) => op.status === "succeeded").length === 0 && (
              <p role="status">{t.paidHistoryEmpty}</p>
            )}
            <ul>
              {operations
                .filter((op) => op.status === "succeeded")
                .map((op) => (
                  <li key={op.operation_id}>
                    <button
                      type="button"
                      disabled={disabled || busy}
                      onClick={() => void load(op.operation_id)}
                    >
                      {op.original_text.slice(0, 100)}
                    </button>
                  </li>
                ))}
            </ul>
            {hasMore && (
              <button
                type="button"
                disabled={disabled || busy}
                onClick={() => void load(undefined, true)}
              >
                {t.paidHistoryOlder}
              </button>
            )}
          </div>
        )}
        {failed && <p role="status">{t.paidHistoryError}</p>}
      </div>
    </div>
  );
}

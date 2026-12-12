import browser from "webextension-polyfill";

export type PaidContext = "eligible" | "ineligible" | "unavailable";

function fromIncognito(incognito: boolean | undefined): PaidContext {
  if (typeof incognito !== "boolean") return "unavailable";
  return incognito ? "ineligible" : "eligible";
}

/** Resolve the actual sender document, never a payload's privacy assertion. */
export async function resolvePaidContext(
  sender?: browser.Runtime.MessageSender,
  sourceWindowId?: number,
): Promise<PaidContext> {
  if (sender?.tab) return fromIncognito(sender.tab.incognito);
  const documentId = (
    sender as (browser.Runtime.MessageSender & { documentId?: string }) | undefined
  )?.documentId;
  const page = sender?.url?.split(/[?#]/)[0];
  if (
    ![browser.runtime.getURL("popup.html"), browser.runtime.getURL("sidepanel.html")].includes(
      page ?? "",
    )
  )
    return "ineligible";
  if (documentId)
    try {
      const contexts = await browser.runtime.getContexts({ documentIds: [documentId] });
      const matches = contexts.filter(
        (context) =>
          (context as typeof context & { documentId?: string }).documentId === documentId,
      );
      if (matches.length === 1) return fromIncognito(matches[0]?.incognito);
    } catch {
      /* Toolbar popups may have no source document metadata. */
    }
  if (!Number.isInteger(sourceWindowId) || sourceWindowId! < 0) return "unavailable";
  try {
    const window = await browser.windows.get(sourceWindowId!);
    if (window.id === sourceWindowId) return fromIncognito(window.incognito);
  } catch {
    /* The view may retry when its hosting window can be resolved again. */
  }
  return "unavailable";
}

export async function allowsPaidWork(
  sender?: browser.Runtime.MessageSender,
  sourceWindowId?: number,
): Promise<boolean> {
  return (await resolvePaidContext(sender, sourceWindowId)) === "eligible";
}

/** Execute in the actual extension view, not in the service worker's last active window. */
export async function sendViewMessage(
  message: object,
  beforeDispatch?: () => boolean,
): Promise<unknown> {
  let sourceWindowId: number | undefined;
  try {
    const window = await browser.windows.getCurrent();
    if (Number.isInteger(window.id) && window.id! >= 0 && typeof window.incognito === "boolean")
      sourceWindowId = window.id;
  } catch {
    /* No trusted hosting window: background retains installation-only routing. */
  }
  if (beforeDispatch && !beforeDispatch())
    throw new DOMException("Improvement canceled before dispatch", "AbortError");
  return browser.runtime.sendMessage(
    sourceWindowId === undefined ? message : { ...message, source_window_id: sourceWindowId },
  );
}

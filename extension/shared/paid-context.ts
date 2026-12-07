import browser from "webextension-polyfill";

/** Resolve the actual sender document, never a payload's privacy assertion. */
export async function allowsPaidWork(
  sender?: browser.Runtime.MessageSender,
  sourceWindowId?: number,
): Promise<boolean> {
  if (sender?.tab) return sender.tab.incognito === false;
  const documentId = (
    sender as (browser.Runtime.MessageSender & { documentId?: string }) | undefined
  )?.documentId;
  const page = sender?.url?.split(/[?#]/)[0];
  if (
    ![browser.runtime.getURL("popup.html"), browser.runtime.getURL("sidepanel.html")].includes(
      page ?? "",
    )
  )
    return false;
  if (documentId)
    try {
      const contexts = await browser.runtime.getContexts({ documentIds: [documentId] });
      const matches = contexts.filter(
        (context) =>
          (context as typeof context & { documentId?: string }).documentId === documentId,
      );
      if (matches.length === 1) return matches[0]?.incognito === false;
    } catch {
      /* Toolbar popups may have no source document metadata. */
    }
  if (!Number.isInteger(sourceWindowId) || sourceWindowId! < 0) return false;
  try {
    const window = await browser.windows.get(sourceWindowId!);
    return window.id === sourceWindowId && window.incognito === false;
  } catch {
    return false;
  }
}

/** Execute in the actual extension view, not in the service worker's last active window. */
export async function sendViewMessage(message: object): Promise<unknown> {
  try {
    const window = await browser.windows.getCurrent();
    if (Number.isInteger(window.id) && window.id! >= 0 && typeof window.incognito === "boolean")
      return browser.runtime.sendMessage({ ...message, source_window_id: window.id });
  } catch {
    /* No trusted hosting window: background retains installation-only routing. */
  }
  return browser.runtime.sendMessage(message);
}

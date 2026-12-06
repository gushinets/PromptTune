import browser from "webextension-polyfill";

/** Resolve the actual sender document, never a payload's privacy assertion. */
export async function allowsPaidWork(sender?: browser.Runtime.MessageSender): Promise<boolean> {
  if (sender?.tab) return sender.tab.incognito === false;
  const documentId = (
    sender as (browser.Runtime.MessageSender & { documentId?: string }) | undefined
  )?.documentId;
  const page = sender?.url?.split(/[?#]/)[0];
  if (
    !documentId ||
    ![browser.runtime.getURL("popup.html"), browser.runtime.getURL("sidepanel.html")].includes(
      page ?? "",
    )
  )
    return false;
  try {
    const contexts = await browser.runtime.getContexts({ documentIds: [documentId] });
    const matches = contexts.filter(
      (context) => (context as typeof context & { documentId?: string }).documentId === documentId,
    );
    return matches.length === 1 && matches[0]?.incognito === false;
  } catch {
    return false;
  }
}

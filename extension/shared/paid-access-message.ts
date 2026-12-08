import browser from "webextension-polyfill";

/** Shared package-expiry copy for editor toasts and native hotkey feedback. */
export const paidAccessMessages: Record<"en" | "ru", string> = {
  en: "This paid package has ended or is unavailable. Try again to use your current available improvements.",
  ru: "Оплаченный пакет закончился или недоступен. Повторите запрос, чтобы использовать доступные сейчас улучшения.",
};

export function getPaidAccessMessage(): string {
  let language = navigator.language ?? "en";
  try {
    language = browser.i18n.getUILanguage() || language;
  } catch {
    // Fall back to the document locale when the browser API is unavailable.
  }
  return paidAccessMessages[language.startsWith("ru") ? "ru" : "en"];
}

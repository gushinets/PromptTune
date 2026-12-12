import browser from "webextension-polyfill";

/** Shared package-expiry copy for editor toasts and native hotkey feedback. */
export const paidAccessMessages: Record<"en" | "ru", string> = {
  en: "This paid package has ended or is unavailable. Try again to use your current available improvements.",
  ru: "Оплаченный пакет закончился или недоступен. Повторите запрос, чтобы использовать доступные сейчас улучшения.",
};

export const sessionReplacedMessages: Record<"en" | "ru", string> = {
  en: "Your session was refreshed. Try again.",
  ru: "Ваша сессия обновилась. Повторите попытку.",
};

export const paidRecoveryMessages = {
  en: {
    missing:
      "This paid improvement can no longer be retried here. Check your paid improvement history for the original result.",
    window: "Verify the browser window to resume the paid improvement.",
  },
  ru: {
    missing:
      "Повтор здесь больше недоступен. Проверьте исходный результат в истории платных улучшений.",
    window: "Проверьте окно браузера, чтобы продолжить платное улучшение.",
  },
};

function getLanguage(): "en" | "ru" {
  let language = navigator.language ?? "en";
  try {
    language = browser.i18n.getUILanguage() || language;
  } catch {
    // Fall back to the document locale when the browser API is unavailable.
  }
  return language.startsWith("ru") ? "ru" : "en";
}

export function getPaidAccessMessage(): string {
  return paidAccessMessages[getLanguage()];
}

export function getSessionReplacedMessage(): string {
  return sessionReplacedMessages[getLanguage()];
}

export function getPaidRecoveryMessage(reason: "missing" | "window"): string {
  return paidRecoveryMessages[getLanguage()][reason];
}

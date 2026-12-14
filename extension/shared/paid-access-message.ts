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

export const paidHotkeyMessages = {
  en: {
    sessionRejected: "Your Portal session has expired. Sign in again in PromptTune.",
    packageUnavailable: "The paid package is unavailable right now. Try again later.",
    serviceUnavailable:
      "The service is temporarily unavailable. Please try again in a few minutes.",
    networkFailure: "Check your internet and try again.",
  },
  ru: {
    sessionRejected: "Сессия Портала истекла. Войдите снова в расширении PromptTune.",
    packageUnavailable: "Сейчас не удалось проверить платный пакет. Повторите попытку позже.",
    serviceUnavailable: "Сервис временно недоступен. Попробуйте снова через несколько минут.",
    networkFailure: "Проверьте интернет-соединение и попробуйте снова.",
  },
};

export const paidRecoveryMessages = {
  en: {
    missing:
      "This paid improvement can no longer be retried here. Check your paid improvement history for the original result.",
    window: "Verify the browser window to resume the paid improvement.",
    terminal:
      "The previous paid improvement ended without a result. Try again to start a new improvement.",
  },
  ru: {
    missing:
      "Повтор здесь больше недоступен. Проверьте исходный результат в истории платных улучшений.",
    window: "Проверьте окно браузера, чтобы продолжить платное улучшение.",
    terminal:
      "Предыдущее платное улучшение завершилось без результата. Повторите попытку, чтобы запустить новое улучшение.",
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

export function getPaidHotkeyMessage(reason: keyof typeof paidHotkeyMessages.en): string {
  return paidHotkeyMessages[getLanguage()][reason];
}

export function getPaidRecoveryMessage(reason: "missing" | "window" | "terminal"): string {
  return paidRecoveryMessages[getLanguage()][reason];
}

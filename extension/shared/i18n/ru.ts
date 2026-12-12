import {
  paidAccessMessages,
  paidRecoveryMessages,
  sessionReplacedMessages,
} from "../paid-access-message";
import type { ImproveGoal } from "../types";
import { formatCharacterCount } from "../prompt-length";
import type { TranslationKeys } from "./en";

export const ru: TranslationKeys = {
  paidQuotaExhausted: "Оплаченные улучшения закончились. Пополните пакет, чтобы продолжить.",
  paidHistory: "История оплаченных улучшений",
  paidHistoryOlder: "Более ранние результаты",
  paidHistoryEmpty: "Завершённых оплаченных улучшений пока нет.",
  paidHistoryError: "Не удалось загрузить результаты. Повторите попытку.",
  accountInitError: "Не удалось подготовить аккаунт. Повторите попытку, чтобы открыть редактор.",
  accountSignIn: "Войти",
  accountSignOut: "Выйти",
  accountGuest: "Гость",
  accountIdentity: (id: string) => `Аккаунт: ${id}`,
  packageBuy: "Купить пакет Prompt Optimizer",
  packagePurchaseError: "Не удалось открыть портал. Попробуйте ещё раз.",
  packagePurchaseContextUnavailable: "Не удалось проверить окно браузера для покупки.",
  packagePurchaseRetry: "Проверить доступность покупки",
  packageNotChecked: "Платный пакет сейчас проверить нельзя. Гостевой лимит доступен отдельно.",
  packageNoPackage: "Купленного пакета нет. Гостевой лимит доступен отдельно.",
  packageContextIneligible:
    "В этом контексте доступен только лимит установки. Откройте обычное окно браузера, чтобы использовать платный пакет.",
  packageChecking: "Проверяем пакет…",
  packageUnavailable: "Данные пакета недоступны. Проверьте ещё раз.",
  packageBalance: (remaining: number, total: number) =>
    `Доступно: ${remaining} · Куплено: ${total} улучшений`,
  packageReserved: (n: number) => `Временно зарезервировано: ${n}`,
  packageGuestBonus:
    "Бесплатный бонус за email увеличивает гостевой лимит. Платный пакет покупается отдельно в портале.",
  accountSignedIn: "Аккаунт портала",
  accountPending: "Выполняется вход…",
  accountSignInAgain: "Войти повторно",
  accountError: "Вход отменён или недоступен.",
  accountLogoutError: "Не удалось выйти. Повторите попытку.",
  accountGuestContinue: "Можно продолжить в гостевом режиме.",
  accountReauthRequired: "Требуется повторный вход",
  accountUnavailable: "Аккаунт временно недоступен",
  accountRetry: "Повторить",
  accountRefresh: "Обновить",

  returnToResult: "Вернуться к результату",
  quotaPending: "Улучшения ещё обрабатываются. Остаток обновится после завершения запросов.",
  emailBonusAlreadyClaimed:
    "Бонус за этот email уже был получен. Дополнительные улучшения не начислены.",
  emailBonusTitle: "Получить ещё 50 улучшений?",
  emailBonusConsent:
    "Разрешаю PromptOptimizer передать мой email и идентификатор установки на свой сервер для проверки адреса, начисления бонуса и защиты от повторного начисления. Это необязательно; разрешение можно отключить здесь.",
  emailBonusConsentRequired: "Разреши передачу email, чтобы запросить или подтвердить код.",
  quotaReturnToTab: "Вернуться в исходную вкладку",
  quotaAvailable: (remaining: number) => `Доступно улучшений: ${remaining}.`,
  emailBonusDescription: "Оставь email и получи ещё 50 бесплатных улучшений PromptOptimizer",
  emailBonusRequest: "Получить еще 50 улучшений",
  emailBonusCodeTitle: "Подтверди email",
  emailBonusCodeDescription: "Введи шестизначный код из письма. Он действует 10 минут.",
  emailBonusConfirm: "Подтвердить email",
  emailBonusResend: "Отправить новый код",
  emailBonusChange: "Изменить email",
  emailBonusClose: "Вернуться к результату и библиотеке",
  emailBonusPending: "Подожди…",
  emailBonusSent: "Новый код отправлен",
  emailBonusCodeLabel: "Код подтверждения",
  quotaRenewal: (date: string) => `Снова будут доступны 50 бесплатных улучшений: ${date}.`,
  quotaTemporary: "Слишком много запросов. Попробуй чуть позже.",

  modeShortAi: "AI",
  modeShortContent: "Контент",
  btnCancel: "Отменить",
  btnEditOriginal: "Изменить оригинал",
  btnNew: "Новый",
  processingTitle: "Улучшаем промпт…",
  processingWaiting: "Ожидаем улучшенный промпт. Этапы иллюстрируют процесс оптимизации.",
  processingStepIntent: "Анализ намерения",
  processingStepContext: "Уточнение роли и контекста",
  processingStepStructure: "Структурирование вывода",
  processingStepConstraints: "Проверка ограничений",
  insertHint: "Вставить напрямую в поле ввода нейросети",
  errorCopyMessage: "Не удалось скопировать промпт. Выделите результат и скопируйте его вручную.",
  errorNoEditableField:
    "Не найдено подходящее поле. Откройте чат с нейросетью и выберите поле ввода промпта.",
  goalHint: (goal: ImproveGoal) =>
    ({
      general: "Универсальная структура: роль, задача, контекст, формат.",
      chatgpt: "Чёткие инструкции и пошаговый формат ответа.",
      claude: "Разделение контекста, задачи и требований к ответу Claude.",
      perplexity: "Требования к источникам и актуальности данных.",
      structured: "Markdown-секции и предсказуемая структура ответа.",
      deep_research: "План исследования, источники и уровень уверенности.",
      seo_article: "Промпт для SEO-статьи со структурой и ключевыми словами.",
      product_description: "Промпт с акцентом на ценность, преимущества и детали товара.",
      ad_copy: "Промпт для рекламного текста с понятным призывом к действию.",
      email: "Промпт для письма с аудиторией, целью и следующим шагом.",
      landing_page: "Промпт для лендинга с оффером и доказательствами.",
    })[goal] ?? "",

  // Header
  appName: "PromptOptimizer",
  modeBadgeAi: "AI режим",
  modeBadgeContent: "Контент",
  settingsOpen: "Открыть настройки",
  settingsTitle: "Настройки",
  settingsClose: "Закрыть настройки",
  settingsModeHint: "Выберите основной сценарий работы. Это можно поменять в любой момент.",
  settingsModeRequiredTitle: "Выберите режим для продолжения",
  settingsModeRequiredSubtitle: "Установите режим в настройках, чтобы получить нужные пресеты.",
  rateLimitUnlimited: "Без лимита",
  rateLimitLoading: "Загрузка...",
  rateLimitRetry: "Повторить проверку лимитов",
  rateLimitUnavailable: "Лимиты недоступны",
  rateLimitToday: (remaining: number, total: number) =>
    total > 0 ? `${remaining}/${total} в этом месяце` : `${remaining} в этом месяце`,
  tooltipLoading: "Загружаем ваш месячный баланс бесплатных улучшений.",
  tooltipUnavailable:
    "Не удалось загрузить баланс. Улучшения работают, следующий успешный запрос обновит счётчик.",
  tooltipRemaining: (remaining: number, total: number) =>
    total > 0 ? `${remaining} бесплатных` : String(remaining),
  tooltipImprovementsLeft: "улучшений осталось в этом месяце",
  tooltipDailyLimit: (total: number) => `Месячный пакет: ${total}. `,
  tooltipResets: "Обновляется ежемесячно в полночь по Москве.",
  tooltipUpgrade: "Перейти на безлимит",

  // Layout toggle
  switchToSidebar: "Открыть как панель",
  switchToPopup: "Закрыть панель (нажмите на иконку расширения для попапа)",

  // Tabs
  tabImprove: "Улучшить",
  tabLibrary: "Библиотека",

  // Improve tab
  exhaustedTitle: "Бесплатные улучшения закончились.",
  btnUpgrade: "Перейти на безлимит",
  proComingSoonTitle: "Pro скоро",
  proComingSoonSubtitle: "Платные планы и waitlist пока не открыты.",

  // PromptForm
  modeLabel: "Режим",
  modeAi: "AI промпты",
  modeContent: "Маркетинговый контент",
  onboardingTitle: "Выберите режим",
  onboardingSubtitle: "Позже его можно изменить ниже в настройках.",
  onboardingAiTitle: "Я работаю с AI-промптами",
  onboardingAiDescription:
    "Оптимизация под модели: ChatGPT, Claude и сценарии глубокого исследования.",
  onboardingContentTitle: "Я создаю маркетинговый контент",
  onboardingContentDescription:
    "Оптимизация под результат: SEO, карточки товара, рекламу, email и лендинги.",
  labelOriginalPrompt: "Исходный промпт",
  labelImprovedPrompt: "Улучшенный промпт",
  placeholderOriginal: "например, Напиши письмо клиенту, который не ответил на мой запрос...",
  placeholderImproved: "Улучшенная версия появится здесь...",
  goalLabel: "Цель улучшения",
  goalGeneral: "Общее",
  goalChatgpt: "ChatGPT",
  goalClaude: "Claude",
  goalPerplexity: "Perplexity",
  goalStructured: "Структура",
  goalDeepResearch: "Исследование",
  goalSeoArticle: "SEO статья",
  goalProductDescription: "Описание товара",
  goalAdCopy: "Рекламный текст",
  goalEmail: "Email",
  goalLandingPage: "Лендинг",
  btnImprove: "Улучшить",
  btnImproving: "Улучшаем...",
  improveHint: "✦ Промпт оптимизирован по ясности, конкретности и структуре",
  whyItChanged: "Почему это изменилось",

  // ActionBar
  btnCopy: "Копировать",
  btnCopied: "Скопировано!",
  btnInsert: "Вставить",
  btnInserted: "Вставлено!",
  btnSaveToLibrary: "Сохранить в библиотеку",
  btnSaveShort: "Сохранить",
  btnSaved: "Сохранено!",

  // LibraryItem
  siteGeneral: "Общее",
  libraryExpand: "Читать полностью",
  libraryCollapse: "Свернуть",
  labelOriginal: "Исходный:",
  labelImproved: "Улучшенный:",
  timeJustNow: "Только что",
  timeMinsAgo: (m: number) => `${m} мин. назад`,
  timeHoursAgo: (h: number) => `${h} ч. назад`,
  timeYesterday: "Вчера",
  timeDaysAgo: (d: number) => `${d} дн. назад`,
  timeMonthsAgo: (mo: number) => `${mo} мес. назад`,
  titleCopy: "Копировать улучшенный промпт",
  titleCopied: "Скопировано!",
  titleDelete: "Удалить",

  // ErrorToast
  errorTitleRateLimit: "Лимит запросов исчерпан.",
  errorTitleAuth: "Неверный логин.",
  errorTitleNetwork: "Нет соединения.",
  errorTitleGeneric: "Ошибка",
  btnRetry: "Повторить",
  ariaLabelDismiss: "Закрыть",

  // Library
  emptyStateNoPrompts: "Сохранённых промптов пока нет.",
  emptyStateNoResults: "Промпты не найдены.",
  storagePromptSingular: "промпт",
  storagePromptPlural: "промптов",
  storageUsed: "использовано",

  // RatingBar
  ratingLabel: "Оцените нас",
  ariaLabelRateStar: (star: number) =>
    `Оценить на ${star} ${star === 1 ? "звезду" : star < 5 ? "звезды" : "звёзд"}`,

  // SearchBar
  searchPlaceholder: "Поиск промптов...",

  // SiteIcons
  openAndPasteLabel: "Открыть и вставить",
  openAndPasteTitle: (site: string) => `Открыть и вставить в ${site}`,

  // Errors
  errorPaidAccessMessage: paidAccessMessages.ru,
  errorSessionReplaced: sessionReplacedMessages.ru,
  errorPaidRecoveryMissing: paidRecoveryMessages.ru.missing,
  errorPaidRecoveryWindow: paidRecoveryMessages.ru.window,
  errorPaidRecoveryTerminal: paidRecoveryMessages.ru.terminal,
  checkPaidRecoveryWindow: "Проверить окно браузера",
  errorAuthMessage: "Ваш логин недействителен. Обновите или переустановите расширение.",
  errorNetworkMessage: "Проверьте интернет-соединение и попробуйте снова.",
  errorServiceUnavailable: "Сервис временно недоступен. Попробуйте снова через несколько минут.",
  errorRateLimitMessage: (total: number) =>
    `Вы использовали все ${total.toLocaleString()} улучшений в этом месяце.`,
  errorGenericFallback: "Что-то пошло не так. Попробуйте снова.",
  errorInputTooLong: (max: number) =>
    `Текст слишком длинный (максимум ${formatCharacterCount(max)} символов). Сократите его или разделите на части.`,
  errorLibraryStorageMessage:
    "Не удалось сохранить промпт на устройстве. Освободите место в хранилище расширения и попробуйте снова.",
  errorSidePanelMessage:
    "Не удалось открыть боковую панель. Исходная вкладка могла закрыться или браузер не поддерживает панель. Ваш промпт остался в этом окне.",
  privateSelectionUnavailable:
    "Улучшение выделенного текста из приватного окна не поддерживается. Выделенный текст не сохранён и не передан в оптимизатор.",
  errorSelectionUnavailable:
    "Не удалось загрузить выделенный текст. Закройте это окно и выделите текст снова или введите новый запрос здесь.",
  errorSourceSessionEnded:
    "Исходная сессия браузера завершена. Скопируйте результат или начните новый промпт для вставки на текущую страницу.",
  errorPanelTransferPreserved:
    "Не удалось передать новый промпт. В панели осталась предыдущая сессия; новый промпт доступен в исходном окне оптимизатора.",
  errorPanelReadMessage:
    "Не удалось загрузить переданный промпт. Повторите попытку до истечения срока передачи.",
  errorEmptyResponse: "Бэкенд вернул пустой улучшенный промпт.",
};

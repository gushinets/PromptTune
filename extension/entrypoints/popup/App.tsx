import { useAccountEpoch } from "@shared/account-boundary";
import { countPromptCharacters, parseInputLengthError } from "@shared/prompt-length";
import { useState, useEffect, useCallback, useMemo, useRef, type FocusEvent } from "react";
import browser from "webextension-polyfill";
import { EmailBonusModal } from "./components/EmailBonusModal";
import { QuotaOnlyWindow } from "./QuotaOnlyWindow";
import { PromptForm } from "./components/PromptForm";
import { ProcessingScreen } from "./components/ProcessingScreen";
import { OptimizerResult } from "./components/OptimizerResult";
import { ActionBar } from "./components/ActionBar";
import { SiteIcons } from "./components/SiteIcons";
import { AccountControl, type AccountControlHandle } from "./components/AccountControl";
import { sendViewMessage } from "@shared/paid-context";
import { acknowledgePaidResult, acknowledgePaidHistory } from "@shared/paid-result";
import { getResultQuotaSource } from "@shared/result-quota-source";
import { compareInstant } from "@shared/instant";
import { Library } from "./components/Library";
import { ErrorToast } from "./components/ErrorToast";
import { RatingBar } from "./components/RatingBar";
import {
  type PopupSessionDraft,
  getPopupPaidHistoryReceipt,
  compactPopupPaidHistoryDelivery,
  type CompactPaidHistoryDelivery,
  getAll,
  LibraryStorageError,
  save,
  getInstallationId,
  getAudienceMode,
  getPopupSessionDraft,
  setAudienceMode,
  setPopupSessionDraft,
  preferPopupSessionDraft,
} from "@shared/storage";
import { FEATURES, BACKEND_MODE, DEFAULT_PROMPT_INPUT_MAX_CHARS } from "@shared/constants";
import { apiClient, ApiError } from "@shared/api-client";
import {
  requiresPackageRecheck,
  hasVerifiedPaidAbsence,
  requiresAccountRecheck,
  PortalSessionReplacedError,
  getPaidRecoveryKey,
  requiresPaidContext,
} from "@shared/api-error";
import { assertAccountEpoch, withPortalAccountLock } from "@shared/portal-session";
import { backgroundPaidContextIneligible, throwIfBackgroundFailed } from "@shared/background-error";
import {
  canOfferInstallationEmailBonus,
  describeUnexpectedBackgroundResponse,
  extractImproveResponse,
  extractRateLimitResponse,
  isPeriodQuotaExhausted,
} from "@shared/response-utils";
import { useT } from "@shared/i18n";
import { isOptimizerRequestContext } from "@shared/goal-options";
import { createImproveOwner, type ImproveOwner } from "@shared/improve-owner";
import { trackEvent } from "@shared/analytics";
import type {
  RateLimitInfo,
  AiImproveGoal,
  AudienceMode,
  ImproveGoal,
  PromptInputLimit,
  OptimizerRequestContext,
  ImproveResponse,
  PaidHistoryReceipt,
} from "@shared/types";

import { resolveBrowserTarget } from "@shared/browser-target";
import { getSelectionSessionId, type PromptSelection } from "@shared/selection";

const RATE_LIMIT_TOOLTIP_ID = "rate-limit-tooltip";
const SUPPORTED_AI_SITE_HOSTS = ["chatgpt.com", "claude.ai", "perplexity.ai"] as const;

function emailIdentity(email: string | null | undefined): string | undefined {
  if (!email) return undefined;
  const original = email.trim();
  const normalized = original.toLowerCase().normalize("NFC");
  const separator = original.lastIndexOf("@");
  if (separator < 0) return normalized;
  try {
    // Normalize the original domain before lowercasing: Unicode lowercase
    // can introduce a final sigma that IDNA would otherwise map to sigma.
    const domain = new URL(`https://${original.slice(separator + 1)}`).hostname;
    return `${original.slice(0, separator).toLowerCase().normalize("NFC")}@${domain}`;
  } catch {
    return normalized;
  }
}

function sameEmailChallenge(left: RateLimitInfo | null, right: RateLimitInfo): boolean {
  const deadlineOrder = compareInstant(left?.verification_resend_at, right.verification_resend_at);
  return (
    left !== null &&
    emailIdentity(left.email) === emailIdentity(right.email) &&
    (deadlineOrder !== "unknown"
      ? deadlineOrder === 0
      : left.verification_resend_at === right.verification_resend_at)
  );
}

function isSupportedAiSiteHost(hostname: string): boolean {
  return SUPPORTED_AI_SITE_HOSTS.some(
    (supportedHost) => hostname === supportedHost || hostname.endsWith(`.${supportedHost}`),
  );
}

function detectAiGoalFromUrl(rawUrl: string | undefined): AiImproveGoal {
  if (!rawUrl) return "general";
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (!isSupportedAiSiteHost(host)) return "general";
    if (host === "chatgpt.com" || host.endsWith(".chatgpt.com")) return "chatgpt";
    if (host === "claude.ai" || host.endsWith(".claude.ai")) return "claude";
    if (host === "perplexity.ai" || host.endsWith(".perplexity.ai")) return "perplexity";
  } catch {
    // Ignore malformed tab URLs.
  }
  return "general";
}

function getSupportedSiteHostname(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const hostname = new URL(rawUrl).hostname.toLowerCase();
    return isSupportedAiSiteHost(hostname) ? hostname : undefined;
  } catch {
    return undefined;
  }
}

function defaultGoalForMode(mode: AudienceMode, detectedAiGoal: AiImproveGoal): ImproveGoal {
  if (mode === "content") return "general";
  return detectedAiGoal;
}

type TabId = "improve" | "library";
type LimitsLookupMode = "full" | "installation" | "account-recovery" | "package-refresh";
type EmailOffer = boolean | (() => boolean);

/** The mode this UI is rendered in — affects layout toggle behaviour. */
export type ViewMode = "popup" | "sidepanel";

export interface ErrorInfo {
  type: "rate-limit" | "network" | "auth" | "paid-access" | "generic";
  message: string;
  retryImproveKey?: string;
  paidRecoveryKey?: string;
  requirePaidContext?: boolean;
  awaitingPaidQuota?: boolean;
}

const APP_ICON_SRC = browser.runtime.getURL("icon-32.png");

function LayoutSidebarRightIcon({
  className,
  mirrored = false,
}: {
  className?: string;
  mirrored?: boolean;
}) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      style={mirrored ? { transform: "scaleX(-1)" } : undefined}
    >
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M15 4v16" />
    </svg>
  );
}

interface AppProps {
  /** Whether the App is rendered inside the Chrome side panel. Defaults to false (popup). */
  viewMode?: ViewMode;
  initialSelection?: PromptSelection;
  initialDraft?: PopupSessionDraft;
  initialQuota?: RateLimitInfo;
  initialQuotaAccountEpoch?: string;
  quotaOnly?: boolean;
  quotaReturnTarget?: { tabId: number; sessionId: string };
}

export function App(props: AppProps) {
  const epoch = useAccountEpoch();
  const paidQuotaLaunch = new URLSearchParams(window.location.search).get("paidQuota") === "1";
  const staleQuotaHandoff =
    epoch !== undefined && props.initialQuota && (props.initialQuotaAccountEpoch ?? "") !== epoch;
  if (
    epoch !== undefined &&
    ((props.initialDraft && (props.initialDraft.accountEpoch ?? "") !== epoch) ||
      (props.initialSelection && (props.initialSelection.accountEpoch ?? "") !== epoch))
  ) {
    props = {
      ...props,
      initialDraft: undefined,
      initialSelection: undefined,
      initialQuota: undefined,
    };
  }
  if (staleQuotaHandoff) {
    props = { ...props, initialQuota: undefined, initialQuotaAccountEpoch: undefined };
  }
  if (props.quotaOnly)
    return (
      <QuotaOnlyWindow
        initialQuota={props.initialQuota}
        returnTarget={props.quotaReturnTarget}
        offerOnLaunch={!paidQuotaLaunch && !staleQuotaHandoff}
      />
    );
  return <OptimizerApp {...props} paidQuotaLaunch={paidQuotaLaunch} />;
}

/** Shared optimizer UI; a selected session keeps its source tab across surface changes. */
function OptimizerApp({
  viewMode = "popup",
  initialSelection,
  initialDraft,
  initialQuota,
  quotaReturnTarget,
  paidQuotaLaunch,
}: AppProps & { paidQuotaLaunch: boolean }) {
  const t = useT();
  const viewEpoch = useAccountEpoch();
  const [accountEpoch] = useState(() =>
    initialDraft
      ? (initialDraft.accountEpoch ?? "")
      : initialSelection
        ? (initialSelection.accountEpoch ?? "")
        : viewEpoch,
  );
  const [initialQuotaSnapshot] = useState(initialQuota);
  const [isSelectionLaunch] = useState(
    () => viewMode === "popup" && new URLSearchParams(window.location.search).has("selection"),
  );
  const selectionLaunchFailed = isSelectionLaunch && !initialSelection && !initialDraft;
  const [saveOnEditOnly, setSaveOnEditOnly] = useState(initialDraft?.saveOnEditOnly ?? false);
  const maySaveSelectionDraftRef = useRef(!selectionLaunchFailed);
  const [draftSessionId, setDraftSessionId] = useState(
    () =>
      initialSelection?.draftSessionId ??
      initialDraft?.draftSessionId ??
      (viewMode === "popup" ? getSelectionSessionId(window.location.search) : undefined) ??
      crypto.randomUUID(),
  );
  const [draftCreatedAt, setDraftCreatedAt] = useState(
    () => initialSelection?.draftCreatedAt ?? initialDraft?.draftCreatedAt ?? Date.now(),
  );
  const [activeTab, setActiveTab] = useState<TabId>("improve");
  const [original, setOriginal] = useState(initialSelection?.text ?? "");
  const [sourceTabId, setSourceTabId] = useState(
    initialSelection?.sourceTabId ?? initialDraft?.sourceTabId,
  );
  const [sourceSessionId, setSourceSessionId] = useState(
    initialSelection?.sourceSessionId ?? initialDraft?.sourceSessionId,
  );
  const [surfaceTarget, setSurfaceTarget] = useState(quotaReturnTarget);
  // A standalone window's target survives New independently of the current prompt binding.
  const [standaloneTarget, setStandaloneTarget] = useState<PopupSessionDraft["standaloneTarget"]>(
    () =>
      initialSelection?.sourceTabId !== undefined
        ? { tabId: initialSelection.sourceTabId, sessionId: initialSelection.sourceSessionId }
        : (initialDraft?.standaloneTarget ??
          (isSelectionLaunch && initialDraft?.sourceTabId !== undefined
            ? { tabId: initialDraft.sourceTabId, sessionId: initialDraft.sourceSessionId }
            : undefined)),
  );
  const isStandaloneWindow =
    isSelectionLaunch || initialSelection !== undefined || surfaceTarget !== undefined;
  // A quota launch may borrow the current tab for an unbound toolbar result. Keep that
  // window target out of sessionDraft so later launches choose their own fallback.
  const windowTarget = standaloneTarget ?? surfaceTarget;
  const targetTabId = sourceTabId ?? (isStandaloneWindow ? windowTarget?.tabId : undefined);
  const targetSessionId =
    sourceTabId !== undefined
      ? sourceSessionId
      : isStandaloneWindow
        ? windowTarget?.sessionId
        : undefined;
  const [promptInputMaxChars, setPromptInputMaxChars] = useState<number>(
    DEFAULT_PROMPT_INPUT_MAX_CHARS,
  );

  const hasAuthoritativeInputLimitRef = useRef(false);
  const inputLimitRevisionRef = useRef(0);
  const saveInFlightRef = useRef(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (BACKEND_MODE !== "fastapi") return;
    let active = true;
    let pending = false;
    const refreshInputLimit = async () => {
      if (pending) return;
      pending = true;
      const revision = ++inputLimitRevisionRef.current;
      try {
        const response = await browser.runtime.sendMessage({ type: "GET_PROMPT_LIMIT" });
        const info = response as Partial<PromptInputLimit> | undefined;
        const limit = info?.max_chars;
        if (
          active &&
          revision === inputLimitRevisionRef.current &&
          typeof limit === "number" &&
          Number.isSafeInteger(limit) &&
          limit > 0
        ) {
          const fallback = info?.fallback !== false;
          if (fallback && hasAuthoritativeInputLimitRef.current) return;
          if (!fallback) hasAuthoritativeInputLimitRef.current = true;
          setPromptInputMaxChars(limit);
        }
      } catch {
        // Keep the current limit until the next activation.
      } finally {
        pending = false;
      }
    };
    const handleFocus = () => {
      void refreshInputLimit();
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") void refreshInputLimit();
    };
    void refreshInputLimit();
    window.addEventListener("focus", handleFocus);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      active = false;
      window.removeEventListener("focus", handleFocus);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, []);

  const isOriginalOverLimit = useMemo(
    () => BACKEND_MODE === "fastapi" && countPromptCharacters(original) > promptInputMaxChars,
    [original, promptInputMaxChars],
  );

  const [improved, setImproved] = useState("");
  const [changes, setChanges] = useState<string[]>([]);
  const [audienceMode, setAudienceModeState] = useState<AudienceMode | null>(null);
  const [modeReady, setModeReady] = useState(false);
  const [goal, setGoal] = useState<ImproveGoal>("general");
  const [processingContext, setProcessingContext] = useState<OptimizerRequestContext | null>(null);
  const [resultContext, setResultContext] = useState<OptimizerRequestContext | null>(null);
  const [loading, setLoading] = useState(false);
  const [layoutTransition, setLayoutTransition] = useState(false);
  const layoutTransitionRef = useRef(false);
  const [editingOriginal, setEditingOriginal] = useState(false);
  const activeRequestRef = useRef<string | null>(null);
  const activeOwnerRef = useRef<ImproveOwner | null>(null);
  const explicitCancellations = useRef(new Map<string, Promise<unknown>>());
  const draftRevision = useRef(0);
  // Result ownership survives navigation and draft edits, but ends when a new
  // attempt starts or the displayed result is removed or replaced.
  const resultRevision = useRef(0);
  const pendingPaidDelivery = useRef<{
    id: string;
    text: string;
    result?: ImproveResponse;
    history?: PaidHistoryReceipt;
    compactHistory?: CompactPaidHistoryDelivery;
    committed?: boolean;
  } | null>(null);
  const [recoverablePaidInput, setRecoverablePaidInput] = useState<{
    input: string;
    key: string;
  } | null>(null);
  const paidRecoveryProbe = useRef<Set<string> | null>(null);
  const retirePaidRecovery = useCallback((key: string) => {
    paidRecoveryProbe.current?.add(key);
    setRecoverablePaidInput((current) => (current?.key === key ? null : current));
  }, []);
  const [error, setError] = useState<ErrorInfo | null>(() =>
    selectionLaunchFailed ? { type: "generic", message: t.errorSelectionUnavailable } : null,
  );
  const latestErrorRef = useRef(error);
  latestErrorRef.current = error;
  const [rateLimit, setRateLimit] = useState(() => ({
    remaining: initialQuotaSnapshot?.remaining ?? initialQuotaSnapshot?.per_day_remaining ?? 0,
    total: initialQuotaSnapshot?.total ?? initialQuotaSnapshot?.per_day_total ?? 0,
  }));
  const [limitsLoaded, setLimitsLoaded] = useState(Boolean(initialQuotaSnapshot));
  const [limitsUnavailable, setLimitsUnavailable] = useState(false);
  const [packageLookup, setPackageLookup] = useState<"checked" | "unavailable" | "absence-only">(
    "checked",
  );
  const packageLookupUnavailable = packageLookup === "unavailable";
  const [paidContextIneligible, setPaidContextIneligible] = useState(
    initialQuotaSnapshot?.paid_context_ineligible,
  );
  const accountControl = useRef<AccountControlHandle>(null);
  const paidContextSequence = useRef({
    dispatched: 0,
    accepted: 0,
    restricted: initialQuotaSnapshot?.paid_context_ineligible === true ? 0 : -1,
  });
  const observePaidContext = useCallback((request: number, ineligible: boolean | undefined) => {
    // Newer window evidence wins even if an earlier request replies first.
    if (typeof ineligible !== "boolean" || request <= paidContextSequence.current.accepted)
      return false;
    paidContextSequence.current.accepted = request;
    if (ineligible) {
      paidContextSequence.current.restricted = request;
      // Retire the click even if a later recovery is committed in the same render.
      accountControl.current?.cancelPendingPurchase();
    }
    setPaidContextIneligible(ineligible);
    return true;
  }, []);
  const beginAccountWindowCheck = useCallback(() => {
    const request = ++paidContextSequence.current.dispatched;
    return (ineligible: boolean) => {
      const wasRestricted =
        paidContextSequence.current.accepted === paidContextSequence.current.restricted;
      return observePaidContext(request, ineligible) && wasRestricted && !ineligible;
    };
  }, [observePaidContext]);
  const [pendingQuotaLookup, setPendingQuotaLookup] = useState<LimitsLookupMode | null>(null);
  const quotaLookupPending = pendingQuotaLookup !== null;
  const [installationQuotaAdvisory, setInstallationQuotaAdvisory] = useState(false);
  const quotaStateRevision = useRef(0);
  const paidBalanceObservation = useRef({ request: 0, package: 0 });
  const packageObservationRevision = useRef(0);
  const packageObservationRequest = useRef(0);
  const recordPackageObservation = useCallback((request = 0) => {
    packageObservationRevision.current++;
    // Independent account invalidation has no limits/Improve dispatch number.
    packageObservationRequest.current = Math.max(packageObservationRequest.current, request);
  }, []);
  const hasNewerPaidBalance = useCallback((request: number) => {
    const balance = paidBalanceObservation.current;
    return (
      balance.request > Math.max(request, paidContextSequence.current.restricted) &&
      balance.package === packageObservationRevision.current
    );
  }, []);
  const quotaRefreshRequest = useRef(0);
  const activeQuotaLookup = useRef<{
    mode: LimitsLookupMode;
    installationOffer?: () => boolean;
    paidRequest: number;
  } | null>(null);
  const quotaObservedRequest = useRef(0);
  const quotaMutationVersion = useRef(0);
  const markPackageLookupUnavailable = useCallback(
    (request: number) => {
      // Revoke package proof without fencing a request that only reads installation quota.
      if (activeQuotaLookup.current?.mode !== "installation") quotaMutationVersion.current++;
      quotaStateRevision.current++;
      recordPackageObservation(request);
      // Recovery may commit before this outage is rendered.
      accountControl.current?.cancelPendingPurchase();
      setPackageLookup("unavailable");
    },
    [recordPackageObservation],
  );
  const [libraryCount, setLibraryCount] = useState(0);
  const [showTooltip, setShowTooltip] = useState(false);
  const startQuotaLookup = useCallback((mode: LimitsLookupMode, offer?: () => boolean) => {
    const request = ++quotaRefreshRequest.current;
    const version = quotaMutationVersion.current;
    const previousOffer = activeQuotaLookup.current?.installationOffer;
    const installationOffer =
      mode === "installation" ? (offer ?? previousOffer ?? (() => false)) : previousOffer;
    const lookup = { mode, installationOffer, paidRequest: 0 };
    activeQuotaLookup.current = lookup;
    const isLatest = () => request === quotaRefreshRequest.current;
    setPendingQuotaLookup(mode);
    return {
      isLatest,
      isCurrent: () => isLatest() && version === quotaMutationVersion.current,
      installationOffer,
      recordPaidDispatch: (request: number) => {
        lookup.paidRequest = request;
      },
      finish: () => {
        if (isLatest()) {
          activeQuotaLookup.current = null;
          setPendingQuotaLookup(null);
        }
      },
    };
  }, []);
  const [quotaInfo, setQuotaInfo] = useState<RateLimitInfo | null>(initialQuotaSnapshot ?? null);
  const quotaSnapshot = useRef<RateLimitInfo | null>(initialQuotaSnapshot ?? null);
  const accountQuotaRecoveryNeeded = useRef(false);
  const accountSessionRevision = useRef(0);
  const handleAccountStatusUnavailable = useCallback(
    (knownAccount: boolean) => {
      accountQuotaRecoveryNeeded.current = true;
      accountSessionRevision.current++;
      // Fence paid proof without discarding an independent installation read in flight.
      recordPackageObservation();
      quotaStateRevision.current++;
      setPackageLookup("unavailable");
      const current = quotaSnapshot.current;
      if (knownAccount || current?.quota_source === "paid" || current?.paid_access_status)
        setInstallationQuotaAdvisory(true);
    },
    [recordPackageObservation],
  );
  const recheckAccountStatus = useCallback(() => {
    accountControl.current?.recheckSession();
  }, []);
  // An unseeded hotkey offer belongs to this launch, independently of draft restoration.
  const pendingLaunchEmailOffer = useRef(
    !paidQuotaLaunch &&
      !selectionLaunchFailed &&
      !initialQuotaSnapshot &&
      new URLSearchParams(window.location.search).get("quota") === "1",
  );
  const [showEmailBonus, setShowEmailBonus] = useState(
    () =>
      BACKEND_MODE === "fastapi" &&
      !paidQuotaLaunch &&
      Boolean(initialQuotaSnapshot && canOfferInstallationEmailBonus(initialQuotaSnapshot)),
  );
  const automaticEmailChallenge = useRef(showEmailBonus ? (initialQuotaSnapshot ?? null) : null);
  // Resumed or engaged challenges survive routine allowance refreshes. An
  // untouched automatic exhaustion offer disappears when capacity returns.
  const explicitEmailBonus = useRef<{
    challenge: RateLimitInfo | null;
    sendState: "idle" | "sending" | "sent" | "failed";
    requestedEmail?: string;
    stage: "email" | "code";
  } | null>(null);
  const emailSendIntent = useRef<{
    editor: NonNullable<typeof explicitEmailBonus.current>;
    request: number;
    email: string;
    submitted: RateLimitInfo | null;
    observed: RateLimitInfo | null;
  } | null>(null);
  type EmailSendIntent = NonNullable<typeof emailSendIntent.current>;
  const unsettledEmailSends = useRef(new Set<EmailSendIntent>());
  const failedEmailSends = useRef(
    new Map<number, Pick<EmailSendIntent, "request" | "email" | "observed">>(),
  );
  const retireFailedEmailSends = useCallback((acceptedRequest: number) => {
    for (const request of failedEmailSends.current.keys())
      if (request <= acceptedRequest) failedEmailSends.current.delete(request);
  }, []);
  const engageEmailBonus = (stage?: "email" | "code") => {
    pendingLaunchEmailOffer.current = false;
    automaticEmailChallenge.current = null;
    const editor = (explicitEmailBonus.current ??= {
      challenge: quotaSnapshot.current,
      sendState: "idle",
      stage: stage ?? (quotaSnapshot.current?.verification_pending ? "code" : "email"),
    });
    if (stage) {
      if (stage === "email" && editor.stage !== stage) editor.sendState = "idle";
      editor.stage = stage;
    }
  };
  const openEmailBonus = () => {
    engageEmailBonus();
    setShowEmailBonus(true);
  };
  const closeEmailBonus = useCallback(() => {
    pendingLaunchEmailOffer.current = false;
    explicitEmailBonus.current = null;
    automaticEmailChallenge.current = null;
    setShowEmailBonus(false);
  }, []);
  const [emailBonusNotice, setEmailBonusNotice] = useState(false);
  const pendingPaidRefusal = useRef<ErrorInfo | null>(null);
  const pendingEmailQuotaErrors = useRef(new Set<ErrorInfo>());
  const resolveEmailQuotaError = useCallback((info: RateLimitInfo | null) => {
    if (
      pendingEmailQuotaErrors.current.size &&
      info &&
      (info.remaining ?? info.per_day_remaining) > 0
    ) {
      const owned = new Set(pendingEmailQuotaErrors.current);
      pendingEmailQuotaErrors.current.clear();
      setError((current) => (current && owned.has(current) ? null : current));
    }
  }, []);
  const reconcileEmailForm = useCallback(
    (info: RateLimitInfo, producingIntent?: EmailSendIntent | null) => {
      const editor = explicitEmailBonus.current;
      const matchesIntent = (candidate: EmailSendIntent) =>
        (info.verification_pending === true || info.verification_pending === false) &&
        info.quota_source !== "paid" &&
        !info.bonus_claimed &&
        !info.email_verified &&
        emailIdentity(info.email) === candidate.email &&
        (!candidate.observed || sameEmailChallenge(candidate.observed, info));
      // A post-delivery snapshot can describe a later send, even to the same
      // address. Prefer its producer only while the entire known challenge
      // identity matches; otherwise use guarded observation matching.
      const intent =
        producingIntent && matchesIntent(producingIntent)
          ? producingIntent
          : [...unsettledEmailSends.current].find(matchesIntent);
      // A lookup and a send reply publish the same challenge metadata. Keep all
      // unsettled owners, including dismissed editors, until delivery settles so
      // either publication can advance a newer draft's baseline without changing
      // that draft's address, busy state or delivery error. An accepted code form
      // already owns its challenge and must retire when another send replaces it.
      if (intent) {
        if (
          editor &&
          (editor.stage === "email" ||
            (intent.editor === editor && info.verification_pending === true))
        )
          editor.challenge = info;
        if (!sameEmailChallenge(intent.submitted, info)) intent.observed ??= info;
        if (info.verification_pending === true) retireFailedEmailSends(intent.request);
      }
      const failedObservation = [...failedEmailSends.current.values()]
        .sort((left, right) => right.request - left.request)
        .find(
          (candidate) =>
            emailIdentity(info.email) === candidate.email &&
            (!candidate.observed || sameEmailChallenge(candidate.observed, info)),
        );
      const observesFailedCleanup =
        failedObservation !== undefined &&
        info.verification_pending === false &&
        info.quota_source !== "paid" &&
        !info.bonus_claimed &&
        !info.email_verified;
      if (observesFailedCleanup) {
        // A rejected retry has not replaced earlier server cleanup. Freeze its
        // identity even without a form, and preserve any editable email draft.
        if (editor?.stage === "email") editor.challenge = info;
        failedObservation.observed ??= info;
        retireFailedEmailSends(failedObservation.request - 1);
      }
      const explicitChallenge = editor?.challenge;
      const sameOwnedChallenge =
        explicitChallenge != null &&
        (editor?.stage !== "code" || info.verification_pending === true) &&
        ((intent !== undefined && editor?.stage === "email") ||
          (explicitChallenge.verification_pending === true && info.verification_pending === true) ||
          editor?.sendState === "sending" ||
          (editor?.sendState === "failed" &&
            (explicitChallenge.verification_pending === info.verification_pending ||
              emailIdentity(info.email) === editor.requestedEmail))) &&
        info.quota_source !== "paid" &&
        !info.bonus_claimed &&
        !info.email_verified &&
        sameEmailChallenge(explicitChallenge, info);
      const automaticChallengeRetired =
        !editor &&
        automaticEmailChallenge.current?.verification_pending === true &&
        (info.verification_pending !== true ||
          !sameEmailChallenge(automaticEmailChallenge.current, info));
      if (
        !sameOwnedChallenge &&
        !(observesFailedCleanup && editor?.stage === "email") &&
        ((info.remaining ?? info.per_day_remaining) > 0 ||
          info.bonus_claimed ||
          info.email_verified ||
          info.quota_source === "paid" ||
          !isPeriodQuotaExhausted(info) ||
          explicitChallenge?.verification_pending ||
          (editor && editor.sendState !== "idle") ||
          automaticChallengeRetired)
      ) {
        closeEmailBonus();
        return editor !== null || automaticChallengeRetired;
      }
      if (automaticEmailChallenge.current) automaticEmailChallenge.current = info;
      return false;
    },
    [closeEmailBonus, retireFailedEmailSends],
  );
  const applyQuota = useCallback(
    (
      info: RateLimitInfo,
      offer = false,
      source:
        | "mutation"
        | "lookup"
        | "installation-lookup"
        | "email"
        | "installation-result" = "mutation",
      producingIntent?: EmailSendIntent | null,
      observation?: {
        currentPackage?: boolean;
        newerPaidBalance?: boolean;
        disabledAccess?: boolean;
        request?: number;
      },
    ) => {
      // Quota responses cannot settle an unresolved account check. Installation
      // counters remain usable, but paid proof waits for account recovery.
      const recoveringAccount = accountQuotaRecoveryNeeded.current;
      if (recoveringAccount && info.quota_source === "paid") return;
      const verifiedAbsence =
        source === "installation-result" &&
        info.quota_source === "installation" &&
        info.paid_capability_absent === true;
      const observedDisabledAccess = observation?.disabledAccess === true;
      const previous = quotaSnapshot.current;
      const replacesUnavailablePaid =
        previous?.quota_source === "paid" &&
        observation !== undefined &&
        !observation.newerPaidBalance &&
        source === "installation-result" &&
        info.quota_source === "installation" &&
        (info.paid_access_status === "disabled" ||
          info.paid_context_ineligible === true ||
          (verifiedAbsence && !observation.currentPackage));
      const independent =
        source === "installation-lookup" || recoveringAccount || replacesUnavailablePaid;
      const installationOnly =
        independent ||
        source === "email" ||
        (source === "installation-result" && !(verifiedAbsence && observation?.currentPackage));
      if (installationOnly) {
        // Installation counters do not observe current package authority. A
        // result can independently observe context without refreshing entitlement.
        // A paid snapshot invalidated by account loss no longer owns the display.
        if (previous?.quota_source === "paid" && !independent) return;
        const keepReportedAccess =
          !independent &&
          (source !== "installation-result" || info.paid_access_status !== "disabled");
        info = {
          ...info,
          paid_access_status: observedDisabledAccess
            ? "disabled"
            : (previous?.paid_access_status ??
              (keepReportedAccess ? info.paid_access_status : undefined)),
          paid_capability_absent: observedDisabledAccess
            ? false
            : (previous?.paid_capability_absent ??
              (independent ? undefined : info.paid_capability_absent)),
        };
      }
      if ((!installationOnly && info.paid_access_status === "disabled") || observedDisabledAccess)
        accountControl.current?.cancelPendingPurchase();
      if (source !== "lookup" && source !== "installation-lookup") quotaMutationVersion.current++;
      quotaStateRevision.current++;
      if (!installationOnly || observedDisabledAccess)
        recordPackageObservation(observation?.request);
      if (info.quota_source === "paid") {
        paidBalanceObservation.current = {
          request: observation?.request ?? 0,
          package: packageObservationRevision.current,
        };
      }
      quotaSnapshot.current = info;
      resolveEmailQuotaError(info);
      const remaining = info.remaining ?? info.per_day_remaining;
      const refusal = pendingPaidRefusal.current;
      if (
        refusal &&
        !installationOnly &&
        (info.quota_source === "paid" ||
          info.paid_capability_absent === true ||
          info.paid_access_status === "disabled")
      ) {
        const exhausted = isPeriodQuotaExhausted(info);
        const next: ErrorInfo | null =
          remaining > 0
            ? null
            : {
                type: "rate-limit",
                message: exhausted
                  ? info.quota_source === "paid"
                    ? t.paidQuotaExhausted
                    : t.errorRateLimitMessage(info.total ?? info.per_day_total)
                  : t.quotaPending,
              };
        pendingPaidRefusal.current = next;
        setError((current) => (current === refusal ? next : current));
      }
      const retiredEmailForm = reconcileEmailForm(info, producingIntent);
      setRateLimit({ remaining, total: info.total ?? info.per_day_total });
      setQuotaInfo(info);
      setLimitsUnavailable(false);
      if (!installationOnly) setPackageLookup("checked");
      else if (observedDisabledAccess)
        setPackageLookup((current) => (current === "absence-only" ? "checked" : current));
      if (!installationOnly || replacesUnavailablePaid)
        setInstallationQuotaAdvisory(replacesUnavailablePaid);
      setLimitsLoaded(true);
      if (
        BACKEND_MODE === "fastapi" &&
        offer &&
        !retiredEmailForm &&
        canOfferInstallationEmailBonus(info)
      ) {
        if (!explicitEmailBonus.current) automaticEmailChallenge.current = info;
        setShowEmailBonus(true);
      }
    },
    [t, resolveEmailQuotaError, reconcileEmailForm, recordPackageObservation],
  );
  const runLimitsLookup = useCallback(
    async function lookupLimits({
      offer = false,
      isActive = () => true,
      mode = "full",
      preserveInstallation = mode === "package-refresh",
    }: {
      offer?: EmailOffer;
      isActive?: () => boolean;
      mode?: LimitsLookupMode;
      preserveInstallation?: boolean;
    } = {}): Promise<RateLimitInfo | null> {
      const shouldOffer = typeof offer === "function" ? offer : offer ? () => true : undefined;
      const { isLatest, isCurrent, installationOffer, recordPaidDispatch, finish } =
        startQuotaLookup(mode, shouldOffer);
      const packageRevision = packageObservationRevision.current;
      let contextRequest = 0;
      const observeLookupContext = (ineligible: boolean | undefined) => {
        observePaidContext(contextRequest, ineligible);
      };
      const currentRead = () => isActive() && isCurrent();
      const samePackageObservation = () => packageRevision === packageObservationRevision.current;
      const staleLookupWindow = (ineligible: boolean | undefined) => {
        const { accepted, restricted } = paidContextSequence.current;
        return (
          contextRequest > 0 &&
          contextRequest < accepted &&
          typeof ineligible === "boolean" &&
          ineligible !== (accepted === restricted)
        );
      };
      let failedLookupContext: boolean | undefined;
      const readQuota = async (beforeDispatch?: () => boolean) => {
        failedLookupContext = undefined;
        const reply = await sendViewMessage(
          {
            type: "GET_LIMITS",
            ...(accountEpoch === undefined ? {} : { account_epoch: accountEpoch }),
            ...(mode === "installation" ? { installation_only: true } : {}),
          },
          () => {
            if (beforeDispatch?.() === false) return false;
            if (mode !== "installation") {
              contextRequest = ++paidContextSequence.current.dispatched;
              recordPaidDispatch(contextRequest);
            }
            return true;
          },
        );
        if (!currentRead()) return null;
        failedLookupContext = backgroundPaidContextIneligible(reply);
        const info = extractRateLimitResponse(reply);
        if (!info) throw new Error(t.tooltipUnavailable);
        return info;
      };
      let accepted = false;
      let retryWithCurrentWindow = false;
      try {
        let info: RateLimitInfo | null;
        try {
          info = await readQuota();
        } catch (error) {
          if (!(error instanceof PortalSessionReplacedError)) throw error;
          const canRetry = () =>
            mode !== "installation" &&
            currentRead() &&
            samePackageObservation() &&
            !accountQuotaRecoveryNeeded.current;
          if (!canRetry()) return null;
          if (accountEpoch !== undefined) {
            try {
              await withPortalAccountLock(() => assertAccountEpoch(accountEpoch));
            } catch {
              return null;
            }
          }
          if (!canRetry()) return null;
          // Keep the original request's ownership and any carried installation read.
          info = await readQuota(canRetry);
        }
        if (!info || !currentRead()) return null;
        if (staleLookupWindow(info.paid_context_ineligible)) {
          retryWithCurrentWindow = true;
          return null;
        }
        quotaObservedRequest.current = quotaRefreshRequest.current;
        if (
          info.quota_source === "paid" &&
          (mode === "installation" ||
            contextRequest <= paidContextSequence.current.restricted ||
            !samePackageObservation() ||
            accountQuotaRecoveryNeeded.current)
        ) {
          if (mode !== "installation" && accountQuotaRecoveryNeeded.current)
            setInstallationQuotaAdvisory(true);
          return null;
        }
        // Consume the launch offer on the first accepted lookup, including retries.
        const offerOnLaunch = pendingLaunchEmailOffer.current;
        pendingLaunchEmailOffer.current = false;
        observeLookupContext(info.paid_context_ineligible);
        applyQuota(
          info,
          offerOnLaunch || (shouldOffer ?? installationOffer)?.() === true,
          mode === "installation" ? "installation-lookup" : "lookup",
          undefined,
          { request: contextRequest },
        );
        accepted = true;
        return info;
      } catch (error) {
        if (!currentRead() || (error instanceof DOMException && error.name === "AbortError"))
          return null;
        if (error instanceof PortalSessionReplacedError && !samePackageObservation()) return null;
        const verifiedAbsence = hasVerifiedPaidAbsence(error);
        if (staleLookupWindow(verifiedAbsence ? false : failedLookupContext)) {
          retryWithCurrentWindow = true;
          return null;
        }
        if (!verifiedAbsence) observeLookupContext(failedLookupContext);
        quotaObservedRequest.current = quotaRefreshRequest.current;
        const current = quotaSnapshot.current;
        if (mode === "installation") {
          if (!preserveInstallation || !current || current.quota_source === "paid")
            setLimitsUnavailable(true);
        } else if (verifiedAbsence) {
          if (!samePackageObservation() || accountQuotaRecoveryNeeded.current) return null;
          recordPackageObservation(contextRequest);
          quotaStateRevision.current++;
          setPackageLookup("absence-only");
          observeLookupContext(false);
          setInstallationQuotaAdvisory(false);
          if (current?.quota_source === "paid") {
            quotaSnapshot.current = null;
            setQuotaInfo(null);
            setLimitsLoaded(false);
          }
          if (!preserveInstallation || !current || current.quota_source === "paid")
            setLimitsUnavailable(true);
          const refusal = pendingPaidRefusal.current;
          if (refusal) {
            pendingPaidRefusal.current = null;
            setError((currentError) => (currentError === refusal ? null : currentError));
          }
        } else if (requiresAccountRecheck(error)) {
          // A healthy auth reply earns one full retry. A second 401 stops the
          // automatic chain and leaves explicit recovery available.
          if (mode === "account-recovery" || accountQuotaRecoveryNeeded.current)
            handleAccountStatusUnavailable(true);
          else recheckAccountStatus();
        } else {
          markPackageLookupUnavailable(contextRequest);
          if (
            !current ||
            current.quota_source === "paid" ||
            (mode === "full" && !requiresPackageRecheck(error))
          )
            setLimitsUnavailable(true);
        }
        throw error;
      } finally {
        if (isActive() && isLatest()) {
          if (retryWithCurrentWindow)
            void lookupLimits({ mode, offer, isActive, preserveInstallation }).catch(
              () => undefined,
            );
          else if (mode !== "installation" && installationOffer && !accepted)
            // A full read replaces an unfinished installation read only if it publishes quota.
            void lookupLimits({
              mode: "installation",
              offer: installationOffer,
              isActive,
              preserveInstallation,
            }).catch(() => undefined);
        }
        finish();
      }
    },
    [
      accountEpoch,
      applyQuota,
      observePaidContext,
      startQuotaLookup,
      handleAccountStatusUnavailable,
      markPackageLookupUnavailable,
      recordPackageObservation,
      recheckAccountStatus,
      t.tooltipUnavailable,
    ],
  );
  const recoverQuota = useCallback(
    ({
      paidRefusal,
      offer = false,
      mode = "full",
    }: {
      paidRefusal?: ErrorInfo;
      offer?: EmailOffer;
      mode?: LimitsLookupMode;
    } = {}) => {
      if (paidRefusal) pendingPaidRefusal.current = paidRefusal;
      void runLimitsLookup({
        offer,
        mode: accountQuotaRecoveryNeeded.current ? "installation" : mode,
        preserveInstallation: mode === "package-refresh",
      }).catch(() => undefined);
    },
    [runLimitsLookup],
  );
  const handleAccountStatusAvailable = useCallback(
    (purchaseContextRecovered: boolean, signedIn: boolean) => {
      if (!accountQuotaRecoveryNeeded.current && !purchaseContextRecovered) return;
      // Refresh both context and package proof after recovery. Clear the account
      // barrier before starting a read so its paid result can be accepted.
      accountQuotaRecoveryNeeded.current = false;
      if (purchaseContextRecovered && signedIn) setInstallationQuotaAdvisory(true);
      recoverQuota({ mode: "account-recovery" });
    },
    [recoverQuota],
  );
  const revalidatePackageQuota = useCallback(() => {
    // Partial publication already fences older reads. A healthy replacement is
    // pending, not failed authority; retain any independently recorded outage.
    recoverQuota();
  }, [recoverQuota]);
  const publishVerification = useCallback(
    (
      current: RateLimitInfo,
      patch: Partial<
        Pick<
          RateLimitInfo,
          | "email"
          | "bonus_claimed"
          | "email_verified"
          | "verification_pending"
          | "verification_resend_at"
        >
      >,
      {
        revalidate = false,
        reconcile = false,
        producingIntent,
      }: {
        revalidate?: boolean;
        reconcile?: boolean;
        producingIntent?: EmailSendIntent | null;
      },
    ) => {
      // Metadata publication preserves accepted counters and outage state while
      // fencing reads that predate the challenge or confirmation.
      const updated = { ...current, ...patch };
      quotaMutationVersion.current++;
      quotaStateRevision.current++;
      quotaSnapshot.current = updated;
      setQuotaInfo(updated);
      if (reconcile) reconcileEmailForm(updated, producingIntent);
      if (revalidate) revalidatePackageQuota();
    },
    [reconcileEmailForm, revalidatePackageQuota],
  );
  // Request publication belongs to the editor, so dismissing the modal cannot
  // discard a successful challenge. A rejected retry must not supersede it.
  const emailRequestOwner = useRef({
    mounted: true,
    lifetime: 0,
    nextRequest: 0,
    acceptedRequest: 0,
  });
  useEffect(() => {
    const owner = emailRequestOwner.current;
    const unsettledSends = unsettledEmailSends.current;
    const failedSends = failedEmailSends.current;
    owner.mounted = true;
    return () => {
      owner.mounted = false;
      owner.lifetime++;
      unsettledSends.clear();
      failedSends.clear();
      emailSendIntent.current = null;
    };
  }, []);
  const requestEmailBonus = useCallback(
    async (email: string) => {
      const owner = emailRequestOwner.current;
      const lifetime = owner.lifetime;
      const request = ++owner.nextRequest;
      const submittedQuota = quotaSnapshot.current;
      const editor = explicitEmailBonus.current;
      const intent = editor
        ? {
            editor,
            request,
            email: emailIdentity(email)!,
            submitted: submittedQuota,
            observed: null,
          }
        : null;
      emailSendIntent.current = intent;
      if (intent) unsettledEmailSends.current.add(intent);
      if (editor) {
        editor.sendState = "sending";
        editor.requestedEmail = emailIdentity(email)!;
      }
      try {
        const response = await browser.runtime.sendMessage({ type: "REQUEST_EMAIL_BONUS", email });
        if (editor && explicitEmailBonus.current === editor) {
          editor.sendState = "sent";
          editor.stage = "code";
        }
        if (!owner.mounted || lifetime !== owner.lifetime || quotaSnapshot.current?.bonus_claimed)
          return;
        const pending = extractRateLimitResponse(response);
        if (pending) {
          const pendingConfirmsBonus =
            pending.bonus_claimed === true && pending.email_verified === true;
          if (request < owner.acceptedRequest && !pendingConfirmsBonus) return;
          owner.acceptedRequest = Math.max(owner.acceptedRequest, request);
          retireFailedEmailSends(request);
          const current = quotaSnapshot.current;
          const deadlineOrder = compareInstant(
            current?.verification_resend_at,
            pending.verification_resend_at,
          );
          // A send reply can have been sampled before a later lookup observed
          // replacement, failed delivery or expiry. Do not revive that challenge.
          if (
            !pendingConfirmsBonus &&
            current &&
            current !== submittedQuota &&
            (deadlineOrder === 1 ||
              (sameEmailChallenge(current, pending) &&
                current.verification_pending === false &&
                pending.verification_pending === true))
          ) {
            // Settlement ends the busy draft phase; reconcile the observed
            // challenge rather than letting an older success revive it.
            if (editor && explicitEmailBonus.current === editor) reconcileEmailForm(current);
            return;
          }
          const periodOrder = compareInstant(pending.next_reset_at, current?.next_reset_at);
          const pendingHasNewerPeriod = periodOrder === 1;
          const pendingHasOlderPeriod = periodOrder === -1;
          const useConfirmedQuota = pendingConfirmsBonus && !pendingHasOlderPeriod;
          const hadPendingLookup = quotaObservedRequest.current !== quotaRefreshRequest.current;
          if (
            current &&
            current !== submittedQuota &&
            current.quota_source !== "paid" &&
            !pendingHasNewerPeriod &&
            !useConfirmedQuota
          ) {
            // Keep overlapping counters unless the reply proves a newer period
            // or confirms a bonus in the current period. Old-period confirmations
            // still publish verification and revalidate the credited allowance.
            publishVerification(
              current,
              {
                email: pending.email,
                bonus_claimed: pendingConfirmsBonus || current.bonus_claimed,
                email_verified: pendingConfirmsBonus || current.email_verified,
                verification_pending: pendingConfirmsBonus ? false : pending.verification_pending,
                verification_resend_at: pending.verification_resend_at,
              },
              {
                reconcile: true,
                producingIntent: intent,
                revalidate: hadPendingLookup || pendingConfirmsBonus,
              },
            );
            return;
          }
          const previousMutation = quotaMutationVersion.current;
          applyQuota(pending, false, "email", intent);
          // Publishing installation data invalidates reads already in flight.
          // Replace that read so returning purchases still reach the editor.
          if (hadPendingLookup && quotaMutationVersion.current !== previousMutation)
            revalidatePackageQuota();
        }
      } catch (error) {
        if (editor && explicitEmailBonus.current === editor && emailSendIntent.current === intent) {
          editor.sendState = "failed";
        }
        if (
          intent &&
          owner.mounted &&
          lifetime === owner.lifetime &&
          request >= owner.acceptedRequest
        )
          failedEmailSends.current.set(request, {
            request,
            email: intent.email,
            observed: intent.observed,
          });
        throw error;
      } finally {
        if (intent) unsettledEmailSends.current.delete(intent);
        if (emailSendIntent.current === intent) emailSendIntent.current = null;
      }
    },
    [
      applyQuota,
      revalidatePackageQuota,
      reconcileEmailForm,
      publishVerification,
      retireFailedEmailSends,
    ],
  );
  const confirmEmailBonus = useCallback(
    async (code: string) => {
      const owner = emailRequestOwner.current;
      const lifetime = owner.lifetime;
      const request = ++owner.nextRequest;
      const submittedQuota = quotaSnapshot.current;
      const submittedError = error;
      const response = await browser.runtime.sendMessage({ type: "CONFIRM_EMAIL_BONUS", code });
      if (!owner.mounted || lifetime !== owner.lifetime) return;
      const info = extractRateLimitResponse(response);
      if (!info || !info.email_verified || !info.bonus_claimed)
        throw new Error(t.errorGenericFallback);
      if (submittedError?.type === "rate-limit")
        pendingEmailQuotaErrors.current.add(submittedError);
      // Confirmed credit is terminal even when a later challenge was published.
      owner.acceptedRequest = Math.max(owner.acceptedRequest, request);
      retireFailedEmailSends(request);
      const current = quotaSnapshot.current;
      const periodOrder = compareInstant(info.next_reset_at, current?.next_reset_at);
      const olderPeriod = periodOrder === -1;
      const newerPeriod = periodOrder === 1;
      const hadPendingLookup = quotaObservedRequest.current !== quotaRefreshRequest.current;
      if (
        current &&
        current.quota_source !== "paid" &&
        (olderPeriod ||
          (current !== submittedQuota &&
            !newerPeriod &&
            current.bonus_claimed &&
            current.email_verified))
      ) {
        // A later observation may already include spending or a new period.
        // Publish verification without replacing those accepted counters.
        publishVerification(
          current,
          {
            email: info.email ?? current.email,
            bonus_claimed: true,
            email_verified: true,
            verification_pending: false,
            verification_resend_at: info.verification_resend_at,
          },
          { revalidate: olderPeriod || hadPendingLookup },
        );
      } else {
        const previousMutation = quotaMutationVersion.current;
        applyQuota(info, false, "email");
        if (hadPendingLookup && quotaMutationVersion.current !== previousMutation)
          revalidatePackageQuota();
      }
      setEmailBonusNotice(info.email_bonus_outcome === "already_claimed");
      closeEmailBonus();
      resolveEmailQuotaError(quotaSnapshot.current);
    },
    [
      applyQuota,
      retireFailedEmailSends,
      revalidatePackageQuota,
      publishVerification,
      resolveEmailQuotaError,
      closeEmailBonus,
      error,
      t,
    ],
  );
  const [siteContext, setSiteContext] = useState<{
    hostname?: string;
    goal: AiImproveGoal;
    resolved: boolean;
    revision: number;
  }>({ goal: "general", resolved: false, revision: 0 });
  const { hostname: siteHostname, goal: detectedAiGoal, resolved: siteResolved } = siteContext;
  const [layoutTargetLoading, setLayoutTargetLoading] = useState(true);
  const [resultQuotaSource, setResultQuotaSource] = useState<"paid" | "installation" | undefined>();
  const [lastRequestId, setLastRequestId] = useState<string | null>(null);
  const [lastRequestContextKey, setLastRequestContextKey] = useState<string | null>(null);
  const [lastModel, setLastModel] = useState<string | null>(null);
  const [lastLatencyMs, setLastLatencyMs] = useState<number | null>(null);
  const [attemptN, setAttemptN] = useState(0);
  const [resultCompletedAt, setResultCompletedAt] = useState<number | null>(null);
  const [sessionDraftLoaded, setSessionDraftLoaded] = useState(false);
  const [goalIsUserSelected, setGoalIsUserSelected] = useState(false);
  const hasTrackedPopupOpenedRef = useRef(false);

  const refreshLibraryCount = useCallback(() => {
    getAll().then((entries) => setLibraryCount(entries.length));
  }, []);

  const layoutTargetRef = useRef<
    { tab: browser.Tabs.Tab; id?: number; session?: string } | undefined
  >(undefined);
  const contextRevisionRef = useRef(0);
  const siteContextPendingRef = useRef(true);
  const pendingActiveTabRef = useRef<{ tabId: number; windowId: number } | undefined>(undefined);
  const sourceContextReady =
    siteResolved &&
    (!audienceMode ||
      goalIsUserSelected ||
      goal === defaultGoalForMode(audienceMode, detectedAiGoal));

  useEffect(() => {
    const onRemoved = (tabId: number) => {
      if (
        layoutTargetRef.current?.tab.id === tabId ||
        tabId === targetTabId ||
        pendingActiveTabRef.current?.tabId === tabId
      ) {
        const revision = ++contextRevisionRef.current;
        siteContextPendingRef.current = true;
        pendingActiveTabRef.current = undefined;
        layoutTargetRef.current = undefined;
        setLayoutTargetLoading(false);
        setSiteContext({ hostname: undefined, goal: "general", resolved: true, revision });
      }
    };
    browser.tabs.onRemoved.addListener(onRemoved);
    return () => browser.tabs.onRemoved.removeListener(onRemoved);
  }, [targetTabId]);

  const refreshActiveTabContext = useCallback(() => {
    if (!sessionDraftLoaded) return;
    const revision = ++contextRevisionRef.current;
    siteContextPendingRef.current = true;
    setSiteContext((previous) => ({ ...previous, resolved: false, revision }));
    const cached = layoutTargetRef.current;
    setLayoutTargetLoading(
      !cached || cached.id !== targetTabId || cached.session !== targetSessionId,
    );
    const tabs = resolveBrowserTarget(targetTabId, targetSessionId).then((tab) =>
      tab ? [tab] : [],
    );
    tabs
      .then((tabs) => {
        if (revision !== contextRevisionRef.current) return;
        layoutTargetRef.current = tabs[0]
          ? { tab: tabs[0], id: targetTabId, session: targetSessionId }
          : undefined;
        setLayoutTargetLoading(false);
        const tabUrl = tabs[0]?.url;
        pendingActiveTabRef.current = undefined;
        setSiteContext({
          hostname: getSupportedSiteHostname(tabUrl),
          goal: detectAiGoalFromUrl(tabUrl),
          resolved: true,
          revision,
        });
      })
      .catch(() => {
        if (revision !== contextRevisionRef.current) return;
        layoutTargetRef.current = undefined;
        setLayoutTargetLoading(false);
        pendingActiveTabRef.current = undefined;
        setSiteContext({ hostname: undefined, goal: "general", resolved: true, revision });
      });
  }, [targetTabId, targetSessionId, sessionDraftLoaded]);

  useEffect(() => {
    refreshLibraryCount();
  }, [refreshLibraryCount]);

  useEffect(() => {
    let cancelled = false;
    const revisionAtLoad = draftRevision.current;
    setSessionDraftLoaded(false);
    Promise.all([
      // The global preference must not block restoration of a transferred draft.
      getAudienceMode().catch(() => null),
      initialSelection
        ? Promise.resolve(null)
        : initialDraft
          ? Promise.resolve(initialDraft)
          : isSelectionLaunch
            ? Promise.resolve(null)
            : getPopupSessionDraft(viewMode === "popup", { independent: true }),
    ])
      .then(async ([mode, draft]) => {
        if (cancelled) return;
        if (viewEpoch !== undefined && draft && (draft.accountEpoch ?? "") !== viewEpoch)
          draft = null;
        const resultMode =
          draft && isOptimizerRequestContext(draft.result_context)
            ? draft.result_context.mode
            : null;
        const restoredMode = draft?.audienceMode ?? mode ?? resultMode;
        if (initialSelection || !draft) {
          setAudienceModeState(restoredMode);
          return;
        }

        const restoredPaidResult = extractImproveResponse({
          request_id: draft.lastRequestId,
          improved_text: draft.improved,
          paid_receipt: draft.paidReceipt,
        });
        let restoredHistoryReceipt: PaidHistoryReceipt | null = null;
        let compactHistory: CompactPaidHistoryDelivery | undefined;
        let verificationFailed = false;
        try {
          restoredHistoryReceipt = await getPopupPaidHistoryReceipt(draft);
          compactHistory = restoredHistoryReceipt
            ? await compactPopupPaidHistoryDelivery(draft)
            : undefined;
        } catch {
          // Keep the committed content and receipt available for a later retry.
          verificationFailed = true;
        }
        if (cancelled) return;
        setAudienceModeState(restoredMode);
        const committed = !initialDraft && !initialSelection && !isSelectionLaunch;
        pendingPaidDelivery.current = verificationFailed
          ? null
          : restoredHistoryReceipt
            ? {
                id: draft.lastRequestId!,
                text: draft.improved,
                history: restoredHistoryReceipt,
                compactHistory,
                committed,
              }
            : restoredPaidResult?.paid_receipt && draft.improved.trim()
              ? {
                  id: restoredPaidResult.request_id,
                  text: restoredPaidResult.improved_text,
                  result: restoredPaidResult,
                  committed,
                }
              : null;
        setSaveOnEditOnly(verificationFailed || (draft.saveOnEditOnly ?? false));
        if (draft.draftSessionId) setDraftSessionId(draft.draftSessionId);
        if (typeof draft.draftCreatedAt === "number") setDraftCreatedAt(draft.draftCreatedAt);
        setSourceTabId(draft.sourceTabId);
        setSourceSessionId(draft.sourceSessionId);
        setStandaloneTarget(
          draft.standaloneTarget ??
            (isSelectionLaunch && draft.sourceTabId !== undefined
              ? { tabId: draft.sourceTabId, sessionId: draft.sourceSessionId }
              : undefined),
        );
        if (draftRevision.current === revisionAtLoad) setActiveTab(draft.activeTab);
        setOriginal(draft.original);
        resultRevision.current++;
        setImproved(draft.improved);
        const [requestMode, requestGoal] = draft.lastRequestContextKey?.split("|") ?? [];
        const legacyContext = { mode: requestMode, goal: requestGoal };
        const fallbackContext = isOptimizerRequestContext(legacyContext)
          ? legacyContext
          : { mode: restoredMode, goal: draft.goal };
        setResultContext(
          isOptimizerRequestContext(draft.result_context)
            ? draft.result_context
            : isOptimizerRequestContext(fallbackContext)
              ? fallbackContext
              : null,
        );
        setEditingOriginal(draft.optimizer_screen === "input");
        setChanges(draft.changes);
        setLastRequestId(draft.lastRequestId);
        setResultQuotaSource(
          draft.resultQuotaSource ??
            (draft.paidReceipt || draft.paidHistoryDelivery ? "paid" : undefined),
        );
        setLastRequestContextKey(draft.lastRequestContextKey);
        setLastModel(draft.lastModel);
        setLastLatencyMs(draft.lastLatencyMs);
        setAttemptN(draft.attemptN);
        setResultCompletedAt(draft.resultCompletedAt ?? null);

        if (draft.goal && isOptimizerRequestContext({ mode: restoredMode, goal: draft.goal })) {
          // Legacy drafts do not distinguish explicit choices from detected defaults.
          setGoalIsUserSelected(draft.goalIsUserSelected ?? true);
          setGoal(draft.goal);
        }
      })
      .finally(() => {
        if (cancelled) return;
        setSessionDraftLoaded(true);
        setModeReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, [initialSelection, initialDraft, viewMode, isSelectionLaunch, viewEpoch]);

  useEffect(() => {
    if (!sessionDraftLoaded) return;
    refreshActiveTabContext();

    if (viewMode !== "sidepanel" && targetTabId === undefined) return;

    const onActivated = (info: { tabId: number; windowId: number }) => {
      if (targetTabId !== undefined) return;
      const windowId = layoutTargetRef.current?.tab.windowId;
      if (windowId !== undefined && info.windowId !== windowId) return;
      pendingActiveTabRef.current = info;
      refreshActiveTabContext();
    };
    const onUpdated = (tabId: number, _info: unknown, tab: browser.Tabs.Tab) => {
      const activeTab = layoutTargetRef.current?.tab;
      const pendingTab = pendingActiveTabRef.current;
      const expectedId = targetTabId ?? pendingTab?.tabId ?? activeTab?.id;
      if (expectedId !== undefined ? tabId !== expectedId : !tab.active) return;
      refreshActiveTabContext();
    };
    browser.tabs.onActivated.addListener(onActivated);
    browser.tabs.onUpdated.addListener(onUpdated);
    const onAttached = (tabId: number, info: browser.Tabs.OnAttachedAttachInfoType) => {
      const cached = layoutTargetRef.current;
      if (
        tabId !== targetTabId &&
        tabId !== cached?.tab.id &&
        tabId !== pendingActiveTabRef.current?.tabId
      )
        return;
      if (cached?.tab.id === tabId) {
        layoutTargetRef.current = { ...cached, tab: { ...cached.tab, windowId: info.newWindowId } };
      }
      refreshActiveTabContext();
    };
    browser.tabs.onAttached.addListener(onAttached);

    return () => {
      browser.tabs.onActivated.removeListener(onActivated);
      browser.tabs.onUpdated.removeListener(onUpdated);
      browser.tabs.onAttached.removeListener(onAttached);
    };
  }, [refreshActiveTabContext, viewMode, sessionDraftLoaded, targetTabId]);

  useEffect(() => {
    if (!siteResolved || hasTrackedPopupOpenedRef.current) return;
    hasTrackedPopupOpenedRef.current = true;
    void trackEvent(
      "popup_opened",
      {
        site_hostname: siteHostname,
        hour: new Date().getHours(),
        view_mode: viewMode,
      },
      viewMode,
    );
  }, [siteHostname, siteResolved, viewMode]);

  useEffect(() => {
    if (!modeReady || !audienceMode) return;
    if (goalIsUserSelected) return;
    setGoal(defaultGoalForMode(audienceMode, detectedAiGoal));
  }, [audienceMode, detectedAiGoal, modeReady, goalIsUserSelected]);

  useEffect(() => {
    if (sourceContextReady && siteContext.revision === contextRevisionRef.current)
      siteContextPendingRef.current = false;
  }, [sourceContextReady, siteContext.revision]);

  const sessionDraft = useMemo<PopupSessionDraft>(
    () => ({
      ...(accountEpoch !== undefined ? { accountEpoch } : {}),
      draftSessionId,
      draftCreatedAt,
      sourceTabId,
      sourceSessionId,
      standaloneTarget,
      audienceMode,
      ...(saveOnEditOnly ? { saveOnEditOnly: true } : {}),
      optimizer_screen: improved && !editingOriginal ? "result" : "input",
      result_context: resultContext,
      activeTab,
      original,
      improved,
      changes,
      goal,
      goalIsUserSelected,
      ...(pendingPaidDelivery.current?.result?.paid_receipt &&
      pendingPaidDelivery.current.id === lastRequestId &&
      pendingPaidDelivery.current.text === improved
        ? { paidReceipt: pendingPaidDelivery.current.result.paid_receipt }
        : {}),
      ...(pendingPaidDelivery.current?.history &&
      pendingPaidDelivery.current.compactHistory &&
      pendingPaidDelivery.current.id === lastRequestId &&
      pendingPaidDelivery.current.text === improved &&
      pendingPaidDelivery.current.history.operation_id === lastRequestId &&
      pendingPaidDelivery.current.history.original_text === original &&
      pendingPaidDelivery.current.history.audience_mode === audienceMode &&
      pendingPaidDelivery.current.history.goal === goal
        ? {
            paidHistoryDelivery: pendingPaidDelivery.current.compactHistory,
          }
        : {}),
      resultQuotaSource,
      lastRequestId,
      lastRequestContextKey,
      lastModel,
      lastLatencyMs,
      attemptN,
      ...(resultCompletedAt !== null ? { resultCompletedAt } : {}),
    }),
    [
      accountEpoch,
      draftSessionId,
      draftCreatedAt,
      sourceTabId,
      sourceSessionId,
      standaloneTarget,
      audienceMode,
      saveOnEditOnly,
      improved,
      editingOriginal,
      resultContext,
      activeTab,
      original,
      changes,
      goal,
      goalIsUserSelected,
      resultQuotaSource,
      lastRequestId,
      lastRequestContextKey,
      lastModel,
      lastLatencyMs,
      attemptN,
      resultCompletedAt,
    ],
  );

  useEffect(() => {
    if (!sessionDraftLoaded) return;
    const delivery = pendingPaidDelivery.current;
    if (saveOnEditOnly && !delivery?.committed) return;
    // An unsuccessful selection launch must not become a newer blank restore candidate.
    if (!maySaveSelectionDraftRef.current) {
      if (!sessionDraft.original && !sessionDraft.improved) return;
      maySaveSelectionDraftRef.current = true;
    }
    let active = true;
    void (async () => {
      try {
        if (!saveOnEditOnly && !(await setPopupSessionDraft(sessionDraft))) return;
      } catch {
        return;
      }
      if (
        !active ||
        !delivery ||
        pendingPaidDelivery.current !== delivery ||
        sessionDraft.lastRequestId !== delivery.id ||
        sessionDraft.improved !== delivery.text
      )
        return;
      if (delivery.result?.paid_receipt) {
        if (!(await acknowledgePaidResult(delivery.result, sessionDraft.accountEpoch ?? "")))
          return;
        retirePaidRecovery(delivery.result.paid_receipt.idempotency_key);
      }
      if (delivery.history) {
        if (
          !(await getPopupPaidHistoryReceipt(sessionDraft)) ||
          !active ||
          pendingPaidDelivery.current !== delivery
        )
          return;
        if (!(await acknowledgePaidHistory(delivery.history, sessionDraft.accountEpoch ?? "")))
          return;
        retirePaidRecovery(delivery.history.idempotency_key);
      }
      if (pendingPaidDelivery.current === delivery) pendingPaidDelivery.current = null;
    })();
    return () => {
      active = false;
    };
  }, [sessionDraftLoaded, sessionDraft, saveOnEditOnly, retirePaidRecovery]);

  useEffect(() => {
    if (BACKEND_MODE !== "fastapi") return;
    let active = true;
    const refresh = () => {
      void runLimitsLookup({
        isActive: () => active,
        mode: accountQuotaRecoveryNeeded.current ? "installation" : "full",
      }).catch(() => undefined);
    };
    refresh();
    window.addEventListener("focus", refresh);
    const timer = setInterval(refresh, 60_000);
    return () => {
      active = false;
      quotaRefreshRequest.current += 1;
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [runLimitsLookup]);

  useEffect(() => {
    const className = viewMode === "sidepanel" ? "sidepanel-body" : "popup-body";
    document.body.classList.add(className);
    return () => {
      document.body.classList.remove(className);
    };
  }, [viewMode]);

  // ── Layout toggle ────────────────────────────────────────────────────────────
  const handleLayoutToggle = useCallback(async () => {
    if (
      !sessionDraftLoaded ||
      activeRequestRef.current ||
      saveInFlightRef.current ||
      layoutTransitionRef.current
    )
      return;
    layoutTransitionRef.current = true;
    setLayoutTransition(true);
    let closing = false;
    try {
      // A real standalone binding belongs to the result across explicit surface changes.
      // The borrowed surface target is transferred separately and never becomes its source.
      const genuineTarget =
        isStandaloneWindow && sessionDraft.sourceTabId === undefined
          ? sessionDraft.standaloneTarget
          : undefined;
      const transferDraft = genuineTarget
        ? {
            ...sessionDraft,
            sourceTabId: genuineTarget.tabId,
            sourceSessionId: genuineTarget.sessionId,
          }
        : sessionDraft;
      if (viewMode === "popup") {
        // Resolve/validate ahead of the click so open() retains the user gesture.
        const cached = layoutTargetRef.current;
        const tab =
          cached?.id === targetTabId && cached?.session === targetSessionId
            ? cached?.tab
            : undefined;
        if (activeRequestRef.current) return;
        const sidePanel = (
          browser as typeof browser & {
            sidePanel?: {
              open: (options: { windowId: number }) => Promise<void>;
            };
          }
        ).sidePanel;
        if (tab?.windowId != null && sidePanel) {
          const response = await browser.runtime.sendMessage({
            type: "OPEN_OPTIMIZER_PANEL",
            windowId: tab.windowId,
            tabId: tab.id,
            draft: transferDraft,
            windowTarget: transferDraft.sourceTabId === undefined ? surfaceTarget : undefined,
          });
          if (!(response as { ok?: boolean } | undefined)?.ok)
            throw new Error("Panel transfer failed");
          window.close();
          closing = true;
        } else {
          throw new Error("Side panel unavailable");
        }
      } else {
        // The next toolbar popup explicitly resumes this panel, even if another session is newer.
        await preferPopupSessionDraft(transferDraft);
        window.close();
        closing = true;
      }
    } catch {
      setError({ type: "generic", message: t.errorSidePanelMessage });
    } finally {
      if (!closing) {
        layoutTransitionRef.current = false;
        setLayoutTransition(false);
      }
    }
  }, [
    viewMode,
    targetTabId,
    targetSessionId,
    sessionDraft,
    sessionDraftLoaded,
    surfaceTarget,
    isStandaloneWindow,
    t,
  ]);

  // ── Derived state ────────────────────────────────────────────────────────────
  const isExhausted =
    BACKEND_MODE === "fastapi" &&
    limitsLoaded &&
    !(packageLookup === "absence-only" && limitsUnavailable) &&
    rateLimit.remaining <= 0;
  const recoveryInputKey = JSON.stringify([original.trim(), audienceMode, goal]);
  const savedRecoveryKey =
    recoverablePaidInput?.input === recoveryInputKey ? recoverablePaidInput.key : undefined;
  const errorRecoveryKey =
    error?.retryImproveKey === recoveryInputKey ? error.paidRecoveryKey : undefined;
  const errorRequiresPaidContext =
    error?.retryImproveKey === recoveryInputKey && error.requirePaidContext === true;
  const paidRecoveryNeedsWindow =
    (!!errorRecoveryKey || errorRequiresPaidContext) && paidContextIneligible === true;
  const hasPaidRecoveryKey = !!(errorRecoveryKey ?? savedRecoveryKey);
  const canRecoverPaid = paidContextIneligible !== true && hasPaidRecoveryKey;
  useEffect(() => {
    let active = true;
    if (
      BACKEND_MODE !== "fastapi" ||
      paidContextIneligible === true ||
      (!isOriginalOverLimit && !isExhausted) ||
      !original.trim() ||
      !audienceMode
    ) {
      setRecoverablePaidInput(null);
      return;
    }
    // ACK can retire a key already read by the worker but not yet delivered here.
    const retiredDuringProbe = new Set<string>();
    paidRecoveryProbe.current = retiredDuringProbe;
    void sendViewMessage({
      type: "HAS_PAID_RECOVERY",
      account_epoch: accountEpoch ?? "",
      text: original.trim(),
      audience_mode: audienceMode,
      goal,
    })
      .then((value) => {
        const response = value as
          | {
              paid_recovery_key?: string;
              account_epoch?: string;
            }
          | undefined;
        if (active)
          setRecoverablePaidInput(
            response?.paid_recovery_key &&
              response.account_epoch === (accountEpoch ?? "") &&
              !retiredDuringProbe.has(response.paid_recovery_key)
              ? { input: recoveryInputKey, key: response.paid_recovery_key }
              : null,
          );
      })
      .catch(() => {
        if (active) setRecoverablePaidInput(null);
      })
      .finally(() => {
        if (paidRecoveryProbe.current === retiredDuringProbe) paidRecoveryProbe.current = null;
      });
    return () => {
      active = false;
      if (paidRecoveryProbe.current === retiredDuringProbe) paidRecoveryProbe.current = null;
    };
  }, [
    accountEpoch,
    audienceMode,
    goal,
    original,
    recoveryInputKey,
    loading,
    paidContextIneligible,
    isOriginalOverLimit,
    isExhausted,
  ]);
  const isPaidQuota = quotaInfo?.quota_source === "paid";
  // Window recovery alone cannot restore a paid balance read before the restriction.
  const paidBalanceRestricted =
    isPaidQuota &&
    (paidContextIneligible === true ||
      paidBalanceObservation.current.request <= paidContextSequence.current.restricted);
  const paidRefusalNeedsCheck =
    error !== null &&
    error === pendingPaidRefusal.current &&
    (error.awaitingPaidQuota ||
      packageLookupUnavailable ||
      paidContextIneligible === true ||
      paidBalanceRestricted);
  const displayedQuotaUnavailable =
    limitsUnavailable ||
    paidBalanceRestricted ||
    (packageLookupUnavailable && (isPaidQuota || (!limitsLoaded && !quotaLookupPending)));
  const enforceInstallationQuota =
    isExhausted && !isPaidQuota && (!installationQuotaAdvisory || paidContextIneligible === true);
  const showQuotaWarnings = !displayedQuotaUnavailable;
  const isQuotaPending = isExhausted && quotaInfo !== null && !isPeriodQuotaExhausted(quotaInfo);
  const canResumeEmailVerification =
    BACKEND_MODE === "fastapi" &&
    !isPaidQuota &&
    quotaInfo?.verification_pending === true &&
    !quotaInfo.bonus_claimed;
  const isWarning =
    BACKEND_MODE === "fastapi" && limitsLoaded
      ? rateLimit.remaining > 0 && rateLimit.remaining <= 10
      : false;
  const showRateLimitTooltip = BACKEND_MODE === "fastapi";

  const rateLimitBadgeText =
    BACKEND_MODE !== "fastapi"
      ? t.rateLimitUnlimited
      : displayedQuotaUnavailable
        ? t.rateLimitUnavailable
        : !limitsLoaded
          ? t.rateLimitLoading
          : isPaidQuota
            ? t.quotaAvailable(rateLimit.remaining)
            : t.rateLimitToday(rateLimit.remaining, rateLimit.total);

  const handleTooltipBlur = useCallback((event: FocusEvent<HTMLDivElement>) => {
    const nextTarget = event.relatedTarget as Node | null;
    if (!event.currentTarget.contains(nextTarget)) {
      setShowTooltip(false);
    }
  }, []);

  const renewalDate = quotaInfo?.next_reset_at
    ? new Date(quotaInfo.next_reset_at).toLocaleDateString(undefined, {
        timeZone: "Europe/Moscow",
        year: "numeric",
        month: "long",
        day: "numeric",
      })
    : null;
  const renewalMessage = renewalDate ? t.quotaRenewal(renewalDate) : t.tooltipResets;

  // ── Error mapping ────────────────────────────────────────────────────────────
  const mapErrorToToast = useCallback(
    (err: unknown): ErrorInfo => {
      if (err instanceof PortalSessionReplacedError)
        return { type: "generic", message: t.errorSessionReplaced };
      if (err instanceof ApiError && err.code === "paid_operation_terminal")
        return { type: "generic", message: t.errorPaidRecoveryTerminal };
      if (err instanceof ApiError && err.status >= 500 && err.status < 600) {
        return { type: "generic", message: t.errorServiceUnavailable };
      }
      if (err instanceof ApiError && err.status === 429 && err.quota_source === "paid") {
        return { type: "rate-limit", message: t.packageChecking, awaitingPaidQuota: true };
      }
      const errorMessage = err instanceof Error ? err.message : String(err);
      const lengthLimit = parseInputLengthError(errorMessage);
      if (
        BACKEND_MODE === "fastapi" &&
        (err instanceof ApiError ? err.status === 422 : errorMessage.includes("422")) &&
        lengthLimit
      ) {
        inputLimitRevisionRef.current++;
        hasAuthoritativeInputLimitRef.current = true;
        setPromptInputMaxChars(lengthLimit);
        return { type: "generic", message: t.errorInputTooLong(lengthLimit) };
      }
      if (errorMessage.toLowerCase().includes("temporarily reserved by pending requests")) {
        return { type: "rate-limit", message: t.quotaPending };
      }
      if (err instanceof ApiError) {
        if (err.status === 403 && err.code === "paid_admission_refused") {
          return { type: "paid-access", message: t.errorPaidAccessMessage };
        }
        if (err.status === 403 || err.detail.toLowerCase().includes("login is invalid")) {
          return { type: "auth", message: t.errorAuthMessage };
        }
        if (err.detail.toLowerCase().includes("monthly improvement quota exhausted")) {
          return { type: "rate-limit", message: t.errorRateLimitMessage(rateLimit.total) };
        }
        if (err.status === 422) {
          return { type: "generic", message: err.detail };
        }
      }

      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("403") || message.toLowerCase().includes("login is invalid")) {
        return { type: "auth", message: t.errorAuthMessage };
      }
      if (message.toLowerCase().includes("monthly improvement quota exhausted")) {
        return { type: "rate-limit", message: t.errorRateLimitMessage(rateLimit.total) };
      }
      if (message.includes("422")) {
        const validationDetail = message.replace(/^.*API 422:\s*/i, "").trim();
        return { type: "generic", message: validationDetail || message };
      }
      if (message.includes("429") || message.toLowerCase().includes("rate limit")) {
        return { type: "generic", message: t.quotaTemporary };
      }
      if (
        message.includes("Failed to fetch") ||
        message.includes("NetworkError") ||
        message.toLowerCase().includes("network")
      ) {
        return { type: "network", message: t.errorNetworkMessage };
      }
      return { type: "generic", message: message || t.errorGenericFallback };
    },
    [rateLimit.total, t],
  );

  // ── Handlers ─────────────────────────────────────────────────────────────────
  const handleImprove = useCallback(async () => {
    const activeError = latestErrorRef.current;
    const retry = activeError?.retryImproveKey === recoveryInputKey ? activeError : undefined;
    const paidRecoveryKey = retry?.paidRecoveryKey ?? savedRecoveryKey;
    const requirePaidContext = !paidRecoveryKey && retry?.requirePaidContext === true;
    if (
      siteContextPendingRef.current ||
      !sourceContextReady ||
      ((paidRecoveryKey || requirePaidContext) && paidContextIneligible === true) ||
      (isOriginalOverLimit && !paidRecoveryKey) ||
      activeRequestRef.current ||
      layoutTransitionRef.current
    )
      return;
    const trimmed = original.trim();
    if (!trimmed) return;
    if (!audienceMode) return;

    const currentRequestContextKey = `${audienceMode}|${goal}|${trimmed}`;
    const isRegeneration =
      !!lastRequestId &&
      !!lastRequestContextKey &&
      lastRequestContextKey === currentRequestContextKey;

    draftRevision.current++;
    resultRevision.current++;
    pendingLaunchEmailOffer.current = false;
    const requestKey = crypto.randomUUID();
    activeRequestRef.current = requestKey;
    setProcessingContext({ mode: audienceMode, goal });
    setLoading(true);
    setError(null);

    let owner: ImproveOwner | null = null;
    let submitted = false;
    let submittedPackageObservation: number | undefined;
    let submittedPaidContext = 0;
    try {
      if (enforceInstallationQuota && !paidRecoveryKey && !requirePaidContext) {
        // A canceled request may refund quota after a quick retry received 429.
        // Revalidate the cached zero so an open panel can recover without reopening.
        // Quota reads belong to the editor even when the Improve action is canceled.
        const limits = await runLimitsLookup({
          offer: () => activeRequestRef.current === requestKey,
        });
        if (!limits || activeRequestRef.current !== requestKey) return;
        if ((limits.remaining ?? limits.per_day_remaining) <= 0) {
          setError({
            type: "rate-limit",
            message: isPeriodQuotaExhausted(limits)
              ? limits.quota_source === "paid"
                ? t.paidQuotaExhausted
                : t.errorRateLimitMessage(limits.total ?? limits.per_day_total)
              : t.quotaPending,
          });
          return;
        }
      }
      owner = createImproveOwner(requestKey, {
        text: trimmed,
        audience_mode: audienceMode,
        goal,
        account_epoch: accountEpoch ?? "",
        ...(paidRecoveryKey ? { paid_recovery_key: paidRecoveryKey } : {}),
        ...(requirePaidContext ? { paid_context_required: true } : {}),
      });
      activeOwnerRef.current = owner;
      await owner.ready;
      const cancellation = explicitCancellations.current.get(requestKey);
      if (activeRequestRef.current !== requestKey && !cancellation) return;
      // Cancellation owns its source-verified cleanup, independently of dispatching
      // an improvement. Never submit the captured prompt after an explicit Cancel.
      if (cancellation) {
        await cancellation;
        return;
      }
      submitted = true;
      setSaveOnEditOnly(false);
      setEditingOriginal(false);
      const nextAttempt = isRegeneration ? attemptN + 1 : 1;
      submittedPackageObservation = packageObservationRevision.current;
      const submittedQuotaRevision = quotaStateRevision.current;
      const submittedQuotaLookup = quotaRefreshRequest.current;
      const hadUnobservedQuotaLookup = quotaObservedRequest.current !== submittedQuotaLookup;
      const response = await sendViewMessage(
        {
          type: "IMPROVE_REQUEST",
          payload: {
            text: trimmed,
            account_epoch: accountEpoch ?? "",
            client_request_id: requestKey,
            owner_required: true,
            audience_mode: audienceMode,
            goal,
            ...(paidRecoveryKey ? { paid_recovery_key: paidRecoveryKey } : {}),
            ...(requirePaidContext ? { paid_context_required: true } : {}),
            site: siteHostname,
            analytics_context: { source: viewMode, view_mode: viewMode, attempt_n: nextAttempt },
          },
        },
        () => {
          if (
            activeRequestRef.current !== requestKey ||
            explicitCancellations.current.has(requestKey)
          )
            return false;
          submittedPaidContext = ++paidContextSequence.current.dispatched;
          return true;
        },
      );
      if (activeRequestRef.current !== requestKey) return;
      observePaidContext(submittedPaidContext, backgroundPaidContextIneligible(response));
      throwIfBackgroundFailed(response);
      const result = extractImproveResponse(response);

      if (result) {
        if (!result.improved_text.trim()) throw new Error(t.errorEmptyResponse);
        const quotaSource = getResultQuotaSource(result);
        if (quotaSource !== "paid" || result.rate_limit?.quota_source === "paid")
          observePaidContext(submittedPaidContext, result.rate_limit?.paid_context_ineligible);
        pendingPaidDelivery.current = result.paid_receipt
          ? { id: result.request_id, text: result.improved_text, result }
          : null;
        if (sourceTabId === undefined && !standaloneTarget && surfaceTarget) {
          // A result generated here keeps the borrowed launch target across surface transfers.
          setStandaloneTarget(surfaceTarget);
        } else if (sourceTabId === undefined && !isStandaloneWindow) {
          // Independent surfaces must not inherit an inactive standalone result's target.
          setStandaloneTarget(undefined);
        }
        setImproved(result.improved_text);
        setResultContext({ mode: audienceMode, goal });
        setChanges(result.changes ?? []);
        setLastRequestId(result.request_id);
        setResultQuotaSource(quotaSource);
        setLastRequestContextKey(currentRequestContextKey);
        setLastModel(result.model ?? null);
        setLastLatencyMs(typeof result.latency_ms === "number" ? result.latency_ms : null);
        setAttemptN(nextAttempt);
        setResultCompletedAt(result.completed_at ?? Date.now());
        if (isRegeneration) {
          void trackEvent(
            "result_regenerated",
            {
              attempt_n: nextAttempt,
              request_id: result.request_id,
              quota_source: quotaSource,
            },
            viewMode,
          );
        }
        void trackEvent(
          "result_displayed",
          {
            request_id: result.request_id,
            quota_source: quotaSource,
            model: result.model,
            latency_ms: result.latency_ms,
          },
          viewMode,
        );
        if (quotaSource === "paid" && result.rate_limit?.quota_source !== "paid") {
          // A paid receipt establishes provenance even without a matching quota bundle.
          recoverQuota();
        } else if (result.rate_limit) {
          const currentQuota = quotaSnapshot.current;
          const observedDisabledAccess =
            quotaSource !== "paid" &&
            result.rate_limit.paid_access_status === "disabled" &&
            packageObservationRequest.current <= submittedPaidContext &&
            !accountQuotaRecoveryNeeded.current;
          const periodOrder = compareInstant(
            result.rate_limit.next_reset_at,
            currentQuota?.next_reset_at,
          );
          const wouldRestoreObservedSpending =
            quotaStateRevision.current !== submittedQuotaRevision &&
            periodOrder === 0 &&
            (currentQuota?.total ?? currentQuota?.per_day_total) ===
              (result.rate_limit.total ?? result.rate_limit.per_day_total) &&
            Boolean(currentQuota?.bonus_claimed) === Boolean(result.rate_limit.bonus_claimed) &&
            (result.rate_limit.remaining ?? result.rate_limit.per_day_remaining) >
              (currentQuota?.remaining ?? currentQuota?.per_day_remaining ?? Infinity);
          const wouldReplaceObservedChallenge =
            quotaStateRevision.current !== submittedQuotaRevision &&
            // Confirmed credit is terminal even when sampled by Improve. A
            // nonterminal bundle cannot supersede newer verification metadata.
            !(result.rate_limit.bonus_claimed && result.rate_limit.email_verified) &&
            (!sameEmailChallenge(currentQuota, result.rate_limit) ||
              Boolean(currentQuota?.verification_pending) !==
                Boolean(result.rate_limit.verification_pending));
          const staleInstallationQuota =
            quotaSource !== "paid" &&
            currentQuota != null &&
            currentQuota.quota_source !== "paid" &&
            (wouldRestoreObservedSpending ||
              wouldReplaceObservedChallenge ||
              periodOrder === -1 ||
              (currentQuota.bonus_claimed === true &&
                currentQuota.email_verified === true &&
                result.rate_limit.bonus_claimed !== true));
          if (staleInstallationQuota) {
            // Keep newer credit, period, spending and challenge observations.
            // Revalidate the bundled debit before reconciling verification, for
            // guests too: their result has no paid-fallback refresh below.
            if (observedDisabledAccess) markPackageLookupUnavailable(submittedPaidContext);
            revalidatePackageQuota();
          } else if (
            quotaSource === "paid" &&
            (quotaStateRevision.current !== submittedQuotaRevision ||
              quotaRefreshRequest.current !== submittedQuotaLookup ||
              hadUnobservedQuotaLookup)
          ) {
            // Bundled quota can predate an overlapping read or outage. Keep the
            // current observation until a new post-delivery lookup settles.
            recoverQuota();
          } else if (quotaSource !== "paid") {
            const hadPendingLookup = quotaObservedRequest.current !== quotaRefreshRequest.current;
            const previousMutation = quotaMutationVersion.current;
            // The sender context sampled by this result can replace the context
            // at submission, while a newer accepted package observation wins.
            applyQuota(result.rate_limit, true, "installation-result", undefined, {
              currentPackage: packageObservationRevision.current === submittedPackageObservation,
              newerPaidBalance: hasNewerPaidBalance(submittedPaidContext),
              disabledAccess: observedDisabledAccess,
              request: submittedPaidContext,
            });
            // Replace fenced reads without inventing failed package authority.
            // Pending gates signed-in checkout; healthy guests remain eligible.
            if (
              (hadPendingLookup && quotaMutationVersion.current !== previousMutation) ||
              result.rate_limit.paid_access_status ||
              currentQuota?.quota_source === "paid"
            )
              recoverQuota({ mode: "package-refresh" });
          } else {
            applyQuota(result.rate_limit, false, "mutation", undefined, {
              request: submittedPaidContext,
            });
          }
        }
      } else {
        throw new Error(describeUnexpectedBackgroundResponse(response));
      }
    } catch (err: unknown) {
      if (activeRequestRef.current !== requestKey) return;
      if ((err instanceof Error || err instanceof DOMException) && err.name === "AbortError")
        return;
      const recoveryKey = paidRecoveryKey ?? getPaidRecoveryKey(err);
      const needsPaidContext = !recoveryKey && (requirePaidContext || requiresPaidContext(err));
      if (err instanceof PortalSessionReplacedError) {
        setError({
          ...mapErrorToToast(err),
          retryImproveKey: recoveryInputKey,
          paidRecoveryKey: recoveryKey,
          requirePaidContext: needsPaidContext,
        });
        if (submitted && submittedPackageObservation === packageObservationRevision.current)
          recoverQuota();
        return;
      }
      if (err instanceof ApiError && err.code === "paid_recovery_missing") {
        setRecoverablePaidInput(null);
        setError({ type: "generic", message: t.errorPaidRecoveryMissing });
        return;
      }
      if (err instanceof ApiError && err.code === "paid_recovery_window_unavailable") {
        observePaidContext(submittedPaidContext, true);
        setError({
          type: "generic",
          message: t.errorPaidRecoveryWindow,
          retryImproveKey: recoveryInputKey,
          paidRecoveryKey: recoveryKey,
          requirePaidContext: needsPaidContext,
        });
        return;
      }
      const pendingPaidRequest = activeQuotaLookup.current?.paidRequest ?? 0;
      const earlierPaidLookup = pendingPaidRequest > 0 && pendingPaidRequest < submittedPaidContext;
      const conflictingPaidAbsence =
        submitted &&
        hasVerifiedPaidAbsence(err) &&
        (quotaSnapshot.current?.quota_source === "paid" || earlierPaidLookup) &&
        !hasNewerPaidBalance(submittedPaidContext);
      const accountRecheck = requiresAccountRecheck(err);
      const paidOperationTerminal =
        err instanceof ApiError && err.code === "paid_operation_terminal";
      const paidRefusal =
        err instanceof ApiError && err.status === 429 && err.quota_source === "paid";
      const packageFailure = requiresPackageRecheck(err) || paidRefusal || paidOperationTerminal;
      // Arrival order is insufficient: an earlier read can publish during Improve.
      const newerPackageObservation = packageObservationRequest.current > submittedPaidContext;
      const observedQuota = quotaSnapshot.current;
      const mayShowReleasedReservation =
        paidOperationTerminal &&
        observedQuota?.quota_source === "paid" &&
        (observedQuota.pending_improvements ?? 0) > 0;
      // The quota preflight handles its own status recovery before it throws.
      if (accountRecheck) {
        if (submitted) recheckAccountStatus();
      } else if (
        submittedPaidContext &&
        !accountQuotaRecoveryNeeded.current &&
        ((packageFailure && (!newerPackageObservation || mayShowReleasedReservation)) ||
          conflictingPaidAbsence)
      )
        markPackageLookupUnavailable(submittedPaidContext);
      const info = mapErrorToToast(err);
      const paidOperationSettled =
        paidOperationTerminal || (err instanceof ApiError && err.code === "paid_admission_refused");
      if ((recoveryKey || needsPaidContext) && !paidOperationSettled) {
        info.retryImproveKey = recoveryInputKey;
        info.paidRecoveryKey = recoveryKey;
        info.requirePaidContext = needsPaidContext;
      } else if (!paidRecoveryKey && (info.type === "network" || info.type === "paid-access")) {
        info.retryImproveKey = recoveryInputKey;
      }
      if (paidRecoveryKey && paidOperationSettled) setRecoverablePaidInput(null);
      setError(info);
      if (!accountRecheck && paidOperationTerminal) recoverQuota({ mode: "package-refresh" });
      else if (!accountRecheck && info.type === "paid-access") recoverQuota();
      else if (
        !accountRecheck &&
        info.type !== "rate-limit" &&
        (conflictingPaidAbsence ||
          (submittedPaidContext > 0 &&
            packageFailure &&
            newerPackageObservation &&
            !accountQuotaRecoveryNeeded.current))
      )
        // A later accepted observation wins over this older flight's failure.
        // Recheck without discarding its balance; a fresh failure still revokes it.
        recoverQuota();
      if (!accountRecheck && info.type === "rate-limit") {
        const paidFailure =
          err instanceof ApiError &&
          (err.quota_source === "paid" ||
            err.code === "paid_admission_refused" ||
            err.code === "paid_operation_terminal");
        const failedAttempt = resultRevision.current;
        recoverQuota(
          paidRefusal
            ? { paidRefusal: info }
            : { offer: () => !paidFailure && resultRevision.current === failedAttempt },
        );
      }
    } finally {
      // A raw abort can finish an already-submitted request before the verified
      // cleanup obtains its hosting window. Retain ownership until that task settles.
      await explicitCancellations.current.get(requestKey);
      explicitCancellations.current.delete(requestKey);
      owner?.close();
      if (activeOwnerRef.current === owner) activeOwnerRef.current = null;
      if (activeRequestRef.current === requestKey) {
        if (!submitted && improved) setEditingOriginal(false);
        activeRequestRef.current = null;
        setLoading(false);
        setProcessingContext(null);
      }
    }
  }, [
    audienceMode,
    accountEpoch,
    attemptN,
    goal,
    enforceInstallationQuota,
    hasNewerPaidBalance,
    runLimitsLookup,
    markPackageLookupUnavailable,
    isOriginalOverLimit,
    savedRecoveryKey,
    paidContextIneligible,
    lastRequestId,
    lastRequestContextKey,
    mapErrorToToast,
    recoveryInputKey,
    observePaidContext,
    applyQuota,
    recoverQuota,
    revalidatePackageQuota,
    recheckAccountStatus,
    original,
    improved,
    siteHostname,
    sourceContextReady,
    sourceTabId,
    standaloneTarget,
    surfaceTarget,
    isStandaloneWindow,
    t,
    viewMode,
  ]);

  const handleCancel = useCallback(() => {
    const requestKey = activeRequestRef.current;
    activeRequestRef.current = null;
    const owner = activeOwnerRef.current;
    activeOwnerRef.current = null;
    setLoading(false);
    setProcessingContext(null);
    setEditingOriginal(true);
    setError(null);
    if (requestKey) {
      // Abort immediately even while READY or the hosting-window lookup is pending.
      // A lost fast-abort acknowledgement must not suppress verified paid cleanup.
      void browser.runtime
        .sendMessage({
          type: "CANCEL_IMPROVE",
          payload: { client_request_id: requestKey, cancel_paid: true },
        })
        .catch(() => undefined);
      const cancellation = (async () => {
        if (owner) await owner.ready;
        return sendViewMessage({
          type: "CANCEL_IMPROVE",
          payload: { client_request_id: requestKey, cancel_paid: true },
        });
      })().catch(() => undefined);
      explicitCancellations.current.set(requestKey, cancellation);
    } else owner?.close();
  }, []);

  useEffect(
    () => () => {
      const requestKey = activeRequestRef.current;
      activeRequestRef.current = null;
      activeOwnerRef.current?.close();
      activeOwnerRef.current = null;
      if (requestKey)
        void browser.runtime
          .sendMessage({ type: "CANCEL_IMPROVE", payload: { client_request_id: requestKey } })
          .catch(() => undefined);
    },
    [],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Enter" ||
        !(event.ctrlKey || event.metaKey) ||
        event.isComposing ||
        event.repeat ||
        activeTab !== "improve" ||
        loading ||
        (improved && !editingOriginal)
      )
        return;
      event.preventDefault();
      void handleImprove();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeTab, loading, improved, editingOriginal, handleImprove]);

  const handleNew = useCallback(() => {
    if (layoutTransitionRef.current) return;
    draftRevision.current++;
    resultRevision.current++;
    pendingLaunchEmailOffer.current = false;
    setSaveOnEditOnly(false);
    // New in the side panel follows the active tab; a standalone window keeps its launch target.
    setSourceTabId(undefined);
    setSourceSessionId(undefined);
    if (viewMode === "sidepanel") {
      setStandaloneTarget(undefined);
      setSurfaceTarget(undefined);
    } else if (surfaceTarget) {
      // A new quota-window prompt belongs to this launch, not the restored result's tab.
      setStandaloneTarget(surfaceTarget);
    } else if (!isStandaloneWindow) {
      setStandaloneTarget(undefined);
    }
    setOriginal("");
    setImproved("");
    setResultContext(null);
    setChanges([]);
    setError(null);
    setEditingOriginal(false);
    setLastRequestId(null);
    setResultQuotaSource(undefined);
    setLastRequestContextKey(null);
    setLastModel(null);
    setLastLatencyMs(null);
    setAttemptN(0);
    setResultCompletedAt(null);
  }, [viewMode, surfaceTarget, isStandaloneWindow]);

  const handleSave = useCallback(async (): Promise<boolean> => {
    if (isOriginalOverLimit || saveInFlightRef.current || layoutTransitionRef.current) return false;
    const requestParts = lastRequestContextKey?.split("|");
    const submittedOriginal =
      requestParts && isOptimizerRequestContext({ mode: requestParts[0], goal: requestParts[1] })
        ? requestParts.slice(2).join("|").trim()
        : "";
    const originalTrimmed = submittedOriginal || original.trim();
    const improvedTrimmed = improved.trim();
    if (!originalTrimmed || !improvedTrimmed) return false;
    const submittedResultRevision = resultRevision.current;
    const submittedError = latestErrorRef.current;
    const editorOwner = emailRequestOwner.current;
    const submittedLifetime = editorOwner.lifetime;
    saveInFlightRef.current = true;
    setSaving(true);
    try {
      await save(
        { original: originalTrimmed, improved: improvedTrimmed },
        BACKEND_MODE === "fastapi"
          ? async () => {
              const installationId = await getInstallationId();
              await apiClient.savePrompt(
                {
                  installation_id: installationId,
                  client: "extension",
                  client_version: browser.runtime.getManifest().version,
                  original_text: originalTrimmed,
                  improved_text: improvedTrimmed,
                  meta: { source: viewMode },
                },
                accountEpoch,
              );
            }
          : undefined,
        accountEpoch,
      );
      refreshLibraryCount();
      return true;
    } catch (err: unknown) {
      // Saving may finish after New, another Improve, or editor replacement.
      if (!editorOwner.mounted || editorOwner.lifetime !== submittedLifetime) return false;
      if (requiresAccountRecheck(err)) recheckAccountStatus();
      // Session rejection is independent of the current result's error toast.
      if (
        resultRevision.current !== submittedResultRevision ||
        (latestErrorRef.current !== null && latestErrorRef.current !== submittedError)
      )
        return false;
      const info: ErrorInfo =
        err instanceof LibraryStorageError
          ? { type: "generic", message: t.errorLibraryStorageMessage }
          : mapErrorToToast(err);
      setError(info);
      if (info.type === "rate-limit") {
        recoverQuota();
      }
      return false;
    } finally {
      saveInFlightRef.current = false;
      setSaving(false);
    }
  }, [
    original,
    improved,
    lastRequestContextKey,
    isOriginalOverLimit,
    refreshLibraryCount,
    mapErrorToToast,
    recoverQuota,
    recheckAccountStatus,
    viewMode,
    accountEpoch,
    t,
  ]);

  const handleDismissError = useCallback(() => setError(null), []);

  const handleGoalChange = useCallback((nextGoal: ImproveGoal) => {
    if (layoutTransitionRef.current) return;
    setSaveOnEditOnly(false);
    draftRevision.current++;
    pendingLaunchEmailOffer.current = false;
    setGoalIsUserSelected(true);
    setGoal(nextGoal);
  }, []);

  const handleModeSelection = useCallback(
    async (mode: AudienceMode) => {
      if (layoutTransitionRef.current || mode === audienceMode) return;
      draftRevision.current++;
      resultRevision.current++;
      pendingLaunchEmailOffer.current = false;
      setSaveOnEditOnly(false);
      setGoalIsUserSelected(false);
      setAudienceModeState(mode);
      setGoal(defaultGoalForMode(mode, detectedAiGoal));
      setEditingOriginal(true);
      setImproved("");
      setResultCompletedAt(null);
      setResultContext(null);
      setChanges([]);
      try {
        await setAudienceMode(mode);
      } catch {
        // Ignore storage write failures; mode stays active for current popup session.
      }
    },
    [audienceMode, detectedAiGoal],
  );

  // ── Render ───────────────────────────────────────────────────────────────────
  return (
    <div className={`popup-container ${viewMode}`}>
      {showEmailBonus && (
        <EmailBonusModal
          initialQuota={quotaInfo}
          requestEmail={requestEmailBonus}
          onClose={closeEmailBonus}
          confirmEmail={confirmEmailBonus}
          onInteract={engageEmailBonus}
        />
      )}
      <header className="header">
        <div className="header-brand">
          <img className="header-icon" src={APP_ICON_SRC} alt="" aria-hidden="true" />
          <div className="header-brand-text">
            <span className="header-title">{t.appName}</span>
          </div>
        </div>

        <div className="header-actions">
          {audienceMode && (
            <div className="mode-toggle" role="group" aria-label={t.modeLabel}>
              <button
                className={audienceMode === "ai" ? "selected" : ""}
                aria-pressed={audienceMode === "ai"}
                data-mode="ai"
                disabled={loading || layoutTransition}
                onClick={() => handleModeSelection("ai")}
              >
                <span aria-hidden="true">{t.modeShortAi}</span>
                <span className="sr-only">{t.modeBadgeAi}</span>
              </button>
              <button
                className={audienceMode === "content" ? "selected" : ""}
                aria-pressed={audienceMode === "content"}
                data-mode="content"
                disabled={loading || layoutTransition}
                onClick={() => handleModeSelection("content")}
              >
                <span aria-hidden="true">{t.modeShortContent}</span>
                <span className="sr-only">{t.modeBadgeContent}</span>
              </button>
            </div>
          )}

          {/* Rate-limit badge */}
          <div
            className="rate-limit-wrapper"
            onMouseEnter={() => {
              if (showRateLimitTooltip) setShowTooltip(true);
            }}
            onMouseLeave={() => setShowTooltip(false)}
            onFocus={() => {
              if (showRateLimitTooltip) setShowTooltip(true);
            }}
            onBlur={handleTooltipBlur}
          >
            <button
              type="button"
              className={`rate-limit-badge${showQuotaWarnings && isExhausted ? " exhausted" : showQuotaWarnings && isWarning ? " warning" : ""}`}
              title={rateLimitBadgeText}
              aria-describedby={showTooltip ? RATE_LIMIT_TOOLTIP_ID : undefined}
              aria-expanded={showRateLimitTooltip ? showTooltip : undefined}
            >
              {showRateLimitTooltip && <span className="status-dot" />}
              <span className="sr-only">{rateLimitBadgeText}</span>
              <span aria-hidden="true">
                {BACKEND_MODE === "fastapi" && displayedQuotaUnavailable
                  ? "—"
                  : BACKEND_MODE === "fastapi" && limitsLoaded
                    ? rateLimit.total > 0
                      ? `${rateLimit.remaining}/${rateLimit.total}`
                      : String(rateLimit.remaining)
                    : BACKEND_MODE !== "fastapi"
                      ? "∞"
                      : displayedQuotaUnavailable
                        ? "—"
                        : "…"}
              </span>
            </button>
            {showRateLimitTooltip && showTooltip && (
              <div className="rate-limit-tooltip" id={RATE_LIMIT_TOOLTIP_ID} role="tooltip">
                {displayedQuotaUnavailable ? (
                  <p>{t.tooltipUnavailable}</p>
                ) : !limitsLoaded ? (
                  <p>{t.tooltipLoading}</p>
                ) : isPaidQuota ? (
                  <p>
                    <strong>{t.quotaAvailable(rateLimit.remaining)}</strong>
                  </p>
                ) : (
                  <>
                    <p>
                      <strong>{t.tooltipRemaining(rateLimit.remaining, rateLimit.total)}</strong>{" "}
                      {t.tooltipImprovementsLeft}
                    </p>
                    <p>
                      {rateLimit.total > 0 ? t.tooltipDailyLimit(rateLimit.total) : ""}
                      {renewalMessage}
                    </p>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </header>
      <AccountControl
        ref={accountControl}
        disabled={!sessionDraftLoaded || loading || saving || layoutTransition}
        epoch={accountEpoch}
        quota={quotaInfo}
        paidContextIneligible={paidContextIneligible ?? null}
        beginWindowCheck={beginAccountWindowCheck}
        onStatusUnavailable={handleAccountStatusUnavailable}
        onStatusAvailable={handleAccountStatusAvailable}
        sessionRecheckPending={accountQuotaRecoveryNeeded.current}
        quotaUnavailable={packageLookupUnavailable || paidBalanceRestricted}
        verifiedPackageAbsence={packageLookup === "absence-only"}
        quotaLookupPending={
          quotaLookupPending &&
          (packageLookup !== "absence-only" || pendingQuotaLookup !== "installation")
        }
        onRetryQuota={() => recoverQuota()}
        onOpenPaidIntent={() => {
          pendingLaunchEmailOffer.current = false;
          const revision = ++draftRevision.current;
          const session = accountSessionRevision.current;
          return () =>
            revision === draftRevision.current &&
            session === accountSessionRevision.current &&
            !accountQuotaRecoveryNeeded.current;
        }}
        onOpenPaid={async (operation) => {
          if (
            !sessionDraftLoaded ||
            !operation.result ||
            accountQuotaRecoveryNeeded.current ||
            activeRequestRef.current ||
            saveInFlightRef.current ||
            layoutTransitionRef.current
          )
            return;
          const result = operation.result;
          const revision = draftRevision.current;
          const session = accountSessionRevision.current;
          const history: PaidHistoryReceipt = {
            operation_id: operation.operation_id,
            idempotency_key: operation.idempotency_key,
            original_text: operation.original_text,
            audience_mode: operation.audience_mode,
            goal: operation.goal,
            status: operation.status,
          };
          const compactHistory = await compactPopupPaidHistoryDelivery({
            ...sessionDraft,
            accountEpoch: accountEpoch ?? "",
            original: operation.original_text,
            improved: result.improved_text,
            audienceMode: operation.audience_mode,
            goal: operation.goal,
            lastRequestId: result.request_id,
            paidHistoryDelivery: {
              requestId: result.request_id,
              text: result.improved_text,
              receipt: history,
            },
          });
          if (
            !compactHistory ||
            revision !== draftRevision.current ||
            session !== accountSessionRevision.current ||
            activeRequestRef.current ||
            saveInFlightRef.current ||
            layoutTransitionRef.current
          )
            return;
          pendingPaidDelivery.current = {
            id: result.request_id,
            text: result.improved_text,
            history,
            compactHistory,
          };
          setOriginal(operation.original_text);
          resultRevision.current++;
          setImproved(result.improved_text);
          setAudienceModeState(operation.audience_mode);
          setGoal(operation.goal);
          setGoalIsUserSelected(true);
          setResultContext({ mode: operation.audience_mode, goal: operation.goal });
          setChanges(result.changes ?? []);
          setLastRequestId(result.request_id);
          setResultQuotaSource("paid");
          setLastRequestContextKey(
            `${operation.audience_mode}|${operation.goal}|${operation.original_text.trim()}`,
          );
          setLastModel(result.model ?? null);
          setLastLatencyMs(result.latency_ms ?? null);
          setResultCompletedAt(Date.parse(operation.finished_at ?? operation.created_at));
          setEditingOriginal(false);
          setSaveOnEditOnly(false);
          setSourceTabId(undefined);
          setSourceSessionId(undefined);
          setError(null);
          setActiveTab("improve");
        }}
      />

      <nav className="tab-bar">
        <button
          className={`tab${activeTab === "improve" ? " active" : ""}`}
          disabled={layoutTransition}
          onClick={() => {
            if (layoutTransitionRef.current) return;
            if (activeTab !== "improve") draftRevision.current++;
            setActiveTab("improve");
          }}
        >
          {t.tabImprove}
        </button>
        <button
          className={`tab${activeTab === "library" ? " active" : ""}`}
          disabled={layoutTransition}
          onClick={() => {
            if (layoutTransitionRef.current) return;
            if (activeTab !== "library") draftRevision.current++;
            setActiveTab("library");
            refreshLibraryCount();
          }}
        >
          {t.tabLibrary}
          {libraryCount > 0 && <span className="tab-badge">{libraryCount}</span>}
        </button>
      </nav>

      <div className="tab-content">
        {error && (
          <ErrorToast
            error={
              paidRefusalNeedsCheck
                ? {
                    type: "generic",
                    message: quotaLookupPending ? t.packageChecking : t.packageUnavailable,
                  }
                : paidRecoveryNeedsWindow
                  ? { ...error, message: t.errorPaidRecoveryWindow }
                  : error
            }
            onDismiss={handleDismissError}
            retryLabel={paidRecoveryNeedsWindow ? t.checkPaidRecoveryWindow : undefined}
            onRetry={
              activeTab === "improve" &&
              sourceContextReady &&
              !loading &&
              !layoutTransition &&
              (!isOriginalOverLimit || hasPaidRecoveryKey) &&
              error.retryImproveKey === recoveryInputKey
                ? () => {
                    if (latestErrorRef.current !== error) return;
                    if (paidRecoveryNeedsWindow) {
                      if (accountQuotaRecoveryNeeded.current)
                        accountControl.current?.refreshStatus();
                      recoverQuota();
                    } else void handleImprove();
                  }
                : undefined
            }
          />
        )}
        {BACKEND_MODE === "fastapi" &&
          (limitsUnavailable ||
            packageLookupUnavailable ||
            (paidRefusalNeedsCheck && !quotaLookupPending)) && (
            <button
              type="button"
              className="btn-secondary"
              onClick={() => {
                if (accountQuotaRecoveryNeeded.current) accountControl.current?.refreshStatus();
                if (
                  !limitsLoaded ||
                  displayedQuotaUnavailable ||
                  !accountQuotaRecoveryNeeded.current
                )
                  recoverQuota();
              }}
            >
              {t.rateLimitRetry}
            </button>
          )}
        {canResumeEmailVerification &&
          !showEmailBonus &&
          !(activeTab === "improve" && showQuotaWarnings && isExhausted && !isQuotaPending) && (
            <button type="button" className="btn-secondary" onClick={openEmailBonus}>
              {t.emailBonusConfirm}
            </button>
          )}
        {activeTab === "improve" ? (
          <>
            {showQuotaWarnings && isExhausted && (
              <div className="upgrade-banner">
                <p>
                  {isQuotaPending
                    ? t.quotaPending
                    : isPaidQuota
                      ? t.paidQuotaExhausted
                      : t.exhaustedTitle}
                </p>
                {!isPaidQuota && emailBonusNotice && (
                  <p role="status">{t.emailBonusAlreadyClaimed}</p>
                )}
                {!isQuotaPending && !isPaidQuota && (
                  <>
                    <p>{renewalMessage}</p>
                    {!quotaInfo?.bonus_claimed && (
                      <button className="btn-upgrade" onClick={openEmailBonus}>
                        {t.emailBonusTitle}
                      </button>
                    )}
                  </>
                )}
              </div>
            )}
            {!modeReady ? null : audienceMode ? (
              <>
                <PromptForm
                  original={original}
                  maxInputChars={BACKEND_MODE === "fastapi" ? promptInputMaxChars : null}
                  allowRecovery={canRecoverPaid}
                  mode={audienceMode}
                  goal={goal}
                  loading={loading || layoutTransition}
                  submitDisabled={
                    !sourceContextReady ||
                    paidRecoveryNeedsWindow ||
                    (enforceInstallationQuota &&
                      !isQuotaPending &&
                      !canRecoverPaid &&
                      !errorRequiresPaidContext)
                  }
                  hidden={loading || Boolean(improved && !editingOriginal)}
                  onGoalChange={handleGoalChange}
                  onOriginalChange={(text) => {
                    if (layoutTransitionRef.current) return;
                    setSaveOnEditOnly(false);
                    draftRevision.current++;
                    pendingLaunchEmailOffer.current = false;
                    setOriginal(text);
                    setEditingOriginal(true);
                    if (error?.message === t.errorInputTooLong(promptInputMaxChars)) setError(null);
                  }}
                  onImprove={handleImprove}
                />
                {editingOriginal && improved && !loading && (
                  <button
                    type="button"
                    className="email-bonus-return"
                    onClick={() => setEditingOriginal(false)}
                  >
                    {t.returnToResult}
                  </button>
                )}
                {loading && (
                  <ProcessingScreen
                    mode={processingContext?.mode ?? audienceMode}
                    goal={processingContext?.goal ?? goal}
                    onCancel={handleCancel}
                  />
                )}
                {improved && (
                  <OptimizerResult
                    improved={improved}
                    changes={changes}
                    goal={resultContext?.goal ?? goal}
                    hidden={loading || editingOriginal}
                    disabled={layoutTransition}
                    onEdit={() => {
                      if (layoutTransitionRef.current) return;
                      setEditingOriginal(true);
                    }}
                    onNew={handleNew}
                    lengthWarning={
                      isOriginalOverLimit ? t.errorInputTooLong(promptInputMaxChars) : undefined
                    }
                    actions={
                      <>
                        <ActionBar
                          accountEpoch={accountEpoch}
                          improved={improved}
                          targetTabId={targetTabId}
                          targetSessionId={targetSessionId}
                          disabled={!improved || layoutTransition}
                          saveDisabled={isOriginalOverLimit || layoutTransition}
                          onSave={handleSave}
                          requestId={lastRequestId}
                          quotaSource={resultQuotaSource}
                          source={viewMode}
                          model={lastModel}
                          latencyMs={lastLatencyMs}
                        />
                        {FEATURES.OPEN_AND_PASTE && (
                          <SiteIcons
                            accountEpoch={accountEpoch}
                            improved={improved}
                            disabled={!improved || layoutTransition}
                          />
                        )}
                      </>
                    }
                  />
                )}
              </>
            ) : (
              <div className="mode-onboarding">
                <h3>{t.settingsModeRequiredTitle}</h3>
                <p>{t.settingsModeRequiredSubtitle}</p>
                <button
                  type="button"
                  className="mode-onboarding-card"
                  disabled={layoutTransition}
                  data-mode="ai"
                  onClick={() => handleModeSelection("ai")}
                >
                  <strong>{t.onboardingAiTitle}</strong>
                  <span>{t.onboardingAiDescription}</span>
                </button>
                <button
                  type="button"
                  className="mode-onboarding-card"
                  disabled={layoutTransition}
                  data-mode="content"
                  onClick={() => handleModeSelection("content")}
                >
                  <strong>{t.onboardingContentTitle}</strong>
                  <span>{t.onboardingContentDescription}</span>
                </button>
              </div>
            )}
          </>
        ) : (
          <Library
            onCountChange={setLibraryCount}
            onSearchChange={() => {
              draftRevision.current++;
            }}
          />
        )}
      </div>
      <footer className="utility-footer">
        <RatingBar />
        <button
          type="button"
          className="layout-toggle-btn"
          disabled={
            !sessionDraftLoaded ||
            loading ||
            saving ||
            layoutTransition ||
            (viewMode === "popup" && layoutTargetLoading)
          }
          title={viewMode === "popup" ? t.switchToSidebar : t.switchToPopup}
          aria-label={viewMode === "popup" ? t.switchToSidebar : t.switchToPopup}
          onClick={handleLayoutToggle}
        >
          <LayoutSidebarRightIcon
            className="layout-toggle-icon"
            mirrored={viewMode === "sidepanel"}
          />
        </button>
      </footer>
    </div>
  );
}

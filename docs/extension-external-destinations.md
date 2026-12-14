# Extension External Destinations

This document lists external destinations opened by the browser extension production bundle.

## Release URLs

| Destination | Env var | Default production behavior | Data/privacy note |
| --- | --- | --- | --- |
| Backend API | `VITE_API_BASE_URL` | `https://api.anytoolai.store` | Receives prompt improvement, essential installation registration (installation ID and install timestamp, independent of analytics consent), quota/email verification, and usage/technical analytics payloads described by backend API docs and store disclosure. |
| Payment Portal login | Backend `PORTAL_AUTHORIZE_URL` (no extension credential/config) | Disabled until server-side consumer registration is configured. Opens only after Sign in. | OAuth authorization redirect: sends consumer ID, fixed backend callback, random state and S256 PKCE challenge. Login links the installation ID to the verified portal account; service keys and delegated tokens stay on the server. This is separate from the public product card opened by Buy. See [portal auth](portal-auth.md). |
| Payment Portal product card (Buy) | Backend `/v1/auth/config` `purchase_url`, derived from the `PORTAL_AUTHORIZE_URL` origin and `PORTAL_REGION` | Opens `https://<portal-host>/{region}/products/prompt_optimizer` in a new tab after Buy. Available only when Portal login is configured/enabled, `PORTAL_PAID_ACCESS_ENABLED=true`, and the normal Chrome editor using the FastAPI backend is eligible. Guests may open it; signed-in users also require a healthy authenticated session and package lookup. | Public product URL: no account ID, installation ID, credentials, tokens, state, PKCE parameters, query string, or fragment are appended. Opening the card grants no quota; paid access is confirmed by the backend. |
| Welcome page | `VITE_WELCOME_PAGE_URL` | `https://anytoolai-welcome.netlify.app/prompt-optimizer/` | Opened after install. No extension data is appended by the extension. |
| Feedback form | `VITE_FEEDBACK_URL` | Google Forms URL currently used in `extension/shared/constants.ts` | Remains enabled for production. The form must be owned by the PromptOptimizer/AnyTool product account, and the store privacy disclosure must state that feedback submitted through Google Forms is processed by Google Forms and may include user-entered text. |
| Chrome Web Store review page | `VITE_CWS_REVIEW_URL` | PromptOptimizer review page for extension ID `fbageijibmjblopdbgpdcpkojhnjjbpe` | Opens for ratings of 4 or 5. An HTTPS environment value can override the default URL. |

Only HTTPS URLs are accepted for release-facing URLs. Invalid or non-HTTPS `VITE_CWS_REVIEW_URL` values fall back to the default PromptOptimizer review page.

Buy refreshes account/config readiness before navigation and remains disabled while the editor is loading or saving, during layout/account transitions, when account or package status is unavailable, or when paid access is disabled. A retained account requiring sign-in again cannot open checkout. Firefox, ordinary incognito toolbar popups, unresolved editor contexts and private hotkey quota-only windows do not expose this editor checkout flow. Loopback HTTP for Portal development requires explicit backend and extension opt-in and is not a production destination.

## Optional email bonus data

The email bonus sends the address and installation ID to the configured backend to verify ownership, award the one-time bonus, and prevent repeat claims. Firefox declares `personallyIdentifyingInfo` as optional. The email dialog provides a consent checkbox: on Firefox with native data consent it requests/removes that permission; on older supported versions it stores an explicit opt-in locally. Both requesting and confirming a code check current consent in the background before contacting the API. Turning consent off prevents further email-bonus requests; it does not remove the server's existing claim record used to prevent duplicate bonuses.

Private hotkey quota windows contain only quota information and a session-bound return target. They never mount the editor or restore/save regular drafts. Returning focuses the source tab and closes the quota window; private prompt text and generated results remain in the source page.

The installation timestamp is written to `storage.local`, with an additional journal attempted first in extension-owned IndexedDB. A valid local timestamp or confirmed registration remains usable when IndexedDB is unavailable. When the local timestamp is missing, the journal enables recovery across browser restarts independently of Firefox alarms and is removed after successful registration. Alarms schedule retries but are not the persistent record.

## Release Checklist

- Verify any `VITE_CWS_REVIEW_URL` override points to the intended Chrome Web Store review page.
- Before enabling `PORTAL_PAID_ACCESS_ENABLED`, verify the intended Portal region/product card and payment flow are ready, Portal login/consumer registration is configured, and the backend paid-access integration is ready.
- Verify `/v1/auth/config` supplies the intended HTTPS `/{region}/products/prompt_optimizer` URL only with login enabled and paid rollout enabled; confirm the URL contains no account/installation identifiers, credentials, tokens, PKCE parameters, query string, or fragment.
- Verify Buy in an eligible normal Chrome editor for both guests and signed-in accounts with healthy session/package readiness; check that disabled rollout, unavailable status, account transitions, Firefox, ordinary incognito toolbar popups, unresolved contexts and private quota-only windows cannot launch checkout.
- Verify returning from checkout refreshes backend-confirmed package state; canceling or merely opening the product card must not grant quota. Review store privacy/data disclosure for the enabled Portal login and purchase flow.
- Verify the Google Forms feedback URL is owned by the product account before release.
- Include Google Forms feedback collection in Chrome Web Store privacy/data disclosure.
- Run `npm run build` and `npm run zip` from `extension/`, then inspect the generated bundle for placeholder URLs.

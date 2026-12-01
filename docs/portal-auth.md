# Payment Portal login (ANY-955)

**Draft implementation; keep disabled.** The existing adapter is not yet compatible with the producer contract found in Payment Portal `origin/main` at `7826d696`. Registration, contract alignment and live acceptance are deferred. The configuration examples below are placeholders.

Chrome login runs in the extension background via `chrome.identity.launchWebAuthFlow`, so closing the action popup does not cancel it. Every attempt generates independent 256-bit state and a PKCE verifier. The extension saves these in `storage.session` before opening the portal, sends only the S256 challenge to `/v1/auth/start`, and verifies state and the exact Chromium redirect origin/path before exchanging the code.

The portal callback registered for the consumer is **the backend HTTPS URL**, never the Chromium URL. `/v1/auth/callback` resolves the server-side state record and redirects to `https://<initiating-extension-id>.chromiumapp.org/portal-callback#code=…&state=…`. The extension ID must be an exact `chrome-extension://…` entry in `ALLOWED_ORIGINS`. No request-supplied redirect target is accepted. Callback responses use `no-store` and `no-referrer`.

The backend atomically consumes each attempt, checks the PKCE verifier, exchanges the one-time code using its service credentials, and introspects the delegated session. It returns a separate random session handle; the delegated token stays in Redis. Protected requests introspect again and require matching `consumer_id`, configured `tenant_id`/`region`, and the same `user_id` as at login. No caching is introduced in ANY-955. Invalid/expired/revoked sessions return 401 without guest fallback. Logout deletes the local backend handle even if the delegated session remains valid at the portal. Closing the browser clears extension session storage and requires a new login. Before publishing an exchanged session, its expiry is checked inside the account/storage locks before changing credentials or removing transient data, again before installing the token after asynchronous preparation, and after each final credentials/nonce/owner publication write completes. Expiry during any of these writes runs the existing rollback and revocation path. An expired response is rejected and its backend handle revoked while preserving the previous account and drafts. An interactive Chrome window may remain open beyond the 15-minute PKCE attempt lifetime; the UI continues to show sign-in pending until that native flow and cleanup finish. Close an abandoned/expired window before retrying. The next sign-in creates fresh state and a fresh verifier; completing an expired window never exchanges its code.

Login history is stored in `portal_identity_links` (migration `009`), with the original installation ID and verified canonical owner. Existing consent-controlled guest analytics remain unchanged and can be joined by installation ID and login timestamps. This history does not reclassify guest usage or debit a paid allowance.

Saved libraries are separated by SHA-256 of `[tenant_id, region, user_id]`. The existing `library` key remains the guest library. Login/logout clears transient results, drafts and pending saves, changes the browser handoff nonce, and reloads open editors. Stale request results and editor autosaves are rejected using the account epoch. Guest installation ID, quota and email bonus are preserved. Authenticated improve calls currently still use the existing guest execution path; paid access/debit belong to ANY-956/957.

## Server configuration

Set all seven variables together in the backend environment (`infra/.env` for Compose). Missing all variables leaves portal login disabled; partial/invalid configuration fails startup. Do not put service credentials in a `VITE_*` variable, extension build or ticket.

```dotenv
PORTAL_API_URL=https://portal-api.example.com
PORTAL_AUTHORIZE_URL=https://portal.example.com/authorize
PORTAL_SERVICE_KEY=<server-side-secret>
PORTAL_CONSUMER_ID=<registered-consumer>
PORTAL_TENANT_ID=<tenant>
PORTAL_REGION=<region>
PORTAL_CALLBACK_URL=https://api.anytoolai.store/v1/auth/callback
```

Before enabling login behind Caddy, set `FORWARDED_ALLOW_IPS` in `infra/.env` to the actual backend-facing Caddy peer IP(s), and recreate the API container. This deployment uses an external Payment Portal Caddy, so its address must be determined on the target network; the repository does not assume a fixed container IP. Uvicorn otherwise trusts only loopback, causing proxied users to share one login IP bucket. Verify distinct clients receive separate buckets and direct forged forwarding headers do not change custody. Never use `*`.

Apply `alembic upgrade head` before enabling the configuration. Register the exact callback with the portal, add every permitted Chrome extension ID to `ALLOWED_ORIGINS`, and rebuild the extension to include the `identity` permission. No portal host permission is needed: only the browser navigation goes to the portal. The Chrome manifest requires version 116 or later, which keeps the service worker alive while `launchWebAuthFlow` is pending. Firefox continues to use the existing guest path; this ticket targets Chrome.

Run Uvicorn with `--no-access-log` (included in the image/dev Compose commands); `prompttune.access` already records paths without queries. Caddy filters callback code/state and drops response Location in both global runtime logs and site access logs using the official [log filter syntax](https://caddyserver.com/docs/caddyfile/directives/log). Any additional ingress or debug logging must also avoid callback query strings, Location, Authorization and request bodies for exchange.

## Portal adapter contract and outstanding live acceptance

**Known producer incompatibilities; not verified against a running Portal.** ANY-961 owns registration and the test endpoint/credentials handoff. The local portal working tree was on the old `ANY-103` branch; subsequent inspection found the actual [product backend contract at 7826d696](https://github.com/gushinets/payments-portal/blob/7826d696/docs/contracts/product-backend-api/README.md) in `origin/main`.

The current adapter and tests still use the provisional schema listed below. Before enabling login, align these differences:

- Authorize is `/[locale]/backend/authorize` and accepts exactly `consumer_id`, `state`, `code_challenge`, `code_challenge_method`; it refuses the currently added `response_type`/`redirect_uri` fields.
- The registered backend callback receives code/state in the URL fragment, not a server-visible query. Add the callback relay page/flow needed to pass the fragment safely to the initiating extension; the current GET handler alone cannot read it.
- Exchange accepts only `{code, code_verifier}`. Consumer identity comes from service authentication. Its V2 response contains `expires_at`, canonical scope, `consumer_policy_revision` and `token_type`, not `expires_in`.
- Introspection accepts `{access_token}` and returns V2 canonical scope, `consumer_policy_revision` and `valid_until`; there is no `active` flag. Validate the producer schema and expiry instead of the provisional response.

The site `https://any-tool-ai.ru` serves the portal and `/ru/backend/authorize`, but unauthenticated GET and empty-body POST checks for both internal backend-session endpoints returned HTTP 404. This does not identify a working production service API. Configured Optimizer consumer credentials/callback registration were not found in the available environment files. Keep live checks as NOT RUN and do not treat passing provisional fixture tests as proof of producer compatibility.

The following describes the **current provisional adapter**, not the authoritative Portal contract:

- Authorize: configured URL with `consumer_id`, `response_type=code`, fixed `redirect_uri`, `state`, `code_challenge`, `code_challenge_method=S256`. Portal must preserve this attempt through registration and email verification.
- `POST /internal/v1/backend-sessions/exchange`: service `Authorization: Bearer <PORTAL_SERVICE_KEY>`; JSON `{consumer_id, code, code_verifier, redirect_uri}`. Expected response `{access_token: string, expires_in: positive number}`. Portal must atomically reject expired/replayed codes and bind each code to its consumer, callback and PKCE challenge.
- `POST /internal/v1/backend-sessions/introspect`: same service auth; JSON `{consumer_id, token}`. Expected response `{active: boolean, tenant_id: string, region: string, user_id: string, consumer_id: string}`. Only literal `active: true` and exact scope matches authorize requests.
- Redirects are not followed by the backend client; errors never expose portal response bodies or credentials. Upstream 400/401/403/404/410 become 401; transport/other upstream failures become 503.
- Local sessions expire no later than `min(expires_in, 24 hours)` and are introspected on each protected operation. Attempts expire in 15 minutes and are consumed on the first exchange, including failed verifier/code attempts. An interrupted or failed exchange starts a fresh login; it is never blindly retried.

## Acceptance on the test portal

1. Configure the registered consumer/callback/credentials from ANY-961 and migrate the backend. Confirm `/v1/auth/config` reports `enabled: true`.
2. Load a Chrome build with its allowlisted extension ID. Click Sign in, close the extension popup, register and confirm email, then reopen the extension. Repeat with an existing account. Verify the same installation ID and the expected verified portal user.
3. Sign in from a second installation. Verify identical tenant/region/user and distinct installation IDs in `portal_identity_links`.
4. Substitute state/verifier, expire/reuse a code, cancel the portal window, and revoke/expire the portal session. No invalid session may be created. Invalid authenticated improve/save requests must return 401 before quota reservation; logout restores the guest path.
5. Save an account result, leave it open in a side panel and standalone window, and log out from another surface while requests/saves are in flight. Open another account. The old library/results must not appear. Sign back into the first account to confirm its library is preserved separately; guest library/quota/email bonus must also be unchanged.
6. Check API/ingress logs for callback code/state, verifier, credentials and tokens; none should be present. Record real Portal build/configuration and PASS/FAIL evidence without secrets. These real registration/email/Chrome checks have not been run by the fixture tests.

Local checks use `backend/.venv/bin/pytest backend/tests`, extension `npm test`, `npm run typecheck`, `npm run lint`, and `npm run build`. PostgreSQL integration tests require `QUOTA_TEST_DATABASE_URL`; Redis integration tests require `ABUSE_TEST_REDIS_URL`. Use disposable test services. Missing integration services produce skips, not evidence of a live check. Migration `009` was separately exercised through upgrade, downgrade to `008`, and upgrade on a disposable PostgreSQL 16 instance during implementation.

### Review regression coverage

Popup bootstrap loads selections after account initialization under the shared account lock. Stored custody epochs are checked before restore and retained for autosaves; initialization failures keep editors blocked and expose a localized Retry action. Input-only quota launches carry the epoch captured by the failed improve request.

Account publication uses a private recovery journal in session storage and a public in-progress marker in local storage. A pending journal blocks operations and is recovered by AUTH_INIT even if final publication already cleared the public marker and rollback failed. Successful publication records a committed journal before cleanup, so failure to remove that journal does not replay the previous account. New transitions cannot overwrite a pending journal. Native selections also reject pending recovery before initialization to preserve their source custody. Content insertion validates private recovery state in the background without triggering initialization, then rechecks the public epoch/marker locally; session storage access stays restricted to trusted contexts. Credential/library access is blocked during incomplete transitions. Storage failures roll back the prior session/owner/epoch; if rollback also fails, AUTH_INIT retries recovery before editors mount. Recovery without a surviving session journal restores a fresh guest context. Local backend session responses use the same absolute deadline enforced by Redis, including when identity-link commits are slow.

### Startup, capacity and admission review fixes

Native context-menu selections retain custody across initialization: selections delivered during a live owner publication or queued across one are rejected, including the gap before the storage transition marker is written. Cold browser startup can still recover stale ownership to guest before assigning a new selection its epoch. The captured epoch is passed through handoff persistence and checked before writing. Hotkey requests first prepare account state, then capture text and submit its account epoch; popup requests submit the editor’s stored epoch. The background validates that submitted epoch before loading credentials and again before returning success, including the transition marker. Content scripts also recheck custody before inserting a delivered result. Manual Insert and Open-and-paste messages carry the editor’s source epoch through tab lookup/load and validate it, including the transition marker, immediately before changing the field. A first launch after browser restart therefore belongs to the recovered guest context and is not deleted by the popup's subsequent initialization.

All guest and account libraries share one 6 MiB byte budget, leaving capacity for drafts, handoffs, pending saves and settings within Chrome's shared local-storage quota. Successful saves evict the oldest eligible entries across libraries atomically with the new result. Before a remote save, only the pending reservation is written; if it cannot fit, the save fails before the remote request. No library is pruned until the successful result is committed. Failed remote saves preserve every library.

The private account recovery journal includes transient drafts, handoffs and pending saves as well as credentials/custody metadata. A failed publication restores these local records together before unblocking the previous context.

Configured `/v1/auth/start` checks a fixed global admission bucket (1000 requests per 15 minutes) and an IP bucket (10 per minute), before allocating an attempt. One Redis Lua operation decides both limits atomically and increments both counters only for admitted requests. Shared exhaustion is checked before any per-IP allocation; per-IP rejections leave the shared counter unchanged. Refusals return HTTP 429 and Retry-After. The ordinary guest/email/installation throttles retain their existing behavior.

### Extension exchange deadline

The extension allows 28 seconds for `/v1/auth/exchange`. The backend limits response waiting to 24 seconds across attempt consumption, both Portal calls, identity-link persistence/DB close and Redis publication, followed by at most two seconds of shielded session cleanup on failure or cancellation. The operation owns its DB session in a separate retained task: a slow database cancellation/close cannot delay the timeout response. Redis publication occurs only after commit and DB close, with deadline and abandonment checks preventing a late database completion from creating a session. A late Redis write is cleaned by the operation as well as the request. A session that expires during the database commit returns 503 and is deleted without extending its deadline. Ordinary auth requests retain their 15-second deadline. A hung exchange still times out and clears the pending attempt; no automatic code exchange retry is introduced. These budgets leave room for response transport and client cleanup before the [Chrome MV3 30-second fetch response limit](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle#idle-and-shutdown); `launchWebAuthFlow` has already resolved by this point. Virtual-clock regressions cover successful 16- and 24-second exchanges, cleanup at 28 seconds and the shorter ordinary-auth deadline. Producer integration remains deferred.

Login admission uses the ASGI peer address resolved by Uvicorn, rather than reading raw forwarding headers. When running behind Caddy, configure Uvicorn’s `FORWARDED_ALLOW_IPS` with the actual trusted proxy addresses; never trust every peer. Direct callers cannot rotate `X-Forwarded-For` or `X-Real-IP` to bypass the login IP limit.

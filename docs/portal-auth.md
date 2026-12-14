# Payment Portal login (ANY-955)

Chrome login uses background-owned PKCE and Portal V2. The registered backend callback is a fragment relay page; delegated Portal credentials stay on the backend, while the extension receives an independent opaque session handle. ANY-956 adds manifest publication and purchased authority below. DEV-957 adds durable paid execution, reservation, consumption and owner-only result replay.

## Paid capability and access (ANY-956)

The stable technical tuple is `product_id=prompt_optimizer`,
`metric_key=prompt_optimizer.improvements`, `unit=improvement`. One unit means
one successfully saved improvement that its verified owner can reopen. Consumer
and technical source are `prompt-optimizer`; PromptTune is the sole usage owner.
These are the identifiers requested in ANY-962, independently of LBX's commercial
service quantity. No price, purchased quantity or guest allowance is declared by
the technical manifest.

Add the reverse direction separately from the seven login values:

```dotenv
PORTAL_BACKEND_SERVICE_KEY=<Portal-to-PromptTune service key>
# Optional during rotation only:
# PORTAL_BACKEND_PREVIOUS_SERVICE_KEY=<previous Portal-to-PromptTune service key>
PORTAL_BACKEND_PERMISSIONS=manifest:read,access:invalidate
PORTAL_PAID_ACCESS_ENABLED=true
```

The existing `PORTAL_SERVICE_KEY` is PromptTune → Portal and needs
`access-snapshot:read` in addition to the login permissions. The reverse key must
contain 32–256 Bearer-safe characters (`A-Z`, `a-z`, digits, `._~+/-`) with at most
two trailing `=` padding characters, matching Portal's registry. It must be
different, stays server-side and grants only the explicitly listed backend
permissions. Never put either key in extension configuration. Login-only setup
continues to work with paid access disabled (the default). Manifest publication
can be enabled with the reverse key and `manifest:read` before enabling snapshot
reads. Enabling paid checks requires `access:invalidate` so revocations have a
configured receiver. Both directions use the same configured consumer/tenant/region.

For reverse-key rotation, first deploy PromptTune with the new current key and
the old key in `PORTAL_BACKEND_PREVIOUS_SERVICE_KEY`. Both keys use the same
permissions and scope on manifest and invalidation routes. Then switch Portal's
outbound current key. Keep the overlap until all senders have switched and
pending deliveries have drained; remove the previous slot afterwards. The
previous slot is optional, requires a current slot and has the same format rules.
Current reverse, previous reverse and forward keys must all differ. Rotation
alone changes neither consumer policy nor access revisions. A delivery already
parked by an earlier invalid credential requires Portal's operator retry after
configuration repair; merely switching keys does not revive parked work.

Apply `alembic upgrade head` (migration `010`) before enabling paid checks.
In Portal's registry, add `prompt_optimizer` to this consumer's `allowed_products`
and `access-snapshot:read` to permissions, then increase
`consumer_policy_revision` above the installed value, for example 1 → 2. Restart
Portal with the updated registration and sign in again to obtain a session for
the current policy. Callback/origin registration and local loopback opt-in follow
ANY-961 and the isolated development instructions below.

### Service endpoints

`GET /internal/v1/capability-manifest?tenant_id=anytoolai&region=ru` requires the
reverse Bearer with `manifest:read`. It returns complete manifest V1 with the
product and metric enabled, UTC `generated_at` and a semantic `manifest_version`.
The version is SHA-256 of compact, sorted-key, UTF-8 JSON with unescaped Unicode
over `schema_version`, `tenant_id`, `region`, `products`, `usage_metrics` (products
ordered by product ID, metrics by metric key; each currently contains one item).
Timestamps are excluded. Tenant and region must each occur exactly once.

`POST /internal/v1/access-invalidations` requires the reverse Bearer with
`access:invalidate` and a bounded V1 body:

```json
{
  "schema_version": 1,
  "tenant_id": "anytoolai",
  "region": "ru",
  "user_id": "11111111-1111-4111-8111-111111111111",
  "access_revision": 8
}
```

The destination credential selects the consumer. PostgreSQL locks the scoped
consumer/user row and raises its access floor monotonically. `204` is sent only
after commit, including for duplicate/lower revisions. Storage/lock/commit failure
returns `503`; no successful acknowledgment is guessed. Invalidations remain
accepted when snapshot reads are disabled. They do not delete results or usage.

Both endpoints reject browser `Origin`, including CORS preflights, foreign
credentials, missing permissions and foreign scope. Internal paths never return
CORS allow headers. Responses, including refusals and generated 500 errors, carry
`Cache-Control: no-store` at the outer ASGI response boundary.
Missing/foreign keys return 401 with `WWW-Authenticate: Bearer`,
scope/permission/browser refusal 403, malformed
scope/body 422. Exactly one `Authorization` header is required; even identical
duplicates are refused. Do not send user sessions to these service routes.

### Verified purchased authority

`GET /v1/paid-access` requires a local opaque Portal session and introspects it.
The user ID comes exclusively from that verified session. Client-supplied query
parameters cannot select another owner. A successful response contains the scoped
owner, consumer policy/access revisions, `allowance_id`, product, metric, unit,
Portal's purchased `quantity`, effective authority `expires_at` and nullable
`grant_valid_until`. Quantity is a ceiling, not remaining capacity or an execution
permit. It has no relationship to the monthly guest quota, minute limits or email
bonus. Null grant expiry means no grant end; the snapshot/session authority still
has a finite expiry and must be refreshed.

The backend sends a fresh service-authenticated
`GET /internal/v1/access-snapshots/{verified_user_id}?tenant_id=…&region=…` to
Portal. It accepts only V3, matching consumer, tenant, region, canonical user UUID
and the freshly introspected policy revision. All grant/product/metric/unit and
allowance fields are validated, including nonnegative safe-integer quantity.
Only this consumer's single supported product/metric/package is accepted;
unexpected extra or duplicate authority is refused. UTC deadlines must use the
contract's seconds and optional fraction with `Z` or `+00:00`. Reads are bounded
to 256 KiB and six seconds total. They request identity encoding, reject encoded
responses before reading/decompressing them and check raw lengths before copying
chunks into the bounded body. They do not follow redirects and do not use ambient
HTTP proxy credentials. Explicit `SSL_CERT_FILE`/`SSL_CERT_DIR` trust is preserved
with certificate and hostname verification enabled. No stale cache fallback
extends authority during outage.

Each protected identity check durably observes policy revision P before returning
to a handler when paid checks are enabled. Once an introspection's complete shape
and scope are verified, its service policy is observed even if the delegated-user
deadline or local handle has expired while awaiting Portal; that request still
returns 401. Malformed or foreign-scope responses cannot advance the policy floor.
Introspection must contain exactly the seven V2 response fields; unknown fields
return the dependency 503 before observation and preserve an existing local handle.
Raw identity responses and refusals reject duplicate JSON member names, including
escaped spellings and nested members, before field validation or refusal handling.
Ambiguous responses return 503 without observing policy or deleting a local handle.
Per scoped user, `portal_access_states`
retains independent monotonic P/R floors and the latest accepted semantic digest.
Snapshot install, invalidation and admission recheck serialize on the same row.
A coherent, unexpired snapshot is installed before enforcing the caller's session
deadline. A valid revocation received by an expired caller therefore still fences
an older in-flight snapshot, while that caller receives 401.
A lower P/R cannot restore access after logout, process restart or failed fetch.
Paid admission compares P with the committed observed policy floor before issuing
the snapshot GET, refusing a known-stale P without upstream I/O (503, or 401 if
the session has expired). The post-fetch locked check still handles concurrent
policy advances. Identity-only validation of a live older-P session remains
allowed and does not authorize a new paid operation.
Changed grants or complete allowance terms at the same P/R are an integration
conflict; refreshed timestamps alone are allowed. Valid empty/revoked snapshots
also advance durable state before access is denied. A higher policy never lowers
the access revision. Deadline checks use PostgreSQL time after acquiring the lock
and include the verified session deadline. Session expiry is checked separately
and returns 401 even when an empty package or an expired snapshot is also observed.
The positive path checks session, snapshot and grant deadlines again using UTC
immediately after its final commit, with no further database wait before returning
authority. Expiry during that commit therefore returns 401 for a session or 503
for snapshot/grant authority instead of a successful expired response.

The observational route returns:

- 200: a matching current positive package, without counters or reservation;
- 401: missing/invalid/expired user session;
- 403 with `detail.code=paid_access_denied`: verified absence of a usable package,
  expired grant or zero purchased quantity;
- 503 with `detail.code=paid_access_disabled`: paid execution is explicitly disabled;
  signed-in new work may use the installation quota while login remains enabled;
- 503 with `detail.code=paid_access_unavailable`: failed
  service read/storage, malformed/foreign/expired snapshot, stale P/R or semantic
  conflict. This is distinct from quota exhaustion (429 in the execution layer).

Existing guest/legacy `/v1/improve` requests retain installation quota behavior.

### Durable paid execution (DEV-957)

Migration `011` adds `paid_allowances` and `paid_improvements`. Allowance counters
are scoped by verified consumer/tenant/region/user and the original `allowance_id`.
Snapshot refresh, loss of access, logout and restoring the same allowance never
reset consumed or reserved units. Accepted authority quantity changes are persisted
under the allowance lock during balance reads, so later completion reports the
updated total while retaining those counters. A new allowance has independent counters.

All paid endpoints require the opaque backend Portal session and send
`Cache-Control: no-store`, including errors. No identity in a request body or
installation ID authorizes access to a paid operation.

- `POST /v1/paid-improvements`: normal improve fields plus `idempotency_key`
  (16–128 ASCII letters/digits/underscore/hyphen). Returns an operation envelope
  with `operation_id`, key, original input/context, allowance, timestamps, status
  and nullable `result`. A completed success contains the normal improve result.
  In-flight duplicates return 202 and `Retry-After: 1`; terminal replay returns 200.
  Different input with the same owner/key returns 409. Installation ID and client
  timestamp are telemetry and do not change the logical fingerprint.
- `GET /v1/paid-improvements`: owner history, newest first; `limit` defaults to 50
  (maximum 100). Page backwards with both `before` (aware creation timestamp) and
  `before_id` from the last envelope, preserving equal-timestamp entries.
- `GET /v1/paid-improvements/{operation_id}`: owner-only status or historical
  result; foreign and unknown IDs both return 404. Reads and key replay require
  identity but never a current package, so expired or revoked grants do not hide
  previously paid results.
- `POST /v1/paid-improvements/{operation_id}/cancel`: persist a cancellation fence
  and release a pending unit atomically. Repeated cancellation is harmless;
  completed success cannot be cancelled/refunded.
- `POST /v1/paid-improvements/cancel`: the original request plus key cancels by
  owner/key even before an operation ID has reached the client. If the execution
  POST is still reading Portal authority, cancellation saves a terminal operation
  without an allowance/reservation (`allowance_id=null`). Admission checks that
  same owner/key under the coherence lock and never starts the model afterwards.
- `GET /v1/paid-limits`: fresh paid admission and account-wide available capacity,
  pending count and exhaustion. `quota_source=paid` distinguishes this from the
  installation quota. This read does not create an allowance bucket or consume.

New paid work first calls `PortalAccessService.admit` outside the acceptance
transaction, then holds `lock_admission(authority)` through bucket locking,
capacity check, operation insert and one-unit reservation commit. Session and
authority deadlines are rechecked before commit. PostgreSQL row locks serialize
independent service instances; the unique owner/key constraint is a final guard.
No transaction/connection is retained during the model call. The provider may
retry internally, but the operation keeps one reservation. Validated success,
saved result and conversion of one reserved unit into one consumed unit share
one transaction. Repeating completion, or losing commit acknowledgement, cannot
debit or refund that successful operation again.

Operations have a 15-minute publication lease. Status reads, new admission for
the same allowance and completion recover expired pending reservations under
the bucket lock. Recovery commits an `expired` fence before freeing capacity;
even a provider call that completes later can no longer publish or debit. The
same key never starts a second model call. Final provider errors become `failed`;
confirmed cancellation becomes `cancelled`; each releases only once. If cleanup
cannot reach PostgreSQL, the lease retains this recovery guarantee after restart.
An HTTP disconnect alone is an unknown outcome; a client abort does not assert
that work was cancelled. A successful result can be recovered by key or history.

The extension checks purchased access for signed-in work. An explicit
`paid_access_denied` absence or `paid_access_disabled` capability signal permits
installation quota for new work; outages, malformed
authority and paid exhaustion never fall back silently. Verified paid absence
uses a distinct internal marker; a successful null or malformed access/limits
payload is an error, never installation fallback. Invalid quota enrichment is
omitted without hiding an already paid result. Before sending paid
work, the extension saves a random key and exact request under a scoped input
digest in local storage. This lookup uses text/mode/goal rather than incidental
client version/site/page metadata, so extension updates and moving the same input
to another page still recover the original saved request. Failed storage prevents the execution POST. Unknown
network/abort outcomes retain the key across worker restarts. Matching retries
reuse the exact saved request and bypass current-package lookup; pending replies
are polled by operation ID. Successful terminal journals retain a delivery
receipt across worker shutdown and failed handoff. The popup acknowledges from
its committed-view autosave effect only after the draft setter explicitly confirms the matching result draft write
succeeds and while that effect remains active. Closing the view or failing the
draft write retains recovery. Native insertion acknowledges only after successful
insertion. `ACK_PAID_RESULT` checks the current owner/epoch and exact journal
key, idempotency key and operation ID before removal. Draft delivery metadata
and the hotkey's retry key remain pending until the background confirms
`{ok:true}`. Both result and history acknowledgments record delivery for the
exact key and account epoch in browser session storage before removing its
journal. If recording or removal fails, a retry with the retained journal
reopens the same operation through its authenticated owner-only GET. The
hotkey checks the delivery record and journal before releasing its retry key,
including when the acknowledgment reply was lost. If neither a journal nor a
delivery record is available, the hotkey checks the exact operation status and
directs the user to paid history if recovery is unavailable. An old ACK cannot
clear a newer journal. A new intentional improvement after acknowledged
delivery gets a new key.
Failed/cancelled/expired operations release their journals after the terminal
outcome is confirmed.
The optional full operation copy in browser storage is best-effort: a rejected
completion-cache write never prevents delivery of a result already saved and
charged by the server. The original journal/key remains sufficient for replay.
After the result draft is persisted, an owner/key ACK may reconcile that journal
even when its operation cache is absent or still pending.
Account epoch and verified owner checks surround network/storage boundaries.
History reopening acknowledges delivery with `ACK_PAID_HISTORY` only after the
editor commits and persists the matching result draft. History controls and their
open callback stay disabled until initial draft restoration finishes. A history
response cannot replace edits or tab navigation made after its opening request
began; switching to Library invalidates reopening and preserves its search. Matching uses the verified owner and original
input/context plus idempotency key, so a journal whose first POST response was
lost can be reconciled even without a saved operation ID. A known mismatched ID
or key never retires another journal. Native insertion waits for controlled
composer reconciliation and verifies the actual live field before ACK.

Native hotkey work from a trusted incognito sender tab uses the existing
installation route, bypassing paid authority lookup and durable paid storage.
The routing decision uses `sender.tab.incognito` for content messages.
Popup/sidepanel messages use the trusted sender document ID with
[`runtime.getContexts`](https://developer.chrome.com/docs/extensions/reference/api/runtime#method-getContexts)
when available. Ordinary toolbar popups may lack both tab and document ID; the
view relays the hosting window ID obtained through
[`windows.getCurrent`](https://developer.chrome.com/docs/extensions/reference/api/windows#method-getCurrent).
Background accepts this relay only from recognized extension page URLs and
checks that exact window with `windows.get`, including its browser-owned
`incognito` flag. It never uses the worker's last active window. A verified normal document keeps
paid-first work; private or unresolved contexts use installation work and do not
admit paid recovery. Private quota-only windows explicitly request
`GET_LIMITS` with `installation_only=true`; normal verified optimizer contexts
retain paid-first limits. Private input cannot enter the shared paid journal or
account-wide paid history through these routes. Both history listing and result
reopening enforce the same verified normal sender context before accessing paid
data; private and unresolved contexts are rejected.

Overlapping calls with the same owner/input share in-flight work before the
authority lookup. A disconnected caller does not cancel work still awaited by
another surface; explicit user cancellation fences their shared logical operation.
The in-flight entry is cleared when work settles. A retry that encounters an
already-aborted flight waits for its cancellation/recovery cleanup, including
the complete server cancellation fence and journal cleanup, then checks
the journal again instead of inheriting the prior caller's abort. Both the API and background
admission check for existing paid recovery before rejecting input under a newly
lowered size limit; the popup allows that exact saved input to be resumed. New
paid and installation-quota executions still obey the current limit. Returned
paid results use fresh paid limits rather than the stored quota snapshot. An
outage or missing current package does not hide an already paid result; its
quota is omitted and may be refreshed independently. Enrichment has its own
two-second deadline, combined with the caller's abort signal and racing the
entire lookup, so a stalled transport cannot hold a paid result indefinitely.
The explicit Cancel action requests a server cancellation fence with a separate
bounded request; the view keeps its owner port until its source-bound
cancellation task settles. Lost connections and document closure alone remain unknown outcomes.
If the cancellation cannot be confirmed, the journal retains the original key.
An explicit cancellation made while a retry waits for a disconnected flight
waits for that flight's cleanup and fences its captured original journal key.
It never targets a newer journal for the same input; plain disconnect alone
still does not assert server cancellation. The background binds an existing
owner/input journal before configuration lookup so explicit Cancel during that
preflight also fences the captured original key. Explicit Cancel received before
the toolbar submits its window-resolved request remains attached to the
registered request owner while the source-bound cancellation is dispatched. Owner registration
includes normalized input, mode, goal and account epoch. It immediately queues
an atomic local snapshot under the account lock, holding it through authority
reads, input hashing and journal lookup. A missing journal is captured as a
permanent no-op; later work cannot become that cancellation's target. The owner
ready message does not wait for snapshot completion or hosting-window lookup.
Snapshot failure is retained safely rather than replaced by a later lookup.
A normal matching submission validates sender, input/context and epoch before
paid work. The view rechecks its cancellation guard after hosting-window lookup,
immediately before message dispatch, so cancelled text is never sent late. Explicit Cancel first aborts the registered request locally, then the
view resolves its hosting window and sends a source-bound cancellation after
READY. The background verifies normal context and executes the captured target
without requiring a future Improve submission or a successful reply to the view.
Its callback continues independently if the port closes. Disconnect always frees
the registered owner; a late owned submission cannot start model work after its
owner is gone. If a connected request exits before privacy is resolved, its
unconsumed recovery snapshot stays reachable for the verified Cancel until that
snapshot is consumed or the owner port disconnects. Unknown/private context never executes a paid cancellation
snapshot, and ordinary closure alone does not assert server cancellation.
Owner registrations are capped at 128 as an active-ownership guard, with no
permanent disconnected cancellation entries. Later retries share the same
cancellation barrier. Cancellation promises coalesce only for the same captured
idempotency key (or pre-journal flight); retries wait for every outstanding
fence for that logical input. Cancel during post-cleanup credential validation
still targets the captured old operation, rather than a replacement flight.
Cancellation of an existing owner/key operation bypasses the current new-work
text limit, so an accepted request remains cancellable after a limit reduction.
A pre-admission cancellation also fences a POST that passed an older replica's
text limit and is still waiting for Portal authority. Such new tombstones retain
only owner/key, the original request fingerprint and bounded terminal metadata;
they never persist the submitted prompt. Oversized cancellation input therefore
cannot create oversized history rows. Fingerprint comparison still rejects a
same-key request with different input, and delayed matching admission observes
the terminal cancellation before reserving or calling the model.

A definitive package absence/disabled capability or exhaustion refusal may
return `detail.code=paid_admission_refused`, `key_retired=true` and the matching
`idempotency_key`. The server first serializes with admission under the owner
coherence lock. If the operation already exists it replays that state; otherwise
it commits a terminal cancellation fence without a reservation before publishing
the refusal. The client can then retire that exact unused journal safely.
Length, blank-input and NUL-string refusals use that same locked retirement
path. Request strings containing U+0000 are rejected before allowance admission,
so PostgreSQL JSONB never receives an invalid request. A concurrent operation
accepted by another replica is replayed rather than retired.

New compact fences have a separate permanent per-owner budget controlled by
`PAID_COMPACT_FENCE_LIMIT` (default 1024, positive integer). The coherence lock
serializes the budget check and insertion across different keys. Existing-key
replay and cancellation remain available, and normal paid admissions do not
consume this budget. At capacity, a new cancellation/refusal returns unconfirmed
`429 paid_fence_capacity_exhausted` with no `key_retired` proof; the client keeps
its original journal. Fences never expire or evict automatically, since doing so
could allow an old delayed POST to execute. Raising the configured budget is an
operator decision; deleting durable cancellation fences is not a reset mechanism.

Transport failures, unmarked refusals and mismatched keys retain recovery state.
A fenced `403 paid_admission_refused` remains a paid-access outcome through the
background JSON error channel. The popup explains that the package is no longer
available, refreshes current quota, and offers Retry with the original input;
a genuine untyped authentication 403 keeps its existing authentication behavior.
The native hotkey also handles the typed package refusal: after rechecking account
custody it shows the same localized retry guidance and leaves the composer text
untouched. It does not automatically retry or enter the exhaustion/bonus flow;
the next hotkey invocation explicitly submits the retained text again.

When provider execution ends unsuccessfully and the terminal transaction is
acknowledged, the paid POST returns a structured `paid_operation_terminal`
error with the owner-scoped operation ID, idempotency key and failed/cancelled/
expired status. Upstream HTTP status semantics remain unchanged. The extension
accepts proof only for its exact posted key and removes only the matching
journal under the current owner/epoch lock. A different saved key/operation or
a known successful receipt is never retired by this proof. Generic errors,
unknown commit outcomes, malformed proof and key mismatch retain recovery.
Failure after a successful commit cannot emit unsuccessful proof. Confirmed
terminal failures therefore release browser storage without waiting for the
user to resubmit each original prompt.

Idempotency belongs to the verified owner and the caller's original operation key,
not to prompt text alone. The originating browser keeps that key in its durable
journal. Another device recovers a paid result by opening authenticated history;
submitting the same prompt there without the original key is a new paid operation
and may consume another unit. Same-key retries across independent sessions still
replay the original state/result without another debit, as required by DEV-957.

The account control exposes paid history and reopening, including older pages;
this uses authenticated background messages and works on another device after
sign-in. Historical quota snapshots are not applied as current capacity. A paid
zero permits an idempotent retry; admission still refuses new exhausted work.
Purchase UI, commercial offers and Portal usage delivery remain DEV-959/DEV-958.

Downgrade `011` refuses to discard retained allowance usage or operations. Its
PostgreSQL guard locks both tables and also executes in generated offline SQL.
Deploy with `alembic upgrade head` before starting the new backend binaries.

Migration `010` refuses downgrade after any coherence row exists: deleting an
acknowledged revision floor could resurrect old access. Recovery requires
compatible binaries and retained database state, not clearing this table.
The downgrade acquires an exclusive table lock before its emptiness assertion and
holds it through the drop, so an in-flight invalidation cannot commit a floor
between the assertion and deletion. The assertion is PostgreSQL code executed by
both online migrations and generated `alembic downgrade 010:009 --sql` scripts.

When a controlled composer rejects the last paid result, the quota-window draft
carries its paid receipt. Merely creating that window does not acknowledge the
operation: the receiving editor restores the receipt and acknowledges only after
its matching result draft commits. Failed window creation or draft persistence
retains recovery. Draft transfers and reopening keep unacknowledged result and history receipts.
New history delivery metadata stores compact identifiers and a SHA-256 binding
to owner, operation, input, context and result, rather than extra prompt/result
copies. ACK reconstructs original text only after checking that binding; legacy
full receipts remain readable and compact on later writes.
Native insertion rechecks the live editor and its text after the final account
validation before acknowledging; a late editor rollback retains recovery. Paid
readback comparison normalizes CRLF and CR to LF so a textarea's normal line-ending
conversion does not leave a delivered result unacknowledged.
A typed paid 429 refreshes the popup's balance; fresh paid limits distinguish a
fully used package from units temporarily reserved by pending improvements. At
zero availability, the explicit paid `exhausted=true` flag takes precedence over
remaining reservations: committed usage can exhaust a reduced package even while
other operations remain pending. A reservation without confirmed exhaustion
still shows the pending message. Banner and refusal toast share this rule. A
zero-balance Improve preflight also selects its message from the refreshed
quota source, including a transition from installation quota to a restored
purchased package. A paid-refusal refresh can also fall back to installation
quota after package access ends: available capacity clears that refusal, while
zero availability uses the refreshed source's exhausted or pending message. The
lookup can update an error only if it still belongs to the refusal that started
that refusal, preserving errors from newer requests. Its identity remains tracked
through subsequent accepted focus and periodic quota refreshes, so reserved work
finishing can clear the pending message or replace it with confirmed exhaustion. Purchased balances use
package-specific exhausted copy in the banner, with no free monthly renewal or
email bonus offer. Paid tooltip and accessible balance text likewise omit
monthly installation-quota descriptions.

Optional page URL, site and client version metadata are omitted when they exceed
backend field limits, before a new exact request is journaled. Retries preserve
an existing journal's original request and key. Paid admission exhaustion carries
a typed paid-quota error through the background to the content shortcut, which
opens quota UI without changing the composer input. History keeps the older-page
action available and defers the empty-state message until pagination is exhausted.

### Usage readback and exhaustion delivery (DEV-958)

Apply migration `012` before running this backend version. It creates
`allowance_exhaustion_outbox` without rewriting purchased usage or results.
Downgrade refuses any retained event, including delivered history. Existing
historical counters remain readable; migration does not fabricate exhaustion
events for improvements completed before its installation.

Add `usage:read` to `PORTAL_BACKEND_PERMISSIONS`. Portal calls
`GET /internal/v1/usage/{user_id}?tenant_id=anytoolai&region=ru&allowance_id=<uuid>`
with its reverse service Bearer. Repeat `allowance_id` for 1–100 distinct,
canonical UUIDs. Tenant and region must each appear exactly once. The existing
reverse-key rotation, scope checks, browser refusal and no-store policy apply.
No current user session, grant or snapshot refresh is required to read history.

V1 returns `schema_version`, `tenant_id`, `region`, `user_id` and ordered `items`.
Each observed item contains `allowance_id`, `status=observed`, `product_id`,
`metric_key`, `unit`, purchased `quantity`, `successful_used`, `reserved`,
`remaining`, `available` and UTC `read_at`. All rows and read time come from one
PostgreSQL statement. `remaining=max(quantity-successful_used,0)` and
`available=max(quantity-successful_used-reserved,0)`: 10 purchased, 3 successful
and 2 reserved gives 7 remaining and 5 available. A reserved last unit gives
remaining 1, available 0, rather than final exhaustion. Releasing it restores
availability without changing successes. Successful usage comes from the retained
ledger; active reservations are pending operations whose `expires_at` is strictly
later than the same statement's read time. Expired leases do not reduce available
capacity, even before paid-operation recovery updates the stored bucket. Usage GET itself
never creates buckets, recovers leases, refreshes authority or writes counters.

Unknown and foreign packages return exactly `{allowance_id, status: "unobserved"}`.
Storage failure returns `503` with `detail.code=usage_unavailable`. This is also
the fail-closed response for incoherent retained counters, including a quantity
reduction below successes plus reservations: Portal's V1 consumer rejects such
an observed row. The backend does not invent a larger purchased quantity or
hide committed usage; repair authority/issue a new allowance at the Portal.
An observed zero has the complete tuple/counters/read time and is distinct from
both refusal states. Each historical allowance remains separate from a new one.

The final successful debit writes the immutable V1 event in the same transaction
as the result and counters. Uniqueness is scoped consumer/tenant/region/user/
allowance/event type. Reservations, cancellation, provider failure, lease expiry
and new allowance admission do not create events. Replaying a completed operation
cannot create another debit or notification. A quantity reduction that already
puts usage at/above quantity is not a successful debit crossing and emits no hint.

For an already installed Portal consumer, enable delivery in this order:

1. Keep PromptTune's `PORTAL_EXHAUSTION_DELIVERY_ENABLED=false` during the change;
   exhaustion events continue accumulating durably.
2. Add `allowance-exhaustion:write` to the consumer registration for the existing
   `PORTAL_SERVICE_KEY`, and raise `consumer_policy_revision` above the **installed**
   revision for that consumer/tenant/region (for example, installed 2 → configured 3).
   Permissions participate in `BackendConsumer.policy_digest`. Changing them at
   the same revision causes `install_policy` to reject the conflicting digest;
   Portal's startup calls `initialize_backend_consumers` and fails rather than
   accepting that configuration. A lower revision is also rejected.
3. Perform a coordinated Portal cutover: stop/drain API replicas and workers using
   the old registration, apply the same complete consumer configuration and new
   revision to every Portal API and worker process, then start them. Verify that
   policy installation and API/worker startup succeed before proceeding. Do not
   leave old-policy processes running alongside the new policy; their current-policy
   checks reject the mismatch. Sign in again for delegated sessions at the new
   policy revision as described above.
4. Only after Portal is healthy with the new policy, set PromptTune's
   `PORTAL_EXHAUSTION_DELIVERY_ENABLED=true` and restart its API processes.

The existing validated `PORTAL_API_URL` and configured
consumer/tenant/region select its destination and rows. Events accumulate durably
even while delivery is disabled. Each API process runs one sequential dispatcher;
its TLS configuration and HTTP pool initialize before API startup succeeds.
An invalid CA file fails startup instead of leaving delivery silently stopped.
Shutdown cancels and awaits the worker before closing its HTTP pool.
PostgreSQL `SKIP LOCKED` and 30-second claim leases coordinate multiple instances.
No database connection or transaction is held during the POST to
`/internal/v1/allowance-exhaustions`. HTTP has a two-second transport timeout and
a three-second total attempt bound; it neither follows redirects nor reads
response bodies. Proxy credentials are disabled; explicit TLS trust follows the
snapshot client. Only 204 acknowledges a live claim. A crash or lost acknowledgment
redelivers the original payload, including `occurred_at`, after lease expiry.

Transport failures, 429 and 5xx retry after 5, 10, 20, 40, 80, 160, then 300 seconds.
Other statuses park the row for configuration/contract repair. Inspect `id`,
`state`, `attempt_count`, `next_attempt_at`, `lease_until`, `last_error` and
`delivered_at`; diagnostics contain only safe classifications, never response
bodies or keys. After repair, an operator can retry a selected parked event
without changing its payload:

```sql
UPDATE allowance_exhaustion_outbox
SET state = 'pending', next_attempt_at = clock_timestamp(),
    claim_token = NULL, lease_until = NULL, last_error = NULL
WHERE id = '<reviewed-event-id>' AND consumer_id = 'prompt-optimizer'
  AND tenant_id = 'anytoolai' AND region = 'ru' AND state = 'parked';
```

Compatibility tests run the actual Portal `PlatformKernelClient.fetch_usage`
and `AllowanceExhaustion` DTO from revision
`bfabca05e8078932237f4fb22373d072bfc4f05f` in a separate interpreter. Set
`PORTAL_CONTRACT_REPO` to that checkout and optionally `PORTAL_CONTRACT_PYTHON`
to its Python executable. They feed producer responses/events through the
independent consumer parser using a synthetic HTTP transport and isolated test
configuration. This verifies payload compatibility, not a deployed Portal
registration or a live exhaustion reconciliation transaction.

Local verification on 2026-12-08: the complete backend suite passed **631 tests**
with disposable PostgreSQL/Redis and both actual Portal consumer checks enabled.
Ruff check/format passed. Online upgrade through `012`, execution of the generated
offline `012 → 011 → 012` SQL and the retained-event downgrade guard passed.

### Earlier manifest compatibility evidence (2026-12-03)

The actual Portal V1 manifest client from revision
`bfabca05e8078932237f4fb22373d072bfc4f05f` read this producer over TCP and passed
`require_selected_capability` for the tuple above. The semantic version for
`anytoolai/ru` is
`sha256:dab81883589026ef6456332bcd65fd659149f7a9462699f6855c92261baf2811`.
The same consumer rejected a foreign reverse key; missing credentials are covered
by producer HTTP tests (Portal configuration itself refuses an empty key).
The existing local Portal API container also reached the producer at
`http://host.docker.internal:8098`; host clients used `http://127.0.0.1:8098`.
These are local acceptance addresses, not a deployed public endpoint. Restarting
the local producer requires the same explicit directional configuration; use
real generated server-only test secrets for a shared registration.

Focused PostgreSQL tests cover valid/absent/revoked/expired packages, foreign
scope and metric, timestamp refresh/semantic conflict, policy observations,
concurrent invalidation and reservation-lock recheck, process/session-independent
durability and failed storage acknowledgments. Full backend and migration results
are recorded in the [ANY-956 plan](superpowers/plans/2026-12-03-any956.md).
This establishes local protocol compatibility; shared deployment, commercial
offer publication, LBX purchase and paid execution remain their owning tasks.

## Server configuration

Configure all seven values together. Missing all values disables login; partial or invalid configuration fails startup. Keep service keys server-side, outside extension builds and tickets.

```dotenv
PORTAL_API_URL=https://portal-api.example.com
PORTAL_AUTHORIZE_URL=https://portal.example.com/ru/backend/authorize
PORTAL_SERVICE_KEY=<PromptTune-to-Portal service key>
PORTAL_CONSUMER_ID=prompt-optimizer
PORTAL_TENANT_ID=anytoolai
PORTAL_REGION=ru
PORTAL_CALLBACK_URL=https://api.anytoolai.store/v1/auth/callback
```

Register the identical callback URL in Portal's private `BACKEND_CONSUMERS` and public `BACKEND_CALLBACKS`. The consumer needs `backend-session:exchange` and `backend-session:introspect`. With `allowed_products: []`, Portal does not request the capability manifest, so login can be tested independently. The opposite Portal-to-PromptTune key is reserved for manifest/other authorized backend operations; it is not the login service key.

Apply `alembic upgrade head` (identity-link migration `009`), allowlist every exact `chrome-extension://<id>` origin in `ALLOWED_ORIGINS`, and build Chrome with `identity` permission and minimum Chrome 116. When running behind Caddy, configure Uvicorn's `FORWARDED_ALLOW_IPS` with the actual backend-facing trusted Caddy addresses and recreate the API container. Never trust every peer. Otherwise all proxied users share the same login IP admission bucket. Validate callback origin forwarding as well as distinct client IPs before activation.

Production registration, credentials and deployment are separate from the local acceptance below. No production settings were enabled by this implementation.

## V2 protocol and callback

The adapter follows the [Portal product backend contract](https://github.com/gushinets/payments-portal/blob/bfabca05/docs/contracts/product-backend-api/README.md).

1. Chrome creates independent random state/verifier and stores the attempt before opening `launchWebAuthFlow`. `/v1/auth/start` saves an allowlisted extension ID and S256 challenge. The authorize query contains exactly `consumer_id`, `state`, `code_challenge`, `code_challenge_method=S256`.
2. Portal selects the registered backend callback by consumer and sends the browser there with `#code=…&state=…`. GET `/v1/auth/callback` serves a no-store HTML page; query parameters are rejected. Its nonce-protected script clears the fragment from browser history synchronously before any asynchronous work.
3. The page POSTs code/state (or cancellation) to `/v1/auth/callback/resolve`. The resolver requires the exact same-origin Origin header, bounded JSON, a live attempt and a still-allowlisted extension. It selects a server-owned `https://<id>.chromiumapp.org/portal-callback#…` URL. The page navigates there; Chrome intercepts it and resolves the initiating native flow. Arbitrary redirects are never accepted. Responses use no-store/no-referrer, CSP and frame restrictions; errors never echo supplied secrets.
4. Chrome verifies state and the exact Chromium callback origin/path. `/v1/auth/exchange` atomically consumes the attempt and checks the verifier. Its upstream request is only `{code, code_verifier}`, authenticated by the PromptTune service Bearer.
5. The adapter requires V2 `schema_version`, Bearer token type, configured consumer/tenant/region, canonical UUID user, safe positive policy revision and a future UTC `expires_at`. It sends `{access_token}` to introspection and requires matching identity/revision and future UTC `valid_until`. Provisional `expires_in`/`active` responses are rejected.
6. The local deadline is the floored earliest of exchange expiry, introspection validity and the 24-hour local cap. DB commit/close precedes Redis publication; deadlines are never extended by persistence. Every protected operation introspects again and checks the saved identity/revision. Definitive V2 delegated-user refusals fail with 401 and remove the local handle, without guest fallback. Service-key rejection (`service_unauthorized`), service permission refusal, unknown/malformed errors, unsupported or malformed HTTP-success introspection envelopes, and routing/dependency failures return generic 503 and preserve the handle for the next introspection after recovery. Introspection validates the complete envelope before interpreting authority, including the exact V2 extended UTC timestamp spelling (seconds required; optional dot fraction; Z or +00:00): a well-formed V2 scope/identity/policy mismatch or genuine expiry remains 401. No upstream body or error code is exposed. Logout removes the local handle, independently of the parent Portal session.

Attempts last 15 minutes and are consumed on the first exchange, including failed proof/code attempts. Login admission atomically applies global and resolved-IP Redis buckets before allocating state. Failed or interrupted exchanges require a fresh login; codes are not blindly retried. Starting or canceling sign-in does not abort improvements in other surfaces. After successful publication, only requests submitted under an older epoch are canceled; requests already started under the current owner remain active. Logout retains immediate cancellation. Final improve results/errors wait for the account publication lock, so same-owner credential refresh does not turn a valid result into an aborted response.

The browser exchange deadline is 28 seconds. Backend response waiting is independently bounded to 24 seconds plus at most two seconds of shielded Redis cleanup. A retained operation owns its DB session until cancellation/close finishes, so slow database unwind does not delay the timeout response. Abandonment checks prevent late DB publication; operation-side cleanup removes a Redis write that finishes after request-side cleanup. Expiry is checked before and after Redis publication.

Chrome can keep the interactive native window open beyond PKCE validity. Sign-in remains pending until that native flow and cleanup settle; close an abandoned/expired window before retrying. The next click creates fresh state/verifier. Browser restart clears the extension session and requires login again.

Run Uvicorn with `--no-access-log`; the application logger records paths without queries
and replaces usage owner paths with `/internal/v1/usage/{user_id}` on success and
error paths. Caddy's global runtime and site access encoders omit `request.uri`
entirely: paths can carry account UUIDs and queries can associate allowance UUIDs
with them. Method, status and timing remain logged; response `Location` is omitted.
Keep these filters in the actual serving proxy, including a shared external Caddy
when this repository's Caddy is disabled. Do not log request bodies, authorization
headers or callback values. `CADDY_TEST_IMAGE=caddy:2-alpine pytest tests/test_caddy_logging.py`
exercises the production encoders in disposable containers; both backend CI workflows
enable it.

## Account custody and storage

Login history links the original installation ID to verified canonical identity. Guest installation ID, quota and email bonus remain separate. Libraries are selected by SHA-256 of `[tenant_id, region, user_id]`; `library` remains the guest library.

Real owner changes and logout clear transient drafts/results/handoffs and advance the epoch. Reauthentication as the same verified tenant/region/user refreshes credentials while retaining drafts, results, pending saves, epoch and browser handoff nonce. The epoch field is not republished, so existing editors do not reload. Submitted text, delayed results, manual paste, new-tab paste and native selection handoffs retain source custody. Hotkey commands prepare cold-start ownership before dispatch and carry that epoch to content; content snapshots composer text before asking the worker to validate the same epoch, reject live custody changes while preparing the epoch, and insert a result only if the field is still editable and its text still equals the command-time snapshot. A live publication, queued revision change or unresolved recovery rejects native selected text rather than relabeling it. Cold browser guest recovery still preserves the first new selection.

A private journal distinguishes pending recovery from committed publication and completed restoration cleanup. Pending journals block operations/new transitions and are restored by AUTH_INIT even if a failed final rollback already cleared the public marker. Committed/restored leftovers do not replay the previous account; restoration records its terminal state before best-effort journal deletion. Guest-to-account publication also saves a guest-only draft/custody backup in storage.local before removing transient work. This backup contains no credentials and survives a full browser restart that clears storage.session. An interrupted publication restores guest work with a fresh browser nonce; accepted publication replaces the backup with a payload-free committed marker before cleanup. Authenticated-account credentials and recovery snapshots remain in private session storage. Content scripts validate private readiness in the background without triggering recovery, then recheck the public epoch/marker immediately before insertion. Private session storage is not exposed to content scripts.

Session expiry is checked inside the publication locks before mutation, before credentials and after credentials/nonce/final owner writes and both private/durable committed-journal acknowledgments. Failure restores prior drafts/custody and revokes the newly returned backend handle. Publication is accepted after the private commit and, for guest login, durable backup commit, with immediate liveness checks after each acknowledgment. Journal deletion then performs cleanup. An expiry failure re-arms pending recovery, including the full guest backup, before compensating writes.

Guest and account libraries share a 6 MiB budget. Pending-save reservation never deletes saved prompts; quota failure rejects before remote work. Shared pruning occurs atomically with successful save completion. Failed remote saves retain every library.

## Isolated local development

Use the updated ANY-961 instructions to launch a separate Portal clone and fresh DB. On the local backend, HTTP is allowed only with both explicit settings:

```dotenv
APP_ENV=development
PORTAL_ALLOW_LOOPBACK_HTTP=true
PORTAL_API_URL=http://localhost:39669
PORTAL_AUTHORIZE_URL=http://localhost:39669/ru/backend/authorize
PORTAL_CALLBACK_URL=http://127.0.0.1:8099/v1/auth/callback
```

All HTTP URL hosts must be literal loopback IPs or exact `localhost`. Public/LAN HTTP and HTTP opt-in in production are rejected. Use the same callback in both Portal registries. Trusted local HTTPS is also supported without the opt-in.

Build a local Chrome extension with:

```bash
VITE_API_BASE_URL=http://localhost:8099 VITE_BACKEND_MODE=fastapi \
VITE_PORTAL_ALLOW_LOOPBACK_HTTP=true VITE_ANALYTICS_ENABLED=false npm run build
```

The extension permits HTTP authorization only when explicitly opted in and both the backend API and authorization page are loopback HTTP. Default/release builds retain HTTPS. Add the actual unpacked extension ID to the local backend allowlist. Keep keys, local DB configuration and test-account credentials in ignored private files.

## Verification

Backend tests require disposable PostgreSQL and Redis for native integration coverage. Run `pytest tests`, Ruff check/format, extension tests/typecheck/lint/format and the Chrome production build. Passing fixture tests alone does not establish producer compatibility; record Portal revision and actual runtime checks separately. See the [V2 implementation and acceptance record](superpowers/plans/2026-12-02-any955-portal-v2.md).

Account status applies only the latest request across initial load, focus, pending polling and post-action refresh; starting login/logout invalidates older replies. Pending polls wait for the preceding poll to finish before scheduling another. Incognito context-menu clicks open the private-mode explanation directly, including during account publication/recovery, without capturing or storing selected text.

Logout synchronously invalidates the login generation, including attempts still computing PKCE or awaiting persistence. Login rechecks that generation after each preparation/native-flow await so a pre-logout start cannot reopen Portal or publish credentials; a fresh sign-in remains available after the canceled operation settles.

Account expiry/revocation retains the credential and continues to return 401 until explicit sign-in/sign-out; the UI labels this as reauthentication required rather than guest access. Configuration unavailability is distinct from explicit disabled login: the controls offer Retry and make three bounded automatic retries. Login/logout errors use separate messages, and only an actual guest sees a guest-continuation promise. Status samples credentials after config and retries if publication changes the sample. Completed attempts are consumed before publication and cannot replay or look pending if best-effort deletion fails.

Content insertion acquires a short-lived background Port lease. The background validates the source epoch under the account publication lock, offers a grant, and requires content acceptance before authorizing a write. Each grant has a unique ID and a shared two-second deadline; both endpoints cancel terminally on timeout/disconnect. The background revokes a stalled grant and releases publication independently of renderer responsiveness. Content rejects expired or late offer/commit messages and rechecks the deadline after field preflight immediately before the synchronous DOM write. Completion/disconnect releases publication normally. Library key selection and its read likewise share one lock. Quota handoffs carry their epoch independently of selection/draft props, so a foreign quota-only snapshot is discarded.

Portal fixed URLs reject literal query/fragment delimiters, including empty components; callbacks require the full exact route with no path parameters. PORTAL_REGION is limited to the database region capacity of 64 characters; PORTAL_TENANT_ID and PORTAL_CONSUMER_ID are each limited to 128 characters. Protected requests recheck the saved local deadline after awaited introspection.

Account boundaries wait for the publication lock after epoch notifications and compare the settled epoch with the mounted editor before reloading. Failed login rollback therefore preserves the existing editor and its pending improvement. Shortcuts capture the supplied command tab (or active-tab fallback) before awaiting account preparation. Session validation 503/network failures preserve the handle and show a retryable outage independently of login configuration; only 401 or local expiry asks for reauthentication.

Callback relay failures explicitly instruct the user to close the sign-in window before retrying; closing the native flow settles its promise and releases the sign-in control. Failed status refresh after an acknowledged login/logout is a retryable status outage, not an action failure. Status rechecks absolute credential expiry after awaited validation.

Mounted editors observe public/private recovery markers as well as epoch changes. Once publication settles, unresolved recovery blocks editing and offers AUTH_INIT Retry; a confirmed same-epoch rollback preserves the mounted editor. Native selection admission is invalidated across both queued and already-running recovery. Logout writes terminal attempt state and invalidates callbacks even when deletion fails; any unpublished exchanged handle is revoked on subsequent local failure, including attempt-read failure.

Manual paste snapshots the field before waiting and declines to overwrite a newer edit. A current-account exhausted hotkey result can still open quota UI if composer edits prevent insertion, without insertion analytics. Handoffs validate custody before one-shot consumption, and generic draft reads share the private recovery readiness guard.

Exchange request validation returns a constant no-store 422 response without submitted values or Pydantic input details. Delegated tokens are validated before introspection against RFC 6750's Bearer alphabet and optional trailing padding, with total length 43–512; malformed producer tokens fail with 502.

Canceled/failed native sign-in attempts become terminal independently of deletion, so a failed cleanup cannot leave guest sign-in pending for the attempt TTL. Status recognizes both persisted and worker terminal evidence. Local logout also proceeds after a failed initial credential snapshot read; upstream revocation is best effort when that snapshot is unavailable. Invalid or refused account-status replies use the same unavailable/Retry path as transport failure, with stale replies ignored.

Library deletion and local save resolve the active key inside the mutation lock. Remote saves bind their reservation there and refuse to commit after the active account changes.

Callback progress/recovery instructions and account-state changes use persistent polite, atomic status regions. The account region exists empty before the first status response, so asynchronous guest/sign-in/reauthentication/outage transitions update an existing accessible node.

## Extension purchase and balance (DEV-959)

`GET /v1/auth/config` now also returns `purchase_url` (null when login is
unconfigured or `PORTAL_PAID_ACCESS_ENABLED=false`). Login's `enabled` flag remains
independent, so a login-only rollout keeps sign-in and installation execution
without advertising a package this backend cannot currently honor. It uses the configured Portal authorization origin and region,
with `/{region}/products/prompt_optimizer`, matching the product-card handoff
in DEV-962 and the Portal route at revision `bfabca05e8078932237f4fb22373d072bfc4f05f`.
The commercial product ID is `prompt_optimizer`; `prompt-optimizer` is the technical
consumer/source ID. The retired `/ru/auth-checkout` route returns 404. No credentials, account identifiers, price or assumed quantity
are put in this URL. Existing clients can ignore the additive field. Chrome
validates the public URL; local HTTP uses the same explicit loopback-only opt-in
as login. An older backend without this field keeps login and guest execution,
but does not expose a purchase button. Mounted editors disable the cached offer
when paid lookup is disabled or account/package status becomes unavailable.
Each click refreshes account/purchase readiness before opening the Portal, using
the fresh URL only. A newer disabled/outage signal during that validation blocks
navigation, and a failed account refresh clears the cached URL. Navigation is
authorized after React commits the validated status together with current quota
readiness, so same-turn pending/unavailable signals revoke a queued purchase too.

The shared account control used by popup, sidepanel and standalone editors shows
the verified account ID (delegated identity contains no email/display name),
server-reported purchased/available units and temporary reservations. Verified
paid absence, confirmed exhaustion, temporary reservations and lookup failure
have separate messages. `paid_access_status=absent` records a verified empty
entitlement, while `disabled` records that the paid lookup was not performed;
both permit the existing installation execution fallback, but only `absent` sets
`paid_capability_absent=true`. Disabled lookup never claims that no package was
purchased. Email request/confirmation updates installation counters while preserving
the latest package observation; a late email reply cannot replace a newer paid
snapshot or clear a paid lookup outage. A successful installation result likewise
cannot replace an already observed paid package with its earlier access lookup.
The editor revalidates the account balance after such a fallback result while
retaining installation provenance for its display/copy analytics. The fresh read
can confirm either current capacity or that the package is no longer available.
Paid-result quota is likewise separate from result delivery: if a quota read or
accepted state/outage observation overlaps the improvement, the editor preserves
that observation and revalidates after delivering the result. This includes a
lookup already outstanding at submission, so bundled quota cannot overwrite a
newer balance, disabled lookup or unavailable state. A failed refresh hides stale available
capacity and zero-balance banners/styling in the account control and header, and
Retry requests server data again. The healthy account panel labels its manual
lookup action Refresh; Retry is reserved for unavailable data. An active package
read announces Checking package and disables its refresh control instead of
reporting a failure or starting a duplicate lookup. Installation availability and package-lookup
availability are tracked separately: a successful email reply can restore the
fresh installation counter while a signed-in account still sees its package
lookup outage. An email reply cannot restore an unavailable paid snapshot.
Guest quota warnings and the email-verification entry point depend on installation
availability, so a successful code request keeps verification reachable even if
the separate package lookup is unavailable. A pending email challenge also has a
separate resume action outside quota-status banners. Later focus or periodic
lookup failures hide stale quota, but cannot remove the code-entry action. An explicit limits Retry is also available
without login or a pending challenge, including when a guest's cached zero quota
keeps new improvement disabled.
The editor owns code-request publication independently of the modal lifecycle.
A successful reply after dismissal still publishes its challenge; replies from
an unmounted editor cannot publish. Accepted replies are ordered by request order:
a reply older than the latest successful request cannot replace that challenge,
but a later rejected send (including cooldown 429) does not discard an earlier
successful challenge.
Once the installation bonus is confirmed, a delayed pending-challenge reply
cannot replace that confirmation or its credited quota. Guest
email-bonus copy explicitly distinguishes free installation quota from purchase.

Purchase opens an ordinary Portal tab. Its opening, closing, cancellation and
return never create local authority or change balance. On focus, reopening, the
existing periodic refresh, or manual Retry, the editor reads current limits from
the backend. The existing session/owner guards and account boundary retain
cross-device server authority and clear old account data on account changes or
logout. An expired/revoked retained session requires reauthentication; it cannot
silently become a guest improvement.

`result_displayed`, regeneration and copy/insert events carry `quota_source`
from the server result (`paid_receipt` also establishes paid provenance). That
source persists with result drafts, survives delivery acknowledgment and is set
to paid when reopening paid history. The analytics envelope uses `user_plan=paid`
for paid results and `free` for explicit installation execution. Events without
known execution provenance use `signed_in` for a retained account and `free` for
a guest; a submission does not claim that a debit succeeded. First-copy events
retain the result source. API-error events also retain a known paid quota source,
so reserved/exhausted paid refusals are classified as paid. Matching-key,
server-confirmed terminal paid-operation failures also retain paid analytics
attribution, including terminal operation DTOs reached through polling or replay
after a lost response. Their UI quota-refusal field stays unchanged, so provider 429 errors
are not relabeled as reservation/exhaustion refusals. Display/copy events never debit usage: only committed
backend execution does that.

The manual limits retry stays available while either execution limits or package
availability remain unavailable. Confirming an email bonus can restore guest
execution without clearing the failed package lookup; retrying that lookup also
restores eligible checkout after it succeeds.

A successful email-code reply after closing its dialog preserves the pending
verification. If publishing its installation counters invalidates a package lookup
already in flight (for example after returning from checkout), the editor starts a
replacement lookup so the new paid balance becomes available without another
focus or poll. If a newer installation snapshot was accepted while the email
request was pending, only its verification details are published unless the
email response carries a strictly later, valid reset date. That later period's
allowance is applied; otherwise the observed counters, reset date and availability
state remain intact. Publishing those
verification details also fences older in-flight reads and replaces them, so a
pre-challenge response cannot erase the accepted code.

Local verification on 2026-12-09 includes mocked server-confirmation/cancellation
paths for popup and sidepanel, balance outage/retry, account clearing and restored
paid-copy analytics. Full backend tests ran with separate disposable PostgreSQL,
Redis, actual Caddy log encoding and the actual Portal consumer at revision
`bfabca05e8078932237f4fb22373d072bfc4f05f`. These automated tests are separate
from the [Chrome acceptance run recorded in DEV-959](https://linear.app/paveldik/issue/DEV-959).
On 2026-12-10, extension revision `4f3b694` and local Portal revision `112a51c7`
completed a purchase through test billing (LBX 043). The extension opened the
100-improvement, 10 ₽ non-expiring offer and showed a confirmed **100/100** balance
for the buyer after payment in one Chrome profile. The ticket contains the
protocol, screenshot and billing/Portal reconciliation attachment. That run did
not execute a paid improvement and does not establish acceptance of later commits.

Second-installation acceptance remains open: sign into the same account on a
second installation and verify that it shows the current package and balance
without reinstalling or repurchasing. The recorded single-profile purchase does
not cover that check.

Checkout validation follows the latest accepted account-status refresh when focus
supersedes the request started by a Buy click. The click remains pending until
that refresh succeeds or fails; account changes and unmounting cancel it. A
successful result's background balance revalidation does not repeat an email
bonus offer already shown for that result.

Email requests may return a bonus confirmed in another editor while delivery was
pending. Confirmed current-period quota is applied with its credited allowance.
An older-period confirmation preserves newer counters, closes the form and
revalidates the current allowance. Installation API failures retain their known
request quota source in analytics independently of paid admission error metadata.

The extension background supplies a product-card URL only for a verified editor
context allowed to execute paid work. AUTH_STATUS uses the same sender/window check as GET_LIMITS
and IMPROVE_REQUEST, including initial status and click-time validation. Private
or unresolved toolbar contexts retain installation execution without checkout.
Signed-in checkout also waits for a verified paid/absent package observation;
guest checkout remains available in an eligible normal context.

Email confirmation also replaces a package lookup invalidated by publishing its
installation counters. Until that replacement settles, the signed-in package
panel hides its pending observation and disables Buy, while confirmed installation
quota remains usable. A healthy guest retains checkout; replacement alone does
not represent failed authority. Previously recorded lookup failures remain until
a successful full check, and failure leaves manual retry available. This balance
recheck does not show another email bonus offer.

Email-code replies use the same package revalidation gate as confirmation when
their publication replaces an outstanding read. This includes metadata-only
challenge publication after another quota observation. Signed-in Buy stays
disabled and pending absence messaging stays hidden until the replacement settles;
healthy guest checkout, verification and fresh installation counters remain available.

A matching-key, retired paid admission refusal retains paid analytics provenance
for service failures as well as quota refusals. Its UI quota metadata remains
unchanged: a verified 503 service refusal is not presented as paid exhaustion.
Unverified refusals and unknown paid-service outages do not gain that provenance.

A late installation result that invalidates an outstanding package read uses the
same pending-read gate: retain the improvement and replace the fenced read.
Signed-in checkout waits; healthy guest checkout stays available. If newer paid
state already superseded the installation result, preserve it while refreshing.
An actual recorded failure remains separate, and the balance recheck does not
reopen a dismissed bonus form.

The Improve preflight check for reserved installation quota uses the same lookup
failure handling as other quota reads. An active/current HTTP, transport or
invalid-response failure hides stale package data and disables Buy until a
successful retry. A superseded or canceled check cannot invalidate a newer quota
observation or publish a stale error.

Quota reads share one lifecycle for initial load, focus, periodic refresh, manual
retry, recovery and Improve preflight. Starting a read marks package readiness
pending; only the newest read can end that pending state. Every path settles it
in finally, including ignored responses and canceled Improve actions. Signed-in
checkout waits for the current package read; normal guest checkout does not.
Cached execution counters remain separate from package readiness. Canceling
Improve prevents execution but does not discard an otherwise-current quota read.

Email confirmation is owned by the editor, like code requests. Closing its dialog
does not discard a confirmed bonus; replacing/unmounting the editor does. A late
confirmation preserves newer-period or already-confirmed spending counters and
revalidates when required. Terminal server confirmation takes precedence over a
newer pending challenge, without allowing an older challenge to demote a bonus.

Async completion owns only its original error. Email confirmation records the
quota refusal present at submission and may clear that exact instance only once
accepted quota has positive capacity, including after deferred revalidation. It
cannot clear a later Improve failure or an unrelated service error. A save that
finishes after the draft/editor changes completes its storage work without
publishing an old error or starting quota recovery for the new editor.

Installation results retain their delivered text and provenance but cannot undo
an already-confirmed bonus or replace a newer accepted allowance period. Their
bundled stale quota is discarded and refreshed after delivery so the server's
actual debit remains authoritative. Ordinary current-period result debits still
apply normally.
Overlapping confirmations retain each captured quota-error owner, so reverse
completion order cannot strand a resolved error or clear a newer unrelated one.
A bundled installation balance that would restore spending already observed in
the same period and entitlement is also revalidated. This is not a permanent cap:
a fresh backend lookup can publish legitimately refunded capacity.

Package authority invalidation is an explicit error contract rather than a toast
or HTTP-status inference. Paid credential proof, entitlement reads, and paid
execution failures carry `package_recheck_required` through the background DTO;
a disabled paid lookup followed by a failed installation execution carries it
too. This preserves the original error class/status and quota attribution. Abort,
pre-routing input validation, ordinary guest execution and installation failures
after verified package absence do not acquire the marker.

The editor's common package invalidation advances the quota mutation fence and
marks package readiness unavailable. An earlier in-flight GET_LIMITS therefore
cannot restore stale absence or enable Buy after the failure. A new successful
package check is required; installation counters remain separate from package
readiness. Full limits failures use the same invalidation fence.
Authenticated recovery snapshot and journal-key preparation failures use that
same contract, including failures before Improve reaches the paid HTTP request.

The header uses freshness of the quota source it displays: a paid-source counter,
accessible label, title and tooltip become unavailable when package authority is
invalidated, while an independently healthy installation counter stays visible.

Save ownership follows the displayed result and editor lifetime, separately from
draft navigation. Opening Library, editing the draft or changing its goal does
not discard a failure for that saved result; New, a new Improve attempt, restored
replacement results and owner changes end that ownership. Later errors retain
their own ownership.

A resumed pending email challenge stays open, including its partially entered
code, during focus/poll refreshes for the same challenge. Interaction with an
automatic offer also establishes explicit form ownership. Untouched automatic
offers may close when quota returns; terminal confirmation, dismissal or a
superseding challenge still close the form.

Installation-only sender contexts carry `paid_context_ineligible` through limits
and Improve replies, including errors and results without quota counters.
The account panel explains that only installation quota
is available in that context rather than reporting a package outage or offering
a package retry. Authentication controls remain available; private/unresolved
contexts still cannot expose checkout.

Email form ownership records this editor's send intent before awaiting delivery.
The server commits a challenge first, so focus/poll can observe that same send
while its reply is still pending. Matching canonical email and the first accepted
challenge deadline preserve the busy draft; a later different challenge retires
it. Matching inactive cleanup during a failed delivery preserves the form long
enough to show the delivery error, without reviving an expired successful send.

Request replies cannot overwrite a later observed challenge or revive a challenge
already observed inactive. A terminal bonus confirmation returned by a request
reply outranks pending request order. Form reconciliation is separate from quota
publication, so metadata-only replies preserve counter freshness and package
availability. Address comparison normalizes the original domain through IDNA before applying
mailbox lowercase/NFC identity. This preserves Unicode domain mappings such as
uppercase Greek sigma. Equivalent ISO timestamps identify the same deadline.
Shared timestamp comparison explicitly distinguishes unknown timestamps; callers
retain raw equality only where legacy challenge identity requires it. The protocol has no request ID: an
external same-address challenge observed before any accepted local deadline
cannot be attributed uniquely; subsequent changed deadlines remain distinguishable.


An installation result bundles counters and email metadata sampled together on
its earlier server execution. If a newer accepted observation has changed the
email challenge (address, resend deadline or pending state), the editor keeps
that observation and revalidates limits after delivering the text, even when the
bundled balance is equal or lower. Guest results use the same refresh. This
prevents replacing a new code or reviving an inactive one; proven terminal bonus
credit still takes precedence. The fresh lookup observes the actual debit
without allowing the older bundle to reconcile the email form.

When publishing any installation result invalidates a still-pending limits read,
the editor starts a replacement read. This applies to guests and legacy responses
without a quota-source field, as well as signed-in installation fallback. Only
the replacement may publish; an old read cannot clear its pending ownership.


A verified package absence followed by an installation execution failure carries
`verified_paid_absence` through the error DTO without changing the original error
class or analytics provenance. If the editor still shows the conflicting paid
snapshot from submission, it retires that balance and rechecks once. A separate
package-observation revision protects newer accepted package checks or outages;
email metadata and installation-only updates do not count as newer package proof.
Already verified installation quota and aborts retain their existing handling.

Dismissing an old Save error while retrying the same result does not hide a new
failure. Only a newer visible error, replaced result or changed editor lifetime
suppresses that completion. Account Refresh reads balance without repeating a
dismissed email offer. An accepted code sent by a dismissed form remains resumable
while a newer form keeps its own address, send outcome and cooldown error; real
external replacement and terminal confirmation still supersede the form.


Email reconciliation tracks all unsettled sends for the editor lifetime, including
sends whose form was dismissed. Either a limits read or the request reply can
observe their committed challenge. This observation can preserve a newer
unfinished draft and its own delivery/cooldown error, but cannot take ownership
from a newer form that already received or resumed an accepted code. Ownership
records the actual email/code phase: Change email creates an editable draft,
while code entry and resends retain code ownership, regardless of send status.
The first changed
identity is retained even while no form is open, so a later external replacement
is distinguishable. Settled sends leave the in-memory set; editor cleanup clears it.

A form retired by replacement or expiry cannot be reopened by an automatic bonus
offer in the same quota publication. Untouched automatic code forms retain a
challenge baseline too and retire on expiry, rather than keeping an invalid code
stage mounted. Explicit verification can still be opened with current metadata.

The account area is limited to 35% of the shared editor container and scrolls
internally. Paid history can be expanded/collapsed with keyboard-accessible state;
each expansion refreshes the list, and collapse invalidates pending completions.
This preserves access to the draft and Improve through the editor's existing
scrolling at small sidepanel sizes, including 360×480 with a 50-row history.


REQUEST_EMAIL_BONUS returns a limits snapshot read after delivery, so that
snapshot can describe a different address accepted by a later request. Full-quota
and metadata-only publication prefer exact producer attribution while the snapshot
matches its canonical address and already observed challenge identity. If either
the address or the known deadline excludes that producer, it is reconciled as an
observation of other guarded unsettled sends. This includes a later resend to the
same address without allowing an unobserved earlier send to steal its reply. Accepted-request ordering, observed deadlines and
terminal priority remain in force.

Failed sends retain cleanup-observation identities for the editor lifetime after
their requests settle, separately from unsettled sends and modal outcomes. A new
attempt does not discard an earlier possible server cleanup: a cooldown rejection
has not replaced it. Matching inactive observations can preserve an editable draft
even across dismissed forms, while code forms cannot borrow this ownership. The
first identity freezes even without an open form; a different identity, unknown
address, active replacement or terminal confirmation still supersedes it. An
accepted request/confirmation or observed local pending replacement retires older
failed records; observing a newer failed cleanup also retires earlier records.
Unmounting the editor clears the records without retaining dismissed form objects.

A first GET_LIMITS observation for concurrent same-address sends still lacks a
server request identifier and cannot be uniquely attributed. Exact request replies
carry their local producer; the existing first-observation protocol limitation
applies to uncorrelated limits reads.


Matching inactive cleanup from an unsettled local send is recognized before its
HTTP error arrives, including after the send's form was dismissed. It can preserve
an editable email draft and its own newer outcome, at zero or positive capacity;
recognition does not depend on first receiving503. A code form requires active
verification and retires when the server reports it inactive, even during its own
resend. This prevents carrying invalid code input into the cleanup state.


Latest accepted account-status failures are also package-authority signals. A
retained identity without a live, nonpending session, explicit session-unavailable
state, configuration unavailability or invalid/rejected status hides a conflicting
paid snapshot through the editor's common invalidation. The same shared refresh
path covers initial, focus, retry and click-time checks; stale, unmounted or old
epoch responses cannot revoke a newer accepted status. Normal guest, pending
account publication and disabled login alone are not session-loss proof.

Account loss advances package observation freshness without discarding
independent installation counters. A
paid limits response started before that signal cannot publish even during initial
load; an installation response can still supply its counters. Loss also revokes
package freshness when the saved snapshot shows verified absence, without hiding
independent installation counters. The next settled, available account status
starts one full lookup for that recovery episode. Signed-in Buy waits for the
fresh response rather than reusing old absence, and bootstrap cannot remain on
Loading limits after authorization recovers. Failed rechecks retain unavailable
state and manual retry; pending account publication does not consume recovery.
The recovery read does not repeat an email offer. Paid result delivery likewise
observes the existing quota revision overlap guard.


An older installation Improve failure marked for package recheck cannot discard
an accepted package observation received after submission. The editor keeps that
newer balance and starts a fresh lookup without repeating the email offer;
signed-in checkout waits for it. A fresh lookup failure still revokes readiness.
Without a newer observation, the original unavailable handling remains.

A401 from an installation Improve or Save request that actually sent account
credentials also requires fresh account status. The editor revokes package
readiness immediately and routes the status refresh through the shared guarded
account path. A settled healthy status starts the existing recovery lookup; a
retained expired session requests sign-in. Guest401 and ordinary provider failures
after verified package absence retain their original handling. Save failures must
still own the current result and editor before affecting account readiness. Error
status, detail and quota provenance survive this signaling unchanged.

An installation result may independently observe that paid operations are no
longer eligible in its browser context, or that eligibility has recovered. Its
explicit context flag replaces the submission-time flag only when no newer
package observation has been accepted. Newer accepted context always wins. The
result's text and independent installation debit remain deliverable; this partial
publication does not refresh entitlement or clear an existing package outage.


Accepted context recovery from explicitly ineligible to eligible refreshes the
shared account status once, including for guests and periodic limits updates.
This restores a product URL omitted while the browser window was unknown.
Missing quota is not eligibility proof; repeated eligible observations do not
loop. Epoch changes use the normal mount refresh, and latest-request/unmount
guards apply to recovery replies. Checkout still validates status on each click.
If `AUTH_STATUS` cannot resolve the current window while a purchase offer is
configured, it returns `purchaseContextUnavailable` and omits the URL. The
editor offers a manual status check and makes bounded automatic retries.
An explicitly private window does not trigger those retries. A successful
window recovery refreshes limits to replace stale context observations.
Window evidence from account status, limits and Improve shares one dispatch
order. A current account check can hide the cached paid balance even when
checkout is unavailable, and a later successful window check still needs fresh
limits before showing paid units. Account publication must settle before that
recovery lookup starts. An accepted account or window check that blocks the
purchase ends the current click.
When a full limits response disagrees with a window check dispatched after it,
the editor discards the response and retries the lookup. If installation quota
arrived first, its zero balance does not gate signed-in Improve once account
status confirms window recovery.
An accepted installation-only window response cancels checkout before tab
creation is requested, including while the account check is pending. Recovery
restores the Buy button and requires a fresh click to open checkout.
An accepted package lookup failure or disabled package check also cancels that
click, even if a recovery response arrives before the editor renders the
failure. A lookup starting while account validation is pending does not by
itself cancel the click. Failure to load installation counters after confirming
package absence leaves the package check valid.
Checkout validation and limits reads are bound to the editor's account epoch.
A checkout click also belongs to the identity shown when the user clicked.

While account recovery is unresolved, every installation quota publication is
partial: it can update independent counters and verification metadata, but cannot
restore package authority or clear its unavailable flag. Fresh installation data
can replace a hidden paid snapshot and restore the email bonus flow. This covers
limits requests started both before and during an authenticated 401 recheck.
During recovery, background refreshes and retries can read `/v1/limits` directly.
The resulting counters do not settle a paid refusal or gate Improve for a known
account that may still have paid capacity. Browser contexts reported as
installation-only continue to enforce their installation quota.
Paid lookup responses and bundled paid results cannot publish balance authority
until account recovery settles; delivered result text remains available. A healthy
settled account status starts a new full limits request before checkout becomes
ready. An authenticated 401 from a current limits lookup starts an account status
check. If status recovers and the single full retry returns another 401, recovery
waits for the next user retry or focus. When a full retry fails after replacing an
independent limits request or its response is discarded, the editor tries the
independent read again. Package failures leave standalone installation reads
running and do not clear their counters.

A 401 for a replaced token in the same account earns one immediate limits
retry while the request is current. For Improve, the extension offers a manual
retry while the trimmed text, mode, and goal match the original request. The
same rule applies to retries after network and paid admission errors. Account
changes and explicit cancellation end the original request.

A retry after an interrupted paid access check requires a verified paid window,
including before an operation key exists. The editor offers a window check
when needed. A lower input limit hides Retry for a new submission, while a
saved key allows recovery of the original request above that limit. If the
journal is gone or has been replaced, the extension reads the original status
by key independently of improvements for the same text, mode, and goal.
A confirmed failed, cancelled, or expired operation lets the user
start a new improvement in a separate action. Otherwise the extension directs
the user to paid history and leaves an unresolved hotkey retry pinned.

Confirmed package absence survives an installation limits or registration
failure. Checkout still requires a valid account and purchase context. Free
counters remain unavailable until an installation read succeeds.
If an installation Improve fails after confirming package absence, the editor
rechecks any paid balance requested before that Improve, including when the
earlier lookup is still pending.
Window eligibility is tracked separately from package proof and counters. A
new window restriction takes precedence over an earlier eligible observation,
including when a full limits lookup could not load counters. Paid counters and
their warnings stay hidden until an eligible window supplies a fresh paid
balance. Installation counters remain available independently.
When Improve reports that paid access was unavailable and used installation
quota, a paid balance can take precedence only if requested after Improve. An
older response cannot hide the installation debit or its email bonus.
An accepted disabled-access result cancels pending checkout even if the linked
installation counters are too old to publish. A successful package check
dispatched after Improve supersedes that result. A paid refusal hides balances
from checks dispatched before Improve until the editor confirms current quota,
even when those requests replied during Improve.

An authenticated 401 from paid history or reopening a result also invalidates
the current account check and cancels pending checkout in that view. It still
applies when the history list was closed after dispatch. The extension requires
a fresh account check and package lookup before restoring the paid balance and
allowing a new purchase click.

A successful installation Improve can replace a prior paid snapshot when its
response confirms package absence, disabled paid access, or an installation-only
browser context. A newer valid paid observation takes precedence. If that
observation has since been invalidated, the result can still supply installation
counters and the email bonus without restoring checkout readiness. A failed
follow-up read keeps the installation counters supplied by the result visible.

Refreshes triggered by paid results and refusals do not open the email dialog.
Paid refusals report a reservation or exhaustion once limits confirm it. If the
limits lookup fails, the editor shows package unavailability and a limits retry.
The same applies when a paid hotkey action opens the quota window. A guest offer
from an interrupted lookup can resume if its original installation action is
still current.

Delivery acknowledgment retires the matching recovery key, including any
pending editor probe that already read it. The hotkey keeps the same input
locked through insertion and acknowledgment. Paid session and package failures
show guidance while the captured field and account remain current.
The hotkey takes its input lock before checking the account. A sign-in prompt
alone does not require a paid window on the next attempt. That requirement comes
from an interrupted paid request or its saved operation key.

An unseeded guest hotkey window waits for the first usable limits response,
including on retry. Restoring a draft leaves the launch offer pending. Editing
the prompt, starting a new action, or engaging the bonus form retires it. A
quota handoff rejected after an account switch cannot trigger an automatic
offer.

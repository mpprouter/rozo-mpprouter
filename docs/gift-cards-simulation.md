# Netflix gift-card pilot, simulation contract

The founder-only live pilot mode is documented in `docs/gift-cards-pilot.md`.
Shared changes that also apply here: a timely payin whose supplier window has
closed is labeled `SUPPLIER_WINDOW_CLOSED` (not `LATE_OR_EXPIRED_PAYIN`); a
quote that expires after the attempted marker but before the supplier call is
`cancelled` / `QUOTE_EXPIRED_BEFORE_INVOICE`; a failed simulated public payment
call answers `503 PAYMENT_OUTCOME_UNKNOWN`; every create branch re-checks the
wallet allowlist in its final transaction.

Scope: this change is an isolated simulation implementation based on main
`f1365c57d8e448fd9d1cbb1b996e6c7ce8d75d73`. The deployed Worker version
observed via Cloudflare read-only deployment inventory was
`d0fbd462-e208-4336-857f-b5993eeda8b1` (100%, 2026-12-02 07:33 UTC).
The inventory does not map a deployment version to a source commit.
PR #382 remains draft at `53aded81fc174859f5eac9ecbec35f068865e506`.
That draft's procurement ledger creates a supplier invoice during quote and
issues a bearer view link using partner auth. Those operations conflict with
the later buyer-owned confirmation and browser-bound reveal protocol.
The new code uses main's `checkout-web-pricing` and `bitrefill-binding`
helpers, and uses the draft's transaction-before-external-call and
invoice/line identity approach, without importing its live procurement,
funding or mail code. A future reviewed integration must adapt the same
ledger rather than opening a second money path.

No production migration, secret, provider credential, appId, wallet or
funding route is supplied. The Worker route only starts with the explicit
simulation enable flag, DO binding, and simulator service binding. It uses
the distinct `simulation-ledger-v1` DO name and simulation JWT audience.
The simulator does not perform any network calls. No real card is redeemable.

## Request authentication

On `https://<router>/v1/gift-cards`, every protected HTTP request is
authenticated by `X-Gift-Buyer`, an Ed25519 compact JWT with fixed algorithm
`EdDSA`, signed by the trusted BFF, not the browser or model.

Payload:

- `iss`: `rozo-checkout` (original site BFF) or `rozo-claim` (independent
  claim BFF, separate key)
- `aud`: `gift-cards`, `env`: `simulation`
- `sub`: stable server-issued pseudonym, 16–128 alphanumeric or : _ -
- `wallet`: only on original site's verified wallet binding call; exact
  match to the configured pilot allowlist
- `iat`, `exp`: integer Unix seconds, at most 60 seconds apart
- `jti`: unique random 20–128-character base64url, consumed atomically
- `method`, `path`: exact verb and pathname including query
- `body_sha256`: lowercase SHA-256 hex of exact UTF-8 body; empty body for GET
- `idempotency_key`: exact value of Idempotency-Key header, omitted or empty
  if absent

The route rejects mixed cookie or Authorization credentials. Claim issuer
requires the configured exact claim origin. Only signed requests are
forwarded to the DO; the owner pseudonym is salted and hashed before
storage. No direct untrusted owner header is accepted.

## HTTP contract

All paths below are relative to `/v1/gift-cards`.

| Path | Input | Output |
| --- | --- | --- |
| GET /catalog/NETFLIX | signed, active eligible binding for both cached snapshot and ?billing_country=US live lookup | regions [{billing_country,face_currency,face_amounts,status,updated_at,next_refresh_at}]; status available/sold_out/unsupported/unknown |
| POST /wallet/challenge | {} signed home BFF | challenge (base64url of domain prefix + 32 random bytes), expires_at,generation |
| POST /wallet/bind | {challenge}; signed home JWT wallet claim after verified wallet proof | eligible,wallet_connected |
| GET /wallet/status | signed home BFF | eligible,wallet_connected,generation?,order_id? |
| POST /wallet/disconnect | {} signed home BFF | eligible:false,wallet_connected:false |
| POST /quotes | Idempotency-Key UUID, {brand:"NETFLIX",billing_country,face_currency,face_amount:string} | quote_id,version,brand,billing_country,face_currency,face_amount,supplier_price,fee,total,payment_currency:"USDC",expires_at,payment_methods:[{chain_id,token_symbol}] |
| POST /quotes/:id/cancel | {} home BFF | cancelled |
| POST /quotes/:id/pair/start | claim BFF {challenge_hash,csrf_hash,claim_hash} | pairing_id; no quote data before approval |
| POST /quotes/:id/pair/approve | home BFF {pairing_id,challenge_hash} | approved |
| GET /quotes/:id/pair/:pairing_id | claim BFF, after approval | same public quote view |
| POST /quotes/:id/confirm | claim BFF {pairing_id,challenge,csrf,claim_hash,version,billing_country,face_currency,face_amount,chain_id,token_symbol} | confirmation |
| POST /orders | claim BFF Idempotency-Key UUID {quote_id,version,billing_country,face_currency,face_amount,chain_id,token_symbol,confirmation} | order_id,state,payment_url?,expires_at? |
| GET /orders/:id | original or paired claim owner BFF | order_id,state,payment_url?,expires_at?,claim_url? |
| POST /orders/:id/retry | active original owner BFF {} | safe state only |
| POST /orders/:id/reveal | paired claim BFF {claim_secret,csrf,receipt_id} | content, exact receipt retry until ACK/TTL, no-store |
| POST /orders/:id/ack | same paired claim BFF payload | acknowledged:true, removes encrypted delivery; duplicate ACK idempotent |
| GET /orders/recover | exact original claim session | same issued order status + quote_id only for this claim session |
| GET /pay/:token | public simulated payment capability | HTML or JSON (Accept application/json); never owner, order ID, card or claim link |
| POST /pay/:token | exact payment origin; public simulation only | simulates final payin and reconciles; HTML redirect or safe state JSON |

Challenge/CSRF/claim hashes are lowercase SHA-256 hex. The claim host
must originate independent random bytes, retain exact value in that browser,
and approve the challenge via a source- and origin-checked window message.
Wallet binding lasts 15 minutes, generation binds new quote and confirmation.
Revoking a wallet invalidates pending confirmation, not prior order ownership.
Quote cancellation or creation of a replacement invalidates old confirmation;
once an invoice side-effect has been durably attempted, the pilot is occupied and never regenerated automatically. Deterministic cancellation before any invoice attempt releases it.
An already issued order can complete after wallet disconnect.

States: opening, invoice_created, awaiting_payment, paid, settling,
supplier_paid, ready, claimed, expired, cancelled, manual_review, refund_review. An unknown settlement becomes manual_review after the simulated 15-minute timeout and read-only reconciliation never sends twice.

The simulator integration harness is
`src/gift-cards/simulation-harness.ts` (`createGiftSimulation(env)`).
It exports a Request-to-Response fetch, simulated adapter counters, alarm and
memory store. Run `alarm()` once to emulate the initial scheduled publication.
Use separate ephemeral Ed25519 key pairs for home/claim, a temporary
32-byte base64 content key, owner salt >=32 characters and synthetic test wallet.
Use exact HTTPS example.invalid origins when constructing requests.
No browser or test is permitted to direct any real transfer to the placeholder.

## Deliberately not production-ready

- No real Bitrefill product/region verification, locked quote, external invoice,
  provider destination or finality proof, Intents payment integration, account
  permission or procurement adapter. The service adapter contract simulates each;
  no external code path can spend anything.
- No approved source wallet, settlement capacity, fee-policy release,
  real delivery, upstream reveal semantics or refund handling. Late or incorrect
  funds and failed/unknown operations freeze to reconciliation; no automatic refund.
  Finance proof and mutually exclusive authorized refund executor remain required.
- Seven-day simulated encrypted content retention is a test fixture, not an
  approved production deletion/backup policy.
- Actual Cloudflare DO provision/migration and production schedule are not
  deployed. In-memory harness is not evidence of Cloudflare storage behavior.
- No claim domain hosting, browser CSP review, WebAuthn verification or
  Stellar wallet signing/broadcast is owned by this Router change.
  Browser and wallet changes are separate integration artifacts.
- Full repository tsc is presently blocked by stale previously installed modules
  (`@solana/kit`, `@x402/svm` missing and Stellar type mismatch). No new
  dependencies were installed. The targeted test run passes; not full CI.

Verification: `env -i HOME=/tmp PATH="$PATH" node node_modules/vitest/vitest.mjs run tests/gift-cards.test.ts`.

## Same-order wallet simulation

The home BFF can POST /orders/:id/wallet/request with an active binding for
an awaiting-payment Stellar USDC order, returning only an opaque request_id.
It must hand this to the isolated wallet page without a query string or
model context. This is the existing order, not a second checkout.

The wallet BFF uses its own Ed25519 public key GIFT_WALLET_PUBLIC_KEY and
JWT issuer rozo-wallet. Its sub is a unique wallet-browser pseudonym. Wallet
address is absent for challenge requests and present only after the trusted
wallet BFF has verified the appropriate fresh proof. The router accepts:

- POST /wallet-payment/:id/challenge, {purpose:"read"|"approve"}, no wallet.
  Returns a short-lived challenge and expiration. The binary prefix is
  rozo-gift-pay-read-v1: or rozo-gift-pay-approve-v1:, followed by 32 random bytes.
- POST /wallet-payment/:id/view, {challenge}, with verified wallet claim.
  Consumes the read challenge and shows state plus immutable snapshot.
- POST /wallet-payment/:id/submit, {challenge,snapshot_id,approved:true}, with
  verified wallet claim. Consumes the approval challenge and reserves the
  exact same order funding atomically. No transfer or broadcast.
- No public GET returns a wallet payment request.

The snapshot includes brand, billing_country, face_currency, face_amount,
supplier amount, service fee, total, network_fee, network_fee_asset,
amount_atoms (7-decimal Stellar test quantity), asset_id, simulation,
chain_id, token_symbol, beneficiary, memo, expires_at, payment_id,
snapshot_id. The asset and beneficiary identifiers visibly denote
simulation and are intentionally not real Stellar addresses.
The original verified wallet binding generation, read/approve purpose,
scope, cookie pseudonym, snapshot identity and expiry must match.

Ordinary payment and wallet payment reserve the same atomic fundingSubmission
guard. Out-of-order, duplicate, expired, disconnected, wrong wallet or
wrong snapshot submissions cannot make a second payment. The public
simulation pay HTML uses same-origin referrer policy so browser form POST
retains the exact Origin; all other private claim endpoints remain no-referrer.
For closing new entry independently while maintaining previously issued
order reconciliation, set GIFT_NEW_ORDERS_PAUSED=true.

The simulated Stellar instruction is minted and frozen by the adapter at
Intents creation. The wallet snapshot only copies that instruction; it does
not derive a beneficiary or memo from a request. The ledger validates
network, asset, destination, memo shape, amount atoms and fee before
publishing the payment URL; approval rechecks the stored instruction.
Wallet approval is unavailable until that browser successfully completes
a fresh read-proof for the same immutable snapshot. Reconnecting a wallet
creates a new binding generation; an old order can continue its ordinary
payment route, but cannot gain quick-pay authority from a different generation.

Exact verified late funds move to manual_review without procurement. The
internal simulation-only beginSimulatedRefundReview method admits a single
refund_review state only if a verified final unpaid/expired invoice
matches the exact provider invoice and line, funds were verified, and no
settlement attempt has occurred. Unknown settlement never admits refund
review. There is no HTTP refund route or transfer execution.

Targeted tests cover unauthorized zero adapter reads, default-off,
same-order quick pay, wrong session, proof replay, wrong snapshot, wallet
disconnect, public payment racing an open wallet approval, duplicate funding
submission and unknown provider broadcast, cross-owner claim denial,
late funds, refund review concurrency, and inclusive fee cap 200.00 vs
200.01. Tests use generated synthetic identities and keys only.

## Existing #382 real-provider boundary: static feasibility

Read exact draft commit 53aded81fc174859f5eac9ecbec35f068865e506, without
calling any provider or moving funds. Its mocked provider contract is in
tests/managed-bitrefill-provider.test.ts; the draft changes
src/routes/bitrefill-invoice.ts, bitrefill-settle.ts and webhook.ts together
(101 added lines, 17 removed). None of those changes are on current main.

| Function | Exact existing behavior | Reuse and required evidence |
| --- | --- | --- |
| procure.ts lookupBitrefillProduct / findRegionalProduct | GET /v2/products/:id, exact SKU, country_code (regional lookup), gift-card type, recipient none, currency, in_stock, package or range denomination | Adapt for live catalog after draft review. Current response fixtures expose no read-only locked USD quote. EU shared products require verified per-country eligibility; equality to a single country_code cannot prove multiple markets. |
| procure.ts createUnpaidBitrefillInvoice | POST /v2/invoices, payment_method usdc_base, one product and static gift mailbox; checks invoice UUID, exactly one order line, product/currency/value, unpaid, USDC, decimal amount + amount_base exact match, decimals=6, destination, expiry. No upstream idempotency key. | Reuse only after durable claim, after buyer confirmation. Existing tests derive amount only after invoice creation, not before. Need verified read-only quote semantics or explicit revised design allowing a durable unpaid invoice before second confirmation. The response fixture does not contain explicit Base contract address, nor does it establish commercial resale/account-balance terms. Verify these before enabling. |
| payin.ts reserveManagedInvoice / createBoundInvoicePayin | CAS claim to provider invoice; existing handleBitrefillFunderCreate; HMAC-bound facts, verified Intents payment owner/selected source/receiver/memo/amount, CAS deposit bind | Reuse with the full draft's modified routes, webhook and guard. Existing main pricing and destination-refusal helpers are already imported by the simulator ledger. Do not implement a second payout rail or bypass the existing HMAC/CAS guard. |
| funding-guard.ts managedFundingGate | checks exact wire amount, destination Base USDC contract, source+deposit binding; admits received >= due and reports excess | Later design freezes excess as well as short/late payments. Must reconcile this policy and expiry before using the draft. |
| payin.ts readBoundInvoiceSettlement | reconciles actual existing webhook record, nonce and verified Bitrefill facts; returns pending/paid/manual/expired | Actual webhook is the single settlement authority, not the simulator's separate settle adapter call. Refactor real adapter to consume those statuses and the existing nonce evidence. Do not replay supplier payment on unknown. |
| procure.ts readBitrefillDelivery | invoice all_delivered and payment complete, invoice/order/product identity, delivered gift, static recipient, fixed-domain gift_url | Reuse verified line identity, but exact response fixture has no redemption_info or upstream reveal marker. Determine gift forwarding / card-code handling and refund semantics via account-authorized provider validation. |
| mailbox.ts readMailboxReceipt | reads static inbox, exact envelope sender domain plus invoice label, not a source of card content | Draft shared mailbox cannot satisfy per-order alias and webhook signature/unique event requirements. Need verified alias capability and receipt transport; API delivery can avoid mailbox authority entirely. |

There is no honest executable complete real adapter from these facts alone:
quote price is an essential pre-confirmation invariant, but draft tests derive
it from an already-created supplier invoice. Copying the old functions into
main and inventing fields for a locked quote would be a false implementation.
The fixture port is deliberate; it has no production configuration and its
signature environment is hardcoded to simulation. The next release must
reconcile the two designs, adopt the reviewed draft's one settlement rail,
obtain exact provider evidence and repeat the acceptance checks before any
separate live authorization.


## Bounded response-loss recovery

The claim browser generates one stable UUID receipt_id before its first
reveal request. It persists this together with its browser-only claim
secret and CSRF context. The ledger atomically changes ready to claimed and
binds the hash of the receipt, but keeps AES-GCM ciphertext until the exact
same receipt completes ACK or the seven-day simulation-only retention ends.
A repeated exact receipt obtains the same local decrypted result and does
not query the supplier. Another receipt, another claim browser, a late
retry or a reveal after ACK is rejected. ACK is idempotent. The exact
claim session alone can query quote_id and claim_ack_pending using order
GET or /orders/recover, including after wallet disconnect. If the create
response is lost, this returns the issued order, not another supplier call.
Exact confirmation retry reuses the already generated confirmation ID
while that quote and binding are valid. No secrets appear on the status API.

A frozen quote is checked atomically after live stock and immediately
before external invoice attempt, again after the invoice response and
before opening Intents, and before publishing a payment entry. The
payment window cannot extend beyond the frozen quote. A deterministic
pre-invoice failure cancels and releases only if server state proves no
invoice attempt or payment entry; all attempted/unknown side effects keep
the pilot occupied. Status case_reason uses non-secret machine-readable codes. Owner/paired order status includes funding_verified boolean; public payment views omit it.
Unknown settlement or delayed delivery transitions to manual_review after
15 simulation minutes without issuing a second payment or refund, and
continues read-only reconciliation. Manual review is a visible state, not
an automatically authorized support or refund action.

Targeted regression now includes 18 tests, including lost reveal response,
same-receipt ACK / repeat ACK, second browser denial, retained-content
expiry purge, lost create response recovery, frozen quote expiry during
the stock read, pilot cancellation vs unknown invoice, unknown settlement
timeout and delayed delivery timeout.


The pilot catalog itself is restricted: unfiltered cached snapshots and
per-region live reads both require the signed original-site assertion and
an active eligible wallet binding. No anonymous cached catalog exception,
adapter call or scheduler trigger is permitted. Weekly refresh stays on
the internal scheduler. New-order pause, expired quote or wallet binding,
and revoked allowlist also deny an existing idempotent create retry.
Already issued orders remain accessible via the separately authorized
owner GET/recovery route.

## Separate read-only provider catalog (2026-12-03)

A subsequent local change extracts the safe GET product parsing from the
existing unmerged #382 adapter into
`src/gift-cards/bitrefill-catalog.ts`. Latest remote main at the time of
this change was 86b46edd1ebb6af4922b7572aeb3da6cdd0e52f9; the #382 draft
remained open at 53aded81fc174859f5eac9ecbec35f068865e506. The local Router
branch is not merged or deployed.

The independent readonly-catalog mode is an adapter for inventory only.
It remains off unless all of the following are explicitly supplied:

- GIFT_READONLY_CATALOG_ENABLED=true, GIFT_SIMULATION_ENABLED not true.
  Enabling both is a hard refusal, not a fallback.
- GIFT_CARDS, a valid buyer-signing public key, owner salt, eligible wallet
  allowlist, and GIFT_READONLY_BITREFILL_KEY.
- GIFT_BITREFILL_PRODUCTS_JSON: an explicitly verified Netflix product
  allowlist. Each entry has brand NETFLIX, billing_country (ISO 2),
  face_currency (ISO 3), product_id (strict slug). Empty, duplicate-market
  or malformed configuration refuses the mode. No actual provider SKU is
  defaulted by this adapter; simulation fixture slugs are never used.

The namespace is `readonly-catalog-ledger-v1`, separate from the
`simulation-ledger-v1`. Its buyer JWT environment is
`readonly-catalog`; only the signed original-site buyer issuer may use it.
Wallet binding and eligibility are independently verified before either
cached or live catalog reads. Claim and payment issuers cannot access it.

Only `GET /v2/products/:approved-product-id` can be issued upstream, at
the fixed HTTPS API host. The exported function does not accept arbitrary
paths or methods. Redirects fail, response size and deadline are bounded,
and raw provider values never appear in error responses. The parser checks
exact configured SKU, market, face currency, optional brand name/type,
recipient type, stock, fixed package ID/value and flexible range. The
official docs say country while #382 fixtures used country_code; either
can be accepted, but conflicting values fail closed. Matching EUR does not
establish multi-country eligibility. Products absent from the verified
whitelist are unsupported without a network call. Ambiguous or failed
reads are unknown, not guessed inventory.

The same adapter feeds authenticated selected-market live reads and the
internal weekly snapshot. Snapshot publication is atomic, and a failed
refresh retains the last successful values explicitly marked unknown.
Changing the verified supplier whitelist invalidates the previous snapshot,
and internal scheduling requests a fresh version. No browser request
starts the scheduler.

**Quote boundary:** the valid read-only response includes
`quote_enabled:false` and `price_locked:false` (also per region). It may
contain face amounts and a flexible range, never a guessed supplier price
or total. POST quotes/orders for an eligible session returns
`503 PRICE_NOT_LOCKED`; all other financial routes are unavailable.
The readonly ledger's alarm cannot advance purchase, settlement,
delivery or refund, even if a simulation service is present.

Evidence: official [product list](https://docs.bitrefill.com/reference/get_products),
[product guide](https://docs.bitrefill.com/docs/Products), and
[quickstart](https://docs.bitrefill.com/docs/quickstart-2) establish GET
product discovery. Official [MCP partner guide](https://docs.bitrefill.com/docs/mcp-partner-integration-guide)
documents product details with prices, but the price lock is on the
created USDC invoice. Existing #382 fixtures likewise validate
`payment.amount` and `amount_base` only after invoice creation.
A displayed catalog price is not evidence of the confirmed settlement
amount. No invoice, buy-products, x402 charge or payout capability is
present in this adapter. Commercial use of the platform would require
the [Business API](https://docs.bitrefill.com/docs/api-overview) and
approved terms. Actual account and SKU permissions remain unverified.

Tests use a synthetic-only credential label, synthetic SKU and entirely
mocked fetch responses. The 23-test suite passes (18 previous + 5
read-only adapter tests) covering mode separation, exact GET, unauthorized
zero calls, no browser scheduling, weekly version/stale handling,
price-lock refusal and existing simulated funding regression. No actual
Bitrefill request, API secret, order, wallet payment or deployment was
made by this work.

### Read-only catalog review followup

Independent Claude review of 173dc997 → d6a8b18d found 0 P0, 1 P1 and
5 P2. This followup addresses all six locally, with no production calls:

- Failed or partial weekly refresh now retries after 15 minutes, then
  doubles (30 minutes, 1 hour, and so forth) to a maximum 24 hours.
  Successful full refresh resets to one week. The failed market keeps
  its last successful displayed values and original updated_at, but
  status is unknown and quote_enabled/price_locked remain false.
  Unknown is not a confirmed purchase option. Unsupported markets
  stay unsupported.
- Live market GETs share a five-minute cache and one in-flight request
  per verified catalog version/market. At most 128 actual interactive
  provider calls per UTC day are admitted atomically for the shared
  catalog. Internal refresh is not starved by the interactive quota;
  its retries are independently bounded. Rate exhaustion preserves
  prior display values marked unknown and cannot generate a quote.
  These are conservative implementation defaults for local testing,
  not newly approved production service commitments.
- Verified-market configuration is restricted to explicitly supported
  country/currency pairs in REGIONS (including the design's unavailable
  countries). An empty-candidate market such as TH cannot be enabled
  simply by adding a slug. Flexible range maximum aligns exactly with
  minimum and step.
- Mode is persisted on the first legitimate request/internal schedule.
  An alarm cannot initialize a mode; an old or uninitialized simulation
  DO can never start live provider reads after configuration changes.
  Simulation and read-only modes use distinct IDs and token environments,
  and current mode must match stored mode.
- Provider errors cancel non-200 response bodies, enforce the 256 KiB
  upper bound, and collapse transport/timeout/parse errors to one safe
  error. No upstream body or credential-bearing exception escapes.

Fake-clock and synthetic transport tests cover 15m/30m exponential
retries, the maximum-delay cap, recovery and partial-market success,
unchanged original display timestamp, version-change scheduling,
concurrent cache dedup, daily quota, stale cache, mode switch/old alarm,
bad market/currency/range and bounded timeout/body cancellation.
Twenty-eight Router regression tests now pass (the previous 23 tests
plus the additional followup cases). The actual provider account, SKU,
commercial permissions and production deployment remain unverified.

## Formal verified chat-wallet session bridge (simulation only)

The independent Landing and Agent changes bind an already verified formal
WebAuthn login to this local simulated Router. The synthetic wallet
identifier `verified-sim:<wallet_hash>` must be present in the one central
GIFT_PILOT_WALLETS allowlist. No real address or funds capability is used.
The trusted homepage surface derives its owner using a domain-separated
HMAC of the verified browser SID and wallet hash, and Agent independently
verifies the signed owner matches that reference. It is browser-scoped,
not a stable account-level UID. The original order's independent paired
claim browser and secret still govern delivery.

The new simulation-only signed buyer operation `wallet/bind-verified`
accepts the immutable `authority_ref:{sid,wallet_hash,generation}`.
It checks the source authority and the central allowlist. Same-generation
binding is idempotent. A verified synthetic owner cannot downgrade to
the legacy local wallet challenge or bind path. Local generation remains
the current source session generation, so a new formal session invalidates
old quote/confirmation authorization.

`GIFT_SIM_SESSION_AUTHORITY` is an explicitly injected local-only service
binding. The harness exports `createGiftAuthorityBridge(origin,key,fetcher?)`,
which accepts only an explicit HTTPS loopback origin and its singular
internal POST path. It signs the exact ref body with a short-lived
HMAC for Landing /api/chat-gift/authority, refuses redirects and returns
only the active boolean. No production binding is supplied or deployed.

Quote, pair/confirm, create, and new wallet approval call source authority,
including old claim tabs that never return to Ask. Deployment flags and
local allowlist still apply before any new simulated operation. Logout,
replacement, expiry, missing proof or allowlist removal deny new purchase
mutations. Already issued orders and private claims continue to reconcile
and can reveal without reauthorizing a new purchase.

The source identity DO and this ledger DO are independent. Its fresh
authority read immediately precedes the local conditional state write;
this is not a cross-service atomic transaction. A precise concurrent
revocation between the last authority read and the transaction commit
remains a residual race. Thus this integration stays simulation-only.
A real money design would require a reviewed cross-service atomic
operation authorization/commit protocol before advancing beyond it.

The order transaction now atomically indexes the immutable confirmation
as well as the request idempotency key. Two concurrent creates for the
same quote/confirmation/content, even with different request keys, return
the same order only for the original owner and private claim session,
after current authority verification. A changed quote/payment/body,
foreign claim or revoked authority cannot reopen the order.

Tests exercise the actual local bridge HMAC against a synthetic authority
transport, direct old paired confirmation revoked without Ask, direct
old confirmed create after generation replacement, allowlist removal,
missing authority, legacy bind downgrade, issued paid order reveal after
revocation, and exact confirmation replay across new idempotency keys.
The targeted Router regression is 34 tests, all synthetic. No provider
call, real wallet signature, funds, deployment or production flag change.

### Simulation consent boundary

In the formal verified-chat harness, the synthetic allowlist is supplied at
authority startup and the Router copy is a static admission filter, not the
authoritative mutation channel. The harness routes all synthetic sessions to
one serialized ChatSession authority. The local fixture's wallet-removal
operation and session login/logout transitions use that same serialized
store. A new immutable confirmation receives an idempotent consent grant
there before a Router order can exist; a grant already recorded can only be
replayed for the same owner/claim scope, wallet, login generation and
fingerprint. Unknown grant responses leave no new Router order; the same
confirmation can resume. Terminal paid/claim processing remains tied to the
original order, not the wallet's present purchasing eligibility.

This transaction domain is intentionally local-only. It is not a production
wallet policy store, and editing the Router's fixture environment while a run
is active is not a production revocation mechanism. Do not enable a real
purchase adapter or infer live cross-service atomicity from those fixtures.

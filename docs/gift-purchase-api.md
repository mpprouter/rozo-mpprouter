# Gift purchase API (v1, dark)

Keep `GIFT_OPENAI_US_APPROVED` unset until the supplier authorizes this sales and collection model in writing. Setting it to `true` allows new quotes and orders only if all existing purchase gates pass. Removing it leaves order lookup and private claims available. Upgrade order clients before enabling new sales.

For `openai-usa`, a payable quote has `requires_openai_us_confirmation: true`.
Before submitting an order, show the current total and obtain explicit confirmation of US location, US account, USD web billing and eligible use. API billing and app store renewals are excluded.
Only then send `openai_us_confirmation` equal to the current `quote_id` on the order. Omit it for other products.
A new selection invalidates the earlier confirmation even if the replacement price is unavailable. A 409 with `selection_changed` means the client must discard that response and obtain fresh consent on the latest quote. Recover uncertain orders with the original idempotency key.
The buyer pays the USD face value. Cross-chain stablecoin quotes must pass an exact-out estimate at par. Native coin estimates use the current conversion rate. A supplier price mismatch stops the purchase before collection.

A generic purchase API for approved Bitrefill gift cards on the existing gift
order ledger (Durable Object `GiftCardLedger`, instance `pilot-ledger-v1`).
First products: US Netflix (`netflix-usa`) and US Steam (`steam-usa`).
Status: shipped dark. Nothing is reachable until the flags below are set.

Code: `src/gift-cards/purchase-route.ts` (HTTP), `src/gift-cards/purchase-api.ts`
(ledger side), `src/gift-cards/delegations.ts`, `src/gift-cards/purchase-config.ts`,
`src/gift-cards/managed-invoice.ts`. OpenAPI: `/openapi.json` (tag
"Gift purchase"). Tests: `tests/gift-purchase-api.test.ts`.

## Money path (new orders, `settlement: "funder"`)

1. The buyer pays a Rozo Intents exactOut order under `merchant_openrouter`,
   orderId `bitrefill_<invoiceId>`, from the source chain and token of the
   quote. Payment instructions come only from that Intents order's `source`
   (never the supplier address, never the funder address).
2. Intents pays out Base USDC, invoice amount + `BITREFILL_FEE_BPS` (0 bps
   since 2026-12-15; orders created before then froze 100 bps and still
   settle at their frozen fee; a verifier accepts a frozen fee of exactly 0 or
   100 bps and refuses anything else. A live quote priced at the old fee is
   never ordered: `POST /v1/orders` answers 409 `REQUOTE_REQUIRED`, reason
   `pricing_changed`), to the funder wallet
   `resolveFunder(env, 'bitrefill', ...)` selects (tier T3B).
3. The existing settle handler (`src/routes/bitrefill-settle.ts`) pays the
   Bitrefill invoice once through pay-invoice (exec gate, daily cap,
   `paying` persisted before the call, deterministic nonce, read-only
   resolution of unknown outcomes).
4. The ledger reads the Bitrefill delivery, stores it encrypted, and the
   original buyer reveals it on the Passkey claim page or in the admitted guest session.

Orders without the `settlement` field are legacy pilot orders. They keep the
direct `wallet_bitrefillpay` path and the `/v1/gift-cards/*` routes, unchanged.
`GIFT_PILOT_FEE_BPS` keeps its legacy meaning (must stay "0").

## Configuration

All new flags are keys inside `ROUTER_CONFIG_JSON` (no new `[vars]` entry;
the Worker is near its binding limit). All default OFF. None is set in
`wrangler.toml` by this change.

| Key | Meaning |
| --- | --- |
| `GIFT_PILOT_GUEST_DIGESTS` | Comma-separated SHA-256 hex digests of individually admitted guest subjects. Empty by default. The wildcard is never accepted. |
| `GIFT_PURCHASE_API_ENABLED` | Exactly `"true"`: the `/v1` catalog, quote, order, delegation and claim-alias paths exist. Anything else: those paths answer the Worker's ordinary text 404, as before. Also needs the live pilot config (`pilotConfig`). |
| `GIFT_PURCHASE_PRODUCTS` | Comma-separated product ids that are `buyable` through this API, e.g. `netflix-usa,steam-usa`. A product must ALSO be an approved catalog product in `GIFT_BITREFILL_PRODUCTS_JSON`; approved but not listed here = `browse_only`. |
| `GIFT_CATALOG_PUBLIC` | Exactly `"true"`: `GET /v1/catalog*` is anonymous and returns only the public fields. Otherwise it needs a buyer credential (401). |
| `GIFT_OPEN_CATALOG_ENABLED` | Exactly `"true"`: the open gift card catalog (below) is on. Anything else: only pinned products, responses identical to before. On in `wrangler.toml` since 2026-12-15 (founder). |
| `GIFT_OPEN_CATALOG_DENYLIST` | Comma-separated product ids never listed or sold from the open catalog. Empty by default. Pinned products are not affected. |
| `GIFT_CUSTOM_AMOUNT_ENABLED` | Exactly `"true"`: custom face amounts on supplier ranges (below). Anything else: fixed packages only, responses identical to before. On in `wrangler.toml` since 2026-12-15 (founder). |
| `GIFT_XLM_ENABLED` | Exactly `"true"`: native Stellar XLM may pay a gift card (below). Anything else: XLM is refused and never listed. On in `wrangler.toml` since 2026-12-16 (founder). |
| `GIFT_ZEC_ENABLED` | `"true"`: transparent ZEC may pay a gift card (below). `"beta"`: only for requests with `beta=zec`, which the chat backend adds for test pages. Anything else: ZEC is refused and never listed. |
| `GIFT_TRON_USDT_ENABLED`, `GIFT_TRX_ENABLED`, `GIFT_TON_USDT_ENABLED` | One switch each for USDT on TRON, TRX and USDT on TON (below). Same levels as `GIFT_ZEC_ENABLED`: `"true"`, `"beta"`, anything else = off. |

Existing names that also apply: `GIFT_BITREFILL_PRODUCTS_JSON` (now accepts
`brand: "STEAM"` with US/USD; Steam is NOT in the production list),
`GIFT_PILOT_WALLETS` (purchase eligibility), `GIFT_PILOT_MAX_FACE_USD` and
`GIFT_PILOT_MAX_ORDERS` (caps, shared with the pilot), `GIFT_NEW_ORDERS_PAUSED`,
`BITREFILL_FUNDER_SEND_ENABLED`, `FUNDER_TIERS_ENABLED` / `FUNDER_T3B_ADDRESS`
/ `FUNDER_T3_BACKEND`, the Passkey claim names.

`purchase_status` is `buyable` only when the product is listed in
`GIFT_PURCHASE_PRODUCTS` (or is an open catalog product with the open catalog
on and not denylisted), the API is enabled, new orders are not paused and
the funder precheck passes.

## Public chat purchases

The default-off `GIFT_PUBLIC_ORDERS_ENABLED` switch admits any buyer with a
verified browser guest credential or a live, verified wallet session with private
Passkey claim enabled. Delegation eligibility stays limited to pilot wallets. The pilot invite list applies while the
switch is off. Turning it off preserves access to existing orders and private
claims in the original browser. Clearing the browser session loses that
credential. A payment wallet or order number alone cannot claim the card.

The public mode caps each USD face value (or the supplier USDC invoice for a
non-USD face value) at 250 USD (120 until 2026-12-15). At most ten new orders per buyer and 100 across
the site are admitted per UTC calendar day. The shared Durable Object commits
these counts with the order, including legacy pilot creates. Replaying an
existing order consumes no additional quota. The switch retains the separate
supplier-invoice abuse limits and the Bitrefill settlement capacity reservation.

## Open gift card catalog

Founder 2026-12-15: sell every supplier gift card that needs no recipient
information, fixed face values only, single card cap 250 USD, excluding
prepaid payment cards and bitcoin or crypto products. The buyer still chooses
only the country and a fixed package. Settlement and the signer are unchanged.
Code: `src/gift-cards/open-catalog.ts`.

- Source: the supplier's documented read-only list endpoint
  `GET /v2/products?country=CC&category=...&start=N&limit=50`, per country,
  on first request. Two filters: a gift card category filter (games, retail,
  food, travel, streaming and similar) and an exclusion filter
  (`payment-cards`, `bitcoin`, `multi-brand`). Gift card filter: at most 10
  pages (500 products) per country. Exclusion filter: if it does not end
  within 4 pages the country is refused entirely (fail closed).
- Cache: Durable Object storage, `ocat:<CC>` plus chunks of 100 trimmed items
  (id, name, country, currency, in stock), 6 hours fresh, stale served on
  supplier error, a failed refresh is retried after 15 minutes. Only ISO
  3166-1 alpha-2 codes (plus `XI`) are ever fetched or stored.
- Budgets per UTC day, separate from the pinned products' 500 detail reads:
  300 list pages (browsing), 300 detail reads (browsing), 300 calls for
  order-time rechecks. When exhausted, stale data is served and new purchases
  of open catalog products are refused (indicative quote), pinned products
  are unaffected.
- Admission (`admitOpenProduct`, default deny, one reason per refusal): valid
  product id; country equals the requested country; 3 letter currency;
  displayable name not matching the exclusion pattern (Visa, Mastercard,
  prepaid, virtual card, bitcoin, crypto, lightning, USDT, USDC, Binance,
  Coinbase, PayPal, paysafecard and similar money-like vouchers, and the
  supplier's own name); `type` (if present) is a gift card; `recipient_type`
  exactly `none`; `categories` (if present) do not intersect the excluded or
  non gift card slugs; returned by the gift card filter and not by the
  exclusion filter; not on the denylist; in stock with at least one in-stock
  fixed package (or, with `GIFT_CUSTOM_AMOUNT_ENABLED` on, a valid supplier
  range; see "Custom face amounts").
- Order-time recheck: quote and order creation re-read the product detail and
  a fresh exclusion list for its country, re-run the admission rule with the
  id, country and currency the buyer was shown, and require the quoted
  package to still be an in-stock fixed package. Never served from cache.
- Pinned products (`GIFT_BITREFILL_PRODUCTS_JSON`) keep their own rules and
  win when an id is both pinned and listed.
- Brand label: the supplier product name, trimmed, as listed (no invented
  names). Every item reports `category: "gift_card"`.
- Countries: there is no country index endpoint (it would cost one supplier
  list per country). Clients use their own ISO country list; a country with
  no sellable card returns only its pinned products (often none).

Rollback: set `GIFT_OPEN_CATALOG_ENABLED` to `"false"` in `ROUTER_CONFIG_JSON`
and deploy. Open catalog quotes then become `browse_only` and unordered quotes
are refused at order time; orders already created settle and claim as before.

## Custom face amounts

Founder 2026-12-15: "the backend should not be limited to fixed values;
whatever the supplier supports, we support." Switch:
`GIFT_CUSTOM_AMOUNT_ENABLED` (exactly `"true"`). Code:
`src/gift-cards/custom-amount.ts`.

- Source: the product detail's `range { min, max, step }` (the supplier's
  `price_rate` is ignored; the quote is the only price). Valid only when all
  three are positive decimals with at most 2 decimals, `max >= min` and
  `max` is on the grid from `min`. Zero-decimal currencies (JPY, KRW, VND,
  CLP and the other ISO 4217 currencies without minor units) also need an
  integer `min` and `step`. Never offered for GrabFood.
- Catalog detail adds `range: { min, max, step, currency }`, already clipped:
  for USD cards `max` is lowered onto the grid at or below the USD face cap
  (250); if that falls below `min` no range is offered. Non-USD cards are not
  clipped (their USDC price is known only from the supplier invoice); the
  USDC invoice caps are checked at quote time exactly as for packages.
  `packages` is unchanged. `purchase_schema` then requires `product_id` and
  `source` plus exactly one of `package_id` (enum) and `face_amount`
  (`oneOf`); `face_amount` carries `x-minimum`, `x-maximum`, `x-step` and a
  description of the grid (min + n * step).
- Quote: `{ product_id, face_amount, source }` with `face_amount` a decimal
  string. Sending both or neither of `package_id` and `face_amount` is
  `422 INPUT_REQUIRED` with `fields: ["package_id", "face_amount"]` and
  `reason: "send_exactly_one"`. Invalid amounts are `422 INPUT_REQUIRED`,
  `fields: ["face_amount"]`, `reason` one of `format` (not a string, not a
  plain positive decimal, more than 2 decimals, fractional for a
  zero-decimal currency), `below_min`, `above_max`, `off_grid`, `no_range`;
  `allowed` lists the offered `range` and the orderable package face values.
  Integer math only (6 fractional digits). An amount equal to an orderable
  package's face value buys that package (same card value, same open
  invoice as the `package_id` path). Otherwise the supplier invoice is
  created with `value` and no package, and the invoice line must report the
  same product, currency and value (else no quote). The quote, order and
  order view show `package_id: null` and `amount_type: "custom"`.
- Freezing: the supplier invoice attempt records the face value and the
  custom marker; one open invoice per buyer, product and canonical face
  value (`25` and `25.00` share it). The order pays exactly the frozen
  invoice amount in USDC (fee 0), never the face value.
- Order time: a custom quote is refused (`503 PURCHASE_PAUSED`,
  `product_unavailable`) when the switch is off, when the frozen attempt
  differs from the quote, or when a fresh product detail read (never the
  cache; open catalog products also rerun admission and the exclusion list)
  no longer offers the value on the range grid or as an in-stock package.
- Open catalog: a product without an in-stock fixed package is admitted when
  it has a valid range (`range_only`). With the switch off such products are
  hidden from lists, detail and quotes even if a cached list still has them.
- Bounds unchanged: the per-buyer limits (2 open supplier invoices, 10
  invoices per hour), the 100 invoices per UTC day ledger-wide, the daily
  order limits, the 250 face cap and the 1,050 USDC invoice cap.

Rollback: set `GIFT_CUSTOM_AMOUNT_ENABLED` to `"false"` in
`ROUTER_CONFIG_JSON` and deploy. Unordered custom quotes are then refused at
order time; orders already created settle and claim as before.

## Estimated coin amount

A quote for a native coin (ETH, BNB, SOL, POL, XLM) may carry
`source_estimate: { amount, currency }`: what an order would ask for now, from a
dry run of the same pricing. Display only. It is left out when the dry run
fails or takes over 6 seconds (a cold start takes about 4); the order's `next_action.payment.amount` is the
amount to send.

## Native XLM (Beta)

Same money path, order ledger and review rules as ETH and SOL. Offered only when
all three hold: `GIFT_XLM_ENABLED` is `"true"`, `XLM@1500` is listed in
`NATIVE_SOURCES_BETA`, and the catalog detail or quote request carries
`?beta=xlm`. The quote freezes the source; `POST /v1/orders` takes no parameter
but rechecks the switch (409 `REQUOTE_REQUIRED`, `source_unavailable`). The
public Bitrefill create never accepts XLM.

- Limits: the lower of the gift caps and the XLM per-order cap (500 USD). The
  order is filed under the same app as OpenRouter XLM orders, so the upstream
  daily XLM limit is shared. A stated refusal closes the order without payment
  instructions only after its slot reads back empty; otherwise the outcome is
  unknown and the order is recovered read-only.
- Memo: payment instructions need a Stellar address, an amount with at most 7
  decimals, the order's own memo (MEMO_TEXT, at most 28 bytes) and the end of
  the price lock. Anything missing goes to review and shows nothing payable.
- Time: the XLM price lock is normally 60 minutes; a Bitrefill bill also lives
  60 minutes but starts earlier. `pay_by` is the earliest of the bill's expiry
  minus the 10 minute settlement margin, the order's expiry and the lock end.
- Paid after `pay_by`, short, or with changed instructions: the bill is never
  paid, the order goes to review and nothing is refunded automatically. If the
  upstream order still accepts the late XLM and pays out, the USDC stays in the
  funder wallet, recorded on the order, until an operator resolves it.

Rollback: remove `GIFT_XLM_ENABLED` and deploy. Orders already created settle
and claim as before.

## Transparent ZEC

Same order ledger and settlement as the other coins. Offered, without a query
flag, only when all three hold: `GIFT_ZEC_ENABLED` is `"true"` (or `"beta"` on a marked request), `ZEC@9133` is
listed in `NATIVE_SOURCES_BETA`, and `ZEC_RAIL` is `"custody"`. The public
Bitrefill create never accepts ZEC.

- Time: the ZEC price lock is 30 minutes and is the `pay_by` shown. The bill
  must outlive the lock, the confirmations and a margin (43.75 minutes), so a
  quote replaces an older open bill instead of sharing it.
- Seen, not confirmed: the order answers `payment_status: "awaiting_funds"`,
  `payment_detected: true` and `next_action.type: "wait"`. It never asks for a
  second payment while one is on its way, and waits 3 minutes after `pay_by`
  for a payment sent at the last moment. A payment first seen before the lock
  ends is accepted if it confirms at least 10 minutes before the bill expires.
- Amount: accepted from the order's own `minAcceptedAmount`, but never more
  than 2% below the shown amount. Below 5 USD the quote is `indicative` with
  reason `below_source_minimum`.
- Short, late or unmatched payments go to review; the bill is not paid and
  nothing is refunded automatically. No refund address is collected.

Rollback: remove `GIFT_ZEC_ENABLED` and deploy. Orders already created settle
and claim as before.

## Funder-only precheck

Before any eligibility call, slot or capacity reservation, supplier invoice
or Intents call (quote and order), with no network call:

- `GIFT_PURCHASE_API_ENABLED` and the live pilot config,
- `GIFT_NEW_ORDERS_PAUSED` is not `"true"`,
- `BITREFILL_FUNDER_SEND_ENABLED === "true"`,
- `resolveFunder(env, 'bitrefill', amount)` returns tier **T3B** (tiers off or
  phase 2a legacy backend = paused),
- the funder address is not on the EVM block list, not the retired funder,
  not zero.

Failure: quotes are `indicative` (`reason: purchase_paused`, no invoice),
`POST /v1/orders` returns `503 PURCHASE_PAUSED`.

These orders use the same Base USDC payout path as OpenRouter checkout.
Intents pays the invoice plus fee into the T3B wallet for the specific order.
T3B signs an EIP-3009 USDC authorization for the invoice amount. The CDP
x402 facilitator broadcasts it and pays Base gas. This path requires no
standing USDC or ETH balance in T3B. At settlement,
an insufficient funder balance raises an operator alert and defers supplier
payment. A manually paused checkout returns the indicative quote and 503
described above. The 100-order ceiling does not raise the separately configured
daily Bitrefill USDC settlement cap.

## Managed invoices

- The ledger writes `managed-invoice:<invoiceId> -> {order_id, owner}` in the
  same transaction that creates the order, before the Intents create.
- The public `POST /v1/services/rozo-agent-api/create-invoice` (provider
  bitrefill) asks the ledger first and refuses a managed invoice with
  `409 INVOICE_MANAGED` before the account claim, the capacity reservation
  and any Intents call. A ledger that cannot answer: `503 RETRY_LATER`.
  This lookup runs ONLY while `GIFT_PURCHASE_API_ENABLED` is `"true"`; with
  the flag off the public path is exactly the pre-purchase-API code (no
  ledger call).
- The ledger calls the funder create in process with a branded
  authorization object for exactly that invoice (not an HTTP parameter), so
  `BITREFILL_FUNDER_ALLOWED_INVOICES` stays the public allowlist only.
- "Managed" is a property of the Intents order itself: the ledger create
  adds `metadata.gift_managed = {v: 1, order_id}` as a SIBLING of the HMAC
  bound `metadata.bitrefill` block (that block and its binding are
  unchanged). Only the in-process ledger create can add it; the public
  create-invoice builds metadata server-side from fixed fields (tested with
  injection attempts). The ledger's own recovery reads require the marker to
  name its order (else review, no payment instructions).
- Settle reads the marker from the Intents order it fetches. Marker present:
  the ledger attestation for that ledger order is mandatory whatever
  `GIFT_PURCHASE_API_ENABLED` or `BITREFILL_FUNDER_ALLOWED_INVOICES` say
  (even `"*"`); ledger unreachable or not attesting = not paid
  (`deferred: managed_not_attested` with the ledger reason, or
  `ledger_unavailable`, alert sent). Marker absent: the allowlist only, zero
  ledger calls, whatever the flag. Call sites:
  - webhook settle, invoice NOT on the allowlist: reads the order (one extra
    Intents read compared with before, on this refusal path only); no marker
    = refused exactly as before; marker = attestation. Order unreadable =
    refused as before and flagged re-drivable.
  - webhook settle, invoice on the allowlist: no extra call; after the
    existing order verification, a marker found on the verified order
    requires the attestation.
  - sweep re-drive: re-drives an allowlisted payout as before, plus payouts
    whose order settle saw marked or could not read; the re-drive runs the
    full settle path above (no ledger or order call in the sweep itself).
  - sweep resolve / recheck / delivered report: never send a payment;
    unchanged.
- Cross-app duplicates: the existing funder create claims the invoice account
  and reads both `merchant_openrouter` and `wallet_bitrefillpay` before
  creating; any read error = no create. After the create, the response must
  say `model: "funder"` and the Intents READ must show the selected funder,
  Base USDC, invoice + fee and the frozen invoice binding; otherwise the order
  goes to review without payment instructions.
- The Intents create POST is sent at most once per order. A lost response is
  recovered by read-only lookups of the original orderId, never re-created.

## Endpoints

All JSON, all responses `Cache-Control: private, no-store`. Amounts are
decimal strings with a currency.

| Method and path | Credential |
| --- | --- |
| `GET /v1/catalog?q=&country=&category=&limit=&cursor=` | anonymous if public, else JWS or delegation (`catalog`). `query` is an alias of `q`. With the open catalog on the response adds `total` and `next_cursor` (null on the last page); `limit` 1 to 100, default 50 |
| `GET /v1/catalog/{product_id}` | same |
| `POST /v1/quotes` | JWS or delegation (`quote`) |
| `POST /v1/orders` (`Idempotency-Key` required) | JWS or delegation (`order:create`) |
| `GET /v1/orders`, `GET /v1/orders/{order_id}` | JWS or delegation (`order:read`); other buyers get 404 |
| `POST /v1/orders/{order_id}/claim/challenge`, `POST /v1/orders/{order_id}/claim` | `rozo-claim-passkey` JWS from the claim origin only (alias of the existing Passkey claim) |
| `POST /v1/buyer/delegations`, `GET /v1/buyer/delegations`, `DELETE /v1/buyer/delegations/{id}` | JWS from the verified web session only |

Catalog search (`query`, at most 64 letters, digits, space, `.`, `_`, `-`)
is answered from the approved list only, matched on brand and product id;
there is no upstream search call. Inventory comes from the live product
detail, cached 5 minutes, coalesced across concurrent requests and bounded
by a persisted daily upstream budget (500 reads per UTC day); past the
budget the last cached detail or `unknown` is shown, never an error.

Order status shows four separately evidenced stages: `payment_status`
(awaiting_funds, received, review_required, expired), `payout.status` (none,
started, completed, with `tx_hash`), `supplier_settlement.status` (none,
paying, paid, unknown) and `fulfillment_status` (pending, processing,
ready_to_claim, completed, review_required). When ready:
`next_action = {type: "open_owner_claim_page", url: "<GIFT_CLAIM_ORIGIN>/claim-pk/<order_id>"}`.
Card codes appear only in the claim reveal.

## Credentials

- `Authorization: Bearer <JWS>`: the existing per-request EdDSA buyer token
  (aud, env, method, path, body hash, idempotency key, at most 60 s, one-time
  jti). Accepted only on the paths above; legacy `/v1/gift-cards/*` still
  refuses any Authorization header.
- `Authorization: Bearer gb_live_<secret>`: a delegation for CLI and MCP
  agents. 32 random bytes; only SHA-256 is stored; bound to the creating
  buyer and wallet; scopes catalog, quote, order:create, order:read (never
  claim, wallet binding or delegation management); 30 days by default, at
  most 90; at most 5 active per buyer; last-used recorded; 60 requests per
  minute per credential. Revoked or expired = 401.
- Eligibility: JWS purchases use the existing `authorizedBinding` (wallet
  allowlist + live session authority). A delegation has no browser session,
  so the session-authority check is replaced by: the delegation was created
  under an authorized binding, it is unexpired and unrevoked, its wallet is
  the owner's pinned wallet and that wallet is on `GIFT_PILOT_WALLETS` at the
  time of each quote and order.

## Failure handling

- Underpaid, late (payin confirmed after `pay_by`), evidence mismatch, payin
  returned, or payout complete but the settle record failed or the invoice
  could not be paid: the order goes to manual review (`review_required`),
  procurement is frozen, received amounts stay recorded. No automatic reopen
  and no top-up. Operators use the existing `/v1/gift-cards/operator/resolve`.
- Supplier payment unknown: shown as `supplier_settlement: unknown`; only the
  existing sweep resolves it read-only; nothing pays twice.
- Slots: an open supplier invoice holds one pilot slot until it is ordered
  (the slot passes to the order) or can no longer be ordered (released). An
  order's slot is released only by an operator (legacy rule).

## Rollback

Close new purchases while still serving status, settlement and claim for
orders already paid:

1. Set `GIFT_NEW_ORDERS_PAUSED` to `"true"` (existing kill switch), or remove
   the product from `GIFT_PURCHASE_PRODUCTS`. Quotes become `indicative`,
   `POST /v1/orders` returns `503 PURCHASE_PAUSED`; status reads, the settle
   attestation, the alarm and the claim keep working.
2. Rollback MUST use the pause switch above. Do NOT set
   `GIFT_PURCHASE_API_ENABLED` to false while any managed order is open
   (not yet claimed, closed or resolved by an operator). The master flag off:
   - hides `/v1/orders*` and the claim aliases (the legacy Passkey route
     `/v1/gift-cards/claim-passkey/<id>/...` still serves the reveal);
   - removes the managed-invoice lookup of the public create-invoice (no
     ledger call): the cross-app duplicate guard on `bitrefill_<invoiceId>`
     (account claim + reads of both apps) is then the only protection
     against opening a second order for a managed invoice through the
     public path;
   - does NOT weaken settlement: already-created managed orders carry the
     marker on their Intents order, so settle still requires the ledger
     attestation for them (never the allowlist), and refuses when the ledger
     is unreachable;
   - does NOT stop the ledger alarm from advancing open orders (pilot mode).
   Keep the flag on until every open managed order is closed.
3. Do not turn the live pilot off while purchase orders are unfinished: the
   ledger alarm that advances them runs only in pilot mode.

Full code rollback: revert the commits; existing orders with `settlement`
would then be invisible to the legacy routes (they already refuse them) and
need operator handling.


### Individually admitted guest sessions

A trusted checkout backend signs the request with the existing buyer key, issuer
`rozo-gift-guest` and subject `gift_guest_<lowercase UUID>` derived from the
browser's host-only HttpOnly session. Guest tokens cannot carry wallet or
claim-capability fields. Compute the enrollment digest as SHA-256 of the UTF-8
subject. In invite-only mode the Router checks this digest for catalog reads, quotes and order
creation. The salted order owner includes the issuer, keeping guest and
wallet identities separate. Existing global order caps and per-card price
limits also cover guest orders. The guest cannot create delegations.

The guest can retrieve their orders after refreshing the page with the same
session. When an order returns `next_action.type = claim_with_guest_session`,
an explicit buyer action sends `POST /v1/orders/{order_id}/guest-claim` with
`{}`. Only the owning session receives the private delivery and a fresh
`ack_token`. The UI must keep this response private and uncached and exclude
it from chat, analytics and session recording. Once the buyer confirms saving
the card, send the token to `POST /v1/orders/{order_id}/guest-claim/ack`.
Only the latest token acknowledges delivery. A lost reveal response can be
retried through the same browser before the claim window ends. Removing entry
eligibility stops new orders while retaining access to existing purchases.
Losing the session requires a separate ownership recovery process.

## USDT and TRX on TRON, USDT on TON

The order is the ordinary one: the supplier bill is opened first and one Intents
order `bitrefill_<bill>` pays the funder wallet. The TRON/TON option then gives
that order one address and one exact amount (`src/gift-cards/alpha-coins.ts`).

- For USDT on TRON a `network_fee` is added on the paying side and shown on the
  quote and on the order: 1%, at least 0.30 USD. USDT on TON and TRX have none,
  and the field is absent. TRX carries 1% in the exchange rate, like every
  native coin. A USDT amount is rounded up to the next cent. The order shows the fee
  the payment rail charges. If that is more than the quote said, the order is
  closed before an address is shown.
- `pay_by` is at least 10 minutes before the bill expires; after it the address
  is no longer returned. A payment confirmed up to 5 minutes before the bill
  expires still buys the card. A later one goes to review (`LATE_PAYIN`).
- The payment rail credits a TRON or TON payment only up to about 1% short (2 USD
  at most), so the 2% of `GIFT_SHORTFALL_BPS` never applies in full. A larger
  shortfall goes to review (`UNDERPAID`) and alerts the operator.
- TRON lends one of a limited set of addresses per order and rests it for two
  days, paid or not. Gift orders hold at most 20 at once
  (`GIFT_TRON_HELD_MAX`); then the quote is `indicative` with reason
  `source_busy`, and the operator is alerted once when the last place is taken.
  One buyer holds at most 3 with unpaid orders (`GIFT_TRON_UNPAID_PER_BUYER`,
  expired ones included, for the same two days); then the reason is
  `source_unpaid_orders`. Paying an open order frees a place.
- If no address can be given, the order is closed with
  `PAYMENT_OPEN_REFUSED:<reason>`. Nothing was shown, so nothing was paid.

Rollback: set the coin's switch to anything else and deploy. Orders already
created still settle.

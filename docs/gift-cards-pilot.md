# Netflix gift card: founder-only live pilot (Router)

Status: built locally on branch `feat/netflix-pilot-live`, not deployed, OFF by
default. Simulation (`docs/gift-cards-simulation.md`) and readonly-catalog
modes are unchanged.

## Mode

- Ledger mode `pilot`, Durable Object instance `pilot-ledger-v1` (class
  `GiftCardLedger`, binding `GIFT_CARDS`, wrangler migration `v3`).
- Buyer JWT `env: "pilot"`, audience `gift-cards`. Same routes, headers, bodies
  and error codes as simulation, with the deltas listed below.
- Exactly one of simulation / readonly-catalog / pilot may be enabled; any
  other combination answers 404 (no fallback).

## Configuration (names only, never values in the repo)

Enablement fails closed (404 for every route, zero upstream calls) unless all
of these are present and valid (`src/gift-cards/pilot.ts` `pilotConfig`):

| Name | Kind | Rule |
| --- | --- | --- |
| `GIFT_PILOT_LIVE_ENABLED` | var | exactly `"true"` |
| `GIFT_PILOT_WALLETS` | var | must be present; comma list of bare 64-hex wallet hashes. An empty value is valid (zero eligible wallets); missing or any malformed entry disables the pilot |
| `GIFT_BUYER_PUBLIC_KEY`, `GIFT_CLAIM_PUBLIC_KEY` | var | Ed25519 raw, base64url |
| `GIFT_OWNER_SALT` | secret | >= 32 chars |
| `GIFT_CLAIM_ORIGIN` | var | exact https origin |
| `GIFT_CONTENT_KEY` | secret | 32 bytes, base64 (AES-GCM for delivered card) |
| `BITREFILL_API_KEY` | secret | Bitrefill Business API key |
| `BITREFILL_US_API_KEY` | secret | Second Bitrefill account, registered in the US. Keep it bound while any of its orders is open |
| `GIFT_SUPPLIER_US_PRODUCTS` | config JSON | Comma separated product ids bought from the second account (`openai-usa`). Empty = all products use the first account; existing orders keep their account |
| `GIFT_SUPPLIER_FALLBACK_ENABLED` | config JSON | Exactly `"true"`: all other products use the first account, and the second one when the first answers 401, 403, 429, 5xx or not at all. Off = first account only |
| `GIFT_PINNED_SWEEP_ENABLED` | config JSON | Exactly `"true"`: every pinned card on the purchase list is read about every 3 hours, so a refused card is reported even when nobody looks at it |
| `GIFT_BITREFILL_PRODUCTS_JSON` | var | verified product allowlist (same format as readonly mode) |
| `GIFT_PILOT_MAX_FACE_USD` | var | required, no code default |
| `GIFT_PILOT_MAX_ORDERS` | var | required, no code default, at most 20. A LIFETIME total across all pilot wallets: every created order holds a slot for ever, including fulfilled ones; a slot is freed only by a cancel before any payment was opened or by the signed operator resolve with `release_slot` |
| `GIFT_PILOT_FEE_BPS` | var | must be exactly `"0"` (direct pay cannot collect a service fee) |
| `GIFT_PILOT_PAYMENT_ORIGIN` | var | Router origin serving the payment link, `https://apiserver.mpprouter.dev` |
| `GIFT_PILOT_AUTHORITY_ORIGIN` | var | Landing origin answering `POST /api/chat-gift/authority` |
| `GIFT_PILOT_AUTHORITY_KEY` | secret | HMAC key shared with that Landing route, >= 32 chars |
| `GIFT_PILOT_SESSION_AUTHORITY` | optional service binding | transport for the same signed request instead of public fetch |
| `BITREFILL_ENABLED`, `ROZO_BITREFILL_API_KEY`, `ROZO_INTENTS_API_KEY`, `ATOMIC_STORE` | existing | direct-pay prerequisites already used by create-invoice |
| `GIFT_OPERATOR_PUBLIC_KEY` | optional var | operator resolve; absent = resolve answers 404 |
| `GIFT_NEW_ORDERS_PAUSED` | var | kill switch, see below |

## Money design: direct pay

The buyer pays a Rozo Intents exactOut order created by main's direct path
(`handleBitrefillDirectCreate` in `src/routes/bitrefill-invoice.ts`, appId
`wallet_bitrefillpay`, order id `bitrefill_<invoiceId>`,
`claimInvoiceAccount` + cross-entry claim). Its receiver is the Bitrefill
invoice address; Rozo Intents pays Bitrefill. No funder wallet; the funder
model and `bitrefill-settle.ts` are never reached, whatever
`BITREFILL_FUNDER_SEND_ENABLED` says.

Prices: the quote has `price_locked:false` and no `supplier_price`/`fee`/`total`
(no supplier price exists before the invoice). The order view carries
`supplier_price` (invoice amount), `fee` (intents payin amount minus invoice
amount) and `total` (intents payin amount).

## State machine

`opening` → (durable `invoiceAttempted`, one `POST /v2/invoices`) →
`invoice_created` → (one Intents create POST, then read-only lookups only) →
`awaiting_payment` → `payment_received` (payin status with matching order id,
appId, network, asset, `amount`, `amountReceived` and a parseable
`confirmedAt`) → `supplier_paid` (payout status with
destination tx hash, receiver and amount = invoice) → `ready` (delivery read,
encrypted) → `claimed`. Side states: `expired`, `cancelled`, `manual_review`,
`refund_review`, `closed`.

Intents status table (all cited from main): payin detected
`checkout-control-admin.ts:54-59`; paid out `bitrefill-settle.ts:95`,
`funder-address.ts:396-399`; pending `existing-order.ts:29`,
`create-invoice.ts:1295`; ended/returned `existing-order.ts:141-143`. Any
other status is unknown and never advances an order.

Payment entry: `expires_at` = min(invoice expiry −
`PILOT_SUPPLIER_PAYOUT_MARGIN_MS` (10 minutes), intents `expiresAt`). The quote
expiry (15 minutes) does NOT bound payment: pilot quotes carry no price, and the
quote TTL only protects the steps before the invoice (confirm, create and the
invoice attempt all re-check it). Once the Bitrefill invoice exists the price
is locked by the invoice, so the buyer gets the invoice-based window
(typically about 50 minutes). If the Intents row has no `expiresAt` (the key is
omitted when the column is NULL), only the invoice-based deadline applies; a
present but unparsable value is incomplete evidence. If less than
5 minutes of that window remain when the payment would be opened, the order is
cancelled locally before any outbound call (`PAYMENT_WINDOW_TOO_SHORT`, slot
released) and the buyer re-quotes. This is stricter than the direct handler's
own `INVOICE_EXPIRING` guard (5 minutes of invoice time,
`BITREFILL_MIN_REMAINING_MS` in `src/routes/bitrefill-invoice.ts`). After it, the order view and payment page show no entry and the
order may become `expired` locally (the slot is not released). Lateness is
decided only by the verified payin time `source.confirmedAt` against that
deadline: a payin confirmed after it goes to `manual_review` /
`LATE_OR_EXPIRED_PAYIN`; an on-time payin observed after the order was marked
`expired` resumes `payment_received` → `supplier_paid` → `ready`. Nothing is
re-invoiced or refunded automatically.

Polling: the 2-minute cron schedules the DO alarm (60 s, round-robin over at
most 20 orders that need work, expired orders watched for 24 h) and every
authenticated owner GET of an order polls it at most once per 10 s.

Payment link: `https://apiserver.mpprouter.dev/v1/gift-cards/pay/<pay_token>`
(random UUID, not the order id), `GET` only. JSON (with `Accept:
application/json`): `{state, payable, total?, token_symbol?, chain_id?,
network?, deposit_address?, memo?, expires_at?}` (payment fields only while
payable). HTML: English and Chinese, amount, network, address, memo and the
deadline in UTC with minutes remaining at render time. Every value is
HTML-entity escaped (`& < > " '`) without dropping characters; address and memo
are each one `<code>` element so copy/paste yields the exact bytes. The owner
order view also has `deposit` `{chain_id, token_symbol, address, memo?, amount}`
while payable.

Stellar deposit memo: `source.receiverMemo`, the field main reads for the
deposit memo (`src/x402payer/routes.ts:415`). Main imposes no format. Over 28
bytes is a contradiction (`PAYMENT_OPEN_EVIDENCE_MISMATCH`). A memo a human
cannot reliably retype (anything but printable ASCII with single inner spaces:
leading/trailing or double spaces, tabs, control or non-ASCII characters) is
never published; after the recovery window it is `manual_review` /
`PAYMENT_EVIDENCE_INCOMPLETE`. On the page, address and memo are `<pre>`
elements (whitespace preserved, `user-select: all`); the one style is allowed
by its CSP SHA-256. Amounts are compared with exact 7-decimal
BigInt arithmetic (Stellar amounts can have 7 decimals).

Reveal (claim browser only): `{code?, pin?, url?}`, only fields that exist.

Order history: `GET /v1/gift-cards/orders` → `{orders:[...]}`, newest first, max
20. Exact row fields (`?` = present only when it applies):
`order_id, state, case_reason?, brand, billing_country, face_currency,
face_amount, supplier_price?, fee?, total?, payment_currency, paid_amount?,
paid_currency?, expires_at?, created_at, updated_at`. `expires_at` is present
only while the order is `awaiting_payment` and still payable. No claim
capability, payment link, deposit or supplier ids. Readable after the wallet
is removed from the allowlist or the source session ended, with or without a
`wallet` claim in the JWT; only `wallet/bind-verified`, quote, pair
start/approve, confirm and create are blocked.

Owner: the BFF `sub` is the stable owner (derived by Landing from the wallet
hash). The Router pins each owner to one wallet hash at `wallet/bind-verified`.
Auth checks only the format of a present `wallet` claim (bare 64-hex); the
ledger refuses a claim that differs from the pinned hash. The allowlist is a
purchase-eligibility check inside the purchase operations, not an auth check.

Home status (`GET /wallet/status` and the `POST /wallet/bind-verified` reply,
pilot): `order_id?` (the owner's latest order, any state, unchanged),
`active_order_id?` (the latest order still needing the buyer: opening,
invoice_created, awaiting_payment, payment_received, supplier_paid, ready,
manual_review; absent once orders are claimed, closed, cancelled, expired or
refund_review, so the UI can offer "buy another"), `can_start_purchase`
(boolean) and `purchase_block_reason?` (`paused`, `not_eligible`,
`order_limit_reached`). Catalog: USD face values above the current
`GIFT_PILOT_MAX_FACE_USD` are not listed (`pilot_cap_limited: true`); a USD
region with nothing left is `sold_out`. Capacity: quote answers
`409 PILOT_ORDER_LIMIT_REACHED` early (non-reserving); create answers the same
code when the slot was taken in the meantime, and then nothing was created.

## Kill switch and rollback

- `GIFT_NEW_ORDERS_PAUSED="true"`: quote, pair start/approve, confirm and
  create are refused; an order whose invoice was just created opens no payment
  entry (`cancelled` / `ENTRY_PAUSED_BEFORE_PAYMENT`). Paid orders keep
  fulfilling.
- `GIFT_PILOT_WALLETS=""` (present but empty): nobody is eligible for a new
  purchase (bind, quote, pair, confirm, create and the first Intents create all
  refuse), while existing orders keep being read, fulfilled by the alarm,
  revealed and resolved by the operator. Use it, or the pause switch, to stop
  new purchases for everyone without stopping paid orders.
- Rollback: `GIFT_PILOT_LIVE_ENABLED="false"` (every route 404, alarm idle).
  Removing `GIFT_PILOT_WALLETS` entirely has the same effect (fail closed).


### case_reason and error codes added in this pilot

Error code (HTTP 409): `PILOT_ORDER_LIMIT_REACHED`. case_reason:
`PAYOUT_HELD_IN_INTENTS_REVIEW` (Intents `payment_payout_review` hold outlasted
the payout window), `PAYMENT_WINDOW_TOO_SHORT`, `PRE_PAYMENT_ELIGIBILITY_REVOKED`,
`SUPPLIER_WINDOW_UNCERTAIN`, `PAYMENT_OPEN_REFUSED`, `PAYMENT_WINDOW_CLOSED`,
`PAYMENT_OPEN_OUTCOME_UNKNOWN`, `PAYMENT_OPEN_EVIDENCE_MISMATCH`,
`PAYMENT_EVIDENCE_INCOMPLETE`, `PAYIN_EVIDENCE_MISMATCH`,
`PAYIN_EVIDENCE_INCOMPLETE`, `PAYIN_RETURNED_UPSTREAM`, `LATE_OR_EXPIRED_PAYIN`,
`PAYOUT_EVIDENCE_MISMATCH`, `PAYOUT_EVIDENCE_INCOMPLETE`, `PAYOUT_FAILED`,
`PAYOUT_TIMEOUT`, `PAYOUT_STATUS_UNKNOWN`, `DELIVERY_TIMEOUT`,
`DELIVERY_STATUS_TIMEOUT`, `INVOICE_OUTCOME_UNKNOWN`, `INVOICE_DATA_MISMATCH`,
`PILOT_LIMIT_EXCEEDED`, `ENTRY_PAUSED_BEFORE_PAYMENT`,
`QUOTE_EXPIRED_BEFORE_INVOICE`, `SUPPLIER_WINDOW_CLOSED` (simulation), plus the
operator reasons listed above.


## Operations

The operator runbook, review history, residual risks and the list of
upstream assumptions still to be verified are kept in the private operations
repository, not here.

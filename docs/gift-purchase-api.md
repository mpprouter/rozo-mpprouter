# Gift purchase API (v1, dark)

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
2. Intents pays out Base USDC, invoice amount + `BITREFILL_FEE_BPS` (100 bps,
   the existing Bitrefill funder fee), to the funder wallet
   `resolveFunder(env, 'bitrefill', ...)` selects (tier T3B).
3. The existing settle handler (`src/routes/bitrefill-settle.ts`) pays the
   Bitrefill invoice once through pay-invoice (exec gate, daily cap,
   `paying` persisted before the call, deterministic nonce, read-only
   resolution of unknown outcomes).
4. The ledger reads the Bitrefill delivery, stores it encrypted, and the
   original buyer reveals it on the Passkey claim page.

Orders without the `settlement` field are legacy pilot orders. They keep the
direct `wallet_bitrefillpay` path and the `/v1/gift-cards/*` routes, unchanged.
`GIFT_PILOT_FEE_BPS` keeps its legacy meaning (must stay "0").

## Configuration

All new flags are keys inside `ROUTER_CONFIG_JSON` (no new `[vars]` entry;
the Worker is near its binding limit). All default OFF. None is set in
`wrangler.toml` by this change.

| Key | Meaning |
| --- | --- |
| `GIFT_PURCHASE_API_ENABLED` | Exactly `"true"`: the `/v1` catalog, quote, order, delegation and claim-alias paths exist. Anything else: those paths answer the Worker's ordinary text 404, as before. Also needs the live pilot config (`pilotConfig`). |
| `GIFT_PURCHASE_PRODUCTS` | Comma-separated product ids that are `buyable` through this API, e.g. `netflix-usa,steam-usa`. A product must ALSO be an approved catalog product in `GIFT_BITREFILL_PRODUCTS_JSON`; approved but not listed here = `browse_only`. |
| `GIFT_CATALOG_PUBLIC` | Exactly `"true"`: `GET /v1/catalog*` is anonymous and returns only the public fields. Otherwise it needs a buyer credential (401). |

Existing names that also apply: `GIFT_BITREFILL_PRODUCTS_JSON` (now accepts
`brand: "STEAM"` with US/USD; Steam is NOT in the production list),
`GIFT_PILOT_WALLETS` (purchase eligibility), `GIFT_PILOT_MAX_FACE_USD` and
`GIFT_PILOT_MAX_ORDERS` (caps, shared with the pilot), `GIFT_NEW_ORDERS_PAUSED`,
`BITREFILL_FUNDER_SEND_ENABLED`, `FUNDER_TIERS_ENABLED` / `FUNDER_T3B_ADDRESS`
/ `FUNDER_T3_BACKEND`, the Passkey claim names.

`purchase_status` is `buyable` only when the product is listed in
`GIFT_PURCHASE_PRODUCTS`, the API is enabled, new orders are not paused and
the funder precheck passes.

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
| `GET /v1/catalog?query=&country=&category=` | anonymous if public, else JWS or delegation (`catalog`) |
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

## Cryptorefills channel

The shared buyer API accepts an explicit Cryptorefills selection. Use
`GET /v1/catalog?provider=cryptorefills&country=US&query=Netflix` or the
same provider and country parameters on a catalog detail request. The
authorized purchase SKU list is separate from the read-only advisor catalog.

For a quote send `provider: "cryptorefills"`, the catalog product UUID,
`brand`, `country`, `face_amount`, the Base USDC source, and
`delivery: {channel: "email", email: "<buyer-confirmed recipient>"}`.
Show the provider, product, face, total in Base USDC, wallet gas disclosure,
recipient and quote expiry to the buyer. The private response includes the
SHA-256 receipt of the quote ID, a NUL byte, and the exact email address.
The provider emails delivery information to this recipient. Confirm via
the existing orders endpoint with the quote ID, wallet payment method and
email delivery channel. The supplier validates the recipient and price again
before the single create. The buyer pays the supplier directly.

The customer must see Cryptorefills branding and the Powered by Cryptorefills
disclosure on the confirmation screen. To admit new orders the operator must
enable the purchase API, buyer/Passkey pilot and
`GIFT_CRYPTOR_NEW_ORDERS`, choose `GIFT_CRYPTOR_CHANNEL` (public or
partner), and set `GIFT_CRYPTOR_PRODUCTS` to admitted product UUIDs.
Partner mode additionally requires the contracted partner ID and auth token.
Use the supplier switch to pause new orders, retaining the shared buyer and
claim configuration so existing orders can still be recovered. No production
configuration is included here.

The public adapter posts to /v5/orders. The partner adapter posts to
/v6/partner/orders. Status is read from the original order using its
server-side encrypted order token; the shared owner-only Passkey path reveals
the encrypted card. An unknown create without an upstream ID stays in manual
review because the supplier documents no idempotent create or query by local
ID. Resolve against the supplier before making a replacement purchase.

Both providers share the existing lifetime pilot order budget (`GIFT_PILOT_MAX_ORDERS`).
A confirmed reservation consumes a slot, including an expired or completed
order. An authorized operator can explicitly release a reviewed slot using the
existing signed resolution flow. Buyer retries recover the original reservation.

For public v5 direct-wallet orders, the supplier gives buyers 30 minutes from
order creation. The Router uses the supplier's creation timestamp and honors
an earlier explicit expiry. It stops displaying payment instructions five
minutes before the cutoff. Partner orders require an explicit deadline.
After a partial payment the buyer receives a support action on the original
order. See the [Cryptorefills developer reference](https://www.cryptorefills.com/en/api-docs/developers).

Quote admission is rate limited before supplier validation. The order alarm
deletes expired unused quotes, including their encrypted recipients. On delivery
or confirmed expiry the Router drops the encrypted recipient and supplier
order token. Orders in review retain encrypted reconciliation data. The
recipient digest belongs only in the private quote response.

The tested purchase category is an admitted Netflix gift card. eSIMs and
mobile top-ups remain reference-only pending validation of installation payloads
and operator-specific fulfillment receipts. Network, fees, source and
denomination must match the selected offer. Tests use mock supplier
validation/create/status responses, including delayed delivery, changed
network and price, an ambiguous create and a blocked receiver. Live buyer
receipt, partner commission, payment and code delivery still require separate
acceptance.

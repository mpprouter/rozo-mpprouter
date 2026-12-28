# Public settlement ledger — `GET /v1/ledger`

The router's paid activity is a public record. This endpoint is that record:
one row per settled call, unauthenticated and read-only, so anyone — an SCF
reviewer, a provider, an agent developer — can count the traffic and follow
any row to the Stellar transaction that settled it.

It is deliberately raw. There is no `/v1/usage`, no `/v1/stats`, no
aggregation: a paginated list can be re-aggregated by anyone downstream and
cannot go stale against a moving definition of "a useful metric".

Base URL: `https://apiserver.mpprouter.dev`

## Request

```
GET /v1/ledger?limit=<1-100>&cursor=<opaque>
GET /v1/ledger?tx=<64-hex Stellar transaction hash>
```

| Parameter | Meaning |
| --- | --- |
| `limit` | Rows per page. Integer, 1–100. Default 25; values above 100 are clamped to 100. A non-integer or `< 1` value is a `400`. |
| `cursor` | Opaque cursor taken verbatim from the previous response's `next_cursor`. Omit for the first page. |
| `tx` | Return the single entry settled by this transaction hash instead of a page. Must be 64 hex characters, otherwise `400`. Unknown hash is `404`. |

**Ordering is oldest-first** (`"order": "ts_asc"`). Order ids embed a
millisecond timestamp, and the underlying key-value store pages in
lexicographic key order, so chronological paging comes for free and never
skips or repeats a row while new ones are being appended at the end.

**Rate limit: 1 request per second, per client IP.** Over that, the endpoint
returns `429` with `Retry-After: 1`, and no storage is read at all. The
endpoint is public and unauthenticated, so this is the only wall against a
scraper; it is generous for a human or a reviewer's script.

The limit is enforced through a Durable Object compare-and-swap, not a
read-then-write on the key-value store: the latter has no conditional write
and is eventually consistent, so a parallel burst would all read the same
value and all proceed — the limit would exist only against sequential callers.
If the limiter itself is unavailable the endpoint fails **closed** with a
`503`; failing open would hand back the same bypass to anyone who can induce
an error.

## Response

```json
{
  "ok": true,
  "count": 2,
  "order": "ts_asc",
  "entries": [
    {
      "order_id": "ord_mf3k29b_7x2q9a1c",
      "ts": "2026-08-14T13:09:41.220Z",
      "service": "firecrawl_scrape",
      "protocol": "x402",
      "payer": "GBUYER…(56-character Stellar address)",
      "amount_usd": "0.002",
      "settlement_tx": "9f2c…64 hex…a1",
      "status": "delivered",
      "upstream_status": 200,
      "internal": null
    }
  ],
  "next_cursor": "mercury_order:ord_mf3k5xz_0b11ee42"
}
```

With `?tx=`, the payload is `{ "ok": true, "entry": { … same row … } }`.

| Field | Meaning |
| --- | --- |
| `order_id` | Stable id of this settlement record. |
| `ts` | When the call settled (ISO 8601, UTC). |
| `service` | Service slug — the same `id` used in `GET /v1/services/catalog`. |
| `protocol` | How the buyer paid: `x402` (stellar.x402), `mpp_charge` (MPP charge, one Stellar payment per call) or `mpp_session` (MPP session, paid through a Stellar payment channel). `unknown` on rows written before 2026-12-07, which never recorded it; those rows are not backfilled or guessed. |
| `payer` | Stellar `G…` address that paid. `null` when the payment dialect did not expose it (see limitations), and always `null` on a row whose `attribution` is `internal` (see "Our own traffic"). |
| `amount_usd` | Amount quoted for and charged for this call, in USD, as a decimal string. Router quotes are fixed at 402 time, so quoted and charged are the same number; if that ever diverges this field splits rather than silently changing meaning. |
| `settlement_tx` | Stellar transaction hash of the settlement. `null` when settlement produced no hash, and always `null` on a row whose `attribution` is `internal`. |
| `status` | `delivered` (upstream returned 2xx), `failed` (it did not), `refund_pending` (the payment settled, the call was not delivered, and a refund is queued), `refunded` (that refund confirmed on chain), or `refund_unknown` (settled and undelivered, with no refund queued — needs manual review). |
| `upstream_status` | HTTP status the upstream service returned. |
| `internal` | Whether this row is our own probe/test traffic. See below. |
| `attribution` | `internal` (ours), `external`, `unresolved` (adjacent to us, neither claimed as ours nor counted as external) or `unknown` (no payer recorded, or no list configured). `internal` is `true` / `false` / `null` for the same four cases (`null` for the last two). |

`next_cursor` is `null` on the last page.

A list response also carries `by_protocol`, the row count per `protocol` on
that page only (for example `{ "x402": 20, "mpp_charge": 3, "unknown": 2 }`).
Window-wide totals by protocol are in `GET /v1/stats` under `by_protocol`,
with legacy rows grouped as `unknown`.

## What is deliberately not exposed

- **The upstream request path and query string.** It carries caller-supplied
  content — search terms, prompts, addresses being looked up. That is user
  data, not settlement data, and it stays internal.
- **Response bodies.** They were never stored in the first place.
- **Anything about router-held upstream credentials, merchant payout
  addresses, or revenue split.**

`payer` *is* exposed on purpose for every payer that is not ours: it is a
public Stellar address that already appears in a public Stellar transaction,
and counting distinct payers is the whole point of a transparency ledger.

**Known tradeoff, accepted deliberately.** The Stellar transaction proves that
an address paid the router; it does not say *which service* the address
called. Publishing `payer` next to `service` therefore creates a linkage that
the chain alone does not — a behavioural profile of one address across
services. It is published anyway because a ledger that cannot be tied back to
verifiable on-chain payers cannot be audited, which is the entire purpose of
the endpoint. Callers who need unlinkability should pay from a fresh address
per service; the router never requires a reused one.

## Our own traffic

`internal` and `attribution` distinguish our own probe/test traffic from real
external users, the distinction a reviewer needs in order to discount it.

An operator classifies by setting `LEDGER_INTERNAL_PAYERS` (ours) and
`LEDGER_UNRESOLVED_PAYERS` (adjacent, unproven either way). With neither set,
every row reports `internal: null` and `attribution: "unknown"`. Rows with no
recorded payer stay `unknown` regardless: there is nothing to match on.

**A row classed `internal` shows no address and no transaction hash** (since
2026-12-23). This applies to rows the operator's list classifies, not to
every payment we may ever have made: a wallet that is not on the list, or a
deployment with no list at all, is shown like any other payer. An internal
row is still returned, with its time, service, amount, protocol and outcome,
and it is still labelled `internal`, so the count of our own calls and their
volume can be read off the ledger and subtracted. Its `settlement_error_reason`
is shown only when it is a plain reason code. What is
withheld is which wallet paid and the transaction that names it, because
published operator wallets attract look-alike address-poisoning transfers. `?tx=` on such a
transaction returns the same row, without echoing the hash.

`LEDGER_INTERNAL_PAYERS` is a comma-separated list in which each entry is the
sha256 hex digest of one address (the address text as UTF-8, lowercase hex).
A clear address is accepted as well and hashed when read. Prefer digests. External and unresolved
rows are unaffected: they carry `payer` and `settlement_tx` exactly as before.

What this costs: a reader can no longer verify from this endpoint alone which
wallets we excluded as our own; they can verify how many rows and how much
volume were excluded, and every external row remains checkable on chain.

## Coverage and limitations

- Every settled call through the paid proxy is recorded, on both the MPP
  (`WWW-Authenticate: Payment`) and x402 (`Payment-Required`) legs.
- **Calls that settled and were not delivered are recorded too** (since
  2026-08-18). When the payment settles and the upstream leg then fails, the
  row is written with the merchant's status and `refund_pending`, and moves to
  `refunded` once the on-chain return confirms. Before that date those rows
  were missing entirely, so a route that took payment and refunded every call
  was invisible here. A payment that never settled — the router pays the
  merchant before settling on the x402 leg, and a channel voucher that is
  rolled back is never consumed — is not a settlement and is not recorded.
- Asynchronous (HTTP 202 + poll) jobs are not yet recorded; their settlement
  happens on a separate delivery path. Tracked as a follow-up.
- **`payer` is `null` on the x402 leg.** That dialect carries the payer inside
  a signed XDR envelope that the router does not decode at settlement time.
  Those rows still carry `settlement_tx`, so the payer is recoverable from the
  Stellar transaction itself.
- Records are written after the response is sent, and are best-effort: a
  dropped write loses a row without failing the paid call it describes. The
  Stellar transaction remains the source of truth.
- Records expire 400 days after they are written.
- Rows written before the transaction index existed are not reachable by
  `?tx=` and must be found by paging.
- A row with no recorded payer cannot be classified, so it is `unknown` and
  keeps its `settlement_tx` even when the payment was one of ours.
- Playground (prepaid demo credit) traffic has its own ledger and is not part
  of this endpoint.

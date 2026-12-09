# MPP Router (powered by [ROZO](https://rozo.ai))

## Recover an unused Stellar channel balance

The channel funder can recover the remaining balance without contacting MPP
Router. This is the escape hatch for non-delivery or Router downtime.

```bash
# Optional: inspect the current contract balance.
npm run refund-channel -- status --channel <C...>

# Start the on-chain waiting period. <identity> is a local Stellar CLI key name.
npm run refund-channel -- start --channel <C...> --source <identity>

# After the waiting period, return the entire remaining balance to the funder.
npm run refund-channel -- claim --channel <C...> --source <identity>
```

Use `--network testnet` for a testnet channel; the default is `mainnet`.
Add `--dry-run` to print the Stellar CLI command without submitting it.

The private key stays in the user's Stellar CLI key store. The script never
sends it to the Router. `refund()` fails safely if the waiting period has not
elapsed. This flow refunds the channel remainder only; it does not reverse an
amount the Router already settled from a valid signed commitment.

### Refund waiting period: 100 ledgers, and how the Router meets it

The unilateral close is `close_start`, then a wait of `refund_waiting_period`
ledgers, then `refund`. That window is the Router's only chance to submit the
latest signed voucher on chain; a voucher not submitted before the window
elapses is lost with the refund. Integrators who write their own channel
contract or spec ask how long the window has to be. The answer for this Router:

- **Production value: 100 ledgers** (about 8 to 10 minutes on pubnet). It is
  enforced, not advisory: `register` rejects any channel whose on-chain
  `refund_waiting_period` is not exactly 100
  (`src/playground/channel-onchain.ts`), the same way it rejects a foreign
  WASM hash. `GET /v1/playground/config` advertises it as
  `refund_waiting_period`.
- **Settlement runs from a 2-minute cron** (`wrangler.toml`,
  `src/playground/channel-settle.ts`). On the first tick that observes
  `close_start` the channel is durably fenced and the latest voucher is
  submitted through the channel's `close`. A failed submission (lock
  contention, RPC error) is retried on every following tick until it lands,
  so the window holds 4 to 5 attempts.
- **No new spend on a closing channel.** The call path checks the channel's
  current close state before paying upstream and refuses once `close_start`
  has been called (`src/playground/channel-close-guard.ts`). Exposure is
  bounded to vouchers already served before the close began.
- **Design floor: 60 ledgers** (`CLOSE_SAFETY_MARGIN_LEDGERS`, two cron ticks
  plus settle latency). 100 is the value the Router requires; a spec that
  needs one number should use 100.

MPP Router is a Cloudflare Worker that exposes a stable public API for paid services over a Stellar-based payment flow.

## Automatic non-delivery refunds

For `stellar.charge`, the Router records the confirmed inbound payment before
calling the merchant. A timeout, upstream 5xx, explicit non-fulfillment (403),
or empty successful response creates one idempotent full-refund job. Async jobs
are checked by the Worker cron as well as during buyer polling. Failed channel
calls roll back the just-accepted cumulative voucher when it is still the
latest voucher, so undelivered usage is not consumed.

Failed charge responses include `Refund-Id`, `Refund-Status`, and
`Refund-Status-Url`. The public URL is an unguessable capability. It returns a
pending status until Stellar RPC confirms the exact signed USDC transfer back
to the original payer; only then does it return the HMAC-signed refund receipt
with both payment and refund transaction hashes.

The Router pool secret must not be placed in the Worker. Run the pull-only
executor from an isolated operator account whose Stellar CLI keystore contains
the Router pool identity:

```bash
REFUND_EXECUTOR_TOKEN="$(<"$HOME/.config/mpprouter/refund-executor-token")" npm run refund-executor -- \
  --router https://apiserver.mpprouter.dev \
  --source <router-pool-identity> --network mainnet --watch
```

The executor validates the job, builds a single SAC `transfer`, stores its
signed XDR and deterministic hash before broadcast, and reconciles ambiguous
broadcast outcomes by resubmitting only that exact envelope. Set the optional
`REFUND_MAX_ATOMIC` operator policy to cap an executor instance; the product
does not hard-code the sub-$1 limit used by rollout tests.

Production runs the signer as a separate cron-only Cloudflare Worker:

```bash
npm run deploy:refund-signer
```

`mpprouter-refund-signer` has no public route and only runs from its cron. It
holds the Router signing key separately from the request-serving Worker. Jobs
strictly below $100 are automatic; jobs above $10 additionally send an
operator alert, while jobs at or above $100 remain pending and alert once.

Public base URL:

```text
https://apiserver.mpprouter.dev
```

Public endpoints:

- `GET /health`
- `GET /services`
- `GET /v1/services/catalog`
- `POST /v1/services/{service}/{operation}`
- `GET /v1/ledger` — public settlement ledger (no token counts)

Buyer endpoints for the [x402 dashboard](https://github.com/mpprouter/x402-dashboard),
authenticated with the dashboard's wallet-signed session JWT (`Authorization: Bearer`,
shared secret `PORTAL_SESSION_SECRET`):

- `GET /v1/me/ledger?limit=&cursor=` — this wallet's LLM calls, newest first, with
  `model`, `provider`, `input_tokens`, `output_tokens`, `cached_tokens`, `settlement_ref`
- `GET /v1/me/usage?window=24h|7d|30d` — spend and token aggregates for the same wallet
- `GET /v1/me/sessions` — this wallet's own Stellar payment channels: deposit, spent, remaining, status

Clients integrate only with Router URLs. Upstream provider domains and routing details are internal.

Quick start:

```bash
curl https://apiserver.mpprouter.dev/health
curl https://apiserver.mpprouter.dev/v1/services/catalog
```

For integration details, see [docs/integration.md](docs/integration.md).

## Recommended first paid call

```bash
curl -s -X POST https://apiserver.mpprouter.dev/v1/services/openai/chat \
  -H 'Content-Type: application/json' \
  -d '{"model":"gpt-4o-mini","max_tokens":16,"messages":[{"role":"user","content":"Say hi in three words."}]}'
```

Without a payment this returns 402 with the quote (0.001 USDC on 2026-09-15). With
a valid `Payment-Signature` it returns the plain OpenAI chat-completion body,
`finish_reason: "stop"`. Use this as the integration smoke test before anything
else. Three things that look like router failures but are not: reasoning models
(`gpt-5*`, `gpt-oss-*`) return empty `content` with `finish_reason: "length"`
when the token budget is 64 or less; the `groq` and `deepseek` routes wrap the
provider body in `{"success":true,"data":{...}}`; and the `openai` / `anthropic`
routes inherit the provider's region policy (unsupported region: 502 with the
provider's 403 in `detail`, payment auto-refunded). Details in `/llms.txt`.

## Agent framework guides

- [Vercel AI SDK](docs/guides/vercel-ai-sdk.md) — two tools, a Stellar wallet
  and a hard spending ceiling. Runnable example in
  [`examples/vercel-ai-sdk/`](examples/vercel-ai-sdk/).
- [OpenClaw / Claude Code skill](https://github.com/mpprouter/stellar-agent-wallet-skill)
  — the same protocol packaged as a skill.

## How to change the order cap

Every payment source has one customer-side cap, `orderCapUsdFor(chainId,
tokenSymbol)` in `src/routes/native-sources.ts`:
- native coins: `ORDER_CAP_USD` on callerPays (fee included; POL keeps its own
  3,500 ceiling, so min(3500, cap); on-chain BTC and shielded ZEC have their
  own lower bands). The `NATIVE_MAX_USD` env var still overrides this default.
- transparent ZEC: its own constant `ZEC_MAX_USD` (4,999.99 since 2026-12-07,
  a cent below intents `NATIVE_MAX_ORDER_USD_ZEC`); `NATIVE_MAX_USD` does not
  change it.
- every non-native source (stablecoins on every chain, Stellar, Celo, Arc,
  Lightning): `SOURCE_ORDER_CAP_USD["TOKEN@chainId"]`, else `ORDER_CAP_USD`,
  on the invoice amount. `SOURCE_ORDER_CAP_USD` lists the stablecoins whose
  payins return to the Base hub automatically at `STABLE_ORDER_CAP_USD`
  (10,700 since 2026-12-08): Base USDC; Ethereum, Arbitrum, Polygon, BSC and
  Solana USDC and USDT. Stellar USDC, Celo, Arc, Lightning and TRON / TON
  stay at `ORDER_CAP_USD`. Over the cap, create-invoice answers 400
  `FUNDER_TIER_REFUSED` / `over_order_cap`, the answer the checkout shows as
  the over-the-limit message.

quote-invoice returns the native caps per coin as `nativeMaxUsd`; there is no
quote field for the stablecoin caps yet (the checkout reads its own
`caps.js`).

The funder ceiling sits above these and follows the order's pay-in source
(`funderOrderCapAtomic(kind, source)`), at create from the requested source
and again at settle from the intents order's own `source`: order-backed
Coinbase invoices paid from an auto-return stablecoin
(`isAutoReturnStableSource`) get `STABLE_ORDER_CAP_USD` (10,700); ZEC
`FUNDER_COINBASE_ORDER_CAP_USD` (5,000); at settle every other source, or a
missing one, `ORDER_CAP_USD` (at create those keep the 5,000 ceiling and
answer their own lower cap); every other funder kind `ORDER_CAP_USD`. The signer mirrors this with
`STABLE_ORDER_CAP_USD` / `COINBASE_ORDER_CAP_USD`. Raising a source's cap above
the funder ceiling also needs `FUNDER_COINBASE_ORDER_CAP_USD`, the signer's
`ORDER_CAP_USD` (rozo-signer secret and KMS tier signer Lambda) and the
intents `merchant_destination_tiers` T3A band.

All layers move together, backend first (a page must never promise more
than the backend takes):
1. rozo-intents-api `app_config`: `NATIVE_MAX_ORDER_USD_merchant_openrouter`
   (native) and `NATIVE_MAX_ORDER_USD_ZEC` (ZEC, refused at >= value).
2. Here: `ORDER_CAP_USD` / `ZEC_MAX_USD` / `SOURCE_ORDER_CAP_USD` (and
   `FUNDER_COINBASE_ORDER_CAP_USD` when a cap goes above it), tests,
   `CLOUDFLARE_ACCOUNT_ID=2d3f34ca0a1426b30a7d07cf79bdac90 npx wrangler deploy`.
3. rozo-checkout-mcp `src/coins.ts` `ORDER_CAP_USD` (fallback; it reads
   quote-invoice `nativeMaxUsd` live).
4. rozo-rescue-landing `site/assets/js/caps.js` `ORDER_CAP_USD`, `npm run build`.
5. ainative ops-patrol W42 `CAP_DECIDED`.

## XMR Beta (pay an OpenRouter invoice with Monero)

`src/routes/xmr-beta.ts`, base `/v1/services/rozo-agent-api/xmr-beta`:
`POST /quote` (read-only), `POST /order` (at most one swap per payment link),
`GET /status?orderId=`. The user's XMR goes to a third-party swap provider
(Wagyu or ChangeNOW, auto-routed by the best eligible estimate), which sends
native USDC on Base or Arbitrum to the receive address of the ordinary Rozo
order for that link (created or reused through create-invoice, labelled
`metadata.client = "xmr-beta"` for analytics). Settlement is the existing
pipeline.

Link-first quote: `POST /quote` with `{ "paymentLink": "<Coinbase link or
session url>" }` (the older `url` key works too) reads the link (read-only)
and quotes its amount, which is authoritative; the answer adds `creditsUsd`.
`{ "amountUsd": "50.00" }` still works. A link quote spends its quote round of
the shared-egress budget before the link lookup, and reports, read-only, an
active swap (409 `XMR_SWAP_ACTIVE`, no order detail: resume through `/order`,
which returns the active order as `reused: true`) or one being created or a
checkout mid-update (409 `ORDER_IN_PROGRESS`). `/order` accepts
`paymentLink` as well.

Refund address is optional on `/order`. Omitted (absent, null or blank): only
providers proven to accept a create without one are quoted and used
(`PROVIDERS_ALLOWING_NO_REFUND_ADDRESS` = Wagyu; ChangeNOW's docs do not
establish it), so a ChangeNOW quote comes back as `QUOTE_CHANGED` on Wagyu, or
`NO_ROUTE` when Wagyu is unavailable. No Rozo address is ever substituted.
Given: validated as before.

The pay (`/order`, created and reused) and `/status` payloads carry
`refundAddressProvided` and, on every order once the provider order exists,
`providerSwapId`: the provider's public order id (Wagyu orderId or ChangeNOW
id; founder 2026-12-09), never the Wagyu session credential. The page shows
it so the user can contact the provider with it (for example about a refund
when no refund address was given).

Mode switch `XMR_BETA_MODE` in `ROUTER_CONFIG_JSON` (missing or unknown =
`off`):

| Mode | quote / order | status | lease and lock in create-invoice, TRON / TON | receipt guard |
| --- | --- | --- | --- | --- |
| `off` (shipped) | 503 `XMR_BETA_DISABLED` | 503 `XMR_BETA_DISABLED` | not run: no store access, pre-XMR behaviour | not run |
| `draining` | 503 `XMR_BETA_DISABLED` | answers | active, fail closed | active, unreadable = deferred |
| `on` | active | answers | active, fail closed | active, unreadable = deferred |

Operating rule:
1. First deploy ships `off`.
2. Launch = `on` (after the deploy steps in the PR are done).
3. Rollback = `draining`, never `off`. Go from `draining` to `off` only after
   no attempt has been `active` for at least (Rozo order expiry + 65 min) and
   `status` (still answering in `draining`) shows no in-flight swap. In `off`
   all three XMR routes, `status` included, answer 503 `XMR_BETA_DISABLED`
   without any store, provider or intents access, so check status before
   leaving `draining`.
4. `on` to `off` directly is forbidden while any swap is in flight: in `off`
   the per-link lock is not checked, so checkout could rotate an order a
   provider is still paying into, and the receipt guard is skipped, so an
   underpaid XMR order would be settled in full under the normal tolerance.
   Nothing enforces this in code (that would put a store read back on the hot
   path); it is an ops rule.

- Cost on the existing checkout path: `off` adds no Durable Object round
  trip and no deadline to create-invoice or TRON / TON; `on` / `draining` add
  2 (a link with no XMR history: the lease is committed against a guessed
  empty state, the release deletes it) or 3 (a link with history: one
  conflict retry), plus 1 read per order write (the fence check).
- Limits are code constants in `src/routes/xmr-beta-pricing.ts`: $30 credits
  minimum (shown), $1,200 gross maximum (credits plus the 3% provider fee,
  never shown). `XMR_BETA_MIN_CREDITS_USD` / `XMR_BETA_MAX_GROSS_USD` may only
  make them stricter. The 10,700 / 3,500 caps above still apply underneath.
- Daily cap during the Beta (founder 2026-12-09: "max 3k per day for xmr ...
  during beta"): the summed gross of XMR orders created per UTC day may not
  exceed `XMR_DAILY_CAP_USD` = 3,000 (code constant; `XMR_BETA_DAILY_CAP_USD`
  may only lower it). `/order` reserves the order's exact gross cents in the
  same atomic step as the egress budgets, before the Rozo order and the
  provider create; `/quote` does a cheap read. Over the cap: 503
  `DAILY_LIMIT_REACHED` ("XMR Beta has reached today's limit, please try again
  tomorrow (UTC)"); no response states the cap or the room left. An attempt
  that ends without showing a deposit address releases its reservation;
  `create_unknown` and any order that showed an address keep it. A store
  error fails closed. Ops alert once per day at 80% and at the first refused
  order.
- Secret `CHANGENOWAPI_KEY` (absent = ChangeNOW unavailable, Wagyu alone).
- Per-link mutual exclusion (Durable Object `xmr-beta:link:<linkId>`):
  create-invoice and the TRON / TON alpha option take a short checkout lease
  before touching the link's order; the XMR claim is refused while a lease is
  live, and a lease is refused (409 `XMR_SWAP_ACTIVE`) while a swap is being
  created or is active. In `on` and `draining` an unreadable record answers
  503 `XMR_LOCK_UNVERIFIED`. A swap releases early only
  when the provider reports `refunded` or the invoice is paid and the Rozo
  payout completed; otherwise at Rozo order expiry + 65 min.
- Holder fencing (`on` / `draining` only; constants in
  `src/routes/xmr-beta-store.ts`): a checkout lease lives 120 s and an XMR
  `creating` claim 180 s. Immediately before every upstream write made while
  holding one (intents create, `/checkout` rotation, the TRON / TON
  allocation, the TRON / TON business-order create, the XMR provider create)
  the holder re-verifies in the Durable Object that it still owns its lock
  with at least 30 s left. That read has its own 2 s deadline (no answer = no
  write), and the clock is read after it, never before an await. Writes are
  aborted after 15 s (8 s on the TRON / TON writes); otherwise the holder
  writes nothing and answers 409 `ORDER_IN_PROGRESS`. An aborted write, a
  failed-in-transit write, or a response body that cannot be read after the
  headers is an unknown outcome: 503 `ORDER_UPDATE_TIMEOUT` (or the route's
  usual failure answer) and the holder writes nothing more. A lock that
  lapses, or a holder whose write had an unknown outcome, keeps blocking the
  other side for a 30 s quarantine; a cleanly released lock has none. An XMR
  attempt shows its address only if it still owns its claim at activation.
  Residual risk: aborting a fetch does not prove the upstream did not apply
  the write, and an upstream that applies it more than 30 s after the abort is
  not covered. The XMR route's re-read of the Rozo order after the provider
  create (address, chain, token unchanged) stays the last check before a
  deposit address is shown; a write landing after that re-read is not caught.
- Receipt guard (`xmrReceiptGuard` in `src/routes/webhook.ts`): the Rozo order
  that was shown as an XMR destination (by `rozoPaymentId`, from the record
  above) is never settled while its confirmed `amountReceived` is below the
  invoice; it is held as `order_binding_failed` with the usual failure alert.
  If the record cannot be read, a Base or Arbitrum USDC order is deferred
  (retryable, not terminal). Every other order is unchanged.
- Shared-egress budgets (Wagyu limits per egress identity): 20 quote rounds
  per minute, 4 creates per minute, 3 Wagyu creates per 30 minutes. Over
  budget = 429 `RATE_LIMITED`, no provider call. Without a Wagyu integrator
  key this caps XMR Beta at about 3 Wagyu orders per 30 minutes overall.
- Late, split, wrong-chain or wrong-token arrivals have no new automation:
  they fall into the existing manual reconciliation, and status shows
  `review` with hi@rozo.ai.

## Secret scanning

Enable the local gitleaks pre-commit hook once per clone: `brew install gitleaks pre-commit && pre-commit install` (config in `.pre-commit-config.yaml`). CI scans PR and main changes. Secret findings remain advisory; scanner failures fail the job. The weekly default-branch workflows scan Git history reachable from all remote branch heads with Gitleaks and all regular JS/TS source blobs at those tips with Semgrep CE. Each workflow run downloads the official Semgrep rule packs once, records their SHA-256 digests, and reuses the same TypeScript and Node.js files for both scans. The regular scan also loads Semgrep secrets rules. Identical path/blob pairs share a result. Incomplete source coverage fails the job. Public summaries contain counts, error categories and immutable coverage identifiers. The source scan is per-file and never builds, checks out or runs the target branches.


For a private findings review, use the fixed commit range or source commits in the secret scan summary. In a trusted directory with restricted access, run Gitleaks 8.30.1 against a read-only Git object store containing the listed commits. Verify the configuration against the SHA-256 in the job summary. Set `TRUSTED_IGNORE` to the trusted checkout directory. Verify its ignore-file digest if the job summary lists one, or confirm that the directory contains no ignore file. Private replay requires a Git object store that still contains the listed commits. Set the report directory to mode 0700 and use a private report to inspect redacted rule, file, and line locations:

```sh
umask 077
gitleaks git "$OBJECT_STORE" --config "$TRUSTED_CONFIG" --gitleaks-ignore-path "$TRUSTED_IGNORE" \
  --ignore-gitleaks-allow --redact=100 --no-banner --log-level error \
  --log-opts="--no-ext-diff --no-textconv --no-renames $FIXED_RANGE" \
  --report-format json --report-path "$PRIVATE_REPORT"
```

For an all-branch scan, set `FIXED_RANGE` to `-m` followed by the listed commit IDs. Findings and scanner diagnostics stay in the private review environment.

import { sweepGuests } from './referral/paid-orders'
import { loadRecord as loadGuestPayment } from './routes/webhook'
import { giftRoute, scheduleGiftCards } from './gift-cards/ledger'
import { referralSubsidyEnabled } from './referral/subsidy-config'
import { sweepHeldSubsidyReservations } from './routes/webhook'
import { purchaseRoute } from './gift-cards/purchase-route'
import type { GiftEnv } from './gift-cards/auth'
export { GiftCardLedger } from './gift-cards/ledger'
import { privateKeyToAccount } from 'viem/accounts'
/**
 * MPP Router — Cloudflare Worker
 *
 * Proxies HTTP requests from Stellar agents to Tempo merchants.
 * Translates Stellar USDC payments into Tempo USDC.e payments.
 *
 * Endpoints:
 *   POST     /v1/services/<service>/<operation> — Core proxy
 *   GET      /v1/services/<service>/jobs/<id> — Poll async job status
 *   GET      /health                        — Pool status
 *   GET      /services                      — Public service catalog
 *   GET      /v1/services/catalog           — Versioned public service catalog
 *   GET      /v1/services/search            — Search/filter catalog
 *   GET      /v1/services/<service>         — Per-provider index of catalog routes (free)
 *   GET      /v1/ledger                     — Public settlement ledger
 *   GET      /llms.txt                      — LLM-readable router description
 *   GET      /openapi.json                  — OpenAPI 3.1 spec
 *   GET      /.well-known/ai-plugin.json    — AI plugin manifest
 *   GET      /.well-known/x402              — x402 discovery manifest (our
 *                                             own catalog with inline prices
 *                                             and payout addresses)
 */

import { handleProxy } from './routes/proxy'
import { handleJobStatus, handleJobChallenge, reconcileAsyncRefunds } from './routes/job-status'
import { sweepInFlightStripeRecords, sweepStripeSessionIndex, sweepManualReviewOnchain } from './routes/stripe-fulfillment'
import { sweepCoinbaseFulfillments } from './routes/coinbase-sweep'
import { sweepBitrefillFulfillments } from './routes/bitrefill-settle'
import { sweepCeloRetries } from './routes/celo-retry-run'
import { INTENTS_WARMUP_CRON, warmIntentsPaymentApi } from './utils/intents-warmup'
import { handleHealth } from './routes/health'
import { handleServices } from './routes/services'
import { handleAllServiceMetrics, handleServiceMetrics } from './routes/service-metrics'
import { handleStats } from './routes/stats'
import {
  providersEnabled,
  handleProviderChallenge,
  handleProviderRegister,
  handleProviderVerify,
  handleProviderGet,
  handleProviderSponsor,
  handleProviderCheck,
  handleProviderDomainVerify,
  handleProviderDashboard,
  handleProviderVerificationStatus,
} from './routes/providers'
import { handleCapabilities, handleServiceSelect } from './routes/service-select'
import { hostedProviderIdFor } from './services/provider-hosting'
import { handleSearch } from './routes/search'
import { handleLedger } from './routes/ledger'
import { X402_PATHS, handleX402Payer, x402BaseFunder } from './x402payer/routes'
import { supabaseLedger } from './x402payer/ledger'
import { reconcileX402Payer, runX402Ops } from './x402payer/reconcile'
import { handleX402Supported } from './routes/x402-supported'
import { handleX402WellKnown } from './routes/x402-well-known'
import { monitorPublishedProviders } from './services/provider-monitor'
import { retryPartnerDiscoveries } from './services/provider-discovery'
import { handleLlmsTxt } from './routes/llms-txt'
import { handleOpenApi } from './routes/openapi'
import { handleAiPlugin } from './routes/ai-plugin'
import { handleAdminPayInvoice, handleQuoteInvoice } from './routes/pay-invoice-admin'
import { handleAdminSeedStore } from './routes/admin-seed-store'
import { resolveOpenX402Settlements } from './services/x402-settlement'
import { handleStripeFulfillmentResolve, handleStripeFulfillmentRetry } from './routes/stripe-fulfillment-admin'
import { handleCoinbaseExecGateClear } from './routes/coinbase-exec-gate-admin'
import { handleApprovedRepay } from './routes/coinbase-approved-repay'
import { handleCheckoutControl } from './routes/checkout-control-admin'
import { handleCreateInvoice } from './routes/create-invoice'
import { scheduleCreateFailureAlert, type CreateFailureNote } from './routes/create-failure-alert'
import { AC_PREFIX, handleAgentCheckout } from './agent-checkout/routes'
import { withAgentCheckoutLink } from './agent-checkout/link-order'
import { CLIENT_REPORT_PATH, handleClientReport } from './routes/client-report'
import { FEEDBACK_PATH, handleCheckoutFeedback, withFeedbackToken, drainCheckoutFeedbackNotifications } from './routes/checkout-feedback'
import {
  handleIssueCoupon,
  handleRedeemCoupon,
  handleResolveCoupon,
  handleAdminGetCoupon,
  handleReopenCircuit,
} from './routes/coupon'
import {
  handlePartnerLogin,
  handlePartnerAuthCallback,
  handleAdminPartnerApiKey,
  handleAdminPartnerLoginLink,
} from './routes/partner-auth'
import {
  handlePartnerMe,
  handlePartnerIssueCoupon,
  handleAdminPartnerTopup,
  handleAdminPartnerStatus,
} from './routes/partner-issue'
import {
  handlePartnerListCoupons,
  handlePartnerVoidCoupon,
} from './routes/partner-coupons'
import { renderPartnerExplainerPage, renderPartnerAppPage } from './partner-ui'
// P1-3: export DO class so wrangler can bind it via [[durable_objects.bindings]]
export { AtomicStoreDO } from './mpp/atomic-store-do'
// Playground prepaid credit ledger — same requirement, bound as PLAYGROUND_LEDGER.
export { PlaygroundLedger } from './playground/ledger-do'
import {
  handlePlaygroundAdminTotals,
  handlePlaygroundBlendActivity,
  handlePlaygroundChat,
  handlePlaygroundConfig,
  handlePlaygroundIntent,
  handlePlaygroundOpen,
  handlePlaygroundSession,
  handlePlaygroundTxDecode,
} from './routes/playground'
import {
  handleChannelBlendActivity,
  handleChannelChat,
  handleChannelRegister,
  handleChannelTxDecode,
} from './routes/playground-channel'
import { settlePlaygroundChannels } from './playground/channel-settle'
import { handleRozoWebhook, handleInvoiceStatus, FUNDER_WALLET } from './routes/webhook'
import { handleInvoiceDetails } from './routes/invoice-details'
import { EXISTING_ORDER_PATH, handleExistingOrder } from './routes/existing-order-endpoint'
import { SITE_NOTICE_ADMIN_PATH, SITE_NOTICE_PATH, handleSiteNotice, handleSiteNoticeAdmin } from './routes/site-notice'
import {
  TRON_TON_ALPHA_CAPABILITY_PATH,
  TRON_TON_ALPHA_OPTION_PATH,
  handleTronTonAlphaCapability,
  handleTronTonAlphaOption,
} from './routes/tron-ton-alpha'
import {
  XMR_BETA_ADMIN_OPEN_PATH,
  XMR_BETA_ORDER_PATH,
  XMR_BETA_QUOTE_PATH,
  XMR_BETA_STATUS_PATH,
  handleXmrBetaOrder,
  handleXmrBetaQuote,
  handleXmrBetaStatus,
} from './routes/xmr-beta'
import { handleXmrBetaAdminOpen, sweepXmrOpenOrders } from './routes/xmr-beta-watch'
import {
  handleUpiResolve,
  handleUpiVerifiedPayIn,
  handleUpiVerifiedFunding,
  handleUpiFulfillmentStatus,
  checkUpiV2Config,
} from './routes/upi-invoice'
import { handlePreflight, withCors } from './utils/cors'
import { scrubErrorResponse, stellarRpcUrl } from './utils/stellar-rpc'
import { handleRefundAdmin, handleRefundStatus } from './routes/refunds'
import { checkGasSponsor } from './utils/stellar-gas-balance'
import { checkTempoChannels, precompileStateReader } from './utils/tempo-channel-watch'
import { getTempoClient } from './mpp/tempo-rpc'
import { checkFunderBalance, FUNDER_TIER_WATCH_PROFILES, watchStateKey } from './utils/funder-balance-watch'
import { configuredFunderWallets } from './funder-address'
import { alertSinkConfigured, sendAlert } from './utils/alert'
import { redactForAlert } from './utils/alert-redaction'
import { handleChatCompletions, handleModels } from './routes/chat-completions'
import { handleUsageActivity, handleUsageLogs, usageReadAuthorized } from './routes/usage-dashboard'
import { handleMeLedger, handleMeSessions, handleMeUsage } from './routes/me'
import { handleUsageDashboard } from './routes/usage-dashboard-ui'
import { vanityHostRedirect } from './utils/brand'
import { expandEnv } from './utils/expand-env'

export interface Env extends GiftEnv {
  MPP_STORE: KVNamespace
  // P1-3: Durable Object namespace for the linearizable CAS store.
  // Replaces the non-atomic KV-based update() in the mppx Store adapter.
  // Bound via [[durable_objects.bindings]] in wrangler.toml.
  ATOMIC_STORE: DurableObjectNamespace

  // ---- Playground (self-serve prepaid demo sessions) --------------------
  // Durable Object holding every playground balance, deposit intent and call
  // record. One instance (idFromName('playground')) — the global credit cap
  // and the (tx_hash, op_index) replay guard are both global invariants and
  // cannot be sharded. See src/playground/ledger-do.ts.
  PLAYGROUND_LEDGER: DurableObjectNamespace
  // Kill switch. Every /v1/playground/* route 404s unless this is exactly
  // 'true'. Plain var, not a secret; flip + redeploy to pull the feature.
  PLAYGROUND_ENABLED?: string
  // HMAC key for playground session tokens. Deliberately NOT MPP_SECRET_KEY:
  // rotating that one invalidates every outstanding 402 challenge on the paid
  // proxy, so the playground must be rotatable on its own.
  // Set via: wrangler secret put PLAYGROUND_SESSION_SECRET
  PLAYGROUND_SESSION_SECRET?: string
  // Global outstanding-credit ceiling in USD. Deposit intents are refused
  // beyond it. Defaults to $200; an unparseable value falls back to the
  // default rather than to "unlimited".
  PLAYGROUND_GLOBAL_CAP_USD?: string
  // Horizon base URL for deposit verification. Defaults to the public
  // https://horizon.stellar.org; override only to point at a private Horizon.
  PLAYGROUND_HORIZON_URL?: string
  // Operator bearer token for GET /v1/playground/admin/totals, the solvency
  // read used by scripts/admin/playground-recon.ts. Unset ⇒ that endpoint
  // 404s, so it is absent rather than open by default.
  // Set via: wrangler secret put PLAYGROUND_RECON_TOKEN
  PLAYGROUND_RECON_TOKEN?: string
  // Cloudflare Turnstile secret for the deposit-intent gate. Unset ⇒ intent
  // creation fails closed (503) unless PLAYGROUND_TURNSTILE_DISABLED is
  // explicitly 'true'. Set via: wrangler secret put PLAYGROUND_TURNSTILE_SECRET
  PLAYGROUND_TURNSTILE_SECRET?: string
  // Public Turnstile SITE key, echoed by GET /v1/playground/config so the
  // frontend can render the widget. Not a secret; plain var.
  PLAYGROUND_TURNSTILE_SITE_KEY?: string
  // Explicit, auditable off switch for the intent Turnstile gate. Only the
  // exact string 'true' disables it — a missing/typo'd secret still fails
  // closed. For staged rollout before the frontend widget ships.
  PLAYGROUND_TURNSTILE_DISABLED?: string

  // ---- Non-custodial channel playground ---------------------------------
  // Kill switch for the entire /v1/playground/channel/* surface. Every route
  // there 404s unless this is exactly 'true'. Separate from PLAYGROUND_ENABLED
  // so the custodial and channel playgrounds roll out/pull independently.
  // Plain var, default OFF; flip + redeploy. See playground/channel-config.ts.
  PLAYGROUND_CHANNEL_ENABLED?: string
  // Emergency stop for PAID chat models only (tx-decode and the rest of the
  // channel surface stay up). Set to 'true' while an upstream LLM merchant is
  // accepting payment but failing calls (e.g. the 2026-08-13 Anthropic
  // merchant 403 outage) so no user is ever charged for a doomed call. The
  // chat handler rejects BEFORE any payment; /config marks models unavailable.
  PLAYGROUND_CHAT_MODELS_DISABLED?: string
  // Channel-factory contract address (C...) the frontend calls `open` against
  // to deploy a per-user channel in one Freighter-signed invoke. May be empty
  // until the founder deploys the factory on mainnet (an L3 on-chain action);
  // GET /v1/playground/config advertises it (null until set). Plain var.
  PLAYGROUND_CHANNEL_FACTORY?: string
  // Dedicated hot COLLECTOR account (G...) every playground channel pays TO
  // (Option A). Kept DISTINCT from STELLAR_ROUTER_PUBLIC (the treasury): it
  // holds only spent playground cents. Register verifies the channel's on-chain
  // `to` equals this. Plain var; register + settlement fail closed when unset.
  PLAYGROUND_CHANNEL_TO?: string
  // Our known channel-contract WASM hash (lowercase hex) — the provenance
  // anchor. register REJECTS any contract whose on-chain WASM hash differs, so
  // an attacker cannot register a look-alike contract that self-reports valid
  // params. May be set after the founder uploads the channel WASM; register
  // fails closed while unset. Plain var.
  PLAYGROUND_CHANNEL_WASM_HASH?: string
  // Secret key (S...) of the COLLECTOR account. Used ONLY as the envelope
  // signer for on-chain settle/close of playground channels (collecting spent
  // funds to the collector) — it never touches the treasury and can only move
  // funds out of a channel that already pays TO the collector. Unset ⇒ the
  // settlement cron skips (fail-safe, bounded loss).
  // Set via: wrangler secret put PLAYGROUND_CHANNEL_SIGNER_SECRET
  PLAYGROUND_CHANNEL_SIGNER_SECRET?: string

  // Stellar Router Pool (receives agent USDC payments)
  // Secret NOT in env — operator manages offline. Only public key needed.
  STELLAR_ROUTER_PUBLIC: string   // G... address where agents send USDC

  // Stellar Gas Sponsor (pays tx fees for broadcasting)
  // Low-value account, only holds XLM
  STELLAR_GAS_SECRET: string      // S... keypair for signing fee-sponsored txs
  STELLAR_GAS_PUBLIC: string      // G... address

  STELLAR_NETWORK: string
  // Public fallback, also advertised to clients by GET /v1/playground/config.
  STELLAR_RPC_URL: string
  // Keyed RPC URL. Read only through utils/stellar-rpc.ts stellarRpcUrl().
  // Set via: wrangler secret put STELLAR_RPC_URL_PRIMARY
  STELLAR_RPC_URL_PRIMARY?: string

  // Tempo (merchant-facing)
  TEMPO_ROUTER_PRIVATE_KEY: string
  TEMPO_ROUTER_ADDRESS: string    // 0x... address
  TEMPO_RPC_URL: string

  // Preferred Tempo RPC pool, tried ahead of TEMPO_RPC_URL. Optional —
  // unset means "public pool only", which is the pre-2026-08-14 behaviour.
  //
  // This is a SECRET, not a wrangler.toml var, because a keyed endpoint
  // carries its API key in the URL path and wrangler.toml is committed.
  // It is also deliberately a DIFFERENT NAME from TEMPO_RPC_URL: a
  // plain-text var in wrangler.toml overrides a secret of the same name on
  // deploy, so reusing the name would silently discard the key.
  //
  // Set via: wrangler secret put TEMPO_RPC_URL_PRIMARY
  TEMPO_RPC_URL_PRIMARY?: string

  // HMAC key used by mppx to bind 402 challenges to their contents so
  // that credentials presented back to us can be verified statelessly.
  // Set via: wrangler secret put MPP_SECRET_KEY
  MPP_SECRET_KEY: string

  // Stellar S... seed whose Ed25519 key signs refund receipts. Deliberately a
  // DEDICATED key, not STELLAR_ROUTER_PUBLIC's (that secret is never in the
  // Worker) and not MPP_SECRET_KEY: a receipt signer holds no funds and grants
  // no 402 authority, so it can live in the request path.
  //
  // Its public address is published on /health as `receipt_signer`, which is
  // what lets anyone verify a receipt without trusting us. Unset ⇒ the signed
  // receipt endpoint fails closed with 503 rather than emitting an
  // unverifiable receipt.
  //
  // Set via: wrangler secret put RECEIPT_SIGNING_SECRET
  RECEIPT_SIGNING_SECRET?: string

  // Comma-separated G... addresses of PREVIOUS receipt signers. Public keys,
  // so this is a plain var, not a secret. Rotating the signing key does not
  // invalidate receipts the old key signed; verifiers are told to trust the
  // addresses /health publishes, so a retired address must stay published or
  // every receipt it signed silently becomes unverifiable.
  RECEIPT_SIGNER_RETIRED_ADDRESSES?: string

  // Config
  //
  // OPTIMISTIC_THRESHOLD and RATE_LIMIT_MAX were removed on 2026-12-07: no
  // code path ever read them and each held a text binding slot (the Worker
  // is capped at 128). See notes.md for the OPTIMISTIC_THRESHOLD history.
  //
  // ROUTER_CONFIG_JSON: one plain var holding a JSON object of string values
  // that expandEnv() (src/utils/expand-env.ts) exposes as individual env keys
  // at every entry point. An individually bound var or secret of the same
  // name always wins. Holds only low-risk config (no secrets, money caps,
  // fees or payout addresses outside the playground/gift groups).
  ROUTER_CONFIG_JSON?: string

  // create-invoice coarse abuse backstop (src/routes/create-invoice-gate.ts).
  // Optional; code defaults 200 per IP and 1500 global per UTC clock hour. The
  // buyer-facing limit is rozo-intents-api's tiered limiter, so keep these
  // above its per-IP tier1 (180/hour).
  CREATE_INVOICE_IP_LIMIT_PER_HOUR?: string
  CREATE_INVOICE_GLOBAL_LIMIT_PER_HOUR?: string

  // Fixed XLM/USD rate used to convert merchant USDC amounts into XLM
  // for XLM-denominated Stellar channels. See wrangler.toml for the
  // operator update policy and internaldocs/v2-todo.md#c for context.
  // Stored as a string so wrangler.toml can carry it; parsed at use site.
  XLM_USD_RATE: string

  // ---------- x402 inbound over Stellar (Phase 1) ----------
  //
  // Router acts as an x402 resource server + in-process facilitator
  // on Stellar mainnet. Agents using any spec-compliant x402 client
  // (e.g. @x402/stellar/exact/client) can hit the same /v1/services/*
  // URLs; classifyAuth dispatches to the stellar.x402 branch only
  // when the credential's payTo matches STELLAR_X402_PAY_TO AND
  // X402_ENABLED is "true". See src/mpp/stellar-x402-server.ts.
  //
  // Runs parallel to the existing Stellar MPP (mppx) path — classifyAuth
  // tries mppx first, then x402; unrecognized credentials fall through
  // to the existing passthrough branch.
  X402_ENABLED: string                     // "true" | "false" (default "true")
  // G... recipient address — this is the account that actually
  // receives agent USDC. Public key only; no signing from this
  // account ever happens inside the router.
  STELLAR_X402_PAY_TO: string
  // S... facilitator signer. Builds + submits the on-chain Soroban
  // invoke for settle. Shared with STELLAR_GAS_SECRET in .dev.vars
  // by default (same "gas sponsor" account is used for both), but
  // kept as a distinct env var so operators can rotate them
  // independently if they want. Secret — set via `wrangler secret
  // put STELLAR_X402_FACILITATOR_SECRET`.
  STELLAR_X402_FACILITATOR_SECRET: string
  PAYINVOICE_ADMIN_SECRET: string

  // ---- Public ledger attribution ----------------------------------------
  // Comma-separated Stellar addresses that belong to US (probes, e2e wallets,
  // dogfood accounts). GET /v1/ledger marks matching rows internal:true and
  // everything else internal:false; when this is UNSET every row reports
  // internal:null ("unknown"), which is what production returned before this
  // var existed. Plain var, not a secret — these are public account IDs and
  // the whole point is that reviewers can audit the exclusion list.
  // Rows whose payer could not be decoded stay internal:null regardless.
  LEDGER_INTERNAL_PAYERS?: string
  // Comma-separated addresses that are Rozo-ADJACENT but cannot be evidenced
  // as ours: /v1/ledger reports attribution:'unresolved' for these. They are
  // excluded from the external count WITHOUT being claimed as internal.
  // Keeping this separate from LEDGER_INTERNAL_PAYERS is the whole point —
  // folding them into either bucket would misstate the external-payer number
  // that the grant floors are measured against.
  LEDGER_UNRESOLVED_PAYERS?: string
  ADMIN_ENDPOINT_ENABLED?: string
  // /admin/checkout-control (routes/checkout-control-admin.ts): stop / resume
  // checkout delivery and re-drive the paused backlog. Its own secret: it can
  // never pay an invoice. Unset ⇒ the endpoint answers 500 (the switch itself
  // still works and fails closed).
  // Set via: wrangler secret put CHECKOUT_CONTROL_SECRET
  CHECKOUT_CONTROL_SECRET?: string
  // /admin/coinbase-approved-repay (routes/coinbase-approved-repay.ts): pays
  // ONE founder-approved stuck Coinbase invoice through the execution gate.
  // Its own credential: accepted by that endpoint only, grants nothing else,
  // and the endpoint stays off (404) unless APPROVED_REPAY_ENABLED="true" and
  // this secret is set (>= 32 chars, different from every other admin secret).
  // Set via: wrangler secret put APPROVED_REPAY_SECRET (founder's decision)
  APPROVED_REPAY_SECRET?: string
  APPROVED_REPAY_ENABLED?: string

  // Coupon issuance secret (routes/coupon.ts). Deliberately separate from
  // PAYINVOICE_ADMIN_SECRET: leaking the coupon-issuance key must not grant
  // direct pay-invoice access, and vice versa.
  // Set via: wrangler secret put ADMIN_TOKEN
  ADMIN_TOKEN: string
  // Read-only credential for /v1/usage/* and the /usage operator dashboard.
  // It deliberately grants none of ADMIN_TOKEN's mutation authority.
  // Set via: wrangler secret put USAGE_READ_TOKEN
  USAGE_READ_TOKEN?: string
  // Shared HS256 secret with the buyer dashboard (x402-dashboard
  // SESSION_SECRET). The dashboard verifies a wallet signature and issues a
  // session JWT whose `sub` is the wallet; /v1/me/* verifies it here so a
  // buyer only ever reads their own rows. Unset ⇒ /v1/me/* answers 401.
  // Set via: wrangler secret put PORTAL_SESSION_SECRET
  PORTAL_SESSION_SECRET?: string
  // Dedicated least-authority token for the pull-only refund executor.
  REFUND_EXECUTOR_TOKEN?: string
  // Kill switch for the coupon admin endpoints (issue/resolve/get). Separate
  // from ADMIN_ENDPOINT_ENABLED (which gates /admin/pay-invoice and stays OFF
  // in production) so enabling coupon issuance does not change the
  // pay-invoice posture. "true" in wrangler.toml [vars]; flip + redeploy to
  // stop issuance instantly without touching secrets.
  COUPON_ENDPOINT_ENABLED?: string
  // "true" makes `kind` ("standard" | "makewhole") mandatory on
  // POST /admin/coupon/issue, so a caller that forgets to mark a make-whole
  // request cannot mint an unkeyed coupon. Unset ⇒ a body without `kind` and
  // without idempotencyKey is a standard coupon (backward compatible).
  COUPON_ISSUE_REQUIRE_KIND?: string
  // "true" enables delivery reports to Rozo (POST /payments/<id>/delivered)
  // from the Coinbase webhook and cron sweep. See wrangler.toml.
  ROZO_DELIVERED_REPORT_ENABLED?: string

  // Rozo Intents API key for creating discounted payment intents from
  // Coinbase Payment Links via POST /v1/services/rozo-agent-api/create-invoice.
  // Set via: wrangler secret put ROZO_INTENTS_API_KEY
  ROZO_INTENTS_API_KEY: string
  // Optional; when set, read-only GET /payments/:id and
  // GET /payments/order/... go here (e.g.
  // https://intentapiv4.rozo.ai/functions/v1/payment-read); empty = payment-api.
  // Writes (POST /payments, /payments/:id/checkout, payin, email) always stay on
  // payment-api. See src/routes/intents-base.ts. Rollback = unset it.
  ROZO_INTENTS_READ_BASE?: string
  // Native coin checkout (ETH/BNB/POL/SOL). NATIVE_SOURCES = open coins, e.g.
  // "ETH@8453,ETH@1,BNB@56,SOL@900" (unset = none). NATIVE_MAX_USD caps
  // callerPays (default ORDER_CAP_USD in native-sources.ts; POL via its own
  // maxUsd there; ZEC is ZEC_MAX_USD only, this var does not change it).
  // ROZO_TEST_LINK_SECRET signs internal
  // rozotest_ invoices (unset = test invoices rejected).
  NATIVE_SOURCES?: string
  // Beta native coins ("ZEC@9133", "BTC@9000"; pilot "LTC@9001", "DOGE@9003",
  // "BCH@9004", OpenRouter invoices only), opened only for requests with ?beta=<symbol>.
  NATIVE_SOURCES_BETA?: string
  /** Expected rail for new ZEC orders: 'near' (default) | 'custody'. */
  ZEC_RAIL?: string
  NATIVE_MAX_USD?: string
  /** Per-invoice cap in USD for a shielded ZEC order (default 3500 = intents ZEC_SHIELD_CAPS.max_order_usd; 1200 before 2026-12-07). */
  ZEC_SHIELDED_MAX_USD?: string
  /** On-chain BTC (BTC@9000, Beta) per-invoice cap in USD. May only LOWER the code ceiling for the limits mode ($1 test_only, $3,500 beta; native-sources.ts btcOnchainMaxUsd). */
  BTC_ONCHAIN_MAX_USD?: string
  /** On-chain BTC limits mode: exactly "beta" = $10 to $3,500 per invoice; unset or anything else = test_only $0.50 to $1 (native-sources.ts parseBtcOnchainLimits). */
  BTC_ONCHAIN_LIMITS?: string
  // "true" lets create-invoice rotate an unpaid Lightning order out to another
  // source via /checkout. Flip only after rozo-intents-api #672 and #674 are
  // deployed (they retire the old BOLT11 on rotation). Anything else = refuse.
  LIGHTNING_ROTATE_OUT_ENABLED?: string
  // Intents payment-api warm-up trial (2026-10-31 to 2026-11-07): one OPTIONS
  // a minute on the "* * * * *" cron. "off" disables; unset/anything else = on.
  INTENTS_WARMUP?: string
  // Bitrefill invoice payment (provider: "bitrefill"); "true" enables it.
  BITREFILL_ENABLED?: string
  // Rozo Intents API key bound to wallet account wallet_bitrefillpay (payment-api takes the
  // appId from the key). Secret, not in wrangler.toml:
  //   wrangler secret put ROZO_BITREFILL_API_KEY
  // Missing while BITREFILL_ENABLED=true => 503 BITREFILL_NOT_CONFIGURED.
  ROZO_BITREFILL_API_KEY?: string
  // Bitrefill funder model (founder 2026-11-11): "true" = new Bitrefill orders
  // go under merchant_openrouter priced invoice + BITREFILL_FEE_BPS (0 since
  // 2026-12-15, 1% before), and the webhook asks
  // pay-invoice (provider "bitrefill") to pay the invoice from the funder.
  // Anything else = today's direct wallet_bitrefillpay model, no funder send.
  BITREFILL_FUNDER_SEND_ENABLED?: string
  // Single-invoice isolation for the funder model (fix batch 2026-11-12).
  // After trim: exactly "*" (every invoice) or a comma-separated list of
  // lowercase Bitrefill invoice UUIDs. Unset, empty or any malformed token =
  // nothing allowed (fail closed). Only consulted while
  // BITREFILL_FUNDER_SEND_ENABLED is true: create answers 403
  // BITREFILL_INVOICE_NOT_ALLOWED (never falls back to the direct model);
  // settle and the sweep defer a non-listed invoice without reserving, taking
  // the gate or calling pay-invoice. Adding an invoice (or "*") later lets the
  // sweep re-drive deferred payouts younger than 2 hours, so they get paid.
  BITREFILL_FUNDER_ALLOWED_INVOICES?: string
  // Router-side daily cap for Bitrefill funder payments, USD. Unset = 2000
  // (proposed, not approved). Malformed = 0 (nothing is paid).
  BITREFILL_SETTLE_DAILY_CAP_USD?: string
  ROZO_TEST_LINK_SECRET?: string

  // Default fee for browser checkout endpoints. Plain integer basis points;
  // invalid/missing values resolve to 0. Authenticated checkout channels may
  // override this with their own reviewed rate.
  CHECKOUT_WEB_FEE_BPS?: string
  // Per-surface checkout pricing. The token is a Worker secret shared only
  // with agent-beta's server; browser client/Host/Origin never select a rate.
  CHECKOUT_AGENT_BETA_CHANNEL_SECRET?: string
  CHECKOUT_AGENT_BETA_FEE_BPS?: string

  // XMR Beta (routes/xmr-beta.ts). Tri-state "off" | "draining" | "on"
  // (missing or unknown = "off"): see xmrBetaMode in routes/xmr-beta-store.ts
  // and the README operating rule. Low-risk config, lives in ROUTER_CONFIG_JSON.
  XMR_BETA_MODE?: string
  // ROZO Referral B3 gift-credit orders (src/referral/). The Coinbase order
  // binding gate relaxes "invoice <= order destination" by a voucher's
  // creditAtomic only when this is exactly "true" AND
  // REFERRAL_SUBSIDY_CONFIG_JSON parses (keys, env, caps; every cap defaults
  // to 0 = refuse). Missing / anything else: no voucher is ever read.
  REFERRAL_SUBSIDY_PAY_ENABLED?: string
  REFERRAL_SUBSIDY_CONFIG_JSON?: string
  // Memo-free Stellar USDC on create-invoice (routes/stellar-dedicated-create.ts).
  // "on" (exactly) lets a caller ask for a dedicated deposit address with the
  // top-level body field stellarPayinMode: "dedicated_address"; anything else
  // ignores that field. Low-risk config, lives in ROUTER_CONFIG_JSON.
  STELLAR_DEDICATED_CREATE_INVOICE?: string
  // Region id for that dedicated create only (routes/intents-region.ts), used
  // after a live probe. "off", missing or malformed = no region. Low-risk
  // config, lives in ROUTER_CONFIG_JSON.
  STELLAR_DEDICATED_CREATE_REGION?: string
  // ChangeNOW partner API key (Worker secret of exactly this name). Absent =
  // ChangeNOW is simply unavailable and Wagyu alone is quoted.
  CHANGENOWAPI_KEY?: string
  // Optional, may only make the code limits stricter (min $30 credits, max
  // $1,200 gross): a looser or malformed value is ignored. Individual vars only.
  XMR_BETA_MIN_CREDITS_USD?: string
  XMR_BETA_MAX_GROSS_USD?: string
  // Optional, may only LOWER the $3,000 per-UTC-day XMR cap.
  XMR_BETA_DAILY_CAP_USD?: string
  // "true" accepts signed rozotest_ links (internal end-to-end tests only).
  XMR_BETA_ALLOW_TEST_LINKS?: string

  // Rozo webhook signing secret. Used to verify HMAC-SHA256 on
  // POST /v1/services/rozo-agent-api/webhook.
  // Set via: wrangler secret put ROZO_WEBHOOK_SECRET
  ROZO_WEBHOOK_SECRET: string

  // Mercury (Stellar indexer, xycloo Labs) — router-held scoped JWT
  // injected as `Authorization: Bearer <token>` on the 4 mercury::GET
  // routes via `route.upstreamAuth` (see src/routes/proxy.ts). Never
  // logged. Mainnet is REQUIRED in production for the mercury routes to
  // work (payment still succeeds without it — the credential injection
  // just no-ops and the upstream call 401s, same fail-open-on-agent-
  // payment risk as any other pay-then-fail merchant). Set via:
  // wrangler secret put MERCURYDATA_MAINNET_JWT
  MERCURYDATA_MAINNET_JWT?: string
  // Dev-only counterpart against testnet.mercurydata.app. Not read by any
  // production code path — used only by local smoke scripts.
  MERCURYDATA_TESTNET_JWT?: string
  // Mercury's own Stellar mainnet payout address (2026-09-14). When set,
  // the four mercury routes become router-hosted x402 paywalls whose 402
  // names this address: the buyer's USDC settles straight to Mercury after
  // the upstream 2xx and never enters the ROZO pool. Unset → pooled as
  // before. Public key only; set as a Worker var.
  // See services/catalog-direct-settlement.ts.
  MERCURYDATA_X402_ADDRESS?: string
  // Launch gate for the Mercury MVP routes (P1 fix, codex review
  // 2026-08-12). verifiedMode: false 403s these routes unconditionally —
  // set this var to 'verify' to let the operator's own first real paid
  // call through despite that, without advertising the route as verified.
  // See `PublicServiceRoute.launchGate` / proxy.ts SECURITY GATE. Unset
  // (default) → still 403 for everyone. Not a secret; plain var is fine.
  MERCURY_LAUNCH_MODE?: string
  // Launch gate for openai_chat, anthropic_messages and
  // anthropic_chat_completions while they move to OUSD channels (2026-11-07).
  // 'verify' admits real paid verification calls; unset refuses everyone.
  // Stays out of wrangler.toml so a normal deploy cannot open these routes.
  OUSD_SESSION_LAUNCH_MODE?: string

  // Optional paid Base RPC (Alchemy / QuickNode / Infura) used as the
  // primary endpoint for funder balance checks. Falls back to public
  // Base RPCs on failure. CF Workers can't reach mainnet.base.org
  // reliably, so this is effectively required in production.
  // Set via: wrangler secret put BASE_RPC_URL
  BASE_RPC_URL?: string

  // Celo (source chain 42220) fulfillment pause (routes/celo-finality.ts).
  // Fail-closed: only the exact value "off" lets a Celo-sourced order pay a
  // Coinbase / Stripe / Bitrefill invoice; missing or any other value pauses.
  // Has no effect on orders from any other source chain.
  CELO_FULFILLMENT_PAUSED?: string
  // Exact "true" allows authorized H+2 after a verified Base payout on the two supported checkout paths.
  CELO_FAST_FULFILLMENT_ENABLED?: string
  // Second, independent Celo mainnet RPC for the finality check; the first is
  // the public forno.celo.org (cLabs). Plain [vars] entry in wrangler.toml
  // (public celo.drpc.org endpoint, no key, not a secret; never 1rpc.io or publicnode). Unset or blank falls back to
  // CELO_SECOND_RPC_DEFAULT (same URL); a value on forno's host or not https
  // is refused, so every Celo-sourced order is then deferred (never paid).
  CELO_RPC_URL?: string

  // DingTalk webhook token for operational alerts (low balance, etc.)
  // Set via: wrangler secret put DINGTALK_ACCESS_TOKEN
  DINGTALK_ACCESS_TOKEN?: string

  // Feishu app bot for alerts the founder must see (currently the funder
  // balance watch). All three are secrets: wrangler secret put FEISHU_APP_ID /
  // FEISHU_APP_SECRET / FEISHU_ALERT_CHAT_ID. See utils/feishu.ts.
  FEISHU_APP_ID?: string
  FEISHU_APP_SECRET?: string
  FEISHU_ALERT_CHAT_ID?: string
  // Lark international "Rozo Founder" group (2026-10-21). When all three are
  // set, checkout feedback notifications go here instead of legacy Feishu.
  // Secrets: wrangler secret put LARK_APP_ID / LARK_APP_SECRET / LARK_FOUNDER_CHAT_ID.
  LARK_APP_ID?: string
  LARK_APP_SECRET?: string
  LARK_FOUNDER_CHAT_ID?: string
  // Lark "Rozo Ops" group (2026-10-24). sendAlert (utils/alert.ts) sends every
  // machine alert here, and founder-action alerts to LARK_FOUNDER_CHAT_ID,
  // before falling back to the retired Feishu CN app.
  // Secret: wrangler secret put LARK_OPS_CHAT_ID.
  LARK_OPS_CHAT_ID?: string

  // Alert archive: every alert is also written to ainative_cloud_alerts_log in
  // the Rozo Intents Supabase project via the alerts_log_insert RPC. URL is a
  // plain var; the anon key and the RPC secret are secrets. See utils/alert.ts.
  ALERT_LOG_SUPABASE_URL?: string
  ALERT_LOG_SUPABASE_ANON_KEY?: string
  ALERTS_LOG_RPC_SECRET?: string

  // ---- x402 payer (src/x402payer/, /v1/x402/*) ----------------------------
  // The on/off switch is NOT here: it is app_config.X402_PAYER (off | shadow |
  // on, default off) in the Rozo Intents DB, read by every ledger RPC.
  // Ledger RPC access: anon key + shared secret (Vault x402_ledger_rpc_secret
  // on the Intents side). URL / anon key fall back to ALERT_LOG_SUPABASE_*.
  //   wrangler secret put X402_LEDGER_RPC_SECRET
  X402_LEDGER_RPC_SECRET?: string

  // ---- Agent Checkout spend requests (src/agent-checkout/, PR-5) -----------
  // Every /v1/agent-checkout/* route 404s unless AC_REQUESTS_ENABLED is
  // exactly 'true'; the Intents switch app_config.AC_REQUESTS_MODE (default
  // off) then refuses every RPC as well. RPC access: anon key + Vault secret
  // ac_rpc_secret (URL / anon key fall back to X402_LEDGER_* / ALERT_LOG_*).
  //   wrangler secret put AC_RPC_SECRET
  //   wrangler secret put AC_SERVICE_KEY   (chat-pay -> X-Rozo-Service-Auth)
  // AC_ENVIRONMENT: prod (default) | test, the environment of service calls.
  // AC_CREATE_LIMIT_PER_HOUR / AC_CLAIM_IP_LIMIT_PER_HOUR: unset = those
  // routes answer 503 AC_NOT_CONFIGURED (no built-in default).
  AC_REQUESTS_ENABLED?: string
  AC_RPC_SECRET?: string
  AC_SUPABASE_URL?: string
  AC_SUPABASE_ANON_KEY?: string
  AC_SERVICE_KEY?: string
  AC_ENVIRONMENT?: string
  AC_CREATE_LIMIT_PER_HOUR?: string
  AC_CLAIM_IP_LIMIT_PER_HOUR?: string

  // ---- Agent Checkout B9: client outcome reports (routes/client-report.ts) --
  // POST /v1/checkout/client-report 404s unless CLIENT_REPORTS_ENABLED is
  // exactly 'true'. Needs ROUTE_METRICS_DB with migrations-metrics/0005 and
  // CLIENT_REPORTS_IP_LIMIT_PER_HOUR and CLIENT_REPORTS_GLOBAL_LIMIT_PER_HOUR
  // (unset = 503, no built-in default).
  CLIENT_REPORTS_ENABLED?: string
  CLIENT_REPORTS_IP_LIMIT_PER_HOUR?: string
  CLIENT_REPORTS_GLOBAL_LIMIT_PER_HOUR?: string
  X402_LEDGER_SUPABASE_URL?: string
  X402_LEDGER_SUPABASE_ANON_KEY?: string
  // Signer for (exact, eip155:8453): a REMOTE service on the pay-invoice
  // side holds the funder key; this Worker never does (founder decision,
  // option A). Responses must come from FUNDER_WALLET or /sign answers 503
  // X402_SIGNER_NOT_CONFIGURED. Secret unset = Base signing off.
  //   X402_SIGN_SERVICE_URL (var, default https://agentapi.rozo.ai/sign-x402)
  //   wrangler secret put X402_SIGN_SHARED_SECRET
  X402_SIGN_SERVICE_URL?: string
  X402_SIGN_SHARED_SECRET?: string
  // Signer for (exact, solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp): base58
  // 64-byte keypair; must derive to X402_SOLANA_FUNDER_ADDRESS (public var).
  //   wrangler secret put X402_SOLANA_FUNDER_SECRET_KEY
  X402_SOLANA_FUNDER_SECRET_KEY?: string
  X402_SOLANA_FUNDER_ADDRESS?: string
  // Optional keyed Solana RPC (mint + blockhash). Default: public mainnet.
  X402_SOLANA_RPC_URL?: string
  // Intents API key bound to app merchant_x402_topup (top-up orders).
  //   wrangler secret put ROZO_X402_TOPUP_API_KEY
  ROZO_X402_TOPUP_API_KEY?: string
  // Base USDC receiver for top-ups. Default: FUNDER_WALLET (T1 while
  // FUNDER_TIERS_ENABLED="true").
  X402_TOPUP_RECEIVER?: string

  // Tiered Base USDC funder wallets (src/funder-address.ts, rules in
  // src/funder-tiers.ts). Only the exact string "true" enables them; anything
  // else keeps the single legacy funder. Plain [vars] (public addresses).
  FUNDER_TIERS_ENABLED?: string
  FUNDER_T1_ADDRESS?: string
  FUNDER_T2_ADDRESS?: string
  FUNDER_T3A_ADDRESS?: string
  FUNDER_T3B_ADDRESS?: string
  // Phase 2a: exactly "legacy" = T3A / T3B served by the legacy funder.
  FUNDER_T3_BACKEND?: string
  // Order-backed T2 boundary in USD (exclusive): Coinbase / TRON-TON alpha
  // orders below it -> T2, at or above -> T3A. Unset or invalid = "200".
  // No-order payments (coupon, UPI, admin pay) keep a fixed $200.
  FUNDER_T2_MAX_USD?: string

  // Stuck-order Intercom tickets (utils/intercom-ticket.ts). The token is a
  // private-app token with only "Write tickets"; set via
  // `wrangler secret put INTERCOM_TICKET_TOKEN`. Unset → tickets are skipped,
  // DingTalk alerts are unaffected. Type and contact ids are plain [vars].
  INTERCOM_TICKET_TOKEN?: string
  INTERCOM_TICKET_TYPE_ID?: string
  INTERCOM_TICKET_CONTACT_ID?: string

  // Stripe Crypto fulfillment: URL of the pay-invoice edge function that owns
  // the (fail-closed, disabled-by-default) Stripe Permit signing branch.
  // Defaults to the same agentapi/pay-invoice endpoint the Coinbase path uses;
  // override to the direct Supabase function URL at deploy time without a code
  // change. Set via: wrangler secret put STRIPE_PAY_INVOICE_URL
  STRIPE_PAY_INVOICE_URL?: string

  // Invoice capability encryption (design §6). AES-256-GCM key (base64 of 32
  // bytes) used to encrypt the replayable Stripe pay URL at rest in the
  // fulfillment record. REQUIRED for Stripe fulfillment: seeding fails closed
  // (refuses to store a plaintext fallback) when this is unset.
  // Set via: wrangler secret put INVOICE_CAPABILITY_ENCRYPTION_KEY
  INVOICE_CAPABILITY_ENCRYPTION_KEY?: string
  // Optional key rotation: a previous key kept available for DECRYPT only, so
  // records sealed before a rotation stay readable. New records always use the
  // current key. Set both the material and its id together.
  INVOICE_CAPABILITY_ENCRYPTION_KEY_PREVIOUS?: string
  INVOICE_CAPABILITY_KEY_ID_PREVIOUS?: string
  // Key id stamped into new capability blobs (default "v1"). Bump on rotation.
  INVOICE_CAPABILITY_KEY_ID?: string

  // ---- UPI invoice payment (MuggleLink → router, server-to-server) ------
  // Shared secret with MuggleLink for POST /api/invoice/resolve,
  // POST /api/invoice/verified-pay-in and GET /api/invoice/fulfillment/*.
  // Sent as X-Internal-Key, and also the HMAC key for the verified-pay-in
  // body signature (X-Signature) and for quote_id. Min 16 chars; unset ⇒ every
  // /api/invoice/* route answers 503 (feature inert). Deliberately its own
  // secret: it must be rotatable without touching PAYINVOICE_ADMIN_SECRET.
  // Set via: wrangler secret put UPI_INTERNAL_KEY
  UPI_INTERNAL_KEY?: string
  // CSV of providers the UPI channel may settle: coinbase_v1, coinbase_v3,
  // stripe_crypto. Unset/empty ⇒ nothing is payable over UPI (fail closed).
  // Plain var in wrangler.toml. See routes/upi-invoice.ts.
  UPI_PROVIDERS_ENABLED?: string
  // Minimum seconds of validity an invoice must have left at resolve time to
  // be reported payable over UPI. Default 900. Plain var.
  UPI_MIN_VALIDITY_S?: string
  // ---- UPI rewards: POST /api/invoice/verified-funding (v2) -------------
  // Master switch for v2. Exactly "true" enables it; anything else refuses
  // every new v2 order with a persistent pre-execution refusal (fail closed).
  // Set as a Worker secret (wrangler secret put), not in wrangler.toml.
  // See routes/upi-invoice.ts.
  UPI_VERIFIED_FUNDING_V2_ENABLED?: string
  // Optional per-order ceiling on reward credit spent through v2, in
  // micro-USD (decimal integer string). Unset ⇒ no extra ceiling (same
  // limits as v1). Setting it is an operator lever, not a launch gate.
  UPI_V2_MAX_CREDIT_MICRO?: string
  // MuggleLink origin for the internal merchant-approval check
  // (POST /api/internal/rewards/verify-invoice-approval), https only. Unset ⇒
  // approval is unavailable and credit orders stay queued; that queue path and
  // the cron self-check (checkUpiV2Config) both alert. Set as a Worker secret
  // (wrangler secret put), not in wrangler.toml.
  UPI_MUGGLELINK_BASE_URL?: string

  // Caller-side daily-spend cap for Stripe fulfillment, in whole USD (e.g.
  // "200"). The webhook reserves against this ledger BEFORE calling pay-invoice
  // (defence in depth — pay-invoice enforces its own fail-closed cap too).
  // quote-invoice and create-invoice also refuse a Stripe invoice that would
  // not fit today's remaining allowance (advisory, no reservation). Defaults
  // to $120 when unset (equal to the signer cap). Not set in production: the
  // Worker is at the 128 text binding limit.
  STRIPE_FULFILLMENT_DAILY_CAP_USD?: string
  // Daily cap (USD) for the Coinbase settle path's own spend ledger
  // (coinbase-daily-spent:<UTC day>, webhook.ts settleCoinbaseEvent). Unset =
  // record-only: settlements are counted but never refused. There is no code
  // default because the Stripe $120 default would block normal Coinbase
  // volume.
  COINBASE_SETTLE_DAILY_CAP_USD?: string

  // ── Coupon abuse protection (design: ainative 20260722-mpprouter-coupon-
  //    claim-security.md) ──
  //
  // MPPRouter-specific D1 database holding the historical, redacted security
  // audit of every /coupon/redeem outcome. Bound via [[d1_databases]] in
  // wrangler.toml. NOT the Rozo Intents Supabase. Optional so a staged rollout
  // can deploy the code before provisioning the DB (audit becomes a no-op).
  COUPON_SECURITY_DB?: D1Database

  // HMAC key for checkout post-payment feedback submission tokens
  // (routes/checkout-feedback.ts). create-invoice returns feedbackToken =
  // HMAC(key, rozoPaymentId); the feedback endpoint requires it. Unset = the
  // feature is off (no token issued, endpoint answers 503).
  CHECKOUT_FEEDBACK_TOKEN_SECRET?: string

  // Per-provider service-quality metrics: one row per paid upstream call
  // (src/services/route-metrics.ts). Separate database from
  // COUPON_SECURITY_DB because that one carries a strict redaction
  // invariant for payment forensics, while this one is published as-is on
  // the public service pages — mixing them would put a public reader one
  // JOIN away from the audit trail. Optional so a staged rollout can ship
  // the code before the database exists (metrics become a no-op).
  ROUTE_METRICS_DB?: D1Database

  // HMAC-SHA-256 key for the coupon audit digests (code_hash / payment_id_hash
  // / pair_hash / ip_prefix_hash). The 8-digit code space is enumerable, so a
  // plain hash would be reversible offline — this keyed digest is not. REQUIRED
  // for /coupon/redeem (fails closed when unset). Rotating it severs
  // correlation to older audit rows. Set via: wrangler secret put COUPON_HASH_SECRET
  COUPON_HASH_SECRET?: string

  // ── Partner platform (routes/partner-*.ts, partner-ui/) ──────────────────
  //
  // HMAC key for the partner session cookie. Auth FAILS CLOSED when unset, so
  // the partner backend is inert until this secret exists — which is the
  // behaviour we want if it is ever lost or not yet provisioned.
  // Set via: wrangler secret put PARTNER_SESSION_SECRET
  PARTNER_SESSION_SECRET?: string

  // Contact handle shown to partners on the explainer page ("需要充值？联系我们").
  // Plain config, not a secret; safe in wrangler.toml [vars].
  PARTNER_CONTACT?: string

  // Kill switch for the whole partner surface, mirroring COUPON_ENDPOINT_ENABLED.
  // Anything other than "true" makes every /partner* path 404, so the feature
  // can be pulled without a rollback deploy.
  PARTNER_ENDPOINT_ENABLED?: string
  // Public PostHog project key (phc_) for the partner pages. Unset => the pages
  // load no analytics script at all.
  PARTNER_POSTHOG_KEY?: string

  // Cloudflare Turnstile secret key for server-side siteverify on /coupon/redeem.
  // When unset, Turnstile is skipped (staged rollout before the widget is wired
  // on the frontend). Set via: wrangler secret put TURNSTILE_SECRET
  TURNSTILE_SECRET?: string
  // Optional expected hostname to pin verified tokens to (e.g. "open.rozo.ai").
  // Set via: wrangler secret put TURNSTILE_HOSTNAME
  TURNSTILE_HOSTNAME?: string

  // ── Provider self-serve onboarding (routes/providers.ts) ─────────────────
  //
  // Kill switch for the whole /v1/providers/* surface, mirroring
  // COUPON_ENDPOINT_ENABLED / PARTNER_ENDPOINT_ENABLED. Anything other than
  // "true" makes every provider path 404. Default OFF: this is the one
  // surface where an unauthenticated caller can cause the router to sign a
  // payment, so it does not come up merely because the code shipped.
  PROVIDERS_ENDPOINT_ENABLED?: string

  // Stellar secret for the wallet that pays the real-money verification
  // call (gate 2). A DEDICATED, low-balance wallet — never the router pool
  // and never the gas sponsor: this key signs payments to addresses that
  // strangers supplied minutes earlier, so its blast radius must be its own
  // balance. Per-call and per-day caps live in
  // services/provider-verification.ts. Unset ⇒ the gate reports
  // `gate_unavailable` and registrations stay pending (fails closed).
  // Set via: wrangler secret put PROVIDER_VERIFY_STELLAR_SECRET
  PROVIDER_VERIFY_STELLAR_SECRET?: string
  // Key-encryption key for hosted providers' origin credentials
  // (services/provider-hosting.ts). Set via: wrangler secret put PROVIDER_HOSTING_KEK
  // Absent → hosted registration answers 503; nothing is stored in the clear.
  PROVIDER_HOSTING_KEK?: string
  // Hostname suffix hosted paywalls are served on. Default pay.mpprouter.dev.
  PROVIDER_HOSTED_SUFFIX?: string
  // Service binding to this same Worker, so verification of a hosted
  // route can reach the hosted hostname without a network round-trip to
  // ourselves (which the platform refuses). [[services]] in wrangler.toml.
  SELF?: Fetcher

  // Kill switch for POST /v1/providers/sponsor, which funds a new provider's
  // Stellar account reserve out of STELLAR_GAS_SECRET. Separate from
  // PROVIDERS_ENDPOINT_ENABLED because it spends XLM and the rest of the
  // surface does not. Default OFF.
  PROVIDER_SPONSOR_ENABLED?: string

  // Post published providers to mppscan.com/register. Default OFF so a new
  // environment does not announce itself to a third party on first run.
  MPPSCAN_REGISTER_ENABLED?: string
  // Optional bearer token for that registration, if MPPScan requires one.
  // Set via: wrangler secret put MPPSCAN_API_KEY
  MPPSCAN_API_KEY?: string
  // Optional generic partner-discovery adapter. A successful POST means only
  // submitted; discoverable is shown only when the partner returns both a
  // resource id and URL.
  PROVIDER_DISCOVERY_SUBMIT_URL?: string
  PROVIDER_DISCOVERY_API_KEY?: string
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    env = expandEnv(env) // ROUTER_CONFIG_JSON keys; individual bindings win.
    // mpprouter.rozo.ai only redirects to www.mpprouter.dev; nothing else runs.
    const vanity = vanityHostRedirect(request)
    if (vanity) return vanity
    if (request.method === 'OPTIONS') return handlePreflight(request)
    stellarRpcUrl(env) // Registers the key for scrubbing before any code can log it.
    const response = await scrubErrorResponse(await route(request, env, ctx))
    return withCors(request, response)
  },
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    env = expandEnv(env) // ROUTER_CONFIG_JSON keys; individual bindings win.
    stellarRpcUrl(env) // Registers the key for scrubbing before any code can log it.
    // Two crons (wrangler.toml). The 1-minute one runs ONLY the intents
    // warm-up trial; every job below stays on the 2-minute cron and must not
    // run more often (several assume that cadence). Any other cron value,
    // e.g. a manual dashboard trigger, runs the regular jobs as before.
    if (controller.cron === INTENTS_WARMUP_CRON) {
      ctx.waitUntil(warmIntentsPaymentApi(env))
      return
    }
    ctx.waitUntil(scheduleGiftCards(env))
    ctx.waitUntil(reconcileAsyncRefunds(env))
    // stellar.x402 rows whose settlement outcome was unknown when the request
    // ended. Read-only on chain; no RPC calls when nothing is open.
    ctx.waitUntil(resolveOpenX402Settlements(env))
    // Stripe Crypto: confirm in-flight settlements against the live session
    // (the webhook request that started them may have been cut off by the
    // sender's 10s timeout). Read-only towards Stripe; never signs.
    ctx.waitUntil(sweepInFlightStripeRecords(env))
    // Stripe Crypto: records parked in manual_review (session 410 while the
    // settlement was in flight) are closed from the chain once Stripe's own
    // relayer pull of the invoice amount is found. Read-only; never signs.
    ctx.waitUntil(sweepManualReviewOnchain(env))
    // Coinbase: resolve `paying` / `capture_pending` / `pay_invoice_unknown`
    // records from Coinbase,
    // alert on payouts that never reached pay-invoice, and report delivery to
    // Rozo. Reads Coinbase only; never calls pay-invoice.
    ctx.waitUntil(sweepCoinbaseFulfillments(env))
    // ROZO Referral B3: held subsidy reservations and pending record-outcome.
    // Pay flag off (the default): nothing runs, no outbound call.
    if (referralSubsidyEnabled(env)) ctx.waitUntil(sweepGuests(env, loadGuestPayment))
    if (referralSubsidyEnabled(env)) ctx.waitUntil(sweepHeldSubsidyReservations(env, { olderThanMs: 15 * 60_000, limit: 20 }))
    // Bitrefill funder model: resolve `paying` / `pay_invoice_unknown` (and
    // re-read manual_review records that came from an unknown outcome) from
    // USDC.authorizationState(funder, nonce), and report delivery. Never sends
    // directly; a bounded re-drive of a deferred payout runs the full settle
    // path (allowlist, exec gate, paying-before-call).
    ctx.waitUntil(sweepBitrefillFulfillments(env))
    // Celo-sourced settlements the Celo finality gate deferred (celo-retry.ts):
    // re-run the normal settle path (gate, claim, exec gate) every few minutes
    // for up to 3 hours, then alert. Own queue and own per-run limit; no-op
    // (one DO scan) when the queue is empty. Never calls pay-invoice itself.
    ctx.waitUntil(sweepCeloRetries(env))
    // XMR Beta open-order watch (xmr-beta-watch.ts): alerting only. Polls at
    // most 5 open orders per tick, each at most every 10 minutes, read-only at
    // the provider; never throws. No-op in XMR_BETA_MODE "off".
    ctx.waitUntil(sweepXmrOpenOrders(env))
    // One-time backfill of the pay-URL → session index for records created
    // before the index existed (bounded per run; no-op once caught up).
    ctx.waitUntil(sweepStripeSessionIndex(env))
    // Option A online settlement: collect spent channel funds to the collector
    // before users can unilaterally refund. No-op unless the channel playground
    // is enabled AND the collector signer secret is set.
    ctx.waitUntil(settlePlaygroundChannels(env))
    // Gas sponsor low-balance watch (threat DoS.3.R.1, Stellar side). Alerts on
    // state TRANSITION only — this cron runs every 2 minutes, so a level-based
    // check would re-send the same warning 720 times a day.
    ctx.waitUntil(watchGasSponsor(env))
    // Base USDC funder low-balance / sudden-drop watch. Replaces the launchd
    // job that ran on two laptops and double-sent every alert.
    ctx.waitUntil(watchFunderBalance(env))
    // Tempo session channel low-deposit watch (router -> merchant). Reads the
    // on-chain deposit, not the KV figure; see src/utils/tempo-channel-watch.ts.
    ctx.waitUntil(watchTempoChannels(env))
    // x402 payer jobs (src/x402payer/reconcile.ts): every 10 min, check
    // expired Base credentials on chain (the refund itself is pg_cron in the
    // Intents DB) and alert reversed top-ups; hourly, funder vs ledger
    // liability. Each swallows its own errors like the watches above.
    {
      // Base x402 wallet: FUNDER_WALLET, or T1 while FUNDER_TIERS_ENABLED is
      // on (null = T1 not configured: the liability reconcile is skipped
      // rather than compared against another wallet).
      const x402Funder = x402BaseFunder(env)
      const x402Jobs = {
        kv: env.MPP_STORE,
        ledger: supabaseLedger(env),
        alertEnv: env,
        baseRpcUrl: env.BASE_RPC_URL,
        funder: x402Funder ?? FUNDER_WALLET,
      }
      ctx.waitUntil(runX402Ops(x402Jobs).then(() => undefined, (err) => {
        console.warn(`[x402-ops] skipped: ${(err as Error).message}`)
      }))
      if (x402Funder) {
        ctx.waitUntil(reconcileX402Payer(x402Jobs).then(() => undefined, (err) => {
          console.warn(`[x402-reconcile] skipped: ${(err as Error).message}`)
        }))
      } else {
        console.warn('[x402-reconcile] skipped: funder T1 not configured')
      }
    }
    // UPI rewards (v2) config self-check: v2 on but the merchant approval
    // check cannot run → alert (KV-deduped to once per 6h). Never throws.
    ctx.waitUntil(checkUpiV2Config(env))
    // Checkout feedback → Feishu queue (retries, quiet hours, dedup by id).
    ctx.waitUntil(drainCheckoutFeedbackNotifications(env))
    // Free 402 probes only. Scheduled health monitoring never spends money.
    // Serialize these because both merge advisory fields into provider rows.
    ctx.waitUntil((async () => {
      await monitorPublishedProviders(env)
      await retryPartnerDiscoveries(env)
    })())
  },
}

/**
 * Funder wallet watch. Samples every 15 minutes (gated in KV), alerts on band
 * transitions and sudden drops. Swallows its own errors for the same reason as
 * `watchGasSponsor`: it must never take the shared cron down with it.
 */
async function watchFunderBalance(env: Env): Promise<void> {
  try {
    if (!alertSinkConfigured(env)) {
      console.warn('[funder-balance-watch] no alert channel configured — funder wallet is NOT being monitored')
      return
    }
    // Flag off: exactly the legacy funder with the legacy state key. Flag on
    // (FUNDER_TIERS_ENABLED="true"): every tier wallet, own state and bands.
    for (const w of configuredFunderWallets(env)) {
      if (!w.address) {
        console.warn(`[funder-balance-watch] funder ${w.tier} not configured (${w.reason}): not monitored`)
        continue
      }
      const tier = w.tier === 'legacy' ? null : w.tier
      const result = await checkFunderBalance({
        kv: env.MPP_STORE,
        address: w.address,
        rpcUrl: env.BASE_RPC_URL,
        ...(tier ? { stateKey: watchStateKey(tier), profile: FUNDER_TIER_WATCH_PROFILES[tier] } : {}),
      })
      if (!result) continue
      // Commit only if every message was confirmed delivered; otherwise the
      // next tick re-decides from the old state and sends again.
      let delivered = true
      for (const message of result.messages) {
        if (!(await sendAlert(env, redactForAlert(message)))) {
          delivered = false
          break
        }
      }
      if (delivered) await result.commit()
    }
  } catch (err) {
    console.warn(`[funder-balance-watch] skipped: ${(err as Error).message}`)
  }
}

/**
 * Tempo session channel low-deposit watch. Same contract as the watches
 * around it: never throws, commits state only after confirmed delivery.
 */
async function watchTempoChannels(env: Env): Promise<void> {
  try {
    if (!alertSinkConfigured(env)) {
      console.warn('[tempo-channel-watch] no alert channel configured — Tempo channels are NOT being monitored')
      return
    }
    const result = await checkTempoChannels({
      kv: env.MPP_STORE as any,
      readStates: precompileStateReader(getTempoClient(env.TEMPO_RPC_URL, env.TEMPO_RPC_URL_PRIMARY)),
      routerSigner: env.TEMPO_ROUTER_PRIVATE_KEY
        ? privateKeyToAccount(env.TEMPO_ROUTER_PRIVATE_KEY as `0x${string}`).address
        : env.TEMPO_ROUTER_ADDRESS ?? null,
    })
    if (!result) return
    for (const message of result.messages) {
      if (!(await sendAlert(env, redactForAlert(message)))) return
    }
    await result.commit()
  } catch (err) {
    console.warn(`[tempo-channel-watch] skipped: ${(err as Error).message}`)
  }
}

/**
 * Gas sponsor low-balance watch.
 *
 * Deliberately on the cron rather than the request path, unlike the Tempo pool
 * check: the Tempo balance is consulted per request because it decides whether
 * that request can be served, whereas the gas sponsor funds no user-facing
 * quote and would only add a Horizon round-trip to every proxied call.
 *
 * Swallows its own errors. A monitor that can break the cron it rides on takes
 * down refund reconciliation and channel settlement with it — strictly worse
 * than the gap it was added to close.
 */
async function watchGasSponsor(env: Env): Promise<void> {
  try {
    if (!alertSinkConfigured(env)) {
      // No alert channel means this monitor cannot do its job. Say so in the
      // log rather than returning silently: a monitor that is quiet because it
      // is disabled looks identical to a monitor that is quiet because all is
      // well, and that is the failure this whole change exists to remove.
      console.warn('[gas-sponsor-watch] no alert channel configured — gas sponsor is NOT being monitored')
      return
    }

    const result = await checkGasSponsor({
      kv: env.MPP_STORE,
      horizonUrl: env.PLAYGROUND_HORIZON_URL ?? 'https://horizon.stellar.org',
      address: env.STELLAR_GAS_PUBLIC,
    })
    if (!result) return

    // Only a confirmed delivery may be recorded; otherwise retry next tick.
    if (!(await sendAlert(env, redactForAlert(result.message)))) return

    // Commit only after the alert has gone out. If the send throws we fall to
    // the catch below WITHOUT recording the new state, so the next tick sees
    // the same transition and tries again. Recording first would have deduped
    // every later attempt and left the monitor permanently silent.
    await result.commit()
  } catch (err) {
    console.warn(`[gas-sponsor-watch] skipped: ${(err as Error).message}`)
  }
}

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)

    try {
      if (url.pathname.startsWith('/v1/gift-cards/')) return await giftRoute(request, env)
      // Force HTTPS on the partner hostname, before anything else runs.
      //
      // Typing a bare hostname into a browser goes to http:// first, and this
      // Worker was happily answering: the full login page, password field and
      // all, in plaintext. Three problems at once — the browser says "not
      // secure", a submitted password crosses the network in the clear, and the
      // session cookie is `Secure` so it is never set, meaning the login
      // silently fails anyway.
      //
      // 301 rather than 302: this one really is permanent, and the permanent
      // form is what browsers remember so the insecure hop stops happening.
      //
      // The durable fix is "Always Use HTTPS" at the zone level, which stops
      // the plaintext request before it reaches a Worker at all. This is the
      // belt that does not depend on that setting staying on.
      //
      // Deliberately NOT applied to apiserver.mpprouter.dev: a 301 turns a POST
      // into a GET in some clients, and that hostname has existing integrators
      // whose requests must not be silently mangled.
      if (url.hostname === 'coupon.rozo.ai' && url.protocol === 'http:') {
        const secure = new URL(url.toString())
        secure.protocol = 'https:'
        return Response.redirect(secure.toString(), 301)
      }

      // `<id>.pay.mpprouter.dev` — a router-hosted paywall for a provider
      // without one of its own. Every path on such a hostname is a paid
      // route (or 404 from the proxy); nothing else this Worker serves is
      // reachable there. See services/provider-hosting.ts.
      if (hostedProviderIdFor(env, url.hostname)) {
        return handleProxy(request, env, ctx)
      }

      // coupon.rozo.ai is the partner-facing hostname, not an API endpoint.
      // Landing on its root should not show the router's index page — the
      // people who type this domain are partners looking for the backend.
      //
      // 302, not 301: a permanent redirect gets cached hard by browsers and
      // is painful to walk back if this hostname ever fronts something else.
      // Scoped to the bare root so every /partner* path (and anything else
      // reached on this hostname) keeps behaving exactly as before.
      if (url.hostname === 'coupon.rozo.ai' && (url.pathname === '/' || url.pathname === '')) {
        return Response.redirect(new URL('/partner', url).toString(), 302)
      }

      if (url.pathname === '/health') {
        return handleHealth(env)
      }

      if (url.pathname === '/llms.txt') {
        return handleLlmsTxt(env)
      }

      if (url.pathname === '/openapi.json') {
        return handleOpenApi()
      }

      if (url.pathname === '/.well-known/ai-plugin.json') {
        return handleAiPlugin()
      }
      if (url.pathname === '/.well-known/x402') {
        return handleX402WellKnown(env)
      }

      if (url.pathname === '/services' || url.pathname === '/v1/services/catalog') {
        return handleServices(env)
      }

      // Quality-based selection between provider routes sharing a declared
      // capability, and the list of declarable capabilities. Both read-only.
      if (url.pathname === '/v1/services/select' && request.method === 'GET') {
        return handleServiceSelect(request, env)
      }
      if (url.pathname === '/v1/services/capabilities' && request.method === 'GET') {
        return handleCapabilities()
      }
      if (url.pathname === '/v1/services/search') {
        return handleSearch(url, env)
      }

      if (url.pathname === '/v1/models' && request.method === 'GET') {
        return handleModels()
      }
      if (url.pathname === '/v1/chat/completions') {
        return handleChatCompletions(request, env, ctx)
      }
      if (url.pathname === '/v1/usage/logs' && request.method === 'GET') {
        return handleUsageLogs(request, env)
      }
      if (url.pathname === '/v1/usage/activity' && request.method === 'GET') {
        return handleUsageActivity(request, env)
      }
      if (url.pathname === '/usage' && request.method === 'GET') {
        return handleUsageDashboard()
      }

      // Buyer's own LLM usage (tokens, models) for the x402 dashboard. Gated
      // on the dashboard session JWT (PORTAL_SESSION_SECRET); see routes/me.ts.
      if (url.pathname === '/v1/me/ledger' && request.method === 'GET') {
        return handleMeLedger(request, env)
      }
      if (url.pathname === '/v1/me/usage' && request.method === 'GET') {
        return handleMeUsage(request, env)
      }
      if (url.pathname === '/v1/me/sessions' && request.method === 'GET') {
        return handleMeSessions(request, env)
      }

      // Public settlement ledger. Unauthenticated and read-only by design —
      // it is the evidence behind the "all visible on the ledger" claim, so
      // requiring a key would defeat its purpose. Rate limited to 1 req/s
      // per IP inside the handler.
      if (url.pathname === '/v1/ledger' && request.method === 'GET') {
        return handleLedger(request, env)
      }

      if (url.pathname === '/x402/supported') {
        return handleX402Supported(env)
      }

      // x402 PAYER (we sign x402 payments for agents from a prepaid balance).
      // Not the x402 SERVER branch above. Switch: app_config.X402_PAYER.
      // Agent Checkout spend requests (src/agent-checkout/routes.ts). 404 unless
      // AC_REQUESTS_ENABLED=true. No route here moves money.
      if (url.pathname === CLIENT_REPORT_PATH) {
        return handleClientReport(request, env, ctx)
      }

      if (url.pathname.startsWith(AC_PREFIX)) {
        const res = await handleAgentCheckout(request, env)
        if (res) return res
      }

      if (X402_PATHS.has(url.pathname)) {
        const res = await handleX402Payer(request, env)
        if (res) return res
      }

      // ---- Playground: self-serve prepaid demo sessions ------------------
      // Purpose-built endpoints, deliberately NOT part of the paid proxy —
      // see the header of src/routes/playground.ts. Every one of these is
      // gated on PLAYGROUND_ENABLED === 'true' inside the handler and 404s
      // otherwise, so the whole family can be pulled with one var flip.
      // `/v1/playground/*` does not collide with the `/v1/services/`
      // catch-all further down.
      if (url.pathname === '/v1/playground/config' && request.method === 'GET') {
        return handlePlaygroundConfig(env, url.origin)
      }
      if (url.pathname === '/v1/playground/session/intent' && request.method === 'POST') {
        return handlePlaygroundIntent(request, env)
      }
      if (url.pathname === '/v1/playground/session/open' && request.method === 'POST') {
        return handlePlaygroundOpen(request, env)
      }
      if (url.pathname === '/v1/playground/session' && request.method === 'GET') {
        return handlePlaygroundSession(request, env)
      }
      if (url.pathname === '/v1/playground/chat' && request.method === 'POST') {
        return handlePlaygroundChat(request, env)
      }
      if (url.pathname === '/v1/playground/blend-activity' && request.method === 'POST') {
        return handlePlaygroundBlendActivity(request, env)
      }
      if (url.pathname === '/v1/playground/tx-decode' && request.method === 'POST') {
        return handlePlaygroundTxDecode(request, env)
      }
      // Operator-only solvency read for scripts/admin/playground-recon.ts.
      // 404s unless PLAYGROUND_RECON_TOKEN is configured AND presented.
      if (url.pathname === '/v1/playground/admin/totals' && request.method === 'GET') {
        return handlePlaygroundAdminTotals(request, env)
      }

      // ---- Non-custodial channel playground (Stellar payment channel) ----
      // Built ALONGSIDE the custodial routes above; every one 404s unless
      // PLAYGROUND_CHANNEL_ENABLED === 'true'. Cutover + removal of the
      // custodial path happens in a later step. See routes/playground-channel.ts.
      if (url.pathname === '/v1/playground/channel/register' && request.method === 'POST') {
        return handleChannelRegister(request, env)
      }
      if (url.pathname === '/v1/playground/channel/chat' && request.method === 'POST') {
        return handleChannelChat(request, env)
      }
      if (url.pathname === '/v1/playground/channel/blend-activity' && request.method === 'POST') {
        return handleChannelBlendActivity(request, env)
      }
      if (url.pathname === '/v1/playground/channel/tx-decode' && request.method === 'POST') {
        return handleChannelTxDecode(request, env)
      }

      const refundStatusMatch = url.pathname.match(/^\/v1\/refunds\/([0-9a-f-]{36})$/)
      if (refundStatusMatch && request.method === 'GET') {
        return handleRefundStatus(env, refundStatusMatch[1])
      }

      if (url.pathname.startsWith('/admin/refunds/')) {
        return handleRefundAdmin(request, env, url)
      }

      if (url.pathname === '/admin/pay-invoice') {
        if (env.ADMIN_ENDPOINT_ENABLED === 'true') {
          return handleAdminPayInvoice(request, env)
        }
        return new Response(JSON.stringify({ error: 'Not found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        })
      }

      // One-time migration: seed absent DO keys from KV-captured values.
      // Non-destructive — DO /seed never overwrites an existing key.
      // Gated by x-admin-secret (same as /admin/pay-invoice).
      if (url.pathname === '/admin/seed-atomic-store') {
        return handleAdminSeedStore(request, env)
      }

      // Human resolution of a Stripe fulfillment record parked in
      // manual_review (evidence + tx hash recorded on the record; monotonic).
      // Gated by x-admin-secret. See routes/stripe-fulfillment-admin.ts.
      if (url.pathname === '/admin/stripe-fulfillment/resolve') {
        return handleStripeFulfillmentResolve(request, env)
      }
      // Re-drive a provider_submitted_ambiguous Stripe record now (live Stripe
      // state must still prove nothing was purchased). Same gate; see
      // routes/stripe-fulfillment-admin.ts.
      if (url.pathname === '/admin/stripe-fulfillment/retry') {
        return handleStripeFulfillmentRetry(request, env)
      }

      // Manual re-pay escape hatch for the Coinbase execution gate: verifies
      // Coinbase is NOT settled, records who/why, then clears the gate. Pays
      // nothing. Gated by x-admin-secret. See routes/coinbase-exec-gate-admin.ts.
      if (url.pathname === '/admin/coinbase-exec-gate/clear') {
        return handleCoinbaseExecGateClear(request, env)
      }

      // Approved re-pay of one stuck Coinbase invoice: atomic gate handover
      // plus the normal settle pay call, under its own credential
      // (x-approved-repay-secret). Off (404) by default. See
      // routes/coinbase-approved-repay.ts.
      if (url.pathname === '/admin/coinbase-approved-repay') {
        return handleApprovedRepay(request, env, ctx)
      }

      // Checkout emergency stop / resume / backlog replay. Gated by
      // x-admin-secret = CHECKOUT_CONTROL_SECRET. See routes/checkout-control-admin.ts.
      if (url.pathname === '/admin/checkout-control') {
        return handleCheckoutControl(request, env)
      }

      // Site notice banner for checkout.rozo.ai / upi.rozo.ai, same operator
      // secret. See routes/site-notice.ts.
      if (url.pathname === SITE_NOTICE_ADMIN_PATH) {
        return handleSiteNoticeAdmin(request, env)
      }

      // ── Partner platform ──────────────────────────────────────────────
      //
      // Pages and API are served from THIS worker on purpose: same-origin, so
      // the session cookie works without a proxy or third-party-cookie games.
      //
      // One gate covers pages and API together. A half-open surface (pages up,
      // API down, or vice versa) is worse than none — it looks usable and
      // fails at the point where money moves.
      if (url.pathname === '/partner' || url.pathname.startsWith('/partner/')) {
        // Build the response first, then stamp HSTS on whatever comes out.
        // Wrapping each `return` individually would work until someone adds a
        // branch and forgets — and the forgotten one is a page served without
        // the header, which is exactly the case that matters.
        const resp = await (async (): Promise<Response> => {
          if (env.PARTNER_ENDPOINT_ENABLED !== 'true') {
            return new Response(JSON.stringify({ error: 'Not found' }), {
              status: 404,
              headers: { 'Content-Type': 'application/json' },
            })
          }
          const uiOpts = { posthogKey: env.PARTNER_POSTHOG_KEY || undefined }

          // Pages
          if (url.pathname === '/partner' && request.method === 'GET') {
            return renderPartnerExplainerPage(uiOpts)
          }
          if (url.pathname === '/partner/app' && request.method === 'GET') {
            return renderPartnerAppPage(uiOpts)
          }

          // Auth
          if (url.pathname === '/partner/auth/login') return handlePartnerLogin(request, env)
          if (url.pathname === '/partner/auth/callback') {
            return handlePartnerAuthCallback(request, env)
          }

          // Session-scoped API. Every one of these resolves the partner from
          // the signed cookie; a partnerId is NEVER taken from the client.
          if (url.pathname === '/partner/me') return handlePartnerMe(request, env)
          if (url.pathname === '/partner/coupon/issue') {
            return handlePartnerIssueCoupon(request, env)
          }
          if (url.pathname === '/partner/coupons') return handlePartnerListCoupons(request, env)
          const voidMatch = url.pathname.match(/^\/partner\/coupon\/(\d{8}|\d{10})\/void$/)
          if (voidMatch) return handlePartnerVoidCoupon(request, env, voidMatch[1])

          return new Response(JSON.stringify({ error: 'Not found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          })
        })()

        // HSTS so a browser that has been here once never tries plaintext
        // again. No includeSubDomains: committing every rozo.ai subdomain to
        // HTTPS-only is not this feature's call to make.
        const out = new Response(resp.body, resp)
        out.headers.set('Strict-Transport-Security', 'max-age=31536000')
        return out
      }

      // Partner admin. Behind the same COUPON_ENDPOINT_ENABLED gate + ADMIN_TOKEN
      // as coupon issuance, because it is the same authority: minting a login
      // link or crediting a balance both create redeemable value.
      if (
        url.pathname === '/admin/partner/login-link' ||
        url.pathname === '/admin/partner/topup' ||
        url.pathname === '/admin/partner/status' ||
        url.pathname === '/admin/partner/api-key'
      ) {
        if (env.COUPON_ENDPOINT_ENABLED !== 'true') {
          return new Response(JSON.stringify({ error: 'Not found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        if (url.pathname === '/admin/partner/login-link') {
          return handleAdminPartnerLoginLink(request, env)
        }
        if (url.pathname === '/admin/partner/status') {
          return handleAdminPartnerStatus(request, env)
        }
        if (url.pathname === '/admin/partner/api-key') {
          return handleAdminPartnerApiKey(request, env)
        }
        return handleAdminPartnerTopup(request, env)
      }

      // Coupon redemption layer (routes/coupon.ts). Public redeem/status
      // are brute-force-hardened (uniform errors + DO-backed rate limits);
      // admin issue/resolve/get sit behind their own COUPON_ENDPOINT_ENABLED
      // gate (NOT ADMIN_ENDPOINT_ENABLED, which stays off in production)
      // plus the ADMIN_TOKEN secret.
      if (url.pathname === '/coupon/redeem') {
        return handleRedeemCoupon(request, env)
      }
      // NOTE: the public GET /coupon/status endpoint was REMOVED (design
      // 20260722): a status-by-code probe is a brute-force oracle for the
      // 8-digit space (it leaked amount/existence/expiry/used). The redeem POST
      // now returns terminal status inline, and operators use /admin/coupon/get.
      if (
        url.pathname === '/admin/coupon/issue' ||
        url.pathname === '/admin/coupon/resolve' ||
        url.pathname === '/admin/coupon/get' ||
        url.pathname === '/admin/coupon/circuit/reopen'
      ) {
        if (env.COUPON_ENDPOINT_ENABLED !== 'true') {
          return new Response(JSON.stringify({ error: 'Not found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        if (url.pathname === '/admin/coupon/issue') return handleIssueCoupon(request, env)
        if (url.pathname === '/admin/coupon/resolve') return handleResolveCoupon(request, env)
        if (url.pathname === '/admin/coupon/circuit/reopen') return handleReopenCircuit(request, env)
        return handleAdminGetCoupon(request, env)
      }

      // Public quote-invoice endpoint — mirrors pay-invoice input contract but
      // returns the amount quote without charging. Exposed alongside pay-invoice
      // so clients can self-quote before committing to payment.
      if (url.pathname === '/v1/services/rozo-agent-api/quote-invoice') {
        return handleQuoteInvoice(request, env)
      }

      // Read-only existing order for a payment link (advisory; create-invoice
      // remains the gate). Kept off quote-invoice so the quote stays fast.
      if (url.pathname === EXISTING_ORDER_PATH) {
        return handleExistingOrder(request, env)
      }

      // Public banner text for checkout.rozo.ai / upi.rozo.ai (read-only).
      if (url.pathname === SITE_NOTICE_PATH) {
        return handleSiteNotice(request, env)
      }

      // TRON / TON fixed-address pay-in alpha (off unless rozo-intents-api
      // turns it on for merchant_openrouter). The order key is the Coinbase
      // invoice id, derived server side, so coin switches reuse one order.
      if (url.pathname === TRON_TON_ALPHA_CAPABILITY_PATH) {
        return handleTronTonAlphaCapability(request, env)
      }
      if (url.pathname === TRON_TON_ALPHA_OPTION_PATH) {
        const note: CreateFailureNote = {}
        const res = await handleTronTonAlphaOption(request, env, note)
        scheduleCreateFailureAlert(env, ctx, 'tron-ton-alpha', res, note)
        return res
      }

      // XMR Beta (third-party XMR swap into the link's ordinary Rozo order).
      // quote and order are off unless XMR_BETA_MODE is "on"; status
      // always answers for orders already created.
      if (url.pathname === XMR_BETA_QUOTE_PATH) return handleXmrBetaQuote(request, env, ctx)
      if (url.pathname === XMR_BETA_ORDER_PATH) return handleXmrBetaOrder(request, env, ctx)
      if (url.pathname === XMR_BETA_STATUS_PATH) return handleXmrBetaStatus(request, env)
      // Read-only list of watched XMR orders (ids and ages only), USAGE_READ_TOKEN.
      if (url.pathname === XMR_BETA_ADMIN_OPEN_PATH) return handleXmrBetaAdminOpen(request, env, usageReadAuthorized)

      // Public create-invoice endpoint — quotes a Coinbase Payment Link,
      // applies the router's discount (max $5 off, capped at ~4.76%), and
      // creates a Rozo intent so the caller can pay the discounted amount.
      if (url.pathname === '/v1/services/rozo-agent-api/create-invoice') {
        return withFeedbackToken(
          await withAgentCheckoutLink(request, env, ctx, (req) => handleCreateInvoice(req, env, ctx)),
          env,
        )
      }

      // Optional post-payment feedback from checkout.rozo.ai: one free-text
      // answer per settled order, saved to D1 and queued for Feishu.
      if (url.pathname === FEEDBACK_PATH) {
        return handleCheckoutFeedback(request, env, ctx)
      }

      // Rozo webhook receiver — verifies HMAC, dedupes by event_id,
      // checks funder balance, triggers agentapi/pay-invoice to settle
      // the underlying Coinbase Payment Link.
      if (url.pathname === '/v1/services/rozo-agent-api/webhook') {
        return handleRozoWebhook(request, env, ctx)
      }

      // Public invoice status — accepts pl_* or Rozo paymentId, returns
      // caller-safe state (router KV + Rozo reconciliation).
      if (url.pathname === '/v1/services/rozo-agent-api/invoice-status') {
        return handleInvoiceStatus(request, env)
      }

      // Public read-only invoice detail — resolves a Coinbase or Stripe
      // invoice URL to normalized, non-secret merchant/amount/state data.
      // Moves no money; rate-limited per-IP and per-session.
      if (url.pathname === '/v1/services/rozo-agent-api/invoice-details') {
        return handleInvoiceDetails(request, env)
      }

      // UPI invoice payment — internal, server-to-server with MuggleLink
      // (X-Internal-Key). Resolve a pasted invoice, accept a verified UPI
      // capture and settle the invoice through the existing executors, and
      // report fulfillment state. See routes/upi-invoice.ts.
      if (url.pathname === '/api/invoice/resolve') {
        return handleUpiResolve(request, env)
      }
      if (url.pathname === '/api/invoice/verified-pay-in') {
        return handleUpiVerifiedPayIn(request, env, { ctx })
      }
      if (url.pathname === '/api/invoice/verified-funding') {
        return handleUpiVerifiedFunding(request, env, { ctx })
      }
      const upiStatusMatch = url.pathname.match(/^\/api\/invoice\/fulfillment\/([^/]+)$/)
      if (upiStatusMatch) {
        return handleUpiFulfillmentStatus(request, env, upiStatusMatch[1])
      }

      // Public per-service statistics feed for the /stats page.
      if (url.pathname === '/v1/stats' && request.method === 'GET') {
        return handleStats(request, env)
      }

      // Public per-provider service-quality metrics. Must match BEFORE the
      // catch-all `/v1/services/*` proxy route below, or `metrics` would be
      // treated as an endpoint path on a service named `metrics`. GET-only
      // and unauthenticated by design: these numbers exist to be checked by
      // people who are not our customers.
      if (url.pathname === '/v1/services/metrics' && request.method === 'GET') {
        return handleAllServiceMetrics(env)
      }
      const serviceMetricsMatch = url.pathname.match(/^\/v1\/services\/([^/]+)\/metrics$/)
      if (serviceMetricsMatch && request.method === 'GET') {
        return handleServiceMetrics(env, serviceMetricsMatch[1])
      }

      // Async job polling — must match before the catch-all proxy route.
      // Challenge endpoint MUST come first (it's a longer suffix than the
      // base job-status path). Both are GET-only.
      const jobChallengeMatch = url.pathname.match(
        /^\/v1\/services\/([^/]+)\/jobs\/([^/]+)\/challenge$/,
      )
      if (jobChallengeMatch && request.method === 'GET') {
        return handleJobChallenge(request, env, jobChallengeMatch[1], jobChallengeMatch[2])
      }
      const jobMatch = url.pathname.match(/^\/v1\/services\/([^/]+)\/jobs\/([^/]+)$/)
      if (jobMatch && request.method === 'GET') {
        return handleJobStatus(request, env, jobMatch[1], jobMatch[2])
      }

      // Provider self-serve onboarding. The whole surface 404s unless
      // PROVIDERS_ENDPOINT_ENABLED === 'true' — a 404 rather than a 403, so
      // probing cannot tell an off deployment from one without the feature.
      if (url.pathname.startsWith('/v1/providers') && providersEnabled(env)) {
        if (url.pathname === '/v1/providers/check' && request.method === 'POST') {
          return handleProviderCheck(request, env)
        }
        if (url.pathname === '/v1/providers/domain/verify' && request.method === 'POST') {
          return handleProviderDomainVerify(request, env)
        }
        if (url.pathname === '/v1/providers/challenge' && request.method === 'GET') {
          return handleProviderChallenge(request, env)
        }
        if (url.pathname === '/v1/providers/register' && request.method === 'POST') {
          return handleProviderRegister(request, env)
        }
        if (url.pathname === '/v1/providers/verify' && request.method === 'POST') {
          return handleProviderVerify(request, env, ctx)
        }
        if (url.pathname === '/v1/providers/sponsor' && request.method === 'POST') {
          return handleProviderSponsor(request, env)
        }
        const providerMatch = url.pathname.match(/^\/v1\/providers\/([a-z0-9-]{3,32})$/)
        if (providerMatch && request.method === 'GET') {
          return handleProviderGet(env, providerMatch[1])
        }
        const verificationMatch = url.pathname.match(/^\/v1\/providers\/([a-z0-9-]{3,32})\/verification$/)
        if (verificationMatch && request.method === 'GET') {
          return handleProviderVerificationStatus(env, verificationMatch[1])
        }
        const dashboardMatch = url.pathname.match(/^\/v1\/providers\/([a-z0-9-]{3,32})\/dashboard$/)
        if (dashboardMatch && request.method === 'GET') {
          return handleProviderDashboard(request, env, dashboardMatch[1])
        }
      }

      if (url.pathname.startsWith('/v1/services/')) {
        return handleProxy(request, env, ctx)
      }

      // Gift purchase API (src/gift-cards/purchase-route.ts). null unless
      // GIFT_PURCHASE_API_ENABLED is "true": then the 404 below, as before.
      const purchase = await purchaseRoute(request, env)
      if (purchase) return purchase

      // Unknown path — return a real 404 (not a soft-404 with status 200) so
      // search engines do not treat stray URLs like /sitemap.xml as valid
      // pages. Body stays machine/human-readable and lists the real entry
      // points for discovery.
      return new Response(
        'MPP Router - Stellar + x402 Payment Proxy\n\n' +
        'Not found: ' + url.pathname + '\n\n' +
        'Endpoints:\n' +
        '  GET /health                          - Pool status\n' +
        '  GET /services                        - Public service catalog\n' +
        '  GET /v1/services/catalog             - Versioned service catalog\n' +
        '  GET /v1/services/search              - Search/filter catalog\n' +
        '  GET /v1/services/<service>           - One provider\'s routes (from the catalog)\n' +
        '  GET /v1/services/select              - Quality-ranked provider for a capability\n' +
        '  GET /v1/services/capabilities        - Declarable capability contracts\n' +
        '  GET /v1/ledger                       - Public settlement ledger\n' +
        '  GET /v1/me/ledger                    - Your LLM calls with tokens (dashboard session)\n' +
        '  GET /v1/me/usage                     - Your usage aggregates (dashboard session)\n' +
        '  GET /v1/me/sessions                  - Your payment channels (dashboard session)\n' +
        '  GET /x402/supported                  - x402 discovery\n' +
        '  GET /llms.txt                        - LLM-readable description\n' +
        '  GET /openapi.json                    - OpenAPI 3.1 spec\n' +
        '  GET /.well-known/ai-plugin.json      - AI plugin manifest\n' +
        '  GET /.well-known/x402                - x402 discovery manifest\n' +
        '  POST /v1/services/<service>/<op>     - Call a paid service\n' +
        '  GET  /v1/services/<svc>/jobs/<id>/challenge - Get ownership nonce\n' +
        '  GET  /v1/services/<svc>/jobs/<id>   - Poll async job (signed)\n' +
        '  GET  /v1/playground/config           - Playground models/chips/deposits\n\n' +
        'Docs: https://mpprouter.dev\n',
        { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } },
      )
    } catch (error: any) {
      console.error('[error]', error.message, error.stack)
      return new Response(JSON.stringify({ error: 'Internal server error' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      })
    }
}

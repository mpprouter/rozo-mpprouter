import { referralSubsidyEnabled } from '../referral/subsidy-config'
import { bindGuest, guestMarker } from '../referral/paid-orders'
import { SOLANA_STABLE_MINTS } from './native-sources'
import { abandonReferralGrant, applyReferralToCreate, checkReferralRequest, recordReferralCreateUnknown } from '../referral/create-hook'
import type { Env } from '../index'
import { dedicatedCreateRegion, probeRegion, withRegion } from './intents-region'
import { dedicatedFallbackReason, STELLAR_PAYIN_MODE_DEDICATED, wantsStellarDedicated, withoutDedicated } from './stellar-dedicated-create'
import {
  BASE_FUNDER_ADDRESS,
  RETIRED_FUNDER_ADDRESS_20261124,
  coinbaseOrderKind,
  funderRefusalMessage,
  funderRefusalStatus,
  resolveFunder,
  resolvePayingFunder,
  sameEvmAddress,
  type FunderRefusalReason,
} from '../funder-address'
import { orderCapAtomicFromUsd } from '../funder-tiers'
import { forwardedClientHintHeader, withForwardedClientHint } from './client-hint-forward'
import { handleBitrefillCreateInvoice } from './bitrefill-invoice'
import {
  normalizePayInvoiceBody,
  type PayInvoiceErrorCode,
  type PayInvoiceError,
  stripeDailyLimitResponse,
  UPSTREAM_OUR_FAULT_4XX,
} from './pay-invoice-admin'
import {
  fetchCoinbasePayment,
  normalizeCoinbasePayment,
  resolveStripeInvoice,
  StripeResolveError,
  type NormalizedInvoice,
} from './invoice-provider'
import { checkStripeDailyHeadroom, stripeOrderId, seedStripeRecord } from './stripe-fulfillment'
import { saveOriginalPaymentLink, coinbaseLinkFromId } from './payment-link-store'
import { indexStripeSession } from './stripe-session-index'
import { checkCreateInvoiceGate } from './create-invoice-gate'
import { checkoutIntakePaused, checkoutIntakePausedResponse } from './checkout-control'
import { StageTimer } from '../utils/stage-timer'
import { scheduleCreateFailureAlert } from './create-failure-alert'
import { relayUpstreamRateLimit } from './upstream-rate-limit'
import { intentsReadBase } from './intents-base'
import { deviceIdField, readDeviceId } from './device-id-forward'
import { contractVariantIds, retryOrderIds } from '../mpp/contract-variant'
import {
  OPENROUTER_APP_ID,
  REUSABLE_PAYMENT_STATUS,
  isLive,
  ROZO_APP_ID,
  ROZO_INTENTS_BASE,
  isContractRow,
  lookupIntentsOrder,
  readPaymentStatus,
  readRowSource,
  type OrderLookup,
} from './existing-order'
import {
  checkPreviousOrderUnfunded,
  checkPreviousOrdersUnfunded,
  PREVIOUS_ORDER_FUNDED_MESSAGE,
  PREVIOUS_ORDER_PENDING_MESSAGE,
  type RelinkCheck,
  custodyQuoteExpiredUnfunded,
  rowFundingEvidence,
  xlmNeverPublished,
} from './relink-guard'
import { verifyQuoteReceipt, type QuoteReceiptPayload } from './quote-receipt'
import { isOpenRouterQuote, openClawQuoteAttribution } from './openclaw-attribution'
import {
  ALL_NATIVE_SOURCES,
  BTC_DECIMALS,
  BTC_ONCHAIN_CHAIN_ID,
  STABLE_SOURCES,
  NATIVE_SOURCE_DEFS,
  btcOnchainMaxUsd,
  btcOnchainMinUsd,
  parseBtcOnchainLimits,
  btcOnchainSwitchOn,
  isBtcOnchain,
  isStellarXlm,
  isBtcP2wpkhAddress,
  looksLikeBtcOnchainAddress,
  TEST_MERCHANT_NAME,
  isNativeSymbol,
  isOpenRouterOnlyNativeSource,
  isTestPaymentId,
  nativeMaxUsdFor,
  orderCapUsdFor,
  isAutoReturnStableSource,
  nativeRequiresRefundAddress,
  nativeRefundAddressMandatory,
  nativeSourceFor,
  parseNativeSources,
  parseZecRail,
  supportedSources,
  verifyTestPaymentId,
  verifyXmrTestPaymentId,
  withBetaSources,
  stableTokensFor,
  celoTokenAccepted,
  zecShieldedAvailable,
  zecShieldedMaxUsd,
  ZEC_BLOCK_TARGET_SECONDS,
  ZEC_CUSTODY_MAX_CONFIRMATIONS,
  ZEC_CUSTODY_LINK_SAFETY_MARGIN_MIN,
  ZEC_CUSTODY_QUOTE_LOCK_MIN,
  type NativeSymbol,
  type ZecRailMode,
} from './native-sources'
import { normalizeContactEmail } from './contact-email'
import { resolveUtxoRefundAddress, type NearPilotSymbol } from './utxo-refund-address'
import {
  acquireCheckoutLease,
  fenceBeforeWrite,
  releaseCheckoutLease,
  writeFenceLostResponse,
  writeTimedOutResponse,
  type LeaseHandle,
  type MutationFence,
} from './xmr-beta-store'
import { isCeloChain } from './celo-finality'
import {
  attributionMetadata,
  buildOrderAttribution,
  forwardedAttributionField,
  type OrderAttribution,
} from './order-attribution'
import {
  CHECKOUT_PRICING_VERSION,
  computeServiceFeeAtomic,
  formatUsdcAtomic,
  isFeeEligibleMerchant,
  normalizeCheckoutClient,
  parseUsdcAtomic,
  resolveCheckoutPricing,
  buildCheckoutTitle,
  buildFullAmountTitle,
  buildTitle,
  formatTitleAmount,
  type CheckoutPricing,
} from './checkout-web-pricing'

// Re-exported so existing importers of these title helpers keep working now
// that they live in checkout-web-pricing.
export { buildCheckoutTitle, buildFullAmountTitle, buildTitle, formatTitleAmount }

export const ROZO_INTENTS_URL = 'https://intentapiv4.rozo.ai/functions/v1/payment-api/'
const QUOTE_INVOICE_URL = 'https://agentapi.rozo.ai/quote-invoice'

// ROZO_APP_ID (Stripe line) and OPENROUTER_APP_ID (Coinbase line, no discount,
// exactOut for Lightning) live in existing-order.ts with the shared lookup.

const BASE_CHAIN_ID = '8453'
export const BASE_USDC_ADDRESS = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'

// Settlement: caller pays USDC on Base → merchant receives USDC on Base
// (same-chain). The receiver below is the merchant/API-developer wallet.
const SETTLEMENT_CHAIN_ID = BASE_CHAIN_ID
const SETTLEMENT_TOKEN_ADDRESS = BASE_USDC_ADDRESS
export const SETTLEMENT_RECEIVER = BASE_FUNDER_ADDRESS

function rowReceiver(row: any): unknown {
  return row?.destination?.receiverAddress ?? row?.destination_receiver_address ?? row?.data?.destination?.receiverAddress
}

/** True when an intents order row's destination is the compromised pre-2026-11-24 funder. */
export function paysRetiredFunder(row: any): boolean {
  const r = rowReceiver(row)
  return typeof r === 'string' && r.toLowerCase() === RETIRED_FUNDER_ADDRESS_20261124.toLowerCase()
}

/**
 * FUNDER_TIERS_ENABLED only (`expected` defined): true when the order row does
 * NOT pay out to the selected tier wallet (missing receiver included). Such an
 * order is never handed out. `expected` undefined (flag off): always false.
 */
export function paysOtherThanTier(row: any, expected: string | undefined): boolean {
  if (expected === undefined) return false
  return !sameEvmAddress(rowReceiver(row), expected)
}

/** The 400/503 a create path answers when the funder resolver refuses. */
function funderRefusedResponse(
  reason: FunderRefusalReason,
  ctx: { normalized_input?: any; link_id_detected?: string | null },
): Response {
  return errorResponse(funderRefusalStatus(reason), {
    code: 'FUNDER_TIER_REFUSED',
    message: funderRefusalMessage(reason),
    hint: reason,
    normalized_input: ctx.normalized_input,
    link_id_detected: ctx.link_id_detected ?? null,
  })
}

/** The 503 when rozo-intents-api returned an order paying another wallet. */
function funderReceiverMismatchResponse(ctx: { normalized_input?: any; link_id_detected?: string | null }): Response {
  console.error('[create-invoice] intents order destination is not the selected funder tier wallet')
  return errorResponse(503, {
    code: 'FUNDER_TIER_RECEIVER_MISMATCH',
    message: 'Payments are temporarily unavailable (order destination mismatch). Do not pay this order; try again later.',
    normalized_input: ctx.normalized_input,
    link_id_detected: ctx.link_id_detected ?? null,
  })
}

// ── Source override support (caller picks which chain/token to pay with) ──────
// Agents may optionally specify `source` to pay from a non-Base chain. Settlement
// (funder → Coinbase) is unchanged: bridge fee is absorbed by the funder wallet's
// pre-funded float, so callerPays stays the discounted USD amount regardless of
// source chain. tokenAddress is always resolved server-side from the table below
// — LLMs mistype Stellar issuers and pick wrong testnet addresses, so we ignore
// any tokenAddress the caller sends and warn them in the response.
type SourceToken = 'USDC' | 'USDT'

const SUPPORTED_SOURCE: Record<string, readonly SourceToken[]> = STABLE_SOURCES

const TOKEN_ADDRS: Record<string, Partial<Record<SourceToken, string>>> = {
  '1':    {
    USDC: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    USDT: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
  },
  // Polygon: native Circle USDC, not bridged USDC.e (0x2791…4174). rozo-intents
  // pins source token addresses to its canonical registry (canonical-token.ts)
  // and rejects USDC.e with a 400, so the old address broke every Polygon USDC order.
  '137':  {
    USDC: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
    USDT: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F',
  },
  // Arbitrum One: native Circle USDC and USDT0, matching rozo-intents canonical-token.ts.
  '42161': {
    USDC: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
    USDT: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9',
  },
  // BNB Smart Chain (BSC). Addresses match downstream rozo-intents
  // rozo-address-service.ts / alchemy-client.ts. NOTE: BSC USDT/USDC are 18-decimals
  // (not 6) — decimal scaling is handled downstream (monitors/deposit-service), not
  // here; mpprouter only carries the (chainId, tokenSymbol, address) triple.
  '56':   {
    USDC: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d',
    USDT: '0x55d398326f99059fF775485246999027B3197955',
  },
  '8453': { USDC: BASE_USDC_ADDRESS },
  // Celo USDT (Tether native on Celo) and Celo USDC (Circle native), both 6
  // decimals. Official stable source (STABLE_SOURCES['42220']).
  '42220': {
    USDT: '0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e',
    USDC: '0xcebA9300f2b948710d2653dD7B07f33A8B32118C',
  },
  // Solana USDT mint. USDT payin is supported (sol-pool-monitor); Solana USDT *payout*
  // is not (rejected downstream) — irrelevant here since settlement is Base USDC.
  '900': SOLANA_STABLE_MINTS,
  '1500': { USDC: 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN' },
  // Arc: USDC through its ERC-20 view (6 decimals). Never the 18-decimal native
  // balance. Matches canonical-token.ts EVM_CHAIN_TOKENS['5042'].
  '5042': { USDC: '0x3600000000000000000000000000000000000000' },
}

export interface ResolvedSource {
  chainId: string
  tokenSymbol: SourceToken | 'BTC' | NativeSymbol
  // Empty string for chains without an ERC-20-style token address (e.g.
  // Lightning BTC, where the payment rail carries no contract address).
  tokenAddress: string
  /** ZEC only: the payer wants to pay from a shielded balance (rozo-intents-api source.shielded). */
  shielded?: true
  warnings: string[]
}

/** Requested ZEC pay-in mode of a resolved source. */
export function requestedZecReceive(source: Pick<ResolvedSource, 'shielded'>): 'shielded' | 'transparent' {
  return source.shielded ? 'shielded' : 'transparent'
}

/**
 * Public ZEC pay-in fields of a rozo-intents-api order for the create-invoice
 * response: `zec.receive` (shielded | transparent) and, for a shielded order,
 * the ZIP-321 `paymentUri` the checkout renders as the QR. Nothing is invented:
 * absent upstream = absent here.
 */
export function zecReceiveFields(row: any): { zec?: { receive: 'shielded' | 'transparent' }; paymentUri?: string } {
  const out: { zec?: { receive: 'shielded' | 'transparent' }; paymentUri?: string } = {}
  const receive = row?.source?.zec?.receive
  if (receive === 'shielded' || receive === 'transparent') out.zec = { receive }
  const uri = row?.source?.paymentUri
  if (receive === 'shielded' && typeof uri === 'string' && uri.startsWith('zcash:') && uri.length <= 512) out.paymentUri = uri
  return out
}

/** Stellar classic account id (G + 55 base32 characters). */
const STELLAR_G_ADDRESS_RE = /^G[A-Z2-7]{55}$/
/** Stellar MEMO_TEXT holds at most 28 bytes. */
const STELLAR_MEMO_TEXT_MAX_BYTES = 28

/**
 * How a native XLM order can be paid, read from the rozo-intents-api row.
 *   hub_memo           the shared Stellar hub (receiverAddress) plus the
 *                      order's own strong MEMO_TEXT (receiverMemo, generated by
 *                      rozo-intents-api generateStrongMemo); the memo is required.
 *   dedicated_address  a memo-free address bound to this order only
 *                      (source.stellarPayin mode dedicated_address, status
 *                      ready). Founder 2026-12-15 X1 wants it supported later;
 *                      rozo-intents-api does not issue it for XLM today.
 */
export interface XlmPayInstructions {
  mode: 'hub_memo' | 'dedicated_address'
  receiverAddress: string
  receiverMemo: string | null
  memoType: 'MEMO_TEXT' | null
  /** Exact XLM to send (row.source.amount, as rozo-intents-api returned it). */
  amount: string
}

/**
 * The payable instructions of a native XLM order, or null when the row does
 * not carry a complete, usable set: a valid G address, a positive amount, and
 * either a memo (that fits MEMO_TEXT) or a ready dedicated memo-free address.
 * An XLM order without them must never be handed out as payable: a payment
 * to the shared hub without the memo cannot be matched to the order.
 */
export function xlmPayInstructions(row: any): XlmPayInstructions | null {
  const src = row?.source
  const addr = src?.receiverAddress
  if (typeof addr !== 'string' || !STELLAR_G_ADDRESS_RE.test(addr)) return null
  const amount = typeof src?.amount === 'string' ? src.amount.trim() : ''
  if (!/^\d+(\.\d{1,7})?$/.test(amount) || !(Number(amount) > 0)) return null
  const memo = src?.receiverMemo
  if (typeof memo === 'string' && memo.length > 0) {
    if (new TextEncoder().encode(memo).length > STELLAR_MEMO_TEXT_MAX_BYTES) return null
    return { mode: 'hub_memo', receiverAddress: addr, receiverMemo: memo, memoType: 'MEMO_TEXT', amount }
  }
  const sp = src?.stellarPayin
  if (sp && sp.mode === 'dedicated_address' && sp.status === 'ready') {
    return { mode: 'dedicated_address', receiverAddress: addr, receiverMemo: null, memoType: null, amount }
  }
  return null
}

/** SEP-7 pay URI for native XLM (no asset_code = native). Memo params only when the order has a memo. */
export function xlmSep7Uri(p: XlmPayInstructions): string {
  const q = new URLSearchParams({ destination: p.receiverAddress, amount: p.amount })
  if (p.receiverMemo) {
    q.set('memo', p.receiverMemo)
    q.set('memo_type', 'MEMO_TEXT')
  }
  return `web+stellar:pay?${q.toString()}`
}

/**
 * Extra source fields for a native XLM order (empty for anything else, so
 * every other response is unchanged): receiverAddress, receiverMemo,
 * memoType, payinMode and a SEP-7 paymentUri. Only called after
 * xlmPayableBlock passed for the same row.
 */
export function xlmReceiveFields(row: any): Record<string, unknown> {
  const src = row?.source
  if (!isStellarXlm(src?.chainId, src?.tokenSymbol)) return {}
  const p = xlmPayInstructions(row)
  if (!p) return {}
  return {
    receiverAddress: p.receiverAddress,
    receiverMemo: p.receiverMemo,
    memoType: p.memoType,
    payinMode: p.mode,
    memoRequired: p.receiverMemo !== null,
    paymentUri: xlmSep7Uri(p),
  }
}

/**
 * Refusal for a native XLM order that has no complete payable instructions
 * (xlmPayInstructions null). Never a 200: the payer would have nothing safe
 * to pay. null for any other source or a payable XLM row.
 */
export function xlmPayableBlock(
  row: any,
  rowSource: { chainId: string | null; tokenSymbol: string | null },
  extra: Record<string, unknown> = {},
): Response | null {
  if (!isStellarXlm(rowSource.chainId, rowSource.tokenSymbol)) return null
  if (xlmPayInstructions(row)) return null
  const message =
    'The XLM order for this payment link has no complete payment instructions (address, amount and memo). ' +
    'Do not pay it. Retry shortly.'
  return json(502, {
    ok: false,
    code: 'XLM_PAY_INSTRUCTIONS_MISSING',
    message,
    error: { code: 'XLM_PAY_INSTRUCTIONS_MISSING', message },
    rozoPaymentId: row?.id ?? null,
    ...extra,
  })
}

export interface SourceError {
  code: 'INVALID_SOURCE' | 'UNSUPPORTED_SOURCE'
  message: string
  supported?: Record<string, string[]>
}

/**
 * Caller provenance: which surface created this order.
 *
 * The web checkout and the CLI both post to this endpoint with the same body
 * shape, so without a label every order is stored looking identical and a
 * scripted payment can only be inferred from its absence in frontend
 * analytics — negative evidence that is simply wrong for a browser user who
 * blocks analytics.
 *
 * Deliberately NOT a home for channel attribution. `attribution` is a separate
 * top-level intent field with a canonical normalizer in payment-api
 * (utm-attribution.ts), which owns the whitelist and writes it to
 * metadata.internal.attribution. Sanitizing it a second time here would be a
 * second parser for one format, and a weaker one: the canonical whitelist
 * rejects `/ : @ +` precisely because these values are persisted to JSONB and
 * read back by dashboards. We pass attribution through untouched and let the
 * one parser that owns it decide.
 *
 * `client` is ours because there is no canonical field for it. It uses the
 * same conservative charset as the attribution whitelist so it cannot
 * terminate a SQL string, open a tag or look like a URL, and it is capped
 * before it is scanned so an oversized value cannot burn Worker CPU on a
 * regex pass it was always going to discard. Malformed input is dropped, never
 * rejected: provenance is telemetry hanging off a money path and must never be
 * able to fail a payment.
 */
export interface CallerProvenance {
  client?: string
  /**
   * How the payer says they paid (checkout checkbox, e.g. "I pay with a Cashu
   * wallet"). Lightning cannot tell a Cashu melt from any other LN payment at
   * the protocol level, so this self-report is the only signal. Stored flat as
   * metadata.pay_method next to `client`: `metadata.client` is already a string
   * label read by payment-api's extractSelfLabel, so it cannot become an object.
   */
  pay_method?: PayMethod
  /** Landing query marker the checkout saw, e.g. "via=cashu". Telemetry only. */
  landing_param?: string
}

export const PAY_METHODS = ['cashu', 'lightning', 'unknown'] as const
export type PayMethod = (typeof PAY_METHODS)[number]

/** Enum whitelist. Anything else is dropped (never a 400): telemetry on a money path. */
export function resolvePayMethod(raw: unknown): PayMethod | null {
  if (typeof raw !== 'string') return null
  return (PAY_METHODS as readonly string[]).includes(raw) ? (raw as PayMethod) : null
}

export const LANDING_PARAM_MAX_LEN = 64
// Query-string-shaped and conservative: no quotes, angle brackets, spaces,
// slashes or control chars, so the stored value cannot terminate a SQL string,
// open a tag or look like a URL. Length is checked before the regex runs.
const LANDING_PARAM_RE = /^[A-Za-z0-9._~=&-]+$/

/** Dropped (null) when not a string, empty, over 64 chars or outside the charset. */
export function resolveLandingParam(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  if (raw.length === 0 || raw.length > LANDING_PARAM_MAX_LEN) return null
  return LANDING_PARAM_RE.test(raw) ? raw : null
}

// Budget for the read-only Coinbase lookup that fills `linkExpiresAt`. It runs
// in parallel with the order lookup/create, so it only adds latency when the
// provider is slower than our own upstream calls, and never more than this.
export const LINK_EXPIRY_TIMEOUT_MS = 4_000

/**
 * The external Coinbase link's own deadline (v3 `expiresAt` / v1
 * `preApprovalExpiry`), via the same read-only resolver invoice-details uses.
 * Never throws: any failure, timeout, non-Coinbase id or missing value is
 * null. Purely informational for the checkout page; it does not gate the order.
 */
export async function resolveCoinbaseLinkExpiry(
  paymentId: string | null | undefined,
  timeoutMs: number = LINK_EXPIRY_TIMEOUT_MS,
): Promise<string | null> {
  if (typeof paymentId !== 'string' || !/^(pl_|paymentSession_)[A-Za-z0-9_-]+$/.test(paymentId)) {
    return null
  }
  try {
    const payment = await fetchCoinbasePayment(paymentId, AbortSignal.timeout(timeoutMs))
    const invoice = await normalizeCoinbasePayment(payment)
    return invoice.validBefore ?? null
  } catch {
    return null
  }
}

export function resolveClient(raw: unknown): string | null {
  return normalizeCheckoutClient(raw)
}

/**
 * Native orders carry a price lock shorter than the order itself
 * (rozo-intents-api quoteExpiresAt). A reused order must surface it: after the
 * lock ends the shown coin amount is only honoured at the arrival price within
 * tolerance, so the caller has to know the quote is stale.
 */
export function nativeQuoteFields(row: any): Record<string, unknown> {
  const quoteExpiresAt = typeof row?.quoteExpiresAt === 'string' ? row.quoteExpiresAt : null
  if (!quoteExpiresAt) return {}
  const expired = Date.parse(quoteExpiresAt) <= Date.now()
  return {
    quoteExpiresAt,
    nativeAmount: row?.source?.amount ?? null,
    ...(expired
      ? {
          quoteExpired: true,
          quoteExpiredWarning:
            'The coin price for this order was locked until quoteExpiresAt and has expired. ' +
            'A payment of nativeAmount is still accepted, but it is valued at the price when it ' +
            'arrives and may need manual review if the price moved. Pay with USDC/USDT for an exact amount.',
        }
      : {}),
  }
}

/**
 * Native coins rozo-intents-api re-prices on POST /payments/:id/checkout
 * (checkout-native-rotation.ts, app_config NATIVE_ROTATION): ETH, BNB, POL,
 * SOL. XLM, ZEC and on-chain BTC are never re-quoted in place.
 */
const REQUOTABLE_NATIVE_SYMBOLS: ReadonlySet<string> = new Set(['ETH', 'BNB', 'POL', 'SOL'])

/**
 * An unpaid native order (ETH/BNB/POL/SOL) whose price lock (quoteExpiresAt)
 * has ended with no funding evidence on the row. Upstream keeps such an order
 * open for NATIVE_LATE_PAYIN_GRACE_MIN (default 12 h) after the lock so a late
 * payment to its address is still credited; before this check the router
 * handed the stale quote back for that whole window and the payer could not
 * get a new one. Such an order is re-quoted in place through /checkout: the
 * SAME order gets a fresh lock (same source) or another source, the old leg is
 * archived upstream and stays watched for late payments until its own lock +
 * grace, and the bill keeps exactly one order. Upstream re-checks every payin
 * signal itself (payinAlreadyDetected) before writing, so this is only the
 * router's trigger, never the safety gate.
 */
export function nativeRequoteEligible(row: any, now: number = Date.now()): boolean {
  if (readPaymentStatus(row) !== REUSABLE_PAYMENT_STATUS) return false
  const src = readRowSource(row)
  if (!src.chainId || !src.tokenSymbol) return false
  if (!REQUOTABLE_NATIVE_SYMBOLS.has(src.tokenSymbol) || !isNativeSymbol(src.chainId, src.tokenSymbol)) return false
  const lockEnd = Date.parse(typeof row?.quoteExpiresAt === 'string' ? row.quoteExpiresAt : '')
  if (!Number.isFinite(lockEnd) || lockEnd > now) return false
  return rowFundingEvidence(row) === null
}

/**
 * Positive proof that a re-quote landed: the row still pays from the
 * requested source and carries a readable price lock that has not ended.
 * A missing or malformed quoteExpiresAt is never taken as success.
 */
function nativeLockLive(row: any, source: ResolvedSource, now: number = Date.now()): boolean {
  if (sourceDiffers(readRowSource(row), source)) return false
  const lockEnd = Date.parse(typeof row?.quoteExpiresAt === 'string' ? row.quoteExpiresAt : '')
  return Number.isFinite(lockEnd) && lockEnd > now
}

/**
 * Stablecoin networks a stale order may be re-quoted on: EVM chains (the
 * rozo-intents-api tx-match scan reads their deposit balances) and Solana
 * (relink-solana.ts reads the pool address). Stellar, TRON, TON and anything
 * else cannot be proven unfunded, so those orders keep waiting for upstream's
 * own payment_expired close.
 */
const STABLE_REQUOTE_CHAINS: ReadonlySet<string> = new Set(['1', '56', '137', '8453', '42161', '900', '5042', '42220'])

/**
 * An unpaid stablecoin order (USDC/USDT) whose own deadline (expiresAt) has
 * passed, that upstream has not closed yet, with no funding evidence on the
 * row. Upstream closes such an order as payment_expired only at expiresAt +
 * 60 minutes (expire_stale_unpaid_orders_v3, every 5 minutes), and until then
 * the relink guard refuses a new order for the bill (PAYMENT_EXPIRED,
 * previous_order_not_closed), so the payer had to wait up to about 65 minutes
 * for a new quote. Founder 2026-12-11 「ok. agree」: when the old order is
 * proven to have received nothing, give a fresh quote at once.
 *
 * This is only the trigger. Before anything is written the caller proves the
 * order unfunded on chain (checkPreviousOrderUnfunded, expiredUnpaid), and it
 * then re-quotes the SAME order in place through /checkout (the rotation path
 * #424 uses for native coins) instead of minting a second order: upstream
 * re-checks the row state atomically (status payment_unpaid, no payin, no
 * mismatch, same revision) and restarts its deadline; with
 * EVM_ROTATION_KEEP_ADDRESS the EVM address (and the Solana pool address when
 * still bound) stays the same, and any retired leg stays watched, so a late
 * payment is still recorded on this order. The bill keeps one order.
 */
export function stableRequoteEligible(row: any, now: number = Date.now()): boolean {
  if (readPaymentStatus(row) !== REUSABLE_PAYMENT_STATUS) return false
  const src = readRowSource(row)
  if (!src.chainId || !src.tokenSymbol) return false
  if (!STABLE_REQUOTE_CHAINS.has(src.chainId)) return false
  const stable = STABLE_SOURCES[src.chainId] as readonly string[] | undefined
  if (!stable || !stable.includes(src.tokenSymbol)) return false
  if (isContractRow(row)) return false
  const exp = Date.parse(typeof row?.expiresAt === 'string' ? row.expiresAt : '')
  if (!Number.isFinite(exp) || exp > now) return false
  return rowFundingEvidence(row) === null
}

/** Positive proof that a stale stablecoin re-quote landed: requested source, deadline in the future. */
function stableOrderLive(row: any, source: ResolvedSource, now: number = Date.now()): boolean {
  if (sourceDiffers(readRowSource(row), source)) return false
  const exp = Date.parse(typeof row?.expiresAt === 'string' ? row.expiresAt : '')
  return Number.isFinite(exp) && exp > now && readPaymentStatus(row) === REUSABLE_PAYMENT_STATUS
}

export function resolveSource(
  raw: unknown,
  nativeAllowed: ReadonlySet<string> = new Set(),
): { resolved: ResolvedSource; error?: never } | { resolved?: never; error: SourceError } {
  const warnings: string[] = []

  // No source provided → default Base USDC.
  if (raw === undefined || raw === null) {
    return {
      resolved: {
        chainId: BASE_CHAIN_ID,
        tokenSymbol: 'USDC',
        tokenAddress: BASE_USDC_ADDRESS,
        warnings,
      },
    }
  }

  if (typeof raw !== 'object') {
    return { error: { code: 'INVALID_SOURCE', message: 'source must be an object with chainId and tokenSymbol.' } }
  }

  const src = raw as Record<string, unknown>

  if (src.chainId === undefined || src.chainId === null || src.chainId === '') {
    return { error: { code: 'INVALID_SOURCE', message: 'source.chainId is required when source is provided.' } }
  }
  if (typeof src.tokenSymbol !== 'string' || !src.tokenSymbol) {
    return { error: { code: 'INVALID_SOURCE', message: 'source.tokenSymbol is required when source is provided.' } }
  }

  const chainId = String(src.chainId)
  const tokenSymbol = src.tokenSymbol.toUpperCase() as SourceToken | 'BTC'
  const supported = supportedSources(SUPPORTED_SOURCE, nativeAllowed)

  // Lightning (BTC) source: no chain contract address, settled via exactOut so
  // the caller pays the BTC equivalent while the merchant receives full USDC on
  // Base. Not part of the numeric-chainId USDC/USDT whitelist below.
  if (chainId === 'lightning') {
    if (tokenSymbol !== 'BTC') {
      return {
        error: {
          code: 'UNSUPPORTED_SOURCE',
          message: `tokenSymbol ${tokenSymbol} is not supported on chainId lightning — only BTC.`,
          supported,
        },
      }
    }
    return { resolved: { chainId: 'lightning', tokenSymbol: 'BTC', tokenAddress: '', warnings } }
  }

  // Native coin (ETH/BNB/POL/SOL): exactOut like Lightning, token address is the
  // chain's native sentinel. Only coins open for this request are accepted.
  if (isNativeSymbol(chainId, tokenSymbol)) {
    const def = nativeSourceFor(chainId, tokenSymbol, nativeAllowed)
    if (!def && isBtcOnchain(chainId, tokenSymbol)) {
      // On-chain BTC not open for this request (no NATIVE_SOURCES_BETA entry
      // or no ?beta=btc): the same refusal as a chain we do not know, so a
      // closed Beta never shows up as "exists but closed".
      return {
        error: {
          code: 'UNSUPPORTED_SOURCE',
          message: `chainId ${chainId} is not supported as a source. See "supported" for valid (chainId, tokenSymbol) pairs.`,
          supported,
        },
      }
    }
    if (!def) {
      return {
        error: {
          code: 'UNSUPPORTED_SOURCE',
          message: `Native ${tokenSymbol} on chainId ${chainId} is not available for this checkout. See "supported" for valid (chainId, tokenSymbol) pairs.`,
          supported,
        },
      }
    }
    if ('tokenAddress' in src && src.tokenAddress !== undefined && src.tokenAddress !== null && src.tokenAddress !== '') {
      warnings.push('source.tokenAddress was ignored for a native coin source.')
    }
    // Shielded pay-in mode is a ZEC-only flag; the rail / beta gate is applied by the caller.
    if (src.shielded !== undefined && src.shielded !== null && src.shielded !== false) {
      if (src.shielded !== true) {
        return { error: { code: 'INVALID_SOURCE', message: 'source.shielded must be true or false.' } }
      }
      if (def.symbol !== 'ZEC') {
        warnings.push('source.shielded was ignored: only ZEC supports a shielded pay-in.')
      } else {
        return { resolved: { chainId, tokenSymbol: def.symbol, tokenAddress: def.tokenAddress, shielded: true, warnings } }
      }
    }
    return { resolved: { chainId, tokenSymbol: def.symbol, tokenAddress: def.tokenAddress, warnings } }
  }

  // STABLE_SOURCES plus any beta stable source opened for this request
  // (BETA_STABLE_SOURCES via NATIVE_SOURCES_BETA + `?beta=`).
  const allowedTokens = stableTokensFor(chainId, nativeAllowed)
  if (!allowedTokens) {
    return {
      error: {
        code: 'UNSUPPORTED_SOURCE',
        message: `chainId ${chainId} is not supported as a source. See "supported" for valid (chainId, tokenSymbol) pairs.`,
        supported,
      },
    }
  }
  if (!allowedTokens.includes(tokenSymbol as SourceToken)) {
    return {
      error: {
        code: 'UNSUPPORTED_SOURCE',
        message: `tokenSymbol ${tokenSymbol} is not supported on chainId ${chainId}. See "supported" for valid (chainId, tokenSymbol) pairs.`,
        supported,
      },
    }
  }

  // Always resolve tokenAddress server-side. Caller-supplied tokenAddress is
  // ignored (with a warning) because LLM-generated Stellar issuers / wrong-net
  // contract addresses are a common failure mode.
  if ('tokenAddress' in src && src.tokenAddress !== undefined && src.tokenAddress !== null && src.tokenAddress !== '') {
    warnings.push(
      `source.tokenAddress was ignored — MPP resolves token addresses server-side from (chainId, tokenSymbol). Sent: ${String(src.tokenAddress).substring(0, 80)}`,
    )
  }

  const tokenAddress = TOKEN_ADDRS[chainId]?.[tokenSymbol as SourceToken]
  if (!tokenAddress) {
    // Should be unreachable given the whitelist above, but keep the safety net.
    return {
      error: {
        code: 'UNSUPPORTED_SOURCE',
        message: `no tokenAddress mapping for (${chainId}, ${tokenSymbol}).`,
        supported,
      },
    }
  }

  return { resolved: { chainId, tokenSymbol, tokenAddress, warnings } }
}

export type CreateInvoiceErrorCode =
  | PayInvoiceErrorCode
  | 'QUOTE_FETCH_FAILED'
  | 'INTENTS_API_FAILED'
  | 'SERVER_MISCONFIGURED'
  | 'INVALID_SOURCE'
  | 'UNSUPPORTED_SOURCE'
  | 'INVALID_INTENT'
  | 'RATE_LIMITED'
  | 'SERVICE_UNAVAILABLE'
  | 'PAYMENT_ALREADY_PAID'
  | 'LEGACY_PRICING_ORDER_PENDING'
  | 'QUOTE_RECEIPT_INVALID_OR_EXPIRED'
  | 'QUOTE_RECEIPT_REQUIRED'
  | 'INVALID_EMAIL'
  // Beta ZEC (near) source. The first two are raised here; all of them are
  // also passed through unchanged from rozo-intents-api (ZEC_PASSTHROUGH_CODES).
  | 'REFUND_ADDRESS_REQUIRED'
  | 'MERCHANT_LINK_EXPIRES_TOO_SOON'
  | 'ZEC_SHIELDED_ADDRESS_NOT_SUPPORTED'
  // Shielded pay-in mode (source.shielded=true): needs ?beta=zec_shielded on the custody rail.
  | 'ZEC_SHIELDED_NOT_ENABLED'
  // A shielded order has no refund path: refund_address must not be sent with it.
  | 'ZEC_SHIELDED_REFUND_ADDRESS_NOT_APPLICABLE'
  | 'ZEC_NOT_ENABLED'
  | 'AMOUNT_BELOW_MIN'
  | 'QUOTE_DRIFT'
  | 'ZEC_REQUIRES_EXACT_OUT'
  | 'REFUND_ADDRESS_MISMATCH'
  | 'EXCEEDS_LIMIT'
  // Custody ZEC rail (ZEC_RAIL=custody): capacity and safety refusals from
  // rozo-intents-api, passed through with router-owned messages.
  | 'ZEC_DAILY_CAP_REACHED'
  | 'ZEC_CAPACITY_BUSY'
  | 'ZEC_PAUSED'
  | 'ZEC_MONITOR_STALE'
  // NEAR 1Click pilot coins (LTC, DOGE, BCH): per-coin equivalents of
  // ZEC_NOT_ENABLED / ZEC_REQUIRES_EXACT_OUT, passed through from
  // rozo-intents-api (nearPilotUpstreamError); the neutral ZEC codes above
  // (REFUND_ADDRESS_REQUIRED, MERCHANT_LINK_EXPIRES_TOO_SOON, QUOTE_DRIFT,
  // EXCEEDS_LIMIT) keep their meaning for these coins.
  | `${NearPilotSymbol}_NOT_ENABLED`
  | `${NearPilotSymbol}_REQUIRES_EXACT_OUT`
  // On-chain BTC (chain 9000, Beta): rozo-intents-api refusals passed through (BTC_PASSTHROUGH_CODES).
  | 'BTC_NOT_ENABLED'
  | 'BTC_APP_NOT_ALLOWED'
  | 'BTC_AMOUNT_TOO_LOW'
  | 'BTC_AMOUNT_TOO_HIGH'
  | 'BTC_CAPACITY_BUSY'
  | 'BTC_PAUSED'
  | 'BTC_MONITOR_STALE'
  | 'BTC_UNAVAILABLE'
  | 'BTC_RESERVE_FAILED'
  | 'BTC_LINK_TOO_SOON'
  | 'BTC_REQUIRES_EXACT_OUT'
  | 'BTC_DESTINATION_UNSUPPORTED'
  // Native XLM (Beta): rozo-intents-api declined the order and no order is
  // left on the slot (xlmUpstreamRefusal). Always 400 with "no order was
  // created"; an unproven outcome stays INTENTS_API_FAILED.
  | 'XLM_LIMIT_REACHED'
  | 'XLM_UNAVAILABLE'
  // Tiered funders (FUNDER_TIERS_ENABLED only): no tier wallet may take this
  // order, or rozo-intents-api returned an order paying another wallet.
  | 'FUNDER_TIER_REFUSED'
  | 'FUNDER_TIER_RECEIVER_MISMATCH'

// Resolver failure kind -> the error code a checkout UI keys its friendly copy
// off. Without a code the UI renders the raw upstream string, so an expired
// Stripe session showed the customer "resume_payin_session failed (410)"
// instead of "This invoice has expired. Please generate a new payment link."
const STRIPE_RESOLVE_ERROR_CODES: Record<string, CreateInvoiceErrorCode> = {
  invalid_url: 'INVALID_INPUT',
  expired: 'LINK_USED_OR_EXPIRED',
  unsupported: 'UNSUPPORTED_SOURCE',
}

/** Which upstream call produced an INTENTS_API_FAILED, for triage/telemetry. */
export type IntentsApiFailureStage =
  | 'order_lookup'
  | 'create_unreachable'
  | 'create_http_error'
  | 'create_non_json'
  // The order rozo-intents-api returned breaks the BTC rail invariant
  // (on-chain BTC without a bc1q address, or Lightning with an on-chain one).
  | 'btc_rail_mismatch'

export interface CreateInvoiceError extends Omit<PayInvoiceError, 'code'> {
  code: CreateInvoiceErrorCode
  payment_status?: string
  /** Set on INTENTS_API_FAILED only: which upstream call failed. */
  stage?: IntentsApiFailureStage
  /** Set on INTENTS_API_FAILED only: upstream HTTP status, null when no response was received. */
  upstream_status?: number | null
}

function json(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function errorResponse(status: number, err: CreateInvoiceError): Response {
  return json(status, { error: err.message, ...err })
}

// ── Beta ZEC (near) source ──────────────────────────────────────────────────

/**
 * Minimum life the merchant (Coinbase) link must have left when a ZEC order is
 * created: the 1Click deposit deadline (~60 min) plus 15 min of settlement
 * slack. rozo-intents-api enforces the same floor on
 * metadata.merchant_link_expires_at; checking here first fails fast.
 */
export const ZEC_MIN_LINK_LIFE_MS = 75 * 60 * 1000

/**
 * Custody rail (ZEC_RAIL=custody): the merchant link must outlive the 30 min
 * price lock, a 10 min safety margin and the confirmations at the 75 s block
 * target. The router does not know G's confirmation tier before create, so it
 * assumes the deepest one (3 confirmations from $3,200 since 2026-11-18):
 * 40 min + 225 s = 43.75 min (was 2 confirmations, 42.5 min).
 * rozo-intents-api re-checks with the real tier (custodyLinkMarginMs).
 */
export const ZEC_CUSTODY_MIN_LINK_LIFE_MS =
  (ZEC_CUSTODY_QUOTE_LOCK_MIN + ZEC_CUSTODY_LINK_SAFETY_MARGIN_MIN) * 60_000 +
  ZEC_CUSTODY_MAX_CONFIRMATIONS * ZEC_BLOCK_TARGET_SECONDS * 1000

/** Minimum merchant-link life for a new ZEC order on the given rail. */
export function zecMinLinkLifeMs(rail: ZecRailMode): number {
  return rail === 'custody' ? ZEC_CUSTODY_MIN_LINK_LIFE_MS : ZEC_MIN_LINK_LIFE_MS
}

/**
 * rozotest_ invoices have no external link, so nothing can expire under a ZEC
 * order. They send this synthetic horizon so the backend floor still applies.
 */
export const TEST_INVOICE_LINK_LIFE_MS = 24 * 60 * 60 * 1000

const REFUND_ADDRESS_MAX_LEN = 128
const SHIELDED_ZEC_PREFIX = /^(u1|zs|zc)/i

/**
 * The payer's ZEC refund address (body `refund_address`). Presence, length and
 * charset only; rozo-intents-api owns the t1/t3 Base58Check validation. A
 * shielded (u1/zs/zc) address is refused here with the backend's own code.
 */
export function resolveRefundAddress(
  raw: unknown,
):
  | { ok: true; address: string }
  | { ok: false; code: 'REFUND_ADDRESS_REQUIRED' | 'ZEC_SHIELDED_ADDRESS_NOT_SUPPORTED'; message: string } {
  const address = typeof raw === 'string' ? raw.trim() : ''
  if (!address) {
    return {
      ok: false,
      code: 'REFUND_ADDRESS_REQUIRED',
      message:
        'refund_address is required for ZEC: a transparent Zcash address (t1... or t3...) ' +
        'that receives the ZEC back if the swap cannot complete.',
    }
  }
  if (SHIELDED_ZEC_PREFIX.test(address)) {
    return {
      ok: false,
      code: 'ZEC_SHIELDED_ADDRESS_NOT_SUPPORTED',
      message: 'Shielded Zcash addresses cannot receive refunds. Use a transparent address (t1... or t3...).',
    }
  }
  if (address.length > REFUND_ADDRESS_MAX_LEN || !/^[A-Za-z0-9]+$/.test(address)) {
    return {
      ok: false,
      code: 'REFUND_ADDRESS_REQUIRED',
      message: 'refund_address must be a transparent Zcash address (t1... or t3...).',
    }
  }
  return { ok: true, address }
}

/**
 * Decide whether a ZEC order may be created against a merchant link that
 * expires at `linkExpiresAt`. Unknown expiry fails closed: a ZEC deposit can
 * take up to an hour to arrive, and paying a dead Coinbase link with it would
 * strand the payer's money.
 */
export function checkZecLinkExpiry(
  linkExpiresAt: string | null,
  now: number = Date.now(),
  minLifeMs: number = ZEC_MIN_LINK_LIFE_MS,
  coin: string = 'ZEC',
): { ok: true; iso: string } | { ok: false; message: string } {
  const exp = linkExpiresAt ? Date.parse(linkExpiresAt) : NaN
  if (!Number.isFinite(exp)) {
    return {
      ok: false,
      message:
        `${coin} needs the payment link's expiry time, which could not be read right now. ` +
        'Retry shortly, or pay with another coin.',
    }
  }
  if (exp < now + minLifeMs) {
    return {
      ok: false,
      message:
        `This payment link expires too soon for ${coin} (a ${coin} payment needs at least ${Math.ceil(minLifeMs / 60_000)} minutes). ` +
        'Pay with another coin, or create a new payment link.',
    }
  }
  return { ok: true, iso: new Date(exp).toISOString() }
}

/** rozo-intents-api codes a ZEC create may answer with; passed through unchanged. */
const ZEC_PASSTHROUGH_CODES: ReadonlySet<string> = new Set([
  'ZEC_NOT_ENABLED',
  'REFUND_ADDRESS_REQUIRED',
  'ZEC_SHIELDED_ADDRESS_NOT_SUPPORTED',
  'MERCHANT_LINK_EXPIRES_TOO_SOON',
  'QUOTE_DRIFT',
  'ZEC_REQUIRES_EXACT_OUT',
  'EXCEEDS_LIMIT',
  'ZEC_DAILY_CAP_REACHED',
  'ZEC_CAPACITY_BUSY',
  'ZEC_PAUSED',
  'ZEC_MONITOR_STALE',
])

/**
 * Router-owned copy for the custody rail refusals, so the checkout and agents
 * get a clear, stable sentence whatever the upstream wording is. No funds have
 * moved for any of these: the order was refused before an address was issued.
 */
export const ZEC_CODE_MESSAGES: Readonly<Record<string, string>> = {
  ZEC_DAILY_CAP_REACHED:
    'ZEC payments have reached today\'s limit. Pay with another coin, or try ZEC again after 00:00 JST.',
  ZEC_CAPACITY_BUSY:
    'ZEC payments are at capacity right now. Try again in a few minutes, or pay with another coin.',
  ZEC_PAUSED:
    'ZEC payments are paused for a safety check. Pay with another coin, or try ZEC again later.',
  ZEC_MONITOR_STALE:
    'ZEC payment tracking is catching up. Try again in a few minutes, or pay with another coin.',
  ZEC_NOT_ENABLED: 'ZEC payments are not available for this order. Pay with another coin.',
}

// ── On-chain BTC (chain 9000, Beta) ─────────────────────────────────────────

/**
 * Minimum merchant-link life for a new on-chain BTC order: rozo-intents-api
 * #1110 requires metadata.merchant_link_expires_at >= now + 30 min quote lock
 * (BTC_QUOTE_LOCK_MIN) + 20 min margin (BTC_LINK_MARGIN_MIN) = 50 min, and
 * refuses with BTC_LINK_TOO_SOON. Same floor here; unknown expiry fails closed.
 */
export const BTC_ONCHAIN_MIN_LINK_LIFE_MS = (30 + 10 + 10) * 60_000

/**
 * Celo (beta) source: a Celo payin is paid out only after its block is
 * finalized (~25 to 30 minutes, routes/celo-finality.ts), plus the payer's own
 * time to send. A new Celo order needs the merchant link to live at least this
 * long; unknown expiry fails closed (same rule as ZEC / on-chain BTC).
 * 100 minutes: founder 2026-11-23, ainative docs/policy/magic-numbers.md
 * NPT-CELO-4 (applies to Celo USDT and Celo USDC alike).
 */
export const CELO_MIN_LINK_LIFE_MS = 100 * 60_000

/** rozo-intents-api codes an on-chain BTC create may answer with; passed through unchanged. */
// rozo-intents-api #1110 (shared/btc-custody-quote.ts BTC_CUSTODY_ERROR and
// the payment-api BTC branch): the code is in `data.errorCode` (errorResponse's
// 4th argument), `error.code` is generic (amountTooLow, invalidRequest, ...).
// Statuses: 400 (amount, link, exactOut, destination), 403 (not enabled, app
// not allowed), 503 (capacity incl. exposure cap, paused, monitor stale,
// unavailable, reserve failed).
const BTC_PASSTHROUGH_CODES: ReadonlySet<string> = new Set([
  'BTC_NOT_ENABLED',
  'BTC_APP_NOT_ALLOWED',
  'BTC_AMOUNT_TOO_LOW',
  'BTC_AMOUNT_TOO_HIGH',
  'BTC_CAPACITY_BUSY',
  'BTC_PAUSED',
  'BTC_MONITOR_STALE',
  'BTC_UNAVAILABLE',
  'BTC_RESERVE_FAILED',
  'BTC_LINK_TOO_SOON',
  'BTC_REQUIRES_EXACT_OUT',
  'BTC_DESTINATION_UNSUPPORTED',
])

/** Router-owned copy for the on-chain BTC refusals (same tone as ZEC_CODE_MESSAGES). */
export const BTC_CODE_MESSAGES: Readonly<Record<string, string>> = {
  BTC_NOT_ENABLED: 'On-chain BTC payments are not available for this order. Pay with another coin.',
  BTC_APP_NOT_ALLOWED: 'On-chain BTC payments are not available for this order. Pay with another coin.',
  // No number: the minimum depends on the limits mode on both sides (router BTC_ONCHAIN_LIMITS, intents BTC_CUSTODY_MODE).
  BTC_AMOUNT_TOO_LOW: 'This invoice is below the on-chain BTC (Beta) minimum. Pay with USDC/USDT instead.',
  BTC_AMOUNT_TOO_HIGH: 'This invoice is above the on-chain BTC (Beta) limit. Pay with USDC/USDT instead.',
  BTC_CAPACITY_BUSY: 'On-chain BTC payments are at capacity right now. Try again later, or pay with another coin.',
  BTC_PAUSED: 'On-chain BTC payments are paused for a safety check. Pay with another coin, or try again later.',
  BTC_MONITOR_STALE: 'On-chain BTC payment tracking is catching up. Try again in a few minutes, or pay with another coin.',
  BTC_UNAVAILABLE: 'On-chain BTC payments are temporarily unavailable. Try again later, or pay with another coin.',
  BTC_RESERVE_FAILED: 'On-chain BTC payments are temporarily unavailable. Try again later, or pay with another coin.',
  BTC_LINK_TOO_SOON: 'This payment link expires too soon for on-chain BTC. Pay with another coin, or create a new payment link.',
  BTC_REQUIRES_EXACT_OUT: 'On-chain BTC payments are not available for this order. Pay with another coin.',
  BTC_DESTINATION_UNSUPPORTED: 'On-chain BTC payments are not available for this order. Pay with another coin.',
}

/** The upstream refusal of a failed on-chain BTC create (4xx or 503), or null. */
export function btcUpstreamError(
  status: number,
  text: string,
): { code: CreateInvoiceErrorCode; message: string } | null {
  if (!((status >= 400 && status < 500) || status === 503)) return null
  let body: any
  try {
    body = JSON.parse(text)
  } catch {
    return null
  }
  const candidates = [body?.data?.errorCode, body?.error?.code, body?.errorCode, body?.code]
  const code = candidates.find((c) => typeof c === 'string' && BTC_PASSTHROUGH_CODES.has(c))
  if (!code) return null
  const rawMessage = body?.error?.message ?? body?.message
  const upstream = typeof rawMessage === 'string' && rawMessage ? rawMessage.substring(0, 300) : null
  return {
    code: code as CreateInvoiceErrorCode,
    message: BTC_CODE_MESSAGES[code] ?? upstream ?? code,
  }
}

const BTC_AMOUNT_RE = new RegExp(`^\\d{1,8}(\\.\\d{1,${BTC_DECIMALS}})?$`)

/**
 * The BTC rail invariant for an order row about to be handed to a payer.
 * `requested` is the source the caller asked for (or the row's own chain).
 *   - An on-chain BTC row (chain 9000) never carries a BOLT11 invoice or the
 *     'lightning' chain; any deposit address it hands out is bc1q P2WPKH with
 *     a plain BTC amount of at most 8 decimals (a blank address = no
 *     instructions, allowed).
 *   - A Lightning row never carries an on-chain Bitcoin address or chain 9000.
 * Returns a short reason, or null when the row is fine (or neither rail).
 * Only the order row from rozo-intents-api is read; nothing the client sent.
 */
export function btcRailViolation(requested: { chainId: string }, row: any): string | null {
  const src = row?.source
  if (!src || typeof src !== 'object') {
    return requested.chainId === BTC_ONCHAIN_CHAIN_ID ? 'btc_onchain_row_without_source' : null
  }
  const rowChain = String(src.chainId ?? '')
  if (requested.chainId === BTC_ONCHAIN_CHAIN_ID) {
    if (rowChain !== BTC_ONCHAIN_CHAIN_ID) return 'btc_onchain_wrong_chain'
    if (String(src.tokenSymbol ?? '').toUpperCase() !== 'BTC') return 'btc_onchain_wrong_token'
    if (typeof row?.lnInvoice === 'string' && row.lnInvoice) return 'btc_onchain_has_ln_invoice'
    // A blank address (null or "") carries no payment instructions: upstream
    // blanks it once an order is not safely payable (funds seen, expired),
    // like the ZEC custody rail. Any address that IS handed out must be bc1q,
    // with a plain BTC amount of at most 8 decimals.
    const addr = src.receiverAddress
    if (addr === null || addr === undefined || addr === '') return null
    if (!isBtcP2wpkhAddress(addr)) return 'btc_onchain_bad_address'
    if (!(typeof src.amount === 'string' && BTC_AMOUNT_RE.test(src.amount) && Number(src.amount) > 0)) {
      return 'btc_onchain_bad_amount'
    }
    return null
  }
  if (requested.chainId === 'lightning' || rowChain === 'lightning') {
    if (rowChain === BTC_ONCHAIN_CHAIN_ID) return 'lightning_row_on_btc_onchain_chain'
    if (looksLikeBtcOnchainAddress(src.receiverAddress)) return 'lightning_row_with_onchain_address'
  }
  return null
}

function btcRailViolationResponse(reason: string, normalized: any, linkDetected: any): Response {
  console.error(`[create-invoice] btc rail invariant violated: ${reason}`)
  return errorResponse(502, {
    code: 'INTENTS_API_FAILED',
    stage: 'btc_rail_mismatch',
    upstream_status: null,
    message: 'Rozo returned payment instructions that do not match the requested Bitcoin rail. Do not pay; retry shortly or pay with another coin.',
    normalized_input: normalized,
    link_id_detected: linkDetected,
  })
}

/** Upstream statuses a ZEC refusal may carry: any 4xx, and 503 for a temporary stop. */
function isZecRefusalStatus(status: number): boolean {
  return (status >= 400 && status < 500) || status === 503
}

/**
 * The upstream error code of a failed ZEC create, when it is one the checkout
 * should see verbatim. rozo-intents-api puts it in `data.errorCode` (over the
 * cap: error.code=amountTooHigh, data.errorCode=EXCEEDS_LIMIT) and usually in
 * `error.code` too; `data.errorCode` wins.
 */
export function zecUpstreamError(
  status: number,
  text: string,
): { code: CreateInvoiceErrorCode; message: string } | null {
  if (!isZecRefusalStatus(status)) return null
  let body: any
  try {
    body = JSON.parse(text)
  } catch {
    return null
  }
  // Custody validates the configured minimum on the total including fees.
  // Only this explicit rejection is actionable, never mask a service error.
  if (status === 400 && body?.error?.code === 'amountTooLow' && body?.data?.errorCode === 'AMOUNT_BELOW_MIN') {
    const min = body.data.minAmount
    const floor = typeof min === 'number' && Number.isFinite(min) && min > 0 ? ' of $' + min : ''
    return {
      code: 'AMOUNT_BELOW_MIN',
      message: 'The total including fees is below the ZEC minimum' + floor + '. Pay with another coin.',
    }
  }
  const candidates = [body?.data?.errorCode, body?.error?.code, body?.errorCode, body?.code]
  // rozo-intents-api spells the shielded switch being off in camelCase
  // (ZEC_SHIELD_ERROR.NOT_ENABLED). The checkout knows the router's own code.
  if (candidates.includes('zecShieldedNotEnabled')) {
    return {
      code: 'ZEC_SHIELDED_NOT_ENABLED',
      message: 'Shielded ZEC is not available right now. No order was created. Pay with transparent ZEC or another coin.',
    }
  }
  const code = candidates.find((c) => typeof c === 'string' && ZEC_PASSTHROUGH_CODES.has(c))
  if (!code) return null
  const rawMessage = body?.error?.message ?? body?.message
  const owned = code !== 'ZEC_NOT_ENABLED' ? ZEC_CODE_MESSAGES[code] : undefined
  const upstream = typeof rawMessage === 'string' && rawMessage ? rawMessage.substring(0, 300) : null
  return {
    code: code as CreateInvoiceErrorCode,
    message: owned ?? upstream ?? ZEC_CODE_MESSAGES[code] ?? code,
  }
}

/**
 * Neutral codes a NEAR pilot coin create may answer with (same meaning as for
 * ZEC; rozo-intents-api near_direct path for chains 9001 / 9003 / 9004).
 * Anything else it may answer (ROUTE_NOT_SUPPORTED_BY_PROVIDER,
 * NEAR_QUOTE_UNREADABLE, NEAR_QUOTE_FAILED, NEAR_HUB_UNCONFIGURED,
 * FEE_EXCEEDS_AMOUNT) falls through to the generic handling, exactly as it
 * does for ZEC.
 */
const NEAR_PILOT_NEUTRAL_CODES: ReadonlySet<string> = new Set([
  'REFUND_ADDRESS_REQUIRED',
  'MERCHANT_LINK_EXPIRES_TOO_SOON',
  'QUOTE_DRIFT',
  'EXCEEDS_LIMIT',
])

/**
 * The upstream refusal of a failed LTC / DOGE / BCH create (NEAR 1Click
 * pilot), or null. Same statuses and body shape as zecUpstreamError, but only
 * the coin's own codes (`<SYMBOL>_NOT_ENABLED`, `<SYMBOL>_REQUIRES_EXACT_OUT`)
 * and the neutral ones pass through: a ZEC_* code on a non-ZEC order is never
 * shown to the payer (it falls through to the generic handling). ZEC's own
 * answers are untouched (zecUpstreamError).
 */
export function nearPilotUpstreamError(
  symbol: NearPilotSymbol,
  status: number,
  text: string,
): { code: CreateInvoiceErrorCode; message: string } | null {
  if (!isZecRefusalStatus(status)) return null
  let body: any
  try {
    body = JSON.parse(text)
  } catch {
    return null
  }
  const own = new Set([`${symbol}_NOT_ENABLED`, `${symbol}_REQUIRES_EXACT_OUT`])
  const candidates = [body?.data?.errorCode, body?.error?.code, body?.errorCode, body?.code]
  const code = candidates.find((c) => typeof c === 'string' && (own.has(c) || NEAR_PILOT_NEUTRAL_CODES.has(c)))
  if (!code) return null
  const rawMessage = body?.error?.message ?? body?.message
  const upstream = typeof rawMessage === 'string' && rawMessage ? rawMessage.substring(0, 300) : null
  const notEnabled = code === `${symbol}_NOT_ENABLED` || code === `${symbol}_REQUIRES_EXACT_OUT`
  return {
    code: code as CreateInvoiceErrorCode,
    message: upstream ?? (notEnabled ? `${symbol} payments are not available for this order. Pay with another coin.` : code),
  }
}

/** Bound on the read that proves a refused XLM create left no order. */
const XLM_REFUSAL_READ_TIMEOUT_MS = 5_000

const XLM_REFUSALS = {
  XLM_LIMIT_REACHED:
    'XLM (Beta) is at its limit right now. No order was created. Pay with USDC on Stellar instead.',
  XLM_UNAVAILABLE:
    'XLM (Beta) is temporarily unavailable. No order was created. Pay with USDC on Stellar instead.',
} as const

/**
 * The refusal rozo-intents-api states for a native XLM create (503
 * nativePayinPaused), or null for anything else. A limit or capacity message
 * maps to XLM_LIMIT_REACHED, every other pause to XLM_UNAVAILABLE.
 *
 * This names the reason only. It does NOT prove that no order exists: the same
 * 503 is answered when the order was inserted and publishing its payment
 * instructions had an unknown outcome. The caller must also have
 * xlmOrderNotLeft before telling the payer that no order was created.
 */
export function xlmUpstreamRefusal(
  status: number,
  text: string,
): { code: keyof typeof XLM_REFUSALS; message: string } | null {
  if (status !== 503) return null
  let body: any
  try {
    body = JSON.parse(text)
  } catch {
    return null
  }
  if (body?.error?.code !== 'nativePayinPaused') return null
  const code = /reached today's limit|at capacity/i.test(String(body.error.message ?? ''))
    ? 'XLM_LIMIT_REACHED'
    : 'XLM_UNAVAILABLE'
  return { code, message: XLM_REFUSALS[code] }
}

/**
 * Proof, read after a refused XLM create, that the slot holds nothing payable:
 * the order is gone, or it was closed (bounced) without ever getting an
 * address or memo. An unpaid row may still be published and a failed read
 * proves nothing, so both are false.
 */
export function xlmOrderNotLeft(lookup: OrderLookup): boolean {
  if (lookup.state === 'missing') return true
  return lookup.state === 'found' && readPaymentStatus(lookup.row) === 'payment_bounced' && xlmNeverPublished(lookup.row)
}

/**
 * Metadata key holding the SHA-256 (hex) of the ZEC refund address an order
 * was created with. rozo-intents-api keeps the address itself only in
 * metadata.internal.zec_refund_address, which every API response strips, so
 * without this echo a reused order's refund target could never be read back.
 * A digest, not the address, because GET /payments/{id} is public.
 */
export const ZEC_REFUND_DIGEST_KEY = 'zec_refund_address_sha256'

/**
 * Metadata marker written when a custody ZEC order is created WITHOUT a refund
 * address (optional on that rail since 2026-10-13). It is the positive
 * evidence refundAddressReuseBlock needs to hand such an order to another
 * caller; a missing digest alone could also be an older, unreadable binding.
 */
export const ZEC_REFUND_NONE_KEY = 'zec_refund_address_none'

export async function refundAddressDigest(address: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(address))
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * The refund address an existing ZEC order is bound to, as either the plain
 * address (metadata.internal.zec_refund_address, only present if a response
 * ever carries the internal namespace) or the digest mpprouter wrote at
 * create (metadata.zec_refund_address_sha256). Null when neither is readable.
 */
function boundRefundAddress(row: any): { address: string } | { digest: string } | null {
  const metadata = readMetadataObject(row)
  const internal = metadata?.internal
  const plain =
    internal && typeof internal === 'object' ? (internal as Record<string, unknown>).zec_refund_address : undefined
  if (typeof plain === 'string' && plain.trim()) return { address: plain.trim() }
  const digest = metadata?.[ZEC_REFUND_DIGEST_KEY]
  if (typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest)) return { digest }
  return null
}

/**
 * Guard for reusing an existing order when this caller pays with a coin that
 * needs a refund address (ZEC). 1Click binds refundTo at quote time, so a
 * reused order refunds to the address it was created with: hand it back only
 * when that address is provably the one submitted now. Orders whose source is
 * not a refund-address coin are unaffected (null = proceed).
 */
export async function refundAddressReuseBlock(
  row: any,
  submitted: string | null,
  extra: Record<string, unknown>,
  mandatory = true,
): Promise<Response | null> {
  const rowSource = readRowSource(row)
  if (
    rowSource.chainId !== null &&
    !nativeRequiresRefundAddress(rowSource.chainId, String(rowSource.tokenSymbol ?? ''))
  ) {
    return null
  }
  const bound = boundRefundAddress(row)
  // Custody rail (refund address optional): an order provably created without
  // a refund address (ZEC_REFUND_NONE_KEY marker) binds nothing, so any payer
  // of this link may reuse it; late or short payments are resolved manually.
  // A missing digest without the marker stays "cannot be verified".
  if (!mandatory && bound === null && readMetadataObject(row)?.[ZEC_REFUND_NONE_KEY] === true) return null
  let matches = false
  if (bound && submitted) {
    matches =
      'address' in bound
        ? bound.address === submitted
        : bound.digest === (await refundAddressDigest(submitted))
  }
  if (matches) return null
  const expiresAt: string | null = row?.expiresAt ?? null
  // The pilot coins (LTC, DOGE, BCH) name themselves; ZEC's wording is unchanged.
  const rowCoin =
    rowSource.chainId !== null && isOpenRouterOnlyNativeSource(rowSource.chainId, rowSource.tokenSymbol)
      ? String(rowSource.tokenSymbol).toUpperCase()
      : 'ZEC'
  const message =
    `An unpaid ${rowCoin} order already exists for this payment link with a refund address ` +
    (bound ? 'different from the one submitted' : 'that cannot be verified') +
    '. Its refund address cannot be changed. Pay that order only if you control its ' +
    'refund address, otherwise wait for it to expire' +
    (expiresAt ? ` (${expiresAt})` : '') +
    ' and create a new order.'
  return json(409, {
    ok: false,
    code: 'REFUND_ADDRESS_MISMATCH',
    message,
    error: { code: 'REFUND_ADDRESS_MISMATCH', message },
    ...extra,
    rozoPaymentId: row?.id ?? null,
    expiresAt,
  })
}

// ── Reuse of an existing Rozo intent ────────────────────────────────────────
// A row is only safe to hand back when it is still awaiting payment. Any other
// status means money is already in flight or settled, and re-serving the link
// invites a double payment.
// REUSABLE_PAYMENT_STATUS ('payment_unpaid') lives in existing-order.ts.

// Upstream statuses that end an order with the money not kept by us: expired
// unpaid, or bounced / refunded back to the payer.
const STRIPE_ENDED_UNPAID_STATUSES = new Set(['payment_expired', 'payment_refunded', 'payment_bounced'])

type StripeOrderKind = 'reusable' | 'expired' | 'expired_unconfirmed' | 'active'
interface StripeEndedOrder {
  kind: Exclude<StripeOrderKind, 'reusable'>
  row: any
}

/**
 * reusable: awaiting payment and unexpired, safe to hand back.
 * expired:  ended unpaid upstream (expired / refunded / bounced). The payer
 *           needs a new payment link from the merchant.
 * expired_unconfirmed: still payment_unpaid upstream but past expiresAt (or
 *           no usable expiresAt). Upstream has not closed it yet, so a payment
 *           already broadcast can still land: the payer must not be told to
 *           simply pay again.
 * active:   anything else (funded, settling, settled). Never hand back, never
 *           tell the payer to pay again.
 */
function classifyStripeOrderRow(row: any): StripeOrderKind {
  const status = readPaymentStatus(row)
  if (status === REUSABLE_PAYMENT_STATUS) {
    const exp = Date.parse(row?.expiresAt ?? '')
    return Number.isFinite(exp) && exp > Date.now() ? 'reusable' : 'expired_unconfirmed'
  }
  if (status !== null && STRIPE_ENDED_UNPAID_STATUSES.has(status)) return 'expired'
  return 'active'
}

/** The existing Rozo order for a Stripe orderId, or null (missing or lookup failed). */
async function lookupStripeOrderRow(env: Env, orderId: string): Promise<any | null> {
  const r = await lookupIntentsOrder(env, ROZO_APP_ID, orderId)
  return r.state === 'found' && r.row && typeof r.row === 'object' ? r.row : null
}

/**
 * Stripe-branch 409 envelope: code and message at the top level (what the
 * checkout frontends read) and as `error: { code, message }` (the established
 * ORDER_ALREADY_ACTIVE shape).
 */
function stripeConflict(code: string, message: string, extra: Record<string, unknown>): Response {
  return json(409, { ok: false, provider: 'stripe_crypto', code, message, error: { code, message }, ...extra })
}

export const STRIPE_PAYMENT_EXPIRED_MESSAGE =
  'This payment link has expired. Please create a new payment on the merchant site and paste the new link.'

// Upstream closes an unpaid order in an hourly sweep once expiresAt + 60 min
// has passed (rozo-intents-api expire-stale-unpaid-orders), so a late payment
// can still be recognized for up to about 2 hours.
export const STRIPE_PAYMENT_EXPIRED_UNCONFIRMED_MESSAGE =
  'This payment link has expired. If you already sent a payment, do not pay again: ' +
  'it can take up to 2 hours to be confirmed, and you can check its status. ' +
  'If you did not pay, please create a new payment on the merchant site and paste the new link.'

function stripeEndedOrderResponse(invoiceKey: string, ended: StripeEndedOrder): Response {
  const status = readPaymentStatus(ended.row)
  const base = {
    invoiceKey,
    rozoPaymentId: ended.row?.id ?? null,
    status,
    expiresAt: ended.row?.expiresAt ?? null,
  }
  if (ended.kind === 'expired') {
    return stripeConflict('PAYMENT_EXPIRED', STRIPE_PAYMENT_EXPIRED_MESSAGE, { ...base, confirmed: true })
  }
  if (ended.kind === 'expired_unconfirmed') {
    return stripeConflict('PAYMENT_EXPIRED', STRIPE_PAYMENT_EXPIRED_UNCONFIRMED_MESSAGE, {
      ...base,
      confirmed: false,
    })
  }
  return stripeConflict(
    'ORDER_ALREADY_ACTIVE',
    `An order already exists for this invoice and is no longer awaiting ` +
      `payment (status: ${status ?? 'unknown'}). Do not pay again. ` +
      `Poll the payment status instead.`,
    {
      ...(status && STRIPE_PAID_STATUSES.has(status) ? { alreadyPaid: true } : {}),
      ...base,
    },
  )
}

// Upstream statuses meaning the payer's funds arrived.
const STRIPE_PAID_STATUSES = new Set(['payment_payin_completed', 'payment_payout_completed'])

// readPaymentStatus / readRowSource live in existing-order.ts (shared with
// quote-invoice's read-only existingOrder summary).

/**
 * True when the row's source is known AND differs from what this caller asked
 * for. An unknown row source is not treated as a mismatch (nothing to compare).
 */
function sourceDiffers(
  rowSource: { chainId: string | null; tokenSymbol: string | null; receive?: 'shielded' | 'transparent' | null },
  source: ResolvedSource,
): boolean {
  if (rowSource.chainId === null) return false
  if (rowSource.chainId !== source.chainId || rowSource.tokenSymbol !== source.tokenSymbol) return true
  return zecReceiveDiffers(rowSource, source)
}

/**
 * Same ZEC coin, different pay-in mode: a transparent order is never handed to
 * a payer who asked for shielded and vice versa (the addresses, the amount
 * rules and the refund path differ). A row without the field is transparent.
 */
function zecReceiveDiffers(
  rowSource: { chainId: string | null; tokenSymbol: string | null; receive?: 'shielded' | 'transparent' | null },
  source: ResolvedSource,
): boolean {
  if (rowSource.tokenSymbol !== 'ZEC' || source.tokenSymbol !== 'ZEC') return false
  return (rowSource.receive ?? 'transparent') !== requestedZecReceive(source)
}

/**
 * Ask the Rozo payment-api to re-checkout an unpaid intent against a different
 * source chain/token, so a caller who wants to pay from another chain is not
 * silently handed the previous caller's chain.
 *
 * The upstream endpoint gates this itself: the row must still be
 * payment_unpaid, and EURC destinations / Stellar Direct orders are rejected
 * with `checkoutNotAllowed`. On success it returns the updated payment row.
 */
async function rotateExistingSource(
  env: Env,
  paymentId: string,
  source: ResolvedSource,
  timer?: StageTimer,
  // XMR fencing deadline (modes on / draining only); absent = no deadline, as before.
  signal?: AbortSignal,
): Promise<
  { ok: true; row: any } | { ok: false; code: string; message?: string; detected?: PaymentDetected }
> {
  let resp: Response
  try {
    resp = await fetch(
      `${ROZO_INTENTS_BASE}/payments/${encodeURIComponent(paymentId)}/checkout`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-API-Key': env.ROZO_INTENTS_API_KEY,
        },
        body: JSON.stringify({
          source: { chainId: source.chainId, tokenSymbol: source.tokenSymbol },
        }),
        ...(signal ? { signal } : {}),
      },
    )
  } catch (err: any) {
    timer?.mark('upstream')
    return { ok: false, code: `network_error (${err?.message ?? 'unknown error'})` }
  }

  let text: string
  try {
    text = await resp.text()
  } catch (err: any) {
    if (!signal) throw err
    return { ok: false, code: `network_error (${err?.message ?? 'body aborted'})` }
  }
  if (timer) {
    timer.mark('upstream')
    timer.upstreamServerTiming = resp.headers.get('Server-Timing')
  }
  if (!resp.ok) {
    let code = `HTTP ${resp.status}`
    let message: string | undefined
    let detected: PaymentDetected | undefined
    try {
      const parsed: any = JSON.parse(text)
      const upstream = parsed?.error?.code ?? parsed?.code ?? parsed?.error
      if (typeof upstream === 'string' && upstream) code = upstream
      const upstreamMessage = parsed?.error?.message ?? parsed?.message
      if (typeof upstreamMessage === 'string' && upstreamMessage) message = upstreamMessage
      if (code === UPSTREAM_PAYMENT_DETECTED) detected = readPaymentDetected(parsed)
      // Native rotation refusal: a payin already landed on the current
      // address. Same meaning as paymentDetected, but upstream sends no
      // detected block, so answer with the default message and never hand the
      // old address back as payable.
      else if (code === UPSTREAM_PAYIN_ALREADY_DETECTED) detected = readPaymentDetected({ data: parsed?.data })
    } catch {
      // Non-JSON error body — the HTTP status is the best code we have.
    }
    return {
      ok: false,
      code,
      ...(message ? { message } : {}),
      ...(detected ? { detected } : {}),
    }
  }

  let row: any
  try {
    row = JSON.parse(text)
  } catch {
    return { ok: false, code: 'non_json_response' }
  }
  if (!row) return { ok: false, code: 'empty_response' }
  return { ok: true, row }
}

/**
 * Upstream codes that mean "this rotation is not available" for a source
 * class that rozo-intents-api gates behind a switch. They are reported as the
 * code this route used before the class could be rotated, so callers see no
 * difference while the switch is off.
 *
 * Lightning (app_config LIGHTNING_ROTATION): lightningRotationUnsupported for a
 * rotation into Lightning, checkoutNotAllowed for a rotation out of a
 * Lightning order, invalidRequest / invalidChainId for upstreams without
 * Lightning rotation (invalidChainId is what they answer for a rotation into
 * Lightning). Mapped only when Lightning is involved, so a non-Lightning
 * checkoutNotAllowed keeps its own label.
 * Native coins (app_config NATIVE_ROTATION): invalidRequest (switch off) or
 * nativeRotationUnsupported (coin/order not supported).
 */
const LIGHTNING_NOT_ROTATABLE_UPSTREAM = new Set([
  'lightningRotationUnsupported',
  'checkoutNotAllowed',
  'invalidRequest',
  'invalidChainId',
])

/**
 * Rotating a Lightning order OUT to another source is only safe once
 * rozo-intents-api retires the old BOLT11 on rotation (#672, #674). Upstreams
 * without that would rotate the order and leave the old invoice payable
 * (double pay), so until LIGHTNING_ROTATE_OUT_ENABLED is "true" a mismatch on
 * a Lightning order is refused locally without calling /checkout. Rotation
 * INTO Lightning always passes through: older upstreams refuse it themselves.
 */
function lightningRotateOutEnabled(env: Env): boolean {
  return env.LIGHTNING_ROTATE_OUT_ENABLED === 'true'
}
const NATIVE_NOT_ROTATABLE_UPSTREAM = new Set(['invalidRequest', 'nativeRotationUnsupported'])

export function rotationFailureCode(
  upstreamCode: string,
  involved: { lightning: boolean; native: boolean },
  upstreamMessage?: string,
): string {
  let mapped: string | null = null
  if (involved.lightning && LIGHTNING_NOT_ROTATABLE_UPSTREAM.has(upstreamCode)) {
    mapped = 'lightning_not_rotatable'
  } else if (involved.native && NATIVE_NOT_ROTATABLE_UPSTREAM.has(upstreamCode)) {
    mapped = 'native_not_rotatable'
  }
  if (!mapped) return upstreamCode
  // Keep the upstream reason so the warning still says why.
  return upstreamMessage ? `${mapped}: ${upstreamMessage}` : mapped
}

/**
 * Rozo payment-api refused a coin/chain switch because money already sits on
 * the order's current deposit address (pre-switch check, rozo-intents-api
 * checkout-prescan.ts, behind app_config CHECKOUT_SWITCH_PRESCAN). The order
 * is NOT rotated; the money is being credited by the existing recovery. The
 * caller must show "payment received, processing" and never a new address.
 */
export const UPSTREAM_PAYMENT_DETECTED = 'paymentDetected'
/** Native rotation refusal (rozo-intents-api NATIVE_ROTATION): payin already seen. */
export const UPSTREAM_PAYIN_ALREADY_DETECTED = 'payinAlreadyDetected'

/**
 * Order statuses that refuse any further payment: money is in flight or
 * settled. Explicit allowlist, deliberately narrower than "not unpaid":
 * payment_expired / payment_bounced / payment_refunded and anything unknown
 * keep the full re-read after a failed rotation.
 */
export const TERMINAL_ROTATION_REFUSAL_STATUSES: ReadonlySet<string> = new Set([
  'payment_started',
  'payment_payin_completed',
  'payment_bridging',
  'payment_payout_started',
  'payment_payout_review',
  'payment_payout_completed',
  'payment_completed',
])

// rozo-intents-api payment-api/checkout.ts status gate: the row is read and
// refused BEFORE any write, so this refusal proves /checkout did not commit.
const UPSTREAM_STATUS_REFUSAL =
  /^Payment status is "([a-z_]+)"\. Only payment_unpaid can be re-targeted\.$/

/**
 * The order status a failed /checkout proves, or null.
 *
 * Only the status gate of rozo-intents-api's /checkout qualifies:
 * code `checkoutNotAllowed` with the exact message
 * `Payment status is "<status>". Only payment_unpaid can be re-targeted.`
 * and a status in TERMINAL_ROTATION_REFUSAL_STATUSES. The same code is also
 * used for EURC / Stellar Direct / NEAR / ZEC / app gates on an UNPAID order,
 * so the code alone is never enough. Everything else (network error, 5xx,
 * non-JSON, statusChanged, unknown code or message) returns null and keeps the
 * full re-read contract.
 */
export function terminalRotationRefusalStatus(code: string, message?: string): string | null {
  if (code !== 'checkoutNotAllowed' || typeof message !== 'string') return null
  const m = UPSTREAM_STATUS_REFUSAL.exec(message)
  if (!m) return null
  return TERMINAL_ROTATION_REFUSAL_STATUSES.has(m[1]) ? m[1] : null
}

export interface PaymentDetected {
  message: string
  chainId: string | null
  chainName: string | null
  tokenSymbol: string | null
  amount: string | null
}

export function readPaymentDetected(parsed: any): PaymentDetected {
  const d = parsed?.data?.detected ?? {}
  const str = (v: unknown) => (typeof v === 'string' && v ? v : null)
  return {
    message:
      str(parsed?.error?.message) ??
      'We received a payment on this order. It is being processed, please do not pay again.',
    chainId: str(d.chainId),
    chainName: str(d.chainName),
    tokenSymbol: str(d.tokenSymbol),
    amount: str(d.amount),
  }
}

/** 409 body for a refused switch. Same shape on the Coinbase and Stripe lines. */
export function paymentDetectedBody(
  detected: PaymentDetected,
  ids: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ok: false,
    code: 'PAYMENT_DETECTED',
    error: { code: 'PAYMENT_DETECTED', message: detected.message },
    ...ids,
    status: 'payment_unpaid',
    detected,
  }
}

/** Upstream flag on a rotated row: the previous address could not be checked. */
function previousAddressFields(row: any): Record<string, unknown> {
  const v = row?.previousAddressCheck
  return v === 'clear' || v === 'unavailable' ? { previousAddressCheck: v } : {}
}

/**
 * Re-read a payment's current status straight from the Rozo payment-api.
 *
 * Used to close the lookup→rotate race: the row can leave payment_unpaid
 * between our idempotency lookup and the /checkout call (a payer funds it
 * mid-flight), in which case rotation fails with `checkoutNotAllowed` and the
 * pre-fetched row we hold is stale. Returns null when the status cannot be
 * determined (treated by callers as "unknown, keep the pre-fetched view").
 */
async function refetchPaymentStatus(env: Env, paymentId: string): Promise<string | null> {
  return readPaymentStatus(await refetchPaymentRow(env, paymentId))
}

/**
 * Re-read the FULL payment row (GET /payments/:id) from the Rozo Intents read
 * base: payment-read when ROZO_INTENTS_READ_BASE is set, else payment-api.
 * Returns null when it cannot be read (network error, non-2xx, non-JSON).
 */
async function refetchPaymentRow(env: Env, paymentId: string): Promise<any | null> {
  try {
    const resp = await fetch(
      `${intentsReadBase(env)}/payments/${encodeURIComponent(paymentId)}`,
      { method: 'GET', headers: { 'X-API-Key': env.ROZO_INTENTS_API_KEY } },
    )
    if (!resp.ok) return null
    const row: any = await resp.json().catch(() => null)
    return row && typeof row === 'object' ? row : null
  } catch {
    return null
  }
}

/** Rotation-failure reason when the request set keepExistingSource: true. */
export const CALLER_KEEPS_SOURCE = 'caller_keeps_source'

/** Human-readable note for a mismatch we could not rotate away. */
function sourceMismatchWarning(
  rowSource: { chainId: string | null; tokenSymbol: string | null },
  source: ResolvedSource,
  reason: string,
): string {
  if (reason === CALLER_KEEPS_SOURCE) {
    return (
      `Requested ${source.tokenSymbol} on chain ${source.chainId}, but the existing ` +
      `order for this invoice pays ${rowSource.tokenSymbol ?? 'unknown'} on chain ` +
      `${rowSource.chainId ?? 'unknown'}; it was kept on that source because the ` +
      `request set keepExistingSource (${reason}). Either pay with the existing ` +
      `source shown above, or wait for the order to expire and create a new one.`
    )
  }
  if (reason === 'zec_receive_mode_mismatch') {
    return (
      `Requested a ${requestedZecReceive(source)} ZEC pay-in, but the existing order for this ` +
      `invoice is a ${(rowSource as { receive?: string | null }).receive ?? 'transparent'} one; an order's pay-in mode ` +
      `is never switched. Either pay the existing order as shown above, or wait for it to expire ` +
      `and create a new one.`
    )
  }
  return (
    `Requested ${source.tokenSymbol} on chain ${source.chainId}, but the existing ` +
    `order for this invoice pays ${rowSource.tokenSymbol ?? 'unknown'} on chain ` +
    `${rowSource.chainId ?? 'unknown'}; switching it failed (${reason}), so the ` +
    `requested source was not applied. Either pay with the existing source shown ` +
    `above, or wait for the order to expire and create a new one.`
  )
}

// Discount formula: callerPays = max(invoice - 5, invoice × 100/105)
// Small invoices get ~4.76% off; large invoices cap discount at exactly $5.
// All math done in atomic USDC (6 decimals) to avoid float drift.
export function computeCallerPaysAtomic(invoiceAtomic: bigint): bigint {
  const fiveAtomic = 5_000_000n
  const subFive = invoiceAtomic > fiveAtomic ? invoiceAtomic - fiveAtomic : 0n
  // floor(invoice × 100 / 105)
  const ratio = (invoiceAtomic * 100n) / 105n
  return subFive > ratio ? subFive : ratio
}

// USDC has 6 decimals. Parse "10.00" → 10_000_000n; "9.523809" → 9_523_809n.
// Truncates extra precision (no rounding). Throws on invalid input.
export function parseUsdc(amountDecimal: string): bigint {
  return parseUsdcAtomic(amountDecimal)
}

export function formatUsdc(atomic: bigint): string {
  return formatUsdcAtomic(atomic)
}

export function pricingFields(pricing: CheckoutPricing) {
  return {
    original: formatUsdc(pricing.originalAtomic),
    serviceFee: formatUsdc(pricing.serviceFeeAtomic),
    callerPays: formatUsdc(pricing.callerPaysAtomic),
    feeBps: pricing.feeBps,
    pricingVersion: pricing.pricingVersion,
  }
}

/**
 * Recover the exact signed pricing snapshot from a v2 quote receipt.
 * The raw fee-eligibility client identity is bound too, so a zero-fee CLI or
 * sanitized lookalike quote cannot be replayed by the browser when its canary
 * is enabled. v1 receipts simply return null and are repriced using the current
 * policy (safe backwards compatibility).
 */
function pricingFromReceipt(
  receipt: QuoteReceiptPayload | null,
  originalAtomic: bigint,
  merchant: string,
): CheckoutPricing | null {
  // v3 binds an authenticated server-side checkout channel. The legacy
  // caller-supplied client label remains forbidden as a pricing identity.
  if (receipt?.v !== 3 || receipt.client !== null) return null
  if (receipt.channel !== null && receipt.channel !== 'agent-beta') return null
  if (
    receipt.pricingVersion !== CHECKOUT_PRICING_VERSION ||
    receipt.original === undefined ||
    receipt.serviceFee === undefined ||
    receipt.callerPays === undefined ||
    receipt.feeBps === undefined
  ) {
    return null
  }
  try {
    const signedOriginal = parseUsdc(receipt.original)
    const signedFee = parseUsdc(receipt.serviceFee)
    const signedCallerPays = parseUsdc(receipt.callerPays)
    if (
      signedOriginal !== originalAtomic ||
      signedOriginal + signedFee !== signedCallerPays ||
      computeServiceFeeAtomic(signedOriginal, receipt.feeBps) !== signedFee
    ) {
      return null
    }
    // An exempt merchant can only ever carry a zero fee. For everyone else the
    // signed rate is honoured for the receipt's 60s life even if the env gate
    // moves meanwhile: the quote the user saw is the price they pay.
    if (!isFeeEligibleMerchant(merchant) && (receipt.feeBps !== 0 || signedFee !== 0n)) {
      return null
    }
    return {
      originalAtomic: signedOriginal,
      serviceFeeAtomic: signedFee,
      callerPaysAtomic: signedCallerPays,
      feeBps: receipt.feeBps,
      pricingVersion: CHECKOUT_PRICING_VERSION,
    }
  } catch {
    return null
  }
}

function readMetadataObject(row: any): Record<string, unknown> | null {
  let metadata = row?.metadata
  if (typeof metadata === 'string') {
    try {
      metadata = JSON.parse(metadata)
    } catch {
      return null
    }
  }
  return metadata && typeof metadata === 'object' && !Array.isArray(metadata)
    ? metadata as Record<string, unknown>
    : null
}

/**
 * Reuse is safe only when the payable intent still represents this exact
 * price. Legacy zero-fee rows are accepted when their amount matches; once a
 * fee is enabled, missing/partial pricing metadata fails closed.
 */
export function pendingPricingMatches(row: any, pricing: CheckoutPricing, expectedReceiver?: string): boolean {
  // An order created before the 2026-11-24 funder rotation pays out to the
  // compromised funder: never hand it out again (fail closed until it expires).
  if (paysRetiredFunder(row)) return false
  // FUNDER_TIERS_ENABLED only: an order that does not pay out to the selected
  // tier wallet is never handed out either (undefined = flag off, no check).
  if (paysOtherThanTier(row, expectedReceiver)) return false
  const source = readRowSource(row)
  // exactOut rows (Lightning, native coins) carry the USD price on the
  // destination; their source amount is in BTC / coin units.
  const exactOutRow =
    source.chainId === 'lightning' ||
    isNativeSymbol(String(source.chainId ?? ''), String(source.tokenSymbol ?? ''))
  const rowAmountRaw = exactOutRow
    ? row?.destination?.amount ?? row?.destination_amount
    : row?.source?.amount ?? row?.source_amount

  let amountMatches: boolean | null = null
  if (typeof rowAmountRaw === 'string') {
    try {
      amountMatches = parseUsdc(rowAmountRaw) === pricing.callerPaysAtomic
    } catch {
      amountMatches = null
    }
  }

  const metadata = readMetadataObject(row)
  const candidates = [metadata, metadata?.internal]
  const expected = pricingFields(pricing)
  const stored = candidates.find((candidate) =>
    candidate &&
    typeof candidate === 'object' &&
    ['original', 'serviceFee', 'callerPays', 'feeBps', 'pricingVersion'].some(
      (key) => key in candidate,
    ),
  ) as Record<string, unknown> | undefined

  const metadataMatches = !!stored && (
    stored.original === expected.original &&
    stored.serviceFee === expected.serviceFee &&
    stored.callerPays === expected.callerPays &&
    stored.feeBps === expected.feeBps &&
    stored.pricingVersion === expected.pricingVersion
  )

  // Reuse requires positive pricing evidence. A readable exact amount is
  // sufficient when upstream omits metadata. If amount is unavailable, an
  // exact persisted pricing tuple is required; otherwise rollback could report
  // the original price while returning a link that still collects a fee.
  if (amountMatches === false) return false
  if (amountMatches === true) return !stored || metadataMatches
  return metadataMatches
}

function pricingMismatchResponse(
  providerFields: Record<string, unknown>,
  row: any,
): Response {
  return json(409, {
    ok: false,
    ...providerFields,
    error: {
      code: 'LEGACY_PRICING_ORDER_PENDING',
      message:
        'An unpaid order for this invoice exists under different pricing and ' +
        'cannot be reused. Wait for it to expire, then create a new order.',
    },
    rozoPaymentId: row?.id ?? null,
    expiresAt: row?.expiresAt ?? null,
  })
}

function quoteReceiptErrorResponse(
  providerFields: Record<string, unknown> = {},
): Response {
  return json(409, {
    ok: false,
    ...providerFields,
    error: {
      code: 'QUOTE_RECEIPT_INVALID_OR_EXPIRED',
      message:
        'The signed quote is invalid, expired, or does not match this request. ' +
        'Request a fresh quote before creating the invoice.',
    },
  })
}

function quoteReceiptRequiredResponse(
  providerFields: Record<string, unknown> = {},
): Response {
  return json(409, {
    ok: false,
    ...providerFields,
    error: {
      code: 'QUOTE_RECEIPT_REQUIRED',
      message:
        'This priced checkout requires a signed quote from invoice-details. ' +
        'Refresh the invoice details before creating it.',
    },
  })
}

/**
 * Every create-invoice response, success or error, carries a `Server-Timing`
 * header with the stage breakdown (StageTimer), plus the upstream intents
 * `Server-Timing` as `X-Upstream-Server-Timing` when upstream sent one.
 */
export async function handleCreateInvoice(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
  // Set only by the XMR Beta route (xmr-beta.ts), never from a request: that
  // caller holds the link's XMR lock itself, so the lock must not refuse it.
  // `fence` is the XMR claim this call writes under (fenceBeforeWrite).
  internal?: { xmrBetaInternal?: boolean; fence?: MutationFence },
): Promise<Response> {
  const timer = new StageTimer()
  // Checkout lease (xmr-beta-store.ts) taken inside, released here whatever
  // the answer, so an XMR swap can never start while this request mutates the
  // link's order, and this request never mutates it while a swap is active.
  const lease: LeaseHandle = { linkId: null, holder: null }
  let res: Response
  try {
    res = await handleCreateInvoiceTimed(request, env, timer, ctx, internal?.xmrBetaInternal === true, lease, internal?.fence)
  } finally {
    if (lease.holder) await releaseCheckoutLease(env, lease)
  }
  const stages = timer.stages()
  // Everything between the upstream call and the response is the post-create
  // re-reads (status / slot re-checks) plus building the body.
  if ('upstream' in stages && !('post' in stages)) timer.mark('post')
  try {
    res.headers.set('Server-Timing', timer.header())
  } catch {
    // Immutable headers (a Response passed through from fetch): copy it.
    res = new Response(res.body, res)
    res.headers.set('Server-Timing', timer.header())
  }
  const upstreamTiming = relayableUpstreamTiming(timer.upstreamServerTiming)
  if (upstreamTiming) res.headers.set('X-Upstream-Server-Timing', upstreamTiming)
  // System-side create failures alert Rozo Ops (deduped, after the response
  // via waitUntil; the response is not changed).
  scheduleCreateFailureAlert(env, ctx, 'create-invoice', res, timer.alertNote)
  return res
}

const UPSTREAM_TIMING_MAX_CHARS = 512

/**
 * Upstream `Server-Timing` as relayed in X-Upstream-Server-Timing: Cloudflare
 * edge entries (cfL4, cfEdge, ...) are dropped, as they describe the hop to
 * upstream rather than upstream's own work, and the result is capped at 512
 * chars. Everything else is kept verbatim. Null when nothing is left.
 */
export function relayableUpstreamTiming(raw: string | null): string | null {
  if (!raw) return null
  const kept = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry && !/^cf/i.test(entry))
    .join(', ')
  return kept ? kept.slice(0, UPSTREAM_TIMING_MAX_CHARS) : null
}

/**
 * The stored copy of the merchant link (payment-link-store) is best effort by
 * design: with an ExecutionContext the D1 write runs after the response is
 * sent (`post` stage measured 300 ms of a 5.7 s fresh create, 2026-10-30);
 * without one (tests, direct calls) it is awaited as before.
 */
function deferBestEffort(ctx: ExecutionContext | undefined, work: Promise<unknown>): Promise<unknown> {
  if (!ctx) return work
  ctx.waitUntil(work.catch(() => undefined))
  return Promise.resolve()
}

async function handleCreateInvoiceTimed(
  request: Request,
  env: Env,
  timer: StageTimer,
  ctx?: ExecutionContext,
  xmrBetaInternal = false,
  lease: LeaseHandle = { linkId: null, holder: null },
  claimFence?: MutationFence,
): Promise<Response> {
  // Set once a lock is held (lease below, or the XMR route's claim): every
  // Rozo-order write is then re-verified and deadline-bound. Null in mode off.
  let fence: MutationFence | null = claimFence ?? null
  if (request.method !== 'POST') {
    return json(405, { error: 'Method not allowed' })
  }

  if (!env.PAYINVOICE_ADMIN_SECRET) {
    return errorResponse(500, {
      code: 'SERVER_MISCONFIGURED',
      message: 'PAYINVOICE_ADMIN_SECRET is not configured',
    })
  }
  if (!env.ROZO_INTENTS_API_KEY) {
    return errorResponse(500, {
      code: 'SERVER_MISCONFIGURED',
      message: 'ROZO_INTENTS_API_KEY is not configured',
    })
  }

  // Anti-abuse gate: per-IP hourly rate limit + global hourly creation circuit
  // breaker (fail-open on DO error). Same-payment reuse is handled below via the
  // idempotency lookup; this caps raw creation volume from a spray/botnet.
  const gate = await checkCreateInvoiceGate(request, env)
  timer.mark('gate')
  if (!gate.ok) {
    const res =
      gate.reason === 'global_circuit_open'
        ? errorResponse(503, {
            code: 'SERVICE_UNAVAILABLE',
            message: 'Invoice creation is temporarily paused. Please try again shortly.',
          })
        : json(429, {
            error: 'Too many invoice creation requests. Please try again later.',
            code: 'RATE_LIMITED',
            message: 'Too many invoice creation requests. Please try again later.',
            scope: 'router_ip_hour',
            limit: gate.limit,
            retryAfterSeconds: gate.retryAfterSeconds,
          })
    res.headers.set('Retry-After', String(gate.retryAfterSeconds))
    return res
  }

  let parsed: unknown
  try {
    parsed = await request.json()
  } catch {
    return errorResponse(400, { code: 'INVALID_INPUT', message: 'Invalid JSON body' })
  }

  // Optional payer contact email (see contact-email.ts). Validated before any
  // provider branch so a bad address is a clear 400 everywhere, never a silent
  // drop. Forwarded on create only as the payment-api `email` field.
  const emailResult = normalizeContactEmail(
    parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>).email
      : undefined,
  )
  if (!emailResult.ok) {
    return errorResponse(400, { code: 'INVALID_EMAIL', message: emailResult.message })
  }
  const emailField = emailResult.email ? { email: emailResult.email } : {}
  // Optional browser device id (see device-id-forward.ts). Never fails the
  // request: a missing or malformed value is dropped. Forwarded on create
  // only, so payment-api can record that this browser created the order.
  const deviceId = readDeviceId(parsed)
  const deviceField = deviceIdField(deviceId)

  // Bitrefill: direct exactOut to the Bitrefill receiving address (no funder).
  if (
    parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
    (parsed as Record<string, unknown>).provider === 'bitrefill'
  ) {
    // For the create-failure alert only: the validated source (never raw
    // input) and the amount, when they parse. The Bitrefill handler resolves
    // and validates them itself.
    timer.alertNote.provider = 'bitrefill'
    try {
      const brSource = resolveSource((parsed as Record<string, unknown>).source, ALL_NATIVE_SOURCES)
      if (brSource.resolved) {
        timer.alertNote.chainId = brSource.resolved.chainId
        timer.alertNote.tokenSymbol = brSource.resolved.tokenSymbol
      }
      const brAmount = ((parsed as Record<string, any>).bitrefill as Record<string, unknown> | undefined)?.amount
      if (typeof brAmount === 'string' && /^\d{1,12}(\.\d{1,6})?$/.test(brAmount)) {
        timer.alertNote.invoiceAtomic = parseUsdc(brAmount)
      }
    } catch {
      // Alert context only; the handler below answers the request.
    }
    return handleBitrefillCreateInvoice(
      request,
      env,
      parsed as Record<string, unknown>,
      resolveSource,
      emailResult.email,
      deviceId,
    )
  }

  // `admin stop checkout-intake` (checkout-control.ts): no new funder-paid
  // merchant-invoice order (Coinbase, Stripe Crypto, rozotest) while paused,
  // and no reuse or coin switch of an existing one either, so nothing hands
  // out a deposit address. Checked before any upstream read or write.
  // Bitrefill (above) is paid by Intents directly and is not affected.
  // Delivery of orders already paid is the separate delivery switch.
  if (await checkoutIntakePaused(env)) {
    timer.mark('intake_paused')
    return checkoutIntakePausedResponse()
  }

  const { normalized, error, link_id_detected, provider_detected, raw_url } =
    normalizePayInvoiceBody(parsed)
  if (!normalized || error) {
    return errorResponse(400, {
      code: error?.code ?? 'INVALID_INPUT',
      message: error?.message ?? 'Could not normalize request body.',
      hint: error?.hint,
      normalized_input: error?.normalized_input,
      link_id_detected: link_id_detected ?? null,
      route_capabilities: error?.route_capabilities,
    })
  }

  // Source override (optional). If caller provided `source`, validate against
  // the whitelist; otherwise default to Base USDC.
  //
  // This runs BEFORE the provider branch on purpose. It used to sit after the
  // Stripe early-return, so a Stripe caller's `source` was silently dropped and
  // the intent was forced to Base USDC — worse than rejecting it, because the
  // caller was charged on a chain they did not ask for with no error. Both
  // providers now share one source-resolution path and one error contract.
  // Internal test invoice (rozotest_<cents>_<nonce>_<sig>): skips the
  // Coinbase quote and opens every native coin, so native checkout can be
  // exercised end to end with a few cents before a chain is public.
  const testIdCandidate = 'payment_id' in normalized ? normalized.payment_id : null
  let testInvoiceCents: number | null = null
  if (isTestPaymentId(testIdCandidate)) {
    // The XMR route (and only it) passes its own 30.00 USD test invoice;
    // every other caller keeps the TEST_MAX_CENTS rule.
    testInvoiceCents = xmrBetaInternal
      ? await verifyXmrTestPaymentId(env.ROZO_TEST_LINK_SECRET, testIdCandidate as string)
      : await verifyTestPaymentId(env.ROZO_TEST_LINK_SECRET, testIdCandidate as string)
    if (testInvoiceCents === null) {
      return errorResponse(400, {
        code: 'INVALID_INPUT',
        message: 'Invalid test payment id.',
      })
    }
  }
  // Beta coins (NATIVE_SOURCES_BETA, e.g. ZEC) join only when the request
  // carries ?beta=<symbol>, for test invoices too.
  const nativeAllowed: ReadonlySet<string> = withBetaSources(
    testInvoiceCents !== null ? ALL_NATIVE_SOURCES : parseNativeSources(env.NATIVE_SOURCES),
    env.NATIVE_SOURCES_BETA,
    request.url,
  )

  const sourceRaw = (parsed as Record<string, unknown> | null)?.source
  const sourceResult = resolveSource(sourceRaw, nativeAllowed)

  // Caller provenance. Never fails the request — bad input is dropped, not rejected.
  const provenance: CallerProvenance = {}
  const clientRaw = (parsed as Record<string, unknown> | null)?.client
  const clientLabel = resolveClient(clientRaw)
  if (clientLabel) provenance.client = clientLabel
  const payMethod = resolvePayMethod((parsed as Record<string, unknown> | null)?.pay_method)
  if (payMethod) provenance.pay_method = payMethod
  const landingParam = resolveLandingParam((parsed as Record<string, unknown> | null)?.landing_param)
  if (landingParam) provenance.landing_param = landingParam
  // Kept OUT of `provenance`: that object is spread into order metadata, which
  // GET /payments/{id} returns to anyone holding the id. The hint (UA, IP) goes
  // upstream as a header only; payment-api files it under its server-only
  // `internal` namespace.
  const forwardedHint = forwardedClientHintHeader(request, clientLabel)

  // Channel attribution rides as a top-level intent field, untouched. The web
  // checkout has been sending it since launch and this route dropped it, so
  // every order was stored unattributed. payment-api owns the whitelist.
  const attributionRaw = (parsed as Record<string, unknown> | null)?.attribution
  // Identity fields (install_id, account_hash) are stripped from the forwarded
  // copy: only the regex-validated values in orderAttribution below may reach
  // upstream, so an unvalidated value never travels. Clients must send ONLY
  // the sha256 hash as account_hash, never a raw OpenRouter account id or API
  // key; a non-hash value is dropped here, never stored.
  const attributionField = forwardedAttributionField(attributionRaw)
  // Order-level attribution (surface + campaign), written to
  // metadata.attribution on creation only. Separate from the passthrough above
  // and from pricing: it is computed here and only ever spread into metadata.
  const orderAttribution = attributionMetadata(buildOrderAttribution(attributionRaw, request))
  const receiptRaw = (parsed as Record<string, unknown> | null)?.quoteReceipt
  // ROZO Referral B3 (src/referral/create-hook.ts): only a request that names
  // a rewards order takes this path; every other request is unchanged.
  const referralReq = checkReferralRequest(env, (parsed as Record<string, unknown> | null)?.rewardsOrderId)
  if (!referralReq.ok) {
    return errorResponse(referralReq.status, {
      code: referralReq.code as any,
      message: referralReq.message,
      normalized_input: normalized,
      link_id_detected,
    })
  }
  let referralCallerPays: string | null = null
  let referralIssued: { grantId: string; intentsOrderId: string } | null = null
  if (sourceResult.error) {
    return errorResponse(400, {
      code: sourceResult.error.code,
      message: sourceResult.error.message,
      normalized_input: normalized,
      link_id_detected,
      // Surface supported (chainId, tokenSymbol) combos so agents self-correct.
      ...(sourceResult.error.supported ? { supported_sources: sourceResult.error.supported } : {}),
    } as CreateInvoiceError & { supported_sources?: Record<string, string[]> })
  }
  const source = sourceResult.resolved
  timer.alertNote.chainId = source.chainId
  timer.alertNote.tokenSymbol = source.tokenSymbol
  timer.alertNote.provider = provider_detected === 'stripe_crypto' ? 'stripe_crypto' : 'coinbase'
  const nativeSource = isNativeSymbol(source.chainId, source.tokenSymbol)
  // On-chain BTC (chain 9000, Beta). Lightning BTC has chainId 'lightning' and
  // is never this; both are tokenSymbol 'BTC', so never branch on the symbol alone.
  const btcOnchain = isBtcOnchain(source.chainId, source.tokenSymbol)

  // Echo of the invoice URL the CALLER supplied in THIS request (in its
  // normalized spelling: http upgraded to https, and a bare Coinbase id or the
  // Base wallet wrapper rewritten to the payments.coinbase.com URL, see
  // canonicalCoinbaseCheckoutUrl), so a client
  // that keeps only our response can still link back to the merchant's own
  // invoice page. This discloses nothing new: the caller already holds this
  // exact string, and we hand back only what they just sent us.
  //
  // The invariant this must NOT break: for Stripe the URL carries a replayable
  // /pay/<blob> session hash, so it is still never stored in Rozo metadata,
  // never logged, and never returned by any endpoint that looks an order up by
  // id (invoice-status, invoice-details, the Rozo intent object) — only this
  // same-request echo. Omitted when the caller identified the invoice by
  // payment_id rather than a URL; we do not resolve one on their behalf.
  const invoiceUrlEcho = raw_url ? { invoiceUrl: raw_url } : {}

  // Pay-in intent override (optional). Only 'stellar_payin_contracts' is
  // recognized: the upstream payment-api then freezes the order in contract
  // pay-in mode (per-payment Stellar C-address, no memo needed) instead of the
  // classic hub G-address + memo, and its response exposes
  // receiverAddressContract + receiverMemoContract (emitted together, contract
  // orders only — database.ts gates the fields on the frozen mode). The mode is
  // frozen at create time upstream, so a reused unpaid order created without it
  // cannot be upgraded by rotation — that case is reported, not silently kept.
  const intentRaw = (parsed as Record<string, unknown> | null)?.intent
  let payinIntent: 'stellar_payin_contracts' | null = null
  if (intentRaw !== undefined && intentRaw !== null && intentRaw !== '') {
    if (intentRaw !== 'stellar_payin_contracts') {
      return errorResponse(400, {
        code: 'INVALID_INTENT',
        message:
          'intent must be "stellar_payin_contracts" when provided. Sent: ' +
          (typeof intentRaw === 'string'
            ? intentRaw.substring(0, 60)
            : `(${typeof intentRaw})`),
        normalized_input: normalized,
        link_id_detected,
      })
    }
    // Contract pay-in is Stellar USDC only: native XLM pays the classic hub
    // with a memo (design 20261108 section 2(b)), never the contract rail.
    if (source.chainId !== '1500' || isStellarXlm(source.chainId, source.tokenSymbol)) {
      return errorResponse(400, {
        code: 'INVALID_INTENT',
        message:
          'intent "stellar_payin_contracts" requires source {"chainId":"1500","tokenSymbol":"USDC"} (Stellar). ' +
          'Native XLM cannot use the contract pay-in.',
        normalized_input: normalized,
        link_id_detected,
      })
    }
    payinIntent = 'stellar_payin_contracts'
  }

  // Optional memo-free Stellar USDC (routes/stellar-dedicated-create.ts):
  // ignored unless STELLAR_DEDICATED_CREATE_INVOICE is "on".
  // Rule: only Coinbase payment links get it. Stripe crypto invoices always
  // stay on the shared address plus memo (their create body, reuse and
  // fulfillment lock are separate); tested in
  // tests/create-invoice-stellar-dedicated.test.ts.
  const stellarDedicated =
    provider_detected !== 'stripe_crypto' &&
    wantsStellarDedicated(
      env,
      (parsed as Record<string, unknown> | null)?.stellarPayinMode,
      source,
      payinIntent,
    )
  // Dedicated creates only, default off (routes/intents-region.ts). Started
  // here so it runs while the quote is fetched; never rejects.
  const createRegionProbe = stellarDedicated ? probeRegion(dedicatedCreateRegion(env)) : null

  // Optional `keepExistingSource`. Only the literal boolean `true` turns it on;
  // any other value (absent, false, "true", 1, null) is ignored, like the other
  // never-failing optional fields, so existing callers are unaffected. When on,
  // an existing unpaid order whose source differs from the requested one is
  // returned as it is (sourceMismatch, reason caller_keeps_source) instead of
  // being switched to the requested source.
  const keepExistingSource =
    (parsed as Record<string, unknown> | null)?.keepExistingSource === true

  // Stripe crypto create-invoice: resolve the session, create/reuse a Rozo
  // intent, and seed the locked fulfillment record. Fulfillment itself is
  // money movement done by the (disabled-by-default) Supabase pay-invoice
  // Stripe branch, driven later by the webhook. Coinbase is unaffected.
  if (provider_detected === 'stripe_crypto') {
    if (nativeSource) {
      return errorResponse(400, {
        code: 'UNSUPPORTED_SOURCE',
        message: 'Native coin payment is only available for Coinbase payment links.',
        normalized_input: normalized,
        link_id_detected,
      })
    }
    const stripeUrl = (normalized as { url?: string }).url
    if (!stripeUrl) {
      // Should be unreachable: provider_detected requires a URL. Never echo it.
      return errorResponse(400, {
        code: 'INVALID_INPUT',
        message: 'Stripe invoice requires a url.',
      })
    }
    return handleStripeCreateInvoice(
      stripeUrl,
      env,
      source,
      provenance,
      typeof receiptRaw === 'string' ? receiptRaw : null,
      forwardedHint,
      payinIntent,
      orderAttribution,
      emailResult.email,
      timer,
      deviceId,
      keepExistingSource,
    )
  }

  // Beta ZEC (a coin that carries a payer refund address). Near rail: the
  // transparent refund address is required up front (rozo-intents-api passes
  // it to 1Click as refundTo; we hold no ZEC wallet). Custody rail (founder
  // 2026-10-13): optional, since the deposit address is our own wallet and a
  // late or short payment is handled manually; a provided one is still
  // checked and forwarded.
  const zecRail = parseZecRail(env.ZEC_RAIL)
  // Shielded pay-in (stage 2, 2026-11-02): only on the custody rail and only
  // when the request carries ?beta=zec_shielded (the checkout sets it for the
  // beta link); otherwise the flag is refused, never silently downgraded to a
  // transparent order the payer did not ask for.
  const shieldedSource = source.shielded === true
  if (shieldedSource && !zecShieldedAvailable(nativeAllowed, zecRail, request.url)) {
    return errorResponse(400, {
      code: 'ZEC_SHIELDED_NOT_ENABLED',
      message: 'Shielded ZEC pay-in is not enabled for this checkout. Pay with transparent ZEC or USDC/USDT instead.',
      normalized_input: normalized,
      link_id_detected,
    })
  }
  // A shielded order has no refund path (a short or late payment is handled
  // as anomaly funds upstream), so no refund address is required or accepted.
  // ZEC in either mode: the merchant-link expiry rule applies (zecCoin); the
  // refund-address rules apply to transparent ZEC only (refundAddressCoin).
  const zecCoin = nativeRequiresRefundAddress(source.chainId, source.tokenSymbol)
  const refundAddressCoin = !shieldedSource && zecCoin
  const refundAddressMandatory =
    refundAddressCoin && nativeRefundAddressMandatory(source.chainId, source.tokenSymbol, zecRail)
  let refundAddress: string | null = null
  const rawRefundAddress = (parsed as Record<string, unknown> | null)?.refund_address
  // Any non-blank value counts as given (a number or object is then refused by
  // resolveRefundAddress), so only a truly absent/blank field is optional.
  const refundAddressGiven =
    rawRefundAddress !== undefined &&
    rawRefundAddress !== null &&
    !(typeof rawRefundAddress === 'string' && rawRefundAddress.trim() === '')
  if (shieldedSource && refundAddressGiven) {
    return errorResponse(400, {
      code: 'ZEC_SHIELDED_REFUND_ADDRESS_NOT_APPLICABLE',
      message: 'A shielded ZEC pay-in has no refund address. Remove refund_address, or pay with transparent ZEC.',
      normalized_input: normalized,
      link_id_detected,
    })
  }
  // NEAR 1Click pilot coins (LTC@9001, DOGE@9003, BCH@9004): near rail only
  // whatever ZEC_RAIL says, refund address mandatory and checksum-verified
  // per coin (never defaulted, never a Rozo address), OpenRouter invoices
  // and rozotest_ invoices only (checked once the merchant is known).
  const nearPilotCoin = isOpenRouterOnlyNativeSource(source.chainId, source.tokenSymbol)
    ? (source.tokenSymbol as NearPilotSymbol)
    : null
  if (nearPilotCoin) {
    const r = await resolveUtxoRefundAddress(nearPilotCoin, rawRefundAddress)
    if (!r.ok) {
      return errorResponse(400, {
        code: r.code,
        message: r.message,
        normalized_input: normalized,
        link_id_detected,
      })
    }
    refundAddress = r.address
  } else if (refundAddressCoin && (refundAddressMandatory || refundAddressGiven)) {
    const r = resolveRefundAddress(rawRefundAddress)
    if (!r.ok) {
      return errorResponse(400, {
        code: r.code,
        message: r.message,
        normalized_input: normalized,
        link_id_detected,
      })
    }
    refundAddress = r.address
  }

  let quote: any
  const normalizedPaymentId =
    'payment_id' in normalized ? normalized.payment_id : link_id_detected
  const receipt =
    typeof receiptRaw === 'string' && normalizedPaymentId
      ? await verifyQuoteReceipt(
          receiptRaw,
          normalizedPaymentId,
          env.PAYINVOICE_ADMIN_SECRET,
        )
      : null

  if (testInvoiceCents !== null) {
    quote = {
      invoice: { amount: (testInvoiceCents / 100).toFixed(2) },
      merchant: TEST_MERCHANT_NAME,
      linkId: testIdCandidate,
    }
  } else if (receipt) {
    quote = {
      invoice: { amount: receipt.amount },
      merchant: receipt.merchant,
      linkId: receipt.paymentId,
    }
  } else {
    // Backward compatibility: a missing or invalid receipt gets a fresh
    // server-side quote while pricing is disabled. Once a browser fee is active,
    // the policy check below rejects invalid receipts instead of silently
    // changing a price the customer may already have seen.
    let quoteResp: Response
    let quoteErrorDetail: string | null = null
    try {
      quoteResp = await fetch(QUOTE_INVOICE_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-admin-secret': env.PAYINVOICE_ADMIN_SECRET,
        },
        body: JSON.stringify(normalized),
      })

      // A freshly-created Coinbase v3 session can briefly read as not payable
      // before its CREATED state is visible on the next provider read. Retry one
      // ambiguous conflict after a short bounded delay. Definitive paid/used
      // states are never retried or softened.
      if (
        !quoteResp.ok &&
        quoteResp.status === 409 &&
        normalizedPaymentId?.startsWith('paymentSession_')
      ) {
        const firstDetail = await quoteResp.text()
        quoteErrorDetail = firstDetail
        let hasGenericLinkConflict = false
        try {
          const parsed = JSON.parse(firstDetail) as { code?: unknown; error?: { code?: unknown } }
          hasGenericLinkConflict =
            parsed?.code === 'LINK_USED_OR_EXPIRED' ||
            parsed?.error?.code === 'LINK_USED_OR_EXPIRED'
        } catch {
          // Non-JSON conflicts are not the known Coinbase readiness race.
        }
        const definitive =
          /PAYMENT_SESSION_STATUS_[A-Z_]+/.test(firstDetail) ||
          /already fully used/i.test(firstDetail)
        if (hasGenericLinkConflict && !definitive) {
          await new Promise((resolve) => setTimeout(resolve, 250))
          quoteResp = await fetch(QUOTE_INVOICE_URL, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-admin-secret': env.PAYINVOICE_ADMIN_SECRET,
            },
            body: JSON.stringify(normalized),
          })
          quoteErrorDetail = null
        }
      }
    } catch (err: any) {
      return errorResponse(502, {
        code: 'QUOTE_FETCH_FAILED',
        message: `Quote upstream unreachable: ${err?.message ?? 'unknown error'}`,
        normalized_input: normalized,
        link_id_detected,
      })
    }

    if (!quoteResp.ok) {
      const detail = quoteErrorDetail ?? await quoteResp.text()
      if (quoteResp.status === 409 || quoteResp.status === 410) {
        // Upstream 409 detail carries the real Coinbase state, e.g.
        // "payment session is not payable: PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED"
        // or "payment link already fully used (1/1)". A captured session or a
        // fully-used single-use link means the invoice was PAID — surface that
        // distinctly so the FE can show a success state instead of "expired".
        const paymentStatus =
          detail.match(/PAYMENT_SESSION_STATUS_[A-Z_]+/)?.[0] ?? null
        const alreadyPaid =
          paymentStatus === 'PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED' ||
          /already fully used/i.test(detail)
        if (alreadyPaid) {
          return errorResponse(409, {
            code: 'PAYMENT_ALREADY_PAID',
            message: 'This payment link has already been paid.',
            hint: 'No further action needed — the payment completed successfully.',
            normalized_input: normalized,
            link_id_detected,
            ...(paymentStatus ? { payment_status: paymentStatus } : {}),
          })
        }
        return errorResponse(quoteResp.status, {
          code: 'LINK_USED_OR_EXPIRED',
          message: 'Payment link has already been used or has expired.',
          hint: 'Request a new payment link from the merchant.',
          normalized_input: normalized,
          link_id_detected,
          ...(paymentStatus ? { payment_status: paymentStatus } : {}),
        })
      }
      // Same split as quote-invoice: a link agentapi could not find (404) or
      // refused to quote (other 4xx) is the caller's link being dead, not our
      // upstream being down. Only a 5xx or an unreachable agentapi stays 502,
      // so a stale link no longer reads as "server error" to the buyer or as
      // one of our 5xx in the Cloudflare alert.
      if (quoteResp.status === 404) {
        return errorResponse(404, {
          code: 'LINK_NOT_FOUND',
          message: 'No such payment link. It may have been deleted, or the link may be mistyped.',
          hint: detail.substring(0, 300),
          normalized_input: normalized,
          link_id_detected,
        })
      }
      // 401/403/408/429 describe our own relationship with agentapi (rejected
      // admin secret, timeout, throttling), not a dead link — they stay 502 so
      // the outage still reaches the Cloudflare 5xx alert.
      if (
        quoteResp.status >= 400 &&
        quoteResp.status < 500 &&
        !UPSTREAM_OUR_FAULT_4XX.has(quoteResp.status)
      ) {
        return errorResponse(422, {
          code: 'LINK_NOT_PAYABLE',
          message: 'This payment link cannot be quoted.',
          hint: detail.substring(0, 300),
          normalized_input: normalized,
          link_id_detected,
        })
      }
      return errorResponse(502, {
        code: 'QUOTE_FETCH_FAILED',
        message: 'Quote upstream returned an error.',
        hint: detail.substring(0, 300),
        normalized_input: normalized,
        link_id_detected,
      })
    }

    try {
      quote = await quoteResp.json()
    } catch {
      return errorResponse(502, {
        code: 'QUOTE_FETCH_FAILED',
        message: 'Quote upstream returned non-JSON body.',
        normalized_input: normalized,
        link_id_detected,
      })
    }
  }
  timer.mark('quote')

  const invoiceAmount: string | undefined = quote?.invoice?.amount
  const merchantName: string | null = quote?.merchant ?? null
  const linkId: string | null = quote?.linkId ?? link_id_detected ?? null
  if (!invoiceAmount || !merchantName) {
    return errorResponse(502, {
      code: 'QUOTE_FETCH_FAILED',
      message: 'Quote response missing invoice.amount or merchant.',
      hint: JSON.stringify(quote).substring(0, 300),
      normalized_input: normalized,
      link_id_detected,
    })
  }
  // OpenRouter only (founder 2026-12-13, "only for pay openrouter first"):
  // a pilot coin pays an OpenRouter Coinbase invoice (the merchant name from
  // the server-side quote or its signed receipt, the same matcher XMR uses,
  // Venice NOT included) or an internal rozotest_ invoice. Refused before any
  // order read or write.
  // Native XLM (Beta) is merchant_openrouter only too (founder 2026-12-15 X2).
  const openRouterOnlyCoin = nearPilotCoin ?? (isStellarXlm(source.chainId, source.tokenSymbol) ? 'XLM' : null)
  if (openRouterOnlyCoin && testInvoiceCents === null && !isOpenRouterQuote(merchantName)) {
    return errorResponse(400, {
      code: 'UNSUPPORTED_SOURCE',
      message: `${openRouterOnlyCoin} (Beta) can only pay OpenRouter invoices. Pay with USDC/USDT instead.`,
      normalized_input: normalized,
      link_id_detected,
    })
  }

  // XMR mutual exclusion (xmr-beta-store.ts): take this link's checkout lease
  // right after the read-only quote, before any order read or write. Refused
  // while an XMR swap is being created or is active (its provider sends USDC
  // to the order's current address, so no other checkout may reuse, rotate or
  // replace that order), and 503 when the lock cannot be verified. With
  // XMR_BETA_MODE "off" this returns at once without touching any store. The
  // XMR route's own call already holds the link and skips this.
  if (!xmrBetaInternal) {
    const taken = await acquireCheckoutLease(env, linkId)
    if (!taken.ok) return taken.response
    Object.assign(lease, { linkId: taken.linkId, holder: taken.holder, version: taken.version, value: taken.value })
    if (taken.linkId && taken.holder) fence = { kind: 'lease', linkId: taken.linkId, holder: taken.holder }
  }

  // External link deadline for the checkout page (`linkExpiresAt`). Started
  // only after the quote succeeded, so a bad link fails exactly as before, and
  // run in parallel with the rest of the flow. Never rejects.
  const linkExpiresAtPromise: Promise<string | null> =
    testInvoiceCents !== null
      ? Promise.resolve(null)
      : resolveCoinbaseLinkExpiry(linkId ?? normalizedPaymentId)

  // Celo (beta): the payout waits for finality, so the merchant link must
  // outlive it. Checked here, before ANY upstream operation (fresh create,
  // reuse, or rotating a live order onto Celo). Unknown expiry fails closed.
  // Checked only, not handed to rozo-intents-api (no Celo-side re-check there).
  // The same check runs again on a reused order that pays from Celo (below).
  const celoLinkLifeCheck = async () =>
    checkZecLinkExpiry(
      testInvoiceCents !== null
        ? new Date(Date.now() + TEST_INVOICE_LINK_LIFE_MS).toISOString()
        : await linkExpiresAtPromise,
      Date.now(),
      CELO_MIN_LINK_LIFE_MS,
      'Celo',
    )
  // The check above only sees the REQUESTED source. An existing Celo order
  // handed back for a request of another coin (reuse with rotation refused,
  // failed or not attempted; or the winner of a create conflict) must pass
  // the same two gates before its pay instructions leave: the row's own coin
  // must be Celo USDT or USDC (any other or unknown coin is refused) and the
  // merchant link must outlive CELO_MIN_LINK_LIFE_MS (unknown expiry fails
  // closed).
  // Otherwise only the order id and status are returned, never its address,
  // link or raw row. Non-Celo rows: null (no change).
  const celoReuseBlock = async (
    row: any,
    rowSource: { chainId: string | null; tokenSymbol: string | null },
  ): Promise<Response | null> => {
    if (!isCeloChain(rowSource.chainId)) return null
    const refuse = (status: number, code: string, message: string) =>
      json(status, {
        ok: false,
        code,
        message,
        error: { code, message },
        linkId,
        rozoPaymentId: row?.id ?? null,
        status: readPaymentStatus(row),
      })
    if (!celoTokenAccepted(rowSource.tokenSymbol)) {
      return refuse(
        409,
        'CELO_NOT_ENABLED',
        'The unpaid order for this payment link pays from Celo, which is not available here. ' +
          'Do not pay it; request another coin to switch the order.',
      )
    }
    const check = await celoLinkLifeCheck()
    return check.ok ? null : refuse(400, 'MERCHANT_LINK_EXPIRES_TOO_SOON', check.message)
  }
  if (isCeloChain(source.chainId)) {
    const check = await celoLinkLifeCheck()
    if (!check.ok) {
      return errorResponse(400, {
        code: 'MERCHANT_LINK_EXPIRES_TOO_SOON',
        message: check.message,
        normalized_input: normalized,
        link_id_detected,
      })
    }
  }

  // Step 2: compute the browser-only fee (default off), or honor the exact
  // signed v3 quote snapshot when the same client submits it within its TTL.
  let invoiceAtomic: bigint
  try {
    invoiceAtomic = parseUsdc(invoiceAmount)
    timer.alertNote.invoiceAtomic = invoiceAtomic
  } catch (e: any) {
    return errorResponse(502, {
      code: 'QUOTE_FETCH_FAILED',
      message: `Quote returned unparseable amount: ${e?.message ?? invoiceAmount}`,
      normalized_input: normalized,
      link_id_detected,
    })
  }
  const currentPricing = resolveCheckoutPricing(
    invoiceAtomic,
    merchantName,
    env.CHECKOUT_WEB_FEE_BPS,
  )
  if (!receipt && currentPricing.feeBps > 0) {
    return typeof receiptRaw === 'string'
      ? quoteReceiptErrorResponse({ linkId })
      : quoteReceiptRequiredResponse({ linkId })
  }
  const receiptPricing = pricingFromReceipt(
    receipt,
    invoiceAtomic,
    merchantName,
  )
  if (
    (currentPricing.feeBps > 0 && receipt?.v === 3 && !receiptPricing) ||
    (receipt?.v === 1 && currentPricing.feeBps !== 0)
  ) {
    return quoteReceiptErrorResponse({ linkId })
  }
  const guestHash = (parsed as Record<string, unknown> | null)?.rewardsGuestHash
  if (guestHash !== undefined && (!referralSubsidyEnabled(env) || typeof guestHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(guestHash) || testInvoiceCents !== null || !isOpenRouterQuote(merchantName) ||
      referralReq.rewardsOrderId !== null || !linkId)) return json(400, { ok: false, code: 'INVALID_GUEST_SESSION' })
  const guestBinding = typeof guestHash === 'string' ? await guestMarker(guestHash) : undefined
  function markerMatches(row: any) {
    const metadata = readMetadataObject(row)
    const marker = metadata?.rewardsGuestBinding ??
      (metadata?.internal as Record<string, unknown> | undefined)?.rewardsGuestBinding
    return marker === guestBinding
  }
  const guestMismatch = () => json(409, { ok: false, code: 'GUEST_SESSION_MISMATCH' })
  async function checkGuest(row: any, fresh = false): Promise<Response | null> {
    if (!fresh && !markerMatches(row)) return guestMismatch()
    if (typeof guestHash !== 'string') return null
    const bound = await bindGuest(env, row?.id, linkId!, guestHash, pricing.originalAtomic, pricing.serviceFeeAtomic).catch(() => false)
    return bound ? null : json(503, { ok: false, code: 'GUEST_BINDING_UNAVAILABLE' })
  }
  const pricing = receiptPricing ?? currentPricing
  const priced = pricingFields(pricing)
  const callerPays = priced.callerPays
  // Funder tier (FUNDER_TIERS_ENABLED only). Off: the legacy funder, no
  // check, byte-identical orders. On: the tier that will pay this Coinbase
  // invoice is the order's receiver; a refusal creates nothing. Checked
  // before any upstream operation (reuse, rotation or create).
  // The ceiling depends on the requested source: STABLE_ORDER_CAP_USD only
  // for an auto-return stablecoin; any other source keeps the source-unaware
  // FUNDER_COINBASE_ORDER_CAP_USD here (its own lower cap answers below, with
  // its own error code). Settlement re-checks strictly per source.
  const stableSource = isAutoReturnStableSource(source.chainId, source.tokenSymbol) ? source : undefined
  const funder = resolveFunder(env, 'coinbase', invoiceAtomic, stableSource)
  if (!funder.ok) return funderRefusedResponse(funder.reason, { normalized_input: normalized, link_id_detected })
  // Per-source cap for non-native sources (stablecoins, Lightning): the
  // Coinbase funder ceiling is above ORDER_CAP_USD for transparent ZEC, so
  // these keep their own cap here, on the invoice amount (the quantity the
  // funder ceiling always compared for them). Refused with the same 400
  // FUNDER_TIER_REFUSED / over_order_cap answer the funder gave before, which
  // the checkout already shows as the over-the-limit message. Applies with
  // FUNDER_TIERS_ENABLED off too. Native coins are capped on callerPays below.
  if (!nativeSource && invoiceAtomic > orderCapAtomicFromUsd(orderCapUsdFor(source.chainId, source.tokenSymbol))) {
    return funderRefusedResponse('over_order_cap', { normalized_input: normalized, link_id_detected })
  }
  const settlementReceiver = funder.address
  const tierReceiver = funder.expectedFunder
  // A reusable order is settled by the wallet it actually pays out to
  // (resolvePayingFunder, kind by creator: tron_ton_alpha or coinbase), so it
  // is reusable when that destination is a configured paying wallet, whatever
  // the amount's nominal tier. Otherwise it is never handed out. Flag off:
  // undefined (no check).
  const expectedReceiverFor = (row: any): string | undefined => {
    if (tierReceiver === undefined) return undefined
    const receiver = row?.destination?.receiverAddress ?? row?.destination_receiver_address
    // A reused order is (re)targeted to the requested source, so the cap is
    // the requested source's (settlement re-checks the order's own source).
    const payer = resolvePayingFunder(env, coinbaseOrderKind(row), invoiceAtomic, receiver, stableSource)
    return payer.ok ? payer.address : 'not-a-paying-wallet'
  }
  // Shielded ZEC orders have their own cap (ZEC_SHIELDED_MAX_USD, default
  // $3,500 = intents ZEC_SHIELD_CAPS.max_order_usd), checked right before a
  // FRESH shielded create (shieldedCapBlock below) so that an existing order
  // of the other mode is still reported as a mode mismatch first. The
  // transparent custody cap (ZEC_MAX_USD) is untouched. rozo-intents-api stays
  // the final gate.
  const nativeCap = nativeMaxUsdFor(source.chainId, env.NATIVE_MAX_USD, zecRail)
  const shieldedCap = Math.min(zecShieldedMaxUsd(env.ZEC_SHIELDED_MAX_USD), nativeCap)
  const shieldedCapBlock = (): Response | null =>
    shieldedSource && Number(callerPays) > shieldedCap
      ? errorResponse(400, {
          code: 'UNSUPPORTED_SOURCE',
          message: `Shielded ZEC payment is limited to $${shieldedCap} per invoice. Pay with transparent ZEC or USDC/USDT instead.`,
          normalized_input: normalized,
          link_id_detected,
        })
      : null
  // On-chain BTC band per invoice, code constants by limits mode
  // (BTC_ONCHAIN_LIMITS: test_only $0.50 to $1.00 unless exactly "beta",
  // then $10 to $3,500); BTC_ONCHAIN_MAX_USD may only lower the cap. Checked
  // on callerPays (fee included), never on a client-sent amount.
  // rozo-intents-api (BTC_CUSTODY_MODE) stays the final gate.
  const btcMode = parseBtcOnchainLimits(env.BTC_ONCHAIN_LIMITS)
  const btcMin = btcOnchainMinUsd(btcMode)
  const btcCap = Math.min(nativeCap, btcOnchainMaxUsd(env.BTC_ONCHAIN_MAX_USD, btcMode))
  if (btcOnchain && !(Number(callerPays) >= btcMin)) {
    return errorResponse(400, {
      code: 'UNSUPPORTED_SOURCE',
      message: `On-chain BTC payment (Beta) needs at least $${btcMin} per invoice. Pay with USDC/USDT instead.`,
      normalized_input: normalized,
      link_id_detected,
    })
  }
  if (nativeSource && Number(callerPays) > (btcOnchain ? btcCap : nativeCap)) {
    return errorResponse(400, {
      code: 'UNSUPPORTED_SOURCE',
      message: `Native coin payment is limited to $${btcOnchain ? btcCap : nativeCap} per invoice. Pay with USDC/USDT instead.`,
      normalized_input: normalized,
      link_id_detected,
    })
  }
  const originalStr = priced.original
  const discountStr = '0'
  const title = buildCheckoutTitle(merchantName, pricing)
  // Per-order merchant identity for the Rozo payment response (founder
  // 2026-09-22). Every order this route creates is filed under the single
  // aggregator appId OPENROUTER_APP_ID, and the payment response's
  // `merchant` block is otherwise built purely from that appId's merchants
  // row -- so an invoice for any other merchant rendered "Pay OpenRouter" on
  // invoice.rozo.ai, which displays merchant.name/description directly.
  // merchantName is the real merchant from the upstream quote (required
  // above: a missing one already 502s), so this needs no per-merchant config
  // and a new merchant works the moment the quote names it. Presentation
  // only -- appId, settlement, fees and webhooks are unchanged.
  const merchantDisplay = {
    merchantName,
    merchantDescription: `${merchantName} via ROZO Checkout`,
  }

  // Step 3a: idempotency — if an order already exists for this Coinbase
  // link, reuse it instead of creating a new one. The Rozo payment-api
  // exposes GET /payments/order/:appId/:orderId for this purpose; we use
  // the pl_* id as the orderId so the same Coinbase link always maps to
  // the same Rozo intent. An expired hit is treated as a miss (so callers
  // never get a dead payment link back).
  //
  // Contract pay-in supersede: upstream freezes the pay-in mode at create
  // time, and an orderId stays taken forever (getPaymentByOrderId has no
  // status/expiry filter — even an expired order blocks it), so a classic
  // order can never be upgraded in place NOR re-created under the same
  // orderId. When the caller explicitly asks for `stellar_payin_contracts`
  // and the stored order for the base orderId is classic (the common FE
  // sequence: a default-source create on page load, then the user picks the
  // contract rail), we create a SEPARATE contract-mode order under a
  // deterministic, versioned variant orderId (`<linkId>__contract`, then
  // `__contract2`/`__contract3` if a variant expired) instead of reusing the
  // classic one. The webhook normalizes the suffix away, so both sibling
  // orders share ONE per-link fulfillment record and the Coinbase invoice
  // can only ever be settled once. The classic order stays live until it
  // expires — the response warns callers not to pay it.
  const orderId = linkId
  // The orderId step 3b creates under; switched to a contract-variant slot
  // when superseding an existing classic order.
  let createOrderId: string | null = orderId
  let supersededClassic: any = null

  // Tri-state: only an explicit 404 means the orderId slot is free. Any other
  // failure (network, 5xx, malformed body) is 'error' — treating it as a free
  // slot could hand out a payable sibling while the order that failed to read
  // is already settling the same invoice (codex round-2 P1).
  const lookupOrder = (id: string): Promise<OrderLookup> =>
    lookupIntentsOrder(env, OPENROUTER_APP_ID, id)

  // Earlier orders (all expired, none live) the fresh create in step 3b
  // replaces. Re-checked after the create so a late payment that lands on one
  // of them mid-request cannot leave two payable orders behind.
  let replacedRows: any[] = []
  // Before handing out a fresh order that replaced expired ones, re-read
  // them: a late payment may have revived one meanwhile (recovery paths). An
  // unreadable status fails closed: the next call rescans every slot and its
  // in-flight check answers from the real state.
  const replacedRowsBlock = async (): Promise<Response | null> => {
    if (replacedRows.length === 0) return null
    // One read per replaced row (the full row: a quote-expired ZEC custody
    // order stays payment_unpaid upstream and is judged by its source.zec).
    const nowRows = await Promise.all(
      replacedRows.map((r) => refetchPaymentRow(env, String(r?.id ?? ''))),
    )
    const nowStatuses = nowRows.map((row) => (row ? readPaymentStatus(row) : null))
    if (nowStatuses.some((st) => st === null)) {
      return errorResponse(502, {
        code: 'INTENTS_API_FAILED',
        stage: 'order_lookup',
        upstream_status: null,
        message:
          'Could not re-check the earlier orders for this payment link. Retry shortly.',
        normalized_input: normalized,
        link_id_detected,
      })
    }
    const revivedIdx = nowStatuses.findIndex(
      // An XLM order still without address and memo cannot be paid; one that
      // got them meanwhile counts as revived (never two payable orders).
      (st, i) => st !== 'payment_expired' && !custodyQuoteExpiredUnfunded(nowRows[i]) && !xlmNeverPublished(nowRows[i]),
    )
    if (revivedIdx < 0) return null
    const revived = replacedRows[revivedIdx]
    return json(409, {
      ok: false,
      error: {
        code: 'ORDER_ALREADY_ACTIVE',
        message:
          `An earlier order for this invoice is no longer expired ` +
          `(status: ${nowStatuses[revivedIdx]}). Do not pay again. ` +
          `Poll the payment status instead.`,
      },
      linkId,
      rozoPaymentId: revived?.id ?? null,
      status: nowStatuses[revivedIdx],
      expiresAt: revived?.expiresAt ?? null,
    })
  }

  if (orderId) {
    // Scan the base orderId and every contract-variant slot in parallel. The
    // `__retryN` re-order slots can only be taken once the base order has
    // expired, so they are read only then (a new link costs no extra calls).
    const firstIds = [orderId, ...contractVariantIds(orderId)]
    let allIds = firstIds
    let scanned = await Promise.all(firstIds.map((id) => lookupOrder(id)))
    const baseScan = scanned[0]
    const baseLive = baseScan.state === 'found' && isLive(baseScan.row)
    if (baseScan.state === 'found' && !baseLive) {
      const retryIds = retryOrderIds(orderId)
      const more = await Promise.all(retryIds.map((id) => lookupOrder(id)))
      allIds = [...firstIds, ...retryIds]
      scanned = [...scanned, ...more]
    }
    timer.mark('slots')
    const failedLookup = scanned.find(
      (r): r is { state: 'error'; status: number | null } => r.state === 'error',
    )
    if (failedLookup) {
      return errorResponse(502, {
        code: 'INTENTS_API_FAILED',
        stage: 'order_lookup',
        upstream_status: failedLookup.status,
        message:
          'Could not verify the existing orders for this payment link. ' +
          'Retry shortly — creating a new order without that check could ' +
          'invite a double payment.',
        normalized_input: normalized,
        link_id_detected,
      })
    }
    const entries = allIds.map((id, i) => {
      const r = scanned[i]
      const row = r.state === 'found' ? r.row : null
      // isLive: expiresAt in the future AND not a ZEC custody order whose
      // quote expired unfunded (that one is replaceable, see relink-guard).
      const live = row ? isLive(row) : false
      const slot: 'base' | 'contract' | 'retry' =
        i === 0 ? 'base' : i < firstIds.length ? 'contract' : 'retry'
      return { id, row, live, slot, status: row ? readPaymentStatus(row) : null }
    })

    // Every order for this link settles the SAME Coinbase invoice (the
    // webhook fulfillment record is keyed by the base link id), so a funded /
    // in-flight / settled sibling blocks EVERY caller in both pay-in modes:
    // handing back an unpaid sibling as payable would invite a second payment
    // that can never be fulfilled twice. Expiry does NOT clear the block — a
    // payment can still be settling after expiresAt (codex round-2 P1); only
    // upstream's own terminal 'payment_expired' status frees the link.
    const inFlight = entries.find(
      (e) =>
        e.row &&
        e.status !== null &&
        e.status !== REUSABLE_PAYMENT_STATUS &&
        e.status !== 'payment_expired' &&
        // A bounced XLM order that never got an address or memo (its
        // reservation was refused) moved no money and blocks nothing.
        !xlmNeverPublished(e.row),
    )
    if (inFlight) {
      return json(409, {
        ok: false,
        error: {
          code: 'ORDER_ALREADY_ACTIVE',
          message:
            `An order already exists for this invoice and is no longer awaiting ` +
            `payment (status: ${inFlight.status ?? 'unknown'}). Do not pay again — ` +
            `poll the payment status instead.`,
        },
        linkId,
        rozoPaymentId: inFlight.row?.id ?? null,
        status: inFlight.status,
        expiresAt: inFlight.row?.expiresAt ?? null,
      })
    }

    const linkSpentResponse = () =>
      errorResponse(409, {
        code: 'LINK_USED_OR_EXPIRED',
        message: 'Payment link has already been used or has expired.',
        hint: 'Request a new payment link from the merchant.',
        normalized_input: normalized,
        link_id_detected,
      })
    // Later slots of one family are always newer (a slot is only allocated
    // once the earlier ones are taken), so "newest live" is the last match.
    const newestLive = (pred: (e: (typeof entries)[number]) => boolean) =>
      [...entries].reverse().find((e) => e.row && e.live && pred(e)) ?? null
    const liveContract = newestLive((e) => isContractRow(e.row))
    const liveClassic = newestLive((e) => !isContractRow(e.row) && e.slot !== 'contract')

    // Fresh create with no live order: pick the first free slot and, when the
    // link already has (expired) orders, require every one of them to be
    // provably unfunded (relink-guard.ts). Never two live orders per link.
    const freshCreate = async (
      candidates: ReadonlyArray<(typeof entries)[number]>,
    ): Promise<Response | null> => {
      const free = candidates.find((e) => !e.row) ?? null
      if (!free) {
        // Every re-order slot used: the link really is spent for us.
        return previousRows().length > 0 ? paymentExpiredResponse(true) : linkSpentResponse()
      }
      const previous = previousRows()
      if (previous.length > 0) {
        const guard = await checkPreviousOrdersUnfunded(env, previous)
        timer.mark('relink')
        if (!guard.ok) {
          if (guard.reason === 'previous_order_funded' || guard.reason === 'previous_order_funds_found') {
            return json(409, {
              ok: false,
              code: 'ORDER_ALREADY_ACTIVE',
              message: PREVIOUS_ORDER_FUNDED_MESSAGE,
              error: { code: 'ORDER_ALREADY_ACTIVE', message: PREVIOUS_ORDER_FUNDED_MESSAGE },
              reason: guard.reason,
              linkId,
              rozoPaymentId: guard.rozoPaymentId,
              status: guard.status,
              expiresAt: guard.expiresAt,
            })
          }
          return paymentExpiredResponse(false, guard)
        }
        replacedRows = previous
      }
      createOrderId = free.id
      return null
    }
    const previousRows = () => entries.filter((e) => e.row && !e.live).map((e) => e.row)
    const paymentExpiredResponse = (
      confirmed: boolean,
      guard?: Extract<RelinkCheck, { ok: false }>,
    ) => {
      const message = confirmed
        ? 'This payment link has expired for Rozo checkout. Please create a new payment on the merchant site and paste the new link.'
        : PREVIOUS_ORDER_PENDING_MESSAGE
      const newest = [...entries].reverse().find((e) => e.row)?.row ?? null
      return json(409, {
        ok: false,
        code: 'PAYMENT_EXPIRED',
        message,
        error: { code: 'PAYMENT_EXPIRED', message },
        confirmed,
        ...(guard ? {
          reason: guard.reason,
          retryable: true,
          // Advisory polling contract, NOT permission to skip the relink guard.
          // Keep PAYMENT_EXPIRED for clients that already handle this envelope.
          continuation: {
            state: 'checking_previous_payment',
            retryAfterSeconds: 30,
            // Preserve the latest payment preference, which may belong to
            // a different sibling than guard.rozoPaymentId (the blocker).
            sourcePaymentId: newest?.id ?? null,
            source: readRowSource(newest),
          },
        } : {}),
        linkId,
        rozoPaymentId: guard?.rozoPaymentId ?? newest?.id ?? null,
        status: guard?.status ?? (newest ? readPaymentStatus(newest) : null),
        expiresAt: guard?.expiresAt ?? newest?.expiresAt ?? null,
      })
    }

    let existing: any = null
    // Set when `existing` is a stale stablecoin order (past its deadline,
    // proven unfunded) chosen for an in-place re-quote: it is never handed
    // back as payable unless /checkout gives it a live deadline again.
    let expiredRequote = false
    let expiredRequoteSiblings: any[] = []
    if (payinIntent) {
      if (liveContract) {
        existing = liveContract.row
      } else if (liveClassic) {
        // Live classic order + explicit intent → supersede at the first free
        // contract-variant slot. All slots consumed means the contract rail
        // for this link is spent. The classic row skips the pricing check —
        // it is not returned; the new order is priced fresh below.
        const firstFreeVariant = entries.find((e) => e.slot === 'contract' && !e.row) ?? null
        if (!firstFreeVariant) return linkSpentResponse()
        if (!markerMatches(liveClassic.row)) return guestMismatch()
        supersededClassic = liveClassic.row
        createOrderId = firstFreeVariant.id
      } else {
        // No live order at all: the SAME slot sequence a no-intent caller
        // uses (base, then re-order slots), so two concurrent fresh creates
        // of either mode always collide on one slot instead of each minting
        // a live order. Contract variants are the last resort.
        const order = [
          ...entries.filter((e) => e.slot === 'base'),
          ...entries.filter((e) => e.slot === 'retry'),
          ...entries.filter((e) => e.slot === 'contract'),
        ]
        const refused = await freshCreate(order)
        if (refused) return refused
      }
    } else if (liveClassic || liveContract) {
      // Reuse the live order (a contract-mode one is reported via
      // intentMismatch below) — never mint a second live order.
      existing = (liveClassic ?? liveContract)!.row
    } else {
      // No live order. A stablecoin order past its deadline that upstream has
      // not closed yet (stableRequoteEligible) is re-quoted in place once it
      // and every other earlier order are proven unfunded: same order, never
      // a second one. Otherwise: base slot when free, else the next re-order
      // slot once every earlier order is provably unfunded.
      const stale = [...entries].reverse().find((e) => e.row && !e.live && e.slot !== 'contract' && stableRequoteEligible(e.row)) ?? null
      const others = stale ? entries.filter((e) => e.row && !e.live && e !== stale).map((e) => e.row) : []
      const staleProof = stale ? await checkPreviousOrderUnfunded(env, stale.row, { expiredUnpaid: true }) : null
      const othersProof = stale && staleProof?.ok && others.length > 0 ? await checkPreviousOrdersUnfunded(env, others) : null
      if (stale && staleProof?.ok && (othersProof === null || othersProof.ok)) {
        timer.mark('relink')
        existing = stale.row
        expiredRequote = true
        // Re-read right before the re-quoted order is handed out: a late
        // payment can revive one of them meanwhile (replacedRowsBlock).
        expiredRequoteSiblings = others
      } else {
        const refused = await freshCreate(entries.filter((e) => e.slot !== 'contract'))
        if (refused) return refused
      }
    }

    if (existing) {
      if (!markerMatches(existing)) return guestMismatch()
      const existingExpiresAt: string | null = existing?.expiresAt ?? null
      // On-chain BTC switched off (BTC@9000 removed from NATIVE_SOURCES_BETA):
      // a live BTC order must not hand its custody address or pay link out
      // again, whatever coin this request asked for. The status stays
      // pollable through rozoPaymentId; no address, amount or raw row here.
      {
        const existingSource = readRowSource(existing)
        if (isBtcOnchain(existingSource.chainId, existingSource.tokenSymbol) && !btcOnchainSwitchOn(env.NATIVE_SOURCES_BETA)) {
          return json(409, {
            ok: false,
            code: 'BTC_NOT_ENABLED',
            message: BTC_CODE_MESSAGES.BTC_NOT_ENABLED,
            error: { code: 'BTC_NOT_ENABLED', message: BTC_CODE_MESSAGES.BTC_NOT_ENABLED },
            linkId,
            rozoPaymentId: existing?.id ?? null,
            status: readPaymentStatus(existing),
          })
        }
      }
      if (!pendingPricingMatches(existing, pricing, expectedReceiverFor(existing))) {
        // A stale order priced differently is not re-quoted (rotation keeps
        // its merchant amount): the answer stays what a fresh create got.
        if (expiredRequote) {
          return paymentExpiredResponse(false, {
            ok: false,
            reason: 'previous_order_not_closed',
            rozoPaymentId: existing?.id ?? null,
            status: readPaymentStatus(existing),
            expiresAt: existingExpiresAt,
          })
        }
        return pricingMismatchResponse({ linkId }, existing)
      }
      // A shielded ZEC row binds no refund address (none exists on that
      // rail); a request of the other mode is reported below as a pay-in
      // mode mismatch instead.
      if (refundAddressCoin && readRowSource(existing).receive !== 'shielded') {
        const refundBlock = await refundAddressReuseBlock(existing, refundAddress, { linkId }, refundAddressMandatory)
        if (refundBlock) return refundBlock
      }

      // Unpaid and unexpired → reusable. If this caller asked for a different
      // chain/token than the order currently pays from, try to rotate the
      // order onto the requested source rather than silently echoing the old
      // one back (which used to make agents abort and lose the sale).
      let row: any = existing
      let rowSource = readRowSource(existing)
      let sourceRotated = false
      let rotationFailure: string | null = null
      // True once /checkout was actually called (it may have committed).
      let rotationAttempted = false
      // Set when /checkout refused on its status gate with an in-flight or
      // settled status: nothing was written, so no re-read is needed.
      let refusedStatus: string | null = null
      // Lightning is rotated upstream (rozo-intents-api LIGHTNING_ROTATION):
      // into Lightning issues a fresh BOLT11, out of it a stablecoin address.
      // With the switch off upstream refuses, reported as lightning_not_rotatable.
      const lightningInvolved =
        source.chainId === 'lightning' || rowSource.chainId === 'lightning'
      // Native coins (ETH/BNB/POL/SOL) are rotated upstream: rozo-intents-api
      // re-prices the order and writes a fresh price lock when its
      // NATIVE_ROTATION switch is on, and refuses (invalidRequest /
      // nativeRotationUnsupported) when it is off. Coins that need a payer
      // refund address (ZEC) stay local refusals: /checkout carries no refund
      // address, so such an order can only be created fresh.
      const rowIsNative = isNativeSymbol(
        String(rowSource.chainId ?? ''),
        String(rowSource.tokenSymbol ?? ''),
      )
      const nativeInvolved = nativeSource || rowIsNative
      const refundAddressCoinInvolved =
        refundAddressCoin ||
        nativeRequiresRefundAddress(String(rowSource.chainId ?? ''), String(rowSource.tokenSymbol ?? ''))
      // On-chain BTC orders are never rotated in place (to or from any coin,
      // Lightning included): the custody address may already have been shown
      // or paid, and upstream /checkout has no BTC custody rotation.
      const btcOnchainInvolved = btcOnchain || isBtcOnchain(rowSource.chainId, rowSource.tokenSymbol)
      // Native XLM is never rotated in place, into or out of it: upstream
      // /checkout refuses rotation INTO XLM, and rotating OUT would retire a
      // hub + memo leg whose late payments only monitor-stellar's XLM path
      // knows how to price. The existing order is reported unchanged
      // (sourceMismatch), as for on-chain BTC and ZEC.
      const xlmInvolved = isStellarXlm(source.chainId, source.tokenSymbol) || isStellarXlm(rowSource.chainId, rowSource.tokenSymbol)
      // Native order past its price lock, unfunded (nativeRequoteEligible):
      // the stale quote is never handed back while upstream can price a new
      // one. Same source = re-quote in place (/checkout with the same coin);
      // another source = an ordinary rotation that keepExistingSource no
      // longer blocks (the flag protects a live quote, and this one is dead).
      // A stale stablecoin order (expiredRequote) takes the same path: same
      // source = re-quote in place, another source = rotation.
      const lockExpired = Boolean(existing?.id) && (expiredRequote || nativeRequoteEligible(existing))
      const requote = lockExpired && !sourceDiffers(rowSource, source)
      // Positive proof that the row we hold is payable again after the call.
      const requoteLive = (r: any): boolean =>
        expiredRequote ? stableOrderLive(r, source) : nativeLockLive(r, source)
      if ((sourceDiffers(rowSource, source) || requote) && existing?.id) {
        if (btcOnchainInvolved || xlmInvolved) {
          rotationFailure = 'native_not_rotatable'
        } else if (zecReceiveDiffers(rowSource, source)) {
          // Same coin, other pay-in mode: never switched in place (the
          // existing address may already have been shown or funded).
          rotationFailure = 'zec_receive_mode_mismatch'
        } else if (refundAddressCoinInvolved) {
          rotationFailure = 'native_not_rotatable'
        } else if (rowSource.chainId === 'lightning' && !lightningRotateOutEnabled(env)) {
          rotationFailure = 'lightning_not_rotatable'
        } else if (keepExistingSource && !lockExpired) {
          // Caller opted out of switching: a local refusal, /checkout is
          // never called and the existing order is reported unchanged.
          rotationFailure = CALLER_KEEPS_SOURCE
        } else {
          // XMR fencing (modes on / draining only; no fence otherwise).
          const writeSignal = fence ? await fenceBeforeWrite(env, fence) : undefined
          if (writeSignal === null) return writeFenceLostResponse(linkId)
          rotationAttempted = true
          const rotated = await rotateExistingSource(env, String(existing.id), source, timer, writeSignal)
          if (writeSignal && !rotated.ok && (writeSignal.aborted || /^network_error/.test(rotated.code))) {
            // Outcome unknown: write nothing more, keep the lock quarantined.
            lease.tainted = true
            return writeTimedOutResponse(linkId)
          }
          if (rotated.ok) {
            row = rotated.row
            rowSource = readRowSource(rotated.row)
            sourceRotated = true
          } else if (rotated.detected) {
            // Money already on the current address: never hand out a new one.
            return json(409, paymentDetectedBody(rotated.detected, {
              linkId,
              rozoPaymentId: existing?.id ?? null,
              expiresAt: existingExpiresAt,
            }))
          } else {
            refusedStatus = terminalRotationRefusalStatus(rotated.code, rotated.message)
            rotationFailure = rotationFailureCode(
              rotated.code,
              { lightning: lightningInvolved, native: nativeInvolved },
              rotated.message,
            )
          }
        }
      }

      // After a failed /checkout call, re-read the full order: /checkout may
      // have committed the switch even though its response was lost (network
      // error, 5xx, non-JSON) or came back as an error, so the pre-fetched
      // row can carry a retired address, coin and amount. The fresh row is
      // what we report; if it now pays from the requested source, the
      // rotation did land. If the order cannot be re-read, fail closed: never
      // present the pre-fetched instructions as payable. Local refusals
      // (ZEC, Lightning rotate-out while gated) never called /checkout, so the pre-fetched row is
      // still the order; they only re-read the status below. A status-gate
      // refusal (refusedStatus) proves /checkout wrote nothing and already
      // names the status, so it skips the re-read and refuses below.
      if (rotationFailure && rotationAttempted && !refusedStatus) {
        const fresh = await refetchPaymentRow(env, String(existing?.id ?? ''))
        const freshSource = readRowSource(fresh)
        if (!fresh || freshSource.chainId === null) {
          return errorResponse(502, {
            code: 'INTENTS_API_FAILED',
            stage: 'order_lookup',
            upstream_status: null,
            message:
              'Could not re-check the existing order for this payment link after a ' +
              'failed source switch. Do not pay yet; retry shortly.',
            normalized_input: normalized,
            link_id_detected,
          })
        }
        row = fresh
        rowSource = freshSource
        // A re-quote landed only if the re-read row carries a live lock again.
        if (!sourceDiffers(rowSource, source) && (!(requote || expiredRequote) || requoteLive(fresh))) {
          sourceRotated = true
          rotationFailure = null
        }
      }
      // A same-source re-quote reports quoteRefreshed, not sourceRotated:
      // the coin and chain did not change, only the price lock (and possibly
      // the deposit address). It counts only with positive proof of a live
      // lock on the row we hand back, and any funding evidence that appeared
      // meanwhile stops all payment instructions.
      let quoteRefreshed = false
      if (requote) {
        quoteRefreshed = sourceRotated && requoteLive(row)
        if (sourceRotated && !quoteRefreshed) rotationFailure = 'quote_not_refreshed'
        sourceRotated = false
      } else if (expiredRequote && sourceRotated && !requoteLive(row)) {
        // A stale stablecoin order moved to another source must come back
        // with a live deadline, or it is not handed out at all (below).
        rotationFailure = 'quote_not_refreshed'
        sourceRotated = false
      }

      // Close the lookup→rotate race (codex P1): the row can leave
      // payment_unpaid while the /checkout call is in flight, in which case
      // returning the pre-fetched link as payable invites a double payment.
      // Both a rotated row and a re-read row carry their own status; after a
      // local refusal we re-read the status only (null = unknown, keep the
      // pre-fetched view).
      const postRotationStatus =
        refusedStatus ??
        (sourceRotated || row !== existing
          ? readPaymentStatus(row)
          : rotationFailure
            ? await refetchPaymentStatus(env, String(existing?.id ?? ''))
            : REUSABLE_PAYMENT_STATUS)
      if (postRotationStatus !== null && postRotationStatus !== REUSABLE_PAYMENT_STATUS) {
        return json(409, {
          ok: false,
          error: {
            code: 'ORDER_ALREADY_ACTIVE',
            message:
              `An order already exists for this invoice and is no longer awaiting ` +
              `payment (status: ${postRotationStatus}). Do not pay again — ` +
              `poll the payment status instead.`,
          },
          linkId,
          rozoPaymentId: row?.id ?? existing?.id ?? null,
          status: postRotationStatus,
          expiresAt: row?.expiresAt ?? existingExpiresAt,
        })
      }
      // Re-quote attempted and the row we hold now shows money (a payin that
      // landed while /checkout ran): never hand out payment instructions.
      if ((requote || expiredRequote) && rowFundingEvidence(row)) {
        return json(409, paymentDetectedBody(readPaymentDetected({}), {
          linkId,
          rozoPaymentId: row?.id ?? existing?.id ?? null,
          expiresAt: row?.expiresAt ?? existingExpiresAt,
        }))
      }
      // A stale stablecoin order whose re-quote did not land (any refusal,
      // a lost response without a live deadline on the re-read, the caller
      // keeping a source we could not switch to) is never handed back as
      // payable: the answer is the same PAYMENT_EXPIRED a fresh create got
      // before this change, and the payer waits for upstream's close.
      if (expiredRequote && !quoteRefreshed && !(sourceRotated && requoteLive(row))) {
        return paymentExpiredResponse(false, {
          ok: false,
          reason: 'previous_order_not_closed',
          rozoPaymentId: existing?.id ?? null,
          status: readPaymentStatus(row),
          expiresAt: row?.expiresAt ?? existingExpiresAt,
        })
      }
      // The other earlier orders for this bill passed the guard before the
      // re-quote; re-read them now, as the fresh-create path does, so a late
      // payment that revived one of them is never answered with a second set
      // of payment instructions.
      if (expiredRequote && expiredRequoteSiblings.length > 0) {
        replacedRows = expiredRequoteSiblings
        const blocked = await replacedRowsBlock()
        replacedRows = []
        if (blocked) return blocked
      }

      // BTC rail invariant on the row we are about to hand back.
      {
        const violation = btcRailViolation(rowSource.chainId === source.chainId ? source : { chainId: String(rowSource.chainId ?? '') }, row)
        if (violation) return btcRailViolationResponse(violation, normalized, link_id_detected)
      }

      const warnings = [...source.warnings]
      // Same source, so a failed re-quote is not a source mismatch: the order
      // is handed back as before (quoteExpired fields), with the reason.
      const requoteFailure = requote ? rotationFailure : null
      if (requoteFailure) rotationFailure = null
      if (rotationFailure) {
        warnings.push(sourceMismatchWarning(rowSource, source, rotationFailure))
      }
      if (requoteFailure) {
        warnings.push(
          `The price lock on this order has expired and a new quote could not be made ` +
            `(${requoteFailure}). Do not pay the old amount; retry shortly or pay with USDC/USDT.`,
        )
      }
      if (quoteRefreshed && expiredRequote) {
        warnings.push(
          'This order had passed its payment deadline with no payment received, so it was re-quoted: ' +
            'pay only the amount and address in raw.source, once, before expiresAt.',
        )
      } else if (quoteRefreshed) {
        warnings.push(
          'The previous price lock on this order had expired, so the order was re-quoted: ' +
            'pay only the new nativeAmount to the address in raw.source, once, before quoteExpiresAt.',
        )
      }

      // Contract pay-in mode is frozen upstream at create time; /checkout
      // rotation preserves the stored intent but can never add or remove it.
      // The contract-requested-but-classic direction is superseded above
      // (a fresh contract-mode order is created), so the only reachable
      // mismatch here is intent omitted while the row is contract-mode — a
      // classic G-wallet cannot pay the contract rail. The check stays
      // two-sided as a defensive invariant.
      const rowIsContractMode = Boolean(row?.source?.receiverAddressContract)
      const intentMismatch = (payinIntent !== null) !== rowIsContractMode
      if (intentMismatch) {
        const rowIsClassicStellar = rowSource.chainId === '1500'
        warnings.push(
          payinIntent !== null
            ? 'Requested intent "stellar_payin_contracts", but this unpaid ' +
              'order was created without it and the pay-in mode cannot be ' +
              'changed after creation. ' +
              (rowIsClassicStellar
                ? 'Pay the classic G-address + memo in raw.source ' +
                  '(receiverAddress + receiverMemo).'
                : 'Pay the source shown in raw.source.')
            : 'The existing unpaid order for this invoice was created with intent ' +
              '"stellar_payin_contracts" (contract pay-in): pay via the contract ' +
              'rail in raw.source (receiverAddressContract + receiverMemoContract), ' +
              'NOT a classic G-address payment.',
        )
      }

      // Reused order: make the stored link idempotent (founder 2026-10-26).
      if (linkId && row?.id) {
        const reusedUrl = raw_url || coinbaseLinkFromId(linkId)
        if (reusedUrl) await deferBestEffort(ctx, saveOriginalPaymentLink(env, { rozoPaymentId: String(row.id), provider: 'coinbase', orderRef: linkId, url: reusedUrl }))
      }
      // Celo (beta) gates on the row we are about to hand back (see
      // celoReuseBlock), after the last await so the link life is checked at
      // hand-out time.
      {
        const celoBlock = await celoReuseBlock(row, rowSource)
        if (celoBlock) return celoBlock
        const xlmBlock = xlmPayableBlock(row, rowSource, { linkId })
        if (xlmBlock) return xlmBlock
      }
      if (guestBinding && row?.id !== existing.id) return guestMismatch()
      const guestBlock = await checkGuest(row)
      if (guestBlock) return guestBlock
      return json(200, {
        ok: true,
        reused: true,
        linkId,
        ...invoiceUrlEcho,
        merchant: merchantName,
        original: originalStr,
        serviceFee: priced.serviceFee,
        callerPays,
        feeBps: priced.feeBps,
        pricingVersion: priced.pricingVersion,
        discount: discountStr,
        title,
        paymentLink:
          row?.paymentLink ?? row?.url ?? row?.payment_link ?? null,
        rozoPaymentId: row?.id ?? existing?.id ?? null,
        expiresAt: row?.expiresAt ?? existingExpiresAt,
        linkExpiresAt: await linkExpiresAtPromise,
        // Same native fields as a fresh native create (nativeAmount,
        // quoteExpiresAt), read from the row the order pays from NOW: a
        // rotation into a native coin gets them, a rotation out of one does not.
        ...(isNativeSymbol(String(rowSource.chainId ?? ''), String(rowSource.tokenSymbol ?? ''))
          ? nativeQuoteFields(row)
          : {}),
        // The source the order actually pays from now — rotated to the
        // requested one when that worked, otherwise the pre-existing one.
        source: {
          chainId: rowSource.chainId,
          tokenSymbol: rowSource.tokenSymbol,
          ...zecReceiveFields(row),
          ...xlmReceiveFields(row),
        },
        ...(sourceRotated ? { sourceRotated: true, ...previousAddressFields(row) } : {}),
        ...(quoteRefreshed ? { quoteRefreshed: true, ...previousAddressFields(row) } : {}),
        ...(requoteFailure ? { quoteRefreshFailed: true } : {}),
        ...(rotationFailure ? { sourceMismatch: true } : {}),
        ...(rotationFailure === 'zec_receive_mode_mismatch' ? { sourceMismatchCode: 'ZEC_RECEIVE_MODE_MISMATCH' } : {}),
        ...(intentMismatch ? { intentMismatch: true } : {}),
        ...(warnings.length ? { warnings } : {}),
        raw: row,
      })
    }
  }

  // Step 3b: no usable existing intent → create one.
  //
  // Lightning (BTC) source → exactOut: the caller pays the BTC equivalent, and
  // the destination.amount pins the full USDC the merchant must receive. Rozo
  // has no fixed source.amount to quote against here (BTC price floats), so we
  // omit source.amount / source.tokenAddress and let Rozo quote the input.
  //
  // Non-Lightning (existing EVM USDC/USDT) source → exactIn: the caller pays the
  // full invoice amount on source, destination carries no amount.
  const isLightning = source.chainId === 'lightning'

  // Beta ZEC: only create when the merchant link outlives the 1Click deposit
  // window, and hand its expiry to rozo-intents-api, which re-checks it
  // (metadata.merchant_link_expires_at, top-level because metadata.client is
  // already a string label). Fresh creates only: a live ZEC order is reused
  // above only when its bound refund address matches, or (custody rail) when
  // it was created without one (refundAddressReuseBlock),
  // and never rotated to or from another coin (native_not_rotatable), since
  // /checkout carries no refund address. Other native coins can be rotated
  // upstream (rozo-intents-api NATIVE_ROTATION).
  let merchantLinkExpiresAt: string | null = null
  if (zecCoin) {
    const linkExpiry =
      testInvoiceCents !== null
        ? new Date(Date.now() + TEST_INVOICE_LINK_LIFE_MS).toISOString()
        : await linkExpiresAtPromise
    // The pilot coins always take the near rail, so they always need the near
    // floor (75 min), never the custody one ZEC_RAIL may select for ZEC.
    const check = nearPilotCoin
      ? checkZecLinkExpiry(linkExpiry, Date.now(), ZEC_MIN_LINK_LIFE_MS, nearPilotCoin)
      : checkZecLinkExpiry(linkExpiry, Date.now(), zecMinLinkLifeMs(zecRail))
    if (!check.ok) {
      return errorResponse(400, {
        code: 'MERCHANT_LINK_EXPIRES_TOO_SOON',
        message: check.message,
        normalized_input: normalized,
        link_id_detected,
      })
    }
    merchantLinkExpiresAt = check.iso
  }
  // On-chain BTC: same fail-closed rule with its own horizon (quote lock +
  // margin + one block), so a confirmation never lands on a dead link.
  if (btcOnchain) {
    const linkExpiry =
      testInvoiceCents !== null
        ? new Date(Date.now() + TEST_INVOICE_LINK_LIFE_MS).toISOString()
        : await linkExpiresAtPromise
    const check = checkZecLinkExpiry(linkExpiry, Date.now(), BTC_ONCHAIN_MIN_LINK_LIFE_MS, 'on-chain BTC')
    if (!check.ok) {
      return errorResponse(400, {
        code: 'MERCHANT_LINK_EXPIRES_TOO_SOON',
        message: check.message,
        normalized_input: normalized,
        link_id_detected,
      })
    }
    merchantLinkExpiresAt = check.iso
  }

  // A fresh shielded order: the shielded per-invoice cap applies here (after
  // reuse, so an existing transparent order is reported as a mode mismatch).
  {
    const capped = shieldedCapBlock()
    if (capped) return capped
  }

  // Native coins (ETH/BNB/POL/SOL) settle exactOut like Lightning: the merchant
  // receives exactly callerPays in Base USDC and rozo-intents-api quotes the
  // coin amount (locked price + buffer).
  // Reporting only: no receipt/auth/pricing logic is altered. Existing/reused
  // orders return earlier, so their first recorded attribution is immutable.
  const openClawAnalytics = receipt && typeof receiptRaw === 'string' &&
      testInvoiceCents === null && isOpenRouterQuote(merchantName)
    ? await openClawQuoteAttribution(attributionRaw, receiptRaw) : null
  const openClawMetadata = openClawAnalytics ? { openclaw_analytics: openClawAnalytics } : {}
  let intentsBody: any = isLightning || nativeSource
    ? {
        appId: OPENROUTER_APP_ID,
        orderId: createOrderId ?? `mpprouter-${Date.now()}`,
        type: 'exactOut',
        display: {
          title,
          currency: 'USD',
          ...merchantDisplay,
        },
        source: isLightning
          ? { chainId: 'lightning', tokenSymbol: 'BTC' }
          : {
              chainId: source.chainId,
              tokenSymbol: source.tokenSymbol,
              ...(shieldedSource ? { shielded: true } : {}),
              ...(refundAddress ? { refundAddress } : {}),
            },
        destination: {
          chainId: SETTLEMENT_CHAIN_ID,
          receiverAddress: settlementReceiver,
          tokenSymbol: 'USDC',
          tokenAddress: SETTLEMENT_TOKEN_ADDRESS,
          amount: callerPays,
        },
        ...attributionField,
        ...emailField,
        ...deviceField,
        metadata: {
          source: 'mpprouter-create-invoice',
          coinbasePaymentLinkId: linkId,
          ...provenance,
          ...orderAttribution,
          ...openClawMetadata,
          ...priced,
          ...(merchantLinkExpiresAt ? { merchant_link_expires_at: merchantLinkExpiresAt } : {}),
          // Read back on reuse (refundAddressReuseBlock); upstream strips the
          // plain address it stores under metadata.internal from responses.
          ...(refundAddress ? { [ZEC_REFUND_DIGEST_KEY]: await refundAddressDigest(refundAddress) } : {}),
          ...(refundAddressCoin && !refundAddress ? { [ZEC_REFUND_NONE_KEY]: true } : {}),
          // Lets downstream analytics (GMV) drop internal test orders.
          ...(testInvoiceCents !== null ? { testMode: true } : {}),
        },
      }
    : {
        appId: OPENROUTER_APP_ID,
        orderId: createOrderId ?? `mpprouter-${Date.now()}`,
        type: 'exactIn',
        // Optional Stellar contract pay-in — validated above (Stellar source
        // only); upstream payment-api freezes the C-address mode from this.
        ...(payinIntent ? { intent: payinIntent } : {}),
        display: {
          title,
          currency: 'USD',
          ...merchantDisplay,
        },
        source: {
          chainId: source.chainId,
          tokenSymbol: source.tokenSymbol,
          amount: callerPays,
          tokenAddress: source.tokenAddress,
          ...(stellarDedicated ? { stellarPayinMode: STELLAR_PAYIN_MODE_DEDICATED } : {}),
        },
        destination: {
          chainId: SETTLEMENT_CHAIN_ID,
          receiverAddress: settlementReceiver,
          tokenSymbol: 'USDC',
          tokenAddress: SETTLEMENT_TOKEN_ADDRESS,
        },
        ...attributionField,
        ...emailField,
        ...deviceField,
        metadata: {
          source: 'mpprouter-create-invoice',
          coinbasePaymentLinkId: linkId,
          ...provenance,
          ...orderAttribution,
          ...openClawMetadata,
          ...priced,
          // Lets downstream analytics (GMV) drop internal test orders.
          ...(testInvoiceCents !== null ? { testMode: true } : {}),
        },
  }

  // ROZO Referral B3: issue the voucher and write it with both markers and the
  // HMAC binding in this same create call. Any refusal returns before the
  // intents order exists (nothing is created).
  if (referralReq.rewardsOrderId !== null) {
    const ref = await applyReferralToCreate(env, {
      rewardsOrderId: referralReq.rewardsOrderId,
      linkId: linkId ?? '',
      intentsOrderId: createOrderId,
      funder: settlementReceiver,
      payChainId: String(source.chainId),
      payTokenAddress: source.tokenAddress,
      invoiceAtomic,
      serviceFeeAtomic: parseUsdc(priced.serviceFee),
      body: intentsBody,
      exactIn: !(isLightning || nativeSource) && !stellarDedicated && !payinIntent,
    })
    if (!ref.ok) {
      return errorResponse(ref.status, { code: ref.code as any, message: ref.message, normalized_input: normalized, link_id_detected })
    }
    intentsBody = ref.body
    referralCallerPays = ref.callerPays
    referralIssued = { grantId: ref.grantId, intentsOrderId: ref.intentsOrderId }
  }

  if (guestBinding) intentsBody.metadata.rewardsGuestBinding = guestBinding

  // Before the fence, so the write still starts right after its check.
  const createUrl = withRegion(ROZO_INTENTS_URL, createRegionProbe ? await createRegionProbe : null)

  // XMR fencing (modes on / draining only; no fence otherwise).
  const createSignal = fence ? await fenceBeforeWrite(env, fence) : undefined
  if (createSignal === null) return writeFenceLostResponse(linkId)

  let intentsResp: Response
  try {
    intentsResp = await fetch(createUrl, {
      method: 'POST',
      headers: withForwardedClientHint(
        {
          'content-type': 'application/json',
          'X-API-Key': env.ROZO_INTENTS_API_KEY,
        },
        forwardedHint,
      ),
      body: JSON.stringify(intentsBody),
      ...(createSignal ? { signal: createSignal } : {}),
    })
  } catch (err: any) {
    timer.mark('upstream')
    // ROZO Referral B3 (round 12 ruling): the create may or may not have
    // happened. Record create-unknown; the sweep reads the order by its id
    // and either drops the record, abandons the voucher, or lists it.
    if (referralIssued) await recordReferralCreateUnknown(env, referralIssued.grantId, referralIssued.intentsOrderId, linkId ?? '')
    if (createSignal) {
      // Outcome unknown: write nothing more, keep the lock quarantined.
      lease.tainted = true
      return writeTimedOutResponse(linkId)
    }
    return errorResponse(502, {
      code: 'INTENTS_API_FAILED',
      stage: 'create_unreachable',
      upstream_status: null,
      message: `Rozo intents API unreachable: ${err?.message ?? 'unknown error'}`,
      normalized_input: normalized,
      link_id_detected,
    })
  }

  let intentsText: string
  if (createSignal) {
    try {
      intentsText = await intentsResp.text()
    } catch {
      lease.tainted = true
      return writeTimedOutResponse(linkId)
    }
  } else {
    intentsText = await intentsResp.text()
  }
  // Memo-free Stellar: rozo-intents-api could not allocate a dedicated
  // address. Create the same order once more as shared address plus memo, on
  // both paths (with and without the checkout lock). Under the lock the fence
  // is re-checked first and the retry uses its own signal, exactly like the
  // first create.
  const fallback = stellarDedicated ? dedicatedFallbackReason(intentsResp.status, intentsText) : null
  if (fallback) {
    console.warn(JSON.stringify({ event: 'create_invoice.stellar_dedicated_fallback', reason: fallback, link_id: linkId }))
    const retrySignal = fence ? await fenceBeforeWrite(env, fence) : undefined
    if (retrySignal === null) return writeFenceLostResponse(linkId)
    try {
      intentsResp = await fetch(ROZO_INTENTS_URL, {
        method: 'POST',
        headers: withForwardedClientHint(
          {
            'content-type': 'application/json',
            'X-API-Key': env.ROZO_INTENTS_API_KEY,
          },
          forwardedHint,
        ),
        body: JSON.stringify(withoutDedicated(intentsBody as { source?: Record<string, unknown> })),
        ...(retrySignal ? { signal: retrySignal } : {}),
      })
      intentsText = await intentsResp.text()
    } catch (err: any) {
      timer.mark('upstream')
      if (retrySignal) {
        // Outcome unknown: write nothing more, keep the lock quarantined.
        lease.tainted = true
        return writeTimedOutResponse(linkId)
      }
      return errorResponse(502, {
        code: 'INTENTS_API_FAILED',
        stage: 'create_unreachable',
        upstream_status: null,
        message: `Rozo intents API unreachable: ${err?.message ?? 'unknown error'}`,
        normalized_input: normalized,
        link_id_detected,
      })
    }
  }
  timer.mark('upstream')
  timer.upstreamServerTiming = intentsResp.headers.get('Server-Timing')
  // ROZO Referral B3: a definite 4xx refusal means the intents order was not
  // created: abandon the issued voucher (fence at the signer, then
  // vouchers/abandon; the sweep finishes it on unknown). A 5xx or a lost
  // answer may have created the order, so nothing is abandoned then. The
  // answer to the caller is unchanged.
  if (referralIssued && !intentsResp.ok && intentsResp.status >= 400 && intentsResp.status < 500) {
    await abandonReferralGrant(env, referralIssued.grantId, referralIssued.intentsOrderId)
  } else if (referralIssued && !intentsResp.ok) {
    await recordReferralCreateUnknown(env, referralIssued.grantId, referralIssued.intentsOrderId, linkId ?? '')
  }
  if (!intentsResp.ok) {
    // Beta ZEC: rozo-intents-api's ZEC refusals (switch off, bad refund
    // address, link too short, quote drift, over cap, custody daily cap /
    // capacity / pause / stale monitor) are caller-actionable; pass status and
    // code through unchanged instead of a generic 502. Checked before the 429
    // relay so a custody refusal keeps its own code; anything else falls through.
    if (btcOnchain) {
      const btcErr = btcUpstreamError(intentsResp.status, intentsText)
      if (btcErr) {
        return errorResponse(intentsResp.status, {
          code: btcErr.code,
          message: btcErr.message,
          upstream_status: intentsResp.status,
          normalized_input: normalized,
          link_id_detected,
        })
      }
    }
    // Native XLM (Beta): a refusal is only reported as "no order was created"
    // once the slot is read back empty. Otherwise the generic 502 below keeps
    // the outcome unknown for the caller. 400, not 409 (the invoice itself is
    // still payable) and not 5xx (clients read those as an unknown outcome).
    if (isStellarXlm(source.chainId, source.tokenSymbol) && createOrderId) {
      const refusal = xlmUpstreamRefusal(intentsResp.status, intentsText)
      if (refusal) {
        const proven = xlmOrderNotLeft(
          await lookupIntentsOrder(env, OPENROUTER_APP_ID, createOrderId, AbortSignal.timeout(XLM_REFUSAL_READ_TIMEOUT_MS)),
        )
        console.warn(JSON.stringify({ event: 'create_invoice.xlm_refused', code: refusal.code, proven, link_id: linkId }))
        if (proven) {
          return errorResponse(400, {
            ...refusal,
            upstream_status: intentsResp.status,
            normalized_input: normalized,
            link_id_detected,
          })
        }
      }
    }
    if (nearPilotCoin) {
      const pilotErr = nearPilotUpstreamError(nearPilotCoin, intentsResp.status, intentsText)
      if (pilotErr) {
        return errorResponse(intentsResp.status, {
          code: pilotErr.code,
          message: pilotErr.message,
          upstream_status: intentsResp.status,
          normalized_input: normalized,
          link_id_detected,
        })
      }
    } else if (zecCoin) {
      const zecErr = zecUpstreamError(intentsResp.status, intentsText)
      if (zecErr) {
        return errorResponse(intentsResp.status, {
          code: zecErr.code,
          message: zecErr.message,
          upstream_status: intentsResp.status,
          normalized_input: normalized,
          link_id_detected,
        })
      }
    }
    // rozo-intents-api owns the buyer-facing creation limit: pass its 429
    // (status, Retry-After, X-RateLimit-*, errorCode/tier) through.
    const rateLimited = relayUpstreamRateLimit(intentsResp, intentsText)
    if (rateLimited) return rateLimited
    // A 409 orderIdConflict means this orderId (derived from the payment link)
    // was already used to create an intent. The link is spent, not our outage —
    // classify it as such so the FE can tell the user to get a fresh link
    // instead of showing a generic "try again shortly".
    if (
      intentsResp.status === 409 &&
      /orderIdConflict/i.test(intentsText)
    ) {
      // Slot race: a concurrent caller claimed our slot (base, contract
      // variant or re-order slot) between the scan and this create. Re-read
      // that slot — if the winner is reusable, hand it back instead of
      // declaring the link dead. The (appId, orderId) unique key upstream is
      // what guarantees only one of the racing creates produced an order.
      if (createOrderId && orderId) {
        // Same guard as the main supersede path (codex round-2 P1): the
        // classic payer may have raced funds in — never hand out a second
        // payable rail while the classic order is no longer awaiting payment.
        if (supersededClassic?.id) {
          const classicNow = await refetchPaymentStatus(
            env,
            String(supersededClassic.id),
          )
          if (classicNow !== null && classicNow !== REUSABLE_PAYMENT_STATUS) {
            return json(409, {
              ok: false,
              error: {
                code: 'ORDER_ALREADY_ACTIVE',
                message:
                  `An order already exists for this invoice and is no longer awaiting ` +
                  `payment (status: ${classicNow}). Do not pay again — ` +
                  `poll the payment status instead.`,
              },
              linkId,
              rozoPaymentId: supersededClassic.id,
              status: classicNow,
              expiresAt: supersededClassic?.expiresAt ?? null,
            })
          }
        }
        const winnerLookup = await lookupOrder(createOrderId)
        const winner: any =
          winnerLookup.state === 'found' ? winnerLookup.row : null
        const winnerExpiresAt: string | null = winner?.expiresAt ?? null
        const winnerValid =
          winnerExpiresAt && Date.parse(winnerExpiresAt) > Date.now()
        if (
          winner &&
          winnerValid &&
          readPaymentStatus(winner) === REUSABLE_PAYMENT_STATUS &&
          // A quote-expired unfunded ZEC order is never handed back as live.
          !custodyQuoteExpiredUnfunded(winner)
        ) {
          // Same re-order race check as the successful-create path.
          const blocked = await replacedRowsBlock()
          if (blocked) return blocked
          // A contract-intent caller lost the slot to a classic order: do not
          // hand a smart wallet a classic rail. A retry finds the live classic
          // order and supersedes it with a contract-mode sibling as designed.
          if (payinIntent && !winner?.source?.receiverAddressContract) {
            return json(409, {
              ok: false,
              code: 'ORDER_CREATE_CONFLICT',
              message: 'An order for this invoice was just created. Retry to load it.',
              error: {
                code: 'ORDER_CREATE_CONFLICT',
                message: 'An order for this invoice was just created. Retry to load it.',
              },
              linkId,
            })
          }
          if (!pendingPricingMatches(winner, pricing, expectedReceiverFor(winner))) {
            return pricingMismatchResponse({ linkId }, winner)
          }
          const winnerSource = readRowSource(winner)
          // On-chain BTC: the winner must be the same rail (never rotated, see
          // btcOnchainInvolved) and pass the rail invariant.
          if (
            (btcOnchain || isBtcOnchain(winnerSource.chainId, winnerSource.tokenSymbol)) &&
            sourceDiffers(winnerSource, source)
          ) {
            return json(409, {
              ok: false,
              code: 'ORDER_CREATE_CONFLICT',
              message: 'An order for this invoice was just created with another coin. Retry to load it.',
              error: {
                code: 'ORDER_CREATE_CONFLICT',
                message: 'An order for this invoice was just created with another coin. Retry to load it.',
              },
              linkId,
            })
          }
          {
            const violation = btcRailViolation(source, winner)
            if (violation) return btcRailViolationResponse(violation, normalized, link_id_detected)
          }
          // A shielded winner binds no refund address; a transparent request
          // against it is reported as a mode mismatch below (same as reuse).
          if (refundAddressCoin && winnerSource.receive !== 'shielded') {
            const refundBlock = await refundAddressReuseBlock(winner, refundAddress, { linkId }, refundAddressMandatory)
            if (refundBlock) return refundBlock
          }
          // The winner may be the other ZEC pay-in mode (a transparent and a
          // shielded create racing for the slot): report it, never hand it
          // over silently or switch it (same rule as the reuse path).
          const winnerModeMismatch = zecReceiveDiffers(winnerSource, source)
          // Reused order: make the stored link idempotent (founder 2026-10-26).
          if (linkId && winner?.id) {
            const reusedUrl = raw_url || coinbaseLinkFromId(linkId)
            if (reusedUrl) await deferBestEffort(ctx, saveOriginalPaymentLink(env, { rozoPaymentId: String(winner.id), provider: 'coinbase', orderRef: linkId, url: reusedUrl }))
          }
          // Celo (beta) gates on the winner too: a plain request can lose the
          // slot race to a ?beta=celo create (celoReuseBlock). After the last
          // await, so the link life is checked at hand-out time.
          {
            const celoBlock = await celoReuseBlock(winner, winnerSource)
            if (celoBlock) return celoBlock
            const xlmBlock = xlmPayableBlock(winner, winnerSource, { linkId })
            if (xlmBlock) return xlmBlock
          }
          const guestBlock = await checkGuest(winner)
          if (guestBlock) return guestBlock
          return json(200, {
            ok: true,
            reused: true,
            linkId,
            ...invoiceUrlEcho,
            merchant: merchantName,
            original: originalStr,
            serviceFee: priced.serviceFee,
            callerPays,
            feeBps: priced.feeBps,
            pricingVersion: priced.pricingVersion,
            discount: discountStr,
            title,
            paymentLink:
              winner?.paymentLink ?? winner?.url ?? winner?.payment_link ?? null,
            rozoPaymentId: winner?.id ?? null,
            expiresAt: winnerExpiresAt,
            linkExpiresAt: await linkExpiresAtPromise,
            ...nativeQuoteFields(winner),
            source: {
              chainId: winnerSource.chainId,
              tokenSymbol: winnerSource.tokenSymbol,
              ...zecReceiveFields(winner),
              ...xlmReceiveFields(winner),
            },
            ...(winnerModeMismatch ? { sourceMismatch: true, sourceMismatchCode: 'ZEC_RECEIVE_MODE_MISMATCH' } : {}),
            ...(source.warnings.length || winnerModeMismatch
              ? {
                  warnings: [
                    ...source.warnings,
                    ...(winnerModeMismatch ? [sourceMismatchWarning(winnerSource, source, 'zec_receive_mode_mismatch')] : []),
                  ],
                }
              : {}),
            ...(replacedRows.length > 0
              ? { replacesExpiredPaymentIds: replacedRows.map((r) => r?.id ?? null) }
              : {}),
            raw: winner,
          })
        }
      }
      return errorResponse(409, {
        code: 'LINK_USED_OR_EXPIRED',
        message: 'Payment link has already been used or has expired.',
        hint: 'Request a new payment link from the merchant.',
        normalized_input: normalized,
        link_id_detected,
      })
    }
    return errorResponse(502, {
      code: 'INTENTS_API_FAILED',
      stage: 'create_http_error',
      upstream_status: intentsResp.status,
      message: `Rozo intents API returned ${intentsResp.status}.`,
      hint: intentsText.substring(0, 500),
      normalized_input: normalized,
      link_id_detected,
    })
  }

  let intentsJson: any
  try {
    intentsJson = JSON.parse(intentsText)
  } catch {
    return errorResponse(502, {
      code: 'INTENTS_API_FAILED',
      stage: 'create_non_json',
      upstream_status: intentsResp.status,
      message: 'Rozo intents API returned non-JSON body.',
      hint: intentsText.substring(0, 300),
      normalized_input: normalized,
      link_id_detected,
    })
  }

  // BTC rail invariant: an on-chain BTC order is only handed out with a bc1q
  // address and no BOLT11; a Lightning order never with an on-chain address.
  {
    const violation = btcRailViolation(source, intentsJson)
    if (violation) return btcRailViolationResponse(violation, normalized, link_id_detected)
  }

  // FUNDER_TIERS_ENABLED only: rozo-intents-api can force a merchant's own
  // destination. An order that does not pay out to the selected tier wallet
  // is not handed out (it expires unpaid; reuse refuses it too).
  if (paysOtherThanTier(intentsJson, tierReceiver)) {
    return funderReceiverMismatchResponse({ normalized_input: normalized, link_id_detected })
  }

  // Close the re-order race: a late payment can land on one of the expired
  // orders this create replaced between the guard and the create. Then the
  // new order is NOT handed out; it is abandoned and expires unpaid.
  {
    const blocked = await replacedRowsBlock()
    if (blocked) return blocked
  }

  // Close the supersede race (codex P1): the classic payer can send funds
  // between our scan (which saw payment_unpaid) and the variant create. If
  // the classic order left payment_unpaid meanwhile, do NOT hand out a
  // second payable rail — the invoice is already being settled. The freshly
  // created variant is simply abandoned and expires unpaid. A payment that
  // starts after this check still exists as a race, but the per-link webhook
  // fulfillment record guarantees the Coinbase invoice settles at most once.
  if (supersededClassic?.id) {
    const classicNow = await refetchPaymentStatus(
      env,
      String(supersededClassic.id),
    )
    if (classicNow !== null && classicNow !== REUSABLE_PAYMENT_STATUS) {
      return json(409, {
        ok: false,
        error: {
          code: 'ORDER_ALREADY_ACTIVE',
          message:
            `An order already exists for this invoice and is no longer awaiting ` +
            `payment (status: ${classicNow}). Do not pay again — ` +
            `poll the payment status instead.`,
        },
        linkId,
        rozoPaymentId: supersededClassic.id,
        status: classicNow,
        expiresAt: supersededClassic?.expiresAt ?? null,
      })
    }
  }

  const paymentLink =
    intentsJson?.paymentLink ??
    intentsJson?.url ??
    intentsJson?.payment_link ??
    intentsJson?.data?.url ??
    null
  const rozoPaymentId =
    intentsJson?.id ?? intentsJson?.paymentId ?? intentsJson?.data?.id ?? null
  const expiresAt = intentsJson?.expiresAt ?? null
  // Keep the original merchant link (founder 2026-10-26). Best effort, off the
  // response path when the runtime gives us a context; the Rozo order exists.
  if (rozoPaymentId && linkId) {
    const originalUrl = raw_url || coinbaseLinkFromId(linkId)
    if (originalUrl) {
      await deferBestEffort(ctx, saveOriginalPaymentLink(env, { rozoPaymentId: String(rozoPaymentId), provider: 'coinbase', orderRef: linkId, url: originalUrl }))
    }
  }

  const createWarnings = [...source.warnings]
  if (supersededClassic) {
    createWarnings.push(
      'A previous order for this invoice was created without intent ' +
        '"stellar_payin_contracts" (classic pay-in), which cannot be upgraded. ' +
        'This response is a NEW contract-mode order — pay only this one. Do ' +
        'NOT also pay the old classic G-address + memo: both orders settle ' +
        'the same invoice, and a second payment is not refunded automatically.',
    )
  }

  // Celo (beta): the link-life check at the top ran before the upstream
  // create; re-check at hand-out time so a link that crossed
  // CELO_MIN_LINK_LIFE_MS meanwhile never gets Celo pay instructions. The
  // unpaid order stays upstream and is gated again on any later reuse.
  {
    const celoBlock = await celoReuseBlock(intentsJson, { chainId: source.chainId, tokenSymbol: source.tokenSymbol })
    if (celoBlock) return celoBlock
    // Native XLM: no 200 without an address, an amount and a memo (or a
    // ready memo-free dedicated address). The unpaid order expires upstream.
    const xlmBlock = xlmPayableBlock(intentsJson, { chainId: source.chainId, tokenSymbol: source.tokenSymbol }, { linkId })
    if (xlmBlock) return xlmBlock
  }

  const guestBlock = await checkGuest({ id: rozoPaymentId }, true)
  if (guestBlock) return guestBlock
  return json(200, {
    ok: true,
    reused: false,
    linkId,
    ...invoiceUrlEcho,
    merchant: merchantName,
    original: originalStr,
    serviceFee: priced.serviceFee,
    callerPays: referralCallerPays ?? callerPays,
    feeBps: priced.feeBps,
    pricingVersion: priced.pricingVersion,
    discount: discountStr,
    title,
    paymentLink,
    rozoPaymentId,
    expiresAt,
    linkExpiresAt: await linkExpiresAtPromise,
    ...(nativeSource ? nativeQuoteFields(intentsJson) : {}),
    ...(testInvoiceCents !== null ? { testInvoice: true } : {}),
    source: {
      chainId: source.chainId,
      tokenSymbol: source.tokenSymbol,
      tokenAddress: source.tokenAddress,
      ...zecReceiveFields(intentsJson),
      ...xlmReceiveFields(intentsJson),
    },
    ...(supersededClassic
      ? {
          superseded: true,
          supersededPaymentId: supersededClassic?.id ?? null,
        }
      : {}),
    // A fresh order for a link whose earlier order(s) expired unfunded.
    ...(replacedRows.length > 0
      ? { replacesExpiredPaymentIds: replacedRows.map((r) => r?.id ?? null) }
      : {}),
    ...(createWarnings.length ? { warnings: createWarnings } : {}),
    raw: intentsJson,
  })
}

// ── Stripe Crypto create-invoice ────────────────────────────────────────────
//
// Resolves the Stripe session (read-only, via invoice-provider), applies the
// same discount formula as Coinbase, creates/reuses a Rozo intent under a
// provider-qualified orderId, and seeds the locked fulfillment record so the
// webhook can settle later WITHOUT trusting the Rozo webhook payload to carry
// metadata. Moves no money here.
//
// SECURITY: the Stripe URL carries a replayable /pay/<blob> session hash. At
// rest it lives ONLY in the seeded KV record, encrypted (never in Rozo
// metadata, never logged). The Rozo metadata carries only the non-secret locked
// fields (design §6).
//
// The one place it leaves this Worker is `invoiceUrl` in the 200 below: a
// verbatim echo of the URL this same caller just sent us, in the same request.
// That is not a disclosure — they already have it. What stays forbidden is
// handing it to anyone who did NOT supply it, i.e. any endpoint keyed by
// paymentId/invoiceKey (invoice-status, invoice-details) must never return it.
/**
 * Stripe crypto create-invoice.
 *
 * `source` is the caller's chosen pay-with chain/token, already validated by
 * `resolveSource()` — the SAME resolution the Coinbase branch uses. It controls
 * only the leg the caller funds. It does NOT change:
 *   - `destination` — always Base USDC to SETTLEMENT_RECEIVER (the funder wallet)
 *   - the downstream payment to Stripe itself — always Base USDC
 */
export async function handleStripeCreateInvoice(
  stripeUrl: string,
  env: Env,
  source: ResolvedSource,
  provenance: CallerProvenance = {},
  quoteReceiptRaw: string | null = null,
  forwardedHint: string | null = null,
  // Stellar contract pay-in (ROZO smart wallet). Passed through to the intents
  // body on create so upstream freezes the order in contract mode and exposes
  // receiverAddressContract + receiverMemoContract. Unlike the Coinbase branch
  // there is no classic→contract supersede here: the Stripe fulfillment lock is
  // keyed by invoiceKey/orderId, so a contract caller who meets a reused classic
  // order gets a 409 INTENT_MISMATCH (a smart wallet cannot pay a G-address +
  // memo, so a 200 with a warning would be an unpayable success) instead of a
  // sibling order under a variant orderId. The reverse case (no intent, row is
  // contract-mode) stays a 200 + intentMismatch warning: a classic wallet can
  // still be told which rail to pay.
  payinIntent: 'stellar_payin_contracts' | null = null,
  // Order-level attribution for metadata.attribution (see order-attribution.ts).
  // Written on create only; a reused order keeps whatever it was created with.
  orderAttribution: { attribution?: OrderAttribution } = {},
  // Optional payer contact email, already normalized by handleCreateInvoice.
  // Written on create only, like orderAttribution.
  contactEmail: string | null = null,
  // Stage timings for handleCreateInvoice's Server-Timing header.
  timer?: StageTimer,
  // Optional browser device id, already validated by handleCreateInvoice
  // (device-id-forward.ts). Written on create only, never logged.
  deviceId: string | null = null,
  // Request field keepExistingSource (literal true only): never switch an
  // existing unpaid order to the requested source.
  keepExistingSource = false,
): Promise<Response> {
  // Celo (beta) is a Coinbase-checkout source only: the Stripe path has no
  // Celo link-life check, so it never creates a Celo order.
  if (isCeloChain(source.chainId)) {
    return errorResponse(400, {
      code: 'UNSUPPORTED_SOURCE',
      message: 'Celo is not available for Stripe invoices. Pay with USDC/USDT on another chain.',
    })
  }
  // 1. Resolve the session (read-only).
  let invoice: NormalizedInvoice
  try {
    invoice = await resolveStripeInvoice(stripeUrl)
    await indexStripeSession(env, stripeUrl, invoice.invoiceKey)
    timer?.mark('stripe_resolve')
  } catch (err) {
    if (err instanceof StripeResolveError) {
      const status =
        err.kind === 'invalid_url'
          ? 400
          : err.kind === 'expired'
            ? 410
            : err.kind === 'unsupported'
              ? 422
              : 502
      // Checkout UIs map upstream failures to friendly copy by `code` and fall
      // back to rendering `error` verbatim when there is none — which is how a
      // customer ended up reading "resume_payin_session failed (410)" on a
      // checkout page. `err.message` stays in the payload for operators and is
      // address/secret-free by construction.
      return json(status, {
        ok: false,
        provider: 'stripe_crypto',
        code: STRIPE_RESOLVE_ERROR_CODES[err.kind] ?? 'UPSTREAM_ERROR',
        error: err.message,
        reason: err.kind,
      })
    }
    return json(502, {
      ok: false,
      provider: 'stripe_crypto',
      code: 'UPSTREAM_ERROR',
      error: 'Failed to resolve Stripe invoice',
    })
  }

  // 2. Refuse to create an unfulfillable order (design §12: 422 no wallet_connect).
  if (!invoice.payable) {
    return json(422, {
      ok: false,
      provider: 'stripe_crypto',
      invoiceKey: invoice.invoiceKey,
      error: 'Stripe invoice is not payable under Phase 1 constraints.',
      reason: invoice.payableReason,
    })
  }

  // 3. Apply the same narrow browser-only pricing policy as Coinbase. A
  // fee-bearing browser create must present the signed snapshot issued by
  // invoice-details, so the confirm card and payable intent cannot diverge.
  let invoiceAtomic: bigint
  try {
    invoiceAtomic = BigInt(invoice.stablecoinAmountAtomic)
    if (timer) timer.alertNote.invoiceAtomic = invoiceAtomic
  } catch {
    return json(502, { ok: false, provider: 'stripe_crypto', error: 'Unparseable invoice amount.' })
  }
  if (invoiceAtomic <= 0n) {
    return json(422, { ok: false, provider: 'stripe_crypto', error: 'Invoice amount must be positive.' })
  }
  const receipt = quoteReceiptRaw !== null
    ? await verifyQuoteReceipt(
        quoteReceiptRaw,
        invoice.invoiceKey,
        env.PAYINVOICE_ADMIN_SECRET,
      )
    : null
  const currentPricing = resolveCheckoutPricing(
    invoiceAtomic,
    invoice.merchantTitle,
    env.CHECKOUT_WEB_FEE_BPS,
  )
  if (!receipt && currentPricing.feeBps > 0) {
    return quoteReceiptRaw !== null
      ? quoteReceiptErrorResponse({
          provider: 'stripe_crypto',
          invoiceKey: invoice.invoiceKey,
        })
      : quoteReceiptRequiredResponse({
          provider: 'stripe_crypto',
          invoiceKey: invoice.invoiceKey,
        })
  }
  const receiptPricing = pricingFromReceipt(
    receipt,
    invoiceAtomic,
    invoice.merchantTitle,
  )
  if (
    (currentPricing.feeBps > 0 && receipt?.v === 3 && !receiptPricing) ||
    (receipt?.v === 1 && currentPricing.feeBps !== 0)
  ) {
    return quoteReceiptErrorResponse({
      provider: 'stripe_crypto',
      invoiceKey: invoice.invoiceKey,
    })
  }
  const pricing = receiptPricing ?? currentPricing
  const priced = pricingFields(pricing)
  const callerPays = priced.callerPays
  // Funder tier (FUNDER_TIERS_ENABLED only; off = the legacy funder, no
  // check). The T3B wallet pays Stripe, so it is the order's receiver.
  const stripeFunder = resolveFunder(env, 'stripe', invoiceAtomic)
  if (!stripeFunder.ok) return funderRefusedResponse(stripeFunder.reason, {})
  const stripeSettlementReceiver = stripeFunder.address
  const stripeTierReceiver = stripeFunder.expectedFunder
  const originalStr = priced.original
  const discountStr = '0'
  const title = buildCheckoutTitle(invoice.merchantTitle, pricing)
  // Per-order merchant identity, same as the Coinbase branch: without it the
  // Rozo payment response falls back to the merchant_openrouter row and the
  // invoice page shows "Pay OpenRouter" + the OpenRouter logo for a Stripe
  // invoice to someone else (e.g. Alchemy Insights, Inc, 2026-10-03).
  // Presentation only -- appId, settlement, fees and webhooks are unchanged.
  const merchantDisplay = {
    merchantName: invoice.merchantTitle,
    merchantDescription: `${invoice.merchantTitle} via ROZO Checkout`,
  }

  // 4. Provider-qualified orderId (design §6): stripe_crypto_<cpis_*>.
  const orderId = stripeOrderId(invoice.invoiceKey)

  // 5. Idempotency. One Stripe invoice maps to exactly one Rozo order
  // (founder, 2026-10-03): upstream keeps an orderId taken forever, and a
  // second order for the same invoice would invite a second payment that can
  // never be settled twice. So an existing order is either reused (still
  // awaiting payment and unexpired), reported as already paid / in progress,
  // or reported as expired, telling the payer to get a new payment link from
  // the merchant. It is never replaced by a new order.
  let existing: any = null
  let ended: StripeEndedOrder | null = null
  const found = await lookupStripeOrderRow(env, orderId)
  timer?.mark('stripe_lookup')
  if (found) {
    const kind = classifyStripeOrderRow(found)
    if (kind === 'reusable') existing = found
    else ended = { kind, row: found }
  }

  // Creating again under the same orderId would just 409 orderIdConflict
  // upstream, so answer from the existing order instead. (`ended` and
  // `existing` are mutually exclusive, so answering this before the pricing
  // mismatch below changes nothing for either.)
  if (ended) return stripeEndedOrderResponse(invoice.invoiceKey, ended)

  // 5b. Daily cap pre-check (founder 2026-12-07). Runs after the ended-order
  // answer, so a customer who already paid still sees "paid / in progress",
  // and before any order is created or an unpaid one is handed back (reused,
  // or offered as the open order in the pricing-mismatch 409): an invoice
  // that settlement would refuse today must not get a deposit address.
  // Advisory only, no reservation: two concurrent orders can both pass and the
  // settlement-time reserveDailySpend plus the signer cap stay the real gates.
  const headroom = await checkStripeDailyHeadroom(env, new Date(), invoiceAtomic)
  timer?.mark('stripe_daily_cap')
  if (!headroom.ok) return stripeDailyLimitResponse(headroom.orderLimit)

  if (existing && !pendingPricingMatches(existing, pricing, stripeTierReceiver)) {
    return pricingMismatchResponse(
      { provider: 'stripe_crypto', invoiceKey: invoice.invoiceKey },
      existing,
    )
  }

  // 6. Locked metadata (design §6). NO url / session hash / secrets.
  const lockedMetadata = {
    source: 'mpprouter-create-invoice',
    ...provenance,
    ...orderAttribution,
    invoiceProvider: 'stripe_crypto',
    invoiceKey: invoice.invoiceKey,
    invoiceLockFingerprint: invoice.lockFingerprint,
    merchantAccount: invoice.merchantAccount,
    invoiceAmountAtomic: invoice.stablecoinAmountAtomic,
    invoiceCurrency: invoice.fiatCurrency,
    settlementChainId: SETTLEMENT_CHAIN_ID,
    settlementToken: 'USDC',
    ...priced,
  }

  let rozoPaymentId: string | null
  let paymentLink: string | null
  let expiresAt: string | null
  let reused: boolean
  // The Rozo intent payload (deposit instructions incl. lnInvoice), echoed as
  // `raw` exactly like the Coinbase branch so the checkout frontend can render
  // the payin QR. Contains no Stripe URL/secrets — it is Rozo's own object.
  let rawIntent: unknown = null

  // Source the reused order actually pays from, plus how we got there.
  let reusedSource: { chainId: string | null; tokenSymbol: string | null } = {
    chainId: null,
    tokenSymbol: null,
  }
  let sourceRotated = false
  let previousAddress: Record<string, unknown> = {}
  let rotationFailure: string | null = null
  // Requested pay-in mode vs the frozen mode of a reused order (see the
  // Coinbase branch for the two-sided rationale).
  let intentMismatch = false

  if (existing) {
    // The order is unpaid, so if this caller wants a different chain/token we
    // can try to move the order onto it instead of silently billing them on the
    // previous caller's chain.
    let row: any = existing
    // True once /checkout was actually called (it may have committed).
    let rotationAttempted = false
    // Status-gate refusal with an in-flight/settled status (see the Coinbase
    // branch): nothing was written, skip the re-read and refuse below.
    let refusedStatus: string | null = null
    reusedSource = readRowSource(existing)
    const lightningInvolved =
      source.chainId === 'lightning' || reusedSource.chainId === 'lightning'
    if (sourceDiffers(reusedSource, source) && existing?.id && reusedSource.chainId === 'lightning' &&
      !lightningRotateOutEnabled(env)) {
      // Rotating a Lightning order out is gated (see lightningRotateOutEnabled).
      rotationFailure = 'lightning_not_rotatable'
    } else if (sourceDiffers(reusedSource, source) && existing?.id && keepExistingSource) {
      // Caller opted out of switching (see the Coinbase branch).
      rotationFailure = CALLER_KEEPS_SOURCE
    } else if (sourceDiffers(reusedSource, source) && existing?.id) {
      // Lightning is rotated upstream like any other source (rozo-intents-api
      // LIGHTNING_ROTATION); switch-off refusals map to lightning_not_rotatable.
      rotationAttempted = true
      const rotated = await rotateExistingSource(env, String(existing.id), source, timer)
      if (rotated.ok) {
        row = rotated.row
        reusedSource = readRowSource(rotated.row)
        sourceRotated = true
        previousAddress = previousAddressFields(rotated.row)
      } else if (rotated.detected) {
        // Money already on the current address: never hand out a new one.
        return json(409, {
          provider: 'stripe_crypto',
          ...paymentDetectedBody(rotated.detected, {
            invoiceKey: invoice.invoiceKey,
            rozoPaymentId: existing?.id ?? null,
            expiresAt: existing?.expiresAt ?? null,
          }),
        })
      } else {
        refusedStatus = terminalRotationRefusalStatus(rotated.code, rotated.message)
        // Stripe refuses native sources up front, so only Lightning maps.
        rotationFailure = rotationFailureCode(
          rotated.code,
          { lightning: lightningInvolved, native: false },
          rotated.message,
        )
      }
    }
    // After a failed /checkout call, re-read the full order (same as the
    // Coinbase branch): /checkout may have committed the switch even though
    // its response was lost or came back as an error, so the pre-fetched row
    // can carry a retired address. Report the fresh row; fail closed when it
    // cannot be read.
    if (rotationFailure && rotationAttempted && !refusedStatus) {
      const fresh = await refetchPaymentRow(env, String(existing?.id ?? ''))
      const freshSource = readRowSource(fresh)
      if (!fresh || freshSource.chainId === null) {
        return json(502, {
          ok: false,
          provider: 'stripe_crypto',
          code: 'INTENTS_API_FAILED',
          error:
            'Could not re-check the existing order for this invoice after a ' +
            'failed source switch. Do not pay yet; retry shortly.',
          invoiceKey: invoice.invoiceKey,
          rozoPaymentId: existing?.id ?? null,
        })
      }
      row = fresh
      reusedSource = freshSource
      if (!sourceDiffers(reusedSource, source)) {
        sourceRotated = true
        rotationFailure = null
        previousAddress = previousAddressFields(fresh)
      }
    }
    // Close the lookup→rotate race (codex P1): the row can leave
    // payment_unpaid while the /checkout call is in flight, in which case
    // returning the pre-fetched link as payable invites a double payment.
    // Both a rotated row and a re-read row carry their own status.
    const postRotationStatus =
      refusedStatus ??
      (sourceRotated || row !== existing
        ? readPaymentStatus(row)
        : rotationFailure
          ? await refetchPaymentStatus(env, String(existing?.id ?? ''))
          : REUSABLE_PAYMENT_STATUS)
    if (postRotationStatus !== null && postRotationStatus !== REUSABLE_PAYMENT_STATUS) {
      return json(409, {
        ok: false,
        provider: 'stripe_crypto',
        error: {
          code: 'ORDER_ALREADY_ACTIVE',
          message:
            `An order already exists for this invoice and is no longer awaiting ` +
            `payment (status: ${postRotationStatus}). Do not pay again — ` +
            `poll the payment status instead.`,
        },
        invoiceKey: invoice.invoiceKey,
        rozoPaymentId: row?.id ?? existing?.id ?? null,
        status: postRotationStatus,
        expiresAt: row?.expiresAt ?? existing?.expiresAt ?? null,
      })
    }
    const rowIsContractMode = Boolean(row?.source?.receiverAddressContract)
    intentMismatch = (payinIntent !== null) !== rowIsContractMode
    if (intentMismatch && payinIntent !== null) {
      return json(409, {
        ok: false,
        provider: 'stripe_crypto',
        code: 'INTENT_MISMATCH',
        error: {
          code: 'INTENT_MISMATCH',
          message:
            'This invoice already has an unpaid order created without ' +
            '"stellar_payin_contracts", and the pay-in mode cannot be changed ' +
            'after creation. Wait for that order to expire, or pay it from a ' +
            'classic Stellar wallet using raw.source (receiverAddress + receiverMemo).',
        },
        invoiceKey: invoice.invoiceKey,
        rozoPaymentId: row?.id ?? existing?.id ?? null,
        expiresAt: row?.expiresAt ?? existing?.expiresAt ?? null,
        source: { chainId: reusedSource.chainId, tokenSymbol: reusedSource.tokenSymbol },
        raw: row ?? existing ?? null,
      })
    }
    rozoPaymentId = row?.id ?? existing?.id ?? null
    paymentLink = row?.paymentLink ?? row?.url ?? row?.payment_link ?? null
    expiresAt = row?.expiresAt ?? existing?.expiresAt ?? null
    reused = true
    rawIntent = row ?? existing ?? null
  } else {
    // 7. Create the Rozo intent. The caller pays the discounted amount on the
    // source they chose; the settlement receiver is always the funder wallet on
    // Base USDC (same as Coinbase).
    //
    // Lightning (BTC) source → exactOut: the caller pays the BTC equivalent and
    // destination.amount pins the USDC we must receive. BTC price floats, so we
    // omit source.amount / source.tokenAddress and let Rozo quote the input.
    // Every other source → exactIn: the caller pays `callerPays` on that chain.
    // This mirrors the Coinbase branch exactly.
    const isLightning = source.chainId === 'lightning'
    const intentsBody = isLightning
      ? {
          appId: ROZO_APP_ID,
          orderId,
          type: 'exactOut',
          display: { title, currency: 'USD', ...merchantDisplay },
          source: {
            chainId: 'lightning',
            tokenSymbol: 'BTC',
          },
          destination: {
            chainId: SETTLEMENT_CHAIN_ID,
            receiverAddress: stripeSettlementReceiver,
            tokenSymbol: 'USDC',
            tokenAddress: SETTLEMENT_TOKEN_ADDRESS,
            amount: callerPays,
          },
          ...(contactEmail ? { email: contactEmail } : {}),
          ...deviceIdField(deviceId),
          metadata: lockedMetadata,
        }
      : {
          appId: ROZO_APP_ID,
          orderId,
          type: 'exactIn',
          display: { title, currency: 'USD', ...merchantDisplay },
          source: {
            chainId: source.chainId,
            tokenSymbol: source.tokenSymbol,
            amount: callerPays,
            tokenAddress: source.tokenAddress,
          },
          destination: {
            chainId: SETTLEMENT_CHAIN_ID,
            receiverAddress: stripeSettlementReceiver,
            tokenSymbol: 'USDC',
            tokenAddress: SETTLEMENT_TOKEN_ADDRESS,
          },
          ...(contactEmail ? { email: contactEmail } : {}),
          ...deviceIdField(deviceId),
          metadata: lockedMetadata,
          // Optional Stellar contract pay-in — validated by handleCreateInvoice
          // (Stellar source only). Same field the Coinbase branch sends.
          ...(payinIntent ? { intent: payinIntent } : {}),
        }
    let intentsResp: Response
    try {
      intentsResp = await fetch(ROZO_INTENTS_URL, {
        method: 'POST',
        headers: withForwardedClientHint(
          { 'content-type': 'application/json', 'X-API-Key': env.ROZO_INTENTS_API_KEY },
          forwardedHint,
        ),
        body: JSON.stringify(intentsBody),
      })
    } catch (err: any) {
      timer?.mark('upstream')
      return json(502, {
        ok: false,
        provider: 'stripe_crypto',
        error: `Rozo intents API unreachable: ${err?.message ?? 'unknown error'}`,
      })
    }
    const intentsText = await intentsResp.text()
    if (timer) {
      timer.mark('upstream')
      timer.upstreamServerTiming = intentsResp.headers.get('Server-Timing')
    }
    if (!intentsResp.ok) {
      const rateLimited = relayUpstreamRateLimit(intentsResp, intentsText, { provider: 'stripe_crypto' })
      if (rateLimited) return rateLimited
      // 409 orderIdConflict: an order for this invoice exists after all (the
      // lookup above failed or raced a concurrent create). Re-read it and
      // answer from it instead of a generic 502.
      if (intentsResp.status === 409) {
        const row = await lookupStripeOrderRow(env, orderId)
        const kind = row ? classifyStripeOrderRow(row) : null
        if (row && kind && kind !== 'reusable') {
          return stripeEndedOrderResponse(invoice.invoiceKey, { kind, row })
        }
        return stripeConflict(
          'ORDER_CREATE_CONFLICT',
          'An order for this invoice was just created. Retry to load it.',
          { invoiceKey: invoice.invoiceKey },
        )
      }
      return json(502, {
        ok: false,
        provider: 'stripe_crypto',
        error: `Rozo intents API returned ${intentsResp.status}.`,
        hint: intentsText.substring(0, 300),
      })
    }
    let intentsJson: any
    try {
      intentsJson = JSON.parse(intentsText)
    } catch {
      return json(502, { ok: false, provider: 'stripe_crypto', error: 'Rozo intents API returned non-JSON.' })
    }
    // FUNDER_TIERS_ENABLED only: never hand out an order that does not pay
    // out to the selected tier wallet (nothing is seeded; it expires unpaid).
    if (paysOtherThanTier(intentsJson, stripeTierReceiver)) {
      return funderReceiverMismatchResponse({})
    }
    rozoPaymentId = intentsJson?.id ?? intentsJson?.paymentId ?? intentsJson?.data?.id ?? null
    paymentLink =
      intentsJson?.paymentLink ?? intentsJson?.url ?? intentsJson?.payment_link ?? intentsJson?.data?.url ?? null
    expiresAt = intentsJson?.expiresAt ?? null
    reused = false
    rawIntent = intentsJson
  }

  // Keep the original crypto.stripe.com/pay/<blob> link (founder 2026-10-26):
  // the only other copy is the encrypted capability in the settlement record,
  // which no endpoint can hand back. Router-private D1, best effort, and on
  // the reuse path too so a failed first write is repaired by the next call.
  if (rozoPaymentId) {
    await saveOriginalPaymentLink(env, {
      rozoPaymentId: String(rozoPaymentId),
      provider: 'stripe_crypto',
      orderRef: invoice.invoiceKey,
      url: stripeUrl,
    })
  }

  // 8. Seed the locked fulfillment record so the webhook has the binding fields
  // + the (sensitive) Stripe URL without depending on the Rozo webhook payload.
  //
  // This record is the ONLY authoritative source of the lock binding. If we
  // can't persist it, the webhook could never settle this order (it would fall
  // into manual_review), so we must NOT hand the caller a payable link for an
  // order we're guaranteed not to fulfill automatically. Fail the request
  // instead. (P1-1)
  try {
    await seedStripeRecord(env, {
      validBefore: invoice.validBefore,
      invoiceKey: invoice.invoiceKey,
      merchantAccount: invoice.merchantAccount,
      invoiceAmountAtomic: invoice.stablecoinAmountAtomic,
      invoiceCurrency: invoice.fiatCurrency,
      lockFingerprint: invoice.lockFingerprint,
      stripeUrl,
      rozoPaymentId,
    })
  } catch {
    return json(503, {
      ok: false,
      provider: 'stripe_crypto',
      error:
        'Could not persist the fulfillment lock record; not returning a payable ' +
        'link for an order that cannot be settled. Please retry.',
      code: 'SEED_FAILED',
    })
  }

  // 9. Response. provider-neutral v2 fields; NEVER echo the Stripe URL.
  //
  // On reuse, echo the source the order actually pays from — the requested one
  // when the rotation above succeeded, otherwise the pre-existing one, in which
  // case we say so explicitly rather than letting the caller assume their
  // request took effect.
  const warnings = [...source.warnings]
  if (reused && rotationFailure) {
    warnings.push(sourceMismatchWarning(reusedSource, source, rotationFailure))
  }
  if (intentMismatch) {
    // Only the "no intent, contract-mode row" direction reaches here; the
    // other direction returned 409 INTENT_MISMATCH above.
    warnings.push(
      'The existing unpaid order for this invoice was created with intent ' +
        '"stellar_payin_contracts" (contract pay-in): pay via the contract ' +
        'rail in raw.source (receiverAddressContract + receiverMemoContract), ' +
        'NOT a classic G-address payment.',
    )
  }

  return json(200, {
    ok: true,
    reused,
    provider: 'stripe_crypto',
    // Same-request echo of the caller's own URL — see invoiceUrlEcho in
    // handleCreateInvoice. Still never persisted to Rozo metadata or exposed
    // by any lookup-by-id endpoint.
    invoiceUrl: stripeUrl,
    source: reused
      ? { chainId: reusedSource.chainId, tokenSymbol: reusedSource.tokenSymbol }
      : { chainId: source.chainId, tokenSymbol: source.tokenSymbol },
    ...(sourceRotated ? { sourceRotated: true, ...previousAddress } : {}),
    ...(rotationFailure ? { sourceMismatch: true } : {}),
    ...(intentMismatch ? { intentMismatch: true } : {}),
    ...(warnings.length ? { warnings } : {}),
    invoiceKey: invoice.invoiceKey,
    merchant: invoice.merchantTitle,
    merchantAccount: invoice.merchantAccount,
    original: originalStr,
    serviceFee: priced.serviceFee,
    callerPays,
    feeBps: priced.feeBps,
    pricingVersion: priced.pricingVersion,
    discount: discountStr,
    title,
    paymentLink,
    rozoPaymentId,
    expiresAt,
    // The Stripe session's own deadline (valid_before), so the checkout can
    // show the earlier of the two.
    linkExpiresAt: invoice.validBefore ?? null,
    invoice,
    raw: rawIntent,
  })
}

/**
 * Bitrefill invoice payment (provider: "bitrefill").
 *
 * The caller already created a Bitrefill invoice and chose "USDC on Base".
 * We create ONE Rozo Intents exactOut payment whose destination is the
 * Bitrefill receiving address itself: Bitrefill receives exactly `amount`
 * Base USDC, the bridge fee is added to the source side. There is no funder
 * wallet, no pay-invoice call and no exec gate: settlement is the Rozo
 * payout itself, so the webhook ignores these orders (see webhook.ts).
 *
 * Idempotency follows the Coinbase line: the orderId is derived from the
 * Bitrefill invoice id, and the Rozo payment-api lookup
 * GET /payments/order/:appId/:orderId is the source of truth (an orderId can
 * only ever be created once upstream).
 */
import type { Env } from '../index'
import { forwardedClientHintHeader, withForwardedClientHint } from './client-hint-forward'
import { relayUpstreamRateLimit } from './upstream-rate-limit'
import { intentsReadBase, isIntentsPaymentNotFound } from './intents-base'
import { deviceIdField } from './device-id-forward'
import { XLM_KEY, ZEC_KEY, parseZecRail, isBtcOnchain, isNativeSymbol, isOpenRouterOnlyNativeSource, isStellarXlm, nativeMaxUsdFor, parseNativeSources } from './native-sources'
import {
  CHECKOUT_PRICING_VERSION,
  type CheckoutPricing,
  buildCheckoutTitle,
  computeServiceFeeAtomic,
  formatUsdcAtomic,
  normalizeCheckoutClient,
  parseUsdcAtomic,
} from './checkout-web-pricing'
import { OPENROUTER_APP_ID } from './existing-order'
import { casUpdate } from './stripe-atomic'
import { claimInvoiceKey } from './invoice-claim'
import { isCeloChain } from './celo-finality'
import { GIFT_CELO_MIN_PAY_WINDOW_MS, giftCeloEnabled, giftCeloPayBy } from '../gift-cards/celo-gift'
import { reserveBitrefillCapacityAtCreate } from './bitrefill-capacity'
import {
  BITREFILL_FEE_BPS,
  bitrefillMetadataBlock,
  bitrefillReceiverRefusal,
  isBitrefillUuid,
  readBitrefillFacts,
} from './bitrefill-binding'
import {
  FUNDER_TIER_RECEIVER_MISMATCH_CODE,
  FUNDER_TIER_REFUSED_CODE,
  funderRefusalMessage,
  funderRefusalStatus,
  isAnyConfiguredFunderTier,
  resolveFunder,
  resolvePayingFunder,
  sameEvmAddress,
} from '../funder-address'
import { purchaseFlagOn, queryManagedInvoice } from '../gift-cards/managed-invoice'

const ROZO_INTENTS_URL = 'https://intentapiv4.rozo.ai/functions/v1/payment-api/'
// Dedicated WALLET-type account. It must not be a merchant account: payment-api
// rewrites destination to the merchant's own to_address for any appId with a
// merchants row (index.ts merchant config override), which would send the USDC
// to Rozo custody instead of the Bitrefill invoice. Wallet accounts keep the
// caller's destination. payment-api also overrides body.appId with the API
// key's app_id, so the key (ROZO_BITREFILL_API_KEY) is what actually selects it.
export const BITREFILL_APP_ID = 'wallet_bitrefillpay'
const BASE_CHAIN_ID = '8453'
const BASE_USDC_ADDRESS = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'

/**
 * Max USDC a single Bitrefill invoice may route through us (founder
 * 2026-11-11: "上限 1050", was 200). Compared against `bitrefill.amount`, the
 * invoice amount Bitrefill receives on Base, NOT the larger amount the payer
 * sends (that adds the bridge fee). Bitrefill prices a card above its face
 * value (a 200 card is a 204 invoice), so 1050 covers cards up to the ~1,000
 * USD tier. Native sources are still bounded separately by the per-coin
 * native cap (nativeMaxUsdFor: NATIVE_MAX_USD and the coin's own maxUsd),
 * and payment-api applies its own pay-in and liquidity caps upstream.
 */
export const BITREFILL_MAX_USDC = 1050
/** Minimum time left on the Bitrefill invoice before we open a deposit. */
export const BITREFILL_MIN_REMAINING_MS = 5 * 60 * 1000
/**
 * Bitrefill invoices live 60 min (measured on real invoices 2026-11-11; the
 * earlier ~15 min assumption was wrong and rejected freshly created invoices).
 * Anything further out is not a Bitrefill expiry. The extra minute absorbs
 * clock skew between Bitrefill, the caller and this Worker.
 */
export const BITREFILL_MAX_REMAINING_MS = 61 * 60 * 1000
/** orderId prefix; the webhook uses it to skip router-side settlement. */
export const BITREFILL_ORDER_PREFIX = 'bitrefill_'

/** Earliest parseable ISO timestamp among the inputs, or null if none parse. */
export function earlierIso(...values: unknown[]): string | null {
  const ts = values
    .map((v) => (typeof v === 'string' ? Date.parse(v) : NaN))
    .filter(Number.isFinite)
  return ts.length ? new Date(Math.min(...ts)).toISOString() : null
}
const AMOUNT_RE = /^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/
const INVOICE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/

export function isBitrefillOrderId(orderId: unknown): boolean {
  return typeof orderId === 'string' && orderId.startsWith(BITREFILL_ORDER_PREFIX)
}

export function bitrefillOrderId(invoiceId: string): string {
  return `${BITREFILL_ORDER_PREFIX}${invoiceId}`
}

function fail(status: number, error: string, message: string, extra: Record<string, unknown> = {}): Response {
  return new Response(JSON.stringify({ ok: false, error, message, ...extra }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

// payment-api error codes that mean "this request cannot be served as asked"
// rather than "we are down". Anything not listed keeps the 502 path.
const CALLER_ERROR_CODES: ReadonlySet<string> = new Set([
  'invalidRequest',
  'amountTooLow',
  'amountTooHigh',
  'invalidAmount',
  'invalidTokenSymbol',
  'unsupportedCurrency',
  'unsupported',
])

/** payment-api errors are { error: { code, message } }; keep a short message. */
function upstreamError(text: string): { code: string; message: string } | null {
  try {
    const e = JSON.parse(text)?.error
    if (!e || typeof e.code !== 'string') return null
    return { code: e.code, message: typeof e.message === 'string' ? e.message.substring(0, 200) : '' }
  } catch {
    return null
  }
}

function ok(payload: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ ok: true, ...payload }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

type ResolveSource = (
  raw: unknown,
  nativeAllowed: ReadonlySet<string>,
) => { resolved?: { chainId: string; tokenSymbol: string }; error?: { code: string; message: string; supported?: unknown } }

export async function handleBitrefillCreateInvoice(
  request: Request,
  env: Env,
  parsed: Record<string, unknown>,
  resolveSource: ResolveSource,
  // Optional payer contact email, already normalized by handleCreateInvoice.
  contactEmail: string | null = null,
  // Optional browser device id, already validated by handleCreateInvoice
  // (device-id-forward.ts). Written on create only, never logged.
  deviceId: string | null = null,
): Promise<Response> {
  if (String(env.BITREFILL_ENABLED ?? 'false').toLowerCase() !== 'true') {
    return fail(403, 'BITREFILL_DISABLED', 'Bitrefill invoice payment is not enabled.')
  }
  // Gift purchase API invoices (src/gift-cards/managed-invoice.ts) belong to
  // one ledger order and are never payable through this public entry. Asked
  // before the account claim, the capacity reservation and any Intents call;
  // a ledger that cannot answer refuses (fail closed). Only while the
  // purchase API flag is on: off, this path is byte for byte the old one (no
  // ledger call); see docs/gift-purchase-api.md (rollback uses the pause).
  const rawInvoiceId = (parsed.bitrefill as Record<string, unknown> | undefined)?.invoiceId
  if (purchaseFlagOn(env) && typeof rawInvoiceId === 'string') {
    const managed = await queryManagedInvoice(env, 'check', rawInvoiceId)
    if (managed === 'yes') {
      return fail(409, 'INVOICE_MANAGED', 'This Bitrefill invoice belongs to a ROZO gift order and cannot be paid here.')
    }
    if (managed === 'error') {
      return fail(503, 'RETRY_LATER', 'Could not check this Bitrefill invoice. Retry shortly; do not pay yet.')
    }
  }
  // Funder model (founder 2026-11-11): order under merchant_openrouter, the
  // BITREFILL_FEE_BPS fee (0 since 2026-12-15) in the price, the funder pays Bitrefill. Off = today's direct model below.
  if (bitrefillFunderSendEnabled(env)) {
    return handleBitrefillFunderCreate(request, env, parsed, resolveSource, contactEmail, deviceId)
  }
  return handleBitrefillDirectCreate(request, env, parsed, resolveSource, contactEmail, deviceId)
}

/**
 * The direct model only (wallet_bitrefillpay, Rozo pays the Bitrefill invoice
 * address itself). Never routes to the funder model, whatever
 * BITREFILL_FUNDER_SEND_ENABLED says. Used as-is by the gift-card pilot.
 */
export async function handleBitrefillDirectCreate(
  request: Request,
  env: Env,
  parsed: Record<string, unknown>,
  resolveSource: ResolveSource,
  contactEmail: string | null = null,
  deviceId: string | null = null,
  // Optional: set to true just before the first outbound call (account claim,
  // Intents reads, Intents create). A non-success while still false is a
  // purely local refusal: nothing can have reached Rozo Intents.
  progress?: { network: boolean },
): Promise<Response> {
  // Never fall back to the OpenRouter key: payment-api derives the merchant
  // from the key, so that would file these orders under merchant_openrouter.
  const apiKey = env.ROZO_BITREFILL_API_KEY
  if (!apiKey) {
    return fail(503, 'BITREFILL_NOT_CONFIGURED', 'Bitrefill invoice payment is not configured.')
  }

  const br = parsed.bitrefill
  if (!br || typeof br !== 'object' || Array.isArray(br)) {
    return fail(400, 'INVALID_INPUT', 'bitrefill must be an object with invoiceId, address and amount.')
  }
  const { invoiceId, address, amount, expiresAt } = br as Record<string, unknown>

  if (typeof invoiceId !== 'string' || !INVOICE_ID_RE.test(invoiceId)) {
    return fail(400, 'INVALID_INPUT', 'bitrefill.invoiceId must be 1-128 chars of [A-Za-z0-9_-].')
  }
  // Same refusal set as the funder model (bitrefill-binding.ts, the 17 charter
  // EVM entries incl. the funder lookalike, plus zero, the funder itself and
  // the USDC contract). Response codes are unchanged: malformed =
  // INVALID_ADDRESS, refused = BLOCKED_ADDRESS.
  const receiverRefusal = bitrefillReceiverRefusal(address)
  if (receiverRefusal || typeof address !== 'string') {
    return receiverRefusal === null || receiverRefusal.startsWith('not a')
      ? fail(400, 'INVALID_ADDRESS', 'bitrefill.address must be a 0x-prefixed 40-hex Base address.')
      : fail(400, 'BLOCKED_ADDRESS', 'This receiving address is not allowed.')
  }
  // FUNDER_TIERS_ENABLED only: a tier wallet is never a Bitrefill receiver.
  if (isAnyConfiguredFunderTier(env, address)) {
    return fail(400, 'BLOCKED_ADDRESS', 'This receiving address is not allowed.')
  }
  if (typeof amount !== 'string' || !AMOUNT_RE.test(amount) || Number(amount) <= 0) {
    return fail(400, 'INVALID_AMOUNT', 'bitrefill.amount must be a positive decimal string with at most 6 decimals.')
  }
  if (Number(amount) > BITREFILL_MAX_USDC) {
    return fail(400, 'AMOUNT_OUT_OF_RANGE', `bitrefill.amount (the invoice amount) must be at most ${BITREFILL_MAX_USDC} USDC.`)
  }
  // expiresAt is required. Rozo's deposit TTL is fixed at ~1h by payment-api
  // and cannot be shortened by the caller, so the deposit can stay payable
  // after the Bitrefill invoice dies (always when less than an hour was left
  // at create time). The CLIENT must stop the payment at the
  // returned expiresAt; funds sent later still reach the (dead) invoice
  // address and need Bitrefill support to recover.
  const t = typeof expiresAt === 'string' ? Date.parse(expiresAt) : NaN
  if (!Number.isFinite(t)) {
    return fail(400, 'INVALID_INPUT', 'bitrefill.expiresAt is required and must be an ISO-8601 timestamp.')
  }
  const remaining = t - Date.now()
  if (remaining < BITREFILL_MIN_REMAINING_MS) {
    return fail(400, 'INVOICE_EXPIRING', 'The Bitrefill invoice expires in under 5 minutes. Create a new invoice.')
  }
  if (remaining > BITREFILL_MAX_REMAINING_MS) {
    return fail(400, 'INVALID_INPUT', 'bitrefill.expiresAt is more than 60 minutes away; pass the Bitrefill invoice expiry.')
  }
  const expiresAtIso = new Date(t).toISOString()

  const src = resolveSource(parsed.source, parseNativeSources(env.NATIVE_SOURCES))
  if (!src.resolved) {
    return fail(400, 'UNSUPPORTED_SOURCE', src.error?.message ?? 'Unsupported source.', {
      supported: src.error?.supported,
    })
  }
  const source = src.resolved
  // Celo is a Coinbase-checkout source only: its payout waits ~25 to 30 min
  // for finality, longer than a 60-minute Bitrefill invoice can safely spare.
  if (isCeloChain(source.chainId)) {
    return fail(400, 'UNSUPPORTED_SOURCE', 'Celo is not available for Bitrefill invoices.')
  }
  // LTC / DOGE / BCH (NEAR 1Click pilot) pay OpenRouter invoices only. Beta
  // coins are never in NATIVE_SOURCES, so resolveSource already refuses them;
  // kept explicit.
  if (isOpenRouterOnlyNativeSource(source.chainId, source.tokenSymbol)) {
    return fail(400, 'UNSUPPORTED_SOURCE', `${source.tokenSymbol} is not available for Bitrefill invoices.`)
  }
  if (isNativeSymbol(source.chainId, source.tokenSymbol) && Number(amount) > nativeMaxUsdFor(source.chainId, env.NATIVE_MAX_USD)) {
    return fail(400, 'AMOUNT_OUT_OF_RANGE', `Native coin payment is limited to $${nativeMaxUsdFor(source.chainId, env.NATIVE_MAX_USD)} per invoice. Pay with USDC/USDT instead.`)
  }

  const orderId = bitrefillOrderId(invoiceId)

  const lookupExisting = async (): Promise<{ state: 'found'; row: any } | { state: 'missing' } | { state: 'error' }> => {
    try {
      const r = await fetch(
        `${intentsReadBase(env)}/payments/order/${encodeURIComponent(BITREFILL_APP_ID)}/${encodeURIComponent(orderId)}`,
        { method: 'GET', headers: { 'X-API-Key': apiKey } },
      )
      // Only intents' own paymentNotFound 404 means "no order yet"; any
      // other 404 (e.g. undeployed read function) is an error, never a create.
      if (r.status === 404) return (await isIntentsPaymentNotFound(r)) ? { state: 'missing' } : { state: 'error' }
      if (!r.ok) return { state: 'error' }
      const row = await r.json().catch(() => undefined)
      return row === undefined ? { state: 'error' } : { state: 'found', row }
    } catch {
      return { state: 'error' }
    }
  }
  const duplicate = (row: any) =>
    !row?.id
      ? fail(503, 'RETRY_LATER', 'A payment for this Bitrefill invoice is being created. Retry in a few seconds to get its id; do not pay yet.')
      : fail(409, 'DUPLICATE_INVOICE', 'A payment already exists for this Bitrefill invoice. Resume it instead of paying again.', {
      invoiceId,
      rozoPaymentId: row?.id ?? null,
      // Effective expiry: the earlier of the Bitrefill expiry stored at create
      // time and the Rozo deposit's (~1h). Both are now about an hour, so either
      // can come first.
      expiresAt: earlierIso(row?.metadata?.bitrefillExpiresAt, row?.expiresAt),
      ...(row?.source ? { source: row.source } : {}),
    })

  // One order per invoice across BOTH accounts (direct and funder model): a
  // switch flip must never open a second payable order for the same invoice.
  if (progress) progress.network = true
  const claim = await claimInvoiceAccount(env, invoiceId, BITREFILL_APP_ID)
  if (claim === 'error') {
    return fail(503, 'RETRY_LATER', 'Could not reserve this Bitrefill invoice. Retry shortly; do not pay yet.')
  }
  const crossEntry = await claimBitrefillCrossEntry(env, invoiceId)
  if (crossEntry) return crossEntry
  const existing = await lookupAnyAccount(env, invoiceId)
  if (claim !== BITREFILL_APP_ID && existing.state !== 'found') {
    return fail(409, 'DUPLICATE_INVOICE', 'A payment for this Bitrefill invoice was started under another checkout model. Resume it instead of paying again.', { invoiceId })
  }
  if (existing.state === 'found') return duplicate(existing.row)
  if (existing.state === 'error') {
    return fail(502, 'INTENTS_API_FAILED', 'Could not check for an existing payment for this invoice. Retry shortly.')
  }

  const client = normalizeCheckoutClient(parsed.client)
  const attribution = parsed.attribution
  const attributionField =
    attribution && typeof attribution === 'object' && !Array.isArray(attribution) ? { attribution } : {}

  const intentsBody = {
    appId: BITREFILL_APP_ID,
    orderId,
    type: 'exactOut',
    display: {
      title: `Bitrefill invoice ${invoiceId}`,
      currency: 'USD',
      merchantName: 'Bitrefill',
      merchantDescription: 'Bitrefill via ROZO Checkout',
    },
    source: { chainId: source.chainId, tokenSymbol: source.tokenSymbol },
    destination: {
      chainId: BASE_CHAIN_ID,
      receiverAddress: address,
      tokenSymbol: 'USDC',
      tokenAddress: BASE_USDC_ADDRESS,
      amount,
    },
    ...attributionField,
    ...(contactEmail ? { email: contactEmail } : {}),
    ...deviceIdField(deviceId),
    metadata: {
      source: 'mpprouter-create-invoice',
      provider: 'bitrefill',
      bitrefillInvoiceId: invoiceId,
      bitrefillExpiresAt: expiresAtIso,
      ...(client ? { client } : {}),
    },
  }

  let resp: Response
  try {
    resp = await fetch(ROZO_INTENTS_URL, {
      method: 'POST',
      headers: withForwardedClientHint(
        { 'content-type': 'application/json', 'X-API-Key': apiKey },
        forwardedClientHintHeader(request, client),
      ),
      body: JSON.stringify(intentsBody),
    })
  } catch {
    return fail(502, 'INTENTS_API_FAILED', 'Rozo intents API unreachable.')
  }
  const text = await resp.text()
  if (!resp.ok) {
    const rateLimited = relayUpstreamRateLimit(resp, text, { error: 'RATE_LIMITED' })
    if (rateLimited) return rateLimited
    if (resp.status === 409 && /orderIdConflict/i.test(text)) {
      const raced = await lookupExisting()
      return duplicate(raced.state === 'found' ? raced.row : null)
    }
    // payment-api answers some caller mistakes with 400. Since NATIVE_SOURCES
    // opened native coins for the Coinbase line (#224), the common one is a
    // native source for an app that payment-api has not enabled
    // (merchant_native_tokens; wallet_bitrefillpay is not). Those get a 4xx the
    // caller can act on. Operational 400s (insufficientLiquidity,
    // priceCheckUnavailable, providerError, configError, ...) stay 502.
    const upstream = upstreamError(text)
    if (resp.status === 400 || resp.status === 422) {
      if (upstream && CALLER_ERROR_CODES.has(upstream.code)) {
        const extra = { upstream_code: upstream.code, upstream_message: upstream.message }
        if (
          isNativeSymbol(source.chainId, source.tokenSymbol) &&
          upstream.code === 'invalidRequest' &&
          /^Native .*not (enabled|available)/i.test(upstream.message)
        ) {
          return fail(
            400,
            'UNSUPPORTED_SOURCE',
            `Native ${source.tokenSymbol} on chainId ${source.chainId} is not available for Bitrefill invoices. Pay with USDC or USDT.`,
            extra,
          )
        }
        if (upstream.code === 'amountTooLow' || upstream.code === 'amountTooHigh') {
          return fail(400, 'AMOUNT_OUT_OF_RANGE', upstream.message || 'Amount is out of range for this source.', extra)
        }
        return fail(400, 'INTENTS_API_REJECTED', upstream.message || `Rozo intents API rejected the request (${resp.status}).`, extra)
      }
    }
    // Name the upstream code (not the message) so a 502 is diagnosable from
    // the response alone.
    return fail(502, 'INTENTS_API_FAILED', `Rozo intents API returned ${resp.status}.`, {
      upstream_status: resp.status,
      ...(upstream ? { upstream_code: upstream.code } : {}),
    })
  }
  let created: any
  try {
    created = JSON.parse(text)
  } catch {
    return fail(502, 'INTENTS_API_FAILED', 'Rozo intents API returned a malformed body.')
  }

  // Effective expiry: the earlier of Bitrefill's and the Rozo deposit's.
  const effectiveExpiresAt = earlierIso(expiresAtIso, created?.expiresAt)

  return ok({
    provider: 'bitrefill',
    invoiceId,
    rozoPaymentId: created?.id ?? null,
    destination: { chainId: BASE_CHAIN_ID, tokenSymbol: 'USDC', address, amount },
    expiresAt: effectiveExpiresAt,
    // Rozo's hosted paymentLink is intentionally withheld: that page stays
    // payable on Rozo's own ~1h clock, which can outlive the Bitrefill invoice.
    ...(created?.source ? { source: created.source } : {}),
  })
}

// ── Funder model (BITREFILL_FUNDER_SEND_ENABLED=true) ───────────────────────
//
// One Rozo Intents order per Bitrefill invoice under merchant_openrouter (the
// OpenRouter API key; payment-api rewrites the destination to the funder).
// exactOut: the funder receives exactly callerPays = invoice + fee in Base
// USDC, the bridge fee is added on the source side. The facts the funder pays
// from are frozen into metadata.bitrefill with an HMAC binding
// (bitrefill-binding.ts); the webhook (bitrefill-settle.ts) asks pay-invoice
// to pay the invoice amount once the order is paid out to the funder.
//
// Idempotency: orderId bitrefill_<uuid> cannot collide with a Coinbase orderId
// (pl_*, paymentSession_*, rozotest_*, mpprouter-*). Before creating, both the
// merchant_openrouter slot and the legacy wallet_bitrefillpay slot are read:
// an invoice that already has an order under either account is never given a
// second one.

export function bitrefillFunderSendEnabled(env: Env): boolean {
  return String(env.BITREFILL_FUNDER_SEND_ENABLED ?? '').toLowerCase() === 'true'
}

/**
 * Parse BITREFILL_FUNDER_ALLOWED_INVOICES. After trim it is either exactly "*"
 * (every invoice) or a comma-separated list of lowercase invoice UUIDs
 * (whitespace around items tolerated). Unset, empty, or ANY malformed token
 * ("*" mixed with ids, uppercase, non-UUID, empty item) = null: nothing is
 * allowed (fail closed). The same grammar is used by pay-invoice's
 * BITREFILL_FUNDER_PAY_INVOICE_ALLOWLIST.
 */
export function parseBitrefillInvoiceAllowlist(raw: unknown): { all: true } | { all: false; ids: ReadonlySet<string> } | null {
  if (typeof raw !== 'string') return null
  const v = raw.trim()
  if (v === '') return null
  if (v === '*') return { all: true }
  const ids = new Set<string>()
  for (const item of v.split(',')) {
    const id = item.trim()
    if (!isBitrefillUuid(id)) return null
    ids.add(id)
  }
  return { all: false, ids }
}

/** True only when the allowlist parses and contains this invoice (or is "*"). */
export function bitrefillInvoiceAllowed(env: Env, invoiceId: string): boolean {
  const list = parseBitrefillInvoiceAllowlist(env.BITREFILL_FUNDER_ALLOWED_INVOICES)
  if (!list) return false
  if (list.all) return true
  return list.ids.has(invoiceId.trim().toLowerCase())
}

const BASE_USDC_TOKEN = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'

type Lookup = { state: 'found'; row: any } | { state: 'missing' } | { state: 'error' }

export async function lookupOrder(env: Env, appId: string, apiKey: string | undefined, orderId: string): Promise<Lookup> {
  try {
    const r = await fetch(
      `${intentsReadBase(env)}/payments/order/${encodeURIComponent(appId)}/${encodeURIComponent(orderId)}`,
      // A key scopes the read to ITS app (payment-api overrides the path
      // appId), so each account is read with its own key, or keyless.
      { method: 'GET', headers: apiKey ? { 'X-API-Key': apiKey } : {} },
    )
    if (r.status === 404) return (await isIntentsPaymentNotFound(r)) ? { state: 'missing' } : { state: 'error' }
    if (!r.ok) return { state: 'error' }
    const row = await r.json().catch(() => undefined)
    return row === undefined ? { state: 'error' } : { state: 'found', row }
  } catch {
    return { state: 'error' }
  }
}

/**
 * Display only: what a funder order for `total` USDC would ask for in a native
 * coin now, from a payment-api dry run (the pricing of the real create, nothing
 * is stored). Null on any failure: a quote never fails or waits long for it.
 */
export async function estimateNativeSource(env: Env, source: { chainId: string; tokenSymbol: string }, total: string, receiverAddress: string): Promise<string | null> {
  if (!env.ROZO_INTENTS_API_KEY) return null
  try {
    const r = await fetch(ROZO_INTENTS_URL + '?dryrun=true', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-API-Key': env.ROZO_INTENTS_API_KEY },
      body: JSON.stringify({
        appId: OPENROUTER_APP_ID, type: 'exactOut', display: { title: 'Estimate', currency: 'USD' },
        source: { chainId: source.chainId, tokenSymbol: source.tokenSymbol },
        destination: { chainId: BASE_CHAIN_ID, receiverAddress, tokenSymbol: 'USDC', tokenAddress: BASE_USDC_TOKEN, amount: total },
        // ZEC is priced only with a bill expiry; a fresh bill lives 60 minutes.
        ...(source.tokenSymbol === 'ZEC' && { metadata: { merchant_link_expires_at: new Date(Date.now() + 60 * 60_000).toISOString() } }),
      }),
      signal: AbortSignal.timeout(6000),
    })
    const d = await r.json() as { status?: unknown; source?: { tokenSymbol?: unknown; amount?: unknown } } | null
    const amount = d?.source?.amount
    return r.ok && d?.status === 'dryrun' && d.source?.tokenSymbol === source.tokenSymbol && typeof amount === 'string' &&
      /^\d{1,12}(?:\.\d{1,18})?$/.test(amount) && Number(amount) > 0 ? amount : null
  } catch {
    return null
  }
}

/**
 * Permanently bind a Bitrefill invoice (normalized lowercase id) to the ONE
 * account its order may live under (DO CAS, linearizable). Upstream enforces
 * one order per (app_id, order_id), so binding the account closes the race
 * where a direct-model and a funder-model request for the same invoice both
 * pass the lookups during a switch flip. Returns the bound account, or
 * 'error' when the claim store is unavailable (caller must not create).
 */
export async function claimInvoiceAccount(env: Env, invoiceId: string, appId: string): Promise<string | 'error'> {
  try {
    return await casUpdate<string>(env, `bitrefill-invoice-account:v1:${invoiceId.trim().toLowerCase()}`, (raw) => {
      if (raw) return { op: 'noop', result: raw }
      return { op: 'set', value: appId, result: appId }
    })
  } catch {
    return 'error'
  }
}

/** Cross-entry invoice-claim key for a Bitrefill invoice (Agent Checkout G8). */
export function bitrefillClaimInvoiceKey(invoiceId: string): string {
  return `bitrefill:${invoiceId.trim().toLowerCase()}`
}

/**
 * Agent Checkout G8: put a Bitrefill invoice under the same cross-entry claim
 * (invoice-claim.ts, DO CAS) every Coinbase entry uses, so a future second
 * payer (balance execution) cannot pay an invoice this order already covers.
 * Both checkout models claim as channel 'crypto' with the same ref, so either
 * may re-enter; any other holder is refused. Store unavailable = do not create.
 * Returns the refusal Response, or null when the claim is held by this flow.
 */
async function claimBitrefillCrossEntry(env: Env, invoiceId: string): Promise<Response | null> {
  const ref = bitrefillOrderId(invoiceId.trim().toLowerCase())
  try {
    const r = await claimInvoiceKey(env, bitrefillClaimInvoiceKey(invoiceId), 'crypto', ref)
    if (r.ok) return null
    return fail(409, 'INVOICE_CLAIMED', 'This Bitrefill invoice is already being paid through another ROZO checkout. Do not pay it again here.', { invoiceId })
  } catch {
    return fail(503, 'RETRY_LATER', 'Could not reserve this Bitrefill invoice. Retry shortly; do not pay yet.')
  }
}

/**
 * Existing order for this Bitrefill invoice under either account, checking the
 * id as given and lowercased (the funder model stores lowercase UUIDs, the
 * direct model the id as sent). Any read that cannot answer = error: the
 * caller must not create.
 */
export async function lookupAnyAccount(env: Env, rawInvoiceId: string): Promise<Lookup> {
  if (!env.ROZO_INTENTS_API_KEY) return { state: 'error' }
  // Legacy orders kept the id as sent. Bitrefill issues lowercase UUIDs, so
  // as-sent, lowercase and uppercase cover every real legacy spelling; the
  // account claim above covers every order created after this release.
  const ids = Array.from(new Set([rawInvoiceId, rawInvoiceId.toLowerCase(), rawInvoiceId.toUpperCase()])).map(bitrefillOrderId)
  const reads: Array<Promise<Lookup>> = []
  for (const id of ids) {
    reads.push(lookupOrder(env, OPENROUTER_APP_ID, env.ROZO_INTENTS_API_KEY, id))
    reads.push(lookupOrder(env, BITREFILL_APP_ID, env.ROZO_BITREFILL_API_KEY, id))
  }
  const results = await Promise.all(reads)
  const found = results.find((r) => r.state === 'found')
  if (found) return found
  return results.some((r) => r.state === 'error') ? { state: 'error' } : { state: 'missing' }
}

function funderPricingFields(row: any): Record<string, unknown> {
  const f = readBitrefillFacts(row)
  if (!f) return { original: null, serviceFee: null, feeBps: null, callerPays: null, callerPaysAtomicUsdc: null }
  return {
    original: formatUsdcAtomic(f.amountAtomic),
    serviceFee: formatUsdcAtomic(f.serviceFeeAtomic),
    feeBps: f.feeBps,
    callerPays: formatUsdcAtomic(f.callerPaysAtomic),
    callerPaysAtomicUsdc: f.callerPaysAtomic.toString(),
  }
}

/**
 * In-process authorization from the gift ledger for ONE managed invoice. Only
 * managedInvoiceAuthorization() can build it (the brand is a module-private
 * symbol), so no HTTP request body or header can carry it. It replaces the
 * BITREFILL_FUNDER_ALLOWED_INVOICES check for exactly that invoice and
 * nothing else.
 */
const MANAGED_BRAND: unique symbol = Symbol('gift-ledger-managed-invoice')
export interface ManagedInvoiceAuthorization { readonly [MANAGED_BRAND]: true; readonly invoiceId: string; readonly orderId: string }
export function managedInvoiceAuthorization(invoiceId: string, ledgerOrderId: string): ManagedInvoiceAuthorization {
  if (!/^[a-f0-9-]{36}$/.test(ledgerOrderId)) throw Error('invalid ledger order id')
  return Object.freeze({ [MANAGED_BRAND]: true as const, invoiceId: invoiceId.trim().toLowerCase(), orderId: ledgerOrderId })
}
function managedFor(m: ManagedInvoiceAuthorization | undefined, invoiceId: string): boolean {
  return !!m && m[MANAGED_BRAND] === true && m.invoiceId === invoiceId
}

export async function handleBitrefillFunderCreate(
  request: Request,
  env: Env,
  parsed: Record<string, unknown>,
  resolveSource: ResolveSource,
  contactEmail: string | null = null,
  deviceId: string | null = null,
  // Gift ledger only. managed: see ManagedInvoiceAuthorization. progress.posted
  // turns true right before the Intents create POST: a non-success while it
  // is false means no order can exist upstream. nativeXlm: the ledger quoted
  // native XLM (Beta) for this managed invoice; nothing else opens it here.
  // nativeZec: the same for transparent ZEC, custody rail only.
  opts: { managed?: ManagedInvoiceAuthorization; payinIntent?: 'stellar_payin_contracts'; dedicatedStellar?: true; nativeXlm?: true; nativeZec?: true; giftCelo?: true; progress?: { posted: boolean } } = {},
): Promise<Response> {
  const apiKey = env.ROZO_INTENTS_API_KEY
  if (!apiKey || !env.PAYINVOICE_ADMIN_SECRET) {
    return fail(503, 'BITREFILL_NOT_CONFIGURED', 'Bitrefill invoice payment is not configured.')
  }
  const br = parsed.bitrefill
  if (!br || typeof br !== 'object' || Array.isArray(br)) {
    return fail(400, 'INVALID_INPUT', 'bitrefill must be an object with invoiceId, address and amount.')
  }
  const { invoiceId: rawId, address, amount, expiresAt } = br as Record<string, unknown>
  const invoiceId = typeof rawId === 'string' ? rawId.trim().toLowerCase() : ''
  // Single-invoice isolation (fail closed). Checked before the account claim,
  // the duplicate lookups and any create, so a non-listed invoice can neither
  // open an order nor be handed the deposit of an existing one (the 409
  // DUPLICATE_INVOICE body carries the order's source). Never falls back to
  // the direct model while the funder switch is on: an empty list is the
  // "pause all Bitrefill creation" state.
  if (!bitrefillInvoiceAllowed(env, invoiceId) && !managedFor(opts.managed, invoiceId)) {
    return fail(403, 'BITREFILL_INVOICE_NOT_ALLOWED', 'This Bitrefill invoice is not open for payment right now.')
  }
  if (!isBitrefillUuid(invoiceId)) {
    return fail(400, 'INVALID_INPUT', 'bitrefill.invoiceId must be the Bitrefill invoice UUID.')
  }
  const refusal = bitrefillReceiverRefusal(address)
  if (refusal) {
    return refusal.startsWith('not a')
      ? fail(400, 'INVALID_ADDRESS', 'bitrefill.address must be a 0x-prefixed 40-hex Base address.')
      : fail(400, 'BLOCKED_ADDRESS', 'This receiving address is not allowed.')
  }
  if (typeof amount !== 'string' || !AMOUNT_RE.test(amount) || Number(amount) <= 0) {
    return fail(400, 'INVALID_AMOUNT', 'bitrefill.amount must be a positive decimal string with at most 6 decimals.')
  }
  const invoiceAtomic = parseUsdcAtomic(amount)
  if (invoiceAtomic <= 0n) {
    return fail(400, 'INVALID_AMOUNT', 'bitrefill.amount must be a positive decimal string with at most 6 decimals.')
  }
  if (invoiceAtomic > BigInt(BITREFILL_MAX_USDC) * 1_000_000n) {
    return fail(400, 'AMOUNT_OUT_OF_RANGE', `bitrefill.amount (the invoice amount) must be at most ${BITREFILL_MAX_USDC} USDC.`)
  }
  // Funder tier (FUNDER_TIERS_ENABLED only; off = the legacy funder, same
  // receiver as before). The T3B wallet receives the order and pays Bitrefill.
  // A tier wallet is never accepted as the Bitrefill receiving address.
  const funder = resolveFunder(env, 'bitrefill', invoiceAtomic)
  if (!funder.ok) {
    return fail(funderRefusalStatus(funder.reason), FUNDER_TIER_REFUSED_CODE, funderRefusalMessage(funder.reason), { reason: funder.reason })
  }
  if (isAnyConfiguredFunderTier(env, address as string)) {
    return fail(400, 'BLOCKED_ADDRESS', 'This receiving address is not allowed.')
  }
  const funderReceiver = funder.address
  const t = typeof expiresAt === 'string' ? Date.parse(expiresAt) : NaN
  if (!Number.isFinite(t)) {
    return fail(400, 'INVALID_INPUT', 'bitrefill.expiresAt is required and must be an ISO-8601 timestamp.')
  }
  const remaining = t - Date.now()
  if (remaining < BITREFILL_MIN_REMAINING_MS) {
    return fail(400, 'INVOICE_EXPIRING', 'The Bitrefill invoice expires in under 5 minutes. Create a new invoice.')
  }
  if (remaining > BITREFILL_MAX_REMAINING_MS) {
    return fail(400, 'INVALID_INPUT', 'bitrefill.expiresAt is more than 60 minutes away; pass the Bitrefill invoice expiry.')
  }
  const expiresAtIso = new Date(t).toISOString()

  // Same sources as the Coinbase line (USDC/USDT chains, Lightning, the native
  // coins NATIVE_SOURCES opens). Native XLM and transparent ZEC only for a
  // managed invoice whose ledger quote opened them (opts.nativeXlm /
  // opts.nativeZec); the near ZEC rail outlives a 60-minute invoice.
  const natives = parseNativeSources(env.NATIVE_SOURCES)
  if (opts.nativeXlm && managedFor(opts.managed, invoiceId)) natives.add(XLM_KEY)
  const zecOpen = opts.nativeZec === true && managedFor(opts.managed, invoiceId) && parseZecRail(env.ZEC_RAIL) === 'custody'
  if (zecOpen) natives.add(ZEC_KEY)
  const src = resolveSource(parsed.source, natives)
  if (!src.resolved) {
    return fail(400, 'UNSUPPORTED_SOURCE', src.error?.message ?? 'Unsupported source.', { supported: src.error?.supported })
  }
  const source = src.resolved
  const celo = isCeloChain(source.chainId)
  const celoPayBy = giftCeloPayBy(expiresAtIso)
  if (celo) {
    if (!opts.giftCelo || !managedFor(opts.managed, invoiceId) || !giftCeloEnabled(env) ||
        (source.tokenSymbol !== 'USDC' && source.tokenSymbol !== 'USDT')) {
      return fail(400, 'UNSUPPORTED_SOURCE', 'Celo is not available for Bitrefill invoices.')
    }
    if (celoPayBy - Date.now() < GIFT_CELO_MIN_PAY_WINDOW_MS) {
      return fail(400, 'MERCHANT_LINK_EXPIRES_TOO_SOON', 'The invoice cannot cover Celo finality and settlement.')
    }
  }
  if (source.tokenSymbol === 'ZEC' && !zecOpen) {
    return fail(400, 'UNSUPPORTED_SOURCE', 'ZEC is not available for Bitrefill invoices.')
  }
  // LTC / DOGE / BCH (NEAR 1Click pilot) pay OpenRouter invoices only (kept
  // explicit; resolveSource already refuses beta coins here).
  if (isOpenRouterOnlyNativeSource(source.chainId, source.tokenSymbol)) {
    return fail(400, 'UNSUPPORTED_SOURCE', `${source.tokenSymbol} is not available for Bitrefill invoices.`)
  }
  // On-chain BTC (chain 9000, Beta) is never offered here (beta coins are not
  // in NATIVE_SOURCES, so resolveSource already refuses it; kept explicit).
  // Lightning BTC ('lightning') is unaffected.
  if (isBtcOnchain(source.chainId, source.tokenSymbol)) {
    return fail(400, 'UNSUPPORTED_SOURCE', 'On-chain BTC is not available for Bitrefill invoices.')
  }

  const serviceFeeAtomic = computeServiceFeeAtomic(invoiceAtomic, BITREFILL_FEE_BPS)
  const callerPaysAtomic = invoiceAtomic + serviceFeeAtomic
  const pricing: CheckoutPricing = {
    originalAtomic: invoiceAtomic,
    serviceFeeAtomic,
    callerPaysAtomic,
    feeBps: BITREFILL_FEE_BPS,
    pricingVersion: CHECKOUT_PRICING_VERSION,
  }
  const isNative = isNativeSymbol(source.chainId, source.tokenSymbol)
  const nativeMaxUsd = nativeMaxUsdFor(source.chainId, env.NATIVE_MAX_USD, parseZecRail(env.ZEC_RAIL))
  if (isNative && Number(callerPaysAtomic) / 1e6 > nativeMaxUsd) {
    return fail(400, 'AMOUNT_OUT_OF_RANGE', `Native coin payment is limited to $${nativeMaxUsd} per invoice. Pay with USDC/USDT instead.`)
  }

  // ZEC: the bill must outlive the 30 minute price lock, the confirmations and
  // a margin. Upstream enforces the same on metadata.merchant_link_expires_at.
  const isZec = source.tokenSymbol === 'ZEC'
  if (isZec) {
    const { checkZecLinkExpiry, zecMinLinkLifeMs } = await import('./create-invoice')
    const life = checkZecLinkExpiry(expiresAtIso, Date.now(), zecMinLinkLifeMs('custody'))
    if (!life.ok) return fail(400, 'MERCHANT_LINK_EXPIRES_TOO_SOON', life.message)
  }

  const orderId = bitrefillOrderId(invoiceId)
  // FUNDER_TIERS_ENABLED only: an existing (or raced) funder-model order that
  // does not pay out to the wallet selected for this payment (T3B, or the
  // legacy funder in phase 2a) is never resumed: its settlement would be
  // refused, so no deposit instructions (`source`) lead into it. Direct-model
  // orders (wallet_bitrefillpay, paid straight to Bitrefill) are unaffected.
  // The settle side pays from the wallet the order actually pays out to
  // (resolvePayingFunder), so an order whose destination is any configured
  // paying wallet is resumable whatever the amount; only a destination that
  // is not a paying wallet (or a hard refusal) blocks it.
  const funderOrderPaysOtherWallet = (row: any) =>
    funder.expectedFunder !== undefined &&
    (row?.appId === OPENROUTER_APP_ID || readBitrefillFacts(row) !== null) &&
    !resolvePayingFunder(env, 'bitrefill', invoiceAtomic, row?.destination?.receiverAddress ?? row?.destination_receiver_address).ok
  const duplicate = (row: any) =>
    !row?.id
      ? fail(503, 'RETRY_LATER', 'A payment for this Bitrefill invoice is being created. Retry in a few seconds to get its id; do not pay yet.')
      : funderOrderPaysOtherWallet(row)
        ? (console.error('[bitrefill] existing order destination is not the selected funder tier wallet'),
          fail(503, FUNDER_TIER_RECEIVER_MISMATCH_CODE, 'A payment for this Bitrefill invoice exists but cannot be completed right now. Do not pay it; contact support.', { invoiceId }))
        : fail(409, 'DUPLICATE_INVOICE', 'A payment already exists for this Bitrefill invoice. Resume it instead of paying again.', {
        invoiceId,
        rozoPaymentId: row?.id ?? null,
        expiresAt: earlierIso(row?.metadata?.bitrefillExpiresAt, row?.expiresAt),
        ...funderPricingFields(row),
        ...(row?.source ? { source: row.source } : {}),
      })

  const claim = await claimInvoiceAccount(env, invoiceId, OPENROUTER_APP_ID)
  if (claim === 'error') {
    return fail(503, 'RETRY_LATER', 'Could not reserve this Bitrefill invoice. Retry shortly; do not pay yet.')
  }
  const crossEntry = await claimBitrefillCrossEntry(env, invoiceId)
  if (crossEntry) return crossEntry
  // Orders created before the switch live under the legacy wallet account;
  // both accounts are always checked (keyless when the legacy key is unset).
  const existing = await lookupAnyAccount(env, typeof rawId === 'string' ? rawId.trim() : invoiceId)
  if (existing.state === 'found') return duplicate(existing.row)
  if (claim !== OPENROUTER_APP_ID && existing.state === 'missing') {
    return fail(409, 'DUPLICATE_INVOICE', 'A payment for this Bitrefill invoice was started under another checkout model. Resume it instead of paying again.', { invoiceId })
  }
  if (existing.state === 'error') {
    return fail(502, 'INTENTS_API_FAILED', 'Could not check for an existing payment for this invoice. Retry shortly.')
  }

  const client = normalizeCheckoutClient(parsed.client)
  const attribution = parsed.attribution
  const attributionField =
    attribution && typeof attribution === 'object' && !Array.isArray(attribution) ? { attribution } : {}
  const bitrefillBlock = await bitrefillMetadataBlock(env.PAYINVOICE_ADMIN_SECRET, {
    invoiceId,
    address: (address as string).toLowerCase(),
    amountAtomic: invoiceAtomic,
    expiresAt: expiresAtIso,
    feeBps: BITREFILL_FEE_BPS,
    serviceFeeAtomic,
    callerPaysAtomic,
  })
  const callerPays = formatUsdcAtomic(callerPaysAtomic)

  // Capacity first (design 20261129 §5.1): hold the invoice amount on today's
  // UTC ledger before any order or deposit address exists. Full = refuse;
  // store error = refuse (fail closed). Settlement consumes this hold.
  try {
    const cap = await reserveBitrefillCapacityAtCreate(env, orderId, invoiceAtomic, expiresAtIso)
    if (cap === 'full') {
      return fail(409, 'BITREFILL_CAPACITY', 'Bitrefill payments have reached today\'s limit. Try again after 00:00 UTC.')
    }
    if (cap === 'conflict') {
      return fail(409, 'INVOICE_CLAIMED', 'A payment for this Bitrefill invoice is already being created with different details. Do not pay; retry later.', { invoiceId })
    }
  } catch {
    return fail(503, 'RETRY_LATER', 'Could not reserve capacity for this Bitrefill invoice. Retry shortly; do not pay yet.')
  }

  const intentsBody = {
    appId: OPENROUTER_APP_ID,
    ...(celo && { provider: 'rozo' as const }),
    orderId,
    type: 'exactOut',
    ...(managedFor(opts.managed, invoiceId) && opts.payinIntent === 'stellar_payin_contracts' &&
      source.chainId === '1500' && source.tokenSymbol === 'USDC' && { intent: opts.payinIntent }),
    display: {
      title: buildCheckoutTitle('Bitrefill', pricing),
      currency: 'USD',
      merchantName: 'Bitrefill',
      merchantDescription: 'Bitrefill via ROZO Checkout',
    },
    source: source.chainId === 'lightning'
      ? { chainId: 'lightning', tokenSymbol: 'BTC' }
      : {
          chainId: source.chainId, tokenSymbol: source.tokenSymbol,
          ...(managedFor(opts.managed, invoiceId) && opts.dedicatedStellar && !opts.payinIntent &&
            source.chainId === '1500' && source.tokenSymbol === 'USDC' && { stellarPayinMode: 'dedicated_address' }),
        },
    destination: {
      chainId: BASE_CHAIN_ID,
      receiverAddress: funderReceiver,
      tokenSymbol: 'USDC',
      tokenAddress: BASE_USDC_TOKEN,
      amount: callerPays,
    },
    ...attributionField,
    ...(contactEmail ? { email: contactEmail } : {}),
    ...deviceIdField(deviceId),
    metadata: {
      source: 'mpprouter-create-invoice',
      provider: 'bitrefill',
      bitrefillInvoiceId: invoiceId,
      bitrefillExpiresAt: expiresAtIso,
      original: formatUsdcAtomic(invoiceAtomic),
      serviceFee: formatUsdcAtomic(serviceFeeAtomic),
      callerPays,
      feeBps: BITREFILL_FEE_BPS,
      pricingVersion: CHECKOUT_PRICING_VERSION,
      bitrefill: bitrefillBlock,
      // Gift ledger orders only: the marker settle reads (managed-invoice.ts
      // giftManagedMarker). A sibling of `bitrefill`, outside its HMAC block,
      // which is unchanged. Only a ManagedInvoiceAuthorization (in process,
      // never from a request) adds it; caller input never reaches metadata.
      ...(managedFor(opts.managed, invoiceId) ? { gift_managed: { v: 1, order_id: opts.managed!.orderId } } : {}),
      ...(celo && { gift_celo_pay_by: new Date(celoPayBy).toISOString() }),
      // No refund address is collected: a ZEC payment that cannot settle goes to review.
      ...(isZec ? { merchant_link_expires_at: expiresAtIso, zec_refund_address_none: true } : {}),
      ...(client ? { client } : {}),
    },
  }

  let resp: Response
  if (opts.progress) opts.progress.posted = true
  try {
    resp = await fetch(ROZO_INTENTS_URL, {
      method: 'POST',
      headers: withForwardedClientHint(
        { 'content-type': 'application/json', 'X-API-Key': apiKey },
        forwardedClientHintHeader(request, client),
      ),
      body: JSON.stringify(intentsBody),
    })
  } catch {
    return fail(502, 'INTENTS_API_FAILED', 'Rozo intents API unreachable.')
  }
  const text = await resp.text()
  if (!resp.ok) {
    // Never release capacity here: a concurrent same-amount attempt may share
    // this hold and have created the order. The sweep releases it only once
    // the order is past expiry, has no fulfillment and intents shows it
    // missing or payment_expired.
    const rateLimited = relayUpstreamRateLimit(resp, text, { error: 'RATE_LIMITED' })
    if (rateLimited) return rateLimited
    if (resp.status === 409 && /orderIdConflict/i.test(text)) {
      const raced = await lookupOrder(env, OPENROUTER_APP_ID, apiKey, orderId)
      return duplicate(raced.state === 'found' ? raced.row : null)
    }
    // Native XLM: a stated refusal (daily limit, pause) counts as "no order"
    // only once the slot is read back empty, the same proof the OpenRouter
    // XLM create uses. Otherwise the outcome stays unknown (502 below).
    if (isStellarXlm(source.chainId, source.tokenSymbol)) {
      const { xlmOrderNotLeft, xlmUpstreamRefusal } = await import('./create-invoice')
      const refusal = xlmUpstreamRefusal(resp.status, text)
      if (refusal) {
        const left = await lookupOrder(env, OPENROUTER_APP_ID, apiKey, orderId)
        if (left.state !== 'error' && xlmOrderNotLeft(left)) {
          if (opts.progress) opts.progress.posted = false
          return fail(400, refusal.code, refusal.message)
        }
      }
    }
    // Transparent ZEC: the same proof (stated refusal, then the slot reads back missing).
    if (isZec) {
      const { zecUpstreamError } = await import('./create-invoice')
      const refusal = zecUpstreamError(resp.status, text)
      if (refusal && (await lookupOrder(env, OPENROUTER_APP_ID, apiKey, orderId)).state === 'missing') {
        if (opts.progress) opts.progress.posted = false
        return fail(400, refusal.code, refusal.message)
      }
    }
    const upstream = upstreamError(text)
    if ((resp.status === 400 || resp.status === 422) && upstream && CALLER_ERROR_CODES.has(upstream.code)) {
      const extra = { upstream_code: upstream.code, upstream_message: upstream.message }
      if (upstream.code === 'amountTooLow' || upstream.code === 'amountTooHigh') {
        return fail(400, 'AMOUNT_OUT_OF_RANGE', upstream.message || 'Amount is out of range for this source.', extra)
      }
      return fail(400, 'INTENTS_API_REJECTED', upstream.message || `Rozo intents API rejected the request (${resp.status}).`, extra)
    }
    return fail(502, 'INTENTS_API_FAILED', `Rozo intents API returned ${resp.status}.`, {
      upstream_status: resp.status,
      ...(upstream ? { upstream_code: upstream.code } : {}),
    })
  }
  let created: any
  try {
    created = JSON.parse(text)
  } catch {
    return fail(502, 'INTENTS_API_FAILED', 'Rozo intents API returned a malformed body.')
  }
  // FUNDER_TIERS_ENABLED only: an order that does not pay out to the selected
  // tier wallet is not handed out (the settle side refuses it too).
  if (funder.expectedFunder && !sameEvmAddress(created?.destination?.receiverAddress, funder.expectedFunder)) {
    console.error('[bitrefill] intents order destination is not the selected funder tier wallet')
    return fail(503, FUNDER_TIER_RECEIVER_MISMATCH_CODE, 'Bitrefill payment is temporarily unavailable. Do not pay this order; try again later.')
  }

  return ok({
    provider: 'bitrefill',
    model: 'funder',
    invoiceId,
    rozoPaymentId: created?.id ?? null,
    destination: { chainId: BASE_CHAIN_ID, tokenSymbol: 'USDC', address: (address as string), amount },
    original: formatUsdcAtomic(invoiceAtomic),
    serviceFee: formatUsdcAtomic(serviceFeeAtomic),
    feeBps: BITREFILL_FEE_BPS,
    callerPays,
    callerPaysAtomicUsdc: callerPaysAtomic.toString(),
    pricingVersion: CHECKOUT_PRICING_VERSION,
    expiresAt: earlierIso(expiresAtIso, created?.expiresAt),
    ...(created?.source ? { source: created.source } : {}),
  })
}

/**
 * XMR Beta: pay an OpenRouter or Venice.ai Coinbase invoice with Monero
 * through a third-party swap provider (Wagyu or ChangeNOW, auto-routed).
 * The merchant allowlist is XMR-only (xmrMerchantOf below).
 *
 *   POST /v1/services/rozo-agent-api/xmr-beta/quote   read-only, creates nothing
 *   POST /v1/services/rozo-agent-api/xmr-beta/order   at most ONE swap per link
 *   GET  /v1/services/rozo-agent-api/xmr-beta/status?orderId=
 *
 * Design: ainative docs/design/20261122-xmr-payin-implementation.zh.md
 * ("首版实施与交接定稿") and the contract xmr-beta-contract.md (v1).
 *
 * Money path, unchanged: the provider sends native USDC on Base or Arbitrum
 * to the receive address of the ordinary Rozo order for this payment link
 * (created or reused through create-invoice). Rozo credits that order only
 * from confirmed on-chain USDC; the provider status shown here is display
 * only. The only new money rule lives in webhook.ts: an XMR-tagged order is
 * never settled while its confirmed receipt is below the invoice amount.
 *
 * Switch XMR_BETA_MODE ("off" | "draining" | "on", missing = "off"): quote
 * and order only in "on"; status answers in "on" and "draining" (rollback).
 * "off" does no XMR work anywhere: all three routes answer 503 at once
 * (xmr-beta-store.ts xmrBetaMode).
 */

import type { Env } from '../index'
import { normalizePayInvoiceBody } from './pay-invoice-admin'
import { formatUsdcAtomic, resolveCheckoutPricing } from './checkout-web-pricing'
import { checkCreateInvoiceGate, clientIp, type GateScope } from './create-invoice-gate'
import { checkoutIntakePaused, checkoutIntakePausedResponse } from './checkout-control'
import { handleCreateInvoice, resolveCoinbaseLinkExpiry } from './create-invoice'
import { isTestPaymentId, TEST_MERCHANT_NAME, verifyXmrTestPaymentId } from './native-sources'
import { isOpenRouterQuote } from './openclaw-attribution'
import { createQuoteReceipt } from './quote-receipt'
import { fetchRozoPaymentById, loadRecord } from './webhook'
import { OPENROUTER_APP_ID, readPaymentStatus } from './existing-order'
import { baseLinkIdOf } from '../mpp/contract-variant'
import {
  isProviderOutageError,
  recordQuoteHealth,
  sendXmrAlert,
  type QuoteObservation,
  type XmrAlertIds,
} from './xmr-beta-alerts'
import { addXmrOpenOrder } from './xmr-beta-watch'
import {
  XMR_CHAINS,
  XMR_MIN_LINK_LIFE_MS,
  XMR_LEGACY_PROVIDER_FEE_BPS,
  XMR_PROVIDER_FEE_BPS,
  XMR_PROVIDERS,
  XMR_QUOTE_VALID_MS,
  centsToUsd,
  centsToUsdcAtomic,
  chooseRoute,
  deviationExceeds,
  exceedsRequoteTolerance,
  feeLabelFor,
  formatPriceE8,
  formatUsdcDown2,
  formatXmr,
  grossCentsFor,
  invoiceAmountToCents,
  isMoneroMainnetAddress,
  parseUsdAmountCents,
  parseXmrAtomic,
  xmrAtomicFor,
  xmrLimits,
  type ProviderQuote,
  type XmrChainId,
  type XmrProvider,
} from './xmr-beta-pricing'
import {
  PROVIDERS_ALLOWING_NO_REFUND_ADDRESS,
  createSwap,
  fetchKrakenXmrBidE8,
  quoteProvider,
  readSwap,
  type ProviderOrderView,
} from './xmr-beta-providers'
import {
  XMR_CLIENT_LABEL,
  XMR_CREATING_STALE_MS,
  LAPSE_QUARANTINE_MS,
  XMR_LOCK_GRACE_MS,
  XMR_MAX_ATTEMPTS,
  attemptsInWindow,
  attemptLocks,
  latestAttempt,
  patchAttempt,
  readLinkRecord,
  readOrderIndex,
  readQuoteLog,
  updateLinkRecord,
  fenceBeforeWrite,
  writeOrderIndex,
  writeQuoteLog,
  XMR_BUDGETS,
  liveLeases,
  takeBudgets,
  dailyRoomFits,
  noteDailyRefusal,
  BudgetStateCorruptError,
  releaseDailyReservation,
  type DailyReservation,
  xmrBetaEnabled,
  xmrBetaMode,
  type Budget,
  type XmrAttempt,
  type XmrQuoteLog,
} from './xmr-beta-store'

export const XMR_BETA_BASE_PATH = '/v1/services/rozo-agent-api/xmr-beta'
export const XMR_BETA_QUOTE_PATH = `${XMR_BETA_BASE_PATH}/quote`
export const XMR_BETA_ORDER_PATH = `${XMR_BETA_BASE_PATH}/order`
export const XMR_BETA_STATUS_PATH = `${XMR_BETA_BASE_PATH}/status`
export const XMR_BETA_ADMIN_OPEN_PATH = `${XMR_BETA_BASE_PATH}/admin/open`

const QUOTE_INVOICE_URL = 'https://agentapi.rozo.ai/quote-invoice'
const UPSTREAM_TIMEOUT_MS = 8_000
const CONTACT = 'hi@rozo.ai'
/** A reused Rozo order must still have this much life when the swap starts. */
export const XMR_MIN_ROZO_LIFE_MS = 45 * 60_000
/** The deposit deadline shown ends this long before the Rozo order does. */
const ROZO_EXPIRY_MARGIN_MS = 5 * 60_000
const STATUS_CACHE_MS = 5_000

// Provider limits (Wagyu, per egress IP): 60 quotes/min, 6 creates/min,
// 5 open orders per 30 min. One XMR quote round sends 2 Wagyu quotes, so the
// global budgets below stay well under them on average.
export const XMR_QUOTE_GATE: GateScope = { prefix: 'xmrq', limits: { ipPerHour: 60, globalPerHour: 600 }, label: 'xmr-beta quote' }
export const XMR_ORDER_GATE: GateScope = { prefix: 'xmro', limits: { ipPerHour: 6, globalPerHour: 60 }, label: 'xmr-beta order' }
export const XMR_STATUS_GATE: GateScope = { prefix: 'xmrs', limits: { ipPerHour: 1_200, globalPerHour: 50_000 }, label: 'xmr-beta status' }

const COINBASE_INVOICE_KEY = /^(pl_[A-Za-z0-9_-]+|paymentSession_[0-9a-fA-F-]{36})$/

function json(status: number, payload: unknown, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...extraHeaders },
  })
}

function fail(status: number, code: string, message: string, extra: Record<string, unknown> = {}): Response {
  return json(status, { ok: false, code, message, ...extra })
}

const NO_ROUTE_MESSAGE = 'XMR Beta is temporarily unavailable for this amount.'

function disabled(): Response {
  return fail(503, 'XMR_BETA_DISABLED', 'XMR Beta is not available right now.')
}

/**
 * Take one unit of each shared-egress budget (all or nothing). null = taken;
 * otherwise the refusal to return. A store error refuses too: never a
 * provider call without the budget.
 */
async function spendBudgets(
  env: Env,
  budgets: readonly Budget[],
  daily?: DailyReservation,
  ids?: XmrAlertIds,
): Promise<{ ok: true; day: string | null } | { ok: false; res: Response }> {
  let r
  try {
    r = await takeBudgets(env, budgets, daily)
  } catch (e) {
    await alertIfBudgetCorrupt(env, e)
    return { ok: false, res: fail(503, 'SERVICE_UNAVAILABLE', 'Please try again shortly.') }
  }
  if (r.ok) {
    if (r.crossed80) await alertOps(env, `today's XMR Beta volume (UTC ${r.day}) passed 80% of the daily cap.`, ids)
    return { ok: true, day: r.day }
  }
  if (r.reason === 'daily') {
    if (r.firstRefusalToday) await alertOps(env, `an XMR Beta order was refused: today's daily cap (UTC) is reached.`, ids)
    return { ok: false, res: dailyLimitReached() }
  }
  return { ok: false, res: fail(429, 'RATE_LIMITED', 'XMR Beta is busy right now. Please try again in a minute.', { retryAfterSeconds: 60 }) }
}

let lastCorruptAlertAt = 0
const CORRUPT_ALERT_EVERY_MS = 10 * 60_000

/**
 * A structurally invalid budget record is a hard failure: every quote and
 * order fails closed (503) until someone repairs it, and ops is alerted (at
 * most every 10 minutes per isolate). It is never reset silently.
 */
async function alertIfBudgetCorrupt(env: Env, e: unknown): Promise<void> {
  if (!(e instanceof BudgetStateCorruptError)) return
  const now = Date.now()
  if (now - lastCorruptAlertAt < CORRUPT_ALERT_EVERY_MS) return
  lastCorruptAlertAt = now
  await alertOps(env, `budget / daily-cap record is unreadable (${e.message}); XMR quotes and orders are refused until it is repaired.`)
}

/** Test hook. */
export function resetXmrCorruptAlertThrottle(): void {
  lastCorruptAlertAt = 0
}

/** Same answer for the cheap /quote check and the authoritative /order reservation. Never states the cap or the room left. */
function dailyLimitReached(): Response {
  return fail(503, 'DAILY_LIMIT_REACHED', "XMR Beta has reached today's limit, please try again tomorrow (UTC)")
}

async function gated(request: Request, env: Env, scope: GateScope): Promise<Response | null> {
  const gate = await checkCreateInvoiceGate(request, env, scope)
  if (gate.ok) return null
  return fail(
    gate.reason === 'global_circuit_open' ? 503 : 429,
    'RATE_LIMITED',
    'Too many requests. Please try again later.',
    { retryAfterSeconds: gate.retryAfterSeconds },
  )
}

function randomHex(bytes: number): string {
  const b = new Uint8Array(bytes)
  crypto.getRandomValues(b)
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
}

/** Ops alert; with `ids`, the XMR ID block is appended (xmr-beta-alerts.ts). Never throws. */
async function alertOps(env: Env, text: string, ids?: XmrAlertIds): Promise<void> {
  await sendXmrAlert(env, text, [], ids)
}

type WaitUntil = (p: Promise<unknown>) => void

/** Run alert bookkeeping after the response when a waitUntil is available. */
function background(p: Promise<unknown>, waitUntil?: WaitUntil): Promise<void> {
  const safe = p.then(() => undefined, () => undefined)
  if (waitUntil) {
    waitUntil(safe)
    return Promise.resolve()
  }
  return safe
}

// ── Payment link ─────────────────────────────────────────────────────────────

/**
 * Merchants XMR Beta pays. XMR-only: the ordinary checkout path pays any
 * Coinbase merchant, and create-invoice keeps using isOpenRouterQuote for
 * attribution, unchanged.
 *
 * Matched on the merchant name returned by the link lookup (quote-invoice),
 * which is the name Coinbase itself shows for the link
 * (customerDisplay.merchantName on v3 sessions, merchant.name on v1 links),
 * never on anything the user typed. OpenRouter keeps exactly the matcher it
 * was admitted with before Venice was added. Venice is one exact,
 * case-sensitive string: no trimming, no case folding, no substring, so a
 * lookalike name ("venice.ai", "Venice.ai Inc", "Venice AI") is refused.
 * Any other merchant is refused.
 */
export type XmrMerchant = 'openrouter' | 'venice'
export const XMR_VENICE_MERCHANT_NAME = 'Venice.ai'
const XMR_MERCHANT_LABEL: Readonly<Record<XmrMerchant, string>> = { openrouter: 'OpenRouter', venice: 'Venice' }
const SUPPORTED_LINKS_MESSAGE = 'XMR Beta supports OpenRouter and Venice Coinbase payment links only.'

export function xmrMerchantOf(merchant: unknown): XmrMerchant | null {
  if (typeof merchant !== 'string') return null
  if (isOpenRouterQuote(merchant)) return 'openrouter'
  if (merchant === XMR_VENICE_MERCHANT_NAME) return 'venice'
  return null
}

interface ResolvedLink {
  linkId: string
  url: string
  creditsCents: bigint
  amount: string
  merchant: string
  test: boolean
}

/** An allowlisted merchant's Coinbase link, its authoritative amount and enough life left. */
async function resolveLink(env: Env, rawUrl: unknown): Promise<{ ok: true; link: ResolvedLink } | { ok: false; res: Response }> {
  const bad = (status: number, code: string, message: string) => ({ ok: false as const, res: fail(status, code, message) })
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return bad(400, 'INVALID_LINK', 'Paste the OpenRouter or Venice payment link.')
  // A bare internal test id (rozotest_...) is read as a payment id so the
  // test branch below sees it; it never goes to quote-invoice. Any other
  // input is normalized exactly as before.
  const { normalized, error, provider_detected } = normalizePayInvoiceBody(
    isTestPaymentId(rawUrl.trim()) ? { payment_id: rawUrl.trim() } : { url: rawUrl },
  )
  if (!normalized || error) return bad(400, 'INVALID_LINK', 'Could not read the payment link.')
  if (provider_detected === 'stripe_crypto') {
    return bad(400, 'LINK_NOT_SUPPORTED', SUPPORTED_LINKS_MESSAGE)
  }
  const paymentId = 'payment_id' in normalized ? String(normalized.payment_id) : null
  if (paymentId !== null && isTestPaymentId(paymentId)) {
    if (env.XMR_BETA_ALLOW_TEST_LINKS !== 'true') {
      return bad(400, 'LINK_NOT_SUPPORTED', SUPPORTED_LINKS_MESSAGE)
    }
    // Exactly the approved 30.00 USD XMR test invoice (native-sources.ts).
    const cents = await verifyXmrTestPaymentId(env.ROZO_TEST_LINK_SECRET, paymentId)
    if (cents === null) return bad(400, 'INVALID_LINK', 'Invalid test payment id.')
    return {
      ok: true,
      link: { linkId: paymentId, url: rawUrl.trim(), creditsCents: BigInt(cents), amount: (cents / 100).toFixed(2), merchant: TEST_MERCHANT_NAME, test: true },
    }
  }
  let quote: any
  try {
    const qr = await fetch(QUOTE_INVOICE_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-secret': env.PAYINVOICE_ADMIN_SECRET ?? '' },
      body: JSON.stringify(normalized),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    })
    if (!qr.ok) {
      const detail = await qr.text().catch(() => '')
      if (qr.status === 409 || qr.status === 410) {
        const paid = /PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED|already fully used/i.test(detail)
        return paid
          ? bad(409, 'PAYMENT_ALREADY_PAID', 'This payment link has already been paid.')
          : bad(410, 'INVALID_LINK', 'This payment link has already been used or has expired.')
      }
      if (qr.status >= 400 && qr.status < 500 && ![401, 403, 408, 429].includes(qr.status)) {
        return bad(400, 'INVALID_LINK', 'This payment link cannot be read.')
      }
      return bad(502, 'QUOTE_FETCH_FAILED', 'Could not read the payment link right now. Try again shortly.')
    }
    quote = await qr.json()
  } catch {
    return bad(502, 'QUOTE_FETCH_FAILED', 'Could not read the payment link right now. Try again shortly.')
  }
  const linkId = typeof quote?.linkId === 'string' ? quote.linkId : ''
  const merchant = typeof quote?.merchant === 'string' ? quote.merchant : ''
  const amount = typeof quote?.invoice?.amount === 'string' ? quote.invoice.amount : ''
  if (!COINBASE_INVOICE_KEY.test(linkId) || !merchant || !amount) {
    return bad(502, 'QUOTE_FETCH_FAILED', 'Could not read the payment link right now. Try again shortly.')
  }
  const xmrMerchant = xmrMerchantOf(merchant)
  if (xmrMerchant === null) {
    return bad(400, 'LINK_NOT_SUPPORTED', 'XMR Beta supports OpenRouter and Venice payment links only.')
  }
  const creditsCents = invoiceAmountToCents(amount)
  if (creditsCents === null) return bad(400, 'LINK_NOT_SUPPORTED', 'This payment link amount is not supported.')
  // The link must outlive deposit + swap + settlement. Unknown expiry fails
  // closed. Same rule for every merchant (read from Coinbase, not the user).
  const expiresAt = await resolveCoinbaseLinkExpiry(linkId)
  const life = expiresAt ? Date.parse(expiresAt) - Date.now() : NaN
  if (!Number.isFinite(life) || life < XMR_MIN_LINK_LIFE_MS) {
    return bad(422, 'LINK_EXPIRING', `This payment link expires too soon for an XMR payment. Create a new payment link on ${XMR_MERCHANT_LABEL[xmrMerchant]} and try again.`)
  }
  return { ok: true, link: { linkId, url: rawUrl.trim(), creditsCents, amount, merchant, test: false } }
}

// ── Quote ────────────────────────────────────────────────────────────────────

export interface XmrQuote {
  quoteId: string
  creditsCents: bigint
  grossCents: bigint
  xmrAtomic: bigint
  priceE8: bigint
  requiredAtomic: bigint
  chosen: ProviderQuote
  feeLabel: 'provider_fee' | 'estimated_provider_fee'
  quotedAt: number
}

type QuoteResult = { ok: true; quote: XmrQuote } | { ok: false; res: Response; dailyLimit?: true }

/** One quote round: same XMR input to both providers on both chains, logged. */
export interface QuoteOptions {
  /** Only these providers may be quoted and chosen (default: all). */
  providers?: readonly XmrProvider[]
  /** The caller already took the quote-round egress budget for this request. */
  budgetTaken?: boolean
  /** Runs quote-health bookkeeping after the response (alerting only). */
  waitUntil?: WaitUntil
}

/**
 * Quote-health observation for one round (alerting only, rows 12 and 13):
 * per provider, failed = every call errored or was rate limited (a business
 * refusal such as below-minimum is an answer, not an outage); noroute =
 * the round answered NO_ROUTE.
 */
export function quoteObservation(quotes: readonly ProviderQuote[], outcome: string): QuoteObservation {
  const obs: QuoteObservation = { noroute: outcome !== 'ok' }
  for (const p of XMR_PROVIDERS) {
    const mine = quotes.filter((q) => q.provider === p)
    if (mine.length === 0) continue
    obs[p === 'wagyu' ? 'err:wagyu' : 'err:changenow'] = mine.every((q) => !q.available && isProviderOutageError(q.error))
  }
  return obs
}

export async function computeQuote(
  env: Env,
  creditsCents: bigint,
  merchant: string,
  linkId: string | null,
  opts: QuoteOptions = {},
): Promise<QuoteResult> {
  const limits = xmrLimits(env)
  const minUsd = centsToUsd(limits.minCreditsCents)
  if (creditsCents < limits.minCreditsCents) {
    // Same minimum for every merchant: it applies to the invoice amount. Only
    // OpenRouter's invoice is a purchase of credits.
    const message = xmrMerchantOf(merchant) === 'venice'
      ? `The minimum XMR Beta payment is $${minUsd}.`
      : `The minimum XMR Beta purchase is $${minUsd} of credits.`
    return { ok: false, res: fail(422, 'AMOUNT_TOO_SMALL', message, { minUsd }) }
  }
  const grossCents = grossCentsFor(creditsCents)
  if (grossCents > limits.maxGrossCents) {
    return { ok: false, res: fail(422, 'AMOUNT_TOO_LARGE', 'This amount is too large for XMR Beta.', { minUsd }) }
  }
  const pricing = resolveCheckoutPricing(centsToUsdcAtomic(creditsCents), merchant, env.CHECKOUT_WEB_FEE_BPS)
  // Rozo order amount; shown and logged. Eligibility uses the credits floor
  // (eligibilityFloorAtomic, founder 2026-12-13).
  const requiredAtomic = pricing.callerPaysAtomic
  const creditsAtomic = pricing.originalAtomic
  const quoteId = `xq_${randomHex(12)}`
  const quotedAt = Date.now()
  const noRoute = (outcome: string, extraLog: Partial<XmrQuoteLog> = {}) => ({
    ok: false as const,
    res: fail(503, 'NO_ROUTE', NO_ROUTE_MESSAGE),
    outcome,
    extraLog,
  })

  // Daily cap, cheap read (clock read after it): no room for this gross today
  // = no provider call. /order makes the authoritative atomic reservation.
  try {
    if (!(await dailyRoomFits(env, grossCents, limits.dailyCapCents))) return { ok: false, res: dailyLimitReached(), dailyLimit: true }
  } catch (e) {
    await alertIfBudgetCorrupt(env, e)
    return { ok: false, res: fail(503, 'SERVICE_UNAVAILABLE', 'Please try again shortly.') }
  }

  // Shared-egress budget (Wagyu 60 quotes/min per egress identity): refused
  // before any provider call, never queued.
  if (!opts.budgetTaken) {
    const budgetRes = await spendBudgets(env, [XMR_BUDGETS.quoteRounds])
    if (!budgetRes.ok) return { ok: false, res: budgetRes.res }
  }

  const priceE8 = await fetchKrakenXmrBidE8()
  if (priceE8 === null) {
    await writeQuoteLog(env, baseLog(quoteId, quotedAt, null, null, creditsCents, grossCents, requiredAtomic, linkId, [], null, 'reference_unavailable'))
    await background(recordQuoteHealth(env, { noroute: true }), opts.waitUntil)
    return noRoute('reference_unavailable')
  }
  const xmrAtomic = xmrAtomicFor(grossCents, priceE8)
  const providers = XMR_PROVIDERS.filter((p) => !opts.providers || opts.providers.includes(p))
  const combos = providers.flatMap((p) => XMR_CHAINS.map((c) => [p, c] as const))
  const quotes = await Promise.all(combos.map(([p, c]) => quoteProvider(env, p, xmrAtomic, c)))

  // Cross-check the reference against the providers' own valuation (Wagyu
  // states one). Without one, the best available estimate stands in (it is
  // net of fees, so a > 5% gap also means no route). Fail closed.
  const refValueCents = (xmrAtomic * priceE8) / 10n ** 18n
  const valuations = quotes.map((q) => q.providerValuationCents).filter((v): v is bigint => v !== null && v > 0n)
  const bestEst = quotes.reduce<bigint | null>((m, q) => (q.estUsdcAtomic !== null && (m === null || q.estUsdcAtomic > m) ? q.estUsdcAtomic : m), null)
  const crossCheck = valuations.length ? valuations : bestEst !== null ? [bestEst / 10_000n] : []
  let outcome = 'ok'
  if (crossCheck.length === 0) outcome = 'all_providers_unavailable'
  else if (crossCheck.some((v) => deviationExceeds(refValueCents, v))) outcome = 'reference_deviation'
  const choice = outcome === 'ok' ? chooseRoute(quotes, creditsAtomic, requiredAtomic) : { chosen: null, eligible: [] }
  if (outcome === 'ok' && !choice.chosen) outcome = 'no_eligible_quote'
  await writeQuoteLog(env, baseLog(quoteId, quotedAt, priceE8, xmrAtomic, creditsCents, grossCents, requiredAtomic, linkId, quotes, choice.chosen, outcome))
  await background(recordQuoteHealth(env, quoteObservation(quotes, outcome)), opts.waitUntil)
  if (outcome !== 'ok' || !choice.chosen) return noRoute(outcome)
  return {
    ok: true,
    quote: {
      quoteId,
      creditsCents,
      grossCents,
      xmrAtomic,
      priceE8,
      requiredAtomic,
      chosen: choice.chosen,
      feeLabel: feeLabelFor(choice.chosen),
      quotedAt,
    },
  }
}

function baseLog(
  quoteId: string,
  quotedAt: number,
  priceE8: bigint | null,
  xmrAtomic: bigint | null,
  creditsCents: bigint,
  grossCents: bigint,
  requiredAtomic: bigint,
  linkId: string | null,
  quotes: readonly ProviderQuote[],
  chosen: ProviderQuote | null,
  outcome: string,
): XmrQuoteLog {
  return {
    quoteId,
    quotedAt: new Date(quotedAt).toISOString(),
    referencePrice: priceE8 === null ? '' : formatPriceE8(priceE8, 8),
    xmrAmount: xmrAtomic === null ? '' : formatXmr(xmrAtomic),
    creditsCents: creditsCents.toString(),
    grossCents: grossCents.toString(),
    requiredAtomic: requiredAtomic.toString(),
    linkId,
    chosen: chosen && chosen.estUsdcAtomic !== null
      ? { provider: chosen.provider, chainId: chosen.chainId, estimatedAtomic: chosen.estUsdcAtomic.toString() }
      : null,
    outcome,
    providers: quotes.map((q) => ({
      provider: q.provider,
      chainId: q.chainId,
      available: q.available,
      estUsdc: q.estUsdcAtomic === null ? null : formatUsdcAtomic(q.estUsdcAtomic),
      belowMinimum: q.belowMinimum,
      minimum: q.minimum,
      validUntil: q.validUntil,
      providerValuationUsd: q.providerValuationCents === null ? null : centsToUsd(q.providerValuationCents),
      fee: { explicitRate: q.explicitFeeRate, fields: q.feeFields, allIn: q.explicitFeeRate === null },
      error: q.error,
    })),
  }
}

function quoteBody(q: XmrQuote): Record<string, unknown> {
  return {
    ok: true,
    quoteId: q.quoteId,
    credits: centsToUsd(q.creditsCents),
    grossUsd: centsToUsd(q.grossCents),
    providerFeeBps: XMR_PROVIDER_FEE_BPS,
    feeLabel: q.feeLabel,
    xmrAmount: formatXmr(q.xmrAtomic),
    referencePrice: formatPriceE8(q.priceE8, 2),
    provider: q.chosen.provider,
    chainId: q.chosen.chainId,
    tokenSymbol: 'USDC',
    estimatedUsdc: formatUsdcDown2(q.chosen.estUsdcAtomic as bigint),
    // callerPays is always whole cents (the service fee rounds up to a cent).
    requiredUsdc: centsToUsd((q.requiredAtomic + 9_999n) / 10_000n),
    providersSupported: [...XMR_PROVIDERS],
    quotedAt: new Date(q.quotedAt).toISOString(),
    validUntil: new Date(q.quotedAt + XMR_QUOTE_VALID_MS).toISOString(),
  }
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const p = await request.json()
    return p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export async function handleXmrBetaQuote(request: Request, env: Env, ctx?: { waitUntil: WaitUntil }): Promise<Response> {
  const waitUntil = ctx ? (p: Promise<unknown>) => ctx.waitUntil(p) : undefined
  if (request.method !== 'POST') return json(405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: 'Use POST.' })
  if (!xmrBetaEnabled(env)) return disabled()
  const limited = await gated(request, env, XMR_QUOTE_GATE)
  if (limited) return limited
  const body = await readBody(request)
  if (!body) return fail(400, 'INVALID_INPUT', 'Invalid JSON body.')
  let creditsCents: bigint | null
  let merchant = 'OpenRouter, Inc'
  let linkId: string | null = null
  // Link-first: `paymentLink` (or the older `url`). The link amount is
  // authoritative. `amountUsd` stays for the page that still sends it.
  const rawLink = pickLink(body)
  if (rawLink !== null) {
    // The link lookup is an upstream read, so this request spends its quote
    // round of the shared-egress budget BEFORE it (on top of the per-IP and
    // global quote gate above): /quote is never an unmetered link oracle.
    const spent = await spendBudgets(env, [XMR_BUDGETS.quoteRounds])
    if (!spent.ok) return spent.res
    const link = await resolveLink(env, rawLink)
    if (!link.ok) return link.res
    creditsCents = link.link.creditsCents
    merchant = link.link.merchant
    linkId = link.link.linkId
    // Read-only: report a swap already active or being created for this link
    // (no lease, no claim, no order). An unreadable record is not decisive
    // here; /order is the authoritative check.
    const busy = await quoteTimeLinkState(env, linkId)
    if (busy) return busy
    const q = await computeQuote(env, creditsCents, merchant, linkId, { budgetTaken: true, waitUntil })
    if (!q.ok) return q.res
    return json(200, {
      ...quoteBody(q.quote),
      creditsUsd: centsToUsd(q.quote.creditsCents),
      ...invoiceFields(merchant, q.quote.creditsCents),
    })
  }
  creditsCents = parseUsdAmountCents(body.amountUsd)
  if (creditsCents === null) return fail(400, 'INVALID_INPUT', 'Enter an amount in USD, for example "50.00", or paste the payment link.')
  const q = await computeQuote(env, creditsCents, merchant, linkId, { waitUntil })
  if (!q.ok) return q.res
  return json(200, quoteBody(q.quote))
}

/** `paymentLink` (link-first) or the older `url`; null when neither is given. */
function pickLink(body: Record<string, unknown>): unknown | null {
  for (const k of ['paymentLink', 'url'] as const) {
    const v = body[k]
    if (v !== undefined && v !== null && v !== '') return v
  }
  return null
}

/**
 * Quote-time, read-only view of the link's XMR state: an active swap answers
 * 409 XMR_SWAP_ACTIVE (no order detail), a claim in
 * progress or in quarantine, or a checkout request mutating the link right
 * now, answers 409 ORDER_IN_PROGRESS. null = nothing in the way (or the
 * record could not be read: advisory only).
 */
async function quoteTimeLinkState(env: Env, linkId: string): Promise<Response | null> {
  let rec
  try {
    rec = await readLinkRecord(env, linkId)
  } catch {
    return null
  }
  const now = Date.now()
  const a = latestAttempt(rec)
  // No orderId or any other order detail here: the quote must not become a
  // way to discover an order. Resuming stays on /order (which needs the full
  // order request and returns the active order as `reused: true`).
  if (a && a.state === 'active' && attemptLocks(a, now)) {
    return fail(409, 'XMR_SWAP_ACTIVE', 'An XMR payment is already in progress for this payment link. Continue it instead of paying again.')
  }
  if ((a && attemptLocks(a, now)) || Object.keys(liveLeases(rec, now)).length > 0) return inProgress()
  return null
}

// ── Order ────────────────────────────────────────────────────────────────────

function orderBody(a: XmrAttempt, reused: boolean): Record<string, unknown> {
  return {
    ok: true,
    reused,
    orderId: a.orderId,
    rozoPaymentId: a.rozoPaymentId ?? null,
    provider: a.provider,
    depositAddress: a.depositAddress ?? null,
    extraId: a.extraId ?? null,
    xmrAmount: formatXmr(BigInt(a.xmrAtomic)),
    estimatedUsdc: formatUsdcDown2(BigInt(a.estimatedAtomic)),
    chainId: a.chainId,
    tokenSymbol: 'USDC',
    credits: centsToUsd(BigInt(a.creditsCents)),
    grossUsd: centsToUsd(BigInt(a.grossCents)),
    feeLabel: a.feeLabel,
    providerFeeBps: a.providerFeeBps ?? XMR_LEGACY_PROVIDER_FEE_BPS,
    expiresAt: a.expiresAt ?? null,
    ...refundFields(a),
    ...invoiceFields(a.merchant, a.creditsCents),
  }
}

/**
 * On the pay and status payloads (founder 2026-12-09: show the provider swap
 * ID on every XMR order):
 *   - `refundAddressProvided` (older attempts without the field always had a
 *     refund address);
 *   - `providerSwapId`: the provider's PUBLIC order id (Wagyu orderId or
 *     ChangeNOW id), present once the provider order exists. Never the Wagyu
 *     session credential.
 */
/**
 * Who the user is paying and the invoice amount (the Coinbase link amount),
 * so the page can say "Pay OpenRouter via ROZO" (founder 2026-12-09).
 */
function invoiceFields(merchant: string, creditsCents: bigint | string): Record<string, unknown> {
  return {
    ...(merchant ? { merchantName: merchant } : {}),
    invoiceAmountUsd: centsToUsd(BigInt(creditsCents)),
  }
}

function refundFields(a: XmrAttempt): Record<string, unknown> {
  return {
    refundAddressProvided: a.refundAddressProvided !== false,
    ...(a.providerOrderId ? { providerSwapId: a.providerOrderId } : {}),
  }
}

function inProgress(): Response {
  return fail(409, 'ORDER_IN_PROGRESS', 'Your XMR order is being created. Wait a few seconds and try again.', { retryAfterSeconds: 5 })
}

function swapActive(a: XmrAttempt): Response {
  return fail(409, 'XMR_SWAP_ACTIVE', 'An XMR payment is already in progress for this payment link. Check its status instead of paying again.', {
    orderId: a.orderId,
  })
}

/** Decision for an existing record, before anything new is created. */
function existingDecision(a: XmrAttempt | null, now: number): Response | 'proceed' {
  if (!a) return 'proceed'
  // A claim still owned, or lapsed but inside its quarantine, or a failed
  // attempt whose Rozo-order write may still land: nobody else may start.
  if (typeof a.quarantineUntil === 'number' && now < a.quarantineUntil) return inProgress()
  if (a.state === 'creating' && now - a.claimedAt < XMR_CREATING_STALE_MS + LAPSE_QUARANTINE_MS) return inProgress()
  if (a.state === 'active') {
    const live = a.expiresAt ? Date.parse(a.expiresAt) > now : false
    if (live) return json(200, orderBody(a, true))
    if (typeof a.lockUntil === 'number' && now < a.lockUntil) return swapActive(a)
  }
  return 'proceed'
}

interface RozoOrder {
  rozoPaymentId: string
  receiveAddress: string
  expiresAt: string
}

/**
 * Create or reuse the ordinary Rozo order for this link through the existing
 * create-invoice path (same pricing, caps, funder tiers, reuse and rotation
 * rules), pinned to native USDC on the chosen chain, then re-read it from
 * intents: the re-read row is the authority for the receive address.
 */
async function ensureRozoOrder(
  request: Request,
  env: Env,
  link: ResolvedLink,
  chainId: XmrChainId,
  orderId: string,
): Promise<{ ok: true; order: RozoOrder } | { ok: false; status: number; code: string; message: string }> {
  const secret = env.PAYINVOICE_ADMIN_SECRET
  if (!secret) return { ok: false, status: 500, code: 'SERVER_MISCONFIGURED', message: 'XMR Beta is not configured.' }
  const pricing = resolveCheckoutPricing(centsToUsdcAtomic(link.creditsCents), link.merchant, env.CHECKOUT_WEB_FEE_BPS)
  // A server-signed v3 receipt with the same default pricing create-invoice
  // would compute itself (no channel, no client label).
  const receipt = await createQuoteReceipt(link.linkId, link.amount, link.merchant, secret, undefined, {
    original: formatUsdcAtomic(pricing.originalAtomic),
    serviceFee: formatUsdcAtomic(pricing.serviceFeeAtomic),
    callerPays: formatUsdcAtomic(pricing.callerPaysAtomic),
    feeBps: pricing.feeBps,
    pricingVersion: pricing.pricingVersion,
    client: null,
    channel: null,
  })
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  const ip = clientIp(request)
  if (ip !== 'unknown') headers['CF-Connecting-IP'] = ip
  const ua = request.headers.get('user-agent')
  if (ua) headers['user-agent'] = ua
  const inner = new Request('https://xmr-beta.internal/v1/services/rozo-agent-api/create-invoice', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      // A test invoice has no link: create-invoice reads it from payment_id.
      ...(link.test ? { payment_id: link.linkId } : { url: link.url }),
      source: { chainId: String(chainId), tokenSymbol: 'USDC' },
      quoteReceipt: receipt,
      client: XMR_CLIENT_LABEL,
    }),
  })
  let res: Response
  try {
    // Every Rozo-order write inside is fenced on this attempt's claim
    // (re-verified in the DO, deadline-bound; xmr-beta-store.ts).
    res = await handleCreateInvoice(inner, env, undefined, {
      xmrBetaInternal: true,
      fence: { kind: 'claim', linkId: link.linkId, orderId },
    })
  } catch {
    return { ok: false, status: 502, code: 'ROZO_ORDER_FAILED', message: 'Could not prepare the checkout order. Try again shortly.' }
  }
  const body = (await res.json().catch(() => null)) as any
  if (!res.ok || !body || body.ok !== true) {
    const code = body?.code ?? body?.error?.code ?? ''
    if (res.status === 409 && (code === 'ORDER_ALREADY_ACTIVE' || code === 'PAYMENT_ALREADY_PAID')) {
      return { ok: false, status: 409, code, message: 'This payment link already has a payment in progress or is paid. Do not pay again.' }
    }
    if (code === 'ORDER_IN_PROGRESS' || code === 'ORDER_UPDATE_TIMEOUT') {
      return { ok: false, status: res.status, code, message: 'This payment link is being updated. Wait a minute and try again.' }
    }
    if (res.status === 429 || res.status === 503) {
      return { ok: false, status: res.status, code: 'RATE_LIMITED', message: 'Too many requests. Please try again later.' }
    }
    if (code === 'FUNDER_TIER_REFUSED' || code === 'UNSUPPORTED_SOURCE') {
      return { ok: false, status: 422, code: 'AMOUNT_TOO_LARGE', message: 'This amount is too large for XMR Beta.' }
    }
    console.warn('[xmr-beta] create-invoice refused', res.status, String(code).slice(0, 48) || 'unknown')
    return { ok: false, status: 502, code: 'ROZO_ORDER_FAILED', message: 'Could not prepare the checkout order. Try again shortly.' }
  }
  const src = body.source ?? {}
  if (String(src.chainId) !== String(chainId) || String(src.tokenSymbol).toUpperCase() !== 'USDC' || body.sourceMismatch === true) {
    // The existing order could not be moved to USDC on this chain (for
    // example a native-coin order with a payin already seen). Nothing shown.
    return { ok: false, status: 409, code: 'ORDER_ALREADY_ACTIVE', message: 'This payment link already has an order on another coin. Use a new payment link.' }
  }
  const rozoPaymentId = typeof body.rozoPaymentId === 'string' ? body.rozoPaymentId : ''
  if (!rozoPaymentId) return { ok: false, status: 502, code: 'ROZO_ORDER_FAILED', message: 'Could not prepare the checkout order. Try again shortly.' }
  const row = await fetchRozoPaymentById(env, rozoPaymentId)
  const status = readPaymentStatus(row)
  const rs = row?.source ?? {}
  const receive = typeof rs.receiverAddress === 'string' ? rs.receiverAddress.trim() : ''
  const createdReceive = typeof body.raw?.source?.receiverAddress === 'string' ? body.raw.source.receiverAddress.trim() : ''
  const expiresAt = typeof row?.expiresAt === 'string' ? row.expiresAt : typeof body.expiresAt === 'string' ? body.expiresAt : ''
  const orderOk =
    row &&
    status === 'payment_unpaid' &&
    typeof row.orderId === 'string' && baseLinkIdOf(row.orderId) === link.linkId &&
    // create-invoice books every Coinbase-link order under OPENROUTER_APP_ID,
    // whatever the merchant (Venice links included), so this holds for both.
    row.appId === OPENROUTER_APP_ID &&
    String(rs.chainId) === String(chainId) &&
    String(rs.tokenSymbol ?? '').toUpperCase() === 'USDC' &&
    /^0x[0-9a-fA-F]{40}$/.test(receive) &&
    (!createdReceive || createdReceive.toLowerCase() === receive.toLowerCase()) &&
    Number.isFinite(Date.parse(expiresAt))
  if (!orderOk) {
    console.warn('[xmr-beta] rozo order re-read did not match')
    return { ok: false, status: 502, code: 'ROZO_ORDER_FAILED', message: 'Could not prepare the checkout order. Try again shortly.' }
  }
  if (Date.parse(expiresAt) - Date.now() < XMR_MIN_ROZO_LIFE_MS) {
    return { ok: false, status: 409, code: 'ORDER_EXPIRING_SOON', message: 'The checkout order for this link is about to expire. Try again in a few minutes.' }
  }
  return { ok: true, order: { rozoPaymentId, receiveAddress: receive, expiresAt } }
}

export async function handleXmrBetaOrder(request: Request, env: Env, ctx?: { waitUntil: WaitUntil }): Promise<Response> {
  const waitUntil = ctx ? (p: Promise<unknown>) => ctx.waitUntil(p) : undefined
  if (request.method !== 'POST') return json(405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: 'Use POST.' })
  if (!xmrBetaEnabled(env)) return disabled()
  const limited = await gated(request, env, XMR_ORDER_GATE)
  if (limited) return limited
  if (await checkoutIntakePaused(env)) return checkoutIntakePausedResponse()
  const body = await readBody(request)
  if (!body) return fail(400, 'INVALID_INPUT', 'Invalid JSON body.')
  // Refund address is optional. Given: validated as before. Omitted (absent,
  // null or blank): only providers that verifiably accept a create without one
  // are quoted and used (PROVIDERS_ALLOWING_NO_REFUND_ADDRESS); a Rozo address
  // is never substituted.
  const rawRefund = body.refundAddress
  const refundOmitted = rawRefund === undefined || rawRefund === null || (typeof rawRefund === 'string' && rawRefund.trim() === '')
  const refundAddress = refundOmitted ? null : typeof rawRefund === 'string' ? rawRefund.trim() : ''
  if (refundAddress !== null && !isMoneroMainnetAddress(refundAddress)) {
    return fail(400, 'INVALID_REFUND_ADDRESS', 'Enter a valid Monero mainnet address for refunds, or leave it empty.')
  }
  const acceptedProvider = body.acceptedProvider
  const acceptedXmr = parseXmrAtomic(body.acceptedXmrAmount)
  const quoteId = typeof body.quoteId === 'string' ? body.quoteId : ''

  const linkR = await resolveLink(env, pickLink(body))
  if (!linkR.ok) return linkR.res
  const link = linkR.link

  // 1. An active swap for this link: answer it (double clicks and replays),
  //    before any re-quote, so a moved price never blocks a replay.
  let rec
  try {
    rec = await readLinkRecord(env, link.linkId)
  } catch {
    return fail(503, 'SERVICE_UNAVAILABLE', 'Please try again shortly.')
  }
  const now0 = Date.now()
  const early = existingDecision(latestAttempt(rec), now0)
  if (early !== 'proceed') return early
  if (attemptsInWindow(rec, now0) >= XMR_MAX_ATTEMPTS) {
    return fail(429, 'TOO_MANY_ATTEMPTS', `Too many attempts for this payment link. Try again later or contact ${CONTACT}.`)
  }

  // 2. Fresh server-side quote; the client must re-confirm any material change.
  // No refund address: only providers proven to accept that are quoted, so
  // an accepted quote from another provider comes back as QUOTE_CHANGED.
  const fresh = await computeQuote(env, link.creditsCents, link.merchant, link.linkId, {
    ...(refundAddress === null ? { providers: PROVIDERS_ALLOWING_NO_REFUND_ADDRESS } : {}),
    waitUntil,
  })
  if (!fresh.ok) {
    // An ORDER refused for the daily cap alerts once per UTC day.
    if (fresh.dailyLimit && (await noteDailyRefusal(env).catch(() => false))) {
      await alertOps(env, `an XMR Beta order was refused: today's daily cap (UTC) is reached.`, { linkId: link.linkId })
    }
    return fresh.res
  }
  const q = fresh.quote
  const accepted = quoteId ? await readQuoteLog(env, quoteId) : null
  const changed =
    acceptedProvider !== q.chosen.provider ||
    acceptedXmr === null ||
    exceedsRequoteTolerance(q.xmrAtomic, acceptedXmr) ||
    !accepted ||
    accepted.creditsCents !== q.creditsCents.toString() ||
    !accepted.chosen ||
    accepted.chosen.provider !== q.chosen.provider ||
    accepted.chosen.chainId !== q.chosen.chainId
  if (changed) {
    return json(409, { ...quoteBody(q), ok: false, code: 'QUOTE_CHANGED', message: 'The quote changed. Review the new amount and confirm again.', quote: quoteBody(q) })
  }

  // 3. Claim the link (atomic): at most one attempt in flight per link.
  const orderId = `xmr_${randomHex(12)}`
  const attemptBase: Omit<XmrAttempt, 'claimedAt'> = {
    orderId,
    state: 'creating',
    providerCalled: false,
    refundAddressProvided: refundAddress !== null,
    provider: q.chosen.provider,
    chainId: q.chosen.chainId,
    xmrAtomic: q.xmrAtomic.toString(),
    requiredAtomic: q.requiredAtomic.toString(),
    estimatedAtomic: (q.chosen.estUsdcAtomic as bigint).toString(),
    creditsCents: q.creditsCents.toString(),
    grossCents: q.grossCents.toString(),
    providerFeeBps: XMR_PROVIDER_FEE_BPS,
    feeLabel: q.feeLabel,
    quoteId: q.quoteId,
    merchant: link.merchant,
  }
  let claim: Response | 'claimed'
  try {
    claim = await updateLinkRecord<Response | 'claimed'>(env, link.linkId, (r) => {
      // Clock read inside the CAS step, after the read it decides on; the
      // claim's own lifetime starts here too.
      const now = Date.now()
      const attempt: XmrAttempt = { ...attemptBase, claimedAt: now }
      const decision = existingDecision(latestAttempt(r), now)
      if (decision !== 'proceed') return { next: null, result: decision }
      if (attemptsInWindow(r, now) >= XMR_MAX_ATTEMPTS) {
        return { next: null, result: fail(429, 'TOO_MANY_ATTEMPTS', `Too many attempts for this payment link. Try again later or contact ${CONTACT}.`) }
      }
      // Another checkout request (create-invoice, TRON / TON) is mutating
      // this link's order right now: same atomic domain, so never both.
      if (Object.keys(liveLeases(r, now)).length > 0) {
        return { next: null, result: fail(409, 'ORDER_IN_PROGRESS', 'This payment link is being updated by another checkout. Wait a few seconds and try again.', { retryAfterSeconds: 5 }) }
      }
      // A stale `creating` attempt died mid-flight: its outcome is unknown
      // (no address was shown, so nothing can have been paid into it).
      const attempts = r.attempts.map((a) => (a.state === 'creating' ? { ...a, state: 'create_unknown' as const, failure: 'stale' } : a))
      return { next: { ...r, attempts: [...attempts, attempt] }, result: 'claimed' as const }
    })
  } catch {
    return fail(503, 'SERVICE_UNAVAILABLE', 'Please try again shortly.')
  }
  if (claim !== 'claimed') return claim

  // UTC day of this attempt's daily-cap reservation, once taken.
  let reservedDay: string | null = null
  // An attempt that ends without ever showing a deposit address gives its
  // daily reservation back. `create_unknown` keeps it (the provider may hold
  // a live order). A store error keeps it too (conservative).
  const releaseDaily = async () => {
    if (!reservedDay) return
    const day = reservedDay
    reservedDay = null
    await releaseDailyReservation(env, day, orderId).catch(() => {
      console.warn('[xmr-beta] daily reservation not released (kept, conservative)', orderId)
    })
  }
  const failAttempt = async (state: XmrAttempt['state'], failure: string) => {
    await patchAttempt(env, link.linkId, orderId, () => ({ state, failure })).catch(() => {
      console.warn('[xmr-beta] could not record attempt outcome', orderId, state)
    })
    if (state === 'failed' || state === 'mismatch') await releaseDaily()
  }

  try {
    await writeOrderIndex(env, orderId, link.linkId)
  } catch {
    await failAttempt('failed', 'order_index')
    return fail(503, 'SERVICE_UNAVAILABLE', 'Please try again shortly.')
  }

  // Shared-egress create budgets (Wagyu: 6 creates/min, 5 open orders per
  // 30 min) and the daily XMR cap (exact gross cents, per UTC day), taken in
  // ONE atomic all-or-nothing step before the Rozo order and the provider are
  // touched, so two concurrent orders can never both squeeze under the cap.
  {
    const taken = await spendBudgets(
      env,
      q.chosen.provider === 'wagyu' ? [XMR_BUDGETS.creates, XMR_BUDGETS.wagyuOpen] : [XMR_BUDGETS.creates],
      { id: orderId, cents: q.grossCents, capCents: xmrLimits(env).dailyCapCents },
      { orderId, provider: q.chosen.provider, linkId: link.linkId },
    )
    if (!taken.ok) {
      await failAttempt('failed', 'provider_budget_or_daily_cap')
      return taken.res
    }
    reservedDay = taken.day
  }

  // 4. The Rozo order (created or reused), pinned to USDC on the chosen chain.
  const rozo = await ensureRozoOrder(request, env, link, q.chosen.chainId, orderId)
  if (!rozo.ok) {
    // A Rozo-order write may have been sent and may still land (aborted or
    // unknown outcome), so the link stays blocked for the quarantine instead
    // of being released at once.
    // Quarantine starts when it is written (clock read inside the CAS step).
    await patchAttempt(env, link.linkId, orderId, () => ({ state: 'failed', failure: `rozo_${rozo.code}`, quarantineUntil: Date.now() + LAPSE_QUARANTINE_MS })).catch(() => {
      console.warn('[xmr-beta] could not record attempt outcome', orderId, 'failed')
    })
    // No provider order, no address: the daily reservation goes back.
    await releaseDaily()
    return fail(rozo.status, rozo.code, rozo.message)
  }

  // 5. Persist the attempt with its destination BEFORE calling the provider.
  const persisted = await patchAttempt(env, link.linkId, orderId, (a) =>
    a.state === 'creating'
      ? { providerCalled: true, rozoPaymentId: rozo.order.rozoPaymentId, receiveAddress: rozo.order.receiveAddress, rozoExpiresAt: rozo.order.expiresAt }
      : null,
  ).catch(() => null)
  if (!persisted || persisted.state !== 'creating' || persisted.receiveAddress !== rozo.order.receiveAddress) {
    await failAttempt('failed', 'persist_before_create')
    return fail(503, 'SERVICE_UNAVAILABLE', 'Please try again shortly.')
  }

  // 6. ONE provider create. Never retried. Fenced like every other write made
  // while holding the claim: ownership re-verified right before it, and it is
  // aborted after the write deadline (an abort is an unknown outcome).
  const createSignal = await fenceBeforeWrite(env, { kind: 'claim', linkId: link.linkId, orderId })
  if (!createSignal) {
    await failAttempt('failed', 'claim_lost_before_provider_create')
    return fail(409, 'ORDER_IN_PROGRESS', 'This payment link is being updated. Wait a minute and try again.', { retryAfterSeconds: 30 })
  }
  const outcome = await createSwap(env, {
    provider: q.chosen.provider,
    chainId: q.chosen.chainId,
    xmrAtomic: q.xmrAtomic,
    toAddress: rozo.order.receiveAddress,
    refundAddress,
  }, createSignal)
  const ids = (providerOrderId: string | null): XmrAlertIds => ({
    orderId,
    provider: q.chosen.provider,
    providerOrderId,
    rozoPaymentId: rozo.order.rozoPaymentId,
    linkId: link.linkId,
  })
  if (outcome.kind === 'unknown') {
    await failAttempt('create_unknown', outcome.detail)
    await alertOps(env, `provider create outcome unknown (${q.chosen.provider}, order ${orderId}, ${outcome.detail}). No deposit address was shown.`, ids(null))
    return fail(502, 'PROVIDER_CREATE_UNKNOWN', `The swap provider did not answer in time. Nothing was shown to pay, so do not send XMR. Try again, or contact ${CONTACT}.`)
  }
  if (outcome.kind === 'rejected') {
    await failAttempt('failed', `provider_rejected_${outcome.status}_${outcome.code}`)
    return fail(502, 'PROVIDER_CREATE_FAILED', 'The swap provider could not create this order. Try again shortly.')
  }
  if (outcome.kind === 'mismatch') {
    await failAttempt('mismatch', outcome.detail)
    await alertOps(env, `provider order did not match the request (${q.chosen.provider}, order ${orderId}, provider order ${outcome.providerOrderId ?? 'unknown'}, ${outcome.detail}). Address NOT shown.`, ids(outcome.providerOrderId))
    return fail(502, 'PROVIDER_RESPONSE_MISMATCH', `The swap provider returned an order we could not verify. Do not send XMR. Contact ${CONTACT}.`)
  }

  // 7. Verified against the request. Re-read the Rozo order once more
  // (defense in depth: the per-link claim already excludes every checkout
  // path that mutates it, but anything outside this router, such as an
  // operator, could still change it). Any change and the address is never
  // shown.
  {
    const row = await fetchRozoPaymentById(env, rozo.order.rozoPaymentId)
    const rs = row?.source ?? {}
    const still =
      readPaymentStatus(row) === 'payment_unpaid' &&
      String(rs.chainId) === String(q.chosen.chainId) &&
      String(rs.tokenSymbol ?? '').toUpperCase() === 'USDC' &&
      typeof rs.receiverAddress === 'string' &&
      rs.receiverAddress.trim().toLowerCase() === rozo.order.receiveAddress.toLowerCase()
    if (!still) {
      await failAttempt('mismatch', 'rozo_order_changed_after_create')
      await alertOps(env, `Rozo order changed while the swap was created (${q.chosen.provider}, order ${orderId}, provider order ${outcome.swap.providerOrderId}). Address NOT shown.`, ids(outcome.swap.providerOrderId))
      return fail(502, 'PROVIDER_RESPONSE_MISMATCH', `The order could not be verified. Do not send XMR. Try again, or contact ${CONTACT}.`)
    }
  }

  // 8. Persist the mapping. Reaching `active` with this rozoPaymentId is what
  // makes the receipt guard (webhook.ts) treat that order as XMR, so the
  // address is shown only after this write is confirmed.
  const rozoExp = Date.parse(rozo.order.expiresAt)
  const providerExp = outcome.swap.expiresAt ? Date.parse(outcome.swap.expiresAt) : Infinity
  const expiresAt = new Date(Math.min(providerExp, rozoExp - ROZO_EXPIRY_MARGIN_MS)).toISOString()
  // Activate only while this attempt still OWNS its claim (latest attempt,
  // still `creating`, claim not lapsed, no checkout lease taken since): a
  // claim that lapsed during a slow provider call may already have let a
  // checkout request in, so its address is never shown.
  // The clock is read inside the CAS step (after the read it decides on); the
  // CAS commit itself is versioned, so anything written in between (a lease,
  // another attempt) makes the step run again with a fresh clock.
  const active = await updateLinkRecord<XmrAttempt | null>(env, link.linkId, (rec) => {
    const activateAt = Date.now()
    const i = rec.attempts.findIndex((x) => x.orderId === orderId)
    const cur = i >= 0 ? rec.attempts[i] : null
    const owned =
      cur !== null &&
      i === rec.attempts.length - 1 &&
      cur.state === 'creating' &&
      activateAt - cur.claimedAt < XMR_CREATING_STALE_MS &&
      Object.keys(liveLeases(rec, activateAt)).length === 0
    if (!owned || !cur) return { next: null, result: null }
    const next: XmrAttempt = {
      ...cur,
      state: 'active',
      providerOrderId: outcome.swap.providerOrderId,
      credential: outcome.swap.credential,
      depositAddress: outcome.swap.depositAddress,
      extraId: outcome.swap.extraId,
      expiresAt,
      lockUntil: rozoExp + XMR_LOCK_GRACE_MS,
    }
    const attempts = [...rec.attempts]
    attempts[i] = next
    return { next: { ...rec, attempts }, result: next }
  }).catch(() => null)
  if (!active || active.state !== 'active' || active.depositAddress !== outcome.swap.depositAddress) {
    await alertOps(env, `provider order created but not recorded (${q.chosen.provider}, order ${orderId}). Address NOT shown.`, ids(outcome.swap.providerOrderId))
    return fail(502, 'PROVIDER_CREATE_UNKNOWN', `The order could not be saved. Do not send XMR. Try again, or contact ${CONTACT}.`)
  }
  // Open-order watch (alerting only, xmr-beta-watch.ts). A failed write never
  // affects the order; it is alerted so the order is watched by hand.
  await background(
    // reservedDay lets the watch release the daily-cap reservation if the
    // order is abandoned (and only against the day it was booked on).
    addXmrOpenOrder(env, active, link.linkId, Date.now(), reservedDay, outcome.swap.expiresAt).catch(() =>
      alertOps(env, 'order NOT added to the open-order watch (store error): failed or stuck swaps for it will not alert. Watch it by hand.', ids(active.providerOrderId ?? null)),
    ),
    waitUntil,
  )
  return json(200, orderBody(active, false))
}

// ── Status ───────────────────────────────────────────────────────────────────

export type XmrPublicState =
  | 'awaiting_deposit'
  | 'deposit_detected'
  | 'swapping'
  | 'usdc_sent'
  | 'credits_delivered'
  // Internal rozotest_ invoice only (never a real order): the Rozo payout to
  // the settlement wallet completed and the router closed it as test_settled.
  // Successful and final, but no merchant credits were bought.
  | 'test_settled'
  | 'underpaid'
  | 'review'
  | 'refunding'
  | 'refunded'
  | 'expired'
  | 'failed'

const ROZO_PAYIN_SEEN = new Set([
  'payment_payin_completed',
  'payment_payout_started',
  'payment_bridging',
  'payment_payout_review',
  'payment_payout_completed',
  'payment_completed',
])
const ROZO_PAYOUT_DONE = new Set(['payment_payout_completed', 'payment_completed'])
const FULFILLMENT_NEEDS_HUMAN = new Set([
  'manual_review',
  'failed_insufficient_balance',
  'failed_pay_invoice',
  'claimed_by_other_channel',
  'order_binding_failed',
])

/**
 * Public state from the provider view, the Rozo order and the router's
 * fulfillment record (pure, exported for tests). `credits_delivered` only
 * when the invoice was paid AND the Rozo order reports its payout done.
 */
export function composeXmrState(input: {
  view: Pick<ProviderOrderView, 'state'> | null
  lastState: string | null
  rozoStatus: string | null
  fulfillmentStatus: string | null
  failureReason: string | null
  amountReceivedAtomic: bigint | null
  creditsAtomic: bigint
  expiresAt: number | null
  now: number
}): XmrPublicState {
  const { view, rozoStatus, fulfillmentStatus } = input
  if (fulfillmentStatus === 'paid' && rozoStatus && ROZO_PAYOUT_DONE.has(rozoStatus)) return 'credits_delivered'
  // Only a rozotest_ order can carry this router status (webhook.ts).
  if (fulfillmentStatus === 'test_settled' && rozoStatus && ROZO_PAYOUT_DONE.has(rozoStatus)) return 'test_settled'
  if (fulfillmentStatus && FULFILLMENT_NEEDS_HUMAN.has(fulfillmentStatus)) {
    if (input.amountReceivedAtomic !== null && input.amountReceivedAtomic < input.creditsAtomic) return 'underpaid'
    return 'review'
  }
  if (rozoStatus && ROZO_PAYIN_SEEN.has(rozoStatus)) return 'usdc_sent'
  const s = (view?.state ?? input.lastState ?? 'awaiting_deposit') as XmrPublicState
  // The Rozo order expired while the swap is still under way: the USDC will
  // arrive late and goes to manual reconciliation (no new automation).
  if (rozoStatus === 'payment_expired' && (s === 'deposit_detected' || s === 'swapping' || s === 'usdc_sent')) return 'review'
  if (s === 'awaiting_deposit' && input.expiresAt !== null && input.now > input.expiresAt) return 'expired'
  return s
}

/**
 * Early lock release, only on a trusted "nothing more will be paid out" state
 * (pure, exported for tests):
 *   - the provider, read NOW, reports `refunded` (final at both providers), or
 *   - the invoice was paid (or, for an internal test invoice, closed as
 *     test_settled) and the Rozo order reports its payout completed.
 * Never on the locally displayed deadline, never on an unreadable provider
 * (view null), and never on provider `expired` / `failed`: those are not
 * final at Wagyu (support can still recover a late deposit). Otherwise the
 * lock ends on its own at lockUntil = Rozo order expiry + XMR_LOCK_GRACE_MS
 * (65 min), i.e. at least 70 min after the provider's own deposit window,
 * when the Rozo order can no longer be paid or rotated anyway.
 */
export function shouldReleaseLock(view: Pick<ProviderOrderView, 'state' | 'final'> | null, state: XmrPublicState): boolean {
  if (state === 'credits_delivered' || state === 'test_settled') return true
  return view !== null && view.final === true && view.state === 'refunded'
}

const statusCache = new Map<string, { at: number; body: Record<string, unknown> }>()

/** Test hook. */
export function resetXmrStatusCache(): void {
  statusCache.clear()
}

function readAmountAtomic(v: unknown): bigint | null {
  if (typeof v !== 'string' && typeof v !== 'number') return null
  const s = String(v).trim()
  const m = /^(\d{1,12})(?:\.(\d{1,18}))?$/.exec(s)
  if (!m) return null
  return BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? '').slice(0, 6).padEnd(6, '0'))
}

export async function handleXmrBetaStatus(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') return json(405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: 'Use GET.' })
  // Mode "off": no XMR work at all (no gate, store, provider or intents read).
  // Status keeps answering in "draining", the rollback state.
  if (xmrBetaMode(env) === 'off') return disabled()
  const orderId = new URL(request.url).searchParams.get('orderId') ?? ''
  if (!/^xmr_[0-9a-f]{24}$/.test(orderId)) return fail(400, 'INVALID_INPUT', 'Missing or invalid orderId.')
  const cached = statusCache.get(orderId)
  if (cached && Date.now() - cached.at < STATUS_CACHE_MS) return json(200, cached.body)
  const limited = await gated(request, env, XMR_STATUS_GATE)
  if (limited) return limited

  let linkId: string | null
  let a: XmrAttempt | undefined
  try {
    linkId = await readOrderIndex(env, orderId)
    if (!linkId) return fail(404, 'ORDER_NOT_FOUND', 'No such XMR order.')
    const rec = await readLinkRecord(env, linkId)
    a = rec.attempts.find((x) => x.orderId === orderId)
  } catch {
    return fail(503, 'SERVICE_UNAVAILABLE', 'Please try again shortly.')
  }
  if (!a) return fail(404, 'ORDER_NOT_FOUND', 'No such XMR order.')
  const base = {
    ok: true,
    orderId,
    provider: a.provider,
    xmrAmount: formatXmr(BigInt(a.xmrAtomic)),
    depositAddress: a.depositAddress ?? null,
    extraId: a.extraId ?? null,
    expiresAt: a.expiresAt ?? null,
    estimatedUsdc: formatUsdcDown2(BigInt(a.estimatedAtomic)),
    ...refundFields(a),
    ...invoiceFields(a.merchant, a.creditsCents),
  }
  if (a.state === 'creating' || a.state === 'create_unknown' || a.state === 'failed' || a.state === 'mismatch') {
    const creating = a.state === 'creating'
    return json(200, {
      ...base,
      state: creating ? 'review' : 'failed',
      providerState: null,
      rozo: { status: null },
      message: creating
        ? 'The order is still being created.'
        : `This XMR order was not created. Do not send XMR to any address for it. Contact ${CONTACT} if you need help.`,
    })
  }

  const [view, row, fulfillment] = await Promise.all([
    a.providerOrderId ? readSwap(env, a.provider, a.providerOrderId, a.credential ?? null, a.chainId) : Promise.resolve(null),
    a.rozoPaymentId ? fetchRozoPaymentById(env, a.rozoPaymentId) : Promise.resolve(null),
    loadRecord(env, linkId).catch(() => null),
  ])
  const rozoStatus = readPaymentStatus(row)
  const amountReceivedRaw = row?.source?.amountReceived ?? null
  const amountReceived = readAmountAtomic(amountReceivedRaw)
  const now = Date.now()
  const state = composeXmrState({
    view,
    lastState: a.lastView?.state ?? null,
    rozoStatus,
    fulfillmentStatus: fulfillment?.status ?? null,
    failureReason: fulfillment?.failureReason ?? null,
    amountReceivedAtomic: amountReceived,
    creditsAtomic: centsToUsdcAtomic(BigInt(a.creditsCents)),
    expiresAt: a.expiresAt ? Date.parse(a.expiresAt) : null,
    now,
  })

  // Release the lock early only on a trusted final state; see shouldReleaseLock.
  const release = a.state === 'active' && shouldReleaseLock(view, state)
  if (view || release) {
    await patchAttempt(env, linkId, orderId, (cur) => ({
      ...(view ? { lastView: { state: view.state, providerState: view.providerState, at: now } } : {}),
      ...(release && cur.state === 'active' ? { state: 'released' as const } : {}),
    })).catch(() => undefined)
  }

  const message =
    state === 'deposit_detected' || state === 'swapping'
      ? 'Your XMR has been received. Do not pay again.'
      : state === 'review' || state === 'underpaid'
        ? `We are checking this payment. Contact ${CONTACT} if you need help.`
        : state === 'expired'
          ? 'This XMR order expired. Do not send XMR to its address.'
          : state === 'test_settled'
            ? 'Internal test invoice settled. No merchant invoice was paid.'
            : undefined
  const body: Record<string, unknown> = {
    ...base,
    state,
    providerState: view?.providerState ?? a.lastView?.providerState ?? null,
    ...(view?.xmrReceived ? { xmrReceived: view.xmrReceived } : {}),
    ...(view?.confirmations != null ? { confirmations: view.confirmations } : {}),
    ...(view?.requiredConfirmations != null ? { requiredConfirmations: view.requiredConfirmations } : {}),
    ...(view?.usdcSent ? { usdcSent: view.usdcSent } : {}),
    ...(view?.payoutTxHash ? { payoutTxHash: view.payoutTxHash } : {}),
    rozo: {
      status: rozoStatus,
      ...(amountReceivedRaw != null ? { amountReceived: String(amountReceivedRaw) } : {}),
    },
    ...(view?.refund ? { refund: view.refund } : {}),
    ...(message ? { message } : {}),
  }
  statusCache.set(orderId, { at: Date.now(), body })
  return json(200, body)
}

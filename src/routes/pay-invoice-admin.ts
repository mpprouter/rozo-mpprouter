import type { Env } from '../index'
import { orderCarriesReferralMarker } from '../referral/subsidy-gate'
import { watchSignedCollector } from './coinbase-collector-watch'
import {
  ALL_NATIVE_SOURCES,
  STABLE_SOURCES,
  TEST_MERCHANT_NAME,
  isTestPaymentId,
  parseNativeSources,
  nativeMinUsd,
  nativeMaxUsdBySource,
  parseBtcOnchainLimits,
  parseZecRail,
  sourceMeta,
  zecShieldedRequested,
  supportedSources,
  verifyTestPaymentId,
  withBetaSources,
  withoutOpenRouterOnlySources,
} from './native-sources'
import { createQuoteReceipt, quoteIdentity } from './quote-receipt'
import { isOpenRouterQuote, recordOpenClawAcceptedQuote } from './openclaw-attribution'
import { resolveStripeInvoice, StripeResolveError } from './invoice-provider'
import { invoiceResolveRateLimit } from './invoice-details'
import {
  buildCheckoutTitle,
  formatUsdcAtomic,
  parseUsdcAtomic,
  resolveCheckoutPricing,
  resolveTrustedCheckoutChannel,
} from './checkout-web-pricing'
import { checkoutDeliveryPaused, checkoutPausedResponse } from './checkout-control'
import { timingSafeEqualStr } from '../utils/timing-safe'
import { claimInvoiceKey, releaseInvoiceClaim } from './invoice-claim'
import { acquireCoinbaseExecGate, releaseCoinbaseExecGate } from './coinbase-exec-gate'
import { casRead, casUpdate } from './stripe-atomic'
import { fetchRozoPaymentById, isFunderTierMismatch, loadRecord } from './webhook'
import { funderRefusalMessage, funderRefusalStatus, funderTiersEnabled, resolveNoOrderFunder } from '../funder-address'
import {
  fetchCoinbasePayment as fetchCoinbaseInvoicePayload,
  normalizeCoinbasePayment,
} from './invoice-provider'
import { listLinkOrderRows, listOrderRows, readPaymentStatus } from './existing-order'
import { celoSettlementGate, hasChain, isCeloChain, orderSourceChain } from './celo-finality'
import { lookupStripeSession } from './stripe-session-index'
import {
  checkStripeDailyHeadroom,
  loadStripeRecordForStatus,
  STRIPE_DAILY_LIMIT_MESSAGE,
  STRIPE_ORDER_LIMIT,
  STRIPE_DAILY_LIMIT_REACHED,
} from './stripe-fulfillment'

// Rozo statuses that end an order with no money kept; a Celo order in one of
// these with no payin tx does not block a manual pay of a sibling order.
const CELO_EXEMPT_ENDED_STATUSES: ReadonlySet<string> = new Set(['payment_expired', 'payment_refunded', 'payment_bounced', 'payment_failed'])

function uniqueIds(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.filter((v): v is string => typeof v === 'string' && v.length > 0))]
}

/**
 * Celo settlement gate for a manual pay of a Coinbase invoice
 * (celo-finality.ts). Returns a refusal reason, or null when the pay may go
 * ahead.
 *
 * The source chain is always re-read from Rozo, never taken from the cached
 * record alone: the Rozo orders named on the fulfillment record (settling,
 * first and duplicate orders) plus every order slot of the link (a Celo
 * sibling whose webhook has not arrived yet). Each Celo-sourced order that is
 * not definitely ended without a payin must pass the gate (pause switch "off",
 * payin finalized with the same hash on two RPCs, Transfer matching the
 * order). If any of those reads fails the source chain is unknown and the
 * manual pay is refused.
 */
export async function celoManualPayRefusal(env: Env, coinbaseId: string): Promise<string | null> {
  const rec = await loadRecord(env, coinbaseId)
  const ids = uniqueIds([rec?.settlingRozoPaymentId, rec?.rozoPaymentId, ...(rec?.duplicateRozoPaymentIds ?? [])])
  return celoRefusalForOrders(env, ids, () => listLinkOrderRows(env, coinbaseId))
}

/**
 * The same gate for a manual pay of a Stripe Crypto link. The pay URL is
 * mapped to its cpis_* invoice through the session index (or, failing that,
 * a read-only Stripe resolve); a link that cannot be mapped is refused, since
 * its source chain cannot be known.
 */
export async function celoManualStripePayRefusal(env: Env, payUrl: string): Promise<string | null> {
  let invoiceKey = payUrl.startsWith('cpis_') ? payUrl : await lookupStripeSession(env, payUrl)
  if (!invoiceKey) {
    try {
      const inv = await resolveStripeInvoice(payUrl)
      invoiceKey = typeof inv.invoiceKey === 'string' && inv.invoiceKey.startsWith('cpis_') ? inv.invoiceKey : null
    } catch {
      invoiceKey = null
    }
  }
  if (!invoiceKey) return 'source chain unknown: Stripe link could not be mapped to an invoice'
  const rec = await loadStripeRecordForStatus(env, invoiceKey)
  const ids = uniqueIds([rec?.rozoPaymentId ?? null])
  return celoRefusalForOrders(env, ids, () => listOrderRows(env, { provider: 'stripe_crypto', invoiceKey: invoiceKey as string }))
}

/** Refusal text for a manual pay of an invoice whose order carries a referral marker. */
export const REFERRAL_MARKER_REFUSAL = 'referral order: a Rozo order for this invoice carries a referral gift-credit marker'

async function celoRefusalForOrders(
  env: Env,
  ids: string[],
  scan: () => Promise<any[] | null>,
): Promise<string | null> {
  const orders: any[] = []
  for (const id of ids) {
    const o = await fetchRozoPaymentById(env, id)
    if (!o || typeof o !== 'object') return 'source chain unknown: Rozo order unreadable'
    orders.push(o)
  }
  // Always also scan every order slot of the invoice: a Celo sibling whose
  // webhook has not reached us is not named on the record.
  const rows = await scan()
  if (rows === null) return 'source chain unknown: Rozo orders for this invoice unreadable'
  orders.push(...rows)
  // ROZO Referral B3: an order carrying a referral marker is paid only through
  // the Coinbase voucher path, never by a manual pay (which sends no voucher).
  if (orders.some((o) => orderCarriesReferralMarker(o))) return REFERRAL_MARKER_REFUSAL
  // Every Celo order must pass the gate unless Rozo says it definitely ended
  // with no money kept and it carries no payin tx. Unpaid / started / unknown
  // statuses are NOT exempt (a payin may be on its way or not yet credited).
  const isLive = (o: any) => {
    const status = readPaymentStatus(o) ?? ''
    const hasPayinTx = typeof o?.source?.txHash === 'string' && o.source.txHash.length > 0
    return hasPayinTx || !CELO_EXEMPT_ENDED_STATUSES.has(status)
  }
  // A live order whose source chain cannot be read (no source.chainId nor
  // source_chain_id, or not an object) is "chain unknown": refuse, never treat
  // it as non-Celo.
  // No Rozo order at all (no record ids and every slot answered "not found"):
  // nothing proves the invoice is not Celo-sourced, so refuse as well.
  if (orders.length === 0) return 'source chain unknown: no Rozo order found for this invoice'
  // Only ended orders with no payin (expired / refunded / bounced / failed):
  // no live order is the basis of this payment, so nothing proves it is not
  // Celo-sourced. Refuse.
  if (!orders.some((o) => o && typeof o === 'object' && isLive(o))) {
    return 'source chain unknown: no live Rozo order for this invoice'
  }
  if (orders.some((o) => !o || typeof o !== 'object' || (!hasChain(orderSourceChain(o)) && isLive(o)))) {
    return 'source chain unknown: a Rozo order for this invoice carries no source chain'
  }
  const celoLive = orders.filter((o) => isCeloChain(orderSourceChain(o)) && isLive(o))
  for (const order of celoLive) {
    const gate = await celoSettlementGate(env, { chainHints: [], order })
    if (gate.applies && !gate.ok) return gate.reason
  }
  return null
}

// ── Error code constants ─────────────────────────────────────────────────────

export type PayInvoiceErrorCode =
  | 'INVALID_INPUT'
  | 'QUOTE_UNAVAILABLE'
  | 'LINK_USED_OR_EXPIRED'
  | 'LINK_NOT_FOUND'
  | 'LINK_NOT_PAYABLE'
  | 'UPSTREAM_ERROR'
  | 'LINK_CLAIMED'
  | 'CELO_NOT_VERIFIED'
  | 'SUBSIDY_REQUIRED'
  // Tiered funders (FUNDER_TIERS_ENABLED only).
  | 'FUNDER_TIER_REFUSED'
  | 'FUNDER_TIER_MISMATCH'

export interface PayInvoiceError {
  code: PayInvoiceErrorCode
  message: string
  hint?: string
  normalized_input?: { url?: string; payment_id?: string }
  link_id_detected?: string | null
  route_capabilities?: string[]
}

// ── Canonical normalized type ─────────────────────────────────────────────────

export type PayInvoiceNormalized =
  | { url: string; payment_id?: never }
  | { payment_id: string; url?: never }

// ── Field aliases ─────────────────────────────────────────────────────────────
// Accepted client aliases → canonical field names:
//   url:        url | payment_link | link | invoice_url
//   payment_id: payment_id | id | invoice_id | paymentLinkId

const URL_ALIASES = ['url', 'payment_link', 'link', 'invoice_url'] as const
const ID_ALIASES = ['payment_id', 'id', 'invoice_id', 'paymentLinkId'] as const

// ── Provider detection ──────────────────────────────────────────────────────

export type InvoiceProvider = 'coinbase' | 'stripe_crypto'

// Strict host allowlists. Only these exact hosts are recognized as invoice
// providers — any other host (including look-alikes such as
// crypto.stripe.com.evil.com) resolves to `null` so a caller can never coax
// the router into resolving an attacker-controlled URL.
const COINBASE_HOSTS = new Set(['payments.coinbase.com', 'commerce.coinbase.com'])
const STRIPE_HOSTS = new Set(['crypto.stripe.com'])

/**
 * Classify an invoice URL by provider using a strict host allowlist.
 * Returns 'coinbase' for Coinbase checkout hosts, 'stripe_crypto' for
 * Stripe crypto checkout, or null when the URL is malformed or the host is
 * not on either allowlist.
 */
export function detectProvider(raw: string): InvoiceProvider | null {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return null
  }
  // Plain http:// is accepted and treated as https://: both providers only
  // serve checkout over TLS, so an http link is a copy/paste artifact (mail
  // clients and chat apps strip the scheme), never a different invoice.
  // normalizeInvoiceUrl() rewrites it before anything is fetched or keyed.
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
  const host = u.hostname.toLowerCase()
  if (STRIPE_HOSTS.has(host)) return 'stripe_crypto'
  if (COINBASE_HOSTS.has(host)) return 'coinbase'
  return null
}

/**
 * Canonicalize an invoice URL from a recognized provider: upgrade `http://`
 * to `https://` so the resolver fetch, KV session keys and quote receipts all
 * see one spelling. Returns the input unchanged when it is already https, is
 * not a URL, or is not on the provider allowlist (those fail later with the
 * existing errors — this never widens what is accepted).
 */
export function normalizeInvoiceUrl(raw: string): string {
  const coinbase = canonicalCoinbaseCheckoutUrl(raw)
  if (coinbase) return coinbase
  if (detectProvider(raw) === null) return raw
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:') return raw
    u.protocol = 'https:'
    return u.toString()
  } catch {
    return raw
  }
}

// ── Coinbase checkout input canonicalization ────────────────────────────────

const COINBASE_SESSION_ID_RE = /^paymentSession_[A-Za-z0-9_-]+$/
const COINBASE_LEGACY_ID_RE = /^pl_[A-Za-z0-9_-]+$/
const BARE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const COINBASE_CHECKOUT_BASE = 'https://payments.coinbase.com'

/**
 * Map the other spellings of a Coinbase checkout that payers actually paste to
 * the one canonical payments.coinbase.com URL, or return null.
 *
 * Why (2026-11-01): quote-invoice resolved these spellings through Coinbase
 * and signed a receipt for the real session id, but create-invoice only knew
 * the id when it could parse it from an allowlisted URL. For a bare id the
 * receipt was never matched, so every create answered
 * QUOTE_RECEIPT_INVALID_OR_EXPIRED however fresh the receipt was, and the Base
 * wallet wrapper was refused outright as LINK_NOT_PAYABLE.
 *
 * Accepted, and nothing else:
 *  1. Base wallet wrapper: https://wallet.coinbase.com/base-pay?paymentSessionId=<id>
 *     (exact host and path; one paymentSessionId; a bare UUID gets the
 *     paymentSession_ prefix). The wrapper is never fetched and its other
 *     params (amount, asset, baseURL) are ignored: the amount is always re-read
 *     from Coinbase by id.
 *  2. A bare checkout id: paymentSession_* or pl_*.
 *  3. A payments.coinbase.com checkout URL without the scheme.
 * The output is always on the existing allowlisted host, built from an id that
 * passes the same grammar the resolver already uses.
 */
export function canonicalCoinbaseCheckoutUrl(raw: string): string | null {
  const s = typeof raw === 'string' ? raw.trim() : ''
  if (!s) return null

  if (COINBASE_SESSION_ID_RE.test(s)) return `${COINBASE_CHECKOUT_BASE}/payment-sessions/${s}`
  if (COINBASE_LEGACY_ID_RE.test(s)) return `${COINBASE_CHECKOUT_BASE}/payment-links/${s}`

  if (/^payments\.coinbase\.com\//i.test(s)) {
    const id = extractCoinbaseCheckoutId(`https://${s}`)
    if (!id) return null
    return isCoinbasePaymentSessionId(id)
      ? `${COINBASE_CHECKOUT_BASE}/payment-sessions/${id}`
      : `${COINBASE_CHECKOUT_BASE}/payment-links/${id}`
  }

  let u: URL
  try {
    u = new URL(s)
  } catch {
    return null
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
  if (u.hostname.toLowerCase() !== 'wallet.coinbase.com') return null
  if (u.pathname !== '/base-pay' && u.pathname !== '/base-pay/') return null
  const values = u.searchParams.getAll('paymentSessionId')
  if (values.length !== 1) return null
  const value = values[0].trim()
  const id = COINBASE_SESSION_ID_RE.test(value)
    ? value
    : BARE_UUID_RE.test(value)
      ? `paymentSession_${value.toLowerCase()}`
      : null
  return id ? `${COINBASE_CHECKOUT_BASE}/payment-sessions/${id}` : null
}

// ── Coinbase checkout ID extraction ──────────────────────────────────────────

/**
 * If the input is a Coinbase payment link URL containing /payment-links/pl_...,
 * extract and return the payment link ID. Returns null otherwise.
 */
export function extractPaymentLinkId(raw: string): string | null {
  try {
    const u = new URL(raw)
    const match = u.pathname.match(/\/payment-links\/(pl_[A-Za-z0-9_-]+)/)
    return match ? match[1] : null
  } catch {
    return null
  }
}

/**
 * Extract the stable ID from either Coinbase checkout URL family.
 *
 * Kept separate from extractPaymentLinkId so existing callers that require a
 * legacy pl_* ID (coupon redemption and fulfillment KV keys) do not silently
 * start accepting paymentSession_* IDs before those flows support v3.
 */
export function extractCoinbaseCheckoutId(raw: string): string | null {
  if (detectProvider(raw) !== 'coinbase') return null
  try {
    const u = new URL(raw)
    const legacy = u.pathname.match(/\/payment-links\/(pl_[A-Za-z0-9_-]+)/)
    if (legacy) return legacy[1]
    const session = u.pathname.match(
      /\/payment-sessions\/(paymentSession_[A-Za-z0-9_-]+)/,
    )
    return session ? session[1] : null
  } catch {
    return null
  }
}

/**
 * True when the ID is a Coinbase v3 Payment Session ID (`paymentSession_*`)
 * rather than a legacy v1 Payment Link ID (`pl_*`).
 *
 * Callers use this to pick the upstream `next-api` resource path and the
 * matching response schema. Kept here alongside the URL extractors so the
 * Coinbase ID grammar lives in exactly one place.
 *
 * NOTE: `webhook.ts` still carries its own private `isPlId` / `isPaymentSessionId`
 * pair whose `pl_` pattern is STRICTER (alphanumeric only, no `_`/`-`). That
 * copy sits on the fund-movement path, so consolidating it is deliberately out
 * of scope for this read-only change — widening which IDs the payout webhook
 * accepts is a behavior change that belongs in its own reviewed PR.
 */
export function isCoinbasePaymentSessionId(id: string): boolean {
  return /^paymentSession_[A-Za-z0-9_-]+$/.test(id)
}

// ── Stripe pay-blob extraction ──────────────────────────────────────────────

/**
 * Extract the opaque `/pay/<blob>` segment from a Stripe crypto checkout URL.
 * The blob is the customer-facing session hash used to resume the Payin
 * Session. Returns null when the host is not the Stripe checkout host or no
 * `/pay/<blob>` segment is present.
 *
 * The blob is NOT a secret on its own — it is the same value embedded in the
 * customer checkout URL — but it must never be logged or echoed back in
 * responses (it can be replayed to extend a live session). Callers use this
 * only to hand the URL to the read-only resolver.
 */
export function extractStripeSessionBlob(raw: string): string | null {
  if (detectProvider(raw) !== 'stripe_crypto') return null
  try {
    const u = new URL(raw)
    const m = u.pathname.match(/\/pay\/([A-Za-z0-9_-]+)/)
    return m ? m[1] : null
  } catch {
    return null
  }
}

// ── normalizePayInvoiceBody ───────────────────────────────────────────────────

export interface NormalizedPayInvoiceResult {
  normalized: PayInvoiceNormalized | null
  /** Raw values seen in the body after alias resolution (for error context) */
  raw_url: string
  raw_id: string
  link_id_detected: string | null
  /**
   * Provider classified from the URL (strict host allowlist), or null when no
   * URL was given / the host is unknown. Additive: Coinbase callers that pass
   * a pl_ id (no URL) get `null` here and are unaffected.
   */
  provider_detected: InvoiceProvider | null
  error?: PayInvoiceError
}

export function normalizePayInvoiceBody(input: unknown): NormalizedPayInvoiceResult {
  const empty: NormalizedPayInvoiceResult = {
    normalized: null,
    raw_url: '',
    raw_id: '',
    link_id_detected: null,
    provider_detected: null,
  }

  if (!input || typeof input !== 'object') {
    return {
      ...empty,
      error: {
        code: 'INVALID_INPUT',
        message: 'Request body must be a JSON object.',
        hint: 'Send Content-Type: application/json with a JSON object body.',
        route_capabilities: [
          'POST body: { "url": "<payment_link_url>" }',
          'POST body: { "payment_id": "<pl_... or paymentSession_...>" }',
          'Aliases accepted for url: payment_link, link, invoice_url',
          'Aliases accepted for payment_id: id, invoice_id, paymentLinkId',
        ],
      },
    }
  }

  const body = input as Record<string, unknown>

  // Resolve url from any alias
  let rawUrl = ''
  for (const alias of URL_ALIASES) {
    if (typeof body[alias] === 'string' && (body[alias] as string).trim()) {
      rawUrl = normalizeInvoiceUrl((body[alias] as string).trim())
      break
    }
  }

  // Resolve payment_id from any alias
  let rawId = ''
  for (const alias of ID_ALIASES) {
    if (typeof body[alias] === 'string' && (body[alias] as string).trim()) {
      rawId = (body[alias] as string).trim()
      break
    }
  }

  // If a URL is provided, expose its stable checkout ID for diagnostics.
  let linkIdDetected: string | null = null
  let providerDetected: InvoiceProvider | null = null
  if (rawUrl) {
    linkIdDetected = extractCoinbaseCheckoutId(rawUrl)
    // Classify the provider from the URL host (strict allowlist). Purely
    // additive — used by the Stripe path and for error context; the Coinbase
    // normalization result (url/payment_id) is unchanged.
    providerDetected = detectProvider(rawUrl)
    // If we can derive a payment_id from the url and no explicit id given, prefer url form
    // but record detection for error reporting
  }

  const hasUrl = !!rawUrl
  const hasId = !!rawId

  if (!hasUrl && !hasId) {
    return {
      ...empty,
      error: {
        code: 'INVALID_INPUT',
        message: 'Body must contain at least one of: url or payment_id (with accepted aliases).',
        hint:
          'Provide { "url": "<checkout_url>" } or ' +
          '{ "payment_id": "<pl_... or paymentSession_...>" }.',
        normalized_input: {},
        link_id_detected: null,
        route_capabilities: [
          'url aliases: url, payment_link, link, invoice_url',
          'id aliases: payment_id, id, invoice_id, paymentLinkId',
          'Coinbase URL families: /payment-links/pl_... and /payment-sessions/paymentSession_...',
        ],
      },
    }
  }

  if (hasUrl && hasId) {
    // Both provided: use payment_id as canonical (more precise), but record both
    return {
      normalized: { payment_id: rawId },
      raw_url: rawUrl,
      raw_id: rawId,
      link_id_detected: linkIdDetected,
      provider_detected: providerDetected,
    }
  }

  if (hasUrl) {
    return {
      normalized: { url: rawUrl },
      raw_url: rawUrl,
      raw_id: '',
      link_id_detected: linkIdDetected,
      provider_detected: providerDetected,
    }
  }

  // hasId only (no URL → no provider classification possible)
  return {
    normalized: { payment_id: rawId },
    raw_url: '',
    raw_id: rawId,
    link_id_detected: null,
    provider_detected: null,
  }
}

// ── JSON helpers ──────────────────────────────────────────────────────────────

function json(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function errorResponse(status: number, err: PayInvoiceError): Response {
  return json(status, { error: err.message, ...err })
}

// ── Manual pay attempt record ─────────────────────────────────────────────────
// Persisted next to the gate so a human can later prove the manual attempt is
// no longer in flight (/admin/coinbase-exec-gate/clear, admin-pay holders).
// status: sent (request about to go out / outcome not yet written), unknown
// (the request threw: it may still land), failed (definite non-2xx), succeeded.

export type AdminPayAttemptStatus = 'sent' | 'unknown' | 'failed' | 'succeeded'
export interface AdminPayAttempt {
  ref: string
  status: AdminPayAttemptStatus
  at: string
  upstreamStatus?: number
}

export const ADMIN_PAY_HOLDER_RE = /^admin-(?:re)?pay:[0-9a-f-]{36}$/
export const ADMIN_REPAY_REF_RE = /^admin-repay:[0-9a-f-]{36}$/

export function adminPayAttemptKey(plId: string): string {
  return `admin-pay-attempt:v1:${plId}`
}

export function parseAdminPayAttempt(raw: string | null): AdminPayAttempt | null {
  if (!raw) return null
  try {
    const a = JSON.parse(raw) as AdminPayAttempt
    return typeof a.ref === 'string' && typeof a.status === 'string' && typeof a.at === 'string' ? a : null
  } catch {
    return null
  }
}

export async function readAdminPayAttempt(env: Env, plId: string): Promise<AdminPayAttempt | null> {
  return parseAdminPayAttempt((await casRead(env, adminPayAttemptKey(plId))).value)
}

async function writeAdminPayAttempt(env: Env, plId: string, a: AdminPayAttempt): Promise<void> {
  await casUpdate<null>(env, adminPayAttemptKey(plId), () => ({ op: 'set', value: JSON.stringify(a), result: null }))
}

// ── handleAdminPayInvoice ─────────────────────────────────────────────────────

export async function handleAdminPayInvoice(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') {
    return json(405, { error: 'Method not allowed' })
  }

  if (!env.PAYINVOICE_ADMIN_SECRET) {
    return json(500, { error: 'PAYINVOICE_ADMIN_SECRET is not configured' })
  }

  const callerSecret = request.headers.get('x-admin-secret')?.trim()
  if (!callerSecret || !timingSafeEqualStr(callerSecret, env.PAYINVOICE_ADMIN_SECRET)) {
    return json(401, { error: 'Unauthorized' })
  }

  let parsed: unknown
  try {
    parsed = await request.json()
  } catch {
    return json(400, { code: 'INVALID_INPUT', error: 'Invalid JSON body' })
  }

  const { normalized, error, link_id_detected } = normalizePayInvoiceBody(parsed)
  if (!normalized || error) {
    const errPayload = error ?? {
      code: 'INVALID_INPUT' as PayInvoiceErrorCode,
      message: 'Could not normalize request body.',
      link_id_detected,
    }
    return errorResponse(400, errPayload)
  }

  // Internal test invoices have nothing to pay on Coinbase.
  if ('payment_id' in normalized && isTestPaymentId(normalized.payment_id)) {
    return errorResponse(400, {
      code: 'INVALID_INPUT',
      message: 'Test payment ids cannot be paid.',
      normalized_input: normalized,
      link_id_detected,
    })
  }

  // Checkout emergency stop (checkout-control.ts): a manual pay is a delivery too.
  if (await checkoutDeliveryPaused(env)) return checkoutPausedResponse()

  // Per-invoice at-most-once (2026-11-12, make-whole executor design §4.5):
  // a manual pay of a Coinbase invoice takes the same cross-channel claim and
  // non-re-entrant execution gate as the webhook fulfillment and coupon
  // redemption, so it can never pay an invoice another path is paying or has
  // paid. Once the request below is sent neither is released, whatever the
  // outcome; a human clears the gate (/admin/coinbase-exec-gate/clear runbook)
  // before a deliberate re-pay. Stripe links are not covered here (their key is
  // only known after resolving the session).
  const normalizedId = (normalized as { payment_id?: string }).payment_id
  const normalizedUrl = (normalized as { url?: string }).url
  const coinbaseId =
    typeof normalizedId === 'string'
      ? /^(?:pl_|paymentSession_)[A-Za-z0-9_-]+$/.test(normalizedId)
        ? normalizedId
        : null
      : typeof normalizedUrl === 'string'
        ? extractCoinbaseCheckoutId(normalizedUrl)
        : null
  // A deliberate re-pay after a verified clear passes the `repay_ref` that
  // /admin/coinbase-exec-gate/clear returned: the clear handed the invoice
  // claim to that ref, so the claim re-enters and the (cleared) gate is taken
  // under it. Without it every manual pay gets a fresh ref and an invoice that
  // another path already claimed is refused.
  const repayRef =
    parsed && typeof parsed === 'object' && typeof (parsed as any).repay_ref === 'string'
      ? String((parsed as any).repay_ref).trim()
      : ''
  if (repayRef && !ADMIN_REPAY_REF_RE.test(repayRef)) {
    return errorResponse(400, {
      code: 'INVALID_INPUT',
      message: 'repay_ref must be the admin-repay:<uuid> returned by /admin/coinbase-exec-gate/clear.',
      normalized_input: normalized,
      link_id_detected,
    })
  }
  // Celo settlement gate (celo-finality.ts): a Celo-sourced invoice is paid by
  // hand only after its payin block is finalized with the same hash on two
  // RPCs and the Celo pause switch is "off". Nothing is taken or sent.
  // Anything that is not a Coinbase id: a crypto.stripe.com URL, a bare
  // cpis_* id, or any other id the signer might accept. It must map to a
  // Stripe invoice whose orders pass the gate; an id that cannot be mapped is
  // refused (its source chain is unknown).
  const stripeUrl = coinbaseId
    ? null
    : typeof normalizedUrl === 'string' && detectProvider(normalizedUrl) === 'stripe_crypto'
      ? normalizedUrl
      : typeof normalizedId === 'string'
        ? normalizedId
        : null
  if (coinbaseId || stripeUrl) {
    const celoRefusal = coinbaseId
      ? await celoManualPayRefusal(env, coinbaseId)
      : await celoManualStripePayRefusal(env, stripeUrl as string)
    if (celoRefusal === REFERRAL_MARKER_REFUSAL) {
      return errorResponse(409, {
        code: 'SUBSIDY_REQUIRED',
        message: `${celoRefusal}. Nothing was paid; it is settled only through the voucher path.`,
        normalized_input: normalized,
        link_id_detected,
      })
    }
    if (celoRefusal) {
      return errorResponse(409, {
        code: 'CELO_NOT_VERIFIED',
        message: `Celo payin not verified: ${celoRefusal}. Nothing was paid.`,
        hint: 'Retry after the payin block is finalized (about 25 to 30 minutes), or check CELO_FULFILLMENT_PAUSED.',
        normalized_input: normalized,
        link_id_detected,
      })
    }
  }

  // Funder tier (FUNDER_TIERS_ENABLED only; off = no read, legacy body). The
  // tier is chosen by the Coinbase charge, read here before any claim, gate
  // or send. Stripe and other ids cannot be tiered here: refused while the
  // flag is on (pay them through their normal fulfillment path).
  let expectedFunder: string | undefined
  if (funderTiersEnabled(env)) {
    if (!coinbaseId) {
      return errorResponse(409, {
        code: 'FUNDER_TIER_REFUSED',
        message: 'Manual pay of a non-Coinbase invoice is disabled while tiered funders are on. Nothing was paid.',
        normalized_input: normalized,
        link_id_detected,
      })
    }
    let chargeAtomic: bigint | null = null
    try {
      const payload = await fetchCoinbaseInvoicePayload(coinbaseId, AbortSignal.timeout(5000))
      chargeAtomic = BigInt((await normalizeCoinbasePayment(payload)).stablecoinAmountAtomic)
    } catch {
      chargeAtomic = null
    }
    if (chargeAtomic === null) {
      return errorResponse(503, {
        code: 'UPSTREAM_ERROR',
        message: 'Could not read the Coinbase charge to select the funder wallet. Nothing was paid; retry later.',
        normalized_input: normalized,
        link_id_detected,
      })
    }
    // No intents order: resolveNoOrderFunder (phase 2b: T3-sized -> legacy funder).
    const funder = resolveNoOrderFunder(env, 'coinbase', chargeAtomic)
    if (!funder.ok) {
      return errorResponse(funderRefusalStatus(funder.reason), {
        code: 'FUNDER_TIER_REFUSED',
        message: funderRefusalMessage(funder.reason),
        hint: funder.reason,
        normalized_input: normalized,
        link_id_detected,
      })
    }
    expectedFunder = funder.expectedFunder
  }

  let attemptRef: string | null = null
  if (coinbaseId) {
    const ref = repayRef || `admin-pay:${crypto.randomUUID()}`
    const claim = await claimInvoiceKey(env, coinbaseId, 'crypto', ref)
    if (!claim.ok) {
      return errorResponse(409, {
        code: 'LINK_CLAIMED',
        message: `Invoice is already claimed by the ${claim.holder.channel} channel; refusing a second payment.`,
        normalized_input: normalized,
        link_id_detected,
      })
    }
    // The gate and the "sent" marker are separate writes. If either throws,
    // nothing was sent yet, so undo what this request took (a definite
    // pre-send failure is the one case where release is allowed). A hard
    // isolate kill in between is covered by the clear endpoint, which accepts
    // an admin-pay gate with no matching marker once it is old enough.
    let gate: Awaited<ReturnType<typeof acquireCoinbaseExecGate>>
    try {
      gate = await acquireCoinbaseExecGate(env, coinbaseId, ref)
    } catch (err) {
      if (claim.created) await releaseInvoiceClaim(env, coinbaseId, 'crypto', ref).catch(() => false)
      throw err
    }
    if (!gate.ok) {
      // Nothing was sent: give the claim back, but only if this request created
      // it. A re-entered claim (handed over by a verified clear) belongs to the
      // concurrent re-pay that holds the gate and must stay.
      if (claim.created) await releaseInvoiceClaim(env, coinbaseId, 'crypto', ref)
      return errorResponse(409, {
        code: 'LINK_CLAIMED',
        message: 'A pay request for this invoice was already sent; refusing a second payment.',
        normalized_input: normalized,
        link_id_detected,
      })
    }
    try {
      await writeAdminPayAttempt(env, coinbaseId, { ref, status: 'sent', at: new Date().toISOString() })
    } catch (err) {
      await releaseCoinbaseExecGate(env, coinbaseId, ref).catch(() => false)
      if (claim.created) await releaseInvoiceClaim(env, coinbaseId, 'crypto', ref).catch(() => false)
      return errorResponse(503, {
        code: 'UPSTREAM_ERROR',
        message: `Could not record the manual pay attempt; nothing was sent: ${(err as Error)?.message ?? 'unknown error'}`,
        normalized_input: normalized,
        link_id_detected,
      })
    }
    attemptRef = ref
  }

  let upstream: Response
  try {
    upstream = await fetch('https://agentapi.rozo.ai/pay-invoice', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-admin-secret': env.PAYINVOICE_ADMIN_SECRET,
      },
      // Flag off: exactly the normalized body, as before.
      body: JSON.stringify(expectedFunder ? { ...normalized, expected_funder: expectedFunder } : normalized),
    })
  } catch (err: any) {
    if (coinbaseId && attemptRef) {
      await writeAdminPayAttempt(env, coinbaseId, { ref: attemptRef, status: 'unknown', at: new Date().toISOString() })
    }
    return errorResponse(502, {
      code: 'UPSTREAM_ERROR',
      message: `Upstream call failed: ${err?.message ?? 'unknown error'}`,
      hint: 'agentapi.rozo.ai/pay-invoice is unreachable. Retry later.',
      normalized_input: normalized,
      link_id_detected,
    })
  }

  const upstreamText = await upstream.text()
  if (coinbaseId) {
    // Alert only (never blocks, never throws): signer signed for a Coinbase
    // token collector we have not seen.
    try {
      await watchSignedCollector(env, {
        invoiceId: coinbaseId,
        line: 'admin_pay',
        signerStatus: upstream.status,
        body: JSON.parse(upstreamText),
      })
    } catch {
      // unparseable body or watch failure: ignore
    }
  }
  if (coinbaseId && attemptRef) {
    // 5xx can still mean the executor paid: only a 4xx is a definite failure.
    const status: AdminPayAttemptStatus = upstream.ok
      ? 'succeeded'
      : upstream.status >= 400 && upstream.status < 500
        ? 'failed'
        : 'unknown'
    await writeAdminPayAttempt(env, coinbaseId, {
      ref: attemptRef,
      status,
      at: new Date().toISOString(),
      upstreamStatus: upstream.status,
    })
  }

  // The signer's tier cross-check refused (nothing signed): not a used link.
  if (upstream.status === 409 && expectedFunder) {
    let body: unknown = null
    try {
      body = JSON.parse(upstreamText)
    } catch {
      body = null
    }
    if (isFunderTierMismatch(upstream.status, body)) {
      return errorResponse(409, {
        code: 'FUNDER_TIER_MISMATCH',
        message: 'The signer selected a different funder wallet than the router. Nothing was signed.',
        normalized_input: normalized,
        link_id_detected,
      })
    }
  }

  // Detect deterministic link states from upstream status codes
  if (upstream.status === 409 || upstream.status === 410) {
    return errorResponse(upstream.status, {
      code: 'LINK_USED_OR_EXPIRED',
      message: 'Payment link has already been used or has expired.',
      hint: 'Request a new payment link from the merchant.',
      normalized_input: normalized,
      link_id_detected,
    })
  }

  const contentType = upstream.headers.get('content-type') || 'application/json'
  return new Response(upstreamText, {
    status: upstream.status,
    headers: { 'Content-Type': contentType },
  })
}

// ── handleQuoteInvoice ────────────────────────────────────────────────────────
// Public handler for GET/POST /v1/services/rozo-agent-api/quote-invoice
// Proxies to agentapi.rozo.ai/quote-invoice with alias normalization.

export async function handleQuoteInvoice(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') {
    return json(405, { error: 'Method not allowed' })
  }

  if (!env.PAYINVOICE_ADMIN_SECRET) {
    return json(500, { error: 'PAYINVOICE_ADMIN_SECRET is not configured' })
  }

  let parsed: unknown
  try {
    parsed = await request.json()
  } catch {
    return json(400, { code: 'INVALID_INPUT', error: 'Invalid JSON body' })
  }

  const { normalized, error, link_id_detected, raw_url, provider_detected } =
    normalizePayInvoiceBody(parsed)
  if (!normalized || error) {
    const errPayload = error ?? {
      code: 'INVALID_INPUT' as PayInvoiceErrorCode,
      message: 'Could not normalize request body.',
      link_id_detected,
    }
    return errorResponse(400, errPayload)
  }

  // Stripe Crypto Payin links never reach agentapi (its quote-invoice only
  // understands Coinbase ids and answers "Invalid Coinbase Payment Link").
  // Resolve them read-only here and answer in the same shape as the Coinbase
  // branch, so a client that always quotes first (the web checkout does, for
  // both providers) gets one contract. No order, no money movement.
  if (provider_detected === 'stripe_crypto' && 'url' in normalized && normalized.url) {
    return quoteStripeInvoice(request, env, normalized.url)
  }

  // Internal test invoice (native-sources.ts): no Coinbase link behind it.
  // Quoted like a real one (the test merchant is not fee-eligible) and every
  // native coin is offered.
  const testId = 'payment_id' in normalized ? normalized.payment_id : null
  if (isTestPaymentId(testId)) {
    // Every GA native coin; beta coins (ZEC) still need ?beta=<symbol>.
    const testNative = withBetaSources(ALL_NATIVE_SOURCES, env.NATIVE_SOURCES_BETA, request.url)
    const cents = await verifyTestPaymentId(env.ROZO_TEST_LINK_SECRET, testId as string)
    if (cents === null) {
      return errorResponse(400, { code: 'INVALID_INPUT', message: 'Invalid test payment id.' })
    }
    const amount = (cents / 100).toFixed(2)
    const pricing = resolveCheckoutPricing(parseUsdcAtomic(amount), TEST_MERCHANT_NAME, env.CHECKOUT_WEB_FEE_BPS)
    const pricingFields = {
      original: formatUsdcAtomic(pricing.originalAtomic),
      serviceFee: formatUsdcAtomic(pricing.serviceFeeAtomic),
      callerPays: formatUsdcAtomic(pricing.callerPaysAtomic),
      feeBps: pricing.feeBps,
      pricingVersion: pricing.pricingVersion,
    }
    const quoteReceipt = await createQuoteReceipt(
      testId as string,
      amount,
      TEST_MERCHANT_NAME,
      env.PAYINVOICE_ADMIN_SECRET,
      Math.floor(Date.now() / 1000),
      { ...pricingFields, client: null, channel: null },
    )
    return json(200, {
      linkId: testId,
      merchant: TEST_MERCHANT_NAME,
      invoice: { amount, currency: 'USD' },
      testInvoice: true,
      ...pricingFields,
      title: buildCheckoutTitle(TEST_MERCHANT_NAME, pricing),
      currency: 'USD',
      supportedSources: supportedSources(STABLE_SOURCES, testNative),
      sourceMeta: sourceMeta(testNative, parseZecRail(env.ZEC_RAIL), zecShieldedRequested(request.url), env.BTC_ONCHAIN_MAX_USD, parseBtcOnchainLimits(env.BTC_ONCHAIN_LIMITS)),
      nativeMinUsd: nativeMinUsd(testNative, parseBtcOnchainLimits(env.BTC_ONCHAIN_LIMITS)),
      nativeMaxUsd: nativeMaxUsdBySource(testNative, env.NATIVE_MAX_USD, parseZecRail(env.ZEC_RAIL), env.BTC_ONCHAIN_MAX_USD, parseBtcOnchainLimits(env.BTC_ONCHAIN_LIMITS)),
      quoteReceipt,
    })
  }

  // The link's existing order is NOT looked up here: the intents lookup takes
  // seconds in production and the quote must stay on its fast path. Clients
  // ask GET /v1/services/rozo-agent-api/existing-order separately.
  //
  // Celo is listed like any stable source, with no expiry read here (no extra
  // Coinbase request on the quote path). create-invoice refuses a Celo order
  // on a link with less than CELO_MIN_LINK_LIFE_MS left
  // (MERCHANT_LINK_EXPIRES_TOO_SOON), so the page offers another coin.
  let upstream: Response
  try {
    upstream = await fetch('https://agentapi.rozo.ai/quote-invoice', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-admin-secret': env.PAYINVOICE_ADMIN_SECRET,
      },
      body: JSON.stringify(normalized),
    })
  } catch (err: any) {
    return errorResponse(502, {
      code: 'QUOTE_UNAVAILABLE',
      message: `Quote upstream call failed: ${err?.message ?? 'unknown error'}`,
      hint: 'agentapi.rozo.ai/quote-invoice is unreachable. Retry later.',
      normalized_input: normalized,
      link_id_detected,
    })
  }

  if (!upstream.ok) {
    const detail = await upstream.text()
    if (upstream.status === 409 || upstream.status === 410) {
      return errorResponse(upstream.status, {
        code: 'LINK_USED_OR_EXPIRED',
        message: 'Payment link has already been used or has expired.',
        hint: 'Request a new payment link from the merchant.',
        normalized_input: normalized,
        link_id_detected,
      })
    }
    return errorResponse(...classifyQuoteUpstreamError(upstream.status, detail, {
      normalized_input: normalized,
      link_id_detected,
    }))
  }

  const quote: any = await upstream.json().catch(() => null)
  const paymentId = quote?.linkId ?? link_id_detected
  const amount = quote?.invoice?.amount
  const merchant = quote?.merchant
  if (!quote || !paymentId || typeof amount !== 'string' || typeof merchant !== 'string') {
    return errorResponse(502, {
      code: 'QUOTE_UNAVAILABLE',
      message: 'Quote upstream returned an invalid response.',
      normalized_input: normalized,
      link_id_detected,
    })
  }

  let originalAtomic: bigint
  try {
    originalAtomic = parseUsdcAtomic(amount)
  } catch {
    return errorResponse(502, {
      code: 'QUOTE_UNAVAILABLE',
      message: 'Quote upstream returned an unparseable invoice amount.',
      normalized_input: normalized,
      link_id_detected,
    })
  }
  const channel = await resolveTrustedCheckoutChannel(request, `coinbase:${paymentId}`, {
    agentBetaSecret: env.CHECKOUT_AGENT_BETA_CHANNEL_SECRET,
    agentBetaFeeBps: env.CHECKOUT_AGENT_BETA_FEE_BPS,
  })
  const pricing = resolveCheckoutPricing(
    originalAtomic,
    merchant,
    env.CHECKOUT_WEB_FEE_BPS,
    channel?.feeBps,
  )
  const pricingFields = {
    original: formatUsdcAtomic(pricing.originalAtomic),
    serviceFee: formatUsdcAtomic(pricing.serviceFeeAtomic),
    callerPays: formatUsdcAtomic(pricing.callerPaysAtomic),
    feeBps: pricing.feeBps,
    pricingVersion: pricing.pricingVersion,
  }

  // Open native coins for this request: NATIVE_SOURCES plus any
  // NATIVE_SOURCES_BETA coin named by ?beta= (create-invoice reads the same).
  // The OpenRouter-only pilot coins (LTC, DOGE, BCH) are never listed for
  // another merchant (create-invoice refuses them there too).
  const nativeAllowedAll = withBetaSources(
    parseNativeSources(env.NATIVE_SOURCES),
    env.NATIVE_SOURCES_BETA,
    request.url,
  )
  const nativeAllowed = isOpenRouterQuote(merchant) ? nativeAllowedAll : withoutOpenRouterOnlySources(nativeAllowedAll)
  const quoteReceipt = await createQuoteReceipt(
    paymentId,
    amount,
    merchant,
    env.PAYINVOICE_ADMIN_SECRET,
    Math.floor(Date.now() / 1000),
    { ...pricingFields, client: null, channel: channel?.id ?? null },
  )
  await recordOpenClawAcceptedQuote((parsed as Record<string, unknown> | null)?.attribution, quoteReceipt, merchant)
  // Display fields, so a client can render the full invoice card from the quote
  // alone — before any order exists. `merchant` and `linkId` already reach the
  // caller via the `...quote` spread; `title` and `currency` are added here so
  // the quote shows exactly what create-invoice will show, instead of the
  // client rebuilding the string and drifting from the server.
  //
  // Deliberately NOT included: merchantLogoUrl / merchantDescription. Those come
  // from the Rozo intents response and genuinely do not exist until an intent is
  // created, so a quote-time card must render without them.
  return json(200, {
    ...quote,
    ...pricingFields,
    // Verbatim echo of the invoice URL this caller supplied in this same
    // request, so a client that keeps only the quote can still link back to the
    // merchant's invoice page. Discloses nothing new — they already hold it.
    // Omitted when the invoice was identified by payment_id instead of a URL.
    // Never sourced from a lookup: no endpoint keyed by id may return this.
    ...(raw_url ? { invoiceUrl: raw_url } : {}),
    title: buildCheckoutTitle(merchant, pricing),
    currency: 'USD',
    // Coins this checkout may be paid with (stablecoins + open native coins).
    supportedSources: supportedSources(STABLE_SOURCES, nativeAllowed),
    // Per-coin checkout metadata for open coins that carry it (beta ZEC:
    // eta, refund address required, single-use deposit address).
    sourceMeta: sourceMeta(nativeAllowed, parseZecRail(env.ZEC_RAIL), zecShieldedRequested(request.url), env.BTC_ONCHAIN_MAX_USD, parseBtcOnchainLimits(env.BTC_ONCHAIN_LIMITS)),
    // Minimum order in USD per open native coin ({ chainId: { SYMBOL: usd } }).
    // A client compares callerPays against it before offering the coin;
    // supportedSources is unchanged.
    nativeMinUsd: nativeMinUsd(nativeAllowed, parseBtcOnchainLimits(env.BTC_ONCHAIN_LIMITS)),
    // Maximum callerPays in USD per open native coin, same shape and the same
    // caps create-invoice enforces (transparent ZEC; rozo-intents-api stays the
    // final gate). Read-only; supportedSources is unchanged.
    nativeMaxUsd: nativeMaxUsdBySource(nativeAllowed, env.NATIVE_MAX_USD, parseZecRail(env.ZEC_RAIL), env.BTC_ONCHAIN_MAX_USD, parseBtcOnchainLimits(env.BTC_ONCHAIN_LIMITS)),
    quote: {
      ...(quote?.quote && typeof quote.quote === 'object' ? quote.quote : {}),
      originalAtomicUsdc: pricing.originalAtomic.toString(),
      serviceFeeAtomicUsdc: pricing.serviceFeeAtomic.toString(),
      callerPaysAtomicUsdc: pricing.callerPaysAtomic.toString(),
      feeBps: pricing.feeBps,
      pricingVersion: pricing.pricingVersion,
    },
    quoteReceipt,
    // G5: a stable public id for this quote and when it stops being honoured
    // (the receipt's exp). Additive; nothing reads them back on create.
    ...((await quoteIdentity(quoteReceipt)) ?? {}),
  })
}

// ── Upstream quote failure classification ────────────────────────────────────
// A bad link is the caller's problem, not an outage. agentapi answers 404 for a
// payment link Coinbase has never heard of and other 4xx for one it refuses to
// serve; wrapping those as 502 told the user "server error" when the honest
// answer was "this link is dead", and made every stale link look like one of
// our 5xx in the Cloudflare alert. Only agentapi being unreachable or broken
// (5xx, transport failure) is still ours to own.
//
// The 409 / 410 "already used or expired" cases are handled by the caller
// before this runs and keep their existing code and status.
//
// Not every 4xx is the link's fault. agentapi answers 401/403 when it rejects
// OUR x-admin-secret and 408/429 when it is timing out or throttling US. Those
// are total-checkout outages on our side: calling them LINK_NOT_PAYABLE would
// blame the buyer's link AND keep the Cloudflare 5xx alert silent through the
// outage, which is the exact failure this classification exists to prevent.
// 4xx codes from agentapi that describe OUR relationship with it (rejected
// admin secret, timeout, throttling), never the caller's payment link.
export const UPSTREAM_OUR_FAULT_4XX = new Set([401, 403, 408, 429])

function classifyQuoteUpstreamError(
  upstreamStatus: number,
  detail: string,
  context: Pick<PayInvoiceError, 'normalized_input' | 'link_id_detected'>,
): [number, PayInvoiceError] {
  const hint = detail.substring(0, 300)
  if (upstreamStatus === 404) {
    return [404, {
      code: 'LINK_NOT_FOUND',
      message: 'No such payment link. It may have been deleted, or the link may be mistyped.',
      hint,
      ...context,
    }]
  }
  if (upstreamStatus >= 400 && upstreamStatus < 500 && !UPSTREAM_OUR_FAULT_4XX.has(upstreamStatus)) {
    return [422, {
      code: 'LINK_NOT_PAYABLE',
      message: 'This payment link cannot be quoted.',
      hint,
      ...context,
    }]
  }
  return [502, {
    code: 'QUOTE_UNAVAILABLE',
    message: 'Quote upstream returned an error.',
    hint,
    ...context,
  }]
}

// ── Stripe quote branch ───────────────────────────────────────────────────────
// Mirrors invoice-details' Stripe pricing + receipt issuance, but returns the
// quote-invoice envelope (linkId / merchant / invoice.amount / pricing fields /
// quoteReceipt) that create-invoice's Stripe path already verifies against
// (receipt keyed by the cpis_* invoiceKey).

const STRIPE_QUOTE_ERROR_CODES: Record<string, PayInvoiceErrorCode> = {
  invalid_url: 'INVALID_INPUT',
  expired: 'LINK_USED_OR_EXPIRED',
  unsupported: 'QUOTE_UNAVAILABLE',
  upstream: 'QUOTE_UNAVAILABLE',
}
const STRIPE_QUOTE_ERROR_STATUS: Record<string, number> = {
  invalid_url: 400,
  expired: 410,
  unsupported: 422,
  upstream: 502,
}

/**
 * 422 STRIPE_DAILY_LIMIT_REACHED, shared by quote-invoice and create-invoice.
 * 422 (not 409/410) so the checkout page shows its "could not create an
 * invoice right now" copy instead of "link already used" or "order already
 * exists". Never carries the cap or today's spend (logged server side).
 */
export function stripeDailyLimitResponse(orderLimit = false): Response {
  if (orderLimit) return json(422, { ok: false, provider: 'stripe_crypto', ...STRIPE_ORDER_LIMIT,
    error: STRIPE_ORDER_LIMIT.message, link_id_detected: null })
  return json(422, {
    ok: false,
    provider: 'stripe_crypto',
    code: STRIPE_DAILY_LIMIT_REACHED,
    message: STRIPE_DAILY_LIMIT_MESSAGE,
    error: STRIPE_DAILY_LIMIT_MESSAGE,
    reason: 'daily_limit',
    hint: 'Try again after 00:00 UTC, or pay an invoice with a smaller amount.',
    link_id_detected: null,
  })
}

async function quoteStripeInvoice(request: Request, env: Env, url: string): Promise<Response> {
  // Never echo the /pay/<blob> URL back in error payloads: the blob can be
  // replayed to resume the session. The caller already holds it.
  // Same per-IP / per-invoice buckets as invoice-details: every request here
  // resumes a live Stripe session, so quote-invoice must not be a second,
  // unmetered path to the same upstream (codex P2 on #188).
  const limited = await invoiceResolveRateLimit(request, env, url)
  if (limited) return limited

  let invoice
  try {
    invoice = await resolveStripeInvoice(url)
  } catch (err) {
    if (err instanceof StripeResolveError) {
      return errorResponse(STRIPE_QUOTE_ERROR_STATUS[err.kind] ?? 502, {
        code: STRIPE_QUOTE_ERROR_CODES[err.kind] ?? 'QUOTE_UNAVAILABLE',
        message: err.message,
        hint: err.kind === 'expired' ? 'Request a new payment link from the merchant.' : undefined,
        link_id_detected: null,
      })
    }
    return errorResponse(502, {
      code: 'QUOTE_UNAVAILABLE',
      message: 'Failed to resolve Stripe invoice.',
      link_id_detected: null,
    })
  }

  if (!invoice.payable) {
    // A session that is still open but whose merchant does not offer Base
    // USDC / wallet_connect is a settlement-rail mismatch, not a dead link: a
    // fresh link from the merchant would not help, so do not say "expired".
    const stillOpen = invoice.state === 'initialized' || invoice.state === 'checkout'
    if (stillOpen) {
      return errorResponse(422, {
        code: 'QUOTE_UNAVAILABLE',
        message: `Stripe invoice cannot be settled by this router (${invoice.payableReason ?? 'unsupported settlement option'}).`,
        hint: 'Pay this invoice directly with the merchant; it is still valid.',
        link_id_detected: null,
      })
    }
    return errorResponse(410, {
      code: 'LINK_USED_OR_EXPIRED',
      message: `Stripe invoice is not payable (${invoice.payableReason ?? invoice.state}).`,
      hint: 'Request a new payment link from the merchant.',
      link_id_detected: null,
    })
  }

  let originalAtomic: bigint
  try {
    originalAtomic = BigInt(invoice.stablecoinAmountAtomic)
  } catch {
    return errorResponse(502, {
      code: 'QUOTE_UNAVAILABLE',
      message: 'Stripe invoice returned an unparseable amount.',
      link_id_detected: null,
    })
  }
  if (originalAtomic <= 0n) {
    return errorResponse(422, {
      code: 'QUOTE_UNAVAILABLE',
      message: 'Invoice amount must be positive.',
      link_id_detected: null,
    })
  }

  // Daily cap pre-check (advisory, no reservation): an invoice that would not
  // fit today's remaining Stripe allowance is refused here, before any quote
  // receipt, so the customer never reaches a deposit address for it.
  // Skipped when we already hold a fulfillment record for this invoice (an
  // order exists, possibly paid and already counted in today's spend):
  // create-invoice answers that order's state first and re-checks the cap
  // only before handing an unpaid order back.
  let knownOrder = false
  try {
    knownOrder = (await loadStripeRecordForStatus(env, invoice.invoiceKey)) !== null
  } catch {
    knownOrder = false
  }
  if (!knownOrder) {
    const headroom = await checkStripeDailyHeadroom(env, new Date(), originalAtomic)
    if (!headroom.ok) return stripeDailyLimitResponse(headroom.orderLimit)
  }

  // Same channel key as invoice-details so both quote surfaces price alike.
  const channel = await resolveTrustedCheckoutChannel(request, `stripe:${url}`, {
    agentBetaSecret: env.CHECKOUT_AGENT_BETA_CHANNEL_SECRET,
    agentBetaFeeBps: env.CHECKOUT_AGENT_BETA_FEE_BPS,
  })
  const pricing = resolveCheckoutPricing(
    originalAtomic,
    invoice.merchantTitle,
    env.CHECKOUT_WEB_FEE_BPS,
    channel?.feeBps,
  )
  const pricingFields = {
    original: formatUsdcAtomic(pricing.originalAtomic),
    serviceFee: formatUsdcAtomic(pricing.serviceFeeAtomic),
    callerPays: formatUsdcAtomic(pricing.callerPaysAtomic),
    feeBps: pricing.feeBps,
    pricingVersion: pricing.pricingVersion,
  }
  const quoteReceipt = await createQuoteReceipt(
    invoice.invoiceKey,
    invoice.stablecoinAmount,
    invoice.merchantTitle,
    env.PAYINVOICE_ADMIN_SECRET,
    Math.floor(Date.now() / 1000),
    { ...pricingFields, client: null, channel: channel?.id ?? null },
  )

  return json(200, {
    ok: true,
    provider: 'stripe_crypto',
    linkId: invoice.invoiceKey,
    merchant: invoice.merchantTitle,
    invoice: {
      amount: invoice.stablecoinAmount,
      currency: 'USD',
      invoiceKey: invoice.invoiceKey,
      state: invoice.state,
      validBefore: invoice.validBefore,
    },
    ...pricingFields,
    invoiceUrl: url,
    title: buildCheckoutTitle(invoice.merchantTitle, pricing),
    currency: 'USD',
    quote: {
      originalAtomicUsdc: pricing.originalAtomic.toString(),
      serviceFeeAtomicUsdc: pricing.serviceFeeAtomic.toString(),
      callerPaysAtomicUsdc: pricing.callerPaysAtomic.toString(),
      feeBps: pricing.feeBps,
      pricingVersion: pricing.pricingVersion,
    },
    quoteReceipt,
  })
}

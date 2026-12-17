/**
 * TRON / TON alpha: make sure the invoice's business order exists.
 *
 * rozo-intents-api settles a matched TRON / TON payment into the
 * merchant_openrouter intents order whose orderId is the invoice id
 * (shared/tron-ton-alpha/settle.ts). The checkout's create-invoice is what
 * normally creates that order, but a payer who goes straight to /tron or /ton
 * never calls it, so the matched payment had nowhere to land
 * (`intents_order_missing`) and the invoice was never paid.
 *
 * The /option route therefore ensures the order exists before it shows any
 * payment instructions. The order is created exactly like create-invoice's
 * default Base USDC order (same appId, orderId, exactIn source amount,
 * settlement destination and priced metadata), so:
 *   - the main checkout reuses it if the payer switches back (one order per
 *     invoice, pendingPricingMatches accepts it), and
 *   - every payment rail lands on the same order: a second paying rail is a
 *     duplicate the intents CAS and the router's per-invoice settling order /
 *     exec gate refuse to credit twice.
 *
 * An order that already exists (any status) is left alone: create-invoice
 * owns its lifecycle, and the alpha settle accepts unpaid, started and
 * expired orders. Lookup failures fail closed (no instructions shown).
 */

import type { NormalizedInvoice } from './invoice-provider'
import type { Env } from '../index'
import { lookupIntentsOrder, OPENROUTER_APP_ID } from './existing-order'
import { AUX_READ_DEADLINE_MS, DEADLINE_HIT, withDeadline } from './xmr-beta-store'
import {
  BASE_USDC_ADDRESS,
  pricingFields,
  ROZO_INTENTS_URL,
  paysOtherThanTier,
  paysRetiredFunder,
  pendingPricingMatches,
  SETTLEMENT_RECEIVER,
} from './create-invoice'
import {
  ALPHA_ORDER_SOURCE,
  FUNDER_ALPHA_KIND,
  coinbaseOrderKind,
  configuredFunderWallets,
  funderTiersEnabled,
  resolveFunder,
  resolvePayingFunder,
} from '../funder-address'
import { buildCheckoutTitle, type CheckoutPricing } from './checkout-web-pricing'
import { withForwardedClientHint } from './client-hint-forward'
import { coinbaseLinkFromId, saveOriginalPaymentLink } from './payment-link-store'
import { deviceIdField } from './device-id-forward'
import type { OrderAttribution } from './order-attribution'

const ORDER_TIMEOUT_MS = 8_000
// Set once the order is known to exist; later polls of the same invoice skip
// the lookup. A cache only: a missing marker just costs one more lookup.
// v2 (2026-10-31): the marker also means the original payment link is in
// checkout_payment_links. Bumped so invoices marked before the link was
// stored get one more lookup, which writes their row.
const ORDER_MARKER_TTL_S = 2 * 24 * 60 * 60

// v3 (2026-11-24 funder rotation): bumped so invoices marked before it are
// looked up once more and an order paying the old funder is refused.
export function alphaOrderMarkerKey(invoiceKey: string): string {
  return `tta:order:v3:${invoiceKey}`
}

function rozoPaymentIdOf(row: unknown): string | null {
  const r = row as Record<string, any> | null | undefined
  const id = r?.id ?? r?.paymentId ?? r?.data?.id
  return typeof id === 'string' && id !== '' ? id : null
}

/**
 * Keep the invoice's original Coinbase link next to its Rozo order (founder
 * 2026-10-31: every checkout order, alpha rails included), through the same
 * helper create-invoice uses. Never throws. Returns false only when a row was
 * due and could not be written, so the caller leaves the marker unset and the
 * next poll retries; rozotest_ ids (no Coinbase link) and a missing binding
 * have nothing to write and return true.
 */
async function storeOriginalLink(env: Env, invoiceKey: string, row: unknown): Promise<boolean> {
  const url = coinbaseLinkFromId(invoiceKey)
  if (!url || !env.COUPON_SECURITY_DB) return true
  const rozoPaymentId = rozoPaymentIdOf(row)
  if (!rozoPaymentId) return false
  return saveOriginalPaymentLink(env, { rozoPaymentId, provider: 'coinbase', orderRef: invoiceKey, url }).catch(() => false)
}

export interface AlphaOrderArgs {
  stripe?: NormalizedInvoice
  invoiceKey: string
  merchant: string
  pricing: CheckoutPricing
  test: boolean
  /** Browser device id, validated by readDeviceId (device-id-forward.ts). Never logged. */
  deviceId?: string | null
  /**
   * Channel attribution, built exactly as create-invoice builds it
   * (order-attribution.ts): `orderAttribution` is the sanitized record written
   * to metadata.attribution, `attributionField` the raw top-level passthrough
   * payment-api files under metadata.internal.attribution. Both are written on
   * create only; an existing order keeps what it was created with.
   */
  orderAttribution?: { attribution?: OrderAttribution }
  attributionField?: { attribution?: Record<string, unknown> }
}

/**
 * The payment-api create body. Pure; mirrors create-invoice's default (Base
 * USDC, exactIn) order. `receiver` is the wallet that will receive and pay
 * this order: resolveFunder(env, tron_ton_alpha, invoice amount).address
 * (flag off: always SETTLEMENT_RECEIVER, the legacy funder, as before).
 */
export function buildAlphaBusinessOrderBody(a: AlphaOrderArgs, receiver: string = SETTLEMENT_RECEIVER): Record<string, unknown> {
  const priced = pricingFields(a.pricing)
  return {
    appId: OPENROUTER_APP_ID,
    orderId: a.invoiceKey,
    type: 'exactIn',
    display: {
      title: buildCheckoutTitle(a.merchant, a.pricing),
      currency: 'USD',
      merchantName: a.merchant,
      merchantDescription: `${a.merchant} via ROZO Checkout`,
    },
    source: {
      chainId: '8453',
      tokenSymbol: 'USDC',
      amount: priced.callerPays,
      tokenAddress: BASE_USDC_ADDRESS,
    },
    destination: {
      chainId: '8453',
      receiverAddress: receiver,
      tokenSymbol: 'USDC',
      tokenAddress: BASE_USDC_ADDRESS,
    },
    ...(a.attributionField ?? {}),
    ...deviceIdField(a.deviceId),
    metadata: {
      ...(a.stripe ? {
        source: 'mpprouter-tron-ton-stripe', invoiceProvider: 'stripe_crypto', invoiceKey: a.stripe.invoiceKey,
        invoiceLockFingerprint: a.stripe.lockFingerprint, merchantAccount: a.stripe.merchantAccount,
        invoiceAmountAtomic: a.stripe.stablecoinAmountAtomic, invoiceCurrency: a.stripe.fiatCurrency,
        settlementChainId: '8453', settlementToken: 'USDC',
      } : { source: ALPHA_ORDER_SOURCE, coinbasePaymentLinkId: a.invoiceKey }),
      ...(a.orderAttribution ?? {}),
      ...priced,
      ...(a.test ? { testMode: true } : {}),
    },
  }
}

export type EnsureAlphaOrderResult =
  | { ok: true; state: 'cached' | 'existing' | 'created' | 'raced' | 'recovered' }
  | {
    ok: false
    reason: 'lookup_failed' | 'create_failed' | 'create_timeout' | 'create_threw' | 'retired_funder' | 'funder_tier' | 'fence_lost'
    upstreamStatus?: number
  }

/** AbortSignal.timeout rejects the fetch with a DOMException named TimeoutError. */
function isTimeoutError(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'TimeoutError'
}

/**
 * A row read back after a create that gave no answer (timeout or thrown
 * fetch) is reused only when it is provably the order this request tried to
 * create: same app and invoice key, a Base USDC source, a Base USDC
 * destination paying exactly the receiver the create sent (whatever the tier
 * flag), and the exact price (pendingPricingMatches: caller-pays amount and
 * pricing tuple, never the retired funder). Anything else, or a row missing
 * those fields, is a mismatch and fails closed.
 */
export function isSameAlphaOrder(row: any, a: AlphaOrderArgs, receiver: string): boolean {
  if (!row || typeof row !== 'object') return false
  if (row.appId !== OPENROUTER_APP_ID || row.orderId !== a.invoiceKey) return false
  const source = row.source
  if (!source || typeof source !== 'object') return false
  if (String(source.chainId) !== '8453' || source.tokenSymbol !== 'USDC') return false
  if (typeof source.amount !== 'string') return false
  const destination = row.destination
  if (!destination || typeof destination !== 'object') return false
  if (String(destination.chainId) !== '8453' || destination.tokenSymbol !== 'USDC') return false
  // A defined expected receiver makes paysOtherThanTier compare it, and a
  // missing receiver on the row is a mismatch.
  return pendingPricingMatches(row, a.pricing, receiver)
}

/**
 * XMR fencing hooks (xmr-beta-store.ts), given only while the caller holds a
 * checkout lease (XMR_BETA_MODE on / draining). Absent: behaviour unchanged.
 */
export interface AlphaWriteFence {
  /** Re-verify the lease right before the order write; false = do not write. */
  beforeWrite: () => Promise<boolean>
  /** The write's outcome is unknown (timeout, thrown fetch, unreadable body). */
  taint: () => void
}

export async function ensureAlphaBusinessOrder(
  env: Env,
  a: AlphaOrderArgs,
  forwardedHint: string | null,
  fetchImpl: typeof fetch = fetch,
  fenced?: AlphaWriteFence,
): Promise<EnsureAlphaOrderResult> {
  // Tiered funders (FUNDER_TIERS_ENABLED only; off = no check, legacy
  // funder). A NEW alpha order is received and paid by the wallet routeFunder
  // picks for kind tron_ton_alpha (phase 2a: T2 below $200, the legacy funder
  // from $200 to the cap); that address is the order's payout destination.
  // A refusal opens nothing.
  const tierOn = funderTiersEnabled(env)
  const alphaFunder = resolveFunder(env, a.stripe ? 'stripe' : FUNDER_ALPHA_KIND, a.pricing.originalAtomic)
  if (!alphaFunder.ok) return { ok: false, reason: 'funder_tier' }
  // Flag on, an EXISTING order (created before this deploy with the legacy
  // destination, or by the main checkout) is settled by the wallet it actually
  // pays out to (resolvePayingFunder, kind by creator), never by one
  // recomputed from the amount; it must be a configured paying wallet,
  // otherwise no instructions lead into it (its settlement would be refused).
  const wrongAlphaReceiver = (row: any) => {
    if (a.stripe) return !pendingPricingMatches(row, a.pricing, alphaFunder.address)
    if (!tierOn) return false
    const receiver = row?.destination?.receiverAddress ?? row?.destination_receiver_address
    return !resolvePayingFunder(env, coinbaseOrderKind(row), a.pricing.originalAtomic, receiver).ok
  }
  // Flag on: a separate marker bound to the paying-wallet configuration the
  // check used, so a marker cached while the flag was off, or before a tier
  // address or the T3 backend changed, cannot skip the check above.
  const walletFingerprint = configuredFunderWallets(env)
    .map((w) => `${w.tier}=${(w.address ?? 'none').toLowerCase()}`)
    .join(',') + `;${env.FUNDER_T3_BACKEND ?? ''}`
  const marker = alphaOrderMarkerKey(a.invoiceKey) + (tierOn ? `:tiers:${walletFingerprint}` : '')
  // Fenced: the cache read gets a deadline (a stalled read counts as a miss).
  const cachedRead = env.MPP_STORE.get(marker).catch(() => null)
  const cachedOrHit = fenced ? await withDeadline(cachedRead, AUX_READ_DEADLINE_MS) : await cachedRead
  const cached = cachedOrHit === DEADLINE_HIT ? null : cachedOrHit
  if (!a.stripe && cached) return { ok: true, state: 'cached' }
  // The order exists: store its link, and cache that only once the link is in.
  // A failed link write never fails the option (the order is what delivery
  // needs); it only costs the next poll one more lookup.
  const mark = async (row: unknown) => {
    if (a.stripe) return
    if (!(await storeOriginalLink(env, a.invoiceKey, row))) return
    await env.MPP_STORE.put(marker, '1', { expirationTtl: ORDER_MARKER_TTL_S }).catch(() => undefined)
  }

  const found = await lookupIntentsOrder(env, OPENROUTER_APP_ID, a.invoiceKey, AbortSignal.timeout(ORDER_TIMEOUT_MS))
  if (found.state === 'error') return { ok: false, reason: 'lookup_failed' }
  if (found.state === 'found') {
    // Pre-rotation (2026-11-24) order: it pays out to the compromised funder,
    // so no TRON / TON instructions may lead into it.
    if (paysRetiredFunder(found.row)) return { ok: false, reason: 'retired_funder' }
    if (wrongAlphaReceiver(found.row)) return { ok: false, reason: 'funder_tier' }
    await mark(found.row)
    return { ok: true, state: 'existing' }
  }

  // Fenced: re-verify the lease immediately before the order write.
  if (fenced && !(await fenced.beforeWrite())) return { ok: false, reason: 'fence_lost' }

  let res: Response
  try {
    res = await fetchImpl(ROZO_INTENTS_URL, {
      method: 'POST',
      headers: withForwardedClientHint(
        { 'content-type': 'application/json', 'X-API-Key': env.ROZO_INTENTS_API_KEY },
        forwardedHint,
      ),
      body: JSON.stringify(buildAlphaBusinessOrderBody(a, alphaFunder.address)),
      signal: AbortSignal.timeout(ORDER_TIMEOUT_MS),
    })
  } catch (e) {
    // No answer (timeout or thrown fetch), but payment-api may still have
    // committed the order (2026-12-07 10:33Z: the create timed out at 8 s
    // while payment-api, starting late, inserted the row a second before).
    // Read it back once; reuse it only when it is provably this order.
    const failure = isTimeoutError(e) ? 'create_timeout' as const : 'create_threw' as const
    // The write may still land upstream: the lease holder must quarantine.
    fenced?.taint()
    const back = await lookupIntentsOrder(env, OPENROUTER_APP_ID, a.invoiceKey, AbortSignal.timeout(ORDER_TIMEOUT_MS))
    if (back.state !== 'found') return { ok: false, reason: failure }
    if (!isSameAlphaOrder(back.row, a, alphaFunder.address) || wrongAlphaReceiver(back.row)) {
      console.warn('[tron-ton-alpha] business order read back after a failed create does not match; not reused', failure)
      return { ok: false, reason: failure }
    }
    // Counted from the logs; recovered requests are not alerted.
    console.warn('[tron-ton-alpha] business order create recovered by lookup', failure)
    await mark(back.row)
    return { ok: true, state: 'recovered' }
  }
  if (res.ok) {
    let created: any = null
    if (fenced) {
      // Fenced: a body that cannot be read leaves the outcome unknown.
      try {
        const t = await res.text()
        try { created = JSON.parse(t) } catch { created = null }
      } catch {
        fenced.taint()
        created = null
      }
    } else {
      created = await res.json().catch(() => null)
    }
    // Flag on: the created order must pay out to the alpha wallet (a missing
    // receiver fails closed). Flag off: unchanged.
    if (tierOn && paysOtherThanTier(created, alphaFunder.expectedFunder)) {
      console.error('[tron-ton-alpha] business order destination is not the alpha funder wallet')
      return { ok: false, reason: 'funder_tier' }
    }
    await mark(created)
    return { ok: true, state: 'created' }
  }
  // A concurrent create (another tab, or the main checkout) took the orderId:
  // the order exists, which is all this needs.
  // Re-read it rather than trusting the 409: payment-api also answers
  // orderIdConflict for a create still in flight that may yet roll back.
  const text = await res.text().catch(() => '')
  if (res.status === 409 && /orderIdConflict/i.test(text)) {
    const again = await lookupIntentsOrder(env, OPENROUTER_APP_ID, a.invoiceKey, AbortSignal.timeout(ORDER_TIMEOUT_MS))
    if (again.state !== 'found') return { ok: false, reason: 'create_failed' }
    if (paysRetiredFunder(again.row)) return { ok: false, reason: 'retired_funder' }
    if (wrongAlphaReceiver(again.row)) return { ok: false, reason: 'funder_tier' }
    await mark(again.row)
    return { ok: true, state: 'raced' }
  }
  console.warn('[tron-ton-alpha] business order create refused', res.status)
  return { ok: false, reason: 'create_failed', upstreamStatus: res.status }
}

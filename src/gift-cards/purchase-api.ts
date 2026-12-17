/**
 * Gift purchase API, ledger side (runs inside the GiftCardLedger Durable
 * Object, pilot mode). Contract: docs/gift-purchase-api.md.
 *
 * New orders live in the same order ledger as the pilot (`o:<id>`) and carry
 * `settlement: "funder"`. Their money path is the Bitrefill funder model:
 *   buyer pays a Rozo Intents exactOut order (appId merchant_openrouter, the
 *   funder wallet resolveFunder(env, 'bitrefill', ...) selects, tier T3B)
 *   -> Intents pays out Base USDC (invoice + BITREFILL_FEE_BPS) to the funder
 *   -> the existing settle handler (bitrefill-settle.ts) pays the Bitrefill
 *      invoice once through pay-invoice -> supplier delivery -> owner claim.
 * Orders without `settlement` are legacy pilot orders: this module never
 * reads or advances them, and the legacy code never advances these.
 *
 * Safety rules (numbers refer to the design brief, item 7):
 *  - funderPrecheck() before any eligibility call, slot, invoice or Intents
 *    call (quote: indicative; order: 503 PURCHASE_PAUSED).
 *  - `managed-invoice:<id>` is written in the same transaction as the order,
 *    before the in-process funder create; the public create-invoice and the
 *    settle permission check ask for it (managed-invoice.ts).
 *  - The Intents create POST is sent at most once per order (createAttempted
 *    in the order transaction); afterwards only read-only lookups by the
 *    original orderId.
 *  - After create: model must be "funder" and the READ order must pay out to
 *    the selected funder for invoice + fee; otherwise manual review and no
 *    payment instructions.
 *  - Underpaid, late, mismatched or unsettleable orders go to manual review
 *    (shown as review_required): procurement frozen, funds stay recorded, no
 *    reopen and no top-up.
 */
import { StrKey } from '@stellar/stellar-sdk'
import { passkeyClaimConfig } from './passkey-claim'
import { admitNewGiftOrder, publicGiftOrders, publicOrderLimitReached } from './public-orders'
import { SOLANA_STABLE_MINTS } from '../routes/native-sources'
import { hash, type GiftEnv } from './auth'
import { type ApprovedProduct, type DetailDiag, parseProductPackages, readBitrefillProductJson, type ProductDetail } from './bitrefill-catalog'
import { accountRefusal, supplierAccountFor, supplierAccounts, supplierKey, type SupplierAccount } from './supplier-account'
import { BitrefillInvoiceDataError, BitrefillRefusedError, type BitrefillProductSelection } from './bitrefill-procure'
import {
  INTENTS_EXPIRED, INTENTS_PAID_OUT, INTENTS_PAYIN_DETECTED, INTENTS_PENDING, INTENTS_RETURNED,
  pilotConfig, type PilotInvoice, type PilotSupplier,
} from './pilot'
import { catalogProducts, catalogPublic, funderPrecheck, giftLightningOffered, giftShortfallBps, giftZecMarked, giftXlmOpen, giftXlmRequested, giftZecOffered, giftZecOpen, purchaseProductIds } from './purchase-config'
import {
  DELEGATION_RATE_LIMIT, DELEGATION_RATE_WINDOW_MS, createDelegation, delegationView, listDelegations,
  parseDelegationBody, resolveDelegation, revokeDelegation, type DelegationRecord, type DelegationScope,
} from './delegations'
import { computeServiceFeeAtomic, formatUsdcAtomic, parseUsdcAtomic } from '../routes/checkout-web-pricing'
import { BITREFILL_FEE_BPS, bitrefillFrozenPricingOk, bitrefillReceiverRefusal, readBitrefillFacts } from '../routes/bitrefill-binding'
import { STABLE_SOURCES, XLM_KEY, ZEC_KEY, XLM_MAX_USD, parseNativeSources, supportedSources, isBtcOnchain, isNativeSymbol, isOpenRouterOnlyNativeSource, isStellarXlm } from '../routes/native-sources'
import { MANAGED_INTERNAL_HEADER, giftManagedMarker } from './managed-invoice'
import { ALPHA_MIN_ATOMIC, ALPHA_MIN_PAY_WINDOW_MS, ALPHA_SEEN_GRACE_MS, ALPHA_SETTLE_MARGIN_MS, alphaCoin, alphaNetworkFee, alphaOffered, alphaOpen, alphaReceived, alphaShortfall, GIFT_TRON_HELD_MAX, holdTron, openAlphaPayment, tronBuyerFull, tronFull } from './alpha-coins'
import {
  COUNTRIES, OPEN_CATALOG_DAILY_PAGES, OPEN_CATALOG_RETRY_MS, OPEN_CATALOG_TTL_MS, OPEN_DETAIL_DAILY_LIMIT, OPEN_RECHECK_DAILY_LIMIT,
  admitOpenProduct, markCountryTried, openCatalogDenylist, openCatalogEnabled, readCountryCache, readCountryCatalog, readExcludedIds,
  writeCountryCache, type OpenItem, type RefreshDiag } from './open-catalog'
import { canonicalFace, checkFaceAmount, clipRange, customAmountEnabled, type FaceRange } from './custom-amount'

const OPENROUTER_APP_ID = 'merchant_openrouter'
const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const CELO_CHAIN = '42220'
/** Bitrefill invoice expiry minus this = latest buyer payment (pilot value). */
export const PURCHASE_SETTLEMENT_MARGIN_MS = 10 * 60_000
/** A quote is payable only with at least this much pay window left. */
export const PURCHASE_MIN_PAY_WINDOW_MS = 5 * 60_000
export const PURCHASE_QUOTE_TTL_MS = 15 * 60_000
/** Open (unordered) supplier invoices per buyer. */
export const PURCHASE_MAX_OPEN_INVOICES_PER_BUYER = 2
/** Supplier invoice creations per buyer per hour, and per ledger per UTC day. */
export const PURCHASE_INVOICE_RATE_PER_HOUR = 10
export const PURCHASE_INVOICE_RATE_PER_DAY = 100
/** After the single create POST, read-only lookups for this long before manual review. */
/** Paid without a card for this long: ops are told (founder 2026-12-17: 5 minutes). */
export const LATE_CARD_MS = 5 * 60_000
const OPEN_RECOVERY_MS = 15 * 60_000
const EVIDENCE_TIMEOUT_MS = 15 * 60_000
const POLL_MIN_INTERVAL_MS = 10_000
const CATALOG_TTL_MS = 5 * 60_000
const CATALOG_DAILY_LIMIT = 500
/** Every pinned card is read at least this often even when nobody looks at it, so a refused card is noticed. */
export const PINNED_SWEEP_MS = 3 * 3_600_000
/** A failed check is repeated after this long before anyone is told. */
const PINNED_RETRY_MS = 6 * 60_000
const PINNED_SWEEP_DAILY_LIMIT = 600
/** Refused card messages per UTC day: a dead supplier account must not send one per card. */
const REFUSED_TELL_DAILY_LIMIT = 5
const ALARM_BATCH = 20
const CLAIM_WINDOW_MS = 7 * 86_400_000
const BITREFILL_MAX_USDC_ATOMIC = 1050_000_000n

// ── Types ────────────────────────────────────────────────────────────────────
// merchant_openrouter uses the Intents mainnet bridge for Stellar contract pay-ins.
const STELLAR_BRIDGE_CONTRACT = 'CAQPKW5AUPEA4C7OERZRUCBWT5RZDSETO4PR5REVRC5MT4CF3PBSKXQC'
type Source = { chainId: string; tokenSymbol: string; intent?: 'stellar_payin_contracts'; stellarWallet?: true }
type Pricing = { supplier: string; fee: string; fee_bps: number; total: string }
type Attempt = {
  id: string; owner: string; wallet: string; product_id: string; package_id: string; face: string; face_currency: string
  selection: BitrefillProductSelection; state: 'attempting' | 'created' | 'failed' | 'unknown' | 'released'
  invoice?: PilotInvoice; order_id?: string; created: number
  /** Custom face amount (no package; package_id is ''). Absent on package attempts and on every record before 2026-12-15. */
  custom?: true
}
type Quote = {
  quote_id: string; owner: string; attempt: string; product_id: string; package_id: string
  face: { amount: string; currency: string }; source: Source; pricing: Pricing; invoice_id: string; invoice_amount: string
  pay_by: number; expires_at: number; funder: string
  /** Open catalog products only: what the buyer was shown (rechecked at order time). */
  open?: { country: string; currency: string; name: string }
  /** Custom face amount: face.amount is the card value, package_id is ''. */
  custom?: true
}
export type PaymentInstructions = { rozoPaymentId: string; chainId: string; tokenSymbol: string; tokenAddress: string; amount: string; receiverAddress: string; memo?: string; receiverAddressContract?: string; receiverMemoContract?: string; decimals?: number }
export type FunderOrder = {
  dedicatedStellar?: true // Persist the requested mode across recovery. Legacy orders keep their memo.
  settlement: 'funder'; order_id: string; owner: string; wallet: string; created: number; changed: number; state: string
  claim_mode: 'passkey' | 'guest'; claim_keys: []; guest_ack_hash?: string; quote_id: string
  product: { product_id: string; brand: string; country: string; face_currency: string; face_amount: string; package_id: string; custom?: true }
  selection: BitrefillProductSelection; invoice: PilotInvoice; pricing: Pricing; source: Source; funder: string
  intents_order_id: string; createAttempted: true; createAttemptedAt: number
  rozo_payment_id?: string; payment?: PaymentInstructions; pay_by?: number
  funding_verified?: boolean; paid_amount?: string
  payout?: { status: 'none' | 'started' | 'completed'; tx_hash?: string }
  supplier_settlement?: 'none' | 'paying' | 'paid' | 'unknown'
  openai_confirmed?: true
  case_reason?: string; reconcile_stage?: 'payment_open' | 'settlement' | 'delivery'
  evidence_since?: number
  /** When the payment was confirmed, and when ops were told that the card is late (once). */
  paid_seen?: number
  late_told?: number
  // ZEC only: last moment a confirmation is accepted (pay_by is the last moment
  // to send), the smallest amount upstream settles, and a payment seen but not
  // confirmed yet.
  settle_by?: number; min_amount?: string; payin_seen?: boolean
  /** TRON and TON: added to the total on the paying side (USD). */
  network_fee?: string
  delivery?: { iv: number[]; cipher: number[] }; claim_until?: number; claim_acknowledged?: boolean; passkey_ack_hash?: string
}
export type Ctx = { kind: 'jws' | 'guest' | 'delegation' | 'anon'; guestDigest?: string; owner: string; wallet: string; delegation?: DelegationRecord }

export interface PurchaseHost {
  store: DurableObjectStorage
  env: GiftEnv
  authorizedBinding(owner: string, publicPurchase?: boolean): Promise<{ wallet: string; generation: string } | null>
  slotFull(tx: DurableObjectStorage): Promise<boolean>
  releaseSlot(tx: DurableObjectStorage, id: string): Promise<void>
  supplier(): PilotSupplier
  contentKey(): Promise<CryptoKey>
}

// ── Helpers ──────────────────────────────────────────────────────────────────
const now = () => Date.now()
const iso = (t: number) => new Date(t).toISOString()
const HEADERS = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'" }
export const pjson = (b: unknown, status = 200, extra: Record<string, string> = {}) => Response.json(b, { status, headers: { ...HEADERS, ...extra } })
export const perr = (status: number, error: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) => pjson({ error, ...extra }, status, headers)
const BRAND_LABEL: Record<string, string> = { OPENAI: 'OpenAI (US only)', NETFLIX: 'Netflix', STEAM: 'Steam', GRABFOOD: 'GrabFood' }
const brandLabel = (p: ApprovedProduct) => p.brand === 'OPEN' ? (p.display ?? p.product_id) : (BRAND_LABEL[p.brand] ?? p.brand)
const openProductOf = (i: OpenItem): ApprovedProduct => ({ brand: 'OPEN', billing_country: i.country, face_currency: i.currency, product_id: i.id, display: i.name })
/** Open catalog page size (GET /v1/catalog limit). */
const OPEN_PAGE_DEFAULT = 50, OPEN_PAGE_MAX = 100
const allowlisted = (env: GiftEnv, wallet: string) => !!wallet && env.GIFT_PILOT_WALLETS?.split(',').map(x => x.trim()).includes(wallet) === true
/**
 * Exact decimal at 18 fractional digits (BigInt, never floats). Source amounts
 * can be native or Lightning coins with 8 to 18 decimals, beyond the 7-place
 * toScaled7 the legacy pilot uses. null = not a plain decimal.
 */
export function exactDecimal(v: unknown): bigint | null {
  if (typeof v === 'number') { if (!Number.isFinite(v) || v < 0) return null; v = String(v) }
  if (typeof v !== 'string') return null
  const m = /^(0|[1-9]\d{0,29})(?:\.(\d{1,18}))?$/.exec(v)
  return m ? BigInt(m[1]) * 10n ** 18n + BigInt((m[2] ?? '').padEnd(18, '0')) : null
}
export function decimalString(n: bigint): string {
  const whole = n / 10n ** 18n, frac = (n % 10n ** 18n).toString().padStart(18, '0').replace(/0+$/, '')
  return frac ? whole + '.' + frac : String(whole)
}
/**
 * The pay fields of a Lightning order. Upstream sends the invoice as
 * source.lnInvoice (receiverAddress is empty) and source.amount in sats. The
 * invoice must be for mainnet and carry exactly that amount; null otherwise.
 */
export function lightningPayment(src: any): { invoice: string; btc: string } | null {
  const invoice = typeof src?.lnInvoice === 'string' ? src.lnInvoice.toLowerCase() : ''
  const m = /^lnbc(\d{1,12})([munp]?)1[02-9ac-hj-np-z]{50,2000}$/.exec(invoice)
  if (!m || src.amountUnit !== 'sats' || typeof src.amount !== 'string' || !/^[1-9]\d{0,11}$/.test(src.amount)) return null
  // Tenths of a millisatoshi, so the pico unit stays whole. 1 BTC = 1e12 of them.
  const unit = { '': 10n ** 12n, m: 10n ** 9n, u: 10n ** 6n, n: 10n ** 3n, p: 1n }[m[2] as 'm']
  return BigInt(m[1]) * unit === BigInt(src.amount) * 10_000n ? { invoice, btc: decimalString(BigInt(src.amount) * 10n ** 10n) } : null
}
function solanaDecimals(symbol: string, mint: unknown): number | undefined {
  if (symbol === 'SOL' && mint === 'native') return 9
  if ((symbol === 'USDT' || symbol === 'USDC') && mint === SOLANA_STABLE_MINTS[symbol]) return 6
  return undefined
}
const same = (a: unknown, b: string) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase()
const absent = (v: unknown) => v === undefined || v === null || v === ''

/** Open native coins for a gift purchase: NATIVE_SOURCES, plus the coins this request is offered. */
type Offer = { xlm: boolean; zec: boolean; ln: boolean; alpha?: readonly { chainId: string; tokenSymbol: string }[] }
const giftNatives = (env: { NATIVE_SOURCES?: string }, offer: Offer) => {
  const out = parseNativeSources(env.NATIVE_SOURCES)
  if (offer.xlm) out.add(XLM_KEY)
  if (offer.zec) out.add(ZEC_KEY)
  return out
}
/** Sources this merchant accepts: the funder model's restrictions (no Celo, on-chain BTC, OpenRouter-only LTC / DOGE / BCH; ZEC only while offered). */
export function allowedSources(env: GiftEnv & { NATIVE_SOURCES?: string }, offer: Offer = { xlm: false, zec: false, ln: false }): Record<string, string[]> {
  const all = supportedSources(STABLE_SOURCES, giftNatives(env, offer))
  const out: Record<string, string[]> = {}
  for (const [chain, tokens] of Object.entries(all)) {
    if (chain === CELO_CHAIN) continue
    const t = tokens.filter(s => (s !== 'ZEC' || offer.zec) && !isBtcOnchain(chain, s) && !isOpenRouterOnlyNativeSource(chain, s))
    if (t.length) out[chain] = t
  }
  if (offer.ln) out.lightning = ['BTC']
  for (const c of offer.alpha ?? []) (out[c.chainId] ??= []).push(c.tokenSymbol)
  return out
}

// A fee added to the transfer amount cannot be passed off as a wallet gas payment.
function faceValueOffer(offer: Offer): Offer {
  return { ...offer, alpha: offer.alpha?.filter(s => { const c = alphaCoin(s); return c && c.feeBps === 0n && c.minFee === 0n }) }
}

/** A TRON or TON payment is booked on an ordinary Base USDC order. */
const ALPHA_ORDER_SOURCE = { chainId: '8453', tokenSymbol: 'USDC' }
const isZec = (s: { chainId: string; tokenSymbol: string }) => s.chainId === '9133' && s.tokenSymbol.toUpperCase() === 'ZEC'
/** Time a fresh ZEC quote must stay orderable before its bill gets too short. */
const ZEC_ORDER_WINDOW_MS = 5 * 60_000
/** A ZEC payment sent right before pay_by shows up a little later: say wait, not requote, for this long. */
const ZEC_SEEN_GRACE_MS = 3 * 60_000
/** The custody rail refuses less than 5 USD; say so before an order exists. */
const ZEC_MIN_ATOMIC = 5_000_000n
/** The smallest ZEC amount a card is delivered for: upstream's stated tolerance, never more than 2% below the shown amount (upstream allows about 1 USD, 5% of a 20 USD card). */
export function zecMinAmount(row: any): string | undefined {
  const want = exactDecimal(row?.source?.amount), least = exactDecimal(row?.source?.minAcceptedAmount)
  if (want === null || least === null || least <= 0n || least > want) return undefined
  const floor = (want * 98n + 99n) / 100n
  return decimalString(least > floor ? least : floor)
}

/** Buyer-visible stages from the order record (four separately evidenced stages). */
export function orderStages(o: FunderOrder, t = now()) {
  const review = o.state === 'manual_review'
  const payment_status = o.funding_verified ? 'received'
    : review ? 'review_required'
      : ['expired', 'cancelled'].includes(o.state) ? 'expired' : 'awaiting_funds'
  const ready = o.state === 'ready' || (o.state === 'claimed' && !!o.delivery && !!o.claim_until && o.claim_until > t && !o.claim_acknowledged)
  const fulfillment_status = review ? 'review_required'
    : ready ? 'ready_to_claim'
      : o.state === 'claimed' ? 'completed'
        : ['payment_received', 'supplier_paid'].includes(o.state) ? 'processing'
          : ['closed', 'refund_review'].includes(o.state) ? 'review_required' : 'pending'
  return { payment_status, fulfillment_status, ready }
}

// ── The ledger-side API ──────────────────────────────────────────────────────
export class PurchaseLedger {
  private inflight = new Map<string, Promise<Attempt | null>>()
  constructor(private host: PurchaseHost) {}
  private get store() { return this.host.store }
  private get env() { return this.host.env }

  /** Internal managed-invoice check / attest (no HTTP route reaches it). */
  async internal(req: Request): Promise<Response> {
    const url = new URL(req.url), m = url.pathname.match(/^\/__purchase-internal\/(check|attest)\/([a-z0-9_-]{1,128})$/)
    const kind = req.headers.get(MANAGED_INTERNAL_HEADER)
    if (!m || kind !== m[1] || req.method !== 'POST') return perr(404, 'NOT_FOUND')
    const rec = await this.store.get<{ order_id: string; owner: string }>('managed-invoice:' + m[2])
    if (kind === 'check') return pjson({ managed: !!rec })
    if (!rec) return pjson({ managed: false, permitted: false })
    // The attested ledger order must be the one named by the Intents order marker.
    if (url.searchParams.get('order') !== rec.order_id) return pjson({ managed: true, permitted: false, reason: 'MARKER_MISMATCH' })
    let o = await this.store.get<FunderOrder>('o:' + rec.order_id)
    if (!o || o.settlement !== 'funder' || o.invoice.invoice_id !== m[2]) return pjson({ managed: true, permitted: false, reason: 'ORDER_MISSING' })
    const rozo = url.searchParams.get('rozo')
    // Refresh the payin evaluation first: lateness and underpayment are
    // decided here, before the settle path may pay anything.
    if (['awaiting_payment', 'expired'].includes(o.state)) {
      try { await this.refreshPayment(o) } catch { /* attest from what is recorded */ }
      o = (await this.store.get<FunderOrder>('o:' + rec.order_id))!
    }
    const permitted = o.state === 'payment_received' && o.funding_verified === true && !o.case_reason &&
      !!o.rozo_payment_id && (!rozo || rozo === o.rozo_payment_id) && Date.parse(o.invoice.expires_at) > now()
    // reason: a fixed code for the operator alert (never buyer data).
    return pjson({ managed: true, permitted, ...!permitted && { reason: o.case_reason ?? (o.funding_verified ? 'STATE_' + o.state.toUpperCase() : 'PAYIN_NOT_VERIFIED') } })
  }

  /** Authenticated purchase routes. `route` is the path after /__purchase. */
  async handle(req: Request, route: string): Promise<Response> {
    const ctx = await this.context(req)
    if (ctx instanceof Response) return ctx
    const method = req.method
    let body: Record<string, unknown> = {}
    if (method === 'POST' || method === 'DELETE') {
      const raw = await req.text()
      if (raw) {
        try { body = JSON.parse(raw) } catch { return perr(422, 'INPUT_REQUIRED', { fields: ['body'] }) }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return perr(422, 'INPUT_REQUIRED', { fields: ['body'] })
      }
    }
    const url = new URL(req.url)
    if (route === '/catalog' && method === 'GET') return this.scoped(ctx, 'catalog', () => this.catalog(ctx, url.searchParams))
    const detail = route.match(/^\/catalog\/([a-z0-9][a-z0-9_-]{0,127})$/)
    if (detail && method === 'GET') return this.scoped(ctx, 'catalog', () => this.catalogDetail(ctx, detail[1], this.offer(url)))
    if (ctx.kind === 'anon') return perr(401, 'UNAUTHENTICATED')
    if (route === '/quotes' && method === 'POST') return this.scoped(ctx, 'quote', () => this.quote(ctx, body, this.offer(url)))
    if (route === '/orders' && method === 'POST') return this.scoped(ctx, 'order:create', () => this.createOrder(ctx, req.headers.get('idempotency-key') ?? '', body))
    if (route === '/orders' && method === 'GET') return this.scoped(ctx, 'order:read', () => this.listOrders(ctx))
    const one = route.match(/^\/orders\/([a-f0-9-]{36})$/)
    if (one && method === 'GET') return this.scoped(ctx, 'order:read', () => this.readOrder(ctx, one[1]))
    const guestClaim = route.match(/^\/orders\/([a-f0-9-]{36})\/guest-claim(\/ack)?$/)
    if (guestClaim && method === 'POST') return this.guestClaim(ctx, guestClaim[1], !!guestClaim[2], body)
    // Delegation management: per-request JWS from the verified web session only.
    if (route === '/buyer/delegations' || route.startsWith('/buyer/delegations/')) {
      if (ctx.kind !== 'jws') return perr(404, 'NOT_FOUND')
      return this.delegations(ctx, method, route, body)
    }
    return perr(404, 'NOT_FOUND')
  }

  private async scoped(ctx: Ctx, scope: DelegationScope, fn: () => Promise<Response>) {
    if (ctx.kind === 'delegation' && !ctx.delegation!.scopes.includes(scope)) return perr(404, 'NOT_FOUND')
    return fn()
  }

  /** Resolve the credential forwarded by purchase-route.ts. */
  private async context(req: Request): Promise<Ctx | Response> {
    const kind = req.headers.get('x-p-cred')
    if (kind === 'anon') return { kind: 'anon', owner: '', wallet: '' }
    if (kind === 'jws' || kind === 'guest') {
      const owner = req.headers.get('x-p-owner') ?? '', wallet = req.headers.get('x-p-wallet') ?? ''
      const jti = req.headers.get('x-p-jti') ?? '', exp = Number(req.headers.get('x-p-exp'))
      if (!owner) return perr(401, 'UNAUTHENTICATED')
      let guestCtx: Ctx | undefined
      if (kind === 'guest') {
        const guestDigest = req.headers.get('x-p-guest') ?? ''
        if (!/^[a-f0-9]{64}$/.test(guestDigest) || wallet) return perr(401, 'UNAUTHENTICATED')
        guestCtx = { kind, owner, guestDigest, wallet: '' }
        // Reject uninvited fresh visitors before recording replay nonces.
        // Past purchasers retain access to their own private delivery.
        if (!this.guestAdmitted(guestCtx) && !(await this.store.get<string[]>('purchase-orders:' + owner))?.length)
          return perr(404, 'NOT_FOUND')
      }
      const consumed = await this.store.transaction(async tx => {
        if (!jti || !Number.isFinite(exp) || exp < Math.floor(now() / 1000) || await tx.get('jti:' + jti)) return false
        await tx.put('jti:' + jti, exp + 5)
        return true
      })
      if (!consumed) return perr(401, 'UNAUTHENTICATED')
      if (guestCtx) return guestCtx
      // Same rule as the legacy routes: a present wallet claim must match
      // the owner's permanently pinned wallet hash.
      const pinned = await this.store.get<string>('owner-wallet:' + owner)
      if (wallet && pinned && pinned !== wallet) return perr(401, 'UNAUTHENTICATED')
      return { kind: 'jws', owner, wallet: wallet || pinned || '' }
    }
    if (kind === 'delegation') {
      const h = req.headers.get('x-p-dlg') ?? ''
      const t = now()
      const result = await this.store.transaction(async tx => {
        const rec = await resolveDelegation(tx as unknown as DurableObjectStorage, h, t)
        if (!rec) return null
        const key = 'dlg-rate:' + rec.id, w = Math.floor(t / DELEGATION_RATE_WINDOW_MS), cur = await tx.get<{ w: number; n: number }>(key)
        const n = cur?.w === w ? cur.n : 0
        if (n >= DELEGATION_RATE_LIMIT) return 'rate' as const
        await tx.put(key, { w, n: n + 1 })
        return rec
      })
      if (result === 'rate') return perr(429, 'RATE_LIMITED', {}, { 'Retry-After': String(Math.ceil(DELEGATION_RATE_WINDOW_MS / 1000)) })
      if (!result) return perr(401, 'UNAUTHENTICATED')
      // A delegation is only as eligible as its buyer, for EVERY operation
      // including reads: the bound wallet must still be the owner's pinned
      // wallet and on GIFT_PILOT_WALLETS right now. (Web-session JWS reads stay
      // allowed after revocation, as in the legacy pilot.)
      const pinned = await this.store.get<string>('owner-wallet:' + result.owner)
      if (!pinned || pinned !== result.wallet || !allowlisted(this.env, result.wallet)) return perr(401, 'UNAUTHENTICATED')
      return { kind: 'delegation', owner: result.owner, wallet: result.wallet, delegation: result }
    }
    return perr(401, 'UNAUTHENTICATED')
  }

  /**
   * Purchase eligibility (new quote / new order). JWS: the existing gate,
   * authorizedBinding (allowlist + live session authority). Delegation: the
   * session authority cannot be asked (no session behind a CLI), so it is
   * replaced by: the delegation was created under an authorized binding, is
   * unexpired and unrevoked, its wallet is the owner's pinned wallet and is on
   * GIFT_PILOT_WALLETS right now.
   */
  private guestAdmitted(ctx: Ctx): boolean {
    return ctx.kind === 'guest' && !!ctx.guestDigest &&
      (publicGiftOrders(this.env) || this.env.GIFT_PILOT_GUEST_DIGESTS?.split(',').some(digest => digest.trim() === ctx.guestDigest) === true)
  }
  private async eligibleBuyer(ctx: Ctx): Promise<{ wallet: string; generation?: string } | null> {
    if (ctx.kind === 'guest') return this.guestAdmitted(ctx) ? { wallet: '' } : null
    if (ctx.kind === 'jws') return this.host.authorizedBinding(ctx.owner, true)
    if (ctx.kind === 'delegation') {
      const pinned = await this.store.get<string>('owner-wallet:' + ctx.owner)
      return pinned && pinned === ctx.wallet && allowlisted(this.env, ctx.wallet) ? { wallet: ctx.wallet } : null
    }
    return null
  }

  // ── Catalog ────────────────────────────────────────────────────────────────
  private buyable(p: ApprovedProduct): boolean {
    return this.purchasable(p) && funderPrecheck(this.env, 1n).ok
  }
  /** Pinned: GIFT_PURCHASE_PRODUCTS. Open catalog: the switch (pinned rules win for pinned ids). */
  private purchasable(p: ApprovedProduct): boolean {
    if (p.product_id === 'openai-usa' && this.env.GIFT_OPENAI_US_APPROVED !== 'true') return false
    return p.brand === 'OPEN' ? openCatalogEnabled(this.env) && !openCatalogDenylist(this.env).has(p.product_id) : purchaseProductIds(this.env).has(p.product_id)
  }
  private async catalogAllowed(ctx: Ctx): Promise<Response | null> {
    if (ctx.kind === 'anon') return catalogPublic(this.env) ? null : perr(401, 'UNAUTHENTICATED')
    // Same gate as the legacy catalog read (an eligible buyer).
    return await this.eligibleBuyer(ctx) ? null : perr(404, 'NOT_FOUND')
  }
  /** Live product detail, cached CATALOG_TTL_MS, bounded per UTC day. null = unknown. */
  private detailFlights = new Map<string, Promise<{ detail: ProductDetail; observed: number } | null>>()
  private async detail(p: ApprovedProduct, cachedOnly = false): Promise<{ detail: ProductDetail; observed: number } | null> {
    const r = await this.rawDetail(p, cachedOnly)
    return r && { detail: this.view(r.detail), observed: r.observed }
  }
  /**
   * The detail as this deployment sells it. Stored details carry the
   * supplier range; with custom amounts off it is removed and a range-only
   * product reads as sold out (exactly the result before custom amounts).
   */
  private view(d: ProductDetail): ProductDetail {
    if (customAmountEnabled(this.env)) return d
    if (d.range === undefined) return d
    return { status: d.packages.length ? 'available' : 'sold_out', packages: d.packages }
  }
  /**
   * The range a buyer may order from (custom amounts on only): the supplier
   * range clipped to the USD face cap for USD cards. Non-USD cards are bounded
   * by the USDC invoice caps after pricing, as packages are today.
   */
  private offeredRange(p: ApprovedProduct, d: ProductDetail): FaceRange | null {
    if (!customAmountEnabled(this.env) || p.brand === 'GRABFOOD' || !d.range) return null
    if (p.face_currency !== 'USD') return clipRange(d.range, p.face_currency)
    const cap = pilotConfig(this.env)?.maxFaceAtomic
    return cap === undefined ? null : clipRange(d.range, p.face_currency, cap)
  }
  /** A custom face amount still valid on a fresh detail: on the offered grid, or equal to an in-stock package. */
  private customStillValid(p: ApprovedProduct, d: ProductDetail, face: string): boolean {
    return checkFaceAmount(face, this.offeredRange(p, d), p.face_currency).ok || d.packages.some(x => x.face_amount === face)
  }
  private async rawDetail(p: ApprovedProduct, cachedOnly = false): Promise<{ detail: ProductDetail; observed: number } | null> {
    const key = 'pcat-detail:' + p.brand + ':' + p.billing_country + ':' + p.product_id
    const cached = await this.store.get<{ detail: ProductDetail | null; observed: number }>(key)
    if (cachedOnly || (cached && cached.observed + CATALOG_TTL_MS > now())) return cached?.detail ? { detail: cached.detail, observed: cached.observed } : null
    if (p.brand === 'OPEN' && !openCatalogEnabled(this.env)) return null
    // Concurrent identical lookups share one upstream call.
    const flying = this.detailFlights.get(key)
    if (flying) return flying
    const run = this.readDetail(p, key, cached)
    this.detailFlights.set(key, run)
    try { return await run } finally { if (this.detailFlights.get(key) === run) this.detailFlights.delete(key) }
  }
  /** Order-time recheck of a pinned product for a custom amount: a fresh read within its own daily recheck budget, never the cache. */
  private async freshPinnedDetail(p: ApprovedProduct): Promise<ProductDetail | null> {
    const key = 'pcat-detail:' + p.brand + ':' + p.billing_country + ':' + p.product_id
    const r = await this.readDetail(p, key, undefined, true)
    return r ? this.view(r.detail) : null
  }
  private async readDetail(p: ApprovedProduct, key: string, cached: { detail: ProductDetail | null; observed: number } | undefined, orderRecheck = false, sweep = false) {
    // Open catalog products have their own daily budget, so anonymous browsing
    // of dynamic products can never starve the pinned products' budget.
    // Order-time rechecks have their own budget too: catalog browsing must
    // never make a payable custom amount quote unorderable for the day.
    const admit = () => sweep ? this.spend('pcat-sweep-rate:', PINNED_SWEEP_DAILY_LIMIT)
      : orderRecheck ? this.spend('pcat-recheck-rate:', OPEN_RECHECK_DAILY_LIMIT)
        : p.brand === 'OPEN' ? this.spend('ocat-detail-rate:', OPEN_DETAIL_DAILY_LIMIT) : this.spend('pcat-rate:', CATALOG_DAILY_LIMIT)
    if (!await admit()) {
      console.log('[gift-detail] refused ' + JSON.stringify({ product_id: p.product_id, reason: 'budget' }))
      return cached?.detail ? { detail: cached.detail, observed: cached.observed } : null
    }
    let detail: ProductDetail | null = null, account: SupplierAccount | undefined, diag: DetailDiag = {}, firstRefusal: string | undefined
    const accounts = supplierAccounts(this.env, p.product_id)
    for (const [i, a] of accounts.entries()) {
      if (i > 0 && !await admit()) break
      account = a; diag = {}
      try {
        const json = await readBitrefillProductJson(supplierKey(this.env, a), p.product_id, fetch, diag)
        detail = parseProductPackages(json, p, true, diag)
        if (p.brand === 'OPEN' && !this.openBrowseAdmitted(json, p)) { detail = null; diag.reason ??= 'open_browse' }
      } catch { detail = null; diag.reason ??= 'other' }
      // Product id and a fixed reason code only: no body, key or headers.
      if (!detail) console.log('[gift-detail] refused ' + JSON.stringify({ product_id: p.product_id, reason: diag.reason ?? 'unknown', ...a && { account: a } }))
      if (detail || !accountRefusal(diag.reason)) break
      firstRefusal ??= diag.reason
    }
    if (detail && firstRefusal) await this.tellFallback(p, firstRefusal)
    const observed = now()
    // The account that described the card also sells it (openInvoice).
    await this.store.put(key, { detail, observed, ...detail && account && { account } })
    if (p.brand !== 'OPEN') await this.watchPinned(p, detail ? null : diag.reason ?? 'unknown')
    return detail ? { detail, observed } : null
  }
  /**
   * A card we advertise that the supplier refuses: tell ops on the second failed read in a row (reads are at least
   * CATALOG_TTL_MS apart when browsing), once, and once more when it reads again. openai-usa was refused for a day
   * with only a log line (2026-12-16).
   */
  private async watchPinned(p: ApprovedProduct, reason: string | null) {
    const key = 'pcat-watch:' + p.product_id, t = now()
    const text = await this.store.transaction(async tx => {
      const was = await tx.get<{ n: number; since: number; told: boolean }>(key)
      if (!reason) {
        if (was) await tx.delete(key)
        return was?.told ? `Gift card ${p.product_id} can be read from the supplier again. It was refused since ${iso(was.since)}.` : ''
      }
      const n = (was?.n ?? 0) + 1, since = was?.since ?? t, day = 'pcat-tell:' + iso(t).slice(0, 10), sent = await tx.get<number>(day) ?? 0
      // Out of messages today: told stays false, so a card still refused is reported tomorrow.
      const tell = !was?.told && n >= 2 && sent < REFUSED_TELL_DAILY_LIMIT
      if (tell) await tx.put(day, sent + 1)
      await tx.put(key, { n, since, told: !!was?.told || tell })
      return tell ? `⚠️ Gift card ${p.product_id} cannot be sold: the supplier refuses to describe it (${reason}), ${n} reads in a row since ${iso(since)}.\nBuyers cannot get a price. No paid order is affected by this message.${sent + 1 === REFUSED_TELL_DAILY_LIMIT ? '\nMore cards may be affected: this is the last such message today.' : ''}` : ''
    })
    // Not awaited: the buyer's request must not wait for it. It never throws.
    if (text) void this.tell(text)
  }
  /** The first account refused a card and the second one served it: one message per UTC day, whatever the card. */
  private async tellFallback(p: ApprovedProduct, reason: string) {
    console.log('[gift-supplier] fallback ' + JSON.stringify({ product_id: p.product_id, reason }))
    if (await this.spend('supplier-fallback-tell:', 1)) void this.tell(`⚠️ The first Bitrefill account refuses ${p.product_id} (${reason}). The second account serves it instead.\nBuyers are not affected. Check the first account. This is the only such message today.`)
  }
  /**
   * Alarm: reads every pinned card about once per PINNED_SWEEP_MS, one per run.
   * watchPinned tells ops, so a card nobody looks at is covered too. A failed
   * card is read again after PINNED_RETRY_MS before moving on.
   */
  async sweepPinned() {
    if (this.env.GIFT_PINNED_SWEEP_ENABLED !== 'true') return
    const pinned = catalogProducts(this.env), t = now()
    if (!pinned.length) return
    const s = await this.store.get<{ i: number; next: number; retried: boolean }>('pcat-sweep') ?? { i: 0, next: 0, retried: false }
    if (s.next > t) return
    const p = pinned[s.i % pinned.length]
    const ok = await this.readDetail(p, 'pcat-detail:' + p.brand + ':' + p.billing_country + ':' + p.product_id, undefined, false, true)
    await this.store.put('pcat-sweep', !ok && !s.retried ? { i: s.i, next: t + PINNED_RETRY_MS, retried: true }
      : { i: (s.i + 1) % pinned.length, next: t + Math.floor(PINNED_SWEEP_MS / pinned.length) - 30_000, retried: false })
  }
  /** One unit of a per UTC day supplier budget. */
  private spend(prefix: string, limit: number): Promise<boolean> {
    return this.store.transaction(async tx => {
      const k = prefix + iso(now()).slice(0, 10), n = await tx.get<number>(k) ?? 0
      if (n >= limit) return false
      await tx.put(k, n + 1)
      return true
    })
  }
  /** Browse detail: the admission rule minus stock (sold out is shown as sold_out, anything else as unknown). */
  private openBrowseAdmitted(json: unknown, p: ApprovedProduct): boolean {
    const data = json && typeof json === 'object' ? (json as { data?: unknown }).data : undefined
    const a = admitOpenProduct(data, { country: p.billing_country, viaGiftFilter: true, excludedIds: new Set(), denylist: openCatalogDenylist(this.env), expectId: p.product_id, expectCurrency: p.face_currency, allowRange: customAmountEnabled(this.env) })
    return a.ok || a.reason === 'not_in_stock' || a.reason === 'no_fixed_package'
  }
  /**
   * Order-time recheck of an open catalog product, never from cache: a fresh
   * detail read and a fresh exclusion list for its country, the full
   * admission rule (id, country and currency as shown to the buyer), then the
   * same package parsing as pinned products. null = refuse.
   */
  private async openRecheck(p: ApprovedProduct): Promise<ProductDetail | null> {
    if (!openCatalogEnabled(this.env) || p.brand !== 'OPEN') return null
    const listed = await this.openListed(p.product_id)
    if (!listed || listed.country !== p.billing_country || listed.currency !== p.face_currency) return null
    // Only the account that described the card (and opened its invoice, if any) is asked: it is the one that sells it.
    const cacheKey = 'pcat-detail:OPEN:' + p.billing_country + ':' + p.product_id
    const account = supplierAccountFor(this.env, p.product_id) ?? (await this.store.get<{ account?: SupplierAccount }>(cacheKey))?.account
    const key = supplierKey(this.env, account)
    const budget = () => this.spend('ocat-recheck-rate:', OPEN_RECHECK_DAILY_LIMIT)
    const excluded = await readExcludedIds(key, p.billing_country, budget)
    if (!excluded || !await budget()) return null
    try {
      const json = await readBitrefillProductJson(key, p.product_id)
      const a = admitOpenProduct((json as { data?: unknown }).data, { country: p.billing_country, viaGiftFilter: true, excludedIds: excluded, denylist: openCatalogDenylist(this.env), expectId: p.product_id, expectCurrency: p.face_currency, allowRange: customAmountEnabled(this.env) })
      if (!a.ok) return null
      const d = parseProductPackages(json, p, true)
      await this.store.put(cacheKey, { detail: d, observed: now(), ...account && { account } })
      const v = this.view(d)
      return v.status === 'available' ? v : null
    } catch { return null }
  }
  /** Sellable items of one country: the cache, refreshed lazily within the page budget (stale served on failure). */
  private countryFlights = new Map<string, Promise<OpenItem[]>>()
  private async openCountry(country: string): Promise<OpenItem[]> {
    if (!openCatalogEnabled(this.env) || !COUNTRIES.has(country)) return []
    const cached = await readCountryCache(this.store, country)
    const t = now()
    const fresh = cached && cached.meta.observed + OPEN_CATALOG_TTL_MS > t
    const backoff = cached && cached.meta.tried + OPEN_CATALOG_RETRY_MS > t
    const deny = openCatalogDenylist(this.env)
    // Range-only products exist only while custom amounts are on.
    const custom = customAmountEnabled(this.env)
    const serve = (items: OpenItem[]) => items.filter(i => !deny.has(i.id) && (custom || !i.range_only))
    if (fresh) return serve(cached?.items ?? [])
    // Wait for a refresh already in flight before applying the retry backoff:
    // the first load writes `tried` up front, which must not make concurrent
    // readers see an empty list while the supplier call is still running.
    const flying = this.countryFlights.get(country)
    if (flying) return serve(await flying)
    if (backoff) return serve(cached?.items ?? [])
    const run = (async () => {
      await markCountryTried(this.store, country, t)
      let diag: RefreshDiag = {}, items: OpenItem[] | null = null
      for (const a of supplierAccounts(this.env, '')) {
        diag = {}
        items = await readCountryCatalog(supplierKey(this.env, a), country, deny, () => this.spend('ocat-rate:', OPEN_CATALOG_DAILY_PAGES), fetch, diag, custom)
        if (items) break
      }
      // Counts, HTTP statuses and field names only: no key, no buyer data.
      console.log('[gift-open-catalog] refresh ' + JSON.stringify({ country, ok: !!items, ...diag }))
      if (!items) return cached?.items ?? []
      await writeCountryCache(this.store, country, items, now())
      // id -> country index (a hint only: every use re-reads the country list).
      const index: Record<string, string> = {}
      for (const i of items) index['ocat-id:' + i.id] = country
      const keys = Object.keys(index)
      for (let k = 0; k < keys.length; k += 100) await this.store.put(Object.fromEntries(keys.slice(k, k + 100).map(x => [x, index[x]])))
      return items
    })()
    this.countryFlights.set(country, run)
    try { return serve(await run) } finally { if (this.countryFlights.get(country) === run) this.countryFlights.delete(country) }
  }
  /** An open catalog product as currently listed (cache), or null. Pinned ids are never open products. */
  private async openListed(productId: string): Promise<OpenItem | null> {
    if (!openCatalogEnabled(this.env) || openCatalogDenylist(this.env).has(productId)) return null
    if (catalogProducts(this.env).some(p => p.product_id === productId)) return null
    const country = await this.store.get<string>('ocat-id:' + productId)
    if (!country) return null
    return (await this.openCountry(country)).find(i => i.id === productId) ?? null
  }
  private item(p: ApprovedProduct, inv: { status: string; observed: number | null }) {
    // Public field whitelist (also used when authenticated).
    return {
      product_id: p.product_id, brand: brandLabel(p), category: 'gift_card', country: p.billing_country, face_currency: p.face_currency,
      inventory_status: inv.status, observed_at: inv.observed ? iso(inv.observed) : null,
      purchase_status: this.buyable(p) ? 'buyable' : 'browse_only',
    }
  }
  private async catalog(ctx: Ctx, q: URLSearchParams): Promise<Response> {
    const denied = await this.catalogAllowed(ctx)
    if (denied) return denied
    if (openCatalogEnabled(this.env)) return this.openCatalogList(q)
    const query = (q.get('query') ?? '').trim(), country = (q.get('country') ?? '').trim().toUpperCase(), category = (q.get('category') ?? '').trim()
    const badQuery = query.length > 64 || !/^[\p{L}\p{N} ._-]*$/u.test(query)
    if (badQuery || (country && !/^[A-Z]{2}$/.test(country))) return perr(422, 'INPUT_REQUIRED', { fields: [badQuery ? 'query' : 'country'] })
    let candidates = catalogProducts(this.env).filter(p => !country || p.billing_country === country)
    if (category && category !== 'gift_card') candidates = []
    // Search is answered from the approved list only (only approved products
    // can ever be returned), filtered locally by brand / product id. There is
    // no upstream search call: inventory comes from detail(), which shares
    // the persisted daily budget, the cache and request coalescing. A product
    // whose live detail contradicts its approved country or currency is
    // never shown as available (detail() reads it as unknown).
    if (query) {
      const ql = query.toLowerCase()
      candidates = candidates.filter(p => p.product_id.includes(ql) || p.brand.toLowerCase().includes(ql) || (BRAND_LABEL[p.brand] ?? '').toLowerCase().includes(ql))
    }
    const items = []
    // Bound cold-cache latency without exceeding the Worker's outbound connection limit.
    for (let offset = 0; offset < candidates.length; offset += 5) {
      const batch = candidates.slice(offset, offset + 5)
      items.push(...await Promise.all(batch.map(async product => {
        const detail = await this.detail(product)
        return this.item(product, detail ? { status: detail.detail.status, observed: detail.observed } : { status: 'unknown', observed: null })
      })))
    }
    return pjson({ items })
  }
  /**
   * GET /v1/catalog with the open catalog on: pinned products (as before,
   * live inventory) followed by the country's open catalog products
   * (inventory from the cached list, no per item supplier call). `country`
   * is required for open catalog products; without it only pinned products
   * are listed. q (or query) filters brand names; limit and cursor paginate.
   */
  private async openCatalogList(q: URLSearchParams): Promise<Response> {
    const query = (q.get('q') ?? q.get('query') ?? '').trim(), country = (q.get('country') ?? '').trim().toUpperCase(), category = (q.get('category') ?? '').trim()
    const limitRaw = q.get('limit'), cursorRaw = q.get('cursor')
    const badQuery = query.length > 64 || !/^[\p{L}\p{N} ._'&-]*$/u.test(query)
    const badCountry = !!country && !/^[A-Z]{2}$/.test(country)
    const badLimit = limitRaw !== null && (!/^[1-9]\d{0,2}$/.test(limitRaw) || Number(limitRaw) > OPEN_PAGE_MAX)
    const badCursor = cursorRaw !== null && !/^(?:0|[1-9]\d{0,4})$/.test(cursorRaw)
    if (badQuery || badCountry || badLimit || badCursor)
      return perr(422, 'INPUT_REQUIRED', { fields: [badQuery ? 'q' : badCountry ? 'country' : badLimit ? 'limit' : 'cursor'] })
    const limit = limitRaw === null ? OPEN_PAGE_DEFAULT : Number(limitRaw), start = cursorRaw === null ? 0 : Number(cursorRaw)
    const ql = query.toLowerCase()
    let pinned = catalogProducts(this.env).filter(p => !country || p.billing_country === country)
    if (ql) pinned = pinned.filter(p => p.product_id.includes(ql) || p.brand.toLowerCase().includes(ql) || brandLabel(p).toLowerCase().includes(ql))
    const pinnedIds = new Set(catalogProducts(this.env).map(p => p.product_id))
    let open: OpenItem[] = country ? (await this.openCountry(country)).filter(i => !pinnedIds.has(i.id)) : []
    if (ql) open = open.filter(i => i.name.toLowerCase().includes(ql) || i.id.includes(ql))
    if (category && category !== 'gift_card') { pinned = []; open = [] }
    const total = pinned.length + open.length
    const pagePinned = pinned.slice(start, start + limit)
    const openStart = Math.max(0, start - pinned.length), pageOpen = open.slice(openStart, openStart + limit - pagePinned.length)
    const items = []
    for (let offset = 0; offset < pagePinned.length; offset += 5) {
      const batch = pagePinned.slice(offset, offset + 5)
      items.push(...await Promise.all(batch.map(async product => {
        const detail = await this.detail(product)
        return this.item(product, detail ? { status: detail.detail.status, observed: detail.observed } : { status: 'unknown', observed: null })
      })))
    }
    const listed = country ? await readCountryCache(this.store, country) : null
    for (const i of pageOpen) items.push(this.item(openProductOf(i), { status: i.in_stock ? 'available' : 'sold_out', observed: listed?.meta.observed || null }))
    const next = start + items.length
    return pjson({ items, total, next_cursor: next < total ? String(next) : null })
  }
  private offer(url: URL): Offer {
    return { xlm: giftXlmRequested(this.env, url), zec: giftZecOffered(this.env, giftZecMarked(url)), ln: giftLightningOffered(this.env, giftZecMarked(url)), alpha: alphaOffered(this.env, giftZecMarked(url)) }
  }

  private async catalogDetail(ctx: Ctx, productId: string, offer: Offer): Promise<Response> {
    const denied = await this.catalogAllowed(ctx)
    if (denied) return denied
    let p = catalogProducts(this.env).find(x => x.product_id === productId)
    if (!p) { const o = await this.openListed(productId); if (o) p = openProductOf(o) }
    if (!p) return perr(404, 'NOT_FOUND')
    const d = await this.detail(p)
    const packages = d?.detail.packages ?? []
    const max = pilotConfig(this.env)?.maxFaceAtomic
    const purchasable = packages.filter(x => p.face_currency !== 'USD' || max === undefined || parseUsdcAtomic(x.face_amount) <= max)
    if (productId === 'openai-usa') offer = faceValueOffer(offer)
    const sources = allowedSources(this.env as GiftEnv & { NATIVE_SOURCES?: string }, offer)
    const source = {
      type: 'object', required: ['chainId', 'tokenSymbol'], additionalProperties: false,
      properties: { chainId: { type: 'string', enum: Object.keys(sources) }, tokenSymbol: { type: 'string' }, intent: { const: 'stellar_payin_contracts', description: 'Only for Stellar USDC contract payments.' } },
      'x-allowed-pairs': Object.entries(sources).flatMap(([chainId, ts]) => ts.map(tokenSymbol => ({ chainId, tokenSymbol }))),
    }
    // Custom amounts on and a supplier range left after our caps: the buyer
    // may send face_amount instead of package_id. Otherwise exactly as before.
    const range = d ? this.offeredRange(p, d.detail) : null
    if (range) {
      return pjson({
        ...this.item(p, { status: d!.detail.status, observed: d!.observed }),
        packages: purchasable,
        range: { ...range, currency: p.face_currency },
        purchase_schema: {
          type: 'object', required: ['product_id', 'source'], additionalProperties: false,
          oneOf: [{ required: ['package_id'] }, { required: ['face_amount'] }],
          properties: {
            product_id: { const: p.product_id },
            package_id: { type: 'string', enum: purchasable.map(x => x.package_id) },
            face_amount: {
              type: 'string', pattern: '^(?:0|[1-9]\\d{0,8})(?:\\.\\d{1,2})?$',
              description: 'Card value in ' + p.face_currency + ' as a decimal string, from ' + range.min + ' to ' + range.max + ' in steps of ' + range.step +
                ' counted from ' + range.min + ' (min + n * step). Send either package_id or face_amount, not both. The USDC price is known only from the quote.',
              'x-minimum': range.min, 'x-maximum': range.max, 'x-step': range.step, 'x-step-origin': range.min,
            },
            source,
          },
        },
      })
    }
    return pjson({
      ...this.item(p, d ? { status: d.detail.status, observed: d.observed } : { status: 'unknown', observed: null }),
      // Only packages a buyer can actually order (face cap applied), so
      // clients never render a face value that the quote step would refuse.
      packages: purchasable,
      purchase_schema: {
        type: 'object', required: ['product_id', 'package_id', 'source'], additionalProperties: false,
        properties: {
          product_id: { const: p.product_id },
          package_id: { type: 'string', enum: purchasable.map(x => x.package_id) },
          source,
        },
      },
    })
  }

  // ── Quotes ─────────────────────────────────────────────────────────────────
  private async checkSource(raw: unknown, offer: Offer): Promise<{ ok: true; source: Source } | { ok: false }> {
    const s = raw as Record<string, unknown> | undefined
    if (!s || typeof s !== 'object' || typeof s.chainId !== 'string' || typeof s.tokenSymbol !== 'string') return { ok: false }
    const alpha = offer.alpha?.find(c => c.chainId === s.chainId && c.tokenSymbol === s.tokenSymbol)
    if (alpha) return s.stellarWallet === undefined && s.intent === undefined ? { ok: true, source: { chainId: alpha.chainId, tokenSymbol: alpha.tokenSymbol } } : { ok: false }
    const { resolveSource } = await import('../routes/create-invoice')
    const r = resolveSource({ chainId: s.chainId, tokenSymbol: s.tokenSymbol }, giftNatives(this.env as { NATIVE_SOURCES?: string }, offer))
    if (!r.resolved) return { ok: false }
    const allowed = allowedSources(this.env as GiftEnv & { NATIVE_SOURCES?: string }, offer)
    const chainId = r.resolved.chainId, tokenSymbol = r.resolved.tokenSymbol
    if (!allowed[chainId]?.includes(tokenSymbol)) return { ok: false }
    if (s.stellarWallet !== undefined) {
      if (s.stellarWallet !== true || s.intent !== undefined || chainId !== '1500' || tokenSymbol !== 'USDC') return { ok: false }
      return { ok: true, source: { chainId, tokenSymbol, stellarWallet: true } }
    }
    if (s.intent !== undefined) {
      if (s.intent !== 'stellar_payin_contracts' || chainId !== '1500' || tokenSymbol !== 'USDC') return { ok: false }
      return { ok: true, source: { chainId, tokenSymbol, intent: s.intent } }
    }
    return { ok: true, source: { chainId, tokenSymbol } }
  }

  private quoteView(q: Quote, status: 'payable' | 'indicative', extra: Record<string, unknown> = {}) {
    const coin = alphaCoin(q.source), networkFee = coin ? alphaNetworkFee(coin, parseUsdcAtomic(q.pricing.total)) : 0n
    return {
      ...status === 'payable' && q.product_id === 'openai-usa' && { requires_openai_us_confirmation: true },
      quote_id: q.quote_id, status, product_id: q.product_id, package_id: q.custom ? null : q.package_id, ...q.custom && { amount_type: 'custom' },
      face: q.face, supplier: { amount: q.pricing.supplier, currency: 'USDC' },
      service_fee: { amount: q.pricing.fee, currency: 'USDC', bps: q.pricing.fee_bps },
      total: { amount: q.pricing.total, currency: 'USDC' }, source: q.source,
      ...networkFee > 0n && { network_fee: { amount: formatUsdcAtomic(networkFee), currency: 'USDC' } },
      network_fee_note: 'total is the Base USDC amount the order settles. The source network and bridge fee is added on the source side and shown in next_action.payment.amount after the order is created.',
      expires_at: iso(q.expires_at), ...extra,
    }
  }
  private indicative(product: { product_id: string; face_currency: string }, packageId: string, face: string | null, source: Source, reason: string, custom = false) {
    return pjson({
      quote_id: null, status: 'indicative', reason, product_id: product.product_id, package_id: custom ? null : packageId, ...custom && { amount_type: 'custom' },
      face: { amount: face, currency: product.face_currency }, supplier: { amount: null, currency: 'USDC' },
      service_fee: { amount: null, currency: 'USDC', bps: BITREFILL_FEE_BPS }, total: { amount: null, currency: 'USDC' }, source,
      network_fee_note: 'Indicative only: no supplier invoice is frozen. Request a new quote to get a payable price.', expires_at: null,
    })
  }

  private async quote(ctx: Ctx, b: Record<string, unknown>, offer: Offer): Promise<Response> {
    // Custom amounts on: exactly one of package_id and face_amount. Off: the
    // request rules are exactly as before (face_amount is an unknown field).
    const custom = customAmountEnabled(this.env)
    const byFace = custom && absent(b.package_id) && !absent(b.face_amount)
    if (custom && !absent(b.package_id) && !absent(b.face_amount))
      return perr(422, 'INPUT_REQUIRED', { fields: ['package_id', 'face_amount'], reason: 'send_exactly_one' })
    const choice = byFace ? 'face_amount' : 'package_id'
    const missing = ['product_id', choice, 'source'].filter(k => absent(b[k]))
    if (missing.length) return perr(422, 'INPUT_REQUIRED', { fields: custom && missing.includes('package_id') ? [...missing, 'face_amount'] : missing, ...custom && missing.includes('package_id') && { reason: 'send_exactly_one' } })
    const extra = Object.keys(b).filter(k => !['product_id', choice, 'source'].includes(k))
    if (extra.length || typeof b.product_id !== 'string' || (!byFace && (typeof b.package_id !== 'string' || b.package_id.length > 256)))
      return perr(422, 'INPUT_REQUIRED', { fields: extra.length ? extra : typeof b.product_id !== 'string' ? ['product_id'] : ['package_id'] })
    // Format only here (currency rules and the grid are checked against the live detail).
    if (byFace && canonicalFace(b.face_amount, '') === null) return perr(422, 'INPUT_REQUIRED', { fields: ['face_amount'], reason: 'format' })
    const products = catalogProducts(this.env)
    let product = products.find(p => p.product_id === b.product_id)
    if (!product) { const o = await this.openListed(b.product_id); if (o) product = openProductOf(o) }
    if (!product) return perr(422, 'INPUT_REQUIRED', { fields: ['product_id'], allowed: { product_id: products.map(p => p.product_id) } })
    // A new selection supersedes the previous consent even if the supplier is slow or refuses it.
    const current = product.product_id === 'openai-usa' ? 'openai-review:' + ctx.owner : null
    const generation = crypto.randomUUID()
    const previous = current ? await this.store.transaction(async tx => {
      const prior = await tx.get<string>(current)
      await tx.put(current, 'pending:' + generation)
      return prior
    }) : null
    if (current) offer = faceValueOffer(offer)
    const src = await this.checkSource(b.source, offer)
    if (!src.ok) return perr(422, 'UNSUPPORTED_SOURCE', { fields: ['source'], allowed: allowedSources(this.env as GiftEnv & { NATIVE_SOURCES?: string }, offer) })
    const source = src.source, packageId = byFace ? '' : b.package_id as string
    const requestedFace = byFace ? canonicalFace(b.face_amount, '') : null
    // Funder-only precheck BEFORE any eligibility call, slot, invoice or
    // Intents call. Answered from cached catalog data only (no outbound call).
    const cachedFace = byFace ? requestedFace : (await this.detail(product, true))?.detail.packages.find(x => x.package_id === packageId)?.face_amount ?? null
    // Before the supplier invoice, local face values have no USDC units.
    const pre = funderPrecheck(this.env, 1n)
    if (!pre.ok) return this.indicative(product, packageId, cachedFace, source, 'purchase_paused', byFace)
    if (!this.purchasable(product)) return this.indicative(product, packageId, cachedFace, source, 'browse_only', byFace)
    const buyer = await this.eligibleBuyer(ctx)
    if (!buyer) return perr(404, 'NOT_FOUND')
    if (await publicOrderLimitReached(this.store, this.env, ctx.owner, now()))
      return this.indicative(product, packageId, cachedFace, source, 'order_limit_reached', byFace)
    if (await tronFull(this.store, source, now())) return this.indicative(product, packageId, cachedFace, source, 'source_busy', byFace)
    if (await tronBuyerFull(this.store, source, ctx.owner, now())) return this.indicative(product, packageId, cachedFace, source, 'source_unpaid_orders', byFace)
    // Open catalog: always a fresh recheck, never the cached list or detail.
    const d = product.brand === 'OPEN' ? await this.openRecheck(product).then(detail => detail && { detail, observed: now() }) : await this.detail(product)
    if (!d) return this.indicative(product, packageId, cachedFace, source, 'inventory_unknown', byFace)
    const cfg = pilotConfig(this.env)!
    const inCap = (face: string) => product.face_currency !== 'USD' || parseUsdcAtomic(face) <= cfg.maxFaceAtomic
    let pick: { package_id: string; face_amount: string; custom?: true }
    if (byFace) {
      // A face amount equal to an orderable package buys that package (same
      // card value); anything else must lie on the offered range grid.
      const range = this.offeredRange(product, d.detail)
      const face = canonicalFace(b.face_amount, product.face_currency)
      const pkgSame = face === null ? undefined : d.detail.packages.find(x => x.face_amount === face && inCap(x.face_amount))
      const check = checkFaceAmount(b.face_amount, range, product.face_currency)
      if (pkgSame) pick = pkgSame
      else if (check.ok && inCap(check.face)) pick = { package_id: '', face_amount: check.face, custom: true }
      else return perr(422, 'INPUT_REQUIRED', { fields: ['face_amount'], reason: check.ok ? 'above_max' : check.reason,
        allowed: { ...range && { range: { ...range, currency: product.face_currency } }, face_amount: d.detail.packages.filter(x => inCap(x.face_amount)).map(x => x.face_amount) } })
    } else {
      const pkg = d.detail.packages.find(x => x.package_id === packageId)
      if (!pkg || !inCap(pkg.face_amount)) {
        return perr(422, 'INPUT_REQUIRED', { fields: ['package_id'], allowed: { package_id: d.detail.packages.filter(x => inCap(x.face_amount)).map(x => x.package_id) } })
      }
      pick = pkg
    }
    const isCustom = pick.custom === true, pickId = pick.package_id
    // ZEC: the bill must outlive the price lock plus confirmations, so an older
    // open bill is replaced instead of shared.
    const zec = isZec(source), alpha = !!alphaCoin(source)
    // Cross-chain stables can add bridge costs to exactOut. Do not reserve an invoice or
    // present a payable price if the source transfer cannot match the requested face.
    const stable = source.tokenSymbol === 'USDC' || source.tokenSymbol === 'USDT'
    if (current && stable && !alpha && !(source.chainId === '8453' && source.tokenSymbol === 'USDC')) {
      const projected = funderPrecheck(this.env, parseUsdcAtomic(pick.face_amount))
      if (!projected.ok) return this.indicative(product, pickId, pick.face_amount, source, 'purchase_paused', isCustom)
      const estimate = await (await import('../routes/bitrefill-invoice')).estimateNativeSource(this.env as never, source, pick.face_amount, projected.funder)
      if (!estimate || exactDecimal(estimate) !== exactDecimal(pick.face_amount))
        return this.indicative(product, pickId, pick.face_amount, source, 'source_unavailable', isCustom)
    }
    const minLife = zec ? (await import('../routes/create-invoice')).zecMinLinkLifeMs('custody') : PURCHASE_SETTLEMENT_MARGIN_MS + (alpha ? ALPHA_MIN_PAY_WINDOW_MS : PURCHASE_MIN_PAY_WINDOW_MS)
    const attempt = await this.openInvoice(ctx.owner, buyer.wallet, product, pick, zec || alpha ? minLife + ZEC_ORDER_WINDOW_MS : minLife)
    if (attempt === 'rate') return perr(429, 'RATE_LIMITED', {}, { 'Retry-After': '3600' })
    if (attempt === 'limit') return this.indicative(product, pickId, pick.face_amount, source, 'order_limit_reached', isCustom)
    if (!attempt || !attempt.invoice) return this.indicative(product, pickId, pick.face_amount, source, 'supplier_unavailable', isCustom)
    // The frozen attempt must be exactly what was asked for (never another value).
    if (attempt.face !== pick.face_amount || attempt.selection.faceValue !== pick.face_amount || !!attempt.custom !== isCustom || attempt.package_id !== pickId)
      return this.indicative(product, pickId, pick.face_amount, source, 'supplier_unavailable', isCustom)
    const inv = attempt.invoice, invAtomic = parseUsdcAtomic(inv.amount)
    if (invAtomic > BITREFILL_MAX_USDC_ATOMIC || (product.face_currency !== 'USD' && invAtomic > cfg.maxFaceAtomic))
      return this.indicative(product, pickId, pick.face_amount, source, 'limit_exceeded', isCustom)
    const pricedFunder = funderPrecheck(this.env, invAtomic)
    if (!pricedFunder.ok) return this.indicative(product, pickId, pick.face_amount, source, 'purchase_paused', isCustom)
    const fee = computeServiceFeeAtomic(invAtomic, BITREFILL_FEE_BPS)
    if (current && (product.face_currency !== 'USD' || invAtomic !== parseUsdcAtomic(pick.face_amount) || fee !== 0n ||
      (alphaCoin(source) && alphaNetworkFee(alphaCoin(source)!, invAtomic) !== 0n)))
      return this.indicative(product, pickId, pick.face_amount, source, 'supplier_unavailable', isCustom)
    const pricing: Pricing = { supplier: formatUsdcAtomic(invAtomic), fee: formatUsdcAtomic(fee), fee_bps: BITREFILL_FEE_BPS, total: formatUsdcAtomic(invAtomic + fee) }
    // XLM's own per-order cap also binds (the lower of it and the gift caps).
    if (isStellarXlm(source.chainId, source.tokenSymbol) && invAtomic + fee > BigInt(XLM_MAX_USD) * 1_000_000n)
      return this.indicative(product, pickId, pick.face_amount, source, 'limit_exceeded', isCustom)
    if ((zec && invAtomic + fee < ZEC_MIN_ATOMIC) || (alpha && invAtomic + fee < ALPHA_MIN_ATOMIC))
      return this.indicative(product, pickId, pick.face_amount, source, 'below_source_minimum', isCustom)
    const payBy = Date.parse(inv.expires_at) - PURCHASE_SETTLEMENT_MARGIN_MS
    const payable = payBy - now() >= PURCHASE_MIN_PAY_WINDOW_MS
    const dedupe = 'pq-src:' + ctx.owner + ':' + attempt.id + ':' + source.chainId + ':' + source.tokenSymbol + (source.stellarWallet ? ':wallet' : source.intent ? ':' + source.intent : '')
    const quote = await this.store.transaction(async tx => {
      if (current && await tx.get(current) !== 'pending:' + generation) return null
      const prior = await tx.get<string>(dedupe)
      const old = prior ? await tx.get<Quote>('pq:' + prior) : undefined
      // Reuse only a live quote priced at the current fee (a 1% quote from
      // before 2026-12-15 is replaced, not handed out again).
      if (old && old.expires_at > now() && old.pricing.fee_bps === BITREFILL_FEE_BPS && (!current || previous === old.quote_id)) {
        if (current) await tx.put(current, old.quote_id)
        return old
      }
      const q: Quote = {
        quote_id: crypto.randomUUID(), owner: ctx.owner, attempt: attempt.id, product_id: product.product_id, package_id: attempt.package_id,
        face: { amount: attempt.face, currency: product.face_currency }, source, pricing, invoice_id: inv.invoice_id, invoice_amount: inv.amount,
        pay_by: payBy, expires_at: Math.max(now(), Math.min(now() + PURCHASE_QUOTE_TTL_MS, Date.parse(inv.expires_at) - minLife)), funder: pricedFunder.funder,
        ...product.brand === 'OPEN' && { open: { country: product.billing_country, currency: product.face_currency, name: brandLabel(product) } },
        ...attempt.custom && { custom: true as const },
      }
      await tx.put({ ['pq:' + q.quote_id]: q, [dedupe]: q.quote_id })
      if (current) await tx.put(current, q.quote_id)
      return q
    })
    if (!quote) return perr(409, 'REQUOTE_REQUIRED', { reason: 'selection_changed' })
    // Only a native coin is not priced 1:1; the order itself fixes the amount.
    const estimate = isNativeSymbol(source.chainId, source.tokenSymbol) || isStellarXlm(source.chainId, source.tokenSymbol)
      ? await (await import('../routes/bitrefill-invoice')).estimateNativeSource(this.env as never, source, quote.pricing.total, quote.funder) : null
    return pjson(this.quoteView(quote, payable && quote.expires_at > now() ? 'payable' : 'indicative', estimate ? { source_estimate: { amount: estimate, currency: source.tokenSymbol } } : {}))
  }

  /**
   * One open supplier invoice per buyer + package: concurrent identical
   * quotes share it (in-memory single flight + durable attempt record, the
   * attempt is written before the supplier call, at most one call each).
   * Each open invoice holds one pilot slot until it is ordered (the slot then
   * belongs to the order) or it can no longer be ordered (released).
   */
  private async openInvoice(owner: string, wallet: string, p: ApprovedProduct, pkg: { package_id: string; face_amount: string; custom?: true }, minLife: number): Promise<Attempt | null | 'rate' | 'limit'> {
    // Custom amounts key on the canonical face value ('=' never starts a package id).
    const key = owner + '|' + p.product_id + '|' + (pkg.custom ? '=' + pkg.face_amount : pkg.package_id)
    const reuse = async () => {
      const id = await this.store.get<string>('pinv-active:' + key)
      const a = id ? await this.store.get<Attempt>('pinv:' + id) : undefined
      return a && a.state === 'created' && !a.order_id && a.invoice &&
        Date.parse(a.invoice.expires_at) - now() >= minLife ? a : undefined
    }
    const hit = await reuse()
    if (hit) return hit
    const flying = this.inflight.get(key)
    if (flying) return flying
    let result: Attempt | null | 'rate' | 'limit' = null
    const run = (async (): Promise<Attempt | null> => {
      await this.releaseStaleInvoices()
      const t = now()
      const claim = await this.store.transaction(async tx => {
        const s = tx as unknown as DurableObjectStorage
        const hour = 'pinv-rate:' + owner, day = 'pinv-rate-day:' + iso(t).slice(0, 10)
        const h = await tx.get<{ w: number; n: number }>(hour), w = Math.floor(t / 3_600_000), hn = h?.w === w ? h.n : 0, dn = await tx.get<number>(day) ?? 0
        if (hn >= PURCHASE_INVOICE_RATE_PER_HOUR || dn >= PURCHASE_INVOICE_RATE_PER_DAY) return 'rate' as const
        const mine = await tx.get<string[]>('pinv-owner:' + owner) ?? []
        let open = 0
        for (const id of mine) { const a = await tx.get<Attempt>('pinv:' + id); if (a && !a.order_id && (a.state === 'created' || a.state === 'attempting')) open++ }
        const prevId = await tx.get<string>('pinv-active:' + key), prev = prevId ? await tx.get<Attempt>('pinv:' + prevId) : undefined
        // A superseded, unordered invoice of the same package frees its slot now.
        if (prev && !prev.order_id && (prev.state === 'created' || prev.state === 'attempting')) {
          await tx.put('pinv:' + prev.id, { ...prev, state: 'released' })
          await this.host.releaseSlot(s, 'pq:' + prev.id)
          open--
        }
        if (open >= PURCHASE_MAX_OPEN_INVOICES_PER_BUYER || (!publicGiftOrders(this.env) && await this.host.slotFull(s))) return 'limit' as const
        // Custom amount: no package id, so the supplier invoice is created for
        // exactly this value and its line is verified against it.
        const account = supplierAccountFor(this.env, p.product_id) ?? (await tx.get<{ account?: SupplierAccount }>('pcat-detail:' + p.brand + ':' + p.billing_country + ':' + p.product_id))?.account
        const a: Attempt = { id: crypto.randomUUID(), owner, wallet, product_id: p.product_id, package_id: pkg.custom ? '' : pkg.package_id, face: pkg.face_amount, face_currency: p.face_currency,
          selection: { productId: p.product_id, faceValue: pkg.face_amount, faceCurrency: p.face_currency, ...!pkg.custom && { packageId: pkg.package_id }, ...account && { account } },
          state: 'attempting', created: t, ...pkg.custom && { custom: true as const } }
        await tx.put({ ['pinv:' + a.id]: a, ['pinv-active:' + key]: a.id, ['pinv-owner:' + owner]: [...mine, a.id].slice(-20), [hour]: { w, n: hn + 1 }, [day]: dn + 1,
          ...!publicGiftOrders(this.env) && { 'pilot-slots': [...(await tx.get<string[]>('pilot-slots') ?? []), 'pq:' + a.id] }, 'pinv-open': [...(await tx.get<string[]>('pinv-open') ?? []), a.id] })
        if ((await tx.getAlarm()) === null) await tx.setAlarm(t + 60_000)
        return a
      })
      if (claim === 'rate' || claim === 'limit') { result = claim; return null }
      // The supplier call: at most once for this attempt.
      let invoice: PilotInvoice | null = null, state: Attempt['state'] = 'created', selection = claim.selection
      const create = async () => {
        try { return await this.host.supplier().createInvoice(selection) } catch (e) {
          // Only a definite refusal (nothing was created) is retried, once, on the backup account.
          if (!(e instanceof BitrefillRefusedError) || selection.account || !supplierAccounts(this.env, p.product_id).includes('us')) throw e
          selection = { ...selection, account: 'us' }
          await this.tellFallback(p, 'invoice refused')
          return this.host.supplier().createInvoice(selection)
        }
      }
      try {
        invoice = await create()
        if (invoice.chain_id !== '8453' || invoice.token_address.toLowerCase() !== BASE_USDC || bitrefillReceiverRefusal(invoice.address) ||
          !(Date.parse(invoice.expires_at) > now()) || parseUsdcAtomic(invoice.amount) <= 0n) { invoice = null; state = 'failed' }
      } catch (e) { state = e instanceof BitrefillInvoiceDataError ? 'failed' : 'unknown' }
      const saved = await this.store.transaction(async tx => {
        const cur = await tx.get<Attempt>('pinv:' + claim.id)
        if (!cur || cur.state !== 'attempting') return null
        const next: Attempt = { ...cur, state, selection, ...invoice && { invoice } }
        await tx.put('pinv:' + claim.id, next)
        // No Intents order can exist for an invoice we never handed out.
        if (state !== 'created') await this.host.releaseSlot(tx as unknown as DurableObjectStorage, 'pq:' + claim.id)
        return next
      })
      result = saved && saved.state === 'created' ? saved : null
      return saved && saved.state === 'created' ? saved : null
    })()
    this.inflight.set(key, run)
    try { await run } finally { if (this.inflight.get(key) === run) this.inflight.delete(key) }
    return result
  }

  /** Release slots of open invoices that can no longer be ordered. */
  private async releaseStaleInvoices() {
    const ids = await this.store.get<string[]>('pinv-open') ?? []
    if (!ids.length) return
    await this.store.transaction(async tx => {
      const keep: string[] = []
      for (const id of ids) {
        const a = await tx.get<Attempt>('pinv:' + id)
        if (!a || a.order_id) continue
        const dead = a.state !== 'created' && a.state !== 'attempting' ||
          (a.state === 'created' && (!a.invoice || Date.parse(a.invoice.expires_at) - PURCHASE_SETTLEMENT_MARGIN_MS <= now())) ||
          (a.state === 'attempting' && now() - a.created > 2 * 3_600_000)
        if (dead) {
          if (a.state === 'created' || a.state === 'attempting') await tx.put('pinv:' + id, { ...a, state: 'released' })
          await this.host.releaseSlot(tx as unknown as DurableObjectStorage, 'pq:' + id)
        } else keep.push(id)
      }
      await tx.put('pinv-open', keep)
    })
  }

  // ── Orders ─────────────────────────────────────────────────────────────────
  private async createOrder(ctx: Ctx, key: string, b: Record<string, unknown>): Promise<Response> {
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(key)) return perr(422, 'INPUT_REQUIRED', { fields: ['Idempotency-Key'] })
    const missing = ['quote_id', 'payment_method', 'delivery'].filter(k => absent(b[k]))
    if (missing.length) return perr(422, 'INPUT_REQUIRED', { fields: missing })
    const extra = Object.keys(b).filter(k => !['quote_id', 'payment_method', 'delivery', 'openai_us_confirmation'].includes(k))
    const delivery = b.delivery as Record<string, unknown>
    if (extra.length) return perr(422, 'INPUT_REQUIRED', { fields: extra })
    if (typeof b.quote_id !== 'string' || !/^[a-f0-9-]{36}$/.test(b.quote_id)) return perr(422, 'INPUT_REQUIRED', { fields: ['quote_id'] })
    if (typeof b.payment_method !== 'string' || !delivery || typeof delivery !== 'object' || Array.isArray(delivery) || typeof delivery.channel !== 'string' || Object.keys(delivery).length !== 1)
      return perr(422, 'INPUT_REQUIRED', { fields: typeof b.payment_method !== 'string' ? ['payment_method'] : ['delivery'] })
    const qid = b.quote_id
    const fp = await hash(JSON.stringify(['purchase-v1', qid, b.payment_method, delivery.channel]))
    const idem = 'po-idem:' + ctx.owner + ':' + key, byQuote = 'po-quote:' + ctx.owner + ':' + qid
    // Recovery first: never creates anything, never calls out. A changed
    // payment method or delivery on an ordered quote is a 409 here.
    const recovered = await this.recoverOrder(ctx, idem, byQuote, fp)
    if (recovered) return recovered
    if (b.payment_method !== 'wallet') return perr(422, 'INPUT_REQUIRED', { fields: ['payment_method'], allowed: { payment_method: ['wallet'] } })
    if (delivery.channel !== 'chat') return perr(422, 'INPUT_REQUIRED', { fields: ['delivery'], allowed: { delivery: [{ channel: 'chat' }] } })
    const q = await this.store.get<Quote>('pq:' + qid)
    if (!q || q.owner !== ctx.owner) return perr(404, 'NOT_FOUND')
    const review = q.product_id === 'openai-usa' ? 'openai-review:' + ctx.owner : null
    if (review && this.env.GIFT_OPENAI_US_APPROVED !== 'true') return perr(503, 'PURCHASE_PAUSED', { reason: 'browse_only' })
    if (review ? b.openai_us_confirmation !== qid : 'openai_us_confirmation' in b)
      return perr(422, 'INPUT_REQUIRED', { fields: ['openai_us_confirmation'] })
    if (review && (await this.store.get(review) !== qid || q.face.currency !== 'USD' ||
      parseUsdcAtomic(q.face.amount) !== parseUsdcAtomic(q.invoice_amount) || q.pricing.total !== q.pricing.supplier ||
      parseUsdcAtomic(q.pricing.total) !== parseUsdcAtomic(q.invoice_amount) || parseUsdcAtomic(q.pricing.fee) !== 0n))
      return perr(409, 'REQUOTE_REQUIRED', { reason: 'selection_changed' })
    // Funder-only precheck before eligibility, slot, capacity or Intents.
    const pre = funderPrecheck(this.env, parseUsdcAtomic(q.invoice_amount))
    if (!pre.ok) return perr(503, 'PURCHASE_PAUSED', { reason: pre.reason })
    const pinnedProduct = catalogProducts(this.env).find(p => p.product_id === q.product_id)
    const openProduct: ApprovedProduct | undefined = !pinnedProduct && q.open ? { brand: 'OPEN', billing_country: q.open.country, face_currency: q.open.currency, product_id: q.product_id, display: q.open.name } : undefined
    if (openProduct ? !this.purchasable(openProduct) : !purchaseProductIds(this.env).has(q.product_id)) return perr(503, 'PURCHASE_PAUSED', { reason: 'browse_only' })
    const attempt = await this.store.get<Attempt>('pinv:' + q.attempt)
    const requote = (reason: string) => perr(409, 'REQUOTE_REQUIRED', { reason })
    if (q.expires_at <= now()) return requote('quote_expired')
    // An XLM quote (asked with ?beta=xlm) is ordered only while XLM is still open.
    const xlm = isStellarXlm(q.source.chainId, q.source.tokenSymbol)
    if ((xlm && !giftXlmOpen(this.env)) || (isZec(q.source) && !giftZecOpen(this.env)) || (alphaCoin(q.source) && !alphaOpen(this.env, q.source))) return requote('source_unavailable')
    if (!attempt || attempt.state !== 'created' || !attempt.invoice || attempt.order_id || attempt.invoice.invoice_id !== q.invoice_id ||
      attempt.invoice.amount !== q.invoice_amount || q.pay_by - now() < PURCHASE_MIN_PAY_WINDOW_MS) return requote('quote_not_payable')
    if (pre.funder.toLowerCase() !== q.funder.toLowerCase()) return requote('settlement_changed')
    // A quote priced at a different service fee (e.g. 1% before 2026-12-15)
    // would create an order whose total differs from the quote: requote.
    if (q.pricing.fee_bps !== BITREFILL_FEE_BPS) return requote('pricing_changed')
    const cfg = pilotConfig(this.env)!
    if (q.face.currency === 'USD' ? parseUsdcAtomic(q.face.amount) > cfg.maxFaceAtomic : parseUsdcAtomic(q.invoice_amount) > cfg.maxFaceAtomic) return requote('limit_exceeded')
    const buyer = await this.eligibleBuyer(ctx)
    if (!buyer) return perr(404, 'NOT_FOUND')
    const product = pinnedProduct ?? openProduct
    if (!product) return perr(503, 'PURCHASE_PAUSED', { reason: 'product_unavailable' })
    // A custom amount quote is ordered only while custom amounts are on, and
    // only for exactly the attempt it froze (value, no package).
    if (q.custom && (!customAmountEnabled(this.env) || !attempt.custom || attempt.package_id !== '' || attempt.selection.packageId !== undefined ||
      attempt.face !== q.face.amount || attempt.selection.faceValue !== q.face.amount)) return perr(503, 'PURCHASE_PAUSED', { reason: 'product_unavailable' })
    if (!q.custom && attempt.custom) return requote('quote_not_payable')
    if (openProduct) {
      // Order-time recheck (fresh detail + exclusion list): the product must
      // still be admitted with the shown country and currency, and the quoted
      // package must still be an in-stock fixed package at the quoted face
      // (custom amount: still on the offered range grid).
      const fresh = await this.openRecheck(openProduct)
      if (!fresh || !(q.custom ? this.customStillValid(openProduct, fresh, q.face.amount) : fresh.packages.some(x => x.package_id === q.package_id && x.face_amount === q.face.amount)))
        return perr(503, 'PURCHASE_PAUSED', { reason: 'product_unavailable' })
    } else if (q.custom) {
      // Pinned product, custom amount: a fresh detail read (never the cache).
      const fresh = await this.freshPinnedDetail(product)
      if (!fresh || fresh.status !== 'available' || !this.customStillValid(product, fresh, q.face.amount)) return perr(503, 'PURCHASE_PAUSED', { reason: 'product_unavailable' })
    }
    const t = now()
    const outcome = await this.store.transaction(async tx => {
      const s = tx as unknown as DurableObjectStorage
      // Concurrent confirmations (any entry point) serialize here.
      const byKey = await tx.get<{ fp: string; oid: string }>(idem), byQ = await tx.get<{ fp: string; oid: string }>(byQuote)
      if (byKey || byQ) return { existing: true as const }
      if (review && await tx.get(review) !== qid) return 'requote' as const
      const a = await tx.get<Attempt>('pinv:' + q.attempt)
      if (!a || a.state !== 'created' || a.order_id || !a.invoice || a.invoice.invoice_id !== q.invoice_id || q.expires_at <= now()) return 'requote' as const
      if (await tx.get('managed-invoice:' + q.invoice_id)) return 'requote' as const
      let eligible = ctx.kind === 'guest' ? this.guestAdmitted(ctx) : allowlisted(this.env, buyer.wallet)
      if (!eligible && ctx.kind === 'jws' && publicGiftOrders(this.env) && passkeyClaimConfig(this.env)) {
        const binding = await tx.get<{ wallet: string; generation: string; expires: number }>('wallet:' + ctx.owner)
        eligible = !!binding && binding.wallet === buyer.wallet && binding.generation === buyer.generation &&
          binding.expires > now() && await tx.get('owner-wallet:' + ctx.owner) === buyer.wallet
      }
      if (this.env.GIFT_NEW_ORDERS_PAUSED === 'true' || !eligible) return 'paused' as const
      const slots = await tx.get<string[]>('pilot-slots') ?? []
      let nextSlots: string[]
      if (slots.includes('pq:' + a.id)) nextSlots = slots.map(x => x === 'pq:' + a.id ? '' : x).filter(Boolean)
      else if (!publicGiftOrders(this.env) && await this.host.slotFull(s)) return 'limit' as const
      else nextSlots = slots
      if (await tronFull(tx, q.source, t) || await tronBuyerFull(tx, q.source, ctx.owner, t)) return 'busy' as const
      if (!await admitNewGiftOrder(tx, this.env, ctx.owner, t)) return 'limit' as const
      const tronLast = await holdTron(tx, q.source, t)
      const o: FunderOrder = {
        settlement: 'funder', order_id: crypto.randomUUID(), owner: ctx.owner, wallet: buyer.wallet, created: t, changed: t, state: 'opening',
        ...review && { openai_confirmed: true as const },
        claim_mode: ctx.kind === 'guest' ? 'guest' : 'passkey', claim_keys: [], quote_id: q.quote_id,
        product: { product_id: product.product_id, brand: brandLabel(product), country: product.billing_country, face_currency: q.face.currency, face_amount: q.face.amount, package_id: q.package_id, ...q.custom && { custom: true as const } },
        selection: a.selection, invoice: a.invoice, pricing: q.pricing, source: q.source, funder: q.funder,
        ...(q.source.chainId === '1500' && q.source.tokenSymbol === 'USDC' && !q.source.intent && !q.source.stellarWallet && { dedicatedStellar: true as const }),
        intents_order_id: 'bitrefill_' + a.invoice.invoice_id, createAttempted: true, createAttemptedAt: t,
        payout: { status: 'none' }, supplier_settlement: 'none',
      }
      const mineIds = await tx.get<string[]>('purchase-orders:' + ctx.owner) ?? []
      await tx.put({
        ['o:' + o.order_id]: o, ['managed-invoice:' + a.invoice.invoice_id]: { order_id: o.order_id, owner: ctx.owner },
        [idem]: { fp, oid: o.order_id }, [byQuote]: { fp, oid: o.order_id }, ['pinv:' + a.id]: { ...a, order_id: o.order_id },
        ['purchase-orders:' + ctx.owner]: [...mineIds, o.order_id], 'purchase-active': [...(await tx.get<string[]>('purchase-active') ?? []), o.order_id],
        'pilot-slots': publicGiftOrders(this.env) ? nextSlots : [...nextSlots, o.order_id], 'pinv-open': (await tx.get<string[]>('pinv-open') ?? []).filter(x => x !== a.id),
      })
      if ((await tx.getAlarm()) === null) await tx.setAlarm(t + 60_000)
      return { order: o, tronLast }
    })
    if (outcome === 'requote') return requote('quote_not_payable')
    if (outcome === 'paused') return perr(503, 'PURCHASE_PAUSED', { reason: 'new_orders_paused' })
    if (outcome === 'limit') return perr(409, 'ORDER_LIMIT_REACHED')
    if (outcome === 'busy') return requote('source_unavailable')
    if ('existing' in outcome) return (await this.recoverOrder(ctx, idem, byQuote, fp)) ?? perr(409, 'IDEMPOTENCY_CONFLICT')
    await this.openFunderOrder(outcome.order)
    if (outcome.tronLast) await this.tell(`Gift cards paid on TRON are at their limit: ${GIFT_TRON_HELD_MAX} receiving addresses in use by gift orders. New TRON gift quotes are refused until one is free again (two days after its order ended). Other coins and the OpenRouter checkout are not affected.`)
    const o = (await this.store.get<FunderOrder>('o:' + outcome.order.order_id))!
    return pjson(this.orderView(o), 201)
  }

  private async recoverOrder(ctx: Ctx, idem: string, byQuote: string, fp: string): Promise<Response | null> {
    const byKey = await this.store.get<{ fp: string; oid: string }>(idem)
    if (byKey) {
      if (byKey.fp !== fp) return perr(409, 'IDEMPOTENCY_CONFLICT')
      const o = await this.store.get<FunderOrder>('o:' + byKey.oid)
      return o && o.owner === ctx.owner ? pjson(this.orderView(o)) : perr(409, 'IDEMPOTENCY_CONFLICT')
    }
    const byQ = await this.store.get<{ fp: string; oid: string }>(byQuote)
    if (!byQ) return null
    // Same quote with a different payment method or delivery: conflict.
    if (byQ.fp !== fp) return perr(409, 'QUOTE_ALREADY_ORDERED')
    const saved = await this.store.transaction(async tx => {
      const old = await tx.get<{ fp: string; oid: string }>(idem)
      if (old && (old.fp !== fp || old.oid !== byQ.oid)) return false
      await tx.put(idem, byQ)
      return true
    })
    if (!saved) return perr(409, 'IDEMPOTENCY_CONFLICT')
    const o = await this.store.get<FunderOrder>('o:' + byQ.oid)
    return o && o.owner === ctx.owner ? pjson(this.orderView(o)) : perr(409, 'IDEMPOTENCY_CONFLICT')
  }

  /**
   * The single Intents create for this order, in process, with the ledger's
   * managed-invoice authorization (never the public allowlist). Then the
   * Intents READ is the source of truth for the payment instructions.
   */
  private async openFunderOrder(o: FunderOrder) {
    const { handleBitrefillFunderCreate, managedInvoiceAuthorization } = await import('../routes/bitrefill-invoice')
    const { resolveSource } = await import('../routes/create-invoice')
    const progress = { posted: false }
    let status = 0, body: any = null
    try {
      const r = await handleBitrefillFunderCreate(new Request('https://gift-purchase.internal/create-invoice', { method: 'POST' }), this.env as never,
        { provider: 'bitrefill', bitrefill: { invoiceId: o.invoice.invoice_id, address: o.invoice.address, amount: o.invoice.amount, expiresAt: o.invoice.expires_at }, source: alphaCoin(o.source) ? { ...ALPHA_ORDER_SOURCE } : { ...o.source } },
        resolveSource, null, null, { managed: managedInvoiceAuthorization(o.invoice.invoice_id, o.order_id), payinIntent: o.source.intent, dedicatedStellar: o.dedicatedStellar,
          ...isStellarXlm(o.source.chainId, o.source.tokenSymbol) && { nativeXlm: true as const },
          ...isZec(o.source) && { nativeZec: true as const }, progress })
      status = r.status
      body = await r.json().catch(() => null)
    } catch { status = 0 }
    if (status === 200 && body?.ok === true) {
      if (body.model !== 'funder' || body.invoiceId !== o.invoice.invoice_id || typeof body.rozoPaymentId !== 'string') {
        await this.update(o.order_id, ['opening'], { state: 'manual_review', case_reason: 'FUNDER_MODEL_MISMATCH', reconcile_stage: undefined })
        return
      }
      await this.update(o.order_id, ['opening'], { rozo_payment_id: body.rozoPaymentId })
      await this.adoptFromRead((await this.store.get<FunderOrder>('o:' + o.order_id))!)
      return
    }
    if (status === 409 && body?.error === 'DUPLICATE_INVOICE') { await this.adoptFromRead(o); return }
    if (status === 503 && body?.error === 'FUNDER_TIER_RECEIVER_MISMATCH') {
      await this.update(o.order_id, ['opening'], { state: 'manual_review', case_reason: 'FUNDER_DESTINATION_MISMATCH' })
      return
    }
    if (!progress.posted) {
      // Refused before the Intents POST: no order can exist upstream. The
      // managed claim stays on the invoice (reconciliation); the slot is freed.
      await this.cancelOpening(o, typeof body?.error === 'string' && /^[A-Z_]{1,48}$/.test(body.error) ? body.error : '')
      return
    }
    // Sent, outcome unknown (timeout, 5xx, malformed): read-only recovery only.
  }

  /** The buyer never saw payment instructions: close the order and free its slot. */
  private async cancelOpening(o: FunderOrder, reason: string) {
    await this.store.transaction(async tx => {
      const cur = await tx.get<FunderOrder>('o:' + o.order_id)
      if (!cur || cur.state !== 'opening') return
      await tx.put('o:' + o.order_id, { ...cur, state: 'cancelled', case_reason: 'PAYMENT_OPEN_REFUSED' + (reason ? ':' + reason : ''), changed: now() })
      await this.host.releaseSlot(tx as unknown as DurableObjectStorage, o.order_id)
    })
  }

  /** TRON and TON: the address and amount the buyer pays, on top of the verified Intents order. */
  private async openAlpha(o: FunderOrder, rozoPaymentId: string, orderExpiresAt: number | undefined) {
    if (o.state !== 'opening') return
    const billEnd = Date.parse(o.invoice.expires_at)
    // Nothing was ever shown, so nobody can have paid.
    if (now() - o.createAttemptedAt >= OPEN_RECOVERY_MS) { await this.cancelOpening(o, 'OPTION_TIMEOUT'); return }
    const r = await openAlphaPayment(this.env, o, rozoPaymentId, now())
    if (r.kind === 'retry') return
    if (r.kind === 'refused') {
      console.warn('[gift-alpha] option refused', o.source.tokenSymbol, o.source.chainId, r.reason)
      await this.cancelOpening(o, r.reason)
      return
    }
    if (o.openai_confirmed && o.source.tokenSymbol === 'USDT' && exactDecimal(r.payment.amount) !== exactDecimal(o.pricing.total)) {
      await this.cancelOpening(o, 'FACE_AMOUNT_MISMATCH')
      return
    }
    const payBy = Math.min(billEnd - PURCHASE_SETTLEMENT_MARGIN_MS, r.expiresAt, orderExpiresAt ?? Infinity)
    if (payBy <= now()) { await this.cancelOpening(o, 'OPTION_EXPIRED'); return }
    await this.update(o.order_id, ['opening'], { state: 'awaiting_payment', rozo_payment_id: rozoPaymentId, payment: r.payment, pay_by: payBy,
      settle_by: billEnd - ALPHA_SETTLE_MARGIN_MS, network_fee: r.networkFee, case_reason: undefined, reconcile_stage: undefined })
  }

  /** Read the Intents order by the ORIGINAL orderId and adopt it if it is exactly ours. */
  private async adoptFromRead(o: FunderOrder) {
    const { lookupOrder } = await import('../routes/bitrefill-invoice')
    const read = await lookupOrder(this.env as never, OPENROUTER_APP_ID, (this.env as { ROZO_INTENTS_API_KEY?: string }).ROZO_INTENTS_API_KEY, o.intents_order_id)
    const payin = read.state === 'found' ? read.row?.source?.stellarPayin : undefined
    // Reuse opening recovery and its timeout. Never issue another create or show a fallback address.
    const preparing = o.dedicatedStellar && payin?.mode === 'dedicated_address' && payin.status === 'pending'
    if (read.state === 'found' && !preparing) {
      const v = this.verifyCreated(read.row, o)
      if (!v.ok) {
        await this.update(o.order_id, ['opening', 'manual_review'], { state: 'manual_review', case_reason: v.reason, reconcile_stage: undefined })
        return
      }
      if (o.openai_confirmed && !alphaCoin(o.source) && ['USDC', 'USDT'].includes(o.source.tokenSymbol) && exactDecimal(v.payment.amount) !== exactDecimal(o.pricing.total)) {
        await this.update(o.order_id, ['opening', 'manual_review'], { state: 'manual_review', case_reason: 'FACE_AMOUNT_MISMATCH', reconcile_stage: undefined })
        return
      }
      if (alphaCoin(o.source)) { await this.openAlpha(o, v.payment.rozoPaymentId, v.expiresAt); return }
      const payBy = Math.min(Date.parse(o.invoice.expires_at) - PURCHASE_SETTLEMENT_MARGIN_MS, v.expiresAt ?? Infinity, v.lockedUntil ?? Infinity)
      await this.update(o.order_id, ['opening', 'manual_review'], {
        state: payBy > now() ? 'awaiting_payment' : 'expired', rozo_payment_id: v.payment.rozoPaymentId, payment: v.payment, pay_by: payBy,
        ...isZec(o.source) && { settle_by: Date.parse(o.invoice.expires_at) - PURCHASE_SETTLEMENT_MARGIN_MS, min_amount: zecMinAmount(read.row) },
        case_reason: undefined, reconcile_stage: undefined,
      }, x => x.state === 'opening' || x.reconcile_stage === 'payment_open')
      return
    }
    if (o.state === 'opening' && alphaCoin(o.source) && read.state === 'missing' && now() - o.createAttemptedAt >= OPEN_RECOVERY_MS) { await this.cancelOpening(o, 'ORDER_MISSING'); return }
    if (o.state === 'opening' && now() - o.createAttemptedAt >= OPEN_RECOVERY_MS)
      await this.update(o.order_id, ['opening'], { state: 'manual_review', case_reason: 'PAYMENT_OPEN_OUTCOME_UNKNOWN', reconcile_stage: 'payment_open' })
  }

  /** Exact identity, funder destination, amounts and source of the created order. */
  private verifyCreated(row: any, o: FunderOrder): { ok: true; payment: PaymentInstructions; expiresAt?: number; lockedUntil?: number } | { ok: false; reason: string } {
    const src = row?.source ?? {}, dest = row?.destination ?? {}
    const facts = readBitrefillFacts(row)
    const total = exactDecimal(o.pricing.total)
    const sym = String(src.tokenSymbol ?? '').toUpperCase()
    const booked = alphaCoin(o.source) ? ALPHA_ORDER_SOURCE : o.source
    const wantSym = o.source.chainId === 'lightning' ? 'BTC' : booked.tokenSymbol.toUpperCase()
    const identity = typeof row?.id === 'string' && (row.appId ?? row.app_id) === OPENROUTER_APP_ID && (row.orderId ?? row.order_id) === o.intents_order_id &&
      (!o.rozo_payment_id || row.id === o.rozo_payment_id)
    const destination = String(dest.chainId ?? '') === '8453' && String(dest.tokenSymbol ?? '').toUpperCase() === 'USDC' &&
      (absent(dest.tokenAddress) || same(dest.tokenAddress, BASE_USDC)) && same(dest.receiverAddress, o.funder) &&
      total !== null && exactDecimal(dest.amount) === total
    const marker = giftManagedMarker(row)
    const bound = !!marker && marker.order_id === o.order_id && !!facts && facts.invoiceId === o.invoice.invoice_id && facts.address === o.invoice.address.toLowerCase() &&
      facts.amountAtomic === parseUsdcAtomic(o.invoice.amount) && formatUsdcAtomic(facts.callerPaysAtomic) === o.pricing.total &&
      // Frozen fee 0 (since 2026-12-15) or 100 (older orders), equal to the
      // fee this order was quoted with; pricing recomputed from it.
      bitrefillFrozenPricingOk(facts) && facts.feeBps === o.pricing.fee_bps
    const ln = o.source.chainId === 'lightning' ? lightningPayment(src) : null
    const receiver = o.source.chainId === 'lightning' ? !!ln && absent(src.receiverAddress)
      : typeof src.receiverAddress === 'string' && src.receiverAddress.length >= 20 && src.receiverAddress.length <= 128 &&
      !/[\u0000-\u001f\s]/.test(src.receiverAddress) && !same(src.receiverAddress, o.invoice.address) && !same(src.receiverAddress, o.funder)
    const paySource = String(src.chainId ?? '') === booked.chainId && sym === wantSym && (exactDecimal(src.amount) ?? 0n) > 0n && receiver
    if (identity && (!marker || marker.order_id !== o.order_id)) return { ok: false, reason: 'GIFT_MARKER_MISMATCH' }
    if (!identity || !destination || !bound) return { ok: false, reason: 'FUNDER_DESTINATION_MISMATCH' }
    if (o.dedicatedStellar && (src.stellarPayin?.mode !== 'dedicated_address' || src.stellarPayin.status !== 'ready' ||
        !absent(src.receiverMemo) || !receiver || !StrKey.isValidEd25519PublicKey(src.receiverAddress)))
      return { ok: false, reason: 'PAYMENT_EVIDENCE_MISMATCH' }
    if (!paySource) return { ok: false, reason: 'PAYMENT_EVIDENCE_MISMATCH' }
    const exp = row?.expiresAt === undefined || row?.expiresAt === null ? undefined : Date.parse(String(row.expiresAt))
    if (exp !== undefined && !Number.isFinite(exp)) return { ok: false, reason: 'PAYMENT_EVIDENCE_MISMATCH' }
    const memo = typeof src.receiverMemo === 'string' && src.receiverMemo ? src.receiverMemo : undefined
    if (o.source.stellarWallet && (!memo || !/^[0-9]{8}$/.test(memo) || !StrKey.isValidEd25519PublicKey(src.receiverAddress) || src.stellarPayin?.mode === 'dedicated_address'))
      return { ok: false, reason: 'PAYMENT_EVIDENCE_MISMATCH' }
    const contract = o.source.intent === 'stellar_payin_contracts'
    if (!contract && (!absent(src.receiverAddressContract) || !absent(src.receiverMemoContract)))
      return { ok: false, reason: 'PAYMENT_EVIDENCE_MISMATCH' }
    if (contract && (src.receiverAddressContract !== STELLAR_BRIDGE_CONTRACT ||
        typeof src.receiverMemoContract !== 'string' || !/^memo_[0-9]{1,24}$/.test(src.receiverMemoContract)))
      return { ok: false, reason: 'PAYMENT_EVIDENCE_MISMATCH' }
    // Native XLM pays a shared address: only the order's own MEMO_TEXT (at most
    // 28 bytes) tells the payment apart, so without one nothing is payable. Its
    // price is locked until quoteExpiresAt; never ask for a payment past it.
    const xlm = isStellarXlm(o.source.chainId, o.source.tokenSymbol)
    const zec = isZec(o.source)
    const lock = xlm || zec ? Date.parse(String(row?.quoteExpiresAt ?? '')) : NaN
    // Transparent ZEC: one t1 address per order, 8 decimals, never a memo.
    if (zec && (!(absent(src.tokenAddress) || src.tokenAddress === 'native' || src.tokenAddress === 'ZEC') || !/^t1[1-9A-HJ-NP-Za-km-z]{33}$/.test(src.receiverAddress) ||
        memo || !/^\d+(?:\.\d{1,8})?$/.test(String(src.amount)) || !Number.isFinite(lock)))
      return { ok: false, reason: 'PAYMENT_EVIDENCE_MISMATCH' }
    if (xlm && (!(absent(src.tokenAddress) || src.tokenAddress === 'native' || src.tokenAddress === 'XLM') || !StrKey.isValidEd25519PublicKey(src.receiverAddress) ||
        !memo || new TextEncoder().encode(memo).length > 28 || !/^\d+(?:\.\d{1,7})?$/.test(String(src.amount)) || !Number.isFinite(lock)))
      return { ok: false, reason: 'PAYMENT_EVIDENCE_MISMATCH' }
    const solana = o.source.chainId === '900'
    const solanaScale = solana ? solanaDecimals(sym, src.tokenAddress) : undefined
    if (solana && solanaScale === undefined) return { ok: false, reason: 'PAYMENT_EVIDENCE_MISMATCH' }
    const decimals = solana ? solanaScale : xlm ? 7 : zec || ln ? 8 : String(src.chainId) === '8453' && sym === 'USDC' && same(src.tokenAddress, BASE_USDC) ? 6 : undefined
    return {
      ok: true, expiresAt: exp, ...(xlm || zec) && { lockedUntil: lock },
      payment: { rozoPaymentId: row.id, chainId: String(src.chainId), tokenSymbol: sym, tokenAddress: typeof src.tokenAddress === 'string' ? src.tokenAddress : '', amount: ln?.btc ?? String(src.amount), receiverAddress: ln?.invoice ?? src.receiverAddress, ...memo && { memo },
        ...(decimals !== undefined && { decimals }), ...(contract && { receiverAddressContract: src.receiverAddressContract, receiverMemoContract: src.receiverMemoContract }) },
    }
  }

  private async tell(text: string): Promise<boolean> {
    try {
      const { sendAlert } = await import('../utils/alert')
      const { redactForAlert } = await import('../utils/alert-redaction')
      return await sendAlert(this.env as never, redactForAlert(text))
    } catch { return false /* the order state is the record */ }
  }

  /** Payin evaluation from the Intents read (also used by the settle attest). */
  async refreshPayment(o: FunderOrder) {
    if (!['awaiting_payment', 'expired'].includes(o.state) || !o.payment || !o.pay_by) return
    const { lookupOrder } = await import('../routes/bitrefill-invoice')
    const read = await lookupOrder(this.env as never, OPENROUTER_APP_ID, (this.env as { ROZO_INTENTS_API_KEY?: string }).ROZO_INTENTS_API_KEY, o.intents_order_id)
    const expireIfDue = async () => { if (o.state === 'awaiting_payment' && now() > o.pay_by! + (isZec(o.source) ? ZEC_SEEN_GRACE_MS : alphaCoin(o.source) ? ALPHA_SEEN_GRACE_MS : 0)) await this.update(o.order_id, ['awaiting_payment'], { state: 'expired' }) }
    if (o.openai_confirmed && read.state !== 'found' && now() > o.pay_by) {
      if (now() < o.pay_by + EVIDENCE_TIMEOUT_MS) return
      await this.update(o.order_id, ['awaiting_payment', 'expired'], { state: 'manual_review', case_reason: 'PAYIN_EVIDENCE_INCOMPLETE' })
      return
    }
    if (read.state === 'error') return
    if (read.state === 'missing') { await expireIfDue(); return }
    const row = read.row, status = String(row?.status ?? row?.payment_status ?? '')
    if (INTENTS_PENDING.has(status) || INTENTS_EXPIRED.has(status)) {
      // ZEC is seen minutes before it confirms: never ask the buyer to pay
      // again (requote) while a payment is on its way.
      const z = isZec(o.source) ? (await import('../routes/webhook')).pickZecCustodyStatus(row?.source?.zec) : null
      if (z && (z.payinState === 'underpaid' || z.payinState === 'late_review')) {
        await this.update(o.order_id, ['awaiting_payment', 'expired'], { state: 'manual_review', case_reason: z.payinState === 'underpaid' ? 'UNDERPAID' : 'LATE_PAYIN',
          funding_verified: false, paid_amount: decimalString(BigInt(z.receivedZat) * 10n ** 10n), payin_seen: undefined })
        return
      }
      const seen = !!z && (['seen', 'confirming', 'eligible', 'reorged'].includes(z.payinState) || BigInt(z.receivedZat) > 0n)
      if (seen && now() > (o.settle_by ?? o.pay_by)) {
        // Too late to pay this bill even if it confirms now: a person decides.
        await this.update(o.order_id, ['awaiting_payment', 'expired'], { state: 'manual_review', case_reason: 'LATE_PAYIN', funding_verified: false, payin_seen: undefined })
        return
      }
      if (seen) {
        if (!o.payin_seen || o.state === 'expired') await this.update(o.order_id, ['awaiting_payment', 'expired'], { state: 'awaiting_payment', payin_seen: true })
        return
      }
      const short = alphaCoin(o.source) ? alphaShortfall(row) : null
      if (short !== null) {
        // Too little to be credited. Asking for the full amount again would be
        // wrong, and the bill will not wait: a person decides.
        await this.update(o.order_id, ['awaiting_payment', 'expired'], { state: 'manual_review', case_reason: 'UNDERPAID', funding_verified: false, paid_amount: short })
        return
      }
      // Allow Intents time to publish an authoritative expiry. No pay or requote action during the gap.
      if (o.openai_confirmed && INTENTS_PENDING.has(status) && now() > o.pay_by && now() < o.pay_by + EVIDENCE_TIMEOUT_MS) return
      if (o.openai_confirmed && now() > o.pay_by &&
          (!INTENTS_EXPIRED.has(status) || row.source?.txHash || row.source?.confirmedAt ||
            (!absent(row.source?.amountReceived) && exactDecimal(row.source.amountReceived) !== 0n) || !this.verifyCreated(row, o).ok)) {
        await this.update(o.order_id, ['awaiting_payment', 'expired'], { state: 'manual_review', case_reason: 'PAYIN_EVIDENCE_INCOMPLETE' })
        return
      }
      if (z && o.payin_seen) await this.update(o.order_id, ['awaiting_payment'], { payin_seen: undefined })
      await expireIfDue()
      return
    }
    if (INTENTS_RETURNED.has(status)) { await this.update(o.order_id, ['awaiting_payment', 'expired'], { state: 'manual_review', case_reason: 'PAYIN_RETURNED_UPSTREAM' }); return }
    const paidOut = INTENTS_PAID_OUT.has(status)
    if (!paidOut && !INTENTS_PAYIN_DETECTED.has(status)) return
    const v = this.verifyCreated(row, o)
    const alpha = alphaCoin(o.source) ? alphaReceived(row, o.payment) : undefined
    if (!v.ok || v.payment.rozoPaymentId !== o.payment.rozoPaymentId || alpha === 'mismatch' ||
      (alpha === undefined && (exactDecimal(v.payment.amount) !== exactDecimal(o.payment.amount) || v.payment.receiverAddress !== o.payment.receiverAddress)) ||
      (isStellarXlm(o.source.chainId, o.source.tokenSymbol) && v.payment.memo !== o.payment.memo)) {
      await this.update(o.order_id, ['awaiting_payment', 'expired'], { state: 'manual_review', case_reason: 'PAYIN_EVIDENCE_MISMATCH' })
      return
    }
    const src = row.source ?? {}
    // A Lightning invoice has a fixed amount and is paid in full or not at all;
    // upstream confirms it without a received amount.
    const lightning = o.source.chainId === 'lightning'
    const want = exactDecimal(o.payment.amount), got = alpha !== undefined ? (alpha === null ? null : alpha * 10n ** 12n) : lightning ? (absent(src.amountReceived) ? want : null) : exactDecimal(src.amountReceived)
    const confirmed = typeof src.confirmedAt === 'string' ? Date.parse(src.confirmedAt) : NaN
    if (got === null || !Number.isFinite(confirmed)) {
      // Never advance on partial evidence; review after a bounded wait.
      if (o.evidence_since === undefined) await this.update(o.order_id, [o.state], { evidence_since: now() })
      else if (now() - o.evidence_since >= EVIDENCE_TIMEOUT_MS) await this.update(o.order_id, ['awaiting_payment', 'expired'], { state: 'manual_review', case_reason: 'PAYIN_EVIDENCE_INCOMPLETE' })
      return
    }
    const paid_amount = decimalString(got)
    if (o.openai_confirmed && want !== null && got !== want) {
      await this.update(o.order_id, ['awaiting_payment', 'expired'], { state: 'manual_review', case_reason: got > want ? 'OVERPAID' : 'UNDERPAID', funding_verified: false, paid_amount })
      return
    }
    // Upstream accepts a small shortfall and still pays the bill's wallet in
    // full, so the same shortfall may deliver the card (rounded up, so never
    // more than GIFT_SHORTFALL_BPS below the asked amount).
    const least = o.min_amount !== undefined ? exactDecimal(o.min_amount)
      : want === null || isZec(o.source) ? want : (want * (10_000n - giftShortfallBps(this.env)) + 9_999n) / 10_000n
    if (want === null || least === null || got < least) {
      await this.update(o.order_id, ['awaiting_payment', 'expired'], { state: 'manual_review', case_reason: 'UNDERPAID', funding_verified: false, paid_amount })
      return
    }
    if (confirmed > (o.settle_by ?? o.pay_by)) {
      await this.update(o.order_id, ['awaiting_payment', 'expired'], { state: 'manual_review', case_reason: 'LATE_PAYIN', funding_verified: false, paid_amount })
      return
    }
    const dest = row.destination ?? {}
    const payoutTx = typeof dest.txHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(dest.txHash) ? dest.txHash : undefined
    await this.update(o.order_id, ['awaiting_payment', 'expired'], {
      state: 'payment_received', funding_verified: true, paid_amount, evidence_since: undefined, paid_seen: now(),
      payout: paidOut && payoutTx ? { status: 'completed', tx_hash: payoutTx } : { status: status === 'payment_payout_started' || paidOut ? 'started' : 'none' },
    })
  }

  /** Bounded, idempotent progress of one funder order. Never pays anything. */
  async advance(o: FunderOrder) {
    if (o.state === 'opening' || (o.state === 'manual_review' && o.reconcile_stage === 'payment_open')) { await this.adoptFromRead(o); return }
    if (o.state === 'awaiting_payment' || o.state === 'expired') {
      await this.refreshPayment(o)
      o = (await this.store.get<FunderOrder>('o:' + o.order_id))!
    }
    if (o.state === 'payment_received' || (o.state === 'manual_review' && o.reconcile_stage === 'settlement')) {
      // Payout stage from the Intents read; supplier stage from the settle record.
      if (o.payout?.status !== 'completed') {
        const { lookupOrder } = await import('../routes/bitrefill-invoice')
        const read = await lookupOrder(this.env as never, OPENROUTER_APP_ID, (this.env as { ROZO_INTENTS_API_KEY?: string }).ROZO_INTENTS_API_KEY, o.intents_order_id)
        if (read.state === 'found') {
          const st = String(read.row?.status ?? ''), tx = read.row?.destination?.txHash
          const payout = INTENTS_PAID_OUT.has(st) && typeof tx === 'string' && /^0x[0-9a-fA-F]{64}$/.test(tx) ? { status: 'completed' as const, tx_hash: tx }
            : INTENTS_PAYIN_DETECTED.has(st) && st !== 'payment_payin_completed' ? { status: 'started' as const } : o.payout
          if (INTENTS_RETURNED.has(st)) await this.update(o.order_id, ['payment_received'], { state: 'manual_review', case_reason: 'PAYOUT_FAILED', reconcile_stage: undefined })
          else if (payout && JSON.stringify(payout) !== JSON.stringify(o.payout)) await this.update(o.order_id, [o.state], { payout })
        }
      }
      o = (await this.store.get<FunderOrder>('o:' + o.order_id))!
      const { loadRecord } = await import('../routes/webhook')
      const rec = await loadRecord(this.env as never, o.intents_order_id).catch(() => null)
      const status = rec?.status
      if (status === 'paid') {
        await this.update(o.order_id, ['payment_received', 'manual_review'], { state: 'supplier_paid', supplier_settlement: 'paid', case_reason: undefined, reconcile_stage: undefined },
          x => x.state === 'payment_received' || x.reconcile_stage === 'settlement')
        o = (await this.store.get<FunderOrder>('o:' + o.order_id))!
      } else if (status === 'paying' || status === 'pay_invoice_unknown' || (status === 'manual_review' && rec?.bitrefillUnknownOrigin)) {
        const s = status === 'paying' ? 'paying' as const : 'unknown' as const
        if (o.supplier_settlement !== s) await this.update(o.order_id, [o.state], { supplier_settlement: s })
        if (status === 'manual_review' && o.state === 'payment_received')
          await this.update(o.order_id, ['payment_received'], { state: 'manual_review', case_reason: 'SUPPLIER_SETTLEMENT_UNKNOWN', reconcile_stage: 'settlement' })
      } else if (status === 'manual_review' || status === 'failed_pay_invoice' || status === 'order_binding_failed' || status === 'failed_insufficient_balance') {
        // Payout complete but the invoice can no longer be paid as frozen
        // (late payin, refused, binding): frozen for review, no top-up.
        if (o.state === 'payment_received') await this.update(o.order_id, ['payment_received'], { state: 'manual_review', case_reason: 'SUPPLIER_SETTLEMENT_FAILED', reconcile_stage: 'settlement' })
      } else if (o.state === 'payment_received' && Date.parse(o.invoice.expires_at) + EVIDENCE_TIMEOUT_MS < now()) {
        await this.update(o.order_id, ['payment_received'], { state: 'manual_review', case_reason: 'SUPPLIER_NOT_PAID_BEFORE_EXPIRY', reconcile_stage: 'settlement' })
      }
    }
    if (o.state === 'supplier_paid' || (o.state === 'manual_review' && o.reconcile_stage === 'delivery')) {
      const waiting = o.state === 'supplier_paid', timeout = waiting && now() - o.changed >= EVIDENCE_TIMEOUT_MS * 4
      try {
        const d = await this.host.supplier().readDelivery(o.invoice, o.selection)
        if (!d) { if (timeout) await this.update(o.order_id, ['supplier_paid'], { state: 'manual_review', case_reason: 'DELIVERY_TIMEOUT', reconcile_stage: 'delivery' }); return }
        const content = JSON.stringify({ ...d.code && { code: d.code }, ...d.pin && { pin: d.pin }, ...d.url && { url: d.url } })
        const iv = crypto.getRandomValues(new Uint8Array(12))
        const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(o.order_id) }, await this.host.contentKey(), new TextEncoder().encode(content))
        await this.update(o.order_id, [o.state], { state: 'ready', delivery: { iv: [...iv], cipher: [...new Uint8Array(cipher)] }, claim_until: now() + CLAIM_WINDOW_MS, case_reason: undefined, reconcile_stage: undefined })
      } catch {
        if (timeout) await this.update(o.order_id, ['supplier_paid'], { state: 'manual_review', case_reason: 'DELIVERY_STATUS_TIMEOUT', reconcile_stage: 'delivery' })
      }
    }
  }

  needsWork(o: FunderOrder, t = now()): boolean {
    switch (o.state) {
      case 'opening': case 'awaiting_payment': case 'payment_received': case 'supplier_paid': return true
      case 'expired': return t <= Date.parse(o.invoice.expires_at) + 86_400_000
      case 'manual_review': return !!o.reconcile_stage && t <= Date.parse(o.invoice.expires_at) + 7 * 86_400_000
      case 'ready': case 'claimed': return !!o.delivery && !!o.claim_until && t >= o.claim_until
      default: return false
    }
  }

  /** Alarm: bounded batch of funder orders with pending work, plus slot hygiene. */
  async alarm() {
    await this.releaseStaleInvoices()
    const all = await this.store.get<string[]>('purchase-active') ?? []
    if (!all.length) return
    const keep: string[] = [], work: FunderOrder[] = []
    for (const oid of all) {
      const o = await this.store.get<FunderOrder>('o:' + oid)
      if (!o || o.settlement !== 'funder') continue
      if (this.needsWork(o)) { keep.push(oid); if (work.length < ALARM_BATCH) work.push(o) }
      else if ((o.state === 'ready' || o.state === 'claimed') && o.delivery && o.claim_until) keep.push(oid)
    }
    for (const o of work) {
      try {
        if ((o.state === 'ready' || o.state === 'claimed') && o.delivery && o.claim_until && now() >= o.claim_until)
          await this.update(o.order_id, [o.state], o.state === 'ready' ? { state: 'manual_review', delivery: undefined, case_reason: 'UNCLAIMED_CONTENT_EXPIRED' } : { delivery: undefined })
        else { try { await this.advance(o) } finally { await this.tellLate(o.order_id) } }
      } catch { /* one order's failure does not stop the others */ }
    }
    await this.store.transaction(async tx => {
      const cur = await tx.get<string[]>('purchase-active') ?? []
      // Move processed entries behind waiting ones so a slow first batch
      // cannot starve orders beyond the pilot's original 20-slot ceiling.
      const processed = new Set(work.map(o => o.order_id))
      const active = cur.filter(x => keep.includes(x) || !all.includes(x))
      await tx.put('purchase-active', [...active.filter(x => !processed.has(x)), ...active.filter(x => processed.has(x))])
    })
  }

  /** Paid and still no card after LATE_CARD_MS: ops are told once. Buyers are told the same 5 minutes (gift page, chat). */
  private async tellLate(oid: string) {
    const waiting = ['payment_received', 'supplier_paid']
    const o = await this.store.get<FunderOrder>('o:' + oid)
    if (!o || o.settlement !== 'funder' || !waiting.includes(o.state) || o.late_told || !o.paid_seen || now() - o.paid_seen < LATE_CARD_MS) return
    const told = await this.store.transaction(async tx => {
      const cur = await tx.get<FunderOrder>('o:' + oid)
      // `changed` stays: it times the delivery timeout.
      if (!cur || cur.late_told || !waiting.includes(cur.state)) return false
      await tx.put('o:' + oid, { ...cur, late_told: now() })
      return true
    })
    if (!told) return
    const sent = await this.tell(`⚠️ Gift card order ${oid} is paid but has no card after ${Math.round((now() - o.paid_seen) / 60_000)} minutes (${o.state === 'supplier_paid' ? 'the supplier has the money and has not delivered' : 'the supplier is not paid yet'}).\nBill order: ${o.intents_order_id}. The check goes on by itself; look at it now, the buyer was told we would.`)
    // Not delivered: the next run tries again.
    if (!sent) await this.store.transaction(async tx => {
      const cur = await tx.get<FunderOrder>('o:' + oid)
      if (cur?.late_told) await tx.put('o:' + oid, { ...cur, late_told: undefined })
    })
  }
  private async update(oid: string, from: string[], patch: Partial<FunderOrder>, extra?: (o: FunderOrder) => boolean) {
    const before = await this.store.transaction(async tx => {
      const cur = await tx.get<FunderOrder>('o:' + oid)
      if (!cur || cur.settlement !== 'funder' || !from.includes(cur.state) || (extra && !extra(cur))) return null
      await tx.put('o:' + oid, { ...cur, ...patch, changed: now() })
      return cur
    })
    // A buyer may have paid and has no card: a person is told once, whatever
    // the coin or the reason. An order that never showed an address is not one.
    if (before && patch.state === 'manual_review' && ['awaiting_payment', 'expired', 'payment_received', 'supplier_paid'].includes(before.state)) {
      const got = patch.paid_amount ?? before.paid_amount
      await this.tell(`Gift card order ${oid} needs review: ${patch.case_reason ?? 'UNKNOWN'}.\nThe buyer paid with ${before.source.tokenSymbol} on chain ${before.source.chainId}${got ? `, received ${got}${before.payment ? ' of ' + before.payment.amount : ''}` : ''}, and has no card yet. Bill order: ${before.intents_order_id}. Finish or refund by hand.`)
    }
    return !!before
  }

  // ── Status ─────────────────────────────────────────────────────────────────
  orderView(o: FunderOrder) {
    const t = now(), { payment_status, fulfillment_status, ready } = orderStages(o, t)
    const origin = this.env.GIFT_CLAIM_ORIGIN
    let payment = o.payment
    if (payment?.chainId === '900') {
      const decimals = solanaDecimals(payment.tokenSymbol, payment.tokenAddress)
      payment = decimals === undefined ? undefined : { ...payment, decimals }
    }
    const payable = o.state === 'awaiting_payment' && !o.payin_seen && !!payment && !!o.pay_by && o.pay_by > t
    const next_action = payable ? { type: 'pay', payment: o.source.stellarWallet ? { ...payment, stellarWallet: true } : payment, pay_by: iso(o.pay_by!) }
      : ready && o.claim_mode === 'guest' ? { type: 'claim_with_guest_session' }
      : ready && origin ? { type: 'open_owner_claim_page', url: origin + '/claim-pk/' + o.order_id }
        : fulfillment_status === 'review_required' ? { type: 'contact_support' }
          : payment_status === 'expired' ? { type: 'requote' }
            : fulfillment_status === 'completed' ? { type: 'none' } : { type: 'wait', poll_after_seconds: 15 }
    return {
      order_id: o.order_id, product_id: o.product.product_id, brand: o.product.brand, country: o.product.country, package_id: o.product.custom ? null : o.product.package_id,
      ...o.product.custom && { amount_type: 'custom' },
      face: { amount: o.product.face_amount, currency: o.product.face_currency },
      total: { amount: o.pricing.total, currency: 'USDC' }, service_fee: { amount: o.pricing.fee, currency: 'USDC', bps: o.pricing.fee_bps },
      ...o.network_fee && { network_fee: { amount: o.network_fee, currency: 'USDC' } },
      payment_status, ...o.state === 'awaiting_payment' && o.payin_seen && { payment_detected: true }, ...o.funding_verified && o.paid_amount && { paid: { amount: o.paid_amount, currency: o.payment?.tokenSymbol ?? 'USDC' } },
      payout: { status: o.payout?.status ?? 'none', ...o.payout?.tx_hash && { tx_hash: o.payout.tx_hash } },
      supplier_settlement: { status: o.supplier_settlement ?? 'none' },
      fulfillment_status, ...o.case_reason && { case_reason: o.case_reason },
      next_action, created_at: iso(o.created), updated_at: iso(o.changed),
    }
  }

  /** The gift stays encrypted until the signed guest owner explicitly asks to reveal it.
   * Keep delivery recoverable on a lost response. Only the latest reveal token can ACK.
   * Revoking admission prevents new purchases; an existing buyer can still collect.
   */
  private async guestClaim(ctx: Ctx, oid: string, ack: boolean, body: Record<string, unknown>): Promise<Response> {
    const missing = () => perr(404, 'NOT_FOUND')
    if (ctx.kind !== 'guest') return missing()
    if (ack) {
      if (Object.keys(body).length !== 1 || typeof body.ack_token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.ack_token)) return missing()
      const ackHash = await hash(body.ack_token)
      const done = await this.store.transaction(async tx => {
        const o = await tx.get<FunderOrder>('o:' + oid)
        if (o?.claim_mode !== 'guest' || o.owner !== ctx.owner || o.state !== 'claimed' || o.guest_ack_hash !== ackHash) return false
        if (o.claim_acknowledged) return true
        if (!o.delivery || !o.claim_until || o.claim_until <= now()) return false
        await tx.put('o:' + oid, { ...o, claim_acknowledged: true, delivery: undefined, changed: now() })
        return true
      })
      return done ? pjson({ acknowledged: true }) : missing()
    }
    if (Object.keys(body).length) return missing()
    const token = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    const tokenHash = await hash(token)
    const delivery = await this.store.transaction(async tx => {
      const o = await tx.get<FunderOrder>('o:' + oid)
      if (o?.claim_mode !== 'guest' || o.owner !== ctx.owner || !['ready', 'claimed'].includes(o.state) ||
          !o.delivery || !o.claim_until || o.claim_until <= now() || o.claim_acknowledged) return null
      await tx.put('o:' + oid, { ...o, state: 'claimed', changed: now(), guest_ack_hash: tokenHash })
      return o.delivery
    })
    if (!delivery) return missing()
    try {
      const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(delivery.iv),
        additionalData: new TextEncoder().encode(oid) }, await this.host.contentKey(), new Uint8Array(delivery.cipher))
      const { code, pin, url } = JSON.parse(new TextDecoder().decode(bytes))
      return pjson({ ...(typeof code === 'string' && { code }), ...(typeof pin === 'string' && { pin }),
        ...(typeof url === 'string' && url.startsWith('https://') && { url }), ack_token: token })
    } catch { return missing() }
  }

  private async readOrder(ctx: Ctx, oid: string): Promise<Response> {
    let o = await this.store.get<FunderOrder>('o:' + oid)
    // Anyone else, and any legacy order: 404, never 403.
    if (!o || o.settlement !== 'funder' || o.owner !== ctx.owner) return perr(404, 'NOT_FOUND')
    if (this.needsWork(o) && !['ready', 'claimed'].includes(o.state)) {
      const due = await this.store.transaction(async tx => {
        const last = await tx.get<number>('ppoll:' + oid) ?? 0
        if (now() - last < POLL_MIN_INTERVAL_MS) return false
        await tx.put('ppoll:' + oid, now())
        return true
      })
      if (due) { try { await this.advance(o) } catch { /* reconcile later */ } o = (await this.store.get<FunderOrder>('o:' + oid))! }
    }
    return pjson(this.orderView(o))
  }
  private async listOrders(ctx: Ctx): Promise<Response> {
    const ids = (await this.store.get<string[]>('purchase-orders:' + ctx.owner) ?? []).slice(-20).reverse()
    const orders = []
    for (const id of ids) { const o = await this.store.get<FunderOrder>('o:' + id); if (o && o.owner === ctx.owner && o.settlement === 'funder') orders.push(this.orderView(o)) }
    return pjson({ orders })
  }

  // ── Delegations ────────────────────────────────────────────────────────────
  private async delegations(ctx: Ctx, method: string, route: string, b: Record<string, unknown>): Promise<Response> {
    const t = now()
    if (route === '/buyer/delegations' && method === 'GET') {
      return pjson({ delegations: await listDelegations(this.store, ctx.owner, t) })
    }
    if (route === '/buyer/delegations' && method === 'POST') {
      // Creation needs the same eligibility as a purchase (live session authority).
      const binding = await this.host.authorizedBinding(ctx.owner)
      if (!binding) return perr(404, 'NOT_FOUND')
      const parsed = parseDelegationBody(b)
      if (!parsed.ok) return perr(422, 'INPUT_REQUIRED', { fields: parsed.fields })
      const created = await this.store.transaction(tx => createDelegation(tx as unknown as DurableObjectStorage, ctx.owner, binding.wallet, parsed.label, parsed.days, t))
      if (!created) return perr(409, 'DELEGATION_LIMIT_REACHED')
      // The secret is returned once and never stored.
      return pjson({ ...delegationView(created.record, t), secret: created.secret }, 201)
    }
    const m = route.match(/^\/buyer\/delegations\/(dlg_[a-f0-9]{32})$/)
    if (m && method === 'DELETE') {
      const ok = await this.store.transaction(tx => revokeDelegation(tx as unknown as DurableObjectStorage, ctx.owner, m[1], t))
      return ok ? pjson({ id: m[1], status: 'revoked' }) : perr(404, 'NOT_FOUND')
    }
    return perr(404, 'NOT_FOUND')
  }
}


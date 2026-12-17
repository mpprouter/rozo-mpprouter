/**
 * Founder-only live pilot: configuration gate and the real supplier adapter.
 *
 * The adapter offers the same operations the simulator answers (invoice,
 * intents, payin/payout status, delivery) as typed calls; there is no
 * "settle" operation because the money design is direct pay: the buyer pays
 * a Rozo Intents exactOut order (appId wallet_bitrefillpay) whose receiver is
 * the Bitrefill invoice address, and Rozo Intents pays Bitrefill. No
 * Rozo-controlled funder wallet is used (BITREFILL_FUNDER_SEND_ENABLED and
 * bitrefill-settle.ts are never involved).
 */
import { supplierKey } from './supplier-account'
import { publicGiftOrders } from './public-orders'
import type { Env } from '../index'
import type { GiftEnv } from './auth'
import { approvedProducts } from './bitrefill-catalog'
import { createGiftAuthorityClient, exactHttpsOrigin } from './authority'
import {
  createUnpaidBitrefillInvoice, lookupBitrefillProduct, readBitrefillDelivery,
  type BitrefillDelivery, type BitrefillFetch, type BitrefillProductSelection,
} from './bitrefill-procure'
// Loaded lazily: the Worker bundle includes it, and simulation-only code paths
// (and their tests) never load the create-invoice dependency graph.
const directPay=()=>import('../routes/bitrefill-invoice')
/** Same values as bitrefill-invoice.ts BITREFILL_APP_ID / bitrefillOrderId (checked by tests). */
export const BITREFILL_APP_ID='wallet_bitrefillpay'
export const bitrefillOrderId=(invoiceId:string)=>'bitrefill_'+invoiceId
import { parseUsdcAtomic, formatUsdcAtomic } from '../routes/checkout-web-pricing'

export interface PilotConfig {
  maxFaceAtomic: bigint
  maxOrders: number
  paymentOrigin: string
  authority: Fetcher
}

/** GIFT_PILOT_MAX_ORDERS may not exceed this (one alarm batch covers all). */
export const PILOT_MAX_ORDERS_CEILING = 20
/** Public orders: single card cap (USD face, or supplier USDC invoice for other currencies). Founder 2026-12-15: 120 -> 250. */
export const PUBLIC_MAX_FACE_ATOMIC = 250_000_000n
const positiveDecimal = /^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/
const hex64 = /^[a-f0-9]{64}$/
const edKey = /^[A-Za-z0-9_-]{43}$/

/**
 * Fail closed: null unless every required name is present and valid. The
 * caller answers 404 exactly as when the feature is disabled; there is no
 * fallback to simulation. GIFT_PILOT_FEE_BPS must be exactly "0": in direct
 * pay an extra service fee cannot be collected.
 */
export function pilotConfig(env: GiftEnv): PilotConfig | null {
  const e = env as GiftEnv & Partial<Env>
  try {
    if (e.GIFT_PILOT_LIVE_ENABLED !== 'true' || e.GIFT_SIMULATION_ENABLED === 'true' || e.GIFT_READONLY_CATALOG_ENABLED === 'true') return null
    if (!e.GIFT_CARDS || !e.GIFT_BUYER_PUBLIC_KEY || !edKey.test(e.GIFT_BUYER_PUBLIC_KEY) || !e.GIFT_CLAIM_PUBLIC_KEY || !edKey.test(e.GIFT_CLAIM_PUBLIC_KEY)) return null
    if (!e.GIFT_OWNER_SALT || e.GIFT_OWNER_SALT.length < 32 || !exactHttpsOrigin(e.GIFT_CLAIM_ORIGIN)) return null
    // The variable must be present; an explicitly EMPTY list (or only
    // separators) is valid config with zero eligible wallets: existing orders
    // keep running and every new-purchase step refuses. Missing or any
    // malformed entry disables the pilot (fail closed).
    if (typeof e.GIFT_PILOT_WALLETS !== 'string') return null
    const wallets = e.GIFT_PILOT_WALLETS.split(',').map(x => x.trim()).filter(Boolean)
    if (!wallets.every(w => hex64.test(w))) return null
    if (!e.BITREFILL_API_KEY || /[\r\n]/.test(e.BITREFILL_API_KEY) || !approvedProducts(e.GIFT_BITREFILL_PRODUCTS_JSON)) return null
    if (e.GIFT_PILOT_FEE_BPS !== '0') return null
    if (!e.GIFT_PILOT_MAX_FACE_USD || !positiveDecimal.test(e.GIFT_PILOT_MAX_FACE_USD) || parseUsdcAtomic(e.GIFT_PILOT_MAX_FACE_USD) <= 0n) return null
    // Hard ceiling: the alarm poller is tested for at most this many open orders.
    if (!e.GIFT_PILOT_MAX_ORDERS || !/^[1-9]\d?$/.test(e.GIFT_PILOT_MAX_ORDERS) || Number(e.GIFT_PILOT_MAX_ORDERS) > PILOT_MAX_ORDERS_CEILING) return null
    const content = Uint8Array.from(atob(e.GIFT_CONTENT_KEY ?? ''), x => x.charCodeAt(0))
    if (content.length !== 32) return null
    const paymentOrigin = exactHttpsOrigin(e.GIFT_PILOT_PAYMENT_ORIGIN)
    if (!paymentOrigin) return null
    // Direct pay prerequisites on this Worker (create-invoice "bitrefill").
    if (e.BITREFILL_ENABLED !== 'true' || !e.ROZO_BITREFILL_API_KEY || !e.ROZO_INTENTS_API_KEY || !e.ATOMIC_STORE) return null
    if (!e.GIFT_PILOT_AUTHORITY_ORIGIN || !e.GIFT_PILOT_AUTHORITY_KEY) return null
    const binding = e.GIFT_PILOT_SESSION_AUTHORITY
    const authority = createGiftAuthorityClient(e.GIFT_PILOT_AUTHORITY_ORIGIN, e.GIFT_PILOT_AUTHORITY_KEY,
      binding ? (url, init) => binding.fetch(url, init) : (url, init) => fetch(url, init))
    const configuredFace = parseUsdcAtomic(e.GIFT_PILOT_MAX_FACE_USD)
    const maxFaceAtomic = publicGiftOrders(e) && configuredFace > PUBLIC_MAX_FACE_ATOMIC ? PUBLIC_MAX_FACE_ATOMIC : configuredFace
    return { maxFaceAtomic, maxOrders: Number(e.GIFT_PILOT_MAX_ORDERS), paymentOrigin, authority }
  } catch { return null }
}

// ── Rozo Intents status table ───────────────────────────────────────────────
// Every status string below is taken from main's existing code and matches
// rozo-intents-api shared/types.ts:31-46 (read statically at 2d353341, not
// yet against a live order). Any status not listed is "unknown" and never
// advances an order. payment_payout_review is a daily-limit hold in Intents,
// not terminal: it stays payment_received and surfaces
// PAYOUT_HELD_IN_INTENTS_REVIEW after the payout window.
/** Payin detected, payout not yet complete: checkout-control-admin.ts:54-59 (PAYIN_LIKE). */
export const INTENTS_PAYIN_DETECTED: ReadonlySet<string> = new Set([
  'payment_payin_completed', 'payment_payout_started', 'payment_bridging', 'payment_payout_review',
])
/** Paid out (needs a destination tx hash too): bitrefill-settle.ts:95 ORDER_PAID_OUT, funder-address.ts:396-399, tx hash rule bitrefill-settle.ts:204. */
export const INTENTS_PAID_OUT: ReadonlySet<string> = new Set(['payment_payout_completed', 'payment_completed'])
/** Not paid yet: existing-order.ts:29 (payment_unpaid); payment_started is "money in flight" (create-invoice.ts:1295), still waiting. */
export const INTENTS_PENDING: ReadonlySet<string> = new Set(['payment_unpaid', 'payment_started'])
/** Order ended upstream: existing-order.ts:141. */
export const INTENTS_EXPIRED: ReadonlySet<string> = new Set(['payment_expired'])
/** Funds returned or failed: existing-order.ts:143 (RETURNED_STATUSES). */
export const INTENTS_RETURNED: ReadonlySet<string> = new Set(['payment_refunded', 'payment_bounced', 'payment_failed'])

export type PilotMethod = { chain_id: string, token_symbol: string }
export const PILOT_METHODS: PilotMethod[] = [{ chain_id: '8453', token_symbol: 'USDC' }, { chain_id: 'stellar', token_symbol: 'USDC' }]
/**
 * Canonical assets the pilot accepts, from constants already on main:
 * Base USDC contract create-invoice.ts:129 (BASE_USDC_ADDRESS, also
 * bitrefill-invoice.ts:63 and the destination sent at :322); Stellar USDC
 * code+issuer create-invoice.ts:231 (SUPPORTED_SOURCE '1500'). No other asset
 * is offered. Base addresses compare case-insensitively, Stellar exactly.
 */
export const PILOT_ASSETS: Record<string, { chainId: string, tokenSymbol: 'USDC', assetId: string, evm: boolean }> = {
  '8453:USDC': { chainId: '8453', tokenSymbol: 'USDC', assetId: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', evm: true },
  'stellar:USDC': { chainId: '1500', tokenSymbol: 'USDC', assetId: 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN', evm: false },
}
const DEST = PILOT_ASSETS['8453:USDC']
export const STELLAR_USDC_ASSET = PILOT_ASSETS['stellar:USDC'].assetId

export interface PilotInvoice { invoice_id: string, line_id: string, chain_id: '8453', token_address: string, address: string, amount: string, expires_at: string, external: true }
export interface PilotDeposit { chain_id: string, token_symbol: 'USDC', address: string, memo?: string, amount: string }
export interface PilotPayment { payment_id: string, chain_id: string, token_symbol: 'USDC', total: string, expires_at: string, deposit: PilotDeposit }
/**
 * local_refusal: the direct handler refused during its local input checks,
 * before its first outbound call (bitrefill-invoice.ts handleBitrefillDirectCreate,
 * the returns before `progress.network = true`), so nothing reached Rozo
 * Intents. Any other non-success may have reached upstream and is `unknown`.
 * mismatch: present fields contradict the frozen order. incomplete: a required
 * field is absent (verification pending).
 */
export type PaymentOpen = { ok: true, payment: PilotPayment } | { ok: false, outcome: 'local_refusal' | 'unknown' | 'mismatch' | 'incomplete' }
export type PaymentLookup = { found: true, open: PaymentOpen } | { found: false, error: boolean }

export type Evidence = 'ok' | 'mismatch' | 'incomplete'
export type IntentsObservation =
  | { kind: 'unreadable' }
  | { kind: 'missing' }
  | { kind: 'pending' | 'expired' | 'returned' | 'unknown', status: string }
  | { kind: 'payin' | 'paid_out', status: string, evidence: Evidence, receivedAt: number, paidAmount?: string, payout?: Evidence, payoutTxHash?: string, payoutAt?: number }

/**
 * Exact decimal at 7 places (BigInt): Intents amounts are 6-decimal on EVM and
 * up to 7 on Stellar (rozo-intents-api shared/database.ts:1093, :1115). Never
 * floats, never string equality.
 */
export function toScaled7(v: unknown): bigint | null {
  if (typeof v === 'number' && Number.isFinite(v)) v = String(v)
  if (typeof v !== 'string') return null
  const m = /^(0|[1-9]\d{0,11})(?:\.(\d{1,7}))?$/.exec(v)
  return m ? BigInt(m[1]) * 10_000_000n + BigInt((m[2] ?? '').padEnd(7, '0')) : null
}
export function fromScaled7(n: bigint): string {
  const whole = n / 10_000_000n, frac = (n % 10_000_000n).toString().padStart(7, '0').replace(/0+$/, '')
  return frac ? whole + '.' + frac : String(whole)
}
const decimal = toScaled7
const field = (row: any, a: string, b: string) => row?.[a] ?? row?.[b]
const absent = (v: unknown) => v === undefined || v === null || v === ''
/** Combine checks: any contradiction wins, then any missing field. */
function combine(checks: Evidence[]): Evidence {
  return checks.includes('mismatch') ? 'mismatch' : checks.includes('incomplete') ? 'incomplete' : 'ok'
}
const same = (v: unknown, ok: (v: unknown) => boolean): Evidence => absent(v) ? 'incomplete' : ok(v) ? 'ok' : 'mismatch'
const sameAsset = (v: unknown, a: { assetId: string, evm: boolean }) => same(v, x => a.evm ? String(x).toLowerCase() === a.assetId.toLowerCase() : String(x) === a.assetId)

/** Identity, source asset and destination (chain, symbol, contract, receiver, amount). */
function rowEvidence(row: any, invoice: PilotInvoice, chainKey: string): Evidence {
  const asset = PILOT_ASSETS[chainKey]
  if (!asset) return 'mismatch'
  const src = row?.source ?? {}, dest = row?.destination ?? {}
  return combine([
    same(row?.id, x => typeof x === 'string'),
    same(field(row, 'appId', 'app_id'), x => x === BITREFILL_APP_ID),
    same(field(row, 'orderId', 'order_id'), x => x === bitrefillOrderId(invoice.invoice_id)),
    same(src.chainId, x => String(x) === asset.chainId),
    same(src.tokenSymbol, x => String(x).toUpperCase() === asset.tokenSymbol),
    sameAsset(src.tokenAddress, asset),
    same(dest.chainId, x => String(x) === DEST.chainId),
    same(dest.tokenSymbol, x => String(x).toUpperCase() === DEST.tokenSymbol),
    sameAsset(dest.tokenAddress, DEST),
    same(dest.receiverAddress, x => String(x).toLowerCase() === invoice.address.toLowerCase()),
    same(dest.amount, x => decimal(x) === decimal(invoice.amount)),
  ])
}

/** Classify one intents order row for exactly this pilot order. */
export function observeIntentsRow(row: any, invoice: PilotInvoice, payment: PilotPayment, now: number): IntentsObservation {
  const status = typeof field(row, 'status', 'payment_status') === 'string' ? field(row, 'status', 'payment_status') as string : ''
  if (INTENTS_PENDING.has(status)) return { kind: 'pending', status }
  if (INTENTS_EXPIRED.has(status)) return { kind: 'expired', status }
  if (INTENTS_RETURNED.has(status)) return { kind: 'returned', status }
  const paidOut = INTENTS_PAID_OUT.has(status)
  if (!paidOut && !INTENTS_PAYIN_DETECTED.has(status)) return { kind: 'unknown', status }
  const src = row?.source ?? {}, dest = row?.destination ?? {}
  // Receipt is verified only when order id, appId, asset, network and amount
  // all match the frozen order. amountReceived must equal the payin amount.
  const total = decimal(payment.total)
  // The payin time decides lateness, so it is required evidence and never
  // synthesized. Field: source.confirmedAt, the only payin timestamp main
  // reads from an Intents order (coinbase-sweep.ts:175, relink-guard.ts:98,
  // relayed in webhook.ts pickRozoCallerSafe). Missing or unparsable counts
  // as incomplete (there is no documented fallback field).
  const confirmed = typeof src.confirmedAt === 'string' ? Date.parse(src.confirmedAt) : NaN
  const evidence = combine([
    same(row?.id, x => x === payment.payment_id),
    rowEvidence(row, invoice, payment.chain_id + ':' + payment.token_symbol),
    same(src.amount, x => decimal(x) === total),
    same(src.amountReceived, x => decimal(x) === total),
    Number.isFinite(confirmed) ? 'ok' : 'incomplete',
  ])
  void now
  const received = decimal(src.amountReceived)
  const base = { status, evidence, receivedAt: confirmed, ...(received !== null && { paidAmount: fromScaled7(received) }) }
  if (!paidOut) return { kind: 'payin', ...base }
  const invoiceAtomic = decimal(invoice.amount)!
  const actual = row?.payout?.actualAmount
  const payout = combine([
    evidence,
    same(dest.txHash, x => typeof x === 'string' && /^0x[0-9a-fA-F]{64}$/.test(x)),
    absent(actual) ? 'ok' : same(actual, x => { const a = decimal(x); return a !== null && a >= invoiceAtomic }),
  ])
  // Payout time: destination.confirmedAt, the payout timestamp main already
  // reads (coinbase-sweep.ts:313, relink-guard.ts:102). Optional here: when
  // absent the ledger uses its first-observed time as an upper bound.
  const payoutAt = typeof dest.confirmedAt === 'string' ? Date.parse(dest.confirmedAt) : NaN
  return { kind: 'paid_out', ...base, payout, ...(typeof dest.txHash === 'string' && { payoutTxHash: dest.txHash }), ...(Number.isFinite(payoutAt) && { payoutAt }) }
}

/** Sentinel expiry when the Intents row carries no expiresAt; min() ignores it. */
export const NO_INTENTS_EXPIRY = '9999-12-31T23:59:59.000Z'
/** Stellar text memo: 1..28 UTF-8 bytes, no control characters. */
export function validMemo(m: string): boolean {
  return m.length > 0 && new TextEncoder().encode(m).length <= 28 && !/[\u0000-\u001f\u007f-\u009f]/.test(m)
}
/** A memo a human can reliably retype: printable ASCII, single inner spaces,
 * no leading/trailing whitespace. */
export function typeableMemo(m: string): boolean {
  return /^[\x21-\x7e]+(?: [\x21-\x7e]+)*$/.test(m)
}
/** Over the protocol limit is a contradiction; valid but not reliably
 * typeable is held (incomplete) and never published. */
function memoEvidence(memo: string | undefined): Evidence {
  if (memo === undefined) return 'incomplete'
  if (!validMemo(memo) && new TextEncoder().encode(memo).length > 28) return 'mismatch'
  return typeableMemo(memo) ? 'ok' : 'incomplete'
}
/** Validate a found row as the payable entry for this order. */
export function paymentFromRow(row: any, invoice: PilotInvoice, method: PilotMethod): PaymentOpen {
  const key = method.chain_id + ':' + method.token_symbol, asset = PILOT_ASSETS[key]
  if (!asset) return { ok: false, outcome: 'mismatch' }
  const src = row?.source ?? {}
  const total = decimal(src.amount), invoiceAtomic = decimal(invoice.amount)!
  // Deposit memo: source.receiverMemo, the field main reads for the deposit
  // memo (x402payer/routes.ts:415; create-invoice.ts:3843 "receiverAddress +
  // receiverMemo"). Main imposes no format; we apply the Stellar MEMO_TEXT
  // protocol limit (28 bytes UTF-8) and refuse control characters so the
  // buyer can copy it exactly.
  const memo = typeof src.receiverMemo === 'string' && src.receiverMemo ? src.receiverMemo : undefined
  // expiresAt is OMITTED when Intents has no expiry for the order
  // (shared/database.ts:1040): absent = no Intents bound (our own deadline
  // applies); present but unparsable = incomplete.
  const expiresPresent = row?.expiresAt !== undefined && row?.expiresAt !== null
  const expires = expiresPresent ? Date.parse(String(row.expiresAt)) : NaN
  const evidence = combine([
    rowEvidence(row, invoice, key),
    same(src.amount, () => total !== null && total >= invoiceAtomic && total <= invoiceAtomic * 2n),
    same(src.receiverAddress, x => typeof x === 'string' && (asset.evm ? /^0x[0-9a-fA-F]{40}$/ : /^G[A-Z2-7]{55}$/).test(x)),
    asset.evm ? 'ok' : memoEvidence(memo),
    expiresPresent && !Number.isFinite(expires) ? 'incomplete' : 'ok',
  ])
  if (evidence !== 'ok') return { ok: false, outcome: evidence }
  const address = src.receiverAddress as string
  return { ok: true, payment: {
    payment_id: row.id, chain_id: method.chain_id, token_symbol: 'USDC', total: fromScaled7(total!),
    expires_at: expiresPresent ? new Date(expires).toISOString() : NO_INTENTS_EXPIRY,
    deposit: { chain_id: method.chain_id, token_symbol: 'USDC', address, ...(memo && { memo }), amount: fromScaled7(total!) },
  } }
}

export interface PilotSupplier {
  selectProduct(productId: string, faceValue: string, faceCurrency: string): Promise<BitrefillProductSelection>
  createInvoice(selection: BitrefillProductSelection): Promise<PilotInvoice>
  openPayment(invoice: PilotInvoice, method: PilotMethod): Promise<PaymentOpen>
  /** Read-only GET of the deterministic order bitrefill_<invoiceId>. */
  lookupPayment(invoice: PilotInvoice, method: PilotMethod): Promise<PaymentLookup>
  readPayment(invoice: PilotInvoice, payment: PilotPayment): Promise<IntentsObservation>
  readDelivery(invoice: PilotInvoice, selection: BitrefillProductSelection): Promise<BitrefillDelivery | null>
}

const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'

export function createPilotSupplier(env: GiftEnv, bitrefillFetch: BitrefillFetch = (i, init) => fetch(i, init)): PilotSupplier {
  const e = env as unknown as Env & GiftEnv
  const key = (selection?: BitrefillProductSelection) => supplierKey(e, selection?.account)
  return {
    selectProduct: (productId, faceValue, faceCurrency) => lookupBitrefillProduct(key(), productId, faceValue, faceCurrency, bitrefillFetch),
    async createInvoice(selection) {
      const x = await createUnpaidBitrefillInvoice(key(selection), selection, bitrefillFetch)
      return { invoice_id: x.invoiceId, line_id: x.orderId, chain_id: '8453', token_address: BASE_USDC, address: x.address, amount: x.amount, expires_at: x.expiresAt, external: true }
    },
    async lookupPayment(invoice, method) {
      const read = await (await directPay()).lookupOrder(e, BITREFILL_APP_ID, e.ROZO_BITREFILL_API_KEY, bitrefillOrderId(invoice.invoice_id)).catch(() => ({ state: 'error' as const }))
      if (read.state === 'found') return { found: true, open: paymentFromRow(read.row, invoice, method) }
      return { found: false, error: read.state === 'error' }
    },
    async openPayment(invoice, method) {
      const asset = PILOT_ASSETS[method.chain_id + ':' + method.token_symbol]
      if (!asset) return { ok: false, outcome: 'mismatch' }
      const source = { chainId: asset.chainId, tokenSymbol: asset.tokenSymbol }
      // Main's direct path: claimInvoiceAccount + cross-entry claim + lookup
      // across both accounts, then one exactOut order bitrefill_<invoiceId>
      // under wallet_bitrefillpay. A retry after a lost response gets
      // 409 DUPLICATE_INVOICE for the same deterministic order id.
      let r: Response
      const progress = { network: false }
      try {
        r = await (await directPay()).handleBitrefillDirectCreate(new Request('https://gift-pilot.internal/create-invoice', { method: 'POST' }), e,
          { bitrefill: { invoiceId: invoice.invoice_id, address: invoice.address, amount: invoice.amount, expiresAt: invoice.expires_at }, source: { ...source } },
          raw => {
            const s = raw as { chainId?: string, tokenSymbol?: string }
            return s?.chainId === source.chainId && s?.tokenSymbol === source.tokenSymbol ? { resolved: source } : { error: { code: 'UNSUPPORTED_SOURCE', message: 'unsupported' } }
          }, null, null, progress)
      } catch { return { ok: false, outcome: 'unknown' } }
      const body: any = await r.json().catch(() => null)
      if (!(r.ok || (r.status === 409 && body?.error === 'DUPLICATE_INVOICE' && body?.rozoPaymentId))) {
        // Discriminated by code path, not HTTP status: only a refusal before
        // the handler's first outbound call proves nothing reached upstream.
        return { ok: false, outcome: progress.network ? 'unknown' : 'local_refusal' }
      }
      // The intents read is the source of truth, not the create echo.
      const found = await this.lookupPayment(invoice, method)
      return found.found ? found.open : { ok: false, outcome: 'unknown' }
    },
    async readPayment(invoice, payment) {
      const read = await (await directPay()).lookupOrder(e, BITREFILL_APP_ID, e.ROZO_BITREFILL_API_KEY, bitrefillOrderId(invoice.invoice_id))
      if (read.state === 'error') return { kind: 'unreadable' }
      if (read.state === 'missing') return { kind: 'missing' }
      return observeIntentsRow(read.row, invoice, payment, Date.now())
    },
    readDelivery: (invoice, selection) => readBitrefillDelivery(key(selection), invoice.invoice_id, invoice.line_id, selection, bitrefillFetch),
  }
}

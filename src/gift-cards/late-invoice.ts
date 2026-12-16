/**
 * Gift cards paid with a coin that may outlive a supplier bill (TRON, TON and
 * later the slow coins): take the payment first, open the bill afterwards.
 *
 *   order   Intents order giftlate_<gift order>, no supplier bill, plus the
 *           coin's own payment instructions
 *   collect the payment confirms and Intents pays the locked USDC to the funder
 *   bill    open one fresh supplier bill for the same card, never dearer than
 *           what the buyer paid for
 *   bind    Intents renames the order to bitrefill_<bill>, once, with the HMAC
 *           bound facts (rozo-intents-api gift-bill-bind)
 *   bound   the existing settle path pays it; nothing there is different
 *
 * A bill that was never bound is never paid, so opening another is safe. After
 * the bind there is no second bill: any problem goes to review.
 *
 * Everything is off until GIFT_LATE_COINS (or GIFT_LATE_COINS_BETA), a product
 * list, the open-amount cap and the bind key are all set.
 */
import type { GiftEnv } from './auth'
import type { FunderOrder, PaymentInstructions } from './purchase-api'
import { INTENTS_EXPIRED as EXPIRED, INTENTS_PAID_OUT as PAID_OUT, INTENTS_PAYIN_DETECTED as IN_FLIGHT, INTENTS_PENDING as PENDING, INTENTS_RETURNED as RETURNED, type PilotInvoice, type PilotSupplier } from './pilot'
import { giftManagedMarker } from './managed-invoice'
import { bitrefillReceiverRefusal, bitrefillMetadataBlock, BITREFILL_FEE_BPS } from '../routes/bitrefill-binding'
import { CHECKOUT_PRICING_VERSION, computeServiceFeeAtomic, formatUsdcAtomic, parseUsdcAtomic } from '../routes/checkout-web-pricing'
import { isAnyConfiguredFunderTier } from '../funder-address'
import { CELO_TOKENS } from '../routes/celo-finality'
import { isBtcP2wpkhAddress } from '../routes/native-sources'
import type { NearPilotSymbol } from '../routes/utxo-refund-address'

const APP_ID = 'merchant_openrouter'
const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const CREATE_URL = 'https://intentapiv4.rozo.ai/functions/v1/payment-api/'
export const BIND_URL = 'https://intentapiv4.rozo.ai/functions/v1/gift-bill-bind'
const TIMEOUT_MS = 8_000
const MIN = 60_000

/**
 * Coins this flow knows. The key is also the switch value.
 *  - network/token: paid through the TRON/TON option; without them the Intents
 *    order itself is in this coin and carries the address and amount.
 *  - min/max: order total in USD the upstream rail accepts.
 *  - eta: typical minutes until the payment is final (shown to the buyer).
 *  - grace: minutes after the pay-by time during which a payment may still be
 *    on its way, so the buyer is told to wait and not to pay again.
 *  - refund: the buyer must give an own address for a swap that cannot complete.
 */
type Coin = { network?: 'tron' | 'ton'; token?: string; decimals: number; min: number; max: number; eta: number; grace: number; refund?: NearPilotSymbol; tokenAddress?: string }
export const LATE_COINS = {
  'USDT@728126428': { network: 'tron', token: 'USDT', decimals: 6, min: 1, max: 300, eta: 2, grace: 15 },
  'TRX@728126428': { network: 'tron', token: 'TRX', decimals: 6, min: 1, max: 300, eta: 2, grace: 15 },
  'USDT@1600': { network: 'ton', token: 'USDT', decimals: 6, min: 1, max: 300, eta: 1, grace: 15 },
  'USDT@42220': { decimals: 6, min: 1, max: 499, eta: 30, grace: 60, tokenAddress: CELO_TOKENS.USDT },
  'USDC@42220': { decimals: 6, min: 1, max: 499, eta: 30, grace: 60, tokenAddress: CELO_TOKENS.USDC },
  'BTC@9000': { decimals: 8, min: 10, max: 3500, eta: 30, grace: 120 },
  'LTC@9001': { decimals: 8, min: 1, max: 500, eta: 15, grace: 60, refund: 'LTC' },
  'DOGE@9003': { decimals: 8, min: 1, max: 500, eta: 10, grace: 60, refund: 'DOGE' },
  'BCH@9004': { decimals: 8, min: 1, max: 500, eta: 60, grace: 150, refund: 'BCH' },
} as const satisfies Record<string, Coin>
type CoinKey = keyof typeof LATE_COINS
/** A direct order is payable this long at most, whatever longer deadline the rail has. */
const DIRECT_PAY_WINDOW_MS = 60 * MIN
const coinKey = (s: { chainId: string; tokenSymbol: string }) => `${s.tokenSymbol}@${s.chainId}` as CoinKey
export const isLateCoin = (s: { chainId: string; tokenSymbol: string }) => Object.hasOwn(LATE_COINS, coinKey(s))
export const lateCoin = (s: { chainId: string; tokenSymbol: string }): Coin => LATE_COINS[coinKey(s)]
/** The coin's receiving address has the right shape (checksum included where the coin has one). */
async function receiverOk(s: { chainId: string; tokenSymbol: string }, address: string): Promise<boolean> {
  const c = lateCoin(s)
  if (c.refund) return (await import('../routes/utxo-refund-address')).isValidUtxoRefundAddress(c.refund, address)
  return s.chainId === '9000' ? isBtcP2wpkhAddress(address) : /^0x[0-9a-fA-F]{40}$/.test(address)
}

export const LATE_ORDER_PREFIX = 'giftlate_'
/** How long a paid order keeps looking for a bill before a person takes over. */
export const LATE_BILL_LIMIT_MS = 24 * 3_600_000
/** A bill needs this much life left to be bound and paid. */
const MIN_BILL_LIFE_MS = 20 * MIN
/** Paid or payable orders are watched this long after creation. */
const WATCH_MS = 6 * 86_400_000
const OPEN_GIVE_UP_MS = 15 * MIN

export type LateState = {
  stage: 'collect' | 'bill' | 'bind' | 'bound'
  bill?: PilotInvoice
  tries?: number
  next_try?: number
  /** Why the card is not bought yet (fixed code). */
  waiting?: string
}

const list = (v: string | undefined) => new Set((v ?? '').split(',').map(x => x.trim()).filter(Boolean))
const key = (env: GiftEnv) => (env.GIFT_BILL_BIND_HMAC_SECRET ?? '').length >= 32 ? env.GIFT_BILL_BIND_HMAC_SECRET! : null

/** Largest total of late orders that are open, or paid and not bought yet. Null = closed. */
export function lateOpenCapAtomic(env: GiftEnv): bigint | null {
  const v = env.GIFT_LATE_MAX_OPEN_USD ?? ''
  return /^[1-9]\d{0,4}$/.test(v) ? BigInt(v) * 1_000_000n : null
}
export function lateCoins(env: GiftEnv, marked: boolean): { chainId: string; tokenSymbol: string }[] {
  if (!key(env) || lateOpenCapAtomic(env) === null || !list(env.GIFT_LATE_PRODUCTS).size) return []
  const on = new Set([...list(env.GIFT_LATE_COINS), ...(marked ? list(env.GIFT_LATE_COINS_BETA) : [])])
  return (Object.keys(LATE_COINS) as CoinKey[]).filter(k => on.has(k)).map(k => ({ tokenSymbol: k.split('@')[0], chainId: k.split('@')[1] }))
}
/** Cards the supplier bills at exactly their USD face value; only listed products are sold this way. */
export const lateProduct = (env: GiftEnv, p: { product_id: string; face_currency: string }) => p.face_currency === 'USD' && list(env.GIFT_LATE_PRODUCTS).has(p.product_id)

/** Network fee on top of the total: 1%, at least 0.30 USD (the OpenRouter checkout's rule). */
export function lateNetworkFeeAtomic(total: bigint): bigint {
  const fee = (total + 99n) / 100n
  return fee > 300_000n ? fee : 300_000n
}

/** Stands in for the bill until there is one. Only its expiry is read (how long the order is watched). */
export const placeholderInvoice = (amount: string, t: number): PilotInvoice =>
  ({ invoice_id: '', line_id: '', chain_id: '8453', token_address: BASE_USDC.toLowerCase(), address: '', amount, expires_at: new Date(t + WATCH_MS).toISOString(), external: true })

export interface LateHost {
  env: GiftEnv
  now: () => number
  supplier(): PilotSupplier
  update(oid: string, from: string[], patch: Partial<FunderOrder>): Promise<boolean>
  /** opening -> cancelled, and free its slot. */
  cancel(oid: string, reason: string): Promise<void>
  /** Atomically make this bill the order's bill. False = another order has it. */
  adoptBill(oid: string, bill: PilotInvoice): Promise<boolean>
}

type Row = any
const absent = (v: unknown) => v === undefined || v === null || v === ''
const same = (a: unknown, b: string) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase()
const usd = (v: unknown) => typeof v === 'string' && /^\d{1,9}(?:\.\d{1,18})?$/.test(v) ? Number(v) : typeof v === 'number' ? v : NaN

async function readRow(env: GiftEnv, o: FunderOrder): Promise<{ state: 'found'; row: Row } | { state: 'missing' } | { state: 'error' }> {
  const { lookupOrder } = await import('../routes/bitrefill-invoice')
  return lookupOrder(env as never, APP_ID, (env as { ROZO_INTENTS_API_KEY?: string }).ROZO_INTENTS_API_KEY, o.intents_order_id)
}

/** The Intents order is exactly ours: marker, funder, amount, and no bill on it yet. */
export function placeholderProblem(row: Row, o: FunderOrder): string | null {
  const d = row?.destination ?? {}, m = row?.metadata
  if (typeof row?.id !== 'string' || (row.appId ?? row.app_id) !== APP_ID || (row.orderId ?? row.order_id) !== o.intents_order_id ||
    (o.rozo_payment_id && row.id !== o.rozo_payment_id)) return 'ORDER_IDENTITY_MISMATCH'
  if (giftManagedMarker(row)?.order_id !== o.order_id) return 'GIFT_MARKER_MISMATCH'
  const paid = usd(d.amount), want = usd(o.pricing.total)
  if (String(d.chainId ?? '') !== '8453' || String(d.tokenSymbol ?? '').toUpperCase() !== 'USDC' || !(absent(d.tokenAddress) || same(d.tokenAddress, BASE_USDC)) ||
    !same(d.receiverAddress, o.funder) || !Number.isFinite(paid) || Math.round(paid * 1e6) !== Math.round(want * 1e6)) return 'FUNDER_DESTINATION_MISMATCH'
  // The payment rail settles only an order whose `original` is the amount it was opened for.
  if (m?.provider !== 'bitrefill' || m?.original !== o.pricing.supplier || m?.bitrefill !== undefined) return 'ORDER_IDENTITY_MISMATCH'
  return null
}

/** No settle path watches an order without a bill, so this module tells the operator itself. */
async function tell(h: LateHost, text: string) {
  try {
    const { sendAlert } = await import('../utils/alert')
    const { redactForAlert } = await import('../utils/alert-redaction')
    await sendAlert(h.env as never, redactForAlert(text))
  } catch { /* the order state is the record */ }
}
async function review(h: LateHost, o: FunderOrder, reason: string, patch: Partial<FunderOrder> = {}) {
  if (await h.update(o.order_id, ['opening', 'awaiting_payment', 'expired', 'payment_received'], { state: 'manual_review', case_reason: reason, reconcile_stage: undefined, ...patch }))
    await tell(h, `Gift card order ${o.order_id} (${o.pricing.total} USD, ${o.source.tokenSymbol} on ${o.source.chainId}) needs a person: ${reason}. Intents order ${o.intents_order_id}. No card was bought.`)
}

/**
 * Open the Intents order and the coin's payment instructions. Both calls are
 * idempotent upstream (one order per id, one option per order and coin), so a
 * lost answer is simply asked again by the next advance.
 */
export async function openLateOrder(h: LateHost, o: FunderOrder): Promise<void> {
  const env = h.env as GiftEnv & { ROZO_INTENTS_API_KEY?: string }
  // No instructions were ever shown, so nobody can have paid.
  const cancel = (reason: string) => h.cancel(o.order_id, reason)
  if (h.now() - o.createAttemptedAt > OPEN_GIVE_UP_MS) { await cancel('PAYMENT_OPEN_REFUSED'); return }
  let read = await readRow(h.env, o)
  if (read.state === 'error') return
  const coin = lateCoin(o.source)
  if (!coin) { await cancel('PAYMENT_OPEN_REFUSED'); return }
  if (read.state === 'missing') {
    const total = o.pricing.total
    let refused = false
    try {
      const r = await fetch(CREATE_URL, {
        method: 'POST', headers: { 'content-type': 'application/json', 'X-API-Key': env.ROZO_INTENTS_API_KEY ?? '' }, signal: AbortSignal.timeout(TIMEOUT_MS),
        body: JSON.stringify({
          appId: APP_ID, orderId: o.intents_order_id, type: 'exactOut',
          display: { title: 'Gift card', currency: 'USD', merchantName: 'Bitrefill', merchantDescription: 'Bitrefill via ROZO Checkout' },
          source: coin.network ? { chainId: '8453', tokenSymbol: 'USDC' } : { ...o.source, ...o.refund_address && { refundAddress: o.refund_address } },
          destination: { chainId: '8453', receiverAddress: o.funder, tokenSymbol: 'USDC', tokenAddress: BASE_USDC, amount: total },
          metadata: { source: 'mpprouter-gift-late', provider: 'bitrefill', original: o.pricing.supplier, serviceFee: o.pricing.fee, callerPays: total,
            feeBps: o.pricing.fee_bps, pricingVersion: CHECKOUT_PRICING_VERSION, gift_managed: { v: 1, order_id: o.order_id },
            // The swap rail wants to know how long the order can still be settled. The supplier
            // bill is opened after the payment, so that is as long as this order is watched.
            ...coin.refund && { merchant_link_expires_at: o.invoice.expires_at } },
        }),
      })
      refused = r.status >= 400 && r.status < 500 && ![408, 409, 429].includes(r.status)
    } catch { /* read back below */ }
    read = await readRow(h.env, o)
    if (read.state === 'missing' && refused) { await cancel('PAYMENT_OPEN_REFUSED'); return }
    if (read.state !== 'found') return
  }
  const problem = placeholderProblem(read.row, o)
  if (problem) { await review(h, o, problem); return }

  if (!coin.network) return showDirect(h, o, coin, read.row, cancel)
  const { TRON_TON_ALPHA_URL, findAlphaOption, buildAlphaUpstreamBody, listedShown } = await import('../routes/tron-ton-alpha')
  const option = findAlphaOption(coin.network, coin.token)
  if (!option) { await cancel('PAYMENT_OPEN_REFUSED'); return }
  const original = parseUsdcAtomic(o.pricing.supplier)
  let status = 0, data: any = null
  try {
    const r = await fetch(TRON_TON_ALPHA_URL, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': env.ROZO_INTENTS_API_KEY ?? '' }, signal: AbortSignal.timeout(TIMEOUT_MS),
      body: JSON.stringify(buildAlphaUpstreamBody(o.intents_order_id, original, parseUsdcAtomic(o.pricing.total) - original + lateNetworkFeeAtomic(parseUsdcAtomic(o.pricing.total)), option)),
    })
    status = r.status
    data = await r.json().catch(() => null)
  } catch { return }
  if (status >= 400 && status < 500 && status !== 408 && status !== 429 || (status === 503 && data?.error === 'pool_exhausted')) { await cancel('PAYMENT_OPEN_REFUSED'); return }
  const shown = status === 200 && data?.alpha === true ? listedShown(option, data) : null
  if (!shown) return
  const payBy = Date.parse(shown.expiresAt)
  if (data.expired === true || payBy <= h.now()) { await cancel('PAYMENT_OPEN_REFUSED'); return }
  // What the buyer really pays on top (TRON has its own minimum upstream).
  const gross = Number(data.grossUsd), fee = Number.isFinite(gross) ? BigInt(Math.round(gross * 1e6)) - parseUsdcAtomic(o.pricing.total) : 0n
  const payment: PaymentInstructions = {
    rozoPaymentId: read.row.id, chainId: o.source.chainId, tokenSymbol: o.source.tokenSymbol, tokenAddress: shown.tokenIdentityDisplay ?? shown.tokenIdentity,
    amount: shown.expected, receiverAddress: shown.addressDisplay, decimals: coin.decimals,
    // TON without its own address per order: the code tells the payment apart.
    ...shown.ref && !shown.extra.addressPerOrder && { memo: shown.ref },
  }
  await h.update(o.order_id, ['opening'], { state: 'awaiting_payment', rozo_payment_id: read.row.id, payment, pay_by: payBy, ...fee > 0n && { network_fee: formatUsdcAtomic(fee) } })
}

/** Celo, BTC, LTC, DOGE, BCH: the Intents order carries the address and amount itself. */
async function showDirect(h: LateHost, o: FunderOrder, coin: Coin, row: Row, cancel: (reason: string) => Promise<void>): Promise<void> {
  const src = row.source ?? {}, amount = String(src.amount ?? ''), address = String(src.receiverAddress ?? '')
  const lock = [row.quoteExpiresAt, row.expiresAt].filter(x => !absent(x)).map(x => Date.parse(String(x)))
  const good = String(src.chainId ?? '') === o.source.chainId && String(src.tokenSymbol ?? '').toUpperCase() === o.source.tokenSymbol &&
    (coin.tokenAddress ? same(src.tokenAddress, coin.tokenAddress) : absent(src.tokenAddress) || [o.source.tokenSymbol, 'native'].includes(src.tokenAddress)) &&
    new RegExp(`^\\d{1,9}(?:\\.\\d{1,${coin.decimals}})?$`).test(amount) && Number(amount) > 0 && absent(src.receiverMemo) &&
    !same(address, o.funder) && await receiverOk(o.source, address) && lock.length > 0 && lock.every(Number.isFinite)
  // A row of ours we cannot read: no address is shown, so nobody can pay it.
  if (!good) { await cancel('PAYMENT_EVIDENCE_MISMATCH'); await tell(h, `Gift card order ${o.order_id}: the ${o.source.tokenSymbol} order on ${o.source.chainId} has an unexpected shape. No address was shown.`); return }
  const payBy = Math.min(...lock, o.created + DIRECT_PAY_WINDOW_MS)
  if (payBy <= h.now()) { await cancel('PAYMENT_OPEN_REFUSED'); return }
  await h.update(o.order_id, ['opening'], { state: 'awaiting_payment', rozo_payment_id: row.id, pay_by: payBy,
    payment: { rozoPaymentId: row.id, chainId: o.source.chainId, tokenSymbol: o.source.tokenSymbol, tokenAddress: coin.tokenAddress ?? 'native', amount, receiverAddress: address, decimals: coin.decimals } })
}

/**
 * awaiting_payment / expired -> payment_received, from the Intents order alone.
 * Intents decides whether a payment counts (amount, price lock, deadline). Once it
 * has credited the order it pays the funder the full locked USDC, and no supplier
 * bill is ticking, so there is no second deadline here.
 */
export async function refreshLatePayment(h: LateHost, o: FunderOrder): Promise<void> {
  const read = await readRow(h.env, o)
  if (read.state === 'error') return
  const status = read.state === 'found' ? String(read.row?.status ?? '') : 'payment_unpaid'
  const deadline = (o.pay_by ?? 0) + lateCoin(o.source).grace * MIN
  if (read.state === 'missing' || PENDING.has(status) || EXPIRED.has(status)) {
    if (o.state === 'awaiting_payment' && h.now() > deadline) await h.update(o.order_id, ['awaiting_payment'], { state: 'expired' })
    return
  }
  if (RETURNED.has(status)) { await review(h, o, 'PAYIN_RETURNED_UPSTREAM'); return }
  if (!PAID_OUT.has(status) && !IN_FLIGHT.has(status)) return
  const problem = placeholderProblem(read.row, o)
  if (problem) { await review(h, o, problem); return }
  await h.update(o.order_id, ['awaiting_payment', 'expired'], { state: 'payment_received', funding_verified: true, payout: { status: PAID_OUT.has(status) ? 'started' : 'none' } })
}

async function signBind(secret: string, ts: string, nonce: string, raw: string): Promise<string> {
  const enc = new TextEncoder()
  const k = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(`gift-bill-bind:v1\n${ts}\n${nonce}\n${raw}`)))].map(b => b.toString(16).padStart(2, '0')).join('')
}

/** One step for a paid order without a bound bill. Returns true once the bill is bound and handed to settle. */
export async function advanceLate(h: LateHost, o: FunderOrder): Promise<boolean> {
  const late = o.late!
  const set = (l: LateState, extra: Partial<FunderOrder> = {}) => h.update(o.order_id, ['payment_received'], { late: l, ...extra })
  if (late.stage === 'bound') return handToSettle(h, o)

  if (late.stage === 'collect') {
    const read = await readRow(h.env, o)
    if (read.state !== 'found') return false
    const status = String(read.row?.status ?? ''), tx = read.row?.destination?.txHash
    if (RETURNED.has(status)) { await review(h, o, 'PAYOUT_FAILED'); return false }
    if (!PAID_OUT.has(status) || typeof tx !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(tx)) return false
    const problem = placeholderProblem(read.row, o)
    if (problem) { await review(h, o, problem); return false }
    await set({ stage: 'bill', next_try: h.now() }, { payout: { status: 'completed', tx_hash: tx }, late_since: h.now() })
    return false
  }

  const overdue = h.now() - (o.late_since ?? o.created) > LATE_BILL_LIMIT_MS
  if (late.stage === 'bill') {
    if ((late.next_try ?? 0) > h.now()) return false
    if (overdue) { await review(h, o, 'SUPPLIER_' + (late.waiting ?? 'ERROR')); return false }
    const tries = (late.tries ?? 0) + 1
    // Written before the call: a crash waits for the next try instead of looping.
    const wait = (waiting: string, ms = tries <= 2 ? 5 * MIN : 30 * MIN): LateState => ({ stage: 'bill', tries, next_try: h.now() + ms, waiting })
    if (!await set(wait(late.waiting ?? 'ERROR'))) return false
    if (tries === 4) await tell(h, `Gift card order ${o.order_id} is paid but not bought after 3 tries (${late.waiting ?? 'ERROR'}). It keeps trying for 24 hours.`)
    let bill: PilotInvoice
    try { bill = await h.supplier().createInvoice(o.selection) } catch { return false }
    const price = parseUsdcAtomic(bill.amount)
    if (bill.chain_id !== '8453' || !same(bill.token_address, BASE_USDC) || bitrefillReceiverRefusal(bill.address) || isAnyConfiguredFunderTier(h.env as never, bill.address) ||
      price <= 0n || !(Date.parse(bill.expires_at) - h.now() >= MIN_BILL_LIFE_MS)) return false
    if (price > parseUsdcAtomic(o.pricing.supplier)) { await set(wait('PRICE_ROSE', 30 * MIN)); return false }
    // The same daily allowance every Bitrefill bill holds; settle consumes it.
    const { reserveBitrefillCapacityAtCreate } = await import('../routes/bitrefill-capacity')
    const held = await reserveBitrefillCapacityAtCreate(h.env as never, 'bitrefill_' + bill.invoice_id, price, new Date(Date.parse(bill.expires_at)).toISOString()).catch(() => null)
    if (held !== 'ok') { if (held === 'full') await set(wait('DAILY_LIMIT', 30 * MIN)); return false }
    await set({ stage: 'bind', bill, tries })
    return false
  }

  // bind: the same bill is repeated until Intents gives a definite answer.
  const bill = late.bill!, secret = key(h.env)
  const admin = (h.env as { PAYINVOICE_ADMIN_SECRET?: string }).PAYINVOICE_ADMIN_SECRET
  if (!secret || !admin) return false
  const amountAtomic = parseUsdcAtomic(bill.amount), serviceFeeAtomic = computeServiceFeeAtomic(amountAtomic, BITREFILL_FEE_BPS)
  const raw = JSON.stringify({ payment_id: o.rozo_payment_id, gift_order_id: o.order_id,
    bill: await bitrefillMetadataBlock(admin, { invoiceId: bill.invoice_id, address: bill.address.toLowerCase(), amountAtomic, expiresAt: new Date(Date.parse(bill.expires_at)).toISOString(), feeBps: BITREFILL_FEE_BPS, serviceFeeAtomic, callerPaysAtomic: amountAtomic + serviceFeeAtomic }) })
  const ts = String(h.now()), nonce = crypto.randomUUID()
  let status = 0, body: any = null
  try {
    const r = await fetch(BIND_URL, { method: 'POST', signal: AbortSignal.timeout(TIMEOUT_MS), body: raw,
      headers: { 'content-type': 'application/json', 'x-gift-bind-ts': ts, 'x-gift-bind-nonce': nonce, 'x-gift-bind-signature': await signBind(secret, ts, nonce, raw) } })
    status = r.status
    body = await r.json().catch(() => null)
  } catch { /* unknown: repeat the same bill */ }
  if (status === 200 && body?.ok === true && body.order_id === 'bitrefill_' + bill.invoice_id) {
    if (!await h.adoptBill(o.order_id, bill)) { await review(h, o, 'BILL_BIND_REFUSED:LOCAL'); return false }
    return handToSettle(h, { ...o, intents_order_id: 'bitrefill_' + bill.invoice_id, late: { stage: 'bound' } })
  }
  // Intents states this bill was never bound and is too old: a new one is safe.
  if (status === 422 && body?.reason === 'expiry') { await set({ stage: 'bill', tries: late.tries, next_try: h.now(), waiting: 'BILL_EXPIRED' }); return false }
  // Daily total, switch off, not visible yet, no answer: ask again until the limit.
  const again = status === 0 || status === 429 || status >= 500 || (status === 409 && body?.reason === 'not_paid_out')
  if (!again) { await review(h, o, 'BILL_BIND_REFUSED:' + (typeof body?.reason === 'string' && /^[a-z_]{1,32}$/.test(body.reason) ? body.reason.toUpperCase() : String(status))); return false }
  if (overdue) await review(h, o, 'BILL_BIND_UNAVAILABLE')
  return false
}

/**
 * Intents will not send the payout webhook again under the new order id, so
 * leave the settle record it would have written. The sweep (every 2 minutes)
 * re-drives it through the full settle path: marker, attestation, gate.
 */
async function handToSettle(h: LateHost, o: FunderOrder): Promise<boolean> {
  const { emptyRecord, loadRecord, saveRecordGuarded } = await import('../routes/webhook')
  const id = o.intents_order_id
  if (await loadRecord(h.env as never, id)) return true
  const rec = emptyRecord(id)
  rec.rozoPaymentId = o.rozo_payment_id ?? null
  rec.giftManaged = true
  rec.events.push({ kind: 'payment_payout_completed', at: new Date(h.now()).toISOString(), event_id: 'gift-late:' + o.order_id })
  await saveRecordGuarded(h.env as never, id, rec)
  return true
}

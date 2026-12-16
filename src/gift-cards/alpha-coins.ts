/**
 * Gift cards paid with USDT or TRX on TRON, or USDT on TON.
 *
 * The order is the ordinary one: supplier bill first, then the Intents order
 * `bitrefill_<bill>` for the funder wallet (created as a Base USDC order). On
 * top of it the TRON/TON option gives the buyer one address and one amount, as
 * it does for the OpenRouter checkout. The Base deposit address of the Intents
 * order is never shown. The payment is read back as `source.alpha`.
 *
 * One switch per coin: "true" = everyone, "beta" = requests the chat backend
 * marked as a test page, anything else = off.
 */
import type { GiftEnv } from './auth'
import type { PaymentInstructions } from './purchase-api'
import { formatUsdcAtomic, parseUsdcAtomic } from '../routes/checkout-web-pricing'
import { findAlphaOption, buildAlphaUpstreamBody, listedShown, tonRawToFriendly, TRON_TON_ALPHA_URL } from '../routes/tron-ton-alpha'

type Source = { chainId: string; tokenSymbol: string }
type AlphaCoin = Source & { network: 'tron' | 'ton'; flag: 'GIFT_TRON_USDT_ENABLED' | 'GIFT_TRX_ENABLED' | 'GIFT_TON_USDT_ENABLED'; feeBps: bigint; minFee: bigint }
export const ALPHA_COINS: readonly AlphaCoin[] = [
  { chainId: '728126428', tokenSymbol: 'USDT', network: 'tron', flag: 'GIFT_TRON_USDT_ENABLED', feeBps: 100n, minFee: 300_000n },
  { chainId: '728126428', tokenSymbol: 'TRX', network: 'tron', flag: 'GIFT_TRX_ENABLED', feeBps: 0n, minFee: 0n },
  { chainId: '1600', tokenSymbol: 'USDT', network: 'ton', flag: 'GIFT_TON_USDT_ENABLED', feeBps: 0n, minFee: 0n },
]
export const alphaCoin = (s: Source): AlphaCoin | undefined => ALPHA_COINS.find(c => c.chainId === s.chainId && c.tokenSymbol === s.tokenSymbol)
/** Coins this request is offered. */
export const alphaOffered = (env: GiftEnv, marked: boolean): readonly AlphaCoin[] => ALPHA_COINS.filter(c => env[c.flag] === 'true' || (env[c.flag] === 'beta' && marked))
/** The coin can still be ordered (a quote given on a test page needs no marker at order time). */
export const alphaOpen = (env: GiftEnv, s: Source): boolean => { const c = alphaCoin(s); return !!c && (env[c.flag] === 'true' || env[c.flag] === 'beta') }

/**
 * TRON lends one of a few dozen receiving addresses per order and rests it for
 * two days, paid or not. Gift cards hold at most this many at once, so the
 * OpenRouter checkout always finds one. An order counts from its creation
 * until its address can be lent again. TON makes a new address for every order
 * and has no such limit.
 */
export const GIFT_TRON_HELD_MAX = 20
/** Longest life of an order's address (one hour) plus the two days it rests. */
const TRON_HOLD_MS = 49 * 3600_000
const HELD_SINCE = 'gift-tron-held-v1'
type Reader = { get<T>(key: string): Promise<T | undefined> }
const tronHeld = async (store: Reader, t: number) => (await store.get<number[]>(HELD_SINCE) ?? []).filter(x => t - x < TRON_HOLD_MS)
export async function tronFull(store: Reader, s: Source, t: number): Promise<boolean> {
  return alphaCoin(s)?.network === 'tron' && (await tronHeld(store, t)).length >= GIFT_TRON_HELD_MAX
}
/**
 * One buyer holds at most this many of them with orders not paid (expired ones
 * too: their address rests as well), so nobody can take every place by opening
 * orders. A paid order does not count, so paying an open one frees a place.
 */
export const GIFT_TRON_UNPAID_PER_BUYER = 3
const UNPAID = ['opening', 'awaiting_payment', 'expired']
export async function tronBuyerFull(store: Reader, s: Source, owner: string, t: number): Promise<boolean> {
  if (alphaCoin(s)?.network !== 'tron') return false
  let n = 0
  // Newest first; a buyer opens about ten orders a day at most.
  for (const id of (await store.get<string[]>('purchase-orders:' + owner) ?? []).slice(-40).reverse()) {
    const o = await store.get<{ source?: Source; created: number; state: string; payin_seen?: boolean }>('o:' + id)
    if (o?.source && alphaCoin(o.source)?.network === 'tron' && t - o.created < TRON_HOLD_MS && UNPAID.includes(o.state) && !o.payin_seen && ++n >= GIFT_TRON_UNPAID_PER_BUYER) return true
  }
  return false
}
/** Called in the order write transaction after `tronFull` and every other admission check. True: this order took the last place. */
export async function holdTron(tx: DurableObjectTransaction, s: Source, t: number): Promise<boolean> {
  if (alphaCoin(s)?.network !== 'tron') return false
  const held = [...await tronHeld(tx, t), t]
  await tx.put(HELD_SINCE, held)
  return held.length >= GIFT_TRON_HELD_MAX
}

/**
 * Added on the paying side: for USDT on TRON 1%, at least 0.30 USD. USDT on TON
 * adds nothing, like every other stablecoin. TRX adds nothing either: like every
 * native coin it carries 1% in the exchange rate. (The OpenRouter checkout keeps
 * its own rule for all three.)
 */
export function alphaNetworkFee(coin: AlphaCoin, total: bigint): bigint {
  const fee = (total * coin.feeBps + 9_999n) / 10_000n
  return fee > coin.minFee ? fee : coin.minFee
}
/** Smallest order total the rail takes. */
export const ALPHA_MIN_ATOMIC = 1_000_000n
/** Pay window a buyer gets at least (an exchange withdrawal can take a while). */
export const ALPHA_MIN_PAY_WINDOW_MS = 20 * 60_000
/** A payment sent right before pay_by shows up a little later: say wait, not requote, for this long. */
export const ALPHA_SEEN_GRACE_MS = 5 * 60_000
/** A payment confirmed until this long before the bill expires still buys the card. */
export const ALPHA_SETTLE_MARGIN_MS = 5 * 60_000

export type AlphaOpen = { kind: 'ok'; payment: PaymentInstructions; expiresAt: number; networkFee?: string } | { kind: 'refused'; reason: string } | { kind: 'retry' }
/** Ask for the order's payment address and amount. Idempotent upstream: one option per order and coin. */
export async function openAlphaPayment(env: GiftEnv, o: { source: Source; intents_order_id: string; pricing: { supplier: string; total: string } }, rozoPaymentId: string, t: number): Promise<AlphaOpen> {
  const coin = alphaCoin(o.source), option = coin && findAlphaOption(coin.network, coin.tokenSymbol)
  const key = (env as { ROZO_INTENTS_API_KEY?: string }).ROZO_INTENTS_API_KEY
  if (!coin || !option || !key) return { kind: 'refused', reason: 'UNSUPPORTED' }
  const original = parseUsdcAtomic(o.pricing.supplier), total = parseUsdcAtomic(o.pricing.total), fee = alphaNetworkFee(coin, total)
  let status = 0, data: any = null
  try {
    const r = await fetch(TRON_TON_ALPHA_URL, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key }, signal: AbortSignal.timeout(8_000),
      body: JSON.stringify(buildAlphaUpstreamBody(o.intents_order_id, original, total - original + fee, option)),
    })
    status = r.status
    data = await r.json().catch(() => null)
  } catch { return { kind: 'retry' } }
  const code = typeof data?.error === 'string' && /^[a-z0-9_]{1,48}$/.test(data.error) ? data.error.toUpperCase() : 'HTTP_' + status
  if ((status >= 400 && status < 500 && status !== 408 && status !== 429) || code === 'POOL_EXHAUSTED') return { kind: 'refused', reason: code }
  if (status !== 200 || data?.alpha !== true) return { kind: 'retry' }
  const shown = listedShown(option, data)
  if (!shown) return { kind: 'refused', reason: 'OPTION_INVALID' }
  const expiresAt = Date.parse(shown.expiresAt)
  if (data.expired === true || expiresAt <= t) return { kind: 'refused', reason: 'OPTION_EXPIRED' }
  // Never more than the quote said. grossUsd is the amount to pay, rounded up:
  // USDT to the next cent. For TRX it is the coin amount at the low price, so it
  // carries the price margin every native coin has (1%) and up to one 0.1 TRX
  // step (allowed here as 0.10 USD). A fee on top of that closes the order.
  const asked = total + fee, most = coin.tokenSymbol === 'TRX' ? asked + asked / 100n + 100_000n : (asked + 9_999n) / 10_000n * 10_000n
  const gross = typeof data.grossUsd === 'number' && Number.isFinite(data.grossUsd) ? BigInt(Math.round(data.grossUsd * 1e6)) : null
  if (gross === null || gross < total || gross > most) return { kind: 'refused', reason: 'FEE_CHANGED' }
  const charged = (gross < asked ? gross : asked) - total
  return {
    kind: 'ok', expiresAt, ...charged > 0n && { networkFee: formatUsdcAtomic(charged) },
    payment: {
      rozoPaymentId, chainId: coin.chainId, tokenSymbol: coin.tokenSymbol, tokenAddress: shown.tokenIdentityDisplay ?? shown.tokenIdentity,
      amount: shown.expected, receiverAddress: shown.addressDisplay, decimals: 6,
      // TON without its own address per order: the code tells the payment apart.
      ...shown.ref && shown.extra.addressPerOrder !== true && { memo: shown.ref },
    },
  }
}

/** What arrived, in atomic units (6 decimals), when the paid order's evidence is exactly this payment; 'mismatch' otherwise, null while absent. */
export function alphaReceived(row: any, payment: PaymentInstructions): bigint | 'mismatch' | null {
  const a = row?.source?.alpha
  if (a === undefined || a === null) return null
  const coin = alphaCoin(payment)
  const address = coin?.network === 'ton' ? tonRawToFriendly(String(a.receivingAddress ?? '')) : a.receivingAddress
  const got = a.topUp === undefined ? a.amountAtomic : a.topUp?.totalAtomic
  if (!coin || a.network !== coin.network || String(a.chainId) !== coin.chainId || a.token !== coin.tokenSymbol || a.matchStatus !== 'matched' ||
    address !== payment.receiverAddress || String(a.reservedAmountAtomic) !== String(parseUsdcAtomic(payment.amount)) ||
    (payment.memo !== undefined && a.paymentReference !== payment.memo) || typeof got !== 'string' || !/^[1-9]\d{0,29}$/.test(got)) return 'mismatch'
  return BigInt(got)
}
/** An amount too small to be credited (more than about 1% short): what arrived, as a decimal. */
export function alphaShortfall(row: any): string | null {
  const m = row?.amountMismatch
  return m?.direction === 'underpay' && typeof m.receivedAmount === 'string' && /^\d{1,9}(?:\.\d{1,6})?$/.test(m.receivedAmount) && Number(m.receivedAmount) > 0 ? m.receivedAmount : null
}

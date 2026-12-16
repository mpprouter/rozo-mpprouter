/**
 * XMR Beta: pure pricing, limits, routing and Monero address checks.
 *
 * Design: ainative docs/design/20261122-xmr-payin-implementation.zh.md
 * (section "首版实施与交接定稿") and the cross-repo contract
 * xmr-beta-contract.md (v1, 2026-12-09).
 *
 * Everything here is integer arithmetic on atomic units:
 *   - USD cents for credits and the gross amount,
 *   - USDC atomic (6 decimals) for what a provider delivers and what the
 *     Rozo order requires,
 *   - piconero (XMR atomic, 12 decimals) for the XMR the user is asked to send.
 *
 * Nothing here performs I/O, so every rounding and boundary rule is unit
 * tested directly (tests/xmr-beta-pricing.test.ts).
 */

import { keccak256, type Hex } from 'viem'

// ── Limits (code constants; config may only make them stricter) ─────────────

/** Minimum purchase: $30.00 of credits (the invoice face value). Shown to users. */
export const XMR_BETA_MIN_CREDITS_CENTS = 3_000n
/**
 * Maximum gross: $1,200.00, i.e. the USD value of the XMR the user is asked to
 * send (credits plus the 4% surcharge). Internal: never shown to users.
 */
export const XMR_BETA_MAX_GROSS_CENTS = 120_000n
/**
 * Global daily cap during the Beta (founder 2026-12-09: "max 3k per day for
 * xmr ... during beta"): the summed gross of XMR orders created per UTC day.
 * Internal: never shown to users. Config may only lower it.
 */
export const XMR_DAILY_CAP_USD = 3000
export const XMR_DAILY_CAP_CENTS = BigInt(XMR_DAILY_CAP_USD) * 100n
/** The whole XMR surcharge. Provider fees already inside a quote are not added again. */
export const XMR_PROVIDER_FEE_BPS = 400
/** Surcharge of attempts stored before the rate was kept on the attempt itself. */
export const XMR_LEGACY_PROVIDER_FEE_BPS = 300
/** A merchant link must have at least this much life left (contract: 100 minutes). */
export const XMR_MIN_LINK_LIFE_MS = 100 * 60_000
/** Quote validity shown to the client (server defined, informational). */
// Display validity of a quote. Providers give none (Wagyu, ChangeNOW standard
// flow); /order re-quotes and asks for re-confirmation on any material change,
// so this only gates the page countdown. Founder 2026-12-09: 60 s was too rushed.
export const XMR_QUOTE_VALID_MS = 180_000

/**
 * Shortfall Rozo covers on an XMR order (founder 2026-12-09 "we cover it"):
 * the Coinbase invoice is still paid in full when the confirmed USDC received
 * is at most this many bps below the invoice amount. The 4% charged on top of
 * the invoice normally leaves up to about 3% over, so a small price drop during the
 * deposit window is absorbed instead of holding the order. This limit is its own
 * number and does not follow the surcharge. A larger shortfall
 * is still held for a human. Note the Rozo Intents underpay band (short at
 * most $1 against the order amount) applies first: an order outside it never
 * reaches this guard.
 */
export const XMR_SHORTFALL_COVER_BPS = 300n
/** Re-quote tolerance at order time: fresh xmrAmount may exceed the accepted one by at most 0.5%. */
export const XMR_REQUOTE_TOLERANCE_BPS = 50n
/** Reference price vs provider valuation: refuse to quote above 5% deviation. */
export const XMR_PRICE_DEVIATION_MAX_BPS = 500n
/** Eligibility margin: max($0.10, 0.2% of required USDC). */
export const XMR_MARGIN_MIN_ATOMIC = 100_000n
export const XMR_MARGIN_BPS = 20n
/**
 * Rozo Intents underpay band: a pay-in at most this far below the Rozo order
 * amount (callerPays) is still matched; further below, the order is refused
 * or left unmatched (see the XMR_SHORTFALL_COVER_BPS note above).
 */
export const ROZO_INTENTS_UNDERPAY_BAND_ATOMIC = 1_000_000n

export const XMR_DECIMALS = 12
/** xmrAmount is rounded UP to 8 decimals so wallets accept it as typed. */
export const XMR_DISPLAY_DECIMALS = 8
const XMR_DISPLAY_STEP = 10n ** BigInt(XMR_DECIMALS - XMR_DISPLAY_DECIMALS)

export type XmrProvider = 'wagyu' | 'changenow'
export type XmrChainId = 8453 | 42161
export const XMR_PROVIDERS: readonly XmrProvider[] = ['wagyu', 'changenow']
export const XMR_CHAINS: readonly XmrChainId[] = [8453, 42161]

/** Native Circle USDC only (never USDC.e, never USDT), checked against both providers live. */
export const XMR_USDC_BY_CHAIN: Readonly<Record<XmrChainId, string>> = Object.freeze({
  8453: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  42161: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
})

function parsePositiveCents(raw: unknown): bigint | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim()
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(s)
  if (!m) return null
  const cents = BigInt(m[1]) * 100n + BigInt((m[2] ?? '').padEnd(2, '0'))
  return cents > 0n ? cents : null
}

export interface XmrLimits {
  minCreditsCents: bigint
  maxGrossCents: bigint
  dailyCapCents: bigint
}

/**
 * Effective limits. XMR_BETA_MIN_CREDITS_USD may only RAISE the minimum;
 * XMR_BETA_MAX_GROSS_USD and XMR_BETA_DAILY_CAP_USD may only LOWER their
 * maximum. A malformed or looser value is ignored (the code constant stands).
 */
export function xmrLimits(env: { XMR_BETA_MIN_CREDITS_USD?: string; XMR_BETA_MAX_GROSS_USD?: string; XMR_BETA_DAILY_CAP_USD?: string }): XmrLimits {
  const min = parsePositiveCents(env.XMR_BETA_MIN_CREDITS_USD)
  const max = parsePositiveCents(env.XMR_BETA_MAX_GROSS_USD)
  const daily = parsePositiveCents(env.XMR_BETA_DAILY_CAP_USD)
  return {
    minCreditsCents: min !== null && min > XMR_BETA_MIN_CREDITS_CENTS ? min : XMR_BETA_MIN_CREDITS_CENTS,
    maxGrossCents: max !== null && max < XMR_BETA_MAX_GROSS_CENTS ? max : XMR_BETA_MAX_GROSS_CENTS,
    dailyCapCents: daily !== null && daily < XMR_DAILY_CAP_CENTS ? daily : XMR_DAILY_CAP_CENTS,
  }
}

/** User input "50", "50.5" or "50.00" to cents; null when malformed or not positive. */
export function parseUsdAmountCents(raw: unknown): bigint | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return parsePositiveCents(raw.toFixed(2))
  return parsePositiveCents(raw)
}

/** Exact USD decimal (up to 6 places, as quote-invoice returns it) to cents, or null if not whole cents. */
export function invoiceAmountToCents(amount: string): bigint | null {
  const m = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(amount.trim())
  if (!m) return null
  const frac = (m[2] ?? '').padEnd(6, '0')
  if (frac.slice(2) !== '0000') return null
  const cents = BigInt(m[1]) * 100n + BigInt(frac.slice(0, 2))
  return cents > 0n ? cents : null
}

export function centsToUsd(cents: bigint): string {
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}`
}

export function centsToUsdcAtomic(cents: bigint): bigint {
  return cents * 10_000n
}

export function formatUsdc6(atomic: bigint): string {
  const neg = atomic < 0n
  const a = neg ? -atomic : atomic
  return `${neg ? '-' : ''}${a / 1_000_000n}.${(a % 1_000_000n).toString().padStart(6, '0')}`
}

/** USDC atomic to a display string with 2 decimals, rounded DOWN (never overstates). */
export function formatUsdcDown2(atomic: bigint): string {
  const cents = atomic >= 0n ? atomic / 10_000n : -((-atomic + 9_999n) / 10_000n)
  return cents < 0n ? `-${centsToUsd(-cents)}` : centsToUsd(cents)
}

/** gross_usd = cent-ceil(C x (1 + 4%)). The 4% is the whole surcharge, counted once. */
export function grossCentsFor(creditsCents: bigint, feeBps: number = XMR_PROVIDER_FEE_BPS): bigint {
  const n = creditsCents * BigInt(10_000 + feeBps)
  return (n + 9_999n) / 10_000n
}

/**
 * Decimal price string ("339.74000000") to an integer with 8 decimals, or
 * null when malformed or not positive.
 */
export function parsePriceE8(raw: unknown): bigint | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null
  const s = typeof raw === 'number' ? (Number.isFinite(raw) ? raw.toFixed(8) : '') : raw.trim()
  const m = /^(\d{1,9})(?:\.(\d{1,12}))?$/.exec(s)
  if (!m) return null
  const v = BigInt(m[1]) * 100_000_000n + BigInt((m[2] ?? '').slice(0, 8).padEnd(8, '0'))
  return v > 0n ? v : null
}

export function formatPriceE8(priceE8: bigint, decimals = 2): string {
  const scale = 10n ** BigInt(8 - decimals)
  const v = priceE8 / scale
  const unit = 10n ** BigInt(decimals)
  return `${v / unit}.${(v % unit).toString().padStart(decimals, '0')}`
}

/**
 * xmr_amount = gross_usd / price, rounded UP to piconero, then rounded UP to
 * 8 decimals (a multiple of 10^4 piconero). Rounding up means the user never
 * sends less than the gross value at the reference price.
 *   atomic12 = ceil(grossCents / 100 / (priceE8 / 1e8) x 1e12)
 *            = ceil(grossCents x 1e18 / priceE8)
 */
export function xmrAtomicFor(grossCents: bigint, priceE8: bigint): bigint {
  if (priceE8 <= 0n) throw new Error('price must be positive')
  const num = grossCents * 10n ** 18n
  const atomic = (num + priceE8 - 1n) / priceE8
  return ((atomic + XMR_DISPLAY_STEP - 1n) / XMR_DISPLAY_STEP) * XMR_DISPLAY_STEP
}

/** Piconero to a decimal string with exactly `decimals` places (default 8; trailing digits must be zero). */
export function formatXmr(atomic: bigint, decimals = XMR_DISPLAY_DECIMALS): string {
  const unit = 10n ** BigInt(XMR_DECIMALS)
  const whole = atomic / unit
  const frac = (atomic % unit).toString().padStart(XMR_DECIMALS, '0').slice(0, decimals)
  return `${whole}.${frac}`
}

/** XMR decimal (number or string, up to 12 decimals) to piconero; null when malformed. */
export function parseXmrAtomic(raw: unknown): bigint | null {
  let s: string
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null
    // Provider JSON numbers: format with 12 decimals, which is exact for
    // every value with at most 12 significant fraction digits below 1e3.
    s = raw.toFixed(XMR_DECIMALS)
  } else if (typeof raw === 'string') {
    s = raw.trim()
  } else {
    return null
  }
  const m = /^(\d{1,9})(?:\.(\d{1,12}))?$/.exec(s)
  if (!m) return null
  return BigInt(m[1]) * 10n ** BigInt(XMR_DECIMALS) + BigInt((m[2] ?? '').padEnd(XMR_DECIMALS, '0'))
}

/** USDC decimal or JSON number to 6-decimal atomic, rounded DOWN (never overstates an estimate). */
export function parseUsdcDown(raw: unknown): bigint | null {
  let s: string
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return null
    s = raw.toFixed(9)
  } else if (typeof raw === 'string') {
    s = raw.trim()
  } else {
    return null
  }
  const m = /^(\d{1,12})(?:\.(\d+))?$/.exec(s)
  if (!m) return null
  return BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? '').slice(0, 6).padEnd(6, '0'))
}

/** Slippage margin added to the eligibility base (eligibilityBaseAtomic). */
export function marginAtomic(requiredAtomic: bigint): bigint {
  const pct = (requiredAtomic * XMR_MARGIN_BPS + 9_999n) / 10_000n
  return pct > XMR_MARGIN_MIN_ATOMIC ? pct : XMR_MARGIN_MIN_ATOMIC
}

/** |a - b| / b > maxBps (b > 0). */
export function deviationExceeds(a: bigint, b: bigint, maxBps: bigint = XMR_PRICE_DEVIATION_MAX_BPS): boolean {
  if (b <= 0n) return true
  const diff = a > b ? a - b : b - a
  return diff * 10_000n > b * maxBps
}

/** Fresh amount higher than the accepted one by more than 0.5%. */
export function exceedsRequoteTolerance(fresh: bigint, accepted: bigint): boolean {
  if (accepted <= 0n) return true
  return fresh * 10_000n > accepted * (10_000n + XMR_REQUOTE_TOLERANCE_BPS)
}

// ── Provider quotes and routing ─────────────────────────────────────────────

export interface ProviderQuote {
  provider: XmrProvider
  chainId: XmrChainId
  /** The provider answered with a usable quote. */
  available: boolean
  /** Estimated USDC delivered (atomic, 6 decimals), floating. */
  estUsdcAtomic: bigint | null
  /** Below the provider's own minimum. */
  belowMinimum: boolean
  /** Provider minimum as the provider states it (USD for Wagyu, XMR for ChangeNOW). */
  minimum: string | null
  /** Provider's USD valuation of the XMR input (Wagyu only), cents. */
  providerValuationCents: bigint | null
  /** Explicit fee rate the provider stated (fraction), when any and > 0. */
  explicitFeeRate: number | null
  /** Explicit fee fields the provider returned, for the quote log only. */
  feeFields: Record<string, unknown> | null
  /** Provider validity time, when any. */
  validUntil: string | null
  /** Short error reason when not available. */
  error: string | null
}

export interface RouteChoice {
  chosen: ProviderQuote | null
  eligible: ProviderQuote[]
}

/**
 * Amount the eligibility margin is added to (pure, exported for tests).
 *
 * Founder decision 2026-12-13 ("放宽 … 其他人也可以适当放宽 … 我不想用户再等
 * … 因为我们已经加了手续费了"): for every XMR order Rozo gives up (part of) its
 * own service fee rather than refuse a route. The base is the invoice credits,
 * not callerPays (credits + Rozo fee). The slippage margin stays on top: a
 * receipt below credits is held as underpaid, so a floor at bare credits
 * would turn ordinary estimate slippage into held orders.
 *
 * The base never drops more than the Rozo Intents underpay band below
 * callerPays: the Rozo order is still for callerPays, and a pay-in further
 * short is refused or unmatched by Intents. Up to a fee of about $1 this is
 * exactly credits; above it the band binds.
 */
export function eligibilityBaseAtomic(creditsAtomic: bigint, requiredAtomic: bigint): bigint {
  const bandFloor = requiredAtomic - ROZO_INTENTS_UNDERPAY_BAND_ATOMIC
  return creditsAtomic > bandFloor ? creditsAtomic : bandFloor
}

/** Eligibility floor: base + max($0.10, 0.2% of base). See eligibilityBaseAtomic. */
export function eligibilityFloorAtomic(creditsAtomic: bigint, requiredAtomic: bigint): bigint {
  const base = eligibilityBaseAtomic(creditsAtomic, requiredAtomic)
  return base + marginAtomic(base)
}

/**
 * Eligible: available, not below the provider minimum, and est_usdc >=
 * eligibilityFloorAtomic(credits, required). Highest est_usdc wins; ties:
 * Wagyu, then Base. `requiredAtomic` (callerPays) is the Rozo order amount.
 */
export function chooseRoute(quotes: readonly ProviderQuote[], creditsAtomic: bigint, requiredAtomic: bigint): RouteChoice {
  const floor = eligibilityFloorAtomic(creditsAtomic, requiredAtomic)
  const eligible = quotes.filter(
    (q) => q.available && !q.belowMinimum && q.estUsdcAtomic !== null && q.estUsdcAtomic >= floor,
  )
  const rank = (q: ProviderQuote) => (q.provider === 'wagyu' ? 0 : 2) + (q.chainId === 8453 ? 0 : 1)
  const sorted = [...eligible].sort((a, b) => {
    const d = (b.estUsdcAtomic as bigint) - (a.estUsdcAtomic as bigint)
    if (d !== 0n) return d > 0n ? 1 : -1
    return rank(a) - rank(b)
  })
  return { chosen: sorted[0] ?? null, eligible: sorted }
}

/** "provider_fee" only when the chosen provider stated an explicit non-zero fee rate. */
export function feeLabelFor(q: ProviderQuote): 'provider_fee' | 'estimated_provider_fee' {
  return q.explicitFeeRate !== null && q.explicitFeeRate > 0 ? 'provider_fee' : 'estimated_provider_fee'
}

// ── Monero address validation ────────────────────────────────────────────────

const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const B58_INDEX: Record<string, number> = Object.fromEntries([...B58_ALPHABET].map((c, i) => [c, i]))
// Monero base58: 8-byte blocks encode to 11 chars; a short final block of n
// bytes encodes to ENCODED_BLOCK_SIZES[n] chars.
const ENCODED_BLOCK_SIZES = [0, 2, 3, 5, 6, 7, 9, 10, 11]

function decodeBlock(chunk: string): Uint8Array | null {
  const size = ENCODED_BLOCK_SIZES.indexOf(chunk.length)
  if (size <= 0) return null
  let n = 0n
  for (const c of chunk) {
    const v = B58_INDEX[c]
    if (v === undefined) return null
    n = n * 58n + BigInt(v)
  }
  if (n >= 1n << BigInt(8 * size)) return null
  const out = new Uint8Array(size)
  for (let i = size - 1; i >= 0; i--) {
    out[i] = Number(n & 0xffn)
    n >>= 8n
  }
  return out
}

/** Monero base58 decode; null when the string is not valid Monero base58. */
export function moneroBase58Decode(s: string): Uint8Array | null {
  const full = Math.floor(s.length / 11)
  const rest = s.length % 11
  if (rest && ENCODED_BLOCK_SIZES.indexOf(rest) <= 0) return null
  const parts: Uint8Array[] = []
  for (let i = 0; i < full; i++) {
    const b = decodeBlock(s.slice(i * 11, i * 11 + 11))
    if (!b || b.length !== 8) return null
    parts.push(b)
  }
  if (rest) {
    const b = decodeBlock(s.slice(full * 11))
    if (!b) return null
    parts.push(b)
  }
  const total = parts.reduce((n, p) => n + p.length, 0)
  const out = new Uint8Array(total)
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

function encodeBlock(bytes: Uint8Array): string {
  let n = 0n
  for (const b of bytes) n = (n << 8n) | BigInt(b)
  const len = ENCODED_BLOCK_SIZES[bytes.length]
  let s = ''
  for (let i = 0; i < len; i++) {
    s = B58_ALPHABET[Number(n % 58n)] + s
    n /= 58n
  }
  return s
}

/** Monero base58 encode (used to build test vectors). */
export function moneroBase58Encode(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 8) s += encodeBlock(bytes.subarray(i, Math.min(i + 8, bytes.length)))
  return s
}

function hexToBytes(h: Hex): Uint8Array {
  const s = h.slice(2)
  const out = new Uint8Array(s.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16)
  return out
}

export function moneroChecksum(body: Uint8Array): Uint8Array {
  return hexToBytes(keccak256(body)).subarray(0, 4)
}

/** Mainnet network bytes: standard 18, integrated 19, subaddress 42. */
const MAINNET_TAGS: Readonly<Record<number, { kind: 'standard' | 'integrated' | 'subaddress'; length: number; prefix: string }>> = {
  18: { kind: 'standard', length: 95, prefix: '4' },
  19: { kind: 'integrated', length: 106, prefix: '4' },
  42: { kind: 'subaddress', length: 95, prefix: '8' },
}

export type MoneroAddressKind = 'standard' | 'integrated' | 'subaddress'

/**
 * Monero MAINNET standard (95 chars, prefix 4), subaddress (95, prefix 8) or
 * integrated (106, prefix 4) address with a valid Keccak checksum. Anything
 * else (testnet, stagenet, typo) is null.
 */
export function moneroAddressKind(raw: unknown): MoneroAddressKind | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim()
  if (s.length !== 95 && s.length !== 106) return null
  if (s[0] !== '4' && s[0] !== '8') return null
  const bytes = moneroBase58Decode(s)
  if (!bytes || bytes.length < 5) return null
  const tag = MAINNET_TAGS[bytes[0]]
  if (!tag || tag.length !== s.length || tag.prefix !== s[0]) return null
  const expectedBytes = tag.kind === 'integrated' ? 1 + 32 + 32 + 8 + 4 : 1 + 32 + 32 + 4
  if (bytes.length !== expectedBytes) return null
  const body = bytes.subarray(0, bytes.length - 4)
  const sum = moneroChecksum(body)
  for (let i = 0; i < 4; i++) if (sum[i] !== bytes[bytes.length - 4 + i]) return null
  return tag.kind
}

export function isMoneroMainnetAddress(raw: unknown): boolean {
  return moneroAddressKind(raw) !== null
}

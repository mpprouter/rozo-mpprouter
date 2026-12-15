/**
 * Custom face amounts (founder 2026-12-15: "whatever the supplier supports,
 * we support"). A supplier product may carry a `range { min, max, step }`
 * besides (or instead of) fixed packages; a buyer may then order any face
 * amount on that grid, measured from min, within our caps.
 *
 * Switch: GIFT_CUSTOM_AMOUNT_ENABLED (ROUTER_CONFIG_JSON key), exactly "true".
 * Anything else: ranges are never offered, `face_amount` is refused and
 * range-only products are not admitted (today's behavior).
 *
 * All arithmetic is integer (bigint, 6 fractional digits as in
 * parseUsdcAtomic); buyer amounts carry at most 2 decimals. Pure module: no
 * network, no storage, no clock.
 */
import { formatUsdcAtomic, parseUsdcAtomic } from '../routes/checkout-web-pricing'

export type CustomAmountEnv = { GIFT_CUSTOM_AMOUNT_ENABLED?: string }
export function customAmountEnabled(env: CustomAmountEnv): boolean {
  return env.GIFT_CUSTOM_AMOUNT_ENABLED === 'true'
}

/** Supplier range in face currency, canonical decimal strings. */
export interface FaceRange { min: string; max: string; step: string }

/** Plain positive decimal, at most 9 integer digits and 2 decimals (same as package values). */
const FACE = /^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/
/** ISO 4217 currencies without minor units: integer amounts only. */
export const ZERO_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'PYG', 'RWF', 'UGX', 'UYI', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
])
const UNIT = 1_000_000n

function atomicOf(v: unknown): bigint | null {
  if (typeof v !== 'number' && typeof v !== 'string') return null
  const raw = String(v)
  if (!FACE.test(raw)) return null
  const a = parseUsdcAtomic(raw)
  return a > 0n ? a : null
}

/**
 * The supplier `range` object, validated (default deny): numbers, min > 0,
 * max >= min, step > 0, max on the grid from min, at most 2 decimals each.
 * null when absent or unusable.
 */
export function parseSupplierRange(raw: unknown): FaceRange | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const min = atomicOf(r.min), max = atomicOf(r.max), step = atomicOf(r.step)
  if (min === null || max === null || step === null || min > max || (max - min) % step !== 0n) return null
  return { min: formatUsdcAtomic(min), max: formatUsdcAtomic(max), step: formatUsdcAtomic(step) }
}

/**
 * The range a buyer may order from: max clipped down to the largest grid
 * point not above `capAtomic` (USD face cards only; other currencies are
 * bounded by the USDC invoice cap after pricing, as today). Zero-decimal
 * currencies need an integer min and step. null = no range offered.
 */
export function clipRange(range: FaceRange | null | undefined, currency: string, capAtomic?: bigint): FaceRange | null {
  if (!range) return null
  const min = parseUsdcAtomic(range.min), step = parseUsdcAtomic(range.step)
  let max = parseUsdcAtomic(range.max)
  if (min <= 0n || step <= 0n || max < min || (max - min) % step !== 0n) return null
  if (ZERO_DECIMAL_CURRENCIES.has(currency) && (min % UNIT !== 0n || step % UNIT !== 0n)) return null
  if (capAtomic !== undefined && max > capAtomic) {
    if (capAtomic < min) return null
    max = min + ((capAtomic - min) / step) * step
  }
  return { min: formatUsdcAtomic(min), max: formatUsdcAtomic(max), step: formatUsdcAtomic(step) }
}

export type FaceCheck = { ok: true; face: string } | { ok: false; reason: 'format' | 'below_min' | 'above_max' | 'off_grid' | 'no_range' }
/**
 * A buyer's `face_amount` against a clipped range. Strings only, at most 2
 * decimals (integers for zero-decimal currencies), within [min, max], and
 * (amount - min) divisible by step. Returns the canonical decimal string.
 */
export function checkFaceAmount(raw: unknown, range: FaceRange | null, currency: string): FaceCheck {
  const face = canonicalFace(raw, currency)
  if (face === null) return { ok: false, reason: 'format' }
  if (!range) return { ok: false, reason: 'no_range' }
  const v = parseUsdcAtomic(face), min = parseUsdcAtomic(range.min), max = parseUsdcAtomic(range.max), step = parseUsdcAtomic(range.step)
  if (v < min) return { ok: false, reason: 'below_min' }
  if (v > max) return { ok: false, reason: 'above_max' }
  if ((v - min) % step !== 0n) return { ok: false, reason: 'off_grid' }
  return { ok: true, face }
}
/** Canonical decimal of a buyer face amount, or null when not a valid positive amount for the currency. */
export function canonicalFace(raw: unknown, currency: string): string | null {
  if (typeof raw !== 'string' || !FACE.test(raw)) return null
  const v = parseUsdcAtomic(raw)
  if (v <= 0n) return null
  if (ZERO_DECIMAL_CURRENCIES.has(currency) && v % UNIT !== 0n) return null
  return formatUsdcAtomic(v)
}

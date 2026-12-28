/**
 * Regression tests for the amount-unit conversion bug.
 *
 * History: src/routes/proxy.ts used to forward `parsed.request.amount`
 * from a Tempo merchant challenge (a base-unit integer string, e.g.
 * "10000" for $0.01 at 6 decimals) directly into the Stellar charge
 * method, which interprets `amount` as a human-readable decimal string
 * and applies its own toBaseUnits(amount, 7). That combination scaled
 * every price by 10^(merchantDecimals) — a 1,000,000x overcharge for
 * TIP-20 USDC on Tempo.
 *
 * baseUnitsToDecimalString is the pure function that closes that gap.
 * These tests lock in the exact behavior the Stellar charge method
 * expects from its `amount` input.
 */

import { describe, it, expect } from 'vitest'
import { baseUnitsToDecimalString, convertUsdcToXlm } from '../src/routes/proxy'
import {
  resolveUpstreamPath,
  UpstreamPathPlaceholderError,
} from '../src/services/merchants'

describe('baseUnitsToDecimalString', () => {

  it('handles zero', () => {
    expect(baseUnitsToDecimalString('0', 6)).toBe('0')
    expect(baseUnitsToDecimalString('0', 0)).toBe('0')
    expect(baseUnitsToDecimalString('0', 7)).toBe('0')
  })

  it('rejects non-integer amount strings', () => {
    expect(() => baseUnitsToDecimalString('0.01', 6)).toThrow()
    expect(() => baseUnitsToDecimalString('abc', 6)).toThrow()
    expect(() => baseUnitsToDecimalString('', 6)).toThrow()
  })

  it('rejects negative or non-integer decimals', () => {
    expect(() => baseUnitsToDecimalString('10000', -1)).toThrow()
    expect(() => baseUnitsToDecimalString('10000', 1.5)).toThrow()
  })

  it('supports negative amounts (defensive)', () => {
    // Not expected in the production path, but the helper is pure and
    // should not silently corrupt a negative value.
    expect(baseUnitsToDecimalString('-10000', 6)).toBe('-0.01')
  })
})

/**
 * V2.1 FX gap fix: agents on XLM-denominated channels (agent1, agent3)
 * pay XLM for merchant USDC charges. The router converts at a fixed
 * XLM/USD rate stored in env. Rounding is UP at 7dp so the router
 * never silently bleeds value as a broker.
 *
 * See the convertUsdcToXlm jsdoc for
 * the rounding-direction rationale.
 */
describe('convertUsdcToXlm', () => {

  it('rounds UP one stroop on inexact quotients (broker safety)', () => {
    // 1 USDC base unit (0.0000001 USDC) / 0.1533
    // = 6.5231e-7 in XLM-base-unit terms → 7 base units after round-up
    // = 0.0000007 XLM
    expect(convertUsdcToXlm('0.0000001', 0.1533)).toBe('0.0000007')
  })

  it('preserves zero through the conversion', () => {
    expect(convertUsdcToXlm('0', 0.1533)).toBe('0')
    expect(convertUsdcToXlm('0.0000000', 0.1533)).toBe('0')
  })

  it('rejects non-positive or non-finite rates', () => {
    expect(() => convertUsdcToXlm('0.001', 0)).toThrow()
    expect(() => convertUsdcToXlm('0.001', -0.1)).toThrow()
    expect(() => convertUsdcToXlm('0.001', NaN)).toThrow()
    expect(() => convertUsdcToXlm('0.001', Infinity)).toThrow()
  })

  it('rejects malformed amount strings', () => {
    expect(() => convertUsdcToXlm('abc', 0.1533)).toThrow()
    expect(() => convertUsdcToXlm('', 0.1533)).toThrow()
    expect(() => convertUsdcToXlm('0.0.1', 0.1533)).toThrow()
  })

  it('rejects amounts with more fractional precision than Stellar supports', () => {
    // 8 fractional digits would lose data at the 7-decimal boundary.
    expect(() => convertUsdcToXlm('0.00000001', 0.1533)).toThrow()
  })
})

/**
 * Per-route :placeholder substitution. Lets gemini accept ?model=
 * via the public router URL while keeping the upstream path
 * structurally pinned in merchants.ts. Also tested negatively to
 * make sure no path traversal can leak through.
 */
describe('resolveUpstreamPath', () => {
  const geminiRoute = {
    id: 'gemini_generate',
    upstreamPath: '/v1beta/models/{model}:generateContent',
    placeholderDefaults: { model: 'gemini-2.0-flash' },
  }

  it('rejects path traversal attempts in placeholder values', () => {
    const params = new URLSearchParams('model=../../etc/passwd')
    expect(() => resolveUpstreamPath(geminiRoute, params)).toThrow(UpstreamPathPlaceholderError)
  })

})

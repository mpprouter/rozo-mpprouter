/**
 * XMR Beta pure rules (src/routes/xmr-beta-pricing.ts): limits, cent-ceil
 * rounding, the 4% surcharge counted once, XMR rounding, eligibility margin,
 * routing tie-breaks and Monero mainnet address validation.
 */

import { describe, expect, it } from 'vitest'
import {
  XMR_BETA_MAX_GROSS_CENTS,
  XMR_BETA_MIN_CREDITS_CENTS,
  centsToUsd,
  ROZO_INTENTS_UNDERPAY_BAND_ATOMIC,
  chooseRoute,
  eligibilityBaseAtomic,
  eligibilityFloorAtomic,
  deviationExceeds,
  exceedsRequoteTolerance,
  feeLabelFor,
  formatXmr,
  grossCentsFor,
  invoiceAmountToCents,
  marginAtomic,
  moneroAddressKind,
  parsePriceE8,
  parseUsdAmountCents,
  parseUsdcDown,
  parseXmrAtomic,
  xmrAtomicFor,
  xmrLimits,
  type ProviderQuote,
} from '../src/routes/xmr-beta-pricing'
import { makeMoneroAddress } from './helpers/monero'

function q(over: Partial<ProviderQuote>): ProviderQuote {
  return {
    provider: 'wagyu',
    chainId: 8453,
    available: true,
    estUsdcAtomic: 0n,
    belowMinimum: false,
    minimum: null,
    providerValuationCents: null,
    explicitFeeRate: null,
    feeFields: null,
    validUntil: null,
    error: null,
    ...over,
  }
}

describe('limits', () => {
  it('code constants are $30 credits min and $1,200 gross max', () => {
    expect(XMR_BETA_MIN_CREDITS_CENTS).toBe(3_000n)
    expect(XMR_BETA_MAX_GROSS_CENTS).toBe(120_000n)
    expect(xmrLimits({})).toEqual({ minCreditsCents: 3_000n, maxGrossCents: 120_000n, dailyCapCents: 300_000n })
  })

  it('config may only raise the minimum and lower the per-order and daily maximums', () => {
    expect(xmrLimits({ XMR_BETA_MIN_CREDITS_USD: '50', XMR_BETA_MAX_GROSS_USD: '500', XMR_BETA_DAILY_CAP_USD: '1000' })).toEqual({ minCreditsCents: 5_000n, maxGrossCents: 50_000n, dailyCapCents: 100_000n })
    expect(xmrLimits({ XMR_BETA_MIN_CREDITS_USD: '10', XMR_BETA_MAX_GROSS_USD: '5000', XMR_BETA_DAILY_CAP_USD: '3000.01' })).toEqual({ minCreditsCents: 3_000n, maxGrossCents: 120_000n, dailyCapCents: 300_000n })
    expect(xmrLimits({ XMR_BETA_MIN_CREDITS_USD: 'abc', XMR_BETA_MAX_GROSS_USD: '-1', XMR_BETA_DAILY_CAP_USD: 'lots' })).toEqual({ minCreditsCents: 3_000n, maxGrossCents: 120_000n, dailyCapCents: 300_000n })
    expect(xmrLimits({ XMR_BETA_MAX_GROSS_USD: '0', XMR_BETA_DAILY_CAP_USD: '0' })).toEqual({ minCreditsCents: 3_000n, maxGrossCents: 120_000n, dailyCapCents: 300_000n })
  })

  it('gross boundary: $1,153.84 credits is $1,200.00 gross, $1,153.85 is $1,200.01', () => {
    expect(centsToUsd(grossCentsFor(115_384n))).toBe('1200.00')
    expect(grossCentsFor(115_384n) <= XMR_BETA_MAX_GROSS_CENTS).toBe(true)
    expect(centsToUsd(grossCentsFor(115_385n))).toBe('1200.01')
    expect(grossCentsFor(115_385n) > XMR_BETA_MAX_GROSS_CENTS).toBe(true)
  })
})

describe('amounts and rounding', () => {
  it('parses user USD amounts to cents', () => {
    expect(parseUsdAmountCents('30')).toBe(3_000n)
    expect(parseUsdAmountCents('29.99')).toBe(2_999n)
    expect(parseUsdAmountCents('50.5')).toBe(5_050n)
    expect(parseUsdAmountCents(30)).toBe(3_000n)
    for (const bad of ['', '0', '1.234', '-5', 'abc', null, undefined, {}]) expect(parseUsdAmountCents(bad)).toBeNull()
  })

  it('invoice amounts must be whole cents', () => {
    expect(invoiceAmountToCents('50')).toBe(5_000n)
    expect(invoiceAmountToCents('50.10')).toBe(5_010n)
    expect(invoiceAmountToCents('50.100000')).toBe(5_010n)
    expect(invoiceAmountToCents('50.101')).toBeNull()
  })

  it('gross is cent-ceil of credits x 1.04 (the 4% counted once)', () => {
    expect(grossCentsFor(10_000n)).toBe(10_400n)
    expect(grossCentsFor(3_000n)).toBe(3_120n)
    // 33.33 x 1.04 = 34.6632 -> 34.67 (rounded UP to the cent)
    expect(grossCentsFor(3_333n)).toBe(3_467n)
    // 10.01 x 1.04 = 10.4104 -> 10.42
    expect(grossCentsFor(1_001n)).toBe(1_042n)
  })

  it('xmr amount is gross / price rounded UP to 8 decimals', () => {
    const price = parsePriceE8('334.54')!
    const x = xmrAtomicFor(5_150n, price)
    expect(formatXmr(x)).toBe('0.15394273')
    // Never below the gross value at the reference price.
    expect(x * price >= 5_150n * 10n ** 18n).toBe(true)
    expect(x % 10_000n).toBe(0n)
    // Exact division stays exact.
    expect(formatXmr(xmrAtomicFor(10_000n, parsePriceE8('100')!))).toBe('1.00000000')
  })

  it('parses provider numbers safely', () => {
    expect(parseXmrAtomic('0.15394273')).toBe(153_942_730_000n)
    expect(parseXmrAtomic(0.15394273)).toBe(153_942_730_000n)
    expect(parseXmrAtomic('abc')).toBeNull()
    expect(parseUsdcDown(99.118858)).toBe(99_118_858n)
    expect(parseUsdcDown('51.0299999')).toBe(51_029_999n)
    expect(parsePriceE8('339.74000000')).toBe(33_974_000_000n)
    expect(parsePriceE8('0')).toBeNull()
  })
})

describe('eligibility and routing', () => {
  const credits = 50_000_000n // $50.00 invoice
  const required = 50_500_000n // $50.50 = credits + 1% Rozo fee

  it('margin is max($0.10, 0.2%)', () => {
    expect(marginAtomic(50_500_000n)).toBe(101_000n)
    expect(marginAtomic(30_300_000n)).toBe(100_000n)
    expect(marginAtomic(1_000_000_000n)).toBe(2_000_000n)
  })

  it('picks the highest eligible estimate; ineligible quotes never win', () => {
    const quotes = [
      q({ provider: 'wagyu', chainId: 8453, estUsdcAtomic: 51_000_000n }),
      q({ provider: 'wagyu', chainId: 42161, estUsdcAtomic: 51_200_000n }),
      q({ provider: 'changenow', chainId: 8453, estUsdcAtomic: 52_000_000n, belowMinimum: true }),
      q({ provider: 'changenow', chainId: 42161, estUsdcAtomic: 53_000_000n, available: false }),
    ]
    const r = chooseRoute(quotes, credits, required)
    expect(r.chosen?.provider).toBe('wagyu')
    expect(r.chosen?.chainId).toBe(42161)
  })

  it('est exactly at credits + margin is eligible; one atomic unit less is not', () => {
    const floor = credits + marginAtomic(credits)
    expect(floor).toBe(50_100_000n)
    expect(eligibilityFloorAtomic(credits, required)).toBe(floor)
    expect(chooseRoute([q({ estUsdcAtomic: floor })], credits, required).chosen).not.toBeNull()
    expect(chooseRoute([q({ estUsdcAtomic: floor - 1n })], credits, required).chosen).toBeNull()
  })

  it('founder 2026-12-13: a $30.00 invoice routes when Wagyu nets $30.29 (floor $30.10, was $30.40)', () => {
    const c = 30_000_000n
    const r = 30_300_000n
    expect(eligibilityFloorAtomic(c, r)).toBe(30_100_000n)
    expect(chooseRoute([q({ estUsdcAtomic: 30_290_000n })], c, r).chosen?.provider).toBe('wagyu')
    expect(chooseRoute([q({ estUsdcAtomic: 30_090_000n })], c, r).chosen).toBeNull()
    expect(chooseRoute([q({ estUsdcAtomic: 30_099_999n })], c, r).chosen).toBeNull()
  })

  it('a higher Rozo fee does not raise the floor: credits, not callerPays, is the base', () => {
    const c = 40_000_000n
    const lowFee = 40_400_000n // 1%
    const highFee = 40_800_000n // 2%
    expect(eligibilityFloorAtomic(c, lowFee)).toBe(40_100_000n)
    expect(eligibilityFloorAtomic(c, highFee)).toBe(40_100_000n)
    expect(chooseRoute([q({ estUsdcAtomic: 40_150_000n })], c, highFee).chosen).not.toBeNull()
    // No fee (callerPays == credits): same floor as before the change.
    expect(eligibilityFloorAtomic(c, c)).toBe(c + marginAtomic(c))
  })

  it('never more than the Rozo Intents underpay band below callerPays', () => {
    expect(ROZO_INTENTS_UNDERPAY_BAND_ATOMIC).toBe(1_000_000n)
    // $500 invoice, $505 Rozo order: base is 504.00 (band), not 500.00.
    expect(eligibilityBaseAtomic(500_000_000n, 505_000_000n)).toBe(504_000_000n)
    expect(eligibilityFloorAtomic(500_000_000n, 505_000_000n)).toBe(504_000_000n + 1_008_000n)
    expect(chooseRoute([q({ estUsdcAtomic: 501_000_000n })], 500_000_000n, 505_000_000n).chosen).toBeNull()
    // Fee exactly at the band: credits and band agree.
    expect(eligibilityBaseAtomic(100_000_000n, 101_000_000n)).toBe(100_000_000n)
  })

  it('ties go to Wagyu, then Base', () => {
    const same = 52_000_000n
    const r = chooseRoute([
      q({ provider: 'changenow', chainId: 8453, estUsdcAtomic: same }),
      q({ provider: 'wagyu', chainId: 42161, estUsdcAtomic: same }),
      q({ provider: 'wagyu', chainId: 8453, estUsdcAtomic: same }),
    ], credits, required)
    expect([r.chosen?.provider, r.chosen?.chainId]).toEqual(['wagyu', 8453])
    const r2 = chooseRoute([
      q({ provider: 'changenow', chainId: 42161, estUsdcAtomic: same }),
      q({ provider: 'changenow', chainId: 8453, estUsdcAtomic: same }),
    ], credits, required)
    expect(r2.chosen?.chainId).toBe(8453)
  })

  it('both providers down = no route', () => {
    expect(chooseRoute([q({ available: false, estUsdcAtomic: null })], credits, required).chosen).toBeNull()
  })

  it('fee label: explicit non-zero rate only', () => {
    expect(feeLabelFor(q({ explicitFeeRate: 0.01 }))).toBe('provider_fee')
    expect(feeLabelFor(q({ explicitFeeRate: null }))).toBe('estimated_provider_fee')
  })

  it('deviation and re-quote tolerance', () => {
    expect(deviationExceeds(10_500n, 10_000n)).toBe(false)
    expect(deviationExceeds(10_501n, 10_000n)).toBe(true)
    expect(deviationExceeds(9_499n, 10_000n)).toBe(true)
    expect(exceedsRequoteTolerance(10_050n, 10_000n)).toBe(false)
    expect(exceedsRequoteTolerance(10_051n, 10_000n)).toBe(true)
    expect(exceedsRequoteTolerance(9_000n, 10_000n)).toBe(false)
  })
})

describe('Monero mainnet addresses', () => {
  // Public Monero General Fund address (also accepted by ChangeNOW validate/address on 2026-12-09).
  const GENERAL_FUND = '4AdUndXHHZ6cfufTMvppY6JwXNouMBzSkbLYfpAV5Usx3skxNgYeYTRj5UzqtReoS44qo9mtmXCqY45DJ852K5Jv2684Rge'

  it('accepts standard, subaddress and integrated addresses', () => {
    expect(moneroAddressKind(GENERAL_FUND)).toBe('standard')
    expect(moneroAddressKind(makeMoneroAddress(42))).toBe('subaddress')
    expect(moneroAddressKind(makeMoneroAddress(19))).toBe('integrated')
    expect(makeMoneroAddress(42).length).toBe(95)
    expect(makeMoneroAddress(19).length).toBe(106)
  })

  it('rejects typos, wrong network, wrong length and non-strings', () => {
    expect(moneroAddressKind(GENERAL_FUND.slice(0, -1) + 'f')).toBeNull()
    expect(moneroAddressKind(GENERAL_FUND.slice(0, 94))).toBeNull()
    expect(moneroAddressKind(makeMoneroAddress(53))).toBeNull() // testnet standard
    expect(moneroAddressKind(makeMoneroAddress(24))).toBeNull() // stagenet standard
    expect(moneroAddressKind('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913')).toBeNull()
    expect(moneroAddressKind(42)).toBeNull()
  })
})

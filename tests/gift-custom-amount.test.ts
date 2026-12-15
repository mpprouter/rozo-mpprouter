/* Custom face amounts (src/gift-cards/custom-amount.ts): pure range parsing,
 * clipping and grid validation, plus open catalog admission of range-only
 * products. No network. */
import { describe, it, expect } from 'vitest'
import { canonicalFace, checkFaceAmount, clipRange, customAmountEnabled, parseSupplierRange } from '../src/gift-cards/custom-amount'
import { admitOpenProduct } from '../src/gift-cards/open-catalog'
import { approvedCatalogProducts, parseProductPackages } from '../src/gift-cards/bitrefill-catalog'
import { parseUsdcAtomic } from '../src/routes/checkout-web-pricing'

describe('switch', () => {
  it('only exactly "true" enables', () => {
    expect(customAmountEnabled({ GIFT_CUSTOM_AMOUNT_ENABLED: 'true' })).toBe(true)
    for (const v of [undefined, '', 'false', 'TRUE', ' true', '1']) expect(customAmountEnabled({ GIFT_CUSTOM_AMOUNT_ENABLED: v })).toBe(false)
  })
})

describe('parseSupplierRange', () => {
  it('accepts numbers or decimal strings with at most 2 decimals', () => {
    expect(parseSupplierRange({ min: 15, max: 250, step: 5, price_rate: 1.02 })).toEqual({ min: '15', max: '250', step: '5' })
    expect(parseSupplierRange({ min: '5', max: '2000', step: '0.01' })).toEqual({ min: '5', max: '2000', step: '0.01' })
    expect(parseSupplierRange({ min: 10, max: 10, step: 1 })).toEqual({ min: '10', max: '10', step: '1' })
  })
  it.each([
    ['absent', undefined], ['null', null], ['array', [1, 2, 3]], ['string', '15-250'],
    ['min zero', { min: 0, max: 10, step: 1 }], ['negative', { min: -5, max: 10, step: 5 }],
    ['max below min', { min: 20, max: 10, step: 1 }], ['step zero', { min: 1, max: 10, step: 0 }],
    ['max off grid', { min: 15, max: 252, step: 5 }], ['3 decimals', { min: 1, max: 10, step: 0.001 }],
    ['exponent', { min: 1e-7, max: 10, step: 1 }], ['huge', { min: 1, max: 1e12, step: 1 }],
    ['missing step', { min: 1, max: 10 }], ['boolean', { min: true, max: 10, step: 1 }], ['NaN', { min: NaN, max: 10, step: 1 }],
  ])('refuses %s', (_, raw) => expect(parseSupplierRange(raw)).toBeNull())
})

describe('clipRange', () => {
  const R = { min: '15', max: '250', step: '5' }
  it('clips max down onto the grid, never below min', () => {
    expect(clipRange(R, 'USD', parseUsdcAtomic('250'))).toEqual(R)
    expect(clipRange(R, 'USD', parseUsdcAtomic('300'))).toEqual(R)
    expect(clipRange(R, 'USD', parseUsdcAtomic('122'))).toEqual({ min: '15', max: '120', step: '5' })
    expect(clipRange(R, 'USD', parseUsdcAtomic('15'))).toEqual({ min: '15', max: '15', step: '5' })
    expect(clipRange(R, 'USD', parseUsdcAtomic('14.99'))).toBeNull()
    expect(clipRange({ min: '5', max: '2000', step: '0.01' }, 'USD', parseUsdcAtomic('250'))).toEqual({ min: '5', max: '250', step: '0.01' })
    expect(clipRange({ min: '0.5', max: '100', step: '0.25' }, 'USD', parseUsdcAtomic('10.6'))).toEqual({ min: '0.5', max: '10.5', step: '0.25' })
  })
  it('no cap: unchanged; zero-decimal currencies need integer min and step', () => {
    expect(clipRange({ min: '500', max: '50000', step: '500' }, 'JPY')).toEqual({ min: '500', max: '50000', step: '500' })
    expect(clipRange({ min: '500', max: '501', step: '0.5' }, 'JPY')).toBeNull()
    expect(clipRange({ min: '0.5', max: '10.5', step: '1' }, 'KRW')).toBeNull()
    expect(clipRange(null, 'USD')).toBeNull()
  })
})

describe('checkFaceAmount grid table', () => {
  const R = { min: '15', max: '250', step: '5' }
  it.each([
    ['15', true, '15'], ['20', true, '20'], ['25', true, '25'], ['250', true, '250'], ['25.00', true, '25'], ['25.0', true, '25'],
    ['17', 'off_grid'], ['25.5', 'off_grid'], ['10', 'below_min'], ['14.99', 'below_min'], ['255', 'above_max'], ['250.01', 'above_max'],
    ['25.001', 'format'], ['-25', 'format'], ['0', 'format'], ['0.00', 'format'], ['abc', 'format'], ['', 'format'], [' 25', 'format'],
    ['025', 'format'], ['2.5e1', 'format'], ['1000000000', 'format'], ['25.', 'format'], ['.5', 'format'],
  ])('%s', (raw, ok, face?) => {
    const r = checkFaceAmount(raw, R, 'USD')
    if (ok === true) expect(r).toEqual({ ok: true, face })
    else expect(r).toEqual({ ok: false, reason: ok })
  })
  it('non-strings and missing ranges are refused', () => {
    for (const v of [25, null, undefined, {}, ['25']]) expect(checkFaceAmount(v, R, 'USD')).toEqual({ ok: false, reason: 'format' })
    expect(checkFaceAmount('25', null, 'USD')).toEqual({ ok: false, reason: 'no_range' })
  })
  it('non-integer step grid, measured from min', () => {
    const G = { min: '0.5', max: '10.5', step: '0.25' }
    expect(checkFaceAmount('0.75', G, 'USD').ok).toBe(true)
    expect(checkFaceAmount('10.5', G, 'USD').ok).toBe(true)
    expect(checkFaceAmount('1.1', G, 'USD')).toEqual({ ok: false, reason: 'off_grid' })
    // Grid starts at min, not at zero.
    expect(checkFaceAmount('20', { min: '15', max: '250', step: '10' }, 'USD')).toEqual({ ok: false, reason: 'off_grid' })
    expect(checkFaceAmount('25', { min: '15', max: '250', step: '10' }, 'USD').ok).toBe(true)
  })
  it('zero-decimal currency: integers only', () => {
    const J = { min: '500', max: '50000', step: '500' }
    expect(checkFaceAmount('1000', J, 'JPY')).toEqual({ ok: true, face: '1000' })
    expect(checkFaceAmount('1000.00', J, 'JPY')).toEqual({ ok: true, face: '1000' })
    expect(checkFaceAmount('1000.5', J, 'JPY')).toEqual({ ok: false, reason: 'format' })
    expect(canonicalFace('1000.5', 'USD')).toBe('1000.5')
    expect(canonicalFace('1000.5', 'JPY')).toBeNull()
  })
})

describe('parseProductPackages withRange', () => {
  const openai = approvedCatalogProducts(JSON.stringify([['OPENAI', 'US', 'USD', 'openai-usa']]))![0]
  const grab = approvedCatalogProducts(JSON.stringify([['GRABFOOD', 'TH', 'THB', 'grabfood-thailand']]))![0]
  const doc = (over: Record<string, unknown>) => ({ data: { id: 'openai-usa', name: 'OpenAI ChatGPT USA', currency: 'USD', country_code: 'US', in_stock: true, recipient_type: 'none', ...over } })
  it('adds the range only when asked; range-only products become available', () => {
    const withPkgs = doc({ packages: [{ id: 'openai-usa<&>20', value: 20 }], range: { min: 15, max: 250, step: 5 } })
    expect(parseProductPackages(withPkgs, openai)).toEqual({ status: 'available', packages: [{ package_id: 'openai-usa<&>20', face_amount: '20' }] })
    expect(parseProductPackages(withPkgs, openai, true)).toEqual({ status: 'available', packages: [{ package_id: 'openai-usa<&>20', face_amount: '20' }], range: { min: '15', max: '250', step: '5' } })
    const rangeOnly = doc({ range: { min: 15, max: 250, step: 5 } })
    expect(parseProductPackages(rangeOnly, openai)).toEqual({ status: 'sold_out', packages: [] })
    expect(parseProductPackages(rangeOnly, openai, true)).toEqual({ status: 'available', packages: [], range: { min: '15', max: '250', step: '5' } })
    expect(parseProductPackages(doc({ in_stock: false, range: { min: 15, max: 250, step: 5 } }), openai, true)).toEqual({ status: 'sold_out', packages: [] })
  })
  it('GrabFood never offers a range', () => {
    const d = { data: { id: 'grabfood-thailand', name: 'GrabFood Thailand', currency: 'THB', country_code: 'TH', in_stock: true, recipient_type: 'none',
      packages: [{ id: 'grabfood-thailand<&>50', value: 50 }], range: { min: 50, max: 5000, step: 50 } } }
    expect(parseProductPackages(d, grab, true)).not.toHaveProperty('range')
  })
})

describe('open catalog admission of range-only products', () => {
  const base = { id: 'shop-usa', name: 'Shop USA', country_code: 'US', currency: 'USD', recipient_type: 'none', in_stock: true, range: { min: 10, max: 500, step: 1 } }
  const ctx = { country: 'US', viaGiftFilter: true, excludedIds: new Set<string>(), denylist: new Set<string>() }
  it('needs the switch and a valid range; every other rule still applies', () => {
    expect(admitOpenProduct(base, ctx)).toEqual({ ok: false, reason: 'no_fixed_package' })
    expect(admitOpenProduct(base, { ...ctx, allowRange: true })).toEqual({ ok: true, item: { id: 'shop-usa', name: 'Shop USA', country: 'US', currency: 'USD', in_stock: true, range_only: true } })
    expect(admitOpenProduct({ ...base, range: { min: 10, max: 5, step: 1 } }, { ...ctx, allowRange: true })).toEqual({ ok: false, reason: 'no_fixed_package' })
    expect(admitOpenProduct({ ...base, recipient_type: 'email' }, { ...ctx, allowRange: true })).toEqual({ ok: false, reason: 'recipient_required' })
    expect(admitOpenProduct({ ...base, name: 'Prepaid Visa USA' }, { ...ctx, allowRange: true })).toEqual({ ok: false, reason: 'excluded_name' })
    expect(admitOpenProduct(base, { ...ctx, allowRange: true, excludedIds: new Set(['shop-usa']) })).toEqual({ ok: false, reason: 'excluded_category' })
    // A product with an in-stock package is admitted as before (no range_only marker).
    expect(admitOpenProduct({ ...base, packages: [{ id: 'p<&>10', value: 10 }] }, { ...ctx, allowRange: true })).toEqual({ ok: true, item: { id: 'shop-usa', name: 'Shop USA', country: 'US', currency: 'USD', in_stock: true } })
  })
})

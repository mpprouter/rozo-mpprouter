/* Open gift card catalog: the admission rule (table driven), exclusion sets,
 * the bounded list reader and the chunked cache. No network. */
import { describe, it, expect } from 'vitest'
import {
  admitOpenProduct, readCountryCatalog, readExcludedIds, writeCountryCache, readCountryCache, openCatalogEnabled, openCatalogDenylist,
  EXCLUDED_NAME, MAX_EXCLUDE_PAGES, MAX_INCLUDE_PAGES, PAGE_LIMIT, CHUNK_ITEMS, type AdmissionContext, type OpenItem,
} from '../src/gift-cards/open-catalog'
import { SimulationStorage } from '../src/gift-cards/simulation-harness'

const good = () => ({ id: 'amazon-usa', name: 'Amazon.com USA', country_code: 'US', currency: 'USD', recipient_type: 'none', in_stock: true,
  packages: [{ id: 'amazon-usa<&>25', value: 25 }], range: { min: 5, max: 2000, step: 0.01 } })
const ctx = (over: Partial<AdmissionContext> = {}): AdmissionContext => ({ country: 'US', viaGiftFilter: true, excludedIds: new Set(), denylist: new Set(), ...over })

describe('admitOpenProduct', () => {
  it('admits a plain fixed package gift card and keeps only served fields', () => {
    expect(admitOpenProduct(good(), ctx())).toEqual({ ok: true, item: { id: 'amazon-usa', name: 'Amazon.com USA', country: 'US', currency: 'USD', in_stock: true } })
  })
  const cases: [string, (p: any) => unknown, Partial<AdmissionContext>, string][] = [
    ['not an object', () => null, {}, 'not_object'],
    ['array', () => [good()], {}, 'not_object'],
    ['bad id', p => ({ ...p, id: 'Amazon USA' }), {}, 'bad_id'],
    ['id mismatch', p => p, { expectId: 'amazon-uk' }, 'id_mismatch'],
    ['denylisted', p => p, { denylist: new Set(['amazon-usa']) }, 'denylisted'],
    ['missing country', p => ({ ...p, country_code: undefined }), {}, 'bad_country'],
    ['lowercase country', p => ({ ...p, country_code: 'us' }), {}, 'bad_country'],
    ['conflicting country fields', p => ({ ...p, country: 'CA' }), {}, 'bad_country'],
    ['other country', p => p, { country: 'CA' }, 'country_mismatch'],
    ['missing currency', p => ({ ...p, currency: undefined }), {}, 'bad_currency'],
    ['bad currency', p => ({ ...p, currency: 'usd' }), {}, 'bad_currency'],
    ['currency changed', p => p, { expectCurrency: 'CAD' }, 'currency_mismatch'],
    ['missing name', p => ({ ...p, name: undefined }), {}, 'bad_name'],
    ['markup in name', p => ({ ...p, name: '<b>Amazon</b>' }), {}, 'bad_name'],
    ['long name', p => ({ ...p, name: 'A'.repeat(81) }), {}, 'bad_name'],
    ['excluded name', p => ({ ...p, name: 'Amazon Visa USA' }), {}, 'excluded_name'],
    ['excluded id words', p => ({ ...p, id: 'bitcoin-voucher-usa' }), {}, 'excluded_name'],
    ['refill type', p => ({ ...p, type: 'refill' }), {}, 'not_gift_card'],
    ['esim product_type', p => ({ ...p, product_type: 'esim' }), {}, 'not_gift_card'],
    ['recipient phone', p => ({ ...p, recipient_type: 'phone_number' }), {}, 'recipient_required'],
    ['recipient missing', p => ({ ...p, recipient_type: undefined }), {}, 'recipient_required'],
    ['malformed categories', p => ({ ...p, categories: 'retail' }), {}, 'bad_categories'],
    ['excluded category', p => ({ ...p, categories: ['retail', 'payment-cards'] }), {}, 'excluded_category'],
    ['excluded category object', p => ({ ...p, categories: [{ slug: 'Bitcoin' }] }), {}, 'excluded_category'],
    ['non gift category', p => ({ ...p, categories: ['refill'] }), {}, 'not_gift_card'],
    ['category membership unknown', p => p, { viaGiftFilter: false }, 'categories_unknown'],
    ['on the exclusion filter list', p => p, { excludedIds: new Set(['amazon-usa']) }, 'excluded_category'],
    ['out of stock', p => ({ ...p, in_stock: false }), {}, 'not_in_stock'],
    ['stock unknown', p => ({ ...p, in_stock: undefined }), {}, 'not_in_stock'],
    ['range only', p => ({ ...p, packages: [] }), {}, 'no_fixed_package'],
    ['no packages', p => ({ ...p, packages: undefined }), {}, 'no_fixed_package'],
    ['every package out of stock', p => ({ ...p, packages: [{ id: 'x', value: 25, in_stock: false }] }), {}, 'no_fixed_package'],
    ['package without id', p => ({ ...p, packages: [{ value: 25 }] }), {}, 'no_fixed_package'],
    ['package value malformed', p => ({ ...p, packages: [{ id: 'x', value: '25.001' }] }), {}, 'no_fixed_package'],
    ['package value zero', p => ({ ...p, packages: [{ id: 'x', value: 0 }] }), {}, 'no_fixed_package'],
  ]
  it.each(cases)('refuses: %s', (_, mutate, c, reason) => {
    expect(admitOpenProduct(mutate(good()), ctx(c))).toEqual({ ok: false, reason })
  })
  it('categories, when present and clean, do not replace the gift card filter requirement', () => {
    expect(admitOpenProduct({ ...good(), categories: ['retail'] }, ctx()).ok).toBe(true)
    expect(admitOpenProduct({ ...good(), categories: ['retail'] }, ctx({ viaGiftFilter: false }))).toEqual({ ok: false, reason: 'categories_unknown' })
    expect(admitOpenProduct({ ...good(), type: 'gift_card' }, ctx()).ok).toBe(true)
  })
  it('name exclusions cover prepaid payment cards and crypto, but not ordinary brands', () => {
    for (const bad of ['Visa Prepaid USA', 'Mastercard Virtual', 'Vanilla Gift', 'Bitcoin Voucher', 'Binance Gift Card', 'Coinbase', 'USDT top up', 'Lightning Voucher',
      'Paysafecard EUR', 'Neosurf', 'Flexepin', 'PayPal', 'Bitrefill Gift Card', 'Crypto Voucher', 'American Express Gift', 'Rewarble Visa', 'Virtual Card'])
      expect(EXCLUDED_NAME.test(bad), bad).toBe(true)
    for (const ok of ['Amazon.com USA', 'Steam USA', 'Uber Eats', 'Starbucks', 'Spotify Premium', 'Apple Gift Card', 'Google Play', 'Zalando Germany', 'Target', 'Ethan Allen'])
      expect(EXCLUDED_NAME.test(ok), ok).toBe(false)
  })
  it('switch and denylist parsing', () => {
    expect(openCatalogEnabled({ GIFT_OPEN_CATALOG_ENABLED: 'true' })).toBe(true)
    for (const v of [undefined, '', 'false', 'TRUE', ' true', '1']) expect(openCatalogEnabled({ GIFT_OPEN_CATALOG_ENABLED: v })).toBe(false)
    expect([...openCatalogDenylist({ GIFT_OPEN_CATALOG_DENYLIST: 'a-b, BAD ,c' })]).toEqual(['a-b', 'c'])
    expect(openCatalogDenylist({}).size).toBe(0)
  })
})

function pagedFetcher(include: unknown[], excluded: unknown[], seen: string[] = []) {
  return (async (input: any, init?: any) => {
    const url = new URL(String(input))
    seen.push(url.href)
    expect(init.method).toBe('GET')
    expect(init.redirect).toBe('error')
    expect(url.origin + url.pathname).toBe('https://api.bitrefill.com/v2/products')
    const rows = url.searchParams.get('category')!.includes('payment-cards') ? excluded : include
    const start = Number(url.searchParams.get('start'))
    return Response.json({ data: rows.slice(start, start + PAGE_LIMIT) })
  }) as typeof fetch
}
const many = (n: number, prefix = 'shop') => Array.from({ length: n }, (_, i) => ({ ...good(), id: prefix + '-' + i + '-usa', name: 'Shop ' + i + ' USA' }))
const unlimited = async () => true

describe('readCountryCatalog', () => {
  it('pages through the gift card filter, subtracts the exclusion filter and stops at the page bound', async () => {
    const seen: string[] = []
    const items = await readCountryCatalog('k', 'US', new Set(), unlimited, pagedFetcher(many(MAX_INCLUDE_PAGES * PAGE_LIMIT + 40), [{ id: 'shop-3-usa' }], seen))
    expect(items!.length).toBe(MAX_INCLUDE_PAGES * PAGE_LIMIT - 1)
    expect(items!.some(i => i.id === 'shop-3-usa')).toBe(false)
    expect(seen.filter(u => !u.includes('payment-cards'))).toHaveLength(MAX_INCLUDE_PAGES)
    expect(seen.every(u => !u.includes('synthetic'))).toBe(true)
  })
  it('fails closed when the exclusion list does not end within its page bound, or the supplier fails', async () => {
    expect(await readExcludedIds('k', 'US', unlimited, pagedFetcher([], many(MAX_EXCLUDE_PAGES * PAGE_LIMIT, 'x')))).toBeNull()
    expect(await readCountryCatalog('k', 'US', new Set(), unlimited, pagedFetcher(many(3), many(MAX_EXCLUDE_PAGES * PAGE_LIMIT, 'x')))).toBeNull()
    const failing = (async () => new Response('secret detail', { status: 500 })) as unknown as typeof fetch
    expect(await readCountryCatalog('k', 'US', new Set(), unlimited, failing)).toBeNull()
    const throwing = (async () => { throw Error('Authorization: Bearer k') }) as unknown as typeof fetch
    expect(await readExcludedIds('k', 'US', unlimited, throwing)).toBeNull()
  })
  it('budget exhaustion stops before any call; invalid countries never call out', async () => {
    const seen: string[] = []
    expect(await readCountryCatalog('k', 'US', new Set(), async () => false, pagedFetcher(many(3), [], seen))).toBeNull()
    expect(await readCountryCatalog('k', 'ZZ', new Set(), unlimited, pagedFetcher(many(3), [], seen))).toBeNull()
    expect(seen).toEqual([])
  })
  it('refuses oversized pages', async () => {
    const big = (async () => new Response(JSON.stringify({ data: [{ id: 'a', name: 'x'.repeat(600_000) }] }))) as unknown as typeof fetch
    expect(await readCountryCatalog('k', 'US', new Set(), unlimited, big)).toBeNull()
  })
})

describe('country cache', () => {
  it('stores bounded chunks far below the 128 KiB value limit and shrinks cleanly', async () => {
    const store = new SimulationStorage() as unknown as DurableObjectStorage
    const items: OpenItem[] = Array.from({ length: 700 }, (_, i) => ({ id: 'p-' + i, name: 'N'.repeat(80), country: 'US', currency: 'USD', in_stock: true }))
    await writeCountryCache(store, 'US', items, 1)
    const all = (store as any).data as Map<string, unknown>
    const chunks = [...all.keys()].filter(k => /^ocat:US:\d+$/.test(k))
    expect(chunks).toHaveLength(MAX_INCLUDE_PAGES * PAGE_LIMIT / CHUNK_ITEMS)
    for (const k of chunks) expect(new TextEncoder().encode(JSON.stringify(all.get(k))).length).toBeLessThan(32 * 1024)
    expect((await readCountryCache(store, 'US'))!.items).toHaveLength(MAX_INCLUDE_PAGES * PAGE_LIMIT)
    await writeCountryCache(store, 'US', items.slice(0, 5), 2)
    expect([...all.keys()].filter(k => /^ocat:US:\d+$/.test(k))).toEqual(['ocat:US:0'])
    expect((await readCountryCache(store, 'US'))!.meta).toMatchObject({ observed: 2, count: 5, chunks: 1 })
    await writeCountryCache(store, 'US', [], 3)
    expect((await readCountryCache(store, 'US'))!.items).toEqual([])
  })
})

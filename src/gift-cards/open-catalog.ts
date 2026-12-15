/**
 * Open gift card catalog (founder 2026-12-15): every supplier gift card that
 * needs no recipient information, fixed face values (plus supplier ranges when
 * custom amounts are on, custom-amount.ts), excluding prepaid
 * payment cards and bitcoin or other crypto products. Buyer inputs stay the
 * country and the fixed package.
 *
 * Switch: GIFT_OPEN_CATALOG_ENABLED (ROUTER_CONFIG_JSON key), exactly "true".
 * Anything else: this module is never consulted and the purchase API behaves
 * exactly as before. Operator denylist: GIFT_OPEN_CATALOG_DENYLIST, comma
 * separated product ids (default empty).
 *
 * Source (documented at docs.bitrefill.com, "Retrieve product list"):
 *   GET /v2/products?country=CC&category=a,b&start=N&limit=50
 *   -> { meta: { start, limit, ... }, data: Product[] }
 *   Product: id, name, country_code, currency, recipient_type, in_stock,
 *            packages[{ id, value, price }], range{ min, max, step }.
 * The documented Product has no `categories` and no `type`. Category
 * membership is therefore taken from the documented `category` request
 * filter: a product is only a candidate when the gift card category filter
 * returned it, and is refused when the exclusion category filter for the same
 * country returned it. If the response does carry `categories` or `type`,
 * those are checked too (fail closed on any excluded or non gift card value).
 *
 * Everything here is read-only (GET only, fixed origin, no redirects, bounded
 * body, fixed error string). The API key is never logged or returned.
 */
import { parseUsdcAtomic } from '../routes/checkout-web-pricing'
import { parseSupplierRange } from './custom-amount'

const ORIGIN = 'https://api.bitrefill.com'
export const SKU = /^[a-z0-9][a-z0-9_-]{0,127}$/
const MAX_PAGE_BYTES = 512 * 1024
export const PAGE_LIMIT = 50
/** Gift card filter: at most this many pages (PAGE_LIMIT each) per country. */
export const MAX_INCLUDE_PAGES = 10
/** Exclusion filter: a country whose exclusion list does not end within this many pages is refused entirely. */
export const MAX_EXCLUDE_PAGES = 4
export const OPEN_CATALOG_TTL_MS = 6 * 3_600_000
/** After a failed refresh, wait this long before trying the supplier again. */
export const OPEN_CATALOG_RETRY_MS = 15 * 60_000
/** Supplier list pages per UTC day for browsing (separate from the pinned detail budget). */
export const OPEN_CATALOG_DAILY_PAGES = 300
/** Supplier calls per UTC day for order-time rechecks (detail + exclusion list). */
export const OPEN_RECHECK_DAILY_LIMIT = 300
/** Single product detail reads per UTC day for dynamic products (browse). */
export const OPEN_DETAIL_DAILY_LIMIT = 300
/** Items stored per storage value (each value stays far below 128 KiB). */
export const CHUNK_ITEMS = 100
export const MAX_NAME = 80

/**
 * Documented REST list vocabulary that holds gift cards. Not included on
 * purpose: refill, pin, data, Data, Mobile, Minutes, esim, SIM, bill, bills,
 * utility-bill, utility-bills, Utility, Electricity, dth, TV, voip,
 * LongDistance, phone, bundles (top-ups, bills and telecom need recipient
 * data or are not gift cards), payment-cards, bitcoin, multi-brand (excluded
 * below), and other, DigitalProduct (meaning unknown). Also not included:
 * automobiles, music, pizza, giftcard, voucher. The documentation lists them,
 * but the live API answers HTTP 400 "Invalid category values" for the whole
 * request when any of them is present (observed 2026-12-15).
 */
export const GIFT_CARD_FILTER_CATEGORIES = [
  'games', 'ecommerce', 'retail', 'travel', 'food', 'apparel', 'entertainment', 'restaurants', 'health-beauty', 'gifts',
  'experiences', 'home', 'electronics', 'groceries', 'streaming', 'food-delivery', 'pets', 'flights',
  'pharmacy', 'cruises',
] as const
/** Documented REST slugs queried as the exclusion filter (prepaid payment cards, bitcoin, multi-brand prepaid cards). */
export const EXCLUSION_FILTER_CATEGORIES = ['payment-cards', 'bitcoin', 'multi-brand'] as const
/**
 * Category slugs (lowercased) that refuse a product whenever a response
 * carries them. Covers the documented REST slugs plus the slugs the supplier
 * uses elsewhere for money-like products.
 */
export const EXCLUDED_CATEGORIES: ReadonlySet<string> = new Set([
  'payment-cards', 'bitcoin', 'multi-brand', 'digital-wallet', 'credit-card', 'financial-services', 'banking', 'crypto',
])
/** Category slugs (lowercased) that are not gift cards (top-ups, bills, telecom, eSIM). */
export const NON_GIFT_CATEGORIES: ReadonlySet<string> = new Set([
  'refill', 'pin', 'data', 'mobile', 'minutes', 'esim', 'sim', 'bill', 'bills', 'utility-bill', 'utility-bills', 'utility',
  'electricity', 'dth', 'tv', 'voip', 'longdistance', 'phone', 'bundles', 'all-bills', 'water-electricity-gas',
  'internet-cable-tv', 'installment-payments', 'taxes', 'insurance', 'hoa-rent', 'auto-loans', 'mortgages-property-management',
  'mortgages-home-equity', 'catalog-sales', 'commission-businesses', 'sanitation', 'healthcare', 'education', 'security-monitoring',
  'club-membership', 'cemeteries-funerals', 'game-top-ups',
])
/**
 * Conservative product name refusals: prepaid payment cards and vouchers that
 * work like money, crypto, and the supplier's own name (no supplier name may
 * reach a buyer).
 */
export const EXCLUDED_NAME = /\b(?:visa|mastercard|master ?card|maestro|amex|american express|discover card|prepaid|pre-paid|virtual (?:card|visa|mastercard)|debit|credit card|bitcoin|btc|crypto|cryptocurrency|lightning|usdt|usdc|tether|ethereum|eth|binance|coinbase|kraken|bybit|okx|paypal|skrill|neteller|e-?wallet|bitrefill|rewarble|cashlib|paysafe(?:card)?|neosurf|flexepin|astropay|mifinity|jeton|ecovoucher|toneo|transcash|vanilla|perfect money|western union|moneygram)\b/i

/** ISO 3166-1 alpha-2 codes (officially assigned) plus XI (supplier's international). Bounds cache keys. */
const ISO = 'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW XI'
export const COUNTRIES: ReadonlySet<string> = new Set(ISO.split(' '))

export type OpenEnv = { GIFT_OPEN_CATALOG_ENABLED?: string; GIFT_OPEN_CATALOG_DENYLIST?: string }
export function openCatalogEnabled(env: OpenEnv): boolean {
  return env.GIFT_OPEN_CATALOG_ENABLED === 'true'
}
export function openCatalogDenylist(env: OpenEnv): Set<string> {
  const raw = typeof env.GIFT_OPEN_CATALOG_DENYLIST === 'string' ? env.GIFT_OPEN_CATALOG_DENYLIST : ''
  return new Set(raw.split(',').map(x => x.trim()).filter(x => SKU.test(x)))
}

/** Trimmed, cached form of an admitted product (only the fields we serve). */
export interface OpenItem {
  id: string; name: string; country: string; currency: string; in_stock: boolean
  /** Admitted only through its range (custom amounts on); hidden whenever that switch is off. */
  range_only?: true
}

export type AdmissionContext = {
  /** Country the buyer selected (the list was fetched for it). */
  country: string
  /** The gift card category filter returned this product (category membership is known). */
  viaGiftFilter: boolean
  /** Product ids the exclusion category filter returned for this country. */
  excludedIds: ReadonlySet<string>
  denylist: ReadonlySet<string>
  /** Order-time recheck: the currency the buyer was shown. */
  expectCurrency?: string
  /** Order-time recheck: the product id the buyer asked for. */
  expectId?: string
  /** Custom amounts on (GIFT_CUSTOM_AMOUNT_ENABLED): a valid supplier range admits a product without a fixed package. */
  allowRange?: boolean
}
export type Admission = { ok: true; item: OpenItem } | { ok: false; reason: string }

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const FACE_VALUE = /^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/
function fixedPackageInStock(packages: unknown): boolean {
  const list = Array.isArray(packages) ? packages : isObj(packages) ? [packages] : []
  if (list.length > 256) return false
  return list.some(p => {
    if (!isObj(p)) return false
    if (p.in_stock !== undefined && p.in_stock !== true) return false
    const id = p.package_id ?? p.id
    if ((typeof id !== 'string' && typeof id !== 'number') || !String(id) || String(id).length > 256 || /[\u0000-\u001f]/.test(String(id))) return false
    if (typeof p.value !== 'string' && typeof p.value !== 'number') return false
    return FACE_VALUE.test(String(p.value)) && parseUsdcAtomic(String(p.value)) > 0n
  })
}
/** Supplier product name for display: trimmed, no control characters, bounded; null if unusable. */
export function displayName(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.replace(/\s+/g, ' ').trim()
  if (!s || s.length > MAX_NAME || /[\u0000-\u001f\u007f<>]/.test(s)) return null
  return s
}
/**
 * THE admission rule for dynamic products (default deny). Every refusal has
 * its own reason. Pure: no network, no storage, no clock.
 */
export function admitOpenProduct(raw: unknown, c: AdmissionContext): Admission {
  if (!isObj(raw)) return { ok: false, reason: 'not_object' }
  const p = raw
  if (typeof p.id !== 'string' || !SKU.test(p.id)) return { ok: false, reason: 'bad_id' }
  if (c.expectId !== undefined && p.id !== c.expectId) return { ok: false, reason: 'id_mismatch' }
  if (c.denylist.has(p.id)) return { ok: false, reason: 'denylisted' }
  if (p.country !== undefined && p.country_code !== undefined && p.country !== p.country_code) return { ok: false, reason: 'bad_country' }
  const country = p.country_code ?? p.country
  if (typeof country !== 'string' || !/^[A-Z]{2}$/.test(country)) return { ok: false, reason: 'bad_country' }
  if (country !== c.country) return { ok: false, reason: 'country_mismatch' }
  if (typeof p.currency !== 'string' || !/^[A-Z]{3}$/.test(p.currency)) return { ok: false, reason: 'bad_currency' }
  if (c.expectCurrency !== undefined && p.currency !== c.expectCurrency) return { ok: false, reason: 'currency_mismatch' }
  const name = displayName(p.name)
  if (!name) return { ok: false, reason: 'bad_name' }
  if (EXCLUDED_NAME.test(name) || EXCLUDED_NAME.test(p.id.replace(/[-_]/g, ' '))) return { ok: false, reason: 'excluded_name' }
  if (p.type !== undefined && p.type !== 'gift_card' && p.type !== 'giftcard') return { ok: false, reason: 'not_gift_card' }
  if (p.product_type !== undefined && p.product_type !== 'gift_card' && p.product_type !== 'giftcard') return { ok: false, reason: 'not_gift_card' }
  if (p.recipient_type !== 'none') return { ok: false, reason: 'recipient_required' }
  if (p.categories !== undefined) {
    if (!Array.isArray(p.categories) || p.categories.length > 64 || !p.categories.every(x => typeof x === 'string' || (isObj(x) && typeof x.slug === 'string')))
      return { ok: false, reason: 'bad_categories' }
    const slugs = p.categories.map(x => (typeof x === 'string' ? x : (x as { slug: string }).slug).toLowerCase())
    if (slugs.some(s => EXCLUDED_CATEGORIES.has(s))) return { ok: false, reason: 'excluded_category' }
    if (slugs.some(s => NON_GIFT_CATEGORIES.has(s))) return { ok: false, reason: 'not_gift_card' }
  }
  if (!c.viaGiftFilter) return { ok: false, reason: 'categories_unknown' }
  if (c.excludedIds.has(p.id)) return { ok: false, reason: 'excluded_category' }
  if (p.in_stock !== true) return { ok: false, reason: 'not_in_stock' }
  if (!fixedPackageInStock(p.packages)) {
    if (c.allowRange && parseSupplierRange(p.range)) return { ok: true, item: { id: p.id, name, country, currency: p.currency, in_stock: true, range_only: true } }
    return { ok: false, reason: 'no_fixed_package' }
  }
  return { ok: true, item: { id: p.id, name, country, currency: p.currency, in_stock: true } }
}

/** At most the first chunk (capped at 300 characters, printable ASCII) of an error body; the rest is cancelled unread. */
async function boundedErrorText(response: Response): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  try {
    const { value } = await reader.read()
    return new TextDecoder().decode((value ?? new Uint8Array()).subarray(0, 300)).replace(/[^\x20-\x7e]/g, ' ')
  } catch { return '' } finally { await reader.cancel().catch(() => {}) }
}
/** One documented list page. Fixed error string on anything unexpected. */
export async function readProductListPage(apiKey: string, country: string, categories: readonly string[], start: number, fetcher: typeof fetch = fetch, diag?: RefreshDiag): Promise<unknown[]> {
  try {
    if (!apiKey || /[\r\n]/.test(apiKey) || !COUNTRIES.has(country) || !Number.isSafeInteger(start) || start < 0) throw Error('x')
    const qs = new URLSearchParams({ country, category: categories.join(','), start: String(start), limit: String(PAGE_LIMIT) })
    const response = await fetcher(ORIGIN + '/v2/products?' + qs.toString(), {
      method: 'GET', headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json' }, redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    if (diag) (diag.http ??= []).push(response.status)
    if (!response.ok) {
      // Supplier error text (bounded, printable ASCII only) for diagnostics; never returned to a buyer.
      if (diag && (diag.errors ??= []).length < 3) diag.errors.push(await boundedErrorText(response))
      else await response.body?.cancel().catch(() => {})
      throw Error('x')
    }
    const text = await response.text()
    if (text.length > MAX_PAGE_BYTES) { if (diag) diag.stage = 'page_too_large:' + text.length; throw Error('x') }
    const json = JSON.parse(text)
    if (!isObj(json) || !Array.isArray(json.data) || json.data.length > PAGE_LIMIT) { if (diag) diag.stage = 'bad_shape:' + (isObj(json) ? Object.keys(json).slice(0, 6).join('|') + ':' + (Array.isArray(json.data) ? json.data.length : typeof json.data) : typeof json); throw Error('x') }
    if (diag && json.data.length) {
      // Field names of the first product and the category slugs seen on the page (vocabulary only, no buyer data).
      const first = json.data[0]
      if (!diag.fields && isObj(first)) diag.fields = Object.keys(first).slice(0, 30).join('|')
      const seen = new Set(diag.cats ?? [])
      for (const x of json.data) {
        if (!isObj(x) || !Array.isArray(x.categories)) continue
        for (const c of x.categories) { const v = typeof c === 'string' ? c : isObj(c) && typeof c.slug === 'string' ? c.slug : ''; if (v && v.length <= 40 && seen.size < 80) seen.add(v) }
      }
      if (seen.size) diag.cats = [...seen]
    }
    return json.data
  } catch {
    throw Error('provider catalog unavailable')
  }
}

export type Budget = () => Promise<boolean>
/** Read-only diagnostics of one refresh (counts and HTTP statuses only; never the key or product data). */
export type RefreshDiag = { stage?: string; http?: number[]; errors?: string[]; fields?: string; cats?: string[]; excluded?: number; pages?: number; raw?: number; admitted?: number; reasons?: Record<string, number>; sample?: string[] }
/**
 * Exclusion ids for one country (all pages). null = unknown (failed, budget
 * exhausted or longer than MAX_EXCLUDE_PAGES): callers must refuse.
 */
export async function readExcludedIds(apiKey: string, country: string, budget: Budget, fetcher: typeof fetch = fetch, diag?: RefreshDiag): Promise<Set<string> | null> {
  const ids = new Set<string>()
  for (let page = 0; page < MAX_EXCLUDE_PAGES; page++) {
    if (!await budget()) { if (diag) diag.stage ??= 'exclude_budget'; return null }
    let data: unknown[]
    try { data = await readProductListPage(apiKey, country, EXCLUSION_FILTER_CATEGORIES, page * PAGE_LIMIT, fetcher, diag) } catch { if (diag) diag.stage ??= 'exclude_fetch_failed'; return null }
    for (const x of data) { if (isObj(x) && typeof x.id === 'string') ids.add(x.id) }
    if (data.length < PAGE_LIMIT) { if (diag) diag.excluded = ids.size; return ids }
  }
  if (diag) diag.stage ??= 'exclude_too_long'
  return null
}
/**
 * Fresh sellable list for one country. null = refresh failed (caller keeps
 * serving the stale cache). An empty array is a valid (negative) result.
 */
export async function readCountryCatalog(apiKey: string, country: string, denylist: ReadonlySet<string>, budget: Budget, fetcher: typeof fetch = fetch, diag?: RefreshDiag, allowRange = false): Promise<OpenItem[] | null> {
  const excluded = await readExcludedIds(apiKey, country, budget, fetcher, diag)
  if (!excluded) return null
  const out = new Map<string, OpenItem>()
  for (let page = 0; page < MAX_INCLUDE_PAGES; page++) {
    // A refresh that fails part way is not a refresh: return null so the
    // caller keeps the previous complete list instead of a truncated one.
    if (!await budget()) { if (diag) diag.stage ??= 'include_budget'; return null }
    let data: unknown[]
    try { data = await readProductListPage(apiKey, country, GIFT_CARD_FILTER_CATEGORIES, page * PAGE_LIMIT, fetcher, diag) } catch { if (diag) diag.stage ??= 'include_fetch_failed'; return null }
    if (diag) { diag.pages = page + 1; diag.raw = (diag.raw ?? 0) + data.length }
    for (const raw of data) {
      const a = admitOpenProduct(raw, { country, viaGiftFilter: true, excludedIds: excluded, denylist, allowRange })
      if (a.ok && !out.has(a.item.id)) out.set(a.item.id, a.item)
      if (diag && !a.ok) {
        (diag.reasons ??= {})[a.reason] = (diag.reasons[a.reason] ?? 0) + 1
        // Field names only (no values) of the first refused products, to learn the live response shape.
        if ((diag.sample ??= []).length < 2 && isObj(raw)) diag.sample.push(a.reason + ':' + Object.keys(raw).slice(0, 24).join('|'))
      }
    }
    if (data.length < PAGE_LIMIT) break
  }
  if (diag) diag.admitted = out.size
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
}

export type CountryCache = { observed: number; tried: number; chunks: number; count: number }
const metaKey = (country: string) => 'ocat:' + country
const chunkKey = (country: string, i: number) => 'ocat:' + country + ':' + i
/** Write a country list in bounded chunks, one transaction. */
export async function writeCountryCache(store: DurableObjectStorage, country: string, items: OpenItem[], t: number): Promise<void> {
  const capped = items.slice(0, MAX_INCLUDE_PAGES * PAGE_LIMIT)
  const chunks: OpenItem[][] = []
  for (let i = 0; i < capped.length; i += CHUNK_ITEMS) chunks.push(capped.slice(i, i + CHUNK_ITEMS))
  await store.transaction(async tx => {
    const prev = await tx.get<CountryCache>(metaKey(country))
    const puts: Record<string, unknown> = { [metaKey(country)]: { observed: t, tried: t, chunks: chunks.length, count: capped.length } satisfies CountryCache }
    chunks.forEach((c, i) => { puts[chunkKey(country, i)] = c })
    await tx.put(puts)
    for (let i = chunks.length; i < (prev?.chunks ?? 0); i++) await tx.delete(chunkKey(country, i))
  })
}
export async function markCountryTried(store: DurableObjectStorage, country: string, t: number): Promise<void> {
  const prev = await store.get<CountryCache>(metaKey(country))
  await store.put(metaKey(country), { observed: prev?.observed ?? 0, tried: t, chunks: prev?.chunks ?? 0, count: prev?.count ?? 0 } satisfies CountryCache)
}
export async function readCountryCache(store: DurableObjectStorage, country: string): Promise<{ meta: CountryCache; items: OpenItem[] } | null> {
  const meta = await store.get<CountryCache>(metaKey(country))
  if (!meta) return null
  const items: OpenItem[] = []
  for (let i = 0; i < meta.chunks; i++) items.push(...(await store.get<OpenItem[]>(chunkKey(country, i)) ?? []))
  return { meta, items }
}

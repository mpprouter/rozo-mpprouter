export type Category = 'gift_card' | 'esim' | 'airtime'
export type Provider = 'bitrefill' | 'cryptorefills'
export type Query = {
  country: string; category: Category; brand: string; coin: string; network?: string
  face?: string; days?: number; gb?: number[]
}
export type Offer = {
  provider: Provider; category: Category; country: string; brand: string
  product_id: string; package_id: string; face: string | null; face_currency: string | null
  gb: number | null; days: number | null; stock: 'available' | 'sold_out'
  purchase_status: 'reference_only' | 'eligible_for_quote'; price: string | null
  coin: string; network: string | null; service_fee: string | null; network_fee: string | null
  total: string | null; checked_at: string; price_as_of: string | null; expires_at: string | null; source: string
  supplier_points: string | null; limitations: string[]
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('invalid provider data')
  return value as Record<string, unknown>
}
export function decimal(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const raw = String(value)
  if (!/^(?:0|[1-9][0-9]{0,11})(?:\.[0-9]{1,12})?$/.test(raw)) return null
  return raw.includes('.') ? raw.replace(/0+$/, '').replace(/\.$/, '') : raw
}
export function units(value: string): bigint {
  if (decimal(value) === null) throw Error('invalid decimal')
  const [whole, fraction = ''] = value.split('.')
  return BigInt(whole + fraction.padEnd(12, '0'))
}
export function fromUnits(value: bigint, places = 12): string {
  const digits = value.toString().padStart(places + 1, '0')
  if (!places) return digits
  return digits.slice(0, -places) + ('.' + digits.slice(-places)).replace(/0+$/, '').replace(/^\.$/, '')
}

export class ProviderStatus extends Error {
  constructor(public readonly status: 'restricted' | 'not_found' | 'unavailable') { super(status) }
}
/** Caller constructs the URL using a fixed origin and route. Every supplier call is a GET. */
export async function readCatalog(url: URL, fetcher: typeof fetch, apiKey?: string): Promise<unknown> {
  const response = await fetcher(url.toString(), { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: apiKey ? { Accept: 'application/json', Authorization: 'Bearer ' + apiKey } : { Accept: 'application/json' } })
  if (!response.ok) {
    await response.body?.cancel()
    throw new ProviderStatus(response.status === 403 ? 'restricted' : response.status === 404 ? 'not_found' : 'unavailable')
  }
  const reader = response.body?.getReader()
  if (!reader) throw Error('empty catalog')
  const decoder = new TextDecoder()
  let size = 0, text = ''
  for (;;) {
    const {done, value} = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > 2 * 1024 * 1024) { await reader.cancel(); throw Error('oversize catalog') }
    text += decoder.decode(value, {stream:true})
  }
  return JSON.parse(text + decoder.decode())
}

export function publicOffer(q: Query, provider: Provider, source: URL, productId: string, packageId: string): Offer {
  return { provider, category:q.category, country:q.country, brand:q.brand, source:source.href,
    product_id:productId, package_id:packageId, face:null, face_currency:null, gb:null, days:null,
    stock:'available', purchase_status:'reference_only', price:null, coin:q.coin, network:null,
    service_fee:null, network_fee:null, total:null, supplier_points:null, checked_at:new Date().toISOString(), price_as_of:null, expires_at:null,
    limitations:['catalog_estimate','fees_unknown', ...(q.category==='esim' ? ['carrier_hotspot_activation_terms_unverified'] : [])] }
}
export function matchesSpec(row: Offer, q: Query): boolean {
  return (!q.face || row.face === q.face) && (!q.days || row.days === q.days) && (!q.gb || q.gb.includes(row.gb ?? -1))
}

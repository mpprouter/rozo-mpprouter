import { decimal, matchesSpec, publicOffer, readCatalog, record, units, type Offer, type Query } from './advisor-data'
const ORIGIN = 'https://api.cryptorefills.com'
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type Selection = {country:string; brand:string; product_id:string; face:string; coin:string; payment_method:string}
type CatalogRow = {offer:Offer; method:string; delivery:string; dynamic:boolean}

async function catalog(q: Query, fetcher: typeof fetch, method?: string, targetId?: string): Promise<CatalogRow[]> {
  const url = new URL('/v5/products/country/' + encodeURIComponent(q.country), ORIGIN)
  url.search = new URLSearchParams({family_name:q.brand, coin:q.coin, lang:'en', ...(method && {payment_method:method})}).toString()
  const groups = await readCatalog(url, fetcher)
  if (!Array.isArray(groups)) throw Error('invalid product groups')
  const rows: CatalogRow[] = []
  for (const rawGroup of groups) {
    const group = record(rawGroup)
    if (group.country_code !== q.country || group.family !== q.brand || group.kind !== (q.category==='gift_card'?'giftcard':'mobile_recharge')) continue
    if (typeof group.is_out_of_stock !== 'boolean' || !Array.isArray(group.products)) throw Error('invalid inventory')
    if (!group.products.length && group.is_out_of_stock) {
      const empty = publicOffer(q,'cryptorefills',url,'','')
      empty.stock = 'sold_out'
      rows.push({offer:empty,method:'',delivery:'',dynamic:false})
    }
    let quoted = false
    for (const rawProduct of group.products) {
      const p = record(rawProduct), id = p.product_id
      if (typeof id !== 'string' || !ID.test(id) || (targetId && id !== targetId)) continue
      let pricing = p, source = url
      const row = publicOffer(q,'cryptorefills',url,id,id)
      if (group.is_out_of_stock || p.is_out_of_stock === true) row.stock = 'sold_out'
      const denomination = typeof p.denomination === 'string' ? p.denomination : ''
      if (q.category === 'esim') {
        const spec = /^(\d+) GB (\d+) days?$/i.exec(denomination)
        if (!spec || (Array.isArray(p.valid_regions) && !p.valid_regions.includes(q.country))) continue
        row.gb = Number(spec[1]); row.days = Number(spec[2])
      } else if (p.is_dynamic === true) {
        const range = record(p.range), face = q.face ?? decimal(range.min)
        const min = decimal(range.min), max = decimal(range.max), step = decimal(range.step_size)
        if (!min || !max || !step || !face || units(step) <= 0n || units(face)<units(min) || units(face)>units(max) ||
          (units(face)-units(min))%units(step)!==0n || typeof range.currency !== 'string' || !/^[A-Z]{3}$/.test(range.currency)) continue
        row.face = face; row.face_currency = range.currency
        if (row.stock === 'available') {
          if (quoted) continue
          quoted = true
          source = new URL('/v4/products/price',ORIGIN)
          source.search = new URLSearchParams({brand_name:q.brand,country_code:q.country,face_value:face,coin:q.coin,...(method&&{payment_method:method})}).toString()
          pricing = record(await readCatalog(source,fetcher))
          if (pricing.product_id !== id || pricing.is_dynamic !== true) throw Error('quote identity changed')
        }
      } else {
        const face = /^(\d+(?:\.\d+)?) ([A-Z]{3})$/.exec(denomination)
        if (!face || p.is_dynamic !== false) continue
        row.face = decimal(face[1]); row.face_currency = face[2]
      }
      if (!matchesSpec(row,q) || pricing.coin !== q.coin || typeof pricing.payment_method !== 'string') continue
      const pm = pricing.payment_method
      if (pm !== q.coin && !pm.startsWith(q.coin+'-')) continue
      row.source = source.href
      row.checked_at = new Date().toISOString()
      row.network = pm === q.coin ? (pm==='BTC'?'BITCOIN':null) : pm.slice(q.coin.length+1)
      row.supplier_points = decimal(pricing.points)
      row.price = decimal(pricing.coin_amount)
      if (row.price === '0') row.price=null
      if (pricing.delivery_type !== 'by_email' && q.category === 'gift_card') row.limitations.push('unsupported_delivery')
      if (q.network && row.network !== q.network) row.limitations.push('requested_network_unavailable')
      rows.push({offer:row,method:pm,dynamic:p.is_dynamic===true,delivery:typeof pricing.delivery_type==='string'?pricing.delivery_type:''})
    }
  }
  return rows
}

export async function cryptorefillsOffers(q: Query, fetcher: typeof fetch): Promise<Offer[]> {
  return (await catalog(q,fetcher,q.network ? q.coin+'-'+q.network : undefined)).map(r=>r.offer)
}

/** Re-read the exact regional SKU and returned settlement method at the private purchase boundary. */
export async function readCryptorefillsSelection(input: Selection, fetcher: typeof fetch = fetch) {
  if (!/^[A-Z]{2}$/.test(input.country) || input.brand !== 'Netflix' || !ID.test(input.product_id) ||
      !/^[A-Z0-9]{2,12}$/.test(input.coin) || !/^[A-Z0-9-]{2,32}$/.test(input.payment_method)) throw Error('invalid selection')
  const face = decimal(input.face)
  if (!face || face==='0') throw Error('invalid face')
  const q:Query={country:input.country,brand:input.brand,category:'gift_card',coin:input.coin,face}
  const rows=await catalog(q,fetcher,input.payment_method,input.product_id)
  const matches=rows.filter(({offer:r,method,delivery})=>r.stock==='available' && r.price && r.face_currency && method===input.payment_method && delivery==='by_email')
  if(matches.length!==1) throw Error('selection unavailable')
  const {offer:r,method,delivery,dynamic}=matches[0]
  return {product_id:r.product_id,dynamic,face,face_currency:r.face_currency!,price:r.price!,coin:r.coin,payment_method:method,
    delivery_type:delivery,checked_at:r.checked_at,source:r.source}
}

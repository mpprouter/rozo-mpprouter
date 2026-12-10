import { REGIONS } from './catalog'
import { decimal, fromUnits, matchesSpec, publicOffer, readCatalog, record, type Query, type Offer } from './advisor-data'

export async function bitrefillOffers(q: Query, key: string | undefined, fetcher: typeof fetch): Promise<Offer[]> {
  if (!key) throw Error('missing catalog credential')
  let id: string | undefined
  if (q.category === 'gift_card') id = REGIONS.find(([country]) => country===q.country)?.[2]
  if (q.category === 'esim') id = ({JP:'bitrefill-esim-japan', TH:'bitrefill-esim-thailand'} as Record<string,string>)[q.country]
  if (q.category === 'airtime' && q.country==='CN') id='china-mobile-china'
  if (!id) return []
  const url = new URL('https://api.bitrefill.com/v2/products/' + (q.category==='esim'?'esims/':'') + id)
  const p = record(record(await readCatalog(url,fetcher,key)).data)
  if (p.id!==id || p.country_code!==q.country || typeof p.in_stock !== 'boolean' ||
      typeof p.currency!=='string' || !/^[A-Z]{3}$/.test(p.currency)) throw Error('invalid product identity')
  if (q.category==='gift_card' && !/\bnetflix\b/i.test(String(p.base_name ?? p.name))) throw Error('wrong brand')
  if (q.category==='airtime' && (!/china mobile/i.test(String(p.base_name ?? p.name)) || p.recipient_type!=='phone_number')) throw Error('wrong operator')
  const rows: Offer[] = []
  if (!Array.isArray(p.packages)) throw Error('invalid packages')
  for (const raw of p.packages) {
    const pkg = record(raw), packageId = pkg.package_id ?? pkg.id
    if (typeof packageId!=='string' || packageId.length>256) continue
    const row = publicOffer(q,'bitrefill',url,id,packageId)
    row.stock = p.in_stock && pkg.in_stock!==false ? 'available':'sold_out'
    if (q.category==='esim') {
      const spec = /^(\d+)GB, (\d+) Days?$/i.exec(String(pkg.value))
      if (!spec) continue
      row.gb = Number(spec[1]); row.days = Number(spec[2])
    } else {
      row.face = decimal(pkg.value); row.face_currency=p.currency
      if (!row.face || row.face==='0') continue
    }
    if (!matchesSpec(row,q)) continue
    const rawPrice = String(pkg.price)
    if (typeof pkg.price_currency!=='string' || !/^[A-Z]{3,6}$/.test(pkg.price_currency) ||
        !Number.isSafeInteger(pkg.price_decimals) || Number(pkg.price_decimals)<0 || Number(pkg.price_decimals)>12 ||
        !/^\d{1,15}$/.test(rawPrice) || BigInt(rawPrice)<=0n) continue
    row.coin=pkg.price_currency
    row.price=fromUnits(BigInt(rawPrice),Number(pkg.price_decimals))
    row.network=null // Catalog price currency does not select a settlement rail.
    row.limitations.push('settlement_network_unconfirmed')
    if (row.coin!==q.coin) row.limitations.push('requested_asset_unavailable')
    rows.push(row)
  }
  if (!rows.length && !p.in_stock) {
    const empty=publicOffer(q,'bitrefill',url,id,'')
    empty.stock='sold_out'
    rows.push(empty)
  }
  return rows
}

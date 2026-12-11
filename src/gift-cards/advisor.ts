import { netflixUsPlans } from './netflix-plans'
import { timingSafeEqualStr } from '../utils/timing-safe'
import { catalogProducts, cryptorefillsAdmitted, funderPrecheck, purchaseProductIds } from './purchase-config'
import type { GiftEnv } from './auth'
import { bitrefillOffers } from './advisor-bitrefill'
import { cryptorefillsOffers } from './advisor-cryptorefills'
import { decimal, fromUnits, ProviderStatus, readCatalog, record, units, type Offer, type Query } from './advisor-data'

type AdvisorEnv = GiftEnv & {GIFT_ADVISOR_KEY?:string}
const PARAMS = new Set(['category','country','brand','coin','network','face','gb','days'])
function parseQuery(p: URLSearchParams): Query | null {
  for (const [k] of p) if (!PARAMS.has(k) || p.getAll(k).length!==1) return null
  const category=p.get('category'), country=p.get('country')??'', requested=p.get('brand')?.toLowerCase()
  if (!/^[A-Z]{2}$/.test(country) || (category!=='airtime' && category!=='gift_card' && category!=='esim')) return null
  const brand={gift_card:'Netflix',airtime:'China Mobile',esim:'eSIM'}[category]
  if ((requested && requested!==brand.toLowerCase()) || (!requested && category==='airtime')) return null
  const coin=(p.get('coin')??'USDC').toUpperCase(), network=p.get('network')?.toUpperCase()
  if (!/^[A-Z0-9]{2,12}$/.test(coin) || (network!==undefined && !/^[A-Z0-9]{2,20}$/.test(network))) return null
  const face=p.has('face')?decimal(p.get('face')):undefined, days=p.has('days')?Number(p.get('days')):undefined
  const gb=p.has('gb')?p.get('gb')!.split(',').map(Number):undefined
  if (face===null || face==='0' || (category==='esim' && face) || (category!=='esim' && (days!==undefined || gb)) ||
      (days!==undefined && (!Number.isSafeInteger(days) || days<=0 || days>365)) ||
      (gb && (gb.length>8 || gb.some(n=>!Number.isSafeInteger(n)||n<=0||n>1024)))) return null
  return {country,category,brand,coin,network,face,days,gb}
}

type ProviderResult = {status:string;offers:Offer[]}
async function collect(work:Promise<Offer[]>):Promise<ProviderResult> {
  try {
    const offers=await work
    return {status:offers.some(x=>x.stock==='available')?'ok':offers.length?'sold_out':'not_found',offers}
  } catch(e) { return {status:e instanceof ProviderStatus?e.status:'unavailable',offers:[]} }
}

/** Compare verified buyer totals only within one spec, currency and network. */
export function compareTotals(offers:Offer[]) {
  const groups = new Map<string,Offer[]>()
  for (const row of offers) {
    if (row.stock!=='available' || row.purchase_status!=='eligible_for_quote' || !row.network ||
        row.service_fee===null || row.network_fee===null || row.total===null || (row.limitations.includes('requested_network_unavailable') || row.limitations.includes('carrier_hotspot_activation_terms_unverified'))) continue
    const spec=row.category==='esim'?row.gb+'GB/'+row.days+'d':row.face+' '+row.face_currency
    const key=JSON.stringify([row.category,row.country,row.brand,spec,row.coin,row.network])
    groups.set(key,[...(groups.get(key)??[]),row])
  }
  return [...groups.entries()].flatMap(([key,rows])=>{
    if (new Set(rows.map(r=>r.provider)).size<2) return []
    rows.sort((a,b)=>units(a.total!)<units(b.total!)?-1:units(a.total!)>units(b.total!)?1:0)
    const lowest = rows.filter((row,index) => rows.findIndex(r=>r.provider===row.provider)===index)
    const [, , ,spec,coin,network]=JSON.parse(key)
    return [{spec,coin,network,ranked:lowest.map(r=>({provider:r.provider,total:r.total})),difference:fromUnits(units(lowest[lowest.length-1].total!)-units(lowest[0].total!))}]
  })
}

async function indicativeFx(offers:Offer[],q:Query,fetcher:typeof fetch) {
  if (q.coin!=='USDC' || !offers.some(r=>r.coin==='BTC' && r.price!==null)) return null
  const url=new URL('https://api.coinbase.com/v2/exchange-rates?currency=BTC')
  try {
    const data=record(record(await readCatalog(url,fetcher)).data)
    const raw=record(data.rates).USDC
    if (data.currency!=='BTC' || typeof raw!=='string' || !/^\d{1,9}(?:\.\d{1,32})?$/.test(raw)) return null
    const rate=decimal(raw.replace(/(\.\d{12})\d+$/,'$1'))
    if (!rate || rate==='0') return null
    return {from:'BTC',to:'USDC',rate,checked_at:new Date().toISOString(),source:url.href}
  } catch { return null }
}

export async function giftAdvisor(req:Request, env:AdvisorEnv, fetcher:typeof fetch=fetch):Promise<Response> {
  const reply=(value:unknown,status=200)=>Response.json(value,{status,headers:{'Cache-Control':'private, no-store'}})
  if (!env.GIFT_ADVISOR_KEY || env.GIFT_ADVISOR_KEY.length<32) return reply({error:'not_found'},404)
  if (req.method!=='GET') return reply({error:'method_not_allowed'},405)
  if (new URL(req.url).protocol!=='https:') return reply({error:'https_required'},400)
  if (!timingSafeEqualStr(req.headers.get('x-gift-advisor-key'),env.GIFT_ADVISOR_KEY)) return reply({error:'unauthenticated'},401)
  const q=parseQuery(new URL(req.url).searchParams)
  if (!q) return reply({error:'invalid_query'},400)
  const [bf,cr,netflix_plans]=await Promise.all([
    collect(bitrefillOffers(q,env.GIFT_READONLY_BITREFILL_KEY??env.BITREFILL_API_KEY,fetcher)),
    collect(cryptorefillsOffers(q,fetcher)),
    q.category==='gift_card' && q.country==='US' && q.brand==='Netflix' ? netflixUsPlans(fetcher) : null,
  ])
  const offers=[...bf.offers,...cr.offers]
  for (const r of bf.offers) {
    if (r.stock==='available' && r.face && q.category==='gift_card' && q.coin==='USDC' && (!q.network || q.network==='BASE') &&
        catalogProducts(env).some(p=>p.product_id===r.product_id && p.billing_country===q.country) &&
        purchaseProductIds(env).has(r.product_id) && funderPrecheck(env,1n).ok)
      r.purchase_status='eligible_for_quote'
  }
  for (const r of cr.offers) {
    if (q.category==='gift_card' && q.country==='US' && r.price && r.stock==='available' &&
        q.coin==='USDC' && (!q.network || q.network==='BASE') && r.coin==='USDC' && r.network==='BASE' &&
        !r.limitations.includes('unsupported_delivery') && cryptorefillsAdmitted(env,r.product_id)) {
      r.purchase_status='eligible_for_quote'
      r.service_fee='0'
    }
  }
  const fx=await indicativeFx(offers,q,fetcher)
  return reply({checked_at:new Date().toISOString(),netflix_plans,providers:{bitrefill:{status:bf.status},cryptorefills:{status:cr.status}},
    offers:offers.map(r=>({...r,indicative_price_usdc:r.price && r.coin==='BTC' && fx
      ? fromUnits(units(r.price)*units(fx.rate)/10n**12n) : r.coin==='USDC'?r.price:null})),fx,comparison:compareTotals(offers)})
}

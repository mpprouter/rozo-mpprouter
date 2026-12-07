/**
 * Read-only Bitrefill product adapter.
 *
 * Adapted from PR #382 (53aded81fc174859f5eac9ecbec35f068865e506)
 * src/managed-bitrefill/procure.ts: fixed provider origin, regional product
 * identity, in_stock, recipient_type, packages/range denomination parsing.
 * The purchasing and delivery functions are deliberately NOT imported.
 *
 * There is no locked-price contract in the draft GET fixtures. This adapter
 * cannot produce a payable quote, invoice, payment instruction or gift.
 */
import { REGIONS } from './catalog'
import { parseUsdcAtomic, formatUsdcAtomic } from '../routes/checkout-web-pricing'

const ORIGIN='https://api.bitrefill.com'
const SKU=/^[a-z0-9][a-z0-9_-]{0,127}$/
const FACE_CURRENCY=/^[A-Z]{3}$/
const FACE_VALUE=/^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/
const MAX_RESPONSE=256*1024
export type ApprovedBrand='NETFLIX'|'STEAM'
export interface ApprovedProduct {
  brand:ApprovedBrand
  billing_country:string
  face_currency:string
  product_id:string
}
/**
 * Per-brand admission: the (billing_country, face_currency) pairs a brand may
 * be configured for and the word its upstream product name must contain.
 * Netflix keeps the legacy REGIONS table. Products are admitted only by
 * config (GIFT_BITREFILL_PRODUCTS_JSON); this table only bounds what config
 * may say.
 */
export const BRAND_RULES:Record<ApprovedBrand,{name:RegExp,regions:readonly (readonly [string,string])[]}>={
  NETFLIX:{name:/\bnetflix\b/i,regions:REGIONS.filter(([,,p])=>!!p).map(([c,cur])=>[c,cur] as const)},
  STEAM:{name:/\bsteam\b/i,regions:[['US','USD']]},
}
export interface FaceRange {min:string,max:string,step:string}
export interface ProductInventory {
  billing_country:string
  face_currency:string
  face_amounts:string[]
  face_range?:FaceRange
  lowest_face_amount?:string
  status:'available'|'sold_out'
  // No provider GET in the known contract locks actual settlement price.
  price_locked:false
}
/**
 * Every configured product, any approved brand. One entry per
 * (brand, billing_country); a product_id may appear once per brand. Any
 * malformed row invalidates the whole list (fail closed).
 */
export function approvedCatalogProducts(raw?:string):ApprovedProduct[]|null{
  try{
    if(!raw||raw.length>8192)return null
    const rows=JSON.parse(raw)
    if(!Array.isArray(rows)||!rows.length||rows.length>32)return null
    const seen=new Set<string>()
    const result:ApprovedProduct[]=[]
    for(const r of rows){
      const rule=r&&typeof r==='object'&&!Array.isArray(r)&&Object.prototype.hasOwnProperty.call(BRAND_RULES,r.brand)?BRAND_RULES[r.brand as ApprovedBrand]:undefined
      if(!rule||Object.keys(r).length!==4||typeof r.billing_country!=='string'||!/^[A-Z]{2}$/.test(r.billing_country)||
        typeof r.face_currency!=='string'||!FACE_CURRENCY.test(r.face_currency)||
        typeof r.product_id!=='string'||!SKU.test(r.product_id)||seen.has(r.brand+':'+r.billing_country)||
        !rule.regions.some(([country,currency])=>country===r.billing_country&&currency===r.face_currency))return null
      seen.add(r.brand+':'+r.billing_country)
      result.push({brand:r.brand,billing_country:r.billing_country,face_currency:r.face_currency,product_id:r.product_id})
    }
    return result.sort((a,b)=>a.brand.localeCompare(b.brand)||a.billing_country.localeCompare(b.billing_country))
  }catch{return null}
}
/**
 * Legacy Netflix pilot view (/v1/gift-cards/*): only NETFLIX entries, keyed
 * by billing_country exactly as before. null when the list is invalid or has
 * no Netflix entry (the legacy rule refused an empty list).
 */
export function approvedProducts(raw?:string):ApprovedProduct[]|null{
  const all=approvedCatalogProducts(raw)
  const netflix=all?.filter(p=>p.brand==='NETFLIX')
  return netflix?.length?netflix:null
}
const fields=(v:unknown):Record<string,unknown>=>{
  if(!v||typeof v!=='object'||Array.isArray(v))throw Error('provider catalog unavailable')
  return v as Record<string,unknown>
}
const atomic=(v:unknown):bigint=>{
  if(typeof v!=='number'&&typeof v!=='string')throw Error('provider catalog unavailable')
  const raw=String(v)
  if(!FACE_VALUE.test(raw))throw Error('provider catalog unavailable')
  const a=parseUsdcAtomic(raw)
  if(a<=0n)throw Error('provider catalog unavailable')
  return a
}
export function parseProductInventory(response:unknown,approved:ApprovedProduct):ProductInventory{
  const product=fields(fields(response).data)
  // Official docs call the field country; draft #382 fixtures used country_code.
  // Do not infer countries from an EU currency or a slug.
  const country=product.country_code??product.country
  if(product.country!==undefined&&product.country_code!==undefined&&product.country!==product.country_code)throw Error('provider catalog unavailable')
  if(product.id!==approved.product_id||country!==approved.billing_country||product.currency!==approved.face_currency||
    typeof product.in_stock!=='boolean'||product.recipient_type!=='none'||
    (product.type!==undefined&&product.type!=='gift_card')||
    (product.name!==undefined&&(typeof product.name!=='string'||!BRAND_RULES[approved.brand].name.test(product.name))))throw Error('provider catalog unavailable')
  const base:ProductInventory={billing_country:approved.billing_country,face_currency:approved.face_currency,face_amounts:[],status:'sold_out',price_locked:false}
  if(!product.in_stock)return base
  const values=new Set<bigint>()
  let sawDenomination=false
  if(product.packages!==undefined){
    if(!Array.isArray(product.packages)||product.packages.length>256)throw Error('provider catalog unavailable')
    for(const raw of product.packages){
      sawDenomination=true
      const p=fields(raw)
      if(p.in_stock!==undefined&&typeof p.in_stock!=='boolean')throw Error('provider catalog unavailable')
      if(p.in_stock===false)continue
      const packageId=p.package_id??p.id
      if((typeof packageId!=='string'&&typeof packageId!=='number')||String(packageId).length===0||String(packageId).length>256)throw Error('provider catalog unavailable')
      values.add(atomic(p.value))
    }
  }
  let face_range:FaceRange|undefined
  if(product.range!==undefined&&product.range!==null){
    sawDenomination=true
    const range=fields(product.range),min=atomic(range.min),max=atomic(range.max),step=atomic(range.step)
    if(min>max||(max-min)%step!==0n)throw Error('provider catalog unavailable')
    face_range={min:formatUsdcAtomic(min),max:formatUsdcAtomic(max),step:formatUsdcAtomic(step)}
    values.add(min)
  }
  if(!sawDenomination)throw Error('provider catalog unavailable')
  const amounts=[...values].sort((a,b)=>a<b?-1:a>b?1:0).map(formatUsdcAtomic)
  return {...base,face_amounts:amounts,...face_range&&{face_range},...amounts.length&&{lowest_face_amount:amounts[0]},status:amounts.length?'available':'sold_out'}
}
export interface ProductPackage {package_id:string,face_amount:string}
export interface ProductDetail {
  status:'available'|'sold_out'
  packages:ProductPackage[]
}
/**
 * Live product detail for the purchase API: the same identity checks as
 * parseProductInventory (id, country, currency, gift_card, recipient none,
 * brand name), plus the exact package_id of every in-stock fixed package.
 * Ranges are not offered (no package_id to freeze).
 */
export function parseProductPackages(response:unknown,approved:ApprovedProduct):ProductDetail{
  const inventory=parseProductInventory(response,approved)
  if(inventory.status!=='available')return {status:'sold_out',packages:[]}
  const product=fields(fields(response).data)
  const out=new Map<string,ProductPackage>()
  for(const raw of Array.isArray(product.packages)?product.packages:[]){
    const p=fields(raw)
    if(p.in_stock===false)continue
    const packageId=p.package_id??p.id
    if(typeof packageId!=='string'||!packageId||packageId.length>256||/[\u0000-\u001f]/.test(packageId))continue
    const face=formatUsdcAtomic(atomic(p.value))
    if(!out.has(packageId))out.set(packageId,{package_id:packageId,face_amount:face})
  }
  const packages=[...out.values()].sort((a,b)=>{const x=parseUsdcAtomic(a.face_amount),y=parseUsdcAtomic(b.face_amount);return x<y?-1:x>y?1:0})
  return {status:packages.length?'available':'sold_out',packages}
}
/**
 * Upstream search result filter. Keeps only rows whose id is an approved
 * product AND whose upstream country and currency equal that entry AND whose
 * name carries the brand word. Everything else (other regions, other brands,
 * malformed rows) is dropped. in_stock is kept only when boolean.
 */
export function filterSearchResults(response:unknown,approved:ApprovedProduct[]):{product:ApprovedProduct,in_stock?:boolean}[]{
  let rows:unknown
  try{rows=fields(response).data}catch{return []}
  if(!Array.isArray(rows))return []
  const out:{product:ApprovedProduct,in_stock?:boolean}[]=[]
  for(const raw of rows.slice(0,256)){
    if(!raw||typeof raw!=='object'||Array.isArray(raw))continue
    const r=raw as Record<string,unknown>
    const country=r.country_code??r.country
    if(r.country!==undefined&&r.country_code!==undefined&&r.country!==r.country_code)continue
    const match=approved.find(a=>a.product_id===r.id&&a.billing_country===country&&a.face_currency===r.currency&&
      typeof r.name==='string'&&BRAND_RULES[a.brand].name.test(r.name))
    if(!match||out.some(x=>x.product===match))continue
    out.push({product:match,...typeof r.in_stock==='boolean'&&{in_stock:r.in_stock}})
  }
  return out
}
/** Read-only GET of one product's JSON (bounded, no redirect, fixed errors). */
export async function readBitrefillProductJson(apiKey:string,productId:string,fetcher:typeof fetch=fetch):Promise<unknown>{
  return readJson(apiKey,'/v2/products/'+productId,productId,fetcher)
}
/** Read-only upstream search, GET /v2/products/search?q=&country=. */
export async function searchBitrefillProducts(apiKey:string,query:string,country:string|null,fetcher:typeof fetch=fetch):Promise<unknown>{
  if(!/^[\p{L}\p{N} ._-]{1,64}$/u.test(query)||(country!==null&&!/^[A-Z]{2}$/.test(country)))throw Error('provider catalog unavailable')
  return readJson(apiKey,'/v2/products/search?q='+encodeURIComponent(query)+(country?'&country='+country:''),'search',fetcher)
}
async function readJson(apiKey:string,path:string,sku:string,fetcher:typeof fetch):Promise<unknown>{
  try{
    if(!apiKey||/[\r\n]/.test(apiKey)||(sku!=='search'&&!SKU.test(sku)))throw Error('provider catalog unavailable')
    const response=await fetcher(ORIGIN+path,{
      method:'GET',headers:{Authorization:'Bearer '+apiKey,Accept:'application/json'},redirect:'error',
      signal:AbortSignal.timeout(15_000),
    })
    if(!response.ok){
      await response.body?.cancel().catch(()=>{})
      throw Error('provider catalog unavailable')
    }
    const text=await response.text()
    if(text.length>MAX_RESPONSE)throw Error('provider catalog unavailable')
    return JSON.parse(text)
  }catch{throw Error('provider catalog unavailable')}
}
export async function readBitrefillInventory(apiKey:string,approved:ApprovedProduct,fetcher:typeof fetch=fetch):Promise<ProductInventory>{
  try{
    if(!apiKey||/[\r\n]/.test(apiKey)||!SKU.test(approved.product_id))throw Error('provider catalog unavailable')
    // GET is the only possible HTTP method; no generic path or write capability.
    const response=await fetcher(ORIGIN+'/v2/products/'+approved.product_id,{
      method:'GET',headers:{Authorization:'Bearer '+apiKey,Accept:'application/json'},redirect:'error',
      signal:AbortSignal.timeout(15_000),
    })
    if(!response.ok){
      await response.body?.cancel().catch(()=>{})
      throw Error('provider catalog unavailable')
    }
    const reader=response.body?.getReader()
    if(!reader)throw Error('provider catalog unavailable')
    const chunks:Uint8Array[]=[]
    let size=0
    for(;;){
      const v=await reader.read()
      if(v.done)break
      size+=v.value.length
      if(size>MAX_RESPONSE){await reader.cancel();throw Error('provider catalog unavailable')}
      chunks.push(v.value)
    }
    return parseProductInventory(JSON.parse(await new Blob(chunks).text()),approved)
  }catch{
    // Never propagate transport or provider messages, including timeout and
    // stream read errors (which may include credential-bearing details).
    throw Error('provider catalog unavailable')
  }
}

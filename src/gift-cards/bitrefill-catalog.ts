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
import { EXCLUDED_NAME, displayName } from './open-catalog'
import { parseSupplierRange, type FaceRange as CustomRange } from './custom-amount'

const ORIGIN='https://api.bitrefill.com'
const SKU=/^[a-z0-9][a-z0-9_-]{0,127}$/
const FACE_CURRENCY=/^[A-Z]{3}$/
const FACE_VALUE=/^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/
const MAX_RESPONSE=256*1024
export type ApprovedBrand='NETFLIX'|'STEAM'|'GRABFOOD'|'OPENAI'
/** OPEN: a dynamic open catalog product (open-catalog.ts), never pinned. */
export type CatalogBrand=ApprovedBrand|'OPEN'
export interface ApprovedProduct {
  brand:CatalogBrand
  /** OPEN only: the supplier product name shown to the buyer. */
  display?:string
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
  NETFLIX:{name:/\bnetflix\b/i,regions:[...REGIONS.filter(([,,p])=>!!p).map(([c,cur])=>[c,cur] as const),['EU','EUR']]},
  STEAM:{name:/\bsteam\b/i,regions:[['AE','AED'],['BR','BRL'],['CL','CLP'],['CO','COP'],['HK','HKD'],['ID','IDR'],['IN','INR'],['KW','KWD'],['MX','MXN'],['MY','MYR'],['PE','PEN'],['PH','PHP'],['PL','PLN'],['SG','SGD'],['TH','THB'],['TW','TWD'],['US','USD'],['UY','UYU'],['VN','VND'],['ZA','ZAR']]},
  // Bitrefill's live name is "OpenAI ChatGPT USA" (2026-12-15); an optional
  // trailing " USA" / " US" is accepted, still anchored to start with OpenAI.
  OPENAI:{name:/^OpenAI(?: ChatGPT)?(?: Gift Card)?(?: USA| US)?$/i,regions:[['US','USD']]},
  GRABFOOD:{name:/^GrabFood(?: Thailand)?$/i,regions:[['TH','THB']]},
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
    if(!Array.isArray(rows)||!rows.length||rows.length>64)return null
    const seen=new Set<string>()
    const result:ApprovedProduct[]=[]
    for(const row of rows){
      // Packed rows keep the Worker text binding below its 5 KiB limit.
      const r=Array.isArray(row)&&row.length===4
        ? {brand:row[0],billing_country:row[1],face_currency:row[2],product_id:row[3]} : row
      const rule=r&&typeof r==='object'&&!Array.isArray(r)&&Object.prototype.hasOwnProperty.call(BRAND_RULES,r.brand)?BRAND_RULES[r.brand as ApprovedBrand]:undefined
      if(!rule||(r.brand==='OPENAI'&&r.product_id!=='openai-usa')||(r.brand==='GRABFOOD'&&r.product_id!=='grabfood-thailand')||Object.keys(r).length!==4||typeof r.billing_country!=='string'||!/^[A-Z]{2}$/.test(r.billing_country)||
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
/**
 * Pinned brands: the brand regex (name optional, as before). OPEN: the name
 * is required, must be displayable and must not match the exclusion pattern
 * (identity is the id, country and currency the buyer was shown).
 */
function nameAdmitted(name:unknown,approved:ApprovedProduct):boolean{
  if(approved.brand==='OPEN')return displayName(name)!==null&&!EXCLUDED_NAME.test(name as string)
  return name===undefined||(typeof name==='string'&&BRAND_RULES[approved.brand].name.test(name))
}
/**
 * Diagnostics for a refused detail: a fixed reason code only (which check
 * failed, or the HTTP status code). Never the body, key or headers.
 */
export interface DetailDiag {reason?:string}
const refuse=(diag:DetailDiag|undefined,reason:string):never=>{
  if(diag&&diag.reason===undefined)diag.reason=reason
  throw Error('provider catalog unavailable')
}
export function parseProductInventory(response:unknown,approved:ApprovedProduct,diag?:DetailDiag):ProductInventory{
  if(!response||typeof response!=='object'||Array.isArray(response))refuse(diag,'body_not_object')
  const data=(response as Record<string,unknown>).data
  if(!data||typeof data!=='object'||Array.isArray(data))refuse(diag,'no_data_object')
  const product=data as Record<string,unknown>
  // Official docs call the field country; draft #382 fixtures used country_code.
  // Do not infer countries from an EU currency or a slug.
  const country=product.country_code??product.country
  if(product.country!==undefined&&product.country_code!==undefined&&product.country!==product.country_code)refuse(diag,'country_conflict')
  if(product.id!==approved.product_id)refuse(diag,'id')
  if(country!==approved.billing_country)refuse(diag,'country')
  if(product.currency!==approved.face_currency)refuse(diag,'currency')
  if(typeof product.in_stock!=='boolean')refuse(diag,'in_stock_type')
  if(product.recipient_type!=='none')refuse(diag,'recipient_type')
  if(product.type!==undefined&&product.type!=='gift_card')refuse(diag,'type')
  if(!nameAdmitted(product.name,approved))refuse(diag,'name')
  const base:ProductInventory={billing_country:approved.billing_country,face_currency:approved.face_currency,face_amounts:[],status:'sold_out',price_locked:false}
  if(!product.in_stock)return base
  const values=new Set<bigint>()
  let sawDenomination=false
  if(product.packages!==undefined){
    if(!Array.isArray(product.packages)||product.packages.length>256)refuse(diag,'packages_shape')
    for(const raw of product.packages as unknown[]){
      sawDenomination=true
      if(!raw||typeof raw!=='object'||Array.isArray(raw))refuse(diag,'package_not_object')
      const p=raw as Record<string,unknown>
      if(p.in_stock!==undefined&&typeof p.in_stock!=='boolean')refuse(diag,'package_in_stock_type')
      if(p.in_stock===false)continue
      const packageId=p.package_id??p.id
      if((typeof packageId!=='string'&&typeof packageId!=='number')||String(packageId).length===0||String(packageId).length>256)refuse(diag,'package_id')
      try{values.add(atomic(p.value))}catch{refuse(diag,'package_value')}
    }
  }
  let face_range:FaceRange|undefined
  if(product.range!==undefined&&product.range!==null){
    sawDenomination=true
    if(typeof product.range!=='object'||Array.isArray(product.range))refuse(diag,'range_shape')
    const range=product.range as Record<string,unknown>
    let min=0n,max=0n,step=0n
    try{min=atomic(range.min);max=atomic(range.max);step=atomic(range.step)}catch{refuse(diag,'range_value')}
    if(min>max||(max-min)%step!==0n)refuse(diag,'range_grid')
    face_range={min:formatUsdcAtomic(min),max:formatUsdcAtomic(max),step:formatUsdcAtomic(step)}
    values.add(min)
  }
  if(!sawDenomination)refuse(diag,'no_denomination')
  const amounts=[...values].sort((a,b)=>a<b?-1:a>b?1:0).map(formatUsdcAtomic)
  return {...base,face_amounts:amounts,...face_range&&{face_range},...amounts.length&&{lowest_face_amount:amounts[0]},status:amounts.length?'available':'sold_out'}
}
export interface ProductPackage {package_id:string,face_amount:string}
export interface ProductDetail {
  status:'available'|'sold_out'
  packages:ProductPackage[]
  /** withRange only: the supplier's validated range (unclipped), when in stock. */
  range?:CustomRange
}
/**
 * Live product detail for the purchase API: the same identity checks as
 * parseProductInventory (id, country, currency, gift_card, recipient none,
 * brand name), plus the exact package_id of every in-stock fixed package.
 * withRange (custom amounts, custom-amount.ts): also the supplier's range,
 * and a range-only product counts as available. Never for GrabFood (pinned
 * to its single package). Without withRange the result is as before.
 */
export function parseProductPackages(response:unknown,approved:ApprovedProduct,withRange=false,diag?:DetailDiag):ProductDetail{
  const inventory=parseProductInventory(response,approved,diag)
  if(inventory.status!=='available')return {status:'sold_out',packages:[]}
  const product=fields(fields(response).data)
  const out=new Map<string,ProductPackage>()
  for(const raw of Array.isArray(product.packages)?product.packages:[]){
    const p=fields(raw)
    if(p.in_stock===false)continue
    const packageId=p.package_id??p.id
    if(typeof packageId!=='string'||!packageId||packageId.length>256||/[\u0000-\u001f]/.test(packageId))continue
    const face=formatUsdcAtomic(atomic(p.value))
    if(approved.brand==='GRABFOOD'&&(face!=='50'||packageId!=='grabfood-thailand<&>50'))continue
    if(!out.has(packageId))out.set(packageId,{package_id:packageId,face_amount:face})
  }
  const packages=[...out.values()].sort((a,b)=>{const x=parseUsdcAtomic(a.face_amount),y=parseUsdcAtomic(b.face_amount);return x<y?-1:x>y?1:0})
  const range=withRange&&approved.brand!=='GRABFOOD'?parseSupplierRange(product.range):null
  if(range)return {status:'available',packages,range}
  return {status:packages.length?'available':'sold_out',packages}
}
/** Read-only GET of one product's JSON (bounded, no redirect, fixed errors). */
export async function readBitrefillProductJson(apiKey:string,productId:string,fetcher:typeof fetch=fetch,diag?:DetailDiag):Promise<unknown>{
  try{
    if(!apiKey||/[\r\n]/.test(apiKey))refuse(diag,'no_key')
    if(!SKU.test(productId))refuse(diag,'bad_id')
    let response:Response
    try{
      response=await fetcher(ORIGIN+'/v2/products/'+productId,{
        method:'GET',headers:{Authorization:'Bearer '+apiKey,Accept:'application/json'},redirect:'error',
        signal:AbortSignal.timeout(15_000),
      })
    }catch{return refuse(diag,'transport')}
    if(!response.ok){
      // The supplier's machine code only (e.g. country_restricted), never its text.
      let code:unknown
      try{code=JSON.parse((await response.text()).slice(0,4096)).error_code}catch{/* no code */}
      refuse(diag,(Number.isInteger(response.status)&&response.status>=100&&response.status<=599?'http_'+response.status:'http_other')+(typeof code==='string'&&/^[a-z_]{1,40}$/.test(code)?' '+code:''))
    }
    let text:string
    try{text=await response.text()}catch{return refuse(diag,'body_read')}
    if(text.length>MAX_RESPONSE)refuse(diag,'too_large')
    try{return JSON.parse(text)}catch{return refuse(diag,'json')}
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

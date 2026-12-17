import { admitNewGiftOrder, publicGiftOrders } from './public-orders'
import { authenticate, authenticateOperator, hash, type GiftEnv } from './auth'
import { REGIONS, WEEK, emptyRegion, type Region, type RegionTuple } from './catalog'
import { approvedProducts, readBitrefillInventory } from './bitrefill-catalog'
import { parseUsdcAtomic, formatUsdcAtomic, computeServiceFeeAtomic } from '../routes/checkout-web-pricing'
import { BITREFILL_FEE_BPS, bitrefillReceiverRefusal } from '../routes/bitrefill-binding'
import { BitrefillInvoiceDataError, type BitrefillProductSelection } from './bitrefill-procure'
import { PILOT_METHODS, STELLAR_USDC_ASSET, createPilotSupplier, pilotConfig, toScaled7, fromScaled7, type PilotDeposit, type PilotInvoice, type PilotPayment, type PilotSupplier } from './pilot'
import {
  PASSKEY_CHANNEL_WINDOW_MS, PASSKEY_PROVEN_ORDER_LIMIT, PASSKEY_SOURCE_LIMIT, PASSKEY_SOURCE_WINDOW_MS, PASSKEY_UNPROVEN_GLOBAL_LIMIT, PASSKEY_UNPROVEN_ORDER_LIMIT,
  claimKeyDigest, claimKeyId, issueClaimChallenge, openClaimChallenge, parseClaimAssertion, passkeyClaimConfig, passkeyNewOrdersEnabled, validClaimKey, verifyClaimSignature, type ClaimKey,
} from './passkey-claim'
import { expandEnv } from '../utils/expand-env'
import { PurchaseLedger } from './purchase-api'
import { US_EGRESS_INSTANCE, answerProbe } from './egress-probe'
import { MANAGED_INTERNAL_HEADER } from './managed-invoice'

/** True when the purchase API may run on this Worker (live pilot ledger only). */
export const purchaseLedgerAvailable=(env:GiftEnv)=>giftMode(env)==='pilot'&&!!env.GIFT_CARDS

const PREFIX = '/v1/gift-cards'
type GiftMode='simulation'|'readonly-catalog'|'pilot'
function giftMode(env:GiftEnv):GiftMode|null{
  const sim=env.GIFT_SIMULATION_ENABLED==='true',readOnly=env.GIFT_READONLY_CATALOG_ENABLED==='true',pilot=env.GIFT_PILOT_LIVE_ENABLED==='true'
  // Never mix fixture quotes with live inventory or the live pilot.
  if([sim,readOnly,pilot].filter(Boolean).length!==1||!env.GIFT_CARDS)return null
  if(sim)return env.GIFT_SIM_ADAPTER?'simulation':null
  if(pilot)return pilotConfig(env)?'pilot':null
  return env.GIFT_READONLY_BITREFILL_KEY&&env.GIFT_BUYER_PUBLIC_KEY&&/^[A-Za-z0-9_-]{43}$/.test(env.GIFT_BUYER_PUBLIC_KEY)&&env.GIFT_OWNER_SALT&&env.GIFT_OWNER_SALT.length>=32&&env.GIFT_PILOT_WALLETS?.split(',').some(x=>x.trim())&&approvedProducts(env.GIFT_BITREFILL_PRODUCTS_JSON)?'readonly-catalog':null
}
const ledgerName=(mode:GiftMode)=>mode==='simulation'?'simulation-ledger-v1':mode==='pilot'?'pilot-ledger-v1':'readonly-catalog-ledger-v1'
const liveCatalog=(m:GiftMode|null)=>m==='readonly-catalog'||m==='pilot'
/** Fixed package value, or a value inside a flexible provider range. */
const stockAllows=(stock:Region,value:string)=>{
  if(stock.status!=='available')return false
  const v=parseUsdcAtomic(value)
  if(stock.face_amounts.some(x=>parseUsdcAtomic(x)===v))return true
  const r=stock.face_range
  if(!r)return false
  const min=parseUsdcAtomic(r.min),max=parseUsdcAtomic(r.max),step=parseUsdcAtomic(r.step)
  return step>0n&&v>=min&&v<=max&&(v-min)%step===0n
}
const allowlisted=(env:GiftEnv,wallet:string)=>env.GIFT_PILOT_WALLETS?.split(',').map(x=>x.trim()).includes(wallet)===true
/** Fixed buyer-visible labels for operator resolutions (never operator free text). */
export const OPERATOR_REASONS=['REFUND_REVIEW_OPENED','CLOSED_NO_FUNDS_RECEIVED','CLOSED_RESOLVED_BY_SUPPORT','CLOSED_REFUNDED_OUTSIDE_LEDGER'] as const
const PILOT_QUOTE_TTL=15*60000
const PILOT_POLL_MIN_INTERVAL=10000
/** Buyer payment deadline ends this long before the Bitrefill invoice expires,
 * leaving room for the Rozo Intents payout to reach the invoice in time. */
const PILOT_SUPPLIER_PAYOUT_MARGIN_MS=600000
/** Minimum buyer payment window at payment-open time; shorter is refused
 * locally (PAYMENT_WINDOW_TOO_SHORT). Stricter than the direct handler's own
 * INVOICE_EXPIRING guard (bitrefill-invoice.ts BITREFILL_MIN_REMAINING_MS = 5
 * minutes of invoice time): margin + window = 15 minutes of invoice time. */
const PILOT_MIN_PAY_WINDOW_MS=5*60000
const PILOT_ALARM_BATCH=20
/** Orders that still need the buyer (pay, wait, claim, review). Finished for
 * purchase purposes: claimed, closed, cancelled, expired, refund_review. */
const PILOT_ACTIVE_STATES=new Set(['opening','invoice_created','awaiting_payment','payment_received','supplier_paid','ready','manual_review'])
/** After the single create POST, read-only lookups for this long before manual_review. */
const PILOT_OPEN_RECOVERY_WINDOW=15*60000

const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const id = () => crypto.randomUUID()
const walletChallenge=(domain='rozo-gift-wallet-v1:')=>{
  const prefix=new TextEncoder().encode(domain)
  const bytes=new Uint8Array(prefix.length+32)
  bytes.set(prefix);bytes.set(crypto.getRandomValues(new Uint8Array(32)),prefix.length)
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')
}
const uuid = /^[a-f0-9-]{36}$/
const digest = /^[a-f0-9]{64}$/
const faceAmount=(v:unknown):v is string=>typeof v==='string'&&/^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/.test(v)&&parseUsdcAtomic(v)>0n
const amount = (v: unknown): v is string => typeof v === 'string' && /^(?:0|[1-9]\d{0,8})(?:\.\d{1,6})?$/.test(v) && parseUsdcAtomic(v)>0n
const json = (b: unknown, status=200) => Response.json(b,{status,headers:{'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'",'X-Content-Type-Options':'nosniff'}})
const err = (error: string, status=409) => json({error},status)
const now = () => Date.now()
const SIM_RECONCILIATION_TIMEOUT=15*60000
const READONLY_LIVE_TTL=5*60000
const READONLY_RETRY_MIN=15*60000
const READONLY_RETRY_MAX=24*60*60000
const READONLY_INTERACTIVE_DAILY_LIMIT=128
type ReadonlyCache={version:string,checkedAt:number,region:Region}

type Method={chain_id:string,token_symbol:string}
type AuthorityRef={sid:string,wallet_hash:string,generation:string}
type Binding={wallet:string,generation:string,expires:number,authority?:AuthorityRef}
const validAuthority=(value:unknown):value is AuthorityRef=>!!value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===3&&['sid','wallet_hash','generation'].every(k=>typeof (value as Record<string,unknown>)[k]==='string'&&digest.test((value as Record<string,string>)[k]))
const activeBinding=(b:Binding|undefined,env:GiftEnv):b is Binding=>!!b&&b.expires>now()&&env.GIFT_PILOT_WALLETS?.split(',').map(x=>x.trim()).includes(b.wallet)===true
// Pilot quotes carry no supplier_price/fee/total (price_locked:false): the
// price is locked only by the Bitrefill invoice and the Intents order, and
// appears on the order view. wallet is recorded for the final allowlist check.
type Quote={authority?:AuthorityRef,wallet?:string,generation:string,quote_id:string,version:string,brand:'NETFLIX',billing_country:string,face_currency:string,face_amount:string,supplier_price?:string,fee?:string,total?:string,price_locked?:false,payment_currency:'USDC',expires_at:string,payment_methods:Method[], product:string,owner:string}
type Pair={quote:string,owner:string,claim_session:string,generation?:string,challenge_hash:string,claim_hash:string,csrf_hash:string,expires:number,approved:boolean,confirmed:boolean,confirmation_id?:string}
type Confirmation={owner:string,quote:string,version:string,pair:Pair,method:Method,expires:number,used:boolean}
type Invoice={invoice_id:string,line_id:string,chain_id:string,token_address:string,address:string,amount:string,expires_at:string,external:true}
type WalletInstructions={network:string,asset_id:string,beneficiary:string,memo:string,amount_atoms:string,network_fee:string,network_fee_asset:string}
type Payment={wallet_instructions?:WalletInstructions,payment_id:string,payment_url:string,expires_at:string,chain_id:string,token_symbol:string,total:string,deposit?:PilotDeposit}
type Pricing={supplier_price:string,fee:string,total:string}
// settlement:'funder' marks a purchase API order (purchase-api.ts). Legacy
// orders never carry it; the legacy handlers below refuse or skip such orders.
type Order={settlement?:'funder',pilot?:true,created?:number,pricing?:Pricing,selection?:BitrefillProductSelection,supplier_ref?:string,payout_tx?:string,payout_time?:{at:number,upper_bound:boolean},supplier_window_uncertain?:boolean,paymentAttempted?:boolean,paymentAttemptedAt?:number,polled?:number,paidReceipt?:{amount:string,currency:string},invoiceAttempted?:boolean,case_reason?:string,reconcile_stage?:'settling'|'delivery'|'payout'|'payment_open',claim_receipt_hash?:string,claim_acknowledged?:boolean,claim_mode?:'passkey',claim_keys?:ClaimKey[],passkey_ack_hash?:string,funding_verified?:boolean,settlementAttempted?:boolean,fundingSubmission?:'public'|'wallet',pay_token?:string,order_id:string,owner:string,q:Quote,method:Method,pair:Pair,state:string,invoice?:Invoice,payment?:Payment,delivery?:{iv:number[],cipher:number[]},claim_until?:number,changed:number}
type WalletSnapshot={network:string,brand:string,billing_country:string,face_currency:string,face_amount:string,network_fee:string,network_fee_asset:string,amount_atoms:string,asset_id:string,snapshot_id:string,simulation:boolean,chain_id:string,token_symbol:string,amount:string,fee:string,total:string,beneficiary:string,memo:string,expires_at:string,payment_id:string}
type WalletRequest={request_id:string,owner:string,wallet:string,generation:string,order_id:string,snapshot:WalletSnapshot,used:boolean}
type AdapterRegion={country:string,currency:string,product:string,in_stock:boolean,face_amounts:string[],lowest_price:string}
const quoteView=({owner,product,generation,authority,...q}:Quote)=>q
const methodMatches=(q:Quote,b:Record<string,unknown>)=>q.payment_methods.some(m=>m.chain_id===b.chain_id && m.token_symbol===b.token_symbol)
const quoteMatches=(q:Quote,b:Record<string,unknown>)=>q.version===b.version && q.billing_country===b.billing_country && q.face_currency===b.face_currency && q.face_amount===b.face_amount
// Pilot: the payment entry (link, deposit, deadline) is shown only while the
// order is awaiting payment and before its effective expiry.
const paymentView=(o:Order)=>!o.payment?{}:!o.pilot?{payment_url:o.payment.payment_url,expires_at:o.payment.expires_at}:
  o.state==='awaiting_payment'&&Date.parse(o.payment.expires_at)>now()&&o.payment.deposit?{payment_url:o.payment.payment_url,expires_at:o.payment.expires_at,deposit:o.payment.deposit}:{}
// Pilot: "paid to supplier" (Intents payout seen) is not "supplier delivered";
// only ready/claimed mean Bitrefill delivered the card.
const supplierView=(o:Order)=>o.pilot?{paid_to_supplier:!!o.payout_tx,supplier_delivered:o.state==='ready'||o.state==='claimed'}:{}
const orderView=(o:Order,origin?:string,claimSession?:string)=>({order_id:o.order_id,state:o.state,funding_verified:o.funding_verified===true,...supplierView(o),...o.case_reason&&{case_reason:o.case_reason},...claimSession===o.pair.claim_session&&{quote_id:o.q.quote_id,claim_ack_pending:o.state==='claimed'&&!!o.delivery&&!!o.claim_until&&o.claim_until>now()},wallet_available:o.state==='awaiting_payment'&&!o.fundingSubmission&&o.method.chain_id==='stellar'&&o.method.token_symbol==='USDC'&&(!o.pilot||!!o.payment?.wallet_instructions&&Date.parse(o.payment.expires_at)>now()), ...paymentView(o), ...(o.state==='ready'||(o.state==='claimed'&&!!o.delivery&&!!o.claim_until&&o.claim_until>now()))&&origin&&{claim_url:origin+(o.claim_mode==='passkey'?'/claim-pk/':'/claim/')+o.order_id}})
const money=(o:Order)=>{
  const p=o.pricing??(o.q.supplier_price&&o.q.fee&&o.q.total?{supplier_price:o.q.supplier_price,fee:o.q.fee,total:o.q.total}:undefined)
  return p?{supplier_price:p.supplier_price,fee:p.fee,total:p.total}:{}
}
function buyerOrderView(o:Order,origin?:string,session?:string){
  const {brand,billing_country,face_currency,face_amount,payment_currency}=o.q
  return {
    ...orderView(o,origin,session),
    brand,billing_country,face_currency,face_amount,...money(o),payment_currency,
    ...(o.funding_verified&&o.paidReceipt&&{paid_amount:o.paidReceipt.amount,paid_currency:o.paidReceipt.currency}),
  }
}
/** Status-only history row: no claim capability, payment entry or supplier ids. */
function listOrderView(o:Order){
  const {brand,billing_country,face_currency,face_amount,payment_currency}=o.q
  return {order_id:o.order_id,state:o.state,...o.case_reason&&{case_reason:o.case_reason},brand,billing_country,face_currency,face_amount,...money(o),payment_currency,
    ...(o.funding_verified&&o.paidReceipt&&{paid_amount:o.paidReceipt.amount,paid_currency:o.paidReceipt.currency}),
    // Payment deadline, only while the order is still payable.
    ...(o.state==='awaiting_payment'&&o.payment&&Date.parse(o.payment.expires_at)>now()&&{expires_at:o.payment.expires_at}),
    created_at:new Date(o.created??o.changed).toISOString(),updated_at:new Date(o.changed).toISOString()}
}

/** The only style on the pilot pay page: whitespace preserved, one-click
 * selection. Allowed by CSP through its SHA-256 (checked by a test). */
export const PAY_PAGE_STYLE='pre{white-space:pre;user-select:all;-webkit-user-select:all}'
export const PAY_PAGE_STYLE_HASH='sha256-drxFS0e7YyGJs087NyGrWi3+ecnRojH89u2YEjafkbM='
/** HTML entity escaping that preserves the exact text (never deletes characters). */
export const escapeHtml=(s:string)=>s.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!))
/**
 * Public pilot payment page, English and Chinese. Address and memo are each a
 * single <code> element with only entity-escaped text, so copy/paste yields
 * the exact bytes. The deadline is shown in UTC plus minutes remaining at
 * render time (no script; CSP default-src 'none'). No data beyond the JSON view.
 */
export function pilotPayHtml(p:{total:string,network:string,address:string,memo?:string,expires:string}|null){
  const head='<!doctype html><meta charset=utf-8><title>Rozo payment</title><style>'+PAY_PAGE_STYLE+'</style><h1>Rozo payment · Rozo 付款</h1>'
  if(!p)return head+'<p>This payment is no longer open. Do not send funds.</p><p>此付款已关闭，请勿转账。</p>'
  const at=new Date(Date.parse(p.expires)),mins=Math.max(0,Math.floor((at.getTime()-now())/60000))
  const utc=at.toISOString().slice(0,16).replace('T',' ')+' UTC'
  const e=escapeHtml
  return head+
    '<p>Send exactly <code>'+e(p.total)+'</code> USDC on '+e(p.network)+'.</p><p>请在 '+e(p.network)+' 上转入 <code>'+e(p.total)+'</code> USDC，金额必须完全一致。</p>'+
    '<p>To / 收款地址:</p><pre>'+e(p.address)+'</pre>'+
    (p.memo!==undefined?'<p>Memo (required) / 备注（必填）:</p><pre>'+e(p.memo)+'</pre>':'')+
    '<p>Pay before '+e(utc)+' (in about '+mins+' minutes). Do not pay after this time.</p>'+
    '<p>请在 '+e(utc)+' 之前付款（约 '+mins+' 分钟内），超时请勿付款。</p>'
}

export async function giftRoute(req:Request,env:GiftEnv):Promise<Response> {
  const mode=giftMode(env)
  if(!mode||!env.GIFT_CARDS)return err('NOT_FOUND',404)
  if (new URL(req.url).protocol!=='https:') return err('HTTPS_REQUIRED',400)
  let body=''
  if (req.method==='POST') {
    if (!req.headers.get('content-type')?.startsWith('application/json') && !new URL(req.url).pathname.startsWith(PREFIX+'/pay/')) return err('JSON_REQUIRED',415)
    body=await req.text()
    if (body.length>8192) return err('BODY_TOO_LARGE',413)
  }
  const route=new URL(req.url).pathname.slice(PREFIX.length)
  if(route==='/operator/resolve'||route==='/operator/passkey-claim-status'){
    // Operator-only: separate issuer and key; never a buyer, claim or wallet token.
    const op=await authenticateOperator(req,body,env,mode)
    if(!op)return err('NOT_FOUND',404)
    return env.GIFT_CARDS.get(env.GIFT_CARDS.idFromName(ledgerName(mode))).fetch(new Request('https://gift.internal'+route,{method:'POST',headers:{'content-type':'application/json','x-operator-id':op.id,'x-jti':op.jti,'x-exp':String(op.exp)},body}))
  }
  const publicPay=(mode==='simulation'&&['GET','POST'].includes(req.method)||mode==='pilot'&&req.method==='GET')&&/^\/pay\/[a-f0-9-]{36}$/.test(route)
  if(publicPay&&new URL(req.url).origin!==(mode==='pilot'?pilotConfig(env)?.paymentOrigin:env.GIFT_SIM_PAYMENT_ORIGIN))return err('NOT_FOUND',404)
  // Both cached and live catalogue are restricted to an eligible buyer.
  // Only the previously issued simulation payment capability is public.
  const buyer=await authenticate(req,body,env,mode)
  if (!publicPay&&!buyer) return err('NOT_FOUND',404)
  const h=new Headers({'content-type':'application/json'})
  if(buyer){h.set('x-owner',buyer.sub);h.set('x-wallet',buyer.wallet);h.set('x-claim',String(buyer.claim));h.set('x-wallet-actor',String(buyer.walletActor));h.set('x-jti',buyer.jti);h.set('x-exp',String(buyer.exp))
    if(buyer.claimPasskey)h.set('x-claim-passkey','true')
    if(buyer.claimCapability)h.set('x-claim-capability','passkey-v1')}
  h.set('accept',req.headers.get('accept')??'')
  h.set('x-origin',req.headers.get('origin')??'')
  h.set('idempotency-key',req.headers.get('idempotency-key')??'')
  return env.GIFT_CARDS.get(env.GIFT_CARDS.idFromName(ledgerName(mode))).fetch(new Request('https://gift.internal'+route+new URL(req.url).search,{method:req.method,headers:h,...req.method==='POST'&&{body}}))
}

export async function scheduleGiftCards(env:GiftEnv){
  const mode=giftMode(env)
  if(!mode||!env.GIFT_CARDS)return
  return env.GIFT_CARDS.get(env.GIFT_CARDS.idFromName(ledgerName(mode))).fetch(new Request('https://gift.internal/refresh',{method:'POST',headers:{'x-internal-schedule':'1'}}))
}

export class GiftCardLedger {
  private store:DurableObjectStorage
  private egressProbe=false
  private readonlyInflight=new Map<string,Promise<Region>>()
  private env:GiftEnv
  // The DO gets its own env from the runtime, not the Worker's expanded one:
  // expand ROUTER_CONFIG_JSON here too, or giftMode() would see no pilot flag.
  // egressProbe is decided by the object id, never by the request: that instance answers the probe and nothing else.
  constructor(ctx:DurableObjectState,env:GiftEnv){this.store=ctx.storage;this.env=expandEnv(env);this.egressProbe=!!ctx.id&&!!env.GIFT_CARDS&&env.GIFT_CARDS.idFromName(US_EGRESS_INSTANCE).toString()===ctx.id.toString()}
  /** A DO is permanently pinned to its initial mode. An old or uninitialized
   * alarm must never initialize itself from changed runtime configuration. */
  private async checkMode(mode:GiftMode,initialize=false){
    return this.store.transaction(async tx=>{
      const saved=await tx.get<GiftMode>('ledger-mode')
      if(saved)return saved===mode
      if(!initialize)return false
      await tx.put('ledger-mode',mode)
      return true
    })
  }
  // Dedicated service binding in simulation; there is no provider host, key or funder here.
  private async call<T>(path:string,b:unknown):Promise<T>{
    if(giftMode(this.env)!=='simulation'||!this.env.GIFT_SIM_ADAPTER) throw Error('adapter unavailable')
    const r=await this.env.GIFT_SIM_ADAPTER.fetch('https://gift-simulator.internal/'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b),redirect:'error'})
    if(!r.ok)throw Error('adapter unavailable')
    return await r.json() as T
  }
  private supplierInstance?:PilotSupplier
  /** Live supplier, pilot mode only. Tests may inject a fake through `supplierFactory`. */
  private supplier():PilotSupplier{
    if(giftMode(this.env)!=='pilot')throw Error('adapter unavailable')
    return this.supplierInstance??=(GiftCardLedger.supplierFactory??createPilotSupplier)(this.env)
  }
  static supplierFactory?:(env:GiftEnv)=>PilotSupplier
  /** Simulation: local bridge binding. Pilot: configured signed HTTPS authority. */
  private authority():Fetcher|undefined{
    const mode=giftMode(this.env)
    if(mode==='simulation')return this.env.GIFT_SIM_SESSION_AUTHORITY
    if(mode==='pilot')return pilotConfig(this.env)?.authority
    return undefined
  }
  private walletFor(ref:AuthorityRef){return giftMode(this.env)==='pilot'?ref.wallet_hash:'verified-sim:'+ref.wallet_hash}
  // Order capacity. Simulation keeps its single 'pilot' slot. Live pilot
  // holds up to GIFT_PILOT_MAX_ORDERS non-terminal-or-fulfilled orders; a slot
  // is released only before any invoice attempt or by a signed operator.
  private async slotFull(tx:DurableObjectStorage){
    if(giftMode(this.env)!=='pilot')return !!await tx.get('pilot')
    const cfg=pilotConfig(this.env)
    return !cfg||(await tx.get<string[]>('pilot-slots')??[]).length>=cfg.maxOrders
  }
  private async holdsSlot(tx:DurableObjectStorage,oid:string){
    if(giftMode(this.env)!=='pilot')return await tx.get('pilot')===oid
    return (await tx.get<string[]>('pilot-slots')??[]).includes(oid)
  }
  private async releaseSlot(tx:DurableObjectStorage,oid:string){
    if(await tx.get('pilot')===oid)await tx.delete('pilot')
    const slots=await tx.get<string[]>('pilot-slots')
    if(slots?.includes(oid))await tx.put('pilot-slots',slots.filter(x=>x!==oid))
  }
  private quoteWalletAllowed(q:Quote,active:Binding|undefined){
    const wallet=q.authority?this.walletFor(q.authority):active?.wallet
    return !!wallet&&(!q.wallet||q.wallet===wallet)&&allowlisted(this.env,wallet)
  }
  /** Latest order of this owner that still needs the buyer's attention
   * (not finished for purchase purposes), or undefined. */
  private async activeOwnerOrder(owner:string){
    const ids=await this.store.get<string[]>('owner-orders:'+owner)??[]
    for(let i=ids.length-1;i>=0&&i>=ids.length-20;i--){
      const o=await this.store.get<Order>('o:'+ids[i])
      if(o&&PILOT_ACTIVE_STATES.has(o.state))return o.order_id
    }
    return undefined
  }
  /** Buyer-safe purchase availability for the UI (pilot). */
  private async purchaseStatus(owner:string):Promise<{can_start_purchase:boolean,purchase_block_reason?:'paused'|'not_eligible'|'order_limit_reached'}>{
    if(this.env.GIFT_NEW_ORDERS_PAUSED==='true')return {can_start_purchase:false,purchase_block_reason:'paused'}
    if(!await this.authorizedBinding(owner))return {can_start_purchase:false,purchase_block_reason:'not_eligible'}
    if(await this.slotFull(this.store))return {can_start_purchase:false,purchase_block_reason:'order_limit_reached'}
    return {can_start_purchase:true}
  }
  private async pilotHomeStatus(owner:string){
    const latest=await this.latestOwnerOrder(owner),active=await this.activeOwnerOrder(owner)
    return {...latest&&{order_id:latest},...active&&{active_order_id:active},...await this.purchaseStatus(owner)}
  }
  private async latestOwnerOrder(owner:string){
    const ids=await this.store.get<string[]>('owner-orders:'+owner)
    if(ids?.length)return ids[ids.length-1]
    const oid=await this.store.get<string>('pilot'),order=oid?await this.store.get<Order>('o:'+oid):null
    return order?.owner===owner?oid:undefined
  }
  private async authorityActive(ref:AuthorityRef):Promise<boolean>{
    const authority=this.authority()
    if(!authority)return false
    try{
      const r=await authority.fetch('https://gift-session-authority.internal/check',{
        method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(ref),redirect:'error',signal:AbortSignal.timeout(5000),
      })
      if(!r.ok)return false
      const value=await r.json() as {active?:boolean}
      return value.active===true
    }catch{return false}
  }
  // Consent commitment is serialized with source-session logout/replacement.
  // A transport failure leaves no Router order and can be retried with the
  // same immutable consent. An affirmative answer is not a fresh status read.
  private async commitAuthority(ref:AuthorityRef,consent:string,fingerprint:string):Promise<'granted'|'denied'|'unknown'>{
    const authority=this.authority()
    if(!authority)return 'unknown'
    try{
      const r=await authority.fetch('https://gift-session-authority.internal/commit',{
        method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...ref,consent,fingerprint}),redirect:'error',signal:AbortSignal.timeout(5000),
      })
      if(!r.ok)return 'unknown'
      const result=await r.json() as {authorized?:boolean}
      return result.authorized===true?'granted':result.authorized===false?'denied':'unknown'
    }catch{return 'unknown'}
  }
  private async authorizedBinding(owner:string,publicPurchase=false):Promise<Binding|null>{
    const active=await this.store.get<Binding>('wallet:'+owner)
    if(!active || active.expires<=now())return null
    if(!allowlisted(this.env,active.wallet)){
      if(!publicPurchase||!publicGiftOrders(this.env)||!passkeyClaimConfig(this.env)||
        !active.authority||active.authority.wallet_hash!==active.wallet||
        await this.store.get<string>('owner-wallet:'+owner)!==active.wallet)return null
    }
    // A synthetic verified wallet can never downgrade to a legacy local
    // challenge. Revalidate the source session for every new mutation.
    if(giftMode(this.env)==='pilot'||active.wallet.startsWith('verified-sim:')){
      if(!active.authority||!validAuthority(active.authority)||!await this.authorityActive(active.authority))return null
    }
    return active
  }
  private async change(o:Order, from:string, next:string, patch:Partial<Order>={}){
    return this.store.transaction(async tx=>{
      const prior=await tx.get<Order>('o:'+o.order_id)
      if(!prior||prior.state!==from)return false
      await tx.put('o:'+o.order_id,{...prior,...patch,state:next,changed:now()})
      return true
    })
  }
  private async releaseBeforeInvoice(o:Order,reason:string){
    return this.store.transaction(async tx=>{
      const current=await tx.get<Order>('o:'+o.order_id)
      if(!current||current.state!=='opening'||current.invoiceAttempted||current.invoice||current.payment)return false
      await tx.put('o:'+o.order_id,{...current,state:'cancelled',case_reason:reason,changed:now()})
      await this.releaseSlot(tx as unknown as DurableObjectStorage,o.order_id)
      return true
    })
  }
  /** The attempted marker was written but this same execution provably made
   * no supplier call (checked before the call). Cancel and free the slot. */
  private async cancelAttemptedWithoutCall(o:Order,reason:string){
    return this.store.transaction(async tx=>{
      const current=await tx.get<Order>('o:'+o.order_id)
      if(!current||current.state!=='opening'||current.invoice||current.payment)return false
      await tx.put('o:'+o.order_id,{...current,state:'cancelled',case_reason:reason,changed:now()})
      await this.releaseSlot(tx as unknown as DurableObjectStorage,o.order_id)
      return true
    })
  }
  /** Pilot: an invoice exists but no payment entry was ever published. */
  private async cancelBeforePayment(o:Order,reason:string){
    return this.store.transaction(async tx=>{
      const current=await tx.get<Order>('o:'+o.order_id)
      if(!current||current.state!=='invoice_created'||current.payment)return false
      await tx.put('o:'+o.order_id,{...current,state:'cancelled',case_reason:reason,changed:now()})
      await this.releaseSlot(tx as unknown as DurableObjectStorage,o.order_id)
      return true
    })
  }
  private catalogRegions():RegionTuple[]{
    if(!liveCatalog(giftMode(this.env)))return [...REGIONS]
    const approved=approvedProducts(this.env.GIFT_BITREFILL_PRODUCTS_JSON)??[]
    const byCountry=new Map(approved.map(p=>[p.billing_country,p]))
    const result:RegionTuple[]=REGIONS.map(([country,currency])=>{
      const p=byCountry.get(country)
      byCountry.delete(country)
      return p?[p.billing_country,p.face_currency,p.product_id]:[country,currency,'']
    })
    return result
  }
  private catalogKey(){
    const mode=giftMode(this.env)
    return mode==='pilot'?this.env.BITREFILL_API_KEY:mode==='readonly-catalog'?this.env.GIFT_READONLY_BITREFILL_KEY:undefined
  }
  private catalogVersion(){
    return JSON.stringify(approvedProducts(this.env.GIFT_BITREFILL_PRODUCTS_JSON)??[])
  }
  private async readonlyLive(region:RegionTuple,scheduled:boolean):Promise<Region>{
    const fallback:Region={...emptyRegion(region),price_locked:false,source:'bitrefill-readonly'}
    if(!region[2])return fallback
    const approved=(approvedProducts(this.env.GIFT_BITREFILL_PRODUCTS_JSON)??[]).find(p=>p.billing_country===region[0]&&p.face_currency===region[1]&&p.product_id===region[2])
    if(!approved||!this.catalogKey())return fallback
    const version=this.catalogVersion(),cacheKey='catalog-live:'+region[0],flightKey=version+':'+region[0]
    const cached=await this.store.get<ReadonlyCache>(cacheKey)
    if(cached?.version===version&&cached.checkedAt+READONLY_LIVE_TTL>now()&&(!scheduled||cached.region.status!=='unknown'))return cached.region
    const existing=this.readonlyInflight.get(flightKey)
    if(existing)return existing
    const pending=(async()=>{
      const previousSnapshot=await this.store.get('snapshot-version')===version
        ?(await this.store.get<Region[]>('snapshot'))?.find(r=>r.billing_country===region[0]):undefined
      const old=cached?.version===version&&cached.region.updated_at?cached.region:previousSnapshot
      const stale=():Region=>({...fallback,...old,status:'unknown',price_locked:false,
        next_refresh_at:new Date(now()+READONLY_LIVE_TTL).toISOString()})
      // One actual upstream call per short cache window, shared across buyers.
      // Weekly scheduled refreshes use their own bounded rate via backoff
      // (and must not be starved by interactive activity).
      if(!scheduled){
        const admitted=await this.store.transaction(async tx=>{
          const key='catalog-rate:'+new Date(now()).toISOString().slice(0,10)
          const count=await tx.get<number>(key)??0
          if(count>=READONLY_INTERACTIVE_DAILY_LIMIT)return false
          await tx.put(key,count+1)
          return true
        })
        if(!admitted){
          const value=stale()
          await this.store.put(cacheKey,{version,checkedAt:now(),region:value})
          return value
        }
      }
      let value:Region
      try{
        const inventory=await readBitrefillInventory(this.catalogKey()!,approved)
        value={...fallback,...inventory,updated_at:new Date(now()).toISOString(),next_refresh_at:new Date(now()+WEEK).toISOString()}
      }catch{value=stale()}
      // Changed configuration is never allowed to republish old SKU/cache.
      if(liveCatalog(giftMode(this.env))&&this.catalogVersion()===version)
        await this.store.put(cacheKey,{version,checkedAt:now(),region:value})
      else return fallback
      return value
    })()
    this.readonlyInflight.set(flightKey,pending)
    try{return await pending}
    finally{if(this.readonlyInflight.get(flightKey)===pending)this.readonlyInflight.delete(flightKey)}
  }
  private async live(region:RegionTuple,scheduled=false):Promise<Region>{
    if(liveCatalog(giftMode(this.env)))return this.readonlyLive(region,scheduled)
    const fallback=emptyRegion(region)
    if(!region[2])return fallback
    try{
      const x=await this.call<AdapterRegion>('catalog',{country:region[0],currency:region[1],product:region[2]})
      if(x.country!==region[0]||x.currency!==region[1]||x.product!==region[2]||!Array.isArray(x.face_amounts)||!x.face_amounts.every(faceAmount)||!amount(x.lowest_price)||typeof x.in_stock!=='boolean')return fallback
      const lowest=x.face_amounts.reduce<string|undefined>((a,b)=>a===undefined||parseUsdcAtomic(b)<parseUsdcAtomic(a)?b:a,undefined)
      return {...fallback,face_amounts:x.face_amounts,lowest_face_amount:lowest,lowest_price:x.lowest_price,source:'simulation-fixture',status:x.in_stock&&x.face_amounts.length?'available':'sold_out',updated_at:new Date().toISOString(),next_refresh_at:new Date(now()+WEEK).toISOString()}
    }catch{return fallback}
  }
  private async catalog(country:string|null){
    const readonly=giftMode(this.env)==='readonly-catalog'
    const regions=this.catalogRegions()
    const quoteCapability=readonly?{quote_enabled:false,price_locked:false}:{}
    if(country){
      const region=regions.find(r=>r[0]===country)
      return json({regions:region?[this.pilotCapView(await this.live(region))]:[{billing_country:country,face_currency:null,face_amounts:[],status:'unsupported',updated_at:null,next_refresh_at:null,...readonly&&{price_locked:false}}],...quoteCapability})
    }
    const snapshot=await this.store.get<Region[]>('snapshot')
    const versionOk=!readonly||await this.store.get('snapshot-version')===this.catalogVersion()
    const current=versionOk&&snapshot?snapshot:regions.map(r=>({...emptyRegion(r),...readonly&&{price_locked:false,source:'bitrefill-readonly'}}))
    return json({regions:current.map(r=>this.pilotCapView((r.status!=='unsupported'&&r.next_refresh_at&&Date.parse(r.next_refresh_at)<=now()?{...r,status:'unknown'}:r) as Region)),...quoteCapability,...readonly&&{next_refresh_at:new Date(await this.store.get<number>('refresh')??now()).toISOString()}})
  }
  /** Pilot: offer only USD face values within the CURRENT GIFT_PILOT_MAX_FACE_USD
   * (the quote re-checks it). Non-USD values have no USD equivalent before the
   * invoice; they stay listed and are capped on the invoice amount. A USD
   * region left with nothing is shown sold_out with pilot_cap_limited. */
  private pilotCapView(r:Region):Region&{pilot_cap_limited?:true}{
    if(giftMode(this.env)!=='pilot'||r.face_currency!=='USD'||r.status==='unsupported')return r
    const cfg=pilotConfig(this.env)
    if(!cfg)return r
    const max=cfg.maxFaceAtomic
    const face_amounts=r.face_amounts.filter(x=>parseUsdcAtomic(x)<=max)
    let face_range=r.face_range
    if(face_range){
      const min=parseUsdcAtomic(face_range.min),step=parseUsdcAtomic(face_range.step),top=parseUsdcAtomic(face_range.max)
      const capped=step>0n&&max>=min?min+((max-min)/step)*step:-1n
      face_range=capped<min?undefined:{...face_range,max:formatUsdcAtomic(capped<top?capped:top)}
    }
    const {face_range:_drop,...rest}=r
    const limited=face_amounts.length!==r.face_amounts.length||face_range?.max!==r.face_range?.max
    const lowest=face_amounts.length?face_amounts.reduce((a,b)=>parseUsdcAtomic(b)<parseUsdcAtomic(a)?b:a):undefined
    const empty=!face_amounts.length&&!face_range
    return {...rest,face_amounts,...face_range&&{face_range},...lowest?{lowest_face_amount:lowest}:{lowest_face_amount:undefined},
      ...empty&&r.status==='available'&&{status:'sold_out'},...limited&&{pilot_cap_limited:true}}
  }
  private async getQuote(qid:string,owner:string){
    const q=await this.store.get<Quote>('q:'+qid)
    return q?.owner===owner?q:null
  }
  private async quote(owner:string,key:string,b:Record<string,unknown>){
    if(!await this.authorizedBinding(owner))return err('NOT_FOUND',404)
    if(this.env.GIFT_NEW_ORDERS_PAUSED==='true')return err('ENTRY_PAUSED',503)
    // Non-reserving early answer; the atomic check at create stays authoritative.
    if(giftMode(this.env)==='pilot'&&await this.slotFull(this.store))return err('PILOT_ORDER_LIMIT_REACHED')
    if(!uuid.test(key)||b.brand!=='NETFLIX'||!faceAmount(b.face_amount))return err('INVALID_QUOTE',400)
    const r=this.catalogRegions().find(r=>r[0]===b.billing_country&&r[1]===b.face_currency&&r[2])
    if(!r)return err('UNSUPPORTED_REGION',400)
    const fingerprint=await hash(JSON.stringify([b.brand,b.billing_country,b.face_currency,b.face_amount]))
    const ik='qi:'+owner+':'+key
    const reservation=await this.store.transaction(async tx=>{
      const active=await tx.get<Binding>('wallet:'+owner)
      if(!activeBinding(active,this.env))return null
      const old=await tx.get<{fingerprint:string,qid:string,generation:string}>(ik)
      if(old)return old.generation===active.generation?old:null
      const day=new Date().toISOString().slice(0,10)
      const rate='rate:'+day
      const n=await tx.get<number>(rate)??0
      if(n>=100)return null
      const v={fingerprint,qid:id(),generation:active.generation}
      await tx.put({[ik]:v,[rate]:n+1,['latest:'+owner]:v.qid})
      return {...v,new:true,authority:active.authority,wallet:active.wallet}
    })
    if(!reservation)return err('RATE_LIMIT',429)
    if(reservation.fingerprint!==fingerprint)return err('IDEMPOTENCY_CONFLICT')
    const existing=await this.getQuote(reservation.qid,owner)
    if(existing&&existing.quote_id===await this.store.get('latest:'+owner))return json(quoteView(existing))
    if(!('new'in reservation))return err('QUOTE_PENDING')
    try{
      const stock=await this.live(r)
      if(!stockAllows(stock,b.face_amount as string))return err('STOCK_UNAVAILABLE')
      let q:Quote
      if(giftMode(this.env)==='pilot'){
        // No price exists before the Bitrefill invoice; only the face amount
        // limit can be checked here (USD face only; other currencies are
        // checked against the invoice USDC amount).
        const cfg=pilotConfig(this.env)
        if(!cfg)return err('NOT_FOUND',404)
        if(r[1]==='USD'&&parseUsdcAtomic(b.face_amount as string)>cfg.maxFaceAtomic)return err('LIMIT_EXCEEDED')
        q={authority:'authority' in reservation?reservation.authority:undefined,wallet:'wallet' in reservation?reservation.wallet:undefined,generation:reservation.generation,quote_id:reservation.qid,version:id(),brand:'NETFLIX',billing_country:r[0],face_currency:r[1],face_amount:b.face_amount,price_locked:false,payment_currency:'USDC',expires_at:new Date(now()+PILOT_QUOTE_TTL).toISOString(),payment_methods:PILOT_METHODS,product:r[2],owner}
        if(!q.authority)return err('NOT_FOUND',404)
      }else{
      const v=await this.call<{supplier_price:string,expires_at:string,payment_methods:Method[]}>('quote',{product:r[2],billing_country:r[0],face_currency:r[1],face_amount:b.face_amount})
      if(!amount(v.supplier_price)||!(Date.parse(v.expires_at)>now())||!Array.isArray(v.payment_methods)||!v.payment_methods.length||!v.payment_methods.every(m=>typeof m.chain_id==='string'&&typeof m.token_symbol==='string'))return err('QUOTE_UNAVAILABLE')
      const n=parseUsdcAtomic(v.supplier_price),fee=computeServiceFeeAtomic(n,BITREFILL_FEE_BPS)
      if(n+fee>200_000_000n)return err('LIMIT_EXCEEDED')
      q={...('authority' in reservation&&reservation.authority?{authority:reservation.authority}:{}),generation:reservation.generation,quote_id:reservation.qid,version:id(),brand:'NETFLIX',billing_country:r[0],face_currency:r[1],face_amount:b.face_amount,supplier_price:formatUsdcAtomic(n),fee:formatUsdcAtomic(fee),total:formatUsdcAtomic(n+fee),payment_currency:'USDC',expires_at:v.expires_at,payment_methods:v.payment_methods,product:r[2],owner}
      }
      if(!await this.authorizedBinding(owner))return err('NOT_FOUND',404)
      const saved=await this.store.transaction(async tx=>{
        const active=await tx.get<Binding>('wallet:'+owner)
        if(!activeBinding(active,this.env)||active.generation!==q.generation||await tx.get('latest:'+owner)!==q.quote_id)return false
        await tx.put('q:'+q.quote_id,q);return true
      })
      if(!saved)return err('QUOTE_CANCELLED')
      return json(quoteView(q))
    }catch{return err('QUOTE_UNAVAILABLE')}
  }
  private async pair(q:Quote,b:Record<string,unknown>,action:string,origin:string,session:string){
    if(!await this.authorizedBinding(q.owner))return err('NOT_FOUND',404)
    if(this.env.GIFT_NEW_ORDERS_PAUSED==='true')return err('ENTRY_PAUSED',503)
    if(Date.parse(q.expires_at)<=now())return err('QUOTE_EXPIRED')
    if(typeof b.pairing_id!=='string')return err('INVALID_PAIR',403)
    // A quote already used for a Passkey-mode order never enters the legacy flow.
    if(await this.passkeyQuoteOrder(q.quote_id))return err('INVALID_PAIR',403)
    const pkey='pair:'+b.pairing_id
    const challenge=action==='approve'?b.challenge_hash:typeof b.challenge==='string'?await hash(b.challenge):null
    const csrf=typeof b.csrf==='string'?await hash(b.csrf):null
    return this.store.transaction(async tx=>{
      const p=await tx.get<Pair>(pkey)
      const active=await tx.get<Binding>('wallet:'+q.owner)
      if(await tx.get('latest:'+q.owner)!==q.quote_id||!activeBinding(active,this.env)||q.generation!==active.generation||!p||p.quote!==q.quote_id||p.expires<=now()||challenge!==p.challenge_hash)return err('INVALID_PAIR',403)
      if(action==='approve'){
        const existing=await tx.get<{owner:string}>('claim:'+p.claim_session)
        if(origin===this.env.GIFT_CLAIM_ORIGIN||p.approved||p.confirmed||session!==q.owner||(existing&&existing.owner!==q.owner))return err('INVALID_PAIR',403)
        await tx.put({[pkey]:{...p,approved:true,owner:q.owner,generation:active.generation},['claim:'+p.claim_session]:{owner:q.owner,pairing_id:b.pairing_id}})
        return json({approved:true})
      }
      if(!p.approved||p.generation!==active.generation||p.owner!==q.owner||p.claim_session!==session||!this.env.GIFT_CLAIM_ORIGIN||origin!==this.env.GIFT_CLAIM_ORIGIN||csrf!==p.csrf_hash||b.claim_hash!==p.claim_hash||!quoteMatches(q,b)||!methodMatches(q,b))return err('CONFIRMATION_REQUIRED',403)
      if(p.confirmed){
        const prior=p.confirmation_id?await tx.get<Confirmation>('c:'+p.confirmation_id):null
        return prior&&prior.method.chain_id===b.chain_id&&prior.method.token_symbol===b.token_symbol?json({confirmation:p.confirmation_id}):err('CONFIRMATION_REQUIRED',403)
      }
      const confirmation=id()
      await tx.put({[pkey]:{...p,confirmed:true,confirmation_id:confirmation},['c:'+confirmation]:{owner:q.owner,quote:q.quote_id,version:q.version,pair:p,method:{chain_id:b.chain_id,token_symbol:b.token_symbol},expires:p.expires,used:false}})
      return json({confirmation})
    })
  }
  private async create(owner:string,session:string,key:string,b:Record<string,unknown>){
    if(Object.keys(b).length!==8||!uuid.test(key)||typeof b.quote_id!=='string'||typeof b.confirmation!=='string')return err('INVALID_ORDER',400)
    const q=await this.getQuote(b.quote_id,owner)
    if(!q)return err('NOT_FOUND',404)
    if(!quoteMatches(q,b)||!methodMatches(q,b))return err('CONFIRMATION_REQUIRED',403)
    const fp=await hash(JSON.stringify([q.quote_id,b.version,b.confirmation,b.chain_id,b.token_symbol]))
    const idem='oi:'+owner+':'+key
    const cid='c:'+b.confirmation
    const confirmedIndex='confirmation-order:'+owner+':'+b.confirmation
    // Existing order reads never mint a capability or initiate new work.
    // Recover the specific confirmed purchase under its already bound claim
    // session, including when the login or quote has since expired.
    const priorIdx=await this.store.get<{fp:string,oid:string}>(confirmedIndex)
    if(q.authority&&priorIdx){
      const prior=await this.store.get<Order>('o:'+priorIdx.oid)
      if(priorIdx.fp!==fp||!prior||prior.owner!==owner||prior.pair.claim_session!==session)return err('CONFIRMATION_REQUIRED',403)
      const saved=await this.store.transaction(async tx=>{
        const old=await tx.get<{fp:string,oid:string}>(idem)
        if(old&&(old.fp!==fp||old.oid!==prior.order_id))return false
        await tx.put(idem,priorIdx);return true
      })
      return saved?json(orderView(prior,this.env.GIFT_CLAIM_ORIGIN,session)):err('IDEMPOTENCY_CONFLICT')
    }
    if(q.authority){
      if(!validAuthority(q.authority)||q.authority.generation!==q.generation)return err('NOT_FOUND',404)
      // All local, immutable consent fields must be checked before calling
      // the source authority. Do not create an order or reserve capacity yet.
      const local=await this.store.transaction(async tx=>{
        const c=await tx.get<Confirmation>(cid),old=await tx.get<{fp:string,oid:string}>(idem)
        const ok=this.env.GIFT_NEW_ORDERS_PAUSED!=='true'&&Date.parse(q.expires_at)>now()&&
          !old&&await tx.get('latest:'+owner)===q.quote_id&&!!c&&!c.used&&c.owner===owner&&c.quote===q.quote_id&&
          c.version===q.version&&c.pair.claim_session===session&&c.pair.generation===q.generation&&c.expires>now()&&
          c.method.chain_id===b.chain_id&&c.method.token_symbol===b.token_symbol
        if(!ok||!await this.slotFull(tx as unknown as DurableObjectStorage))return ok
        return giftMode(this.env)==='pilot'?'limit' as const:false
      })
      // Capacity exhausted: definitely nothing was created or consumed.
      if(local==='limit')return err('PILOT_ORDER_LIMIT_REACHED')
      if(!local){
        // Another identical request may have completed since our first read.
        const existing=await this.store.get<{fp:string,oid:string}>(confirmedIndex)
        const prior=existing?await this.store.get<Order>('o:'+existing.oid):null
        if(existing?.fp===fp&&prior?.owner===owner&&prior.pair.claim_session===session)
          return json(orderView(prior,this.env.GIFT_CLAIM_ORIGIN,session))
        return err('CONFIRMATION_OR_CAPACITY_CONFLICT')
      }
      // Read-only stock check before consuming the source consent.
      try{
        const r=this.catalogRegions().find(r=>r[0]===q.billing_country)!
        const stock=await this.live(r)
        if(!stockAllows(stock,q.face_amount))return err('STOCK_UNAVAILABLE')
      }catch{return err('QUOTE_UNAVAILABLE')}
      const consent=await hash(owner+'\0'+session+'\0'+b.confirmation)
      const grant=await this.commitAuthority(q.authority,consent,fp)
      if(grant==='denied')return err('NOT_FOUND',404)
      if(grant==='unknown')return err('AUTHORITY_OUTCOME_UNKNOWN',503)
    }else {const active=await this.authorizedBinding(owner);if(!active||active.authority)return err('NOT_FOUND',404)}
    const outcome=await this.store.transaction(async tx=>{
      const active=await tx.get<Binding>('wallet:'+owner)
      if(this.env.GIFT_NEW_ORDERS_PAUSED==='true'||(!q.authority&&(!activeBinding(active,this.env)||q.generation!==active.generation))||Date.parse(q.expires_at)<=now())return null
      // P1-1: every branch re-checks the central allowlist inside the final
      // create transaction (the source grant alone is not enough).
      if(!this.quoteWalletAllowed(q,active))return null
      // P1-B: current face cap, not the one that applied at quote time.
      if(giftMode(this.env)==='pilot'&&!this.pilotCapOk(q))return null
      const existing=await tx.get<{fp:string,oid:string}>(idem)
      if(existing){const prior=await tx.get<Order>('o:'+existing.oid);return existing.fp===fp&&prior?.pair.claim_session===session?{oid:existing.oid,created:false}:null}
      const priorConfirmation=await tx.get<{fp:string,oid:string}>(confirmedIndex)
      if(priorConfirmation){
        const prior=await tx.get<Order>('o:'+priorConfirmation.oid)
        if(priorConfirmation.fp!==fp||prior?.pair.claim_session!==session)return null
        await tx.put(idem,priorConfirmation)
        return {oid:priorConfirmation.oid,created:false}
      }
      // One quote never yields orders of both claim modes.
      const quoteOrder=await tx.get<string>('quote-order:'+q.quote_id)
      if(quoteOrder&&(await tx.get<Order>('o:'+quoteOrder))?.claim_mode==='passkey')return null
      const c=await tx.get<Confirmation>(cid)
      if(await tx.get('latest:'+owner)!==q.quote_id||(!q.authority&&(!activeBinding(active,this.env)||q.generation!==active.generation))||!c||c.pair.generation!==q.generation||c.pair.claim_session!==session||c.used||c.owner!==owner||c.quote!==q.quote_id||c.version!==q.version||c.expires<=now()||Date.parse(q.expires_at)<=now()||c.method.chain_id!==b.chain_id||c.method.token_symbol!==b.token_symbol)return null
      if(await this.slotFull(tx as unknown as DurableObjectStorage))return giftMode(this.env)==='pilot'?'limit' as const:null
      const pilot=giftMode(this.env)==='pilot'
      const o:Order={...pilot&&{pilot:true},order_id:id(),owner,q,method:c.method,pair:c.pair,state:'opening',created:now(),changed:now()}
      if(pilot&&!await admitNewGiftOrder(tx,this.env,owner,o.created ?? o.changed))return 'limit' as const
      const ownerOrders=[...(await tx.get<string[]>('owner-orders:'+owner)??[]),o.order_id]
      await tx.put({[idem]:{fp,oid:o.order_id},[confirmedIndex]:{fp,oid:o.order_id},[cid]:{...c,used:true},['o:'+o.order_id]:o,['claim-latest-order:'+session]:o.order_id,['owner-orders:'+owner]:ownerOrders,
        ...!quoteOrder&&{['quote-order:'+q.quote_id]:o.order_id},
        ...pilot?{'pilot-slots':[...(await tx.get<string[]>('pilot-slots')??[]),o.order_id],'pilot-orders':[...(await tx.get<string[]>('pilot-orders')??[]),o.order_id]}:{pilot:o.order_id}} as Record<string,unknown>)
      if((await tx.getAlarm())===null)await tx.setAlarm(now()+60000)
      return {oid:o.order_id,created:true}
    })
    if(outcome==='limit')return err('PILOT_ORDER_LIMIT_REACHED')
    if(!outcome)return err('CONFIRMATION_OR_CAPACITY_CONFLICT')
    const o=(await this.store.get<Order>('o:'+outcome.oid))!
    if(!outcome.created)return json(orderView(o,this.env.GIFT_CLAIM_ORIGIN,session))
    try{
      const r=this.catalogRegions().find(r=>r[0]===q.billing_country)!
      const stock=await this.live(r)
      if(!stockAllows(stock,q.face_amount)){
        await this.releaseBeforeInvoice(o,'PRE_INVOICE_STOCK_UNAVAILABLE')
        return json(orderView((await this.store.get<Order>('o:'+o.order_id))!,this.env.GIFT_CLAIM_ORIGIN,session))
      }
      // Freeze a durable side-effect claim only after the last stock read and
      // atomic wallet/quote check. No external invoice attempt precedes it.
      if(!q.authority&&!await this.authorizedBinding(owner)){
        await this.releaseBeforeInvoice(o,'PRE_INVOICE_AUTHORITY_REVOKED')
        return json(orderView((await this.store.get<Order>('o:'+o.order_id))!,this.env.GIFT_CLAIM_ORIGIN,session))
      }
      // Pilot: exact SKU/package selection is a read-only GET, before the marker.
      let selection:BitrefillProductSelection|undefined
      if(o.pilot){
        try{selection=await this.supplier().selectProduct(r[2],q.face_amount,q.face_currency)}
        catch{
          await this.releaseBeforeInvoice(o,'PRE_INVOICE_STOCK_UNAVAILABLE')
          return json(orderView((await this.store.get<Order>('o:'+o.order_id))!,this.env.GIFT_CLAIM_ORIGIN,session))
        }
      }
      const attempt=await this.store.transaction(async tx=>{
        const current=await tx.get<Order>('o:'+o.order_id),active=await tx.get<Binding>('wallet:'+owner)
        if(!current||current.state!=='opening'||current.invoiceAttempted||!await this.holdsSlot(tx as unknown as DurableObjectStorage,o.order_id)||this.env.GIFT_NEW_ORDERS_PAUSED==='true'||Date.parse(q.expires_at)<=now()||(!q.authority&&(!activeBinding(active,this.env)||active.generation!==q.generation))||!this.quoteWalletAllowed(q,active)||(giftMode(this.env)==='pilot'&&!this.pilotCapOk(q)))return false
        await tx.put('o:'+o.order_id,{...current,invoiceAttempted:true,changed:now()})
        return true
      })
      if(!attempt){
        await this.releaseBeforeInvoice(o,'PRE_INVOICE_QUOTE_OR_WALLET_EXPIRED')
        return json(orderView((await this.store.get<Order>('o:'+o.order_id))!,this.env.GIFT_CLAIM_ORIGIN,session))
      }
      if(Date.parse(q.expires_at)<=now()){
        // P2: no supplier call was made by this execution; say so truthfully.
        await this.cancelAttemptedWithoutCall(o,'QUOTE_EXPIRED_BEFORE_INVOICE')
        return json(orderView((await this.store.get<Order>('o:'+o.order_id))!,this.env.GIFT_CLAIM_ORIGIN,session))
      }
      if(o.pilot){
        await this.createPilotInvoice(o,selection!)
        return json(orderView((await this.store.get<Order>('o:'+o.order_id))!,this.env.GIFT_CLAIM_ORIGIN,session))
      }
      const invoice=await this.call<Invoice>('invoice',{order_id:o.order_id,product:q.product,quote:quoteView(q),external:true})
      if(!invoice.external||!invoice.invoice_id||!invoice.line_id||invoice.chain_id!=='8453'||invoice.token_address?.toLowerCase()!==BASE_USDC||bitrefillReceiverRefusal(invoice.address)||!amount(invoice.amount)||parseUsdcAtomic(invoice.amount)!==parseUsdcAtomic(q.supplier_price!)||!(Date.parse(invoice.expires_at)>now()+180000))throw Error('invoice')
      if(!await this.change(o,'opening','invoice_created',{invoice}))return err('ORDER_REQUIRES_REVIEW')
      if(Date.parse(q.expires_at)<=now())throw Error('quote expired')
      const p=await this.call<Payment>('intents',{order_id:o.order_id,invoice,method:o.method,total:q.total})
      const u=new URL(p.payment_url)
      if(u.protocol!=='https:'||u.hostname!=='gift-simulator.invalid'||!p.payment_id||p.chain_id!==o.method.chain_id||p.token_symbol!==o.method.token_symbol||!amount(p.total)||parseUsdcAtomic(p.total)!==parseUsdcAtomic(q.total!)||!(Date.parse(p.expires_at)>now()&&Date.parse(p.expires_at)<Date.parse(invoice.expires_at)-60000))throw Error('payin')
      if(o.method.chain_id==='stellar'&&o.method.token_symbol==='USDC'){
        const w=p.wallet_instructions
        if(!w||w.network!=='simulation-stellar'||w.asset_id!=='SIM_STELLAR_USDC'||w.beneficiary!=='SIMULATED_STELLAR_BENEFICIARY'||typeof w.memo!=='string'||!/^sim-[a-f0-9-]{36}$/.test(w.memo)||w.amount_atoms!==String(parseUsdcAtomic(q.total!)*10n)||w.network_fee!=='0.00001'||w.network_fee_asset!=='XLM')throw Error('wallet instruction mismatch')
      }
      if(Date.parse(q.expires_at)<=now())throw Error('quote expired')
      p.expires_at=new Date(Math.min(Date.parse(q.expires_at),Date.parse(p.expires_at))).toISOString()
      const pay_token=id()
      const payment_origin=this.env.GIFT_SIM_PAYMENT_ORIGIN
      if(payment_origin){
        const x=new URL(payment_origin)
        if(x.protocol!=='https:'||x.origin!==payment_origin)throw Error('payment origin')
        p.payment_url=payment_origin+PREFIX+'/pay/'+pay_token
      }
      await this.store.transaction(async tx=>{
        const current=await tx.get<Order>('o:'+o.order_id)
        if(current?.state!=='invoice_created'||Date.parse(q.expires_at)<=now())throw Error('order or quote expired')
        await tx.put({['o:'+o.order_id]:{...current,state:'awaiting_payment',payment:p,pay_token,changed:now()},['pay:'+pay_token]:o.order_id})
      })
    }catch{
      if(!await this.releaseBeforeInvoice(o,'PRE_INVOICE_CHECK_FAILED')){
        await this.change(o,'opening','manual_review',{case_reason:'INVOICE_OUTCOME_UNKNOWN'})
        await this.change(o,'invoice_created','manual_review',{case_reason:'PAYMENT_OPEN_OUTCOME_UNKNOWN'})
      }
    }
    return json(orderView((await this.store.get<Order>('o:'+o.order_id))!,this.env.GIFT_CLAIM_ORIGIN,session))
  }
  // ── Passkey claim mode (default off, see passkey-claim.ts) ─────────────────
  /** True when this quote already produced a Passkey-mode order. */
  private async passkeyQuoteOrder(qid:string){
    const oid=await this.store.get<string>('quote-order:'+qid)
    return !!oid&&(await this.store.get<Order>('o:'+oid))?.claim_mode==='passkey'
  }
  /**
   * In-chat confirmation (buyer identity). Recovery first: an existing
   * confirmation for this buyer and quote is returned (with its order, if
   * any) without expiry, latest, pause or quote-order checks, since it
   * creates nothing. A different payment method is a conflict.
   */
  private async confirmChat(owner:string,qid:string,b:Record<string,unknown>){
    const fields=['version','billing_country','face_currency','face_amount','chain_id','token_symbol']
    if(Object.keys(b).length!==fields.length||!fields.every(k=>typeof b[k]==='string'))return err('INVALID_CONFIRMATION',400)
    const q=await this.getQuote(qid,owner)
    if(!q)return err('NOT_FOUND',404)
    if(!quoteMatches(q,b))return err('CONFIRMATION_REQUIRED',403)
    const ckey='chat-confirmation:'+owner+':'+qid
    type Rec={confirmation:string,method:Method}
    const recover=async(rec:Rec)=>{
      if(rec.method.chain_id!==b.chain_id||rec.method.token_symbol!==b.token_symbol)return err('CONFIRMATION_METHOD_CONFLICT')
      const idx=await this.store.get<{fp:string,oid:string}>('confirmation-order:'+owner+':'+rec.confirmation)
      const o=idx?await this.store.get<Order>('o:'+idx.oid):null
      return json({confirmation:rec.confirmation,...o&&o.owner===owner&&o.claim_mode==='passkey'&&{order_id:o.order_id}})
    }
    const prior=await this.store.get<Rec>(ckey)
    if(prior)return recover(prior)
    if(!methodMatches(q,b))return err('CONFIRMATION_REQUIRED',403)
    if(this.env.GIFT_NEW_ORDERS_PAUSED==='true')return err('ENTRY_PAUSED',503)
    if(Date.parse(q.expires_at)<=now())return err('QUOTE_EXPIRED')
    if(!q.authority||!validAuthority(q.authority)||q.authority.generation!==q.generation||!await this.authorizedBinding(owner))return err('NOT_FOUND',404)
    const result=await this.store.transaction(async tx=>{
      const again=await tx.get<Rec>(ckey)
      if(again)return {recover:again}
      const active=await tx.get<Binding>('wallet:'+owner)
      if(await tx.get('latest:'+owner)!==q.quote_id||!activeBinding(active,this.env)||active.generation!==q.generation||Date.parse(q.expires_at)<=now()||
        this.env.GIFT_NEW_ORDERS_PAUSED==='true'||!this.quoteWalletAllowed(q,active))return null
      // A quote already ordered by either flow is never confirmed again.
      if(await tx.get('quote-order:'+q.quote_id))return 'used' as const
      const rec:Rec={confirmation:id(),method:{chain_id:b.chain_id as string,token_symbol:b.token_symbol as string}}
      await tx.put(ckey,rec)
      return {created:rec}
    })
    if(result==='used')return err('QUOTE_ALREADY_ORDERED')
    if(!result)return err('CONFIRMATION_REQUIRED',403)
    if('recover' in result&&result.recover)return recover(result.recover)
    return 'created' in result&&result.created?json({confirmation:result.created.confirmation}):err('CONFIRMATION_REQUIRED',403)
  }
  /** Existing Passkey-mode order for this idempotency key or confirmation, or undefined. */
  private async recoverChatOrder(owner:string,idem:string,confirmedIndex:string,fp:string):Promise<Response|undefined>{
    const byKey=await this.store.get<{fp:string,oid:string}>(idem),byConf=await this.store.get<{fp:string,oid:string}>(confirmedIndex)
    const hit=byKey??byConf
    if(!hit)return undefined
    const o=await this.store.get<Order>('o:'+hit.oid)
    if(hit.fp!==fp||!o||o.owner!==owner||o.claim_mode!=='passkey'||(byKey&&byConf&&byKey.oid!==byConf.oid))return err('IDEMPOTENCY_CONFLICT')
    if(!byKey){
      const saved=await this.store.transaction(async tx=>{
        const old=await tx.get<{fp:string,oid:string}>(idem)
        if(old&&(old.fp!==fp||old.oid!==o.order_id))return false
        await tx.put(idem,hit);return true
      })
      if(!saved)return err('IDEMPOTENCY_CONFLICT')
    }
    return json(orderView(o,this.env.GIFT_CLAIM_ORIGIN))
  }
  private async commitAuthorityClaim(ref:AuthorityRef,consent:string,fingerprint:string,claimKey:ClaimKey):Promise<'granted'|'denied'|'unknown'>{
    const authority=this.authority()
    if(!authority)return 'unknown'
    try{
      const r=await authority.fetch('https://gift-session-authority.internal/commit-claim',{
        method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...ref,consent,fingerprint,claim_key_digest:await claimKeyDigest(claimKey)}),redirect:'error',signal:AbortSignal.timeout(5000),
      })
      if(!r.ok)return 'unknown'
      const result=await r.json() as {authorized?:boolean}
      return result.authorized===true?'granted':result.authorized===false?'denied':'unknown'
    }catch{return 'unknown'}
  }
  /**
   * Order creation from the chat card (buyer identity, pilot only). Separate
   * from create(): never reads or writes pair, claim session or claim
   * binding keys. Recovery first; then, before any outbound call, the Agent
   * capability claim, this Router's claim switch and a trusted claim key;
   * then the Landing claim-verify probe; then the existing stock, consent
   * and capacity steps. The order is claim_mode "passkey" with immutable
   * claim_keys.
   */
  private async createFromChat(owner:string,key:string,b:Record<string,unknown>,capability:boolean){
    const base=['quote_id','confirmation','version','billing_country','face_currency','face_amount','chain_id','token_symbol']
    if(!uuid.test(key)||!base.every(k=>typeof b[k]==='string')||Object.keys(b).some(k=>!base.includes(k)&&k!=='claim_key'))return err('INVALID_ORDER',400)
    const q=await this.getQuote(b.quote_id as string,owner)
    if(!q)return err('NOT_FOUND',404)
    if(!quoteMatches(q,b)||!methodMatches(q,b))return err('CONFIRMATION_REQUIRED',403)
    const fp=await hash(JSON.stringify(['chat-v1',q.quote_id,b.version,b.confirmation,b.chain_id,b.token_symbol]))
    const idem='oi:'+owner+':'+key,confirmedIndex='confirmation-order:'+owner+':'+b.confirmation,ckey='chat-confirmation:'+owner+':'+q.quote_id
    const origin=this.env.GIFT_CLAIM_ORIGIN
    const recovered=await this.recoverChatOrder(owner,idem,confirmedIndex,fp)
    if(recovered)return recovered
    // Claim capability is checked before anything is reserved or called.
    if(!capability||!passkeyClaimConfig(this.env))return err('PASSKEY_CLAIM_UNAVAILABLE')
    if(!validClaimKey(b.claim_key))return err('PASSKEY_RELOGIN_REQUIRED')
    const claimKey:ClaimKey={key_id:b.claim_key.key_id,public_key:b.claim_key.public_key}
    if(!q.authority||!validAuthority(q.authority)||q.authority.generation!==q.generation)return err('NOT_FOUND',404)
    const chatConfirmed=(c:{confirmation:string,method:Method}|undefined)=>!!c&&c.confirmation===b.confirmation&&c.method.chain_id===b.chain_id&&c.method.token_symbol===b.token_symbol
    const local=await this.store.transaction(async tx=>{
      const ok=this.env.GIFT_NEW_ORDERS_PAUSED!=='true'&&Date.parse(q.expires_at)>now()&&!await tx.get(idem)&&await tx.get('latest:'+owner)===q.quote_id&&
        chatConfirmed(await tx.get(ckey))&&!await tx.get('quote-order:'+q.quote_id)
      if(!ok)return false
      return await this.slotFull(tx as unknown as DurableObjectStorage)?'limit' as const:true
    })
    if(local==='limit')return err('PILOT_ORDER_LIMIT_REACHED')
    if(!local)return await this.recoverChatOrder(owner,idem,confirmedIndex,fp)??err('CONFIRMATION_OR_CAPACITY_CONFLICT')
    const claimCfg=passkeyClaimConfig(this.env)
    if(!claimCfg||!await claimCfg.probe())return err('PASSKEY_CLAIM_UNAVAILABLE')
    const r=this.catalogRegions().find(r=>r[0]===q.billing_country)
    if(!r)return err('QUOTE_UNAVAILABLE')
    try{if(!stockAllows(await this.live(r),q.face_amount))return err('STOCK_UNAVAILABLE')}catch{return err('QUOTE_UNAVAILABLE')}
    const grant=await this.commitAuthorityClaim(q.authority,await hash(owner+'\0chat-v1\0'+b.confirmation),fp,claimKey)
    if(grant==='denied')return err('NOT_FOUND',404)
    if(grant==='unknown')return err('AUTHORITY_OUTCOME_UNKNOWN',503)
    const outcome=await this.store.transaction(async tx=>{
      const active=await tx.get<Binding>('wallet:'+owner)
      if(this.env.GIFT_NEW_ORDERS_PAUSED==='true'||Date.parse(q.expires_at)<=now()||!this.quoteWalletAllowed(q,active)||!this.pilotCapOk(q))return null
      if(!passkeyClaimConfig(this.env)||!passkeyNewOrdersEnabled(this.env))return 'unavailable' as const
      if(await tx.get(idem)||await tx.get(confirmedIndex)||await tx.get('quote-order:'+q.quote_id))return null
      if(await tx.get('latest:'+owner)!==q.quote_id||!chatConfirmed(await tx.get(ckey)))return null
      if(await this.slotFull(tx as unknown as DurableObjectStorage))return 'limit' as const
      const pair:Pair={quote:q.quote_id,owner,claim_session:'',challenge_hash:'',claim_hash:'',csrf_hash:'',expires:0,approved:false,confirmed:false}
      const o:Order={pilot:true,order_id:id(),owner,q,method:{chain_id:b.chain_id as string,token_symbol:b.token_symbol as string},pair,claim_mode:'passkey',claim_keys:[claimKey],state:'opening',created:now(),changed:now()}
      if(!await admitNewGiftOrder(tx,this.env,owner,o.created ?? o.changed))return 'limit' as const
      await tx.put({[idem]:{fp,oid:o.order_id},[confirmedIndex]:{fp,oid:o.order_id},['quote-order:'+q.quote_id]:o.order_id,['o:'+o.order_id]:o,
        ['owner-orders:'+owner]:[...(await tx.get<string[]>('owner-orders:'+owner)??[]),o.order_id],
        'pilot-slots':[...(await tx.get<string[]>('pilot-slots')??[]),o.order_id],'pilot-orders':[...(await tx.get<string[]>('pilot-orders')??[]),o.order_id]})
      if((await tx.getAlarm())===null)await tx.setAlarm(now()+60000)
      return o.order_id
    })
    if(outcome==='limit')return err('PILOT_ORDER_LIMIT_REACHED')
    if(outcome==='unavailable')return err('PASSKEY_CLAIM_UNAVAILABLE')
    if(!outcome)return await this.recoverChatOrder(owner,idem,confirmedIndex,fp)??err('CONFIRMATION_OR_CAPACITY_CONFLICT')
    const o=(await this.store.get<Order>('o:'+outcome))!
    const view=async()=>json(orderView((await this.store.get<Order>('o:'+o.order_id))!,origin))
    try{
      if(!stockAllows(await this.live(r),q.face_amount)){await this.releaseBeforeInvoice(o,'PRE_INVOICE_STOCK_UNAVAILABLE');return view()}
      let selection:BitrefillProductSelection
      try{selection=await this.supplier().selectProduct(r[2],q.face_amount,q.face_currency)}
      catch{await this.releaseBeforeInvoice(o,'PRE_INVOICE_STOCK_UNAVAILABLE');return view()}
      const attempt=await this.store.transaction(async tx=>{
        const current=await tx.get<Order>('o:'+o.order_id),active=await tx.get<Binding>('wallet:'+owner)
        if(!current||current.state!=='opening'||current.invoiceAttempted||!await this.holdsSlot(tx as unknown as DurableObjectStorage,o.order_id)||this.env.GIFT_NEW_ORDERS_PAUSED==='true'||
          Date.parse(q.expires_at)<=now()||!this.quoteWalletAllowed(q,active)||!this.pilotCapOk(q))return false
        await tx.put('o:'+o.order_id,{...current,invoiceAttempted:true,changed:now()})
        return true
      })
      if(!attempt){await this.releaseBeforeInvoice(o,'PRE_INVOICE_QUOTE_OR_WALLET_EXPIRED');return view()}
      if(Date.parse(q.expires_at)<=now()){await this.cancelAttemptedWithoutCall(o,'QUOTE_EXPIRED_BEFORE_INVOICE');return view()}
      await this.createPilotInvoice(o,selection)
    }catch{
      if(!await this.releaseBeforeInvoice(o,'PRE_INVOICE_CHECK_FAILED')){
        await this.change(o,'opening','manual_review',{case_reason:'INVOICE_OUTCOME_UNKNOWN'})
        await this.change(o,'invoice_created','manual_review',{case_reason:'PAYMENT_OPEN_OUTCOME_UNKNOWN'})
      }
    }
    return view()
  }
  /** Fixed-window counter; returns whether the bucket was below its limit. */
  private async bucket(tx:DurableObjectStorage,key:string,windowMs:number,limit:number,commit:boolean){
    const w=Math.floor(now()/windowMs),cur=await tx.get<{w:number,n:number}>(key)
    const n=cur?.w===w?cur.n:0
    if(commit)await tx.put(key,{w,n:n+1})
    return n<limit
  }
  /** Counts a locally failed reveal against its source (never rejects by itself). */
  private async passkeySourceFailure(source:string){
    await this.store.transaction(async tx=>{await this.bucket(tx as unknown as DurableObjectStorage,'pk-src:'+source,PASSKEY_SOURCE_WINDOW_MS,PASSKEY_SOURCE_LIMIT,true)})
  }
  /**
   * Challenge, reveal and ack for Passkey-mode orders (rozo-claim-passkey
   * only). Order of reveal: challenge MAC/expiry/order, local signature check
   * against the order's claim_keys, then rate limits (proven requests skip
   * the source limit), then nonce reservation, then Landing claim-verify,
   * then the atomic reveal.
   */
  private async passkeyClaim(oid:string,action:string,b:Record<string,unknown>,source:string){
    const cfg=passkeyClaimConfig(this.env)
    if(!cfg)return err('NOT_FOUND',404)
    if(action==='challenge'){
      // Stateless: the order is not read, so the answer never reveals whether it exists.
      if(Object.keys(b).length!==0)return err('NOT_FOUND',404)
      const c=await issueClaimChallenge(cfg.challengeKey,oid,now())
      return json({challenge:c.challenge,expires_at:new Date(c.expires).toISOString(),rp_id:'rozo.ai'})
    }
    if(action==='ack'){
      if(Object.keys(b).length!==1||typeof b.ack_token!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(b.ack_token))return err('NOT_FOUND',404)
      const tokenHash=await hash(b.ack_token)
      const done=await this.store.transaction(async tx=>{
        const current=await tx.get<Order>('o:'+oid)
        if(!current||current.claim_mode!=='passkey'||current.state!=='claimed'||!current.passkey_ack_hash||current.passkey_ack_hash!==tokenHash)return false
        if(current.claim_acknowledged)return true
        if(!current.delivery||!current.claim_until||current.claim_until<=now())return false
        await tx.put('o:'+oid,{...current,delivery:undefined,claim_acknowledged:true,changed:now()})
        return true
      })
      return done?json({acknowledged:true}):err('NOT_FOUND',404)
    }
    const fail=async()=>{await this.passkeySourceFailure(source);return err('NOT_FOUND',404)}
    const a=await parseClaimAssertion(b,cfg.claimOrigin)
    if(!a)return fail()
    const ch=await openClaimChallenge(cfg.challengeKey,a.challenge,oid,now())
    if(!ch)return fail()
    const o=await this.store.get<Order>('o:'+oid)
    // Purchase API orders have no claim key (their API takes none): every
    // reveal is the unproven channel, i.e. Landing claim-verify plus the
    // owner-wallet binding below, under the unproven rate limits.
    if(!o||o.claim_mode!=='passkey'||(!o.claim_keys?.length&&o.settlement!=='funder'))return fail()
    const keyId=await claimKeyId(a.credentialId)
    const claimKey=(o.claim_keys??[]).find(k=>k.key_id===keyId)
    // Proven: the order's own claim key signed this exact challenge. A key
    // listed on the order that fails the local check never reaches Landing.
    if(claimKey&&!await verifyClaimSignature(claimKey.public_key,a))return fail()
    const proven=!!claimKey
    const admitted=await this.store.transaction(async tx=>{
      const t=tx as unknown as DurableObjectStorage
      if(proven)return this.bucket(t,'pk-op:'+oid,PASSKEY_CHANNEL_WINDOW_MS,PASSKEY_PROVEN_ORDER_LIMIT,true)
      const ok=await this.bucket(t,'pk-src:'+source,PASSKEY_SOURCE_WINDOW_MS,PASSKEY_SOURCE_LIMIT,false)&&
        await this.bucket(t,'pk-ou:'+oid,PASSKEY_CHANNEL_WINDOW_MS,PASSKEY_UNPROVEN_ORDER_LIMIT,false)&&
        await this.bucket(t,'pk-landing',PASSKEY_CHANNEL_WINDOW_MS,PASSKEY_UNPROVEN_GLOBAL_LIMIT,false)
      if(!ok)return false
      for(const [k,w,l] of [['pk-src:'+source,PASSKEY_SOURCE_WINDOW_MS,PASSKEY_SOURCE_LIMIT],['pk-ou:'+oid,PASSKEY_CHANNEL_WINDOW_MS,PASSKEY_UNPROVEN_ORDER_LIMIT],['pk-landing',PASSKEY_CHANNEL_WINDOW_MS,PASSKEY_UNPROVEN_GLOBAL_LIMIT]] as const)
        await this.bucket(t,k,w,l,true)
      return true
    })
    if(!admitted)return err(proven?'RATE_LIMITED':'PASSKEY_UNPROVEN_RATE_LIMITED',429)
    const nonceKey='claim-nonce:'+ch.nonce
    const reserved=await this.store.transaction(async tx=>{
      if(await tx.get(nonceKey))return false
      // Expired reservations are removed here; an expired challenge is refused by its own expiry.
      const all=await tx.get<[string,number][]>('claim-nonce-index')??[],index:[string,number][]=[]
      for(const [k,exp] of all){if(exp>now())index.push([k,exp]);else await tx.delete(k)}
      await tx.put({[nonceKey]:{state:'pending',order_id:oid,expires:ch.expires},'claim-nonce-index':[...index,[nonceKey,ch.expires]]})
      return true
    })
    if(!reserved)return err('NOT_FOUND',404)
    const verified=await cfg.verify(a.raw)
    if(verified.kind==='unavailable'){
      // Nothing was decided: release the reservation so a new challenge can retry.
      await this.store.transaction(async tx=>{const r=await tx.get<{state:string}>(nonceKey);if(r?.state==='pending')await tx.delete(nonceKey)})
      return err('CLAIM_VERIFY_UNAVAILABLE',503)
    }
    const ackToken=btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')
    const ackHash=await hash(ackToken)
    const outcome=await this.store.transaction(async tx=>{
      const r=await tx.get<{state:string,order_id:string,expires:number}>(nonceKey)
      if(!r||r.state!=='pending'||r.order_id!==oid)return null
      await tx.put(nonceKey,{...r,state:'used'})
      if(verified.kind!=='ok')return null
      const current=await tx.get<Order>('o:'+oid)
      if(!current||current.claim_mode!=='passkey'||await tx.get<string>('owner-wallet:'+current.owner)!==verified.wallet_hash)return null
      if(!['ready','claimed'].includes(current.state))return {status:{state:current.state,...current.case_reason&&{case_reason:current.case_reason}}}
      if(!current.delivery||!current.claim_until||current.claim_until<=now()||current.claim_acknowledged)return null
      const audit=await tx.get<unknown[]>('audit:'+oid)??[]
      // Each reveal replaces the confirm token: only the latest one can ACK.
      await tx.put({['o:'+oid]:{...current,state:'claimed',passkey_ack_hash:ackHash,changed:now()},
        ['audit:'+oid]:[...audit,{at:new Date(now()).toISOString(),credential:verified.credential_hash.slice(0,8),action:'passkey_reveal'}]})
      return {delivery:current.delivery}
    })
    if(!outcome)return err('NOT_FOUND',404)
    if('status' in outcome)return json(outcome.status)
    try{
      const content=await crypto.subtle.decrypt({name:'AES-GCM',iv:new Uint8Array(outcome.delivery.iv),additionalData:new TextEncoder().encode(oid)},await this.contentKey(),new Uint8Array(outcome.delivery.cipher))
      const d=JSON.parse(new TextDecoder().decode(content)) as {code?:string,pin?:string,url?:string}
      return json({...typeof d.code==='string'&&{code:d.code},...typeof d.pin==='string'&&{pin:d.pin},...typeof d.url==='string'&&d.url.startsWith('https://')&&{url:d.url},ack_token:ackToken})
    }catch{return err('NOT_CLAIMABLE')}
  }
  /** Operator read-only: Passkey-mode orders that still need their claim path. */
  private async passkeyClaimStatus(){
    const ids=await this.store.get<string[]>('pilot-orders')??[]
    let open=0
    for(const oid of ids){
      const o=await this.store.get<Order>('o:'+oid)
      if(o?.claim_mode!=='passkey')continue
      if(PILOT_ACTIVE_STATES.has(o.state)||o.state==='expired'||(o.state==='claimed'&&!!o.delivery))open++
    }
    return json({passkey_open_orders:open,new_orders_enabled:passkeyNewOrdersEnabled(this.env),claim_enabled:!!passkeyClaimConfig(this.env)})
  }
  // ── Live pilot (direct pay) ────────────────────────────────────────────────
  /** Called once, after the durable invoiceAttempted marker. Never retried:
   * an unknown outcome becomes manual_review, never a second invoice. */
  private async createPilotInvoice(o:Order,selection:BitrefillProductSelection){
    let invoice:PilotInvoice
    try{invoice=await this.supplier().createInvoice(selection)}
    catch(e){
      await this.change(o,'opening','manual_review',{case_reason:e instanceof BitrefillInvoiceDataError?'INVOICE_DATA_MISMATCH':'INVOICE_OUTCOME_UNKNOWN',...e instanceof BitrefillInvoiceDataError&&{supplier_ref:e.invoiceId}})
      return
    }
    if(invoice.chain_id!=='8453'||invoice.token_address.toLowerCase()!==BASE_USDC||bitrefillReceiverRefusal(invoice.address)||!amount(invoice.amount)||!(Date.parse(invoice.expires_at)>now())){
      await this.change(o,'opening','manual_review',{case_reason:'INVOICE_DATA_MISMATCH',supplier_ref:invoice.invoice_id})
      return
    }
    // P1-B: the invoice and its cap verdict are persisted together; only a
    // cap-passing order can reach invoice_created (the only state that opens
    // a payment). An over-cap invoice stays unpaid and expires upstream.
    const capOk=this.pilotCapOk(o.q,invoice)
    await this.store.transaction(async tx=>{
      const current=await tx.get<Order>('o:'+o.order_id)
      if(current?.state!=='opening')return
      if(!capOk){
        await tx.put('o:'+o.order_id,{...current,state:'cancelled',case_reason:'PILOT_LIMIT_EXCEEDED',invoice,selection,supplier_ref:invoice.invoice_id,changed:now()})
        await this.releaseSlot(tx as unknown as DurableObjectStorage,o.order_id)
        return
      }
      await tx.put('o:'+o.order_id,{...current,state:'invoice_created',invoice,selection,supplier_ref:invoice.invoice_id,changed:now()})
    })
    const next=(await this.store.get<Order>('o:'+o.order_id))!
    if(next.state==='invoice_created')await this.openPilotPayment(next)
  }
  /** Current limits: USD face against GIFT_PILOT_MAX_FACE_USD; otherwise the
   * invoice USDC amount once it exists. Re-read on every call (config may change). */
  private pilotCapOk(q:Quote,invoice?:{amount:string}){
    const cfg=pilotConfig(this.env)
    if(!cfg)return false
    if(q.face_currency==='USD')return parseUsdcAtomic(q.face_amount)<=cfg.maxFaceAtomic
    return !invoice||parseUsdcAtomic(invoice.amount)<=cfg.maxFaceAtomic
  }
  /** Payment deadline: Bitrefill invoice expiry - PILOT_SUPPLIER_PAYOUT_MARGIN_MS
   * (the Intents expiry is applied at adoption). Pilot quotes carry no price;
   * the quote TTL only bounds the steps before the invoice (confirm, create,
   * invoice attempt all re-check it). Once the invoice exists the price is
   * locked by the invoice, so the quote expiry no longer limits payment. */
  private pilotDeadline(o:Order){
    return Date.parse(o.invoice!.expires_at)-PILOT_SUPPLIER_PAYOUT_MARGIN_MS
  }
  /**
   * Opens (or recovers) the one Intents order bitrefill_<invoiceId>.
   * The create POST is sent AT MOST ONCE per order: paymentAttempted (with
   * its time) is written in the same transaction that grants the right to
   * send, so every later or concurrent entry (alarm, owner poll, retry) only
   * does read-only lookups. Only a local refusal (before the direct handler's
   * first outbound call) cancels and frees the slot. Any other unclear
   * outcome keeps the slot and is reconciled by lookups; after
   * PILOT_OPEN_RECOVERY_WINDOW (or the payment deadline) it surfaces as
   * manual_review / payment_open, where a later lookup may still adopt it.
   */
  private async openPilotPayment(o:Order){
    const recovering=o.state==='manual_review'&&o.reconcile_stage==='payment_open'
    if((o.state!=='invoice_created'&&!recovering)||!o.invoice||o.payment)return
    const deadline=this.pilotDeadline(o),from=o.state
    const claim=await this.store.transaction(async tx=>{
      const current=await tx.get<Order>('o:'+o.order_id)
      if(!current||current.state!==from||current.payment||!current.invoice)return {kind:'stop' as const}
      // Re-check the CURRENT cap at the atomic claim, before any create.
      if(!this.pilotCapOk(current.q,current.invoice))return {kind:current.paymentAttempted?'capped-review' as const:'capped' as const}
      if(current.paymentAttempted||recovering)return {kind:'lookup' as const,since:current.paymentAttemptedAt??current.changed}
      if(deadline<=now())return {kind:'closed' as const}
      if(deadline-now()<PILOT_MIN_PAY_WINDOW_MS)return {kind:'too-short' as const}
      if(this.env.GIFT_NEW_ORDERS_PAUSED==='true')return {kind:'paused' as const}
      // Purchase eligibility at the grant of the first create: the frozen
      // quote's wallet must still be on the CURRENT allowlist. The session
      // authority's committed consent (at order create) is sufficient here;
      // no new authority check is made after the commit.
      if(!this.quoteWalletAllowed(current.q,await tx.get<Binding>('wallet:'+current.owner)))return {kind:'revoked' as const}
      await tx.put('o:'+o.order_id,{...current,paymentAttempted:true,paymentAttemptedAt:now()})
      return {kind:'first' as const}
    })
    const invoice=o.invoice as PilotInvoice,supplier=this.supplier()
    const review=(reason:string,reconcile=true)=>this.change(o,from,'manual_review',{case_reason:reason,reconcile_stage:reconcile?'payment_open':undefined})
    switch(claim.kind){
      case 'stop':return
      case 'capped':await this.cancelBeforePayment(o,'PILOT_LIMIT_EXCEEDED');return
      case 'capped-review':await review('PILOT_LIMIT_EXCEEDED',false);return
      case 'closed':await this.cancelBeforePayment(o,'PAYMENT_WINDOW_CLOSED');return
      // Nothing reached Rozo Intents; the unpaid Bitrefill invoice expires on its own.
      case 'too-short':await this.cancelBeforePayment(o,'PAYMENT_WINDOW_TOO_SHORT');return
      case 'revoked':await this.cancelBeforePayment(o,'PRE_PAYMENT_ELIGIBILITY_REVOKED');return
      case 'paused':await this.cancelBeforePayment(o,'ENTRY_PAUSED_BEFORE_PAYMENT');return
      case 'first':{
        const opened=await supplier.openPayment(invoice,o.method).catch(()=>({ok:false as const,outcome:'unknown' as const}))
        if(opened.ok)return this.adoptPilotPayment(o,from,opened.payment,deadline)
        if(opened.outcome==='mismatch'){await review('PAYMENT_OPEN_EVIDENCE_MISMATCH',false);return}
        if(opened.outcome==='local_refusal'){await this.cancelBeforePayment(o,'PAYMENT_OPEN_REFUSED');return}
        return // unknown / incomplete: reconciled by read-only lookups from now on
      }
    }
    // Read-only recovery. Never a second POST.
    const found=await supplier.lookupPayment(invoice,o.method).catch(()=>({found:false as const,error:true}))
    const open=found.found?found.open:undefined
    if(open?.ok)return this.adoptPilotPayment(o,from,open.payment,deadline)
    if(open&&!open.ok&&open.outcome==='mismatch'){await review('PAYMENT_OPEN_EVIDENCE_MISMATCH',false);return}
    if(from==='manual_review')return // keep looking; the alarm stops after invoice expiry + 1 day
    if(now()-claim.since>=PILOT_OPEN_RECOVERY_WINDOW||deadline<=now())
      await review(open&&!open.ok&&open.outcome==='incomplete'?'PAYMENT_EVIDENCE_INCOMPLETE':'PAYMENT_OPEN_OUTCOME_UNKNOWN')
  }
  private async adoptPilotPayment(o:Order,from:string,p:PilotPayment,deadline:number){
    // Exact 7-decimal arithmetic (Stellar amounts can carry 7 decimals).
    const invoice=o.invoice!,invoiceAtomic=toScaled7(invoice.amount),total=toScaled7(p.total)
    if(p.chain_id!==o.method.chain_id||p.token_symbol!==o.method.token_symbol||invoiceAtomic===null||total===null||total<invoiceAtomic){
      await this.change(o,from,'manual_review',{case_reason:'PAYMENT_OPEN_EVIDENCE_MISMATCH',reconcile_stage:undefined});return
    }
    const cfg=pilotConfig(this.env)
    if(!cfg)return
    const pay_token=id()
    const expires=Math.min(deadline,Date.parse(p.expires_at))
    const wallet_instructions:WalletInstructions|undefined=p.chain_id==='stellar'&&p.deposit.memo?{network:'stellar',asset_id:STELLAR_USDC_ASSET,beneficiary:p.deposit.address,memo:p.deposit.memo,amount_atoms:String(total),network_fee:'',network_fee_asset:'XLM'}:undefined
    const payment:Payment={payment_id:p.payment_id,payment_url:cfg.paymentOrigin+PREFIX+'/pay/'+pay_token,expires_at:new Date(expires).toISOString(),chain_id:p.chain_id,token_symbol:p.token_symbol,total:p.total,deposit:p.deposit,...wallet_instructions&&{wallet_instructions}}
    // Fees from the invoice and the intents quote only; GIFT_PILOT_FEE_BPS is 0.
    const pricing:Pricing={supplier_price:invoice.amount,fee:fromScaled7(total-invoiceAtomic),total:p.total}
    await this.store.transaction(async tx=>{
      const current=await tx.get<Order>('o:'+o.order_id)
      if(current?.state!==from||current.payment||!this.pilotCapOk(current.q,current.invoice))return
      // Past the deadline nothing is published; the order is watched as expired
      // so a late payin still lands in manual_review truthfully.
      await tx.put({['o:'+o.order_id]:{...current,state:expires>now()?'awaiting_payment':'expired',case_reason:undefined,reconcile_stage:undefined,payment,pricing,pay_token,changed:now()},['pay:'+pay_token]:o.order_id})
    })
  }
  private async advancePilot(o:Order){
    if(o.state==='invoice_created'||(o.state==='manual_review'&&o.reconcile_stage==='payment_open')){await this.openPilotPayment(o);return}
    const invoice=o.invoice as PilotInvoice|undefined,payment=o.payment
    if(!invoice||!payment||!o.selection)return
    const reconcile=o.state==='manual_review'?o.reconcile_stage:undefined
    if(o.state==='awaiting_payment'||o.state==='expired'){
      const x=await this.supplier().readPayment(invoice,payment as PilotPayment).catch(()=>({kind:'unreadable'} as const))
      if(x.kind!=='payin'&&x.kind!=='paid_out'){
        // payment_bounced / refunded / failed: funds came back upstream; never payment_received.
        if(x.kind==='returned'){await this.change(o,o.state,'manual_review',{case_reason:'PAYIN_RETURNED_UPSTREAM'});return}
        if(o.state==='awaiting_payment'&&Date.parse(payment.expires_at)<=now())await this.change(o,'awaiting_payment','expired')
        return
      }
      if(x.evidence==='mismatch'){await this.change(o,o.state,'manual_review',{case_reason:'PAYIN_EVIDENCE_MISMATCH'});return}
      if(x.evidence==='incomplete'){
        // P1-C: a required field is missing; never advance on partial evidence.
        const key='evidence-since:'+o.order_id,since=await this.store.get<number>(key)
        if(since===undefined)await this.store.put(key,now())
        else if(now()-since>=SIM_RECONCILIATION_TIMEOUT)await this.change(o,o.state,'manual_review',{case_reason:'PAYIN_EVIDENCE_INCOMPLETE'})
        return
      }
      // Lateness is decided only by the verified payin time (source.confirmedAt)
      // against the payment deadline, never by the local expired flag: an
      // on-time payin whose Intents status lagged resumes the normal path.
      // The slot is safe: expiry never releases it (only pre-payment cancel
      // and the operator do). The deadline is >= 180 s before the Bitrefill
      // invoice expiry, so an on-time payin is inside the supplier window;
      // supplier-side failure surfaces later as PAYOUT_FAILED or a delivery
      // timeout from supplier evidence.
      const late=!(x.receivedAt<=Date.parse(payment.expires_at))
      // Duplicate observations are idempotent: one receipt per intents payment id.
      const applied=await this.store.transaction(async tx=>{
        const current=await tx.get<Order>('o:'+o.order_id)
        if(!current||!['awaiting_payment','expired'].includes(current.state)||await tx.get('event:'+payment.payment_id))return false
        await tx.put({['event:'+payment.payment_id]:o.order_id,['o:'+o.order_id]:{...current,state:late?'manual_review':'payment_received',case_reason:late?'LATE_OR_EXPIRED_PAYIN':undefined,funding_verified:true,paidReceipt:{amount:x.paidAmount??payment.total,currency:'USDC'},changed:now()}})
        return true
      })
      if(!applied||late)return
      o=(await this.store.get<Order>('o:'+o.order_id))!
    }
    if(o.state==='payment_received'||reconcile==='payout'){
      const waiting=o.state==='payment_received'
      const timeout=waiting&&now()-o.changed>=SIM_RECONCILIATION_TIMEOUT
      const x=await this.supplier().readPayment(invoice,payment as PilotPayment).catch(()=>({kind:'unreadable'} as const))
      if(x.kind==='paid_out'&&x.payout==='ok'){
        // The payout must reach the invoice before Bitrefill expires it. Use
        // destination.confirmedAt when present; otherwise "first observed
        // completed" (now) is only an upper bound on the payout time. If the
        // payout is not provably before invoice expiry the order still records
        // the payout and waits for real delivery, flagged for the operator.
        const bound=x.payoutAt??now()
        const uncertain=!(bound<Date.parse(invoice.expires_at))
        if(!await this.change(o,o.state,'supplier_paid',{case_reason:uncertain?'SUPPLIER_WINDOW_UNCERTAIN':undefined,reconcile_stage:undefined,
          payout_tx:x.payoutTxHash,payout_time:{at:bound,upper_bound:x.payoutAt===undefined},...uncertain&&{supplier_window_uncertain:true}}))return
        o=(await this.store.get<Order>('o:'+o.order_id))!
      }else{
        if(!waiting)return
        if(x.kind==='paid_out'&&x.payout==='mismatch')await this.change(o,'payment_received','manual_review',{case_reason:'PAYOUT_EVIDENCE_MISMATCH'})
        else if(x.kind==='returned')await this.change(o,'payment_received','manual_review',{case_reason:'PAYOUT_FAILED'})
        else if(timeout)await this.change(o,'payment_received','manual_review',{case_reason:x.kind==='paid_out'?'PAYOUT_EVIDENCE_INCOMPLETE':x.kind==='payin'?(x.status==='payment_payout_review'?'PAYOUT_HELD_IN_INTENTS_REVIEW':'PAYOUT_TIMEOUT'):'PAYOUT_STATUS_UNKNOWN',reconcile_stage:'payout'})
        return
      }
    }
    if(o.state==='supplier_paid'||(o.state==='manual_review'&&o.reconcile_stage==='delivery')){
      const waiting=o.state==='supplier_paid'
      const timeout=waiting&&now()-o.changed>=SIM_RECONCILIATION_TIMEOUT
      try{
        const d=await this.supplier().readDelivery(invoice,o.selection!)
        if(!d){if(timeout)await this.change(o,'supplier_paid','manual_review',{case_reason:'DELIVERY_TIMEOUT',reconcile_stage:'delivery'});return}
        const content=JSON.stringify({...d.code&&{code:d.code},...d.pin&&{pin:d.pin},...d.url&&{url:d.url}})
        const iv=crypto.getRandomValues(new Uint8Array(12))
        const cipher=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:new TextEncoder().encode(o.order_id)},await this.contentKey(),new TextEncoder().encode(content))
        await this.change(o,o.state,'ready',{delivery:{iv:[...iv],cipher:[...new Uint8Array(cipher)]},claim_until:now()+7*86400000,case_reason:undefined,reconcile_stage:undefined})
      }catch{
        if(timeout)await this.change(o,'supplier_paid','manual_review',{case_reason:'DELIVERY_STATUS_TIMEOUT',reconcile_stage:'delivery'})
      }
    }
  }
  /** P1-D: only orders with pending work are polled; ready/terminal orders are
   * skipped unless their encrypted content is due for purge. */
  private pilotNeedsWork(o:Order){
    const t=now()
    switch(o.state){
      case 'opening':return t-o.changed>120000
      case 'invoice_created':case 'awaiting_payment':case 'payment_received':case 'supplier_paid':return true
      case 'expired':return !!o.payment&&t<=Date.parse(o.payment.expires_at)+86400000
      case 'manual_review':return !!o.reconcile_stage&&(o.reconcile_stage!=='payment_open'||!o.invoice||t<=Date.parse(o.invoice.expires_at)+86400000)
      case 'ready':case 'claimed':return !!o.delivery&&!!o.claim_until&&t>=o.claim_until
      default:return false
    }
  }
  /** Bounded poll on an authenticated pilot order read. */
  private async pollPilot(o:Order){
    if(!o.pilot||!this.pilotNeedsWork(o)||['opening','ready','claimed'].includes(o.state))return o
    const due=await this.store.transaction(async tx=>{
      const last=await tx.get<number>('poll:'+o.order_id)??0
      if(now()-last<PILOT_POLL_MIN_INTERVAL)return false
      await tx.put('poll:'+o.order_id,now());return true
    })
    if(!due)return o
    try{await this.advancePilot(o)}catch{/* reconcile later */}
    return (await this.store.get<Order>('o:'+o.order_id))!
  }
  /** P1-4: operator-only resolution. Never moves money. Idempotent per request id. */
  private async operatorResolve(operator:string,b:Record<string,unknown>){
    const to=b.to,reason=b.reason,note=b.note
    if(typeof b.order_id!=='string'||!uuid.test(b.order_id)||typeof b.request_id!=='string'||!uuid.test(b.request_id)||(to!=='refund_review'&&to!=='closed')||
      !OPERATOR_REASONS.includes(reason as typeof OPERATOR_REASONS[number])||(to==='refund_review')!==(reason==='REFUND_REVIEW_OPENED')||
      typeof b.release_slot!=='boolean'||(note!==undefined&&(typeof note!=='string'||note.length>200))||Object.keys(b).some(k=>!['order_id','request_id','to','reason','release_slot','note'].includes(k)))return err('INVALID_RESOLUTION',400)
    const orderId=b.order_id,requestKey='operator-request:'+b.request_id
    const result=await this.store.transaction(async tx=>{
      const prior=await tx.get<{order_id:string,to:string,reason:string,release_slot:boolean}>(requestKey)
      if(prior)return prior.order_id===orderId&&prior.to===to&&prior.reason===reason&&prior.release_slot===b.release_slot?'replay':'conflict'
      const current=await tx.get<Order>('o:'+orderId)
      if(!current)return 'missing'
      if(current.state!=='manual_review')return 'state'
      const audit=await tx.get<unknown[]>('audit:'+orderId)??[]
      const entry={at:new Date(now()).toISOString(),operator,request_id:b.request_id,from:current.state,to,reason,release_slot:b.release_slot,...note!==undefined&&{note}}
      await tx.put({['o:'+orderId]:{...current,state:to,case_reason:reason,reconcile_stage:undefined,changed:now()},['audit:'+orderId]:[...audit,entry],[requestKey]:{order_id:orderId,to,reason,release_slot:b.release_slot}})
      if(b.release_slot)await this.releaseSlot(tx as unknown as DurableObjectStorage,orderId)
      return 'done'
    })
    if(result==='missing')return err('NOT_FOUND',404)
    if(result==='state')return err('NOT_IN_MANUAL_REVIEW')
    if(result==='conflict')return err('IDEMPOTENCY_CONFLICT')
    const o=(await this.store.get<Order>('o:'+orderId))!
    return json({order_id:orderId,state:o.state,case_reason:o.case_reason,replayed:result==='replay'})
  }
  private async requestWallet(o:Order){
    if(!await this.authorizedBinding(o.owner))return err('NOT_FOUND',404)
    const result=await this.store.transaction(async tx=>{
      const current=await tx.get<Order>('o:'+o.order_id)
      const active=await tx.get<Binding>('wallet:'+o.owner)
      if(!current?.payment||current.method.chain_id!=='stellar'||current.method.token_symbol!=='USDC'||!activeBinding(active,this.env)||current.q.generation!==active.generation||!current.payment.wallet_instructions||current.state!=='awaiting_payment'||current.fundingSubmission||Date.parse(current.payment.expires_at)<=now())return null
      const previous=await tx.get<string>('wallet-request-order:'+o.order_id)
      const existing=previous?await tx.get<WalletRequest>('wallet-request:'+previous):null
      if(existing&&existing.generation===active.generation&&!existing.used)return existing
      const request_id=id()
      const instruction=current.payment.wallet_instructions
      const snapshot:WalletSnapshot={...instruction,brand:current.q.brand,billing_country:current.q.billing_country,face_currency:current.q.face_currency,face_amount:current.q.face_amount,snapshot_id:id(),simulation:!current.pilot,chain_id:'stellar',token_symbol:'USDC',amount:(current.pricing?.supplier_price??current.q.supplier_price)!,fee:(current.pricing?.fee??current.q.fee)!,total:(current.pricing?.total??current.q.total)!,expires_at:current.payment.expires_at,payment_id:current.payment.payment_id}
      const w:WalletRequest={request_id,owner:o.owner,wallet:active.wallet,generation:active.generation,order_id:o.order_id,snapshot,used:false}
      await tx.put({['wallet-request:'+request_id]:w,['wallet-request-order:'+o.order_id]:request_id})
      return w
    })
    return result?json({request_id:result.request_id}):err('WALLET_PAYMENT_UNAVAILABLE')
  }
  private async walletPayment(requestId:string,wallet:string,session:string,action:string,b:Record<string,unknown>){
    const w=await this.store.get<WalletRequest>('wallet-request:'+requestId)
    if(!w||!await this.authorizedBinding(w.owner))return err('NOT_FOUND',404)
    const cKey='wallet-proof:'+requestId+':'+session
    if(action==='challenge'){
      if(wallet||!['read','approve'].includes(String(b.purpose)))return err('NOT_FOUND',404)
      const purpose=b.purpose as 'read'|'approve'
      const challenge=walletChallenge('rozo-gift-pay-'+purpose+'-v1:')
      const expires=Math.min(now()+120000,Date.parse(w.snapshot.expires_at))
      if(expires<=now())return err('NOT_FOUND',404)
      const admitted=await this.store.transaction(async tx=>{
        if(purpose==='approve'&&await tx.get('wallet-viewed:'+requestId+':'+session)!==w.snapshot.snapshot_id)return false
        await tx.put(cKey,{purpose,challenge,expires,snapshot:w.snapshot.snapshot_id,generation:w.generation})
        return true
      })
      if(!admitted)return err('NOT_FOUND',404)
      return json({challenge,expires_at:new Date(expires).toISOString()})
    }
    if(!wallet||wallet!==w.wallet)return err('NOT_FOUND',404)
    const o=await this.store.get<Order>('o:'+w.order_id)
    if(!o?.payment)return err('NOT_FOUND',404)
    const purpose=action==='view'?'read':'approve'
    if(action==='submit'&&(b.approved!==true||b.snapshot_id!==w.snapshot.snapshot_id))return err('WALLET_APPROVAL_REQUIRED',403)
    const outcome=await this.store.transaction(async tx=>{
      const current=await tx.get<Order>('o:'+o.order_id)
      const latest=await tx.get<WalletRequest>('wallet-request:'+requestId)
      const binding=await tx.get<Binding>('wallet:'+w.owner)
      const c=await tx.get<{purpose:string,challenge:string,expires:number,snapshot:string,generation:string}>(cKey)
      if(!current?.payment?.wallet_instructions||!latest||!c||c.purpose!==purpose||c.challenge!==b.challenge||c.expires<=now()||c.snapshot!==w.snapshot.snapshot_id||c.generation!==w.generation||w.snapshot.payment_id!==current.payment.payment_id||w.snapshot.amount_atoms!==current.payment.wallet_instructions.amount_atoms||w.snapshot.memo!==current.payment.wallet_instructions.memo||w.snapshot.beneficiary!==current.payment.wallet_instructions.beneficiary||w.snapshot.asset_id!==current.payment.wallet_instructions.asset_id)return 'reject'
      await tx.delete(cKey)
      if(current.state!=='awaiting_payment'||current.fundingSubmission||latest.used)return 'paid'
      if(!activeBinding(binding,this.env)||binding.generation!==w.generation||binding.wallet!==wallet||Date.parse(w.snapshot.expires_at)<=now())return 'reject'
      if(action==='view'){await tx.put('wallet-viewed:'+requestId+':'+session,w.snapshot.snapshot_id);return 'view'}
      await tx.put({['o:'+o.order_id]:{...current,fundingSubmission:'wallet'},['wallet-request:'+requestId]:{...latest,used:true}})
      return 'submit'
    })
    if(outcome==='reject')return err('NOT_FOUND',404)
    if(outcome==='paid')return json({state:(await this.store.get<Order>('o:'+o.order_id))?.state,already_submitted:true})
    if(outcome==='view')return json({state:o.state,...w.snapshot})
    // Pilot: the wallet signs and broadcasts itself; the ledger only reserved the
    // single funding submission and reconciles the intents order by polling.
    if(!o.pilot)try{await this.call('simulate_payment',{order_id:o.order_id,payment_id:o.payment.payment_id});await this.advance(o)}catch{/* Unknown; reconcile only. */}
    return json({state:(await this.store.get<Order>('o:'+o.order_id))?.state,submitted:true})
  }
  private async contentKey(){
    const key=Uint8Array.from(atob(this.env.GIFT_CONTENT_KEY??''),x=>x.charCodeAt(0))
    if(key.length!==32)throw Error('content key')
    return crypto.subtle.importKey('raw',key,{name:'AES-GCM'},false,['encrypt','decrypt'])
  }
  private async advance(o:Order){
    if(o.pilot)return giftMode(this.env)==='pilot'?this.advancePilot(o):undefined
    const invoice=o.invoice
    if(!invoice||!o.payment)return
    if(o.state==='awaiting_payment'||o.state==='expired'){
      const x=await this.call<{state:string,order_id:string,payment_id:string,total:string,chain_id:string,token_symbol:string,final:boolean,event_id:string,received_at:string}>('payin_status',{order_id:o.order_id,payment_id:o.payment.payment_id})
      if(x.state==='pending'){
        if(o.state==='awaiting_payment'&&Date.parse(o.payment.expires_at)<=now())await this.change(o,o.state,'expired')
        return
      }
      if(x.state!=='paid'||x.order_id!==o.order_id||x.payment_id!==o.payment.payment_id||!amount(x.total)||parseUsdcAtomic(x.total)!==parseUsdcAtomic(o.q.total!)||x.chain_id!==o.method.chain_id||x.token_symbol!==o.method.token_symbol||x.final!==true||!x.event_id||!Number.isFinite(Date.parse(x.received_at))){
        await this.change(o,o.state,'manual_review',{case_reason:'PAYIN_EVIDENCE_MISMATCH'});return
      }
      // P2: a payin after the payment window and a timely payin whose supplier
      // window has closed are different facts with different labels.
      const latePayin=Date.parse(x.received_at)>Date.parse(o.payment.expires_at)||o.state==='expired'
      const late=latePayin||Date.parse(invoice.expires_at)<=now()+60000
      const applied=await this.store.transaction(async tx=>{
        const current=await tx.get<Order>('o:'+o.order_id)
        if(!current||!['awaiting_payment','expired'].includes(current.state)||await tx.get('event:'+x.event_id))return false
        await tx.put({['event:'+x.event_id]:o.order_id,['o:'+o.order_id]:{...current,state:late?'manual_review':'paid',case_reason:late?(latePayin?'LATE_OR_EXPIRED_PAYIN':'SUPPLIER_WINDOW_CLOSED'):undefined,funding_verified:true,paidReceipt:{amount:x.total,currency:x.token_symbol},changed:now()}})
        return true
      })
      if(!applied||late)return
      o={...o,state:'paid',funding_verified:true}
    }
    if(o.state==='paid'){
      if(this.env.GIFT_SIMULATION_ENABLED!=='true'||Date.parse(invoice.expires_at)<=now()+60000){await this.change(o,'paid','manual_review',{case_reason:'SUPPLIER_WINDOW_CLOSED'});return}
      // Before the one possible broadcast, mark the ambiguous state durably.
      if(!await this.change(o,'paid','settling',{settlementAttempted:true}))return
      try{
        await this.call('settle',{order_id:o.order_id,invoice})
      }catch{/* A timeout is indistinguishable from broadcast success. Never retry. */}
      o={...o,state:'settling',changed:now()}
    }
    if(o.state==='settling'||(o.state==='manual_review'&&o.reconcile_stage==='settling')){
      const waiting=o.state==='settling'
      const timeout=waiting&&now()-o.changed>=SIM_RECONCILIATION_TIMEOUT
      let x:{state:string,invoice_id:string,line_id:string,amount:string,chain_id:string,token_address:string,address:string,final:boolean}
      try{x=await this.call('settlement_status',{order_id:o.order_id,invoice_id:invoice.invoice_id})}
      catch{if(timeout)await this.change(o,'settling','manual_review',{case_reason:'SETTLEMENT_STATUS_TIMEOUT',reconcile_stage:'settling'});return}
      if(x.state==='pending'||x.state==='unknown'){
        if(timeout)await this.change(o,'settling','manual_review',{case_reason:'SETTLEMENT_OUTCOME_UNKNOWN',reconcile_stage:'settling'})
        return
      }
      if(x.state!=='paid'||x.invoice_id!==invoice.invoice_id||x.line_id!==invoice.line_id||x.amount!==invoice.amount||x.chain_id!==invoice.chain_id||x.token_address!==invoice.token_address||x.address!==invoice.address||x.final!==true){
        if(waiting)await this.change(o,'settling','manual_review',{case_reason:'SUPPLIER_SETTLEMENT_EVIDENCE_MISMATCH',reconcile_stage:'settling'})
        return
      }
      if(!await this.change(o,o.state,'supplier_paid',{case_reason:undefined,reconcile_stage:undefined}))return
      o={...o,state:'supplier_paid',changed:now(),case_reason:undefined,reconcile_stage:undefined}
    }
    if(o.state==='supplier_paid'||(o.state==='manual_review'&&o.reconcile_stage==='delivery')){
      const waiting=o.state==='supplier_paid'
      const timeout=waiting&&now()-o.changed>=SIM_RECONCILIATION_TIMEOUT
      try{
        const result=await this.call<{invoice_id:string,line_id:string,content?:string}>('delivery',{order_id:o.order_id,invoice_id:invoice.invoice_id,line_id:invoice.line_id})
        if(result.invoice_id!==invoice.invoice_id||result.line_id!==invoice.line_id){
          if(waiting)await this.change(o,'supplier_paid','manual_review',{case_reason:'DELIVERY_LINE_MISMATCH',reconcile_stage:'delivery'})
          return
        }
        if(typeof result.content!=='string'||!result.content||result.content.length>8192){
          if(timeout)await this.change(o,'supplier_paid','manual_review',{case_reason:'DELIVERY_TIMEOUT',reconcile_stage:'delivery'})
          return
        }
        const iv=crypto.getRandomValues(new Uint8Array(12))
        const cipher=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:new TextEncoder().encode(o.order_id)},await this.contentKey(),new TextEncoder().encode(result.content))
        await this.change(o,o.state,'ready',{delivery:{iv:[...iv],cipher:[...new Uint8Array(cipher)]},claim_until:now()+7*86400000,case_reason:undefined,reconcile_stage:undefined})
      }catch{
        if(timeout)await this.change(o,'supplier_paid','manual_review',{case_reason:'DELIVERY_STATUS_TIMEOUT',reconcile_stage:'delivery'})
      }
    }
  }
  /** Simulation-only finance claim. Not an HTTP route, no refund execution. */
  async beginSimulatedRefundReview(orderId:string){
    if(giftMode(this.env)!=='simulation')return false
    const o=await this.store.get<Order>('o:'+orderId)
    if(!o?.invoice||!o.funding_verified||o.settlementAttempted||!['paid','manual_review'].includes(o.state))return false
    const evidence=await this.call<{state:string,invoice_id:string,line_id:string,final:boolean}>('settlement_status',{order_id:o.order_id,invoice_id:o.invoice.invoice_id})
    if(evidence.state!=='expired_unpaid'||evidence.final!==true||evidence.invoice_id!==o.invoice.invoice_id||evidence.line_id!==o.invoice.line_id)return false
    return this.store.transaction(async tx=>{
      const current=await tx.get<Order>('o:'+orderId)
      if(!current?.funding_verified||current.settlementAttempted||!['paid','manual_review'].includes(current.state))return false
      await tx.put('o:'+orderId,{...current,state:'refund_review',case_reason:'VERIFIED_UNPAID_INVOICE_REFUND_REVIEW',changed:now()})
      return true
    })
  }
  private async reveal(o:Order,b:Record<string,unknown>,origin:string,ack=false){
    if(o.claim_mode==='passkey'||!this.env.GIFT_CLAIM_ORIGIN||origin!==this.env.GIFT_CLAIM_ORIGIN||typeof b.claim_secret!=='string'||typeof b.csrf!=='string'||typeof b.receipt_id!=='string'||!uuid.test(b.receipt_id)||await hash(b.claim_secret)!==o.pair.claim_hash||await hash(b.csrf)!==o.pair.csrf_hash)return err('NOT_FOUND',404)
    const receiptHash=await hash(b.receipt_id)
    try{
      const delivery=await this.store.transaction(async tx=>{
        const current=await tx.get<Order>('o:'+o.order_id)
        if(!current||!['ready','claimed'].includes(current.state))return null
        if(current.claim_receipt_hash&&current.claim_receipt_hash!==receiptHash)return null
        if(ack){
          if(current.state!=='claimed'||current.claim_receipt_hash!==receiptHash)return null
          if(current.claim_acknowledged)return 'acknowledged'
          if(!current.delivery||!current.claim_until||current.claim_until<=now())return null
          await tx.put('o:'+o.order_id,{...current,delivery:undefined,claim_acknowledged:true,changed:now()})
          return 'acknowledged'
        }
        if(!current.delivery||!current.claim_until||current.claim_until<=now()||current.claim_acknowledged)return null
        if(current.state==='ready')await tx.put('o:'+o.order_id,{...current,state:'claimed',claim_receipt_hash:receiptHash,changed:now()})
        return current.delivery
      })
      if(delivery==='acknowledged')return json({acknowledged:true})
      if(!delivery)return err('NOT_CLAIMABLE')
      // Delivery remains encrypted until the exact browser receipt is ACKed.
      // Retrying this local decrypt never calls the simulator/provider.
      const content=await crypto.subtle.decrypt({name:'AES-GCM',iv:new Uint8Array(delivery.iv),additionalData:new TextEncoder().encode(o.order_id)},await this.contentKey(),new Uint8Array(delivery.cipher))
      const text=new TextDecoder().decode(content)
      if(!o.pilot)return json({content:text})
      // Pilot: only the redemption fields that exist (code, pin, https url).
      const d=JSON.parse(text) as {code?:string,pin?:string,url?:string}
      return json({...typeof d.code==='string'&&{code:d.code},...typeof d.pin==='string'&&{pin:d.pin},...typeof d.url==='string'&&d.url.startsWith('https://')&&{url:d.url}})
    }catch{return err('NOT_CLAIMABLE')}
  }
  async alarm(){
    const mode=giftMode(this.env)
    if(!mode||!await this.checkMode(mode))return
    try{
      const snapshot=await this.store.get<Region[]>('snapshot')
      const refresh=await this.store.get<number>('refresh')??0
      const version=liveCatalog(mode)?this.catalogVersion():''
      const versionOk=!liveCatalog(mode)||await this.store.get('snapshot-version')===version
      if(refresh<=now()||!versionOk){
        const regions:Region[]=[]
        for(const r of this.catalogRegions()){
          const live=await this.live(r,true),old=versionOk?snapshot?.find(x=>x.billing_country===r[0]):undefined
          regions.push(live.status==='unknown'&&old&&(!live.updated_at||Date.parse(old.updated_at??'')>Date.parse(live.updated_at))?{...old,status:'unknown'}:live)
        }
        if(liveCatalog(mode)&&(giftMode(this.env)!==mode||this.catalogVersion()!==version))return
        const failed=liveCatalog(mode)&&regions.some(r=>r.status==='unknown')
        const previousFailures=versionOk?(await this.store.get<number>('catalog-refresh-failures')??0):0
        const failures=failed?previousFailures+1:0
        const next=now()+(failed?Math.min(READONLY_RETRY_MAX,READONLY_RETRY_MIN*2**Math.min(failures-1,16)):WEEK)
        const published=liveCatalog(mode)?regions.map(r=>r.status==='unsupported'?r:{...r,next_refresh_at:new Date(next).toISOString()}):regions
        await this.store.put({snapshot:published,refresh:next,'snapshot-version':version,'catalog-refresh-failures':failures})
      }
      if(mode==='readonly-catalog')return // no order, settlement or delivery reads in catalog mode
      // Simulation: its single order. Pilot: bounded batch of open orders.
      let ids:string[]
      if(mode==='pilot'){
        // P1-D: persistent round-robin cursor over orders that need work, so
        // no order with pending work can be starved by newer or ready ones.
        const all=await this.store.get<string[]>('pilot-orders')??[],work:string[]=[]
        for(const oid of all){const o=await this.store.get<Order>('o:'+oid);if(o&&this.pilotNeedsWork(o))work.push(oid)}
        const cursor=(await this.store.get<number>('pilot-cursor')??0)%Math.max(work.length,1)
        ids=[...work.slice(cursor),...work.slice(0,cursor)].slice(0,PILOT_ALARM_BATCH)
        await this.store.put('pilot-cursor',cursor+ids.length)
      }else ids=[await this.store.get<string>('pilot')].filter((x):x is string=>!!x)
      for(const oid of ids){
        const o=await this.store.get<Order>('o:'+oid)
        if(o){
          if(['cancelled','closed','refund_review'].includes(o.state)||(o.state==='claimed'&&!o.delivery)||(o.state==='manual_review'&&!o.reconcile_stage))continue
          if(o.pilot&&!this.pilotNeedsWork(o))continue
          try{
          if(o.pilot&&(o.state==='invoice_created'||o.state==='manual_review'))await this.advancePilot(o)
          else if(['opening','invoice_created'].includes(o.state)&&now()-o.changed>120000){
            if(!await this.releaseBeforeInvoice(o,'PRE_INVOICE_TIMEOUT'))await this.change(o,o.state,'manual_review',{case_reason:o.state==='opening'?'INVOICE_OUTCOME_UNKNOWN':'PAYMENT_OPEN_OUTCOME_UNKNOWN'})
          }
          else if((o.state==='ready'||o.state==='claimed')&&o.delivery&&o.claim_until&&now()>=o.claim_until)await this.change(o,o.state,o.state==='ready'?'manual_review':'claimed',{delivery:undefined,case_reason:o.state==='ready'?'UNCLAIMED_CONTENT_EXPIRED':undefined})
          else await this.advance(o)
          }catch{/* One order's failure does not stop the others. */}
        }
      }
      // Purchase API orders (settlement 'funder'): their own bounded batch.
      if(mode==='pilot')await this.purchase().alarm().catch(()=>{})
    }catch{/* Reconcile later without disclosing upstream data. */}
    finally{await this.store.setAlarm(mode==='readonly-catalog'?Math.max(now()+1000,await this.store.get<number>('refresh')??now()+WEEK):now()+60000)}
  }
  private purchaseInstance?:PurchaseLedger
  /** Purchase API (purchase-api.ts) on this same order ledger. */
  private purchase():PurchaseLedger{
    return this.purchaseInstance??=new PurchaseLedger({
      store:this.store,env:this.env,
      authorizedBinding:(o,publicPurchase)=>this.authorizedBinding(o,publicPurchase),
      slotFull:tx=>this.slotFull(tx),
      releaseSlot:(tx,id)=>this.releaseSlot(tx,id),
      supplier:()=>this.supplier(),
      contentKey:()=>this.contentKey(),
    })
  }
  async fetch(req:Request){
    if(this.egressProbe)return answerProbe(req,this.env.BITREFILL_API_KEY)
    try{
      // Managed-invoice check / attest for the public create-invoice and the
      // funder settle path: a header no HTTP route forwards, answered from
      // this ledger whatever the current mode, so paid orders keep settling.
      if(req.headers.has(MANAGED_INTERNAL_HEADER))return await this.purchase().internal(req)
      const mode=giftMode(this.env)
      if(!mode||!await this.checkMode(mode,true))return err('NOT_FOUND',404)
      const ppath=new URL(req.url).pathname
      if(ppath.startsWith('/__purchase/')){
        // Only purchase-route.ts sets this header (giftRoute builds its own headers).
        if(mode!=='pilot'||req.headers.get('x-purchase-api')!=='1')return err('NOT_FOUND',404)
        return await this.purchase().handle(req,ppath.slice('/__purchase'.length))
      }
      const url=new URL(req.url),path=url.pathname,session=req.headers.get('x-owner')??'',origin=req.headers.get('x-origin')??'',claim=req.headers.get('x-claim')==='true',walletActor=req.headers.get('x-wallet-actor')==='true',wallet=req.headers.get('x-wallet')??''
      let owner=session
      if(path==='/refresh'&&req.method==='POST'&&req.headers.get('x-internal-schedule')==='1'){if((await this.store.getAlarm())===null||(liveCatalog(mode)&&await this.store.get('snapshot-version')!==this.catalogVersion()))await this.store.setAlarm(now()+1000);return json({scheduled:true})}
      if(owner){
        const jti=req.headers.get('x-jti')??'',exp=Number(req.headers.get('x-exp'))
        const consumed=await this.store.transaction(async tx=>{
          if(!jti||!Number.isFinite(exp)||exp<Math.floor(now()/1000)||await tx.get('jti:'+jti))return false
          await tx.put('jti:'+jti,exp+5)
          return true
        })
        if(!consumed)return err('NOT_FOUND',404)
      }
      // Pilot: a present wallet claim must match the owner's permanently
      // bound wallet hash; allowlist eligibility is checked per purchase step.
      if(mode==='pilot'&&owner&&wallet&&!claim){
        const pinned=await this.store.get<string>('owner-wallet:'+session)
        if(pinned&&pinned!==wallet&&!walletActor)return err('NOT_FOUND',404)
      }
      const operator=req.headers.get('x-operator-id')
      if(path==='/operator/passkey-claim-status'){
        if(!operator||owner||req.method!=='POST')return err('NOT_FOUND',404)
        const jti=req.headers.get('x-jti')??'',exp=Number(req.headers.get('x-exp'))
        const consumed=await this.store.transaction(async tx=>{
          if(!jti||!Number.isFinite(exp)||exp<Math.floor(now()/1000)||await tx.get('jti:'+jti))return false
          await tx.put('jti:'+jti,exp+5);return true
        })
        return consumed?this.passkeyClaimStatus():err('NOT_FOUND',404)
      }
      // Passkey claim identity: only the three dedicated handlers, never any
      // legacy claim, order, pairing or buyer path.
      if(req.headers.get('x-claim-passkey')==='true'){
        const m=path.match(/^\/claim-passkey\/([a-f0-9-]{36})\/(challenge|reveal|ack)$/)
        if(mode!=='pilot'||!owner||claim||walletActor||wallet||!m||req.method!=='POST')return err('NOT_FOUND',404)
        const pb=await req.json().catch(()=>null) as Record<string,unknown>|null
        if(!pb||typeof pb!=='object'||Array.isArray(pb))return err('NOT_FOUND',404)
        return this.passkeyClaim(m[1],m[2],pb,owner)
      }
      if(path==='/operator/resolve'){
        // Only giftRoute sets x-operator-id, after verifying the operator token.
        if(!operator||owner||req.method!=='POST')return err('NOT_FOUND',404)
        const jti=req.headers.get('x-jti')??'',exp=Number(req.headers.get('x-exp'))
        const consumed=await this.store.transaction(async tx=>{
          if(!jti||!Number.isFinite(exp)||exp<Math.floor(now()/1000)||await tx.get('jti:'+jti))return false
          await tx.put('jti:'+jti,exp+5);return true
        })
        if(!consumed)return err('NOT_FOUND',404)
        const ob=await req.json().catch(()=>null) as Record<string,unknown>|null
        if(!ob||typeof ob!=='object'||Array.isArray(ob))return err('INVALID_RESOLUTION',400)
        return this.operatorResolve(operator,ob)
      }
      if(mode==='readonly-catalog'){
        // Explicit allowlist: this mode cannot enter any quote, order, pay,
        // wallet-payment, reveal, refund or settlement path.
        const allowed=(path==='/catalog/NETFLIX'&&req.method==='GET')||
          (path==='/wallet/status'&&req.method==='GET')||
          (['/wallet/challenge','/wallet/bind','/wallet/disconnect'].includes(path)&&req.method==='POST')
        if(!allowed){
          const active=await this.store.get<Binding>('wallet:'+session)
          return session&&!claim&&!walletActor&&activeBinding(active,this.env)&&['/quotes','/orders'].includes(path)&&req.method==='POST'?err('PRICE_NOT_LOCKED',503):err('NOT_FOUND',404)
        }
      }
      if(path==='/catalog/NETFLIX'&&req.method==='GET'){
        const active=await this.authorizedBinding(session)
        if(!session||claim||walletActor||!active)return err('NOT_FOUND',404)
        return this.catalog(url.searchParams.get('billing_country'))
      }
      const publicPay=path.match(/^\/pay\/([a-f0-9-]{36})$/)
      if(publicPay){
        const oid=await this.store.get<string>('pay:'+publicPay[1])
        const o=oid?await this.store.get<Order>('o:'+oid):null
        if(o?.pilot&&o.payment&&mode==='pilot'&&req.method==='GET'){
          // Ordinary payment link for the buyer or a proxy payer: the exact
          // deposit, amount, asset, network and deadline, only while payable.
          const payable=o.state==='awaiting_payment'&&Date.parse(o.payment.expires_at)>now()&&!!o.payment.deposit
          const d=o.payment.deposit
          const view={state:o.state,payable,...payable&&d&&{total:o.payment.total,token_symbol:o.payment.token_symbol,chain_id:o.payment.chain_id,network:o.payment.chain_id==='8453'?'Base':'Stellar',deposit_address:d.address,...d.memo&&{memo:d.memo},expires_at:o.payment.expires_at}}
          if(req.headers.get('accept')?.includes('application/json'))return json(view)
          const content=pilotPayHtml(payable&&d?{total:o.payment.total,network:o.payment.chain_id==='8453'?'Base':'Stellar',address:d.address,memo:d.memo,expires:o.payment.expires_at}:null)
          return new Response(content,{headers:{'content-type':'text/html; charset=utf-8','cache-control':'private, no-store','content-security-policy':"default-src 'none'; style-src '"+PAY_PAGE_STYLE_HASH+"'; frame-ancestors 'none'; base-uri 'none'",'referrer-policy':'no-referrer'}})
        }
        if(!o?.payment||mode!=='simulation'||!this.env.GIFT_SIM_PAYMENT_ORIGIN)return err('NOT_FOUND',404)
        if(req.method==='POST'){
          if(origin!==this.env.GIFT_SIM_PAYMENT_ORIGIN||o.state!=='awaiting_payment'||Date.parse(o.payment.expires_at)<=now())return err('NOT_PAYABLE')
          const reserved=await this.store.transaction(async tx=>{
            const current=await tx.get<Order>('o:'+o.order_id)
            if(!current||current.state!=='awaiting_payment'||current.fundingSubmission)return false
            await tx.put('o:'+o.order_id,{...current,fundingSubmission:'public'})
            return true
          })
          if(!reserved)return err('PAYMENT_ALREADY_SUBMITTED')
          // P2: an adapter failure here is an unknown payment outcome, not a bad request.
          try{await this.call('simulate_payment',{order_id:o.order_id,payment_id:o.payment.payment_id})}
          catch{return err('PAYMENT_OUTCOME_UNKNOWN',503)}
          await this.advance(o)
          if(req.headers.get('accept')?.includes('application/json'))return json({state:(await this.store.get<Order>('o:'+o.order_id))?.state})
          return new Response(null,{status:303,headers:{location:this.env.GIFT_SIM_PAYMENT_ORIGIN+PREFIX+path,'cache-control':'no-store'}})
        }
        if(req.method==='GET'){
          if(req.headers.get('accept')?.includes('application/json'))return json({simulation:true,state:o.state,total:o.q.total,chain_id:o.method.chain_id,token_symbol:o.method.token_symbol,expires_at:o.payment.expires_at})
          // Only fixed text and validated numeric/canonical method data; no owner, invoice ID or claim material.
          const payable=o.state==='awaiting_payment'&&Date.parse(o.payment.expires_at)>now()
          const content='<!doctype html><meta charset=utf-8><title>Simulation payment</title><h1>Simulation only, no real funds</h1><p>'+o.q.total+' USDC</p>'+ (payable?'<form method="post"><button>Simulate payment</button></form>':'<p>This simulated payment is no longer pending.</p>')
          return new Response(content,{headers:{'content-type':'text/html; charset=utf-8','cache-control':'private, no-store','content-security-policy':"default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",'referrer-policy':'same-origin'}})
        }
      }
      if(!owner)return err('NOT_FOUND',404)
      const b:Record<string,unknown>=req.method==='POST'?await req.json():{}
      if(!b||typeof b!=='object'||Array.isArray(b))return err('INVALID_BODY',400)
      if(walletActor){
        const route=path.match(/^\/wallet-payment\/([a-f0-9-]{36})\/(challenge|view|submit)$/)
        if(!route||req.method!=='POST')return err('NOT_FOUND',404)
        return this.walletPayment(route[1],wallet,session,route[2],b)
      }
      if(!claim&&!walletActor&&path==='/wallet/bind-verified'&&req.method==='POST'){
        const ref=b.authority_ref
        if((mode!=='simulation'&&mode!=='pilot')||Object.keys(b).length!==1||!validAuthority(ref)||wallet!==this.walletFor(ref)||
          (!allowlisted(this.env,wallet)&&!(mode==='pilot'&&publicGiftOrders(this.env)&&!!passkeyClaimConfig(this.env)))||
          !await this.authorityActive(ref))return err('NOT_FOUND',404)
        const bound=await this.store.transaction(async tx=>{
          // Pilot: the owner (stable sub derived from the wallet hash by the
          // Landing BFF) is pinned to exactly one wallet hash for ever.
          if(mode==='pilot'){
            const pinned=await tx.get<string>('owner-wallet:'+session)
            if(pinned&&pinned!==ref.wallet_hash)return false
            if(!pinned)await tx.put('owner-wallet:'+session,ref.wallet_hash)
          }
          const previous=await tx.get<Binding>('wallet:'+session)
          if(previous?.authority&&previous.generation===ref.generation&&previous.authority.sid===ref.sid&&previous.authority.wallet_hash===ref.wallet_hash&&activeBinding(previous,this.env))return true
          if(previous&&!previous.authority)return false
          await tx.put('wallet:'+session,{wallet,generation:ref.generation,expires:now()+15*60000,authority:ref})
          return true
        })
        if(!bound)return err('NOT_FOUND',404)
        if(mode==='pilot')return json({eligible:true,wallet_connected:true,...await this.pilotHomeStatus(session)})
        const oid=await this.store.get<string>('pilot'),order=oid?await this.store.get<Order>('o:'+oid):null
        return json({eligible:true,wallet_connected:true,...order?.owner===session&&{order_id:oid}})
      }
      // Pilot accepts only verified source-session binding, never local challenge binding.
      if(mode==='pilot'&&!claim&&(path==='/wallet/challenge'||path==='/wallet/bind'))return err('NOT_FOUND',404)
      if(!claim&&path==='/wallet/challenge'&&req.method==='POST'){
        const previous=await this.store.get<Binding>('wallet:'+session)
        if(previous?.authority)return err('NOT_FOUND',404)
        const challenge=walletChallenge(),expires=now()+300000,generation=id()
        await this.store.transaction(async tx=>{
          await tx.delete('wallet:'+session)
          await tx.put('challenge:'+session,{challenge,expires,generation})
        })
        return json({challenge,expires_at:new Date(expires).toISOString(),generation})
      }
      if(!claim&&path==='/wallet/bind'&&req.method==='POST'){
        const bound=await this.store.transaction(async tx=>{
          const c=await tx.get<{challenge:string,expires:number,generation:string}>('challenge:'+session)
          if(!wallet||wallet.startsWith('verified-sim:')||!c||c.expires<=now()||b.challenge!==c.challenge)return false
          await tx.delete('challenge:'+session)
          await tx.put('wallet:'+session,{wallet,generation:c.generation,expires:now()+15*60000})
          return true
        })
        return bound?json({eligible:true,wallet_connected:true}):err('NOT_FOUND',404)
      }
      if(!claim&&path==='/wallet/disconnect'&&req.method==='POST'){
        await this.store.transaction(async tx=>{await tx.delete('wallet:'+session);await tx.delete('challenge:'+session)})
        return json({eligible:false,wallet_connected:false})
      }
      if(!claim&&path==='/wallet/status'&&req.method==='GET'){
        const active=await this.store.get<Binding>('wallet:'+session)
        const eligible=!!await this.authorizedBinding(session)
        if(mode==='pilot')return json({eligible,wallet_connected:!!active,generation:active?.generation,...await this.pilotHomeStatus(owner)})
        const oid=await this.store.get<string>('pilot')
        const order=oid?await this.store.get<Order>('o:'+oid):null
        return json({eligible,wallet_connected:!!active,generation:active?.generation,...order?.owner===owner&&{order_id:oid}})
      }
      const start=path.match(/^\/quotes\/([^/]+)\/pair\/start$/)
      if(start&&req.method==='POST'&&claim){
        if(this.env.GIFT_NEW_ORDERS_PAUSED==='true')return err('ENTRY_PAUSED',503)
        if(!this.env.GIFT_CLAIM_ORIGIN||origin!==this.env.GIFT_CLAIM_ORIGIN||![b.challenge_hash,b.claim_hash,b.csrf_hash].every(x=>typeof x==='string'&&digest.test(x)))return err('INVALID_PAIR',403)
        // Resolve the quote and its buyer before writing anything: an unknown
        // or expired quote, or a buyer no longer eligible (allowlist + session
        // authority), writes no pairing. approve/confirm re-check independently.
        const pq=await this.store.get<Quote>('q:'+start[1])
        if(!pq||Date.parse(pq.expires_at)<=now()||await this.store.get('latest:'+pq.owner)!==pq.quote_id||await this.passkeyQuoteOrder(pq.quote_id)||!await this.authorizedBinding(pq.owner))return err('NOT_FOUND',404)
        const pairing_id=id()
        await this.store.put('pair:'+pairing_id,{quote:start[1],owner:'',claim_session:session,challenge_hash:b.challenge_hash,claim_hash:b.claim_hash,csrf_hash:b.csrf_hash,expires:now()+300000,approved:false,confirmed:false})
        return json({pairing_id})
      }
      if(claim){
        const binding=await this.store.get<{owner:string,pairing_id:string}>('claim:'+session)
        if(!binding)return err('NOT_FOUND',404)
        owner=binding.owner
        if(path!=='/orders'&&!path.startsWith('/orders/')&&!await this.authorizedBinding(owner))return err('NOT_FOUND',404)
        if(path==='/orders/recover'&&req.method==='GET'){
          const oid=await this.store.get<string>('claim-latest-order:'+session),o=oid?await this.store.get<Order>('o:'+oid):null
          return o&&o.owner===owner&&o.pair.claim_session===session?json(orderView(o,this.env.GIFT_CLAIM_ORIGIN,session)):err('NOT_FOUND',404)
        }
        const view=path.match(/^\/quotes\/([^/]+)\/pair\/([^/]+)$/)
        if(view&&req.method==='GET'){
          const p=await this.store.get<Pair>('pair:'+view[2])
          const q=await this.getQuote(view[1],owner)
          return q&&p?.claim_session===session&&p.approved&&p.quote===q.quote_id&&p.expires>now()?json(quoteView(q)):err('NOT_FOUND',404)
        }
      }else if(path==='/orders'&&req.method==='GET'){
        // Status-only history; readable after eligibility is revoked (P1-3).
        const ids=(await this.store.get<string[]>('owner-orders:'+owner)??[]).slice(-20).reverse()
        const orders=[]
        for(const oid of ids){const o=await this.store.get<Order>('o:'+oid);if(o?.owner===owner)orders.push(listOrderView(o))}
        return json({orders})
      }else if(!path.startsWith('/orders/')){
        const active=await this.authorizedBinding(session)
        if(!active)return err('NOT_FOUND',404)
      }
      const key=req.headers.get('idempotency-key')??''
      if(!claim&&path==='/quotes'&&req.method==='POST')return this.quote(owner,key,b)
      if(claim&&path==='/orders'&&req.method==='POST')return this.create(owner,session,key,b)
      // In-chat confirmation and creation (new-order switch, buyer identity only).
      if(!claim&&mode==='pilot'&&req.method==='POST'&&passkeyNewOrdersEnabled(this.env)){
        const chat=path.match(/^\/quotes\/([^/]+)\/confirm-chat$/)
        if(chat)return this.confirmChat(owner,chat[1],b)
        if(path==='/orders')return this.createFromChat(owner,key,b,req.headers.get('x-claim-capability')==='passkey-v1')
      }
      const cancel=path.match(/^\/quotes\/([^/]+)\/cancel$/)
      if(cancel&&req.method==='POST'&&!claim){
        const q=await this.getQuote(cancel[1],owner)
        if(!q)return err('NOT_FOUND',404)
        await this.store.transaction(async tx=>{
          if(await tx.get('latest:'+owner)===q.quote_id)await tx.delete('latest:'+owner)
        })
        return json({cancelled:true})
      }
      const pair=path.match(/^\/quotes\/([^/]+)\/(?:pair\/(start|approve)|(confirm))$/)
      if(pair&&req.method==='POST'){
        const q=await this.getQuote(pair[1],owner)
        return q?this.pair(q,b,pair[2]??pair[3],origin,session):err('NOT_FOUND',404)
      }
      const walletReq=path.match(/^\/orders\/([^/]+)\/wallet\/request$/)
      if(walletReq&&req.method==='POST'&&!claim){
        const o=await this.store.get<Order>('o:'+walletReq[1])
        if(!o||o.owner!==owner||o.settlement==='funder')return err('NOT_FOUND',404)
        return this.requestWallet(o)
      }
      const match=path.match(/^\/orders\/([^/]+)(?:\/(reveal|ack|retry))?$/)
      if(match){
        let o=await this.store.get<Order>('o:'+match[1])
        // The legacy claim identity never reads, reveals or ACKs a Passkey-mode order.
        // Purchase API orders are served only by the /v1 purchase routes.
        if(!o||o.owner!==owner||o.settlement==='funder'||(claim&&(o.pair.claim_session!==session||o.claim_mode==='passkey')))return err('NOT_FOUND',404)
        // Pilot: authenticated owner reads also drive a bounded, idempotent poll.
        if(!match[2]&&req.method==='GET'&&mode==='pilot')o=await this.pollPilot(o)
        if((match[2]==='reveal'||match[2]==='ack')&&req.method==='POST'&&claim&&o.pair.claim_session===session)return this.reveal(o,b,origin,match[2]==='ack')
        if(match[2]==='retry'&&req.method==='POST'&&!claim){const active=await this.authorizedBinding(owner);if(!active)return err('NOT_FOUND',404);await this.advance(o);return json(orderView((await this.store.get<Order>('o:'+o.order_id))!,this.env.GIFT_CLAIM_ORIGIN))}
        if(!match[2]&&req.method==='GET')return json(buyerOrderView(o,this.env.GIFT_CLAIM_ORIGIN,claim?session:undefined))
      }
      return err('NOT_FOUND',404)
    }catch{return err('REQUEST_FAILED',400)}
  }
}

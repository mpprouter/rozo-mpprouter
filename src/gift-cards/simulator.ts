/** A hermetic simulation adapter for local acceptance. No fetch(), provider
 * accounts, private keys or token transfers. Never bind this module to a live
 * Worker. The fake invoice destination is a fixed non-funded placeholder. */
import { REGIONS } from './catalog'
import { computeServiceFeeAtomic, formatUsdcAtomic, parseUsdcAtomic } from '../routes/checkout-web-pricing'
import { BITREFILL_ACCEPTED_FEE_BPS } from '../routes/bitrefill-binding'
const fixture:Record<string,{amounts:string[],price:string}> = {
 US:{amounts:['30','60'],price:'30'}, CO:{amounts:['20000'],price:'6.66'}, BR:{amounts:['50'],price:'9.36'},
 AU:{amounts:['20'],price:'13.26'}, ZA:{amounts:['250'],price:'15.02'}, MX:{amounts:['300'],price:'16.22'},
 PL:{amounts:['80'],price:'19.75'}, SA:{amounts:['100'],price:'26.94'}, AE:{amounts:['100'],price:'27.70'},
 CH:{amounts:['40'],price:'48.58'}, GB:{amounts:['50'],price:'64.93'}, FR:{amounts:['25'],price:'27.07'},
 DE:{amounts:['25'],price:'27.07'}, ES:{amounts:['25'],price:'27.07'},
 HK:{amounts:['300'],price:'42.54'}, TR:{amounts:['75'],price:'5'}
}
type SimOrder={invoice:Record<string,unknown>,payment?:Record<string,unknown>,paid:boolean,receivedAt?:string,settled:boolean}
export function createGiftSimulator(){
 const orders=new Map<string,SimOrder>()
 const counts:Record<string,number>={}
 const methods=[{chain_id:'8453',token_symbol:'USDC'},{chain_id:'stellar',token_symbol:'USDC'}]
 const reply=(data:unknown, status=200)=>Response.json(data,{status})
 const fail=()=>reply({error:'INVALID_SIMULATION_REQUEST'},409)
 return {counts,async fetch(input:RequestInfo|URL,init?:RequestInit){
  try{
   const r=new Request(input,init),path=new URL(r.url).pathname.slice(1),b=await r.json() as Record<string,any>
   if(r.method!=='POST'||new URL(r.url).hostname!=='gift-simulator.internal')return fail()
   counts[path]=(counts[path]??0)+1
   if(path==='catalog'){
    const reg=REGIONS.find(x=>x[0]===b.country&&x[1]===b.currency&&x[2]===b.product)
    const v=reg&&fixture[reg[0]]
    if(!v||!reg)return fail()
    return reply({...b,in_stock:!['HK','TR'].includes(reg[0]),face_amounts:v.amounts,lowest_price:v.price})
   }
   if(path==='quote'){
    const reg=REGIONS.find(x=>x[0]===b.billing_country&&x[1]===b.face_currency&&x[2]===b.product)
    const v=reg&&fixture[reg[0]]
    if(!reg||!v||['HK','TR'].includes(reg[0])||!v.amounts.some(a=>parseUsdcAtomic(a)===parseUsdcAtomic(b.face_amount)))return fail()
    const supplier_price=reg[0]==='US'?b.face_amount:v.price
    return reply({supplier_price,expires_at:new Date(Date.now()+300000).toISOString(),payment_methods:methods})
   }
   const id=b.order_id
   if(typeof id!=='string'||!/^[a-f0-9-]{36}$/.test(id))return fail()
   if(path==='invoice'){
    if(orders.has(id)||b.external!==true||typeof b.quote?.supplier_price!=='string')return fail()
    const invoice={invoice_id:'sim-invoice-'+id,line_id:'sim-line-'+id,chain_id:'8453',token_address:'0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',address:'0x0000000000000000000000000000000000001234',amount:b.quote.supplier_price,expires_at:new Date(Date.now()+600000).toISOString(),external:true}
    orders.set(id,{invoice,paid:false,settled:false})
    return reply(invoice)
   }
   const o=orders.get(id)
   if(!o)return fail()
   switch(path){
    case 'intents':{
     // Same fee rule as the real flow: invoice + an accepted frozen fee
     // (0 for new quotes since 2026-12-15, 100 for older ones).
     const inv=parseUsdcAtomic(o.invoice.amount as string)
     const expected=[...BITREFILL_ACCEPTED_FEE_BPS].map(bps=>formatUsdcAtomic(inv+computeServiceFeeAtomic(inv,bps)))
     if(o.payment||typeof b.total!=='string'||!expected.includes(b.total)||!methods.some(m=>m.chain_id===b.method?.chain_id&&m.token_symbol===b.method?.token_symbol))return fail()
     const wallet_instructions=b.method.chain_id==='stellar'?{network:'simulation-stellar',asset_id:'SIM_STELLAR_USDC',beneficiary:'SIMULATED_STELLAR_BENEFICIARY',memo:'sim-'+id,amount_atoms:String(parseUsdcAtomic(b.total)*10n),network_fee:'0.00001',network_fee_asset:'XLM'}:undefined
     const payment={wallet_instructions,payment_id:'sim-payment-'+id,payment_url:'https://gift-simulator.invalid/pay/'+id,expires_at:new Date(Date.now()+200000).toISOString(),chain_id:b.method.chain_id,token_symbol:b.method.token_symbol,total:b.total}
     o.payment=payment
     return reply(payment)
    }
    case 'simulate_payment':{
     if(!o.payment||b.payment_id!==o.payment.payment_id||Date.parse(o.payment.expires_at as string)<=Date.now())return fail()
     o.paid=true
     o.receivedAt??=new Date().toISOString()
     return reply({ok:true})
    }
    case 'payin_status':return o.payment&&b.payment_id===o.payment.payment_id?reply({state:o.paid?'paid':'pending',order_id:id,payment_id:o.payment.payment_id,total:o.payment.total,chain_id:o.payment.chain_id,token_symbol:o.payment.token_symbol,final:o.paid,event_id:'sim-event-'+id,received_at:o.receivedAt}):fail()
    case 'settle':
     if(!o.paid||o.settled||JSON.stringify(b.invoice)!==JSON.stringify(o.invoice))return fail()
     o.settled=true
     return reply({ok:true})
    case 'settlement_status':return b.invoice_id===o.invoice.invoice_id?reply({...o.invoice,state:o.settled?'paid':Date.parse(o.invoice.expires_at as string)<=Date.now()?'expired_unpaid':'pending',final:o.settled||Date.parse(o.invoice.expires_at as string)<=Date.now()}):fail()
    case 'delivery':return o.settled&&b.invoice_id===o.invoice.invoice_id&&b.line_id===o.invoice.line_id?reply({invoice_id:o.invoice.invoice_id,line_id:o.invoice.line_id,content:'SIMULATED GIFT ONLY (not redeemable)'}):fail()
    default:return fail()
   }
  }catch{return fail()}
 }}
}

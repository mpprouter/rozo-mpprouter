import { createHmac } from 'node:crypto'
import { createGiftAuthorityBridge } from '../src/gift-cards/simulation-harness'
import { describe, it, expect, vi } from 'vitest'
import { GiftCardLedger, giftRoute, scheduleGiftCards } from '../src/gift-cards/ledger'
import { approvedProducts, parseProductInventory, readBitrefillInventory } from '../src/gift-cards/bitrefill-catalog'
import { hash, type GiftEnv } from '../src/gift-cards/auth'

class MemoryStore {
  data = new Map<string,any>()
  alarm:number|null=null
  tail:Promise<unknown>=Promise.resolve()
  async get(k:string){return this.data.get(k)}
  async put(k:string|Record<string,unknown>,v?:unknown){if(typeof k==='string')this.data.set(k,structuredClone(v));else for(const [key,value] of Object.entries(k))this.data.set(key,structuredClone(value))}
  async delete(k:string){return this.data.delete(k)}
  async transaction<T>(fn:(tx:MemoryStore)=>Promise<T>){const result=this.tail.then(()=>fn(this));this.tail=result.catch(()=>{});return result}
  async getAlarm(){return this.alarm}
  async setAlarm(n:number){this.alarm=n}
}
const TEST_WALLET='test-wallet'
const CLAIM='https://claim.example.invalid'
const body=(x:any)=>JSON.stringify(x)
const base64url=(x:Uint8Array)=>Buffer.from(x).toString('base64url')
async function fixture(){
  const store=new MemoryStore(),counts:Record<string,number>={},doNames:string[]=[]
  let settleUnknown=true,paid=false,delivery=false,late=false,refundEvidence=false,supplierPrice='30',inStock=true,stockHook:(()=>void)|undefined,invoiceThrows=false,holdDelivery=false
  let paymentId='', invoiceId='',lineId='',paymentChain='8453'
  const invoice={invoice_id:'invoice-'+crypto.randomUUID(),line_id:'line-'+crypto.randomUUID(),chain_id:'8453',token_address:'0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',address:'0x0000000000000000000000000000000000001234',amount:'30',expires_at:new Date(Date.now()+600000).toISOString(),external:true}
  const adapter={async fetch(url:string,init:RequestInit){
    const p=new URL(url).pathname.slice(1),b=JSON.parse(init.body as string)
    counts[p]=(counts[p]??0)+1
    switch(p){
      case 'catalog':stockHook?.();return Response.json({...b,in_stock:inStock,face_amounts:['30','60'],lowest_price:'30'})
      case 'quote':return Response.json({supplier_price:supplierPrice,expires_at:new Date(Date.now()+300000).toISOString(),payment_methods:[{chain_id:'8453',token_symbol:'USDC'},{chain_id:'stellar',token_symbol:'USDC'}]})
      case 'invoice':if(invoiceThrows)throw Error('unknown invoice outcome');invoiceId=invoice.invoice_id;lineId=invoice.line_id;return Response.json(invoice)
      case 'intents':paymentId='sim-payment';paymentChain=b.method.chain_id;return Response.json({payment_id:paymentId,payment_url:'https://gift-simulator.invalid/pay/sim-payment',expires_at:new Date(Date.now()+200000).toISOString(),chain_id:paymentChain,token_symbol:'USDC',total:'30',wallet_instructions:paymentChain==='stellar'?{network:'simulation-stellar',asset_id:'SIM_STELLAR_USDC',beneficiary:'SIMULATED_STELLAR_BENEFICIARY',memo:'sim-'+b.order_id,amount_atoms:'300000000',network_fee:'0.00001',network_fee_asset:'XLM'}:undefined})
      case 'payin_status':return Response.json({state:paid?'paid':'pending',order_id:b.order_id,payment_id:paymentId,total:'30',chain_id:paymentChain,token_symbol:'USDC',final:true,event_id:'sim-pay-event',received_at:new Date(Date.now()+(late?300000:0)).toISOString()})
      case 'simulate_payment':paid=true;return Response.json({ok:true})
      case 'settle':if(settleUnknown)throw Error('simulated timeout');return Response.json({})
      case 'settlement_status':return Response.json({...invoice,state:delivery?'paid':refundEvidence?'expired_unpaid':'unknown',final:delivery||refundEvidence})
      case 'delivery':return Response.json({invoice_id:invoiceId,line_id:lineId,content:holdDelivery?undefined:'SIMULATION-ONLY'})
      default:return new Response(null,{status:404})
    }
  }}
  const key=await crypto.subtle.generateKey('Ed25519',true,['sign','verify'])
  const walletKey=await crypto.subtle.generateKey('Ed25519',true,['sign','verify'])
  const claimKey=await crypto.subtle.generateKey('Ed25519',true,['sign','verify'])
  const env:GiftEnv={GIFT_SIMULATION_ENABLED:'true',GIFT_SIM_ADAPTER:adapter as any,GIFT_PILOT_WALLETS:TEST_WALLET,GIFT_OWNER_SALT:'s'.repeat(32),GIFT_CLAIM_ORIGIN:CLAIM,GIFT_CONTENT_KEY:Buffer.alloc(32,1).toString('base64'),
    GIFT_BUYER_PUBLIC_KEY:base64url(new Uint8Array(await crypto.subtle.exportKey('raw',key.publicKey))),GIFT_WALLET_PUBLIC_KEY:base64url(new Uint8Array(await crypto.subtle.exportKey('raw',walletKey.publicKey))),GIFT_CLAIM_PUBLIC_KEY:base64url(new Uint8Array(await crypto.subtle.exportKey('raw',claimKey.publicKey)))}
  const ledger=new GiftCardLedger({storage:store} as any,env)
  env.GIFT_CARDS={idFromName:(name:string)=>{doNames.push(name);return {}},get:()=>({fetch:(r:Request)=>ledger.fetch(r)})} as any
  async function request(path:string,{sub='browser-a-original',claim=false,walletActor=false,mode='simulation',post,idem='',wallet,anonymous=false}:{sub?:string,claim?:boolean,walletActor?:boolean,mode?:'simulation'|'readonly-catalog',post?:any,idem?:string,wallet?:string,anonymous?:boolean}={}){
    const url='https://router.example.invalid/v1/gift-cards'+path
    const method=post===undefined?'GET':'POST',raw=post===undefined?'':body(post),h=new Headers({'content-type':'application/json','idempotency-key':idem})
    if(claim)h.set('origin',CLAIM)
    if(!anonymous){
      const t=Math.floor(Date.now()/1000),payload={iss:walletActor?'rozo-wallet':claim?'rozo-claim':'rozo-checkout',aud:'gift-cards',env:mode,sub,wallet,iat:t,exp:t+60,jti:crypto.randomUUID(),method,path:'/v1/gift-cards'+path,body_sha256:await hash(raw),idempotency_key:idem}
      const p=base64url(Buffer.from(JSON.stringify({alg:'EdDSA'})))+'.'+base64url(Buffer.from(JSON.stringify(payload)))
      h.set('x-gift-buyer',p+'.'+base64url(new Uint8Array(await crypto.subtle.sign('Ed25519',walletActor?walletKey.privateKey:claim?claimKey.privateKey:key.privateKey,Buffer.from(p)))))
    }
    return giftRoute(new Request(url,{method,headers:h,...post!==undefined&&{body:raw}}),env)
  }
  return {request,counts,ledger,env,store,doNames,markPaid:()=>paid=true,markDelivery:()=>delivery=true,markLate:()=>{late=true;paid=true},markRefundEvidence:()=>refundEvidence=true,setPrice:(p:string)=>supplierPrice=p,setOutOfStock:()=>inStock=false,setStockHook:(fn:()=>void)=>stockHook=fn,setInStock:()=>inStock=true,failInvoice:()=>invoiceThrows=true,holdDelivery:()=>holdDelivery=true,releaseDelivery:()=>holdDelivery=false}
}
async function setup(f:Awaited<ReturnType<typeof fixture>>,chain_id='8453',verifiedRef?:{sid:string,wallet_hash:string,generation:string},skipConfirm=false){
  const {request}=f
  if(verifiedRef){
    expect((await request('/wallet/bind-verified',{post:{authority_ref:verifiedRef},wallet:'verified-sim:'+verifiedRef.wallet_hash})).status).toBe(200)
  }else{
    const c=await (await request('/wallet/challenge',{post:{}})).json() as any
    expect((await request('/wallet/bind',{post:{challenge:c.challenge},wallet:TEST_WALLET})).status).toBe(200)
  }
  const q=await (await request('/quotes',{post:{brand:'NETFLIX',billing_country:'US',face_currency:'USD',face_amount:'30'},idem:crypto.randomUUID()})).json() as any
  expect(q.total).toBe('30')
  const claim={claim:true,sub:'claim-a-browser-001'}
  const secret=crypto.randomUUID(),csrf=crypto.randomUUID(),challenge=crypto.randomUUID()
  const hashes={claim_hash:await hash(secret),csrf_hash:await hash(csrf),challenge_hash:await hash(challenge)}
  const pair=await (await request('/quotes/'+q.quote_id+'/pair/start',{...claim,post:hashes})).json() as any
  expect((await request('/quotes/'+q.quote_id+'/pair/approve',{post:{pairing_id:pair.pairing_id,challenge_hash:hashes.challenge_hash}})).status).toBe(200)
  const fields={version:q.version,billing_country:q.billing_country,face_currency:q.face_currency,face_amount:q.face_amount,chain_id,token_symbol:'USDC'}
  const confirmArgs={...claim,post:{...fields,pairing_id:pair.pairing_id,challenge,csrf,claim_hash:hashes.claim_hash}}
  if(skipConfirm)return {q,claim,secret,csrf,confirmArgs,args:{...claim,post:{},idem:''}}
  const c2=await (await request('/quotes/'+q.quote_id+'/confirm',confirmArgs)).json() as any
  expect((await (await request('/quotes/'+q.quote_id+'/confirm',confirmArgs)).json() as any).confirmation).toBe(c2.confirmation)
  expect(c2.confirmation).toBeTruthy()
  const args={...claim,post:{...fields,quote_id:q.quote_id,confirmation:c2.confirmation},idem:crypto.randomUUID()}
  return {q,claim,secret,csrf,args,confirmArgs}
}
describe('Netflix gift simulation',()=>{
  it('default-off and unauthorized quote/catalog cause zero upstream calls',async()=>{
    const f=await fixture()
    expect((await f.request('/quotes',{anonymous:true,post:{}})).status).toBe(404)
    for(const path of ['/catalog/NETFLIX','/catalog/NETFLIX?billing_country=US']){
      expect((await f.request(path,{anonymous:true})).status).toBe(404)
      expect((await f.request(path)).status).toBe(404)
    }
    expect(f.counts).toEqual({})
    expect(f.store.alarm).toBeNull()
    f.env.GIFT_SIMULATION_ENABLED='false'
    expect((await f.request('/catalog/NETFLIX',{anonymous:true})).status).toBe(404)
  })
  it('one invoice, one settlement despite timeout and retry; cross-owner claim denied',async()=>{
    const f=await fixture(),{request}=f
    const {claim,secret,csrf,args}=await setup(f)
    const [a,b]=await Promise.all([request('/orders',args),request('/orders',args)])
    const order=await a.json() as any
    expect((await b.json() as any).order_id).toBe(order.order_id)
    expect(f.counts.invoice).toBe(1)
    const pending=await (await request('/orders/'+order.order_id)).json() as any
    expect(pending).toMatchObject({brand:'NETFLIX',billing_country:'US',face_currency:'USD',payment_currency:'USDC',total:'30'})
    expect(pending.paid_amount).toBeUndefined()
    f.markPaid()
    await Promise.all([f.ledger.alarm(),f.ledger.alarm()])
    expect(f.counts.settle).toBe(1)
    f.markDelivery()
    await f.ledger.alarm()
    const path='/orders/'+order.order_id
    const receipt_id=crypto.randomUUID()
    expect((await request(path,{sub:'browser-b-original'})).status).toBe(404)
    expect((await request(path+'/reveal',{claim:true,sub:'claim-b-browser-001',post:{claim_secret:secret,csrf,receipt_id}})).status).toBe(404)
    const status=await (await request(path)).json() as any
    expect(status).toMatchObject({state:'ready',paid_currency:'USDC',paid_amount:'30'})
    expect(status.content).toBeUndefined()
    expect((await request('/wallet/disconnect',{post:{}})).status).toBe(200)
    const result=await request(path+'/reveal',{...claim,post:{claim_secret:secret,csrf,receipt_id}})
    expect(result.status).toBe(200)
    expect((await result.json() as any).content).toBe('SIMULATION-ONLY')
    expect((await request(path+'/reveal',{...claim,post:{claim_secret:secret,csrf,receipt_id:crypto.randomUUID()}})).status).toBe(409)
    const before=f.counts.delivery
    expect((await (await request(path+'/reveal',{...claim,post:{claim_secret:secret,csrf,receipt_id}})).json() as any).content).toBe('SIMULATION-ONLY')
    expect((await (await request(path,{...claim})).json() as any).claim_ack_pending).toBe(true)
    expect((await request(path+'/ack',{claim:true,sub:'claim-b-browser-001',post:{claim_secret:secret,csrf,receipt_id}})).status).toBe(404)
    expect((await (await request(path+'/ack',{...claim,post:{claim_secret:secret,csrf,receipt_id}})).json() as any).acknowledged).toBe(true)
    expect((await (await request(path+'/ack',{...claim,post:{claim_secret:secret,csrf,receipt_id}})).json() as any).acknowledged).toBe(true)
    expect((await request(path+'/reveal',{...claim,post:{claim_secret:secret,csrf,receipt_id}})).status).toBe(409)
    expect(f.counts.delivery).toBe(before)
    expect((await (await request(path,{...claim})).json() as any).claim_ack_pending).toBe(false)
  })
  it('disconnect after confirmation blocks create; no new invoice',async()=>{
    const f=await fixture(),{args}=await setup(f)
    await f.request('/wallet/disconnect',{post:{}})
    expect((await f.request('/orders',args)).status).toBe(404)
    expect(f.counts.invoice).toBeUndefined()
  })
})

it('public simulated payment reveals no ownership, no secret; buyer B can pay',async()=>{
  const f=await fixture()
  f.env.GIFT_SIM_PAYMENT_ORIGIN='https://router.example.invalid'
  const {args}=await setup(f)
  const result=await (await f.request('/orders',args)).json() as any
  const pay=new URL(result.payment_url)
  const r=await giftRoute(new Request(pay,{headers:{accept:'application/json'}}),f.env)
  const view=await r.json() as any
  expect(view.total).toBe('30')
  expect(view.simulation).toBe(true)
  expect(view.order_id).toBeUndefined()
  expect(view.claim_url).toBeUndefined()
  expect(view.funding_verified).toBeUndefined()
  expect((await giftRoute(new Request(pay,{method:'POST',headers:{origin:'https://other.invalid'}}),f.env)).status).toBe(409)
  const paid=await giftRoute(new Request(pay,{method:'POST',headers:{origin:pay.origin,accept:'application/json'}}),f.env)
  expect(paid.status).toBe(200)
  expect(f.counts.simulate_payment).toBe(1)
})
it('same order wallet proof is scoped to fresh read/approve; one funding submission',async()=>{
  const f=await fixture(),{request}=f
  f.env.GIFT_SIM_PAYMENT_ORIGIN='https://router.example.invalid'
  const {args}=await setup(f,'stellar')
  const order=await (await request('/orders',args)).json() as any
  expect(order.wallet_available).toBe(true)
  const requestId=(await (await request('/orders/'+order.order_id+'/wallet/request',{post:{}})).json() as any).request_id
  const path='/wallet-payment/'+requestId
  const walletActor={walletActor:true,sub:'wallet-browser-session'}
  const challenge=async(purpose:string,sub?:string)=>(await (await request(path+'/challenge',{...walletActor,...sub&&{sub},post:{purpose}})).json() as any).challenge
  const c=await challenge('read')
  expect(Buffer.from(c,'base64url').subarray(0,22).toString()).toBe('rozo-gift-pay-read-v1:')
  expect((await request(path+'/view',{...walletActor,sub:'wallet-browser-wrong',wallet:TEST_WALLET,post:{challenge:c}})).status).toBe(404)
  const snapshot=await (await request(path+'/view',{...walletActor,wallet:TEST_WALLET,post:{challenge:c}})).json() as any
  expect(snapshot.total).toBe('30')
  expect(snapshot.asset_id).toBe('SIM_STELLAR_USDC')
  expect(snapshot.amount_atoms).toBe('300000000')
  expect((await request(path+'/view',{...walletActor,wallet:TEST_WALLET,post:{challenge:c}})).status).toBe(404)
  const a=await challenge('approve')
  const post={challenge:a,snapshot_id:snapshot.snapshot_id,approved:true}
  const [one,two]=await Promise.all([request(path+'/submit',{...walletActor,wallet:TEST_WALLET,post}),request(path+'/submit',{...walletActor,wallet:TEST_WALLET,post})])
  expect([one.status,two.status].sort()).toEqual([200,404])
  expect(f.counts.simulate_payment).toBe(1)
  expect(f.counts.settle).toBe(1)
  const status=await (await request('/orders/'+order.order_id)).json() as any
  expect(status.state).toBe('settling')
  expect(status.wallet_available).toBe(false)
  expect((await giftRoute(new Request(order.payment_url,{method:'POST',headers:{origin:'https://router.example.invalid'}}),f.env)).status).toBe(409)
})
it('ordinary payment wins over already-open wallet approval, with no second debit',async()=>{
  const f=await fixture(),{request}=f
  f.env.GIFT_SIM_PAYMENT_ORIGIN='https://router.example.invalid'
  const {args}=await setup(f,'stellar')
  const order=await (await request('/orders',args)).json() as any
  const requestId=(await (await request('/orders/'+order.order_id+'/wallet/request',{post:{}})).json() as any).request_id
  const path='/wallet-payment/'+requestId
  const actor={walletActor:true,sub:'wallet-browser-session'}
  const c=(await (await request(path+'/challenge',{...actor,post:{purpose:'read'}})).json() as any).challenge
  const snapshot=await (await request(path+'/view',{...actor,wallet:TEST_WALLET,post:{challenge:c}})).json() as any
  const a=(await (await request(path+'/challenge',{...actor,post:{purpose:'approve'}})).json() as any).challenge
  await giftRoute(new Request(order.payment_url,{method:'POST',headers:{origin:'https://router.example.invalid'}}),f.env)
  const r=await request(path+'/submit',{...actor,wallet:TEST_WALLET,post:{challenge:a,snapshot_id:snapshot.snapshot_id,approved:true}})
  expect((await r.json() as any).already_submitted).toBe(true)
  expect(f.counts.simulate_payment).toBe(1)
  expect(f.counts.settle).toBe(1)
})
it('wallet approval revoked by disconnect and wrong snapshot cannot submit',async()=>{
  const f=await fixture(),{request}=f
  const {args}=await setup(f,'stellar')
  const order=await (await request('/orders',args)).json() as any
  const requestId=(await (await request('/orders/'+order.order_id+'/wallet/request',{post:{}})).json() as any).request_id
  const path='/wallet-payment/'+requestId
  const actor={walletActor:true,sub:'wallet-browser-session'}
  const c=(await (await request(path+'/challenge',{...actor,post:{purpose:'read'}})).json() as any).challenge
  const snapshot=await (await request(path+'/view',{...actor,wallet:TEST_WALLET,post:{challenge:c}})).json() as any
  const a=(await (await request(path+'/challenge',{...actor,post:{purpose:'approve'}})).json() as any).challenge
  expect((await request(path+'/submit',{...actor,wallet:TEST_WALLET,post:{challenge:a,snapshot_id:crypto.randomUUID(),approved:true}})).status).toBe(403)
  await request('/wallet/disconnect',{post:{}})
  expect((await request(path+'/submit',{...actor,wallet:TEST_WALLET,post:{challenge:a,snapshot_id:snapshot.snapshot_id,approved:true}})).status).toBe(404)
  expect(f.counts.simulate_payment).toBeUndefined()
})

it('late final funding freezes procurement, then only verified unpaid invoice admits refund review',async()=>{
  const f=await fixture(),{request}=f
  const {args}=await setup(f)
  const order=await (await request('/orders',args)).json() as any
  f.markLate()
  await f.ledger.alarm()
  const lateStatus=await (await request('/orders/'+order.order_id)).json() as any
  expect(lateStatus.state).toBe('manual_review')
  expect(lateStatus.funding_verified).toBe(true)
  expect(f.counts.settle).toBeUndefined()
  expect(await f.ledger.beginSimulatedRefundReview(order.order_id)).toBe(false)
  f.markRefundEvidence()
  const [x,y]=await Promise.all([f.ledger.beginSimulatedRefundReview(order.order_id),f.ledger.beginSimulatedRefundReview(order.order_id)])
  expect([x,y].sort()).toEqual([false,true])
  await f.ledger.alarm()
  expect((await (await request('/orders/'+order.order_id)).json() as any).state).toBe('refund_review')
  expect(f.counts.settle).toBeUndefined()
})
it('unknown settlement freezes refunds even if an adapter later reports unpaid',async()=>{
  const f=await fixture()
  const {args}=await setup(f)
  const order=await (await f.request('/orders',args)).json() as any
  f.markPaid()
  await f.ledger.alarm()
  expect(f.counts.settle).toBe(1)
  f.markRefundEvidence()
  expect(await f.ledger.beginSimulatedRefundReview(order.order_id)).toBe(false)
  expect(f.counts.settle).toBe(1)
})
it('stock and inclusive exact fee cap are evaluated after wallet authorization',async()=>{
  const f=await fixture(),{request}=f
  const c=await (await request('/wallet/challenge',{post:{}})).json() as any
  await request('/wallet/bind',{post:{challenge:c.challenge},wallet:TEST_WALLET})
  const quote=(billing_country='US',face_currency='USD')=>request('/quotes',{post:{brand:'NETFLIX',billing_country,face_currency,face_amount:'30'},idem:crypto.randomUUID()})
  const unavailable=await quote('TH','THB')
  expect(unavailable.status).toBe(400)
  expect(f.counts).toEqual({})
  // Fee 0 since 2026-12-15: the inclusive 200.00 cap is on the supplier price.
  f.setPrice('200')
  expect((await (await quote()).json() as any).total).toBe('200')
  f.setPrice('200.01')
  expect((await (await quote()).json() as any).error).toBe('LIMIT_EXCEEDED')
  f.setOutOfStock()
  expect((await (await quote()).json() as any).error).toBe('STOCK_UNAVAILABLE')
  expect(f.counts.invoice).toBeUndefined()
})

it('create reply loss recovers only on the same claim browser and does not create again',async()=>{
  const f=await fixture(),{claim,q,args}=await setup(f)
  const order=await (await f.request('/orders',args)).json() as any
  expect((await f.request('/orders/recover',{claim:true,sub:'claim-b-browser-001'})).status).toBe(404)
  await f.request('/wallet/disconnect',{post:{}})
  const recovered=await (await f.request('/orders/recover',claim)).json() as any
  expect(recovered.order_id).toBe(order.order_id)
  expect(recovered.quote_id).toBe(q.quote_id)
  expect((await (await f.request('/orders/'+order.order_id)).json() as any).quote_id).toBeUndefined()
  expect(f.counts.invoice).toBe(1)
})
it('quote expiration during live stock check never creates supplier invoice',async()=>{
  const f=await fixture(),{args}=await setup(f)
  const at=Date.now()
  f.setStockHook(()=>vi.spyOn(Date,'now').mockReturnValue(at+301000))
  try{
    const order=await (await f.request('/orders',args)).json() as any
    expect(order.state).toBe('cancelled')
    expect(order.case_reason).toBe('PRE_INVOICE_QUOTE_OR_WALLET_EXPIRED')
    expect(f.store.data.has('pilot')).toBe(false)
    expect(f.counts.invoice).toBeUndefined()
    expect(order.payment_url).toBeUndefined()
  }finally{vi.restoreAllMocks()}
})
it('unacknowledged claim expires and local ciphertext is purged',async()=>{
  const f=await fixture(),{claim,secret,csrf,args}=await setup(f)
  const order=await (await f.request('/orders',args)).json() as any
  f.markPaid();f.markDelivery()
  await f.ledger.alarm()
  const path='/orders/'+order.order_id,receipt_id=crypto.randomUUID(),post={claim_secret:secret,csrf,receipt_id}
  expect((await f.request(path+'/reveal',{...claim,post})).status).toBe(200)
  const at=Date.now()
  vi.spyOn(Date,'now').mockReturnValue(at+7*86400000+1)
  try{
    await f.ledger.alarm()
    expect((f.store.data.get('o:'+order.order_id) as any).delivery).toBeUndefined()
    expect((await f.request(path+'/reveal',{...claim,post})).status).toBe(409)
  }finally{vi.restoreAllMocks()}
})

it('pre-invoice stock failure releases the simulated slot; unknown creation does not',async()=>{
  const f=await fixture(),first=await setup(f)
  f.setOutOfStock()
  const cancelled=await (await f.request('/orders',first.args)).json() as any
  expect(cancelled.state).toBe('cancelled')
  expect(cancelled.case_reason).toBe('PRE_INVOICE_STOCK_UNAVAILABLE')
  expect(f.store.data.has('pilot')).toBe(false)
  expect(f.counts.invoice).toBeUndefined()
  // The old browser can still recover its terminal, cancelled order.
  expect((await (await f.request('/orders/recover',first.claim)).json() as any).order_id).toBe(cancelled.order_id)
  f.setInStock()
  const second=await setup(f)
  f.failInvoice()
  const unknown=await (await f.request('/orders',second.args)).json() as any
  expect(unknown.state).toBe('manual_review')
  expect(unknown.case_reason).toBe('INVOICE_OUTCOME_UNKNOWN')
  expect(f.store.data.has('pilot')).toBe(true)
  expect(f.counts.invoice).toBe(1)
  const third=await setup(f)
  expect((await f.request('/orders',third.args)).status).toBe(409)
  expect(f.counts.invoice).toBe(1)
})
it('unknown settlement becomes visible manual review, then reconciles read-only',async()=>{
  const f=await fixture(),{args}=await setup(f)
  const order=await (await f.request('/orders',args)).json() as any
  f.markPaid();await f.ledger.alarm()
  const at=Date.now();vi.spyOn(Date,'now').mockReturnValue(at+15*60000+1)
  try{
    await f.ledger.alarm()
    const manual=await (await f.request('/orders/'+order.order_id)).json() as any
    expect(manual.state).toBe('manual_review')
    expect(manual.case_reason).toBe('SETTLEMENT_OUTCOME_UNKNOWN')
    expect(manual.funding_verified).toBe(true)
    expect(f.counts.settle).toBe(1)
    f.markDelivery();await f.ledger.alarm()
    const ready=await (await f.request('/orders/'+order.order_id)).json() as any
    expect(ready.state).toBe('ready')
    expect(ready.case_reason).toBeUndefined()
    expect(f.counts.settle).toBe(1)
  }finally{vi.restoreAllMocks()}
})
it('supplier paid with delayed delivery becomes manual review without another purchase',async()=>{
  const f=await fixture(),{args}=await setup(f)
  const order=await (await f.request('/orders',args)).json() as any
  f.markPaid();f.markDelivery();f.holdDelivery();await f.ledger.alarm()
  const at=Date.now();vi.spyOn(Date,'now').mockReturnValue(at+15*60000+1)
  try{
    await f.ledger.alarm()
    const manual=await (await f.request('/orders/'+order.order_id)).json() as any
    expect(manual.state).toBe('manual_review')
    expect(manual.case_reason).toBe('DELIVERY_TIMEOUT')
    expect(f.counts.settle).toBe(1)
    f.releaseDelivery();await f.ledger.alarm()
    const ready=await (await f.request('/orders/'+order.order_id)).json() as any
    expect(ready.state).toBe('ready')
    expect(f.counts.settle).toBe(1)
  }finally{vi.restoreAllMocks()}
})

it('catalog requires live eligible binding for cached and region reads',async()=>{
  const f=await fixture()
  const c=await (await f.request('/wallet/challenge',{post:{}})).json() as any
  await f.request('/wallet/bind',{post:{challenge:c.challenge},wallet:TEST_WALLET})
  expect((await f.request('/catalog/NETFLIX')).status).toBe(200)
  expect(f.counts.catalog).toBeUndefined()
  expect((await f.request('/catalog/NETFLIX?billing_country=US')).status).toBe(200)
  expect(f.counts.catalog).toBe(1)
  f.env.GIFT_PILOT_WALLETS='different-test-wallet'
  expect((await f.request('/catalog/NETFLIX')).status).toBe(404)
  expect((await f.request('/catalog/NETFLIX?billing_country=US')).status).toBe(404)
  expect(f.counts.catalog).toBe(1)
  expect(f.store.alarm).toBeNull()
})
it('paused, expired or revoked binding denies create replay but not owner GET',async()=>{
  const f=await fixture(),{args}=await setup(f)
  const order=await (await f.request('/orders',args)).json() as any
  const path='/orders/'+order.order_id
  expect((await f.request('/orders',args)).status).toBe(200)
  f.env.GIFT_NEW_ORDERS_PAUSED='true'
  expect((await f.request('/orders',args)).status).toBe(409)
  expect((await f.request(path)).status).toBe(200)
  f.env.GIFT_NEW_ORDERS_PAUSED='false'
  const at=Date.now();vi.spyOn(Date,'now').mockReturnValue(at+16*60000)
  try{
    expect((await f.request('/orders',args)).status).toBe(404)
    expect((await f.request(path)).status).toBe(200)
  }finally{vi.restoreAllMocks()}
  f.env.GIFT_PILOT_WALLETS='different-test-wallet'
  expect((await f.request('/orders',args)).status).toBe(404)
  expect((await f.request(path)).status).toBe(200)
  expect(f.counts.invoice).toBe(1)
})

const approvedFixture={brand:'NETFLIX' as const,billing_country:'US',face_currency:'USD',product_id:'netflix-test-fixture-us'}
const productFixture={data:{id:approvedFixture.product_id,country_code:'US',currency:'USD',type:'gift_card',name:'Netflix test fixture',recipient_type:'none',in_stock:true,
  packages:[{package_id:'fixture-30',value:30,in_stock:true},{package_id:'fixture-60',value:'60.00',in_stock:false}],
  range:{min:35,max:50,step:5},price:'31.35',locked_quote:'not-a-trusted-provider-field'}}
it('read-only Bitrefill parser reuses draft denomination rules without inventing a locked price',()=>{
  const value=parseProductInventory(productFixture,approvedFixture)
  expect(value).toEqual({billing_country:'US',face_currency:'USD',face_amounts:['30','35'],face_range:{min:'35',max:'50',step:'5'},lowest_face_amount:'30',status:'available',price_locked:false})
  for(const patch of [
    {id:'another-sku'},{country:'GB'},{country_code:'GB'},{currency:'EUR'},{recipient_type:'email'},{type:'topup'},{name:'Another brand'},
    {packages:[{value:'30'}]},{packages:[],range:null},{range:{min:'50',max:'30',step:'5'}},{range:{min:'35',max:'50',step:'10'}},
  ])expect(()=>parseProductInventory({data:{...productFixture.data,...patch}},approvedFixture)).toThrow('provider catalog unavailable')
  expect(parseProductInventory({data:{...productFixture.data,in_stock:false}},approvedFixture)).toMatchObject({status:'sold_out',face_amounts:[],price_locked:false})
  const {country_code,...withoutCountryCode}=productFixture.data
  expect(parseProductInventory({data:{...withoutCountryCode,country:'US'}},approvedFixture).status).toBe('available')
  expect(approvedProducts(JSON.stringify([approvedFixture,approvedFixture]))).toBeNull()
  expect(approvedProducts(JSON.stringify([{...approvedFixture,product_id:'../invoices'}]))).toBeNull()
  expect(approvedProducts(JSON.stringify([{...approvedFixture,billing_country:'EU'}]))).toBeNull()
  expect(approvedProducts(JSON.stringify([{...approvedFixture,face_currency:'EUR'}]))).toBeNull()
  expect(approvedProducts(JSON.stringify([{...approvedFixture,billing_country:'TH',face_currency:'THB'}]))).toBeNull()
})
it('Bitrefill reader supports only fixed GET path, no arbitrary writes or redirects',async()=>{
  const get=vi.fn(async()=>Response.json(productFixture)) as any
  const data=await readBitrefillInventory('synthetic-fixture-token',approvedFixture,get)
  expect(data.status).toBe('available')
  expect(get).toHaveBeenCalledTimes(1)
  expect(get.mock.calls[0][0]).toBe('https://api.bitrefill.com/v2/products/netflix-test-fixture-us')
  expect(get.mock.calls[0][1]).toMatchObject({method:'GET',redirect:'error'})
  await expect(readBitrefillInventory('synthetic-fixture-token',{...approvedFixture,product_id:'../../invoices'},get)).rejects.toThrow('provider catalog unavailable')
  expect(get).toHaveBeenCalledTimes(1)
})
const readonlySetup=async(f:Awaited<ReturnType<typeof fixture>>)=>{
  f.env.GIFT_SIMULATION_ENABLED='false'
  f.env.GIFT_READONLY_CATALOG_ENABLED='true'
  f.env.GIFT_READONLY_BITREFILL_KEY='synthetic-fixture-token'
  f.env.GIFT_BITREFILL_PRODUCTS_JSON=JSON.stringify([approvedFixture])
  const mode='readonly-catalog' as const
  const request=(path:string,opts:Parameters<typeof f.request>[1]={})=>f.request(path,{...opts,mode})
  return request
}
it('readonly mode independently authorizes catalog and prevents every payment entry',async()=>{
  const f=await fixture(),request=await readonlySetup(f)
  const get=vi.spyOn(globalThis,'fetch').mockResolvedValue(Response.json(productFixture))
  try{
    expect((await request('/catalog/NETFLIX',{anonymous:true})).status).toBe(404)
    expect((await request('/catalog/NETFLIX?billing_country=US')).status).toBe(404)
    expect(get).not.toHaveBeenCalled()
    expect(f.store.alarm).toBeNull()
    const c=await (await request('/wallet/challenge',{post:{}})).json() as any
    expect((await request('/wallet/bind',{post:{challenge:c.challenge},wallet:TEST_WALLET})).status).toBe(200)
    const cache=await (await request('/catalog/NETFLIX')).json() as any
    expect(cache.quote_enabled).toBe(false)
    expect(cache.regions.find((r:any)=>r.billing_country==='US').status).toBe('unknown')
    expect(get).not.toHaveBeenCalled()
    const region=await (await request('/catalog/NETFLIX?billing_country=US')).json() as any
    expect(region.regions[0]).toMatchObject({status:'available',source:'bitrefill-readonly',price_locked:false})
    expect(region.regions[0].lowest_price).toBeUndefined()
    expect((await (await request('/catalog/NETFLIX?billing_country=TH')).json() as any).regions[0].status).toBe('unsupported')
    expect(get).toHaveBeenCalledTimes(1)
    for(const p of ['/quotes','/orders']){
      const r=await request(p,{post:{}})
      expect(r.status).toBe(503)
      expect((await r.json() as any).error).toBe('PRICE_NOT_LOCKED')
    }
    expect((await request('/orders/any/wallet/request',{post:{}})).status).toBe(404)
    expect((await request('/pay/00000000-0000-0000-0000-000000000000',{anonymous:true})).status).toBe(404)
    expect((await f.request('/catalog/NETFLIX')).status).toBe(404) // wrong token environment
    expect(get).toHaveBeenCalledTimes(1)
    expect(f.counts).toEqual({}) // simulator never touched
    expect(f.doNames.every(n=>n==='readonly-catalog-ledger-v1')).toBe(true)
    f.env.GIFT_PILOT_WALLETS='not-approved-wallet'
    expect((await request('/catalog/NETFLIX')).status).toBe(404)
    expect((await request('/catalog/NETFLIX?billing_country=US')).status).toBe(404)
    expect(get).toHaveBeenCalledTimes(1)
  }finally{vi.restoreAllMocks()}
})
it('weekly readonly snapshot only reads approved products, retains stale safely and invalidates changed whitelist',async()=>{
  const f=await fixture(),request=await readonlySetup(f)
  const get=vi.spyOn(globalThis,'fetch').mockImplementation(async()=>Response.json(productFixture))
  try{
    const c=await (await request('/wallet/challenge',{post:{}})).json() as any
    await request('/wallet/bind',{post:{challenge:c.challenge},wallet:TEST_WALLET})
    // Public requests never schedule; only the internal scheduler initializes.
    expect(f.store.alarm).toBeNull()
    await scheduleGiftCards(f.env)
    expect(f.store.alarm).not.toBeNull()
    await f.ledger.alarm()
    expect(get).toHaveBeenCalledTimes(1)
    const cached=await (await request('/catalog/NETFLIX')).json() as any
    expect(cached.regions.find((r:any)=>r.billing_country==='US')).toMatchObject({status:'available',face_amounts:['30','35'],price_locked:false})
    expect(cached.regions.find((r:any)=>r.billing_country==='TH').status).toBe('unsupported')
    const at=Date.now()
    // Use a fresh signed session on simulated clock after a week.
    vi.spyOn(Date,'now').mockReturnValue(at+7*86400000+1000)
    get.mockImplementation(async()=>new Response(null,{status:503}))
    await f.ledger.alarm()
    const fresh=await (await request('/wallet/challenge',{post:{}})).json() as any
    await request('/wallet/bind',{post:{challenge:fresh.challenge},wallet:TEST_WALLET})
    const stale=await (await request('/catalog/NETFLIX')).json() as any
    expect(stale.regions.find((r:any)=>r.billing_country==='US')).toMatchObject({status:'unknown',face_amounts:['30','35'],price_locked:false})
    f.env.GIFT_BITREFILL_PRODUCTS_JSON=JSON.stringify([{...approvedFixture,product_id:'different-verified-fixture'}])
    const invalidated=await (await request('/catalog/NETFLIX')).json() as any
    expect(invalidated.regions.find((r:any)=>r.billing_country==='US')).toMatchObject({status:'unknown',face_amounts:[]})
    expect(get).toHaveBeenCalledTimes(2)
    const oldAlarm=f.store.alarm
    await scheduleGiftCards(f.env)
    expect(f.store.alarm).toBeLessThan(oldAlarm!)
    get.mockImplementation(async()=>Response.json({data:{...productFixture.data,id:'different-verified-fixture'}}))
    await f.ledger.alarm()
    expect(get).toHaveBeenCalledTimes(3)
    const changed=await (await request('/catalog/NETFLIX')).json() as any
    expect(changed.regions.find((r:any)=>r.billing_country==='US').status).toBe('available')
  }finally{vi.restoreAllMocks()}
})
it('readonly config fails closed without explicit whitelist, or if simulation is simultaneously enabled',async()=>{
  const f=await fixture(),request=await readonlySetup(f)
  f.env.GIFT_SIMULATION_ENABLED='true'
  expect((await request('/catalog/NETFLIX')).status).toBe(404)
  f.env.GIFT_SIMULATION_ENABLED='false'
  f.env.GIFT_BITREFILL_PRODUCTS_JSON='[]'
  expect((await request('/catalog/NETFLIX')).status).toBe(404)
  expect(f.counts).toEqual({})
  expect(f.store.alarm).toBeNull()
})

it('readonly refresh failure retries exponentially and preserves last successful data until recovery',async()=>{
  const f=await fixture(),request=await readonlySetup(f)
  let at=Date.now()
  const clock=vi.spyOn(Date,'now').mockImplementation(()=>at)
  const get=vi.spyOn(globalThis,'fetch').mockImplementation(async()=>Response.json(productFixture))
  try{
    const c=await (await request('/wallet/challenge',{post:{}})).json() as any
    await request('/wallet/bind',{post:{challenge:c.challenge},wallet:TEST_WALLET})
    await scheduleGiftCards(f.env)
    await f.ledger.alarm()
    const initial=(await (await request('/catalog/NETFLIX')).json() as any).regions.find((r:any)=>r.billing_country==='US')
    expect(initial.status).toBe('available')
    expect(f.store.alarm).toBe(at+7*86400000)
    at+=7*86400000
    get.mockImplementation(async()=>new Response(null,{status:503}))
    await f.ledger.alarm()
    expect(f.store.alarm).toBe(at+15*60000)
    const c2=await (await request('/wallet/challenge',{post:{}})).json() as any
    await request('/wallet/bind',{post:{challenge:c2.challenge},wallet:TEST_WALLET})
    const failed=(await (await request('/catalog/NETFLIX')).json() as any)
    const stale=failed.regions.find((r:any)=>r.billing_country==='US')
    expect(stale).toMatchObject({status:'unknown',face_amounts:initial.face_amounts,updated_at:initial.updated_at,price_locked:false})
    expect(failed.regions.find((r:any)=>r.billing_country==='TH').status).toBe('unsupported')
    expect(failed.quote_enabled).toBe(false)
    expect(Date.parse(failed.next_refresh_at)).toBe(at+15*60000)
    expect((await request('/quotes',{post:{}})).status).toBe(503)
    const before=get.mock.calls.length
    at+=14*60000
    await f.ledger.alarm()
    expect(get.mock.calls.length).toBe(before)
    at+=60000
    await f.ledger.alarm()
    expect(f.store.alarm).toBe(at+30*60000)
    expect(get.mock.calls.length).toBe(before+1)
    at+=30*60000
    get.mockImplementation(async()=>Response.json(productFixture))
    await f.ledger.alarm()
    expect(f.store.alarm).toBe(at+7*86400000)
    const c3=await (await request('/wallet/challenge',{post:{}})).json() as any
    await request('/wallet/bind',{post:{challenge:c3.challenge},wallet:TEST_WALLET})
    const recovered=(await (await request('/catalog/NETFLIX')).json() as any).regions.find((r:any)=>r.billing_country==='US')
    expect(recovered.status).toBe('available')
    expect(Date.parse(recovered.updated_at)).toBe(at)
    expect(f.store.data.get('catalog-refresh-failures')).toBe(0)
  }finally{clock.mockRestore();vi.restoreAllMocks()}
})
it('readonly live reads coalesce per market, cache briefly, and stop at global actual GET quota',async()=>{
  const f=await fixture(),request=await readonlySetup(f)
  let at=Date.now()
  vi.spyOn(Date,'now').mockImplementation(()=>at)
  const get=vi.spyOn(globalThis,'fetch').mockImplementation(async()=>Response.json(productFixture))
  try{
    const c=await (await request('/wallet/challenge',{post:{}})).json() as any
    await request('/wallet/bind',{post:{challenge:c.challenge},wallet:TEST_WALLET})
    const path='/catalog/NETFLIX?billing_country=US'
    const all=await Promise.all(Array.from({length:12},()=>request(path)))
    expect(all.every(r=>r.status===200)).toBe(true)
    expect(get).toHaveBeenCalledTimes(1)
    const first=(await all[0].json() as any).regions[0]
    at+=4*60000
    expect((await (await request(path)).json() as any).regions[0].updated_at).toBe(first.updated_at)
    expect(get).toHaveBeenCalledTimes(1)
    at+=2*60000
    await request(path)
    expect(get).toHaveBeenCalledTimes(2)
    at+=6*60000
    const key='catalog-rate:'+new Date(at).toISOString().slice(0,10)
    f.store.data.set(key,128)
    const quota=(await (await request(path)).json() as any).regions[0]
    expect(quota.status).toBe('unknown')
    expect(quota.face_amounts).toEqual(first.face_amounts)
    expect(get).toHaveBeenCalledTimes(2)
    expect(f.store.alarm).toBeNull()
  }finally{vi.restoreAllMocks()}
})
it('persisted simulation mode prevents old alarms from reading live provider after config switch',async()=>{
  const f=await fixture()
  await setup(f) // pins original simulation instance
  expect(f.store.data.get('ledger-mode')).toBe('simulation')
  await readonlySetup(f)
  const get=vi.spyOn(globalThis,'fetch').mockImplementation(async()=>Response.json(productFixture))
  try{
    await f.ledger.alarm()
    // The test namespace intentionally routes both names to the same instance;
    // storage pin must reject even when runtime chooses the wrong instance.
    expect((await scheduleGiftCards(f.env))?.status).toBe(404)
    expect(get).not.toHaveBeenCalled()
    const empty=await fixture();await readonlySetup(empty)
    await empty.ledger.alarm()
    expect(get).not.toHaveBeenCalled()
  }finally{vi.restoreAllMocks()}
})
it('readonly GET cancels error/oversize bodies and sanitizes timeout transport failures',async()=>{
  const cancelError=vi.fn(),cancelOversize=vi.fn()
  const errorBody=new ReadableStream({start(c){c.enqueue(new Uint8Array([1]))},cancel:cancelError})
  await expect(readBitrefillInventory('synthetic-fixture-token',approvedFixture,vi.fn(async()=>new Response(errorBody,{status:503})) as any)).rejects.toThrow('provider catalog unavailable')
  expect(cancelError).toHaveBeenCalledOnce()
  const oversized=new ReadableStream({start(c){c.enqueue(new Uint8Array(256*1024+1))},cancel:cancelOversize})
  await expect(readBitrefillInventory('synthetic-fixture-token',approvedFixture,vi.fn(async()=>new Response(oversized)) as any)).rejects.toThrow('provider catalog unavailable')
  expect(cancelOversize).toHaveBeenCalledOnce()
  vi.useFakeTimers()
  const timeout=vi.spyOn(AbortSignal,'timeout').mockImplementation(ms=>{
    expect(ms).toBe(15_000)
    const c=new AbortController()
    setTimeout(()=>c.abort(),ms)
    return c.signal
  })
  try{
    const mockFetch=vi.fn(async(_url,options)=>new Promise<Response>((_,reject)=>{
      options.signal.addEventListener('abort',()=>reject(new Error('synthetic raw transport details')))
    }))
    const pending=readBitrefillInventory('synthetic-fixture-token',approvedFixture,mockFetch as any)
    const result=expect(pending).rejects.toThrow(/^provider catalog unavailable$/)
    await vi.advanceTimersByTimeAsync(15_000)
    await result
    expect(mockFetch).toHaveBeenCalledOnce()
  }finally{timeout.mockRestore();vi.useRealTimers()}
})
it('one failing market triggers bounded retry while another remains correctly available',async()=>{
  const f=await fixture(),request=await readonlySetup(f)
  const gb={...approvedFixture,billing_country:'GB',face_currency:'GBP',product_id:'netflix-test-fixture-gb'}
  f.env.GIFT_BITREFILL_PRODUCTS_JSON=JSON.stringify([approvedFixture,gb])
  let at=Date.now(),gbAvailable=false
  vi.spyOn(Date,'now').mockImplementation(()=>at)
  const get=vi.spyOn(globalThis,'fetch').mockImplementation(async(url)=>{
    if(String(url).endsWith(gb.product_id))return gbAvailable?Response.json({data:{...productFixture.data,id:gb.product_id,country_code:'GB',currency:'GBP'}}):new Response(null,{status:503})
    return Response.json(productFixture)
  })
  try{
    const c=await (await request('/wallet/challenge',{post:{}})).json() as any
    await request('/wallet/bind',{post:{challenge:c.challenge},wallet:TEST_WALLET})
    await scheduleGiftCards(f.env);await f.ledger.alarm()
    const first=await (await request('/catalog/NETFLIX')).json() as any
    expect(first.regions.find((r:any)=>r.billing_country==='US').status).toBe('available')
    expect(first.regions.find((r:any)=>r.billing_country==='GB').status).toBe('unknown')
    expect(f.store.alarm).toBe(at+15*60000)
    for(let i=0;i<9;i++){
      at=f.store.alarm!
      await f.ledger.alarm()
      expect(f.store.alarm!-at).toBeLessThanOrEqual(24*60*60000)
    }
    expect(f.store.alarm!-at).toBe(24*60*60000)
    gbAvailable=true
    at=f.store.alarm!
    await f.ledger.alarm()
    expect(f.store.alarm).toBe(at+7*86400000)
    expect(get.mock.calls.every(c=>String(c[0]).endsWith(approvedFixture.product_id)||String(c[0]).endsWith(gb.product_id))).toBe(true)
  }finally{vi.restoreAllMocks()}
})

function verifiedFixture(f:Awaited<ReturnType<typeof fixture>>){
  const ref={sid:'a'.repeat(64),wallet_hash:'b'.repeat(64),generation:'c'.repeat(64)}
  let current:{sid:string,wallet_hash:string,generation:string}|null=ref
  const grants=new Map<string,string>()
  let dropGrantReply=false
  f.env.GIFT_PILOT_WALLETS='verified-sim:'+ref.wallet_hash
  const key='synthetic-authority-key-'.repeat(3)
  f.env.GIFT_SIM_SESSION_AUTHORITY=createGiftAuthorityBridge('https://127.0.0.1:18012',key,async(url,init)=>{
    expect(String(url)).toBe('https://127.0.0.1:18012/api/chat-gift/authority')
    expect(init?.method).toBe('POST')
    expect(init?.redirect).toBe('error')
    const raw=String(init?.body)
    const header=new Headers(init?.headers)
    expect(header.get('content-type')).toBe('application/json')
    const [stamp,sig]=(header.get('x-rozo-gift-authority')??'').split('.')
    expect(sig).toBe(createHmac('sha256',key).update('rozo-verified-sim-authority-v1\n'+stamp+'\n'+raw).digest('hex'))
    const input=JSON.parse(raw)
    if(input.consent){
      const {consent,fingerprint,...reference}=input
      if(grants.has(consent))return Response.json({authorized:grants.get(consent)===fingerprint})
      const authorized=!!current&&JSON.stringify(current)===JSON.stringify(reference)&&f.env.GIFT_PILOT_WALLETS?.split(',').includes('verified-sim:'+reference.wallet_hash)===true
      if(authorized)grants.set(consent,fingerprint)
      if(authorized&&dropGrantReply){dropGrantReply=false;throw Error("synthetic authority transport failure")}
      return Response.json({authorized})
    }
    return Response.json({active:!!current&&JSON.stringify(current)===JSON.stringify(input)})
  })
  return {ref,revoke:()=>current=null,replace:()=>current={...ref,generation:'d'.repeat(64)},dropNextGrantReply:()=>dropGrantReply=true}
}

it('verified source revocation defeats already-paired confirm even without returning to Ask',async()=>{
  const f=await fixture(),auth=verifiedFixture(f)
  const p=await setup(f,'8453',auth.ref,true)
  auth.revoke()
  expect((await f.request('/quotes/'+p.q.quote_id+'/confirm',p.confirmArgs)).status).toBe(404)
  expect(f.counts.invoice).toBeUndefined()
})
it('verified new generation defeats already-confirmed order without Ask request',async()=>{
  const f=await fixture(),auth=verifiedFixture(f)
  const p=await setup(f,'8453',auth.ref)
  auth.replace()
  expect((await f.request('/orders',p.args)).status).toBe(404)
  expect(f.counts.invoice).toBeUndefined()
  expect([...f.store.data.keys()].filter(k=>k.startsWith('o:'))).toHaveLength(0)
})
it('revoked verified owner still reveals already paid order but cannot create another',async()=>{
  const f=await fixture(),auth=verifiedFixture(f)
  const p=await setup(f,'8453',auth.ref)
  const order=await (await f.request('/orders',p.args)).json() as any
  f.markPaid();f.markDelivery();await f.ledger.alarm()
  auth.revoke()
  const res=await f.request('/orders/'+order.order_id+'/reveal',{...p.claim,post:{claim_secret:p.secret,csrf:p.csrf,receipt_id:crypto.randomUUID()}})
  expect(res.status).toBe(200)
  expect((await (await f.request('/orders',p.args)).json() as any).order_id).toBe(order.order_id)
  expect(f.counts.invoice).toBe(1)
})
it('same immutable confirmation with new idempotency keys reuses one order; changed content rejected',async()=>{
  const f=await fixture(),auth=verifiedFixture(f)
  const p=await setup(f,'8453',auth.ref)
  const [a,b]=await Promise.all([f.request('/orders',p.args),f.request('/orders',{...p.args,idem:crypto.randomUUID()})])
  const first=await a.json() as any,second=await b.json() as any
  expect(first.order_id).toBe(second.order_id)
  const recovered=await (await f.request('/orders',{...p.args,idem:crypto.randomUUID()})).json() as any
  expect(recovered.order_id).toBe(first.order_id)
  expect((await f.request('/orders',{...p.args,idem:crypto.randomUUID(),post:{...p.args.post,face_amount:'60'}})).status).toBe(403)
  expect((await f.request('/orders',{...p.args,sub:'second-claim-browser',idem:crypto.randomUUID()})).status).toBe(404)
  expect(f.counts.invoice).toBe(1)
})
it('lost consent response recovers the original authorized purchase without a second invoice',async()=>{
  const f=await fixture(),auth=verifiedFixture(f)
  const p=await setup(f,'8453',auth.ref)
  auth.dropNextGrantReply()
  expect((await f.request('/orders',p.args)).status).toBe(503)
  expect(f.counts.invoice).toBeUndefined()
  expect([...f.store.data.keys()].filter(k=>k.startsWith('o:'))).toHaveLength(0)
  auth.revoke()
  const order=await (await f.request('/orders',p.args)).json() as any
  expect(order.state).toBe('awaiting_payment')
  expect((await (await f.request('/orders',{...p.args,idem:crypto.randomUUID()})).json() as any).order_id).toBe(order.order_id)
  expect(f.counts.invoice).toBe(1)
})
it('allowlist removal or missing authority blocks old direct confirmation and legacy bind downgrade',async()=>{
  const f=await fixture(),auth=verifiedFixture(f)
  const p=await setup(f,'8453',auth.ref)
  f.env.GIFT_PILOT_WALLETS='another-synthetic-wallet'
  expect((await f.request('/orders',p.args)).status).toBe(404)
  expect(f.counts.invoice).toBeUndefined()
  expect([...f.store.data.keys()].filter(k=>k.startsWith('o:'))).toHaveLength(0)
  f.env.GIFT_PILOT_WALLETS='verified-sim:'+auth.ref.wallet_hash
  delete f.env.GIFT_SIM_SESSION_AUTHORITY
  expect((await f.request('/orders',p.args)).status).toBe(503)
  expect((await f.request('/wallet/challenge',{post:{}})).status).toBe(404)
})

it('local session-authority bridge rejects non-loopback destinations and arbitrary internal requests',async()=>{
  const key='synthetic-authority-key-'.repeat(3),mock=vi.fn(async()=>Response.json({active:true})) as any
  for(const origin of ['https://rozo.ai','http://127.0.0.1:18012','https://127.0.0.1:18012/other','https://127.0.0.1:18012/?x=1'])
    expect(()=>createGiftAuthorityBridge(origin,key,mock)).toThrow('simulation authority unavailable')
  const bridge=createGiftAuthorityBridge('https://127.0.0.1:18012',key,mock)
  expect((await bridge.fetch('https://gift-session-authority.internal/check',{method:'GET'})).status).toBe(404)
  expect((await bridge.fetch('https://gift-session-authority.internal/evil',{method:'POST',body:'{}'})).status).toBe(404)
  expect(mock).not.toHaveBeenCalled()
})

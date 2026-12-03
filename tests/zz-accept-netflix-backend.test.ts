/* Independent acceptance tests (backend). Local only, hermetic.
 * Uses the real ledger and the real hermetic simulator; faults are injected
 * only by wrapping simulator responses. No network, no real funds. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { GiftCardLedger, giftRoute } from '../src/gift-cards/ledger'
import { createGiftSimulator } from '../src/gift-cards/simulator'
import { SimulationStorage } from '../src/gift-cards/simulation-harness'
import { hash, type GiftEnv } from '../src/gift-cards/auth'

const WALLET='accept-wallet'
const CLAIM='https://claim.accept.invalid'
const PAYORIGIN='https://router.accept.invalid'
const b64=(x:Uint8Array)=>Buffer.from(x).toString('base64url')
type Hook=(b:any,forward:()=>Promise<Response>)=>Promise<Response>
let clock=0
const at=(ms:number)=>{clock=ms;vi.setSystemTime(ms)}

async function fixture(){
  const sim=createGiftSimulator()
  const counts:Record<string,number>={}
  const hooks:Record<string,Hook|undefined>={}
  let jitter=false
  const adapter={async fetch(url:string,init:RequestInit){
    const p=new URL(String(url)).pathname.slice(1)
    counts[p]=(counts[p]??0)+1
    if(jitter)await new Promise(r=>setTimeout(r,Math.floor(Math.random()*3)))
    const b=JSON.parse(String(init.body))
    const forward=()=>sim.fetch(url,init)
    const h=hooks[p]
    return h?h(b,forward):forward()
  }}
  const simDirect=(path:string,b:unknown)=>sim.fetch('https://gift-simulator.internal/'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)})
  const key=await crypto.subtle.generateKey('Ed25519',true,['sign','verify']) as CryptoKeyPair
  const wkey=await crypto.subtle.generateKey('Ed25519',true,['sign','verify']) as CryptoKeyPair
  const ckey=await crypto.subtle.generateKey('Ed25519',true,['sign','verify']) as CryptoKeyPair
  const pub=async(k:CryptoKeyPair)=>b64(new Uint8Array(await crypto.subtle.exportKey('raw',k.publicKey)))
  const store=new SimulationStorage()
  const env:GiftEnv={GIFT_SIMULATION_ENABLED:'true',GIFT_SIM_ADAPTER:adapter as any,GIFT_PILOT_WALLETS:WALLET,GIFT_OWNER_SALT:'a'.repeat(32),GIFT_CLAIM_ORIGIN:CLAIM,
    GIFT_SIM_PAYMENT_ORIGIN:PAYORIGIN,GIFT_CONTENT_KEY:Buffer.alloc(32,7).toString('base64'),
    GIFT_BUYER_PUBLIC_KEY:await pub(key),GIFT_WALLET_PUBLIC_KEY:await pub(wkey),GIFT_CLAIM_PUBLIC_KEY:await pub(ckey)}
  const ledger=new GiftCardLedger({storage:store} as any,env)
  env.GIFT_CARDS={idFromName:()=>({}),get:()=>({fetch:(r:Request)=>ledger.fetch(r)})} as any
  async function request(path:string,{sub='buyer-a-session-0001',claim=false,walletActor=false,post,idem='',wallet}:{sub?:string,claim?:boolean,walletActor?:boolean,post?:any,idem?:string,wallet?:string}={}){
    const url='https://router.accept.invalid/v1/gift-cards'+path
    const method=post===undefined?'GET':'POST',raw=post===undefined?'':JSON.stringify(post)
    const h=new Headers({'content-type':'application/json','idempotency-key':idem})
    if(claim)h.set('origin',CLAIM)
    const t=Math.floor(Date.now()/1000)
    const payload={iss:walletActor?'rozo-wallet':claim?'rozo-claim':'rozo-checkout',aud:'gift-cards',env:'simulation',sub,wallet,iat:t,exp:t+60,jti:crypto.randomUUID(),method,path:'/v1/gift-cards'+path,body_sha256:await hash(raw),idempotency_key:idem}
    const p=b64(Buffer.from(JSON.stringify({alg:'EdDSA'})))+'.'+b64(Buffer.from(JSON.stringify(payload)))
    const signer=walletActor?wkey:claim?ckey:key
    h.set('x-gift-buyer',p+'.'+b64(new Uint8Array(await crypto.subtle.sign('Ed25519',signer.privateKey,Buffer.from(p)))))
    return giftRoute(new Request(url,{method,headers:h,...post!==undefined&&{body:raw}}),env)
  }
  const order=(id:string)=>store.data.get('o:'+id) as any
  return {request,counts,hooks,ledger,env,store,simDirect,order,setJitter:(v:boolean)=>jitter=v}
}
type F=Awaited<ReturnType<typeof fixture>>
const J=async(r:Promise<Response>|Response)=>(await (await r).json()) as any

async function bind(f:F,sub='buyer-a-session-0001'){
  const c=await J(f.request('/wallet/challenge',{sub,post:{}}))
  expect((await f.request('/wallet/bind',{sub,post:{challenge:c.challenge},wallet:WALLET})).status).toBe(200)
}
async function newQuote(f:F,sub='buyer-a-session-0001'){
  const q=await J(f.request('/quotes',{sub,post:{brand:'NETFLIX',billing_country:'US',face_currency:'USD',face_amount:'30'},idem:crypto.randomUUID()}))
  expect(q.total).toBe('30.3')
  return q
}
async function confirm(f:F,q:any,claimSub:string,chain_id='8453',buyer='buyer-a-session-0001'){
  const claim={claim:true,sub:claimSub}
  const secret=crypto.randomUUID(),csrf=crypto.randomUUID(),challenge=crypto.randomUUID()
  const hashes={claim_hash:await hash(secret),csrf_hash:await hash(csrf),challenge_hash:await hash(challenge)}
  const pair=await J(f.request('/quotes/'+q.quote_id+'/pair/start',{...claim,post:hashes}))
  expect((await f.request('/quotes/'+q.quote_id+'/pair/approve',{sub:buyer,post:{pairing_id:pair.pairing_id,challenge_hash:hashes.challenge_hash}})).status).toBe(200)
  const fields={version:q.version,billing_country:q.billing_country,face_currency:q.face_currency,face_amount:q.face_amount,chain_id,token_symbol:'USDC'}
  const c=await J(f.request('/quotes/'+q.quote_id+'/confirm',{...claim,post:{...fields,pairing_id:pair.pairing_id,challenge,csrf,claim_hash:hashes.claim_hash}}))
  expect(c.confirmation).toBeTruthy()
  return {claim,secret,csrf,args:{...claim,post:{...fields,quote_id:q.quote_id,confirmation:c.confirmation},idem:crypto.randomUUID()}}
}
async function setup(f:F,chain='8453'){await bind(f);const q=await newQuote(f);return {q,...await confirm(f,q,'claim-a-browser-0001',chain)}}
const reveal=(f:F,id:string,s:{claim:any,secret:string,csrf:string},receipt=crypto.randomUUID())=>f.request('/orders/'+id+'/reveal',{...s.claim,post:{claim_secret:s.secret,csrf:s.csrf,receipt_id:receipt}})
const publicPay=(f:F,url:string,json=true)=>giftRoute(new Request(url,{method:'POST',headers:{origin:PAYORIGIN,...json&&{accept:'application/json'}}}),f.env)
const procurement=(f:F)=>({invoice:f.counts.invoice??0,settle:f.counts.settle??0})

beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});at(Date.UTC(2026,11,3,10,0,0))})
afterEach(()=>{vi.useRealTimers()})

describe('accept 1: create response lost',()=>{
  it('dropped response, same key and new key retries return one order; one invoice; recovery APIs exist',async()=>{
    const f=await fixture(),s=await setup(f)
    await f.request('/orders',s.args) // response dropped by client
    const same=await J(f.request('/orders',s.args))
    const newKey=await J(f.request('/orders',{...s.args,idem:crypto.randomUUID()}))
    expect(newKey.order_id).toBe(same.order_id)
    expect(same.state).toBe('awaiting_payment')
    // Same confirmation, changed content (chain) is rejected, no new order.
    const changed=await f.request('/orders',{...s.args,idem:crypto.randomUUID(),post:{...s.args.post,chain_id:'stellar'}})
    expect(changed.status).toBe(409)
    expect(procurement(f)).toEqual({invoice:1,settle:0})
    expect(f.counts.intents).toBe(1)
    // Recovery without the lost response:
    const status=await J(f.request('/wallet/status'))
    expect(status.order_id).toBe(same.order_id)
    const recovered=await J(f.request('/orders/recover',s.claim))
    expect(recovered.order_id).toBe(same.order_id)
    expect(recovered.payment_url).toBeTruthy()
    const buyer=await J(f.request('/orders/'+same.order_id))
    expect(buyer.state).toBe('awaiting_payment')
    expect([...f.store.data.keys()].filter(k=>k.startsWith('o:')).length).toBe(1)
  })
  it('retry while first create is still in flight (invoice call hanging) does not create a second invoice',async()=>{
    const f=await fixture(),s=await setup(f)
    let release!:()=>void
    const gate=new Promise<void>(r=>release=r)
    f.hooks.invoice=async(_b,fwd)=>{await gate;return fwd()}
    const first=f.request('/orders',s.args)
    await new Promise(r=>setTimeout(r,20))
    const retry=await J(f.request('/orders',{...s.args,idem:crypto.randomUUID()}))
    expect(retry.state).toBe('opening')
    release()
    const done=await J(first)
    expect(done.order_id).toBe(retry.order_id)
    expect(procurement(f)).toEqual({invoice:1,settle:0})
  })
})

async function walletSubmit(f:F,orderId:string){
  const rid=(await J(f.request('/orders/'+orderId+'/wallet/request',{post:{}}))).request_id
  const path='/wallet-payment/'+rid,actor={walletActor:true,sub:'wallet-actor-session-01'}
  const c=(await J(f.request(path+'/challenge',{...actor,post:{purpose:'read'}}))).challenge
  const snap=await J(f.request(path+'/view',{...actor,wallet:WALLET,post:{challenge:c}}))
  const submit=async()=>{
    const a=(await J(f.request(path+'/challenge',{...actor,post:{purpose:'approve'}}))).challenge
    return J(f.request(path+'/submit',{...actor,wallet:WALLET,post:{challenge:a,snapshot_id:snap.snapshot_id,approved:true}}))
  }
  return {submit}
}
describe('accept 2: wallet submit outcome unknown',()=>{
  it('broadcast happened but reply lost: no second debit, reconcile resolves to delivered',async()=>{
    const f=await fixture(),s=await setup(f,'stellar')
    const o=await J(f.request('/orders',s.args))
    f.hooks.simulate_payment=async(_b,fwd)=>{await fwd();throw Error('timeout after broadcast')}
    const w=await walletSubmit(f,o.order_id)
    const r1=await w.submit()
    expect(r1).toMatchObject({state:'awaiting_payment',submitted:true})
    const r2=await w.submit()
    expect(r2.already_submitted).toBe(true)
    expect((await publicPay(f,o.payment_url)).status).toBe(409)
    expect(f.counts.simulate_payment).toBe(1)
    expect(f.store.data.get('pilot')).toBe(o.order_id)
    await f.ledger.alarm()
    expect(f.order(o.order_id).state).toBe('ready')
    expect(procurement(f)).toEqual({invoice:1,settle:1})
  })
  it('broadcast did not happen: no automatic re-purchase or second payment; expires, slot stays occupied',async()=>{
    const f=await fixture(),s=await setup(f,'stellar')
    const o=await J(f.request('/orders',s.args))
    f.hooks.simulate_payment=async()=>{throw Error('timeout before broadcast')}
    const w=await walletSubmit(f,o.order_id)
    expect((await w.submit()).submitted).toBe(true)
    expect((await w.submit()).already_submitted).toBe(true)
    await f.ledger.alarm()
    expect(f.order(o.order_id).state).toBe('awaiting_payment')
    at(clock+201000)
    await f.ledger.alarm()
    expect(f.order(o.order_id).state).toBe('expired')
    expect(f.counts.simulate_payment).toBe(1)
    expect(procurement(f)).toEqual({invoice:1,settle:0})
    expect(f.store.data.get('pilot')).toBe(o.order_id)
    // A brand new purchase is refused while the slot is occupied.
    const q2=await newQuote(f),c2=await confirm(f,q2,'claim-a-browser-0002')
    expect((await f.request('/orders',c2.args)).status).toBe(409)
    expect(procurement(f)).toEqual({invoice:1,settle:0})
  })
})

describe('accept 3: late payment after expiry',()=>{
  it('expired then final late funds: manual review, no procurement, no refund, funds tracked; refund review only after invoice expired unpaid',async()=>{
    const f=await fixture(),s=await setup(f)
    const o=await J(f.request('/orders',s.args))
    at(clock+201000)
    await f.ledger.alarm()
    expect(f.order(o.order_id).state).toBe('expired')
    f.hooks.payin_status=async(_b,fwd)=>{const x=await J(fwd());return Response.json({...x,state:'paid',final:true,received_at:new Date().toISOString()})}
    await f.ledger.alarm()
    const v=await J(f.request('/orders/'+o.order_id))
    expect(v).toMatchObject({state:'manual_review',case_reason:'LATE_OR_EXPIRED_PAYIN',funding_verified:true,paid_amount:'30.3'})
    await f.ledger.alarm();await f.ledger.alarm()
    expect(procurement(f)).toEqual({invoice:1,settle:0})
    expect(await f.ledger.beginSimulatedRefundReview(o.order_id)).toBe(false) // invoice still open
    at(clock+400000)
    expect(await f.ledger.beginSimulatedRefundReview(o.order_id)).toBe(true)
    expect(f.order(o.order_id).state).toBe('refund_review')
    expect(procurement(f)).toEqual({invoice:1,settle:0})
  })
})

describe('accept 4: supplier side failure after buyer paid',()=>{
  it('timely payin detected near invoice expiry: manual review, no second invoice, refundable after verified unpaid',async()=>{
    const f=await fixture(),s=await setup(f)
    const o=await J(f.request('/orders',s.args))
    at(clock+150000)
    await f.simDirect('simulate_payment',{order_id:o.order_id,payment_id:f.order(o.order_id).payment.payment_id})
    at(clock+395000) // invoice (600 s) within 60 s of expiry
    await f.ledger.alarm()
    const v=await J(f.request('/orders/'+o.order_id))
    expect(v.state).toBe('manual_review')
    expect(v.funding_verified).toBe(true)
    // Contract change (Router P2 reason labels): the payin was inside the
    // payment window, so it is no longer mislabeled as late; the truthful
    // reason is that the supplier invoice window had closed.
    expect(v.case_reason).toBe('SUPPLIER_WINDOW_CLOSED')
    expect(procurement(f)).toEqual({invoice:1,settle:0})
    at(clock+60000)
    expect(await f.ledger.beginSimulatedRefundReview(o.order_id)).toBe(true)
    expect(procurement(f)).toEqual({invoice:1,settle:0})
  })
  it('supplier rejects settlement (out of stock): stays unknown, then manual review; no new invoice; refund review blocked',async()=>{
    const f=await fixture(),s=await setup(f)
    const o=await J(f.request('/orders',s.args))
    f.hooks.settle=async()=>Response.json({error:'OUT_OF_STOCK'},{status:409})
    await publicPay(f,o.payment_url)
    expect(f.order(o.order_id).state).toBe('settling')
    at(clock+120000);await f.ledger.alarm()
    expect(f.order(o.order_id).state).toBe('settling')
    at(clock+16*60000);await f.ledger.alarm()
    const v=await J(f.request('/orders/'+o.order_id))
    expect(v.state).toBe('manual_review')
    expect(['SUPPLIER_SETTLEMENT_EVIDENCE_MISMATCH','SETTLEMENT_OUTCOME_UNKNOWN']).toContain(v.case_reason)
    expect(await f.ledger.beginSimulatedRefundReview(o.order_id)).toBe(false)
    for(let i=0;i<3;i++){at(clock+60000);await f.ledger.alarm()}
    expect(f.order(o.order_id).state).toBe('manual_review')
    expect(procurement(f)).toEqual({invoice:1,settle:1})
    ;(globalThis as any).__accept4b=v.case_reason
  })
})

describe('accept 5: refund vs delivery race',()=>{
  for(const order of ['refund-first','advance-first'] as const){
    it('mutual exclusion over 40 iterations, '+order,async()=>{
      const tally={refund:0,delivered:0}
      for(let i=0;i<40;i++){
        const f=await fixture(),s=await setup(f)
        const o=await J(f.request('/orders',s.args))
        const cur=f.order(o.order_id)
        await f.simDirect('simulate_payment',{order_id:o.order_id,payment_id:cur.payment.payment_id})
        // Fixture: persist the committed payin exactly as advance() writes it.
        f.store.data.set('o:'+o.order_id,{...cur,state:'paid',funding_verified:true,paidReceipt:{amount:'30.3',currency:'USDC'}})
        // Adversarial evidence: claim the invoice is expired unpaid until it is actually settled.
        f.hooks.settlement_status=async(b,fwd)=>{const x=await J(fwd());return Response.json(x.state==='paid'?x:{...x,state:'expired_unpaid',final:true})}
        f.setJitter(true)
        const pause=()=>new Promise(r=>setTimeout(r,Math.floor(Math.random()*4)))
        const refund=async()=>{await pause();return f.ledger.beginSimulatedRefundReview(o.order_id)}
        const adv=async()=>{await pause();await (f.ledger as any).advance(f.order(o.order_id))}
        const [a,b]=order==='refund-first'?await Promise.all([refund(),adv(),refund()]).then(x=>[x[0]||x[2],null]):await Promise.all([adv(),refund(),refund()]).then(x=>[x[1]||x[2],null])
        void b
        await f.ledger.alarm()
        const st=f.order(o.order_id).state
        const r=await reveal(f,o.order_id,s)
        expect(f.counts.settle??0).toBeLessThanOrEqual(1)
        expect(f.counts.invoice).toBe(1)
        if(a){
          tally.refund++
          expect(st).toBe('refund_review');expect(f.counts.settle??0).toBe(0);expect(r.status).toBe(409)
        }else{
          tally.delivered++
          expect(['ready','supplier_paid','settling']).toContain(st);expect(f.counts.settle).toBe(1)
          if(st==='ready'){expect(r.status).toBe(200);expect(await refund()).toBe(false)}
        }
        expect(f.order(o.order_id).state==='refund_review'&&(f.counts.settle??0)>0).toBe(false)
      }
      ;(globalThis as any)['__accept5_'+order]=tally
      expect(tally.refund+tally.delivered).toBe(40)
    },60000)
  }
  it('refund attempts after claim never transition',async()=>{
    const f=await fixture(),s=await setup(f)
    const o=await J(f.request('/orders',s.args))
    await publicPay(f,o.payment_url)
    expect(f.order(o.order_id).state).toBe('ready')
    f.hooks.settlement_status=async(b,fwd)=>{const x=await J(fwd());return Response.json({...x,state:'expired_unpaid',final:true})}
    const [r,x,y]=await Promise.all([reveal(f,o.order_id,s),f.ledger.beginSimulatedRefundReview(o.order_id),f.ledger.beginSimulatedRefundReview(o.order_id)])
    expect(r.status).toBe(200);expect(x).toBe(false);expect(y).toBe(false)
    expect(f.order(o.order_id).state).toBe('claimed')
  })
})

describe('accept 6: concurrent create',()=>{
  it('two tabs, same confirmation, different idempotency keys: one order',async()=>{
    const f=await fixture(),s=await setup(f)
    const rs=await Promise.all([0,1,2,3].map(()=>J(f.request('/orders',{...s.args,idem:crypto.randomUUID()}))))
    expect(new Set(rs.map(r=>r.order_id)).size).toBe(1)
    expect(procurement(f)).toEqual({invoice:1,settle:0})
  })
  it('two confirmations for the same quote (same and different claim browsers): one order',async()=>{
    for(const second of ['claim-a-browser-0001','claim-a-browser-0009']){
      const f=await fixture();await bind(f);const q=await newQuote(f)
      const c1=await confirm(f,q,'claim-a-browser-0001'),c2=await confirm(f,q,second)
      const [x,y]=await Promise.all([f.request('/orders',c1.args),f.request('/orders',c2.args)])
      const ok=[x,y].filter(r=>r.status===200)
      expect(ok.length).toBe(1)
      expect([x.status,y.status].sort()).toEqual([200,409])
      expect([...f.store.data.keys()].filter(k=>k.startsWith('o:')).length).toBe(1)
      expect(procurement(f)).toEqual({invoice:1,settle:0})
    }
  })
})

describe('accept 7: authorization',()=>{
  it('owner B cannot read or claim A order; public pay page has no claim capability; legacy receipt; revoked eligibility',async()=>{
    const f=await fixture(),s=await setup(f)
    const o=await J(f.request('/orders',s.args))
    // Revoke A eligibility after order exists.
    f.env.GIFT_PILOT_WALLETS='some-other-wallet'
    expect((await f.request('/quotes',{post:{brand:'NETFLIX',billing_country:'US',face_currency:'USD',face_amount:'30'},idem:crypto.randomUUID()})).status).toBe(404)
    expect((await f.request('/orders',{...s.args,idem:crypto.randomUUID()})).status).toBe(404)
    // Public payment page: JSON and HTML.
    const pj=await J(giftRoute(new Request(o.payment_url,{headers:{accept:'application/json'}}),f.env))
    expect(Object.keys(pj).sort()).toEqual(['chain_id','expires_at','simulation','state','token_symbol','total'])
    const html=await (await giftRoute(new Request(o.payment_url),f.env)).text()
    expect(html).not.toMatch(/claim|order_id|owner|invoice/i)
    expect(html).not.toContain(o.order_id)
    expect((await publicPay(f,o.payment_url)).status).toBe(200)
    expect(f.order(o.order_id).state).toBe('ready')
    const pj2=await J(giftRoute(new Request(o.payment_url,{headers:{accept:'application/json'}}),f.env))
    expect(pj2.claim_url).toBeUndefined()
    // B (other buyer and other claim browser).
    const B={sub:'buyer-b-session-0001'},BC={claim:true,sub:'claim-b-browser-0001'}
    for(const r of [
      await f.request('/orders/'+o.order_id,B),
      await f.request('/orders/'+o.order_id,BC),
      await f.request('/orders/'+o.order_id+'/retry',{...B,post:{}}),
      await f.request('/orders/'+o.order_id+'/wallet/request',{...B,post:{}}),
      await f.request('/orders/recover',BC),
      await f.request('/orders/'+o.order_id+'/reveal',{...BC,post:{claim_secret:s.secret,csrf:s.csrf,receipt_id:crypto.randomUUID()}}),
    ])expect(r.status).toBe(404)
    // A still claims after revocation.
    const r=await reveal(f,o.order_id,s)
    expect(r.status).toBe(200)
    expect(typeof (await r.json() as any).content).toBe('string')
    // Legacy order without receipt amount.
    const cur=f.order(o.order_id);delete cur.paidReceipt;f.store.data.set('o:'+o.order_id,cur)
    const legacy=await J(f.request('/orders/'+o.order_id))
    expect(legacy.paid_amount).toBeUndefined()
    expect(legacy.funding_verified).toBe(true)
    expect(procurement(f)).toEqual({invoice:1,settle:1})
  })
})

afterEach(()=>{
  const g=globalThis as any
  const out:Record<string,unknown>={}
  for(const k of Object.keys(g).filter(k=>k.startsWith('__accept')))out[k]=g[k]
  if(Object.keys(out).length)console.log('ACCEPT_TALLY '+JSON.stringify(out))
})

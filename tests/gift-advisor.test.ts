import { describe, expect, it, vi } from 'vitest'
import { compareTotals, giftAdvisor } from '../src/gift-cards/advisor'
import { readCryptorefillsSelection } from '../src/gift-cards/advisor-cryptorefills'
import { publicOffer, type Query } from '../src/gift-cards/advisor-data'

const key = 'internal-advisor-fixture'.repeat(2)
const env = {GIFT_ADVISOR_KEY:key,GIFT_READONLY_BITREFILL_KEY:'fixture'}
const id = '12345678-1234-1234-1234-123456789012'
const crProduct = {product_id:id, is_dynamic:false, denomination:'30 USD', payment_method:'USDC-BASE',coin:'USDC',coin_amount:'30.02',delivery_type:'by_email'}
const group = {country_code:'US',family:'Netflix',brand:'Netflix',kind:'giftcard',is_out_of_stock:false,products:[crProduct]}
const bfProduct = {id:'netflix-usa',name:'Netflix',country_code:'US',currency:'USD',in_stock:true,packages:[
  {id:'netflix-usa<&>30',value:'30',price:63256,price_currency:'BTC',price_decimals:8}]}
function providers(cr:unknown= [group], bf:unknown={data:bfProduct}) {
  const calls:string[]=[]
  const fetcher:typeof fetch=async(url,init)=>{
    expect(init?.method).toBe('GET')
    expect(init?.redirect).toBe('error')
    const u=new URL(String(url))
    calls.push(u.hostname+u.pathname)
    if (u.hostname==='help.netflix.com') return new Response('Pricing (US Dollar) <b>Standard with ads</b>: $10.01 / month Standard: $20.02 / month Premium: $30.03 / month')
    if (u.hostname==='api.coinbase.com') return Response.json({data:{currency:'BTC',rates:{USDC:'50000'}}})
    if (u.hostname==='api.bitrefill.com') return bf instanceof Response ? bf : Response.json(bf)
    expect(u.hostname).toBe('api.cryptorefills.com')
    expect(new Headers(init?.headers).has('authorization')).toBe(false)
    return cr instanceof Response ? cr : Response.json(cr)
  }
  return {calls,fetcher}
}
function request(query:string, method='GET', auth=key) {
  return new Request('https://router.invalid/v1/gift-advisor?'+query,{method,headers:{'x-gift-advisor-key':auth}})
}
const us='category=gift_card&brand=Netflix&country=US&face=30&coin=USDC&network=BASE'
describe('read-only supplier advisor',()=>{
  it('routes the normal Worker GET through its server-key gate', async()=>{
    const worker=(await import('../src/index')).default
    const {fetcher,calls}=providers(), context={waitUntil:()=>{},passThroughOnException:()=>{}}
    vi.stubGlobal('fetch',fetcher)
    try {
      const blocked=await worker.fetch(request(us,'GET','wrong'),env as never,context as never)
      expect(blocked.status).toBe(401)
      expect(calls).toEqual([])
      const ok=await worker.fetch(request(us),env as never,context as never)
      expect(ok.status).toBe(200)
      expect((await ok.json() as any).offers).toHaveLength(2)
      expect(calls).toHaveLength(4)
    } finally {vi.unstubAllGlobals()}
  })
  it('preserves original quote currencies, timestamps the conversion, and never ranks incomplete totals',async()=>{
    const {fetcher,calls}=providers()
    const res=await giftAdvisor(request(us),env,fetcher)
    const out=await res.json() as any
    expect(out.providers).toEqual({bitrefill:{status:'ok'},cryptorefills:{status:'ok'}})
    expect(out.netflix_plans).toMatchObject({ads:'10.01',standard:'20.02',premium:'30.03',source:'https://help.netflix.com/en/node/24926/us'})
    expect(out.fx).toMatchObject({rate:'50000',from:'BTC',to:'USDC',source:expect.stringMatching(/^https:\/\/api.coinbase.com/)})
    expect(out.offers[0]).toMatchObject({coin:'BTC',price:'0.00063256',price_as_of:null,indicative_price_usdc:'31.628',total:null,purchase_status:'reference_only'})
    expect(out.comparison).toEqual([])
    expect(calls).toHaveLength(4)
  })
  it('survives one upstream failure and excludes sold-out offers from ranking',async()=>{
    const {fetcher}=providers([{...group,is_out_of_stock:true}],new Response(null,{status:403}))
    const out=await (await giftAdvisor(request(us),env,fetcher)).json() as any
    expect(out.providers).toEqual({bitrefill:{status:'restricted'},cryptorefills:{status:'sold_out'}})
    expect(out.offers[0].stock).toBe('sold_out')
    expect(out.comparison).toEqual([])
  })
  it.each(['GB','HK'])('rejects wrong-country rows in provider output for %s',async(country)=>{
    const {fetcher}=providers()
    const out=await (await giftAdvisor(request(us.replace('country=US','country='+country)),env,fetcher)).json() as any
    expect(out.offers).toEqual([])
  })
  it.each([['JP',10],['TH',5],['TH',10]])('matches finite data, validity and local coverage for %s %i GB',async(country,gb)=>{
    const sku='bitrefill-esim-'+(country==='JP'?'japan':'thailand')
    const cr=[{...group,family:'eSIM',kind:'mobile_recharge',country_code:country,products:[
      {...crProduct,denomination:gb+' GB 30 days',valid_regions:[country]},
      {...crProduct,denomination:gb+' GB 30 days',valid_regions:['US']},
      {...crProduct,denomination:'Unlimited 30 days'}, {...crProduct,denomination:gb+' GB 7 days'}]}]
    const bf={data:{...bfProduct,id:sku,country_code:country,packages:[
      {...bfProduct.packages[0],value:gb+'GB, 30 Days'}, {...bfProduct.packages[0],value:'Unlimited, 30 Days'}]}}
    const {fetcher,calls}=providers(cr,bf)
    const out=await (await giftAdvisor(request('category=esim&country='+country+'&gb='+gb+'&days=30'),env,fetcher)).json() as any
    expect(out.offers.map((r:any)=>[r.gb,r.days])).toEqual([[gb,30],[gb,30]])
    expect(calls.every(p=>!p.includes('/orders'))).toBe(true)
  })
  it('accepts only the requested prepaid operator and requires no phone number',async()=>{
    const cr=[{...group,country_code:'CN',kind:'mobile_recharge',family:'China Mobile',products:[{...crProduct,denomination:'100 CNY',delivery_type:'by_phone'}]},
      {...group,country_code:'CN',family:'China Unicom'}]
    const {fetcher}=providers(cr,new Response(null,{status:403}))
    const out=await (await giftAdvisor(request('category=airtime&country=CN&brand=China+Mobile&face=100'),env,fetcher)).json() as any
    expect(out.offers).toHaveLength(1)
    expect(out.offers[0]).toMatchObject({face:'100',face_currency:'CNY',brand:'China Mobile'})
  })
  it('refuses unconfigured, unauthenticated, mutating and malformed requests before egress',async()=>{
    const network=vi.fn()
    expect((await giftAdvisor(request(us),{},network)).status).toBe(404)
    expect((await giftAdvisor(request(us,'GET','wrong'),env,network)).status).toBe(401)
    expect((await giftAdvisor(request(us,'POST'),env,network)).status).toBe(405)
    expect((await giftAdvisor(request(us+'&phone=123'),env,network)).status).toBe(400)
    expect(network).not.toHaveBeenCalled()
  })
  it('ranks comparable verified totals using decimals and excludes other rails and denominations',()=>{
    const q:Query={category:'gift_card',country:'US',brand:'Netflix',coin:'USDC'}, source=new URL('https://example.test/catalog')
    const row={...publicOffer(q,'bitrefill',source,'sku','pkg'),stock:'available' as const,purchase_status:'eligible_for_quote' as const,
      face:'30',face_currency:'USD',network:'BASE',service_fee:'0.01',network_fee:'0',total:'30.100001'}
    const other={...row,provider:'cryptorefills' as const,total:'30.100000999999'}
    expect(compareTotals([row,other,{...other,total:'42'},{...other,network:'MORPH'},{...other,face:'60'},{...other,total:null}])).toEqual([
      {spec:'30 USD',coin:'USDC',network:'BASE',ranked:[{provider:'cryptorefills',total:other.total},{provider:'bitrefill',total:row.total}],difference:'0.000000000001'}])
  })
})

describe('Netflix US plan readback',()=>{
  it('preserves both catalogs if Netflix changes its markup or becomes unavailable',async()=>{
    const {fetcher}=providers()
    const changing:typeof fetch=(url,init)=>String(url).includes('help.netflix.com') ?
      Promise.resolve(new Response('wrong currency or stale markup')) : fetcher(url,init)
    const result=await (await giftAdvisor(request(us),env,changing)).json() as any
    expect(result.netflix_plans).toBeNull()
    expect(result.offers).toHaveLength(2)
  })
})

describe('private purchase selection readback',()=>{
  const selection={country:'US',brand:'Netflix',product_id:id,coin:'USDC',payment_method:'USDC-BASE',face:'30'}
  it('binds a fixed SKU and validates stock, denomination, delivery and the actual payment rail',async()=>{
    expect(await readCryptorefillsSelection(selection,providers().fetcher)).toMatchObject({face:'30',price:'30.02',dynamic:false,payment_method:'USDC-BASE'})
    for (const cr of [[{...group,is_out_of_stock:true}], [{...group,products:[{...crProduct,payment_method:'USDC-MORPH'}]}],
      [{...group,products:[{...crProduct,delivery_type:'by_phone'}]}],[{...group,products:[crProduct,crProduct]}]]) {
      await expect(readCryptorefillsSelection(selection,providers(cr).fetcher)).rejects.toThrow()
    }
  })
  it('requires a dynamic amount to fall within the range and match its step before fetching the quote',async()=>{
    const prod={...crProduct,is_dynamic:true,range:{min:20,max:50,step_size:2,currency:'USD'}}
    const fetcher=vi.fn(async(url:any)=>Response.json(String(url).includes('/price?')?prod:[{...group,products:[prod]}]))
    await expect(readCryptorefillsSelection({...selection,face:'31'},fetcher)).rejects.toThrow()
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(await readCryptorefillsSelection(selection,fetcher)).toMatchObject({face:'30',dynamic:true})
    expect(fetcher).toHaveBeenCalledTimes(3)
  })
})

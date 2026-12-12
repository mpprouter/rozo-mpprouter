/** Local test harness, never imported by the production Worker entry point. */
import { GiftCardLedger, giftRoute, scheduleGiftCards } from './ledger'
import { createGiftSimulator } from './simulator'
import type { GiftEnv } from './auth'
import { createGiftAuthorityClient } from './authority'

export class SimulationStorage {
  data = new Map<string,unknown>()
  alarm:number|null=null
  private tail:Promise<unknown>=Promise.resolve()
  async get(k:string){const v=this.data.get(k);return v===undefined?undefined:structuredClone(v)}
  async put(k:string|Record<string,unknown>,v?:unknown){if(typeof k==='string')this.data.set(k,structuredClone(v));else for(const [key,value] of Object.entries(k))this.data.set(key,structuredClone(value))}
  async list({prefix,startAfter,limit}:{prefix:string;startAfter?:string;limit:number}){
    const keys=[...this.data.keys()].filter(k=>k.startsWith(prefix)&&(!startAfter||k>startAfter)).sort().slice(0,limit)
    return new Map(keys.map(k=>[k,structuredClone(this.data.get(k))]))
  }
  async delete(k:string){return this.data.delete(k)}
  async transaction<T>(fn:(tx:SimulationStorage)=>Promise<T>){const result=this.tail.then(()=>fn(this));this.tail=result.catch(()=>{});return result}
  async getAlarm(){return this.alarm}
  async setAlarm(n:number){this.alarm=n}
}
export function createGiftSimulation(env:Omit<GiftEnv,'GIFT_CARDS'|'GIFT_SIM_ADAPTER'>){
  const store=new SimulationStorage()
  const simulator=createGiftSimulator()
  const fullEnv:GiftEnv={...env,GIFT_SIM_ADAPTER:simulator as unknown as Fetcher}
  const ledger=new GiftCardLedger({storage:store} as unknown as DurableObjectState,fullEnv)
  fullEnv.GIFT_CARDS={idFromName:()=>({}),get:()=>({fetch:(r:Request)=>ledger.fetch(r)})} as unknown as DurableObjectNamespace
  return {fetch:(r:Request)=>giftRoute(r,fullEnv),alarm:async()=>{await scheduleGiftCards(fullEnv);await ledger.alarm()},counts:simulator.counts,store,env:fullEnv}
}

/** Local-only authority bridge. Never imported by the production Worker.
 * It forwards the immutable reference to the formal Landing authority
 * handler, signs the exact body and accepts only one explicit loopback HTTPS
 * origin. An optional fetcher permits a hermetic integration harness.
 */
export function createGiftAuthorityBridge(
  origin: string,
  key: string,
  fetcher: typeof fetch = fetch,
): Fetcher {
  const target = new URL(origin)
  if (target.protocol!=='https:'||target.hostname!=='127.0.0.1'||!target.port||
      target.username||target.password||target.pathname!=='/'||target.search||target.hash||key.length<32)
    throw Error('simulation authority unavailable')
  return createGiftAuthorityClient(target.origin,key,(url,init)=>fetcher(url,init))
}

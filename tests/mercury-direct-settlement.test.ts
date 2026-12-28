
import { describe, it, expect, vi } from 'vitest'
import { PUBLIC_SERVICE_ROUTES, listPublicCatalog } from '../src/services/merchants'
import { withEnvDirectSettlement } from '../src/services/catalog-direct-settlement'
import { getRouteWithOverlay } from '../src/services/catalog-overlay'

// Any well-formed key works for the unit: the real value is a Worker var.
const MERCURY_G = 'GC5KJLQ4XPGZ2VJ2QGGFQ7YB2MXLQ2W2VZ3C6QQGEZ2BJ3HZ4RR4MHC3'
const POOL_G = 'GBB4TXJU6P3FTSDSTKSUWWNE5HRARDSGP3K5IHDZ4OUQEUCP4OCEBXHN'
const MERCURY_IDS = ['mercury_events_by_contract', 'mercury_events_by_ledger', 'mercury_txs_by_contract', 'mercury_txs_by_hash']

const mercuryRoutes = () => PUBLIC_SERVICE_ROUTES.filter(r => r.service === 'mercury')

const baseEnv = {
  STELLAR_NETWORK: 'stellar:pubnet',
  X402_ENABLED: 'true',
  STELLAR_X402_PAY_TO: POOL_G,
  STELLAR_ROUTER_PUBLIC: POOL_G,
  MPP_STORE: { get: async () => null, list: async () => ({ keys: [] }) },
} as any

describe('withEnvDirectSettlement', () => {

  it('binding set to a non-Stellar value → operator with no payouts (proxy 503s), never the pool', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const direct = withEnvDirectSettlement(mercuryRoutes()[0], { ...baseEnv, MERCURYDATA_X402_ADDRESS: '0x1234' })
    expect(direct.hosted).toBe(true)
    expect(direct.operator?.payouts).toEqual([])
    expect(err).toHaveBeenCalled()
    const entry = listPublicCatalog({ ...baseEnv, MERCURYDATA_X402_ADDRESS: '0x1234' }).find(x => x.id === mercuryRoutes()[0].id)!
    expect(entry.payment_enabled).toBe(false)
    expect(entry.payment_status).toBe('unavailable')
    expect(entry.payment_hints).toBeUndefined()
    expect(JSON.stringify(entry)).not.toContain(POOL_G)
    err.mockRestore()
  })

})

describe('route resolution and catalog', () => {
  it('getRouteWithOverlay hands the proxy a hosted operator route for a mercury path', async () => {
    const env = { ...baseEnv, MERCURYDATA_X402_ADDRESS: MERCURY_G }
    const route = await getRouteWithOverlay(env, '/v1/services/mercury/txs/by-hash', 'GET')
    expect(route?.operator?.payouts[0]?.payTo).toBe(MERCURY_G)
    expect(route?.hosted).toBe(true)
    const pooled = await getRouteWithOverlay(baseEnv, '/v1/services/mercury/txs/by-hash', 'GET')
    expect(pooled?.operator).toBeUndefined()
  })

  it('listPublicCatalog: direct + router_paywall + Mercury pay_to when set; pooled hints when unset', () => {
    const on = listPublicCatalog({ ...baseEnv, MERCURYDATA_X402_ADDRESS: MERCURY_G })
    for (const id of MERCURY_IDS) {
      const e = on.find(x => x.id === id)!
      expect(e.settlement).toBe('direct')
      expect(e.settlement_mode).toBe('router_paywall')
      expect(e.operator).toMatchObject({ id: 'mercurydata', payouts: [{ network: 'stellar:pubnet', pay_to: MERCURY_G, asset: 'USDC' }] })
      expect(e.payment_hints?.pay_to).toBe(MERCURY_G)
      expect(e.payment_hints?.dialect).toBe('x402')
      expect(e.methods.stellar_x402).toBeUndefined()
      expect(JSON.stringify(e)).not.toContain(POOL_G)
    }
    const off = listPublicCatalog(baseEnv)
    for (const id of MERCURY_IDS) {
      const e = off.find(x => x.id === id)!
      expect(e.settlement).toBeUndefined()
      expect(e.operator).toBeUndefined()
      expect(e.payment_hints?.pay_to).toBe(POOL_G)
    }
    // Nothing else moved.
    const others = (c: any[]) => c.filter(x => !MERCURY_IDS.includes(x.id))
    expect(others(on)).toEqual(others(off))
  })

})

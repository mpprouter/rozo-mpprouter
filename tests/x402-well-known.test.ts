/**
 * `/.well-known/x402` — our own discovery manifest.
 *
 * The claims worth defending here are about honesty rather than shape:
 * a crawler reads this document instead of asking us, so every number in
 * it must be the number the router will actually charge, and anything we
 * do not sell must be unmistakably marked as such.
 */

import { API_ORIGIN } from '../src/site'
import { describe, expect, it, beforeEach } from 'vitest'

import { buildX402WellKnown, toMinorUnits } from '../src/routes/x402-well-known'
import { listCatalogWithOverlay } from '../src/services/catalog-overlay'
import { resetProviderCache } from '../src/services/provider-registry'

const ROUTER_PAY_TO = 'GDK3AVEXAMPLEROUTERPOOLADDRESSFORTESTSONLYXXXXXXXXXXXXXX'

function makeKv() {
  const store = new Map<string, string>()
  return {
    store,
    async get(key: string) { return store.get(key) ?? null },
    async put(key: string, value: string) { store.set(key, value) },
    async list() { return { keys: [], list_complete: true, cursor: undefined } },
  }
}

function env(overrides: Record<string, unknown> = {}) {
  return {
    MPP_STORE: makeKv(),
    STELLAR_NETWORK: 'stellar:pubnet',
    STELLAR_ROUTER_PUBLIC: ROUTER_PAY_TO,
    STELLAR_X402_PAY_TO: ROUTER_PAY_TO,
    X402_ENABLED: 'true',
    ...overrides,
  } as any
}

beforeEach(() => {
  resetProviderCache()
})

describe('price conversion', () => {

  it('converts to integer minor units without rounding', () => {
    expect(toMinorUnits('0.003', 7)).toBe('30000')
    expect(toMinorUnits('0.02', 7)).toBe('200000')
    expect(toMinorUnits('1', 7)).toBe('10000000')
    expect(toMinorUnits('0.02', 6)).toBe('20000')
  })

  it('refuses a price with more precision than the asset can express', () => {
    // Truncating here would advertise less than the 402 demands, and the
    // buyer would find out by having their payment rejected.
    expect(toMinorUnits('0.00000001', 7)).toBeNull()
  })
})

describe('the manifest describes our own catalog, not a hand-written list', () => {
  it('publishes the router-operated routes with the router pay_to and inline prices', async () => {
    const e = env()
    const doc = await buildX402WellKnown(e)
    const catalog = await listCatalogWithOverlay(e)
    const payable = catalog.filter(entry => entry.payment_enabled)

    expect(doc.counts.router_operated).toBe(payable.length)
    expect(doc.counts.router_operated).toBeGreaterThan(100)

    const priced = doc.resources.filter(r => r.settlement === 'pooled' && r.accepts.length > 0)
    expect(priced.length).toBeGreaterThan(0)
    for (const resource of priced.slice(0, 25)) {
      expect(resource.resource.startsWith(`${API_ORIGIN}/v1/services/`)).toBe(true)
      expect(resource.accepts[0].payTo).toBe(ROUTER_PAY_TO)
      expect(resource.accepts[0].scheme).toBe('exact')
      expect(resource.accepts[0].network).toBe('stellar:pubnet')
      // The advertised amount must be the catalog price, not a rounded one.
      expect(resource.accepts[0].amount).toBe(toMinorUnits(resource.price_usd!, 7))
    }
  })

})

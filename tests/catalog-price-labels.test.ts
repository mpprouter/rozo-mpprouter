/**
 * Catalog price labels must not lie to paying agents.
 *
 *   1. Dynamically-priced endpoints advertised as "free". Tavily
 *      search said `free` and its live 402 asked $0.09; Dune SQL
 *      execute said `free` and billed $4 on a `SELECT 1`.
 *   2. Prices floored to 3 decimal places. mapbox geocode-forward
 *      charges $0.00375 and advertised `$0.003`; every sub-$0.001
 *      route advertised `$0.000`, indistinguishable from free.
 */
import { describe, expect, it } from 'vitest'
import { buildRoutesFromMppSnapshot } from '../src/services/build-routes'
function snapshotWith(payment: Record<string, unknown> | null) {
  return {
    services: [
      {
        id: 'acme',
        name: 'Acme',
        serviceUrl: 'https://acme.example',
        status: 'active',
        endpoints: [{ method: 'POST', path: '/v1/thing', payment }],
      },
    ],
  } as any
}
function priceOf(payment: Record<string, unknown> | null): string | undefined {
  const routes = buildRoutesFromMppSnapshot(snapshotWith(payment), {}) as any[]
  return routes[0]?.price
}
const base = { intent: 'charge', method: 'tempo', decimals: 6 }
describe('catalog price labels', () => {
  it('does not floor sub-cent prices to $0.003 / $0.000', () => {
    // mapbox geocode-forward, real snapshot value
    expect(priceOf({ ...base, amount: '3750' })).toBe('$0.00375/request')
    // alchemy rpc / storage upload, real snapshot values
    expect(priceOf({ ...base, amount: '100' })).toBe('$0.0001/request')
    expect(priceOf({ ...base, amount: '10' })).toBe('$0.00001/request')
  })

  it('appends /request only to bare amounts and ranges', () => {
    // Real snapshot hints. Dune, dripstack: bare range → needs a unit.
    expect(priceOf({ ...base, dynamic: true, amountHint: '$0.05-$4' }))
      .toBe('$0.05-$4/request (dynamic)')
    // En-dash and a leading tilde are both live in the snapshot.
    expect(priceOf({ ...base, dynamic: true, amountHint: '~$0.001–$0.02' }))
      .toBe('~$0.001–$0.02/request (dynamic)')
    expect(priceOf({ ...base, dynamic: true, amountHint: '$1–$100' }))
      .toBe('$1–$100/request (dynamic)')
  })

})

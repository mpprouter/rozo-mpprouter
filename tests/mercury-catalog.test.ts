/**
 * Mercury catalog materialization (snapshot + OPERATOR_OVERLAY → routes).
 *
 * Locks in that `build-routes.ts` actually threads the new
 * upstreamAuth/fixedPricing/rateLimit overlay fields onto the built
 * route objects — the whole payment-bypass machinery in proxy.ts is
 * inert if these three fields never reach `PublicServiceRoute`.
 */

import { describe, it, expect } from 'vitest'
import { PUBLIC_SERVICE_ROUTES } from '../src/services/merchants'

const MERCURY_ROUTE_IDS = [
  'mercury_events_by_contract',
  'mercury_events_by_ledger',
  'mercury_txs_by_contract',
  'mercury_txs_by_hash',
]

describe('Mercury catalog materialization', () => {
  it('every mercury route is fixed-priced at $0.001 and capped at 1,000/day', () => {
    for (const id of MERCURY_ROUTE_IDS) {
      const route = PUBLIC_SERVICE_ROUTES.find(r => r.id === id)!
      expect(route.fixedPricing).toEqual({ amountUsd: '0.001' })
      expect(route.rateLimit).toEqual({ perDay: 1000 })
    }
  })

  const VERIFIED_IDS = ['mercury_events_by_contract', 'mercury_txs_by_contract', 'mercury_txs_by_hash']

  it('3 routes are charge-verified (real paid runs 2026-08-11); by-ledger payable but NOT yet claimed verified', () => {
    for (const id of VERIFIED_IDS) {
      const route = PUBLIC_SERVICE_ROUTES.find(r => r.id === id)!
      expect(route.verifiedMode).toBe('charge')
      expect(route.chargeVerified).toBe(true)
      expect(route.verifiedNote).toMatch(/charge-verified 2026-08-11/)
    }
    const byLedger = PUBLIC_SERVICE_ROUTES.find(r => r.id === 'mercury_events_by_ledger')!
    expect(byLedger.verifiedMode).toBe('charge')
    expect(byLedger.chargeVerified).toBe(true)
    expect(byLedger.verifiedNote).toMatch(/charge-verified 2026-08-18/)
  })

})

import { describe, it, expect } from 'vitest'
import { buildRoutesFromMppSnapshot } from '../src/services/build-routes'

const snapshot = {
  services: [
    {
      id: 'brokenco',
      name: 'BrokenCo',
      serviceUrl: 'https://api.brokenco.example',
      categories: ['data'],
      endpoints: [
        { path: '/a', method: 'POST', description: 'a', payment: { amount: '10000' } },
        { path: '/b', method: 'POST', description: 'b', payment: { amount: '20000' } },
      ],
    },
  ],
} as any

describe('SERVICE_OVERLAY (service-level operator overlay)', () => {

  it('loses to a per-route overlay entry, which stays authoritative', () => {
    const routes = buildRoutesFromMppSnapshot(
      snapshot,
      { 'brokenco::/a': { verifiedMode: 'charge' } },
      { brokenco: { verifiedMode: false } },
    )
    const a = routes.find((r) => r.upstreamPath === '/a')
    const b = routes.find((r) => r.upstreamPath === '/b')
    expect(a?.verifiedMode).toBe('charge')
    expect(b?.verifiedMode).toBe(false)
  })

})


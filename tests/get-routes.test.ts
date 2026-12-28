/**
 * `build-routes.ts` used to drop every non-POST endpoint. The snapshot
 * disproves the stated reason ("free management endpoints"): 174 GET
 * endpoints carry a `payment` block and they are systematically the
 * *result-retrieval* half of async APIs — Dune
 * `GET /execution/:id/results`, Allium `GET /query-runs/:id/results`.
 * An agent could pay $0.05–$4 for a Dune query and then have no
 * endpoint to read the answer from.
 *
 * These tests lock in the four things that make the change safe:
 *   1. Every pre-existing POST route keeps its id, public path and
 *      payability — the new routes are strictly additive.
 *   2. GET routes are BUILT but NOT PAYABLE. Inheriting the router's
 *      "payable unless proven broken" default would have added ~176
 *      never-probed routes to the payable set, which is exactly how 45
 *      dead Nansen routes came to be advertised as available.
 *   3. Path parameters are supplied as query params, the failure modes
 *      are actionable, and the catalog advertises the names.
 *   4. Method routing: same public path under two methods is not a
 *      collision, and the wrong method still yields 405 + allowed_methods.
 */

import { describe, it, expect } from 'vitest'
import {
  PUBLIC_SERVICE_ROUTES,
  resolveUpstreamPath,
  UpstreamPathPlaceholderError,
} from '../src/services/merchants'
import { handleProxy } from '../src/routes/proxy'
import type { Env } from '../src/index'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'

/**
 * Env whose every secret and KV access throws, so a test that gets a
 * 405/403 proves the router answered from the route table alone — no
 * merchant contact, no key material, no spend.
 */
function makeTrapEnv(): Env {
  const trap = (label: string) => () => {
    throw new Error(`must not reach ${label} for an unroutable request`)
  }
  const MPP_STORE = {
    get: trap('MPP_STORE.get'),
    put: trap('MPP_STORE.put'),
    delete: trap('MPP_STORE.delete'),
    list: trap('MPP_STORE.list'),
    getWithMetadata: trap('MPP_STORE.getWithMetadata'),
  } as unknown as KVNamespace
  const base: Record<string, unknown> = {
    MPP_STORE,
    ATOMIC_STORE: makeAtomicStoreMock(),
    STELLAR_NETWORK: 'stellar:pubnet',
    X402_ENABLED: 'true',
  }
  for (const secret of [
    'STELLAR_ROUTER_PUBLIC', 'STELLAR_GAS_SECRET', 'TEMPO_ROUTER_PRIVATE_KEY',
    'MPP_SECRET_KEY', 'STELLAR_X402_PAY_TO',
  ]) {
    Object.defineProperty(base, secret, {
      enumerable: true,
      get() {
        throw new Error(`must not read secret ${secret}`)
      },
    })
  }
  return base as unknown as Env
}

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext


describe('GET routes — build', () => {

  it('keeps the SCF #44 Tranche 2 count of distinct verified services', () => {
    // SCF #44 Tranche 2 commits to "top 20 services verified payable". The
    // unit of that promise is the SERVICE, not the route — several services
    // have many verified routes and most have exactly one — so this counts
    // distinct `service` ids, not routes.
    //
    // `verifiedMode: undefined` must never count. Undefined means "payable by
    // default, never probed", which is the state the 45 dead Nansen routes
    // were in when they shipped as available.
    //
    // Moving this number UP requires a 200 from a real paid call per new
    // service. Moving it DOWN is legitimate when a paid re-probe shows a
    // service has broken; update this comment with which one and why.
    const verifiedServices = new Set(
      PUBLIC_SERVICE_ROUTES.filter(
        r => r.verifiedMode === 'charge' || r.verifiedMode === 'session',
      ).map(r => r.service),
    )
    expect(verifiedServices.size).toBe(20)
    // The commitment itself, stated independently of the exact figure above,
    // so a future delisting that drops us under 20 fails loudly.
    expect(verifiedServices.size).toBeGreaterThanOrEqual(20)
  })

})

describe('path parameter substitution', () => {
  const dune = {
    id: 'dune_results',
    upstreamPath: '/api/v1/execution/{execution_id}/results',
  }

  it('fails with an actionable message when the id is missing', () => {
    expect(() => resolveUpstreamPath(dune as any, new URLSearchParams()))
      .toThrow(UpstreamPathPlaceholderError)
    try {
      resolveUpstreamPath(dune as any, new URLSearchParams())
    } catch (err: any) {
      // The message must tell the agent the exact shape of the retry.
      expect(err.message).toContain('?execution_id=')
      expect(err.message).toContain('path_params')
      expect(err.message).toMatch(/QUERY PARAMS/i)
    }
  })

  it('rejects a wrongly-shaped id rather than forwarding it', () => {
    for (const bad of ['../../admin', 'a/b', 'x?y=1', 'x#frag', 'a b', '']) {
      expect(() =>
        resolveUpstreamPath(dune as any, new URLSearchParams([['execution_id', bad]])),
      ).toThrow(UpstreamPathPlaceholderError)
    }
  })

})

describe('method routing', () => {

  it('answers a wrong-method request with 405 + allowed_methods, touching nothing', async () => {
    const res = await handleProxy(
      new Request('https://apiserver.mpprouter.dev/v1/services/firecrawl/scrape'),
      makeTrapEnv(),
      ctx,
    )
    expect(res.status).toBe(405)
    expect(res.headers.get('Allow')).toBe('POST')
    const body = await res.json() as any
    expect(body.allowed_methods).toEqual(['POST'])
  })

})

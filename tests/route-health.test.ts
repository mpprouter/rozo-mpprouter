/**
 * Live route health.
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import {
  recordRouteFailure,
  recordRouteSuccess,
  getDegradedRoutes,
  resetRouteHealthCache,
} from '../src/services/route-health'

/** Minimal KV double with the two methods this module uses. */
function makeKv() {
  const store = new Map<string, string>()
  return {
    store,
    reads: 0,
    writes: 0,
    async get(key: string) {
      this.reads++
      return store.get(key) ?? null
    },
    async put(key: string, value: string) {
      this.writes++
      store.set(key, value)
    },
  }
}

/** Collects waitUntil promises so tests can await the background work. */
function makeCtx() {
  const pending: Promise<any>[] = []
  return {
    ctx: { waitUntil: (p: Promise<any>) => { pending.push(p) } },
    settle: () => Promise.all(pending),
  }
}

describe('live route health', () => {
  let kv: ReturnType<typeof makeKv>
  let env: any
  let now: number

  beforeEach(() => {
    resetRouteHealthCache()
    kv = makeKv()
    env = { MPP_STORE: kv }
    now = 1_700_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  const fail = async (routeId: string, times: number, reason = 'timeout') => {
    for (let i = 0; i < times; i++) {
      const { ctx, settle } = makeCtx()
      recordRouteFailure(env, ctx, routeId, reason)
      await settle()
      now += 1_000
    }
  }

  it('stays quiet below the threshold — one bad call is not an incident', async () => {
    await fail('firecrawl_scrape', 2)
    expect(await getDegradedRoutes(env)).toEqual({})
  })

  it('scopes the incident to the failing route', async () => {
    await fail('firecrawl_scrape', 4)

    const degraded = await getDegradedRoutes(env)
    expect(degraded.firecrawl_scrape).toBeDefined()
    expect(degraded.openai_chat).toBeUndefined()
  })

  it('expires on its own when a route simply stops being called', async () => {
    await fail('firecrawl_scrape', 3)
    expect(await getDegradedRoutes(env)).toHaveProperty('firecrawl_scrape')

    now += 16 * 60_000
    resetRouteHealthCache() // force a re-read rather than the 10s cache

    expect(await getDegradedRoutes(env)).toEqual({})
  })

  it('clears an incident written by ANOTHER isolate within the cache window, not the TTL', async () => {
    // A review flagged the success-path early return as able to strand a
    // recovered route for the full 15-minute TTL. It cannot: the guard
    // requires a LIVE cache entry, so the staleness bound is CACHE_MS.

    // This isolate has a fresh, empty view...
    await getDegradedRoutes(env)
    // ...while another isolate records an incident straight into KV.
    kv.store.set('routeHealth:incidents', JSON.stringify({
      firecrawl_scrape: { fails: 5, since: now, lastAt: now, reason: 'timeout' },
    }))

    // Within the cache window the success is a no-op, as designed.
    let { ctx, settle } = makeCtx()
    recordRouteSuccess(env, ctx, 'firecrawl_scrape')
    await settle()
    expect(JSON.parse(kv.store.get('routeHealth:incidents')!)).toHaveProperty('firecrawl_scrape')

    // Once the cache entry ages out, the very next success clears it —
    // seconds, nowhere near INCIDENT_TTL_MS.
    now += 11_000
    ;({ ctx, settle } = makeCtx())
    recordRouteSuccess(env, ctx, 'firecrawl_scrape')
    await settle()
    expect(JSON.parse(kv.store.get('routeHealth:incidents')!)).toEqual({})
  })

})

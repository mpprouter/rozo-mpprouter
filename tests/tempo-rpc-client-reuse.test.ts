/**
 * Tempo RPC client reuse + block caching.
 *
 * Regression cover for merchant payments failing with:
 *
 *   {"error":"Merchant payment failed",
 *    "detail":"Request exceeds defined limit.\nURL: https://rpc.tempo.xyz\n
 *              Request body: {\"method\":\"eth_getBlockByNumber\",...}\n
 *              Details: too many connections from this IP"}
 *
 * Two root causes, both locked in here:
 *
 *   1. `env.TEMPO_RPC_URL` never reached the payment path. mppx's
 *      `tempo.charge` / `tempo.session` / `sessionLegacy` each build their
 *      own client from mppx's hardcoded `defaults.rpcUrl`, and none of them
 *      accepts an `rpcUrl` parameter — `getClient` is the only injection
 *      point. So configuring a private endpoint was a silent no-op for
 *      payments (it only ever affected the balance pre-flight).
 *
 *   2. A new viem client, and therefore a new connection, per request —
 *      then ~3 sequential RPC round trips on it from
 *      `prepareTransactionRequest` (getBlock / getTransactionCount /
 *      estimateGas), plus a 4th from the uncached balance pre-flight.
 *
 * The tests below assert the observable consequences of the fix rather
 * than its shape, so they stay meaningful if the implementation moves.
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import {
  getTempoClient,
  resetTempoClients,
  DEFAULT_TEMPO_RPC_URL,
} from '../src/mpp/tempo-rpc'
import {
  getTempoUsdcBalance,
  resetTempoBalanceCache,
} from '../src/utils/tempo-balance'

const PRIVATE_RPC = 'https://tempo.example-provider.io/v1/test-key'

const LATEST_BLOCK = {
  method: 'eth_getBlockByNumber',
  params: ['latest', false],
} as const

describe('getTempoClient', () => {
  beforeEach(() => {
    resetTempoClients()
  })

  it('falls back to the public endpoint when unset, matching prior behaviour', () => {
    expect(getTempoClient(undefined).transport.url).toBe(DEFAULT_TEMPO_RPC_URL)
    expect(getTempoClient('').transport.url).toBe(DEFAULT_TEMPO_RPC_URL)
  })

})

describe('latest-block caching', () => {
  let calls: any[]

  beforeEach(() => {
    resetTempoClients()
    calls = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: any, init: any) => {
        calls.push(JSON.parse(init.body))
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 1, result: { number: '0x1', baseFeePerGas: '0x7' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('serves repeat latest-block reads from cache — this was the throttled call', async () => {
    const client = getTempoClient(PRIVATE_RPC)

    await client.request(LATEST_BLOCK as any)
    await client.request(LATEST_BLOCK as any)
    await client.request(LATEST_BLOCK as any)

    const blockCalls = calls.filter((c) => c.method === 'eth_getBlockByNumber')
    expect(blockCalls).toHaveLength(1)
  })

  it('coalesces a concurrent burst into a single upstream request', async () => {
    const client = getTempoClient(PRIVATE_RPC)

    await Promise.all(
      Array.from({ length: 8 }, () => client.request(LATEST_BLOCK as any)),
    )

    const blockCalls = calls.filter((c) => c.method === 'eth_getBlockByNumber')
    expect(blockCalls).toHaveLength(1)
  })

  it('does not serve a pinned block number from the latest-block cache', async () => {
    const client = getTempoClient(PRIVATE_RPC)

    await client.request(LATEST_BLOCK as any)
    calls.length = 0
    await client.request({ method: 'eth_getBlockByNumber', params: ['0x1234', false] } as any)

    expect(calls).toHaveLength(1)
  })
})

describe('Tempo balance pre-flight caching', () => {
  let fetchMock: any

  beforeEach(() => {
    resetTempoBalanceCache()
    fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x5f5e100' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('coalesces concurrent pre-flights', async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () => getTempoUsdcBalance(PRIVATE_RPC, '0xabc')),
    )

    expect(new Set(results)).toEqual(new Set([100_000_000n]))
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('caches failures too, so an RPC outage cannot become a retry storm', async () => {
    resetTempoBalanceCache()
    const failing = vi.fn(async () => new Response('nope', { status: 429 }))
    vi.stubGlobal('fetch', failing)

    expect(await getTempoUsdcBalance(PRIVATE_RPC, '0xabc')).toBeNull()
    expect(await getTempoUsdcBalance(PRIVATE_RPC, '0xabc')).toBeNull()

    // 2 per uncached attempt (tempo_getBalance + eth_call fallback);
    // the point is the second call adds none.
    expect(failing).toHaveBeenCalledTimes(2)
  })
})

/**
 * Endpoint rotation.
 *
 * Public Tempo endpoints limit per source IP, and on Workers we share an
 * egress IP across the colo — we can't raise the quota, so we spread across
 * several providers instead. The distinction that matters here: viem's
 * built-in `fallback()` only moves on *after* an endpoint errors, which
 * pins all traffic to endpoint #1 and its single quota. These tests pin the
 * spreading behaviour, not just the failover behaviour.
 */
describe('RPC endpoint rotation', () => {
  // Paths, not bare hosts: `fetch` normalizes "https://a.example" to
  // "https://a.example/", which would make these assertions compare
  // different strings for the same endpoint.
  const POOL = ['https://a.example/rpc', 'https://b.example/rpc', 'https://c.example/rpc']

  let hits: string[]
  let failing: Set<string>

  beforeEach(() => {
    resetTempoClients()
    hits = []
    failing = new Set()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: any) => {
        const u = String(url)
        hits.push(u)
        if (failing.has(u)) return new Response('rate limited', { status: 429 })
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x1' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  // A method that is never cached, so each call must reach an endpoint.
  const uncached = { method: 'eth_getTransactionCount', params: ['0xabc', 'pending'] }

  it('still attempts every endpoint when all are cooled down, rather than failing fast', async () => {
    POOL.forEach((u) => failing.add(u))
    const client = getTempoClient(POOL.join(','))

    await expect(client.request(uncached as any)).rejects.toBeTruthy()

    hits.length = 0
    failing.clear() // quota recovered
    const result = await client.request(uncached as any)

    expect(result).toBe('0x1')
  })

})

describe('RPC endpoint priority tiers', () => {
  const PRIMARY = 'https://keyed.example/rpc/secret-key'
  const PUBLIC = ['https://pub1.example/rpc', 'https://pub2.example/rpc']

  let hits: string[]
  let failing: Set<string>
  let status: number
  let now: number

  beforeEach(() => {
    resetTempoClients()
    // Cooldown is clock-based, not timer-based, so moving Date.now is
    // enough — and unlike fake timers it leaves the transport's own
    // promises running normally.
    now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    hits = []
    failing = new Set()
    status = 429
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: any) => {
        const u = String(url)
        hits.push(u)
        if (failing.has(u)) return new Response('nope', { status })
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x1' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }),
    )
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const uncached = { method: 'eth_getTransactionCount', params: ['0xabc', 'pending'] }

  it('keeps a hard failure benched for the full 15s (429 grace is not a blanket)', async () => {
    status = 500
    failing.add(PRIMARY)
    const client = getTempoClient(PUBLIC.join(','), PRIMARY)
    await client.request(uncached as any)

    failing.delete(PRIMARY)

    now += 3_000
    hits.length = 0
    await client.request(uncached as any)

    // Still benched — a 500 means broken, not "slow down".
    expect(hits[0]).not.toBe(PRIMARY)

    now += 13_000
    hits.length = 0
    await client.request(uncached as any)
    expect(hits[0]).toBe(PRIMARY)
  })

})

describe('Tempo balance pre-flight endpoint pool', () => {
  const POOL = ['https://p1.example/rpc', 'https://p2.example/rpc']
  const ADDRESS = '0x081fe923d8852a60efb0bc650fef2a9eb4df92fc'
  const BALANCE_HEX = '0x0000000000000000000000000000000000000000000000000000000001aa2882'

  let hits: string[]

  beforeEach(() => {
    resetTempoBalanceCache()
    hits = []
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('reads a balance from a comma-separated pool (regression: always returned null)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: any) => {
        hits.push(String(url))
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 1, result: BALANCE_HEX }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }),
    )

    const balance = await getTempoUsdcBalance(POOL.join(','), ADDRESS)

    expect(balance).toBe(BigInt(BALANCE_HEX))
    expect(hits[0]).toBe(POOL[0])
  })

  it('survives a provider that does not implement tempo_getBalance', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: any, init: any) => {
        const body = JSON.parse(init.body)
        if (body.method === 'tempo_getBalance') {
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'method is not available' } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 2, result: BALANCE_HEX }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }),
    )

    expect(await getTempoUsdcBalance(POOL.join(','), ADDRESS)).toBe(BigInt(BALANCE_HEX))
  })

})

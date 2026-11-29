// funderTransferExists: block range located by timestamp on a simulated Base
// chain (0.2 s blocks, 1 s timestamp resolution), no assumed block interval.

import { describe, it, expect, vi, afterEach } from 'vitest'
import { funderTransferExists, LOGS_CHUNK_BLOCKS } from '../src/utils/funder-transfer'

const FROM = '0x2000000000000000000000000000000000000002'
const HEAD = 40_000_000
const HEAD_SEC = 1_800_000_000
const AMOUNT = 10_500_000n
const MIN = 60_000

interface Chain {
  blocksPerSec: number
  transfers: Array<{ amount: bigint; atSec: number }>
  fail?: boolean
  headSec?: number
}

function stubChain(c: Chain) {
  const headSec = c.headSec ?? HEAD_SEC
  const tsOf = (n: number) => headSec - Math.floor((HEAD - n) / c.blocksPerSec)
  const blockAt = (sec: number) => HEAD - (headSec - sec) * c.blocksPerSec
  const calls = { logs: [] as Array<[number, number]>, blocks: 0 }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      if (c.fail) return new Response('down', { status: 503 })
      const body = JSON.parse(String(init?.body))
      if (body.method === 'eth_getBlockByNumber') {
        calls.blocks++
        const n = body.params[0] === 'latest' ? HEAD : Number(body.params[0])
        return Response.json({ jsonrpc: '2.0', id: 1, result: { number: '0x' + n.toString(16), timestamp: '0x' + tsOf(n).toString(16) } })
      }
      if (body.method === 'eth_getLogs') {
        const from = Number(body.params[0].fromBlock)
        const to = Number(body.params[0].toBlock)
        calls.logs.push([from, to])
        const result = c.transfers
          .map((t) => ({ t, n: blockAt(t.atSec) }))
          .filter(({ n }) => n >= from && n <= to)
          .map(({ t, n }) => ({ data: '0x' + t.amount.toString(16).padStart(64, '0'), blockNumber: '0x' + n.toString(16) }))
        return Response.json({ jsonrpc: '2.0', id: 1, result })
      }
      return new Response('?', { status: 400 })
    }),
  )
  return calls
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('funderTransferExists', () => {
  // gate 277 ms into a second, like 4de56fc1 (12:10:56.277Z)
  const gateAt = (agoSec: number) => (HEAD_SEC - agoSec) * 1000 + 277

  it('0.2 s blocks, transfer 4 s after a gate 10 minutes ago → true', async () => {
    const g = 600
    stubChain({ blocksPerSec: 5, transfers: [{ amount: AMOUNT, atSec: HEAD_SEC - g + 4 }] })
    expect(await funderTransferExists(FROM, AMOUNT, gateAt(g), 5 * MIN, 'https://rpc.test')).toBe(true)
  })

  it('0.2 s blocks, gate 6 hours ago → true, bounded block reads, logs chunked', async () => {
    const g = 6 * 3600
    const calls = stubChain({ blocksPerSec: 5, transfers: [{ amount: AMOUNT, atSec: HEAD_SEC - g + 4 }] })
    expect(await funderTransferExists(FROM, AMOUNT, gateAt(g), 5 * MIN, 'https://rpc.test')).toBe(true)
    expect(calls.blocks).toBeLessThan(80)
    // 5 min at 5 blocks/s ≈ 1500 blocks → 2 chunks, each within the limit
    expect(calls.logs.length).toBe(2)
    for (const [a, b] of calls.logs) expect(b - a + 1).toBeLessThanOrEqual(LOGS_CHUNK_BLOCKS)
    // the scanned range covers the whole window
    expect(calls.logs[0][0]).toBeLessThanOrEqual(HEAD - g * 5)
    expect(calls.logs.at(-1)![1]).toBeGreaterThanOrEqual(HEAD - (g - 300) * 5)
  })

  it('a different block rate (1 s blocks) works too: no assumed interval', async () => {
    const g = 3600
    stubChain({ blocksPerSec: 1, transfers: [{ amount: AMOUNT, atSec: HEAD_SEC - g + 10 }] })
    expect(await funderTransferExists(FROM, AMOUNT, gateAt(g), 5 * MIN, 'https://rpc.test')).toBe(true)
  })

  it('two same-amount transfers in the window → false', async () => {
    const g = 600
    stubChain({
      blocksPerSec: 5,
      transfers: [
        { amount: AMOUNT, atSec: HEAD_SEC - g + 4 },
        { amount: AMOUNT, atSec: HEAD_SEC - g + 170 },
      ],
    })
    expect(await funderTransferExists(FROM, AMOUNT, gateAt(g), 5 * MIN, 'https://rpc.test')).toBe(false)
  })

  it('narrowed window (capture bound) excludes the later same-amount transfer → true', async () => {
    const g = 600
    stubChain({
      blocksPerSec: 5,
      transfers: [
        { amount: AMOUNT, atSec: HEAD_SEC - g + 4 },
        { amount: AMOUNT, atSec: HEAD_SEC - g + 170 },
      ],
    })
    expect(await funderTransferExists(FROM, AMOUNT, gateAt(g), 68_000, 'https://rpc.test')).toBe(true)
  })

  it('transfer outside the window (before the gate, or after it closes) → false', async () => {
    const g = 600
    stubChain({
      blocksPerSec: 5,
      transfers: [
        { amount: AMOUNT, atSec: HEAD_SEC - g - 30 },
        { amount: AMOUNT, atSec: HEAD_SEC - g + 400 },
      ],
    })
    expect(await funderTransferExists(FROM, AMOUNT, gateAt(g), 5 * MIN, 'https://rpc.test')).toBe(false)
  })

  it('different amount only → false', async () => {
    stubChain({ blocksPerSec: 5, transfers: [{ amount: AMOUNT - 1n, atSec: HEAD_SEC - 596 }] })
    expect(await funderTransferExists(FROM, AMOUNT, gateAt(600), 5 * MIN, 'https://rpc.test')).toBe(false)
  })

  it('negative window → false without any RPC call', async () => {
    const calls = stubChain({ blocksPerSec: 5, transfers: [] })
    expect(await funderTransferExists(FROM, AMOUNT, gateAt(600), -1, 'https://rpc.test')).toBe(false)
    expect(calls.blocks).toBe(0)
  })

  it('window not yet elapsed on chain → null (unknown), never true', async () => {
    stubChain({ blocksPerSec: 5, transfers: [{ amount: AMOUNT, atSec: HEAD_SEC - 56 }] })
    expect(await funderTransferExists(FROM, AMOUNT, gateAt(60), 5 * MIN, 'https://rpc.test')).toBeNull()
  })

  it('all RPCs fail → null', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    stubChain({ blocksPerSec: 5, transfers: [], fail: true })
    expect(await funderTransferExists(FROM, AMOUNT, gateAt(600), 5 * MIN, 'https://rpc.test')).toBeNull()
  })
})

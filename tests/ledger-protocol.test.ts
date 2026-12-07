/**
 * Order-ledger `protocol` field (2026-12-07): every write site sets it, a
 * status update keeps it, legacy rows stay without it and read as `unknown`.
 *
 * The proxy write sites only run end to end in tests/proxy.test.ts with dev
 * vars present, so this file pins them two ways: the protocol mapping is
 * tested directly, and a source scan fails if any `recordOrder({...})` call in
 * src/ is added without a `protocol` key.
 */

import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Env } from '../src/index'
import {
  mppProtocolForAuthKind,
  orderKey,
  recordOrder,
  updateOrderRefundStatus,
  type OrderLedgerEntry,
} from '../src/services/order-ledger'
import { countByProtocol, handleLedger, toPublicRow } from '../src/routes/ledger'

const noLists = { internal: new Set<string>(), unresolved: new Set<string>() }

function kvEnv(): { env: Env; kv: Map<string, string> } {
  const kv = new Map<string, string>()
  const ns = {
    get: async (k: string) => kv.get(k) ?? null,
    put: async (k: string, v: string) => void kv.set(k, v),
    delete: async (k: string) => void kv.delete(k),
    list: async ({ prefix = '' }: { prefix?: string } = {}) => ({
      keys: [...kv.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name })),
      list_complete: true,
      cursor: '',
    }),
  } as unknown as KVNamespace
  const atomic = {
    idFromName: (n: string) => n,
    get: () => ({
      fetch: async (req: Request) => {
        const path = new URL(req.url).pathname
        if (path === '/read') return new Response(JSON.stringify({ value: null, version: 0 }))
        return new Response(JSON.stringify({ ok: true }))
      },
    }),
  } as unknown as DurableObjectNamespace
  return { env: { MPP_STORE: ns, ATOMIC_STORE: atomic } as unknown as Env, kv }
}

function entry(id: string, over: Partial<OrderLedgerEntry> = {}): OrderLedgerEntry {
  return {
    order_id: id,
    ts: '2026-12-07T00:00:00.000Z',
    route_id: 'exa_search',
    payer: `G${'A'.repeat(55)}`,
    amount_usd: '0.01',
    settlement_ref: null,
    request_path: '/search',
    upstream_status: 200,
    latency_ms: 5,
    refund_status: 'none',
    ...over,
  }
}

describe('MPP protocol mapping', () => {
  it('maps stellar.channel to mpp_session and stellar.charge to mpp_charge', () => {
    expect(mppProtocolForAuthKind('stellar.channel')).toBe('mpp_session')
    expect(mppProtocolForAuthKind('stellar.charge')).toBe('mpp_charge')
    // The unauthenticated 402 leg ends in a challenge and never writes a row,
    // but if it ever did it is the charge dialect, not x402.
    expect(mppProtocolForAuthKind('none')).toBe('mpp_charge')
  })
})

describe('every order write site sets protocol', () => {
  function srcFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const p = join(dir, name)
      return statSync(p).isDirectory() ? srcFiles(p) : p.endsWith('.ts') ? [p] : []
    })
  }

  /** Text of each object literal passed directly to recordOrder( ... ). */
  function recordOrderLiterals(source: string): string[] {
    const out: string[] = []
    const re = /recordOrder\(\s*env,\s*\{/g
    let m: RegExpExecArray | null
    while ((m = re.exec(source))) {
      let depth = 0
      let i = m.index + m[0].length - 1
      const start = i
      for (; i < source.length; i++) {
        if (source[i] === '{') depth++
        else if (source[i] === '}' && --depth === 0) break
      }
      out.push(source.slice(start, i + 1))
    }
    return out
  }

  it('the three MPP write sites in proxy.ts all set protocol from the auth kind', () => {
    const src = readFileSync(new URL('../src/routes/proxy.ts', import.meta.url), 'utf8')
    const literals = recordOrderLiterals(src)
    expect(literals).toHaveLength(3)
    for (const lit of literals) expect(lit).toMatch(/\bprotocol:\s*mppLedgerProtocol\b/)
    expect(src).toMatch(/const mppLedgerProtocol: PaymentProtocol = mppProtocolForAuthKind\(authKind\)/)
  })

  it('no recordOrder object literal anywhere in src omits protocol', () => {
    const root = new URL('../src', import.meta.url).pathname
    for (const file of srcFiles(root)) {
      for (const lit of recordOrderLiterals(readFileSync(file, 'utf8'))) {
        expect(lit, file).toMatch(/\bprotocol:/)
      }
    }
  })

  it('the x402 entry is built with protocol x402', () => {
    const src = readFileSync(new URL('../src/services/x402-settlement.ts', import.meta.url), 'utf8')
    expect(src).toMatch(/const entry: OrderLedgerEntry = \{[^}]*protocol: 'x402'/s)
  })
})

describe('status updates keep protocol; legacy rows are not backfilled', () => {
  it('a refund status change preserves the protocol', async () => {
    const { env, kv } = kvEnv()
    await recordOrder(env, entry('ord_a', { protocol: 'mpp_charge', refund_status: 'pending' }))
    await updateOrderRefundStatus(env, 'ord_a', 'refunded')
    expect(JSON.parse(kv.get(orderKey('ord_a'))!)).toMatchObject({ protocol: 'mpp_charge', refund_status: 'refunded' })
  })

  it('a refund status change on a legacy row does not add a protocol', async () => {
    const { env, kv } = kvEnv()
    await recordOrder(env, entry('ord_legacy', { refund_status: 'pending' }))
    await updateOrderRefundStatus(env, 'ord_legacy', 'unknown')
    const row = JSON.parse(kv.get(orderKey('ord_legacy'))!)
    expect(row.refund_status).toBe('unknown')
    expect('protocol' in row).toBe(false)
  })
})

describe('public ledger', () => {
  it('each row carries protocol, and a legacy row reads unknown', () => {
    expect(toPublicRow(entry('a', { protocol: 'x402' }), noLists).protocol).toBe('x402')
    expect(toPublicRow(entry('b', { protocol: 'mpp_session' }), noLists).protocol).toBe('mpp_session')
    expect(toPublicRow(entry('c'), noLists).protocol).toBe('unknown')
  })

  it('the page groups rows by protocol, with legacy rows under unknown', async () => {
    const { env } = kvEnv()
    await recordOrder(env, entry('ord_1', { protocol: 'x402' }))
    await recordOrder(env, entry('ord_2', { protocol: 'x402' }))
    await recordOrder(env, entry('ord_3', { protocol: 'mpp_charge' }))
    await recordOrder(env, entry('ord_4'))
    const res = await handleLedger(
      new Request('https://apiserver.mpprouter.dev/v1/ledger', { headers: { 'CF-Connecting-IP': '9.9.9.9' } }),
      env,
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body.by_protocol).toEqual({ x402: 2, mpp_charge: 1, unknown: 1 })
    expect(body.entries.map((r: any) => r.protocol)).toEqual(['x402', 'x402', 'mpp_charge', 'unknown'])
  })

  it('countByProtocol omits protocols with no rows', () => {
    expect(countByProtocol([])).toEqual({})
  })
})

import { describe, it, expect } from 'vitest'
import { getStats } from '../src/services/stats'
import type { Env } from '../src/index'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { orderStatsRow, recordOrder, updateOrderRefundStatus, UPSERT_ORDER_STATS_SQL } from '../src/services/order-ledger'
import { payerDigest } from '../src/services/payer-lists'

const DAY = 24 * 60 * 60 * 1000
const now = Date.now()
const iso = (ms: number) => new Date(ms).toISOString()

const INTERNAL = 'GINTERNALPAYERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const BUYER_A = 'GBUYERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const BUYER_B = 'GBUYERBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'

function order(o: Partial<any> & { route_id: string; ts: string }) {
  return JSON.stringify({
    order_id: Math.random().toString(36).slice(2),
    payer: BUYER_A,
    amount_usd: '0.001',
    upstream_status: 200,
    latency_ms: 100,
    refund_status: 'none',
    request_path: '/x',
    settlement_ref: 'stellar-tx',
    ...o,
  })
}

/**
 * Metrics D1 stub. `serviceIds` answers the DISTINCT service_id query used to
 * seed services that have quality rows but no ledger rows.
 */
const MIGRATION =
  readFileSync(new URL('../migrations-metrics/0002_order_ledger_stats.sql', import.meta.url), 'utf8') +
  readFileSync(new URL('../migrations-metrics/0003_order_ledger_stats_settled.sql', import.meta.url), 'utf8') +
  readFileSync(new URL('../migrations-metrics/0004_order_ledger_stats_upstream_ok.sql', import.meta.url), 'utf8') +
  readFileSync(new URL('../migrations-metrics/0006_order_ledger_stats_protocol.sql', import.meta.url), 'utf8')

/**
 * D1 stub: `order_ledger_stats` SQL runs against a real in-memory SQLite
 * built from the shipped migration; quality-table queries get canned rows.
 */
function metricsDb(rows: any[] = [], serviceIds: string[] = [], sqlite = new DatabaseSync(':memory:')) {
  sqlite.exec(MIGRATION)
  const answer = (sql: string, args: any[]) => {
    if (sql.includes('order_ledger_stats')) {
      return { results: sqlite.prepare(sql).all(...args) }
    }
    return sql.includes('DISTINCT service_id')
      ? { results: serviceIds.map((service_id) => ({ service_id })) }
      : { results: rows }
  }
  const stmt = (sql: string, args: any[] = []) => ({
    bind: (...a: any[]) => stmt(sql, a),
    all: async () => answer(sql, args),
    run: async () => {
      if (sql.includes('order_ledger_stats')) sqlite.prepare(sql).run(...args)
    },
    _exec: () => answer(sql, args),
  })
  return {
    sqlite,
    prepare: (sql: string) => stmt(sql),
    batch: async (stmts: any[]) => stmts.map((x) => x._exec()),
  } as any
}

/** KV that fails the test if the stats path touches it at all. */
const forbiddenKv = new Proxy({}, {
  get() {
    throw new Error('stats must not read KV')
  },
}) as any

async function env(records: string[], opts: { internal?: string; unresolved?: string } = {}): Promise<Env> {
  const db = metricsDb()
  for (const raw of records) {
    const row = await orderStatsRow(JSON.parse(raw))
    if (!row) continue
    db.sqlite
      .prepare(UPSERT_ORDER_STATS_SQL)
      .run(row.order_id, row.created_at, row.service_id, row.amount_micros, row.payer_digest, row.refunded, row.settled, row.upstream_ok)
  }
  return {
    MPP_STORE: forbiddenKv,
    ROUTE_METRICS_DB: db,
    LEDGER_INTERNAL_PAYERS: opts.internal,
    LEDGER_UNRESOLVED_PAYERS: opts.unresolved,
  } as unknown as Env
}

describe('getStats', () => {
  it('groups calls by service and sorts busiest first', async () => {
    const s = await getStats(
      await env([
        order({ route_id: 'mercury_txs_by_hash', ts: iso(now - 1000) }),
        order({ route_id: 'mercury_events_by_contract', ts: iso(now - 2000) }),
        order({ route_id: 'exa_search', ts: iso(now - 3000) }),
      ]),
      '30d',
    )

    expect(s.services.map((x) => x.service_id)).toEqual(['mercury', 'exa'])
    expect(s.services[0].calls).toBe(2)
    expect(s.totals.calls).toBe(3)
  })

  it('sums USDC without float drift', async () => {
    const s = await getStats(
      await env([
        order({ route_id: 'mercury_a', ts: iso(now - 1000), amount_usd: '0.1' }),
        order({ route_id: 'mercury_a', ts: iso(now - 1000), amount_usd: '0.2' }),
      ]),
      '30d',
    )
    // 0.1 + 0.2 in floating point is 0.30000000000000004.
    expect(s.totals.volume_usd).toBe('0.3')
  })


  it('counts settled external calls and publishes internal and unsettled separately', async () => {
    const s = await getStats(
      await env(
        [
          order({ route_id: 'mercury_a', ts: iso(now - 1000), payer: BUYER_A, amount_usd: '1' }),
          order({ route_id: 'mercury_a', ts: iso(now - 2000), payer: INTERNAL, amount_usd: '2' }),
          order({ route_id: 'mercury_a', ts: iso(now - 3000), payer: null, amount_usd: '4' }),
          order({ route_id: 'mercury_a', ts: iso(now - 4000), payer: BUYER_B, amount_usd: '8', settlement_status: 'failed', settlement_ref: null }),
          order({ route_id: 'mercury_a', ts: iso(now - 5000), payer: BUYER_B, amount_usd: '16', settlement_ref: null }),
          order({ route_id: 'mercury_a', ts: iso(now - 6000), payer: BUYER_B, amount_usd: '32', settlement_status: 'pending', settlement_ref: null }),
        ],
        { internal: INTERNAL },
      ),
      '30d',
    )
    // Buyer A and the undecodable payer settled; internal, failed, legacy
    // no-reference and pending rows are not paid customer calls.
    expect(s.totals.calls).toBe(2)
    expect(s.totals.volume_usd).toBe('5')
    expect(s.totals.buyers).toBe(1)
    expect(s.totals.internal_calls).toBe(1)
    // failed + legacy without a settlement reference; pending is not final yet.
    expect(s.totals.unsettled_calls).toBe(2)
    expect(s.services[0].unsettled_calls).toBe(2)
    expect(s.services[0].internal_calls).toBe(1)
  })

  it.each([
    ['its sha256 digest', payerDigest(INTERNAL)],
    ['the digest in upper case', payerDigest(INTERNAL).toUpperCase()],
    ['a digest next to another clear address', `${BUYER_B.replace('GBUYERB', 'GOTHERB')},${payerDigest(INTERNAL)}`],
  ])('excludes our own payer when the list holds %s', async (_label, listed) => {
    // Production lists digests, not addresses. A digest that were hashed a
    // second time would match nothing and our own calls would count as sales.
    const rows = [
      order({ route_id: 'mercury_a', ts: iso(now - 1000), payer: BUYER_A, amount_usd: '1' }),
      order({ route_id: 'mercury_a', ts: iso(now - 2000), payer: INTERNAL, amount_usd: '2' }),
      order({ route_id: 'mercury_a', ts: iso(now - 3000), payer: INTERNAL, amount_usd: '4' }),
    ]
    const byAddress = await getStats(await env(rows, { internal: INTERNAL }), '30d')
    const byDigest = await getStats(await env(rows, { internal: listed }), '30d')
    expect(byDigest.totals.calls).toBe(1)
    expect(byDigest.totals.volume_usd).toBe('1')
    expect(byDigest.totals.buyers).toBe(1)
    expect(byDigest.totals.internal_calls).toBe(2)
    expect(byDigest.totals).toEqual(byAddress.totals)
  })

  it('flips an unresolved row to settled when it resolves', async () => {
    const e = await env([])
    const db = (e as any).ROUTE_METRICS_DB.sqlite
    const base = JSON.parse(order({ route_id: 'mercury_a', ts: iso(now - 1000), settlement_status: 'unknown', settlement_ref: null }))
    for (const entry of [base, { ...base, settlement_status: 'settled', settlement_ref: 'tx' }]) {
      const row = await orderStatsRow(entry)
      db.prepare(UPSERT_ORDER_STATS_SQL).run(row!.order_id, row!.created_at, row!.service_id, row!.amount_micros, row!.payer_digest, row!.refunded, row!.settled, row!.upstream_ok)
    }
    const s = await getStats(e, '30d')
    expect(s.totals.calls).toBe(1)
    expect(s.totals.unsettled_calls).toBe(0)
    // A late replay of the old unresolved state must not undo the settlement.
    const stale = await orderStatsRow(base)
    db.prepare(UPSERT_ORDER_STATS_SQL).run(stale!.order_id, stale!.created_at, stale!.service_id, stale!.amount_micros, stale!.payer_digest, stale!.refunded, stale!.settled, stale!.upstream_ok)
    expect((await getStats(e, '30d')).totals.calls).toBe(1)
  })

  it('counts distinct buyers, not calls', async () => {
    const s = await getStats(
      await env([
        order({ route_id: 'mercury_a', ts: iso(now - 1000), payer: BUYER_A }),
        order({ route_id: 'mercury_a', ts: iso(now - 2000), payer: BUYER_A }),
        order({ route_id: 'mercury_a', ts: iso(now - 3000), payer: BUYER_B }),
      ]),
      '30d',
    )
    expect(s.services[0].calls).toBe(3)
    expect(s.services[0].buyers).toBe(2)
  })


  it('honours the window boundary', async () => {
    const records = [
      order({ route_id: 'mercury_a', ts: iso(now - 1000) }),
      order({ route_id: 'mercury_a', ts: iso(now - 10 * DAY) }),
      order({ route_id: 'mercury_a', ts: iso(now - 60 * DAY) }),
    ]
    expect((await getStats(await env(records), '24h')).totals.calls).toBe(1)
    expect((await getStats(await env(records), '30d')).totals.calls).toBe(2)
    expect((await getStats(await env(records), '90d')).totals.calls).toBe(3)
    expect((await getStats(await env(records), 'all')).totals.calls).toBe(3)
  })

  it('produces an activity series bounded to 90 points', async () => {
    const s = await getStats(
      await env([order({ route_id: 'mercury_a', ts: iso(now - 1000) })]),
      '30d',
    )
    expect(s.services[0].activity.length).toBeLessThanOrEqual(90)
    expect(s.services[0].activity.reduce((a, b) => a + b, 0)).toBe(1)
  })

})

describe('getStats attribution and refunds', () => {
  const UNRESOLVED = 'GUNRESOLVEDPAYERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'


  it('takes refunds from the ledger, which is actually updated', async () => {
    const s = await getStats(
      await env([
        order({ route_id: 'mercury_a', ts: iso(now - 1000), refund_status: 'refunded' }),
        order({ route_id: 'mercury_a', ts: iso(now - 2000), refund_status: 'none' }),
        // 'pending' is not yet money returned, so it is not counted.
        order({ route_id: 'mercury_a', ts: iso(now - 3000), refund_status: 'pending' }),
      ]),
      '30d',
    )
    expect(s.services[0].refunded).toBe(1)
    expect(s.services[0].refund_rate).toBeCloseTo(0.3333, 4)
    expect(s.totals.refunded).toBe(1)
  })

})

describe('getStats coverage', () => {
  it('keeps a service that has quality rows but no ledger rows', async () => {
    // Every call failed before an order was written, or all succeeded
    // asynchronously. Dropping the provider from a provider-quality page is
    // the worst available failure mode.
    const e = {
      MPP_STORE: forbiddenKv,
      ROUTE_METRICS_DB: metricsDb([], ['firecrawl']),
    } as unknown as Env
    const s = await getStats(e, '30d')
    expect(s.services.map((x) => x.service_id)).toContain('firecrawl')
    expect(s.services[0].calls).toBe(0)
  })


  it('publishes its known coverage gaps', async () => {
    const s = await getStats(await env([]), '30d')
    expect(s.coverage.known_gaps.length).toBeGreaterThan(0)
  })
})

describe('getStats commerce rollup', () => {
  it('answers 5000 orders from SQL with zero KV reads and truncated false', async () => {
    const recs = Array.from({ length: 5000 }, (_, i) =>
      order({ route_id: i % 2 ? 'mercury_a' : 'exa_search', ts: iso(now - (i % 29) * DAY - 1000), payer: `G${i % 300}`, amount_usd: '0.001' }),
    )
    const s = await getStats(await env(recs), '30d')
    expect(s.truncated).toBe(false)
    expect(s.totals.calls).toBe(5000)
    expect(s.totals.volume_usd).toBe('5')
    expect(s.totals.buyers).toBe(300)
    expect(s.services[0].activity.reduce((a, b) => a + b, 0)).toBe(s.services[0].calls)
  })

  it('reports truncated, not a confident zero, when the rollup cannot be read', async () => {
    const db = metricsDb()
    db.batch = async () => {
      throw new Error('d1 down')
    }
    const s = await getStats({ MPP_STORE: forbiddenKv, ROUTE_METRICS_DB: db } as unknown as Env, '30d')
    expect(s.totals.calls).toBe(0)
    expect(s.truncated).toBe(true)
  })

  it('reports truncated when the metrics database is not bound', async () => {
    const s = await getStats({ MPP_STORE: forbiddenKv } as unknown as Env, '30d')
    expect(s.truncated).toBe(true)
  })

  it('recordOrder mirrors into the rollup and a confirmed refund flips it', async () => {
    const db = metricsDb()
    const store = new Map<string, string>()
    const e = {
      MPP_STORE: {
        put: async (k: string, v: string) => void store.set(k, v),
        get: async (k: string) => store.get(k) ?? null,
      },
      ROUTE_METRICS_DB: db,
    } as unknown as Env
    const entry = JSON.parse(order({ route_id: 'mercury_a', ts: iso(now - 1000), amount_usd: '1.5' }))
    await recordOrder(e, entry)
    await recordOrder(e, entry) // idempotent
    let s = await getStats({ ...e, MPP_STORE: forbiddenKv } as unknown as Env, '30d')
    expect(s.totals.calls).toBe(1)
    expect(s.totals.volume_usd).toBe('1.5')
    expect(s.totals.refunded).toBe(0)
    await updateOrderRefundStatus(e, entry.order_id, 'refunded')
    s = await getStats({ ...e, MPP_STORE: forbiddenKv } as unknown as Env, '30d')
    expect(s.totals.refunded).toBe(1)
    const row = db.sqlite.prepare('SELECT payer_digest FROM order_ledger_stats').get() as any
    expect(row.payer_digest).not.toContain('G')
  })
})

describe('getStats last_verified_at', () => {
  const at = (ms: number) => Math.floor(ms / 1000) * 1000
  const t1 = at(now - 1 * DAY)
  const t2 = at(now - 2 * DAY)
  const t3 = at(now - 3 * DAY)

  it('is the newest internal call whose upstream delivered', async () => {
    const s = await getStats(
      await env(
        [
          order({ route_id: 'mercury_a', ts: iso(t2), payer: INTERNAL }),
          order({ route_id: 'mercury_b', ts: iso(t3), payer: INTERNAL }),
        ],
        { internal: INTERNAL },
      ),
      '30d',
    )
    const m = s.services.find((x) => x.service_id === 'mercury')!
    expect(m.last_verified_at).toBe(t2)
    // Internal calls still stay out of every commerce figure.
    expect(m.calls).toBe(0)
    expect(m.last_call_at).toBeNull()
    expect(m.internal_calls).toBe(2)
  })

  it('does not count internal calls that failed upstream, were refunded or did not settle', async () => {
    const s = await getStats(
      await env(
        [
          order({ route_id: 'mercury_a', ts: iso(t3), payer: INTERNAL }),
          order({ route_id: 'mercury_a', ts: iso(t2), payer: INTERNAL, upstream_status: 502, refund_status: 'pending' }),
          order({ route_id: 'mercury_a', ts: iso(t1), payer: INTERNAL, upstream_status: 200, refund_status: 'refunded' }),
          order({ route_id: 'mercury_a', ts: iso(now - 1000), payer: INTERNAL, settlement_status: 'failed', settlement_ref: null }),
          order({ route_id: 'exa_search', ts: iso(t1), payer: INTERNAL, upstream_status: 403, refund_status: 'none' }),
        ],
        { internal: INTERNAL },
      ),
      '30d',
    )
    expect(s.services.find((x) => x.service_id === 'mercury')!.last_verified_at).toBe(t3)
    expect(s.services.find((x) => x.service_id === 'exa')!.last_verified_at).toBeNull()
  })

  it('does not count external calls', async () => {
    const s = await getStats(
      await env([order({ route_id: 'mercury_a', ts: iso(t1), payer: BUYER_A })], { internal: INTERNAL }),
      '30d',
    )
    expect(s.services[0].calls).toBe(1)
    expect(s.services[0].last_call_at).toBe(t1)
    expect(s.services[0].last_verified_at).toBeNull()
  })

  it('is null for everyone when no internal payer list is configured', async () => {
    const s = await getStats(await env([order({ route_id: 'mercury_a', ts: iso(t1), payer: INTERNAL })]), '30d')
    expect(s.services[0].last_verified_at).toBeNull()
  })

  it('looks back 90 days even on a 24h window', async () => {
    const records = [
      order({ route_id: 'exa_search', ts: iso(now - 1000), payer: BUYER_A }),
      order({ route_id: 'exa_search', ts: iso(at(now - 40 * DAY)), payer: INTERNAL }),
      order({ route_id: 'exa_search', ts: iso(at(now - 100 * DAY)), payer: INTERNAL }),
    ]
    const day = await getStats(await env(records, { internal: INTERNAL }), '24h')
    expect(day.services[0].last_verified_at).toBe(at(now - 40 * DAY))
    expect(day.services[0].internal_calls).toBe(0)
    const all = await getStats(await env([records[2]], { internal: INTERNAL }), 'all')
    expect(all.services[0].last_verified_at).toBe(at(now - 100 * DAY))
  })

  it('a later refund un-verifies a call and a replay cannot re-verify it', async () => {
    const e = await env([], { internal: INTERNAL })
    const db = (e as any).ROUTE_METRICS_DB.sqlite
    const base = JSON.parse(order({ route_id: 'mercury_a', ts: iso(t1), payer: INTERNAL }))
    for (const entry of [base, { ...base, refund_status: 'refunded' }, base]) {
      const row = (await orderStatsRow(entry))!
      db.prepare(UPSERT_ORDER_STATS_SQL).run(row.order_id, row.created_at, row.service_id, row.amount_micros, row.payer_digest, row.refunded, row.settled, row.upstream_ok)
    }
    expect((await getStats(e, '30d')).services[0].last_verified_at).toBeNull()
  })

  it('fills a pre-migration NULL on re-upsert', async () => {
    const e = await env([], { internal: INTERNAL })
    const db = (e as any).ROUTE_METRICS_DB.sqlite
    const entry = JSON.parse(order({ route_id: 'mercury_a', ts: iso(t1), payer: INTERNAL }))
    const row = (await orderStatsRow(entry))!
    db.prepare(
      'INSERT INTO order_ledger_stats (order_id, created_at, service_id, amount_micros, payer_digest, refunded, settled) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(row.order_id, row.created_at, row.service_id, row.amount_micros, row.payer_digest, row.refunded, row.settled)
    expect((await getStats(e, '30d')).services[0].last_verified_at).toBeNull()
    db.prepare(UPSERT_ORDER_STATS_SQL).run(row.order_id, row.created_at, row.service_id, row.amount_micros, row.payer_digest, row.refunded, row.settled, row.upstream_ok)
    expect((await getStats(e, '30d')).services[0].last_verified_at).toBe(t1)
  })
})

describe('getStats by_protocol', () => {
  function kvEnv(db = metricsDb()): Env {
    const store = new Map<string, string>()
    return {
      MPP_STORE: {
        put: async (k: string, v: string) => void store.set(k, v),
        get: async (k: string) => store.get(k) ?? null,
      },
      ROUTE_METRICS_DB: db,
      LEDGER_INTERNAL_PAYERS: INTERNAL,
    } as unknown as Env
  }
  const read = (e: Env) => getStats({ ...e, MPP_STORE: forbiddenKv } as unknown as Env, '30d')

  it('splits commerce by protocol and reports legacy rows as unknown', async () => {
    const e = kvEnv()
    const rows = [
      order({ route_id: 'exa_search', ts: iso(now - 1000), protocol: 'x402', amount_usd: '1' }),
      order({ route_id: 'exa_search', ts: iso(now - 2000), protocol: 'x402', amount_usd: '2', payer: BUYER_B }),
      order({ route_id: 'exa_search', ts: iso(now - 3000), protocol: 'mpp_charge', amount_usd: '4' }),
      order({ route_id: 'exa_search', ts: iso(now - 4000), protocol: 'mpp_session', amount_usd: '8', payer: INTERNAL }),
      order({ route_id: 'exa_search', ts: iso(now - 5000), protocol: 'x402', amount_usd: '16', settlement_status: 'failed', settlement_ref: null }),
      order({ route_id: 'exa_search', ts: iso(now - 6000), amount_usd: '32' }), // legacy: no protocol
    ]
    for (const raw of rows) await recordOrder(e, JSON.parse(raw))
    const s = await read(e)
    expect(s.by_protocol).toEqual([
      { protocol: 'mpp_charge', calls: 1, unsettled_calls: 0, internal_calls: 0, volume_usd: '4' },
      { protocol: 'mpp_session', calls: 0, unsettled_calls: 0, internal_calls: 1, volume_usd: '0' },
      { protocol: 'unknown', calls: 1, unsettled_calls: 0, internal_calls: 0, volume_usd: '32' },
      { protocol: 'x402', calls: 2, unsettled_calls: 1, internal_calls: 0, volume_usd: '3' },
    ])
    // The split adds up to the existing totals.
    expect(s.by_protocol!.reduce((n, p) => n + p.calls, 0)).toBe(s.totals.calls)
  })

  it('a refund update keeps the stored protocol, and a legacy re-upsert never sets one', async () => {
    const db = metricsDb()
    const e = kvEnv(db)
    const tagged = JSON.parse(order({ route_id: 'exa_search', ts: iso(now - 1000), protocol: 'mpp_charge', refund_status: 'pending' }))
    const legacy = JSON.parse(order({ route_id: 'exa_search', ts: iso(now - 2000), refund_status: 'pending' }))
    await recordOrder(e, tagged)
    await recordOrder(e, legacy)
    await updateOrderRefundStatus(e, tagged.order_id, 'refunded')
    await updateOrderRefundStatus(e, legacy.order_id, 'refunded')
    const got = db.sqlite.prepare('SELECT order_id, protocol, refunded FROM order_ledger_stats ORDER BY order_id').all() as any[]
    expect(got.find((r) => r.order_id === tagged.order_id)).toMatchObject({ protocol: 'mpp_charge', refunded: 1 })
    expect(got.find((r) => r.order_id === legacy.order_id)).toMatchObject({ protocol: null, refunded: 1 })
  })

  it('before migration 0006: writes still land without protocol and only the split is null', async () => {
    const sqlite = new DatabaseSync(':memory:')
    const pre =
      readFileSync(new URL('../migrations-metrics/0002_order_ledger_stats.sql', import.meta.url), 'utf8') +
      readFileSync(new URL('../migrations-metrics/0003_order_ledger_stats_settled.sql', import.meta.url), 'utf8') +
      readFileSync(new URL('../migrations-metrics/0004_order_ledger_stats_upstream_ok.sql', import.meta.url), 'utf8')
    const db = metricsDb([], [], sqlite)
    // metricsDb applied the full MIGRATION; rebuild the table without the column.
    sqlite.exec('DROP TABLE order_ledger_stats')
    sqlite.exec(pre)
    const e = kvEnv(db)
    await recordOrder(e, JSON.parse(order({ route_id: 'exa_search', ts: iso(now - 1000), protocol: 'x402', amount_usd: '1' })))
    const s = await read(e)
    expect(s.totals.calls).toBe(1)
    expect(s.truncated).toBe(false)
    expect(s.by_protocol).toBeNull()
  })
})

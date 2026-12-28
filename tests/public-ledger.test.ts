/**
 * Public settlement ledger (src/routes/ledger.ts): shape, pagination,
 * per-IP 1 req/s limit, tx lookup, and the privacy boundary.
 */

import { describe, it, expect } from 'vitest'
import { handleLedger, ledgerRateLimit, toPublicRow } from '../src/routes/ledger'
import { recordOrder, orderKey, txIndexKey, type OrderLedgerEntry } from '../src/services/order-ledger'
import { payerDigest, payerDigestSet } from '../src/services/payer-lists'
import type { Env } from '../src/index'

/**
 * Minimal stand-in for the ATOMIC_STORE Durable Object: a single-threaded
 * CAS store, which is exactly the guarantee the real DO provides. The public
 * limiter runs through it, so the tests exercise the real code path rather
 * than a KV shim that cannot express atomicity.
 */
function freshAtomicStore(): { store: Map<string, { value: string; version: number }>; ns: DurableObjectNamespace } {
  const store = new Map<string, { value: string; version: number }>()
  const stub = {
    fetch: async (req: Request) => {
      const path = new URL(req.url).pathname
      const body = (await req.json()) as any
      const cur = store.get(body.key) ?? { value: null as unknown as string, version: 0 }
      if (path === '/read') {
        return new Response(JSON.stringify({ value: cur.value ?? null, version: cur.version }))
      }
      if (path === '/commit') {
        if (cur.version !== body.expectedVersion) {
          return new Response(JSON.stringify({ ok: false, value: cur.value ?? null, version: cur.version }))
        }
        store.set(body.key, { value: body.value, version: cur.version + 1 })
        return new Response(JSON.stringify({ ok: true }))
      }
      return new Response('nope', { status: 404 })
    },
  }
  const ns = {
    idFromName: (name: string) => name,
    get: () => stub,
  } as unknown as DurableObjectNamespace
  return { store, ns }
}

/** An ATOMIC_STORE whose every call throws, for the fail-closed test. */
const brokenAtomicStore = {
  idFromName: (n: string) => n,
  get: () => ({
    fetch: async () => {
      throw new Error('DO unavailable')
    },
  }),
} as unknown as DurableObjectNamespace

/** In-memory KV with a real prefix/cursor `list`, which the endpoint depends on. */
function freshKv(): { kv: Map<string, string>; ns: KVNamespace } {
  const kv = new Map<string, string>()
  const ns = {
    get: async (key: string) => kv.get(key) ?? null,
    put: async (key: string, value: string) => {
      kv.set(key, value)
    },
    delete: async (key: string) => {
      kv.delete(key)
    },
    list: async (opts?: { prefix?: string; limit?: number; cursor?: string }) => {
      const prefix = opts?.prefix ?? ''
      const limit = opts?.limit ?? 1000
      const all = [...kv.keys()].filter((k) => k.startsWith(prefix)).sort()
      const start = opts?.cursor ? all.indexOf(opts.cursor) : 0
      const page = all.slice(start, start + limit)
      const complete = start + limit >= all.length
      return {
        keys: page.map((name) => ({ name })),
        list_complete: complete,
        cursor: complete ? '' : all[start + limit],
      }
    },
    getWithMetadata: async () => ({ value: null, metadata: null }),
  } as unknown as KVNamespace
  return { kv, ns }
}

function entry(n: number, over: Partial<OrderLedgerEntry> = {}): OrderLedgerEntry {
  return {
    order_id: `ord_${String(n).padStart(4, '0')}`,
    ts: `2026-08-1${n % 10}T00:00:00.000Z`,
    route_id: 'firecrawl_scrape',
    payer: 'GBB4TXJU6P3FTSDSTKSUWWNE5HRARDSGP3K5IHDZ4OUQEUCP4OCEBXHN',
    amount_usd: '0.002',
    settlement_ref: `${String(n).padStart(64, 'a')}`,
    request_path: '/scrape?url=https://secret-internal.example/customer-42',
    upstream_status: 200,
    latency_ms: 120,
    refund_status: 'none',
    ...over,
  }
}

async function seed(env: Env, count: number): Promise<void> {
  for (let i = 1; i <= count; i++) await recordOrder(env, entry(i))
}

function req(qs = '', ip = '1.2.3.4'): Request {
  return new Request(`https://apiserver.mpprouter.dev/v1/ledger${qs}`, {
    headers: { 'CF-Connecting-IP': ip },
  })
}

describe('GET /v1/ledger — response shape', () => {
  it('returns one public row per order with the settlement fields a reviewer needs', async () => {
    const { ns } = freshKv()
    const env = { MPP_STORE: ns, ATOMIC_STORE: freshAtomicStore().ns } as unknown as Env
    await seed(env, 3)

    const res = await handleLedger(req(), env)
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body.ok).toBe(true)
    expect(body.count).toBe(3)
    expect(body.order).toBe('ts_asc')
    expect(body.next_cursor).toBeNull()

    const row = body.entries[0]
    expect(row).toMatchObject({
      order_id: 'ord_0001',
      service: 'firecrawl_scrape',
      payer: 'GBB4TXJU6P3FTSDSTKSUWWNE5HRARDSGP3K5IHDZ4OUQEUCP4OCEBXHN',
      amount_usd: '0.002',
      status: 'delivered',
      upstream_status: 200,
      internal: null,
      attribution: 'unknown',
    })
    expect(row.settlement_tx).toMatch(/^a+1$/)
    expect(typeof row.ts).toBe('string')
  })

  it('never leaks the upstream request path (it carries caller-supplied content)', async () => {
    const { ns } = freshKv()
    const env = { MPP_STORE: ns, ATOMIC_STORE: freshAtomicStore().ns } as unknown as Env
    await seed(env, 1)

    const text = await (await handleLedger(req(), env)).text()
    expect(text).not.toContain('secret-internal.example')
    expect(text).not.toContain('request_path')
    expect(text).not.toContain('latency_ms')
  })

  it('maps refund and failure states onto status', () => {
    const none = { internal: new Set<string>(), unresolved: new Set<string>() }
    expect(toPublicRow(entry(1, { refund_status: 'pending' }), none).status).toBe('refund_pending')
    expect(toPublicRow(entry(1, { refund_status: 'unknown' }), none).status).toBe('refund_unknown')
    expect(toPublicRow(entry(1, { upstream_status: 502 }), none).status).toBe('failed')
    expect(toPublicRow(entry(1), none).status).toBe('delivered')
  })

  it('marks internal payers only when an operator has configured the list', () => {
    const seeded = 'GBB4TXJU6P3FTSDSTKSUWWNE5HRARDSGP3K5IHDZ4OUQEUCP4OCEBXHN'
    const configured = { internal: payerDigestSet(seeded), unresolved: new Set<string>() }
    const empty = { internal: new Set<string>(), unresolved: new Set<string>() }
    expect(toPublicRow(entry(1), configured).internal).toBe(true)
    expect(toPublicRow(entry(1, { payer: 'GOTHER' }), configured).internal).toBe(false)
    // Unknown, not "external": no list configured means no classification.
    expect(toPublicRow(entry(1), empty).internal).toBeNull()
    expect(toPublicRow(entry(1, { payer: null }), configured).internal).toBeNull()
  })

  it('reports four-way attribution, keeping "unresolved" distinct from both buckets', () => {
    const ours = 'GBB4TXJU6P3FTSDSTKSUWWNE5HRARDSGP3K5IHDZ4OUQEUCP4OCEBXHN'
    const adjacent = 'GUNRESOLVEDPAYERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
    const lists = { internal: payerDigestSet(ours), unresolved: payerDigestSet(adjacent) }

    expect(toPublicRow(entry(1), lists).attribution).toBe('internal')
    expect(toPublicRow(entry(1, { payer: adjacent }), lists).attribution).toBe('unresolved')
    expect(toPublicRow(entry(1, { payer: 'GSTRANGER' }), lists).attribution).toBe('external')
    expect(toPublicRow(entry(1, { payer: null }), lists).attribution).toBe('unknown')

    // The whole reason the enum exists: an unresolved payer must not be
    // counted as external (it would inflate the grant's unique-payer floor)
    // and must not be claimed as internal (we cannot evidence ownership).
    expect(toPublicRow(entry(1, { payer: adjacent }), lists).internal).toBeNull()

    // With no lists at all, nothing is external — everything is unknown.
    const empty = { internal: new Set<string>(), unresolved: new Set<string>() }
    expect(toPublicRow(entry(1, { payer: 'GSTRANGER' }), empty).attribution).toBe('unknown')
  })

  it('classifies by the digest of the payer, so a set of addresses matches nothing', () => {
    // PayerLists holds digests. A set built from clear addresses is a bug in
    // the caller, and must not half-work.
    const ours = 'GBB4TXJU6P3FTSDSTKSUWWNE5HRARDSGP3K5IHDZ4OUQEUCP4OCEBXHN'
    const wrong = { internal: new Set([ours]), unresolved: new Set<string>() }
    expect(toPublicRow(entry(1), wrong).attribution).toBe('external')
  })
})

describe('GET /v1/ledger — our own payers are not shown', () => {
  const OURS = 'GBB4TXJU6P3FTSDSTKSUWWNE5HRARDSGP3K5IHDZ4OUQEUCP4OCEBXHN'
  const BUYER = 'GBUYERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
  const ADJACENT = 'GUNRESOLVEDPAYERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
  const tx = (n: number) => String(n).padStart(64, 'a')

  async function ledgerEnv(internal: string | undefined, unresolved?: string): Promise<Env> {
    const { ns } = freshKv()
    const env = {
      MPP_STORE: ns,
      ATOMIC_STORE: freshAtomicStore().ns,
      LEDGER_INTERNAL_PAYERS: internal,
      LEDGER_UNRESOLVED_PAYERS: unresolved,
    } as unknown as Env
    await recordOrder(env, entry(1, { payer: OURS, protocol: 'mpp_charge' }))
    await recordOrder(env, entry(2, { payer: BUYER, protocol: 'mpp_charge' }))
    await recordOrder(env, entry(3, { payer: ADJACENT }))
    await recordOrder(env, entry(4, { payer: null, protocol: 'x402' }))
    await recordOrder(env, entry(5, { payer: OURS, upstream_status: 502, refund_status: 'refunded' }))
    return env
  }

  it.each([
    ['its sha256 digest', payerDigest(OURS)],
    ['the digest in upper case', payerDigest(OURS).toUpperCase()],
    ['the address itself', OURS],
  ])('hides the payer and the transaction of our own rows (listed as %s)', async (_label, listed) => {
    const env = await ledgerEnv(listed, ADJACENT)
    const text = await (await handleLedger(req('?limit=100'), env)).text()
    const body = JSON.parse(text)
    expect(body.count).toBe(5)
    const row = (id: string) => body.entries.find((e: any) => e.order_id === id)

    // Ours: counted, labelled, described; neither the wallet nor the tx.
    expect(row('ord_0001')).toMatchObject({
      service: 'firecrawl_scrape',
      protocol: 'mpp_charge',
      amount_usd: '0.002',
      status: 'delivered',
      upstream_status: 200,
      settlement_status: 'settled',
      internal: true,
      attribution: 'internal',
      payer: null,
      settlement_tx: null,
    })
    expect(typeof row('ord_0001').ts).toBe('string')
    expect(row('ord_0005')).toMatchObject({
      status: 'refunded',
      attribution: 'internal',
      payer: null,
      settlement_tx: null,
    })

    // Everyone else: exactly as before.
    expect(row('ord_0002')).toMatchObject({
      attribution: 'external',
      internal: false,
      payer: BUYER,
      settlement_tx: tx(2),
    })
    expect(row('ord_0003')).toMatchObject({
      attribution: 'unresolved',
      internal: null,
      payer: ADJACENT,
      settlement_tx: tx(3),
    })
    expect(row('ord_0004')).toMatchObject({
      attribution: 'unknown',
      internal: null,
      payer: null,
      settlement_tx: tx(4),
    })

    // Nothing in the whole response names our wallet: not the address, not
    // the transactions it signed, not the digest it is listed under.
    expect(text).not.toContain(OURS)
    expect(text).not.toContain(tx(1))
    expect(text).not.toContain(tx(5))
    expect(text.toLowerCase()).not.toContain(payerDigest(OURS))
    expect(body.by_protocol).toEqual({ mpp_charge: 2, x402: 1, unknown: 2 })
  })

  it('answers ?tx= for one of our own payments with the same hidden row', async () => {
    const env = await ledgerEnv(payerDigest(OURS), ADJACENT)
    const res = await handleLedger(req(`?tx=${tx(1)}`), env)
    expect(res.status).toBe(200)
    const text = await res.text()
    const body = JSON.parse(text)
    // What our own E2E scripts read from this lookup is all still there.
    expect(body.entry).toMatchObject({
      order_id: 'ord_0001',
      protocol: 'mpp_charge',
      status: 'delivered',
      settlement_status: 'settled',
      attribution: 'internal',
      payer: null,
      settlement_tx: null,
    })
    expect(text).not.toContain(OURS)
    expect(text).not.toContain(tx(1))
  })

  it('answers ?tx= for anyone else with the payer and the hash, as before', async () => {
    const env = await ledgerEnv(payerDigest(OURS), ADJACENT)
    const body = (await (await handleLedger(req(`?tx=${tx(2)}`), env)).json()) as any
    expect(body.entry).toMatchObject({
      order_id: 'ord_0002',
      attribution: 'external',
      payer: BUYER,
      settlement_tx: tx(2),
    })
  })

  it('passes a reason code on a hidden row and drops free text that could name the wallet', () => {
    const lists = { internal: payerDigestSet(OURS), unresolved: new Set<string>() }
    const reasonOf = (payer: string, settlement_error_reason: string) =>
      toPublicRow(entry(1, { payer, settlement_status: 'failed', settlement_error_reason }), lists)
        .settlement_error_reason

    // The codes the settlement path produces today.
    expect(reasonOf(OURS, 'settle_wait_exceeded')).toBe('settle_wait_exceeded')
    expect(reasonOf(OURS, 'invalid_exact_stellar_signature_expiration_too_far')).toBe(
      'invalid_exact_stellar_signature_expiration_too_far',
    )
    // Anything that is not a code is withheld on our own rows.
    expect(reasonOf(OURS, `transfer from ${OURS} failed`)).toBeUndefined()
    expect(reasonOf(OURS, `tx ${tx(1)} expired`)).toBeUndefined()
    expect(reasonOf(OURS, tx(1).replace(/^a/, 'b'))).toBeUndefined()
    expect(reasonOf(OURS, 'a'.repeat(64))).toBeUndefined()
    expect(reasonOf(OURS, 'Settle Wait Exceeded')).toBeUndefined()
    // Everyone else's rows are untouched, free text included.
    expect(reasonOf(BUYER, `transfer from ${BUYER} failed`)).toBe(`transfer from ${BUYER} failed`)
    expect(reasonOf(BUYER, 'settle_wait_exceeded')).toBe('settle_wait_exceeded')
  })

  it('shows every payer when no list is configured, since nothing is known to be ours', async () => {
    const env = await ledgerEnv(undefined)
    const body = (await (await handleLedger(req('?limit=100'), env)).json()) as any
    const first = body.entries.find((e: any) => e.order_id === 'ord_0001')
    expect(first).toMatchObject({ attribution: 'unknown', payer: OURS, settlement_tx: tx(1) })
  })

  it('does not hide a payer that is only on the unresolved list', async () => {
    // Unresolved is not ours: hiding it would claim it.
    const env = await ledgerEnv(payerDigest(BUYER), payerDigest(OURS))
    const body = (await (await handleLedger(req('?limit=100'), env)).json()) as any
    const first = body.entries.find((e: any) => e.order_id === 'ord_0001')
    expect(first).toMatchObject({ attribution: 'unresolved', payer: OURS, settlement_tx: tx(1) })
  })
})

describe('GET /v1/ledger — pagination', () => {
  it('honours limit and walks the whole set with next_cursor', async () => {
    const { ns } = freshKv()
    const env = { MPP_STORE: ns, ATOMIC_STORE: freshAtomicStore().ns } as unknown as Env
    await seed(env, 5)

    const first = (await (await handleLedger(req('?limit=2'), env)).json()) as any
    expect(first.entries).toHaveLength(2)
    expect(first.next_cursor).toBeTruthy()

    const second = (await (
      await handleLedger(req(`?limit=2&cursor=${encodeURIComponent(first.next_cursor)}`, '1.2.3.5'), env)
    ).json()) as any
    expect(second.entries).toHaveLength(2)
    expect(second.entries[0].order_id).not.toBe(first.entries[0].order_id)

    const third = (await (
      await handleLedger(req(`?limit=2&cursor=${encodeURIComponent(second.next_cursor)}`, '1.2.3.6'), env)
    ).json()) as any
    expect(third.entries).toHaveLength(1)
    expect(third.next_cursor).toBeNull()
  })

  it('caps limit at 100 rather than serving an unbounded page', async () => {
    const { ns } = freshKv()
    let requestedLimit = -1
    const spy = {
      ...ns,
      list: async (opts: any) => {
        requestedLimit = opts.limit
        return { keys: [], list_complete: true, cursor: '' }
      },
    } as unknown as KVNamespace
    const env = { MPP_STORE: spy, ATOMIC_STORE: freshAtomicStore().ns } as unknown as Env
    await handleLedger(req('?limit=5000'), env)
    expect(requestedLimit).toBe(100)
  })

  it('rejects a nonsense limit with 400', async () => {
    const { ns } = freshKv()
    const env = { MPP_STORE: ns, ATOMIC_STORE: freshAtomicStore().ns } as unknown as Env
    expect((await handleLedger(req('?limit=0'), env)).status).toBe(400)
    expect((await handleLedger(req('?limit=abc', '9.9.9.9'), env)).status).toBe(400)
  })
})

describe('GET /v1/ledger?tx=', () => {
  it('finds the single entry that settled with that transaction hash', async () => {
    const { ns } = freshKv()
    const env = { MPP_STORE: ns, ATOMIC_STORE: freshAtomicStore().ns } as unknown as Env
    await seed(env, 2)
    const tx = String(2).padStart(64, 'a')

    const body = (await (await handleLedger(req(`?tx=${tx}`), env)).json()) as any
    expect(body.ok).toBe(true)
    expect(body.entry.order_id).toBe('ord_0002')
    expect(body.entry.settlement_tx).toBe(tx)
  })

  it('404s for a well-formed hash that settled nothing here', async () => {
    const { ns } = freshKv()
    const env = { MPP_STORE: ns, ATOMIC_STORE: freshAtomicStore().ns } as unknown as Env
    await seed(env, 1)
    const res = await handleLedger(req(`?tx=${'b'.repeat(64)}`), env)
    expect(res.status).toBe(404)
    expect((await res.json()) as any).toMatchObject({ ok: false })
  })

  it('404s when the index points at a record that has expired', async () => {
    const { kv, ns } = freshKv()
    const env = { MPP_STORE: ns, ATOMIC_STORE: freshAtomicStore().ns } as unknown as Env
    await seed(env, 1)
    kv.delete(orderKey('ord_0001'))
    expect((await handleLedger(req(`?tx=${'a'.repeat(63)}1`), env)).status).toBe(404)
  })

  it('rejects a malformed hash before it reaches storage', async () => {
    const { ns } = freshKv()
    const env = { MPP_STORE: ns, ATOMIC_STORE: freshAtomicStore().ns } as unknown as Env
    expect((await handleLedger(req('?tx=notahash'), env)).status).toBe(400)
  })

  it('writes the tx index alongside the record, and skips it when unsettled', async () => {
    const { kv, ns } = freshKv()
    const env = { MPP_STORE: ns, ATOMIC_STORE: freshAtomicStore().ns } as unknown as Env
    await recordOrder(env, entry(7))
    expect(kv.get(txIndexKey(String(7).padStart(64, 'a')))).toBe('ord_0007')

    await recordOrder(env, entry(8, { settlement_ref: null }))
    expect([...kv.keys()].filter((k) => k.startsWith('mercury_order_tx:'))).toHaveLength(1)
  })
})

describe('GET /v1/ledger — rate limit', () => {
  it('allows 1 request per second per IP and 429s the second one', async () => {
    const { ns } = freshKv()
    const env = { MPP_STORE: ns, ATOMIC_STORE: freshAtomicStore().ns } as unknown as Env
    await seed(env, 1)

    expect((await handleLedger(req('', '5.5.5.5'), env)).status).toBe(200)
    const throttled = await handleLedger(req('', '5.5.5.5'), env)
    expect(throttled.status).toBe(429)
    expect(throttled.headers.get('Retry-After')).toBe('1')
    // A different caller is unaffected — the limit is per IP, not global.
    expect((await handleLedger(req('', '6.6.6.6'), env)).status).toBe(200)
  })

  it('holds under a concurrent burst — exactly one request gets through', async () => {
    const { ns } = freshKv()
    const env = { MPP_STORE: ns, ATOMIC_STORE: freshAtomicStore().ns } as unknown as Env
    await seed(env, 1)

    const results = await Promise.all(
      Array.from({ length: 10 }, () => handleLedger(req('', '7.7.7.7'), env)),
    )
    const statuses = results.map((r) => r.status)
    expect(statuses.filter((s) => s === 200)).toHaveLength(1)
    expect(statuses.filter((s) => s === 429)).toHaveLength(9)
  })

  it('lets the next window through', async () => {
    const { ns } = freshKv()
    const env = { MPP_STORE: ns, ATOMIC_STORE: freshAtomicStore().ns } as unknown as Env
    await seed(env, 1)
    expect(await ledgerRateLimit(env, '8.8.8.8', 1_000_000_000_000)).toBe('allow')
    expect(await ledgerRateLimit(env, '8.8.8.8', 1_000_000_000_500)).toBe('throttle')
    expect(await ledgerRateLimit(env, '8.8.8.8', 1_000_000_001_000)).toBe('allow')
  })

  it('fails CLOSED with 503 when the limiter itself is down', async () => {
    const { ns } = freshKv()
    const env = { MPP_STORE: ns, ATOMIC_STORE: brokenAtomicStore } as unknown as Env
    const res = await handleLedger(req('', '9.1.1.1'), env)
    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('1')
  })

  it('does not read storage at all once a caller is throttled', async () => {
    const { ns } = freshKv()
    let lists = 0
    const counting = {
      ...ns,
      list: async (opts: any) => {
        lists++
        return (ns as any).list(opts)
      },
    } as unknown as KVNamespace
    const env = { MPP_STORE: counting, ATOMIC_STORE: freshAtomicStore().ns } as unknown as Env
    await handleLedger(req('', '9.2.2.2'), env)
    await handleLedger(req('', '9.2.2.2'), env)
    expect(lists).toBe(1)
  })
})

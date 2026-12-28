/**
 * Order ledger (src/services/order-ledger.ts) — the per-call metadata
 * record from design doc §2.9. v1 stores order metadata only, never
 * response bodies, in a keyspace separate from ops-event data.
 */

import { describe, it, expect } from 'vitest'
import { recordOrder } from '../src/services/order-ledger'
import type { Env } from '../src/index'


describe('recordOrder', () => {

  it('swallows a KV write failure instead of throwing (must never turn into a 500 for an already-served call)', async () => {
    const env = {
      MPP_STORE: {
        put: async () => { throw new Error('KV unavailable') },
      },
    } as unknown as Env
    await expect(recordOrder(env, {
      order_id: 'ord_fail',
      ts: '2026-08-12T00:00:00.000Z',
      route_id: 'mercury_events_by_ledger',
      payer: null,
      amount_usd: '0.0005',
      settlement_ref: null,
      request_path: '/rest/events/by-ledger',
      upstream_status: 200,
      latency_ms: 5,
      refund_status: 'none',
    })).resolves.toBe(false)
  })
})

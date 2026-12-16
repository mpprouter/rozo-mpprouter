/**
 * Round 5: every release of a subsidy reservation goes through the outcome
 * decider (signer's cancel-or-read proof), and the scheduler-ready sweep.
 */

import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { sweepHeldSubsidyReservations } from '../src/routes/webhook'
import { reserveReferralSubsidy, readSubsidyGrant, type ReserveRequest } from '../src/referral/subsidy-reservation'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'

const SRC = new URL('../src/', import.meta.url).pathname
function walk(dir: string): string[] {
  const out: string[] = []
  for (const f of readdirSync(dir)) {
    const p = join(dir, f)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else if (p.endsWith('.ts') && !p.endsWith('.test.ts')) out.push(p)
  }
  return out
}

describe('release completeness: only the decider releases', () => {
  it('releaseSubsidyReservation( is called only inside decideSubsidyOutcome', () => {
    const hits: string[] = []
    for (const p of walk(SRC)) {
      const s = readFileSync(p, 'utf8')
      let i = s.indexOf('releaseSubsidyReservation(')
      while (i >= 0) {
        const rel = p.slice(SRC.length)
        if (rel === 'referral/subsidy-reservation.ts' && s.slice(Math.max(0, i - 30), i).includes('function ')) {
          hits.push('definition')
        } else if (rel === 'routes/webhook.ts') {
          const start = s.lastIndexOf('export async function ', i)
          hits.push(s.slice(start, s.indexOf('(', start)).replace('export async function ', 'webhook.ts:'))
        } else {
          hits.push(rel)
        }
        i = s.indexOf('releaseSubsidyReservation(', i + 1)
      }
    }
    expect(hits.sort()).toEqual(['definition', 'webhook.ts:decideSubsidyOutcome'])
  })

  it('the release route is reached only through that client and served only by the Durable Object', () => {
    const files: string[] = []
    for (const p of walk(SRC)) if (readFileSync(p, 'utf8').includes('/referral-subsidy/release')) files.push(p.slice(SRC.length))
    expect(files.sort()).toEqual(['mpp/atomic-store-do.ts', 'referral/subsidy-reservation.ts'])
  })

  it('the settle path has no direct release left', () => {
    const s = readFileSync(join(SRC, 'routes/webhook.ts'), 'utf8')
    expect(s).not.toMatch(/releaseSubsidyBeforeSend/)
  })
})

// ── sweepHeldSubsidyReservations ───────────────────────────────────────────

function req(g: string, over: Partial<ReserveRequest> = {}): ReserveRequest {
  return {
    grantId: g, executionId: `${g}:1`, amountAtomic: '2000000', dayUtc: '2026-12-16', binding: `pl_${g}|r|io_${g}|f`,
    creditId: `cr_${g}`, intentsOrderId: `io_${g}`, upstreamRef: `pl_${g}`,
    perOrderCapAtomic: '2000000', dailyCapAtomic: '100000000', totalCapAtomic: '100000000', ...over,
  }
}

const answer = (states: Record<string, string>) => async (executionId: string) => {
  const st = states[executionId]
  if (!st) return { ok: false as const, error: 'unreachable', status: 0 }
  return { ok: true as const, state: st as any, record: { executionId, state: st, fencedNow: st === 'fenced', signed: false } }
}

function env(ns = makeAtomicStoreMock()) {
  const kv = new Map<string, string>()
  return {
    ATOMIC_STORE: ns,
    MPP_STORE: {
      get: async (k: string) => kv.get(k) ?? null,
      put: async (k: string, v: string) => void kv.set(k, v),
      delete: async (k: string) => void kv.delete(k),
      list: async () => ({ keys: [], list_complete: true }),
    },
  } as any
}

describe('sweepHeldSubsidyReservations', () => {
  it('decides each held grant: fenced => released, refused => released, signed => signed, signing / error => kept', async () => {
    const e = env()
    for (const g of ['a', 'b', 'c', 'd', 'f']) expect((await reserveReferralSubsidy(e, req(g))).ok).toBe(true)
    const cor = answer({ 'a:1': 'fenced', 'b:1': 'refused', 'c:1': 'signed', 'd:1': 'signing' })
    const r = await sweepHeldSubsidyReservations(e, { olderThanMs: 0, limit: 10, nowMs: Date.now() + 1000, cancelOrRead: cor })
    expect(r).toMatchObject({ ok: true, listed: 5, released: 2, signed: 1, kept: 2 })
    expect((await readSubsidyGrant(e, 'a'))!.state).toBe('released')
    expect((await readSubsidyGrant(e, 'b'))!.state).toBe('released')
    expect((await readSubsidyGrant(e, 'c'))!.state).toBe('signed')
    expect((await readSubsidyGrant(e, 'd'))!.state).toBe('reserved')
    expect((await readSubsidyGrant(e, 'f'))!.state).toBe('reserved')
  })

  it('idempotent: a second run only revisits what is still held', async () => {
    const e = env()
    for (const g of ['a', 'd']) await reserveReferralSubsidy(e, req(g))
    const cor = answer({ 'a:1': 'fenced', 'd:1': 'signing' })
    const opts = { olderThanMs: 0, limit: 10, nowMs: Date.now() + 1000, cancelOrRead: cor }
    expect(await sweepHeldSubsidyReservations(e, opts)).toMatchObject({ listed: 2, released: 1, kept: 1 })
    // the released grant stays listed while its record-outcome is pending (rewards not configured here), but is not released twice
    expect(await sweepHeldSubsidyReservations(e, opts)).toMatchObject({ listed: 2, released: 0, kept: 1 })
  })

  it('bounded by limit and by age', async () => {
    const e = env()
    for (const g of ['a', 'b', 'c']) await reserveReferralSubsidy(e, req(g))
    const cor = answer({ 'a:1': 'signing', 'b:1': 'signing', 'c:1': 'signing' })
    expect(await sweepHeldSubsidyReservations(e, { olderThanMs: 0, limit: 2, nowMs: Date.now() + 1000, cancelOrRead: cor })).toMatchObject({ listed: 2 })
    expect(await sweepHeldSubsidyReservations(e, { olderThanMs: 60 * 60_000, limit: 10, nowMs: Date.now(), cancelOrRead: cor })).toMatchObject({ listed: 0 })
  })

  it('storage error: ok false, nothing decided', async () => {
    const broken = { ATOMIC_STORE: { idFromName: () => ({}), get: () => ({ fetch: async () => { throw new Error('x') } }) } } as any
    expect(await sweepHeldSubsidyReservations(broken, { olderThanMs: 0, limit: 10 })).toMatchObject({ ok: false, listed: 0 })
  })
})

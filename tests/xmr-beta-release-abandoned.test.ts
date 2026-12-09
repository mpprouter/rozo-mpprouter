/**
 * Daily-cap release for abandoned XMR orders (xmr-beta-watch.ts, store
 * releaseAbandonedReservation / rebookDailyReservation). The clock is faked
 * for Date only; providers and Coinbase are injected watch dependencies.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as alertModule from '../src/utils/alert'
import type * as storeModule from '../src/routes/xmr-beta-store'

const sent: string[] = []
vi.mock('../src/utils/alert', async (importOriginal) => {
  const real = await importOriginal<typeof alertModule>()
  return {
    ...real,
    alertSinkConfigured: () => true,
    sendAlert: vi.fn(async (_env: unknown, content: unknown) => {
      sent.push(String(content))
      return true
    }),
  }
})

let failRebook = 0
vi.mock('../src/routes/xmr-beta-store', async (importOriginal) => {
  const real = await importOriginal<typeof storeModule>()
  return {
    ...real,
    rebookDailyReservation: vi.fn(async (...args: Parameters<typeof real.rebookDailyReservation>) => {
      if (failRebook > 0) {
        failRebook--
        throw new Error('store down')
      }
      return real.rebookDailyReservation(...args)
    }),
  }
})

import type { Env } from '../src/index'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'
import { makeMoneroAddress } from './helpers/monero'
import { casRead } from '../src/routes/stripe-atomic'
import {
  rebookDailyReservation,
  releaseAbandonedReservation,
  takeBudgets,
  updateLinkRecord,
  type XmrAttempt,
} from '../src/routes/xmr-beta-store'
import { XMR_ALERT_LIMITS } from '../src/routes/xmr-beta-alerts'
import { abandonAfter, addXmrOpenOrder, listXmrOpenOrders, sweepXmrOpenOrders, type WatchDeps } from '../src/routes/xmr-beta-watch'
import type { ProviderOrderView } from '../src/routes/xmr-beta-providers'

const PL = 'pl_xmrReleaseTest01'
const ORDER = 'xmr_rrrrrrrrrrrrrrrrrrrrrrrr'
const T0 = Date.parse('2026-12-09T00:00:00Z')
const DAY = '2026-12-09'
const CAP = 300_000n
const CENTS = 100_000n
const M = 60_000

function kv() {
  const m = new Map<string, string>()
  return {
    get: async (k: string) => m.get(k) ?? null,
    put: async (k: string, v: string) => { m.set(k, v) },
    delete: async (k: string) => { m.delete(k) },
    list: async () => ({ keys: [], list_complete: true }),
  }
}

function makeEnv(): Env {
  return { XMR_BETA_MODE: 'on', ATOMIC_STORE: makeAtomicStoreMock(), MPP_STORE: kv() } as unknown as Env
}

function attempt(over: Partial<XmrAttempt> = {}): XmrAttempt {
  return {
    orderId: ORDER,
    state: 'active',
    claimedAt: T0,
    providerCalled: true,
    refundAddressProvided: true,
    provider: 'wagyu',
    chainId: 8453,
    xmrAtomic: '150000000000',
    requiredAtomic: '1000000000',
    estimatedAtomic: '1010000000',
    creditsCents: '97000',
    grossCents: CENTS.toString(),
    feeLabel: 'provider_fee',
    quoteId: null,
    merchant: 'OpenRouter, Inc',
    rozoPaymentId: '11111111-2222-4333-8444-555555555555',
    receiveAddress: '0x3333333333333333333333333333333333333333',
    rozoExpiresAt: new Date(T0 + 60 * M).toISOString(),
    providerOrderId: 'wg_order_rel',
    credential: 'abcdef01-2345-6789-abcd-ef0123456789',
    depositAddress: makeMoneroAddress(42, 5),
    extraId: null,
    expiresAt: new Date(T0 + 55 * M).toISOString(),
    lockUntil: T0 + 125 * M,
    ...over,
  }
}

function view(over: Partial<ProviderOrderView> = {}): ProviderOrderView {
  return {
    providerState: 'awaiting_deposit', state: 'awaiting_deposit', final: false, xmrReceived: null,
    confirmations: null, requiredConfirmations: null, usdcSent: null, payoutTxHash: null, refund: null,
    ...over,
  }
}

const EXPIRED = view({ providerState: 'expired', state: 'expired', xmrReceived: '0' })

function deps(v: () => ProviderOrderView | null, fulfillment: () => string | null = () => null): WatchDeps {
  return { readSwap: async () => v(), fulfillmentStatus: async () => fulfillment(), coinbaseSettled: async () => false }
}

function at(ms: number) {
  vi.setSystemTime(new Date(ms))
  return ms
}

async function dayTotal(env: Env): Promise<{ day: string | null; total: bigint; alerted80: boolean; alertedFull: boolean }> {
  const { value } = await casRead(env, 'budgets', 'xmr-beta:budget')
  if (!value) return { day: null, total: 0n, alerted80: false, alertedFull: false }
  const s = JSON.parse(value) as { d?: { day: string; res: Record<string, string>; alerted80?: boolean; alertedFull?: boolean } }
  const total = Object.values(s.d?.res ?? {}).reduce((a, c) => a + BigInt(c), 0n)
  return { day: s.d?.day ?? null, total, alerted80: Boolean(s.d?.alerted80), alertedFull: Boolean(s.d?.alertedFull) }
}

/** Reserve like the order route does, seed the attempt and the watch entry. */
async function openOrder(env: Env, a = attempt(), reserved: string | null = DAY, providerExp: string | null = new Date(T0 + 55 * M).toISOString()): Promise<void> {
  at(T0)
  const r = await takeBudgets(env, [], { id: a.orderId, cents: BigInt(a.grossCents), capCents: CAP })
  expect(r.ok).toBe(true)
  await updateLinkRecord(env, PL, (rec) => ({ next: { ...rec, attempts: [...rec.attempts, a] }, result: null }))
  await addXmrOpenOrder(env, a, PL, T0, reserved, providerExp)
}

beforeEach(() => {
  sent.length = 0
  vi.useFakeTimers({ toFake: ['Date'] })
  at(T0)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('abandoned-order release', () => {
  it('abandonAfter is the latest of the lock, Rozo expiry plus 60 min and (when asked) the provider deadline', () => {
    expect(abandonAfter(attempt())).toBe(T0 + 125 * M)
    expect(abandonAfter(attempt({ rozoExpiresAt: new Date(T0 + 90 * M).toISOString() }))).toBe(T0 + 150 * M)
    expect(abandonAfter(attempt({ lockUntil: undefined }))).toBeNull()
    expect(abandonAfter(attempt(), T0 + 200 * M)).toBe(T0 + 200 * M)
    expect(abandonAfter(attempt(), null)).toBeNull()
  })

  it('provider unreadable with no recorded provider deadline: never released', async () => {
    const env = makeEnv()
    await openOrder(env, attempt(), DAY, null)
    expect((await sweepXmrOpenOrders(env, at(T0 + 10 * 3_600_000), deps(() => null))).released).toBe(0)
    expect((await dayTotal(env)).total).toBe(CENTS)
  })

  it('provider still "awaiting" before its own longer deadline: not released', async () => {
    const env = makeEnv()
    await openOrder(env, attempt(), DAY, new Date(T0 + 6 * 3_600_000).toISOString())
    expect((await sweepXmrOpenOrders(env, at(T0 + 3 * 3_600_000), deps(() => view()))).released).toBe(0)
    expect((await sweepXmrOpenOrders(env, at(T0 + 6 * 3_600_000 + M), deps(() => view()))).released).toBe(1)
  })

  it('money seen once is latched: a later empty router read does not allow a release', async () => {
    const env = makeEnv()
    await openOrder(env)
    let status: string | null = 'manual_review'
    await sweepXmrOpenOrders(env, at(T0 + 20 * M), deps(() => view(), () => status))
    status = null
    expect((await sweepXmrOpenOrders(env, at(T0 + 130 * M), deps(() => EXPIRED, () => status))).released).toBe(0)
    expect((await dayTotal(env)).total).toBe(CENTS)
  })

  it('a stale poller cannot release after another poller saw money (keep mark in the budget record)', async () => {
    const env = makeEnv()
    await openOrder(env)
    at(T0 + 130 * M)
    expect(await rebookDailyReservation(env, DAY, ORDER, CENTS)).toBe('present')
    expect(await releaseAbandonedReservation(env, DAY, ORDER)).toBe('kept')
    expect((await dayTotal(env)).total).toBe(CENTS)
  })

  it('releases once when the provider reports expired with no deposit after every window', async () => {
    const env = makeEnv()
    await openOrder(env)
    expect((await dayTotal(env)).total).toBe(CENTS)
    // Window not over yet: no release.
    expect((await sweepXmrOpenOrders(env, at(T0 + 60 * M), deps(() => EXPIRED))).released).toBe(0)
    expect((await dayTotal(env)).total).toBe(CENTS)
    const r = await sweepXmrOpenOrders(env, at(T0 + 130 * M), deps(() => EXPIRED))
    expect(r.released).toBe(1)
    expect((await dayTotal(env)).total).toBe(0n)
    expect((await listXmrOpenOrders(env))[0].released).toBe('released')
    // Later polls do not release again.
    const r2 = await sweepXmrOpenOrders(env, at(T0 + 130 * M + XMR_ALERT_LIMITS.lateDepositPollMs), deps(() => EXPIRED))
    expect(r2.released).toBe(0)
    expect(sent).toHaveLength(0)
  })

  it('two concurrent ticks release once and never touch another order', async () => {
    const env = makeEnv()
    at(T0)
    await takeBudgets(env, [], { id: 'xmr_other_order_reservation', cents: 50_000n, capCents: CAP })
    await openOrder(env)
    const now = at(T0 + 130 * M)
    const [a, b] = await Promise.all([
      sweepXmrOpenOrders(env, now, deps(() => EXPIRED)),
      sweepXmrOpenOrders(env, now, deps(() => EXPIRED)),
    ])
    expect(a.released + b.released).toBe(1)
    expect((await dayTotal(env)).total).toBe(50_000n)
    // The store helper itself is idempotent.
    expect(await releaseAbandonedReservation(env, DAY, ORDER)).toBe('absent')
    expect((await dayTotal(env)).total).toBe(50_000n)
  })

  it('never releases after any deposit was seen', async () => {
    const env = makeEnv()
    await openOrder(env)
    // An earlier poll saw a deposit, then the provider says expired.
    await sweepXmrOpenOrders(env, at(T0 + 30 * M), deps(() => view({ providerState: 'processing', state: 'deposit_detected', xmrReceived: '0.150000000000' })))
    const r = await sweepXmrOpenOrders(env, at(T0 + 130 * M), deps(() => EXPIRED))
    expect(r.released).toBe(0)
    expect((await dayTotal(env)).total).toBe(CENTS)
  })

  it('never releases while a router record exists (paid, held or settling)', async () => {
    const env = makeEnv()
    await openOrder(env)
    for (const status of ['manual_review', 'payin_seen', 'capture_pending']) {
      const r = await sweepXmrOpenOrders(env, at(T0 + 130 * M + 20 * M * ['manual_review', 'payin_seen', 'capture_pending'].indexOf(status)), deps(() => EXPIRED, () => status))
      expect(r.released).toBe(0)
    }
    expect((await dayTotal(env)).total).toBe(CENTS)
  })

  it('never releases a failed or refunded swap', async () => {
    const env = makeEnv()
    await openOrder(env)
    const r = await sweepXmrOpenOrders(env, at(T0 + 130 * M), deps(() => view({ providerState: 'failed', state: 'review', xmrReceived: '0.150000000000' })))
    expect(r.released).toBe(0)
    expect((await dayTotal(env)).total).toBe(CENTS)
  })

  it('provider unreadable: releases only after every window with no deposit ever seen', async () => {
    const env = makeEnv()
    await openOrder(env)
    expect((await sweepXmrOpenOrders(env, at(T0 + 100 * M), deps(() => null))).released).toBe(0)
    expect((await sweepXmrOpenOrders(env, at(T0 + 130 * M), deps(() => null))).released).toBe(1)
    expect((await dayTotal(env)).total).toBe(0n)
  })

  it('cross-day: a reservation booked on a day that is over is left alone', async () => {
    const env = makeEnv()
    await openOrder(env, attempt({ lockUntil: T0 + 30 * 3_600_000, rozoExpiresAt: new Date(T0 + 28 * 3_600_000).toISOString() }))
    const r = await sweepXmrOpenOrders(env, at(T0 + 30 * 3_600_000 + M), deps(() => EXPIRED))
    expect(r.released).toBe(0)
    expect((await listXmrOpenOrders(env))[0].released).toBe('day_over')
    expect((await dayTotal(env)).day).toBe(DAY)
    expect((await dayTotal(env)).total).toBe(CENTS)
  })

  it('an entry without a booking day (indexed before this change) is never released', async () => {
    const env = makeEnv()
    await openOrder(env, attempt(), null)
    expect((await sweepXmrOpenOrders(env, at(T0 + 130 * M), deps(() => EXPIRED))).released).toBe(0)
    expect((await dayTotal(env)).total).toBe(CENTS)
  })

  it('late deposit after release: payment untouched, booked back to its day, one alert with the ids', async () => {
    const env = makeEnv()
    await openOrder(env)
    await sweepXmrOpenOrders(env, at(T0 + 130 * M), deps(() => EXPIRED))
    expect((await dayTotal(env)).total).toBe(0n)
    const late = view({ providerState: 'expired', state: 'review', xmrReceived: '0.150000000000' })
    await sweepXmrOpenOrders(env, at(T0 + 130 * M + XMR_ALERT_LIMITS.lateDepositPollMs), deps(() => late))
    await sweepXmrOpenOrders(env, at(T0 + 130 * M + 2 * XMR_ALERT_LIMITS.lateDepositPollMs), deps(() => late))
    const after = sent.filter((t) => t.includes('AFTER its daily-cap reservation was released'))
    expect(after).toHaveLength(1)
    expect(after[0]).toContain(`Booked back to UTC ${DAY}`)
    expect(after[0]).toContain(`XMR order: ${ORDER}`)
    expect(after[0]).toContain('swap ID: wg_order_rel')
    expect((await dayTotal(env)).total).toBe(CENTS)
  })

  it('a failed re-book is retried after the alert went out, and the entry is kept until it succeeds', async () => {
    const env = makeEnv()
    await openOrder(env)
    await sweepXmrOpenOrders(env, at(T0 + 130 * M), deps(() => EXPIRED))
    failRebook = 1
    await sweepXmrOpenOrders(env, at(T0 + 130 * M + XMR_ALERT_LIMITS.lateDepositPollMs), deps(() => EXPIRED, () => 'paid'))
    expect(sent.filter((t) => t.includes('Booking it back failed'))).toHaveLength(1)
    expect((await dayTotal(env)).total).toBe(0n)
    expect(await listXmrOpenOrders(env)).toHaveLength(1)
    const r = await sweepXmrOpenOrders(env, at(T0 + 130 * M + 2 * XMR_ALERT_LIMITS.lateDepositPollMs), deps(() => EXPIRED, () => 'paid'))
    expect((await dayTotal(env)).total).toBe(CENTS)
    expect(r.removed).toBe(1)
    expect(sent.filter((t) => t.includes('AFTER its daily-cap reservation was released'))).toHaveLength(1)
  })

  it('a failed router-record read blocks the release', async () => {
    const env = makeEnv()
    await openOrder(env)
    const failing: WatchDeps = { ...deps(() => EXPIRED), fulfillmentStatus: async () => { throw new Error('kv down') } }
    expect((await sweepXmrOpenOrders(env, at(T0 + 130 * M), failing)).released).toBe(0)
    expect((await dayTotal(env)).total).toBe(CENTS)
  })

  it('release done but its mark lost: a later payment is still booked back and alerted', async () => {
    const env = makeEnv()
    await openOrder(env)
    at(T0 + 130 * M)
    expect(await releaseAbandonedReservation(env, DAY, ORDER)).toBe('released')
    expect((await listXmrOpenOrders(env))[0].released).toBeUndefined()
    const r = await sweepXmrOpenOrders(env, at(T0 + 140 * M), deps(() => EXPIRED, () => 'paid'))
    expect((await dayTotal(env)).total).toBe(CENTS)
    expect(sent.filter((t) => t.includes('AFTER its daily-cap reservation was released'))).toHaveLength(1)
    expect(r.removed).toBe(1)
  })

  it('a paid order that was never released books nothing and sends no release alert', async () => {
    const env = makeEnv()
    await openOrder(env)
    const r = await sweepXmrOpenOrders(env, at(T0 + 40 * M), deps(() => view({ providerState: 'completed', state: 'usdc_sent', final: true, xmrReceived: '0.150000000000' }), () => 'paid'))
    expect(r.removed).toBe(1)
    expect((await dayTotal(env)).total).toBe(CENTS)
    expect(sent).toHaveLength(0)
  })

  it('settled after release on a later day: alert says the day was exceeded, nothing booked', async () => {
    const env = makeEnv()
    await openOrder(env)
    await sweepXmrOpenOrders(env, at(T0 + 130 * M), deps(() => EXPIRED))
    const nextDay = at(T0 + 25 * 3_600_000)
    const r = await sweepXmrOpenOrders(env, nextDay, deps(() => EXPIRED, () => 'paid'))
    expect(r.removed).toBe(1)
    const after = sent.filter((t) => t.includes('AFTER its daily-cap reservation was released'))
    expect(after).toHaveLength(1)
    expect(after[0]).toContain('is over, so it was not booked back')
  })

  it('80% and first-refusal alerts still fire once per day across releases', async () => {
    const env = makeEnv()
    at(T0)
    const a = await takeBudgets(env, [], { id: 'o1', cents: 250_000n, capCents: CAP })
    expect(a).toMatchObject({ ok: true, crossed80: true })
    expect(await releaseAbandonedReservation(env, DAY, 'o1')).toBe('released')
    // Climbing past 80% again the same day does not re-fire.
    const b = await takeBudgets(env, [], { id: 'o2', cents: 250_000n, capCents: CAP })
    expect(b).toMatchObject({ ok: true, crossed80: false })
    const refused = await takeBudgets(env, [], { id: 'o3', cents: 100_000n, capCents: CAP })
    expect(refused).toMatchObject({ ok: false, reason: 'daily', firstRefusalToday: true })
    expect(await releaseAbandonedReservation(env, DAY, 'o2')).toBe('released')
    // After a release there is room again; a later refusal is not "first".
    expect(await takeBudgets(env, [], { id: 'o4', cents: 250_000n, capCents: CAP })).toMatchObject({ ok: true })
    expect(await takeBudgets(env, [], { id: 'o5', cents: 100_000n, capCents: CAP })).toMatchObject({ ok: false, firstRefusalToday: false })
    // Rebooking never refuses and keeps the flags.
    expect(await rebookDailyReservation(env, DAY, 'o2', 250_000n)).toBe('rebooked')
    expect(await dayTotal(env)).toMatchObject({ total: 500_000n, alerted80: true, alertedFull: true })
    expect(await rebookDailyReservation(env, DAY, 'o2', 250_000n)).toBe('present')
  })
})

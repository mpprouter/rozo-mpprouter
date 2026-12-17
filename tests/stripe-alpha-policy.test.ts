import { describe, expect, it } from 'vitest'
import { canAllocate, stripeEnabled, stripeSwitch, stripeWindow, lockWindow } from '../src/routes/stripe-alpha-policy'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'
import type { Env } from '../src/index'

const m = 60_000
describe('Stripe alpha limits', () => {
  it.each([null, 'off', 'invalid', 'only:', 'only:cpis_other', 'only:cpis_a', 'on'])('gates %s', async value => {
    const env = { MPP_STORE: { get: async () => value } } as unknown as Env
    expect(stripeEnabled(await stripeSwitch(env), 'cpis_a')).toBe(value === 'on' || value === 'only:cpis_a')
  })
  it('fails closed on unavailable storage', async () => {
    expect(await stripeSwitch({} as Env)).toBe('off')
    await expect(lockWindow({} as Env, 'cpis_a', 60*m, 60*m)).rejects.toThrow()
  })
  it('requires 45 minutes initially and five remaining for a switch', () => {
    expect(canAllocate(0, NaN)).toBe(false)
    expect(canAllocate(0, 45*m)).toBe(true)
    expect(canAllocate(1000, 45*m)).toBe(false)
    const first = stripeWindow(0, 60*m, 60*m)
    expect(canAllocate(25*m, 60*m, first)).toBe(true)
    expect(canAllocate(25*m + 1, 60*m, first)).toBe(false)
    expect(stripeWindow(25*m, 85*m, 85*m, first).expiresAt).toBe(30*m)
    expect(stripeWindow(0, 60*m, 20*m).expiresAt).toBe(20*m)
    expect(stripeWindow(0, 43*m, 60*m).expiresAt).toBe(28*m)
  })
  it('locks the earliest deadline across concurrent requests', async () => {
    const env = { ATOMIC_STORE: makeAtomicStoreMock() } as unknown as Env
    const now = Date.now()
    await Promise.all([20, 25].map(n => lockWindow(env, 'cpis_lock', now+60*m, now+n*m)))
    const later = await lockWindow(env, 'cpis_lock', now+90*m, now+90*m)
    expect(later.expiresAt).toBe(now+20*m)
    expect(later.validBefore).toBe(now+60*m)
  })
})

import { updateStripeBudget, casRead, casCommit } from '../src/routes/stripe-atomic'

describe('UTC Stripe budget', () => {
  const now = Date.parse('2026-12-17T23:59:00Z')
  const a = { op: 'hold' as const, key: 'cpis_a', amount: '100000000', cap: '120000000', owner: 'first', now, until: now + 60*m }
  it('keeps one hold across assets and midnight, converting it to spend in the existing ledger', async () => {
    const env = { ATOMIC_STORE: makeAtomicStoreMock() } as unknown as Env
    const b = { ...a, key: 'cpis_b', now: now + m }
    expect((await updateStripeBudget(env, a)).ok).toBe(true)
    expect((await updateStripeBudget(env, { ...a, owner: 'second' })).ok).toBe(true)
    await updateStripeBudget(env, { ...a, op: 'release' })
    expect((await updateStripeBudget(env, b)).ok).toBe(false)
    expect((await updateStripeBudget(env, { ...a, op: 'spend', now: now+m })).before).toBe('0')
    const day = 'stripe-daily-spent:2026-12-18'
    expect((await casRead(env, day)).value).toBe(a.amount)
    expect(await casCommit(env, day, 0, '0')).toBe(false)
    expect((await updateStripeBudget(env, { ...b, amount: '20000001' })).ok).toBe(false)
    expect((await updateStripeBudget(env, { ...b, amount: '20000000' })).ok).toBe(true)
  })
  it('releases a refused allocation, expires uncertain holds and rejects corrupt counters', async () => {
    const env = { ATOMIC_STORE: makeAtomicStoreMock() } as unknown as Env
    await updateStripeBudget(env, a)
    await updateStripeBudget(env, { ...a, op: 'release' })
    expect((await updateStripeBudget(env, { ...a, key: 'cpis_b' })).ok).toBe(true)
    expect((await updateStripeBudget(env, { ...a, now: a.until, until: a.until+m })).ok).toBe(true)
    await casCommit(env, 'stripe-daily-spent:2026-12-17', 0, 'broken')
    await expect(updateStripeBudget(env, a)).rejects.toThrow()
  })
})

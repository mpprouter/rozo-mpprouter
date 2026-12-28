/**
 * DO CAS daily rate-limit counter (src/mpp/rate-limit-do.ts), the
 * mechanism enforcing Mercury's 1,000 calls/day cap.
 */

import { describe, it, expect } from 'vitest'
import { checkAndBumpDailyLimit, peekDailyLimit, secondsUntilUtcMidnight } from '../src/mpp/rate-limit-do'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'
import type { Env } from '../src/index'

function makeEnv(): Env {
  return { ATOMIC_STORE: makeAtomicStoreMock() } as unknown as Env
}

describe('checkAndBumpDailyLimit', () => {

  it('refuses the call once the cap is hit and does NOT consume a slot on refusal', async () => {
    const env = makeEnv()
    const key = 'ratelimit:mercury:test-b'
    await checkAndBumpDailyLimit(env, key, 2)
    await checkAndBumpDailyLimit(env, key, 2)
    const over = await checkAndBumpDailyLimit(env, key, 2)
    expect(over.ok).toBe(false)
    expect(over.used).toBe(2)
    // Refused calls stay refused — the counter didn't advance past the cap.
    const overAgain = await checkAndBumpDailyLimit(env, key, 2)
    expect(overAgain).toEqual({ ok: false, used: 2, limit: 2 })
  })

})

describe('peekDailyLimit', () => {

  it('reflects slots already consumed by checkAndBumpDailyLimit', async () => {
    const env = makeEnv()
    const key = 'ratelimit:mercury:peek-b'
    await checkAndBumpDailyLimit(env, key, 2)
    await checkAndBumpDailyLimit(env, key, 2)
    const peek = await peekDailyLimit(env, key, 2)
    expect(peek).toEqual({ ok: false, used: 2, limit: 2 })
  })
})

describe('secondsUntilUtcMidnight', () => {
  it('counts down to the next UTC midnight', () => {
    expect(secondsUntilUtcMidnight(Date.parse('2026-08-12T23:59:00Z'))).toBe(60)
    expect(secondsUntilUtcMidnight(Date.parse('2026-08-12T00:00:00Z'))).toBe(24 * 60 * 60)
  })
})

import type { Env } from '../index'
import { casUpdate } from './stripe-atomic'

const MINUTE = 60_000
export const stripeSwitch = async (env: Env): Promise<string> => {
  try {
    const value = await env.MPP_STORE.get('tta:stripe_links')
    return value === 'on' || /^only:cpis_[a-zA-Z0-9_-]+$/.test(value ?? '') ? value! : 'off'
  } catch {
    return 'off'
  }
}

export function stripeEnabled(mode: string, key: string): boolean {
  return /^cpis_[a-zA-Z0-9_-]+$/.test(key) && (mode === 'on' || mode === 'only:' + key)
}

export interface Window {
  validBefore: number
  expiresAt: number
  upstreamEnds: number
}

export function stripeWindow(now: number, validBefore: number, upstreamEnds: number, previous?: Window): Window {
  validBefore = Math.min(validBefore, previous?.validBefore ?? Infinity)
  const expiresAt = Math.min(now + 30 * MINUTE, upstreamEnds, validBefore - 15 * MINUTE, previous?.expiresAt ?? Infinity)
  if (![expiresAt, validBefore, upstreamEnds].every(Number.isFinite)) throw new Error('Invalid Stripe deadline')
  return { expiresAt, validBefore, upstreamEnds: Math.max(previous?.upstreamEnds ?? 0, upstreamEnds) }
}

export function canAllocate(now: number, validBefore: number, previous?: Window): boolean {
  return Number.isFinite(validBefore) && (previous
    ? Math.min(previous.expiresAt, validBefore - 15 * MINUTE) >= now + 5 * MINUTE
    : validBefore >= now + 45 * MINUTE)
}

export function lockWindow(env: Env, key: string, validBefore: number, upstreamEnds: number) {
  return casUpdate<Window>(env, 'tta:window:' + key, raw => {
    const result = stripeWindow(Date.now(), validBefore, upstreamEnds, raw ? JSON.parse(raw) : undefined)
    return { op: 'set', value: JSON.stringify(result), result }
  })
}

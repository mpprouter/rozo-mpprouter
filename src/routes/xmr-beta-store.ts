/**
 * XMR Beta: per-link swap record, the XMR lock, the XMR tag and the quote log.
 *
 * Storage (no new binding, no schema):
 *   - Durable Object ATOMIC_STORE, one instance per payment link
 *     (`xmr-beta:link:<linkId>`, key `swap:<linkId>`): the swap attempts for that link,
 *     including the provider credential. Linearizable CAS (stripe-atomic.ts
 *     casRead / casUpdate), so two clicks can never both reach the provider.
 *   - Durable Object instance `xmr-beta:order:<orderId>` (key `link:<orderId>`): public
 *     order id to link id, written before the provider is called.
 *   - KV MPP_STORE `xmrb:tag:<linkId>`: the XMR tag read by the receipt guard
 *     in webhook.ts (written before a deposit address is ever shown).
 *   - KV MPP_STORE `xmrb:quote:<quoteId>`: every quote round (90 days).
 *
 * This module must not import create-invoice.ts or webhook.ts: both import it.
 */

import type { Env } from '../index'
import { casRead, casUpdate } from './stripe-atomic'
import type { XmrChainId, XmrProvider } from './xmr-beta-pricing'

// Keys also carry the id, so they stay distinct even if instances share storage.
export const swapKey = (linkId: string) => `swap:${linkId}`
export const indexKey = (orderId: string) => `link:${orderId}`
export const XMR_TAG_PREFIX = 'xmrb:tag:'
export const XMR_QUOTE_PREFIX = 'xmrb:quote:'
const XMR_TAG_TTL_S = 90 * 24 * 3600
const XMR_QUOTE_TTL_S = 90 * 24 * 3600

/** A `creating` attempt older than this is stale (the request died mid-flight). */
export const XMR_CREATING_STALE_MS = 3 * 60_000
/** After the Rozo order expires, the lock stays this long (intents settlement grace + margin). */
export const XMR_LOCK_GRACE_MS = 65 * 60_000
/** At most this many provider create attempts per link per window. */
export const XMR_MAX_ATTEMPTS = 2
export const XMR_ATTEMPT_WINDOW_MS = 30 * 60_000
const MAX_KEPT_ATTEMPTS = 12

export function linkInstance(linkId: string): string {
  return `xmr-beta:link:${linkId}`
}
export function orderInstance(orderId: string): string {
  return `xmr-beta:order:${orderId}`
}

export type XmrAttemptState =
  /** Claimed; Rozo order and provider create in progress. Locks the link. */
  | 'creating'
  /** Deposit address shown. Locks the link until lockUntil or a final provider state. */
  | 'active'
  /** Provider create outcome unknown. No address was shown. Lock released. */
  | 'create_unknown'
  /** Failed before or at the provider (refusal, Rozo error). No address shown. */
  | 'failed'
  /** Provider answered with a destination, chain, token or amount we did not ask for. Never shown. */
  | 'mismatch'
  /** Swap reached a final state (or expired unpaid); lock released. */
  | 'released'

export interface XmrAttempt {
  orderId: string
  state: XmrAttemptState
  claimedAt: number
  /** True once the provider create call was sent (counts toward XMR_MAX_ATTEMPTS). */
  providerCalled: boolean
  provider: XmrProvider
  chainId: XmrChainId
  xmrAtomic: string
  requiredAtomic: string
  estimatedAtomic: string
  creditsCents: string
  grossCents: string
  feeLabel: 'provider_fee' | 'estimated_provider_fee'
  quoteId: string | null
  merchant: string
  rozoPaymentId?: string
  receiveAddress?: string
  rozoExpiresAt?: string
  providerOrderId?: string
  /** Wagyu sessionId. Server only: never returned by any endpoint. */
  credential?: string | null
  depositAddress?: string
  extraId?: string | null
  /** Public deposit deadline: min(provider expiry, Rozo order expiry - 5 min). */
  expiresAt?: string
  lockUntil?: number
  failure?: string
  lastView?: { state: string; providerState: string; at: number }
}

export interface XmrLinkRecord {
  v: 1
  linkId: string
  attempts: XmrAttempt[]
}

export function parseRecord(raw: string | null, linkId: string): XmrLinkRecord {
  if (raw) {
    try {
      const r = JSON.parse(raw) as XmrLinkRecord
      if (r && r.v === 1 && Array.isArray(r.attempts)) return r
    } catch {
      // fall through: a corrupt record is treated as empty only for reads;
      // writers keep the CAS version so nothing is silently overwritten twice.
    }
  }
  return { v: 1, linkId, attempts: [] }
}

export function latestAttempt(rec: XmrLinkRecord): XmrAttempt | null {
  return rec.attempts.length ? rec.attempts[rec.attempts.length - 1] : null
}

/** Whether this attempt locks the link against any other checkout path now. */
export function attemptLocks(a: XmrAttempt | null, now: number): boolean {
  if (!a) return false
  if (a.state === 'creating') return now - a.claimedAt < XMR_CREATING_STALE_MS
  if (a.state === 'active') return typeof a.lockUntil === 'number' && now < a.lockUntil
  return false
}

export function attemptsInWindow(rec: XmrLinkRecord, now: number): number {
  return rec.attempts.filter((a) => a.providerCalled && now - a.claimedAt < XMR_ATTEMPT_WINDOW_MS).length
}

export async function readLinkRecord(env: Env, linkId: string): Promise<XmrLinkRecord> {
  const { value } = await casRead(env, swapKey(linkId), linkInstance(linkId))
  return parseRecord(value, linkId)
}

/**
 * Read-modify-write of the link record. `fn` must be pure and re-runnable
 * (CAS retry). Returning null commits nothing.
 */
export async function updateLinkRecord<R>(
  env: Env,
  linkId: string,
  fn: (rec: XmrLinkRecord) => { next: XmrLinkRecord | null; result: R },
): Promise<R> {
  return casUpdate(env, swapKey(linkId), (current) => {
    const { next, result } = fn(parseRecord(current, linkId))
    if (!next) return { op: 'noop', result }
    next.attempts = next.attempts.slice(-MAX_KEPT_ATTEMPTS)
    return { op: 'set', value: JSON.stringify(next), result }
  }, linkInstance(linkId))
}

/** Patch one attempt (by orderId). Returns the patched attempt, or null if it is gone. */
export async function patchAttempt(
  env: Env,
  linkId: string,
  orderId: string,
  patch: (a: XmrAttempt) => Partial<XmrAttempt> | null,
): Promise<XmrAttempt | null> {
  return updateLinkRecord(env, linkId, (rec) => {
    const i = rec.attempts.findIndex((a) => a.orderId === orderId)
    if (i < 0) return { next: null, result: null }
    const p = patch(rec.attempts[i])
    if (!p) return { next: null, result: rec.attempts[i] }
    const attempts = [...rec.attempts]
    attempts[i] = { ...attempts[i], ...p }
    return { next: { ...rec, attempts }, result: attempts[i] }
  })
}

export async function writeOrderIndex(env: Env, orderId: string, linkId: string): Promise<void> {
  await casUpdate(env, indexKey(orderId), (current) => {
    if (current === linkId) return { op: 'noop', result: undefined }
    if (current) throw new Error('xmr order index collision')
    return { op: 'set', value: linkId, result: undefined }
  }, orderInstance(orderId))
}

export async function readOrderIndex(env: Env, orderId: string): Promise<string | null> {
  const { value } = await casRead(env, indexKey(orderId), orderInstance(orderId))
  return value
}

// ── XMR lock (read by create-invoice and the TRON / TON alpha route) ─────────

export const XMR_SWAP_ACTIVE_CODE = 'XMR_SWAP_ACTIVE'
export const XMR_SWAP_ACTIVE_MESSAGE =
  'An XMR payment is in progress for this payment link. Do not pay it another way. ' +
  'Follow the XMR payment page, or contact hi@rozo.ai.'

export type XmrLockState =
  | { locked: false }
  | { locked: true; orderId: string; rozoPaymentId: string | null }
  | { locked: 'unknown' }

/**
 * Whether an XMR swap currently locks this link. Never throws. With no
 * ATOMIC_STORE binding (unit tests of unrelated routes) there is no lock.
 */
export async function readXmrLock(env: Env, linkId: string | null | undefined, now = Date.now()): Promise<XmrLockState> {
  if (!linkId || !(env as { ATOMIC_STORE?: unknown }).ATOMIC_STORE) return { locked: false }
  try {
    const rec = await readLinkRecord(env, linkId)
    const a = latestAttempt(rec)
    if (a && attemptLocks(a, now)) return { locked: true, orderId: a.orderId, rozoPaymentId: a.rozoPaymentId ?? null }
    return { locked: false }
  } catch {
    return { locked: 'unknown' }
  }
}

/**
 * The response another checkout path must give while the link is XMR-locked,
 * or null to proceed. An unreadable lock fails CLOSED while XMR Beta is on
 * (an in-flight swap could otherwise be re-pointed) and OPEN while it is off
 * (no new swap can start, and checkout must not depend on this read).
 */
export function xmrLockBlockResponse(env: Env, lock: XmrLockState, linkId: string): Response | null {
  if (lock.locked === false) return null
  if (lock.locked === 'unknown') {
    if (!xmrBetaEnabled(env)) return null
    return new Response(JSON.stringify({
      ok: false,
      code: 'XMR_LOCK_UNVERIFIED',
      message: 'Could not verify this payment link right now. Please retry shortly.',
      error: { code: 'XMR_LOCK_UNVERIFIED', message: 'Could not verify this payment link right now. Please retry shortly.' },
      linkId,
    }), { status: 503, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'retry-after': '5' } })
  }
  return new Response(JSON.stringify({
    ok: false,
    code: XMR_SWAP_ACTIVE_CODE,
    message: XMR_SWAP_ACTIVE_MESSAGE,
    error: { code: XMR_SWAP_ACTIVE_CODE, message: XMR_SWAP_ACTIVE_MESSAGE },
    linkId,
    rozoPaymentId: lock.rozoPaymentId,
  }), { status: 409, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
}

export function xmrBetaEnabled(env: { XMR_BETA_ENABLED?: string }): boolean {
  return String(env.XMR_BETA_ENABLED ?? '').trim().toLowerCase() === 'true'
}

// ── XMR tag (read by the receipt guard) ─────────────────────────────────────

export async function writeXmrTag(env: Env, linkId: string, orderId: string): Promise<void> {
  await env.MPP_STORE.put(`${XMR_TAG_PREFIX}${linkId}`, JSON.stringify({ orderId, at: new Date().toISOString() }), {
    expirationTtl: XMR_TAG_TTL_S,
  })
}

/** Never throws; an unreadable tag counts as absent (the order metadata is the second signal). */
export async function isXmrTaggedLink(env: Env, linkId: string): Promise<boolean> {
  try {
    const v = await env.MPP_STORE.get(`${XMR_TAG_PREFIX}${linkId}`)
    return typeof v === 'string' && v.length > 0
  } catch {
    return false
  }
}

/** Provenance label create-invoice stores as metadata.client on an XMR order. */
export const XMR_CLIENT_LABEL = 'xmr-beta'

// ── Quote log ────────────────────────────────────────────────────────────────

export interface XmrQuoteLog {
  quoteId: string
  quotedAt: string
  referencePrice: string
  xmrAmount: string
  creditsCents: string
  grossCents: string
  requiredAtomic: string
  linkId: string | null
  chosen: { provider: XmrProvider; chainId: XmrChainId; estimatedAtomic: string } | null
  outcome: 'ok' | string
  providers: Array<{
    provider: XmrProvider
    chainId: XmrChainId
    available: boolean
    estUsdc: string | null
    belowMinimum: boolean
    minimum: string | null
    validUntil: string | null
    providerValuationUsd: string | null
    fee: { explicitRate: number | null; fields: Record<string, unknown> | null; allIn: boolean }
    error: string | null
  }>
}

export async function writeQuoteLog(env: Env, log: XmrQuoteLog): Promise<void> {
  try {
    await env.MPP_STORE.put(`${XMR_QUOTE_PREFIX}${log.quoteId}`, JSON.stringify(log), { expirationTtl: XMR_QUOTE_TTL_S })
  } catch {
    console.warn('[xmr-beta] quote log write failed', log.quoteId)
  }
}

export async function readQuoteLog(env: Env, quoteId: string): Promise<XmrQuoteLog | null> {
  if (!/^xq_[0-9a-f]{24}$/.test(quoteId)) return null
  try {
    const raw = await env.MPP_STORE.get(`${XMR_QUOTE_PREFIX}${quoteId}`)
    return raw ? (JSON.parse(raw) as XmrQuoteLog) : null
  } catch {
    return null
  }
}

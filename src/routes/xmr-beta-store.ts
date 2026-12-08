/**
 * XMR Beta: per-link swap record, the per-link mutual exclusion between XMR
 * swaps and every other order-mutating checkout path, the XMR origin used by
 * the receipt guard, provider budgets and the quote log.
 *
 * Storage (no new binding, no schema):
 *   - Durable Object ATOMIC_STORE, one instance per payment link
 *     (`xmr-beta:link:<linkId>`, key `swap:<linkId>`): the swap attempts for
 *     that link (including the provider credential) and the short checkout
 *     leases. Linearizable CAS (stripe-atomic.ts), so the XMR claim and every
 *     checkout lease are decided in ONE atomic domain per link.
 *   - Durable Object instance `xmr-beta:order:<orderId>` (key `link:<orderId>`):
 *     public order id to link id, written before the provider is called.
 *   - Durable Object instance `xmr-beta:budget`: shared-egress provider budgets.
 *   - KV MPP_STORE `xmrb:quote:<quoteId>`: every quote round (90 days).
 *
 * Mutual exclusion (per link):
 *   - create-invoice (Coinbase / rozotest) and the TRON / TON alpha option take
 *     a checkout LEASE before any order read or write and release it when they
 *     answer. A lease is refused while an XMR attempt locks the link.
 *   - The XMR claim is refused while any checkout lease is live.
 *   Both decisions run inside the same CAS on the same key, so either order of
 *   arrival is safe: a checkout request can never mutate the order while an
 *   XMR swap is being created or is active, and an XMR swap never starts while
 *   a checkout request is mid-flight. A lease that is never released (the
 *   isolate died) expires after CHECKOUT_LEASE_MS.
 *   An unreadable record always fails CLOSED, whatever the kill switch says:
 *   the switch only gates creating new swaps.
 *
 * This module must not import create-invoice.ts or webhook.ts: both import it.
 */

import type { Env } from '../index'
import { casDeleteIfValue, casRead, casUpdate } from './stripe-atomic'
import type { XmrChainId, XmrProvider } from './xmr-beta-pricing'

// Keys also carry the id, so they stay distinct even if instances share storage.
export const swapKey = (linkId: string) => `swap:${linkId}`
export const indexKey = (orderId: string) => `link:${orderId}`
export const XMR_QUOTE_PREFIX = 'xmrb:quote:'
const XMR_QUOTE_TTL_S = 90 * 24 * 3600

/** A `creating` attempt older than this is stale (the request died mid-flight). */
export const XMR_CREATING_STALE_MS = 3 * 60_000
/**
 * After the Rozo order expires, an active swap keeps the link locked this
 * long (intents settlement grace of 60 min plus 5 min). This is also the
 * safety period: a swap is released earlier only on a trusted final state
 * (provider refunded, or the invoice paid and the Rozo payout completed).
 * Provider `expired` / `failed` never release early (not final at Wagyu).
 */
export const XMR_LOCK_GRACE_MS = 65 * 60_000
/** At most this many provider create attempts per link per window. */
export const XMR_MAX_ATTEMPTS = 2
export const XMR_ATTEMPT_WINDOW_MS = 30 * 60_000
/** A checkout lease covers one create-invoice / alpha request; it expires on its own after this. */
export const CHECKOUT_LEASE_MS = 120_000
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
  /** Deposit address shown. Locks the link until lockUntil or a trusted final state. */
  | 'active'
  /** Provider create outcome unknown. No address was shown. Lock released. */
  | 'create_unknown'
  /** Failed before or at the provider (refusal, Rozo error, budget). No address shown. */
  | 'failed'
  /** Provider answered with a destination, chain, token or amount we did not ask for. Never shown. */
  | 'mismatch'
  /** Swap reached a trusted final state; lock released. */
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
  /** Live checkout leases: holder id to expiry (ms). */
  leases?: Record<string, number>
}

/** Absent = empty record. A present but unreadable record THROWS (callers fail closed). */
export function parseRecord(raw: string | null, linkId: string): XmrLinkRecord {
  if (raw === null || raw === '') return { v: 1, linkId, attempts: [] }
  const r = JSON.parse(raw) as XmrLinkRecord
  if (!r || r.v !== 1 || !Array.isArray(r.attempts)) throw new Error('xmr link record unreadable')
  return r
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

export function liveLeases(rec: XmrLinkRecord, now: number): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [k, until] of Object.entries(rec.leases ?? {})) if (typeof until === 'number' && until > now) out[k] = until
  return out
}

export function attemptsInWindow(rec: XmrLinkRecord, now: number): number {
  return rec.attempts.filter((a) => a.providerCalled && now - a.claimedAt < XMR_ATTEMPT_WINDOW_MS).length
}

function isEmpty(rec: XmrLinkRecord): boolean {
  return rec.attempts.length === 0 && Object.keys(rec.leases ?? {}).length === 0
}

export async function readLinkRecord(env: Env, linkId: string): Promise<XmrLinkRecord> {
  const { value } = await casRead(env, swapKey(linkId), linkInstance(linkId))
  return parseRecord(value, linkId)
}

/**
 * Read-modify-write of the link record. `fn` must be pure and re-runnable
 * (CAS retry). Returning next = null commits nothing.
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

// ── Checkout lease (create-invoice and the TRON / TON alpha route) ───────────

export const XMR_SWAP_ACTIVE_CODE = 'XMR_SWAP_ACTIVE'
export const XMR_SWAP_ACTIVE_MESSAGE =
  'An XMR payment is in progress for this payment link. Do not pay it another way. ' +
  'Follow the XMR payment page, or contact hi@rozo.ai.'
const LOCK_UNVERIFIED_MESSAGE = 'Could not verify this payment link right now. Please retry shortly.'

function hasAtomicStore(env: Env): boolean {
  return Boolean((env as { ATOMIC_STORE?: unknown }).ATOMIC_STORE)
}

function randomId(): string {
  const b = new Uint8Array(8)
  crypto.getRandomValues(b)
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
}

export type CheckoutLease =
  | { ok: true; linkId: string | null; holder: string | null }
  | { ok: false; response: Response }

function lockedResponse(linkId: string, rozoPaymentId: string | null): Response {
  return new Response(JSON.stringify({
    ok: false,
    code: XMR_SWAP_ACTIVE_CODE,
    message: XMR_SWAP_ACTIVE_MESSAGE,
    error: { code: XMR_SWAP_ACTIVE_CODE, message: XMR_SWAP_ACTIVE_MESSAGE },
    linkId,
    rozoPaymentId,
  }), { status: 409, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
}

function unverifiedResponse(linkId: string): Response {
  return new Response(JSON.stringify({
    ok: false,
    code: 'XMR_LOCK_UNVERIFIED',
    message: LOCK_UNVERIFIED_MESSAGE,
    error: { code: 'XMR_LOCK_UNVERIFIED', message: LOCK_UNVERIFIED_MESSAGE },
    linkId,
  }), { status: 503, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'retry-after': '5' } })
}

/**
 * Take a checkout lease on `linkId` before any order read or write. Refused
 * (409 XMR_SWAP_ACTIVE) while an XMR attempt locks the link; 503 when the
 * record cannot be read or written, whatever XMR_BETA_ENABLED says. No link
 * id, or no ATOMIC_STORE binding (unit tests of unrelated routes): no lease.
 */
export async function acquireCheckoutLease(env: Env, linkId: string | null | undefined, now = Date.now()): Promise<CheckoutLease> {
  if (!linkId || !hasAtomicStore(env)) return { ok: true, linkId: null, holder: null }
  const holder = randomId()
  try {
    const r = await updateLinkRecord<{ locked: XmrAttempt } | 'leased'>(env, linkId, (rec) => {
      const a = latestAttempt(rec)
      if (a && attemptLocks(a, now)) return { next: null, result: { locked: a } }
      const leases = liveLeases(rec, now)
      leases[holder] = now + CHECKOUT_LEASE_MS
      return { next: { ...rec, leases }, result: 'leased' }
    })
    if (r !== 'leased') return { ok: false, response: lockedResponse(linkId, r.locked.rozoPaymentId ?? null) }
    return { ok: true, linkId, holder }
  } catch {
    return { ok: false, response: unverifiedResponse(linkId) }
  }
}

/** Release a lease. Never throws; a lease left behind expires on its own. */
export async function releaseCheckoutLease(env: Env, lease: { linkId: string | null; holder: string | null }): Promise<void> {
  const { linkId, holder } = lease
  if (!linkId || !holder || !hasAtomicStore(env)) return
  try {
    const now = Date.now()
    const written = await casUpdate<string | null>(env, swapKey(linkId), (current) => {
      const rec = parseRecord(current, linkId)
      if (!rec.leases || !(holder in rec.leases)) return { op: 'noop', result: null }
      const leases = liveLeases(rec, now)
      delete leases[holder]
      const next: XmrLinkRecord = { ...rec, leases }
      if (Object.keys(leases).length === 0) delete next.leases
      const value = JSON.stringify(next)
      return { op: 'set', value, result: isEmpty(next) ? value : null }
    }, linkInstance(linkId))
    // Nothing else is stored for this link: drop the record so ordinary
    // checkouts leave no per-link state behind.
    if (written) await casDeleteIfValue(env, swapKey(linkId), written, linkInstance(linkId))
  } catch {
    console.warn('[xmr-beta] checkout lease release failed (expires on its own)')
  }
}

export function xmrBetaEnabled(env: { XMR_BETA_ENABLED?: string }): boolean {
  return String(env.XMR_BETA_ENABLED ?? '').trim().toLowerCase() === 'true'
}

// ── XMR origin (read by the receipt guard) ───────────────────────────────────

/** Provenance label create-invoice stores as metadata.client on a fresh XMR order (analytics only). */
export const XMR_CLIENT_LABEL = 'xmr-beta'

export type XmrOrigin = 'xmr' | 'not_xmr' | 'unknown'

/**
 * Whether this specific Rozo order (by id) received a shown XMR deposit
 * address, from the strongly consistent per-link record. Only an attempt that
 * reached `active` (address shown) or `released` binds its rozoPaymentId; a
 * later non-XMR order on the same link is never affected. Orders that cannot
 * be an XMR destination (anything but native USDC on Base or Arbitrum) are
 * answered without a read. A read error is `unknown`: the caller must not pay.
 */
export async function xmrOriginOf(env: Env, linkId: string, order: any): Promise<XmrOrigin> {
  const chain = String(order?.source?.chainId ?? order?.source_chain_id ?? '')
  const token = String(order?.source?.tokenSymbol ?? order?.source_token_symbol ?? '').toUpperCase()
  if ((chain !== '8453' && chain !== '42161') || token !== 'USDC') return 'not_xmr'
  const id = typeof order?.id === 'string' ? order.id : ''
  if (!id || !hasAtomicStore(env)) return 'not_xmr'
  try {
    const rec = await readLinkRecord(env, linkId)
    const hit = rec.attempts.some((a) => a.rozoPaymentId === id && (a.state === 'active' || a.state === 'released'))
    return hit ? 'xmr' : 'not_xmr'
  } catch {
    return 'unknown'
  }
}

// ── Shared-egress provider budgets ───────────────────────────────────────────

const BUDGET_INSTANCE = 'xmr-beta:budget'

export interface Budget {
  name: string
  windowMs: number
  limit: number
}

// Wagyu limits for one egress identity: 60 quotes/min, 6 creates/min, 5 open
// orders per 30 min. All Worker traffic shares egress, so these are global
// sliding windows with headroom. One XMR quote round sends 2 Wagyu quotes.
export const XMR_BUDGETS = {
  quoteRounds: { name: 'quote-rounds-1m', windowMs: 60_000, limit: 20 }, // 40 Wagyu quotes/min
  creates: { name: 'creates-1m', windowMs: 60_000, limit: 4 }, // Wagyu 6/min
  wagyuOpen: { name: 'wagyu-creates-30m', windowMs: 30 * 60_000, limit: 3 }, // Wagyu 5 open / 30 min
} as const satisfies Record<string, Budget>

/**
 * Take one unit from every budget, all or nothing, atomically. true = taken;
 * false = a budget is spent (nothing taken). Throws when the store is
 * unreadable (callers then refuse without calling the provider).
 */
export async function takeBudgets(env: Env, budgets: readonly Budget[], now = Date.now()): Promise<boolean> {
  const key = 'budgets'
  return casUpdate<boolean>(env, key, (current) => {
    const state = current ? (JSON.parse(current) as Record<string, number[]>) : {}
    const next: Record<string, number[]> = {}
    for (const [name, ts] of Object.entries(state)) next[name] = Array.isArray(ts) ? ts.filter((t) => typeof t === 'number' && t > now - 30 * 60_000) : []
    for (const b of budgets) {
      const used = (next[b.name] ?? []).filter((t) => t > now - b.windowMs).length
      if (used >= b.limit) return { op: 'noop', result: false }
    }
    for (const b of budgets) next[b.name] = [...(next[b.name] ?? []), now]
    return { op: 'set', value: JSON.stringify(next), result: true }
  }, BUDGET_INSTANCE)
}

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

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
 *   In XMR_BETA_MODE "on" and "draining" an unreadable record fails CLOSED.
 *   In "off" none of this runs (no store access on the checkout path); "off"
 *   may only be set once no swap has been in flight for Rozo order expiry +
 *   XMR_LOCK_GRACE_MS (operating rule in the README).
 *
 * This module must not import create-invoice.ts or webhook.ts: both import it.
 */

import type { Env } from '../index'
import { casCommitOp, casRead, casUpdate } from './stripe-atomic'
import type { XmrChainId, XmrProvider } from './xmr-beta-pricing'

// Keys also carry the id, so they stay distinct even if instances share storage.
export const swapKey = (linkId: string) => `swap:${linkId}`
export const indexKey = (orderId: string) => `link:${orderId}`
export const XMR_QUOTE_PREFIX = 'xmrb:quote:'
const XMR_QUOTE_TTL_S = 90 * 24 * 3600

// ── Holder timing (fencing) ──────────────────────────────────────────────────
//
// A holder (checkout lease or XMR `creating` claim) may still be running when
// its lock lapses. So, in modes "on" / "draining":
//   - every Rozo-order write it makes is aborted after WRITE_DEADLINE_MS;
//   - a write may START only while at least WRITE_START_MARGIN_MS of the
//     holder's lock remain, re-verified in the Durable Object right before the
//     write (fenceBeforeWrite). So every write is aborted at least
//     WRITE_START_MARGIN_MS - WRITE_DEADLINE_MS = 15 s before the lock lapses;
//   - a lock that LAPSES (not released) keeps blocking the other side for a
//     further LAPSE_QUARANTINE_MS, so an aborted write that the upstream may
//     still be finishing has time to land before anyone else starts. A cleanly
//     released lock has no quarantine.
// Budgets: a checkout lease lives 120 s, so its writes must start within the
// first 90 s and are all aborted by 105 s; the XMR claim lives 180 s, so its
// writes must start within 150 s and are aborted by 165 s. The other side may
// proceed 30 s after the lapse at the earliest (150 s / 210 s).
// Residual risk: aborting a fetch does not prove the upstream did not apply
// the write; the XMR route's post-create re-read of the Rozo order stays the
// last check before a deposit address is shown.

/** Every Rozo-order write by a lock holder is aborted after this. */
export const WRITE_DEADLINE_MS = 15_000
/** A write may start only while at least this much of the holder's lock remains. */
export const WRITE_START_MARGIN_MS = 30_000
/** A lapsed (never released) lock keeps blocking the other side this much longer. */
export const LAPSE_QUARANTINE_MS = 30_000
/** The ownership read before a write must answer within this; otherwise no write (fail closed). */
export const FENCE_READ_DEADLINE_MS = 2_000
/** Non-essential reads between fenced writes (cache markers) are given up after this. */
export const AUX_READ_DEADLINE_MS = 2_000

export const DEADLINE_HIT: unique symbol = Symbol('deadline')

/**
 * Resolve `p`, or DEADLINE_HIT after `ms`. The underlying work is not
 * cancelled; callers treat DEADLINE_HIT as "no answer" and fail closed.
 */
export async function withDeadline<T>(p: Promise<T>, ms: number): Promise<T | typeof DEADLINE_HIT> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const hit = new Promise<typeof DEADLINE_HIT>((resolve) => {
    timer = setTimeout(() => resolve(DEADLINE_HIT), ms)
  })
  try {
    return await Promise.race([p, hit])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** A `creating` attempt is owned by its request for this long. */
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
  /** False when the user gave no XMR refund address (absent on older attempts = true). */
  refundAddressProvided?: boolean
  provider: XmrProvider
  chainId: XmrChainId
  xmrAtomic: string
  requiredAtomic: string
  estimatedAtomic: string
  creditsCents: string
  grossCents: string
  /** Surcharge this attempt was priced with (absent on older attempts = XMR_LEGACY_PROVIDER_FEE_BPS). Display only. */
  providerFeeBps?: number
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
  /** Set when the attempt failed after a Rozo-order write may have been sent: blocks the link until then. */
  quarantineUntil?: number
  lastView?: { state: string; providerState: string; at: number }
  /** Alert bookkeeping only (xmr-beta-alerts.ts): condition to first-alerted time. Never read by any decision. */
  alerts?: Record<string, number>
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

/**
 * Whether this attempt blocks the link for anyone else now (checkout and any
 * other XMR attempt). A `creating` claim blocks while owned and for
 * LAPSE_QUARANTINE_MS after it lapses.
 */
export function attemptLocks(a: XmrAttempt | null, now: number): boolean {
  if (!a) return false
  if (typeof a.quarantineUntil === 'number' && now < a.quarantineUntil) return true
  if (a.state === 'creating') return now - a.claimedAt < XMR_CREATING_STALE_MS + LAPSE_QUARANTINE_MS
  if (a.state === 'active') return typeof a.lockUntil === 'number' && now < a.lockUntil
  return false
}

/**
 * Checkout leases that still block the XMR claim: owned ones and lapsed ones
 * inside their quarantine. A released lease is removed from the record, so it
 * never appears here.
 */
export function liveLeases(rec: XmrLinkRecord, now: number): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [k, until] of Object.entries(rec.leases ?? {})) {
    if (typeof until === 'number' && until + LAPSE_QUARANTINE_MS > now) out[k] = until
  }
  return out
}

/** Who is about to write to a Rozo order while holding a lock on its link. */
export type MutationFence =
  | { kind: 'lease'; linkId: string; holder: string }
  | { kind: 'claim'; linkId: string; orderId: string }

export const WRITE_FENCE_LOST_CODE = 'ORDER_IN_PROGRESS'

/**
 * Re-verify, in the Durable Object, that the holder still owns its lock with
 * at least WRITE_START_MARGIN_MS left, right before one Rozo-order write.
 * Returns the AbortSignal (WRITE_DEADLINE_MS) the write must use, or null:
 * then the holder must not write at all. Read errors return null.
 */
export async function fenceBeforeWrite(env: Env, fence: MutationFence): Promise<AbortSignal | null> {
  try {
    // The read has its own deadline (fail closed), and the clock is read
    // AFTER it: a stalled read can never pass on a stale time.
    const rec = await withDeadline(readLinkRecord(env, fence.linkId), FENCE_READ_DEADLINE_MS)
    if (rec === DEADLINE_HIT) return null
    const now = Date.now()
    let lapsesAt: number | null = null
    if (fence.kind === 'lease') {
      const until = rec.leases?.[fence.holder]
      lapsesAt = typeof until === 'number' ? until : null
    } else {
      const a = latestAttempt(rec)
      lapsesAt = a && a.orderId === fence.orderId && a.state === 'creating' ? a.claimedAt + XMR_CREATING_STALE_MS : null
    }
    if (lapsesAt === null || lapsesAt - now < WRITE_START_MARGIN_MS) return null
    return AbortSignal.timeout(WRITE_DEADLINE_MS)
  } catch {
    return null
  }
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
  | { ok: true; linkId: string | null; holder: string | null; version?: number; value?: string | null }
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

type CasOp = { op: 'set'; value: string } | { op: 'delete' } | { op: 'noop' }

/**
 * Versioned CAS loop that starts from a GUESSED state instead of a /read:
 * the commit is sent straight away, and a conflict answer carries the real
 * value and version for the next try. With a right guess this is ONE Durable
 * Object round trip. `fn` must be pure and re-runnable.
 */
async function casFromGuess<R>(
  env: Env,
  key: string,
  instance: string,
  guess: { value: string | null; version: number },
  fn: (current: string | null) => { change: CasOp; result: R },
): Promise<{ result: R; version: number; value: string | null }> {
  let state = guess
  for (let i = 0; i < 6; i++) {
    const { change, result } = fn(state.value)
    if (change.op === 'noop') {
      // A noop decided on a guess is only trusted after confirming the guess.
      if (i === 0 && guess.version === 0 && guess.value === null) {
        const real = await casRead(env, key, instance)
        if (real.version !== 0 || real.value !== null) {
          state = real
          continue
        }
      }
      return { result, version: state.version, value: state.value }
    }
    const r = await casCommitOp(env, key, state.version, change.op, change.op === 'set' ? change.value : undefined, instance)
    if (r.ok) return { result, version: state.version + 1, value: change.op === 'set' ? change.value : null }
    state = { value: r.value, version: r.version }
  }
  throw new Error('xmr-beta cas exhausted retries')
}

export type LeaseHandle = {
  linkId: string | null
  holder: string | null
  version?: number
  value?: string | null
  /** A fenced write was aborted or its outcome is unknown: release into quarantine. */
  tainted?: boolean
}

function jsonError(status: number, code: string, message: string, linkId: string | null, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ ok: false, code, message, error: { code, message }, linkId }), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra },
  })
}

/** The holder no longer owns its lock (or has too little of it left): nothing was written. */
export function writeFenceLostResponse(linkId: string | null): Response {
  return jsonError(409, WRITE_FENCE_LOST_CODE, 'This payment link is being updated by another checkout. Wait a few seconds and try again.', linkId, { 'retry-after': '30' })
}

/** A fenced write hit its deadline or failed in transit: its outcome is unknown, nothing more is written. */
export function writeTimedOutResponse(linkId: string | null): Response {
  return jsonError(503, 'ORDER_UPDATE_TIMEOUT', 'Updating the order took too long. Wait a minute and try again.', linkId, { 'retry-after': '60' })
}

/**
 * Take a checkout lease on `linkId` before any order read or write.
 *   - XMR_BETA_MODE "off": returns at once, no store access (pre-XMR behaviour).
 *   - "draining" / "on": refused (409 XMR_SWAP_ACTIVE) while an XMR attempt
 *     locks the link; 503 XMR_LOCK_UNVERIFIED when the record cannot be read
 *     or written (fail closed). One round trip for a link with no history
 *     (the commit is sent with a guessed empty state), two otherwise.
 * No link id, or no ATOMIC_STORE binding (unit tests of unrelated routes): no lease.
 */
export async function acquireCheckoutLease(env: Env, linkId: string | null | undefined): Promise<CheckoutLease> {
  if (xmrBetaMode(env) === 'off') return { ok: true, linkId: null, holder: null }
  if (!linkId || !hasAtomicStore(env)) return { ok: true, linkId: null, holder: null }
  const holder = randomId()
  try {
    const r = await casFromGuess<{ locked: XmrAttempt } | 'leased'>(env, swapKey(linkId), linkInstance(linkId), { value: null, version: 0 }, (current) => {
      // Clock read inside the CAS step, after every await that preceded it.
      const now = Date.now()
      const rec = parseRecord(current, linkId)
      const a = latestAttempt(rec)
      if (a && attemptLocks(a, now)) return { change: { op: 'noop' }, result: { locked: a } }
      const leases = liveLeases(rec, now)
      leases[holder] = now + CHECKOUT_LEASE_MS
      return { change: { op: 'set', value: JSON.stringify({ ...rec, leases }) }, result: 'leased' }
    })
    if (r.result !== 'leased') return { ok: false, response: lockedResponse(linkId, r.result.locked.rozoPaymentId ?? null) }
    return { ok: true, linkId, holder, version: r.version, value: r.value }
  } catch {
    return { ok: false, response: unverifiedResponse(linkId) }
  }
}

/**
 * Release a lease. Never throws; a lease left behind expires on its own.
 * Starts from the state the lease wrote, so it is ONE round trip unless
 * someone else wrote in between. When nothing else is stored for the link the
 * value is deleted, so ordinary checkouts leave no per-link record behind.
 */
export async function releaseCheckoutLease(env: Env, lease: LeaseHandle): Promise<void> {
  const { linkId, holder } = lease
  if (!linkId || !holder || !hasAtomicStore(env)) return
  try {
    const guess = typeof lease.version === 'number' ? { value: lease.value ?? null, version: lease.version } : await casRead(env, swapKey(linkId), linkInstance(linkId))
    await casFromGuess(env, swapKey(linkId), linkInstance(linkId), guess, (current) => {
      // Clock read inside the CAS step, after every await that preceded it.
      const now = Date.now()
      const rec = parseRecord(current, linkId)
      if (!rec.leases || !(holder in rec.leases)) return { change: { op: 'noop' }, result: null }
      const leases = liveLeases(rec, now)
      const until = rec.leases[holder]
      if (lease.tainted || until <= now) {
        // A write of this holder may still land upstream (aborted, unknown
        // outcome, or the lease lapsed while it ran): do not release cleanly.
        // Mark the lease lapsed now so it blocks the XMR claim for
        // LAPSE_QUARANTINE_MS and then ages out.
        if (until + LAPSE_QUARANTINE_MS <= now) delete leases[holder]
        else leases[holder] = Math.min(until, now)
        const next: XmrLinkRecord = { ...rec, leases }
        return { change: { op: 'set', value: JSON.stringify(next) }, result: null }
      }
      delete leases[holder]
      const next: XmrLinkRecord = { ...rec, leases }
      if (Object.keys(leases).length === 0) delete next.leases
      return { change: isEmpty(next) ? { op: 'delete' } : { op: 'set', value: JSON.stringify(next) }, result: null }
    })
  } catch {
    console.warn('[xmr-beta] checkout lease release failed (expires on its own)')
  }
}

export type XmrBetaMode = 'off' | 'draining' | 'on'

/**
 * XMR_BETA_MODE (ROUTER_CONFIG_JSON). Missing or unknown = "off".
 *   off:      no XMR work anywhere (no lease, no lock read, no receipt-guard
 *             read); quote and order answer 503.
 *   draining: no new swaps (quote and order 503), but leases, lock checks and
 *             the receipt guard are fully active and fail closed. Rollback
 *             state while swaps are in flight.
 *   on:       everything active.
 */
export function xmrBetaMode(env: { XMR_BETA_MODE?: string }): XmrBetaMode {
  const v = String(env.XMR_BETA_MODE ?? '').trim().toLowerCase()
  return v === 'on' || v === 'draining' ? v : 'off'
}

/** New swaps (quote, order) are accepted only in "on". */
export function xmrBetaEnabled(env: { XMR_BETA_MODE?: string }): boolean {
  return xmrBetaMode(env) === 'on'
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
  return (await xmrOriginDetail(env, linkId, order)).origin
}

/**
 * Same decision as xmrOriginOf, plus the matching attempt (for alert context
 * only: the attempt never changes the origin answer).
 */
export async function xmrOriginDetail(env: Env, linkId: string, order: any): Promise<{ origin: XmrOrigin; attempt: XmrAttempt | null }> {
  // "off": no XMR work on the settlement path (see xmrBetaMode for the rule
  // that "off" is only set when no swap has been in flight for long enough).
  if (xmrBetaMode(env) === 'off') return { origin: 'not_xmr', attempt: null }
  const chain = String(order?.source?.chainId ?? order?.source_chain_id ?? '')
  const token = String(order?.source?.tokenSymbol ?? order?.source_token_symbol ?? '').toUpperCase()
  if ((chain !== '8453' && chain !== '42161') || token !== 'USDC') return { origin: 'not_xmr', attempt: null }
  const id = typeof order?.id === 'string' ? order.id : ''
  if (!id || !hasAtomicStore(env)) return { origin: 'not_xmr', attempt: null }
  try {
    const rec = await readLinkRecord(env, linkId)
    const hit = rec.attempts.find((a) => a.rozoPaymentId === id && (a.state === 'active' || a.state === 'released')) ?? null
    return hit ? { origin: 'xmr', attempt: hit } : { origin: 'not_xmr', attempt: null }
  } catch {
    return { origin: 'unknown', attempt: null }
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

// Budget state in ONE key of the budget instance, so the egress windows and
// the daily XMR cap are decided in the same all-or-nothing CAS:
//   w: sliding-window timestamps per budget name
//   d: the current UTC day's reservations (orderId -> exact cents), plus
//      one-shot alert flags. A new UTC day starts empty.
const BUDGET_KEY = 'budgets'

interface DailyState {
  day: string
  res: Record<string, string>
  alerted80?: boolean
  alertedFull?: boolean
  /** Orders seen with money: their reservation may never be released (abandoned-order release). */
  keep?: Record<string, 1>
}
interface BudgetState {
  w: Record<string, number[]>
  d?: DailyState
}

/** UTC calendar day of a timestamp, "YYYY-MM-DD". */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

/**
 * The budget record exists but is not a shape this code can read. Never
 * treated as empty: that would silently reset the day's total and could let
 * the day exceed the cap. Callers fail closed and alert.
 */
export class BudgetStateCorruptError extends Error {
  constructor(detail: string) {
    super(`xmr budget state corrupt: ${detail}`)
    this.name = 'BudgetStateCorruptError'
  }
}

function isTimestampList(v: unknown): v is number[] {
  return Array.isArray(v) && v.every((t) => typeof t === 'number' && Number.isFinite(t))
}

function isDailyState(v: unknown): v is DailyState {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const d = v as Record<string, unknown>
  if (typeof d.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d.day)) return false
  if (!d.res || typeof d.res !== 'object' || Array.isArray(d.res)) return false
  return Object.values(d.res as Record<string, unknown>).every((c) => typeof c === 'string' && /^\d+$/.test(c))
}

/**
 * Read the budget record. Accepts the current shape ({ w, d? }) and the
 * earlier top-level map of window timestamps (migrated into `w`, unexpired
 * entries kept by the caller's pruning; it never carried a daily total).
 * Anything else throws BudgetStateCorruptError.
 */
export function parseBudgetState(raw: string | null): BudgetState {
  if (!raw) return { w: {} }
  let s: unknown
  try {
    s = JSON.parse(raw)
  } catch {
    throw new BudgetStateCorruptError('not JSON')
  }
  if (!s || typeof s !== 'object' || Array.isArray(s)) throw new BudgetStateCorruptError('not an object')
  const o = s as Record<string, unknown>
  if ('w' in o) {
    if (!o.w || typeof o.w !== 'object' || Array.isArray(o.w)) throw new BudgetStateCorruptError('w')
    for (const v of Object.values(o.w as Record<string, unknown>)) if (!isTimestampList(v)) throw new BudgetStateCorruptError('w entry')
    if (o.d !== undefined && !isDailyState(o.d)) throw new BudgetStateCorruptError('d')
    for (const k of Object.keys(o)) if (k !== 'w' && k !== 'd') throw new BudgetStateCorruptError(`unknown key ${k}`)
    return o as unknown as BudgetState
  }
  // Legacy shape: { "<budget name>": number[] , ... }
  const entries = Object.entries(o)
  if (entries.every(([, v]) => isTimestampList(v))) return { w: Object.fromEntries(entries) as Record<string, number[]> }
  throw new BudgetStateCorruptError('unknown shape')
}

function dayTotalCents(d: DailyState | undefined, day: string): bigint {
  if (!d || d.day !== day) return 0n
  let total = 0n
  for (const v of Object.values(d.res)) if (/^\d+$/.test(v)) total += BigInt(v)
  return total
}

/** A daily-cap reservation to take together with the budgets. */
export interface DailyReservation {
  /** Reservation id (the XMR orderId). */
  id: string
  /** Exact gross cents of this order. */
  cents: bigint
  /** Effective cap in cents (code constant, config may only lower it). */
  capCents: bigint
}

export type BudgetResult =
  | { ok: true; day: string | null; crossed80: boolean }
  | { ok: false; reason: 'budget' }
  | { ok: false; reason: 'daily'; firstRefusalToday: boolean }

/**
 * Take one unit from every budget and, when given, reserve the order's gross
 * cents against today's (UTC) XMR cap: all or nothing, atomically, in one
 * CAS. Nothing is taken on a refusal (except a one-shot "refused today" alert
 * flag). Throws when the store is unreadable: callers then refuse without
 * calling the provider (fail closed).
 */
export async function takeBudgets(env: Env, budgets: readonly Budget[], daily?: DailyReservation): Promise<BudgetResult> {
  return casUpdate<BudgetResult>(env, BUDGET_KEY, (current) => {
    // Clock read inside the CAS step, after the read it decides on.
    const now = Date.now()
    const day = utcDay(now)
    const state = parseBudgetState(current)
    const w: Record<string, number[]> = {}
    for (const [name, ts] of Object.entries(state.w)) w[name] = Array.isArray(ts) ? ts.filter((t) => typeof t === 'number' && t > now - 30 * 60_000) : []
    for (const b of budgets) {
      const used = (w[b.name] ?? []).filter((t) => t > now - b.windowMs).length
      if (used >= b.limit) return { op: 'noop', result: { ok: false, reason: 'budget' } }
    }
    let d: DailyState | undefined = state.d && state.d.day === day ? { ...state.d, res: { ...state.d.res } } : undefined
    let crossed80 = false
    if (daily) {
      const before = dayTotalCents(d, day)
      const after = before + daily.cents
      if (after > daily.capCents) {
        if (d?.alertedFull) return { op: 'noop', result: { ok: false, reason: 'daily', firstRefusalToday: false } }
        const flagged: DailyState = { ...(d ?? { day, res: {} }), alertedFull: true }
        return { op: 'set', value: JSON.stringify({ w: state.w, d: flagged }), result: { ok: false, reason: 'daily', firstRefusalToday: true } }
      }
      d = d ?? { day, res: {} }
      d.res[daily.id] = daily.cents.toString()
      if (!d.alerted80 && after * 5n >= daily.capCents * 4n) {
        d.alerted80 = true
        crossed80 = true
      }
    }
    for (const b of budgets) w[b.name] = [...(w[b.name] ?? []), now]
    const next: BudgetState = { w, ...(d ? { d } : state.d && state.d.day === day ? { d: state.d } : {}) }
    return { op: 'set', value: JSON.stringify(next), result: { ok: true, day: daily ? day : null, crossed80 } }
  }, BUDGET_INSTANCE)
}

/**
 * Release an order's daily reservation (an attempt that ended without ever
 * showing a deposit address). Only the reservation of `day` is touched; a
 * reservation from a previous UTC day is already gone. Throws on store error
 * (the reservation then stays: conservative).
 */
export async function releaseDailyReservation(env: Env, day: string, id: string): Promise<void> {
  await casUpdate<null>(env, BUDGET_KEY, (current) => {
    const state = parseBudgetState(current)
    if (!state.d || state.d.day !== day || !(id in state.d.res)) return { op: 'noop', result: null }
    const res = { ...state.d.res }
    delete res[id]
    return { op: 'set', value: JSON.stringify({ ...state, d: { ...state.d, res } }), result: null }
  }, BUDGET_INSTANCE)
}

/**
 * Put a released reservation back on its original UTC day, because the order
 * completed after all (late deposit or settlement). Never refuses: the payment
 * already happened, so the day's total may end above the cap by this amount.
 * No-op when that day is over or the reservation is already present. Does not
 * touch the 80% / full alert flags. Throws on store error.
 */
export async function rebookDailyReservation(env: Env, day: string, id: string, cents: bigint): Promise<'rebooked' | 'day_over' | 'present'> {
  return casUpdate<'rebooked' | 'day_over' | 'present'>(env, BUDGET_KEY, (current) => {
    const state = parseBudgetState(current)
    if (utcDay(Date.now()) !== day) return { op: 'noop', result: 'day_over' }
    const d: DailyState = state.d && state.d.day === day ? state.d : { day, res: {} }
    // Either way the order is marked "keep": a release decided earlier on a
    // stale no-money view (a slow poller) is refused in the same record.
    const keep = { ...(d.keep ?? {}), [id]: 1 as const }
    if (id in d.res) {
      if (d.keep?.[id]) return { op: 'noop', result: 'present' }
      return { op: 'set', value: JSON.stringify({ ...state, d: { ...d, keep } }), result: 'present' }
    }
    return { op: 'set', value: JSON.stringify({ ...state, d: { ...d, keep, res: { ...d.res, [id]: cents.toString() } } }), result: 'rebooked' }
  }, BUDGET_INSTANCE)
}

/**
 * Release the daily reservation of an order that was never paid (open-order
 * watch). Same CAS as releaseDailyReservation; reports what happened so the
 * watch can record it. 'day_over' when the booking day already ended (nothing
 * to give back), 'absent' when already released.
 */
export async function releaseAbandonedReservation(env: Env, day: string, id: string): Promise<'released' | 'day_over' | 'absent' | 'kept'> {
  return casUpdate<'released' | 'day_over' | 'absent' | 'kept'>(env, BUDGET_KEY, (current) => {
    const state = parseBudgetState(current)
    if (utcDay(Date.now()) !== day) return { op: 'noop', result: 'day_over' }
    if (state.d && state.d.day === day && state.d.keep?.[id]) return { op: 'noop', result: 'kept' }
    if (!state.d || state.d.day !== day || !(id in state.d.res)) return { op: 'noop', result: 'absent' }
    const res = { ...state.d.res }
    delete res[id]
    return { op: 'set', value: JSON.stringify({ ...state, d: { ...state.d, res } }), result: 'released' }
  }, BUDGET_INSTANCE)
}

/**
 * Record that an order was refused for the daily cap; true only for the first
 * refusal of the UTC day (the same one-shot flag the reservation step sets),
 * so the alert fires once per day. Throws on store error.
 */
export async function noteDailyRefusal(env: Env): Promise<boolean> {
  return casUpdate<boolean>(env, BUDGET_KEY, (current) => {
    const state = parseBudgetState(current)
    const day = utcDay(Date.now())
    const d: DailyState = state.d && state.d.day === day ? state.d : { day, res: {} }
    if (d.alertedFull) return { op: 'noop', result: false }
    return { op: 'set', value: JSON.stringify({ ...state, d: { ...d, alertedFull: true } }), result: true }
  }, BUDGET_INSTANCE)
}

/**
 * Cheap read for /quote: whether `cents` still fits today's room. The clock is
 * read after the store read. Throws on store error (caller fails closed).
 */
export async function dailyRoomFits(env: Env, cents: bigint, capCents: bigint): Promise<boolean> {
  const { value } = await casRead(env, BUDGET_KEY, BUDGET_INSTANCE)
  const state = parseBudgetState(value)
  const day = utcDay(Date.now())
  return dayTotalCents(state.d, day) + cents <= capCents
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

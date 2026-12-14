// Per-invoice execution gate for Coinbase pay-invoice calls.
//
// `claimInvoiceKey` (invoice-claim.ts) serializes channels against each other
// (UPI vs crypto), but it is deliberately re-entrant for the same channel/ref:
// the Coinbase webhook retries under the same plId. That re-entrancy means two
// deliveries of a payout event for the same link (an original plus a resend, or
// two events racing on the non-atomic KV record) can both reach pay-invoice.
//
// This gate is the NON-re-entrant "at most one pay-invoice request per link"
// lock. It is a versioned CAS insert on the linearizable AtomicStoreDO (same
// primitive as invoice-claim.ts), not a KV get/set.
//
// Semantics:
//   - absent  → holder written, ok
//   - present → refused, holder returned; the caller must NOT pay
//
// Acquire it as the last step before sending the pay-invoice request. Once the
// request has been sent the gate is NEVER released, whatever the outcome
// (success, failure, timeout, unknown). Release is only for a definite failure
// before the request was sent. A human who has confirmed on Coinbase that the
// link is NOT settled may delete the key to allow a manual re-pay (runbook:
// docs/invoice-fulfillment-techdoc-2026-07-03.md).

import type { Env } from '../index'
import { casUpdate, casRead } from './stripe-atomic'

export interface ExecGateHolder {
  // Webhook event id, or `coupon:<code>` for the coupon redemption path.
  holder: string
  at: string
  // Rozo order whose event took the gate (absent on gates written before
  // 2026-10-26 and on coupon gates). The sweep only adopts a lost settlement
  // for the order that held the gate.
  rozoPaymentId?: string
  // Approved re-pay holders only (coinbase-approved-repay.ts): the phase of
  // that one attempt, kept IN the gate value so every phase change is a CAS on
  // the same key as the handover (see ApprovedRepayState).
  repay?: ApprovedRepayState
}

/**
 * Phase of an approved re-pay attempt, stored on its own gate value.
 *   preparing: the gate was handed over; NOTHING has been sent. The holder
 *              must CAS preparing → sent before it may send, so once another
 *              writer replaces this gate value the old holder can never send.
 *   sent:      the pay-invoice request may be on the wire (outcome unknown
 *              until `answered` is written).
 *   answered:  the request returned; `outcome` is what it answered.
 */
export interface ApprovedRepayState {
  phase: 'preparing' | 'sent' | 'answered'
  outcome?: 'paid' | 'capture_pending' | 'refused' | 'unknown' | 'not_sent'
  httpStatus?: number
  code?: string | null
  sentAt?: string
  answeredAt?: string
  previous: { holder: string; at: string }
  approvalRef: string
  unknownOutcomeAccepted: boolean
}

export type ExecGateResult = { ok: true; gate: ExecGateHolder } | { ok: false; holder: ExecGateHolder }

export function coinbaseExecGateKey(plId: string): string {
  return `coinbase-pay-exec:v1:${plId}`
}

function parseGate(raw: string | null): ExecGateHolder | null {
  if (!raw) return null
  try {
    const g = JSON.parse(raw) as ExecGateHolder
    if (typeof g.holder === 'string' && typeof g.at === 'string') return g
    return null
  } catch {
    return null
  }
}

/** Atomically take the execution gate for `plId`. Linearizable (DO CAS). */
export async function acquireCoinbaseExecGate(
  env: Env,
  plId: string,
  holder: string,
  now: Date = new Date(),
  rozoPaymentId?: string,
): Promise<ExecGateResult> {
  return casUpdate<ExecGateResult>(env, coinbaseExecGateKey(plId), (raw) => {
    const existing = parseGate(raw)
    if (existing) return { op: 'noop', result: { ok: false, holder: existing } }
    const gate: ExecGateHolder = { holder, at: now.toISOString(), ...(rozoPaymentId ? { rozoPaymentId } : {}) }
    return { op: 'set', value: JSON.stringify(gate), result: { ok: true, gate } }
  })
}

/** Read the current holder (or null). */
export async function readCoinbaseExecGate(env: Env, plId: string): Promise<ExecGateHolder | null> {
  const { value } = await casRead(env, coinbaseExecGateKey(plId))
  return parseGate(value)
}

/**
 * Release a gate held by exactly `holder`. ONLY for a definite failure before
 * the pay-invoice request was sent. Never call after the request went out.
 */
export async function releaseCoinbaseExecGate(env: Env, plId: string, holder: string): Promise<boolean> {
  return casUpdate<boolean>(env, coinbaseExecGateKey(plId), (raw) => {
    const existing = parseGate(raw)
    if (!existing || existing.holder !== holder) return { op: 'noop', result: false }
    // An empty value parses as "no gate" (parseGate → null).
    return { op: 'set', value: '', result: true }
  })
}

/**
 * Release the gate only if its stored value is still exactly `expected`
 * (holder id, acquisition time AND every other field, e.g. an approved
 * re-pay phase). One CAS. Used by the admin clear for approved re-pay holders,
 * whose phase can move preparing → sent under the same holder and `at`.
 */
export async function releaseExactCoinbaseExecGate(env: Env, plId: string, expected: ExecGateHolder): Promise<boolean> {
  return casUpdate<boolean>(env, coinbaseExecGateKey(plId), (raw) => {
    const existing = parseGate(raw)
    if (!existing || existing.holder !== expected.holder || existing.at !== expected.at) return { op: 'noop', result: false }
    if (JSON.stringify(existing) !== JSON.stringify(expected)) return { op: 'noop', result: false }
    return { op: 'set', value: '', result: true }
  })
}

export type HandOverGateResult = { ok: true; previous: ExecGateHolder } | { ok: false; current: ExecGateHolder | null }

/**
 * Atomically replace the gate held by exactly (`expected.holder`,
 * `expected.at`) with `next`, in ONE CAS. The gate is never empty in between,
 * so no other path can take it. Holder id alone is not enough: a replayed
 * webhook event re-takes the gate under the same id with a new `at`.
 * `check` may refuse based on the stored value (e.g. an approved re-pay holder
 * that already sent). Used only by the approved re-pay entry point.
 */
export async function handOverCoinbaseExecGate(
  env: Env,
  plId: string,
  expected: { holder: string; at: string },
  next: ExecGateHolder,
  check: (current: ExecGateHolder) => boolean = () => true,
): Promise<HandOverGateResult> {
  return casUpdate<HandOverGateResult>(env, coinbaseExecGateKey(plId), (raw) => {
    const existing = parseGate(raw)
    if (!existing || existing.holder !== expected.holder || existing.at !== expected.at || !check(existing)) {
      return { op: 'noop', result: { ok: false, current: existing } }
    }
    return { op: 'set', value: JSON.stringify(next), result: { ok: true, previous: existing } }
  })
}

/**
 * Atomically rewrite the gate held by exactly (`holder`, `at`) via `fn`, only
 * while `fn` returns a value (null = refuse, nothing written). Never empties
 * the gate. Used for the approved re-pay phase changes.
 */
export async function updateOwnCoinbaseExecGate(
  env: Env,
  plId: string,
  own: { holder: string; at: string },
  fn: (current: ExecGateHolder) => ExecGateHolder | null,
): Promise<boolean> {
  return casUpdate<boolean>(env, coinbaseExecGateKey(plId), (raw) => {
    const existing = parseGate(raw)
    if (!existing || existing.holder !== own.holder || existing.at !== own.at) return { op: 'noop', result: false }
    const next = fn(existing)
    if (!next || next.holder !== own.holder || next.at !== own.at) return { op: 'noop', result: false }
    return { op: 'set', value: JSON.stringify(next), result: true }
  })
}

/**
 * Explicit NOT-settled recognition from the raw public Coinbase object.
 * Returns the status label when recognized as unsettled, null otherwise
 * (settled, unknown, empty or unparseable: all refuse).
 */
export function coinbaseExplicitlyUnsettled(raw: any): string | null {
  if (!raw || typeof raw !== 'object') return null
  if (typeof raw.paymentSessionId === 'string') {
    return raw.status === 'PAYMENT_SESSION_STATUS_CREATED' ? raw.status : null
  }
  const used = raw.usageCount
  const max = raw.maxUsage
  if (typeof used === 'number' && typeof max === 'number' && Number.isFinite(used) && Number.isFinite(max) && used < max) {
    return `v1 usage ${used}/${max}`
  }
  return null
}

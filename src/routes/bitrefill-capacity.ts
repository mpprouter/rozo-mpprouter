/**
 * Bitrefill funder model: daily capacity reserved at order creation
 * (design 20261129-bitrefill-bitpay-merchant-support §5.1, "容量前置" and
 * "跨 UTC 日规则").
 *
 * Before this, the BITREFILL_SETTLE_DAILY_CAP_USD ledger was only taken at
 * settlement, after the payer had paid in: a full day meant the money arrived
 * and Bitrefill was never paid. Now:
 *
 *  - create: the invoice amount is held on the CREATION day's ledger
 *    (`bitrefill-daily-spent:<UTC day>`, the same per-invoice DO CAS ledger
 *    settlement used, stripe-fulfillment.ts reserveBitrefillDaily). No room =
 *    BITREFILL_CAPACITY, no intents order, no deposit address. The creation
 *    day is written to a capacity record (DO key below) BEFORE the hold, so a
 *    hold never exists without a record that names its day.
 *  - settle: an order with a capacity record consumes its own hold on its
 *    creation day (consumeBitrefillDaily: hold -> consumed in one CAS) and
 *    never touches the settlement day. An order without a record (created
 *    before this release) keeps the old reserve-at-settle behaviour.
 *  - release: only the sweep releases, only for an order that is past its
 *    expiry, has no fulfillment record (no webhook ever arrived for it) and
 *    that intents reports as missing or payment_expired; the release refuses
 *    a consumed hold in the same CAS. A paid-in, sent or unknown order is
 *    never released.
 */
import type { Env } from '../index'
import { casDeleteIfValue, casRead, casScan, casUpdate } from './stripe-atomic'
import {
  consumeBitrefillDaily,
  readBitrefillDailyHold,
  releaseUnconsumedBitrefillDaily,
  reserveBitrefillDaily,
} from './stripe-fulfillment'

export const BITREFILL_CAPACITY_PREFIX = 'bitrefill-capacity:v1:'
/** Grace after the order expiry before an unpaid hold may be released. */
export const BITREFILL_CAPACITY_RELEASE_GRACE_MS = 30 * 60 * 1000
/** Records whose day is older than this are deleted (fulfillment KV lives 7 days). */
export const BITREFILL_CAPACITY_RECORD_MAX_AGE_MS = 8 * 24 * 60 * 60 * 1000
/** Intents reads per sweep run. */
export const BITREFILL_CAPACITY_SWEEP_MAX_LOOKUPS = 25

export interface BitrefillCapacityRecord {
  v: 1
  /** plId = bitrefill_<invoice uuid> */
  p: string
  /** UTC creation day, YYYY-MM-DD: the ledger the hold lives on. */
  d: string
  /** Held amount, atomic USDC (the invoice amount). */
  a: string
  /** Effective order expiry (ISO). */
  e: string
  /** 'held' until the sweep released the unpaid hold. */
  s: 'held' | 'released'
}

export function bitrefillCapacityKey(plId: string): string {
  return `${BITREFILL_CAPACITY_PREFIX}${plId}`
}

export function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10)
}

/** Noon UTC of a YYYY-MM-DD day, so dailySpentKey maps it to that day. */
export function capacityDayDate(day: string): Date {
  return new Date(`${day}T12:00:00.000Z`)
}

/** Fail closed: a malformed record throws (callers treat it as store unavailable). */
export function parseCapacityRecord(raw: string | null): BitrefillCapacityRecord | null {
  if (raw === null || raw === undefined) return null
  const j = JSON.parse(raw)
  if (
    !j || typeof j !== 'object' || j.v !== 1 ||
    typeof j.p !== 'string' || typeof j.d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(j.d) ||
    typeof j.a !== 'string' || !/^\d+$/.test(j.a) || typeof j.e !== 'string' ||
    (j.s !== 'held' && j.s !== 'released')
  ) {
    throw new Error('bitrefill capacity record is invalid')
  }
  return j as BitrefillCapacityRecord
}

/** The capacity record for `plId`, or null (legacy order). Throws on a store error. */
export async function readBitrefillCapacityRecord(env: Env, plId: string): Promise<BitrefillCapacityRecord | null> {
  const { value } = await casRead(env, bitrefillCapacityKey(plId))
  return parseCapacityRecord(value)
}

/**
 * Reserve the invoice amount on today's (UTC) ledger for a new order.
 * 'ok' = held (or already held by an earlier attempt for this invoice today),
 * 'full' = the day has no room (caller refuses with BITREFILL_CAPACITY and
 * creates nothing). Throws when the store cannot answer (caller: 503, create
 * nothing); in that case this invoice's hold for today is released best-effort.
 */
export async function reserveBitrefillCapacityAtCreate(
  env: Env,
  plId: string,
  amountAtomic: bigint,
  expiresAtIso: string,
  now: Date = new Date(),
): Promise<'ok' | 'full'> {
  const today = utcDay(now)
  const key = bitrefillCapacityKey(plId)
  const prior = parseCapacityRecord((await casRead(env, key)).value)
  if (prior && prior.d !== today) {
    // An earlier attempt for this invoice held another day and no order was
    // found by the caller's duplicate lookup. Give that hold back unless it
    // was consumed (then an order was paid: refuse to open another one).
    const r = await releaseUnconsumedBitrefillDaily(env, capacityDayDate(prior.d), plId)
    if (r === 'consumed') throw new Error('bitrefill capacity: an earlier hold for this invoice was consumed')
  }
  const record: BitrefillCapacityRecord = { v: 1, p: plId, d: today, a: amountAtomic.toString(), e: expiresAtIso, s: 'held' }
  const serialized = JSON.stringify(record)
  // Record first: a hold never exists without a record naming its day.
  await casUpdate<true>(env, key, () => ({ op: 'set', value: serialized, result: true }))
  try {
    // A hold from an earlier attempt today with another amount is replaced.
    const existing = await readBitrefillDailyHold(env, now, plId)
    if (existing !== null && existing !== amountAtomic) {
      const r = await releaseUnconsumedBitrefillDaily(env, now, plId)
      if (r === 'consumed') throw new Error('bitrefill capacity: an earlier hold for this invoice was consumed')
    }
    const res = await reserveBitrefillDaily(env, now, plId, amountAtomic)
    if (res === null) {
      await casDeleteIfValue(env, key, serialized).catch(() => false)
      return 'full'
    }
    return 'ok'
  } catch (err) {
    // The hold may or may not have committed: give back exactly this
    // invoice's unconsumed hold for today (no-op if none).
    await releaseUnconsumedBitrefillDaily(env, now, plId).catch(() => 'none')
    throw err
  }
}

/**
 * Upstream definitively refused to create the order (no order exists): give
 * the hold back now. Best effort; the sweep releases it later otherwise.
 */
export async function releaseBitrefillCapacityNoOrder(env: Env, plId: string): Promise<void> {
  const key = bitrefillCapacityKey(plId)
  const { value } = await casRead(env, key)
  const rec = parseCapacityRecord(value)
  if (!rec || rec.s !== 'held') return
  const r = await releaseUnconsumedBitrefillDaily(env, capacityDayDate(rec.d), plId)
  if (r === 'consumed') return
  await casDeleteIfValue(env, key, value as string)
}

/**
 * Settlement: consume this order's own creation-day hold. Returns null when
 * the order has no capacity record (legacy: caller reserves at settle as
 * before). Never touches the settlement day's ledger.
 */
export async function consumeBitrefillCapacity(
  env: Env,
  rec: BitrefillCapacityRecord,
  amountAtomic: bigint,
): Promise<'consumed' | 'replay' | 'reserved_consumed' | null> {
  return consumeBitrefillDaily(env, capacityDayDate(rec.d), rec.p, amountAtomic)
}

export type CapacityOrderState = 'unpaid_expired' | 'missing' | 'other' | 'error'

/**
 * Sweep: release unpaid, expired holds; delete old records. `hasFulfillment`
 * says whether any webhook ever wrote a fulfillment record for the order;
 * `orderState` reads intents (only 'missing' and 'unpaid_expired' release).
 */
export async function sweepBitrefillCapacity(
  env: Env,
  now: number,
  deps: {
    hasFulfillment: (plId: string) => Promise<boolean>
    orderState: (plId: string) => Promise<CapacityOrderState>
  },
): Promise<{ released: number; deleted: number }> {
  let released = 0
  let deleted = 0
  let lookups = 0
  const values = await casScan(env, BITREFILL_CAPACITY_PREFIX)
  for (const raw of values) {
    let rec: BitrefillCapacityRecord | null
    try {
      rec = parseCapacityRecord(raw)
    } catch {
      continue
    }
    if (!rec) continue
    const key = bitrefillCapacityKey(rec.p)
    const dayMs = Date.parse(`${rec.d}T00:00:00.000Z`)
    if (Number.isFinite(dayMs) && now - dayMs > BITREFILL_CAPACITY_RECORD_MAX_AGE_MS) {
      if (await casDeleteIfValue(env, key, raw).catch(() => false)) deleted++
      continue
    }
    if (rec.s !== 'held') continue
    const exp = Date.parse(rec.e)
    if (!Number.isFinite(exp) || now < exp + BITREFILL_CAPACITY_RELEASE_GRACE_MS) continue
    if (lookups >= BITREFILL_CAPACITY_SWEEP_MAX_LOOKUPS) break
    lookups++
    try {
      // Any webhook (payin, payout, ...) = money may have moved: never release.
      if (await deps.hasFulfillment(rec.p)) continue
      const state = await deps.orderState(rec.p)
      if (state !== 'missing' && state !== 'unpaid_expired') continue
      const r = await releaseUnconsumedBitrefillDaily(env, capacityDayDate(rec.d), rec.p)
      if (r === 'consumed') continue
      const marked: BitrefillCapacityRecord = { ...rec, s: 'released' }
      await casUpdate<boolean>(env, key, (cur) => cur === raw
        ? { op: 'set', value: JSON.stringify(marked), result: true }
        : { op: 'noop', result: false })
      if (r === 'released') released++
    } catch (err) {
      console.warn(`[bitrefill-capacity] ${rec.p} release error (non-fatal): ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return { released, deleted }
}

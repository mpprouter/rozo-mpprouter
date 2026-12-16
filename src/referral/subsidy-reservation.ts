/**
 * Referral subsidy cap reservation and voucher single use (B3, design 2.3).
 *
 * Atomic primitive: the existing AtomicStoreDO Durable Object (binding
 * ATOMIC_STORE, no new class, no new migration), ONE instance named
 * "referral-subsidy-v1" so the daily and cumulative caps are global
 * invariants. Inside the DO, reserve and release run under
 * storage.transaction() AND an in-object promise queue, so the
 * read-check-write of (grant record, day counter, total counter) is one
 * serial step: two reservations can never both read the same counters.
 * KV is not used (not atomic).
 *
 * Rules:
 *  - one record per grantId = the voucher is consumed atomically with the
 *    reservation (spec section 4). The same (grantId, executionId, binding)
 *    again returns the stored reservation (exact replay); anything else with
 *    the same grantId is ALREADY_USED.
 *  - caps: amount <= perOrder, day + amount <= daily, total + amount <= total.
 *    All caps 0 = refuse. The day is the UTC day at FIRST reservation; a
 *    replay on a later day reuses it and never takes new-day quota.
 *  - nothing in the pay path releases a reservation. An unknown outcome keeps
 *    it. release() exists for the unified outcome decider ("definitely not
 *    charged", design section 4), which is not built yet; it is idempotent
 *    per executionId.
 *  - any storage, transport or parse error on the Worker side is reported as
 *    `storage_error`, and the caller pays nothing at a discount.
 */

export const SUBSIDY_DO_INSTANCE = 'referral-subsidy-v1'
const GRANT_KEY = (g: string) => `rs:grant:${g}`
const DAY_KEY = (d: string) => `rs:day:${d}`
const TOTAL_KEY = 'rs:total'
// Occupancy: one live (reserved, outcome not ruled "definitely not charged")
// grant per gift credit, per intents order and per upstream invoice, so a
// re-issued grant B for the same order / credit / invoice cannot reserve while
// grant A's outcome is unknown. `replacesGrantId` never frees an occupancy:
// only release() does.
const OCC_KEYS = (r: { creditId: string; intentsOrderId: string; upstreamRef: string }) => [
  `rs:occ:credit:${r.creditId}`,
  `rs:occ:order:${r.intentsOrderId}`,
  `rs:occ:upstream:${r.upstreamRef}`,
]
// Per-order cap over the order's cumulative live reservations.
const ORDER_SUM_KEY = (o: string) => `rs:ordersum:${o}`

export interface ReserveRequest {
  grantId: string
  executionId: string
  amountAtomic: string
  dayUtc: string // YYYY-MM-DD
  binding: string // e.g. `${plId}|${rozoPaymentId}`, must match on replay
  creditId: string
  intentsOrderId: string
  upstreamRef: string
  /** Rewards order id (for vouchers/replace). Optional for older callers. */
  rewardsOrderId?: string
  /** The full voucher of this grant (JSON), to compare a replacement against. */
  voucherJson?: string
  perOrderCapAtomic: string
  dailyCapAtomic: string
  totalCapAtomic: string
}

export type ReserveRefusal = 'ALREADY_USED' | 'OCCUPIED' | 'PER_ORDER_CAP' | 'DAILY_CAP' | 'TOTAL_CAP' | 'BAD_REQUEST'
export type ReserveResponse =
  | { ok: true; replay: boolean; dayUtc: string }
  | { ok: false; reason: ReserveRefusal }

export interface GrantRecord {
  grantId: string
  executionId: string
  amountAtomic: string
  dayUtc: string
  binding: string
  creditId: string
  intentsOrderId: string
  upstreamRef: string
  rewardsOrderId?: string
  voucherJson?: string
  state: 'reserved' | 'released' | 'signed'
  at: string
  releasedReason?: string
  /** The signer's cancel-or-read answer that proved the release (JSON). */
  releaseEvidence?: string
  /** The signer's cancel-or-read body exactly as received, and its fetch time. */
  releaseEvidenceText?: string
  releaseEvidenceFetchedAt?: string
  /** When the release was stored (the signer answer was fetched just before). */
  releasedAt?: string
  /** The terminal outcome has been accepted by the rewards service (POST /outcomes). */
  outcomeRecorded?: boolean
  /** Capture fact (JSON) for a signed execution, once the Router has it. */
  chargeFact?: string
  /** Decision 2: the replacement re-drive for this released grant is finished (or not needed / listed). */
  redriveDone?: boolean
}

const DECIMAL_RE = /^(0|[1-9][0-9]{0,18})$/
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

function isReserveRequest(b: any): b is ReserveRequest {
  return (
    !!b &&
    typeof b.grantId === 'string' && b.grantId.length > 0 &&
    typeof b.executionId === 'string' && b.executionId.length > 0 &&
    typeof b.binding === 'string' &&
    ['creditId', 'intentsOrderId', 'upstreamRef'].every((k) => typeof b[k] === 'string' && b[k].length > 0) &&
    typeof b.dayUtc === 'string' && DAY_RE.test(b.dayUtc) &&
    ['amountAtomic', 'perOrderCapAtomic', 'dailyCapAtomic', 'totalCapAtomic'].every(
      (k) => typeof b[k] === 'string' && DECIMAL_RE.test(b[k]),
    )
  )
}

type Storage = Pick<DurableObjectStorage, 'transaction'>

/** Serialises calls per DO object (the storage object is the identity). */
const queues = new WeakMap<object, Promise<unknown>>()
function serial<T>(key: object, fn: () => Promise<T>): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  queues.set(key, next.catch(() => undefined))
  return next
}

/**
 * Paged key-ordered listing (round 12 P2-2): never lists a prefix unbounded.
 * Reads pages of `pageSize` after `startAfter`, keeps entries passing `keep`,
 * stops at `limit` kept entries or `maxPages`; returns the last key read as the
 * cursor (null when the prefix is exhausted).
 */
export async function pagedList<T>(
  storage: Pick<DurableObjectStorage, 'list'>,
  prefix: string,
  opts: { limit: number; startAfter?: string | null; pageSize?: number; maxPages?: number; keep?: (key: string, v: T) => boolean },
): Promise<{ items: Array<[string, T]>; next: string | null }> {
  const items: Array<[string, T]> = []
  let after = opts.startAfter ?? undefined
  const pageSize = opts.pageSize ?? 128
  for (let page = 0; page < (opts.maxPages ?? 50); page++) {
    const got = await storage.list<T>({ prefix, limit: pageSize, ...(after !== undefined ? { startAfter: after } : {}) })
    if (got.size === 0) return { items, next: null }
    for (const [k, v] of got) {
      after = k
      if (!opts.keep || opts.keep(k, v)) items.push([k, v])
      if (items.length >= opts.limit) return { items, next: k }
    }
    if (got.size < pageSize) return { items, next: null }
  }
  return { items, next: after ?? null }
}

/**
 * Rotating listing (round 13): resumes from a cursor stored under `cursorKey`,
 * wraps to the start ONLY when the prefix was exhausted (next === null), and
 * stores where it stopped (also when the scan budget was hit), so the first
 * `limit` stuck entries can never starve the rest.
 */
export async function listWithStoredCursor<T>(
  storage: Pick<DurableObjectStorage, 'list' | 'get' | 'put'>,
  prefix: string,
  cursorKey: string,
  limit: number,
  keep?: (key: string, v: T) => boolean,
): Promise<Array<[string, T]>> {
  const stored = (await storage.get<string>(cursorKey)) || null
  let { items, next } = await pagedList<T>(storage, prefix, { limit, startAfter: stored, keep })
  if (next === null && stored !== null && items.length < limit) {
    const wrap = await pagedList<T>(storage, prefix, { limit: limit - items.length, startAfter: null, keep })
    const seen = new Set(items.map(([k]) => k))
    const extra = wrap.items.filter(([k]) => !seen.has(k) && k <= stored)
    items = items.concat(extra)
    next = extra.length ? extra[extra.length - 1][0] : null
  }
  await storage.put(cursorKey, next ?? '')
  return items
}

/** DO side: POST /referral-subsidy/reserve. */
export function doReserve(storage: Storage, body: unknown): Promise<ReserveResponse> {
  if (!isReserveRequest(body)) return Promise.resolve({ ok: false, reason: 'BAD_REQUEST' })
  const r = body
  return serial(storage, () =>
    storage.transaction(async (txn): Promise<ReserveResponse> => {
      const existing = await txn.get<GrantRecord>(GRANT_KEY(r.grantId))
      if (existing) {
        if (
          existing.state === 'reserved' &&
          existing.executionId === r.executionId &&
          existing.amountAtomic === r.amountAtomic &&
          existing.binding === r.binding
        ) {
          return { ok: true, replay: true, dayUtc: existing.dayUtc }
        }
        return { ok: false, reason: 'ALREADY_USED' }
      }
      for (const k of OCC_KEYS(r)) {
        const holder = await txn.get<string>(k)
        if (holder !== undefined && holder !== r.grantId) return { ok: false, reason: 'OCCUPIED' }
      }
      const amt = BigInt(r.amountAtomic)
      const orderSum = BigInt((await txn.get<string>(ORDER_SUM_KEY(r.intentsOrderId))) ?? '0')
      if (amt <= 0n || orderSum + amt > BigInt(r.perOrderCapAtomic)) return { ok: false, reason: 'PER_ORDER_CAP' }
      const day = BigInt((await txn.get<string>(DAY_KEY(r.dayUtc))) ?? '0')
      const total = BigInt((await txn.get<string>(TOTAL_KEY)) ?? '0')
      if (day + amt > BigInt(r.dailyCapAtomic)) return { ok: false, reason: 'DAILY_CAP' }
      if (total + amt > BigInt(r.totalCapAtomic)) return { ok: false, reason: 'TOTAL_CAP' }
      const rec: GrantRecord = {
        grantId: r.grantId,
        executionId: r.executionId,
        amountAtomic: r.amountAtomic,
        dayUtc: r.dayUtc,
        binding: r.binding,
        creditId: r.creditId,
        intentsOrderId: r.intentsOrderId,
        upstreamRef: r.upstreamRef,
        ...(r.rewardsOrderId ? { rewardsOrderId: r.rewardsOrderId } : {}),
        ...(typeof r.voucherJson === 'string' && r.voucherJson.length <= 8000 ? { voucherJson: r.voucherJson } : {}),
        state: 'reserved',
        at: new Date().toISOString(),
      }
      await txn.put(GRANT_KEY(r.grantId), rec)
      for (const k of OCC_KEYS(r)) await txn.put(k, r.grantId)
      await txn.put(ORDER_SUM_KEY(r.intentsOrderId), (orderSum + amt).toString())
      await txn.put(DAY_KEY(r.dayUtc), (day + amt).toString())
      await txn.put(TOTAL_KEY, (total + amt).toString())
      return { ok: true, replay: false, dayUtc: r.dayUtc }
    }),
  )
}

/**
 * Evidence a release must carry: the signer's cancel-or-read answer for THIS
 * execution with a terminal state (`fenced` or `refused`), stored verbatim on
 * the grant. Anything else is refused: no caller can release without proof.
 */
export interface ReleaseEvidence {
  source: 'signer_cancel_or_read'
  state: 'fenced' | 'refused'
  answer: Record<string, unknown>
  /** The signer's response body exactly as received, and when it was fetched (optional, stored verbatim). */
  answerText?: string
  fetchedAt?: string
}

export function validReleaseEvidence(executionId: string, e: any): e is ReleaseEvidence {
  return (
    !!e && typeof e === 'object' &&
    e.source === 'signer_cancel_or_read' &&
    (e.state === 'fenced' || e.state === 'refused') &&
    !!e.answer && typeof e.answer === 'object' && !Array.isArray(e.answer) &&
    e.answer.executionId === executionId &&
    e.answer.state === e.state &&
    e.answer.signed === false
  )
}

/**
 * DO side: POST /referral-subsidy/release. Only with ReleaseEvidence (the
 * signer's terminal cancel-or-read answer for this execution). Idempotent:
 * a second release of the same execution id changes nothing. The grant
 * record remains (state "released", evidence stored), so the voucher stays
 * consumed; occupancy is freed. A signed grant is never released.
 */
export function doRelease(storage: Storage, body: unknown): Promise<{ ok: boolean; released: boolean; reason?: string }> {
  const b = body as { grantId?: unknown; executionId?: unknown; evidence?: unknown }
  if (!b || typeof b.grantId !== 'string' || typeof b.executionId !== 'string') {
    return Promise.resolve({ ok: false, released: false, reason: 'BAD_REQUEST' })
  }
  const grantId = b.grantId
  const executionId = b.executionId
  if (!validReleaseEvidence(executionId, b.evidence)) return Promise.resolve({ ok: false, released: false, reason: 'NO_TERMINAL_PROOF' })
  const evidence = b.evidence as ReleaseEvidence
  return serial(storage, () =>
    storage.transaction(async (txn) => {
      const rec = await txn.get<GrantRecord>(GRANT_KEY(grantId))
      if (!rec || rec.executionId !== executionId) return { ok: false, released: false, reason: 'NO_SUCH_EXECUTION' }
      if (rec.state === 'released') return { ok: true, released: false }
      if (rec.state === 'signed') return { ok: false, released: false, reason: 'SIGNED' }
      const amt = BigInt(rec.amountAtomic)
      const day = BigInt((await txn.get<string>(DAY_KEY(rec.dayUtc))) ?? '0')
      const total = BigInt((await txn.get<string>(TOTAL_KEY)) ?? '0')
      await txn.put(DAY_KEY(rec.dayUtc), (day - amt < 0n ? 0n : day - amt).toString())
      await txn.put(TOTAL_KEY, (total - amt < 0n ? 0n : total - amt).toString())
      const os = BigInt((await txn.get<string>(ORDER_SUM_KEY(rec.intentsOrderId))) ?? '0')
      await txn.put(ORDER_SUM_KEY(rec.intentsOrderId), (os - amt < 0n ? 0n : os - amt).toString())
      for (const k of OCC_KEYS(rec)) {
        if ((await txn.get<string>(k)) === grantId) await txn.delete(k)
      }
      await txn.put(GRANT_KEY(grantId), {
        ...rec,
        state: 'released',
        releasedReason: `signer cancel-or-read: ${evidence.state}`,
        releaseEvidence: JSON.stringify(evidence.answer).slice(0, 4000),
        ...(typeof evidence.answerText === 'string' && evidence.answerText.length <= 8000 ? { releaseEvidenceText: evidence.answerText } : {}),
        ...(typeof evidence.fetchedAt === 'string' ? { releaseEvidenceFetchedAt: evidence.fetchedAt } : {}),
        releasedAt: new Date().toISOString(),
      })
      return { ok: true, released: true }
    }),
  )
}

/**
 * DO side: POST /referral-subsidy/held: grants still `reserved` whose
 * reservation time is at or before `beforeMs`, oldest first, at most `limit`.
 */
export async function doListHeld(
  storage: Pick<DurableObjectStorage, 'list' | 'get' | 'put'>,
  body: unknown,
): Promise<{ grants: Array<{ grantId: string; executionId: string; at: string }> }> {
  const b = body as { beforeMs?: unknown; limit?: unknown }
  const beforeMs = typeof b?.beforeMs === 'number' ? b.beforeMs : 0
  const limit = typeof b?.limit === 'number' && b.limit > 0 ? Math.min(Math.floor(b.limit), 500) : 50
  // Held (reserved, outcome unknown), terminal but record-outcome pending, or
  // released and not yet re-driven. Paged from a stored cursor so a run of
  // permanently held grants at the front never starves later ones; the cursor
  // wraps to the start when the prefix is exhausted.
  const keep = (_k: string, g: GrantRecord) =>
    !!g && (g.state === 'reserved' || !g.outcomeRecorded || (g.state === 'released' && !g.redriveDone)) && Date.parse(g.at) <= beforeMs
  const items = await listWithStoredCursor<GrantRecord>(storage, 'rs:grant:', 'rs:sweep:cursor', limit, keep)
  return { grants: items.map(([, g]) => ({ grantId: g.grantId, executionId: g.executionId, at: g.at })) }
}

/**
 * DO side: POST /referral-subsidy/mark-signed. reserved -> signed for the
 * matching execution id; idempotent; a released grant is never changed.
 */
export function doMarkSigned(storage: Storage, body: unknown): Promise<{ ok: boolean; state: string | null }> {
  const b = body as { grantId?: unknown; executionId?: unknown }
  if (!b || typeof b.grantId !== 'string' || typeof b.executionId !== 'string') return Promise.resolve({ ok: false, state: null })
  const grantId = b.grantId
  const executionId = b.executionId
  return serial(storage, () =>
    storage.transaction(async (txn) => {
      const rec = await txn.get<GrantRecord>(GRANT_KEY(grantId))
      if (!rec || rec.executionId !== executionId) return { ok: false, state: rec?.state ?? null }
      if (rec.state === 'reserved') await txn.put(GRANT_KEY(grantId), { ...rec, state: 'signed' })
      return { ok: rec.state !== 'released', state: rec.state === 'reserved' ? 'signed' : rec.state }
    }),
  )
}

/**
 * DO side: POST /referral-subsidy/outcome-recorded: mark that the rewards
 * service accepted the terminal outcome (and keep the capture fact if given).
 * Only for a released or signed grant; idempotent.
 */
export function doOutcomeRecorded(storage: Storage, body: unknown): Promise<{ ok: boolean }> {
  const b = body as { grantId?: unknown; executionId?: unknown; chargeFact?: unknown }
  if (!b || typeof b.grantId !== 'string' || typeof b.executionId !== 'string') return Promise.resolve({ ok: false })
  const grantId = b.grantId
  const executionId = b.executionId
  return serial(storage, () =>
    storage.transaction(async (txn) => {
      const rec = await txn.get<GrantRecord>(GRANT_KEY(grantId))
      if (!rec || rec.executionId !== executionId || rec.state === 'reserved') return { ok: false }
      await txn.put(GRANT_KEY(grantId), {
        ...rec,
        outcomeRecorded: true,
        ...(typeof b.chargeFact === 'string' ? { chargeFact: b.chargeFact.slice(0, 4000) } : {}),
      })
      return { ok: true }
    }),
  )
}

/** DO side: POST /referral-subsidy/redrive-done: stop revisiting a released grant for re-drive. */
export function doRedriveDone(storage: Storage, body: unknown): Promise<{ ok: boolean }> {
  const g = (body as any)?.grantId
  if (typeof g !== 'string') return Promise.resolve({ ok: false })
  return serial(storage, () =>
    storage.transaction(async (txn) => {
      const rec = await txn.get<GrantRecord>(GRANT_KEY(g))
      if (!rec || rec.state !== 'released') return { ok: false }
      await txn.put(GRANT_KEY(g), { ...rec, redriveDone: true })
      return { ok: true }
    }),
  )
}

/** DO side: POST /referral-subsidy/grant: the stored grant record, or null. */
export function doReadGrant(storage: Storage, body: unknown): Promise<{ grant: GrantRecord | null }> {
  const grantId = (body as any)?.grantId
  if (typeof grantId !== 'string' || !grantId) return Promise.resolve({ grant: null })
  return serial(storage, () =>
    storage.transaction(async (txn) => ({ grant: (await txn.get<GrantRecord>(GRANT_KEY(grantId))) ?? null })),
  )
}

/** DO side: POST /referral-subsidy/read (counters, for tests and ops). */
export function doReadCounters(storage: Storage, body: unknown): Promise<{ dayAtomic: string; totalAtomic: string }> {
  const dayUtc = (body as any)?.dayUtc
  return serial(storage, () =>
    storage.transaction(async (txn) => ({
      dayAtomic: typeof dayUtc === 'string' ? ((await txn.get<string>(DAY_KEY(dayUtc))) ?? '0') : '0',
      totalAtomic: (await txn.get<string>(TOTAL_KEY)) ?? '0',
    })),
  )
}

// ── Worker side ───────────────────────────────────────────────────────────

const RESERVE_TIMEOUT_MS = 5000

export type ReserveOutcome = ReserveResponse | { ok: false; reason: 'STORAGE_ERROR' }

export async function reserveReferralSubsidy(
  env: { ATOMIC_STORE?: DurableObjectNamespace },
  req: ReserveRequest,
): Promise<ReserveOutcome> {
  try {
    const ns = env.ATOMIC_STORE
    if (!ns) return { ok: false, reason: 'STORAGE_ERROR' }
    const stub = ns.get(ns.idFromName(SUBSIDY_DO_INSTANCE))
    const res = await stub.fetch('https://atomic-store/referral-subsidy/reserve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(req),
      signal: AbortSignal.timeout(RESERVE_TIMEOUT_MS),
    })
    if (!res.ok) return { ok: false, reason: 'STORAGE_ERROR' }
    const j = (await res.json()) as any
    if (j && j.ok === true && j.replay !== undefined && typeof j.dayUtc === 'string') {
      return { ok: true, replay: j.replay === true, dayUtc: j.dayUtc }
    }
    if (j && j.ok === false && ['ALREADY_USED', 'OCCUPIED', 'PER_ORDER_CAP', 'DAILY_CAP', 'TOTAL_CAP', 'BAD_REQUEST'].includes(j.reason)) {
      return { ok: false, reason: j.reason }
    }
    return { ok: false, reason: 'STORAGE_ERROR' }
  } catch {
    return { ok: false, reason: 'STORAGE_ERROR' }
  }
}

export function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10)
}

async function doCall(env: { ATOMIC_STORE?: DurableObjectNamespace }, path: string, body: unknown): Promise<any> {
  const ns = env.ATOMIC_STORE
  if (!ns) throw new Error('ATOMIC_STORE missing')
  const stub = ns.get(ns.idFromName(SUBSIDY_DO_INSTANCE))
  const res = await stub.fetch(`https://atomic-store${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(RESERVE_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`DO ${path} ${res.status}`)
  return res.json()
}

/** Worker side: the grant record held by the Durable Object (throws on storage error). */
export async function readSubsidyGrant(env: { ATOMIC_STORE?: DurableObjectNamespace }, grantId: string): Promise<GrantRecord | null> {
  const j = await doCall(env, '/referral-subsidy/grant', { grantId })
  return j && typeof j === 'object' ? (j.grant ?? null) : null
}

/**
 * Worker side: release a reservation. Callable only with the signer's
 * terminal cancel-or-read answer (ReleaseEvidence); the Durable Object
 * re-validates it. The only caller is webhook.ts decideSubsidyOutcome
 * (completeness test: tests/referral-subsidy-decider-only.test.ts).
 * Throws on storage error.
 */
export async function releaseSubsidyReservation(
  env: { ATOMIC_STORE?: DurableObjectNamespace },
  grantId: string,
  executionId: string,
  evidence: ReleaseEvidence,
): Promise<{ ok: boolean; released: boolean; reason?: string }> {
  return doCall(env, '/referral-subsidy/release', { grantId, executionId, evidence })
}

/** Worker side: held grants older than `olderThanMs` (throws on storage error). */
export async function listHeldSubsidyGrants(
  env: { ATOMIC_STORE?: DurableObjectNamespace },
  opts: { olderThanMs: number; limit: number; nowMs: number },
): Promise<Array<{ grantId: string; executionId: string; at: string }>> {
  const j = await doCall(env, '/referral-subsidy/held', { beforeMs: opts.nowMs - opts.olderThanMs, limit: opts.limit })
  return Array.isArray(j?.grants) ? j.grants : []
}

/** Worker side: mark a grant signed (throws on storage error). */
export async function markSubsidySigned(env: { ATOMIC_STORE?: DurableObjectNamespace }, grantId: string, executionId: string): Promise<{ ok: boolean; state: string | null }> {
  return doCall(env, '/referral-subsidy/mark-signed', { grantId, executionId })
}

/** Worker side: mark the rewards service as having accepted the terminal outcome (throws on storage error). */
export async function markSubsidyOutcomeRecorded(
  env: { ATOMIC_STORE?: DurableObjectNamespace },
  grantId: string,
  executionId: string,
  chargeFact?: string,
): Promise<{ ok: boolean }> {
  return doCall(env, '/referral-subsidy/outcome-recorded', { grantId, executionId, ...(chargeFact ? { chargeFact } : {}) })
}

// ── Replacement chain and clear authority (coordinator decision 2, option 2) ──
//
// Per intents order: the chain of replacement grants the Router itself
// obtained from vouchers/replace, and ONE clearPending record that authorises
// clearing the exact link execution-gate holder and resetting the settle
// record for the replaced execution. The commit below is the only writer and
// the only authority; it checks the replaced grant's stored signer proof.

export interface ChainEntry {
  grantId: string
  replacesGrantId: string
  voucher: unknown
  marker: unknown
  credit: string
  at: string
}

export interface ClearPending {
  intentsOrderId: string
  plId: string
  oldGrantId: string
  oldExecutionId: string
  newGrantId: string
  /** The exact gate holder the clear is authorised for ({ holder, at, ... }), or null when no gate was held. */
  gateHolder: Record<string, unknown> | null
  recordKey: string
  status: 'pending' | 'gate_cleared' | 'record_reset' | 'done' | 'listed'
  reason?: string
  at: string
}

const CHAIN_KEY = (o: string) => `rs:chain:${o}`
const CLEAR_KEY = (o: string) => `rs:clear:${o}`
const LISTED_KEY = (o: string) => `rs:listed:${o}`
const LISTED_COUNT_KEY = 'rs:listed:count'

function proofOf(rec: GrantRecord | undefined): boolean {
  if (!rec || rec.state !== 'released' || !rec.releaseEvidence) return false
  try {
    const a = JSON.parse(rec.releaseEvidence)
    return a && a.executionId === rec.executionId && (a.state === 'fenced' || a.state === 'refused') && a.signed === false
  } catch {
    return false
  }
}

export function doReplaceCommit(storage: Storage, body: unknown): Promise<{ ok: boolean; replay?: boolean; reason?: string; clear?: ClearPending }> {
  const b = body as any
  if (!b || typeof b.intentsOrderId !== 'string' || typeof b.oldGrantId !== 'string' || typeof b.plId !== 'string' ||
      !b.entry || typeof b.entry.grantId !== 'string' || typeof b.maxReplacements !== 'number') {
    return Promise.resolve({ ok: false, reason: 'BAD_REQUEST' })
  }
  const entry = b.entry as ChainEntry
  return serial(storage, () =>
    storage.transaction(async (txn) => {
      const chain = ((await txn.get<ChainEntry[]>(CHAIN_KEY(b.intentsOrderId))) ?? []).slice()
      const last = chain[chain.length - 1]
      // Exact replay of this commit.
      if (last && last.grantId === entry.grantId && last.replacesGrantId === b.oldGrantId) {
        return { ok: true, replay: true, clear: (await txn.get<ClearPending>(CLEAR_KEY(b.intentsOrderId))) ?? undefined }
      }
      const old = await txn.get<GrantRecord>(GRANT_KEY(b.oldGrantId))
      if (!old || old.intentsOrderId !== b.intentsOrderId) return { ok: false, reason: 'OLD_GRANT_UNKNOWN' }
      if (!proofOf(old)) return { ok: false, reason: 'OLD_GRANT_NOT_PROVEN' }
      if (entry.replacesGrantId !== b.oldGrantId || entry.grantId === b.oldGrantId) return { ok: false, reason: 'CHAIN_LINK_MISMATCH' }
      // No grant id repeats along the chain (signer rule 4, CHAIN_REPEAT).
      if (chain.some((e) => e.grantId === entry.grantId || e.replacesGrantId === entry.grantId)) return { ok: false, reason: 'CHAIN_REPEAT' }
      if (last && last.grantId !== b.oldGrantId) return { ok: false, reason: 'CHAIN_LINK_MISMATCH' }
      const pending = await txn.get<ClearPending>(CLEAR_KEY(b.intentsOrderId))
      if (pending && pending.status !== 'done') return { ok: false, reason: 'CLEAR_IN_PROGRESS' }
      if (chain.length >= b.maxReplacements) {
        if (!(await txn.get(LISTED_KEY(b.intentsOrderId)))) {
          await txn.put(LISTED_KEY(b.intentsOrderId), { reason: 'MAX_REPLACEMENTS', at: new Date().toISOString(), oldGrantId: b.oldGrantId })
          await txn.put(LISTED_COUNT_KEY, ((await txn.get<number>(LISTED_COUNT_KEY)) ?? 0) + 1)
        }
        return { ok: false, reason: 'MAX_REPLACEMENTS' }
      }
      chain.push({ ...entry, at: new Date().toISOString() })
      const clear: ClearPending = {
        intentsOrderId: b.intentsOrderId,
        plId: b.plId,
        oldGrantId: b.oldGrantId,
        oldExecutionId: old.executionId,
        newGrantId: entry.grantId,
        gateHolder: b.gateHolder ?? null,
        recordKey: `invoice-fulfillment:${b.plId}`,
        status: 'pending',
        at: new Date().toISOString(),
      }
      await txn.put(CHAIN_KEY(b.intentsOrderId), chain)
      await txn.put(CLEAR_KEY(b.intentsOrderId), clear)
      return { ok: true, replay: false, clear }
    }),
  )
}

/** POST /referral-subsidy/chain: the chain, each link with its proof status. */
export function doReadChain(storage: Storage, body: unknown): Promise<{ chain: Array<ChainEntry & { replacedProven: boolean }>; clear: ClearPending | null }> {
  const o = (body as any)?.intentsOrderId
  if (typeof o !== 'string') return Promise.resolve({ chain: [], clear: null })
  return serial(storage, () =>
    storage.transaction(async (txn) => {
      const chain = (await txn.get<ChainEntry[]>(CHAIN_KEY(o))) ?? []
      const out: Array<ChainEntry & { replacedProven: boolean }> = []
      for (const e of chain) out.push({ ...e, replacedProven: proofOf(await txn.get<GrantRecord>(GRANT_KEY(e.replacesGrantId))) })
      return { chain: out, clear: (await txn.get<ClearPending>(CLEAR_KEY(o))) ?? null }
    }),
  )
}

/** POST /referral-subsidy/clear-step: advance the clearPending status (monotonic), or list it. */
export function doClearStep(storage: Storage, body: unknown): Promise<{ ok: boolean; clear: ClearPending | null }> {
  const b = body as any
  const order = ['pending', 'gate_cleared', 'record_reset', 'done']
  if (!b || typeof b.intentsOrderId !== 'string' || (b.status !== 'listed' && !order.includes(b.status))) return Promise.resolve({ ok: false, clear: null })
  return serial(storage, () =>
    storage.transaction(async (txn) => {
      const c = await txn.get<ClearPending>(CLEAR_KEY(b.intentsOrderId))
      if (!c || c.newGrantId !== b.newGrantId) return { ok: false, clear: c ?? null }
      if (c.status === 'done' || c.status === 'listed') return { ok: c.status === b.status, clear: c }
      if (b.status !== 'listed' && order.indexOf(b.status) <= order.indexOf(c.status)) return { ok: true, clear: c }
      const next: ClearPending = { ...c, status: b.status, ...(typeof b.reason === 'string' ? { reason: b.reason } : {}) }
      await txn.put(CLEAR_KEY(b.intentsOrderId), next)
      if (b.status === 'listed' && !(await txn.get(LISTED_KEY(b.intentsOrderId)))) {
        await txn.put(LISTED_KEY(b.intentsOrderId), { reason: b.reason ?? 'listed', at: new Date().toISOString(), oldGrantId: c.oldGrantId })
        await txn.put(LISTED_COUNT_KEY, ((await txn.get<number>(LISTED_COUNT_KEY)) ?? 0) + 1)
      }
      return { ok: true, clear: next }
    }),
  )
}

/** POST /referral-subsidy/listed: orders held for a human, and the counter. */
export async function doReadListed(
  storage: Pick<DurableObjectStorage, 'list' | 'get'>,
  body: unknown = {},
): Promise<{ count: number; orders: Array<{ intentsOrderId: string; reason: string }>; next: string | null }> {
  const lim = typeof (body as any)?.limit === 'number' ? Math.min(Math.max(1, (body as any).limit), 500) : 100
  const after = typeof (body as any)?.startAfter === 'string' ? (body as any).startAfter : null
  const { items, next } = await pagedList<any>(storage, 'rs:listed:', { limit: lim, startAfter: after, keep: (k) => k !== LISTED_COUNT_KEY })
  return {
    count: ((await storage.get<number>(LISTED_COUNT_KEY)) ?? 0),
    orders: items.map(([k, v]) => ({ intentsOrderId: k.slice('rs:listed:'.length), reason: v?.reason ?? '' })),
    next,
  }
}

export const replaceCommit = (env: { ATOMIC_STORE?: DurableObjectNamespace }, body: Record<string, unknown>) => doCall(env, '/referral-subsidy/replace-commit', body)
export const readChain = (env: { ATOMIC_STORE?: DurableObjectNamespace }, intentsOrderId: string) =>
  doCall(env, '/referral-subsidy/chain', { intentsOrderId }) as Promise<{ chain: Array<ChainEntry & { replacedProven: boolean }>; clear: ClearPending | null }>
export const clearStep = (env: { ATOMIC_STORE?: DurableObjectNamespace }, body: Record<string, unknown>) =>
  doCall(env, '/referral-subsidy/clear-step', body) as Promise<{ ok: boolean; clear: ClearPending | null }>
export const readListed = (env: { ATOMIC_STORE?: DurableObjectNamespace }, opts: { limit?: number; startAfter?: string } = {}) =>
  doCall(env, '/referral-subsidy/listed', opts) as Promise<{ count: number; orders: Array<{ intentsOrderId: string; reason: string }>; next: string | null }>

export const markRedriveDone = (env: { ATOMIC_STORE?: DurableObjectNamespace }, grantId: string) => doCall(env, '/referral-subsidy/redrive-done', { grantId })

/** POST /referral-subsidy/list: list an order for a human once, with a reason; counter incremented once. */
export function doListForHuman(storage: Storage, body: unknown): Promise<{ ok: boolean; listed: boolean }> {
  const b = body as any
  if (!b || typeof b.intentsOrderId !== 'string' || typeof b.reason !== 'string') return Promise.resolve({ ok: false, listed: false })
  return serial(storage, () =>
    storage.transaction(async (txn) => {
      if (await txn.get(LISTED_KEY(b.intentsOrderId))) return { ok: true, listed: false }
      await txn.put(LISTED_KEY(b.intentsOrderId), { reason: b.reason.slice(0, 200), at: new Date().toISOString() })
      await txn.put(LISTED_COUNT_KEY, ((await txn.get<number>(LISTED_COUNT_KEY)) ?? 0) + 1)
      return { ok: true, listed: true }
    }),
  )
}
export const listForHuman = (env: { ATOMIC_STORE?: DurableObjectNamespace }, intentsOrderId: string, reason: string) =>
  doCall(env, '/referral-subsidy/list', { intentsOrderId, reason })

/**
 * Round 13 P1: true only when the listing is confirmed persisted (new or
 * already present). Callers delete or finish their pending record only then;
 * on false they keep it for the next sweep.
 */
export async function listedConfirmed(env: { ATOMIC_STORE?: DurableObjectNamespace }, intentsOrderId: string, reason: string): Promise<boolean> {
  try {
    const r = await listForHuman(env, intentsOrderId, reason)
    return !!r && r.ok === true
  } catch {
    return false
  }
}

// ── vouchers/abandon pending (create failed after issue) ────────────────────
const ABANDON_KEY = (g: string) => `rs:abandon:${g}`
export function doAbandonPending(storage: Storage, body: unknown): Promise<{ ok: boolean }> {
  const b = body as any
  if (!b || typeof b.grantId !== 'string' || typeof b.op !== 'string') return Promise.resolve({ ok: false })
  return serial(storage, () =>
    storage.transaction(async (txn) => {
      if (b.op === 'add') {
        if (!(await txn.get(ABANDON_KEY(b.grantId)))) await txn.put(ABANDON_KEY(b.grantId), { grantId: b.grantId, intentsOrderId: b.intentsOrderId ?? '', at: new Date().toISOString() })
      } else if (b.op === 'done') {
        await txn.delete(ABANDON_KEY(b.grantId))
      }
      return { ok: true }
    }),
  )
}
export async function doListAbandons(storage: Pick<DurableObjectStorage, 'list' | 'get' | 'put'>, body: unknown): Promise<{ grants: Array<{ grantId: string; intentsOrderId: string }> }> {
  const limit = typeof (body as any)?.limit === 'number' ? Math.min(Math.max(1, (body as any).limit), 500) : 50
  const items = await listWithStoredCursor<any>(storage, 'rs:abandon:', 'rs:cursor:abandon', limit)
  return { grants: items.map(([, v]) => ({ grantId: v.grantId, intentsOrderId: v.intentsOrderId })) }
}
export const abandonPending = (env: { ATOMIC_STORE?: DurableObjectNamespace }, grantId: string, op: 'add' | 'done', intentsOrderId?: string) =>
  doCall(env, '/referral-subsidy/abandon-pending', { grantId, op, intentsOrderId })
export const listAbandons = (env: { ATOMIC_STORE?: DurableObjectNamespace }, limit: number) =>
  doCall(env, '/referral-subsidy/abandons', { limit }) as Promise<{ grants: Array<{ grantId: string; intentsOrderId: string }> }>

// ── create-unknown (round 12 ruling): intents create timed out / 5xx after issue ──
const CU_KEY = (g: string) => `rs:cu:${g}`
export function doCreateUnknown(storage: Storage, body: unknown): Promise<{ ok: boolean }> {
  const b = body as any
  if (!b || typeof b.grantId !== 'string' || typeof b.op !== 'string') return Promise.resolve({ ok: false })
  return serial(storage, () =>
    storage.transaction(async (txn) => {
      if (b.op === 'add') {
        if (!(await txn.get(CU_KEY(b.grantId)))) await txn.put(CU_KEY(b.grantId), { grantId: b.grantId, intentsOrderId: b.intentsOrderId ?? '', plId: b.plId ?? '', at: b.at ?? new Date().toISOString() })
      } else if (b.op === 'done') {
        await txn.delete(CU_KEY(b.grantId))
      }
      return { ok: true }
    }),
  )
}
export async function doListCreateUnknown(storage: Pick<DurableObjectStorage, 'list' | 'get' | 'put'>, body: unknown): Promise<{ items: Array<{ grantId: string; intentsOrderId: string; at: string }> }> {
  const limit = typeof (body as any)?.limit === 'number' ? Math.min(Math.max(1, (body as any).limit), 500) : 50
  const items = await listWithStoredCursor<any>(storage, 'rs:cu:', 'rs:cursor:cu', limit)
  return { items: items.map(([, v]) => ({ grantId: v.grantId, intentsOrderId: v.intentsOrderId, at: v.at })) }
}
export const createUnknown = (env: { ATOMIC_STORE?: DurableObjectNamespace }, body: Record<string, unknown>) => doCall(env, '/referral-subsidy/create-unknown', body)
export const listCreateUnknown = (env: { ATOMIC_STORE?: DurableObjectNamespace }, limit: number) =>
  doCall(env, '/referral-subsidy/create-unknowns', { limit }) as Promise<{ items: Array<{ grantId: string; intentsOrderId: string; at: string }> }>

// ── Rewards 401 streaks (ruling: retryable but never invisible) ──────────────
const AUTH_KEY = (r: string) => `rs:auth401:${r}`
export function doAuth401(storage: Storage, body: unknown): Promise<{ ok: boolean; firstAt?: string; count?: number; listed?: boolean }> {
  const b = body as any
  if (!b || typeof b.record !== 'string' || typeof b.op !== 'string') return Promise.resolve({ ok: false })
  return serial(storage, () =>
    storage.transaction(async (txn) => {
      const cur = await txn.get<{ firstAt: string; count: number; listed: boolean }>(AUTH_KEY(b.record))
      if (b.op === 'clear') {
        if (cur) await txn.delete(AUTH_KEY(b.record))
        return { ok: true }
      }
      if (b.op === 'note') {
        const next = cur ? { ...cur, count: cur.count + 1 } : { firstAt: typeof b.at === 'string' ? b.at : new Date().toISOString(), count: 1, listed: false }
        await txn.put(AUTH_KEY(b.record), next)
        return { ok: true, ...next }
      }
      if (b.op === 'listed' && cur) {
        await txn.put(AUTH_KEY(b.record), { ...cur, listed: true })
        return { ok: true, ...cur, listed: true }
      }
      return { ok: false }
    }),
  )
}
export const auth401 = (env: { ATOMIC_STORE?: DurableObjectNamespace }, body: Record<string, unknown>) =>
  doCall(env, '/referral-subsidy/auth401', body) as Promise<{ ok: boolean; firstAt?: string; count?: number; listed?: boolean }>

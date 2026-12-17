import { stripeBudget } from './stripe-alpha-budget'
/**
 * AtomicStoreDO — Durable Object providing linearizable CAS for mppx 0.7.0.
 *
 * ## Why a Durable Object?
 *
 * Cloudflare KV has no server-side conditional write. A Worker-side
 * read→transform→write on KV is non-atomic: two isolates can read the same
 * value before either writes, so BOTH accept the same payment (double-spend
 * on the charge replay-protection path) or the channel cumulative goes
 * backwards (channel path).
 *
 * A Durable Object (DO) is a single-threaded JS isolate. The CF platform
 * guarantees that for a given DO id, **only one `fetch` handler executes at
 * a time** — all other concurrent requests are queued behind it. This turns
 * the DO into a linearizable mutex over its storage without any application-
 * level locking.
 *
 * Reference: https://developers.cloudflare.com/durable-objects/reference/
 *            "At most one event handler runs at any given time."
 *
 * ## Key layout inside the DO's storage
 *
 * For each mppx store key `k`:
 *   `v:<k>` → the stored value string (absent ≡ null)
 *   `n:<k>` → the version counter as a number (absent ≡ 0)
 *
 * Separating value and version into two storage keys keeps the hot-path
 * writes minimal (only `n:` bumped on every commit) and avoids marshalling
 * the entire `{value, version}` object into a single JSON blob.
 *
 * ## Internal HTTP API (Worker → DO)
 *
 * All calls are POST to the DO's `fetch()` endpoint. The DO is never
 * exposed to the public internet — it is only reachable via the
 * `DurableObjectNamespace.get(id).fetch(...)` internal Cloudflare path.
 *
 * POST /read  — body: { key: string }
 *               response: { value: string | null; version: number }
 *
 * POST /commit — body: { key: string; expectedVersion: number;
 *                        op: 'set' | 'delete'; value?: string }
 *               response: { ok: true }
 *                       | { ok: false; value: string | null; version: number }
 *
 * POST /scan — body: { prefix: string; limit?: number }
 *              response: { values: string[] }
 *
 * POST /gate — body: { globalKey, ipKey, bucket: string;
 *                      globalLimit, ipLimit: number }
 *              response: { globalCount: number; ipCount: number | null }
 *              (create-invoice abuse gate; see handleGate)
 *
 * If `storedVersion === expectedVersion` the write is applied and `version`
 * is incremented to `expectedVersion + 1`. Otherwise the current (value,
 * version) is returned so the caller can retry without an extra /read.
 *
 * ## Atomicity of the commit operation
 *
 * The entire get-compare-set inside `fetch()` is synchronous (no awaits
 * between the storage.get calls and the storage.put/delete call except for
 * the awaits inherent to the storage API itself). Because the DO is single-
 * threaded and only one request runs at a time, no interleaving is possible.
 *
 * We use `storage.transaction()` on the /commit path to ensure the
 * get and the conditional put/delete are treated as an atomic unit by
 * the DO's durable storage layer as well (important for crash safety — the
 * version bump and value write either both persist or neither does).
 */

import { doAuth401, doCreateUnknown, doListCreateUnknown, doAbandonPending, doListAbandons, doListForHuman, doClearStep, doRedriveDone, doListHeld, doMarkSigned, doOutcomeRecorded, doReadChain, doReadCounters, doReadGrant, doReadListed, doRelease, doReplaceCommit, doReserve } from '../referral/subsidy-reservation'

export class AtomicStoreDO implements DurableObject {
  private readonly storage: DurableObjectStorage

  constructor(state: DurableObjectState) {
    this.storage = state.storage
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)

    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 })
    }

    let body: unknown
    try {
      body = await request.json()
    } catch {
      return new Response('Bad Request: invalid JSON', { status: 400 })
    }

    if (url.pathname === '/stripe-alpha-budget') {
      return Response.json(await stripeBudget(this.storage, body))
    }

    if (url.pathname === '/read') {
      return this.handleRead(body)
    }

    if (url.pathname === '/commit') {
      return this.handleCommit(body)
    }

    if (url.pathname === '/seed') {
      return this.handleSeed(body)
    }

    if (url.pathname === '/scan') {
      return this.handleScan(body)
    }

    if (url.pathname === '/gate') {
      return this.handleGate(body)
    }

    // ROZO Referral B3 subsidy caps + voucher single use
    // (src/referral/subsidy-reservation.ts). Additive routes on the same class:
    // no new Durable Object class or migration.
    if (url.pathname === '/referral-subsidy/reserve') {
      return Response.json(await doReserve(this.storage, body))
    }
    if (url.pathname === '/referral-subsidy/release') {
      return Response.json(await doRelease(this.storage, body))
    }
    if (url.pathname === '/referral-subsidy/auth401') {
      return Response.json(await doAuth401(this.storage, body))
    }
    if (url.pathname === '/referral-subsidy/create-unknown') {
      return Response.json(await doCreateUnknown(this.storage, body))
    }
    if (url.pathname === '/referral-subsidy/create-unknowns') {
      return Response.json(await doListCreateUnknown(this.storage, body))
    }
    if (url.pathname === '/referral-subsidy/list') {
      return Response.json(await doListForHuman(this.storage, body))
    }
    if (url.pathname === '/referral-subsidy/abandon-pending') {
      return Response.json(await doAbandonPending(this.storage, body))
    }
    if (url.pathname === '/referral-subsidy/abandons') {
      return Response.json(await doListAbandons(this.storage, body))
    }
    if (url.pathname === '/referral-subsidy/redrive-done') {
      return Response.json(await doRedriveDone(this.storage, body))
    }
    if (url.pathname === '/referral-subsidy/replace-commit') {
      return Response.json(await doReplaceCommit(this.storage, body))
    }
    if (url.pathname === '/referral-subsidy/chain') {
      return Response.json(await doReadChain(this.storage, body))
    }
    if (url.pathname === '/referral-subsidy/clear-step') {
      return Response.json(await doClearStep(this.storage, body))
    }
    if (url.pathname === '/referral-subsidy/listed') {
      return Response.json(await doReadListed(this.storage, body))
    }
    if (url.pathname === '/referral-subsidy/outcome-recorded') {
      return Response.json(await doOutcomeRecorded(this.storage, body))
    }
    if (url.pathname === '/referral-subsidy/held') {
      return Response.json(await doListHeld(this.storage, body))
    }
    if (url.pathname === '/referral-subsidy/mark-signed') {
      return Response.json(await doMarkSigned(this.storage, body))
    }
    if (url.pathname === '/referral-subsidy/grant') {
      return Response.json(await doReadGrant(this.storage, body))
    }
    if (url.pathname === '/referral-subsidy/read') {
      return Response.json(await doReadCounters(this.storage, body))
    }

    return new Response('Not Found', { status: 404 })
  }

  private async handleScan(body: unknown): Promise<Response> {
    if (!body || typeof body !== 'object' || typeof (body as any).prefix !== 'string') {
      return new Response('Bad Request: expected { prefix: string }', { status: 400 })
    }
    const prefix = (body as any).prefix as string
    const listed = await this.storage.list<string>({ prefix: `v:${prefix}` })
    return Response.json({ values: [...listed.values()] })
  }

  // -------------------------------------------------------------------------
  // /read handler
  // -------------------------------------------------------------------------

  private async handleRead(body: unknown): Promise<Response> {
    if (!isReadBody(body)) {
      return new Response('Bad Request: expected { key: string }', { status: 400 })
    }
    const { key } = body

    // Both reads are independent — no transaction needed for reads since we
    // are single-threaded and there are no awaits between them that could
    // interleave with a concurrent request.
    const [value, version] = await Promise.all([
      this.storage.get<string>(`v:${key}`),
      this.storage.get<number>(`n:${key}`),
    ])

    const resp: ReadResponse = {
      value: value ?? null,
      version: version ?? 0,
    }
    return Response.json(resp)
  }

  // -------------------------------------------------------------------------
  // /commit handler
  // -------------------------------------------------------------------------

  private async handleCommit(body: unknown): Promise<Response> {
    if (!isCommitBody(body)) {
      return new Response('Bad Request: expected CommitBody', { status: 400 })
    }
    const { key, expectedVersion, op, value: newValue } = body

    // Use storage.transaction() so that the get + conditional put/delete are
    // persisted as an atomic unit. If the DO crashes after the put but before
    // the version bump, the transaction rolls back and the next request re-
    // reads a consistent (old-value, old-version) — no split-brain state.
    let committed = false
    let currentValue: string | null = null
    let currentVersion = 0

    await this.storage.transaction(async (txn) => {
      const [storedValue, storedVersion] = await Promise.all([
        txn.get<string>(`v:${key}`),
        txn.get<number>(`n:${key}`),
      ])
      currentValue = storedValue ?? null
      currentVersion = storedVersion ?? 0

      if (currentVersion !== expectedVersion) {
        // Conflict — the caller's expectedVersion is stale. Roll back the
        // transaction (no write). We return the fresh value+version below so
        // the caller can re-run `fn` without a separate /read round trip.
        txn.rollback()
        return
      }

      // Version matches — apply the write.
      if (op === 'set') {
        if (newValue === undefined) {
          txn.rollback()
          throw new Error('AtomicStoreDO: op=set requires value')
        }
        await txn.put(`v:${key}`, newValue)
      } else {
        // op === 'delete'
        await txn.delete(`v:${key}`)
      }
      await txn.put(`n:${key}`, expectedVersion + 1)
      committed = true
    })

    if (committed) {
      return Response.json({ ok: true } satisfies CommitOkResponse)
    }

    const resp: CommitConflictResponse = {
      ok: false,
      value: currentValue,
      version: currentVersion,
    }
    return Response.json(resp)
  }

  // -------------------------------------------------------------------------
  // /gate handler — create-invoice abuse gate in ONE round trip
  // -------------------------------------------------------------------------
  //
  // Bumps the global hourly counter and, only if it is still within
  // globalLimit, the per-IP hourly counter, inside one transaction. Values use
  // the same `{ count, bucket }` JSON shape and the same `n:<key>` version bump
  // as the Worker-side /read + /commit CAS loop (create-invoice-gate.ts), so
  // counters written by either path are interchangeable within an hour bucket
  // (deploy transition) and a concurrent CAS writer sees a version conflict:
  // an in-flight /commit from a pre-deploy Worker carries the version it read
  // before this bump, so it loses the CAS and cannot overwrite our increment.
  // The bucket is the one the Worker captured; a stored counter from another
  // bucket resets to 0, exactly like the Worker-side parseCounter.
  //
  // Because both bumps share one transaction, a storage failure during the IP
  // stage rolls back the global increment too. That is acceptable: the caller
  // fails open on any DO error, so the request proceeds uncounted either way.

  private async handleGate(body: unknown): Promise<Response> {
    if (!isGateBody(body)) {
      return new Response(
        'Bad Request: expected { globalKey, ipKey, bucket: non-empty string; globalLimit, ipLimit: positive integer }',
        { status: 400 },
      )
    }
    const { globalKey, ipKey, bucket, globalLimit } = body

    let globalCount = 0
    let ipCount: number | null = null

    await this.storage.transaction(async (txn) => {
      const bump = async (key: string): Promise<number> => {
        const [raw, version] = await Promise.all([
          txn.get<string>(`v:${key}`),
          txn.get<number>(`n:${key}`),
        ])
        const next = { count: parseGateCount(raw ?? null, bucket) + 1, bucket }
        await txn.put(`v:${key}`, JSON.stringify(next))
        await txn.put(`n:${key}`, (version ?? 0) + 1)
        return next.count
      }
      globalCount = await bump(globalKey)
      if (globalCount <= globalLimit) ipCount = await bump(ipKey)
    })

    return Response.json({ globalCount, ipCount } satisfies GateResponse)
  }

  // -------------------------------------------------------------------------
  // /seed handler — one-time migration helper
  // -------------------------------------------------------------------------
  //
  // Semantics: idempotent + non-destructive.
  //   • Reads v:<key> inside a transaction.
  //   • If the key ALREADY EXISTS → returns { seeded: false, reason: 'exists' }
  //     WITHOUT writing anything. The live payment path may have already
  //     written this key; we must never clobber it.
  //   • If the key is ABSENT → writes v:<key>=value and n:<key>=1 atomically,
  //     returns { seeded: true }.
  //
  // Using storage.transaction() ensures the read+conditional-write is crash-
  // safe: if the DO dies after the put but before the version write the txn
  // rolls back and the next /seed call re-checks from a clean state.
  //
  // Called exclusively from the Worker-side admin route — never from the
  // public internet (the DO is not directly reachable externally).

  private async handleSeed(body: unknown): Promise<Response> {
    if (!isSeedBody(body)) {
      return new Response('Bad Request: expected { key: string, value: string }', { status: 400 })
    }
    const { key, value } = body

    let seeded = false

    await this.storage.transaction(async (txn) => {
      const existing = await txn.get<string>(`v:${key}`)
      if (existing !== undefined && existing !== null) {
        // Key already present — do nothing, leave live state untouched.
        return
      }
      // Key is absent — safe to write the migrated value.
      // We start version at 1 (matching what a first /commit with
      // expectedVersion=0 would produce) so subsequent update() calls
      // work without any special-casing.
      await txn.put(`v:${key}`, value)
      await txn.put(`n:${key}`, 1)
      seeded = true
    })

    const resp: SeedResponse = seeded
      ? { seeded: true }
      : { seeded: false, reason: 'exists' }
    return Response.json(resp)
  }
}

// -------------------------------------------------------------------------
// Wire-format types and guards
// -------------------------------------------------------------------------

export type ReadResponse = {
  value: string | null
  version: number
}

export type CommitOkResponse = {
  ok: true
}

export type CommitConflictResponse = {
  ok: false
  value: string | null
  version: number
}

export type CommitResponse = CommitOkResponse | CommitConflictResponse

type ReadBody = { key: string }
type CommitBody = {
  key: string
  expectedVersion: number
  op: 'set' | 'delete'
  value?: string
}

function isReadBody(x: unknown): x is ReadBody {
  return (
    typeof x === 'object' &&
    x !== null &&
    'key' in x &&
    typeof (x as Record<string, unknown>).key === 'string'
  )
}

function isCommitBody(x: unknown): x is CommitBody {
  if (typeof x !== 'object' || x === null) return false
  const o = x as Record<string, unknown>
  if (typeof o.key !== 'string') return false
  if (typeof o.expectedVersion !== 'number') return false
  if (o.op !== 'set' && o.op !== 'delete') return false
  if (o.op === 'set' && typeof o.value !== 'string') return false
  return true
}

// /gate types

export type GateResponse = {
  globalCount: number
  /** null when the global counter tripped and the IP counter was not bumped. */
  ipCount: number | null
}

type GateBody = {
  globalKey: string
  ipKey: string
  bucket: string
  globalLimit: number
  ipLimit: number
}

function isGateBody(x: unknown): x is GateBody {
  if (typeof x !== 'object' || x === null) return false
  const o = x as Record<string, unknown>
  const str = (v: unknown) => typeof v === 'string' && v.length > 0
  const posInt = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
  return str(o.globalKey) && str(o.ipKey) && str(o.bucket) && posInt(o.globalLimit) && posInt(o.ipLimit)
}

/** Count of a `{ count, bucket }` counter; 0 when absent, malformed, or from another bucket. */
function parseGateCount(raw: string | null, bucket: string): number {
  if (!raw) return 0
  try {
    const c = JSON.parse(raw) as { count?: unknown; bucket?: unknown }
    if (c && typeof c.count === 'number' && c.bucket === bucket) return c.count
  } catch {
    // fall through to a fresh counter
  }
  return 0
}

// /seed types

export type SeedResponse =
  | { seeded: true }
  | { seeded: false; reason: 'exists' }

type SeedBody = { key: string; value: string }

function isSeedBody(x: unknown): x is SeedBody {
  if (typeof x !== 'object' || x === null) return false
  const o = x as Record<string, unknown>
  return typeof o.key === 'string' && typeof o.value === 'string'
}

/**
 * GET /v1/ledger — the public, read-only settlement ledger.
 *
 * WHY THIS EXISTS: our grant application states that router activity is
 * "all visible on the ledger". Until now the per-call records written by
 * `src/services/order-ledger.ts` were only readable by an operator with KV
 * access, so the claim had no public surface. This endpoint is that surface:
 * one row per paid call, enough for a reviewer to count unique external
 * payers and to follow each row to the Stellar transaction that settled it.
 *
 * DELIBERATELY MINIMAL. No aggregation, no /v1/usage, no /v1/stats — those
 * are an analytics product and would have to be maintained against a moving
 * definition of "a useful metric". A raw, paginated, append-only list can be
 * re-aggregated by anyone downstream and never goes stale.
 *
 * WHAT IS NOT EXPOSED (privacy / security boundary, keep it this way):
 *   - `request_path`: the upstream path plus its query string. Query strings
 *     carry caller-supplied content (search terms, prompts, addresses being
 *     looked up) — user data, not settlement data. It stays internal.
 *   - anything about router-held upstream credentials, merchant payout
 *     addresses, or revenue split.
 *   - `order_id` is exposed, because it identifies a settlement record and
 *     nothing about who made it beyond what the payer field already says.
 *
 * `payer` IS exposed on purpose for every payer that is not ours: it is a
 * Stellar public address that already appears in a public ledger transaction,
 * and counting distinct payers is exactly the SCF milestone check (>=150
 * unique external payers).
 *
 * Accepted tradeoff: the chain proves an address paid the router, but not
 * WHICH service it called, so publishing `payer` beside `service` creates a
 * cross-service behavioural profile the chain alone does not. It ships that
 * way because a ledger that cannot be tied back to verifiable on-chain payers
 * cannot be audited — which is the whole point here. Documented for callers
 * in docs/spec/public-ledger.md so anyone who needs unlinkability can pay
 * from a fresh address; the router never requires a reused one.
 *
 * Storage is the existing `mercury_order:*` KV keyspace — no new binding, no
 * new dependency. Order ids embed a base36 millisecond timestamp, so KV's
 * lexicographic key order is chronological and its native cursor is a valid
 * pagination cursor. Listing is therefore OLDEST-FIRST; documented, not a bug.
 */

import type { RouterEnv as Env } from '../router-env'
import {
  orderKey,
  txIndexKey,
  UNKNOWN_PROTOCOL,
  type OrderLedgerEntry,
  type PaymentProtocol,
} from '../services/order-ledger'
import { checkAndBumpWindowLimit } from '../mpp/rate-limit-do'
import { payerDigest, payerDigestSet } from '../services/payer-lists'

const DEFAULT_LIMIT = 25
const MAX_LIMIT = 100

/**
 * Public, unauthenticated, so it needs a floor on how fast one source can pull
 * it. 1 request per second per IP: generous for a human or a reviewer's
 * script, useless for a scraper trying to enumerate the whole keyspace fast.
 *
 * Enforced through the ATOMIC_STORE Durable Object, NOT the KV read-then-put
 * pattern used by the other throttles in this repo. KV has no conditional
 * write and is eventually consistent, so a parallel burst all reads the same
 * value and all proceeds — the limit would exist only against sequential
 * callers. Here that bypass would let an unauthenticated attacker run
 * unlimited concurrent list-plus-100-reads against the same KV namespace the
 * payment path depends on. KV also refuses any TTL under 60 seconds, which
 * makes a 1-second window inexpressible there in the first place.
 */
const WINDOW_MS = 1000
const REQUESTS_PER_WINDOW = 1

function json(status: number, payload: unknown, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json',
      // Public data, safe to read from anywhere — a reviewer pasting this into
      // a browser tool should not hit a CORS wall.
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  })
}

export type RateLimitVerdict = 'allow' | 'throttle' | 'unavailable'

/**
 * Fails CLOSED (`unavailable` -> 503) when the limiter itself errors. Failing
 * open here would hand an attacker the bypass back: induce limiter errors,
 * then pull the endpoint at will. A 503 on a read-only transparency endpoint
 * during a platform incident is the cheaper failure.
 */
export async function ledgerRateLimit(env: Env, ip: string, now: number = Date.now()): Promise<RateLimitVerdict> {
  try {
    const r = await checkAndBumpWindowLimit(env, `ratelimit:ledger:${ip}`, REQUESTS_PER_WINDOW, WINDOW_MS, now)
    return r.ok ? 'allow' : 'throttle'
  } catch (err: any) {
    console.warn(`[ledger] rate-limit check failed: ${err?.message}`)
    return 'unavailable'
  }
}

export interface PublicLedgerRow {
  order_id: string
  ts: string
  /** Service slug, e.g. `firecrawl_scrape` — matches `id` in /v1/services/catalog. */
  service: string
  protocol: PaymentProtocol | typeof UNKNOWN_PROTOCOL
  /** Stellar G... address of the payer, or null when the payment dialect did not expose it. */
  payer: string | null
  /** Amount quoted and charged for this call, in USD, as a decimal string. */
  amount_usd: string
  /** Stellar transaction hash of the settlement, or null if settlement did not produce one. */
  settlement_tx: string | null
  /**
   * settled | pending | failed | unknown | not_recorded. `delivered` below only
   * means the upstream answered; this says whether the buyer paid. `not_recorded`
   * is an older row, or another payment branch, with no settlement tx.
   */
  settlement_status: string
  /**
   * Why the settlement did not complete, when known. On a row classed
   * `internal` it is passed on only when it is a plain reason code; see
   * reasonFor.
   */
  settlement_error_reason?: string
  /** delivered | failed | refund_pending | refunded | refund_unknown — see toPublicRow. */
  status: string
  /** HTTP status the upstream merchant returned. */
  upstream_status: number
  /**
   * Whether this row is our own probe/test traffic rather than an external
   * user. `null` means UNKNOWN — either the payer could not be decoded, or
   * no classification list is configured. Derived from `attribution`:
   * internal ⇒ true, external ⇒ false, unresolved/unknown ⇒ null.
   * Kept for backwards compatibility; prefer `attribution`, which can say
   * "we genuinely don't know" without pretending it's external.
   */
  internal: boolean | null
  /**
   * Four-way payer attribution:
   *   'internal'   — ours (probe, e2e, dogfood). Listed in LEDGER_INTERNAL_PAYERS.
   *   'unresolved' — Rozo-adjacent, cannot be cleared as external. Listed in
   *                  LEDGER_UNRESOLVED_PAYERS. Deliberately NOT counted as
   *                  external, and deliberately NOT claimed as ours either.
   *   'external'   — a payer we did not create and cannot tie to ourselves.
   *   'unknown'    — payer is null, or no lists are configured at all.
   *
   * The three-way split exists because a boolean forces a lie on the
   * middle case: calling an unresolved wallet "external" inflates the
   * external-payer count, and calling it "internal" asserts ownership we
   * cannot evidence. Grant reviewers get to see the ambiguity instead of
   * inheriting our guess.
   */
  attribution: 'internal' | 'external' | 'unresolved' | 'unknown'
}

/**
 * The payer classification lists, resolved once per request from env. Both
 * sets hold sha256 digests of addresses (payerDigestSet), never addresses.
 */
export interface PayerLists {
  internal: Set<string>
  unresolved: Set<string>
}

/** Maps the stored entry onto the public shape, dropping the internal-only fields. */
/** A settlement reason code such as `settle_wait_exceeded`. */
const REASON_CODE = /^[a-z][a-z0-9_]{0,63}$/
/** A run long enough to be an EVM address or a transaction hash in hex. */
const HEX_RUN = /[0-9a-f]{40}/

/**
 * The settlement error reason as shown on a row. It comes from the settlement
 * component as free text. Every value seen so far is a short lowercase code,
 * but nothing enforces that, so on a row whose payer is hidden it is passed on
 * only when it is such a code: text that could carry the address or the
 * transaction this row withholds is dropped instead. Other rows are untouched.
 */
function reasonFor(reason: string | undefined, shown: boolean): string | undefined {
  if (!reason) return undefined
  if (shown) return reason
  return REASON_CODE.test(reason) && !HEX_RUN.test(reason) ? reason : undefined
}

export function toPublicRow(entry: OrderLedgerEntry, lists: PayerLists): PublicLedgerRow {
  let status: string
  if (entry.refund_status === 'pending') status = 'refund_pending'
  else if (entry.refund_status === 'refunded') status = 'refunded'
  else if (entry.refund_status === 'unknown') status = 'refund_unknown'
  else if (entry.upstream_status >= 200 && entry.upstream_status < 300) status = 'delivered'
  else status = 'failed'

  // Attribution. Note the ordering: a payer we cannot decode is 'unknown'
  // no matter what the lists say, and with no lists configured at all we
  // report 'unknown' rather than declaring every payer external.
  let attribution: PublicLedgerRow['attribution']
  if (!entry.payer || (lists.internal.size === 0 && lists.unresolved.size === 0)) {
    attribution = 'unknown'
  } else {
    const digest = payerDigest(entry.payer)
    if (lists.internal.has(digest)) attribution = 'internal'
    else if (lists.unresolved.has(digest)) attribution = 'unresolved'
    else attribution = 'external'
  }
  // Our own payers are not shown: neither the address nor the transaction
  // hash that leads to it. Everything else about the row stays.
  const shown = attribution !== 'internal'
  const reason = reasonFor(entry.settlement_error_reason, shown)
  const internal: boolean | null =
    attribution === 'internal' ? true : attribution === 'external' ? false : null

  return {
    order_id: entry.order_id,
    ts: entry.ts,
    service: entry.route_id,
    protocol: entry.protocol ?? UNKNOWN_PROTOCOL,
    payer: shown ? entry.payer : null,
    amount_usd: entry.amount_usd,
    settlement_tx: shown ? entry.settlement_ref : null,
    settlement_status: entry.settlement_status ?? (entry.settlement_ref ? 'settled' : 'not_recorded'),
    ...(reason ? { settlement_error_reason: reason } : {}),
    status,
    upstream_status: entry.upstream_status,
    internal,
    attribution,
  }
}

/** Rows per protocol, only for protocols present. */
export function countByProtocol(rows: PublicLedgerRow[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const r of rows) out[r.protocol] = (out[r.protocol] ?? 0) + 1
  return out
}

function payerLists(env: Env): PayerLists {
  return {
    internal: payerDigestSet(env.LEDGER_INTERNAL_PAYERS),
    unresolved: payerDigestSet(env.LEDGER_UNRESOLVED_PAYERS),
  }
}

async function readEntry(env: Env, orderId: string): Promise<OrderLedgerEntry | null> {
  const raw = await env.MPP_STORE.get(orderKey(orderId))
  if (!raw) return null
  try {
    return JSON.parse(raw) as OrderLedgerEntry
  } catch {
    return null
  }
}

/**
 * Single-row lookup by settlement transaction hash. Served from the
 * `mercury_order_tx:*` index written alongside each record — a KV list scan
 * would be O(whole keyspace) per request on a public endpoint.
 *
 * Rows written before that index existed are not findable this way and
 * return 404; they are still reachable by paging the list.
 */
async function handleByTx(env: Env, tx: string): Promise<Response> {
  const orderId = await env.MPP_STORE.get(txIndexKey(tx))
  if (!orderId) return json(404, { ok: false, error: 'No ledger entry for that transaction hash.' })
  const entry = await readEntry(env, orderId)
  if (!entry) return json(404, { ok: false, error: 'No ledger entry for that transaction hash.' })
  return json(200, { ok: true, entry: toPublicRow(entry, payerLists(env)) })
}

export async function handleLedger(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url)

  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown'
  const verdict = await ledgerRateLimit(env, ip)
  if (verdict === 'throttle') {
    return json(429, { ok: false, error: 'Rate limit exceeded: 1 request per second.' }, { 'Retry-After': '1' })
  }
  if (verdict === 'unavailable') {
    return json(503, { ok: false, error: 'Rate limiter unavailable; try again shortly.' }, { 'Retry-After': '1' })
  }

  const tx = url.searchParams.get('tx')
  if (tx) {
    // Stellar tx hashes are 64 hex chars. Reject anything else before it can
    // be concatenated into a KV key.
    if (!/^[0-9a-fA-F]{64}$/.test(tx)) {
      return json(400, { ok: false, error: 'tx must be a 64-character hex transaction hash.' })
    }
    return handleByTx(env, tx.toLowerCase())
  }

  const limitRaw = url.searchParams.get('limit')
  let limit = DEFAULT_LIMIT
  if (limitRaw !== null) {
    const parsed = Number(limitRaw)
    if (!Number.isInteger(parsed) || parsed < 1) {
      return json(400, { ok: false, error: `limit must be an integer between 1 and ${MAX_LIMIT}.` })
    }
    limit = Math.min(parsed, MAX_LIMIT)
  }

  const cursor = url.searchParams.get('cursor') ?? undefined

  let listed: KVNamespaceListResult<unknown, string>
  try {
    listed = await env.MPP_STORE.list({ prefix: 'mercury_order:', limit, cursor })
  } catch {
    return json(503, { ok: false, error: 'Ledger storage temporarily unavailable.' })
  }

  const lists = payerLists(env)
  const raws = await Promise.all(listed.keys.map((k) => env.MPP_STORE.get(k.name)))
  const entries: PublicLedgerRow[] = []
  for (const raw of raws) {
    if (!raw) continue
    try {
      entries.push(toPublicRow(JSON.parse(raw) as OrderLedgerEntry, lists))
    } catch {
      // A single unparseable record must not 500 the whole page.
    }
  }

  return json(200, {
    ok: true,
    count: entries.length,
    // Row counts by protocol for THIS page only; window-wide totals are on
    // /v1/stats. Legacy rows count under `unknown`.
    by_protocol: countByProtocol(entries),
    // Oldest first — see the file header. `next_cursor` is null on the last page.
    order: 'ts_asc',
    entries,
    next_cursor: listed.list_complete ? null : ((listed as { cursor?: string }).cursor ?? null),
  })
}

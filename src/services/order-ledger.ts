/**
 * Per-call order ledger (design: ainative todos/20260811-mercury-mpp-
 * router-integration-design.md §2.9). One record per call answers four
 * needs: user 30-day billing, provider analytics, session-mode dispute-
 * proofing, daily reconciliation.
 *
 * v1 scope: router-held-credential routes only (currently: mercury).
 * Storage: `MPP_STORE` KV — the repo's existing least-new-infrastructure
 * option (no new DO, no D1). Separate keyspace (`mercury_order:*` /
 * `mercury_order_index:*`) from ops-event data (rate-limit counters, W4
 * uptime probes, token rotation events) per the design doc — those don't
 * have payer/amount/settlement fields and would pollute order counts if
 * mixed into this table.
 *
 * v1 stores order METADATA only — never response bodies (size +
 * data-sovereignty, per design doc).
 *
 * Durability: written via `ctx.waitUntil` after the response is sent
 * (zero added latency). A dropped write is not silently invisible: for
 * charge-mode settlements the Stellar tx is the source of truth and a
 * nightly backfill job (not built in this MVP; tracked as a follow-up)
 * can reconcile from chain history.
 */

import type { Env } from '../index'
import { serviceIdFromRouteId } from './route-metrics'

/**
 * `none`     — nothing to refund (the call was delivered).
 * `pending`  — the merchant leg failed after the agent's payment settled and a
 *              refund is queued; the on-chain return has not confirmed yet.
 * `refunded` — the queued refund confirmed on chain.
 * `unknown`  — the agent paid, the merchant leg failed, and no refund could be
 *              queued (e.g. a channel voucher rollback that needs manual
 *              review). Deliberately distinct from `pending`: it means nobody
 *              has committed to returning the money.
 */
export type RefundStatus = 'none' | 'pending' | 'refunded' | 'unknown'

/**
 * How the buyer paid for the call. Set once, when the row is first written,
 * and carried through every later rewrite of the same row.
 *
 * `x402`        stellar.x402 (services/x402-settlement.ts).
 * `mpp_charge`  MPP charge intent: one Stellar payment per call
 *               (authKind `stellar.charge`).
 * `mpp_session` MPP session intent, paid through a Stellar payment channel
 *               voucher or channel close (authKind `stellar.channel`).
 *
 * Rows written before 2026-12-07 have no value. They are never backfilled:
 * readers report them as `unknown` rather than guessing.
 */
export type PaymentProtocol = 'x402' | 'mpp_charge' | 'mpp_session'

/** What readers show for a row with no recorded protocol. */
export const UNKNOWN_PROTOCOL = 'unknown'

/**
 * Protocol of an order written by the MPP branch of the proxy. Only
 * `stellar.channel` is the session intent; `stellar.charge` (and the
 * unauthenticated 402 leg, which never writes a row) is charge.
 */
export function mppProtocolForAuthKind(authKind: string): PaymentProtocol {
  return authKind === 'stellar.channel' ? 'mpp_session' : 'mpp_charge'
}

export interface OrderLedgerEntry {
  order_id: string
  ts: string
  route_id: string
  /** Absent on rows written before 2026-12-07; see PaymentProtocol. */
  protocol?: PaymentProtocol
  /** Stellar G... address, or null when not extractable (see settlement_ref note). */
  payer: string | null
  /** The merchant's quote in its own token, taken as USD 1:1. See upstream_currency. */
  amount_usd: string
  /**
   * Token the merchant was paid in (USDC.e or OUSD). Internal cost accounting;
   * absent on rows from before 2026-11-07.
   */
  upstream_currency?: string
  /**
   * Charge mode: Stellar tx hash. Session mode: channel id + voucher
   * sequence (not used by any Mercury route in v1 — Mercury is
   * fixed-price charge-only — but the field name stays generic).
   */
  settlement_ref: string | null
  /** Path + query actually sent upstream (post placeholder-resolution). Never the response body. */
  request_path: string
  upstream_status: number
  latency_ms: number
  refund_status: RefundStatus
  /**
   * stellar.x402 only (services/x402-settlement.ts documents the states). A row
   * without this field is from another branch, or predates 2026-11-07.
   */
  settlement_status?: SettlementStatus
  /** Every settlement envelope signed for this call. May be non-empty while settlement_ref is null. */
  settlement_attempt_txs?: string[]
  /** Library errorReason, e.g. `unexpected_verify_error`. */
  settlement_error_reason?: string
  /** Redacted underlying cause (HTTP status, RPC message). Kept out of the public ledger. */
  settlement_error?: string
  settlement_rpc_status?: string
}

export type SettlementStatus = 'pending' | 'settled' | 'failed' | 'unknown'

export function orderKey(orderId: string): string {
  return `mercury_order:${orderId}`
}

/**
 * Secondary index: settlement tx hash -> order id. Exists so the public
 * `GET /v1/ledger?tx=<hash>` lookup is one KV read instead of a scan over
 * the entire order keyspace. Lowercased so a caller's casing never decides
 * whether the row is found.
 */
export function txIndexKey(tx: string): string {
  return `mercury_order_tx:${tx.toLowerCase()}`
}

const ORDER_TTL_SECONDS = 400 * 24 * 60 * 60

/** Decimal USDC string -> integer micro-units (6 dp, extra digits truncated). */
export function usdToMicros(s: string | null | undefined): number {
  const [i, f = ''] = String(s || '0').split('.')
  return Number(BigInt(i || '0') * 1000000n + BigInt((f + '000000').slice(0, 6)))
}

async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** One `order_ledger_stats` row (migrations-metrics/0002). */
export interface OrderStatsRow {
  order_id: string
  created_at: number
  service_id: string
  amount_micros: number
  payer_digest: string | null
  refunded: number
  /**
   * 1 when the buyer's payment settled, 0 when the merchant was paid but the
   * buyer was not charged (settlement failed or still unknown). /v1/stats
   * counts volume, calls and buyers on settled rows only and publishes the
   * unsettled count beside them.
   */
  settled: number
  /**
   * 1 when the upstream answered 2xx and no refund was opened, else 0.
   * /v1/stats uses it, on internal rows only, for `last_verified_at`.
   */
  upstream_ok: number
  /** The entry's protocol, or null for a row that never recorded one. */
  protocol: PaymentProtocol | null
}

/** Null when the entry's timestamp is unusable; such rows were never countable. */
export async function orderStatsRow(entry: OrderLedgerEntry): Promise<OrderStatsRow | null> {
  // Pending rows are not yet final; they are written once settlement resolves.
  if (entry.settlement_status === 'pending') return null
  const created = Date.parse(entry.ts)
  if (Number.isNaN(created)) return null
  return {
    order_id: entry.order_id,
    created_at: created,
    service_id: serviceIdFromRouteId(entry.route_id),
    amount_micros: usdToMicros(entry.amount_usd),
    payer_digest: entry.payer ? await sha256Hex(entry.payer) : null,
    refunded: entry.refund_status === 'refunded' ? 1 : 0,
    settled: isSettledEntry(entry) ? 1 : 0,
    upstream_ok: isUpstreamOkEntry(entry) ? 1 : 0,
    protocol: entry.protocol ?? null,
  }
}

/** The upstream delivered: a 2xx status and no refund opened for the call. */
export function isUpstreamOkEntry(entry: OrderLedgerEntry): boolean {
  const status = Number(entry.upstream_status)
  return status >= 200 && status < 300 && (entry.refund_status ?? 'none') === 'none'
}

/**
 * Whether the buyer actually paid. Mirrors GET /v1/ledger's
 * `settlement_status`: an explicit status wins, and a legacy row with no
 * status counts as settled only when it carries a settlement reference.
 */
export function isSettledEntry(entry: OrderLedgerEntry): boolean {
  if (entry.settlement_status) return entry.settlement_status === 'settled'
  return Boolean(entry.settlement_ref)
}

// `settled` only ever moves 0 -> 1: unknown resolves to settled or failed,
// and a settled payment never unsettles. MAX keeps a late or replayed
// write from undoing a settlement already recorded.
//
// `upstream_ok` only ever moves 1 -> 0 (a later refund un-verifies a call),
// and a NULL from before migrations-metrics/0004 takes the new value. The
// multi-argument MIN returns NULL when either side is NULL, hence COALESCE.
export const UPSERT_ORDER_STATS_SQL =
  'INSERT INTO order_ledger_stats (order_id, created_at, service_id, amount_micros, payer_digest, refunded, settled, upstream_ok) ' +
  'VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(order_id) DO UPDATE SET ' +
  'refunded = MAX(order_ledger_stats.refunded, excluded.refunded), settled = MAX(order_ledger_stats.settled, excluded.settled), ' +
  'upstream_ok = COALESCE(MIN(order_ledger_stats.upstream_ok, excluded.upstream_ok), excluded.upstream_ok)'

// Same upsert plus `protocol` (migrations-metrics/0006). The first non-null
// protocol wins and is never overwritten, and a write that carries no
// protocol (a legacy KV row re-upserted on a refund update) leaves the
// stored value alone.
export const UPSERT_ORDER_STATS_WITH_PROTOCOL_SQL =
  'INSERT INTO order_ledger_stats (order_id, created_at, service_id, amount_micros, payer_digest, refunded, settled, upstream_ok, protocol) ' +
  'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(order_id) DO UPDATE SET ' +
  'refunded = MAX(order_ledger_stats.refunded, excluded.refunded), settled = MAX(order_ledger_stats.settled, excluded.settled), ' +
  'upstream_ok = COALESCE(MIN(order_ledger_stats.upstream_ok, excluded.upstream_ok), excluded.upstream_ok), ' +
  'protocol = COALESCE(order_ledger_stats.protocol, excluded.protocol)'

/** D1 rejects the protocol upsert this way until migrations-metrics/0006 is applied. */
function isMissingProtocolColumn(err: unknown): boolean {
  const msg = String((err as any)?.message ?? err)
  return /protocol/i.test(msg) && /(no such column|no column named|has no column)/i.test(msg)
}

/**
 * Mirror one order into the D1 stats rollup. Best-effort and logged, like the
 * KV write: stats must never fail a call the agent already paid for.
 */
export async function recordOrderStats(env: Env, entry: OrderLedgerEntry): Promise<void> {
  const db = env.ROUTE_METRICS_DB
  if (!db) return
  try {
    const r = await orderStatsRow(entry)
    if (!r) return
    try {
      await db
        .prepare(UPSERT_ORDER_STATS_WITH_PROTOCOL_SQL)
        .bind(r.order_id, r.created_at, r.service_id, r.amount_micros, r.payer_digest, r.refunded, r.settled, r.upstream_ok, r.protocol)
        .run()
    } catch (err) {
      // Worker deployed before the column exists: keep the commerce counts
      // flowing without the protocol rather than dropping the whole row.
      if (!isMissingProtocolColumn(err)) throw err
      await db
        .prepare(UPSERT_ORDER_STATS_SQL)
        .bind(r.order_id, r.created_at, r.service_id, r.amount_micros, r.payer_digest, r.refunded, r.settled, r.upstream_ok)
        .run()
    }
  } catch (err: any) {
    console.error(`[order-ledger] stats rollup write failed for ${entry.order_id}: ${err.message}`)
  }
}

/** Best-effort id — collision risk is irrelevant for an append-only audit log keyed by its own id. */
export function newOrderId(): string {
  return `ord_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

/**
 * Write one order-ledger record. Intended to be called inside
 * `ctx.waitUntil(...)` so it never adds latency to the agent-facing
 * response. Swallows its own errors (logs only) — a dropped ledger write
 * must never turn into a 500 for a call the agent already paid for and
 * received.
 */
export async function recordOrder(env: Env, entry: OrderLedgerEntry): Promise<boolean> {
  try {
    await env.MPP_STORE.put(orderKey(entry.order_id), JSON.stringify(entry), {
      // 400 days — comfortably covers the "past 30 days" user view (§2.9
      // W5) plus slack for provider weekly-report backfill runs.
      expirationTtl: 400 * 24 * 60 * 60,
    })
    // Secondary index for GET /v1/ledger?tx=<hash>. Same TTL as the record it
    // points at, so the index can never outlive its target and hand out a
    // dangling id. Written second and in the same try: if it fails the record
    // itself still exists and is reachable by paging.
    if (entry.settlement_ref) {
      await env.MPP_STORE.put(txIndexKey(entry.settlement_ref), entry.order_id, {
        expirationTtl: 400 * 24 * 60 * 60,
      })
    }
    await recordOrderStats(env, entry)
    return true
  } catch (err: any) {
    console.error(`[order-ledger] write failed for ${entry.order_id}: ${err.message}`)
    return false
  }
}

/**
 * Move an existing order row to a new refund state (pending -> refunded).
 *
 * Called when the refund queue confirms the on-chain return, so the public
 * ledger stops showing a settled-then-failed call as `refund_pending`
 * forever. Read-modify-write on KV: the only writer of `refund_status` after
 * the initial record is the refund executor, one write per refund, so there
 * is no concurrent-update hazard worth a DO for.
 *
 * Best-effort like `recordOrder`: a missing row (write dropped, or TTL
 * expired) or a KV failure logs and returns false rather than failing the
 * refund itself — the refund record in ATOMIC_STORE remains the source of
 * truth for whether the money went back.
 */
export async function updateOrderRefundStatus(
  env: Env,
  orderId: string,
  refundStatus: RefundStatus,
): Promise<boolean> {
  try {
    const raw = await env.MPP_STORE.get(orderKey(orderId))
    if (!raw) {
      console.error(`[order-ledger] refund status update: no order row ${orderId}`)
      return false
    }
    const entry = JSON.parse(raw) as OrderLedgerEntry
    if (entry.refund_status === refundStatus) return true
    const next: OrderLedgerEntry = { ...entry, refund_status: refundStatus }
    await env.MPP_STORE.put(orderKey(orderId), JSON.stringify(next), {
      expirationTtl: ORDER_TTL_SECONDS,
    })
    await recordOrderStats(env, next)
    return true
  } catch (err: any) {
    console.error(`[order-ledger] refund status update failed for ${orderId}: ${err.message}`)
    return false
  }
}

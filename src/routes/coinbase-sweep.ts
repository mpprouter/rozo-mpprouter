// Cron reconciliation for Coinbase invoice fulfillments (webhook.ts records).
//
// Side effects: rewrites KV fulfillment records, sends DingTalk alerts, and
// reports delivery to Rozo (POST /payments/<id>/delivered). It NEVER calls
// pay-invoice: a stuck or ambiguous payment is resolved by READING Coinbase,
// and anything that would need a second payment goes to a human.
//
// Per record (≤ SWEEP_MAX_RECORDS acted on per run):
//   1. capture_pending or pay_invoice_unknown (pay request sent, outcome not
//      known), or paying for > 10 min (payingAt): read Coinbase.
//      settled → paid. failed/expired, or still pending > 30 min after
//      payingAt → manual_review + one alert. Query failure → no state change;
//      one alert only if queries keep failing for > 30 min.
//   2. payin_seen / failed_insufficient_balance whose Rozo payment is
//      payment_payout_completed while the Coinbase link is unsettled and
//      unexpired for > 10 min → one "stuck" alert (the payout webhook was
//      probably never delivered). No payment.
//   Both one-shot "NOT delivered" alerts (manual_review, stuck) also open one
//   Intercom ticket under the same flag (utils/intercom-ticket.ts). Best
//   effort: no retry, never affects the alert.
//   1b. manual_review / failed_pay_invoice whose exec gate (DO, not a KV
//      event) is held by an approved re-pay holder (coinbase-approved-repay.ts):
//      read Coinbase. Settled after that holder sent → paid + delivery report.
//      Otherwise the record stays parked; one alert (DO one-shot per holder)
//      once the holder is older than 30 min, or at once when Coinbase settled
//      although that holder never sent. Never pays. Watched for 24 h.
//   3. paid and not yet reported as delivered, Coinbase settled → report to
//      Rozo. Only HTTP 200 marks it reported; one alert after 5 failures.
//      A 409 within 2h of paidAt means Rozo's payout has not completed yet:
//      treated as waiting (not counted, not alerted), retried next tick.

import type { Env } from '../index'
import { alertSinkConfigured, sendAlert } from '../utils/alert'
import { redactForAlert } from '../utils/alert-redaction'
import { openStuckOrderTicket, ticketsConfigured } from '../utils/intercom-ticket'
import { casRead, casUpdate } from './stripe-atomic'
import { readCoinbaseExecGate, type ExecGateHolder } from './coinbase-exec-gate'
import { isApprovedRepayHolder } from './coinbase-approved-repay'
import { funderTransferExists } from '../utils/funder-transfer'
import { decimalToAtomic } from './invoice-provider'
import { funderTiersEnabled } from '../funder-address'
import { formatXmrIdBlock, xmrIdsForOrder } from './xmr-beta-alerts'
import {
  type FulfillmentRecord,
  COINBASE_PAYING_STALE_MS,
  FUNDER_WALLET,
  fetchCoinbasePayment,
  fetchRozoPaymentById,
  deliveredReportEnabled,
  deliveredReportStillPending,
  isCoinbasePaymentId,
  loadRecord,
  maskAddresses,
  pickCoinbaseCallerSafe,
  reportDeliveredToRozo,
  saveRecordGuarded,
} from './webhook'

const KV_PREFIX = 'invoice-fulfillment:'
// Stripe records live under a provider-qualified namespace; never ours.
const STRIPE_PREFIX = 'invoice-fulfillment:v2:'
export const SWEEP_MAX_RECORDS = 20
// DO gate reads for parked (manual_review / failed_pay_invoice) records per
// tick. Small so approved re-pay confirmation never crowds out the other
// sweep actions within SWEEP_MAX_RECORDS.
export const SWEEP_MAX_PARKED_GATE_READS = 5
const PARKED_CURSOR_KEY = 'coinbase-sweep-parked-cursor:v1'
const MAX_LIST_PAGES = 5

const MIN = 60 * 1000
const PENDING_GIVE_UP_MS = 30 * MIN
const QUERY_FAIL_ALERT_MS = 30 * MIN
const STUCK_ALERT_MS = 10 * MIN
// Payin-side records are only watched for a day; after that they are either
// resolved, alerted, or not ours to chase.
const STUCK_WATCH_WINDOW_MS = 24 * 60 * MIN
export const DELIVERED_MAX_ATTEMPTS = 5
// After a "payout not done yet" 409, wait this long before asking Rozo again.
const DELIVERED_PENDING_RECHECK_MS = 6 * MIN

type Action = 'confirm' | 'stuck' | 'deliver' | 'repay_confirm'

function ms(iso: string | null | undefined): number | null {
  if (!iso) return null
  const t = Date.parse(iso)
  return Number.isFinite(t) ? t : null
}

function firstEventMs(rec: FulfillmentRecord): number | null {
  let min: number | null = null
  for (const e of rec.events ?? []) {
    const t = ms(e.at)
    if (t !== null && (min === null || t < min)) min = t
  }
  return min
}

function lastEventMs(rec: FulfillmentRecord): number | null {
  let max: number | null = null
  for (const e of rec.events ?? []) {
    const t = ms(e.at)
    if (t !== null && (max === null || t > max)) max = t
  }
  return max
}

// payingAt is the fixed anchor. Records written before it existed fall back
// to the last event time.
function payingSinceMs(rec: FulfillmentRecord): number | null {
  return ms(rec.payingAt ?? null) ?? lastEventMs(rec)
}

function classify(env: Env, rec: FulfillmentRecord, now: number): Action | null {
  if (rec.status === 'capture_pending' || rec.status === 'pay_invoice_unknown') return 'confirm'
  if (rec.status === 'paying') {
    const since = payingSinceMs(rec)
    return since !== null && now - since > COINBASE_PAYING_STALE_MS ? 'confirm' : null
  }
  if (rec.status === 'payin_seen' || rec.status === 'failed_insufficient_balance') {
    if (rec.alertedStuck || !rec.rozoPaymentId) return null
    const first = firstEventMs(rec)
    if (first !== null && now - first > STUCK_WATCH_WINDOW_MS) return null
    return 'stuck'
  }
  if (rec.status === 'paid') {
    if (!deliveredReportEnabled(env) || rec.deliveredReported || !rec.rozoPaymentId) return null
    if ((rec.deliveredReportAttempts ?? 0) >= DELIVERED_MAX_ATTEMPTS) return null
    const pendingAt = ms(rec.deliveredPendingAt ?? null)
    if (pendingAt !== null && now - pendingAt < DELIVERED_PENDING_RECHECK_MS) return null
    return 'deliver'
  }
  return null
}

// v1 preApprovalExpiry is unix seconds (string); v3 expiresAt is ISO.
function expiryMs(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  if (Number.isFinite(n)) return n < 1e12 ? n * 1000 : n
  const t = Date.parse(String(v))
  return Number.isFinite(t) ? t : null
}

const COINBASE_FAILED_RE = /FAILED|EXPIRED|CANCEL|VOID|REFUND/

function coinbaseFailedOrExpired(safe: any, now: number): string | null {
  const status = typeof safe?.status === 'string' ? safe.status : ''
  if (COINBASE_FAILED_RE.test(status)) return `coinbase status ${status}`
  const exp = expiryMs(safe?.preApprovalExpiry)
  if (exp !== null && exp < now) return 'coinbase link/session expired'
  return null
}

function shortId(id: string | null | undefined): string {
  return id ? id.slice(0, 8) : '?'
}

function fmtUsdc(atomic: string | null | undefined): string {
  if (!atomic) return '?'
  try {
    return (Number(BigInt(atomic)) / 1e6).toFixed(2)
  } catch {
    return '?'
  }
}

// Never throws. Masked: addresses first-6/last-4, Rozo id first 8 chars.
// An XMR Beta order also gets the XMR ID block (one bounded store read, alert
// path only; xmr-beta-alerts.ts), appended after masking.
// Resolves true only when the alert was handed to a configured channel
// without error; callers that need a retry on failure use the result.
async function sendSweepAlert(env: Env, ref: { plId: string; rec: FulfillmentRecord }, lines: string[]): Promise<boolean> {
  try {
    const masked = maskAddresses([...lines, `At: ${new Date().toISOString()}`].join('\n'))
    const xmr = alertSinkConfigured(env)
      ? await xmrIdsForOrder(env, ref.plId, ref.rec.settlingRozoPaymentId ?? ref.rec.rozoPaymentId ?? null)
      : null
    const text = xmr ? `${masked}\nXMR Beta order:\n${formatXmrIdBlock(xmr)}` : masked
    if (!alertSinkConfigured(env)) {
      console.warn(`[coinbase-sweep] alert SKIPPED (no alert channel configured): ${text}`)
      return false
    }
    return await sendAlert(env, redactForAlert(text))
  } catch (err) {
    console.warn(
      `[coinbase-sweep] alert error (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
    )
    return false
  }
}

function header(rec: FulfillmentRecord, plId: string): string {
  return `Invoice: ${plId} (${fmtUsdc(rec.invoiceAmountAtomic)} USDC), Rozo payment ${shortId(rec.rozoPaymentId)}`
}

function payinAtIso(rec: FulfillmentRecord, rozo: any | null): string | null {
  const confirmed = rozo?.source?.confirmedAt
  if (typeof confirmed === 'string' && ms(confirmed) !== null) return confirmed
  const first = firstEventMs(rec)
  return first !== null ? new Date(first).toISOString() : null
}

// The KV one-shot flag (alertedStuck / alertedManualReview) is not atomic:
// two overlapping sweeps could both pass it. The ticket is therefore claimed
// once more in the Durable Object (linearizable CAS) under a per-order key
// before the call. Any DO failure skips the ticket: a missing
// ticket is covered by the DingTalk alert, a duplicate is not undoable.
async function claimTicketOnce(env: Env, key: string, nowIso: string): Promise<boolean> {
  try {
    return await casUpdate<boolean>(env, key, (cur) =>
      cur ? { op: 'noop', result: false } : { op: 'set', value: nowIso, result: true },
    )
  } catch (err) {
    console.warn(
      `[coinbase-sweep] ticket claim failed, ticket skipped: ${err instanceof Error ? err.name : 'error'}`,
    )
    return false
  }
}

// One key per order, not per alert kind: an order that is first "stuck" and
// later lands in manual_review still gets a single ticket.
export function coinbaseTicketClaimKey(plId: string): string {
  return `stuck-ticket:coinbase:${plId}`
}

// Best effort, never throws (openStuckOrderTicket's contract). The caller has
// already persisted its one-shot flag; the DO claim makes it at most once.
async function openTicket(
  env: Env,
  plId: string,
  rec: FulfillmentRecord,
  rozo: any | null,
  status: string,
  reason: string,
): Promise<void> {
  if (!ticketsConfigured(env)) {
    console.warn(`[intercom-ticket] coinbase SKIPPED (Intercom ticket settings incomplete)`)
    return
  }
  if (!(await claimTicketOnce(env, coinbaseTicketClaimKey(plId), new Date().toISOString()))) return
  const chain = rozo?.source?.chainId
  await openStuckOrderTicket(env, {
    orderId: rec.rozoPaymentId || plId,
    providerRef: plId,
    provider: 'coinbase',
    status,
    reason,
    paymentReceivedAt: payinAtIso(rec, rozo),
    amountUsd: rec.invoiceAmountAtomic ? fmtUsdc(rec.invoiceAmountAtomic) : null,
    chain: chain !== undefined && chain !== null && chain !== '' ? String(chain) : null,
  })
}

async function confirmFromCoinbase(env: Env, plId: string, rec: FulfillmentRecord, now: number): Promise<void> {
  const nowIso = new Date(now).toISOString()
  const raw = await fetchCoinbasePayment(plId)
  if (!raw) {
    // Query failure: never change state on missing information.
    if (!rec.coinbaseQueryFailingSince) rec.coinbaseQueryFailingSince = nowIso
    const since = ms(rec.coinbaseQueryFailingSince) ?? now
    if (now - since > QUERY_FAIL_ALERT_MS && !rec.alertedQueryFailing) {
      rec.alertedQueryFailing = true
      await sendSweepAlert(env, { plId, rec }, [
        `[MPP Router] ⚠️ Coinbase status query failing for > 30 min (record ${rec.status})`,
        header(rec, plId),
        'Cannot confirm whether the invoice was captured. No action taken; check Coinbase manually.',
      ])
    }
    await saveRecordGuarded(env, plId, rec)
    return
  }
  rec.coinbaseQueryFailingSince = null
  const safe = pickCoinbaseCallerSafe(raw)
  if (safe?.settled) {
    const from = rec.status
    rec.status = 'paid'
    rec.paidAt = rec.paidAt ?? nowIso
    rec.events.push({ kind: 'sweep_coinbase_settled', at: nowIso, detail: { from, coinbase_status: safe.status } })
    const saved = await saveRecordGuarded(env, plId, rec)
    if (saved.status === 'paid') await reportDelivered(env, plId, saved, now)
    return
  }
  const failed = coinbaseFailedOrExpired(safe, now)
  const since = payingSinceMs(rec)
  const timedOut = since !== null && now - since > PENDING_GIVE_UP_MS
  if (failed || timedOut) {
    const reason = failed ?? `coinbase still ${safe?.status ?? 'unknown'} > 30 min after pay request`
    const from = rec.status
    rec.status = 'manual_review'
    rec.failureReason = reason
    rec.events.push({ kind: 'sweep_manual_review', at: nowIso, detail: { from, reason, coinbase_status: safe?.status ?? null } })
    const alert = !rec.alertedManualReview
    rec.alertedManualReview = true
    const saved = await saveRecordGuarded(env, plId, rec)
    if (alert) {
      await sendSweepAlert(env, { plId, rec }, [
        '[MPP Router] 🚨 Invoice NOT delivered: pay request sent but Coinbase did not capture',
        header(rec, plId),
        `Coinbase status: ${safe?.status ?? 'unknown'}; was ${from}`,
        `Reason: ${reason}`,
        'The pay request was already sent, so this is NEVER retried automatically. Decide re-pay or refund by hand (runbook: invoice-fulfillment techdoc §manual re-pay).',
      ])
      // A concurrent webhook may have settled it meanwhile (the guarded save
      // keeps the higher status); never ticket a paid order.
      if (saved.status !== 'manual_review') return
      await openTicket(
        env,
        plId,
        rec,
        null,
        `manual_review (was ${from}); Coinbase ${safe?.status ?? 'unknown'}`,
        'Pay request sent but Coinbase did not capture the invoice. Never retried automatically; re-pay or refund by hand.',
      )
    }
    return
  }
  // Still pending inside the 30-minute window: persist the cleared query
  // failure marker only.
  await saveRecordGuarded(env, plId, rec)
}

// ── Approved re-pay confirmation (1b) ──────────────────────────────────────
// The record cannot drop from manual_review / failed_pay_invoice to
// capture_pending (STATUS_RANK), and the confirm path above never scans those
// statuses. So a re-pay is confirmed here, identified by the gate holder in
// the Durable Object (never by the best-effort KV event), from either
// starting status.
export const APPROVED_REPAY_CONFIRM_ALERT_MS = 30 * MIN
const APPROVED_REPAY_WATCH_MS = 24 * 60 * MIN

/**
 * THE scan-membership decision for approved re-pay records (the only place).
 *
 * INVARIANT: a parked record (manual_review / failed_pay_invoice) whose DO
 * gate is held by an `approved-repay:` holder leaves the sweep's scan set only
 * after (a) it is confirmed paid (status leaves the parked set), or (b) that
 * holder's one alert has a channel-confirmed delivery marker (`state: 'sent'`,
 * written only after sendAlert returned true). Neither the 24 h observation
 * window, nor a crash, nor a channel failure can drop it before that: past
 * the window the record stays in the set until the marker reads `sent`, and
 * an unreadable marker keeps it in. A failed DO gate read skips one tick only.
 *
 * Scope: the invariant follows the holder. A human clearing the gate or a new
 * founder-approved call replacing the holder ends the watch of the old holder
 * (the new holder is watched under the same rule).
 *
 * Alerting only: this path reads Coinbase, may mark `paid` on a settled
 * Coinbase read, and sends alerts. It never calls the signer, never touches
 * the gate, and cannot make a record eligible for a re-pay.
 */
async function approvedRepayStaysInScanSet(env: Env, plId: string, gate: ExecGateHolder, now: number): Promise<boolean> {
  const since = ms(gate.repay?.sentAt ?? gate.at)
  if (since === null || now - since <= APPROVED_REPAY_WATCH_MS) return true
  try {
    const raw = (await casRead(env, approvedRepayAlertKey(plId, gate.holder))).value
    if (!raw) return true
    return JSON.parse(raw)?.state !== 'sent'
  } catch {
    return true
  }
}

export function approvedRepayAlertKey(plId: string, holder: string): string {
  return `approved-repay-alert:v1:${plId}:${holder}`
}

/** True when the approved re-pay holder may have sent its pay request. */
function approvedRepayMaySent(gate: ExecGateHolder): boolean {
  const r = gate.repay
  if (!r) return true // malformed: assume it may have sent (fail closed for "never sent" claims)
  if (r.phase === 'sent') return true
  return r.phase === 'answered' && r.outcome !== 'refused' && r.outcome !== 'not_sent'
}

async function confirmApprovedRepay(env: Env, plId: string, rec: FulfillmentRecord, gate: ExecGateHolder, now: number): Promise<void> {
  const nowIso = new Date(now).toISOString()
  const raw = await fetchCoinbasePayment(plId)
  const safe = raw ? pickCoinbaseCallerSafe(raw) : null
  const maySent = approvedRepayMaySent(gate)
  if (safe?.settled && maySent) {
    const from = rec.status
    rec.status = 'paid'
    rec.paidAt = rec.paidAt ?? nowIso
    rec.events.push({
      kind: 'approved_repay_confirmed',
      at: nowIso,
      detail: { from, coinbase_status: safe.status, gate_holder: gate.holder, gate_at: gate.at, phase: gate.repay?.phase ?? null },
    })
    const saved = await saveRecordGuarded(env, plId, rec)
    if (saved.status === 'paid') await reportDelivered(env, plId, saved, now)
    return
  }
  const since = ms(gate.repay?.sentAt ?? gate.at) ?? now
  const settledByOther = Boolean(safe?.settled) && !maySent
  if (!settledByOther && now - since <= APPROVED_REPAY_CONFIRM_ALERT_MS) return
  // One alert per holder, recoverable: the DO key goes pending → sent. A
  // pending claim older than APPROVED_REPAY_ALERT_RETRY_MS (crash between
  // claim and send) is re-claimed, so a lost alert is retried, never dropped.
  const alertKey = approvedRepayAlertKey(plId, gate.holder)
  if (!(await claimApprovedRepayAlert(env, alertKey, now))) return
  const delivered = await sendSweepAlert(env, { plId, rec }, [
    settledByOther
      ? '[MPP Router] ⚠️ Approved re-pay never sent, but Coinbase shows the invoice settled'
      : '[MPP Router] 🚨 Approved re-pay not confirmed after 30 min: invoice still NOT delivered',
    header(rec, plId),
    `Re-pay holder phase: ${gate.repay?.phase ?? 'unknown'}${gate.repay?.outcome ? ` / ${gate.repay.outcome}` : ''}; record ${rec.status}; Coinbase: ${safe?.status ?? 'unreadable'}`,
    'Never retried automatically. The gate stays with the re-pay holder; a human decides (runbook: invoice-fulfillment techdoc section 9).',
  ])
  // Not delivered (channel failed, timed out or is not configured): the claim
  // stays `pending` and is retried after APPROVED_REPAY_ALERT_RETRY_MS.
  if (!delivered) return
  await casUpdate<null>(env, alertKey, () => ({ op: 'set', value: JSON.stringify({ state: 'sent', at: new Date(now).toISOString() }), result: null })).catch(() => undefined)
  rec.events.push({
    kind: 'approved_repay_unresolved',
    at: nowIso,
    detail: { gate_holder: gate.holder, gate_at: gate.at, phase: gate.repay?.phase ?? null, outcome: gate.repay?.outcome ?? null, coinbase_status: safe?.status ?? null },
  })
  await saveRecordGuarded(env, plId, rec).catch(() => undefined)
}

export const APPROVED_REPAY_ALERT_RETRY_MS = 10 * MIN

// Claims the alert for this run: absent, or pending for longer than the retry
// window. A `sent` value (or any DO failure) → no alert this run.
async function claimApprovedRepayAlert(env: Env, key: string, now: number): Promise<boolean> {
  try {
    return await casUpdate<boolean>(env, key, (cur) => {
      if (cur) {
        let v: any = null
        try {
          v = JSON.parse(cur)
        } catch {
          v = null
        }
        const pendingAt = v && v.state === 'pending' ? ms(v.at) : null
        if (!(pendingAt !== null && now - pendingAt > APPROVED_REPAY_ALERT_RETRY_MS)) return { op: 'noop', result: false }
      }
      return { op: 'set', value: JSON.stringify({ state: 'pending', at: new Date(now).toISOString() }), result: true }
    })
  } catch {
    return false
  }
}

async function checkStuck(env: Env, plId: string, rec: FulfillmentRecord, now: number): Promise<void> {
  const rozo = await fetchRozoPaymentById(env, rec.rozoPaymentId as string)
  if (!rozo || rozo.status !== 'payment_payout_completed') return
  const raw = await fetchCoinbasePayment(plId)
  if (!raw) return
  const safe = pickCoinbaseCallerSafe(raw)
  if (safe?.settled) {
    await adoptLostSettlement(env, plId, rec, safe, now, coinbaseCaptureMs(raw))
    return
  }
  if (coinbaseFailedOrExpired(safe, now)) return
  const nowIso = new Date(now).toISOString()
  const payoutAt = ms(rozo.destination?.confirmedAt ?? null)
  if (!rec.stuckSince) rec.stuckSince = nowIso
  const since = payoutAt ?? ms(rec.stuckSince) ?? now
  if (now - since <= STUCK_ALERT_MS) {
    await saveRecordGuarded(env, plId, rec)
    return
  }
  rec.alertedStuck = true
  rec.events.push({ kind: 'sweep_stuck_alert', at: nowIso, detail: { record_status: rec.status, coinbase_status: safe?.status ?? null } })
  const saved = await saveRecordGuarded(env, plId, rec)
  await sendSweepAlert(env, { plId, rec }, [
    '[MPP Router] 🚨 Invoice NOT delivered: Rozo payout completed but the Coinbase invoice is unpaid',
    header(rec, plId),
    `Router state: ${rec.status}; Coinbase: ${safe?.status ?? 'unknown'}`,
    'The payout webhook was likely never delivered. No automatic payment is made; resend the payout webhook or pay by hand.',
  ])
  // Only the pre-pay states are "stuck"; if a concurrent webhook moved the
  // record on (paying / paid / manual_review), no ticket from this path.
  if (saved.status !== 'payin_seen' && saved.status !== 'failed_insufficient_balance') return
  await openTicket(
    env,
    plId,
    rec,
    rozo,
    `${rec.status}; Rozo ${rozo.status}; Coinbase ${safe?.status ?? 'unknown'}`,
    'Rozo payout completed but the Coinbase invoice is unpaid (payout webhook likely never delivered). Resend the payout webhook or pay by hand.',
  )
}

// A webhook took the exec gate and sent pay-invoice, Coinbase captured, but
// that handler's record writes were lost (KV is not atomic; seen 2026-10-25 on
// 0fa8021b: record stayed payin_seen, so delivery was never reported and Rozo
// escalated a false "funds uncredited" page). Adopt it as paid and report
// delivery only with proof that THIS order's pay request settled it:
//   - the gate holder recorded this record's Rozo order (gates written before
//     the order id was stored, and coupon gates, never qualify),
//   - no sibling order settled the link and no duplicates are recorded,
//   - the funder wallet sent a Base USDC transfer of exactly the Coinbase
//     charge within GATE_TRANSFER_WINDOW_MS after the gate (a held gate alone
//     is not proof: it is also held after a failed request, and the user may
//     have paid Coinbase directly). The window is short because the pay
//     request follows the gate within seconds (0fa8021b: 8 s) and same-amount
//     invoices recur (another 10.50 went out 13 minutes earlier that day).
// Never pays. Unknown on-chain answer → no change, retried next tick.
const GATE_TRANSFER_WINDOW_MS = 5 * MIN
// When Coinbase reports when it captured, the funder transfer (the capture
// itself pulls the funder's USDC) must also land no later than capture time
// plus this slack (clock skew between Coinbase and Base block time; 4de56fc1:
// transfer 12:11:00, updatedAt 12:11:04). This narrows the window so a second
// same-priced invoice paid by the shared funder minutes later (4de56fc1:
// another 10.50 at 12:13:46) no longer makes the proof ambiguous.
export const CAPTURE_SLACK_MS = 60 * 1000

// Capture time from the raw Coinbase response, for the on-chain proof only
// (never added to the caller-safe object). v3 payment sessions: `updatedAt`,
// only when the status is CAPTURE_SUCCEEDED (the last status change is then
// the capture). v1 payment links: no capture time is exposed, null.
export function coinbaseCaptureMs(raw: any): number | null {
  if (!raw || typeof raw.paymentSessionId !== 'string') return null
  if (raw.status !== 'PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED') return null
  if (typeof raw.updatedAt !== 'string') return null
  const t = Date.parse(raw.updatedAt)
  return Number.isFinite(t) ? t : null
}

async function adoptLostSettlement(
  env: Env,
  plId: string,
  rec: FulfillmentRecord,
  safe: any,
  now: number,
  captureMs: number | null = null,
): Promise<void> {
  if (!rec.rozoPaymentId) return
  const gate = await readCoinbaseExecGate(env, plId)
  if (!gate || gate.holder.startsWith('coupon:') || gate.rozoPaymentId !== rec.rozoPaymentId) return
  if (rec.settlingRozoPaymentId && rec.settlingRozoPaymentId !== rec.rozoPaymentId) return
  if ((rec.duplicateRozoPaymentIds ?? []).length > 0) return
  const gateMs = ms(gate.at)
  if (gateMs === null) return
  // The Coinbase charge (v3 `amount`, v1 `maxAmount`), not the Rozo order
  // total in invoiceAmountAtomic, which includes our fees (0fa8021b: order
  // 10.61, funder paid Coinbase 10.50).
  let amount: bigint
  try {
    amount = decimalToAtomic(String(safe.maxAmount ?? ''), 6, 'coinbase charge')
  } catch {
    return
  }
  if (amount <= 0n) return
  // The wallet that was asked to pay: the tier stored on the record at send
  // time (written only while FUNDER_TIERS_ENABLED is on), else the legacy
  // funder while the flag is off. Flag on and no stored wallet: the paying
  // wallet is unknown (the record may predate the switch, or the write that
  // stored it is exactly what was lost), so never infer it from the current
  // config: no adoption, a human resolves it.
  let payer: string = FUNDER_WALLET
  if (rec.funderAddress && /^0x[0-9a-fA-F]{40}$/.test(rec.funderAddress)) {
    payer = rec.funderAddress
  } else if (funderTiersEnabled(env)) {
    return
  }
  // Window: [gate, gate + 5 min], cut at capture + slack when Coinbase gave a
  // capture time. Capture before the gate (minus slack) means someone else
  // paid: the window is empty and nothing is adopted.
  let windowMs = GATE_TRANSFER_WINDOW_MS
  if (captureMs !== null) windowMs = Math.min(windowMs, captureMs + CAPTURE_SLACK_MS - gateMs)
  if (windowMs < 0) return
  const paid = await funderTransferExists(payer, amount, gateMs, windowMs, env.BASE_RPC_URL)
  if (paid !== true) return
  const nowIso = new Date(now).toISOString()
  const from = rec.status
  rec.status = 'paid'
  rec.paidAt = rec.paidAt ?? nowIso
  rec.events.push({
    kind: 'sweep_coinbase_settled',
    at: nowIso,
    detail: {
      from,
      coinbase_status: safe.status,
      gate_holder: gate.holder,
      funder_transfer_seen: true,
      capture_bounded: captureMs !== null,
    },
  })
  const saved = await saveRecordGuarded(env, plId, rec)
  if (saved.status === 'paid') await reportDelivered(env, plId, saved, now)
}

async function reportDelivered(env: Env, plId: string, rec: FulfillmentRecord, now: number): Promise<void> {
  if (!rec.rozoPaymentId || rec.deliveredReported || !deliveredReportEnabled(env)) return
  const nowIso = new Date(now).toISOString()
  const rep = await reportDeliveredToRozo(env, rec.rozoPaymentId, plId)
  if (rep.ok) {
    rec.deliveredReported = true
    rec.events.push({ kind: 'delivered_reported', at: nowIso, detail: { status: rep.status } })
    await saveRecordGuarded(env, plId, rec)
    return
  }
  if (deliveredReportStillPending(rep, rec, now)) {
    // Rozo's 409 = its payout to us has not completed yet. Waiting, not a
    // failure: no attempt counted, no alert, no event (the sweep runs every
    // tick and would flood the record). Retried next tick; after
    // DELIVERED_PENDING_WINDOW_MS a 409 counts as a failure again.
    // deliveredPendingAt spaces the re-asks (DELIVERED_PENDING_RECHECK_MS) and
    // orders them oldest-first so they never monopolize SWEEP_MAX_RECORDS.
    console.log(`[coinbase-sweep] delivered report pending (409, payout not done) for ${plId}`)
    rec.deliveredPendingAt = nowIso
    await saveRecordGuarded(env, plId, rec)
    return
  }
  rec.deliveredReportAttempts = (rec.deliveredReportAttempts ?? 0) + 1
  rec.events.push({ kind: 'delivered_report_failed', at: nowIso, detail: { status: rep.status } })
  const giveUp = rec.deliveredReportAttempts >= DELIVERED_MAX_ATTEMPTS && !rec.alertedDeliveredGiveUp
  if (giveUp) rec.alertedDeliveredGiveUp = true
  await saveRecordGuarded(env, plId, rec)
  if (giveUp) {
    await sendSweepAlert(env, { plId, rec }, [
      `[MPP Router] ⚠️ Delivery report to Rozo failed ${rec.deliveredReportAttempts} times (last HTTP ${rep.status})`,
      header(rec, plId),
      'The invoice IS paid on Coinbase; only the Rozo delivered marker is missing.',
    ])
  }
}

async function deliverIfSettled(env: Env, plId: string, rec: FulfillmentRecord, now: number): Promise<void> {
  if (!deliveredReportEnabled(env)) return
  const raw = await fetchCoinbasePayment(plId)
  if (!raw) return
  const safe = pickCoinbaseCallerSafe(raw)
  if (!safe?.settled) return
  await reportDelivered(env, plId, rec, now)
}

/**
 * Cron entry point. Never throws (it rides the shared scheduled() handler).
 */
export async function sweepCoinbaseFulfillments(
  env: Env,
  now: number = Date.now(),
): Promise<{ scanned: number; acted: number }> {
  let scanned = 0
  let acted = 0
  try {
    // Collect candidates first so money-state work (confirm, deliver) is never
    // starved by payin-side watch records.
    const candidates: Array<{ plId: string; rec: FulfillmentRecord; action: Action; gate?: ExecGateHolder }> = []
    // Parked records needing a DO gate read (1b). Collected without any DO
    // read; at most SWEEP_MAX_PARKED_GATE_READS are read per tick, rotating.
    const parked: Array<{ plId: string; rec: FulfillmentRecord }> = []
    let cursor: string | undefined
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const res = await env.MPP_STORE.list({ prefix: KV_PREFIX, cursor })
      for (const k of res.keys) {
        if (k.name.startsWith(STRIPE_PREFIX)) continue
        const plId = k.name.slice(KV_PREFIX.length)
        if (!isCoinbasePaymentId(plId)) continue
        scanned++
        const rec = await loadRecord(env, plId)
        if (!rec) continue
        const action = classify(env, rec, now)
        if (action) candidates.push({ plId, rec, action })
        else if (rec.status === 'manual_review' || rec.status === 'failed_pay_invoice') parked.push({ plId, rec })
      }
      if (res.list_complete) break
      cursor = (res as { cursor?: string }).cursor
      if (!cursor) break
    }
    // 1b: keyed on the DO gate holder. Bounded DO reads per tick. A persistent
    // DO cursor (last plId read) advances through the sorted parked list and
    // wraps, independent of the cron period, so every parked record is read
    // within ceil(n / cap) ticks. A failed cursor read starts at the head; a
    // failed cursor write repeats the window once. A failed or skipped read
    // only defers to a later tick (the scan-set invariant above is about
    // membership, not one tick).
    if (parked.length > 0) {
      parked.sort((x, y) => (x.plId < y.plId ? -1 : x.plId > y.plId ? 1 : 0))
      const n = parked.length
      const reads = Math.min(n, SWEEP_MAX_PARKED_GATE_READS)
      let start = 0
      if (n > reads) {
        const last = await casRead(env, PARKED_CURSOR_KEY).then((r) => r.value, () => null)
        if (last) {
          const next = parked.findIndex((p) => p.plId > last)
          start = next === -1 ? 0 : next
        }
        const end = parked[(start + reads - 1) % n].plId
        await casUpdate<null>(env, PARKED_CURSOR_KEY, () => ({ op: 'set', value: end, result: null })).catch(() => undefined)
      }
      for (let i = 0; i < reads; i++) {
        const { plId, rec } = parked[(start + i) % n]
        const gate = await readCoinbaseExecGate(env, plId).catch(() => null)
        if (gate && isApprovedRepayHolder(gate.holder) && (await approvedRepayStaysInScanSet(env, plId, gate, now))) {
          candidates.push({ plId, rec, action: 'repay_confirm', gate })
        }
      }
    }
    // Approved re-pay confirmations (at most SWEEP_MAX_PARKED_GATE_READS) get
    // reserved slots inside SWEEP_MAX_RECORDS, after the ordinary candidates,
    // so 20+ ordinary candidates can never starve them. With none, the
    // ordinary selection and order are exactly as before.
    const repayCandidates = candidates.filter((c) => c.action === 'repay_confirm')
    const ordinary = candidates.filter((c) => c.action !== 'repay_confirm')
    const rank: Record<Action, number> = { confirm: 0, repay_confirm: 0, deliver: 1, stuck: 2 }
    // Within one action, never-pending records first, then the longest-waiting
    // pending ones, so a burst of pending delivered reports rotates fairly.
    const pendingOrder = (r: FulfillmentRecord) => ms(r.deliveredPendingAt ?? null) ?? -1
    ordinary.sort(
      (x, y) => rank[x.action] - rank[y.action] || pendingOrder(x.rec) - pendingOrder(y.rec),
    )
    const reserved = repayCandidates.slice(0, SWEEP_MAX_PARKED_GATE_READS)
    const toRun = [...ordinary.slice(0, SWEEP_MAX_RECORDS - reserved.length), ...reserved]
    for (const { plId, rec, action, gate } of toRun) {
      acted++
      try {
        if (action === 'confirm') await confirmFromCoinbase(env, plId, rec, now)
        else if (action === 'repay_confirm') await confirmApprovedRepay(env, plId, rec, gate as ExecGateHolder, now)
        else if (action === 'stuck') await checkStuck(env, plId, rec, now)
        else await deliverIfSettled(env, plId, rec, now)
      } catch (err) {
        console.warn(
          `[coinbase-sweep] ${plId} ${action} error (non-fatal): ${
            err instanceof Error ? err.message : String(err)
          }`,
        )
      }
    }
  } catch (err) {
    console.warn(
      `[coinbase-sweep] sweep error (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  return { scanned, acted }
}

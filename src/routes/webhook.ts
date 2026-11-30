import type { Env } from '../index'
import {
  BASE_FUNDER_ADDRESS,
  FUNDER_TIER_RECEIVER_MISMATCH_CODE,
  FUNDER_ALPHA_KIND,
  FUNDER_TIER_REFUSED_CODE,
  coinbaseOrderKind,
  funderTiersEnabled,
  isSignerNotPaidOutYet,
  orderPaidOutForSigner,
  resolvePayingFunder,
} from '../funder-address'
import { reportFunderRangeWarning } from '../utils/funder-range-warning'
import { watchSignedCollector, type PayLine } from './coinbase-collector-watch'
import { TEST_MERCHANT_NAME, TestInvoiceFundGuardError, containsTestPaymentId, isTestPaymentId } from './native-sources'
import { isBitrefillOrderId } from './bitrefill-invoice'
import { settleBitrefillFunderEvent } from './bitrefill-settle'
import { ROZO_INTENTS_BASE, intentsReadBase } from './intents-base'
import { getBaseUsdcBalance } from '../utils/base-usdc-balance'
import { baseLinkIdOf } from '../mpp/contract-variant'
import { mergeSettlingTrack, sendDuplicatePaymentAlert, trackSettlingOrder } from './settling-order'
import { alertSinkConfigured, sendAlert } from '../utils/alert'
import {
  isStripeOrderId,
  handleStripeWebhookEvent,
  invoiceKeyFromOrderId,
  loadStripeRecordForStatus,
  pickStripeRouterStateSafe,
  reconcileStripeRecordWithProvider,
} from './stripe-fulfillment'
import { redactForAlert } from '../utils/alert-redaction'
import { claimInvoiceKey, readInvoiceClaim } from './invoice-claim'
import {
  acquireCoinbaseExecGate,
  coinbaseExplicitlyUnsettled,
  readCoinbaseExecGate,
  releaseCoinbaseExecGate,
} from './coinbase-exec-gate'
import { casRead, casUpdate } from './stripe-atomic'
import { findExistingOrder } from './existing-order'
import { lookupBudget } from './existing-order-endpoint'
import { checkoutDeliveryPaused, recordPausedDelivery } from './checkout-control'
import { OPENROUTER_APP_ID, readPaymentStatus } from './existing-order'
import {
  fetchCoinbasePayment as fetchCoinbaseInvoicePayload,
  normalizeCoinbasePayment,
} from './invoice-provider'
import { coinbaseDailyCapAtomic, releaseDailySpend, reserveDailySpend } from './stripe-fulfillment'
import { celoGateAlertText, celoSettlementGate, type CeloGateResult } from './celo-finality'
import { enqueueCeloRetry, type CeloRetryProvider } from './celo-retry'

// Funder wallet — same wallet that receives caller USDC AND pays
// Coinbase invoices via agentapi's admin-bypass. Configured in
// Rozo merchant `wallet_rozopay` and used as `destination.receiverAddress`
// in create-invoice.ts. Exported for the coupon redemption path, which
// gates on the same funder balance. Address lives in src/funder-address.ts.
export const FUNDER_WALLET = BASE_FUNDER_ADDRESS

const AGENTAPI_PAY_INVOICE_URL = 'https://agentapi.rozo.ai/pay-invoice'

// Rozo signs `${timestamp}.${rawBody}` with HMAC-SHA256(secret).
// X-Rozo-Signature is `sha256=<hex>`.
// X-Rozo-Timestamp is unix ms.
const TIMESTAMP_WINDOW_MS = 5 * 60 * 1000

function json(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function hexFromBytes(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message))
  return hexFromBytes(new Uint8Array(sig))
}

interface WebhookEvent {
  event_id?: string
  type?: 'payment_payin_completed' | 'payment_payout_completed' | string
  timestamp?: string
  data?: {
    id?: string
    appId?: string
    orderId?: string | null
    status?: string
    source?: {
      amount?: string
      tokenAddress?: string
      chainId?: string
      txHash?: string | null
    }
    destination?: {
      amount?: string
      receiverAddress?: string
      chainId?: string
      txHash?: string | null
    }
  }
}

export type FulfillmentStatus =
  | 'payin_seen'
  | 'paying'
  | 'paid'
  // pay-invoice answered 2xx but Coinbase had not captured yet. The pay
  // request WAS sent, so this is terminal for paying: no path may call
  // pay-invoice again. The cron sweep (coinbase-sweep.ts) moves it to `paid`
  // or `manual_review` by reading Coinbase only.
  | 'capture_pending'
  // Needs a human: Coinbase failed/expired or stayed pending too long after
  // the pay request. Never re-paid automatically.
  | 'manual_review'
  | 'failed_insufficient_balance'
  // pay-invoice answered a definite refusal (4xx, see
  // payInvoiceRefusedBeforeSend): agentapi rejected the request before it
  // signed anything, so nothing was paid. Terminal; needs a human.
  | 'failed_pay_invoice'
  // pay-invoice answered a definite unsigned refusal whose code can change
  // with time or a signer fix (PAY_REFUSAL_RETRYABLE_CODES). NOT terminal:
  // the cron sweep re-sends pay-invoice under the SAME exec gate holder a
  // bounded number of times (retryRefusedPayInvoice), then moves it to
  // `failed_pay_invoice`. The exec gate and the invoice claim stay held.
  | 'pay_refused_retry'
  // The pay request was sent but its outcome is unknown: transport error,
  // timeout or 5xx. The payment may have gone out, so this is terminal for
  // paying (never re-paid, the exec gate is never released). The cron sweep
  // (coinbase-sweep.ts) reads Coinbase and moves it to `paid` or
  // `manual_review`, exactly like `capture_pending`.
  | 'pay_invoice_unknown'
  // The invoice was claimed by another channel (UPI fiat) before this
  // crypto payin could settle it. Terminal: the caller's crypto needs a
  // human refund, and the invoice must NOT be paid a second time.
  | 'claimed_by_other_channel'
  // Internal rozotest_ invoice (native-sources.ts): the Rozo order completed,
  // there is no Coinbase link to pay. Terminal; never calls pay-invoice.
  | 'test_settled'
  // The Rozo order re-read before paying did not match this invoice (wrong
  // link, wrong app, not paid, or the Coinbase amount exceeds what the order
  // delivers). Terminal; pay-invoice was never called. Needs a human.
  | 'order_binding_failed'

export interface FulfillmentRecord {
  status: FulfillmentStatus
  pl_id: string | null
  rozoPaymentId: string | null
  invoiceAmountAtomic: string | null
  funderBalanceAtomic: string | null
  // Tiered funders only (FUNDER_TIERS_ENABLED="true"): the tier wallet that
  // was asked to pay. Never written while the flag is off; readers fall back
  // to FUNDER_WALLET when absent.
  funderAddress?: string | null
  paidAt: string | null
  // Set when the record enters `paying`; the sweep's 10/30-minute windows are
  // measured from here (never from the events array).
  payingAt?: string | null
  coinbaseResult: any | null
  failureReason: string | null
  webhookEventIds: string[]
  events: Array<{
    kind: string
    at: string
    event_id?: string
    detail?: unknown
  }>
  // Delivery confirmation reported to Rozo (POST /payments/<id>/delivered).
  // Only an HTTP 200 sets it; it never goes back to false.
  // Rozo order whose payin / payout drove settlement, and any OTHER Rozo
  // order for the same link that also paid (refund needed). See
  // settling-order.ts.
  settlingRozoPaymentId?: string | null
  duplicateRozoPaymentIds?: string[]
  // Source chain of the payin as last seen on a webhook / order read.
  // Informational (audit); the Celo gate (celo-finality.ts) never decides on it.
  sourceChainId?: string | null
  deliveredReported?: boolean
  deliveredReportAttempts?: number
  // Last time Rozo answered the delivered report with the "payout not done
  // yet" 409 (see deliveredReportStillPending). The sweep waits a few ticks
  // before re-asking and rotates through pending records oldest-first, so
  // pending records cannot hold the per-run budget.
  deliveredPendingAt?: string | null
  // One-shot alert / bookkeeping flags written by the cron sweep.
  alertedStuck?: boolean
  alertedManualReview?: boolean
  alertedDeliveredGiveUp?: boolean
  alertedQueryFailing?: boolean
  coinbaseQueryFailingSince?: string | null
  stuckSince?: string | null
  // Bitrefill funder model only (bitrefill-settle.ts): the frozen facts the
  // send used and the authorization identity the sweep resolves by.
  // Sweep re-drives of a Bitrefill payout whose pre-send check was deferred.
  bitrefillRedrives?: number
  // Set when a Bitrefill record moved to manual_review FROM pay_invoice_unknown
  // or paying (a signature may exist). The sweep keeps re-reading the nonce
  // for such records; if it later reads used, the record becomes paid
  // (manual_review -> paid is a rank increase, allowed by saveRecordGuarded).
  bitrefillUnknownOrigin?: boolean
  // Only while status is `pay_refused_retry` (kept afterwards for audit).
  payRefusalRetry?: PayRefusalRetryState
  // Set only when a retry ended its wait without the DO once-mark: the runner
  // whose marker survives the save sends the one alert.
  retryAlertMarker?: string
  bitrefill?: {
    invoiceId: string
    nonce: string
    address: string
    amountAtomic: string
    expiresAt: string
    validBefore?: number | null
    transaction?: string | null
    // Tier wallet that signs (FUNDER_TIERS_ENABLED only). Absent = FUNDER_WALLET.
    funder?: string
  }
}

// Statuses from which no path may call pay-invoice again. A non-terminal
// write never overwrites one of these (saveRecordGuarded).
export const TERMINAL_STATUSES: ReadonlySet<FulfillmentStatus> = new Set<FulfillmentStatus>([
  'test_settled',
  'paid',
  'capture_pending',
  'pay_invoice_unknown',
  'manual_review',
  'claimed_by_other_channel',
  'failed_pay_invoice',
  'order_binding_failed',
])

/** Automatic retry bookkeeping for a `pay_refused_retry` record. */
export interface PayRefusalRetryState {
  // Retries already sent by the sweep (0 right after the webhook's refusal).
  attempts: number
  nextAttemptAt: string
  firstRefusedAt: string
  // Exec gate holder the first attempt took. Every retry requires the gate to
  // still be held by exactly this holder and never takes or releases it.
  gateHolder: string
  lastStatus: number
  lastCode: string
  // The exact optional fields of the first pay-invoice request, replayed.
  expectedFunder?: string
  rozoPaymentId?: string
  paymentKind?: string
}

/**
 * Signer refusal codes (HTTP 4xx, body `signed: false`) that are retried
 * automatically. Only codes whose answer can change with time or with a signer
 * fix. Never: ORDER_INVOICE_MISMATCH / ORDER_MISMATCH (wrong order for this
 * invoice), ORDER_RECEIVER_BLOCKED (blocklisted receiver), ORDER_NOT_FOUND /
 * ORDER_REF_MALFORMED, funder_tier_mismatch / funder_tier_refused (tier
 * disagreement), PRE_SIGN_BINDING_MISMATCH and the test invoice guard. Signer
 * 5xx answers (ORDER_UNREADABLE, TIER_GUARD_*) are not definite refusals and
 * stay `pay_invoice_unknown`.
 */
export const PAY_REFUSAL_RETRYABLE_CODES: ReadonlySet<string> = new Set([
  // The order's delivered amount plus the signer's underpay band does not
  // cover the invoice. Fixed by a signer band / config change (order 0b70af8f,
  // 2026-11-30: refused, signer fixed the same night, record stayed terminal).
  'ORDER_UNDERPAID',
  // The signer read the order before its payout status was visible (read
  // lag). Changes with time. Tiers on, a first-attempt refusal is handled by
  // the existing awaiting-payout path; this covers a retry seeing it.
  'ORDER_NOT_PAID_OUT',
  // Same as ORDER_NOT_PAID_OUT for TRON / TON alpha orders.
  'ALPHA_ORDER_NOT_PAID_OUT',
])

// Operational numbers, agent-set (founder 2026-11-30: may be chosen by the
// agent). Retries sent after the first refusal, the wait before each one
// (index 0 = before the first retry; the cron ticks every 2 min, so each wait
// is a lower bound), and a hard give-up measured from the first refusal that
// also bounds ticks skipped while paused or while Coinbase cannot be read.
export const PAY_REFUSAL_RETRY_MAX_ATTEMPTS = 5
export const PAY_REFUSAL_RETRY_DELAYS_MS: readonly number[] = [2, 4, 6, 8, 10].map((m) => m * 60 * 1000)
export const PAY_REFUSAL_RETRY_GIVE_UP_MS = 2 * 60 * 60 * 1000
// Hard deadline from the first refusal that nothing skips (pause, DO state, DO
// errors): a `pay_refused_retry` record this old goes terminal with one alert
// and is never sent. No retry request can still be in flight at this age: a
// send starts only inside the 2 h window above, from a cron invocation, and a
// Worker invocation (fetch subrequests included) cannot outlive its 15 minute
// scheduled-handler wall clock, so any send has ended well before 3 h.
export const PAY_REFUSAL_RETRY_HARD_DEADLINE_MS = 3 * 60 * 60 * 1000

/**
 * The retryable refusal code when pay-invoice answered a definite unsigned
 * refusal (4xx per payInvoiceRefusedBeforeSend, parsed body with
 * `signed === false`) whose code is in PAY_REFUSAL_RETRYABLE_CODES; null for
 * everything else (2xx, 5xx, transport error, unparseable body, `signed`
 * missing or true, any other code).
 */
export function payRefusalRetryCode(status: number, body: any): string | null {
  if (!payInvoiceRefusedBeforeSend(status)) return null
  if (body === null || typeof body !== 'object' || body.signed !== false) return null
  const code = typeof body.code === 'string' ? body.code : null
  return code && PAY_REFUSAL_RETRYABLE_CODES.has(code) ? code : null
}

export function fulfillmentKvKey(plId: string) {
  return `invoice-fulfillment:${plId}`
}

function eventKvKey(eventId: string) {
  return `webhook-event:${eventId}`
}

/** Forget an event's dedup marker so a resend is processed again. Never throws. */
export async function forgetWebhookEvent(env: Env, eventId: string): Promise<void> {
  await env.MPP_STORE.delete(eventKvKey(eventId)).catch(() => undefined)
}

export async function loadRecord(env: Env, plId: string): Promise<FulfillmentRecord | null> {
  const raw = await env.MPP_STORE.get(fulfillmentKvKey(plId))
  if (!raw) return null
  try {
    return JSON.parse(raw) as FulfillmentRecord
  } catch {
    return null
  }
}

async function saveRecord(env: Env, plId: string, rec: FulfillmentRecord): Promise<void> {
  // 7-day TTL: Coinbase Payment Link preApprovalExpiry is ~24h so 7 days
  // is plenty of audit headroom while keeping KV bounded.
  await env.MPP_STORE.put(fulfillmentKvKey(plId), JSON.stringify(rec), {
    expirationTtl: 60 * 60 * 24 * 7,
  })
}

function mergeEvents(
  a: FulfillmentRecord['events'],
  b: FulfillmentRecord['events'],
): FulfillmentRecord['events'] {
  const seen = new Set<string>()
  const out: FulfillmentRecord['events'] = []
  for (const e of [...(a ?? []), ...(b ?? [])]) {
    const k = JSON.stringify(e)
    if (seen.has(k)) continue
    seen.add(k)
    out.push(e)
  }
  return out.sort((x, y) => (x.at < y.at ? -1 : x.at > y.at ? 1 : 0))
}

// Monotonic progress rank for guarded saves. A write never moves a record to a
// lower rank than what is stored.
const STATUS_RANK: Record<FulfillmentStatus, number> = {
  payin_seen: 0,
  failed_insufficient_balance: 0,
  paying: 1,
  // Above paying (the refusal answer lands over the attempt's `paying`) and
  // below every terminal status, so no stale pre-pay or `paying` write can
  // replace it. The sweep's retry enters `paying` with a checked direct write
  // (enterPayingForRetry), never through the guarded save.
  pay_refused_retry: 1.5,
  capture_pending: 2,
  pay_invoice_unknown: 2,
  manual_review: 3,
  failed_pay_invoice: 3,
  claimed_by_other_channel: 3,
  order_binding_failed: 3,
  paid: 4,
  test_settled: 4,
}

function keepStoredStatus(stored: FulfillmentStatus, next: FulfillmentStatus): boolean {
  const s = STATUS_RANK[stored] ?? 0
  const n = STATUS_RANK[next] ?? 0
  if (n < s) return true
  // Equal rank keeps the stored status, except in the pre-pay rank 0 where
  // payin_seen <-> failed_insufficient_balance are ordinary transitions
  // (a payout event with a short balance must be able to record the failure).
  if (n === s && s > 0) return stored !== next
  return false
}

/**
 * A `pay_refused_retry` write must not replace the `paying` of a retry that is
 * being sent (that would hide an in-flight request from the sweep's confirm
 * path). Only the retry's own outcome, which carries a higher attempt count,
 * may: a stale copy (webhook event, slow writer) carries the count from
 * before the retry entered `paying`. The webhook's first refusal is not
 * affected: its stored `paying` has no retry state yet.
 */
function staleRetryWait(stored: FulfillmentRecord, rec: FulfillmentRecord): boolean {
  if (stored.status !== 'paying' || rec.status !== 'pay_refused_retry' || !stored.payRefusalRetry) return false
  return (rec.payRefusalRetry?.attempts ?? -1) <= stored.payRefusalRetry.attempts
}

/**
 * Save with a re-read so the webhook and the cron sweep cannot roll each other
 * back: a write never lowers the stored status rank (STATUS_RANK); on a kept
 * status the events are still merged. `deliveredReported` and the one-shot
 * alert flags only go false → true.
 *
 * NOTE: the KV re-read + write is NOT atomic (KV has no conditional write), so
 * this narrows races but cannot close them. Money safety does not rely on it:
 * at most one pay-invoice request per link is guaranteed by the exec gate
 * (coinbase-exec-gate.ts, DO CAS). Returns what was written.
 */
export async function saveRecordGuarded(
  env: Env,
  plId: string,
  rec: FulfillmentRecord,
): Promise<FulfillmentRecord> {
  const stored = await loadRecord(env, plId)
  let out: FulfillmentRecord = rec
  if (stored) {
    const keepStored = keepStoredStatus(stored.status, rec.status) || staleRetryWait(stored, rec)
    const base = keepStored ? stored : rec
    out = {
      ...base,
      events: mergeEvents(stored.events, rec.events),
      webhookEventIds: Array.from(
        new Set([...(stored.webhookEventIds ?? []), ...(rec.webhookEventIds ?? [])]),
      ),
      deliveredReported: Boolean(stored.deliveredReported || rec.deliveredReported),
      deliveredReportAttempts: Math.max(
        stored.deliveredReportAttempts ?? 0,
        rec.deliveredReportAttempts ?? 0,
      ),
      alertedStuck: Boolean(stored.alertedStuck || rec.alertedStuck),
      alertedManualReview: Boolean(stored.alertedManualReview || rec.alertedManualReview),
      alertedDeliveredGiveUp: Boolean(stored.alertedDeliveredGiveUp || rec.alertedDeliveredGiveUp),
      alertedQueryFailing: Boolean(stored.alertedQueryFailing || rec.alertedQueryFailing),
      ...mergeSettlingTrack(stored, rec),
    }
    if (keepStored) {
      console.warn(
        `[webhook] saveRecordGuarded kept stored status ${stored.status} over ${rec.status} for ${plId}`,
      )
    }
  }
  await saveRecord(env, plId, out)
  // Two sibling orders adopted as the settling order concurrently (KV is not
  // atomic): the merge kept the stored one and recorded the other as a
  // duplicate. Report it the same way as a sequential double payment.
  if (
    stored?.settlingRozoPaymentId &&
    rec.settlingRozoPaymentId &&
    stored.settlingRozoPaymentId !== rec.settlingRozoPaymentId &&
    !(stored.duplicateRozoPaymentIds ?? []).includes(rec.settlingRozoPaymentId)
  ) {
    await sendDuplicatePaymentAlert(env, {
      provider: 'coinbase',
      invoiceRef: plId,
      settlingRozoPaymentId: stored.settlingRozoPaymentId,
      duplicateRozoPaymentId: rec.settlingRozoPaymentId,
      eventType: 'concurrent_settlement',
      amount: null,
    })
  }
  return out
}

export function emptyRecord(plId: string): FulfillmentRecord {
  return {
    status: 'payin_seen',
    pl_id: plId,
    rozoPaymentId: null,
    invoiceAmountAtomic: null,
    funderBalanceAtomic: null,
    paidAt: null,
    payingAt: null,
    coinbaseResult: null,
    failureReason: null,
    webhookEventIds: [],
    events: [],
  }
}

// Parses a decimal USDC string like "1.00" / "0.99" into atomic units (6 decimals).
function parseUsdcAtomic(decimal: string): bigint | null {
  const m = decimal.match(/^(\d+)(?:\.(\d+))?$/)
  if (!m) return null
  const whole = BigInt(m[1])
  const fracRaw = (m[2] ?? '').padEnd(6, '0').slice(0, 6)
  return whole * 1_000_000n + BigInt(fracRaw)
}

// ── Invoice failure ops alerts (DingTalk) ────────────────────────────────
//
// Reuses the same sendDingTalkAlert transport as the Tempo low-balance
// alert in proxy.ts. Both terminal-ish failure states of the fulfillment
// state machine (`failed_insufficient_balance`, `failed_pay_invoice`)
// fire an ops ping so a human can top up / investigate and replay the
// webhook. Alerting is strictly best-effort: it must never break the
// payment path (see sendInvoiceFailureAlert).

// Masks blockchain addresses to first-6 + last-4 so alert payloads never
// carry a full address (EVM 0x…, Stellar G/C…, Solana-style base58).
export function maskAddresses(text: string): string {
  return text
    .replace(/0x[a-fA-F0-9]{40}/g, (m) => `${m.slice(0, 6)}…${m.slice(-4)}`)
    .replace(/\b[GC][A-Z2-7]{55}\b/g, (m) => `${m.slice(0, 6)}…${m.slice(-4)}`)
    .replace(/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g, (m) => `${m.slice(0, 6)}…${m.slice(-4)}`)
}

export interface InvoiceFailureAlertParams {
  kind:
    | 'failed_insufficient_balance'
    | 'failed_pay_invoice'
    | 'pay_invoice_unknown'
    | 'order_binding_failed'
    | 'daily_cap_reached'
    | 'upi_refused_before_signing'
  plId: string
  invoiceAtomic: bigint | null
  funderBalanceAtomic: bigint | null
  availableAtomic?: bigint | null
  failureReason: string
  detail?: string
  /** Wallet the balance refers to. Default FUNDER_WALLET (legacy text). */
  funderAddress?: string
}

function fmtUsdcAtomic(atomic: bigint | null | undefined): string {
  if (atomic === null || atomic === undefined) return '?'
  return (Number(atomic) / 1e6).toFixed(2)
}

export function buildInvoiceFailureAlert(params: InvoiceFailureAlertParams): string {
  const funderMasked = maskAddresses(params.funderAddress ?? FUNDER_WALLET)
  const headline =
    params.kind === 'upi_refused_before_signing'
      ? '🚨 UPI reward order REFUSED before signing: pay-invoice binding mismatch'
      : params.kind === 'failed_insufficient_balance'
      ? '🚨 Invoice fulfillment BLOCKED: insufficient funder balance'
      : params.kind === 'order_binding_failed'
        ? '🚨 Invoice fulfillment REFUSED: Rozo order does not match the invoice'
        : params.kind === 'daily_cap_reached'
          ? '🚨 Invoice fulfillment BLOCKED: Coinbase daily settlement cap reached'
          : params.kind === 'pay_invoice_unknown'
            ? '🚨 Invoice fulfillment UNKNOWN: pay-invoice was sent, outcome not known'
            : '🚨 Invoice fulfillment FAILED: pay-invoice call did not succeed'
  const action =
    params.kind === 'upi_refused_before_signing'
      ? 'Nothing was paid (refused before any signature). The order is recorded definite_not_paid, so MuggleLink auto-refunds the customer. Do NOT pay this invoice by hand; check why the invoice no longer matches its frozen binding.'
      : params.kind === 'failed_insufficient_balance'
      ? 'Caller already paid — top up the funder wallet, then replay the webhook.'
      : params.kind === 'order_binding_failed'
        ? 'Nothing was paid. Check the Rozo order against the invoice by hand before any manual payment.'
        : params.kind === 'daily_cap_reached'
          ? 'Nothing was paid. Raise COINBASE_SETTLE_DAILY_CAP_USD or wait for 00:00 UTC, then replay the webhook.'
          : params.kind === 'pay_invoice_unknown'
            ? 'The payment MAY have gone out. Do NOT re-pay or clear the exec gate; the cron sweep reads Coinbase and moves it to paid or manual_review.'
            : 'Caller already paid — investigate, then replay the webhook.'
  const lines = [
    `[MPP Router] ${headline}`,
    `Invoice: ${params.plId} (${fmtUsdcAtomic(params.invoiceAtomic)} USDC)`,
    `Funder ${funderMasked}: balance ${fmtUsdcAtomic(params.funderBalanceAtomic)} USDC` +
      (params.availableAtomic !== undefined
        ? `, available ${fmtUsdcAtomic(params.availableAtomic)} USDC`
        : ''),
    `Reason: ${params.failureReason}`,
  ]
  if (params.detail) {
    // Mask BEFORE truncating so the slice can never cut a full address
    // in a way that leaves most of it exposed.
    lines.push(`Detail: ${maskAddresses(params.detail).slice(0, 300)}`)
  }
  lines.push(`At: ${new Date().toISOString()}`)
  lines.push(action)
  // Final defensive pass over the whole message (idempotent on already-
  // masked forms — the `…` breaks every pattern).
  return maskAddresses(lines.join('\n'))
}

// Never throws. Missing token degrades to a structured warn log so the
// gap is still observable in `wrangler tail`.
export async function sendInvoiceFailureAlert(
  env: Env,
  params: InvoiceFailureAlertParams,
): Promise<void> {
  try {
    if (!alertSinkConfigured(env)) {
      console.warn(
        `[webhook] invoice failure alert SKIPPED (no alert channel configured): ` +
          JSON.stringify({
            alert: 'invoice_failure',
            kind: params.kind,
            pl_id: params.plId,
            reason: params.failureReason,
          }),
      )
      return
    }
    await sendAlert(env, redactForAlert(buildInvoiceFailureAlert(params)))
  } catch (err) {
    console.warn(
      `[webhook] invoice failure alert error (non-fatal): ${
        err instanceof Error ? err.message : String(err)
      }`,
    )
  }
}

// Shared with the coupon redemption path (routes/coupon.ts) — both flows
// settle Coinbase links through the same agentapi pay-invoice call.
/**
 * Binding the reward (verified-funding v2) path freezes before calling the
 * signer. pay-invoice re-fetches the provider payload and refuses to sign
 * (422 PRE_SIGN_BINDING_MISMATCH, payment_attempted:false) unless it matches.
 * See utils/upi-reward-binding.ts.
 */
export interface PayInvoiceExpectedBinding {
  version: 'upi-reward-binding-v1'
  invoice_key: string
  amount_atomic: string
  fingerprint: string
}

/**
 * True only for an answer that proves pay-invoice sent nothing: agentapi
 * pay-invoice answers 4xx before it signs (bad request, link used / expired /
 * not payable, binding mismatch), and a gateway 4xx means the function never
 * ran. 408 and 499 are timeouts, not refusals. Everything else that is not
 * 2xx (status 0 = transport error or thrown fetch, 5xx, anything unexpected)
 * may have paid and must be treated as unknown.
 */
export function payInvoiceRefusedBeforeSend(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 499
}

/**
 * The signer's tier cross-check refusal: its own funder selection differs from
 * the `expected_funder` we sent (HTTP 409, signed:false). Nothing was signed;
 * a 4xx, so payInvoiceRefusedBeforeSend already treats it as a definite
 * refusal. Named so callers can label it.
 */
export function isFunderTierMismatch(status: number, body: any): boolean {
  return (
    status === 409 &&
    body !== null &&
    typeof body === 'object' &&
    body.signed === false &&
    (body.code === 'funder_tier_mismatch' || body.error === 'funder_tier_mismatch')
  )
}

/**
 * Adds `expected_funder` (and `rozo_payment_id` when given) only when a tier
 * wallet was selected (flag on). Flag off: the body is returned unchanged.
 */
export function withExpectedFunder<T extends Record<string, unknown>>(
  body: T,
  expectedFunder: string | undefined,
  rozoPaymentId?: string,
  paymentKind?: string,
): T | (T & { expected_funder: string; rozo_payment_id?: string; payment_kind?: string }) {
  if (!expectedFunder) return body
  return {
    ...body,
    expected_funder: expectedFunder,
    ...(rozoPaymentId ? { rozo_payment_id: rozoPaymentId } : {}),
    ...(paymentKind ? { payment_kind: paymentKind } : {}),
  }
}

export async function callAgentApiPayInvoice(
  env: Env,
  plId: string,
  expectedBinding?: PayInvoiceExpectedBinding,
  watch?: { line: PayLine; ref?: string; waitUntil?: (p: Promise<unknown>) => void },
  // FUNDER_TIERS_ENABLED only: the tier wallet the router selected. Sent as
  // `expected_funder`; the signer refuses (409 funder_tier_mismatch) if its
  // own selection differs. Undefined = field not sent (legacy body).
  expectedFunder?: string,
  // FUNDER_TIERS_ENABLED only (sent only together with expectedFunder): the
  // intents order whose payout went to that wallet, so a T3 signer can verify
  // it read-only. Absent for paths without an order (coupon, UPI, admin).
  rozoPaymentId?: string,
  // FUNDER_TIERS_ENABLED only, alpha business orders only: `payment_kind`
  // ("tron_ton_alpha"), sent only together with expectedFunder.
  paymentKind?: string,
): Promise<{ ok: boolean; status: number; body: any }> {
  // Hard fund-safety guard: a test order is paid by nobody. Thrown (not a
  // soft failure) so no caller can mistake it for a retryable error.
  if (containsTestPaymentId(plId)) throw new TestInvoiceFundGuardError('callAgentApiPayInvoice')
  const resp = await fetch(AGENTAPI_PAY_INVOICE_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-admin-secret': env.PAYINVOICE_ADMIN_SECRET,
    },
    // Legacy callers send exactly { payment_id } (byte-for-byte unchanged).
    body: JSON.stringify(
      withExpectedFunder(
        expectedBinding ? { payment_id: plId, expected_binding: expectedBinding } : { payment_id: plId },
        expectedFunder,
        rozoPaymentId,
        paymentKind,
      ),
    ),
  })
  const text = await resp.text()
  let parsed: any = null
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = { raw: text }
  }
  // Cash calls only: alert (never block) when the signer signed for a Coinbase
  // token collector we have not seen. Never throws; bounded wait.
  // The extra try/catch matters: a throw here would turn a real signer answer
  // into the caller's "transport error" branch.
  if (!expectedBinding && watch) {
    try {
      await watchSignedCollector(env, {
        invoiceId: plId,
        line: watch.line,
        ref: watch.ref,
        signerStatus: resp.status,
        body: parsed,
        waitUntil: watch.waitUntil,
      })
    } catch {
      // never affects the payment result
    }
  }
  return { ok: resp.ok, status: resp.status, body: parsed }
}

export async function handleRozoWebhook(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
): Promise<Response> {
  if (request.method !== 'POST') {
    return json(405, { error: 'Method not allowed' })
  }
  if (!env.ROZO_WEBHOOK_SECRET) {
    return json(500, { error: 'ROZO_WEBHOOK_SECRET not configured' })
  }
  if (!env.PAYINVOICE_ADMIN_SECRET) {
    return json(500, { error: 'PAYINVOICE_ADMIN_SECRET not configured' })
  }

  // 1. Read raw body once. Critical: sign the bytes we received, never
  // parse-and-reserialize.
  const rawBody = await request.text()

  const timestampHeader = request.headers.get('x-rozo-timestamp')
  const signatureHeader = request.headers.get('x-rozo-signature')
  if (!timestampHeader || !signatureHeader) {
    return json(401, { error: 'missing signature headers' })
  }

  // 2. Timestamp replay protection.
  const ts = Number(timestampHeader)
  if (!Number.isFinite(ts)) return json(401, { error: 'bad timestamp' })
  const now = Date.now()
  if (Math.abs(now - ts) > TIMESTAMP_WINDOW_MS) {
    return json(401, {
      error: 'timestamp outside 5-minute window',
      now,
      ts,
      drift_ms: now - ts,
    })
  }

  // 3. Verify HMAC.
  const expectedSig = await hmacSha256Hex(
    env.ROZO_WEBHOOK_SECRET,
    `${timestampHeader}.${rawBody}`,
  )
  const provided = signatureHeader.replace(/^sha256=/, '')
  if (!timingSafeEqualHex(expectedSig, provided)) {
    return json(401, { error: 'invalid signature' })
  }

  // 4. Parse body. From here on signature is trusted.
  let evt: WebhookEvent
  try {
    evt = JSON.parse(rawBody)
  } catch {
    return json(400, { error: 'invalid JSON body' })
  }

  const eventId = evt.event_id ?? null
  const eventType = evt.type ?? null
  // A contract-supersede order carries a `__contract*`-suffixed orderId; the
  // real Coinbase link id (and the KV fulfillment record both sibling orders
  // share) is the base id. Normalize BEFORE any provider or KV use.
  const rawOrderId = evt.data?.orderId ?? null
  const plId = typeof rawOrderId === 'string' ? baseLinkIdOf(rawOrderId) : null
  const rozoPaymentId = evt.data?.id ?? null

  if (!eventId || !eventType || !plId) {
    return json(200, {
      ok: true,
      ignored: 'missing event_id / type / orderId',
      eventId,
      eventType,
      plId,
    })
  }

  // 5a. Legacy Bitrefill orders (wallet_bitrefillpay, created before the
  // funder model) settle directly: Rozo pays the Bitrefill address and there
  // is nothing for the router to pay. Funder-model orders live under
  // merchant_openrouter and go through settleCoinbaseEvent, which hands them
  // to bitrefill-settle.ts (never to Coinbase settlement).
  if (isBitrefillOrderId(plId) && evt.data?.appId && evt.data.appId !== OPENROUTER_APP_ID) {
    return json(200, { ok: true, ignored: 'bitrefill order settles directly', eventId, eventType, plId })
  }

  // 5. Dedup by event_id. If we've seen this exact event before, return
  // 200 and bail. Rozo doesn't retry but our own infra (worker invocation,
  // proxies) could double-deliver.
  const seen = await env.MPP_STORE.get(eventKvKey(eventId))
  if (seen) {
    return json(200, { ok: true, dedup: true, eventId })
  }
  await env.MPP_STORE.put(eventKvKey(eventId), '1', {
    expirationTtl: 60 * 60 * 24 * 7,
  })

  // 5b. Provider routing. Stripe Crypto invoices use a provider-qualified
  // orderId (stripe_crypto_cpis_*) + a separate KV namespace + a per-invoice
  // reservation guard. Coinbase (pl_*) falls through to the unchanged logic
  // below. This keeps the two providers fully isolated (design §9 Layer 1/2).
  if (isStripeOrderId(plId)) {
    const settlement = handleStripeWebhookEvent(
      env,
      {
        eventId,
        eventType,
        orderId: plId,
        rozoPaymentId,
        invoiceAmountStr:
          evt.data?.destination?.amount ?? evt.data?.source?.amount ?? null,
        sourceChainId: evt.data?.source?.chainId,
        sourceTxHash: evt.data?.source?.txHash ?? null,
      },
      new Date(now),
    )
    // Rozo's sender aborts delivery at 10s (merchant-webhook.ts). The
    // settlement above claims the record and then calls pay-invoice inline,
    // which can take longer than that; when the client disconnects the
    // runtime may cancel this invocation, leaving the record stuck in
    // provider_paying (2026-09-17 incident). Registering the promise with
    // waitUntil keeps the settlement running to its finalize step even after
    // the sender gives up. We still await it so a fast path answers with the
    // real summary.
    ctx?.waitUntil(settlement.catch(() => undefined))
    const summary = await settlement
    return json(webhookStatusFor(summary), summary)
  }

  // 6. Coinbase settlement. Same reasoning as the Stripe branch above: Rozo's
  // sender aborts at 10s and pay-invoice can take longer, so a cancelled
  // invocation used to leave the record in `paying` forever (2026-09-25
  // incident: c48c20a2 / e3dbde9d were captured on Coinbase but never
  // finalized here). waitUntil keeps the settlement running to its finalize
  // step after the sender disconnects; we still await it for the summary.
  const settlement = settleCoinbaseEvent(env, {
    eventId,
    eventType,
    plId,
    rozoPaymentId,
    evt,
    now,
    waitUntil: ctx ? (p) => ctx.waitUntil(p) : undefined,
  })
  ctx?.waitUntil(settlement.catch(() => undefined))
  const summary = await settlement
  return json(webhookStatusFor(summary), summary)
}

// True only when the pay-invoice response proves Coinbase CAPTURED the
// payment. A 2xx alone is not enough: agentapi answers 200 with
// `{ success: false, coinbase: { captured: false, session: { status:
// 'PAYMENT_SESSION_STATUS_CAPTURE_PENDING' } } }` when the capture had not
// landed by the end of its poll window. In admin mode `success` mirrors
// `coinbase.captured`.
export function payInvoiceCaptured(body: any): boolean {
  if (!body || typeof body !== 'object') return false
  const cb = body.coinbase && typeof body.coinbase === 'object' ? body.coinbase : null
  if (body.success === true || body.captured === true || cb?.captured === true) return true
  const sessionStatus = cb?.session?.status ?? body.session?.status
  if (sessionStatus === 'PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED') return true
  // v1 payment link: settled once usageCount reaches maxUsage.
  const link = cb?.link ?? body.link
  if (link && typeof link.usageCount === 'number' && link.usageCount >= (link.maxUsage ?? 1)) {
    return true
  }
  return false
}

// Delivery reporting is off until rozo-intents-api serves /delivered.
export function deliveredReportEnabled(env: Env): boolean {
  return env.ROZO_DELIVERED_REPORT_ENABLED === 'true' && Boolean(env.ROZO_INTENTS_API_KEY)
}

// Tell Rozo the merchant side is delivered (Coinbase captured). Only HTTP 200
// counts. Never throws; returns whether the report was accepted.
//
// `pending` marks an HTTP 409: rozo-intents-api (payment-api
// merchant-delivered.ts) answers 409 invalidStatus until ITS payout to us has
// completed. The router often pays Coinbase first (from the funder float), so
// a 409 right after `paid` is ordinary timing, not a failure: callers must
// not count it toward DELIVERED_MAX_ATTEMPTS while inside the pending window.
export async function reportDeliveredToRozo(
  env: Env,
  rozoPaymentId: string,
  plId: string,
): Promise<{ ok: boolean; status: number; pending?: boolean }> {
  if (!deliveredReportEnabled(env)) return { ok: false, status: 0 }
  try {
    const r = await fetch(
      `${ROZO_INTENTS_BASE}/payments/${encodeURIComponent(rozoPaymentId)}/delivered`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': env.ROZO_INTENTS_API_KEY,
        },
        body: JSON.stringify({ reference: plId }),
      },
    )
    return { ok: r.status === 200, status: r.status, pending: r.status === 409 }
  } catch {
    return { ok: false, status: 0 }
  }
}

// How long after `paid` a 409 from Rozo counts as "payout not finished yet".
// Payouts normally complete within minutes; after this window a 409 is a real
// failure again (counted, and alerted after DELIVERED_MAX_ATTEMPTS).
export const DELIVERED_PENDING_WINDOW_MS = 2 * 60 * 60 * 1000

/** True when a failed delivered report is the benign "payout not done yet" 409. */
export function deliveredReportStillPending(
  rep: { ok: boolean; pending?: boolean },
  rec: Pick<FulfillmentRecord, 'paidAt'>,
  now: number = Date.now(),
): boolean {
  if (rep.ok || !rep.pending) return false
  const paid = rec.paidAt ? Date.parse(rec.paidAt) : NaN
  if (!Number.isFinite(paid)) return false
  return now - paid <= DELIVERED_PENDING_WINDOW_MS
}

// The checkout emergency stop refused this delivery: keep the record in its
// pre-pay status (payin_seen / failed_insufficient_balance), note why, and
// index it so `admin resume checkout` can re-drive it. Not a failure.
export async function deferForCheckoutPause(
  env: Env,
  plId: string,
  rec: FulfillmentRecord,
  eventType: string,
  eventId: string,
): Promise<Record<string, unknown>> {
  rec.events.push({ kind: 'checkout_paused', at: new Date().toISOString(), event_id: eventId })
  await saveRecordGuarded(env, plId, rec)
  await recordPausedDelivery(env, {
    provider: 'coinbase',
    ref: plId,
    rozoPaymentId: rec.settlingRozoPaymentId ?? rec.rozoPaymentId,
    eventType,
  })
  return { ok: true, deferred: 'checkout_paused', plId }
}

/**
 * Records the source chain of the order currently being settled (latest
 * event / order read wins). Informational only: no gate decision reads it
 * back; every gate re-derives the chain from the event and the Rozo order.
 */
export function noteSourceChain(rec: FulfillmentRecord, chainId: unknown): void {
  if (chainId === undefined || chainId === null || chainId === '') return
  rec.sourceChainId = String(chainId)
}

// The Celo settlement gate (celo-finality.ts) refused this payment: keep the
// record in its pre-pay status, note why, forget the event's dedup marker so
// the payout webhook / a resend / a replay is processed again, and alert on a
// block-hash or chain disagreement. Nothing was sent.
export async function deferForCeloGate(
  env: Env,
  plId: string,
  rec: FulfillmentRecord,
  eventId: string,
  gate: Extract<CeloGateResult, { ok: false }>,
  retry: { provider: CeloRetryProvider; eventType: string; rozoPaymentId: string | null },
): Promise<Record<string, unknown>> {
  rec.events.push({
    kind: 'celo_finality_deferred',
    at: new Date().toISOString(),
    event_id: eventId,
    detail: { reason: gate.reason },
  })
  await saveRecordGuarded(env, plId, rec)
  await forgetWebhookEvent(env, eventId)
  // Queue the automatic re-drive (celo-retry.ts): the cron re-runs this same
  // settle path, and so this gate, every few minutes for up to 3 hours.
  const queued = await enqueueCeloRetry(env, {
    provider: retry.provider,
    ref: plId,
    rozoPaymentId: retry.rozoPaymentId ?? rec.settlingRozoPaymentId ?? rec.rozoPaymentId ?? null,
    eventType: retry.eventType,
    reason: gate.reason,
  })
  if (gate.alert) {
    try {
      if (alertSinkConfigured(env)) await sendAlert(env, redactForAlert(celoGateAlertText(plId, gate.reason)))
      else console.warn(`[webhook] celo gate alert SKIPPED (no alert channel configured) for ${plId}: ${gate.reason}`)
    } catch (err) {
      console.warn(`[webhook] celo gate alert error (non-fatal): ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  // Queue write failed (a human was already paged by enqueueCeloRetry): the
  // webhook answers 503 (CELO_RETRY_QUEUE_FAILED_STATUS) instead of 200, so a
  // sender that retries non-2xx re-delivers the event; its dedup marker was
  // forgotten above. Nothing was paid either way.
  if (!queued) return { ok: false, deferred: 'celo_finality', reason: gate.reason, plId, retryQueueFailed: true }
  // celoQueued: this call itself wrote one retry-queue bump (celo-retry.ts
  // uses it to know which attempt count it owns at give-up time).
  return { ok: true, deferred: 'celo_finality', reason: gate.reason, plId, celoQueued: true }
}

/**
 * Tiers on, the order has not paid out yet (step 7f, or the signer said so):
 * keep the record in its pre-pay status, note why, forget the event's dedup
 * marker so a resend or replay is processed again, and queue the automatic
 * re-drive (celo-retry.ts, the same settle path with every guard) as the
 * backstop for a payout webhook that never arrives. No alert: waiting for the
 * payout is the normal flow. Nothing was sent. `rec` null = already saved.
 */
async function deferAwaitingPayout(
  env: Env,
  plId: string,
  rec: FulfillmentRecord | null,
  eventId: string,
  eventType: string,
  rozoPaymentId: string | null,
  orderStatus: string | null,
): Promise<Record<string, unknown>> {
  const reason = `awaiting payout (order status ${orderStatus || 'unknown'})`
  if (rec) {
    rec.events.push({ kind: 'awaiting_payout', at: new Date().toISOString(), event_id: eventId, detail: { reason } })
    await saveRecordGuarded(env, plId, rec)
  }
  await forgetWebhookEvent(env, eventId)
  const queued = await enqueueCeloRetry(env, {
    provider: 'coinbase',
    ref: plId,
    rozoPaymentId: rozoPaymentId ?? rec?.settlingRozoPaymentId ?? rec?.rozoPaymentId ?? null,
    eventType,
    reason,
  })
  if (!queued) return { ok: false, deferred: 'awaiting_payout', reason, plId, retryQueueFailed: true }
  return { ok: true, deferred: 'awaiting_payout', reason, plId, celoQueued: true }
}

/**
 * Moves a record this handler put in `paying` back to `payin_seen` after a
 * definite "not paid out yet" refusal (nothing signed). saveRecordGuarded never
 * lowers a status, so this writes directly, but only while the stored record
 * is still `paying` (ours: this handler holds the exec gate until just before
 * this call). Any other stored status wins through the guarded save. Money
 * safety does not rely on this write: every later attempt takes the exec gate
 * again and the signer re-checks the order.
 */
async function stepBackFromPaying(env: Env, plId: string, rec: FulfillmentRecord): Promise<FulfillmentRecord> {
  rec.status = 'payin_seen'
  rec.payingAt = null
  const stored = await loadRecord(env, plId)
  if (!stored || stored.status !== 'paying') return saveRecordGuarded(env, plId, rec)
  const out: FulfillmentRecord = {
    ...rec,
    events: mergeEvents(stored.events, rec.events),
    webhookEventIds: Array.from(new Set([...(stored.webhookEventIds ?? []), ...(rec.webhookEventIds ?? [])])),
  }
  await saveRecord(env, plId, out)
  return out
}

/** HTTP status for a webhook whose Celo deferral could not be queued. */
export const CELO_RETRY_QUEUE_FAILED_STATUS = 503

/** 200 normally; 503 when a Celo deferral was not persisted to the retry queue. */
export function webhookStatusFor(summary: Record<string, unknown> | null | undefined): number {
  return summary && summary.retryQueueFailed === true ? CELO_RETRY_QUEUE_FAILED_STATUS : 200
}

export interface CoinbaseEventInput {
  eventId: string
  eventType: string
  plId: string
  rozoPaymentId: string | null
  evt: WebhookEvent
  now: number
  // When given (the webhook passes ctx.waitUntil), a capture_pending or
  // not-yet-acknowledged paid record is followed up a few seconds after
  // pay-invoice without delaying the response (fastConfirmAfterPay). Callers
  // without an execution context leave it to the cron sweep.
  waitUntil?: (p: Promise<unknown>) => void
}

export async function settleCoinbaseEvent(
  env: Env,
  input: CoinbaseEventInput,
): Promise<Record<string, unknown>> {
  const { eventId, eventType, plId, rozoPaymentId, evt, now, waitUntil } = input

  // Bitrefill funder-model orders share the merchant_openrouter appId and this
  // entry point (webhook, checkout resume) but never Coinbase settlement.
  if (isBitrefillOrderId(plId)) return settleBitrefillFunderEvent(env, input)

  // Load or create fulfillment record.
  let rec = await loadRecord(env, plId)
  if (!rec) rec = emptyRecord(plId)
  // Follow the Rozo order that actually pays (siblings share this record).
  const settlesEvent =
    eventType === 'payment_payin_completed' || eventType === 'payment_payout_completed'
  const settling = trackSettlingOrder(
    rec,
    rozoPaymentId,
    settlesEvent,
    TERMINAL_STATUSES.has(rec.status) || rec.status === 'paying' || rec.status === 'pay_refused_retry',
  )
  if (settling === 'duplicate') {
    rec.events.push({
      kind: 'duplicate_payment',
      at: new Date(now).toISOString(),
      event_id: eventId,
      detail: { settling: rec.settlingRozoPaymentId ?? null, extra: rozoPaymentId, eventType },
    })
    await sendDuplicatePaymentAlert(env, {
      provider: 'coinbase',
      invoiceRef: plId,
      settlingRozoPaymentId: rec.settlingRozoPaymentId ?? null,
      duplicateRozoPaymentId: rozoPaymentId as string,
      eventType,
      amount: evt.data?.destination?.amount ?? evt.data?.source?.amount ?? null,
    })
  }
  // Only the settling order may drive settlement: a second paying order is
  // recorded (and alerted once) but never pays the invoice or changes which
  // order the record reports as delivered.
  if (settling === 'duplicate' || settling === 'duplicate_seen') {
    await saveRecordGuarded(env, plId, rec)
    return { ok: true, duplicate_payment: true, plId }
  }
  if (!rec.webhookEventIds.includes(eventId)) rec.webhookEventIds.push(eventId)
  rec.events.push({
    kind: eventType,
    at: new Date(now).toISOString(),
    event_id: eventId,
    detail: {
      source_amount: evt.data?.source?.amount,
      source_tx: evt.data?.source?.txHash,
      dest_tx: evt.data?.destination?.txHash,
    },
  })
  noteSourceChain(rec, evt.data?.source?.chainId)

  // If already paid, submitted (capture_pending), parked or terminally
  // failed, just persist the event and 200. None of these may pay again.
  if (TERMINAL_STATUSES.has(rec.status)) {
    await saveRecordGuarded(env, plId, rec)
    return { ok: true, alreadyTerminal: rec.status, plId }
  }

  // A refused attempt is waiting for its automatic retry (cron sweep,
  // retryRefusedPayInvoice), which holds the exec gate. No event pays it.
  if (rec.status === 'pay_refused_retry') {
    await saveRecordGuarded(env, plId, rec)
    return { ok: true, pay_refusal_retry_pending: true, plId }
  }

  // 7. Decide whether to attempt pay-invoice for this event.
  // - payin_completed: optimistic. Check balance and fire only if the
  //   funder already has enough. Tiers on: never fired before the order paid
  //   out (step 7f), because the signer refuses until then.
  // - payout_completed: confirmed. The destination tx landed, the wallet
  //   definitely has the funds (or had them just now). Fire.
  const shouldAttempt =
    eventType === 'payment_payin_completed' ||
    eventType === 'payment_payout_completed'
  if (!shouldAttempt) {
    await saveRecordGuarded(env, plId, rec)
    return { ok: true, ignored_type: eventType, plId }
  }

  // Internal test invoice: nothing to pay on Coinbase. Close it once the
  // payout landed (the same point a real invoice is paid for certain).
  // Test orders never alert: they print one order id + status line instead.
  if (containsTestPaymentId(plId)) {
    let closesTest = eventType === 'payment_payout_completed'
    // A TRON / TON alpha order never reaches a payout (no hub payout by
    // design): its payment_payin_completed is the settlement point, the same
    // event a real alpha invoice is paid on. Rozo is the authority on which
    // rail paid: its /delivered accepts a payin_completed order ONLY when the
    // alpha settle stamped it (rozo-intents-api merchant-delivered.ts) and
    // answers 409 for every other rail, which keeps waiting for its payout.
    if (!closesTest && eventType === 'payment_payin_completed' && rozoPaymentId && deliveredReportEnabled(env)) {
      const rep = await reportDeliveredToRozo(env, rozoPaymentId, plId)
      if (rep.ok) {
        closesTest = true
        rec.deliveredReported = true
        rec.events.push({ kind: 'delivered_reported', at: new Date().toISOString(), detail: { status: rep.status, test: true, alpha: true } })
      }
    }
    // Celo settlement gate (celo-finality.ts) on test orders too, so a small
    // internal test proves the live behaviour: a Celo-sourced test order is
    // only closed once the pause switch is "off" and its payin block is
    // finalized with the same hash on two RPCs. Nothing is ever paid for a
    // test order; a refusal keeps the record open and queues the same
    // automatic re-drive as a real invoice. Other source chains: no change.
    if (closesTest) {
      const celo = await celoSettlementGate(env, {
        chainHints: [evt.data?.source?.chainId],
        loadOrder: rozoPaymentId ? () => fetchRozoPaymentById(env, rozoPaymentId) : undefined,
        eventTxHash: evt.data?.source?.txHash ?? null,
      })
      if (celo.applies && !celo.ok) {
        return deferForCeloGate(env, plId, rec, eventId, celo, { provider: 'coinbase', eventType, rozoPaymentId })
      }
      if (celo.applies && celo.ok) {
        rec.events.push({
          kind: 'celo_finality_verified',
          at: new Date().toISOString(),
          event_id: eventId,
          detail: { tx: celo.txHash, block: celo.blockNumber, hash: celo.blockHash, test: true },
        })
      }
    }
    if (closesTest) {
      rec.status = 'test_settled'
      rec.events.push({ kind: 'test_settled', at: new Date().toISOString() })
    }
    let saved = await saveRecordGuarded(env, plId, rec)
    // Acknowledge the test order to Rozo exactly like a real paid invoice, so
    // rozo-intents-api's "Merchant has not confirmed delivery" reconciliation
    // alert does not fire for it. Single best-effort attempt: the Coinbase
    // sweep never scans test ids, and a miss only costs one labelled alert.
    if (
      saved.status === 'test_settled' &&
      !saved.deliveredReported &&
      saved.rozoPaymentId &&
      deliveredReportEnabled(env)
    ) {
      const rep = await reportDeliveredToRozo(env, saved.rozoPaymentId, plId)
      const pending = deliveredReportStillPending(rep, saved)
      if (rep.ok) saved.deliveredReported = true
      else if (!pending) saved.deliveredReportAttempts = (saved.deliveredReportAttempts ?? 0) + 1
      saved.events.push({
        kind: rep.ok ? 'delivered_reported' : pending ? 'delivered_report_pending' : 'delivered_report_failed',
        at: new Date().toISOString(),
        detail: { status: rep.status, test: true },
      })
      saved = await saveRecordGuarded(env, plId, saved)
    }
    console.log(
      `[test-order] order_id=${plId} rozo_payment_id=${rozoPaymentId ?? 'unknown'} event=${eventType} status=${saved.status}`,
    )
    return { ok: true, test_invoice: true, status: saved.status, plId }
  }

  // Already in-flight? Don't double-fire. (Advisory only: KV is not atomic.
  // The exec gate below is the real at-most-once guard.)
  if (rec.status === 'paying') {
    // Tiers on: the attempt this event raced may meanwhile have stepped the
    // record back to pre-pay after a "not paid out yet" refusal (nothing
    // signed). Never write its stale `paying` back over that, or every later
    // event and re-drive would stop here. Flag off: unchanged.
    if (funderTiersEnabled(env)) {
      const stored = await loadRecord(env, plId)
      if (stored && stored.status !== 'paying' && !TERMINAL_STATUSES.has(stored.status)) {
        rec.status = stored.status
        rec.payingAt = stored.payingAt ?? null
      }
    }
    await saveRecordGuarded(env, plId, rec)
    return { ok: true, already_paying: true, plId }
  }

  // 7b. Checkout emergency stop (checkout-control.ts). Checked before the
  // balance check so a pause does not page "insufficient balance". The record
  // keeps its pre-pay status and is indexed for `resume` to re-drive.
  if (await checkoutDeliveryPaused(env)) {
    return deferForCheckoutPause(env, plId, rec, eventType, eventId)
  }

  // 8. Balance check against the funder's real on-chain USDC balance.
  // There is no shared reservation counter any more (removed 2026-09-26: it
  // was a non-atomic KV read-modify-write that leaked whenever a record got
  // stuck in `paying`, and blocked payable invoices). Two concurrent invoices
  // can both pass this check; agentapi pay-invoice re-checks the funder
  // balance itself and the loser fails (its 5xx lands in pay_invoice_unknown,
  // resolved by the sweep from Coinbase) + alert.
  //
  // 7c. Order binding (verifyCoinbaseOrderBinding). The webhook payload is
  // not trusted for what gets paid: re-read the Rozo order and the Coinbase
  // invoice, and pay only when the order is paid, belongs to this link and to
  // the Coinbase app, and delivers at least the amount pay-invoice will pay.
  // The amount used from here on is the Coinbase invoice amount (what
  // pay-invoice actually pays), not the webhook's.
  const binding = await verifyCoinbaseOrderBinding(env, {
    plId,
    rozoPaymentId,
    eventType,
    eventAppId: evt.data?.appId ?? null,
  })
  if (!binding.ok) {
    if (binding.terminal) {
      rec.status = 'order_binding_failed'
      rec.failureReason = `order binding: ${binding.reason}`
      rec.events.push({
        kind: 'order_binding_failed',
        at: new Date().toISOString(),
        event_id: eventId,
        detail: { reason: binding.reason },
      })
      await sendInvoiceFailureAlert(env, {
        kind: 'order_binding_failed',
        plId,
        invoiceAtomic: binding.invoiceAtomic ?? null,
        funderBalanceAtomic: null,
        failureReason: rec.failureReason,
      })
      const saved = await saveRecordGuarded(env, plId, rec)
      return { ok: true, status: saved.status, plId, reason: binding.reason }
    }
    rec.events.push({
      kind: 'order_binding_deferred',
      at: new Date().toISOString(),
      event_id: eventId,
      detail: { reason: binding.reason },
    })
    await saveRecordGuarded(env, plId, rec)
    // Nothing was decided for this event: forget its dedup marker so a resent
    // webhook (the sweep's stuck alert asks for exactly that) or a replay is
    // processed again instead of being dropped as already seen.
    await env.MPP_STORE.delete(eventKvKey(eventId)).catch(() => undefined)
    // An event whose order could not be read yet has no other automatic
    // trigger once both webhooks are consumed, and its source chain is not
    // confirmed by the order (the event's own hint does not count): queue the
    // same re-drive the Celo gate uses (it re-runs this path, binding and
    // gate included; bounded at 3 h, then a human alert).
    {
      const queued = await enqueueCeloRetry(env, {
        provider: 'coinbase',
        ref: plId,
        rozoPaymentId: rozoPaymentId ?? rec.settlingRozoPaymentId ?? rec.rozoPaymentId ?? null,
        eventType,
        reason: `order binding unverified: ${binding.reason}`,
      })
      if (!queued) return { ok: false, deferred: 'order_binding_unverified', reason: binding.reason, plId, retryQueueFailed: true }
      return { ok: true, deferred: 'order_binding_unverified', reason: binding.reason, plId, celoQueued: true }
    }
  }

  // 7d. Celo settlement gate (celo-finality.ts). For an order whose source
  // chain is Celo (42220), on payin AND payout events alike: the Celo pause
  // switch must be "off" and the payin block must be finalized with the same
  // hash on two RPCs, with a Transfer matching the order. Otherwise nothing is
  // paid and the event is kept (the payout webhook, a resend or a replay
  // re-runs this). Any other source chain: no read, no change.
  noteSourceChain(rec, binding.order?.source?.chainId)
  const celo = await celoSettlementGate(env, {
    chainHints: [evt.data?.source?.chainId],
    order: binding.order,
    eventTxHash: evt.data?.source?.txHash ?? null,
  })
  if (celo.applies && !celo.ok) {
    return deferForCeloGate(env, plId, rec, eventId, celo, { provider: 'coinbase', eventType, rozoPaymentId })
  }
  if (celo.applies && celo.ok) {
    rec.events.push({
      kind: 'celo_finality_verified',
      at: new Date().toISOString(),
      event_id: eventId,
      detail: { tx: celo.txHash, block: celo.blockNumber, hash: celo.blockHash },
    })
  }

  const invoiceAtomic: bigint = binding.invoiceAtomic
  rec.invoiceAmountAtomic = invoiceAtomic.toString()

  // 7e. Funder tier (FUNDER_TIERS_ENABLED only; off = the legacy funder, no
  // extra check). The wallet the order actually paid out to pays this
  // invoice (resolvePayingFunder): an amount outside that wallet's nominal
  // range only warns. Refused (nothing paid, terminal, a human checks): the
  // destination is not a configured paying wallet, or a hard rule (order cap,
  // kind) fails. An order the TRON / TON alpha route created is kind
  // tron_ton_alpha; every other order on this line is a plain Coinbase invoice.
  const payKind = coinbaseOrderKind(binding.order)
  const funder = resolvePayingFunder(
    env,
    payKind,
    invoiceAtomic,
    binding.order?.destination?.receiverAddress ?? binding.order?.destination_receiver_address,
  )
  const tierRefusal = !funder.ok
    ? funder.reason === 'receiver_not_tier_wallet'
      ? `${FUNDER_TIER_RECEIVER_MISMATCH_CODE}: order destination is not a configured funder wallet`
      : `${FUNDER_TIER_REFUSED_CODE}: ${funder.reason}`
    : null
  if (funder.ok && funder.warning) {
    // Not awaited: the alert runs in the background and never blocks the pay.
    reportFunderRangeWarning(env, {
      site: 'coinbase_settle',
      orderId: rozoPaymentId ?? null,
      invoiceId: plId,
      wallet: funder.tier,
      address: funder.address,
      amountAtomic: invoiceAtomic,
      nominal: funder.nominal,
      warning: funder.warning,
    }, waitUntil)
  }
  if (tierRefusal || !funder.ok) {
    rec.status = 'order_binding_failed'
    rec.failureReason = `funder tier: ${tierRefusal}`
    rec.events.push({
      kind: 'funder_tier_refused',
      at: new Date().toISOString(),
      event_id: eventId,
      detail: { reason: tierRefusal },
    })
    console.error(`[webhook] funder tier refused for ${plId}: ${tierRefusal}`)
    await sendInvoiceFailureAlert(env, {
      kind: 'order_binding_failed',
      plId,
      invoiceAtomic,
      funderBalanceAtomic: null,
      failureReason: rec.failureReason,
    })
    const saved = await saveRecordGuarded(env, plId, rec)
    return { ok: true, status: saved.status, plId, reason: tierRefusal }
  }
  const funderAddress = funder.address
  if (funder.expectedFunder) rec.funderAddress = funder.expectedFunder

  // 7f. Tiers on: pay only once the order paid out (the signer refuses before
  // that, see orderPaidOutForSigner). Decided from the order re-read above,
  // not from the event type, so a late payin event for an order that already
  // paid out still pays. Nothing is reserved, claimed, gated or sent; the
  // record keeps its pre-pay status and no human is paged. The payout webhook
  // pays it; the re-drive queue (celo-retry.ts, same settle path) is the
  // backstop if that webhook never arrives. Flag off: never reached.
  if (funder.expectedFunder && !orderPaidOutForSigner(binding.order)) {
    return deferAwaitingPayout(env, plId, rec, eventId, eventType, rozoPaymentId, readPaymentStatus(binding.order))
  }

  const balanceResult = await getBaseUsdcBalance(funderAddress, env.BASE_RPC_URL)
  const balance = balanceResult.balance
  rec.funderBalanceAtomic = balance?.toString() ?? null
  console.log(
    `[webhook] balance for ${funderAddress}: ${balance?.toString() ?? 'null'} (rpcs: ${JSON.stringify(balanceResult.rpcsTried)})`,
  )

  // If balance read failed (all RPCs down), don't sit forever — agentapi
  // pay-invoice will check funder balance itself and reject if low, so
  // we can safely attempt and let it be the gate.
  if (balance === null) {
    rec.events.push({
      kind: 'balance_check_skipped_attempt_anyway',
      at: new Date().toISOString(),
      detail: { rpcsTried: balanceResult.rpcsTried },
    })
    console.log(
      `[webhook] balance unmeasurable but attempting pay-invoice anyway for ${plId} (eventType=${eventType})`,
    )
  }

  rec.events.push({
    kind: 'balance_check',
    at: new Date().toISOString(),
    detail: {
      balance: balance?.toString() ?? null,
      invoice: invoiceAtomic.toString(),
      sufficient: balance === null ? 'unknown_attempt_anyway' : balance >= invoiceAtomic,
    },
  })

  if (balance !== null && balance < invoiceAtomic) {
    // Insufficient. For payin_completed this is normal — wait for the
    // destination tx (payout_completed) to credit the funder.
    // For payout_completed this is a real funding problem — flag it.
    if (eventType === 'payment_payout_completed') {
      rec.status = 'failed_insufficient_balance'
      rec.failureReason = `funder balance ${balance} < invoice ${invoiceAtomic}`
      // Ops alert: the caller HAS paid (payout landed) but we can't settle
      // the Coinbase link. sendInvoiceFailureAlert never throws.
      await sendInvoiceFailureAlert(env, {
        kind: 'failed_insufficient_balance',
        plId,
        invoiceAtomic,
        funderBalanceAtomic: balance, funderAddress,
        failureReason: rec.failureReason,
      })
    }
    await saveRecordGuarded(env, plId, rec)
    return {
      ok: true,
      deferred: 'insufficient_balance',
      eventType,
      plId,
      balance: balance?.toString() ?? null,
      invoice: invoiceAtomic.toString(),
    }
  }

  // 8a. Daily spend ledger (stripe-fulfillment.ts reserveDailySpend, own
  // 'coinbase' ledger). Reserved BEFORE the cross-channel claim, the same
  // order the Stripe coupon path uses, so hitting the cap never has to undo a
  // claim. Over the cap: nothing claimed, nothing sent, record keeps its
  // pre-pay status (the sweep's stuck alert and a replay pick it up later).
  // Record-only while COINBASE_SETTLE_DAILY_CAP_USD is unset.
  const spendDay = new Date()
  const capEnforced = coinbaseDailyCapAtomic(env) !== null
  let dailyReserved = false
  try {
    const spentBefore = await reserveDailySpend(env, spendDay, invoiceAtomic, 'coinbase')
    if (spentBefore === null) {
      rec.events.push({
        kind: 'daily_cap_reached',
        at: new Date().toISOString(),
        event_id: eventId,
        detail: { invoice: invoiceAtomic.toString() },
      })
      if (eventType === 'payment_payout_completed') {
        rec.status = 'failed_insufficient_balance'
        rec.failureReason = 'coinbase daily settlement cap reached'
        await sendInvoiceFailureAlert(env, {
          kind: 'daily_cap_reached',
          plId,
          invoiceAtomic,
          funderBalanceAtomic: balance, funderAddress,
          failureReason: rec.failureReason,
        })
      }
      await saveRecordGuarded(env, plId, rec)
      return { ok: true, deferred: 'daily_cap_reached', eventType, plId }
    }
    dailyReserved = true
  } catch (err) {
    // Ledger unavailable. Enforced cap: fail closed (defer, nothing sent).
    // Record-only mode: the ledger is bookkeeping, keep settling.
    if (capEnforced) {
      rec.events.push({ kind: 'daily_cap_unavailable', at: new Date().toISOString(), event_id: eventId })
      await saveRecordGuarded(env, plId, rec)
      return { ok: true, deferred: 'daily_cap_unavailable', plId }
    }
    console.warn(
      `[webhook] coinbase daily ledger unavailable (record-only, continuing) for ${plId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    )
  }
  // Give the reservation back on every path that ends without sending
  // pay-invoice. Never throws.
  const releaseReservation = async () => {
    if (!dailyReserved) return
    dailyReserved = false
    await releaseDailySpend(env, spendDay, invoiceAtomic, 'coinbase').catch(() => undefined)
  }

  // 8b. Cross-channel claim (linearizable DO CAS, see invoice-claim.ts). If
  // the UPI channel already holds this invoice, never pay it again from here:
  // the caller's crypto is refunded by a human, the invoice is settled once.
  const claim = await claimInvoiceKey(env, plId, 'crypto', plId)
  if (!claim.ok) {
    await releaseReservation()
    rec.status = 'claimed_by_other_channel'
    rec.failureReason = `invoice already claimed by ${claim.holder.channel} channel`
    rec.events.push({ kind: 'claimed_by_other_channel', at: new Date().toISOString() })
    await sendInvoiceFailureAlert(env, {
      kind: 'failed_pay_invoice',
      plId,
      invoiceAtomic,
      funderBalanceAtomic: balance, funderAddress,
      failureReason: rec.failureReason,
    })
    await saveRecordGuarded(env, plId, rec)
    return { ok: true, status: rec.status, plId }
  }

  // 8c. Execution gate (coinbase-exec-gate.ts): the non-re-entrant "at most
  // one pay-invoice request per link" lock. The claim above is re-entrant for
  // the same channel/ref, so a resent or racing payout event would pass it.
  // Held → someone already sent (or is sending) pay-invoice for this link:
  // record it and do NOT pay.
  const gate = await acquireCoinbaseExecGate(env, plId, eventId, new Date(), rozoPaymentId ?? undefined)
  if (!gate.ok) {
    // The holder reserved its own headroom; ours was never spent.
    await releaseReservation()
    rec.events.push({
      kind: 'exec_gate_held',
      at: new Date().toISOString(),
      event_id: eventId,
      detail: { holder: gate.holder.holder, since: gate.holder.at },
    })
    await saveRecordGuarded(env, plId, rec)
    return { ok: true, exec_gate_held: true, plId }
  }

  // 8d. Re-check the emergency stop now that we hold the gate, to narrow the
  // window between a stop and the send. Nothing was sent: give the gate back.
  if (await checkoutDeliveryPaused(env)) {
    await releaseCoinbaseExecGate(env, plId, eventId).catch(() => false)
    await releaseReservation()
    return deferForCheckoutPause(env, plId, rec, eventType, eventId)
  }

  // 9. Transition to paying, persist BEFORE calling pay-invoice. If the
  // worker dies after the call, the cron sweep sees `paying` + payingAt and
  // resolves it from Coinbase (never by paying again).
  rec.status = 'paying'
  rec.payingAt = new Date().toISOString()
  try {
    rec = await saveRecordGuarded(env, plId, rec)
  } catch (err) {
    // Definite failure BEFORE the pay request was sent: give the gate back so
    // a later event can retry. This is the only release path.
    await releaseCoinbaseExecGate(env, plId, eventId).catch(() => false)
    await releaseReservation()
    throw err
  }
  if (rec.status !== 'paying') {
    // A concurrent writer (sweep / another event) holds a terminal state.
    // Nothing was sent yet, so release the gate and stop.
    await releaseCoinbaseExecGate(env, plId, eventId).catch(() => false)
    await releaseReservation()
    return { ok: true, alreadyTerminal: rec.status, plId }
  }

  // 10. Trigger pay-invoice. From here the gate is never released.
  let payResult: { ok: boolean; status: number; body: any }
  // The order the binding re-read (its destination is the tier wallet).
  const payOrderId = typeof binding.order?.id === 'string' ? binding.order.id : rozoPaymentId ?? undefined
  // Alpha orders only (flag on): the signer routes by this field.
  const payKindField = payKind === FUNDER_ALPHA_KIND ? payKind : undefined
  try {
    payResult = await callAgentApiPayInvoice(
      env,
      plId,
      undefined,
      { line: 'checkout', waitUntil },
      funder.expectedFunder,
      payOrderId,
      payKindField,
    )
  } catch (err: any) {
    payResult = { ok: false, status: 0, body: { error: err?.message ?? 'fetch threw' } }
  }

  // 11. Finalize from Coinbase's real outcome, not just the HTTP status.
  const captured = payResult.ok && payInvoiceCaptured(payResult.body)
  if (captured) {
    rec.status = 'paid'
    rec.paidAt = new Date().toISOString()
    rec.coinbaseResult = payResult.body
    rec.events.push({
      kind: 'pay_invoice_succeeded',
      at: rec.paidAt,
      detail: { status: payResult.status },
    })
  } else if (payResult.ok) {
    // Submitted but not captured yet. Terminal for paying; the sweep
    // confirms against Coinbase and moves it to paid / manual_review.
    rec.status = 'capture_pending'
    rec.coinbaseResult = payResult.body
    rec.events.push({
      kind: 'pay_invoice_capture_pending',
      at: new Date().toISOString(),
      detail: {
        status: payResult.status,
        session_status: payResult.body?.coinbase?.session?.status ?? null,
      },
    })
  } else if (funder.expectedFunder && isSignerNotPaidOutYet(payResult.status, payResult.body)) {
    // Tiers on: the signer read the order before signing anything and found
    // it not paid out yet (409, signed:false). Not a decision: give back the
    // reservation and the exec gate (nothing was signed, so this is the
    // definite pre-send case where release is allowed), step the record back
    // to its pre-pay status and wait for the payout, exactly like 7f. The next
    // attempt goes through the claim, the exec gate and the signer again.
    // A concurrent event that raced this attempt saw `paying` / the held gate
    // and stopped; the re-drive queued below picks the order up.
    await releaseReservation()
    rec.events.push({
      kind: 'pay_invoice_not_paid_out_yet',
      at: new Date().toISOString(),
      event_id: eventId,
      detail: { status: payResult.status, code: payResult.body?.code ?? null },
    })
    await stepBackFromPaying(env, plId, rec)
    await releaseCoinbaseExecGate(env, plId, eventId).catch(() => false)
    return deferAwaitingPayout(env, plId, null, eventId, eventType, rozoPaymentId, readPaymentStatus(binding.order))
  } else if (payRefusalRetryCode(payResult.status, payResult.body)) {
    // Definite unsigned refusal with a code that can change (see
    // PAY_REFUSAL_RETRYABLE_CODES). Nothing was signed: give the day's
    // headroom back. Not terminal and no alert yet: the cron sweep retries
    // under this same exec gate holder (the gate and the invoice claim stay
    // held) and alerts once when the retries run out.
    await releaseReservation()
    const code = payRefusalRetryCode(payResult.status, payResult.body) as string
    const nowIso = new Date().toISOString()
    rec.status = 'pay_refused_retry'
    rec.failureReason = `agentapi pay-invoice ${payResult.status} ${code} (nothing signed; automatic retry scheduled)`
    rec.payRefusalRetry = {
      attempts: 0,
      nextAttemptAt: new Date(Date.now() + PAY_REFUSAL_RETRY_DELAYS_MS[0]).toISOString(),
      firstRefusedAt: nowIso,
      gateHolder: eventId,
      lastStatus: payResult.status,
      lastCode: code,
      ...(funder.expectedFunder ? { expectedFunder: funder.expectedFunder } : {}),
      ...(payOrderId ? { rozoPaymentId: payOrderId } : {}),
      ...(payKindField ? { paymentKind: payKindField } : {}),
    }
    rec.events.push({
      kind: 'pay_invoice_refused_retry_scheduled',
      at: nowIso,
      event_id: eventId,
      detail: { status: payResult.status, code, next_attempt_at: rec.payRefusalRetry.nextAttemptAt },
    })
    console.log(`[webhook] pay-invoice refused (${code}, nothing signed) for ${plId}; automatic retry scheduled`)
  } else if (payInvoiceRefusedBeforeSend(payResult.status)) {
    // A definite 4xx refusal means nothing was paid: give the day's headroom
    // back. Terminal, needs a human (the exec gate stays held; only the
    // exec-gate admin route may clear it).
    await releaseReservation()
    rec.status = 'failed_pay_invoice'
    rec.failureReason = `agentapi pay-invoice ${payResult.status}${
      isFunderTierMismatch(payResult.status, payResult.body) ? ' funder_tier_mismatch (nothing signed)' : ''
    }`
    rec.events.push({
      kind: 'pay_invoice_failed',
      at: new Date().toISOString(),
      detail: { status: payResult.status, body: payResult.body },
    })
    // Ops alert: caller paid but the Coinbase settlement call was refused.
    // sendInvoiceFailureAlert never throws.
    await sendInvoiceFailureAlert(env, {
      kind: 'failed_pay_invoice',
      plId,
      invoiceAtomic,
      funderBalanceAtomic: balance, funderAddress,
      failureReason: rec.failureReason,
      detail: JSON.stringify(payResult.body),
    })
  } else {
    // Transport error, timeout or 5xx: the payment may have gone out. The
    // reservation stays counted, the exec gate stays held, and the cron sweep
    // resolves the record from Coinbase (never by paying again).
    rec.status = 'pay_invoice_unknown'
    rec.failureReason = `agentapi pay-invoice ${payResult.status} (outcome unknown)`
    rec.events.push({
      kind: 'pay_invoice_unknown',
      at: new Date().toISOString(),
      detail: { status: payResult.status, body: payResult.body },
    })
    await sendInvoiceFailureAlert(env, {
      kind: 'pay_invoice_unknown',
      plId,
      invoiceAtomic,
      funderBalanceAtomic: balance, funderAddress,
      failureReason: rec.failureReason,
      detail: JSON.stringify(payResult.body),
    })
  }
  rec = await saveRecordGuarded(env, plId, rec)

  // 12. Best-effort delivery report to Rozo (the sweep retries). Never throws.
  if (rec.status === 'paid' && !rec.deliveredReported && rec.rozoPaymentId && deliveredReportEnabled(env)) {
    try {
      const rep = await reportDeliveredToRozo(env, rec.rozoPaymentId, plId)
      const pending = deliveredReportStillPending(rep, rec)
      if (rep.ok) rec.deliveredReported = true
      else if (!pending) rec.deliveredReportAttempts = (rec.deliveredReportAttempts ?? 0) + 1
      rec.events.push({
        kind: rep.ok ? 'delivered_reported' : pending ? 'delivered_report_pending' : 'delivered_report_failed',
        at: new Date().toISOString(),
        detail: { status: rep.status },
      })
      rec = await saveRecordGuarded(env, plId, rec)
    } catch (err) {
      console.warn(
        `[webhook] delivered report error (non-fatal) for ${plId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
    }
  }

  // 13. Fast follow-up: a capture_pending record (or a paid one whose
  // delivered report was not accepted yet) is re-checked a few seconds later
  // instead of waiting for the next cron tick. Runs after the response via
  // waitUntil; the cron sweep stays the fallback.
  if (waitUntil && needsFastConfirm(env, rec)) {
    waitUntil(fastConfirmAfterPay(env, plId).catch(() => undefined))
  }

  return {
    ok: true,
    plId,
    status: rec.status,
    paid: rec.status === 'paid',
    coinbaseResult: payResult.ok ? payResult.body : null,
    error: payResult.ok ? null : payResult.body,
  }
}

// ── Automatic retry of a definite unsigned refusal ──────────────────────────
//
// A `pay_refused_retry` record (see PAY_REFUSAL_RETRYABLE_CODES) is retried by
// the cron sweep. Fund safety, in order:
//   - nothing was signed by any earlier attempt (definite 4xx, signed:false);
//   - Coinbase must read explicitly NOT settled right before the retry
//     (coinbaseExplicitlyUnsettled); settled, expired or unrecognized → stop;
//   - the exec gate must still be held by the first attempt's holder and the
//     invoice claim by this crypto ref; the retry never takes, releases or
//     re-keys either, so coupon / admin / UPI paths stay excluded throughout;
//   - each attempt number is taken once in the DO (linearizable), so two
//     overlapping sweeps can never both send attempt n;
//   - the record enters `paying` before the send, so a crash mid-call is
//     resolved by the sweep's Coinbase confirm path (never re-paid).

export function payRefusalRetryKey(plId: string): string {
  return `coinbase-pay-refusal-retry:v1:${plId}`
}

// DO state machine for one invoice's retries (linearizable):
//   claimed  → a runner owns attempt n (token) but has sent nothing;
//   sending  → that runner committed to send (beginRetrySend); only it can
//              finish it (finishRetrySend) and no final mark is possible;
//   done     → attempt n ended (record written).
// `final` (the one terminal transition and alert) is refused while an attempt
// is `sending`, and a `claimed` runner whose slot went final can never begin
// sending. A runner that crashed after `sending` normally left the record in
// `paying`, which the sweep's Coinbase confirm path resolves. If the record
// shows a waiting state instead (stale save, lost done mark), the slot is
// recovered when the record already holds its outcome, or treated as used once
// older than PAY_REFUSAL_RETRY_STALE_SENDING_MS; the hard deadline
// (PAY_REFUSAL_RETRY_HARD_DEADLINE_MS) ends any record regardless.
type RetrySlot = { n: number; final: boolean; phase: 'claimed' | 'sending' | 'done'; token: string; at: string }

// A `claimed` slot older than this was abandoned before sending (the worker
// died between the claim and the send commit); the same attempt number may be
// re-claimed. Well above any single cron invocation. Agent-set.
export const PAY_REFUSAL_RETRY_STALE_CLAIM_MS = 15 * 60 * 1000

function parseRetrySlot(raw: string | null): RetrySlot {
  if (!raw) return { n: 0, final: false, phase: 'done', token: '', at: '' }
  try {
    const v = JSON.parse(raw)
    if (v && typeof v.n === 'number' && (v.phase === 'claimed' || v.phase === 'sending' || v.phase === 'done')) {
      return { n: v.n, final: v.final === true, phase: v.phase, token: String(v.token ?? ''), at: String(v.at ?? '') }
    }
  } catch {
    /* corrupt: fail closed below */
  }
  // Corrupt: no further attempt can be claimed; only the final mark remains.
  return { n: PAY_REFUSAL_RETRY_MAX_ATTEMPTS, final: false, phase: 'done', token: '', at: '' }
}

// A `sending` slot older than this, whose outcome the record does not show, is
// abandoned: its worker died after the send commit (a single attempt is one
// fetch inside one cron invocation, far shorter). The signer may have signed,
// so it becomes an unknown outcome (pay_invoice_unknown, resolved from
// Coinbase by the sweep) and no further retry is sent. Agent-set.
export const PAY_REFUSAL_RETRY_STALE_SENDING_MS = 15 * 60 * 1000

function slotOlderThan(cur: RetrySlot, now: number, ms: number): boolean {
  return !(now - Date.parse(cur.at) < ms)
}

/**
 * Take the next attempt after the record's `recordAttempts`. Returns the owner
 * token and attempt number, or null. A `sending` slot blocks unless the record
 * already shows its outcome (cur.n <= recordAttempts, a crash before the done
 * mark) or it is abandoned (then it counts as used: next is cur.n + 1). A
 * `claimed` slot that never sent may be re-taken once stale.
 */
async function claimRetryAttempt(
  env: Env,
  plId: string,
  recordAttempts: number,
  now: number,
): Promise<{ token: string; n: number } | null> {
  const token = crypto.randomUUID()
  return casUpdate<{ token: string; n: number } | null>(env, payRefusalRetryKey(plId), (raw) => {
    const cur = parseRetrySlot(raw)
    if (cur.final) return { op: 'noop', result: null }
    const n = recordAttempts + 1
    // A send whose outcome the record does not show is never followed by
    // another send (it may have signed); retryRefusedPayInvoice routes an
    // abandoned one to the unknown-outcome path instead.
    if (cur.phase === 'sending' && cur.n > recordAttempts) return { op: 'noop', result: null }
    if (cur.phase !== 'sending' && cur.n >= n) {
      const abandoned = cur.n === n && cur.phase === 'claimed' && slotOlderThan(cur, now, PAY_REFUSAL_RETRY_STALE_CLAIM_MS)
      if (!abandoned) return { op: 'noop', result: null }
    }
    if (n > PAY_REFUSAL_RETRY_MAX_ATTEMPTS) return { op: 'noop', result: null }
    const next: RetrySlot = { n, final: false, phase: 'claimed', token, at: new Date(now).toISOString() }
    return { op: 'set', value: JSON.stringify(next), result: { token, n } }
  })
}

/** Commit to send attempt `n`: only its owner, only while not final. */
async function beginRetrySend(env: Env, plId: string, n: number, token: string): Promise<boolean> {
  return casUpdate<boolean>(env, payRefusalRetryKey(plId), (raw) => {
    const cur = parseRetrySlot(raw)
    if (cur.final || cur.n !== n || cur.token !== token || cur.phase !== 'claimed') return { op: 'noop', result: false }
    return { op: 'set', value: JSON.stringify({ ...cur, phase: 'sending' }), result: true }
  })
}

/** Attempt `n` ended (its outcome is written). Never throws. */
async function finishRetrySend(env: Env, plId: string, n: number, token: string): Promise<void> {
  await casUpdate<null>(env, payRefusalRetryKey(plId), (raw) => {
    const cur = parseRetrySlot(raw)
    if (cur.n !== n || cur.token !== token) return { op: 'noop', result: null }
    return { op: 'set', value: JSON.stringify({ ...cur, phase: 'done' }), result: null }
  }).catch(() => undefined)
}

/**
 * Mark the retry final exactly once (the one terminal transition and alert).
 * Refused while an attempt is being sent (an in-flight request may still pay);
 * `ownToken` lets the owner of a sending attempt finalize its own outcome.
 */
// 'won' = this call set the final mark (alert); 'already' = set earlier (save
// the terminal status again, no second alert: an earlier giveUp may have died
// before its save); 'busy' = another runner's send whose outcome the record
// does not show (in flight, or abandoned: that one goes to the unknown-outcome
// path, never to failed_pay_invoice). `force` (hard deadline and the unknown
// routing) ignores the phase.
async function claimRetryFinal(
  env: Env,
  plId: string,
  recordAttempts: number,
  ownToken?: string,
  force = false,
): Promise<'won' | 'already' | 'busy'> {
  return casUpdate<'won' | 'already' | 'busy'>(env, payRefusalRetryKey(plId), (raw) => {
    const cur = parseRetrySlot(raw)
    if (cur.final) return { op: 'noop', result: 'already' }
    if (!force && cur.phase === 'sending' && cur.n > recordAttempts && cur.token !== ownToken) {
      return { op: 'noop', result: 'busy' }
    }
    return { op: 'set', value: JSON.stringify({ ...cur, phase: 'done', final: true }), result: 'won' }
  })
}

/** Due for the sweep: waiting record whose next attempt time has come. */
export function payRefusalRetryDue(rec: FulfillmentRecord, now: number): boolean {
  if (rec.status !== 'pay_refused_retry' || !rec.payRefusalRetry) return false
  const next = Date.parse(rec.payRefusalRetry.nextAttemptAt)
  return !Number.isFinite(next) || now >= next
}

/**
 * Moves a `pay_refused_retry` record to `paying` before a retry is sent. The
 * guarded save never lowers a status, so this writes directly, but only while
 * the stored record is still waiting on this same attempt count.
 */
async function enterPayingForRetry(
  env: Env,
  plId: string,
  rec: FulfillmentRecord,
  attemptsBefore: number,
): Promise<FulfillmentRecord | null> {
  const stored = await loadRecord(env, plId)
  if (!stored || stored.status !== 'pay_refused_retry' || stored.payRefusalRetry?.attempts !== attemptsBefore) return null
  const out: FulfillmentRecord = {
    ...stored,
    ...rec,
    events: mergeEvents(stored.events, rec.events),
    webhookEventIds: Array.from(new Set([...(stored.webhookEventIds ?? []), ...(rec.webhookEventIds ?? [])])),
  }
  await saveRecord(env, plId, out)
  return out
}

/**
 * One sweep step for a due `pay_refused_retry` record. Returns the saved
 * record when it changed, null when nothing was done this tick. Never throws
 * on upstream failures (the sweep also catches).
 */
export async function retryRefusedPayInvoice(
  env: Env,
  plId: string,
  now: number = Date.now(),
): Promise<FulfillmentRecord | null> {
  let rec = await loadRecord(env, plId)
  if (!rec || !payRefusalRetryDue(rec, now)) return null
  const state = rec.payRefusalRetry as PayRefusalRetryState
  const nowIso = new Date(now).toISOString()
  let invoiceAtomic: bigint | null = null
  try {
    invoiceAtomic = rec.invoiceAmountAtomic ? BigInt(rec.invoiceAmountAtomic) : null
  } catch {
    invoiceAtomic = null
  }

  // Owner token of the attempt this runner claimed (none before the claim).
  let token: string | undefined

  // Terminal: failed_pay_invoice, one alert. The DO final mark comes FIRST and
  // is refused while another runner's attempt is being sent, so the record
  // never turns terminal (and admin-clearable) under an in-flight request.
  // `force` (hard deadline, unknown routing): forces the final mark and ends
  // the wait even if the DO cannot be reached. Without the DO once-mark the
  // alert goes only to the last writer of this record's alert marker (read back
  // after the save): a missed alert is possible, a double alert is not.
  const endWait = async (
    status: 'failed_pay_invoice' | 'pay_invoice_unknown',
    reason: string,
    eventKind: string,
    detail?: unknown,
    force = false,
  ): Promise<FulfillmentRecord | null> => {
    let doError: string | null = null
    const fin = await claimRetryFinal(env, plId, state.attempts, token, force).catch((err) => {
      doError = err instanceof Error ? err.message.slice(0, 200) : 'DO error'
      return force ? ('unavailable' as const) : ('busy' as const)
    })
    if (fin === 'busy') return null
    const marker = crypto.randomUUID()
    const r = rec as FulfillmentRecord
    r.status = status
    if (status === 'pay_invoice_unknown') r.payingAt = nowIso
    r.failureReason = `${reason} (last refusal ${state.lastStatus} ${state.lastCode}; ${state.attempts} automatic retries sent)`
    if (fin === 'unavailable') r.retryAlertMarker = marker
    r.events.push({
      kind: eventKind,
      at: nowIso,
      detail: { reason, attempts: state.attempts, ...(doError ? { final_mark_unavailable: doError } : {}) },
    })
    const saved = await saveRecordGuarded(env, plId, r)
    const ownsAlert =
      saved.status === status &&
      (fin === 'won' || (fin === 'unavailable' && (await loadRecord(env, plId))?.retryAlertMarker === marker))
    if (ownsAlert) {
      await sendInvoiceFailureAlert(env, {
        kind: status,
        plId,
        invoiceAtomic,
        funderBalanceAtomic: null,
        failureReason: r.failureReason,
        ...(detail !== undefined ? { detail: JSON.stringify(detail) } : {}),
        ...(state.expectedFunder ? { funderAddress: state.expectedFunder } : {}),
      })
    }
    return saved
  }
  const giveUp = (reason: string, detail?: unknown, hard = false) =>
    endWait('failed_pay_invoice', reason, 'pay_refusal_retry_gave_up', detail, hard)

  const firstMs = Date.parse(state.firstRefusedAt)
  const age = Number.isFinite(firstMs) ? now - firstMs : Infinity

  // A send whose outcome this record does not show (stale save, crash before
  // the outcome write) may have signed: never retried. Once abandoned (or at
  // the hard deadline) it becomes an unknown outcome, which the sweep resolves
  // from Coinbase (paid / manual_review); gate and claim stay held. A DO read
  // failure here falls through to the hard deadline below.
  let slot: RetrySlot | null = null
  try {
    slot = parseRetrySlot((await casRead(env, payRefusalRetryKey(plId))).value)
  } catch {
    slot = null
  }
  if (slot && !slot.final && slot.phase === 'sending' && slot.n > state.attempts) {
    if (age > PAY_REFUSAL_RETRY_HARD_DEADLINE_MS || slotOlderThan(slot, now, PAY_REFUSAL_RETRY_STALE_SENDING_MS)) {
      return endWait(
        'pay_invoice_unknown',
        `automatic retry ${slot.n} was sent but its outcome was never recorded (outcome unknown)`,
        'pay_refusal_retry_send_abandoned',
        { attempt: slot.n, send_committed_at: slot.at },
        true,
      )
    }
    return null
  }

  // Hard deadline first: nothing (pause, DO phase, DO errors) can skip it, and
  // it never sends. See PAY_REFUSAL_RETRY_HARD_DEADLINE_MS for why no retry
  // request can still be in flight at this age.
  if (age > PAY_REFUSAL_RETRY_HARD_DEADLINE_MS) return giveUp('automatic retry hard deadline reached', undefined, true)
  const windowEnded = age > PAY_REFUSAL_RETRY_GIVE_UP_MS
  // No attempt slot above the maximum can exist, so nothing is in flight.
  if (state.attempts >= PAY_REFUSAL_RETRY_MAX_ATTEMPTS) return giveUp('automatic retries exhausted')
  // Before the pause check, so a long pause still ends terminal.
  if (windowEnded) return giveUp('automatic retry window ended')
  // Emergency stop: no send, no attempt used. Checked before the slot is
  // taken so a pause never burns attempts.
  if (await checkoutDeliveryPaused(env)) return null

  // Every step below runs for one runner per attempt number (DO CAS).
  const claimed = await claimRetryAttempt(env, plId, state.attempts, now)
  token = claimed?.token
  const n = claimed?.n ?? state.attempts + 1
  // Another runner holds the slot (or it is final). The window give-up above
  // and the hard deadline bound this.
  if (!token) return null

  // Schedules the next retry, or gives up when this was the last one.
  const refusedAgain = async (status: number, code: string, body: unknown): Promise<FulfillmentRecord | null> => {
    const r = rec as FulfillmentRecord
    state.attempts = n
    state.lastStatus = status
    state.lastCode = code
    if (n >= PAY_REFUSAL_RETRY_MAX_ATTEMPTS) return giveUp('automatic retries exhausted', body)
    state.nextAttemptAt = new Date(now + PAY_REFUSAL_RETRY_DELAYS_MS[n]).toISOString()
    r.status = 'pay_refused_retry'
    r.payingAt = null
    r.payRefusalRetry = state
    r.failureReason = `agentapi pay-invoice ${status} ${code} (nothing signed; automatic retry ${n}/${PAY_REFUSAL_RETRY_MAX_ATTEMPTS} refused)`
    r.events.push({
      kind: 'pay_refusal_retry_refused',
      at: nowIso,
      detail: { attempt: n, status, code, next_attempt_at: state.nextAttemptAt },
    })
    console.log(`[coinbase-sweep] pay-invoice retry ${n} refused (${code}) for ${plId}; next at ${state.nextAttemptAt}`)
    return r
  }

  // Coinbase must explicitly say NOT settled. Unreadable: this attempt is
  // used without sending (bounded), the next one reads again.
  // Saves a still-waiting record and ends this (unsent) attempt.
  const saveWaiting = async (r: FulfillmentRecord | null): Promise<FulfillmentRecord | null> => {
    if (!r || r.status !== 'pay_refused_retry') return r
    const saved = await saveRecordGuarded(env, plId, r)
    await finishRetrySend(env, plId, n, token as string)
    return saved
  }
  const raw = await fetchCoinbasePayment(plId)
  if (!raw) {
    return saveWaiting(await refusedAgain(0, 'COINBASE_UNREADABLE', { error: 'Coinbase status unreadable; nothing sent' }))
  }
  if (pickCoinbaseCallerSafe(raw)?.settled) {
    return giveUp('Coinbase already settled; the router retry paid nothing', { coinbase_status: raw?.status ?? null })
  }
  const unsettled = coinbaseExplicitlyUnsettled(raw)
  if (!unsettled) {
    return giveUp('Coinbase invoice is not payable (not recognized as unsettled)', { coinbase_status: raw?.status ?? null })
  }

  // Same exec gate holder and same crypto claim as the refused attempt.
  const gate = await readCoinbaseExecGate(env, plId)
  if (!gate || gate.holder !== state.gateHolder) {
    return giveUp('exec gate no longer held by the refused attempt', { holder: gate?.holder ?? null })
  }
  const claim = await readInvoiceClaim(env, plId)
  if (!claim || claim.channel !== 'crypto' || claim.ref !== plId) {
    return giveUp('invoice claim no longer held by this crypto settlement', { channel: claim?.channel ?? null })
  }

  // Daily cap, as on the first attempt. Over the cap (or ledger down with the
  // cap enforced) uses this attempt without sending.
  const spendDay = new Date(now)
  let reserved = false
  let capRefusal: string | null = null
  if (invoiceAtomic !== null) {
    try {
      if ((await reserveDailySpend(env, spendDay, invoiceAtomic, 'coinbase')) === null) capRefusal = 'coinbase daily settlement cap reached'
      else reserved = true
    } catch {
      if (coinbaseDailyCapAtomic(env) !== null) capRefusal = 'coinbase daily ledger unavailable'
    }
  }
  const release = async () => {
    if (!reserved) return
    reserved = false
    await releaseDailySpend(env, spendDay, invoiceAtomic as bigint, 'coinbase').catch(() => undefined)
  }

  if (capRefusal) {
    // Still waiting: the same status over the stored waiting record is an
    // ordinary guarded save; anything higher stored wins.
    return saveWaiting(await refusedAgain(0, 'DAILY_CAP', { error: capRefusal }))
  }

  rec.status = 'paying'
  rec.payingAt = nowIso
  rec.events.push({ kind: 'pay_refusal_retry_attempt', at: nowIso, detail: { attempt: n, gate_holder: state.gateHolder } })
  const paying = await enterPayingForRetry(env, plId, rec, state.attempts)
  if (!paying) {
    await release()
    return null
  }
  rec = paying
  // Commit to send in the DO. Refused only when the retry went final (its
  // terminal save outranks this `paying`) or the claim was superseded; either
  // way nothing is sent, and a `paying` left behind is resolved from Coinbase
  // by the sweep's confirm path.
  if (!(await beginRetrySend(env, plId, n, token))) {
    await release()
    return null
  }
  console.log(`[coinbase-sweep] pay-invoice retry ${n}/${PAY_REFUSAL_RETRY_MAX_ATTEMPTS} for ${plId}`)

  let payResult: { ok: boolean; status: number; body: any }
  try {
    payResult = await callAgentApiPayInvoice(
      env,
      plId,
      undefined,
      { line: 'checkout' },
      state.expectedFunder,
      state.rozoPaymentId,
      state.paymentKind,
    )
  } catch (err: any) {
    payResult = { ok: false, status: 0, body: { error: err?.message ?? 'fetch threw' } }
  }

  const doneIso = new Date().toISOString()
  const retryCode = payRefusalRetryCode(payResult.status, payResult.body)
  if (payResult.ok && payInvoiceCaptured(payResult.body)) {
    rec.status = 'paid'
    rec.paidAt = doneIso
    rec.coinbaseResult = payResult.body
    rec.events.push({ kind: 'pay_refusal_retry_succeeded', at: doneIso, detail: { attempt: n, status: payResult.status } })
  } else if (payResult.ok) {
    rec.status = 'capture_pending'
    rec.coinbaseResult = payResult.body
    rec.events.push({
      kind: 'pay_invoice_capture_pending',
      at: doneIso,
      detail: { attempt: n, status: payResult.status, session_status: payResult.body?.coinbase?.session?.status ?? null },
    })
  } else if (retryCode) {
    await release()
    return saveWaiting(await refusedAgain(payResult.status, retryCode, payResult.body))
  } else if (payInvoiceRefusedBeforeSend(payResult.status)) {
    // Definite refusal with a code that is not retried: terminal, one alert.
    await release()
    state.attempts = n
    state.lastStatus = payResult.status
    state.lastCode = typeof payResult.body?.code === 'string' ? payResult.body.code : 'no_code'
    return giveUp(`agentapi pay-invoice ${payResult.status} on retry ${n}, not retryable`, payResult.body)
  } else {
    // Transport error, timeout or 5xx: the payment may have gone out. Same as
    // the first attempt: reservation kept, gate kept, the sweep confirms.
    rec.status = 'pay_invoice_unknown'
    rec.failureReason = `agentapi pay-invoice ${payResult.status} (outcome unknown, retry ${n})`
    rec.events.push({ kind: 'pay_invoice_unknown', at: doneIso, detail: { attempt: n, status: payResult.status, body: payResult.body } })
    await sendInvoiceFailureAlert(env, {
      kind: 'pay_invoice_unknown',
      plId,
      invoiceAtomic,
      funderBalanceAtomic: null,
      failureReason: rec.failureReason,
      detail: JSON.stringify(payResult.body),
      ...(state.expectedFunder ? { funderAddress: state.expectedFunder } : {}),
    })
  }
  const saved = await saveRecordGuarded(env, plId, rec)
  await finishRetrySend(env, plId, n, token)
  return saved
}

// ── Order binding ──────────────────────────────────────────────────────────

/**
 * Rozo order statuses that prove the caller's payin landed. Mirrors the
 * statuses checkout-control-admin.ts replays as a payin / payout event
 * (PAYIN_LIKE plus payment_payout_completed), plus the terminal
 * payment_completed.
 */
export const ROZO_ORDER_PAID_STATUSES: ReadonlySet<string> = new Set([
  'payment_payin_completed',
  'payment_payout_started',
  'payment_bridging',
  'payment_payout_review',
  'payment_payout_completed',
  'payment_completed',
])

// Statuses a payin_completed event may still read briefly while the order
// row catches up. Seen on a payin event: defer, never terminal.
const ROZO_ORDER_NOT_YET_PAID_STATUSES: ReadonlySet<string> = new Set(['payment_unpaid', 'payment_started'])

const BINDING_READ_TIMEOUT_MS = 5000

export type OrderBindingResult =
  | { ok: true; invoiceAtomic: bigint; orderDestinationAtomic: bigint; order: any }
  // terminal: a definite mismatch, never pay. Not terminal: could not verify
  // right now (read failed, order still catching up); a later event retries.
  | { ok: false; terminal: boolean; reason: string; invoiceAtomic?: bigint | null }

/**
 * Re-reads the Rozo order and the Coinbase invoice before pay-invoice and
 * checks that they belong together:
 *   - the order id from the signed webhook re-reads to a real order;
 *   - its orderId (sibling suffix stripped) is this link;
 *   - its appId is the Coinbase line (OPENROUTER_APP_ID), and so is the
 *     webhook's appId when present;
 *   - its status is a paid status (ROZO_ORDER_PAID_STATUSES);
 *   - the Coinbase invoice amount (what pay-invoice pays) is at most the
 *     order's destination amount. No tolerance: none is defined for this.
 */
// Backoff between attempts when the binding could not be verified (a read
// failed or the order row was still catching up). Bounded: the settlement runs
// under waitUntil, and a definite mismatch is never retried.
export const BINDING_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000]

export async function verifyCoinbaseOrderBinding(
  env: Env,
  input: { plId: string; rozoPaymentId: string | null; eventType: string; eventAppId: string | null },
  opts: { retryDelaysMs?: readonly number[]; sleep?: (ms: number) => Promise<void> } = {},
): Promise<OrderBindingResult> {
  const delays = opts.retryDelaysMs ?? BINDING_RETRY_DELAYS_MS
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  let result = await verifyCoinbaseOrderBindingOnce(env, input)
  for (const d of delays) {
    if (result.ok || result.terminal) return result
    await sleep(d)
    result = await verifyCoinbaseOrderBindingOnce(env, input)
  }
  return result
}

async function verifyCoinbaseOrderBindingOnce(
  env: Env,
  input: { plId: string; rozoPaymentId: string | null; eventType: string; eventAppId: string | null },
): Promise<OrderBindingResult> {
  const { plId, rozoPaymentId, eventType, eventAppId } = input
  if (!rozoPaymentId) return { ok: false, terminal: true, reason: 'webhook carries no Rozo payment id' }
  if (eventAppId && eventAppId !== OPENROUTER_APP_ID) {
    return { ok: false, terminal: true, reason: `webhook appId ${eventAppId} is not ${OPENROUTER_APP_ID}` }
  }

  const order = await withTimeout(fetchRozoPaymentById(env, rozoPaymentId), BINDING_READ_TIMEOUT_MS)
  if (!order || typeof order !== 'object') {
    return { ok: false, terminal: false, reason: 'Rozo order unreadable' }
  }
  const orderId = typeof order.orderId === 'string' ? order.orderId : ''
  if (!orderId || baseLinkIdOf(orderId) !== plId) {
    return { ok: false, terminal: true, reason: 'Rozo order belongs to a different invoice' }
  }
  const appId = typeof order.appId === 'string' ? order.appId : ''
  if (appId !== OPENROUTER_APP_ID) {
    return { ok: false, terminal: true, reason: `Rozo order appId ${appId || 'missing'} is not ${OPENROUTER_APP_ID}` }
  }
  const status = readPaymentStatus(order) ?? ''
  if (!ROZO_ORDER_PAID_STATUSES.has(status)) {
    if (eventType === 'payment_payin_completed' && ROZO_ORDER_NOT_YET_PAID_STATUSES.has(status)) {
      return { ok: false, terminal: false, reason: `Rozo order status ${status} (not paid yet)` }
    }
    return { ok: false, terminal: true, reason: `Rozo order status ${status || 'missing'} is not paid` }
  }
  const destRaw = order.destination?.amount ?? order.destination_amount ?? null
  const orderDestinationAtomic = destRaw === null || destRaw === undefined ? null : parseUsdcAtomic(String(destRaw))
  if (orderDestinationAtomic === null) {
    return { ok: false, terminal: false, reason: 'Rozo order destination amount unreadable' }
  }

  let invoiceAtomic: bigint
  try {
    const payload = await fetchCoinbaseInvoicePayload(plId, AbortSignal.timeout(BINDING_READ_TIMEOUT_MS))
    const normalized = await normalizeCoinbasePayment(payload)
    invoiceAtomic = BigInt(normalized.stablecoinAmountAtomic)
  } catch {
    return { ok: false, terminal: false, reason: 'Coinbase invoice amount unreadable' }
  }
  if (invoiceAtomic <= 0n) {
    return { ok: false, terminal: true, reason: 'Coinbase invoice amount is not positive', invoiceAtomic }
  }
  if (invoiceAtomic > orderDestinationAtomic) {
    return {
      ok: false,
      terminal: true,
      reason: `Coinbase invoice ${invoiceAtomic} exceeds Rozo order destination ${orderDestinationAtomic}`,
      invoiceAtomic,
    }
  }
  return { ok: true, invoiceAtomic, orderDestinationAtomic, order }
}

// ── Fast capture confirmation after pay-invoice ────────────────────────────

/**
 * Offsets (ms after pay-invoice returned) at which fastConfirmAfterPay
 * re-checks. 20 s total keeps it well inside the Workers waitUntil budget.
 */
export const FAST_CONFIRM_OFFSETS_MS: readonly number[] = [5_000, 10_000, 20_000]

function needsFastConfirm(env: Env, rec: FulfillmentRecord): boolean {
  if (rec.status === 'capture_pending') return true
  return rec.status === 'paid' && !rec.deliveredReported && Boolean(rec.rozoPaymentId) && deliveredReportEnabled(env)
}

/**
 * Moves capture_pending to paid as soon as Coinbase reports the capture, and
 * sends the delivered report for a paid record, at FAST_CONFIRM_OFFSETS_MS.
 * Read-only towards Coinbase: it never calls pay-invoice, never moves a record
 * to manual_review (the sweep owns the give-up decision), and stops as soon as
 * the record is acknowledged or leaves capture_pending/paid. Idempotent: a
 * repeat delivered report is answered 200 again, and saves are guarded.
 * Never throws.
 */
export async function fastConfirmAfterPay(
  env: Env,
  plId: string,
  opts: { offsetsMs?: readonly number[]; sleep?: (ms: number) => Promise<void> } = {},
): Promise<FulfillmentStatus | null> {
  const offsets = opts.offsetsMs ?? FAST_CONFIRM_OFFSETS_MS
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  let elapsed = 0
  let last: FulfillmentStatus | null = null
  try {
    for (const at of offsets) {
      await sleep(Math.max(0, at - elapsed))
      elapsed = at
      let rec = await loadRecord(env, plId)
      if (!rec) return null
      last = rec.status
      if (!needsFastConfirm(env, rec)) return rec.status

      if (rec.status === 'capture_pending') {
        const raw = await fetchCoinbasePayment(plId)
        const safe = raw ? pickCoinbaseCallerSafe(raw) : null
        if (!safe?.settled) continue
        const nowIso = new Date().toISOString()
        rec.status = 'paid'
        rec.paidAt = rec.paidAt ?? nowIso
        rec.events.push({
          kind: 'fast_confirm_coinbase_settled',
          at: nowIso,
          detail: { from: 'capture_pending', coinbase_status: safe.status ?? null },
        })
        rec = await saveRecordGuarded(env, plId, rec)
        last = rec.status
        if (rec.status !== 'paid') return rec.status
      }

      if (rec.status === 'paid' && !rec.deliveredReported && rec.rozoPaymentId && deliveredReportEnabled(env)) {
        const rep = await reportDeliveredToRozo(env, rec.rozoPaymentId, plId)
        const pending = deliveredReportStillPending(rep, rec)
        if (rep.ok) rec.deliveredReported = true
        else if (!pending) rec.deliveredReportAttempts = (rec.deliveredReportAttempts ?? 0) + 1
        rec.events.push({
          kind: rep.ok ? 'delivered_reported' : pending ? 'delivered_report_pending' : 'delivered_report_failed',
          at: new Date().toISOString(),
          detail: { status: rep.status, fast: true },
        })
        rec = await saveRecordGuarded(env, plId, rec)
        last = rec.status
        if (rec.deliveredReported) return rec.status
      }
    }
  } catch (err) {
    console.warn(
      `[webhook] fast confirm error (non-fatal, sweep is the fallback) for ${plId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    )
  }
  return last
}

// Public read-only status endpoint.
//
// Two different queries, each authoritative for a different side of the flow:
//
//   ?rozo_payment_id=<uuid>  → asks Rozo intents API "did the caller's
//                              payment to us land?" (payin/payout state,
//                              source.txHash). Source of truth for the
//                              caller → 0x2352... leg.
//
//   ?payment_id=<Coinbase id> → asks Coinbase "did the underlying invoice get
//                               settled?" Supports legacy pl_* links and v3
//                               paymentSession_* sessions.
//
// Either way we also return our own router KV state so the caller can
// tell which step the end-to-end flow is on.
const COINBASE_PAYMENTS_BASE = 'https://payments.coinbase.com'

function isPlId(s: string): boolean {
  return /^pl_[0-9a-zA-Z]+$/.test(s)
}

function isPaymentSessionId(s: string): boolean {
  return /^paymentSession_[A-Za-z0-9_-]+$/.test(s)
}

export function isCoinbasePaymentId(s: string): boolean {
  return isPlId(s) || isPaymentSessionId(s)
}

export async function fetchCoinbasePayment(paymentId: string): Promise<any | null> {
  try {
    const resource = isPaymentSessionId(paymentId)
      ? 'payment-sessions'
      : 'payment-links'
    const r = await fetch(
      `${COINBASE_PAYMENTS_BASE}/next-api/${resource}/${encodeURIComponent(paymentId)}`,
      {
        headers: {
          Accept: 'application/json',
          Origin: COINBASE_PAYMENTS_BASE,
          Referer: `${COINBASE_PAYMENTS_BASE}/${resource}/${encodeURIComponent(paymentId)}`,
        },
      },
    )
    if (!r.ok) return null
    return await r.json()
  } catch {
    return null
  }
}

// Deadline for the by-link order scan in invoice-status (the slot scan is
// ~2.5 s per GET in production; one retry round at most).
const STATUS_ORDER_LOOKUP_TIMEOUT_MS = 8000
// Deadline for the follow-up read of the found order by id.
const STATUS_ORDER_READ_TIMEOUT_MS = 4000

/** Resolves null when `p` has not settled within `ms` (the read is dropped). */
function withTimeout<T>(p: Promise<T | null>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), ms)
    p.then((v) => { clearTimeout(t); resolve(v) }, () => { clearTimeout(t); resolve(null) })
  })
}

export async function fetchRozoPaymentById(env: Env, rozoId: string): Promise<any | null> {
  if (!env.ROZO_INTENTS_API_KEY) return null
  try {
    const r = await fetch(
      `${intentsReadBase(env)}/payments/${encodeURIComponent(rozoId)}`,
      { headers: { 'X-API-Key': env.ROZO_INTENTS_API_KEY } },
    )
    if (!r.ok) return null
    return await r.json()
  } catch {
    return null
  }
}

// Server-confirmed payin — the ONLY signal a checkout UI may use to tell a
// customer their payment is complete.
//
// Everything here is derived from an upstream we control or trust (Rozo's
// on-chain confirmation, the provider's own settlement, or our fulfillment
// record). A wallet/SDK callback in the browser saying "completed" means the
// client believes it submitted something; it is NOT proof that money arrived,
// and it must never reach this field.
//
// Callers used to have only `coinbase.settled` to go on, which is always null
// for Stripe orders (they take a different branch below) — so a Stripe checkout
// had no server-truth signal at all and the UI fell back to the client
// callback, showing "Payment Complete" for orders that were never paid.
//
// `confirmed` means the CUSTOMER's payin landed. It does not mean we have
// settled the merchant invoice yet; `rozoPayment.status` /
// `routerState.status` still carry that.

// Router states that are only reachable after the payin was observed.
const ROUTER_STATES_IMPLYING_PAYIN = new Set([
  'test_settled',
  'payin_seen',
  'payout_seen',
  'provider_paying',
  'provider_submitted',
  'provider_submitted_ambiguous',
  'provider_disabled',
  'paid',
  'capture_pending',
  'pay_invoice_unknown',
  // Only reached after a pay attempt, i.e. after the payout landed.
  'pay_refused_retry',
  'manual_review',
  'claimed_by_other_channel',
])

const ROZO_STATUSES_IMPLYING_PAYIN = new Set([
  'payment_payin_completed',
  'payment_payout_completed',
])

function derivePayinTruth(
  rozoPayment: any,
  coinbase: any,
  routerState: any,
): { confirmed: boolean; confirmedAt: string | null; via: string | null } {
  const confirmedAt = rozoPayment?.source?.confirmedAt ?? null
  if (confirmedAt) {
    return { confirmed: true, confirmedAt, via: 'rozo_payin' }
  }
  if (typeof rozoPayment?.status === 'string' && ROZO_STATUSES_IMPLYING_PAYIN.has(rozoPayment.status)) {
    return { confirmed: true, confirmedAt: null, via: 'rozo_payin' }
  }
  if (coinbase?.settled === true) {
    return { confirmed: true, confirmedAt: null, via: 'coinbase_settlement' }
  }
  if (typeof routerState?.status === 'string' && ROUTER_STATES_IMPLYING_PAYIN.has(routerState.status)) {
    return { confirmed: true, confirmedAt: routerState.paidAt ?? null, via: 'router_fulfillment' }
  }
  return { confirmed: false, confirmedAt: null, via: null }
}

const DECIMAL_RE = /^\d{1,18}(\.\d{1,18})?$/
const CURRENCY_RE = /^[A-Za-z0-9.]{1,16}$/
const SLUG_RE = /^[a-z0-9_]{1,64}$/

function safeDecimal(v: unknown): string | null {
  return typeof v === 'string' && DECIMAL_RE.test(v) ? v : null
}

function safeIso(v: unknown): string | null {
  return typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v)) ? v : null
}

/**
 * Whitelist Rozo's public amountMismatch for the checkout. Returns null unless
 * the direction and the amounts it needs are well-formed: the page builds a
 * sentence from these values, so anything that is not a plain decimal or a
 * short token symbol is dropped rather than passed on.
 */
export function pickAmountMismatch(m: any) {
  if (!m || typeof m !== 'object') return null
  if (m.direction !== 'underpay' && m.direction !== 'overpay') return null
  const expectedAmount = safeDecimal(m.expectedAmount)
  const receivedAmount = safeDecimal(m.receivedAmount)
  const currency = typeof m.currency === 'string' && CURRENCY_RE.test(m.currency) ? m.currency : null
  if (!expectedAmount || !receivedAmount || !currency) return null
  return {
    direction: m.direction as 'underpay' | 'overpay',
    expectedAmount,
    receivedAmount,
    remainingAmount: safeDecimal(m.remainingAmount),
    excessAmount: safeDecimal(m.excessAmount),
    currency,
    detectedAt: safeIso(m.detectedAt),
    updatedAt: safeIso(m.updatedAt),
    // Fail closed: anything but an explicit false counts as reviewed, so the
    // checkout never shows a top-up instruction on an order a human owns.
    reviewed: m.reviewed === false ? false : true,
    ...(typeof m.canTopUp === 'boolean' ? { canTopUp: m.canTopUp } : {}),
    ...(typeof m.topUpBlockedReason === 'string' && SLUG_RE.test(m.topUpBlockedReason)
      ? { topUpBlockedReason: m.topUpBlockedReason }
      : {}),
  }
}

/** Whitelist Rozo's public paymentHold ({ kind }) for the checkout. */
export function pickPaymentHold(h: any) {
  if (!h || typeof h !== 'object') return null
  if (typeof h.kind !== 'string' || !SLUG_RE.test(h.kind)) return null
  return { kind: h.kind }
}

const ZEC_PAYIN_STATES: ReadonlySet<string> = new Set([
  'awaiting',
  'seen',
  'confirming',
  'eligible',
  'underpaid',
  'late_review',
  'reorged',
  'expired',
])
const ZAT_RE = /^\d{1,20}$/
const REFUND_STATUSES: ReadonlySet<string> = new Set(['none', 'pending', 'sent', 'confirmed'])
const TX_HASH_RE = /^(0x)?[A-Za-z0-9]{32,128}$/
const PROVIDER_RE = /^[a-z0-9_]{1,32}$/

/**
 * Whitelist the custody ZEC status block (rozo-intents-api source.zec,
 * shared/zec-custody.ts ZecCustodyStatus). Exactly the contract keys, each
 * type-checked; null unless the whole block is well-formed, so the checkout
 * never renders progress from a partial or foreign shape. Confirmations may
 * go down after a reorg; they are relayed as given.
 */
export function pickZecCustodyStatus(z: any) {
  if (!z || typeof z !== 'object') return null
  if (z.rail !== 'zec_custody') return null
  // 1 below $110, 2 from $110, 3 from $3,200 payable (intents #1126/#1127, 2026-11-18).
  if (z.requiredConfirmations !== 1 && z.requiredConfirmations !== 2 && z.requiredConfirmations !== 3) return null
  if (!Number.isInteger(z.confirmations) || z.confirmations < 0 || z.confirmations > 1_000_000) return null
  if (typeof z.requiredZat !== 'string' || !ZAT_RE.test(z.requiredZat)) return null
  if (typeof z.receivedZat !== 'string' || !ZAT_RE.test(z.receivedZat)) return null
  if (typeof z.payinState !== 'string' || !ZEC_PAYIN_STATES.has(z.payinState)) return null
  const quoteExpiresAt = safeIso(z.quoteExpiresAt)
  if (!quoteExpiresAt) return null
  // Pay-in mode (shielded stage 1, 2026-11-01). Absent = transparent (rows
  // from before the field); any other value is a foreign shape.
  const receive = z.receive === undefined ? 'transparent' : z.receive
  if (receive !== 'shielded' && receive !== 'transparent') return null
  return {
    rail: 'zec_custody' as const,
    receive: receive as 'shielded' | 'transparent',
    requiredConfirmations: z.requiredConfirmations as 1 | 2 | 3,
    confirmations: z.confirmations as number,
    requiredZat: z.requiredZat as string,
    receivedZat: z.receivedZat as string,
    payinState: z.payinState as string,
    quoteExpiresAt,
  }
}

const SAT_RE = /^\d{1,20}$/
/** rozo-intents-api #1110 btc-custody-rail.ts KNOWN_STATES (no 'confirming'; unknown upstream states read as manual_review). */
const BTC_PAYIN_STATES: ReadonlySet<string> = new Set([
  'awaiting', 'seen', 'eligible', 'underpaid', 'late_review', 'manual_review', 'reorged', 'expired',
])

/**
 * Whitelist the on-chain BTC custody status block (rozo-intents-api
 * source.btc, chain 9000). Contract assumed isomorphic to the ZEC custody
 * block with sat in place of zat and a single confirmation tier, confirmed
 * against rozo-intents-api #1110 btcCustodyStatusFromOrder:
 * { rail: 'btc_custody', requiredConfirmations: 1, confirmations,
 *   requiredSat, receivedSat, payinState, quoteExpiresAt, txid }. Null unless the
 * whole block is well-formed and the order really is on-chain BTC, so a
 * Lightning order never carries it. Extra keys are dropped.
 */
export function pickBtcCustodyStatus(b: any, source?: any) {
  if (source !== undefined) {
    if (String(source?.chainId ?? '') !== '9000') return null
    if (String(source?.tokenSymbol ?? '').toUpperCase() !== 'BTC') return null
  }
  if (!b || typeof b !== 'object') return null
  if (b.rail !== 'btc_custody') return null
  if (b.requiredConfirmations !== 1) return null
  if (!Number.isInteger(b.confirmations) || b.confirmations < 0 || b.confirmations > 1_000_000) return null
  if (typeof b.requiredSat !== 'string' || !SAT_RE.test(b.requiredSat)) return null
  if (typeof b.receivedSat !== 'string' || !SAT_RE.test(b.receivedSat)) return null
  if (typeof b.payinState !== 'string' || !BTC_PAYIN_STATES.has(b.payinState)) return null
  const quoteExpiresAt = safeIso(b.quoteExpiresAt)
  if (!quoteExpiresAt) return null
  // txid: the settling transaction (64 hex) or null; anything else is dropped
  // as null rather than discarding the whole block.
  const txid = typeof b.txid === 'string' && /^[0-9a-f]{64}$/.test(b.txid) ? b.txid : null
  return {
    rail: 'btc_custody' as const,
    requiredConfirmations: 1 as const,
    confirmations: b.confirmations as number,
    requiredSat: b.requiredSat as string,
    receivedSat: b.receivedSat as string,
    payinState: b.payinState as string,
    quoteExpiresAt,
    txid,
  }
}

/** ZIP-321 payment URI of a shielded ZEC order (rozo-intents-api source.paymentUri), or null. */
export function pickZecPaymentUri(source: any): string | null {
  const u = source?.paymentUri
  if (typeof u !== 'string' || !u.startsWith('zcash:') || u.length > 512) return null
  return pickZecCustodyStatus(source?.zec)?.receive === 'shielded' ? u : null
}

// bech32 BOLT11: ln + network prefix + amount, up to a few KB.
const LN_INVOICE_RE = /^ln[a-z0-9]{20,4096}$/i

export function pickRozoCallerSafe(rp: any) {
  if (!rp) return null
  return {
    id: rp.id,
    status: rp.status,
    orderId: rp.orderId,
    createdAt: rp.createdAt,
    expiresAt: rp.expiresAt,
    paymentLink: rp.paymentLink,
    // Lightning orders: the BOLT11 the payer must pay, so a reopened /btc/<id>
    // page can show the same QR again. Public already (create-invoice echoes
    // it in `raw`); relayed only for an unpaid Lightning order.
    ...(rp.status === 'payment_unpaid' &&
    rp.source?.chainId === 'lightning' &&
    typeof rp.lnInvoice === 'string' &&
    LN_INVOICE_RE.test(rp.lnInvoice)
      ? { lnInvoice: rp.lnInvoice }
      : {}),
    // Native orders: end of the price lock (expiresAt is when the order closes).
    ...(safeIso(rp.quoteExpiresAt) ? { quoteExpiresAt: safeIso(rp.quoteExpiresAt) } : {}),
    // Resolved rail ('near', 'rozo', ...). The checkout picks the ZEC card by it.
    ...(typeof rp.provider === 'string' && PROVIDER_RE.test(rp.provider) ? { provider: rp.provider } : {}),
    // Refund progress of a bounced / refunded order (rozo-intents-api
    // refundStatusForPayment). The checkout already reads both; they were
    // never relayed before, so refund progress never reached the page.
    ...(typeof rp.refundStatus === 'string' && REFUND_STATUSES.has(rp.refundStatus)
      ? { refundStatus: rp.refundStatus }
      : {}),
    ...(typeof rp.refundTxHash === 'string' && TX_HASH_RE.test(rp.refundTxHash)
      ? { refundTxHash: rp.refundTxHash }
      : {}),
    // Rozo's sweep found money on one of this unpaid order's addresses (e.g.
    // the address a coin switch retired, paid on another chain). Booleans and
    // a chain name only; the checkout says "earlier payment received, do not
    // pay again". Absent on older Rozo deploys.
    ...(rp.earlierPayment && rp.earlierPayment.detected === true
      ? {
          earlierPayment: {
            detected: true,
            chainId: typeof rp.earlierPayment.chainId === 'string' ? rp.earlierPayment.chainId : null,
            chainName: typeof rp.earlierPayment.chainName === 'string' ? rp.earlierPayment.chainName : null,
            // Rozo saw the earlier payment but it is still confirming on chain.
            // Relayed only when strictly `true`; absent in every other case so
            // the response stays byte-identical for older Rozo deploys.
            ...(rp.earlierPayment.confirming === true ? { confirming: true } : {}),
          },
        }
      : {}),
    // Amount mismatch (underpay / overpay) on an unpaid order, already trimmed
    // by Rozo's toPublicAmountMismatch(). Re-whitelisted here field by field so
    // an unknown or malformed key never reaches the checkout. `canTopUp` is
    // only relayed when it is a real boolean; the checkout treats an absent
    // value as "no top-up instruction". Absent on older Rozo deploys.
    ...(() => {
      const m = pickAmountMismatch(rp.amountMismatch)
      return m ? { amountMismatch: m } : {}
    })(),
    // Manual hold (e.g. two different tokens landed on one order). Only the
    // kind is relayed; the checkout says "we are checking, do not send more".
    ...(() => {
      const h = pickPaymentHold(rp.paymentHold)
      return h ? { paymentHold: h } : {}
    })(),
    source: rp.source
      ? {
          // Current pay-in chain and deposit address. An unpaid Coinbase order
          // is rotated in place when the payer picks another chain in another
          // tab; the checkout compares these with what it shows and asks for a
          // refresh instead of leaving a stale address on screen. Both are
          // already public on the Rozo payment page for this id.
          chainId: rp.source.chainId ?? null,
          tokenSymbol: rp.source.tokenSymbol ?? null,
          receiverAddress: rp.source.receiverAddress ?? null,
          amount: rp.source.amount,
          amountReceived: rp.source.amountReceived,
          txHash: rp.source.txHash,
          confirmedAt: rp.source.confirmedAt,
          ...(safeDecimal(rp.source.minAcceptedAmount)
            ? { minAcceptedAmount: safeDecimal(rp.source.minAcceptedAmount) }
            : {}),
          ...(() => {
            const zec = pickZecCustodyStatus(rp.source.zec)
            return zec ? { zec } : {}
          })(),
          ...(() => {
            const paymentUri = pickZecPaymentUri(rp.source)
            return paymentUri ? { paymentUri } : {}
          })(),
          // On-chain BTC (chain 9000) custody progress; never on Lightning rows.
          ...(() => {
            const btc = pickBtcCustodyStatus(rp.source.btc, rp.source)
            return btc ? { btc } : {}
          })(),
        }
      : null,
    destination: rp.destination
      ? {
          amount: rp.destination.amount,
          txHash: rp.destination.txHash,
          confirmedAt: rp.destination.confirmedAt,
        }
      : null,
  }
}

export function pickCoinbaseCallerSafe(cp: any) {
  if (!cp) return null
  if (typeof cp.paymentSessionId === 'string') {
    return {
      protocolVersion: 'v3',
      id: cp.paymentSessionId,
      status: cp.status,
      fiat: {
        amount: cp.amount,
        currency: cp.asset,
      },
      maxAmount: cp.amount,
      usageCount: null,
      maxUsage: null,
      preApprovalExpiry: cp.expiresAt,
      merchant: cp.customerDisplay?.merchantName
        ? { name: cp.customerDisplay.merchantName }
        : null,
      settled: cp.status === 'PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED',
    }
  }
  return {
    protocolVersion: 'v1',
    id: cp.id,
    status: cp.status,
    fiat: cp.fiat,
    maxAmount: cp.maxAmount,
    usageCount: cp.usageCount,
    maxUsage: cp.maxUsage,
    preApprovalExpiry: cp.preApprovalExpiry,
    merchant: cp.merchant?.name ? { name: cp.merchant.name } : null,
    settled: typeof cp.usageCount === 'number' && cp.usageCount >= (cp.maxUsage ?? 1),
  }
}

// Stripe Crypto status (design §11). Reconciles an in-flight record against
// Stripe's live session state BEFORE reporting, so a settlement whose webhook
// request died mid-flight (or whose pay-invoice answer was ambiguous) still
// reaches `paid` / an honest terminal state through this read path.
async function stripeInvoiceStatus(
  env: Env,
  invoiceKey: string,
  rozoId: string | null,
  prefetchedRozo: any | null,
): Promise<Response> {
  let reconcile: unknown = null
  try {
    reconcile = await reconcileStripeRecordWithProvider(env, invoiceKey, new Date())
  } catch {
    // Reconciliation is best-effort; the status read below must never fail
    // because the provider check did.
    reconcile = { checked: false, reason: 'reconcile_threw' }
  }
  const stripeRec = await loadStripeRecordForStatus(env, invoiceKey)
  let rozoPayment: any = prefetchedRozo
  const rid = rozoId ?? stripeRec?.rozoPaymentId ?? null
  if (!rozoPayment && rid) rozoPayment = await fetchRozoPaymentById(env, rid)
  if (!stripeRec && !rozoPayment) {
    return json(404, {
      ok: false,
      error: 'no Stripe fulfillment record or Rozo payment found',
      provider: 'stripe_crypto',
    })
  }
  const stripeRouterState = pickStripeRouterStateSafe(stripeRec)
  const stripeRozo = pickRozoCallerSafe(rozoPayment)
  return json(200, {
    ok: true,
    provider: 'stripe_crypto',
    invoiceKey,
    rozo_payment_id: rid,
    // Stripe orders never carry a Coinbase object; the key is present and
    // null so a caller can tell "no Coinbase side" from "field missing".
    coinbase: null,
    payin: derivePayinTruth(stripeRozo, null, stripeRouterState),
    routerState: stripeRouterState,
    rozoPayment: stripeRozo,
    reconcile,
  })
}

export async function handleInvoiceStatus(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') {
    return json(405, { error: 'Method not allowed' })
  }

  const url = new URL(request.url)
  let plId = url.searchParams.get('payment_id') ?? url.searchParams.get('pl') ?? null
  let rozoId =
    url.searchParams.get('rozo_payment_id') ?? url.searchParams.get('id') ?? null

  // Stripe Crypto branch (design §11). Accepts invoice_key=cpis_*, or a
  // payment_id/pl that is a cpis_ session id or a stripe_crypto_ orderId.
  const invoiceKeyParam = url.searchParams.get('invoice_key')
  // Accepted spellings of a Stripe key: cpis_*, stripe_crypto_cpis_* (the Rozo
  // orderId) and stripe:<either> (what some callers prefix the provider with).
  if (plId && plId.startsWith('stripe:')) plId = plId.slice('stripe:'.length)
  const stripeKeyCandidate =
    invoiceKeyParam ??
    (plId && (plId.startsWith('cpis_') || isStripeOrderId(plId)) ? plId : null)
  if (stripeKeyCandidate) {
    const invoiceKey = isStripeOrderId(stripeKeyCandidate)
      ? invoiceKeyFromOrderId(stripeKeyCandidate)
      : stripeKeyCandidate
    return stripeInvoiceStatus(env, invoiceKey, rozoId, null)
  }

  // Accept payment_id with a uuid value (some callers will paste the
  // Rozo payment id into payment_id without knowing the convention).
  if (plId && !isCoinbasePaymentId(plId) && /^[0-9a-f-]{36}$/i.test(plId)) {
    rozoId = plId
    plId = null
  }

  if (!plId && !rozoId) {
    return json(400, {
      error: 'provide payment_id=<pl_* or paymentSession_*> (Coinbase), invoice_key=cpis_* (Stripe), or rozo_payment_id=<uuid>',
    })
  }

  // Query the authoritative upstream for whichever id was given.
  // We do NOT cross-query the other upstream by default — caller is asking
  // a specific question, give them that answer.
  let coinbase: any = null
  let rozo: any = null

  // Internal test invoices have no Coinbase link behind them.
  const explicitCoinbaseId = plId && !isTestPaymentId(plId) ? plId : null
  if (explicitCoinbaseId && rozoId) {
    // Both ids are known and neither read depends on the other, so run them
    // concurrently (each costs a full upstream round trip). Both helpers map
    // every failure to null, so one side missing still yields the partial
    // 200 below, exactly as the serial reads did.
    ;[coinbase, rozo] = await Promise.all([
      fetchCoinbasePayment(explicitCoinbaseId),
      fetchRozoPaymentById(env, rozoId),
    ])
  } else if (explicitCoinbaseId) {
    // Only a Coinbase id: also find the Rozo order filed under this link
    // (orderId = link id, the same slot scan existing-order and create-invoice
    // use). The checkout's reopen path (/btc/<id>) asks exactly this, and
    // before 2026-10-15 it got rozoPayment: null for a link whose Lightning
    // order was still payable, so the page fell back to the chooser (no QR).
    // Read only, concurrent with the Coinbase read, under existing-order's
    // per-IP / per-link budget (this endpoint is public); over budget, a
    // failed or a timed-out scan leaves the answer as it was.
    const scan = (async () => {
      const budget = await lookupBudget(request, env, explicitCoinbaseId)
      if (!budget.ok) return null
      const found = await findExistingOrder(
        env,
        { provider: 'coinbase', linkId: explicitCoinbaseId },
        { timeoutMs: STATUS_ORDER_LOOKUP_TIMEOUT_MS },
      )
      return found.kind === 'found' && typeof found.summary.rozoPaymentId === 'string'
        ? found.summary.rozoPaymentId
        : null
    })().catch(() => null)
    let foundId: string | null
    ;[coinbase, foundId] = await Promise.all([fetchCoinbasePayment(explicitCoinbaseId), scan])
    if (foundId) {
      rozo = await withTimeout(fetchRozoPaymentById(env, foundId), STATUS_ORDER_READ_TIMEOUT_MS)
      if (rozo?.id === foundId) rozoId = foundId
      else rozo = null
    }
  } else if (rozoId) {
    // Only the Rozo id: the Coinbase id is derived from its orderId below,
    // so these reads stay serial.
    rozo = await fetchRozoPaymentById(env, rozoId)
  }
  if (rozoId) {
    // A Rozo payment whose orderId is a Stripe order belongs to the Stripe
    // branch: the checkout UI polls by rozo_payment_id, and without this it
    // never saw routerState (nor triggered reconciliation) for Stripe orders.
    if (isStripeOrderId(rozo?.orderId)) {
      return stripeInvoiceStatus(env, invoiceKeyFromOrderId(rozo.orderId), rozoId, rozo)
    }
    // If Rozo lookup returned a Coinbase orderId, surface
    // the corresponding Coinbase state too (caller may want both).
    const inferredPl =
      typeof rozo?.orderId === 'string' ? baseLinkIdOf(rozo.orderId) : rozo?.orderId
    if (typeof inferredPl === 'string' && isCoinbasePaymentId(inferredPl) && !coinbase) {
      plId = inferredPl
      coinbase = await fetchCoinbasePayment(plId)
    } else if (!plId && isTestPaymentId(inferredPl)) {
      plId = inferredPl as string
    }
  }

  // Router-side KV state, keyed by pl_id.
  let rec: FulfillmentRecord | null = null
  if (plId) rec = await loadRecord(env, plId)

  if (!coinbase && !rozo && !rec) {
    return json(404, {
      error: 'not found in Coinbase, Rozo, or router KV',
      plId,
      rozoId,
    })
  }

  const callerCoinbase = pickCoinbaseCallerSafe(coinbase)
  const callerRozo = pickRozoCallerSafe(rozo)
  const callerRouterState = rec
    ? {
        status: rec.status,
        paidAt: rec.paidAt,
        invoiceAmountAtomic: rec.invoiceAmountAtomic,
        funderBalanceAtomic: rec.funderBalanceAtomic,
        failureReason: rec.failureReason,
      }
    : null

  return json(200, {
    ok: true,
    pl_id: plId,
    rozo_payment_id: rozoId ?? rozo?.id ?? null,
    payin: derivePayinTruth(callerRozo, callerCoinbase, callerRouterState),
    routerState: callerRouterState,
    coinbase: callerCoinbase,
    rozoPayment: callerRozo,
  })
}

// ── Merchant settlement proof (checkout feedback eligibility) ───────────────
//
// "Settled" here means the merchant's own invoice was paid, not that Rozo
// received the payin. Rules (ainative todos/20261003-checkout-post-success-
// feedback.zh.md):
//   - Coinbase v3 payment session: ONLY PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED.
//     Authorization accepted/pending is not settlement, and a router `paid`
//     record does not override a live v3 status that says otherwise.
//   - Coinbase v1 payment link (legacy): the link's usage reached maxUsage, or
//     the router's own fulfillment record is terminal `paid`.
//   - Stripe Crypto: the router's Stripe fulfillment record is `paid`.
//   - Internal rozotest_ ids: settled only once the router record is
//     `test_settled` (the real bridge payout landed; the merchant invoice is
//     never paid). Unknown shapes: never settled (fail closed).
export interface MerchantSettlement {
  found: boolean
  settled: boolean
  // Machine label of the proof that was checked, e.g.
  // coinbase_v3:PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED or router:paid.
  status: string
  merchant: string | null
  // True for an internal rozotest_ order. Feedback for it is stored with
  // is_test=1 and printed instead of being sent to Feishu.
  isTest?: boolean
}

export async function resolveMerchantSettlement(env: Env, rozoId: string): Promise<MerchantSettlement> {
  const rozo = await fetchRozoPaymentById(env, rozoId)
  if (!rozo) return { found: false, settled: false, status: 'rozo:not_found', merchant: null }
  const orderId = typeof rozo.orderId === 'string' ? rozo.orderId : null
  if (!orderId) return { found: true, settled: false, status: 'rozo:no_order', merchant: null }

  if (isStripeOrderId(orderId)) {
    const rec = await loadStripeRecordForStatus(env, invoiceKeyFromOrderId(orderId))
    const status = rec?.status ?? 'missing'
    return { found: true, settled: status === 'paid', status: `stripe_router:${status}`, merchant: null }
  }

  const plId = baseLinkIdOf(orderId)
  // Test orders (real payin + real bridge payout, merchant side skipped): the
  // router's own terminal `test_settled` record is the settlement proof.
  if (typeof plId === 'string' && isTestPaymentId(plId)) {
    const rec = await loadRecord(env, plId)
    const status = rec?.status ?? 'missing'
    return { found: true, settled: status === 'test_settled', status: `test:${status}`, merchant: TEST_MERCHANT_NAME, isTest: true }
  }
  if (typeof plId !== 'string' || !isCoinbasePaymentId(plId) || containsTestPaymentId(plId)) {
    return { found: true, settled: false, status: 'unsupported_order', merchant: null }
  }
  const cb = pickCoinbaseCallerSafe(await fetchCoinbasePayment(plId))
  const merchant = cb?.merchant?.name ?? null
  if (isPaymentSessionId(plId)) {
    // v3: the live Coinbase status is the only acceptable proof.
    const status = typeof cb?.status === 'string' ? cb.status : 'unknown'
    return {
      found: true,
      settled: status === 'PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED',
      status: `coinbase_v3:${status}`,
      merchant,
    }
  }
  if (cb?.settled === true) return { found: true, settled: true, status: 'coinbase_v1:settled', merchant }
  const rec = await loadRecord(env, plId)
  if (rec?.status === 'paid') return { found: true, settled: true, status: 'router:paid', merchant }
  return { found: true, settled: false, status: `router:${rec?.status ?? 'missing'}`, merchant }
}

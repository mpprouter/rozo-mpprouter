// POST /admin/coinbase-approved-repay: pay ONE founder-approved stuck Coinbase
// invoice through the execution gate, with the original order's funder and
// rozo_payment_id, in one call.
//
// Why: after the founder approved a stuck bill, recovery used to need his own
// PAYINVOICE_ADMIN_SECRET twice (clear the gate, then call the signer by hand,
// 2026-12-13 ec689bc6). This endpoint does both under a separate credential
// that grants nothing else. Design: ainative
// docs/design/20261214-stuck-invoice-auto-repay.zh.md section 5 A2.
//
// Off unless APPROVED_REPAY_ENABLED="true" AND APPROVED_REPAY_SECRET is set
// (and differs from every other admin secret). Off answers 404.
//
// Money rules (all fail closed):
//   - The gate is never released here. The current holder is replaced by a
//     fresh `approved-repay:<uuid>` holder in ONE DO CAS that compares the
//     holder id AND its acquisition time (`at`). A replayed webhook re-takes
//     the gate under the same id with a new `at`, so the id alone never binds.
//   - The holder being replaced must have a DEFINITE recorded answer bound to
//     that same (holder, at): a 4xx refusal, or an allowlisted `signed:false`
//     refusal (isSignerOrderUnreadable / isSignerNotPaidOutYet), or, for a
//     previous approved re-pay holder, its own gate phase `preparing` or
//     `answered` with outcome refused / not_sent. Anything else (no answer,
//     5xx, timeout, sweep timeout to manual_review, a record written before
//     the gate fields existed) is an UNKNOWN outcome: refused unless the
//     request carries the founder's per-order acceptance of that risk, the
//     holder is older than APPROVED_REPAY_UNKNOWN_MIN_AGE_MS, AND the request
//     also carries the founder's own admin secret (header x-admin-secret,
//     PAYINVOICE_ADMIN_SECRET, same check as /admin/coinbase-exec-gate/clear).
//     The scoped re-pay secret alone can never pass an unknown outcome
//     (founder 2026-12-14). Unset admin secret → that branch is impossible.
//   - The attempt phase lives in the gate value itself. The holder must CAS
//     preparing → sent before it sends, so a holder that was replaced can
//     never send afterwards.
//   - Immediately before the signer call: record still parked, claim still
//     the crypto claim of this link, checkout not paused, Coinbase explicitly
//     unsettled (v3 PAYMENT_SESSION_STATUS_CREATED / v1 usageCount < maxUsage)
//     with the recorded amount and at least 10 minutes left.
//   - Pays with callAgentApiPayInvoice (the normal settle call) with the
//     funder the router recorded, which must equal the order's payout
//     destination and the funder resolvePayingFunder picks now, plus the
//     order's rozo_payment_id. Never the order-less /admin/pay-invoice path.
//   - KV (the fulfillment record) is evidence only. No new record status: the
//     record stays manual_review / failed_pay_invoice until `paid`. A lost or
//     stale KV write can only make a record ineligible, never payable again.
//   - A sent request without a recorded answer is unknown; never resent.
//
// Post-payment confirmation: coinbase-sweep.ts confirmApprovedRepay, keyed on
// the gate holder prefix in the DO.

import type { Env } from '../index'
import { casRead, casUpdate } from './stripe-atomic'
import { getBaseUsdcBalance } from '../utils/base-usdc-balance'
import {
  coinbaseExplicitlyUnsettled,
  handOverCoinbaseExecGate,
  readCoinbaseExecGate,
  updateOwnCoinbaseExecGate,
  type ApprovedRepayState,
  type ExecGateHolder,
} from './coinbase-exec-gate'
import {
  type FulfillmentRecord,
  callAgentApiPayInvoice,
  deliveredReportEnabled,
  deliveredReportStillPending,
  isCoinbasePaymentId,
  loadRecord,
  payInvoiceCaptured,
  payInvoiceRefusedBeforeSend,
  reportDeliveredToRozo,
  saveRecordGuarded,
  sendInvoiceFailureAlert,
  verifyCoinbaseOrderBinding,
} from './webhook'
import { readInvoiceClaim } from './invoice-claim'
import { checkoutDeliveryPaused } from './checkout-control'
import { coinbaseDailyCapAtomic, releaseDailySpend, reserveDailySpend } from './stripe-fulfillment'
import {
  fetchCoinbasePayment as fetchCoinbaseInvoicePayload,
  normalizeCoinbasePayment,
} from './invoice-provider'
import {
  FUNDER_ALPHA_KIND,
  coinbaseOrderKind,
  funderTiersEnabled,
  isSignerNotPaidOutYet,
  isSignerOrderUnreadable,
  resolvePayingFunder,
  sameEvmAddress,
} from '../funder-address'
import { readPaymentStatus } from './existing-order'
import { containsTestPaymentId } from './native-sources'
import { timingSafeEqualStr } from '../utils/timing-safe'

// ── Numbers (agent-proposed, changeable; design section 8) ──────────────────
/** Largest invoice this entry point pays: the T2 range ceiling, 210 USD. */
export const APPROVED_REPAY_MAX_ATOMIC = 210_000_000n
/** At most this many approved re-pays SENT per UTC day. */
export const APPROVED_REPAY_DAILY_MAX_COUNT = 3
/** At most this much paid through this entry point per UTC day (2 x 210 USD). */
export const APPROVED_REPAY_DAILY_MAX_ATOMIC = 420_000_000n
/** The Coinbase invoice must have at least this long left before we sign. */
export const APPROVED_REPAY_MIN_REMAINING_MS = 10 * 60 * 1000
/** An unknown-outcome holder must be at least this old (plus founder acceptance). */
export const APPROVED_REPAY_UNKNOWN_MIN_AGE_MS = 60 * 60 * 1000
/** Minimum length of the dedicated credential. */
export const APPROVED_REPAY_SECRET_MIN_CHARS = 32

export const APPROVED_REPAY_HOLDER_PREFIX = 'approved-repay:'
export const APPROVED_REPAY_HOLDER_RE = /^approved-repay:[0-9a-f-]{36}$/
const PARKED = new Set(['manual_review', 'failed_pay_invoice'])
const COINBASE_READ_TIMEOUT_MS = 5000

const CREDENTIAL_NAME_RE = /SECRET|TOKEN|KEY|PASSWORD|PASS\b/i

export function isApprovedRepayHolder(holder: string | null | undefined): boolean {
  return typeof holder === 'string' && APPROVED_REPAY_HOLDER_RE.test(holder)
}

/**
 * The feature switch. On only when explicitly enabled AND the dedicated secret
 * is set, long enough, and not equal to any other admin secret (so it can
 * never double as, or be confused with, a broader credential).
 */
export function approvedRepayEnabled(env: Env): boolean {
  if (env.APPROVED_REPAY_ENABLED !== 'true') return false
  const s = env.APPROVED_REPAY_SECRET
  if (typeof s !== 'string' || s.length < APPROVED_REPAY_SECRET_MIN_CHARS) return false
  // Equal to ANY other credential-like binding (secret, token, key, password)
  // → off, so the re-pay secret can never also open another endpoint
  // (PAYINVOICE_ADMIN_SECRET, ADMIN_TOKEN, CHECKOUT_CONTROL_SECRET,
  // REFUND_EXECUTOR_TOKEN, UPI_INTERNAL_KEY, ...), now or when one is added.
  for (const [name, other] of Object.entries(env as unknown as Record<string, unknown>)) {
    if (name === 'APPROVED_REPAY_SECRET' || !CREDENTIAL_NAME_RE.test(name)) continue
    if (typeof other === 'string' && other.trim() === s.trim()) return false
  }
  return true
}

function json(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } })
}

/** A signer answer that proves nothing was signed (4xx, or an allowlisted signed:false code). */
export function signerAnswerDefinitelyUnsigned(status: unknown, body: unknown): boolean {
  if (typeof status !== 'number') return false
  // Any sign of a signature (signed:true, or a collector the signer reports
  // having signed for) makes the answer unknown, whatever the status.
  if (bodyShowsSignature(body)) return false
  return payInvoiceRefusedBeforeSend(status) || isSignerOrderUnreadable(status, body) || isSignerNotPaidOutYet(status, body)
}

function bodyShowsSignature(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false
  const b = body as Record<string, unknown>
  return b.signed === true || (b.signed_collector !== undefined && b.signed_collector !== null)
}

// Settle-path events that carry a signer answer bound to a gate acquisition.
const SETTLE_ANSWER_KINDS = new Set([
  'pay_invoice_failed',
  'pay_invoice_unknown',
  'pay_invoice_order_unreadable',
  'pay_invoice_not_paid_out_yet',
])

export type HolderOutcome = 'definite' | 'unknown'

/**
 * Whether the CURRENT gate holder's attempt ended with a definite "nothing was
 * signed" answer. Only evidence bound to both the holder id and the gate's
 * `at` counts. Any contradicting or missing evidence → unknown.
 */
export function currentHolderOutcome(gate: ExecGateHolder, rec: FulfillmentRecord): HolderOutcome {
  if (isApprovedRepayHolder(gate.holder)) {
    // Authoritative: the phase in the gate value itself (DO, strongly consistent).
    const r = gate.repay
    if (!r) return 'unknown'
    if (r.phase === 'preparing') return 'definite' // must CAS to `sent` first; our handover makes that fail
    if (r.phase === 'answered' && (r.outcome === 'refused' || r.outcome === 'not_sent')) return 'definite'
    return 'unknown'
  }
  let definite = false
  for (const e of rec.events ?? []) {
    if (!SETTLE_ANSWER_KINDS.has(e.kind)) continue
    const d = (e.detail ?? {}) as Record<string, unknown>
    if (d.gate_holder !== gate.holder || d.gate_at !== gate.at) continue
    // pay_invoice_failed / pay_invoice_unknown carry the full signer body. The
    // step-back kinds carry only status + code; settle wrote them only for an
    // answer that already passed the allowlist predicate (signed:false).
    // pay_invoice_unknown counts as definite only for an allowlisted
    // signed:false answer (e.g. 503 ORDER_UNREADABLE on the legacy path);
    // 5xx without it, transport errors and timeouts stay unknown.
    const body = e.kind === 'pay_invoice_failed' || e.kind === 'pay_invoice_unknown' ? d.body : { signed: false, code: d.code }
    // A signature marker anywhere in the recorded detail → unknown.
    if (bodyShowsSignature(d) || bodyShowsSignature(d.body)) return 'unknown'
    if (!signerAnswerDefinitelyUnsigned(d.status, body)) return 'unknown'
    definite = true
  }
  return definite ? 'definite' : 'unknown'
}

// ── Daily ledger for this entry point (DO, atomic) ──────────────────────────

export function approvedRepayDailyKey(now: Date): string {
  return `approved-repay-daily:v1:${now.toISOString().slice(0, 10)}`
}

// A corrupt or unrecognized ledger value reads as "cap used up" (fail closed).
function parseDaily(raw: string | null): { count: number; atomic: bigint } {
  if (!raw) return { count: 0, atomic: 0n }
  try {
    const v = JSON.parse(raw)
    if (v && Number.isInteger(v.count) && v.count >= 0 && typeof v.atomic === 'string' && /^\d{1,20}$/.test(v.atomic)) {
      return { count: v.count, atomic: BigInt(v.atomic) }
    }
  } catch {
    /* fall through */
  }
  return { count: APPROVED_REPAY_DAILY_MAX_COUNT, atomic: APPROVED_REPAY_DAILY_MAX_ATOMIC }
}

async function reserveApprovedRepayDaily(env: Env, now: Date, amount: bigint): Promise<boolean> {
  return casUpdate<boolean>(env, approvedRepayDailyKey(now), (raw) => {
    const cur = parseDaily(raw)
    if (cur.count + 1 > APPROVED_REPAY_DAILY_MAX_COUNT || cur.atomic + amount > APPROVED_REPAY_DAILY_MAX_ATOMIC) {
      return { op: 'noop', result: false }
    }
    return { op: 'set', value: JSON.stringify({ count: cur.count + 1, atomic: (cur.atomic + amount).toString() }), result: true }
  })
}

async function releaseApprovedRepayDaily(env: Env, now: Date, amount: bigint): Promise<void> {
  await casUpdate<null>(env, approvedRepayDailyKey(now), (raw) => {
    const cur = parseDaily(raw)
    const count = Math.max(0, cur.count - 1)
    const atomic = cur.atomic - amount < 0n ? 0n : cur.atomic - amount
    return { op: 'set', value: JSON.stringify({ count, atomic: atomic.toString() }), result: null }
  }).catch(() => undefined)
}

// ── Coinbase re-read ────────────────────────────────────────────────────────

export async function coinbaseRepayable(
  plId: string,
  expectedAtomic: bigint,
  now: number = Date.now(),
): Promise<{ ok: true; status: string; validBeforeMs: number } | { ok: false; reason: string }> {
  let raw: any
  try {
    raw = await fetchCoinbaseInvoicePayload(plId, AbortSignal.timeout(COINBASE_READ_TIMEOUT_MS))
  } catch {
    return { ok: false, reason: 'Coinbase unreadable' }
  }
  const unsettled = coinbaseExplicitlyUnsettled(raw)
  if (!unsettled) return { ok: false, reason: `Coinbase not explicitly unsettled (${typeof raw?.status === 'string' ? raw.status : 'unknown'})` }
  let inv
  try {
    inv = await normalizeCoinbasePayment(raw, now)
  } catch {
    return { ok: false, reason: 'Coinbase payload not recognized' }
  }
  if (inv.invoiceKey !== plId) return { ok: false, reason: 'Coinbase id mismatch' }
  if (!inv.payable) return { ok: false, reason: `Coinbase not payable: ${inv.payableReason ?? 'unknown'}` }
  if (inv.stablecoinAmountAtomic !== expectedAtomic.toString()) return { ok: false, reason: 'Coinbase amount differs from the recorded invoice amount' }
  const exp = inv.validBefore ? Date.parse(inv.validBefore) : NaN
  if (!Number.isFinite(exp) || exp - now < APPROVED_REPAY_MIN_REMAINING_MS) {
    return { ok: false, reason: 'Coinbase invoice expires in less than 10 minutes (or expiry unreadable)' }
  }
  return { ok: true, status: unsettled, validBeforeMs: exp }
}

// ── Request parsing ─────────────────────────────────────────────────────────

const ATOMIC_RE = /^[1-9]\d{0,15}$/
function str(v: unknown, min: number, max: number): string | null {
  if (typeof v !== 'string') return null
  const t = v.trim()
  return t.length >= min && t.length <= max ? t : null
}

export interface RepayRequest {
  plId: string
  rozoPaymentId: string
  expectedHolder: string
  expectedHolderAt: string
  expectedAmountAtomic: bigint
  approval: { by: string; ref: string }
  acceptUnknown: { by: string; ref: string } | null
  // Set ONLY by the HTTP handler from the x-admin-secret header (never from
  // the body): true when it matched PAYINVOICE_ADMIN_SECRET in constant time.
  // Consulted only on the unknown-outcome branch; ignored everywhere else.
  founderAdminVerified: boolean
  // Read-only preview: runs every check up to the first Coinbase read with the
  // CURRENT gate holder, writes nothing, sends nothing. Returns the holder,
  // its `at` and the outcome class so the founder's approval can name them.
  dryRun: boolean
}

export function parseRequest(body: any): RepayRequest | string {
  if (!body || typeof body !== 'object') return 'expected a JSON object'
  const plId = str(body.plId, 1, 200)
  if (!plId || !isCoinbasePaymentId(plId)) return 'plId must be a pl_* or paymentSession_* id'
  const rozoPaymentId = str(body.rozoPaymentId, 8, 100)
  if (!rozoPaymentId) return 'rozoPaymentId is required (the order the founder approved)'
  if (body.dryRun === true) {
    const amt = typeof body.expectedAmountAtomic === 'string' && ATOMIC_RE.test(body.expectedAmountAtomic) ? BigInt(body.expectedAmountAtomic) : 0n
    return { plId, rozoPaymentId, expectedHolder: '', expectedHolderAt: '', expectedAmountAtomic: amt, approval: { by: '', ref: '' }, acceptUnknown: null, founderAdminVerified: false, dryRun: true }
  }
  const expectedHolder = str(body.expectedHolder, 1, 200)
  const expectedHolderAt = str(body.expectedHolderAt, 10, 40)
  if (!expectedHolder || !expectedHolderAt) return 'expectedHolder and expectedHolderAt are required (the gate holder you verified)'
  const amt = typeof body.expectedAmountAtomic === 'string' ? body.expectedAmountAtomic : ''
  if (!ATOMIC_RE.test(amt)) return 'expectedAmountAtomic must be a positive integer string (USDC atomic)'
  const a = body.approval
  const approval = a && typeof a === 'object' ? { by: str(a.by, 1, 100), ref: str(a.ref, 8, 500) } : null
  if (!approval || !approval.by || !approval.ref) return 'approval.by and approval.ref (8-500 chars, where the founder approved this order) are required'
  let acceptUnknown: RepayRequest['acceptUnknown'] = null
  const u = body.acceptUnknownOutcome
  if (u !== undefined && u !== null) {
    if (typeof u !== 'object') return 'acceptUnknownOutcome must be an object'
    const by = str(u.by, 1, 100)
    const ref = str(u.ref, 8, 500)
    // Per-order: the acceptance names exactly this invoice, order and holder.
    if (!by || !ref || u.plId !== plId || u.rozoPaymentId !== rozoPaymentId || u.holder !== expectedHolder || u.holderAt !== expectedHolderAt) {
      return 'acceptUnknownOutcome must carry by, ref and the same plId, rozoPaymentId, holder and holderAt'
    }
    acceptUnknown = { by, ref }
  }
  return {
    plId,
    rozoPaymentId,
    expectedHolder,
    expectedHolderAt,
    expectedAmountAtomic: BigInt(amt),
    approval: { by: approval.by, ref: approval.ref },
    acceptUnknown,
    founderAdminVerified: false,
    dryRun: false,
  }
}

// ── Handler ─────────────────────────────────────────────────────────────────

export async function handleApprovedRepay(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  if (!approvedRepayEnabled(env)) return json(404, { error: 'approved re-pay is disabled' })
  if (request.method !== 'POST') return json(405, { error: 'Method not allowed' })
  const caller = request.headers.get('x-approved-repay-secret')?.trim()
  if (!caller || !timingSafeEqualStr(caller, env.APPROVED_REPAY_SECRET)) return json(401, { error: 'Unauthorized' })

  let body: any
  try {
    body = await request.json()
  } catch {
    return json(400, { error: 'invalid JSON body' })
  }
  const req = parseRequest(body)
  if (typeof req === 'string') return json(400, { error: req })
  // Pure request-level check, decided before any state is read or written.
  // Only the unknown-outcome branch consults it; on every other path a
  // missing or wrong header changes nothing (no extra oracle).
  req.founderAdminVerified = founderAdminSecretValid(request, env)
  // waitUntil keeps the work alive only for a short grace period (about 30 s)
  // after the client disconnects; it is not a guarantee. If the invocation is
  // cancelled after the `sent` CAS, the gate stays `sent`: an unknown outcome,
  // fail closed (no further approved call without founder acceptance plus
  // 1 h, admin clear waits 1 h), confirmed or alerted by the sweep. Cancelled
  // before `sent`: the gate stays `preparing`, provably nothing sent.
  const work = runApprovedRepay(env, req)
  ctx?.waitUntil(work.catch(() => undefined))
  const r = await work
  return json(r.status, r.body)
}

/**
 * The founder's own admin credential, checked exactly like the other admin
 * routes (x-admin-secret vs PAYINVOICE_ADMIN_SECRET, trimmed, constant time).
 * Unset or empty env → always false (fail closed, never "skip the check").
 */
export function founderAdminSecretValid(request: Request, env: Env): boolean {
  const configured = env.PAYINVOICE_ADMIN_SECRET
  if (typeof configured !== 'string' || configured.length === 0) return false
  const given = request.headers.get('x-admin-secret')?.trim()
  return !!given && timingSafeEqualStr(given, configured)
}

type Result = { status: number; body: Record<string, unknown> }
const refuse = (status: number, error: string, extra: Record<string, unknown> = {}): Result => ({ status, body: { ok: false, paid: false, sent: false, error, ...extra } })

export async function runApprovedRepay(env: Env, req: RepayRequest, nowFn: () => number = Date.now): Promise<Result> {
  const { plId, rozoPaymentId } = req
  if (containsTestPaymentId(plId)) return refuse(400, 'test invoices are never paid')
  if (!funderTiersEnabled(env)) return refuse(409, 'needs FUNDER_TIERS_ENABLED (the recorded funder is the binding)')
  if (await checkoutDeliveryPaused(env)) return refuse(409, 'checkout delivery is paused')

  // 1. Record parked for a human, for this order.
  const rec = await loadRecord(env, plId)
  if (!rec || !PARKED.has(rec.status)) return refuse(409, 'record is not manual_review or failed_pay_invoice', { recordStatus: rec?.status ?? null })
  const recOrder = rec.settlingRozoPaymentId ?? rec.rozoPaymentId
  if (recOrder !== rozoPaymentId) return refuse(409, 'rozoPaymentId is not the order this record settles')
  if ((rec.duplicateRozoPaymentIds ?? []).length > 0) return refuse(409, 'record lists duplicate paying orders; a human decides')
  if (!rec.funderAddress || !/^0x[0-9a-fA-F]{40}$/.test(rec.funderAddress)) return refuse(409, 'record has no recorded funder wallet')
  if (!rec.invoiceAmountAtomic || !/^[1-9]\d{0,15}$/.test(rec.invoiceAmountAtomic)) return refuse(409, 'record has no invoice amount')
  if (!req.dryRun && rec.invoiceAmountAtomic !== req.expectedAmountAtomic.toString()) {
    return refuse(409, 'expectedAmountAtomic differs from the recorded invoice amount')
  }
  const amount = BigInt(rec.invoiceAmountAtomic)
  if (amount > APPROVED_REPAY_MAX_ATOMIC) return refuse(409, 'invoice is above the 210 USD approved re-pay ceiling')

  // 2. The gate: held by the holder the caller verified, at the same `at`, for this order.
  const gate = await readCoinbaseExecGate(env, plId)
  if (!gate) return refuse(409, 'exec gate is not held; use the manual runbook')
  if (!req.dryRun && (gate.holder !== req.expectedHolder || gate.at !== req.expectedHolderAt)) {
    return refuse(409, 'gate holder or acquisition time differs from the verified one', { holder: gate.holder, holderAt: gate.at })
  }
  if (gate.rozoPaymentId !== rozoPaymentId) return refuse(409, 'gate was not taken for this order')
  const webhookHolder = (rec.webhookEventIds ?? []).includes(gate.holder)
  if (!webhookHolder && !isApprovedRepayHolder(gate.holder)) {
    return refuse(409, 'gate holder is not a webhook or approved re-pay holder (coupon, admin and other holders use their own path)')
  }

  // 3. Has the holder provably stopped without signing?
  // A previous re-pay whose signer reported a submission (paid /
  // capture_pending) is never replaced, even with acceptance: the sweep
  // confirms it from Coinbase.
  if (gate.repay?.phase === 'answered' && (gate.repay.outcome === 'paid' || gate.repay.outcome === 'capture_pending')) {
    return refuse(409, `previous approved re-pay answered ${gate.repay.outcome}; the sweep confirms it from Coinbase`)
  }
  const outcome = currentHolderOutcome(gate, rec)
  const holderSince = Date.parse(gate.repay?.sentAt ?? gate.at)
  if (outcome === 'unknown' && !req.dryRun) {
    if (!req.acceptUnknown) return refuse(409, 'the current holder has no definite answer (unknown outcome); needs acceptUnknownOutcome from the founder for this order')
    // The scoped secret alone never passes an unknown outcome: the founder's
    // own admin secret must be on this same request. Checked here, before any
    // write (ledger, gate, KV), from a value computed once from the request.
    if (req.founderAdminVerified !== true) {
      return refuse(403, 'unknown outcome also needs the founder admin secret (x-admin-secret) on this request')
    }
    if (!Number.isFinite(holderSince) || nowFn() - holderSince < APPROVED_REPAY_UNKNOWN_MIN_AGE_MS) {
      return refuse(409, 'unknown-outcome holder is younger than 1 hour')
    }
  }

  // 4. Claim: still this link's own crypto claim (UPI or an admin re-pay ref never).
  const claim = await readInvoiceClaim(env, plId)
  if (!claim || claim.channel !== 'crypto' || claim.ref !== plId) return refuse(409, 'invoice claim is not the crypto claim of this link')

  // 5. Intents order paid out to the recorded funder, which is also the funder the same rule picks now.
  const recordedFunder = rec.funderAddress
  const checkBinding = async (): Promise<{ ok: true; expectedFunder: string; payKind: ReturnType<typeof coinbaseOrderKind> } | { ok: false; reason: string }> => {
    const binding = await verifyCoinbaseOrderBinding(
      env,
      { plId, rozoPaymentId, eventType: 'payment_payout_completed', eventAppId: null },
      { retryDelaysMs: [] },
    )
    if (!binding.ok) return { ok: false, reason: `order binding: ${binding.reason}` }
    if (readPaymentStatus(binding.order) !== 'payment_payout_completed') return { ok: false, reason: 'intents order is not payment_payout_completed' }
    if (binding.invoiceAtomic !== amount) return { ok: false, reason: 'Coinbase amount differs from the recorded invoice amount' }
    const dest = binding.order?.destination?.receiverAddress ?? binding.order?.destination_receiver_address
    const kind = coinbaseOrderKind(binding.order)
    const f = resolvePayingFunder(env, kind, amount, dest, binding.order?.source ?? null)
    if (!f.ok || !f.expectedFunder) return { ok: false, reason: 'funder re-selection refused' }
    if (!sameEvmAddress(dest, recordedFunder) || !sameEvmAddress(f.expectedFunder, recordedFunder)) {
      return { ok: false, reason: 'payout destination, recorded funder and re-selected funder are not the same wallet' }
    }
    return { ok: true, expectedFunder: f.expectedFunder, payKind: kind }
  }
  const bound = await checkBinding()
  if (!bound.ok) return refuse(409, bound.reason)
  const funder = { expectedFunder: bound.expectedFunder }
  const payKind = bound.payKind

  // 6. Coinbase (first read; re-read again right before the signer).
  const pre = await coinbaseRepayable(plId, amount, nowFn())
  if (!pre.ok) return refuse(409, pre.reason)
  if (req.dryRun) {
    // Earlier manual gate clears of this bill (read-only), so the approver
    // sees them next to the holder being approved.
    let gateClears: { count: number | null; at: string[] } = { count: null, at: [] }
    try {
      const raw = (await casRead(env, `coinbase-pay-exec-clear-log:v1:${plId}`)).value
      const log = raw ? JSON.parse(raw) : []
      if (Array.isArray(log)) gateClears = { count: log.length, at: log.map((e: any) => (typeof e?.at === 'string' ? e.at : '?')) }
    } catch {
      /* unreadable log: count stays null */
    }
    return {
      status: 200,
      body: {
        ok: true,
        dryRun: true,
        sent: false,
        paid: false,
        plId,
        rozoPaymentId,
        recordStatus: rec.status,
        holder: gate.holder,
        holderAt: gate.at,
        holderOutcome: outcome,
        holderOlderThan1h: Number.isFinite(holderSince) && nowFn() - holderSince >= APPROVED_REPAY_UNKNOWN_MIN_AGE_MS,
        needsUnknownOutcomeAcceptance: outcome === 'unknown',
        needsFounderAdminSecret: outcome === 'unknown',
        expectedAmountAtomic: amount.toString(),
        coinbaseStatus: pre.status,
        gateClears,
      },
    }
  }

  // 6b. Funder balance (same read as normal settlement), before any write.
  // An underfunded signature would turn a provably unpaid bill into an
  // unknown outcome and leave a signed authorization around. Unreadable
  // balance → refused too (this path is never the last resort).
  const bal = await getBaseUsdcBalance(funder.expectedFunder, env.BASE_RPC_URL)
  if (bal.balance === null) return refuse(503, 'funder balance unreadable; nothing sent', { code: 'FUNDER_BALANCE_UNREADABLE' })
  if (bal.balance < amount) {
    return refuse(409, 'funder wallet balance is below the bill amount; nothing sent', { code: 'FUNDER_BALANCE_LOW', balanceAtomic: bal.balance.toString() })
  }

  // 7. Daily caps: this entry point's own ledger, then the shared coinbase ledger.
  const day = new Date(nowFn())
  if (!(await reserveApprovedRepayDaily(env, day, amount))) return refuse(429, 'approved re-pay daily cap reached')
  let coinbaseReserved = false
  try {
    if ((await reserveDailySpend(env, day, amount, 'coinbase')) === null) {
      await releaseApprovedRepayDaily(env, day, amount)
      return refuse(429, 'coinbase daily settlement cap reached')
    }
    coinbaseReserved = true
  } catch {
    if (coinbaseDailyCapAtomic(env) !== null) {
      await releaseApprovedRepayDaily(env, day, amount)
      return refuse(503, 'coinbase daily ledger unavailable')
    }
  }
  const giveBack = async (includeOwn: boolean) => {
    if (includeOwn) await releaseApprovedRepayDaily(env, day, amount)
    if (coinbaseReserved) {
      coinbaseReserved = false
      await releaseDailySpend(env, day, amount, 'coinbase').catch(() => undefined)
    }
  }

  // 8. WRITE 1: atomic handover (holder id + at), gate never empty.
  const holder = `${APPROVED_REPAY_HOLDER_PREFIX}${crypto.randomUUID()}`
  const at = new Date(nowFn()).toISOString()
  const state: ApprovedRepayState = {
    phase: 'preparing',
    previous: { holder: gate.holder, at: gate.at },
    approvalRef: req.approval.ref.slice(0, 200),
    unknownOutcomeAccepted: outcome === 'unknown',
  }
  const next: ExecGateHolder = { holder, at, rozoPaymentId, repay: state }
  const handed = await handOverCoinbaseExecGate(env, plId, { holder: gate.holder, at: gate.at }, next, (cur) =>
    // Inside the CAS: the stored value must still be exactly the one every
    // check above was made against (an approved re-pay holder can change phase
    // under the same holder id and `at`, e.g. preparing → sent).
    JSON.stringify(cur) === JSON.stringify(gate),
  )
  if (!handed.ok) {
    await giveBack(true)
    return refuse(409, 'gate changed before the handover; nothing sent')
  }
  const own = { holder, at }
  const ev = (kind: string, detail: Record<string, unknown>) => ({ kind, at: new Date().toISOString(), detail: { gate_holder: holder, gate_at: at, ...detail } })
  await appendEvidence(env, plId, ev('approved_repay_started', {
    previous_holder: gate.holder,
    previous_at: gate.at,
    approved_by: req.approval.by,
    approval_ref: req.approval.ref,
    unknown_outcome_accepted: req.acceptUnknown ? { by: req.acceptUnknown.by, ref: req.acceptUnknown.ref } : null,
    founder_admin_secret_used: outcome === 'unknown',
  }))

  // 9. Re-checks immediately before the signer call.
  const notSent = async (reason: string): Promise<Result> => {
    await updateOwnCoinbaseExecGate(env, plId, own, (cur) =>
      cur.repay?.phase === 'preparing' ? { ...cur, repay: { ...cur.repay, phase: 'answered', outcome: 'not_sent', answeredAt: new Date().toISOString() } } : null,
    ).catch(() => false)
    await giveBack(true)
    await appendEvidence(env, plId, ev('approved_repay_answer', { outcome: 'not_sent', reason }))
    return refuse(409, reason, { holder })
  }
  if (await checkoutDeliveryPaused(env)) return notSent('checkout delivery is paused')
  const recNow = await loadRecord(env, plId)
  if (!recNow || !PARKED.has(recNow.status)) return notSent('record is no longer parked')
  const claimNow = await readInvoiceClaim(env, plId)
  if (!claimNow || claimNow.channel !== 'crypto' || claimNow.ref !== plId) return notSent('invoice claim changed')
  const boundNow = await checkBinding()
  if (!boundNow.ok) return notSent(boundNow.reason)
  if (!sameEvmAddress(boundNow.expectedFunder, funder.expectedFunder) || boundNow.payKind !== payKind) return notSent('funder selection changed')
  // Last Coinbase read before the send marker: explicitly unsettled, amount,
  // at least 10 minutes left. Runs after the binding re-read (which also reads
  // Coinbase) so the newest Coinbase evidence is always the strict one.
  const cb = await coinbaseRepayable(plId, amount, nowFn())
  if (!cb.ok) return notSent(cb.reason)

  // WRITE 2: preparing → sent (CAS on the gate value). Lost race → never send.
  const sentAt = new Date().toISOString()
  let marked = false
  try {
    marked = await updateOwnCoinbaseExecGate(env, plId, own, (cur) =>
      cur.repay?.phase === 'preparing' ? { ...cur, repay: { ...cur.repay, phase: 'sent', sentAt } } : null,
    )
  } catch {
    marked = false
  }
  if (!marked) {
    // Nothing sent. Either the DO write failed (the gate may still say
    // `preparing`, which is definite and safe) or another writer replaced us.
    await giveBack(true)
    return refuse(503, 'could not record the send marker; nothing sent', { holder })
  }

  // The daily ledgers were reserved for `day`. Checked after the `sent` CAS
  // (which may itself cross midnight) and with no await before the signer
  // call: a send on the next UTC day would count against the wrong day.
  // Same for the bill expiry: the 10-minute margin is re-checked with the
  // current time against the validBefore of the last strict read, because the
  // read and the CAS above took time.
  const tSend = nowFn()
  const dayChanged = new Date(tSend).toISOString().slice(0, 10) !== day.toISOString().slice(0, 10)
  const tooLate = cb.validBeforeMs - tSend < APPROVED_REPAY_MIN_REMAINING_MS
  if (dayChanged || tooLate) {
    const reason = dayChanged
      ? 'UTC day changed after the daily caps were reserved; nothing sent, call again'
      : 'Coinbase invoice has less than 10 minutes left at send time; nothing sent'
    // We hold the gate and know nothing went out: sent → answered not_sent.
    // If this write is lost the gate stays `sent` (unknown, fail closed).
    await updateOwnCoinbaseExecGate(env, plId, own, (cur) =>
      cur.repay?.phase === 'sent' && cur.repay.sentAt === sentAt ? { ...cur, repay: { ...cur.repay, phase: 'answered', outcome: 'not_sent', answeredAt: new Date().toISOString() } } : null,
    ).catch(() => false)
    await giveBack(true)
    await appendEvidence(env, plId, ev('approved_repay_answer', { outcome: 'not_sent', reason }))
    return refuse(409, reason, { holder })
  }

  // WRITE 3: the request. From here on this attempt is never repeated.
  let pay: { ok: boolean; status: number; body: any }
  try {
    pay = await callAgentApiPayInvoice(
      env,
      plId,
      undefined,
      { line: 'checkout' },
      funder.expectedFunder,
      rozoPaymentId,
      payKind === FUNDER_ALPHA_KIND ? payKind : undefined,
    )
  } catch (err: any) {
    pay = { ok: false, status: 0, body: { error: err?.message ?? 'fetch threw' } }
  }
  const captured = pay.ok && payInvoiceCaptured(pay.body)
  const result: NonNullable<ApprovedRepayState['outcome']> = captured
    ? 'paid'
    : pay.ok
      ? 'capture_pending'
      : signerAnswerDefinitelyUnsigned(pay.status, pay.body)
        ? 'refused'
        : 'unknown'
  const code = typeof pay.body?.code === 'string' ? pay.body.code : null
  if (result === 'refused') await giveBack(false)

  // WRITE 4: answer into the gate value (sent → answered). A lost write keeps
  // `sent`, which every reader treats as unknown (fail closed).
  await updateOwnCoinbaseExecGate(env, plId, own, (cur) =>
    cur.repay?.phase === 'sent'
      ? { ...cur, repay: { ...cur.repay, phase: 'answered', outcome: result, httpStatus: pay.status, code, answeredAt: new Date().toISOString() } }
      : null,
  ).catch(() => false)

  // WRITE 5: KV evidence (and `paid` on capture; rank 4 > 3, allowed).
  let saved: FulfillmentRecord | null = null
  try {
    const r = await loadRecord(env, plId)
    if (r) {
      r.events.push(ev('approved_repay_answer', { outcome: result, status: pay.status, code, signed: pay.body?.signed ?? null }))
      if (captured) {
        r.status = 'paid'
        r.paidAt = r.paidAt ?? new Date().toISOString()
        r.coinbaseResult = pay.body
      }
      saved = await saveRecordGuarded(env, plId, r)
    }
  } catch (err) {
    console.warn(`[approved-repay] evidence write failed for ${plId}: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (saved && saved.status === 'paid' && !saved.deliveredReported && deliveredReportEnabled(env)) {
    try {
      const rep = await reportDeliveredToRozo(env, rozoPaymentId, plId)
      const pending = deliveredReportStillPending(rep, saved)
      if (rep.ok) saved.deliveredReported = true
      else if (!pending) saved.deliveredReportAttempts = (saved.deliveredReportAttempts ?? 0) + 1
      saved.events.push({ kind: rep.ok ? 'delivered_reported' : pending ? 'delivered_report_pending' : 'delivered_report_failed', at: new Date().toISOString(), detail: { status: rep.status } })
      await saveRecordGuarded(env, plId, saved)
    } catch {
      /* the sweep retries delivery reports for paid records */
    }
  }
  // Unknown: page a human (the sweep reads Coinbase and finishes it). A
  // definite refusal is answered to the caller synchronously.
  if (result === 'unknown') {
    await sendInvoiceFailureAlert(env, {
      rozoPaymentId,
      kind: 'pay_invoice_unknown',
      plId,
      invoiceAtomic: amount,
      funderBalanceAtomic: null,
      funderAddress: funder.expectedFunder,
      failureReason: `approved re-pay ${result} (HTTP ${pay.status}${code ? ` ${code}` : ''})`,
      detail: JSON.stringify(pay.body),
    })
  }
  return {
    status: 200,
    body: { ok: true, sent: true, paid: captured, outcome: result, httpStatus: pay.status, code, holder, holderAt: at, recordStatus: saved?.status ?? null },
  }
}

/** Best effort KV evidence append. Never decides anything, never throws. */
async function appendEvidence(env: Env, plId: string, event: FulfillmentRecord['events'][number]): Promise<void> {
  try {
    const r = await loadRecord(env, plId)
    if (!r) return
    r.events.push(event)
    await saveRecordGuarded(env, plId, r)
  } catch {
    /* evidence only */
  }
}

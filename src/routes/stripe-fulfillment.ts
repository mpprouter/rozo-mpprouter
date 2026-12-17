// Stripe Crypto invoice fulfillment orchestration (Phase B shadow layer).
//
// This module is the MPP-Router-side orchestration for Stripe Crypto invoices.
// It does NOT move money and holds NO private key: signing lives entirely in the
// Supabase `pay-invoice` edge function (repo shawn-local-skills), which is
// fail-closed / disabled by default. This layer is the enable-blocking
// prerequisite for that branch: it owns
//
//   - provider-qualified identity + KV fulfillment record (design §9 Layer 1/2)
//   - the per-invoice reservation that serializes at most one in-flight
//     settlement per Stripe session (design §9 Layer 2 — the double-sign guard)
//   - passing the locked merchant/amount + daily-spend ledger into pay-invoice,
//     which the Stripe branch now REQUIRES before it will sign
//     (expected_merchant_account / expected_amount_atomic / spent_today_atomic)
//
// Coinbase fulfillment (webhook.ts) is untouched: it keeps its own KV key
// `invoice-fulfillment:<plId>` and its own state machine. Stripe records use a
// separate provider-qualified namespace so the two never collide.

import { orderCarriesReferralMarker } from '../referral/subsidy-gate'
import type { Env } from '../index'
import {
  BASE_FUNDER_ADDRESS,
  FUNDER_TIER_RECEIVER_MISMATCH_CODE,
  FUNDER_TIER_REFUSED_CODE,
  funderTiersEnabled,
  isSignerNotPaidOutYet,
  orderPaidOutForSigner,
  resolvePayingFunder,
} from '../funder-address'
import { reportFunderRangeWarning } from '../utils/funder-range-warning'
import {
  deliveredReportEnabled,
  deliveredReportStillPending,
  fetchRozoPaymentById,
  forgetWebhookEvent,
  maskAddresses,
  reportDeliveredToRozo,
} from './webhook'
import { celoGateAlertText, celoSettlementGate } from './celo-finality'
import { enqueueCeloRetry, notifyStripeCap, type CeloRetryEntry } from './celo-retry'
import { DELIVERED_MAX_ATTEMPTS } from './coinbase-sweep'
import { alertSinkConfigured, sendAlert } from '../utils/alert'
import { redactForAlert } from '../utils/alert-redaction'
import { getBaseUsdcBalance } from '../utils/base-usdc-balance'
import { findStripeRelayerPull, verifyStripeRelayerPull, makeBaseRpc, parseAtomic as parseInvoiceAtomic, STRIPE_RELAYER } from '../utils/stripe-relayer-pull'
import { intentsReadBase } from './intents-base'
import { casRead, casUpdate, casScan, updateStripeBudget } from './stripe-atomic'
import { encryptCapability, decryptCapability } from './invoice-capability-crypto'
import { claimInvoiceKey } from './invoice-claim'
import { resolveStripeInvoice, StripeResolveError } from './invoice-provider'
import { indexStripeSession } from './stripe-session-index'
import { openStuckOrderTicket, ticketsConfigured } from '../utils/intercom-ticket'
import { checkoutDeliveryPaused, recordPausedDelivery } from './checkout-control'

// Provider-qualified order id. Rozo orderIds are used verbatim as our KV key
// discriminator, so we avoid ':' (design §6 fallback) and use underscores.
export const STRIPE_ORDER_PREFIX = 'stripe_crypto_'

/** True if a Rozo orderId belongs to a Stripe Crypto invoice. */
export function isStripeOrderId(orderId: string | null | undefined): boolean {
  return typeof orderId === 'string' && orderId.startsWith(STRIPE_ORDER_PREFIX)
}

/** Build the provider-qualified Rozo orderId for a Stripe session id (cpis_*). */
export function stripeOrderId(invoiceKey: string): string {
  return `${STRIPE_ORDER_PREFIX}${invoiceKey}`
}

/** Recover the Stripe session id (cpis_*) from a provider-qualified orderId. */
export function invoiceKeyFromOrderId(orderId: string): string {
  return orderId.startsWith(STRIPE_ORDER_PREFIX)
    ? orderId.slice(STRIPE_ORDER_PREFIX.length)
    : orderId
}

// Provider-qualified KV namespace (design §9 Layer 2). Distinct from the
// Coinbase key so the two providers never share a record.
export function stripeKvKey(invoiceKey: string): string {
  return `invoice-fulfillment:v2:stripe_crypto:${invoiceKey}`
}

// UTC-day daily-spend ledger key. The daily cap is enforced fail-closed inside
// pay-invoice; this counter is the caller-side ledger it reads via
// spent_today_atomic. Keyed by UTC date so it rolls at 00:00 UTC.
//
// Each settlement channel has its own ledger. 'stripe' (default) is the
// original key shared by the Stripe webhook, UPI and Stripe coupon paths.
// 'coinbase' is the Coinbase settle path (webhook.ts settleCoinbaseEvent).
// 'bitrefill' is the Bitrefill funder send (bitrefill-settle.ts).
export type DailySpendLedger = 'stripe' | 'coinbase' | 'bitrefill'

export function dailySpentKey(date: Date, ledger: DailySpendLedger = 'stripe'): string {
  const y = date.getUTCFullYear()
  const m = String(date.getUTCMonth() + 1).padStart(2, '0')
  const d = String(date.getUTCDate()).padStart(2, '0')
  return `${ledger}-daily-spent:${y}-${m}-${d}`
}

// Router-side states for a Stripe fulfillment (design §8). This layer only ever
// advances up to `provider_submitted`; terminal `paid`/failure is decided by
// pay-invoice's response + the status reconciler.
export type StripeRouterStatus =
  | 'rozo_payment_created'
  | 'payin_seen'
  | 'payout_seen'
  | 'provider_paying'
  | 'provider_submitted'
  // Ambiguous outcome: the pay-invoice call did not return a definite result
  // (transport threw / timed out / 5xx / unparseable). pay-invoice MAY have
  // already signed, so this is NON-RETRYABLE and terminal for the automatic
  // path — it must be reconciled (status reconciler / human), never re-fired,
  // or we risk a double-sign. (design §9 Layer 4/5 — ambiguity stays in flight.)
  | 'provider_submitted_ambiguous'
  | 'provider_disabled'
  | 'paid'
  | 'failed_invoice_changed'
  | 'failed_invoice_expired'
  | 'failed_insufficient_balance'
  | 'failed_provider'
  | 'manual_review'
  // Another channel (UPI fiat) claimed this invoice first. Terminal.
  | 'claimed_by_other_channel'

export interface StripeFulfillmentRecord {
  stripeAlpha?: boolean
  validBefore?: string
  dailyCapDeferred?: boolean
  provider: 'stripe_crypto'
  invoiceKey: string // cpis_*
  orderId: string // stripe_crypto_cpis_*
  status: StripeRouterStatus
  rozoPaymentId: string | null
  // Locked at create-invoice time (design §6). These are what pay-invoice
  // revalidates the live session against before it will sign.
  merchantAccount: string | null // acct_*
  invoiceAmountAtomic: string | null // Base USDC atomic (original invoice, not discounted)
  invoiceCurrency: string | null
  lockFingerprint: string | null
  // The customer-facing Stripe pay URL, stored ENCRYPTED (design §6). It
  // carries a replayable /pay/<blob> session hash, so it is a capability:
  // sealed as an AES-256-GCM blob under INVOICE_CAPABILITY_ENCRYPTION_KEY
  // (see invoice-capability-crypto.ts). Never stored plaintext, never returned
  // in any API response, never logged. Decrypted only in memory in the webhook
  // path, only to hand to pay-invoice.
  stripeUrlEncrypted: string | null
  funderBalanceAtomic: string | null
  paidAt: string | null
  failureReason: string | null
  providerResult: unknown | null
  // Last time the reconciler asked Stripe for the live session state (ISO).
  // Optional: records written before the reconciler existed lack it.
  lastProviderCheckAt?: string | null
  // Consecutive reconciler checks that Stripe answered with "session gone"
  // (resume 404/410). Reset on any successful read.
  providerGoneChecks?: number
  // True once the pay-URL hash → invoiceKey index entry has been written for
  // this record (stripe-session-index.ts). Set by the create path (new
  // records) or the cron backfill (older ones).
  sessionIndexed?: boolean
  // Human resolution of a manual_review record (admin endpoint). Who verified
  // what, when, and the settlement tx they pointed at.
  manualResolution?: {
    resolution: 'paid' | 'failed_provider'
    evidence: string
    txHash: string | null
    resolvedBy: string
    at: string
  } | null
  // Last time the cron looked on chain for Stripe's relayer pull of a
  // manual_review record (ISO). Throttles the RPC reads; see
  // sweepManualReviewOnchain.
  onchainCheckAt?: string | null
  // Rule version the stamp above was made under; a stamp from an older
  // version does not throttle (the rules changed, re-check now).
  onchainCheckVersion?: number | null
  // The relayer pull this record was matched to and verified on chain by the
  // cron (its own closure, or while being checked as another record's
  // same-amount sibling). Persisted so later sweeps need no chain reads to
  // treat the record as accounted for.
  onchainVerifiedPull?: string | null
  // One-shot marker: set (under CAS) the moment the sweep claims the right to
  // open the stuck-order Intercom ticket. Never cleared, so at most one
  // ticket per order even if the Intercom call fails.
  stuckTicketAt?: string | null
  // Delivery confirmation reported to Rozo (POST /payments/<id>/delivered),
  // same contract as the Coinbase record: only an HTTP 200 sets it and it
  // never goes back to false. Without it rozo-intents-api pages "merchant has
  // not confirmed delivery" for every paid Stripe order.
  deliveredReported?: boolean
  deliveredReportAttempts?: number
  // Last "payout not done yet" 409 from Rozo; the sweep waits before re-asking.
  deliveredPendingAt?: string | null
  alertedDeliveredGiveUp?: boolean
  // Automatic re-drives of a `provider_submitted_ambiguous` record (see
  // retryAmbiguousStripeRecord). Bounded by AMBIGUOUS_MAX_AUTO_RETRIES; an
  // admin retry also counts here so the audit trail is one number.
  ambiguousRetries?: number
  webhookEventIds: string[]
  events: Array<{ kind: string; at: string; event_id?: string; detail?: unknown }>
}

// The Stripe fulfillment record is stored in the AtomicStoreDO (single source
// of truth), NOT in KV — a KV+DO split would reintroduce the eventual-
// consistency divergence that lets two isolates race the double-sign guard.
// `stripeKvKey(invoiceKey)` is reused as the DO key namespace.

function parseRecord(raw: string | null): StripeFulfillmentRecord | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as StripeFulfillmentRecord
  } catch {
    return null
  }
}

async function loadStripeRecord(
  env: Env,
  invoiceKey: string,
): Promise<StripeFulfillmentRecord | null> {
  const { value } = await casRead(env, stripeKvKey(invoiceKey))
  return parseRecord(value)
}

// Monotonic rank of the fulfillment lifecycle. Used so a concurrent/replayed
// seed or transition can never roll a record BACKWARD to an earlier state
// (design §9 Layer 2 — the create-time seed must never clobber an in-flight or
// terminal record written by the webhook). Higher = further along.
const STATUS_RANK: Record<StripeRouterStatus, number> = {
  rozo_payment_created: 0,
  payin_seen: 1,
  payout_seen: 2,
  provider_paying: 3,
  provider_submitted: 4,
  provider_submitted_ambiguous: 4,
  provider_disabled: 4,
  // Terminal states rank highest so nothing overwrites them.
  paid: 9,
  failed_invoice_changed: 9,
  failed_invoice_expired: 9,
  failed_insufficient_balance: 9,
  failed_provider: 9,
  manual_review: 9,
  claimed_by_other_channel: 9,
}

/**
 * Atomically read-modify-write the Stripe fulfillment record via DO CAS.
 * `mutate` receives the current record (or a fresh empty one) and returns the
 * next record, or `null` to commit nothing (no-op). MUST be side-effect-free
 * and re-runnable — CAS retries it on conflict.
 */
async function updateStripeRecord<R>(
  env: Env,
  invoiceKey: string,
  orderId: string,
  mutate: (rec: StripeFulfillmentRecord) => { rec: StripeFulfillmentRecord; result: R } | { noop: R },
): Promise<R> {
  return casUpdate<R>(env, stripeKvKey(invoiceKey), (raw) => {
    const current = parseRecord(raw) ?? emptyStripeRecord(invoiceKey, orderId)
    const out = mutate(current)
    if ('noop' in out) return { op: 'noop', result: out.noop }
    return { op: 'set', value: JSON.stringify(out.rec), result: out.result }
  })
}

export function emptyStripeRecord(
  invoiceKey: string,
  orderId: string,
): StripeFulfillmentRecord {
  return {
    provider: 'stripe_crypto',
    invoiceKey,
    orderId,
    // Initial lifecycle state (rank 0). The webhook advances this to payin_seen
    // / payout_seen on the corresponding events; keeping the empty default at
    // the lowest rank makes the seed's monotonic guard behave correctly.
    status: 'rozo_payment_created',
    rozoPaymentId: null,
    merchantAccount: null,
    invoiceAmountAtomic: null,
    invoiceCurrency: null,
    lockFingerprint: null,
    stripeUrlEncrypted: null,
    funderBalanceAtomic: null,
    paidAt: null,
    failureReason: null,
    providerResult: null,
    webhookEventIds: [],
    events: [],
  }
}

// Seed a Stripe fulfillment record at create-invoice time. Persists the locked
// fields (merchant, amount, fingerprint, url) into the DO so the webhook can
// read them directly and never has to trust the Rozo webhook payload to carry
// metadata.
//
// Idempotent AND monotonic (design §9 Layer 2): if a record already exists it
// only FILLS MISSING lock fields — it never rolls the status backward. A
// concurrent/replayed create-invoice arriving after the webhook has already
// advanced the record to provider_paying/submitted/terminal must NOT reset it
// to rozo_payment_created (which would re-open the double-sign guard). Because
// this runs through DO CAS, the read-modify-write is linearizable.
//
// THROWS on a persistence failure so the caller can refuse to hand back a
// payable link for an order it can never settle (P1-1).
export async function seedStripeRecord(
  env: Env,
  args: {
    invoiceKey: string
    merchantAccount: string | null
    invoiceAmountAtomic: string
    invoiceCurrency: string
    lockFingerprint: string
    stripeAlpha?: boolean
    validBefore?: string | null
    stripeUrl: string
    rozoPaymentId: string | null
  },
): Promise<void> {
  const orderId = stripeOrderId(args.invoiceKey)
  // Encrypt the capability BEFORE the CAS callback (crypto is async; the mutate
  // callback must stay synchronous, side-effect-free, and re-runnable). If no
  // key is configured this throws CapabilityCryptoError and seeding fails
  // closed — the caller then refuses to hand back a payable link (P1-1). We
  // never store a plaintext fallback.
  const stripeUrlEncrypted = await encryptCapability(args.stripeUrl, env)
  // Pay-URL hash → invoiceKey index (read-only status recovery after Stripe
  // stops resuming the session). Written before the record so the record's
  // `sessionIndexed` mark never claims an entry that does not exist.
  const indexed = await indexStripeSession(env, args.stripeUrl, args.invoiceKey)
  await updateStripeRecord<true>(env, args.invoiceKey, orderId, (rec) => {
    // Fill only missing lock fields; never overwrite values already locked.
    if (args.stripeAlpha) rec.stripeAlpha = true
    if (args.validBefore && Number.isFinite(Date.parse(args.validBefore)) &&
        (!rec.validBefore || Date.parse(args.validBefore) < Date.parse(rec.validBefore))) {
      rec.validBefore = args.validBefore
    }
    rec.merchantAccount = rec.merchantAccount ?? args.merchantAccount
    rec.invoiceAmountAtomic = rec.invoiceAmountAtomic ?? args.invoiceAmountAtomic
    rec.invoiceCurrency = rec.invoiceCurrency ?? args.invoiceCurrency
    rec.lockFingerprint = rec.lockFingerprint ?? args.lockFingerprint
    rec.stripeUrlEncrypted = rec.stripeUrlEncrypted ?? stripeUrlEncrypted
    // Only a CONFIRMED index write may set the marker; a failed write leaves
    // the record for the cron backfill (codex P1, #185).
    if (indexed) rec.sessionIndexed = true
    if (!rec.rozoPaymentId && args.rozoPaymentId) rec.rozoPaymentId = args.rozoPaymentId
    // Monotonic: only set the initial state when the record is brand new
    // (still at rank 0). Never roll an advanced record back.
    if (STATUS_RANK[rec.status] < STATUS_RANK['rozo_payment_created'] ||
        rec.status === 'rozo_payment_created') {
      rec.status = 'rozo_payment_created'
    }
    rec.events.push({
      kind: 'rozo_payment_created',
      at: new Date().toISOString(),
      // NOTE: never log stripeUrl/merchant secrets — record only the masked key.
      detail: { invoiceKey: maskInvoiceKey(args.invoiceKey) },
    })
    return { rec, result: true }
  })
}

// Mask a Stripe session id for logs: keep the cpis_ prefix + last 4.
export function maskInvoiceKey(invoiceKey: string): string {
  if (!invoiceKey.startsWith('cpis_') || invoiceKey.length <= 12) return 'cpis_…'
  return `${invoiceKey.slice(0, 9)}…${invoiceKey.slice(-4)}`
}

// ── Daily-spend ledger ──────────────────────────────────────────────────────

function parseAtomic(raw: string | null): bigint {
  if (!raw) return 0n
  try {
    return BigInt(raw)
  } catch {
    return 0n
  }
}

/** Current UTC-day cumulative spend from the DO ledger (read-only). */
export async function readDailySpentAtomic(
  env: Env,
  now: Date,
  ledger: DailySpendLedger = 'stripe',
): Promise<bigint> {
  const { value } = await casRead(env, dailySpentKey(now, ledger))
  if (ledger === 'bitrefill') return parseBitrefillLedger(value).total
  return parseAtomic(value)
}

// Local mirror of the fail-closed daily cap default so the caller-side ledger
// can reject BEFORE calling pay-invoice (defence in depth — pay-invoice also
// enforces its own cap). Overridable via STRIPE_FULFILLMENT_DAILY_CAP_USD,
// which is not set in production (the Worker is at the 128 text binding
// limit), so this default IS the production cap. Kept equal to the signer's
// STRIPE_DAILY_CAP_ATOMIC on pay-invoice (1,200 USD since 2026-12-17; was 120
// here) so the quote/create pre-check refuses what the signer would refuse.
// Change both together.
export const STRIPE_ORDER_MAX = 500_000_000n
const DEFAULT_DAILY_CAP_ATOMIC = 1_200_000_000n
export const STRIPE_ORDER_LIMIT = {
  code: 'STRIPE_ORDER_LIMIT_REACHED',
  reason: 'order_limit',
  message: 'This Stripe invoice exceeds the per-order limit. Please use a smaller invoice.',
} as const

export function dailyCapAtomic(env: Env): bigint {
  const raw = env.STRIPE_FULFILLMENT_DAILY_CAP_USD
  if (!raw) return DEFAULT_DAILY_CAP_ATOMIC
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_DAILY_CAP_ATOMIC
  return n >= 1200 ? DEFAULT_DAILY_CAP_ATOMIC : BigInt(Math.floor(n * 1_000_000))
}

/** Machine code for a Stripe invoice refused at quote/create time by the daily cap pre-check. */
export const STRIPE_DAILY_LIMIT_REACHED = 'STRIPE_DAILY_LIMIT_REACHED'
export const STRIPE_DAILY_LIMIT_MESSAGE =
  'This invoice cannot be paid right now: the daily limit for this payment type has been reached. ' +
  'Nothing was charged. Please try again tomorrow (after 00:00 UTC), or use an invoice with a smaller amount.'

/**
 * Advisory pre-check (founder 2026-12-07): would a Stripe invoice of
 * `invoiceAtomic` still fit under today's Stripe daily cap? Used by
 * quote-invoice and create-invoice so an invoice that settlement would refuse
 * is refused BEFORE the customer gets a deposit address and pays.
 *
 * Same ledger, key and cap as reserveDailySpend ('stripe' ledger, shared with
 * the webhook, UPI and coupon paths), same comparison (spent + invoice <= cap,
 * so exactly reaching the cap passes).
 *
 * This does NOT reserve capacity: two concurrent orders can both pass here and
 * only one may fit at settlement. The settlement-time reservation and the
 * signer's own cap remain the real gates. Reserving at create time is future
 * work. Unpaid open orders are not counted.
 *
 * An invoice above the whole cap is always refused. Otherwise a ledger read
 * failure returns `ok: true` (fail open, logged): the check is advisory, and
 * settlement still reserves against the same ledger before signing.
 */
export async function checkStripeDailyHeadroom(
  env: Env,
  now: Date,
  invoiceAtomic: bigint,
): Promise<{ ok: boolean; orderLimit?: boolean; capAtomic: bigint; spentAtomic: bigint | null; remainingAtomic: bigint | null }> {
  const capAtomic = dailyCapAtomic(env)
  if (invoiceAtomic > STRIPE_ORDER_MAX) {
    return { ok: false, orderLimit: true, capAtomic, spentAtomic: null, remainingAtomic: null }
  }
  // An invoice above the whole day's cap can never settle, whatever the
  // ledger says: refuse it without depending on the ledger read.
  if (invoiceAtomic > capAtomic) {
    console.warn('[stripe-daily-precheck] refused: invoice exceeds the whole daily cap', {
      invoiceAtomic: invoiceAtomic.toString(),
      capAtomic: capAtomic.toString(),
    })
    return { ok: false, capAtomic, spentAtomic: null, remainingAtomic: null }
  }
  let spentAtomic: bigint
  try {
    spentAtomic = await readDailySpentAtomic(env, now, 'stripe')
  } catch (err) {
    console.warn('[stripe-daily-precheck] ledger read failed; not refusing', {
      error: err instanceof Error ? err.message : String(err),
    })
    return { ok: true, capAtomic, spentAtomic: null, remainingAtomic: null }
  }
  const remaining = capAtomic - spentAtomic
  const remainingAtomic = remaining < 0n ? 0n : remaining
  const ok = invoiceAtomic <= remainingAtomic
  if (!ok) {
    // Server-side only; the customer never sees the cap or spent figures.
    console.warn('[stripe-daily-precheck] refused: invoice exceeds remaining daily allowance', {
      day: dailySpentKey(now, 'stripe'),
      invoiceAtomic: invoiceAtomic.toString(),
      capAtomic: capAtomic.toString(),
      spentAtomic: spentAtomic.toString(),
      remainingAtomic: remainingAtomic.toString(),
    })
  }
  return { ok, capAtomic, spentAtomic, remainingAtomic }
}

/**
 * Cap for the 'coinbase' ledger, from COINBASE_SETTLE_DAILY_CAP_USD.
 *
 * No default value on purpose: the Stripe default ($1,200/day) is far below the
 * Coinbase line's normal daily volume (single native orders go up to $12,750), so
 * reusing it would stop OpenRouter delivery. Until the variable is set the
 * ledger runs in record-only mode: every settlement is still counted, nothing
 * is refused. A malformed value is treated as unset (logged), never as zero.
 * Returns null in record-only mode.
 */
export function coinbaseDailyCapAtomic(env: Env): bigint | null {
  const raw = env.COINBASE_SETTLE_DAILY_CAP_USD
  if (!raw) return null
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) {
    console.warn('[daily-spend] COINBASE_SETTLE_DAILY_CAP_USD is malformed; coinbase ledger stays record-only')
    return null
  }
  return BigInt(Math.floor(n * 1_000_000))
}

/** Proposed, not approved: 2,000 USD per UTC day for Bitrefill funder payments. */
export const DEFAULT_BITREFILL_DAILY_CAP_ATOMIC = 2_000_000_000n

/** Cap for the 'bitrefill' ledger (BITREFILL_SETTLE_DAILY_CAP_USD). Malformed = 0, fail closed. */
export function bitrefillDailyCapAtomic(env: Env): bigint {
  const raw = env.BITREFILL_SETTLE_DAILY_CAP_USD
  if (raw === undefined || raw === '') return DEFAULT_BITREFILL_DAILY_CAP_ATOMIC
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return 0n
  return BigInt(Math.floor(n * 1_000_000))
}

function ledgerCapAtomic(env: Env, ledger: DailySpendLedger): bigint | null {
  if (ledger === 'bitrefill') return bitrefillDailyCapAtomic(env)
  return ledger === 'coinbase' ? coinbaseDailyCapAtomic(env) : dailyCapAtomic(env)
}

/**
 * Atomically RESERVE `deltaAtomic` against today's spend ledger BEFORE signing
 * (design §9): read current spend, and only if `current + delta <= cap` commit
 * the incremented total. Returns the pre-reservation spend (to pass to
 * pay-invoice as spent_today_atomic) on success, or null if the reservation
 * would exceed the cap (caller must NOT sign). Linearizable via DO CAS, so
 * concurrent invoices can never both reserve the same headroom.
 */
export async function reserveDailySpend(
  env: Env,
  now: Date,
  deltaAtomic: bigint,
  ledger: DailySpendLedger = 'stripe',
): Promise<bigint | null> {
  // The bitrefill ledger stores per-invoice holds (reserveBitrefillDaily).
  if (ledger === 'bitrefill') throw new Error('bitrefill ledger: use reserveBitrefillDaily')
  if (ledger === 'stripe' && (deltaAtomic <= 0n || deltaAtomic > STRIPE_ORDER_MAX)) return null
  const cap = ledgerCapAtomic(env, ledger)
  return casUpdate<bigint | null>(env, dailySpentKey(now, ledger), (raw) => {
    const cur = parseAtomic(raw)
    if (cap !== null && cur + deltaAtomic > cap) {
      return { op: 'noop', result: null }
    }
    return { op: 'set', value: (cur + deltaAtomic).toString(), result: cur }
  })
}

/**
 * Atomically RELEASE a previously-reserved `deltaAtomic` (never below zero).
 * Called when the settlement did not actually happen (disabled / definite
 * failure) so the reserved headroom is returned to the day's budget.
 */
export async function releaseDailySpend(
  env: Env,
  now: Date,
  deltaAtomic: bigint,
  ledger: DailySpendLedger = 'stripe',
): Promise<void> {
  if (ledger === 'bitrefill') throw new Error('bitrefill ledger: use releaseBitrefillDaily')
  await casUpdate<true>(env, dailySpentKey(now, ledger), (raw) => {
    const cur = parseAtomic(raw)
    const next = cur - deltaAtomic
    return { op: 'set', value: (next < 0n ? 0n : next).toString(), result: true }
  })
}

// ── Bitrefill daily ledger: attributable, idempotent per invoice ────────────
//
// Same DO key as the other ledgers (`bitrefill-daily-spent:<UTC day>`) but the
// value is JSON { t: total atomic, h: { <plId>: atomic } }: every reservation
// is held under its invoice and written in the SAME CAS as the total. So:
//   - reserve is idempotent per invoice and day (a second reserve for the same
//     plId is a no-op that answers 'replay', never a second increment);
//   - release removes exactly what that invoice holds (no-op if nothing);
//   - "reserve threw" is recoverable: the CAS either committed the hold or
//     not, and a release (or the next attempt's replay) settles it either way.
// A plain integer value (never written for this ledger) is read as a total
// with no holds. The 'stripe' and 'coinbase' ledgers are unchanged.

interface BitrefillLedger {
  total: bigint
  holds: Record<string, string>
  /**
   * Holds that settlement has consumed (value "1"), written as optional `c`.
   * A consumed hold is spent money: releaseUnconsumedBitrefillDaily never
   * removes it. Every consumed id must also be a hold.
   */
  consumed: Record<string, '1'>
}

/**
 * Fail closed: only an absent key is zero; a legacy plain integer keeps its
 * total with no holds. A present value that does not parse, or parses to the
 * wrong shape (t not a digit string, h not a plain object of digit strings,
 * or a total below the sum of its holds) THROWS, so reserve/release/read
 * surface as "ledger unavailable" (the settle path defers) instead of
 * silently resetting the day to zero.
 */
export function parseBitrefillLedger(raw: string | null): BitrefillLedger {
  if (raw === null || raw === undefined) return { total: 0n, holds: {}, consumed: {} }
  if (/^\d+$/.test(raw)) return { total: BigInt(raw), holds: {}, consumed: {} }
  let j: unknown
  try {
    j = JSON.parse(raw)
  } catch {
    throw new Error('bitrefill daily ledger value is not parseable')
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('bitrefill daily ledger value is not an object')
  const { t, h, c } = j as { t?: unknown; h?: unknown; c?: unknown }
  if (typeof t !== 'string' || !/^\d+$/.test(t)) throw new Error('bitrefill daily ledger total is invalid')
  if (!h || typeof h !== 'object' || Array.isArray(h)) throw new Error('bitrefill daily ledger holds are invalid')
  const holds: Record<string, string> = {}
  for (const [k, v] of Object.entries(h as Record<string, unknown>)) {
    if (typeof v !== 'string' || !/^\d+$/.test(v)) throw new Error('bitrefill daily ledger hold is invalid')
    holds[k] = v
  }
  const total = BigInt(t)
  let held = 0n
  for (const v of Object.values(holds)) held += BigInt(v)
  if (held > total) throw new Error('bitrefill daily ledger total is below the sum of its holds')
  const consumed: Record<string, '1'> = {}
  if (c !== undefined) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error('bitrefill daily ledger consumed set is invalid')
    for (const [k, v] of Object.entries(c as Record<string, unknown>)) {
      if (v !== '1' || holds[k] === undefined) throw new Error('bitrefill daily ledger consumed entry is invalid')
      consumed[k] = '1'
    }
  }
  return { total, holds, consumed }
}

function serializeBitrefillLedger(l: BitrefillLedger): string {
  // `c` only when non-empty, so a ledger without consumed holds keeps the
  // exact pre-existing shape.
  return Object.keys(l.consumed).length
    ? JSON.stringify({ t: l.total.toString(), h: l.holds, c: l.consumed })
    : JSON.stringify({ t: l.total.toString(), h: l.holds })
}

/** 'ok' = newly reserved, 'replay' = this invoice already holds it today, null = over the cap. */
export async function reserveBitrefillDaily(
  env: Env,
  now: Date,
  plId: string,
  deltaAtomic: bigint,
): Promise<'ok' | 'replay' | null> {
  const cap = bitrefillDailyCapAtomic(env)
  return casUpdate<'ok' | 'replay' | null>(env, dailySpentKey(now, 'bitrefill'), (raw) => {
    const l = parseBitrefillLedger(raw)
    if (l.holds[plId] !== undefined) return { op: 'noop', result: 'replay' }
    if (l.total + deltaAtomic > cap) return { op: 'noop', result: null }
    l.holds[plId] = deltaAtomic.toString()
    l.total += deltaAtomic
    return { op: 'set', value: serializeBitrefillLedger(l), result: 'ok' }
  })
}

/** Release exactly what `plId` holds on that day. true = something was released. */
export async function releaseBitrefillDaily(env: Env, now: Date, plId: string): Promise<boolean> {
  return casUpdate<boolean>(env, dailySpentKey(now, 'bitrefill'), (raw) => {
    const l = parseBitrefillLedger(raw)
    const held = l.holds[plId]
    if (held === undefined) return { op: 'noop', result: false }
    delete l.holds[plId]
    delete l.consumed[plId]
    const next = l.total - BigInt(held)
    l.total = next < 0n ? 0n : next
    return { op: 'set', value: serializeBitrefillLedger(l), result: true }
  })
}

/**
 * Settlement of an order whose capacity was reserved at creation: turn this
 * invoice's hold on `day` (the creation day) into a consumed hold in ONE CAS.
 *   'consumed'          = the creation hold existed and is now consumed;
 *   'replay'            = already consumed (a replayed settlement);
 *   'reserved_consumed' = the hold was gone (released), re-reserved on `day`
 *                         within the cap and consumed in the same CAS;
 *   'mismatch'          = the hold is for another amount: nothing changes,
 *                         the caller must not pay;
 *   null                = the hold was gone and `day` has no room.
 * Never touches any other day's ledger.
 */
export async function consumeBitrefillDaily(
  env: Env,
  day: Date,
  plId: string,
  deltaAtomic: bigint,
): Promise<'consumed' | 'replay' | 'reserved_consumed' | 'mismatch' | null> {
  const cap = bitrefillDailyCapAtomic(env)
  return casUpdate<'consumed' | 'replay' | 'reserved_consumed' | 'mismatch' | null>(env, dailySpentKey(day, 'bitrefill'), (raw) => {
    const l = parseBitrefillLedger(raw)
    if (l.holds[plId] !== undefined) {
      // The hold must cover exactly the amount about to be paid.
      if (BigInt(l.holds[plId]) !== deltaAtomic) return { op: 'noop', result: 'mismatch' }
      if (l.consumed[plId]) return { op: 'noop', result: 'replay' }
      l.consumed[plId] = '1'
      return { op: 'set', value: serializeBitrefillLedger(l), result: 'consumed' }
    }
    if (l.total + deltaAtomic > cap) return { op: 'noop', result: null }
    l.holds[plId] = deltaAtomic.toString()
    l.total += deltaAtomic
    l.consumed[plId] = '1'
    return { op: 'set', value: serializeBitrefillLedger(l), result: 'reserved_consumed' }
  })
}

/**
 * Release this invoice's creation hold on `day` unless settlement consumed it
 * (checked in the same CAS, so a settlement racing the release wins or the
 * release wins, never both). 'released' | 'consumed' (kept) | 'none'.
 */
export async function releaseUnconsumedBitrefillDaily(
  env: Env,
  day: Date,
  plId: string,
): Promise<'released' | 'consumed' | 'none'> {
  return casUpdate<'released' | 'consumed' | 'none'>(env, dailySpentKey(day, 'bitrefill'), (raw) => {
    const l = parseBitrefillLedger(raw)
    const held = l.holds[plId]
    if (held === undefined) return { op: 'noop', result: 'none' }
    if (l.consumed[plId]) return { op: 'noop', result: 'consumed' }
    delete l.holds[plId]
    const next = l.total - BigInt(held)
    l.total = next < 0n ? 0n : next
    return { op: 'set', value: serializeBitrefillLedger(l), result: 'released' }
  })
}

/** Whether `plId`'s hold on that day has been consumed by settlement. */
export async function readBitrefillDailyConsumed(env: Env, day: Date, plId: string): Promise<boolean> {
  const { value } = await casRead(env, dailySpentKey(day, 'bitrefill'))
  return parseBitrefillLedger(value).consumed[plId] === '1'
}

/** The amount `plId` holds on that day, or null. */
export async function readBitrefillDailyHold(env: Env, now: Date, plId: string): Promise<bigint | null> {
  const { value } = await casRead(env, dailySpentKey(now, 'bitrefill'))
  const held = parseBitrefillLedger(value).holds[plId]
  return held === undefined ? null : BigInt(held)
}

// ── pay-invoice call (Stripe body) ──────────────────────────────────────────

// The Stripe branch of the Supabase pay-invoice edge function REQUIRES the
// locked binding + daily ledger before it will sign (design §9). It is
// fail-closed: unless STRIPE_FULFILLMENT_ENABLED=true is set on that function it
// returns 403 and signs nothing. It has been enabled in production since
// 2026-08-18; the 403 handling below stays as the kill-switch path.
export const STRIPE_PAY_INVOICE_DEFAULT_URL = 'https://agentapi.rozo.ai/pay-invoice'

export interface StripePayInvoiceResult {
  ok: boolean
  status: number
  disabled: boolean // pay-invoice returned "fulfillment disabled" (403 fail-closed)
  // AMBIGUOUS: we never got a definite business answer — transport threw,
  // status 0, a 5xx, or an unparseable body. pay-invoice MAY have signed, so
  // the caller must NOT auto-retry (design §9). Distinct from a definite
  // rejection (a parseable 4xx business refusal), which is safe to retry.
  ambiguous: boolean
  body: unknown
}

export async function callStripePayInvoice(
  env: Env,
  args: {
    stripeUrl: string
    expectedMerchantAccount: string
    expectedAmountAtomic: string
    spentTodayAtomic: string
    // FUNDER_TIERS_ENABLED only: the selected tier wallet, sent as
    // `expected_funder`. Undefined = field not sent (legacy body).
    expectedFunder?: string
    // FUNDER_TIERS_ENABLED only, sent only together with expectedFunder: the
    // intents order whose payout went to that wallet.
    rozoPaymentId?: string
  },
): Promise<StripePayInvoiceResult> {
  const url = env.STRIPE_PAY_INVOICE_URL ?? STRIPE_PAY_INVOICE_DEFAULT_URL
  let resp: Response
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-admin-secret': env.PAYINVOICE_ADMIN_SECRET,
      },
      body: JSON.stringify({
        url: args.stripeUrl,
        expected_merchant_account: args.expectedMerchantAccount,
        expected_amount_atomic: args.expectedAmountAtomic,
        spent_today_atomic: args.spentTodayAtomic,
        ...(args.expectedFunder ? { expected_funder: args.expectedFunder } : {}),
        ...(args.expectedFunder && args.rozoPaymentId ? { rozo_payment_id: args.rozoPaymentId } : {}),
      }),
    })
  } catch (err: any) {
    // Transport threw (network reset, timeout, DNS): we have NO idea whether
    // pay-invoice signed. AMBIGUOUS — never auto-retry.
    return {
      ok: false,
      status: 0,
      disabled: false,
      ambiguous: true,
      body: { error: 'transport error' },
    }
  }
  let text: string
  try {
    text = await resp.text()
  } catch {
    // Body read failed mid-stream — the request was sent, response lost.
    return { ok: false, status: resp.status, disabled: false, ambiguous: true, body: null }
  }
  let parsed: any = null
  let parseOk = true
  try {
    parsed = JSON.parse(text)
  } catch {
    parseOk = false
    parsed = { raw: text.slice(0, 300) }
  }
  // Detect the fail-closed disabled response (403 + code/message). This is not
  // a failure to alert on during the shadow phase — it's the expected state.
  const disabled =
    resp.status === 403 &&
    (parsed?.code === 'stripe_fulfillment_disabled' ||
      (typeof parsed?.error === 'string' &&
        /disabled|fail-closed/i.test(parsed.error)))
  // Ambiguous outcomes: a 5xx (pay-invoice may have signed then failed to
  // respond) or an unparseable body (can't confirm the result). A parseable
  // 4xx is a DEFINITE business refusal (safe to retry) and is NOT ambiguous.
  const ambiguous = !resp.ok && !disabled && (resp.status >= 500 || !parseOk)
  return { ok: resp.ok, status: resp.status, disabled, ambiguous, body: parsed }
}

// ── Webhook Stripe branch ───────────────────────────────────────────────────

interface StripeWebhookInput {
  eventId: string
  eventType: string
  orderId: string // stripe_crypto_cpis_*
  rozoPaymentId: string | null
  invoiceAmountStr: string | null // from webhook destination/source amount
  // Source chain / payin tx of the Rozo order (webhook or replay). Drives the
  // Celo settlement gate (celo-finality.ts); absent = not known to be Celo.
  sourceChainId?: unknown
  sourceTxHash?: string | null
}

// Handle a Rozo webhook event whose orderId is a Stripe Crypto invoice. Mirrors
// the Coinbase state machine's shape (dedup already done by caller), but keyed
// on the provider-qualified record and gated by a per-invoice reservation so at
// most one settlement is ever in flight for a given Stripe session.
//
// Returns a JSON-serialisable summary for the webhook HTTP response.
export async function handleStripeWebhookEvent(
  env: Env,
  input: StripeWebhookInput,
  now: Date,
): Promise<Record<string, unknown>> {
  const invoiceKey = invoiceKeyFromOrderId(input.orderId)
  const orderId = input.orderId
  const nowIso = now.toISOString()

  // Celo settlement gate (celo-finality.ts), before anything is claimed: a
  // Celo-sourced order settles only once its payin block is finalized with
  // the same hash on two RPCs and the Celo pause switch is "off". Nothing is
  // written; the event's dedup marker is forgotten so the payout webhook, a
  // resend or a replay re-runs it. Other source chains: no read, no change.
  if (input.eventType === 'payment_payin_completed' || input.eventType === 'payment_payout_completed') {
    const rozoId = input.rozoPaymentId
    const celo = await celoSettlementGate(env, {
      chainHints: [input.sourceChainId],
      loadOrder: rozoId ? () => fetchRozoPaymentById(env, rozoId) : undefined,
      eventTxHash: input.sourceTxHash ?? null,
    })
    if (celo.applies && !celo.ok) {
      await forgetWebhookEvent(env, input.eventId)
      // Automatic re-drive by the cron (celo-retry.ts) through this same path.
      const queued = await enqueueCeloRetry(env, {
        provider: 'stripe',
        ref: orderId,
        rozoPaymentId: input.rozoPaymentId,
        eventType: input.eventType,
        reason: celo.reason,
      })
      if (celo.alert && alertSinkConfigured(env)) {
        await sendAlert(env, redactForAlert(celoGateAlertText(orderId, celo.reason))).catch(() => false)
      }
      // Queue write failed (human paged by enqueueCeloRetry): the webhook
      // answers 503 so a retrying sender re-delivers (webhookStatusFor).
      if (!queued) return { ok: false, deferred: 'celo_finality', reason: celo.reason, orderId, retryQueueFailed: true }
      return { ok: true, deferred: 'celo_finality', reason: celo.reason, orderId, celoQueued: true }
    }
  }

  // ── Phase 1: atomic CLAIM ──────────────────────────────────────────────────
  // A single linearizable CAS does event-dedup + state advance + guard check +
  // lock validation + claim, so the guard check and the claim can never be
  // separated by another isolate. Only ONE concurrent event can transition the
  // record into `provider_paying`; everyone else observes the claimed state and
  // bails. This is the double-sign serializer (design §9 Layer 2).
  //
  // The pay-invoice network call CANNOT run inside a CAS (no I/O in the DO
  // transform), so we claim first, call outside, then finalize with a second
  // CAS keyed off the claim.
  type Claim =
    | { kind: 'alpha_expired' }
    | { kind: 'claimed' | 'cap_expired'; stripeAlpha?: boolean; invoiceAtomic: string; validBefore?: string; paymentId: string | null }
    | { kind: 'terminal'; status: StripeRouterStatus }
    | { kind: 'in_flight' }
    | { kind: 'ignored'; eventType: string }
    | { kind: 'manual_review'; reason: string }
    | { kind: 'deferred'; reason: string }

  const claim = await updateStripeRecord<Claim>(env, invoiceKey, orderId, (rec) => {
    if (!rec.rozoPaymentId) rec.rozoPaymentId = input.rozoPaymentId
    if (!rec.webhookEventIds.includes(input.eventId)) {
      rec.webhookEventIds.push(input.eventId)
    }
    rec.events.push({
      kind: input.eventType,
      at: nowIso,
      event_id: input.eventId,
      detail: { invoiceKey: maskInvoiceKey(invoiceKey) },
    })

    // Terminal already? Persist the event, claim nothing.
    if (rec.status === 'paid') {
      return { rec, result: { kind: 'terminal', status: rec.status } }
    }

    // Human-gated terminal states — a decrypt failure, a missing lock binding,
    // or a definite provider failure requires a human to reconcile. A later
    // webhook event must NOT be able to reclaim the record and auto-submit a
    // payment, which would bypass the manual-review-only path (design §12).
    // Persist the event for audit but never transition back into settlement.
    if (
      rec.status === 'manual_review' ||
      rec.status === 'failed_provider' ||
      rec.status === 'claimed_by_other_channel'
    ) {
      return { rec, result: { kind: 'terminal', status: rec.status } }
    }

    // Guard: already in flight / submitted (incl. ambiguous) — never fire a
    // second settlement. Persist the event (audit) but do NOT transition.
    if (
      rec.status === 'provider_paying' ||
      rec.status === 'provider_submitted' ||
      rec.status === 'provider_submitted_ambiguous'
    ) {
      return { rec, result: { kind: 'in_flight' } }
    }

    // Only payin/payout completion events drive settlement.
    const shouldAttempt =
      input.eventType === 'payment_payin_completed' ||
      input.eventType === 'payment_payout_completed'
    if (!shouldAttempt) {
      if (rec.status === 'rozo_payment_created') rec.status = 'payin_seen'
      return { rec, result: { kind: 'ignored', eventType: input.eventType } }
    }
    if (input.eventType === 'payment_payin_completed' && rec.status === 'rozo_payment_created') {
      rec.status = 'payin_seen'
    }
    if (input.eventType === 'payment_payout_completed') {
      rec.status = 'payout_seen'
    }

    // Locked binding must be present (seeded at create time). Without it we
    // cannot pass pay-invoice's required lock binding → manual_review.
    if (!rec.merchantAccount || !rec.invoiceAmountAtomic || !rec.stripeUrlEncrypted) {
      rec.status = 'manual_review'
      rec.failureReason = 'missing locked binding (merchant/amount/url) in record'
      return { rec, result: { kind: 'manual_review', reason: 'missing_lock_binding' } }
    }
    let invoiceAtomic: bigint
    try {
      invoiceAtomic = BigInt(rec.invoiceAmountAtomic)
    } catch {
      rec.status = 'manual_review'
      rec.failureReason = 'locked invoiceAmountAtomic unparseable'
      return { rec, result: { kind: 'manual_review', reason: 'invoice_unmeasurable' } }
    }
    if (invoiceAtomic <= 0n) {
      rec.status = 'manual_review'
      rec.failureReason = 'locked invoiceAmountAtomic non-positive'
      return { rec, result: { kind: 'manual_review', reason: 'invoice_unmeasurable' } }
    }

    if (invoiceAtomic > STRIPE_ORDER_MAX) {
      rec.status = 'manual_review'
      rec.failureReason = 'Stripe invoice exceeds the per-order limit'
      return { rec, result: { kind: 'manual_review', reason: 'order_limit' } }
    }
    // An expired cap hold belongs to the manual handoff, even on webhook replay.
    if (rec.dailyCapDeferred && !(Date.parse(rec.validBefore ?? '') > now.getTime())) {
      return { rec, result: { kind: 'cap_expired', invoiceAtomic: invoiceAtomic.toString(), validBefore: rec.validBefore, paymentId: rec.rozoPaymentId } }
    }

    if (rec.stripeAlpha && !(Date.parse(rec.validBefore ?? '') > now.getTime())) {
      rec.status = 'manual_review'
      rec.failureReason = 'Stripe invoice expired after customer payment'
      return { rec, result: { kind: 'alpha_expired' } }
    }

    // CLAIM: transition to provider_paying inside this same CAS. From here the
    // record is the durable in-flight guard; a concurrent event re-running this
    // transform sees provider_paying and returns { in_flight }.
    rec.status = 'provider_paying'
    return { rec, result: { kind: 'claimed', stripeAlpha: rec.stripeAlpha, invoiceAtomic: invoiceAtomic.toString(), validBefore: rec.validBefore, paymentId: rec.rozoPaymentId } }
  })

  // Non-claim outcomes return immediately (record already persisted by the CAS).
  if (claim.kind === 'alpha_expired') {
    await sendAlert(env, redactForAlert(`[MPP Router] Stripe invoice expired after customer payment. Manual review required. Rozo ${input.rozoPaymentId ?? '?'}`)).catch(() => false)
    return { ok: true, deferred: 'stripe_invoice_expired', provider: 'stripe_crypto' }
  }
  if (claim.kind === 'terminal') {
    return { ok: true, alreadyTerminal: claim.status, provider: 'stripe_crypto' }
  }
  if (claim.kind === 'in_flight') {
    return { ok: true, already_in_flight: true, provider: 'stripe_crypto' }
  }
  if (claim.kind === 'ignored') {
    return { ok: true, ignored_type: claim.eventType, provider: 'stripe_crypto' }
  }
  if (claim.kind === 'manual_review') {
    if (claim.reason === 'order_limit') {
      await sendAlert(env, redactForAlert(`[MPP Router] Stripe order above per-order limit. Manual review required. Rozo ${input.rozoPaymentId ?? '?'}`)).catch(() => false)
    }
    return {
      ok: true,
      deferred: claim.reason,
      provider: 'stripe_crypto',
      invoiceKey: maskInvoiceKey(invoiceKey),
    }
  }
  if (claim.kind === 'deferred') {
    return { ok: true, deferred: claim.reason, provider: 'stripe_crypto' }
  }

  // ── We hold the claim. From here we own the single in-flight slot. ──────────
  const invoiceAtomic = BigInt(claim.invoiceAtomic)
  const capClaim = claim
  async function queueCapHold() {
    const entry = {
      provider: 'stripe' as const, ref: orderId, rozoPaymentId: capClaim.paymentId,
      eventType: input.eventType, reason: 'daily_cap_reached',
      stripeCap: {
        amount: fmtAtomicUsd(capClaim.invoiceAtomic)!, validBefore: capClaim.validBefore ?? null,
        resetAt: Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
      },
    }
    const queued = await enqueueCeloRetry(env, entry, now)
    if (!queued) {
      await forgetWebhookEvent(env, input.eventId)
      return { ok: false, deferred: 'daily_cap_reached', retryQueueFailed: true }
    }
    await notifyStripeCap(env, entry, false)
    return { ok: true, deferred: 'daily_cap_reached', provider: 'stripe_crypto', celoQueued: true }
  }
  // A previous queue write may have failed. Rebuild the handoff before
  // acknowledging an expired redelivery, without acquiring a payment claim.
  if (claim.kind === 'cap_expired') return queueCapHold()

  // Safety net (2026-09-17 incident, cpis_1UGa8x…Gzep): every step below runs
  // inline in the webhook request. If anything THROWS after the claim, the
  // record used to stay `provider_paying` forever — a durable in-flight guard
  // with nobody holding it, which no later webhook event can clear
  // (`already_in_flight`). Now: a throw BEFORE the pay-invoice call released
  // nothing money-wise → step the claim back to payout_seen so a later event
  // can retry; a throw once the call has started → provider_submitted_ambiguous
  // (pay-invoice MAY have signed; reconcile, never re-fire).
  let payInvoiceStarted = false
  // Accounting acquired so far, so the pre-call error path can unwind it
  // instead of leaving the daily cap charged for a retry.
  let dailyReserved = false
  try {
    return await settleClaimedStripeInvoice()
  } catch (err) {
    const detail = { error: err instanceof Error ? err.message.slice(0, 200) : 'unknown' }
    if (payInvoiceStarted) {
      await finalizeClaim(env, invoiceKey, orderId, nowIso, 'provider_submitted_ambiguous', {
        failureReason: 'settlement threw after pay-invoice call started — needs reconciliation',
        event: { kind: 'stripe_settlement_threw', detail },
      })
      return { ok: true, provider: 'stripe_crypto', status: 'provider_submitted_ambiguous', ambiguous: true }
    }
    try {
      if (dailyReserved) await releaseDailySpend(env, now, invoiceAtomic)
    } catch {
      // Best effort: the record release below is what re-opens the retry.
    }
    await releaseClaim(env, invoiceKey, orderId, nowIso, 'payout_seen', null, {
      kind: 'stripe_claim_released_on_error',
      detail,
    })
    return { ok: true, provider: 'stripe_crypto', deferred: 'settlement_error', retryable: true }
  }

  async function deferForCheckoutPause(): Promise<Record<string, unknown>> {
    await releaseClaim(env, invoiceKey, orderId, nowIso, 'payout_seen', null, { kind: 'checkout_paused' })
    await recordPausedDelivery(env, {
      provider: 'stripe',
      ref: orderId,
      rozoPaymentId: input.rozoPaymentId,
      eventType: input.eventType,
    })
    return { ok: true, deferred: 'checkout_paused', provider: 'stripe_crypto' }
  }

  // Tiers on, the order has not paid out yet: step the claim back to its
  // pre-pay status (nothing signed) and queue the automatic re-drive
  // (celo-retry.ts, this same path) as the backstop for a payout webhook that
  // never arrives. The payout webhook normally pays it. No alert.
  async function deferStripeAwaitingPayout(why: string): Promise<Record<string, unknown>> {
    const reason = `awaiting payout (${why})`.slice(0, 200)
    await releaseClaim(
      env,
      invoiceKey,
      orderId,
      nowIso,
      input.eventType === 'payment_payout_completed' ? 'payout_seen' : 'payin_seen',
      null,
      { kind: 'awaiting_payout', detail: { reason } },
    )
    // Nothing was decided for this event: a resend or replay is processed again.
    await forgetWebhookEvent(env, input.eventId)
    const queued = await enqueueCeloRetry(env, {
      provider: 'stripe',
      ref: orderId,
      rozoPaymentId: input.rozoPaymentId,
      eventType: input.eventType,
      reason,
    })
    if (!queued) return { ok: false, provider: 'stripe_crypto', deferred: 'awaiting_payout', reason, retryQueueFailed: true }
    return { ok: true, provider: 'stripe_crypto', deferred: 'awaiting_payout', reason, retryable: true, celoQueued: true }
  }

  async function settleClaimedStripeInvoice(): Promise<Record<string, unknown>> {
  // Checkout emergency stop (checkout-control.ts): nothing signed yet, so step
  // the claim back to payout_seen and index it for `resume` to re-drive.
  if (await checkoutDeliveryPaused(env)) return deferForCheckoutPause()

  // Funder tier (FUNDER_TIERS_ENABLED only; off = the legacy funder, no read).
  // The wallet the order actually paid out to pays (resolvePayingFunder); an
  // amount outside its nominal range only warns. Nothing is claimed,
  // reserved or signed on any refusal.
  let receiver: unknown = undefined
  let tierOrder: any = null
  if (funderTiersEnabled(env)) {
    const order = input.rozoPaymentId ? await fetchRozoPaymentForSettle(env, input.rozoPaymentId) : null
    receiver = order?.destination?.receiverAddress ?? order?.destination_receiver_address ?? null
    if (!order || typeof receiver !== 'string') {
      // Could not read the order right now: not a decision. Step back so a
      // later event (or the retry sweep) re-runs this path.
      await releaseClaim(env, invoiceKey, orderId, nowIso, 'payout_seen', null, {
        kind: 'funder_tier_order_unreadable',
      })
      return { ok: true, provider: 'stripe_crypto', deferred: 'funder_tier_order_unreadable', retryable: true }
    }
    tierOrder = order
    // ROZO Referral B3: an order carrying a referral marker is paid only
    // through the Coinbase voucher path. Nothing claimed or signed.
    if (orderCarriesReferralMarker(order)) {
      await finalizeClaim(env, invoiceKey, orderId, nowIso, 'manual_review', {
        failureReason: 'SUBSIDY_REQUIRED: order carries a referral marker (nothing signed)',
        event: { kind: 'referral_marker_refused', detail: { reason: 'SUBSIDY_REQUIRED' } },
      })
      return { ok: true, provider: 'stripe_crypto', status: 'manual_review' }
    }
  }
  const funder = resolvePayingFunder(env, 'stripe', invoiceAtomic, receiver)
  if (!funder.ok) {
    const code = funder.reason === 'receiver_not_tier_wallet' ? FUNDER_TIER_RECEIVER_MISMATCH_CODE : FUNDER_TIER_REFUSED_CODE
    console.error(`[stripe] funder tier refused (${funder.reason}) for ${maskInvoiceKey(invoiceKey)}`)
    await finalizeClaim(env, invoiceKey, orderId, nowIso, 'manual_review', {
      failureReason: `${code}: ${funder.reason} (nothing signed)`,
      event: { kind: 'funder_tier_refused', detail: { reason: funder.reason } },
    })
    return { ok: true, provider: 'stripe_crypto', status: 'manual_review', reason: code }
  }
  // Tiers on: the signer refuses an order that has not paid out yet (409
  // ORDER_NOT_PAID_OUT), and the payin_completed event arrives seconds before
  // the payout. Nothing reserved, claimed across channels or signed: step back
  // and wait for the payout webhook. Flag off: tierOrder is null, skipped.
  if (tierOrder && !orderPaidOutForSigner(tierOrder)) {
    return deferStripeAwaitingPayout(`order status ${String(tierOrder.status ?? 'unknown')}`.slice(0, 120))
  }
  if (funder.warning) {
    // Not awaited: the alert runs in the background and never blocks the pay.
    reportFunderRangeWarning(env, {
      site: 'stripe_settle',
      orderId: input.rozoPaymentId ?? null,
      invoiceId: maskInvoiceKey(invoiceKey),
      wallet: funder.tier,
      address: funder.address,
      amountAtomic: invoiceAtomic,
      nominal: funder.nominal,
      warning: funder.warning,
    })
  }
  const funderAddress = funder.address
  // The order re-read above (flag on); undefined while the flag is off.
  const tierOrderId = funderTiersEnabled(env) ? input.rozoPaymentId ?? undefined : undefined

  // Cross-channel claim (invoice-claim.ts): the UPI fiat channel may already be
  // settling this session. The per-record CAS above serializes Stripe-vs-Stripe;
  // this one serializes crypto-vs-UPI. Held elsewhere → terminal, never sign.
  const channelClaim = await claimInvoiceKey(env, invoiceKey, 'crypto', orderId)
  if (!channelClaim.ok) {
    await finalizeClaim(env, invoiceKey, orderId, nowIso, 'claimed_by_other_channel', {
      failureReason: `invoice already claimed by ${channelClaim.holder.channel} channel`,
      event: { kind: 'claimed_by_other_channel' },
    })
    return { ok: true, provider: 'stripe_crypto', status: 'claimed_by_other_channel' }
  }

  // Balance check against the funder's real on-chain balance (design §7:
  // Coinbase and Stripe compete for the same wallet). The shared KV
  // reservation counter was removed 2026-09-26 (it leaked and blocked payable
  // invoices); pay-invoice re-checks the balance as the final gate. If the
  // funder can't cover the ORIGINAL invoice, release the claim and defer.
  const balanceResult = await getBaseUsdcBalance(funderAddress, env.BASE_RPC_URL)
  const balance = balanceResult.balance
  if (balance !== null) {
    if (balance < invoiceAtomic) {
      // Insufficient: for payin this is normal (await payout); for payout it's a
      // real funding gap. Release the claim so a later event can retry.
      const releaseTo: StripeRouterStatus =
        input.eventType === 'payment_payout_completed'
          ? 'failed_insufficient_balance'
          : 'payout_seen'
      await releaseClaim(env, invoiceKey, orderId, nowIso, releaseTo, balance, {
        kind: 'balance_check',
        detail: {
          balance: balance.toString(),
          invoice: invoiceAtomic.toString(),
          sufficient: false,
        },
      })
      return {
        ok: true,
        deferred: 'insufficient_balance',
        provider: 'stripe_crypto',
        eventType: input.eventType,
      }
    }
  }

  // Atomically RESERVE the daily-spend headroom BEFORE signing (design §9). If
  // the reservation would exceed the daily cap, release everything and defer —
  // never sign past the cap. On success `spentBefore` is the pre-reservation
  // spend to hand pay-invoice as spent_today_atomic.
  const spentBefore = capClaim.stripeAlpha
    ? await updateStripeBudget(env, { op: 'spend', key: invoiceKey, amount: String(invoiceAtomic),
        owner: orderId, cap: String(dailyCapAtomic(env)), now: now.getTime(), until: Date.parse(capClaim.validBefore!) })
        .then(r => r.ok ? BigInt(r.before) : null)
    : await reserveDailySpend(env, now, invoiceAtomic)
  if (spentBefore === null) {
    await releaseClaim(env, invoiceKey, orderId, nowIso, 'payout_seen', balance, {
      kind: 'daily_cap_reached',
      detail: { invoice: invoiceAtomic.toString() },
    })
    return queueCapHold()
  }
  dailyReserved = true

  // Load the claimed record to read the locked binding + url for the call.
  const claimed = await loadStripeRecord(env, invoiceKey)
  if (
    !claimed ||
    !claimed.stripeUrlEncrypted ||
    !claimed.merchantAccount ||
    !claimed.invoiceAmountAtomic
  ) {
    // Should be impossible (we just claimed with these set) — treat as ambiguous
    // rather than risk anything. Release accounting; do NOT auto-retry.
    await releaseDailySpend(env, now, invoiceAtomic)
    await finalizeClaim(env, invoiceKey, orderId, nowIso, 'manual_review', {
      failureReason: 'claimed record vanished before call',
      event: { kind: 'stripe_confirm_error' },
    })
    return { ok: true, provider: 'stripe_crypto', status: 'manual_review' }
  }

  // Decrypt the capability in memory, only to hand it to pay-invoice. On any
  // decrypt failure (wrong/rotated-away key, tampered blob) we STOP — design
  // §12: never reconstruct the capability from elsewhere. No money moved yet,
  // so release the daily reservation and route to manual_review.
  let stripeUrl: string
  try {
    stripeUrl = await decryptCapability(claimed.stripeUrlEncrypted, env)
  } catch {
    await releaseDailySpend(env, now, invoiceAtomic)
    await finalizeClaim(env, invoiceKey, orderId, nowIso, 'manual_review', {
      failureReason: 'capability decrypt failed',
      event: { kind: 'stripe_capability_decrypt_failed' },
    })
    return { ok: true, provider: 'stripe_crypto', status: 'manual_review' }
  }

  // Re-check right before signing to narrow the stop/send window. Nothing
  // signed yet: hand today's headroom back and step the claim down.
  if (await checkoutDeliveryPaused(env)) {
    await releaseDailySpend(env, now, invoiceAtomic)
    dailyReserved = false
    return deferForCheckoutPause()
  }

  let payResult: StripePayInvoiceResult
  payInvoiceStarted = true
  try {
    payResult = await callStripePayInvoice(env, {
      stripeUrl,
      expectedMerchantAccount: claimed.merchantAccount,
      expectedAmountAtomic: claimed.invoiceAmountAtomic,
      spentTodayAtomic: spentBefore.toString(),
      expectedFunder: funder.expectedFunder,
      rozoPaymentId: tierOrderId,
    })
  } catch {
    // Defensive: callStripePayInvoice does not throw (it maps transport errors
    // to ambiguous), but if it ever does, treat as ambiguous — never retryable.
    payResult = { ok: false, status: 0, disabled: false, ambiguous: true, body: null }
  }

  // The record status is now the durable guard. The daily reservation is
  // settled below per outcome.

  // AMBIGUOUS outcome (transport error / 5xx / unparseable): pay-invoice MAY
  // have signed. Do NOT release the daily reservation (keep it counted,
  // conservatively) and mark a NON-retryable state for reconciliation — never
  // auto-retry, or we risk a double-sign. (P0-2)
  if (payResult.ambiguous) {
    await finalizeClaim(env, invoiceKey, orderId, nowIso, 'provider_submitted_ambiguous', {
      failureReason: `pay-invoice ambiguous (status ${payResult.status}) — needs reconciliation`,
      event: {
        kind: 'stripe_confirm_ambiguous',
        // `signed: false` is pay-invoice's explicit statement that it failed
        // BEFORE producing a Permit (pre-sign step: Stripe read, RPC read,
        // wallet registration). The retry sweep may then re-drive without the
        // grace period; absent/unknown keeps the conservative path.
        detail: { status: payResult.status, signed: payResultSignedFlag(payResult) },
      },
    })
    return {
      ok: true,
      provider: 'stripe_crypto',
      status: 'provider_submitted_ambiguous',
      ambiguous: true,
    }
  }

  if (payResult.disabled) {
    // EXPECTED in the shadow phase: pay-invoice fail-closed disabled. No money
    // moved → release the daily reservation. Not a failure, do not alert.
    await releaseDailySpend(env, now, invoiceAtomic)
    await finalizeClaim(env, invoiceKey, orderId, nowIso, 'provider_disabled', {
      event: { kind: 'stripe_fulfillment_disabled', detail: { status: payResult.status } },
    })
    return {
      ok: true,
      provider: 'stripe_crypto',
      status: 'provider_disabled',
      note: 'stripe fulfillment disabled (fail-closed) — orchestration wired, no money moved',
    }
  }

  if (payResult.ok) {
    // Accepted. Keep the daily reservation (spend really happened). Terminal
    // `paid` is confirmed later by the status reconciler; store a WHITELISTED
    // projection of the provider result (never the raw body — it could echo a
    // Stripe url/client_secret/pk). (P1-2)
    await finalizeClaim(env, invoiceKey, orderId, nowIso, 'provider_submitted', {
      providerResult: safeProviderResult(payResult),
      event: { kind: 'stripe_confirm_submitted', detail: { status: payResult.status } },
    })
    return { ok: true, provider: 'stripe_crypto', status: 'provider_submitted' }
  }

  // Definite provider REJECTION (a real HTTP status with a non-ok, non-403
  // body — pay-invoice explicitly refused, e.g. 400/409/422). Money did not
  // move → release the daily reservation. This IS retryable (a later corrected
  // event can retry), so return to payout_seen rather than a stuck state.
  await releaseDailySpend(env, now, invoiceAtomic)
  // Tiers on: the signer read the order before signing and found it not paid
  // out yet (409, signed:false). Not a failure: step the claim back and wait
  // for the payout, no alert. The next attempt claims and is checked again.
  if (funder.expectedFunder && isSignerNotPaidOutYet(payResult.status, payResult.body)) {
    const code = String((payResult.body as Record<string, unknown>).code)
    return deferStripeAwaitingPayout(`signer ${code}`)
  }
  const refusalCode = (() => {
    const b = payResult.body as Record<string, unknown> | null
    return b && typeof b === 'object' && typeof b.code === 'string' ? b.code.slice(0, 64) : null
  })()
  await finalizeClaim(env, invoiceKey, orderId, nowIso, 'failed_provider', {
    // Flag off: the same text as before. Flag on: the signer's code is kept
    // (order-check refusals like ORDER_UNDERPAID, all signed:false).
    failureReason: funderTiersEnabled(env) && refusalCode
      ? `pay-invoice ${payResult.status} ${refusalCode} (nothing signed)`
      : `pay-invoice ${payResult.status}`,
    event: { kind: 'stripe_fulfillment_failed', detail: { status: payResult.status } },
  })
  // Flag on: a definite signer refusal (order check, tier cross-check) pages
  // ops; nothing was signed. Never blocks; flag off unchanged.
  if (funderTiersEnabled(env) && alertSinkConfigured(env)) {
    await sendAlert(
      env,
      redactForAlert(
        `[MPP Router] 🚨 Stripe invoice NOT paid: pay-invoice refused before signing\n` +
          `Invoice: ${maskInvoiceKey(invoiceKey)}, Rozo payment ${(input.rozoPaymentId ?? '?').slice(0, 8)}\n` +
          `Reason: pay-invoice ${payResult.status} ${refusalCode ?? ''}\n` +
          `Nothing was signed. Check the order against the invoice before any manual payment.`,
      ),
    ).catch(() => false)
  }
  return { ok: true, provider: 'stripe_crypto', status: 'failed_provider' }
  }
}

// pay-invoice's `signed` flag on an error body: false = it failed before a
// Permit was produced (nothing could have moved), true = a Permit was handed
// to Stripe's relayer, null = the response did not say.
function payResultSignedFlag(result: StripePayInvoiceResult): boolean | null {
  const body = result.body as Record<string, unknown> | null
  return body && typeof body === 'object' && typeof body.signed === 'boolean' ? body.signed : null
}

// Whitelist projection of a pay-invoice result for storage in the record. NEVER
// store the raw downstream body — it could echo the Stripe url, client_secret,
// or a pk_. Only router-relevant scalars survive. (P1-2)
export function safeProviderResult(result: StripePayInvoiceResult): Record<string, unknown> {
  const body = result.body as Record<string, unknown> | null
  const pick = (k: string) =>
    body && typeof body === 'object' && (typeof body[k] === 'string' || typeof body[k] === 'boolean' || typeof body[k] === 'number')
      ? body[k]
      : undefined
  return {
    ok: result.ok,
    status: result.status,
    success: pick('success'),
    state: pick('state'),
    provider: pick('provider'),
    // Stripe's relayer settlement tx when pay-invoice's poll saw it: the
    // session-bound evidence the on-chain closer prefers (not a capability).
    blockchainTxId: pick('blockchainTxId'),
  }
}

// Release a held claim back to `releaseTo` (a non-in-flight state). Used when we bail AFTER claiming but BEFORE the
// pay-invoice call (balance/cap gates). Atomic via CAS; monotonic-safe.
async function releaseClaim(
  env: Env,
  invoiceKey: string,
  orderId: string,
  nowIso: string,
  releaseTo: StripeRouterStatus,
  balance: bigint | null,
  event: { kind: string; detail?: unknown },
): Promise<void> {
  await updateStripeRecord<true>(env, invoiceKey, orderId, (rec) => {
    // Only step down from the claim we hold; never clobber a terminal state.
    if (rec.status === 'provider_paying') {
      rec.status = releaseTo
      if (event.kind === 'daily_cap_reached') rec.dailyCapDeferred = true
      if (releaseTo === 'failed_insufficient_balance') {
        rec.failureReason = 'funder available < invoice'
      }
    }
    rec.funderBalanceAtomic = balance?.toString() ?? rec.funderBalanceAtomic
    rec.events.push({ kind: event.kind, at: nowIso, detail: event.detail })
    return { rec, result: true }
  })
}

// Serialize expiry against webhook claims. Never report a paid or submitted
// invoice as unpaid. Retry the notification if delivery failed after the CAS.
export async function expireStripeCap(env: Env, entry: CeloRetryEntry): Promise<boolean> {
  const key = invoiceKeyFromOrderId(entry.ref)
  const reason = 'Stripe daily cap: deadline reached or unknown'
  const notify = await updateStripeRecord<boolean>(env, key, entry.ref, (rec) => {
    if (rec.status === 'provider_paying') throw new Error('Stripe claim in progress')
    if (rec.dailyCapDeferred && ['payout_seen', 'payin_seen', 'rozo_payment_created'].includes(rec.status)) {
      rec.status = 'manual_review'
      rec.failureReason = reason
    }
    return { rec, result: rec.status === 'manual_review' && rec.failureReason === reason }
  })
  return !notify || notifyStripeCap(env, entry, true)
}

// Finalize a held claim to a definite outcome state. Atomic via CAS. Never
// downgrades a terminal `paid`. Stores only whitelisted providerResult.
async function finalizeClaim(
  env: Env,
  invoiceKey: string,
  orderId: string,
  nowIso: string,
  finalStatus: StripeRouterStatus,
  opts: {
    failureReason?: string
    providerResult?: Record<string, unknown>
    event: { kind: string; detail?: unknown }
  },
): Promise<void> {
  await updateStripeRecord<true>(env, invoiceKey, orderId, (rec) => {
    if (rec.status !== 'paid') rec.status = finalStatus
    if (opts.failureReason !== undefined) rec.failureReason = opts.failureReason
    if (finalStatus === 'provider_disabled') rec.failureReason = null
    if (opts.providerResult !== undefined) rec.providerResult = opts.providerResult
    rec.events.push({ kind: opts.event.kind, at: nowIso, detail: opts.event.detail })
    return { rec, result: true }
  })
}

// Funder wallet — read from the leaf module src/funder-address.ts (not from
// webhook.ts, which would be an import cycle); equals webhook.ts FUNDER_WALLET.
export const FUNDER_WALLET = BASE_FUNDER_ADDRESS

// ── Status (design §11) ─────────────────────────────────────────────────────

export async function loadStripeRecordForStatus(
  env: Env,
  invoiceKey: string,
): Promise<StripeFulfillmentRecord | null> {
  return loadStripeRecord(env, invoiceKey)
}

// Safe projection of a Stripe fulfillment record for the public status endpoint.
// NEVER includes stripeUrl (replayable) or raw provider secrets.
export function pickStripeRouterStateSafe(rec: StripeFulfillmentRecord | null) {
  if (!rec) return null
  return {
    status: rec.status,
    failureReason: rec.failureReason,
    paidAt: rec.paidAt,
    invoiceAmountAtomic: rec.invoiceAmountAtomic,
    funderBalanceAtomic: rec.funderBalanceAtomic,
    merchantAccount: rec.merchantAccount,
  }
}

// ── Provider reconciliation (the "status reconciler" the states above assume) ─
//
// The webhook layer only ever advances a record to provider_submitted (or
// leaves it provider_paying if the request died mid-settlement — see the
// safety net in handleStripeWebhookEvent). Terminal `paid` was documented as
// "confirmed later by the status reconciler", but no reconciler existed, so a
// settled invoice reported provider_paying forever (2026-09-17 incident: Rozo's
// webhook sender aborts at 10s, the inline pay-invoice call outlived it, Stripe
// showed PAID, our record never moved).
//
// This asks Stripe for the live Payin Session state (read-only, via the
// encrypted capability we already hold) and advances the record:
//   fulfillment_complete / succeeded  → paid
//   failed / canceled / error         → failed_provider (terminal, human-gated)
//   anything else                     → unchanged (still in flight)
// Only in-flight records are ever touched; terminal states are never
// downgraded (monotonic CAS). Throttled per record so a polling UI cannot turn
// the public status endpoint into a Stripe request amplifier.

const RECONCILE_IN_FLIGHT = new Set<StripeRouterStatus>([
  'provider_paying',
  'provider_submitted',
  'provider_submitted_ambiguous',
])
// Only the state the pay-stripe-crypto runbook documents as "merchant has been
// credited". Earlier states (purchase_complete, fulfillment_initiated) mean the
// customer leg landed but the merchant is not paid yet; `succeeded` is not a
// documented Payin Session fulfillment state and is deliberately NOT accepted.
const STRIPE_PAID_STATES = new Set(['fulfillment_complete'])
const STRIPE_FAILED_STATES = new Set(['failed', 'canceled', 'error'])
export const RECONCILE_MIN_INTERVAL_MS = 15_000
export const RECONCILE_GONE_ESCALATE_AFTER = 3
// Per cron sweep: bounded so a burst of stuck records cannot turn the cron
// into a Stripe request storm. The sweep runs every 2 minutes.
export const RECONCILE_SWEEP_MAX = 20

export type StripeReconcileOutcome =
  | { checked: false; reason: 'no_record' | 'not_in_flight' | 'no_capability' | 'throttled' }
  | { checked: true; providerState: string; transition: 'paid' | 'failed_provider' | null }
  | { checked: true; error: string; transition: 'manual_review' | null }

export async function reconcileStripeRecordWithProvider(
  env: Env,
  invoiceKey: string,
  now: Date,
  opts: { minIntervalMs?: number } = {},
): Promise<StripeReconcileOutcome> {
  const rec = await loadStripeRecord(env, invoiceKey)
  if (!rec) return { checked: false, reason: 'no_record' }
  if (!RECONCILE_IN_FLIGHT.has(rec.status)) return { checked: false, reason: 'not_in_flight' }
  if (!rec.stripeUrlEncrypted) return { checked: false, reason: 'no_capability' }
  const minInterval = opts.minIntervalMs ?? RECONCILE_MIN_INTERVAL_MS
  const nowIso = now.toISOString()
  const orderId = rec.orderId

  // Claim the throttle interval INSIDE the CAS so concurrent status polls
  // cannot all read the stale timestamp and each hit Stripe. Stamping first
  // also throttles a failing provider call.
  const claimed = await updateStripeRecord<boolean>(env, invoiceKey, orderId, (r) => {
    if (!RECONCILE_IN_FLIGHT.has(r.status)) return { noop: false }
    const last = r.lastProviderCheckAt ? Date.parse(r.lastProviderCheckAt) : NaN
    if (Number.isFinite(last) && now.getTime() - last < minInterval) return { noop: false }
    r.lastProviderCheckAt = nowIso
    return { rec: r, result: true }
  })
  if (!claimed) return { checked: false, reason: 'throttled' }

  let providerState: string
  let blockchainTxId: string | null = null
  try {
    // Decrypt in memory only to query Stripe; the URL never leaves this scope.
    const stripeUrl = await decryptCapability(rec.stripeUrlEncrypted, env)
    const live = await resolveStripeInvoice(stripeUrl)
    providerState = live.state
    blockchainTxId = live.transaction?.blockchainTxId ?? null
  } catch (err) {
    const error =
      err instanceof StripeResolveError ? `stripe_${err.kind}` : 'provider_check_failed'
    const gone = error === 'stripe_expired'
    let escalated = false
    await updateStripeRecord<true>(env, invoiceKey, orderId, (r) => {
      r.providerGoneChecks = gone ? (r.providerGoneChecks ?? 0) + 1 : 0
      r.events.push({ kind: 'stripe_reconcile_error', at: nowIso, detail: { error } })
      // Stripe stops resuming a session some time after it completes (observed
      // 410 ~30 min after fulfillment on 2026-09-17). Once that has happened
      // repeatedly the provider can never confirm this record, so park it in
      // the human-gated terminal state instead of pretending it is still in
      // flight (and instead of hitting Stripe every sweep forever).
      if (gone && RECONCILE_IN_FLIGHT.has(r.status) && r.providerGoneChecks >= RECONCILE_GONE_ESCALATE_AFTER) {
        r.status = 'manual_review'
        r.failureReason =
          'stripe session no longer resumable (410) while settlement was in flight — confirm merchant credit by hand'
        r.events.push({ kind: 'stripe_reconcile_manual_review', at: nowIso, detail: { error } })
        escalated = true
      }
      return { rec: r, result: true }
    })
    return { checked: true, error, transition: escalated ? 'manual_review' : null }
  }

  let transition: 'paid' | 'failed_provider' | null = null
  if (STRIPE_PAID_STATES.has(providerState)) transition = 'paid'
  else if (STRIPE_FAILED_STATES.has(providerState)) transition = 'failed_provider'

  await updateStripeRecord<true>(env, invoiceKey, orderId, (r) => {
    const detail = { state: providerState, blockchainTxId }
    r.providerGoneChecks = 0
    // Re-check under CAS: another isolate may have finalized meanwhile.
    if (transition && RECONCILE_IN_FLIGHT.has(r.status)) {
      r.status = transition
      if (transition === 'paid') {
        r.paidAt = nowIso
        r.failureReason = null
      } else {
        r.failureReason = `stripe session state "${providerState}" after settlement attempt`
      }
      const prev =
        r.providerResult && typeof r.providerResult === 'object'
          ? (r.providerResult as Record<string, unknown>)
          : {}
      r.providerResult = { ...prev, reconciledState: providerState, blockchainTxId }
      r.events.push({ kind: `stripe_reconciled_${transition}`, at: nowIso, detail })
    } else {
      r.events.push({ kind: 'stripe_reconcile_checked', at: nowIso, detail })
    }
    return { rec: r, result: true }
  })
  return { checked: true, providerState, transition }
}

// ── Ambiguous auto-retry (2026-10-26, cpis_1UUso…) ──────────────────────────
//
// `provider_submitted_ambiguous` used to be a dead end: the record held the
// invoice forever ("never re-fire") and the only way out was a human. On
// 2026-10-26 a 5xx from pay-invoice (its pre-sign step failed: public Base RPC /
// Stripe read) parked a $5.80 order for good while Stripe still showed the
// session untouched in `checkout`; the founder paid by hand. Founder decision
// the same day: the router may retry on its own when it can prove nothing was
// signed. Proof = Stripe's own live state is still pre-purchase (`initialized`
// / `checkout`) with no blockchain tx; a submitted Permit moves the session
// out of those states. Bounded: a grace period after the ambiguous answer
// (skipped only when pay-invoice itself said `signed:false`) and a cap on
// automatic attempts; beyond the cap the record waits for a human exactly as
// before. The retry goes through the unchanged settlement path (same claim
// holder, same balance / cap / pause checks), nothing is bypassed.

export const AMBIGUOUS_RETRY_GRACE_MS = 3 * 60 * 1000
export const AMBIGUOUS_MAX_AUTO_RETRIES = 2
export const AMBIGUOUS_RETRY_SAFE_STATES = new Set(['initialized', 'checkout'])
const AMBIGUOUS_EVENT_KINDS = new Set(['stripe_confirm_ambiguous', 'stripe_settlement_threw'])

export type AmbiguousRetryOutcome =
  | {
      retried: false
      reason:
        | 'no_record'
        | 'not_ambiguous'
        | 'no_capability'
        | 'provider_check_failed'
        | 'live_state_unsafe'
        | 'grace'
        | 'retries_exhausted'
        | 'lost_race'
      liveState?: string
    }
  | { retried: true; attempt: number; liveState: string; summary: Record<string, unknown> }

function lastAmbiguousEvent(rec: StripeFulfillmentRecord): { at: string; signed: boolean | null } | null {
  for (let i = rec.events.length - 1; i >= 0; i--) {
    const e = rec.events[i]
    if (!AMBIGUOUS_EVENT_KINDS.has(e.kind)) continue
    const d = e.detail as Record<string, unknown> | undefined
    return { at: e.at, signed: d && typeof d.signed === 'boolean' ? d.signed : null }
  }
  return null
}

function lastReconcileCheck(rec: StripeFulfillmentRecord): { at: string; state: string; blockchainTxId: string | null } | null {
  for (let i = rec.events.length - 1; i >= 0; i--) {
    const e = rec.events[i]
    if (e.kind !== 'stripe_reconcile_checked') continue
    const d = e.detail as Record<string, unknown> | undefined
    if (!d || typeof d.state !== 'string') return null
    return { at: e.at, state: d.state, blockchainTxId: typeof d.blockchainTxId === 'string' ? d.blockchainTxId : null }
  }
  return null
}

/**
 * Re-drive one `provider_submitted_ambiguous` record when Stripe proves the
 * previous attempt never reached a purchase. `source: 'cron'` applies the
 * grace period and the automatic cap; `source: 'admin'` (the retry endpoint)
 * skips both but still requires the live-state proof, and is recorded with
 * who/why. Never fires for any other status.
 */
export async function retryAmbiguousStripeRecord(
  env: Env,
  invoiceKey: string,
  now: Date,
  opts: { source: 'cron' | 'admin'; evidence?: string; retriedBy?: string },
): Promise<AmbiguousRetryOutcome> {
  const rec = await loadStripeRecord(env, invoiceKey)
  if (!rec) return { retried: false, reason: 'no_record' }
  if (rec.status !== 'provider_submitted_ambiguous') return { retried: false, reason: 'not_ambiguous' }
  if (!rec.stripeUrlEncrypted) return { retried: false, reason: 'no_capability' }

  // Live proof. The cron reuses the read the reconciler just made in this
  // sweep: the SUCCESSFUL check event must be the reconciler's latest stamp
  // (a failed lookup stamps lastProviderCheckAt without a checked event, so an
  // older `checkout` can never pass as current). Anything older, or an admin
  // call, reads Stripe again.
  const checked = lastReconcileCheck(rec)
  const stamp = rec.lastProviderCheckAt ? Date.parse(rec.lastProviderCheckAt) : NaN
  const fresh =
    !!checked &&
    Number.isFinite(stamp) &&
    Date.parse(checked.at) >= stamp &&
    now.getTime() - Date.parse(checked.at) <= RECONCILE_MIN_INTERVAL_MS
  let live: { state: string; blockchainTxId: string | null }
  if (opts.source === 'cron' && fresh) {
    live = { state: checked!.state, blockchainTxId: checked!.blockchainTxId }
  } else {
    try {
      const stripeUrl = await decryptCapability(rec.stripeUrlEncrypted, env)
      const inv = await resolveStripeInvoice(stripeUrl)
      live = { state: inv.state, blockchainTxId: inv.transaction?.blockchainTxId ?? null }
    } catch {
      return { retried: false, reason: 'provider_check_failed' }
    }
  }
  if (!AMBIGUOUS_RETRY_SAFE_STATES.has(live.state) || live.blockchainTxId) {
    return { retried: false, reason: 'live_state_unsafe', liveState: live.state }
  }

  const attempts = rec.ambiguousRetries ?? 0
  const last = lastAmbiguousEvent(rec)
  if (opts.source === 'cron') {
    if (attempts >= AMBIGUOUS_MAX_AUTO_RETRIES) return { retried: false, reason: 'retries_exhausted', liveState: live.state }
    const grace = last?.signed === false ? 0 : AMBIGUOUS_RETRY_GRACE_MS
    const since = last ? now.getTime() - (Date.parse(last.at) || 0) : Number.POSITIVE_INFINITY
    if (since < grace) return { retried: false, reason: 'grace', liveState: live.state }
  }

  const nowIso = now.toISOString()
  const attempt = attempts + 1
  // The CAS is bound to the attempt we inspected: same generation and the
  // same ambiguous answer. A concurrent retry that already re-fired (and went
  // ambiguous again) changes both, so a caller holding older proof is refused
  // instead of reopening settlement on stale evidence.
  const stepped = await updateStripeRecord<boolean>(env, invoiceKey, rec.orderId, (r) => {
    if (r.status !== 'provider_submitted_ambiguous') return { noop: false }
    if ((r.ambiguousRetries ?? 0) !== attempts) return { noop: false }
    const cur = lastAmbiguousEvent(r)
    if ((cur?.at ?? null) !== (last?.at ?? null)) return { noop: false }
    r.status = 'payout_seen'
    r.failureReason = null
    r.ambiguousRetries = attempt
    r.events.push({
      kind: 'stripe_ambiguous_retry',
      at: nowIso,
      detail: {
        source: opts.source,
        attempt,
        liveState: live!.state,
        ...(opts.retriedBy ? { retriedBy: opts.retriedBy } : {}),
        ...(opts.evidence ? { evidence: opts.evidence } : {}),
      },
    })
    return { rec: r, result: true }
  })
  if (!stepped) return { retried: false, reason: 'lost_race', liveState: live.state }

  // The ambiguous attempt kept its daily-cap reservation (conservatively,
  // "may have signed"). Stripe just proved it did not, so hand that headroom
  // back before the settlement path reserves again for this attempt.
  if (last && rec.invoiceAmountAtomic) {
    try {
      await releaseDailySpend(env, new Date(Date.parse(last.at) || now.getTime()), BigInt(rec.invoiceAmountAtomic))
    } catch {
      // Best effort: over-counting the cap only makes the router more cautious.
    }
  }

  const summary = await handleStripeWebhookEvent(
    env,
    {
      eventId: `ambiguous-retry:${invoiceKey}:${attempt}`,
      eventType: 'payment_payout_completed',
      orderId: rec.orderId,
      rozoPaymentId: rec.rozoPaymentId,
      invoiceAmountStr: null,
    },
    now,
  )
  return { retried: true, attempt, liveState: live.state, summary }
}

/**
 * Cron sweep: reconcile every in-flight Stripe record against the provider.
 * Runs on the 2-minute schedule so a settlement whose webhook request died
 * (2026-09-17) is confirmed while Stripe still lets us read the session,
 * whether or not anybody polls invoice-status. Swallows its own errors: a
 * monitor that can break the cron it rides on is strictly worse than none.
 */
export async function sweepInFlightStripeRecords(
  env: Env,
  now: Date = new Date(),
): Promise<{ scanned: number; inFlight: number; checked: number; transitions: string[] }> {
  const out = { scanned: 0, inFlight: 0, checked: 0, transitions: [] as string[] }
  let values: string[]
  try {
    values = await casScan(env, 'invoice-fulfillment:v2:stripe_crypto:')
  } catch {
    return out
  }
  out.scanned = values.length
  const inFlight = values
    .map(parseRecord)
    .filter((r): r is StripeFulfillmentRecord => !!r && RECONCILE_IN_FLIGHT.has(r.status))
  out.inFlight = inFlight.length
  // Fair scheduling under the per-run bound: least-recently-checked first
  // (never-checked records first of all), so a few long-running `processing`
  // records at the head of storage order cannot starve the rest.
  const checkedAt = (r: StripeFulfillmentRecord) =>
    r.lastProviderCheckAt ? Date.parse(r.lastProviderCheckAt) || 0 : 0
  inFlight.sort((a, b) => checkedAt(a) - checkedAt(b))
  const justPaid = new Set<string>()
  for (const rec of inFlight.slice(0, RECONCILE_SWEEP_MAX)) {
    try {
      const r = await reconcileStripeRecordWithProvider(env, rec.invoiceKey, now)
      if (r.checked) out.checked++
      if (r.checked && r.transition === 'paid') justPaid.add(rec.invoiceKey)
      if (r.checked && r.transition) out.transitions.push(`${maskInvoiceKey(rec.invoiceKey)}:${r.transition}`)
      // An ambiguous record that Stripe still shows as untouched is re-driven
      // (bounded, after a grace period). The live state comes from the check
      // the reconciler just recorded, so Stripe is read once per sweep.
      if (r.checked && 'providerState' in r && !r.transition && rec.status === 'provider_submitted_ambiguous') {
        const retry = await retryAmbiguousStripeRecord(env, rec.invoiceKey, now, { source: 'cron' })
        if (retry.retried) out.transitions.push(`${maskInvoiceKey(rec.invoiceKey)}:retry#${retry.attempt}`)
      }
    } catch {
      // next record
    }
  }
  // Report delivery to Rozo for paid records (including ones the loop above
  // just confirmed). Report-only: never touches settlement state.
  try {
    await sweepStripeDeliveredReports(env, values, justPaid, now)
  } catch {
    // best effort
  }
  // After reconciling, so an order the provider just confirmed paid is never
  // ticketed. Uses the pre-reconcile snapshot only to pick candidates; the
  // claim re-reads the live record.
  try {
    await sweepStripeStuckTickets(env, values, now)
  } catch {
    // tickets are best effort
  }
  return out
}

// ── Delivered report to Rozo ────────────────────────────────────────────────
//
// rozo-intents-api pages "merchant has not confirmed delivery" (10 min) and
// escalates (2 h) for every merchant payment whose payout completed but whose
// merchant_delivered_at is still null. The Coinbase path reports delivery
// (webhook.ts / coinbase-sweep.ts); this is the same report for Stripe Crypto
// records once they reach `paid`. Report-only: it never calls pay-invoice and
// never changes the settlement status. Same semantics as the Coinbase sweep:
// only HTTP 200 sets deliveredReported (never cleared), a 409 inside the
// pending window is "Rozo payout not done yet" and is not counted, any other
// failure counts toward DELIVERED_MAX_ATTEMPTS and alerts once on give-up.

export const STRIPE_DELIVERED_SWEEP_MAX = 20
const STRIPE_DELIVERED_PENDING_RECHECK_MS = 6 * 60 * 1000

function needsDeliveredReport(rec: StripeFulfillmentRecord, now: number): boolean {
  if (rec.status !== 'paid' || rec.deliveredReported || !rec.rozoPaymentId) return false
  if ((rec.deliveredReportAttempts ?? 0) >= DELIVERED_MAX_ATTEMPTS) return false
  const pendingAt = rec.deliveredPendingAt ? Date.parse(rec.deliveredPendingAt) : NaN
  if (Number.isFinite(pendingAt) && now - pendingAt < STRIPE_DELIVERED_PENDING_RECHECK_MS) return false
  return true
}

export type StripeDeliveredOutcome = 'skipped' | 'reported' | 'pending' | 'failed'

/** Never throws. Re-reads the live record before and after the Rozo call. */
export async function reportStripeDelivered(
  env: Env,
  invoiceKey: string,
  now: Date = new Date(),
): Promise<StripeDeliveredOutcome> {
  try {
    if (!deliveredReportEnabled(env)) return 'skipped'
    const nowMs = now.getTime()
    const nowIso = now.toISOString()
    const rec = await loadStripeRecord(env, invoiceKey)
    if (!rec || !needsDeliveredReport(rec, nowMs)) return 'skipped'
    const rep = await reportDeliveredToRozo(env, rec.rozoPaymentId!, rec.orderId)
    if (rep.ok) {
      await updateStripeRecord<true>(env, invoiceKey, rec.orderId, (r) => {
        r.deliveredReported = true
        r.events.push({ kind: 'delivered_reported', at: nowIso, detail: { status: rep.status } })
        return { rec: r, result: true }
      })
      return 'reported'
    }
    if (deliveredReportStillPending(rep, rec, nowMs)) {
      // Rozo's payout to us has not completed yet: waiting, not a failure. No
      // attempt counted and no event (the sweep would flood the record).
      await updateStripeRecord<true>(env, invoiceKey, rec.orderId, (r) => {
        if (r.deliveredReported) return { noop: true }
        r.deliveredPendingAt = nowIso
        return { rec: r, result: true }
      })
      return 'pending'
    }
    const giveUp = await updateStripeRecord<number | null>(env, invoiceKey, rec.orderId, (r) => {
      if (r.deliveredReported) return { noop: null }
      r.deliveredReportAttempts = (r.deliveredReportAttempts ?? 0) + 1
      r.events.push({ kind: 'delivered_report_failed', at: nowIso, detail: { status: rep.status } })
      if (r.deliveredReportAttempts >= DELIVERED_MAX_ATTEMPTS && !r.alertedDeliveredGiveUp) {
        r.alertedDeliveredGiveUp = true
        return { rec: r, result: r.deliveredReportAttempts }
      }
      return { rec: r, result: null }
    })
    if (giveUp !== null) {
      await sendStripeDeliveredGiveUpAlert(env, rec, giveUp, rep.status)
    }
    return 'failed'
  } catch (err) {
    console.warn(
      `[stripe-delivered] ${maskInvoiceKey(invoiceKey)} error (non-fatal): ${
        err instanceof Error ? err.message : String(err)
      }`,
    )
    return 'failed'
  }
}

async function sendStripeDeliveredGiveUpAlert(
  env: Env,
  rec: StripeFulfillmentRecord,
  attempts: number,
  status: number,
): Promise<void> {
  try {
    const text = maskAddresses(
      [
        `[MPP Router] ⚠️ Delivery report to Rozo failed ${attempts} times (last HTTP ${status})`,
        `Invoice: stripe_crypto ${maskInvoiceKey(rec.invoiceKey)} (${fmtAtomicUsd(rec.invoiceAmountAtomic) ?? '?'} USDC), Rozo payment ${(rec.rozoPaymentId ?? '?').slice(0, 8)}`,
        'The invoice IS paid on Stripe; only the Rozo delivered marker is missing.',
        `At: ${new Date().toISOString()}`,
      ].join('\n'),
    )
    if (!alertSinkConfigured(env)) {
      console.warn(`[stripe-delivered] alert SKIPPED (no alert channel configured): ${text}`)
      return
    }
    await sendAlert(env, redactForAlert(text))
  } catch {
    // never throws
  }
}

/**
 * Cron part of sweepInFlightStripeRecords: report delivery for paid records
 * not yet reported (backfills records paid before this existed). Candidates
 * come from the pre-reconcile snapshot plus the records the reconcile loop
 * just moved to paid; each report re-reads the live record. Bounded per run,
 * never-pending first, then the longest-waiting pending ones.
 */
async function sweepStripeDeliveredReports(
  env: Env,
  values: string[],
  justPaid: Set<string>,
  now: Date,
): Promise<void> {
  if (!deliveredReportEnabled(env)) return
  const nowMs = now.getTime()
  const keys = new Map<string, number>()
  for (const rec of values.map(parseRecord)) {
    if (!rec) continue
    if (justPaid.has(rec.invoiceKey) || needsDeliveredReport(rec, nowMs)) {
      keys.set(rec.invoiceKey, rec.deliveredPendingAt ? Date.parse(rec.deliveredPendingAt) || 0 : -1)
    }
  }
  const ordered = [...keys.entries()].sort((a, b) => a[1] - b[1]).map(([k]) => k)
  for (const key of ordered.slice(0, STRIPE_DELIVERED_SWEEP_MAX)) {
    await reportStripeDelivered(env, key, now)
  }
}

// ── Stuck-order Intercom tickets (support automation S3) ────────────────────
//
// Rule (growth design v3 §4.1 S3): the customer's payment was received more
// than 15 minutes ago and the merchant invoice is still not paid → stuck.
// "Received" is the first payin/payout webhook event on the record. Only
// orders whose payin landed within the last 2 h are watched, so historical
// records never flood Intercom on deploy. An in-flight record is ticketed only
// right after the reconciler actually asked Stripe about it (a reconcile event
// within the last 5 min, and the record is still not paid), never on a stale
// local status. One ticket per order, claimed under CAS before the call, never
// retried; at most STUCK_TICKETS_PER_RUN per sweep.

export const STRIPE_STUCK_AFTER_MS = 15 * 60 * 1000
const STRIPE_STUCK_WATCH_MS = 2 * 60 * 60 * 1000
const PROVIDER_CHECK_FRESH_MS = 5 * 60 * 1000
export const STUCK_TICKETS_PER_RUN = 5
const PAYIN_EVENT_KINDS = new Set(['payment_payin_completed', 'payment_payout_completed'])

function stripePayinAtMs(rec: StripeFulfillmentRecord): number | null {
  let min: number | null = null
  for (const e of rec.events ?? []) {
    if (!PAYIN_EVENT_KINDS.has(e.kind)) continue
    const t = Date.parse(e.at)
    if (Number.isFinite(t) && (min === null || t < min)) min = t
  }
  return min
}

// `candidateOnly` skips the provider-freshness test: the sweep picks
// candidates from its pre-reconcile snapshot, and the live re-read inside the
// claim applies the full rule.
function isStripeStuck(rec: StripeFulfillmentRecord, now: number, candidateOnly = false): boolean {
  if (rec.stuckTicketAt || rec.manualResolution) return false
  if (rec.status === 'paid' || rec.status === 'rozo_payment_created') return false
  const payin = stripePayinAtMs(rec)
  if (payin === null) return false
  const age = now - payin
  if (age <= STRIPE_STUCK_AFTER_MS || age > STRIPE_STUCK_WATCH_MS) return false
  if (RECONCILE_IN_FLIGHT.has(rec.status) && !candidateOnly) {
    const checked = lastReconcileAtMs(rec)
    return checked !== null && now - checked <= PROVIDER_CHECK_FRESH_MS
  }
  return true
}

// Latest SUCCESSFUL Stripe read that left the record in flight (i.e. Stripe
// itself says not paid yet). Failed reads and throttle claims do not count:
// an unreadable provider is not evidence of "unpaid". Records Stripe keeps
// refusing escalate to manual_review, which is ticketed on its own.
function lastReconcileAtMs(rec: StripeFulfillmentRecord): number | null {
  let max: number | null = null
  for (const e of rec.events ?? []) {
    if (e.kind !== 'stripe_reconcile_checked') continue
    const t = Date.parse(e.at)
    if (Number.isFinite(t) && (max === null || t > max)) max = t
  }
  return max
}

function fmtAtomicUsd(atomic: string | null): string | null {
  if (!atomic) return null
  try {
    return (Number(BigInt(atomic)) / 1e6).toFixed(2)
  } catch {
    return null
  }
}

/** Never throws. Returns true when a ticket call was made for this record. */
async function maybeOpenStripeStuckTicket(env: Env, invoiceKey: string, now: Date): Promise<boolean> {
  const nowMs = now.getTime()
  const current = await loadStripeRecord(env, invoiceKey)
  if (!current || !isStripeStuck(current, nowMs)) return false
  // Claim under CAS (re-checked on the live record) so two overlapping sweeps
  // cannot both open a ticket for the same order.
  const claimed = await updateStripeRecord<StripeFulfillmentRecord | null>(env, invoiceKey, current.orderId, (r) => {
    if (!isStripeStuck(r, nowMs)) return { noop: null }
    r.stuckTicketAt = now.toISOString()
    r.events.push({ kind: 'stuck_ticket_claimed', at: now.toISOString(), detail: { status: r.status } })
    return { rec: r, result: r }
  })
  if (!claimed) return false
  const payin = stripePayinAtMs(claimed)
  await openStuckOrderTicket(env, {
    orderId: claimed.rozoPaymentId || claimed.orderId,
    providerRef: `stripe_crypto_${maskInvoiceKey(claimed.invoiceKey)}`,
    provider: 'stripe_crypto',
    status: claimed.status,
    reason: claimed.failureReason
      ? `Merchant invoice not paid 15+ min after payin: ${claimed.failureReason}`
      : 'Merchant invoice not paid 15+ min after payin. Check the Stripe session; never re-fire pay-invoice for an in-flight record.',
    paymentReceivedAt: payin !== null ? new Date(payin).toISOString() : null,
    amountUsd: fmtAtomicUsd(claimed.invoiceAmountAtomic),
    chain: null,
  })
  return true
}

async function sweepStripeStuckTickets(env: Env, values: string[], now: Date): Promise<void> {
  // Unconfigured → claim nothing, so orders are ticketed once it is set.
  if (!ticketsConfigured(env)) return
  let opened = 0
  for (const rec of values.map(parseRecord)) {
    if (opened >= STUCK_TICKETS_PER_RUN) break
    if (!rec || !isStripeStuck(rec, now.getTime(), true)) continue
    try {
      if (await maybeOpenStripeStuckTicket(env, rec.invoiceKey, now)) opened++
    } catch {
      // next record
    }
  }
}

// ── Human resolution of manual_review (admin) ───────────────────────────────

export type ManualResolveOutcome =
  | { kind: 'no_record' }
  | { kind: 'not_manual_review'; status: StripeRouterStatus }
  | { kind: 'resolved' | 'already_resolved'; status: StripeRouterStatus; paidAt: string | null }

/**
 * Move a `manual_review` record to `paid` or `failed_provider` on human
 * evidence. Monotonic: only manual_review is accepted as the source state;
 * everything else (in-flight, paid, other terminals) is refused so this can
 * never bypass the reconciler or downgrade a terminal state. Idempotent on
 * repeat of the same resolution.
 */
export async function resolveManualReview(
  env: Env,
  invoiceKey: string,
  args: {
    resolution: 'paid' | 'failed_provider'
    evidence: string
    txHash: string | null
    resolvedBy: string
    now: Date
  },
): Promise<ManualResolveOutcome> {
  const existing = await loadStripeRecord(env, invoiceKey)
  if (!existing) return { kind: 'no_record' }
  const nowIso = args.now.toISOString()
  return updateStripeRecord<ManualResolveOutcome>(env, invoiceKey, existing.orderId, (rec) => {
    if (rec.status === args.resolution && rec.manualResolution) {
      return { noop: { kind: 'already_resolved', status: rec.status, paidAt: rec.paidAt } }
    }
    if (rec.status !== 'manual_review') {
      return { noop: { kind: 'not_manual_review', status: rec.status } }
    }
    rec.status = args.resolution
    rec.manualResolution = {
      resolution: args.resolution,
      evidence: args.evidence,
      txHash: args.txHash,
      resolvedBy: args.resolvedBy,
      at: nowIso,
    }
    if (args.resolution === 'paid') {
      rec.paidAt = nowIso
      rec.failureReason = null
      const prev = rec.providerResult && typeof rec.providerResult === 'object' ? (rec.providerResult as Record<string, unknown>) : {}
      rec.providerResult = { ...prev, manualResolution: 'paid', blockchainTxId: args.txHash }
    } else {
      rec.failureReason = `manual_review resolved as failed_provider by ${args.resolvedBy}`
    }
    rec.events.push({
      kind: `manual_review_resolved_${args.resolution}`,
      at: nowIso,
      detail: { resolvedBy: args.resolvedBy, txHash: args.txHash, invoiceKey: maskInvoiceKey(invoiceKey) },
    })
    return { rec, result: { kind: 'resolved', status: rec.status, paidAt: rec.paidAt } }
  })
}

// ── Cron: close manual_review from the chain ─────────────────────────────────
//
// Stripe stops resuming a session ~30 min after fulfilment (410), so a record
// that was still in flight then is parked in manual_review and the provider
// can never confirm it again. Stripe's own relayer pull of the exact invoice
// amount from the funder, a few blocks after the intents payout, is Stripe's
// confirmation on chain and stays readable for good. This sweep looks for it
// and moves the record to `paid` through the same path a human resolution
// takes, recording the pull tx as evidence. Read-only towards the chain and
// intents; never signs, never calls pay-invoice.

export const ONCHAIN_SWEEP_MAX = 5
export const ONCHAIN_RECHECK_MS = 24 * 60 * 60 * 1000
// Bump when the attribution rules change so records throttled under the old
// rules are re-checked on the next sweep instead of a day later.
export const ONCHAIN_CHECK_VERSION = 2
export const ONCHAIN_RESOLVED_BY = 'cron:stripe-relayer-pull'

// Same read as the webhook's payment lookup, kept local so this module does
// not import webhook.ts (see the FUNDER_WALLET note above).
export async function fetchRozoPaymentForSettle(env: Env, rozoId: string): Promise<any | null> {
  if (!env.ROZO_INTENTS_API_KEY) return null
  try {
    const r = await fetch(`${intentsReadBase(env)}/payments/${encodeURIComponent(rozoId)}`, {
      headers: { 'X-API-Key': env.ROZO_INTENTS_API_KEY },
    })
    if (!r.ok) return null
    return await r.json()
  } catch {
    return null
  }
}

/** The settlement tx pay-invoice reported for this session, if the record stored one. */
export function boundSettlementTx(rec: StripeFulfillmentRecord): string | null {
  const pr = rec.providerResult && typeof rec.providerResult === 'object' ? (rec.providerResult as Record<string, unknown>) : null
  const v = pr?.blockchainTxId
  return typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v) ? v.toLowerCase() : null
}

/** Why a manual_review record can never be closed from the chain (as opposed to "not yet"). Never throws on bad data. */
export function onchainUncheckableReason(
  rec: StripeFulfillmentRecord,
): 'not_manual_review' | 'no_rozo_payment' | 'no_amount' | null {
  if (rec.status !== 'manual_review') return 'not_manual_review'
  if (!rec.rozoPaymentId) return 'no_rozo_payment'
  if (parseInvoiceAtomic(rec.invoiceAmountAtomic) === null) return 'no_amount'
  return null
}

// Sibling records that can never produce a Stripe pull: no payout reached the
// funder, or the provider refused the invoice for good.
const SIBLING_CANNOT_PULL = new Set<StripeRouterStatus>([
  'rozo_payment_created', 'payin_seen', 'failed_invoice_changed', 'failed_invoice_expired', 'claimed_by_other_channel',
])
// Siblings still needing chain reads in one invocation; the result for each
// is persisted (onchainVerifiedPull), so a popular denomination converges
// over a few sweeps instead of being refused for good.
export const SIBLING_CHECK_MAX = 8

/**
 * By-exclusion attribution only: every other Stripe record of the exact same
 * invoice amount that could have produced a pull must be accounted for on
 * chain, so a sibling's late pull (long outage, admin retry) is never taken
 * for this invoice's. Accounted = its bound tx verifies on chain as its own
 * pull, or its own window search finds a different pull. Anything else refuses.
 */
export async function siblingsAccountedFor(
  rec: StripeFulfillmentRecord,
  pull: string,
  all: StripeFulfillmentRecord[],
  deps: { rpc: ReturnType<typeof makeBaseRpc>; fetchPayment: (env: Env, id: string) => Promise<any | null>; env: Env },
): Promise<boolean> {
  const amount = parseInvoiceAtomic(rec.invoiceAmountAtomic)
  if (amount === null) return false
  const siblings = all.filter(
    (o) => o.invoiceKey !== rec.invoiceKey && parseInvoiceAtomic(o.invoiceAmountAtomic) === amount && !SIBLING_CANNOT_PULL.has(o.status),
  )
  // A pull can only follow its own payout (pay-invoice runs after the payout
  // webhook), so a sibling paid out after this pull landed cannot own it.
  const pullReceipt = (await deps.rpc('eth_getTransactionReceipt', [pull])) as { blockNumber?: string } | null
  const pullBlock = parseInt(String(pullReceipt?.blockNumber ?? ''), 16)
  if (!Number.isFinite(pullBlock)) return false
  let reads = 0
  for (const other of siblings) {
    const known = (other.onchainVerifiedPull ?? '').toLowerCase()
    if (known) {
      if (known === pull.toLowerCase()) return false
      continue // verified on an earlier sweep
    }
    if (++reads > SIBLING_CHECK_MAX) return false // not this time; progress is persisted
    const bound = boundSettlementTx(other)
    if (bound === pull.toLowerCase()) return false
    if (!other.rozoPaymentId) return false
    const payment = await deps.fetchPayment(deps.env, other.rozoPaymentId)
    const payoutTx: string = payment?.destination?.txHash ?? payment?.destination_tx_hash ?? ''
    if (!payoutTx) return false
    const theirPayout = (await deps.rpc('eth_getTransactionReceipt', [payoutTx])) as { blockNumber?: string } | null
    const theirBlock = parseInt(String(theirPayout?.blockNumber ?? ''), 16)
    if (!Number.isFinite(theirBlock)) return false
    if (theirBlock > pullBlock) continue // paid out after our pull: cannot be its owner
    // A stored hash (admin-supplied or from a failed attempt) is only
    // accounting evidence once it verifies on chain as that sibling's pull.
    let theirs: string | null = bound && (await verifyStripeRelayerPull(deps.rpc, bound, payoutTx, amount)) ? bound : null
    if (!theirs) theirs = await findStripeRelayerPull(deps.rpc, payoutTx, amount)
    if (!theirs || theirs.toLowerCase() === pull.toLowerCase()) return false
    await rememberVerifiedPull(deps.env, other, theirs)
  }
  return true
}

async function rememberVerifiedPull(env: Env, rec: StripeFulfillmentRecord, txHash: string): Promise<void> {
  try {
    await updateStripeRecord<true>(env, rec.invoiceKey, rec.orderId, (r) => {
      if (r.onchainVerifiedPull) return { noop: true }
      r.onchainVerifiedPull = txHash.toLowerCase()
      return { rec: r, result: true }
    })
  } catch {
    // best effort: without the mark the sibling is simply re-verified next time
  }
}

export type OnchainSettleOutcome =
  | { checked: false; reason: 'no_record' | 'not_manual_review' | 'throttled' | 'no_rozo_payment' | 'no_payout_tx' | 'no_amount' }
  | { checked: true; txHash: string | null; transition: 'paid' | null }

export async function settleManualReviewFromChain(
  env: Env,
  invoiceKey: string,
  now: Date,
  opts: { all?: StripeFulfillmentRecord[]; rpc?: ReturnType<typeof makeBaseRpc>; fetchPayment?: typeof fetchRozoPaymentForSettle } = {},
): Promise<OnchainSettleOutcome> {
  const rec = await loadStripeRecord(env, invoiceKey)
  if (!rec) return { checked: false, reason: 'no_record' }
  const uncheckable = onchainUncheckableReason(rec)
  if (uncheckable) return { checked: false, reason: uncheckable }
  const nowIso = now.toISOString()
  // Claim the throttle inside the CAS so concurrent sweeps never both read the chain.
  const claimed = await updateStripeRecord<boolean>(env, invoiceKey, rec.orderId, (r) => {
    if (r.status !== 'manual_review') return { noop: false }
    const last = r.onchainCheckAt ? Date.parse(r.onchainCheckAt) : NaN
    if (r.onchainCheckVersion === ONCHAIN_CHECK_VERSION && Number.isFinite(last) && now.getTime() - last < ONCHAIN_RECHECK_MS) return { noop: false }
    r.onchainCheckAt = nowIso
    r.onchainCheckVersion = ONCHAIN_CHECK_VERSION
    return { rec: r, result: true }
  })
  if (!claimed) return { checked: false, reason: 'throttled' }
  const payment = await (opts.fetchPayment ?? fetchRozoPaymentForSettle)(env, rec.rozoPaymentId ?? "")
  const payoutTx: string = payment?.destination?.txHash ?? payment?.destination_tx_hash ?? ''
  if (!payoutTx) return { checked: false, reason: 'no_payout_tx' }
  const rpc = opts.rpc ?? makeBaseRpc(env.BASE_RPC_URL)
  const amount = parseInvoiceAtomic(rec.invoiceAmountAtomic) ?? 0n
  // Session-bound evidence first: the settlement tx pay-invoice reported for
  // this very session. Verified on chain, never trusted as stored. Records
  // written before it was persisted fall back to the by-exclusion search.
  const bound = boundSettlementTx(rec)
  let txHash: string | null
  let evidence: string
  if (bound) {
    txHash = (await verifyStripeRelayerPull(rpc, bound, payoutTx, amount)) ? bound : null
    evidence = `pay-invoice reported settlement tx ${bound.slice(0, 10)}… for this session; verified on Base: sent by Stripe relayer ${STRIPE_RELAYER.slice(0, 6)}…${STRIPE_RELAYER.slice(-4)}, pulls the exact invoice amount from the funder after the intents payout ${payoutTx.slice(0, 10)}…`
  } else {
    txHash = await findStripeRelayerPull(rpc, payoutTx, amount)
    if (txHash && !(await siblingsAccountedFor(rec, txHash, opts.all ?? [], { rpc, fetchPayment: opts.fetchPayment ?? fetchRozoPaymentForSettle, env }))) {
      txHash = null
    }
    evidence = `Stripe relayer ${STRIPE_RELAYER.slice(0, 6)}…${STRIPE_RELAYER.slice(-4)} pulled the exact invoice amount from the funder on Base after the intents payout ${payoutTx.slice(0, 10)}… (the only such pull in 300 blocks, no similar-size payout to the funder in the 1800 blocks before or 300 after, every other same-amount Stripe record accounted for by its own pull)`
  }
  if (!txHash) return { checked: true, txHash: null, transition: null }
  await rememberVerifiedPull(env, rec, txHash)
  const out = await resolveManualReview(env, invoiceKey, {
    resolution: 'paid',
    evidence,
    txHash,
    resolvedBy: ONCHAIN_RESOLVED_BY,
    now,
  })
  return { checked: true, txHash, transition: out.kind === 'resolved' ? 'paid' : null }
}

export async function sweepManualReviewOnchain(
  env: Env,
  now: Date = new Date(),
  opts: { rpc?: ReturnType<typeof makeBaseRpc>; fetchPayment?: typeof fetchRozoPaymentForSettle } = {},
): Promise<{ scanned: number; manualReview: number; checked: number; transitions: string[] }> {
  const out = { scanned: 0, manualReview: 0, checked: 0, transitions: [] as string[] }
  let values: string[]
  try {
    values = await casScan(env, 'invoice-fulfillment:v2:stripe_crypto:')
  } catch {
    return out
  }
  out.scanned = values.length
  const all = values.map(parseRecord).filter((r): r is StripeFulfillmentRecord => !!r)
  out.manualReview = all.filter((r) => r.status === 'manual_review').length
  // Records that can never be closed from the chain (no payment id, no
  // parseable amount) are left out before the per-run bound, so they cannot
  // sit at the head of the queue and starve the checkable ones.
  const parked = all.filter((r) => onchainUncheckableReason(r) === null)
  const checkedAt = (r: StripeFulfillmentRecord) => (r.onchainCheckAt ? Date.parse(r.onchainCheckAt) || 0 : 0)
  parked.sort((a, b) => checkedAt(a) - checkedAt(b))
  for (const rec of parked.slice(0, ONCHAIN_SWEEP_MAX)) {
    try {
      const r = await settleManualReviewFromChain(env, rec.invoiceKey, now, { all, ...opts })
      if (r.checked) out.checked++
      if (r.checked && r.transition) out.transitions.push(`${maskInvoiceKey(rec.invoiceKey)}:${r.transition}`)
    } catch {
      // next record
    }
  }
  return out
}

/**
 * Cron: index the pay-URL hash of records created before the session index
 * existed. Each record's capability is decrypted once, in memory; only the
 * hash is written; the record is then marked `sessionIndexed`. Bounded per
 * run; swallows its own errors.
 */
export async function sweepStripeSessionIndex(env: Env): Promise<{ indexed: number; remaining: number }> {
  const out = { indexed: 0, remaining: 0 }
  let values: string[]
  try {
    values = await casScan(env, 'invoice-fulfillment:v2:stripe_crypto:')
  } catch {
    return out
  }
  const pending = values
    .map(parseRecord)
    .filter((r): r is StripeFulfillmentRecord => !!r && !r.sessionIndexed && !!r.stripeUrlEncrypted)
  out.remaining = pending.length
  for (const rec of pending.slice(0, SESSION_INDEX_BACKFILL_PER_RUN)) {
    let url: string
    try {
      url = await decryptCapability(rec.stripeUrlEncrypted!, env)
    } catch {
      // Undecryptable (rotated-away key): it can never be indexed. Mark it
      // with a distinct reason so the sweep does not retry it forever.
      await updateStripeRecord<true>(env, rec.invoiceKey, rec.orderId, (r) => {
        r.sessionIndexed = true
        r.events.push({ kind: 'session_index_skipped_undecryptable', at: new Date().toISOString() })
        return { rec: r, result: true }
      })
      out.remaining--
      continue
    }
    // Transient KV failure: leave the record unmarked so the next run retries.
    if (!(await indexStripeSession(env, url, rec.invoiceKey))) continue
    await updateStripeRecord<true>(env, rec.invoiceKey, rec.orderId, (r) => {
      r.sessionIndexed = true
      return { rec: r, result: true }
    })
    out.indexed++
    out.remaining--
  }
  return out
}
const SESSION_INDEX_BACKFILL_PER_RUN = 50

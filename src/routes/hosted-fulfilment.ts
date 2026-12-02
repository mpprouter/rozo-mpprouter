// Fulfilment state machine for plan one: collect from the buyer, then pay an
// existing merchant invoice exactly once.
//
// Nothing in production constructs these dependencies. The gate defaults to
// off (HOSTED_QUOTE_CONFIG), no payout adapter is configured, and no route
// calls this module. Only tests inject a simulated adapter and pay-in events.
//
// Storage follows the Durable Object pattern used by the managed Bitrefill
// ledger: every transition reads the predecessor state and writes the next
// one inside a single storage transaction.
//
// Rules:
// - A pay-in counts only once the order is fully funded before the quote
//   expires, in integer atomic units. Duplicate events are ignored by event id.
//   Excess and late funds are recorded separately and never paid out.
// - After full pay-in the original invoice is re-read. It must still be
//   unpaid, name the same destination and amount, and leave the payout window
//   before its deadline. Otherwise no payout is made.
// - One merchant invoice can be paid by at most one order: the payout claim
//   takes a lock keyed by a hash of the invoice identity, in the same
//   transaction that writes the claim, before the adapter is called. The lock
//   is never released. The adapter is called at most once per order. An
//   unknown outcome goes to manual review and is never retried automatically.
// - Fulfilment is only reported after the merchant invoice itself shows paid.

import { buildHostedQuote, PAYOUT_WINDOW_MS, toAtomic, type HostedQuote, type Money, type PayoutAdapter, type VerifiedHostedInvoice } from './hosted-quote'

export type FulfilmentState =
  | 'quoted'
  | 'awaiting_payment'
  | 'underpaid'
  | 'paid_in'
  | 'overpaid_excess_recorded'
  | 'rechecking_invoice'
  | 'payout_claimed'
  | 'payout_sent'
  | 'merchant_confirmed'
  | 'fulfilled'
  | 'expired_unpaid'
  | 'late_payment_held'
  | 'invoice_already_paid'
  | 'refund_locked'
  | 'manual_review'
  | 'payout_unknown'

/** Registered invoice the order pays. Kept server-side for the recheck. */
export interface FulfilmentTarget {
  provider: string
  invoiceId: string
  url: string
}

export interface FulfilmentOrder {
  id: string
  state: FulfilmentState
  target: FulfilmentTarget
  invoiceLock: string
  payee: string
  asset: string
  network: string
  payoutAtomic: string
  collectCurrency: string
  collectAtomic: string
  receivedAtomic: string
  /** Funds held for return: overpayment, late or unexpected pay-ins. */
  excessAtomic: string
  payinEvents: string[]
  quoteValidUntil: string
  merchantDeadline: string
  reason?: string
  payoutReference?: string
  payoutClaimedAt?: number
  payoutSentAt?: number
  changedAt: number
}

interface Tx {
  get<T>(key: string): Promise<T | undefined>
  put<T>(key: string, value: T): Promise<void>
}
export interface FulfilmentStore {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>
}

export interface FulfilmentDeps {
  enabled: boolean
  store: FulfilmentStore
  payout: PayoutAdapter | null
  /** Founder-approved fee. Null until approved. */
  serviceFee: Money | null
  readInvoice(target: FulfilmentTarget): Promise<VerifiedHostedInvoice | null>
  now(): number
  payoutTimeoutMs?: number
}

// Agent-chosen draft values, not founder decisions.
// A sent payout the merchant has not confirmed within this time goes to
// operations. It is never marked fulfilled.
export const MERCHANT_CONFIRM_GRACE_MS = 2 * 60 * 60_000
const PAYOUT_TIMEOUT_MS = 30_000
// An order left in a transient state for this long was interrupted. It must
// exceed the adapter timeout so a running payout is never swept.
export const STALE_STEP_MS = 10 * 60_000

export type Result =
  | { ok: true; order: FulfilmentOrder; quote?: HostedQuote }
  | { ok: false; code: string; order?: FulfilmentOrder; quote?: HostedQuote; payoutSent?: true; payoutReference?: string }

const key = (id: string) => 'hosted-order:' + id
const lockKey = (hash: string) => 'hosted-invoice-lock:' + hash
const disabled: Result = { ok: false, code: 'FULFILMENT_DISABLED' }

/** Hash of the canonical merchant invoice identity. The raw id is never a key. */
export async function invoiceLockHash(target: FulfilmentTarget) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(target.provider + ':' + target.invoiceId))
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

async function load(deps: FulfilmentDeps, id: string) {
  return deps.store.transaction(tx => tx.get<FulfilmentOrder>(key(id)))
}

async function move(deps: FulfilmentDeps, id: string, from: FulfilmentState[], to: FulfilmentState, patch: Partial<FulfilmentOrder> = {}): Promise<FulfilmentOrder | null> {
  return deps.store.transaction(async tx => {
    const o = await tx.get<FulfilmentOrder>(key(id))
    if (!o || !from.includes(o.state)) return null
    const next = { ...o, ...patch, state: to, changedAt: deps.now() }
    await tx.put(key(id), next)
    return next
  })
}

/** A transition that lost a race reports the order as it now stands. */
async function moved(deps: FulfilmentDeps, id: string, code: string, attempt: Promise<FulfilmentOrder | null>): Promise<Result> {
  const order = (await attempt) ?? (await load(deps, id))
  return order ? { ok: false, code, order } : { ok: false, code: 'NOT_FOUND' }
}

/**
 * Open an order from freshly verified invoice facts. The quote is rebuilt
 * here from the full facts, never taken from a caller.
 */
export async function openOrder(deps: FulfilmentDeps, id: string, target: FulfilmentTarget, facts: VerifiedHostedInvoice): Promise<Result> {
  if (!deps.enabled || !deps.payout) return disabled
  const quote = buildHostedQuote(facts, { fulfilmentEnabled: deps.enabled, serviceFee: deps.serviceFee, payout: deps.payout }, deps.now())
  if (!quote.collectable || !quote.buyerTotal || !quote.amountDue || !facts.payee) return { ok: false, code: 'NOT_COLLECTABLE', quote }
  const payoutAtomic = toAtomic(quote.amountDue.amount, quote.amountDue.asset)
  const collectAtomic = toAtomic(quote.buyerTotal.amount, quote.buyerTotal.currency)
  if (payoutAtomic === null || collectAtomic === null) return { ok: false, code: 'NOT_COLLECTABLE', quote }
  const invoiceLock = await invoiceLockHash(target)
  const order: FulfilmentOrder = {
    id, state: 'quoted', target, invoiceLock, payee: facts.payee,
    asset: quote.amountDue.asset, network: quote.amountDue.network, payoutAtomic: payoutAtomic.toString(),
    collectCurrency: quote.buyerTotal.currency, collectAtomic: collectAtomic.toString(),
    receivedAtomic: '0', excessAtomic: '0', payinEvents: [],
    quoteValidUntil: quote.quoteValidUntil!, merchantDeadline: quote.merchantDeadline!, changedAt: deps.now(),
  }
  const code = await deps.store.transaction(async tx => {
    if (await tx.get(key(id))) return 'DUPLICATE_ORDER'
    // A merchant invoice another order already claimed is never quoted again.
    if (await tx.get(lockKey(invoiceLock))) return 'INVOICE_ALREADY_CLAIMED'
    await tx.put(key(id), order)
    return null
  })
  return code ? { ok: false, code, quote } : { ok: true, order, quote }
}

/** The buyer accepted the quote. A collection link could be issued from here. */
export async function beginCollection(deps: FulfilmentDeps, id: string): Promise<Result> {
  if (!deps.enabled) return disabled
  const o = await load(deps, id)
  if (!o) return { ok: false, code: 'NOT_FOUND' }
  if (deps.now() >= Date.parse(o.quoteValidUntil)) {
    return moved(deps, id, 'QUOTE_EXPIRED', move(deps, id, ['quoted'], 'expired_unpaid', { reason: 'QUOTE_EXPIRED' }))
  }
  const next = await move(deps, id, ['quoted'], 'awaiting_payment')
  return next ? { ok: true, order: next } : moved(deps, id, 'INVALID_STATE', Promise.resolve(null))
}

/** Record one pay-in event. Idempotent by event id. */
export async function recordPayin(deps: FulfilmentDeps, id: string, event: { eventId: string; currency: string; amountAtomic: bigint }): Promise<Result> {
  if (!deps.enabled) return disabled
  if (event.amountAtomic <= 0n) return { ok: false, code: 'INVALID_PAYIN' }
  return deps.store.transaction(async (tx): Promise<Result> => {
    const o = await tx.get<FulfilmentOrder>(key(id))
    if (!o) return { ok: false, code: 'NOT_FOUND' }
    if (o.payinEvents.includes(event.eventId)) return { ok: true, order: o }
    const collecting = o.state === 'awaiting_payment' || o.state === 'underpaid'
    const late = deps.now() >= Date.parse(o.quoteValidUntil)
    const hold = (state: FulfilmentState, reason?: string): FulfilmentOrder => ({
      ...o, state, payinEvents: [...o.payinEvents, event.eventId], changedAt: deps.now(),
      excessAtomic: (BigInt(o.excessAtomic) + event.amountAtomic).toString(), ...(reason ? { reason } : {}),
    })
    let next: FulfilmentOrder
    if (event.currency !== o.collectCurrency) {
      next = hold(collecting ? 'manual_review' : o.state, collecting ? 'PAYIN_CURRENCY_MISMATCH' : o.reason)
    } else if (o.state === 'quoted') {
      // No collection was opened for this order yet.
      next = hold('manual_review', 'UNEXPECTED_PAYIN')
    } else if ((collecting && late) || o.state === 'expired_unpaid' || o.state === 'late_payment_held') {
      // Funds after the quote expired never advance toward payout.
      next = hold('late_payment_held', 'PAID_AFTER_QUOTE_EXPIRY')
    } else if (collecting) {
      const received = BigInt(o.receivedAtomic) + event.amountAtomic
      const required = BigInt(o.collectAtomic)
      const over = received > required ? received - required : 0n
      next = {
        ...o, payinEvents: [...o.payinEvents, event.eventId], changedAt: deps.now(),
        state: received < required ? 'underpaid' : over === 0n ? 'paid_in' : 'overpaid_excess_recorded',
        receivedAtomic: (received - over).toString(), excessAtomic: (BigInt(o.excessAtomic) + over).toString(),
      }
    } else {
      // A late or extra pay-in never changes the payout. Keep it for return.
      next = hold(o.state)
    }
    await tx.put(key(id), next)
    return { ok: true, order: next }
  })
}

/** Close an order whose quote lapsed before full pay-in. */
export async function expireUnfunded(deps: FulfilmentDeps, id: string): Promise<Result> {
  if (!deps.enabled) return disabled
  const o = await load(deps, id)
  if (!o) return { ok: false, code: 'NOT_FOUND' }
  if (deps.now() < Date.parse(o.quoteValidUntil)) return { ok: false, code: 'NOT_EXPIRED', order: o }
  const next = await move(deps, id, ['quoted', 'awaiting_payment'], 'expired_unpaid', { reason: 'QUOTE_EXPIRED' })
    ?? await move(deps, id, ['underpaid'], 'refund_locked', { reason: 'UNDERPAID_AT_EXPIRY' })
  return next ? { ok: true, order: next } : moved(deps, id, 'INVALID_STATE', Promise.resolve(null))
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setTimeout>
  return Promise.race([promise, new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), ms) })])
    .finally(() => clearTimeout(timer))
}

/** After a full pay-in: re-read the invoice, claim the payout once, send once. */
export async function payMerchant(deps: FulfilmentDeps, id: string): Promise<Result> {
  if (!deps.enabled || !deps.payout) return disabled
  const checking = await move(deps, id, ['paid_in', 'overpaid_excess_recorded'], 'rechecking_invoice')
  if (!checking) return moved(deps, id, 'INVALID_STATE', Promise.resolve(null))
  const stop = (to: FulfilmentState, reason: string) => moved(deps, id, reason, move(deps, id, ['rechecking_invoice'], to, { reason }))

  const deadline = Date.parse(checking.merchantDeadline)
  if (deps.now() > deadline - PAYOUT_WINDOW_MS) return stop('refund_locked', 'DEADLINE_TOO_CLOSE')
  let facts: VerifiedHostedInvoice | null = null
  try { facts = await deps.readInvoice(checking.target) } catch { facts = null }
  if (!facts || !facts.trusted) return stop('manual_review', 'RECHECK_UNREADABLE')
  if (facts.state === 'paid' || facts.state === 'confirming' || facts.state === 'partially_paid') return stop('invoice_already_paid', 'INVOICE_ALREADY_PAID')
  if (facts.state !== 'unpaid') return stop('refund_locked', 'STATUS_NOT_UNPAID')
  if (facts.payee !== checking.payee || facts.asset !== checking.asset || facts.network !== checking.network
    || toAtomic(facts.amountDue, facts.asset)?.toString() !== checking.payoutAtomic) {
    return stop('manual_review', 'INVOICE_CHANGED')
  }
  const freshDeadline = facts.deadline ? Date.parse(facts.deadline) : NaN
  if (!Number.isFinite(freshDeadline) || deps.now() > Math.min(deadline, freshDeadline) - PAYOUT_WINDOW_MS) {
    return stop('refund_locked', 'DEADLINE_TOO_CLOSE')
  }

  // Single claim and invoice lock, written together before the adapter is called.
  const claim = await deps.store.transaction(async (tx): Promise<FulfilmentOrder | string> => {
    const o = await tx.get<FulfilmentOrder>(key(id))
    if (!o || o.state !== 'rechecking_invoice') return 'INVALID_STATE'
    const holder = await tx.get<string>(lockKey(o.invoiceLock))
    if (holder && holder !== id) {
      await tx.put(key(id), { ...o, state: 'refund_locked', reason: 'INVOICE_CLAIMED_BY_OTHER_ORDER', changedAt: deps.now() })
      return 'INVOICE_CLAIMED_BY_OTHER_ORDER'
    }
    const next: FulfilmentOrder = { ...o, state: 'payout_claimed', payoutClaimedAt: deps.now(), changedAt: deps.now() }
    await tx.put(lockKey(o.invoiceLock), id)
    await tx.put(key(id), next)
    return next
  })
  if (typeof claim === 'string') return moved(deps, id, claim, Promise.resolve(null))

  let outcome: Awaited<ReturnType<PayoutAdapter['send']>> | 'timeout'
  try {
    outcome = await withTimeout(deps.payout.send({
      orderId: id, payee: claim.payee, asset: claim.asset, network: claim.network, amountAtomic: BigInt(claim.payoutAtomic),
    }), deps.payoutTimeoutMs ?? PAYOUT_TIMEOUT_MS)
  } catch {
    outcome = { outcome: 'unknown' }
  }
  if (outcome !== 'timeout' && outcome.outcome === 'sent' && typeof outcome.reference === 'string') {
    const reference = outcome.reference
    const sent = await move(deps, id, ['payout_claimed'], 'payout_sent', { payoutReference: reference, payoutSentAt: deps.now() })
    if (sent) return { ok: true, order: sent }
    // The order moved on meanwhile (for example a stale sweep). The payout was
    // still sent: record the reference without reopening the order.
    const order = await deps.store.transaction(async tx => {
      const o = await tx.get<FulfilmentOrder>(key(id))
      if (!o) return undefined
      const next = { ...o, payoutReference: reference, payoutSentAt: deps.now(), changedAt: deps.now() }
      await tx.put(key(id), next)
      return next
    })
    return { ok: false, code: 'PAYOUT_SENT_STATE_UNRECORDED', payoutSent: true, payoutReference: reference, ...(order ? { order } : {}) }
  }
  return moved(deps, id, 'PAYOUT_UNKNOWN',
    move(deps, id, ['payout_claimed'], 'payout_unknown', { reason: outcome === 'timeout' ? 'PAYOUT_TIMEOUT' : 'PAYOUT_UNKNOWN' }))
}

/**
 * Recover an order interrupted between steps. A stale recheck made no adapter
 * call, so it stops without payout. A stale claim may have reached the
 * adapter, so its outcome is unknown and it is never sent again.
 */
export async function sweepStale(deps: FulfilmentDeps, id: string): Promise<Result> {
  const o = await load(deps, id)
  if (!o) return { ok: false, code: 'NOT_FOUND' }
  if (deps.now() - o.changedAt < STALE_STEP_MS) return { ok: false, code: 'NOT_STALE', order: o }
  if (o.state === 'rechecking_invoice') return moved(deps, id, 'RECHECK_INTERRUPTED', move(deps, id, ['rechecking_invoice'], 'manual_review', { reason: 'RECHECK_INTERRUPTED' }))
  if (o.state === 'payout_claimed') return moved(deps, id, 'PAYOUT_INTERRUPTED', move(deps, id, ['payout_claimed'], 'payout_unknown', { reason: 'PAYOUT_INTERRUPTED' }))
  return { ok: false, code: 'NOT_STALE', order: o }
}

/** Mark fulfilment only when the merchant invoice itself shows paid. */
export async function confirmMerchant(deps: FulfilmentDeps, id: string): Promise<Result> {
  if (!deps.enabled) return disabled
  const o = await load(deps, id)
  if (!o) return { ok: false, code: 'NOT_FOUND' }
  if (o.state !== 'payout_sent') return { ok: false, code: 'INVALID_STATE', order: o }
  let facts: VerifiedHostedInvoice | null = null
  try { facts = await deps.readInvoice(o.target) } catch { facts = null }
  const paid = toAtomic(facts?.paidAmount, facts?.asset)
  if (facts?.trusted && facts.state === 'paid' && facts.payee === o.payee && facts.asset === o.asset
    && facts.network === o.network && paid !== null && paid >= BigInt(o.payoutAtomic)) {
    const confirmed = await move(deps, id, ['payout_sent'], 'merchant_confirmed')
    if (!confirmed) return moved(deps, id, 'INVALID_STATE', Promise.resolve(null))
    const done = await move(deps, id, ['merchant_confirmed'], 'fulfilled')
    return done ? { ok: true, order: done } : moved(deps, id, 'INVALID_STATE', Promise.resolve(null))
  }
  if (deps.now() - (o.payoutSentAt ?? o.changedAt) > MERCHANT_CONFIRM_GRACE_MS) {
    return moved(deps, id, 'MERCHANT_NOT_CONFIRMED', move(deps, id, ['payout_sent'], 'manual_review', { reason: 'MERCHANT_NOT_CONFIRMED' }))
  }
  return { ok: false, code: 'AWAITING_MERCHANT', order: o }
}

/** Buyer-facing status for a stored order. */
export function buyerStatus(order: Pick<FulfilmentOrder, 'state' | 'reason'>): { en: string; zh: string } {
  if (order.state === 'manual_review' && order.reason === 'MERCHANT_NOT_CONFIRMED') {
    return { en: 'We paid the merchant, but the merchant has not confirmed it yet. A person will review this order.', zh: '我们已向商户付款，但商户尚未确认，将由人工核查此订单。' }
  }
  if (order.state === 'refund_locked' && order.reason === 'INVOICE_CLAIMED_BY_OTHER_ORDER') {
    return { en: 'This merchant bill is being paid through another order. We did not pay it again. Your payment is held for return.', zh: '这张商户账单已由另一笔订单付款，我们没有重复付款。你的付款已冻结待退回。' }
  }
  const text: Record<FulfilmentState, [string, string]> = {
    quoted: ['Quote ready.', '报价已生成。'],
    awaiting_payment: ['Waiting for your payment.', '等待你付款。'],
    underpaid: ['Payment received is less than the total. The merchant has not been paid.', '收到的金额不足总额，尚未向商户付款。'],
    paid_in: ['Payment received. Checking the merchant bill.', '已收到付款，正在核对商户账单。'],
    overpaid_excess_recorded: ['Payment received. The amount above the total is recorded for return.', '已收到付款，超出总额的部分已单独记录待退回。'],
    rechecking_invoice: ['Checking the merchant bill before paying it.', '付款前正在复核商户账单。'],
    payout_claimed: ['Paying the merchant.', '正在向商户付款。'],
    payout_sent: ['Merchant payment sent. Waiting for the merchant to confirm.', '已向商户付款，等待商户确认。'],
    merchant_confirmed: ['The merchant confirmed the payment.', '商户已确认收款。'],
    fulfilled: ['Done. The merchant shows the bill as paid.', '已完成，商户账单显示已付。'],
    expired_unpaid: ['The quote expired before payment. Nothing was charged.', '报价在付款前已过期，未扣款。'],
    late_payment_held: ['Your payment arrived after the quote expired. The merchant was not paid. Your payment is held for return.', '你的付款在报价过期后才到账，我们没有向商户付款。你的付款已冻结待退回。'],
    invoice_already_paid: ['The merchant bill was already paid elsewhere. We did not pay it again. Your payment is held for return.', '商户账单已在别处付清，我们没有重复付款。你的付款已冻结待退回。'],
    refund_locked: ['We could not pay the merchant in time. We did not pay it. Your payment is held for return.', '无法在截止前向商户付款，我们没有付款。你的付款已冻结待退回。'],
    manual_review: ['We stopped before paying the merchant. A person will review this order.', '我们在向商户付款前停下，将由人工核查此订单。'],
    payout_unknown: ['The merchant payment result is unknown. We will not retry automatically. A person will review this order.', '向商户付款的结果未知，系统不会自动重试，将由人工核查。'],
  }
  const [en, zh] = text[order.state]
  return { en, zh }
}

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
// - A pay-in counts only once the order is fully funded, in integer atomic
//   units. Duplicate events are ignored by event id. Excess is recorded
//   separately and never paid out.
// - After full pay-in the original invoice is re-read. It must still be
//   unpaid, name the same destination and amount, and leave the payout window
//   before its deadline. Otherwise no payout is made.
// - The payout claim is written before the adapter is called. The adapter is
//   called at most once per order. An unknown outcome goes to manual review
//   and is never retried automatically.
// - Fulfilment is only reported after the merchant invoice itself shows paid.

import { maskPayee, PAYOUT_WINDOW_MS, toAtomic, type HostedQuote, type PayoutAdapter, type VerifiedHostedInvoice } from './hosted-quote'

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
  | 'invoice_already_paid'
  | 'refund_locked'
  | 'manual_review'
  | 'payout_unknown'

export interface FulfilmentOrder {
  id: string
  state: FulfilmentState
  /** Registered invoice target, kept server-side for the recheck. */
  target: unknown
  payee: string
  asset: string
  network: string
  payoutAtomic: string
  collectCurrency: string
  collectAtomic: string
  receivedAtomic: string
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
  readInvoice(target: unknown): Promise<VerifiedHostedInvoice | null>
  now(): number
  payoutTimeoutMs?: number
}

// Agent-chosen draft value: a sent payout the merchant has not confirmed
// within this time goes to operations. It is never marked fulfilled.
export const MERCHANT_CONFIRM_GRACE_MS = 2 * 60 * 60_000

type Result = { ok: true; order: FulfilmentOrder } | { ok: false; code: string; order?: FulfilmentOrder }

const key = (id: string) => 'hosted-order:' + id
const disabled: Result = { ok: false, code: 'FULFILMENT_DISABLED' }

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

/** Open an order from a collectable quote. */
export async function openOrder(deps: FulfilmentDeps, id: string, target: unknown, facts: VerifiedHostedInvoice, quote: HostedQuote): Promise<Result> {
  if (!deps.enabled || !deps.payout) return disabled
  if (!quote.collectable || !quote.buyerTotal || !quote.amountDue || !facts.payee || maskPayee(facts.payee) !== quote.payeeMasked) {
    return { ok: false, code: 'NOT_COLLECTABLE' }
  }
  const payoutAtomic = toAtomic(quote.amountDue.amount, quote.amountDue.asset)
  const collectAtomic = toAtomic(quote.buyerTotal.amount, quote.buyerTotal.currency)
  if (payoutAtomic === null || collectAtomic === null) return { ok: false, code: 'NOT_COLLECTABLE' }
  const order: FulfilmentOrder = {
    id, state: 'quoted', target, payee: facts.payee,
    asset: quote.amountDue.asset, network: quote.amountDue.network, payoutAtomic: payoutAtomic.toString(),
    collectCurrency: quote.buyerTotal.currency, collectAtomic: collectAtomic.toString(),
    receivedAtomic: '0', excessAtomic: '0', payinEvents: [],
    quoteValidUntil: quote.quoteValidUntil!, merchantDeadline: quote.merchantDeadline!, changedAt: deps.now(),
  }
  const created = await deps.store.transaction(async tx => {
    if (await tx.get(key(id))) return false
    await tx.put(key(id), order)
    return true
  })
  return created ? { ok: true, order } : { ok: false, code: 'DUPLICATE_ORDER' }
}

/** The buyer accepted the quote. A collection link could be issued from here. */
export async function beginCollection(deps: FulfilmentDeps, id: string): Promise<Result> {
  if (!deps.enabled) return disabled
  const o = await load(deps, id)
  if (!o) return { ok: false, code: 'NOT_FOUND' }
  if (deps.now() >= Date.parse(o.quoteValidUntil)) {
    const expired = await move(deps, id, ['quoted'], 'expired_unpaid', { reason: 'QUOTE_EXPIRED' })
    return { ok: false, code: 'QUOTE_EXPIRED', order: expired ?? o }
  }
  const next = await move(deps, id, ['quoted'], 'awaiting_payment')
  return next ? { ok: true, order: next } : { ok: false, code: 'INVALID_STATE', order: o }
}

/** Record one pay-in event. Idempotent by event id. */
export async function recordPayin(deps: FulfilmentDeps, id: string, event: { eventId: string; currency: string; amountAtomic: bigint }): Promise<Result> {
  if (!deps.enabled) return disabled
  if (event.amountAtomic <= 0n) return { ok: false, code: 'INVALID_PAYIN' }
  return deps.store.transaction(async tx => {
    const o = await tx.get<FulfilmentOrder>(key(id))
    if (!o) return { ok: false, code: 'NOT_FOUND' } as Result
    if (o.payinEvents.includes(event.eventId)) return { ok: true, order: o } as Result
    const base = { ...o, payinEvents: [...o.payinEvents, event.eventId], changedAt: deps.now() }
    let next: FulfilmentOrder
    if (event.currency !== o.collectCurrency) {
      next = { ...base, state: o.state === 'awaiting_payment' || o.state === 'underpaid' ? 'manual_review' : o.state, reason: 'PAYIN_CURRENCY_MISMATCH', excessAtomic: (BigInt(o.excessAtomic) + event.amountAtomic).toString() }
    } else if (o.state === 'awaiting_payment' || o.state === 'underpaid') {
      const received = BigInt(o.receivedAtomic) + event.amountAtomic
      const required = BigInt(o.collectAtomic)
      const state: FulfilmentState = received < required ? 'underpaid' : received === required ? 'paid_in' : 'overpaid_excess_recorded'
      next = { ...base, state, receivedAtomic: (received > required ? required : received).toString(), excessAtomic: (BigInt(o.excessAtomic) + (received > required ? received - required : 0n)).toString() }
    } else {
      // A late or extra pay-in never changes the payout. Keep it for refund.
      next = { ...base, excessAtomic: (BigInt(o.excessAtomic) + event.amountAtomic).toString() }
    }
    await tx.put(key(id), next)
    return { ok: true, order: next } as Result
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
  return next ? { ok: true, order: next } : { ok: false, code: 'INVALID_STATE', order: o }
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
  if (!checking) {
    const o = await load(deps, id)
    return { ok: false, code: o ? 'INVALID_STATE' : 'NOT_FOUND', order: o }
  }
  const stop = async (to: FulfilmentState, reason: string): Promise<Result> =>
    ({ ok: false, code: reason, order: (await move(deps, id, ['rechecking_invoice'], to, { reason }))! })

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

  // Single claim, written before the adapter is called.
  const claimed = await move(deps, id, ['rechecking_invoice'], 'payout_claimed', { payoutClaimedAt: deps.now() })
  if (!claimed) return { ok: false, code: 'INVALID_STATE', order: await load(deps, id) }
  let outcome: Awaited<ReturnType<PayoutAdapter['send']>> | 'timeout'
  try {
    outcome = await withTimeout(deps.payout.send({
      orderId: id, payee: claimed.payee, asset: claimed.asset, network: claimed.network, amountAtomic: BigInt(claimed.payoutAtomic),
    }), deps.payoutTimeoutMs ?? 30_000)
  } catch {
    outcome = { outcome: 'unknown' }
  }
  if (outcome !== 'timeout' && outcome.outcome === 'sent' && typeof outcome.reference === 'string') {
    const sent = await move(deps, id, ['payout_claimed'], 'payout_sent', { payoutReference: outcome.reference, payoutSentAt: deps.now() })
    return { ok: true, order: sent! }
  }
  const unknown = await move(deps, id, ['payout_claimed'], 'payout_unknown', { reason: outcome === 'timeout' ? 'PAYOUT_TIMEOUT' : 'PAYOUT_UNKNOWN' })
  return { ok: false, code: 'PAYOUT_UNKNOWN', order: unknown! }
}

/** Mark fulfilment only when the merchant invoice itself shows paid. */
export async function confirmMerchant(deps: FulfilmentDeps, id: string): Promise<Result> {
  if (!deps.enabled) return disabled
  const o = await load(deps, id)
  if (!o) return { ok: false, code: 'NOT_FOUND' }
  if (o.state !== 'payout_sent') return { ok: false, code: 'INVALID_STATE', order: o }
  let facts: VerifiedHostedInvoice | null = null
  try { facts = await deps.readInvoice(o.target) } catch { facts = null }
  if (facts?.trusted && facts.state === 'paid' && facts.payee === o.payee) {
    await move(deps, id, ['payout_sent'], 'merchant_confirmed')
    const done = await move(deps, id, ['merchant_confirmed'], 'fulfilled')
    return done ? { ok: true, order: done } : { ok: false, code: 'INVALID_STATE', order: await load(deps, id) }
  }
  if (deps.now() - (o.payoutSentAt ?? o.changedAt) > MERCHANT_CONFIRM_GRACE_MS) {
    const manual = await move(deps, id, ['payout_sent'], 'manual_review', { reason: 'MERCHANT_NOT_CONFIRMED' })
    return { ok: false, code: 'MERCHANT_NOT_CONFIRMED', order: manual ?? o }
  }
  return { ok: false, code: 'AWAITING_MERCHANT', order: o }
}

/** Buyer-facing status for a stored order. */
export function buyerStatus(state: FulfilmentState): { en: string; zh: string } {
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
    invoice_already_paid: ['The merchant bill was already paid elsewhere. We did not pay it again. Your payment is held for return.', '商户账单已在别处付清，我们没有重复付款。你的付款已冻结待退回。'],
    refund_locked: ['We could not pay the merchant in time. We did not pay it. Your payment is held for return.', '无法在截止前向商户付款，我们没有付款。你的付款已冻结待退回。'],
    manual_review: ['We stopped before paying the merchant. A person will review this order.', '我们在向商户付款前停下，将由人工核查此订单。'],
    payout_unknown: ['The merchant payment result is unknown. We will not retry automatically. A person will review this order.', '向商户付款的结果未知，系统不会自动重试，将由人工核查。'],
  }
  const [en, zh] = text[state]
  return { en, zh }
}

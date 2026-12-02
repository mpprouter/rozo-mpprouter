// Verified quote for a pasted hosted invoice (plan one: pay an existing bill).
//
// Every amount is a decimal string with its own unit. A quote is collectable
// only when every component is known and every gate is open. Rozo never
// returns a collection link for a quote that is not collectable.
//
// Today nothing is configured: no approved service fee, no approved payout
// channel and the fulfilment gate is off. Enabling any of them is a code
// change. There is deliberately no environment variable for these values.

import { decodeSegwitAddress } from './bech32'

export type Money = { amount: string; currency: string }
export type BitrefillLinkKind = 'invoice' | 'product_page' | 'private_claim'

export interface VerifiedHostedInvoice {
  provider: 'btcpay'
  /** The model came from the registered host and names the requested invoice. */
  trusted: boolean
  state: string
  /** Full destination. Server-side only; responses carry a masked form. */
  payee: string | null
  asset: string | null
  network: string | null
  amountDue: string | null
  merchantAmount: Money | null
  gatewayFeeIncluded: Money | null
  deadline: string | null
  /** Amount the gateway shows as already paid, in `asset`. */
  paidAmount?: string | null
}

/** Payout channel used to pay the merchant invoice. */
export interface PayoutAdapter {
  readonly id: string
  /** Our cost to send `amount` to `payee`, in a stated unit, or null when unknown. */
  cost(target: { asset: string; network: string; amount: string }): Money | null
  /** Send exactly `amountAtomic`. Any outcome other than `sent` is treated as unknown. */
  send(request: { orderId: string; payee: string; asset: string; network: string; amountAtomic: bigint }): Promise<{ outcome: 'sent'; reference: string } | { outcome: 'unknown' }>
}

export interface QuoteConfig {
  fulfilmentEnabled: boolean
  /** A founder-approved fee amount with its unit. Null until approved. */
  serviceFee: Money | null
  payout: PayoutAdapter | null
}

export const HOSTED_QUOTE_CONFIG: QuoteConfig = Object.freeze({ fulfilmentEnabled: false, serviceFee: null, payout: null })

// Agent-chosen draft values, not founder decisions. After a full pay-in we
// still need time to re-read the invoice and broadcast the payout, and the
// buyer needs time to pay before that point.
export const PAYOUT_WINDOW_MS = 5 * 60_000
export const MIN_BUYER_WINDOW_MS = 2 * 60_000

const DECIMALS: Record<string, number> = { BTC: 8 }

export function toAtomic(amount: string | null | undefined, currency: string | null | undefined): bigint | null {
  const places = currency ? DECIMALS[currency] : undefined
  if (places === undefined || typeof amount !== 'string') return null
  const m = /^(\d{1,20})(?:\.(\d{1,18}))?$/.exec(amount)
  if (!m) return null
  const frac = m[2] ?? ''
  if (frac.length > places && /[1-9]/.test(frac.slice(places))) return null
  return BigInt(m[1]) * 10n ** BigInt(places) + BigInt((frac + '0'.repeat(places)).slice(0, places) || '0')
}

export function fromAtomic(value: bigint, currency: string): string {
  const places = DECIMALS[currency]
  const s = value.toString().padStart(places + 1, '0')
  return s.slice(0, -places) + '.' + s.slice(-places)
}

export function maskPayee(payee: string) {
  return payee.length > 12 ? payee.slice(0, 6) + '...' + payee.slice(-4) : '***'
}

export interface HostedQuote {
  provider: 'btcpay' | 'bitrefill'
  linkKind: 'invoice' | 'product_page' | 'private_claim'
  status: string | null
  payeeMasked: string | null
  merchantAmount: Money | null
  gatewayFeeIncluded: Money | null
  amountDue: { amount: string; asset: string; network: string } | null
  payoutCost: Money | null
  rozoServiceFee: Money | null
  buyerTotal: Money | null
  quoteValidUntil: string | null
  merchantDeadline: string | null
  collectable: boolean
  blockers: string[]
}

export function buildHostedQuote(facts: VerifiedHostedInvoice, config: QuoteConfig, now: number): HostedQuote {
  const blockers: string[] = []
  if (!facts.trusted) blockers.push('UNTRUSTED_SOURCE')
  const payee = facts.payee && facts.network === 'Bitcoin' && decodeSegwitAddress('bc', facts.payee) ? facts.payee : null
  if (!payee) blockers.push('FIELD_MISSING:payee')
  if (!facts.asset) blockers.push('FIELD_MISSING:asset')
  if (!facts.network) blockers.push('FIELD_MISSING:network')
  const dueAtomic = toAtomic(facts.amountDue, facts.asset)
  if (dueAtomic === null || dueAtomic <= 0n) blockers.push('FIELD_MISSING:amountDue')
  if (!facts.merchantAmount) blockers.push('FIELD_MISSING:merchantAmount')
  if (facts.state !== 'unpaid') blockers.push('STATUS_NOT_UNPAID')
  const deadlineMs = facts.deadline ? Date.parse(facts.deadline) : NaN
  const validUntilMs = Number.isFinite(deadlineMs) ? deadlineMs - PAYOUT_WINDOW_MS : NaN
  if (!Number.isFinite(deadlineMs)) blockers.push('DEADLINE_UNKNOWN')
  else if (validUntilMs - now < MIN_BUYER_WINDOW_MS) blockers.push('DEADLINE_TOO_CLOSE')

  const amountDue = dueAtomic !== null && dueAtomic > 0n && facts.network
    ? { amount: fromAtomic(dueAtomic, facts.asset!), asset: facts.asset!, network: facts.network } : null
  const payoutCost = amountDue && config.payout ? config.payout.cost(amountDue) : null
  if (!config.payout) blockers.push('PAYOUT_CHANNEL_NOT_APPROVED')
  else if (!payoutCost) blockers.push('FIELD_MISSING:payoutCost')
  if (!config.serviceFee) blockers.push('SERVICE_FEE_NOT_APPROVED')

  // The buyer total is only stated when every part is known in one unit.
  let buyerTotal: Money | null = null
  if (amountDue && payoutCost && config.serviceFee) {
    const parts = [toAtomic(amountDue.amount, amountDue.asset), toAtomic(payoutCost.amount, payoutCost.currency), toAtomic(config.serviceFee.amount, config.serviceFee.currency)]
    const sameUnit = payoutCost.currency === amountDue.asset && config.serviceFee.currency === amountDue.asset
    if (sameUnit && parts.every(p => p !== null)) buyerTotal = { amount: fromAtomic(parts.reduce((a, b) => a! + b!, 0n)!, amountDue.asset), currency: amountDue.asset }
    else blockers.push('FIELD_MISSING:buyerTotal')
  }
  if (!config.fulfilmentEnabled) blockers.push('FULFILMENT_DISABLED')

  return {
    provider: 'btcpay',
    linkKind: 'invoice',
    status: facts.state,
    payeeMasked: payee ? maskPayee(payee) : null,
    merchantAmount: facts.merchantAmount,
    gatewayFeeIncluded: facts.gatewayFeeIncluded,
    amountDue,
    payoutCost,
    rozoServiceFee: config.serviceFee,
    buyerTotal,
    quoteValidUntil: Number.isFinite(validUntilMs) ? new Date(validUntilMs).toISOString() : null,
    merchantDeadline: Number.isFinite(deadlineMs) ? new Date(deadlineMs).toISOString() : null,
    collectable: blockers.length === 0,
    blockers,
  }
}

/** Bitrefill links are never fetched: a customer invoice has no trusted reader. */
export function bitrefillQuote(kind: BitrefillLinkKind): HostedQuote {
  const blocker = kind === 'invoice' ? 'UNTRUSTED_SOURCE' : kind === 'product_page' ? 'LINK_KIND_PRODUCT_PAGE' : 'LINK_KIND_PRIVATE_CLAIM'
  return {
    provider: 'bitrefill', linkKind: kind, status: null, payeeMasked: null,
    merchantAmount: null, gatewayFeeIncluded: null, amountDue: null, payoutCost: null,
    rozoServiceFee: null, buyerTotal: null, quoteValidUntil: null, merchantDeadline: null,
    collectable: false, blockers: [blocker],
  }
}

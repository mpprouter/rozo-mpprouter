import type { Env } from '../index'
import { resolveStripeInvoice, StripeResolveError, type NormalizedInvoice } from './invoice-provider'
import { casRead, casUpdate, updateStripeBudget } from './stripe-atomic'
import { STRIPE_ORDER_MAX, STRIPE_ORDER_LIMIT, dailyCapAtomic, seedStripeRecord, stripeKvKey, stripeOrderId, type StripeFulfillmentRecord } from './stripe-fulfillment'
import { canAllocate, lockWindow, stripeEnabled, stripeSwitch, type Window } from './stripe-alpha-policy'
import { lookupStripeSession } from './stripe-session-index'
import { lookupIntentsOrder, OPENROUTER_APP_ID, readPaymentStatus } from './existing-order'
import { rowFundingEvidence } from './relink-guard'
import { resolveFunder } from '../funder-address'
import { pendingPricingMatches } from './create-invoice'
import { resolveCheckoutPricing } from './checkout-web-pricing'
import { saveOriginalPaymentLink } from './payment-link-store'

type Reply = Record<string, unknown>
interface Issued { id: string; options: Record<string, Reply> }
export const unavailable = () => Response.json({ ok: false, code: 'STATUS_UNAVAILABLE', message: 'Check status again. If paid, do not pay again.' }, { status: 503 })
function refuse(status: number, code: string, message: string, linkId?: string) {
  return Response.json({ ok: false, code, message, linkId }, { status, headers: { 'cache-control': 'no-store' } })
}
const unsupported = () => refuse(400, 'UNSUPPORTED_INVOICE', 'TRON / TON payments support Coinbase payment links only.')
const received = (key: string) => refuse(409, 'ORDER_ALREADY_ACTIVE', 'Payment in progress or received. Do not pay again.', key)
function expired(key: string, window: Window, confirmedUnpaid: boolean) {
  return Date.now() >= window.upstreamEnds && confirmedUnpaid
    ? refuse(410, 'LINK_USED_OR_EXPIRED', 'No payment detected. Request a new invoice.', key)
    : refuse(410, 'PAYMENT_WINDOW_CLOSED', 'Checking payment. If paid, do not pay again.', key)
}
async function read<T>(env: Env, key: string): Promise<T | null> {
  const { value } = await casRead(env, key)
  if (value === null) return null
  const result = JSON.parse(value)
  if (!result || typeof result !== 'object') throw new Error('Invalid order record')
  return result
}
async function inspect(env: Env, key: string) {
  const [rec, order, window, issued] = await Promise.all([
    read<StripeFulfillmentRecord>(env, stripeKvKey(key)),
    lookupIntentsOrder(env, OPENROUTER_APP_ID, stripeOrderId(key), AbortSignal.timeout(8000)),
    read<Window>(env, 'tta:window:' + key),
    read<Issued>(env, 'tta:issued:' + key),
  ])
  if (order.state === 'error') return unavailable()
  const row = order.state === 'found' ? order.row : null
  if (rec && rec.status !== 'rozo_payment_created') return received(key)
  if (row && row.orderId !== stripeOrderId(key)) return unavailable()
  if (issued && (!row || !rec || !window || row.id !== issued.id || rec.rozoPaymentId !== issued.id)) return unavailable()
  const status = readPaymentStatus(row)
  // Intents settle.ts deliberately accepts payment_expired for existing
  // allocations, except a sweep explicitly closed the order. Never revive it.
  if (row && (row.metadata?.closed_reason || row.metadata?.internal?.closed_reason || row.amountMismatch ||
      row.paymentHold || rowFundingEvidence(row) || !['payment_unpaid','payment_expired'].includes(status ?? ''))) return received(key)
  if (window && !(window.expiresAt > Date.now())) return expired(key, window, !!row && !!status)
  if (row && !issued && (status === 'payment_expired' || !(Date.parse(row.expiresAt) > Date.now()))) {
    return refuse(410, 'LINK_USED_OR_EXPIRED', 'Order expired. Check payment status.', key)
  }
  return { rec, row, window, issued }
}

export async function prepareStripeAlpha(env: Env, url: string, asset: string) {
  const mode = await stripeSwitch(env)
  if (mode === 'off') return unsupported()
  const indexed = await lookupStripeSession(env, url)
  if (indexed) {
    if (!stripeEnabled(mode, indexed)) return unsupported()
    const state = await inspect(env, indexed)
    if (state instanceof Response) return state
    const old = state.issued?.options[asset]
    if (old && state.window) return replay(indexed, state.window, old)
  }
  let invoice: NormalizedInvoice
  try { invoice = await resolveStripeInvoice(url) } catch (e) {
    if (e instanceof StripeResolveError && e.kind !== 'upstream') {
      return refuse(e.kind === 'expired' ? 410 : 422, 'LINK_NOT_PAYABLE', 'Stripe invoice is unavailable.')
    }
    return unavailable()
  }
  const key = invoice.invoiceKey
  if (!stripeEnabled(mode, key) || (indexed && indexed !== key)) return unsupported()
  const state = await inspect(env, key)
  if (state instanceof Response) return state
  const old = state.issued?.options[asset]
  if (old && state.window) return replay(key, state.window, old)
  if (!invoice.payable) return refuse(422, 'LINK_NOT_PAYABLE', 'Stripe invoice is not payable.', key)
  const validBefore = Math.min(Date.parse(invoice.validBefore ?? ''), state.window?.validBefore ?? Infinity,
    state.rec?.validBefore ? Date.parse(state.rec.validBefore) : Infinity)
  if (!canAllocate(Date.now(), validBefore, state.window ?? undefined)) {
    return refuse(422, 'LINK_EXPIRES_TOO_SOON', 'Not enough time remaining for this payment.', key)
  }
  if (!invoice.merchantAccount || !invoice.lockFingerprint) return unavailable()
  const amount = BigInt(invoice.stablecoinAmountAtomic)
  if (amount <= 0n) return unavailable()
  if (amount > STRIPE_ORDER_MAX) return refuse(422, STRIPE_ORDER_LIMIT.code, STRIPE_ORDER_LIMIT.message, key)
  const pricing = resolveCheckoutPricing(amount, invoice.merchantTitle, env.CHECKOUT_WEB_FEE_BPS)
  const funder = resolveFunder(env, 'stripe', amount)
  if (!funder.ok || (state.row && !pendingPricingMatches(state.row, pricing, funder.address)) ||
      (state.rec && state.rec.lockFingerprint !== invoice.lockFingerprint)) return unavailable()
  if (state.issued && (readPaymentStatus(state.row) === 'payment_expired' || !(Date.parse(state.row.expiresAt) > Date.now()))) {
    return refuse(409, 'PAYMENT_WINDOW_CLOSED', 'Check existing instructions. Do not pay twice.', key)
  }
  const hold = { key, amount: String(amount), cap: String(dailyCapAtomic(env)), owner: crypto.randomUUID(), until: validBefore }
  return {
    invoice, pricing, key, validBefore,
    async reserve() {
      if (!canAllocate(Date.now(), validBefore, state.window ?? undefined)) return false
      return (await updateStripeBudget(env, { ...hold, now: Date.now(), op: 'hold' })).ok
    },
    async release() {
      await updateStripeBudget(env, { ...hold, now: Date.now(), op: 'release' })
    },
    async lock(upstreamEnds: number) {
      return lockWindow(env, key, validBefore, upstreamEnds)
    },
    async publish(answer: Reply) {
      const checked = await inspect(env, key)
      if (checked instanceof Response) return checked
      const { row, window } = checked
      if (!window || !row?.id || !pendingPricingMatches(row, pricing, funder.address) ||
          row.orderId !== stripeOrderId(key) || (checked.rec && checked.rec.rozoPaymentId !== row.id)) return unavailable()
      if (!await saveOriginalPaymentLink(env, {
        rozoPaymentId: row.id, provider: 'stripe_crypto', orderRef: key, url,
      })) return unavailable()
      await seedStripeRecord(env, {
        invoiceKey: key, merchantAccount: invoice.merchantAccount, invoiceAmountAtomic: invoice.stablecoinAmountAtomic,
        invoiceCurrency: invoice.fiatCurrency, lockFingerprint: invoice.lockFingerprint, stripeUrl: url,
        rozoPaymentId: row.id, validBefore: new Date(window.validBefore).toISOString(), stripeAlpha: true,
      })
      const current = await inspect(env, key)
      if (current instanceof Response) return current
      if (!current.window || !current.rec?.stripeAlpha || current.rec.lockFingerprint !== invoice.lockFingerprint ||
          current.row?.id !== row.id || current.rec.rozoPaymentId !== row.id) return unavailable()
      const result = await casUpdate<Reply>(env, 'tta:issued:' + key, raw => {
        const data: Issued = raw ? JSON.parse(raw) : { id: row.id, options: {} }
        if (data.id !== row.id) throw new Error('Order changed')
        data.options[asset] ??= answer
        return { op: 'set', value: JSON.stringify(data), result: data.options[asset] }
      })
      return replay(key, current.window, result)
    },
  }
}

function replay(key: string, window: Window, answer: Reply) {
  if (!(window.expiresAt > Date.now())) return expired(key, window, false)
  return Response.json({ ...answer, linkId: key, provider: 'stripe_crypto', expiresAt: new Date(window.expiresAt).toISOString(),
    serverTime: new Date(Date.now()).toISOString(), linkExpiresAt: new Date(window.validBefore).toISOString() },
    { headers: { 'cache-control': 'no-store' } })
}

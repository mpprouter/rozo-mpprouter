import type { Env } from '../index'
import { resolvePayingFunder, sameEvmAddress } from '../funder-address'
import { computeBitrefillBinding, isBitrefillUuid, readBitrefillFacts } from '../routes/bitrefill-binding'
import {
  bitrefillFunderSendEnabled,
  bitrefillOrderId,
  claimInvoiceAccount,
  handleBitrefillFunderCreate,
  lookupOrder,
} from '../routes/bitrefill-invoice'
import { BITREFILL_SEND_MIN_REMAINING_MS, verifyBitrefillOrder } from '../routes/bitrefill-settle'
import { checkoutIntakePaused } from '../routes/checkout-control'
import { formatUsdcAtomic, parseUsdcAtomic } from '../routes/checkout-web-pricing'
import { resolveSource } from '../routes/create-invoice'
import { checkCreateInvoiceGate, resolveGateLimits } from '../routes/create-invoice-gate'
import { OPENROUTER_APP_ID, readPaymentStatus, REUSABLE_PAYMENT_STATUS } from '../routes/existing-order'
import { parseNativeSources } from '../routes/native-sources'
import { casRead, casUpdate } from '../routes/stripe-atomic'
import { fetchRozoPaymentById, loadRecord, pickAmountMismatch, TERMINAL_STATUSES } from '../routes/webhook'
import {
  BASE_USDC_CONTRACT,
  accountKey,
  accountMarker,
  depositKey,
  invoiceMatches,
  positiveSourceAmount,
  sourceDecimal,
  sourceUnits,
  type BoundBitrefillInvoice,
  type PayinSource,
} from './funding-guard'

export type { BoundBitrefillInvoice, PayinSource } from './funding-guard'

export class ManagedPayinError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(code)
  }
}

export interface BoundPayin {
  paymentId: string
  source: Record<string, string>
  expiresAt: string
  total: string
}

function verifiedSource(row: any, selected: PayinSource): Record<string, string> {
  if (
    String(row?.chainId) !== selected.chainId ||
    row?.tokenSymbol !== selected.tokenSymbol ||
    !positiveSourceAmount(row.amount)
  )
    throw new ManagedPayinError('PAYIN_SOURCE_MISMATCH', 409)
  const result: Record<string, string> = { ...selected, amount: String(row.amount) }
  if (selected.chainId === 'lightning') {
    if (
      row.amountUnit !== 'sats' ||
      typeof row.lnInvoice !== 'string' ||
      !/^lnbc[0-9a-z]{10,4090}$/.test(row.lnInvoice)
    )
      throw new ManagedPayinError('PAYIN_INSTRUCTIONS_UNAVAILABLE', 503)
    return { ...result, lnInvoice: row.lnInvoice, amountUnit: 'sats' }
  }
  if (typeof row.receiverAddress !== 'string' || !/^[a-zA-Z0-9:_-]{8,256}$/.test(row.receiverAddress)) {
    throw new ManagedPayinError('PAYIN_INSTRUCTIONS_UNAVAILABLE', 503)
  }
  result.receiverAddress = row.receiverAddress
  if (row.receiverMemo != null && row.receiverMemo !== '') {
    if (typeof row.receiverMemo !== 'string' || !/^[a-zA-Z0-9:_-]{1,128}$/.test(row.receiverMemo)) {
      throw new ManagedPayinError('PAYIN_INSTRUCTIONS_UNAVAILABLE', 503)
    }
    result.receiverMemo = row.receiverMemo
  }
  return result
}

async function readFrozenPayin(env: Env, invoice: BoundBitrefillInvoice, paymentId: string) {
  const row = await fetchRozoPaymentById(env, paymentId, true)
  const facts = readBitrefillFacts(row)
  if (
    !facts ||
    row?.metadata?.managedBitrefill !== true ||
    row.id !== paymentId ||
    row.appId !== OPENROUTER_APP_ID ||
    row.orderId !== bitrefillOrderId(invoice.invoiceId) ||
    !invoiceMatches(facts, invoice) ||
    facts.binding !== (await computeBitrefillBinding(env.PAYINVOICE_ADMIN_SECRET, facts))
  ) {
    throw new ManagedPayinError('PAYIN_UNVERIFIED', 503)
  }
  const total = formatUsdcAtomic(facts.callerPaysAtomic)
  const dest = row.destination
  const funder = resolvePayingFunder(env, 'bitrefill', facts.amountAtomic, dest?.receiverAddress)
  if (
    !funder.ok ||
    !sameEvmAddress(dest?.receiverAddress, funder.address) ||
    String(dest.chainId) !== '8453' ||
    dest.tokenSymbol !== 'USDC' ||
    String(dest.tokenAddress).toLowerCase() !== BASE_USDC_CONTRACT ||
    !/^\d{1,12}(?:\.\d{1,6})?$/.test(String(dest.amount)) ||
    parseUsdcAtomic(String(dest.amount)) !== facts.callerPaysAtomic
  ) {
    throw new ManagedPayinError('PAYIN_UNVERIFIED', 503)
  }
  return { row, total }
}

function validateInvoice(invoice: BoundBitrefillInvoice, managedOrderId: string): void {
  if (
    !isBitrefillUuid(managedOrderId) ||
    !isBitrefillUuid(invoice.invoiceId) ||
    !/^\d{1,10}(?:\.\d{1,6})?$/.test(invoice.amount) ||
    !Number.isFinite(Date.parse(invoice.expiresAt))
  ) {
    throw new ManagedPayinError('INVALID_MANAGED_INVOICE', 400)
  }
}

/** Lock the provider UUID against public checkout immediately after the supplier returns it. */
export async function reserveManagedInvoice(
  env: Env,
  invoice: BoundBitrefillInvoice,
  managedOrderId: string,
): Promise<void> {
  validateInvoice(invoice, managedOrderId)
  const marker = accountMarker(managedOrderId, invoice)
  const owner = await claimInvoiceAccount(env, invoice.invoiceId, marker)
  if (owner !== marker) throw new ManagedPayinError('INVOICE_CLAIMED', 409)
}

// This is an internal adapter. invoice must be the frozen provider response,
// and managedOrderId the server-generated local id, both read from storage.
export async function createBoundInvoicePayin(
  env: Env,
  request: Request,
  invoice: BoundBitrefillInvoice,
  source: PayinSource,
  managedOrderId: string,
): Promise<BoundPayin> {
  if (
    env.BITREFILL_PROCUREMENT_ENABLED !== 'true' ||
    !bitrefillFunderSendEnabled(env) ||
    (await checkoutIntakePaused(env))
  ) {
    throw new ManagedPayinError('MANAGED_PAYIN_PAUSED', 503)
  }
  validateInvoice(invoice, managedOrderId)
  const resolved = resolveSource(source, parseNativeSources(env.NATIVE_SOURCES)).resolved
  if (!resolved) throw new ManagedPayinError('UNSUPPORTED_SOURCE', 400)
  const selected = { chainId: resolved.chainId, tokenSymbol: resolved.tokenSymbol }
  const ownerClaim = accountMarker(managedOrderId, invoice)
  if (
    !(
      await checkCreateInvoiceGate(request, env, {
        prefix: 'bitrefill-managed-open',
        label: 'Managed Bitrefill',
        limits: resolveGateLimits(env),
      })
    ).ok
  )
    throw new ManagedPayinError('PAYIN_RATE_LIMITED', 429)
  const resp = await handleBitrefillFunderCreate(
    request,
    env,
    { bitrefill: invoice, source: selected },
    resolveSource,
    null,
    null,
    ownerClaim,
  )
  const body: any = await resp.json()
  const duplicate = resp.status === 409 && body?.error === 'DUPLICATE_INVOICE'
  if (!resp.ok && !duplicate)
    throw new ManagedPayinError(
      typeof body?.error === 'string' && /^[A-Z_]{1,64}$/.test(body.error) ? body.error : 'PAYIN_UNAVAILABLE',
      resp.status,
    )
  let paymentId = body?.rozoPaymentId
  if (!isBitrefillUuid(paymentId) && duplicate) {
    const found = await lookupOrder(
      env,
      OPENROUTER_APP_ID,
      env.ROZO_INTENTS_API_KEY,
      bitrefillOrderId(invoice.invoiceId),
    )
    if (found.state === 'found') paymentId = found.row?.id
  }
  if (!isBitrefillUuid(paymentId)) throw new ManagedPayinError('PAYIN_UNVERIFIED', 503)
  const { row, total } = await readFrozenPayin(env, invoice, paymentId)
  if (readPaymentStatus(row) !== REUSABLE_PAYMENT_STATUS)
    throw new ManagedPayinError('PAYIN_ALREADY_STARTED', 409)
  const expiry = Math.min(Date.parse(invoice.expiresAt), Date.parse(row.expiresAt))
  if (!Number.isFinite(expiry) || expiry <= Date.now()) throw new ManagedPayinError('PAYIN_EXPIRED', 409)
  const deposit = verifiedSource(row.source, selected)
  const data = JSON.stringify({
    ownerClaim,
    paymentId,
    ...selected,
    amount: deposit.amount,
    source: deposit,
    expiresAt: new Date(expiry).toISOString(),
  })
  const bound = await casUpdate(env, depositKey(invoice.invoiceId), (previous) =>
    previous === null ? { op: 'set', value: data, result: true } : { op: 'noop', result: previous === data },
  )
  if (!bound) throw new ManagedPayinError('PAYIN_BINDING_CONFLICT', 409)
  return { paymentId, source: deposit, expiresAt: new Date(expiry).toISOString(), total }
}

export interface ManagedFundingProgress {
  due: string
  received: string
  remaining: string
  excess: string
  canTopUp: boolean
}

export async function getManagedFundingProgress(
  env: Env,
  invoice: BoundBitrefillInvoice,
  paymentId: string,
  managedOrderId: string,
): Promise<ManagedFundingProgress | null> {
  try {
    const ownerClaim = accountMarker(managedOrderId, invoice)
    const claim = await casRead(env, accountKey(invoice.invoiceId))
    if (claim.value !== ownerClaim) return null
    const raw = (await casRead(env, depositKey(invoice.invoiceId))).value
    if (!raw) return null
    const bound = JSON.parse(raw)
    if (bound.paymentId !== paymentId || bound.ownerClaim !== ownerClaim) return null
    const { row } = await readFrozenPayin(env, invoice, paymentId)
    const source = row.source
    if (
      String(source?.chainId) !== bound.chainId ||
      source?.tokenSymbol !== bound.tokenSymbol ||
      row.paymentHold ||
      source.altToken
    )
      return null
    const due = sourceUnits(bound.amount)
    if (!due || due !== sourceUnits(source.amount)) return null
    const unpaid = readPaymentStatus(row) === REUSABLE_PAYMENT_STATUS
    const mismatch = pickAmountMismatch(row.amountMismatch)
    let received = sourceUnits(source.amountReceived)
    if (row.amountMismatch) {
      if (
        !mismatch ||
        mismatch.currency !== bound.tokenSymbol ||
        sourceUnits(mismatch.expectedAmount) !== due
      )
        return null
      const measured = sourceUnits(mismatch.receivedAmount)
      if (measured === null || (received !== null && received > 0n && measured !== received)) return null
      received = measured
    }
    if (received === null && (source.amountReceived != null || !unpaid)) return null
    received ??= 0n
    const remaining = due > received ? due - received : 0n
    const excess = received > due ? received - due : 0n
    const current = verifiedSource(source, { chainId: bound.chainId, tokenSymbol: bound.tokenSymbol })
    if (JSON.stringify(bound.source) !== JSON.stringify(current)) return null
    const expiresAt = Math.min(
      Date.parse(invoice.expiresAt),
      Date.parse(bound.expiresAt),
      Date.parse(row.expiresAt),
    )
    // A zero observed amount alone is not permission to send the full quote.
    // Suppress payable instructions if the upstream has already observed a tx,
    // closed the payment, or cannot still complete the supplier invoice.
    if (
      received === 0n &&
      (!unpaid ||
        source.txHash ||
        row.earlierPayment?.detected ||
        !(expiresAt - Date.now() >= BITREFILL_SEND_MIN_REMAINING_MS))
    )
      return null
    const canTopUp =
      unpaid &&
      expiresAt - Date.now() >= BITREFILL_SEND_MIN_REMAINING_MS &&
      env.BITREFILL_PROCUREMENT_ENABLED === 'true' &&
      bitrefillFunderSendEnabled(env) &&
      bound.chainId !== 'lightning' &&
      received > 0n &&
      remaining > 0n &&
      mismatch?.direction === 'underpay' &&
      !mismatch.reviewed &&
      !mismatch.topUpBlockedReason &&
      mismatch.canTopUp === true &&
      sourceUnits(mismatch.remainingAmount) === remaining
    return {
      due: sourceDecimal(due),
      received: sourceDecimal(received),
      remaining: sourceDecimal(remaining),
      excess: sourceDecimal(excess),
      canTopUp,
    }
  } catch {
    return null
  }
}

export async function readBoundInvoiceSettlement(
  env: Env,
  invoice: BoundBitrefillInvoice,
  paymentId: string,
  managedOrderId: string,
): Promise<'pending' | 'paid' | 'manual' | 'expired'> {
  const plId = bitrefillOrderId(invoice.invoiceId)
  const rec = await loadRecord(env, plId)
  if (rec?.rozoPaymentId && rec.rozoPaymentId !== paymentId) return 'manual'
  if (rec?.status !== 'paid') {
    // The existing webhook sweep can still turn these into a proven settlement
    // by reconciling the on-chain nonce. Keep the managed order in that loop.
    if (
      rec?.status === 'paying' ||
      rec?.status === 'pay_invoice_unknown' ||
      (rec?.status === 'manual_review' && rec.bitrefillUnknownOrigin)
    )
      return 'pending'
    if (rec && TERMINAL_STATUSES.has(rec.status)) return 'manual'
    const sinceExpiry = Date.now() - Date.parse(invoice.expiresAt)
    if (sinceExpiry < 0) return 'pending'
    try {
      const { row } = await readFrozenPayin(env, invoice, paymentId)
      const amount = row.source?.amountReceived
      if (
        readPaymentStatus(row) === 'payment_expired' &&
        (sourceUnits(amount) === 0n || amount == null) &&
        !row.amountMismatch &&
        !row.paymentHold &&
        !row.source?.txHash &&
        !row.destination?.txHash &&
        (await casRead(env, accountKey(invoice.invoiceId))).value === accountMarker(managedOrderId, invoice)
      )
        return 'expired'
    } catch {
      // An unreadable or ambiguous order cannot be classified as unpaid.
    }
    return sinceExpiry >= 15 * 60_000 ? 'manual' : 'pending'
  }
  if (
    rec.rozoPaymentId !== paymentId ||
    rec.bitrefill?.invoiceId !== invoice.invoiceId ||
    rec.bitrefill.address !== invoice.address.toLowerCase()
  )
    return 'manual'
  const verified = await verifyBitrefillOrder(env, plId, paymentId, 'reconcile')
  if (!verified.ok) return verified.terminal ? 'manual' : 'pending'
  if (
    !verified.managed ||
    !invoiceMatches(verified.facts, invoice) ||
    rec.bitrefill.amountAtomic !== verified.facts.amountAtomic.toString()
  )
    return 'manual'
  const expected = accountMarker(managedOrderId, invoice)
  return (await casRead(env, accountKey(invoice.invoiceId))).value === expected ? 'paid' : 'manual'
}

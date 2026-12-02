import { deliveryKey, procurementConfigured } from './config'
import type { Env } from '../index'
import { casRead } from '../routes/stripe-atomic'
import { BITREFILL_FEE_BPS, type BitrefillFrozenFacts } from '../routes/bitrefill-binding'
import { computeServiceFeeAtomic, parseUsdcAtomic } from '../routes/checkout-web-pricing'

export interface BoundBitrefillInvoice {
  invoiceId: string
  address: string
  amount: string
  expiresAt: string
}

export interface PayinSource {
  chainId: string
  tokenSymbol: string
}

export const BASE_USDC_CONTRACT = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
export const MANAGED_ACCOUNT_PREFIX = 'managed-bitrefill:v1:'
export const accountKey = (invoiceId: string) =>
  'bitrefill-invoice-account:v1:' + invoiceId.trim().toLowerCase()
export const depositKey = (invoiceId: string) => 'bitrefill-managed-deposit:v1:' + invoiceId.toLowerCase()
/** The signer has its own allowlist. This read scopes the Router exception to a preclaimed managed UUID. */
export async function hasManagedClaim(env: Env, invoiceId: string, expected?: string): Promise<boolean> {
  if (env.BITREFILL_PROCUREMENT_ENABLED !== 'true') return false
  try {
    const { value } = await casRead(env, accountKey(invoiceId))
    return Boolean(
      value?.startsWith(MANAGED_ACCOUNT_PREFIX) && (expected === undefined || value === expected),
    )
  } catch {
    return false
  }
}

export function accountMarker(orderId: string, invoice: BoundBitrefillInvoice) {
  return (
    MANAGED_ACCOUNT_PREFIX +
    JSON.stringify({
      orderId,
      invoiceId: invoice.invoiceId.toLowerCase(),
      address: invoice.address.toLowerCase(),
      amountAtomic: parseUsdcAtomic(invoice.amount).toString(),
      expiresAt: new Date(invoice.expiresAt).toISOString(),
    })
  )
}

// Input amounts may have 18 fractional digits. A Number conversion here would
// silently round a one-wei shortfall up to the quote.
export function sourceUnits(value: unknown): bigint | null {
  const s = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value
  if (typeof s !== 'string' || !/^\d{1,30}(?:\.\d{1,18})?$/.test(s)) return null
  const [whole, fraction = ''] = s.split('.')
  return BigInt(whole + fraction.padEnd(18, '0'))
}

export function positiveSourceAmount(value: unknown): boolean {
  return (sourceUnits(value) ?? 0n) > 0n
}

export function invoiceMatches(facts: BitrefillFrozenFacts, invoice: BoundBitrefillInvoice): boolean {
  return (
    facts.invoiceId === invoice.invoiceId.toLowerCase() &&
    facts.address === invoice.address.toLowerCase() &&
    facts.amountAtomic === parseUsdcAtomic(invoice.amount) &&
    Date.parse(facts.expiresAt) === Date.parse(invoice.expiresAt) &&
    facts.feeBps === BITREFILL_FEE_BPS &&
    facts.serviceFeeAtomic === computeServiceFeeAtomic(facts.amountAtomic, BITREFILL_FEE_BPS) &&
    facts.callerPaysAtomic === facts.amountAtomic + facts.serviceFeeAtomic
  )
}

export interface ManagedFundingReceipt {
  chainId: string
  tokenSymbol: string
  amountUnit: string
  due: string
  received: string
  excess: string
}

export function sourceDecimal(units: bigint): string {
  const decimals = (units % 10n ** 18n).toString().padStart(18, '0').replace(/0+$/, '')
  return (units / 10n ** 18n).toString() + (decimals ? '.' + decimals : '')
}

type Gate =
  | { ok: true; managed: false }
  | { ok: true; managed: true; receipt: ManagedFundingReceipt }
  | { ok: false; terminal: boolean; reason: string }

// The account claim is written by the server before issuing a deposit address.
// A caller cannot strip a flag in upstream metadata to opt out of this gate.
export async function managedFundingGate(
  env: Env,
  facts: BitrefillFrozenFacts,
  plainOrder: any,
  purpose: 'send' | 'reconcile',
  // Exact-amount view of the same response (fetchRozoPaymentReads). Required
  // for a managed order; never consulted for a non-managed one.
  reads?: { exact: any; exactUnavailable: boolean } | null,
): Promise<Gate> {
  try {
    const { value } = await casRead(env, accountKey(facts.invoiceId))
    if (!value?.startsWith(MANAGED_ACCOUNT_PREFIX)) {
      return plainOrder?.metadata?.managedBitrefill === true
        ? { ok: false, terminal: true, reason: 'managed order missing its original account claim' }
        : { ok: true, managed: false }
    }
    // A runtime that cannot read the exact wire token must not compare a
    // rounded number against the quote: wait (not terminal) instead.
    if (!reads || reads.exactUnavailable || !reads.exact || typeof reads.exact !== 'object') {
      return { ok: false, terminal: false, reason: 'managed exact amounts unavailable' }
    }
    const order = reads.exact
    if (purpose === 'send') {
      if (!procurementConfigured(env)) return { ok: false, terminal: false, reason: 'managed procurement paused' }
      try {
        await deliveryKey(env)
      } catch {
        return { ok: false, terminal: false, reason: 'managed delivery not configured' }
      }
    }
    const claim = JSON.parse(value.slice(MANAGED_ACCOUNT_PREFIX.length))
    const raw = (await casRead(env, depositKey(facts.invoiceId))).value
    if (!raw) return { ok: false, terminal: false, reason: 'managed deposit not bound yet' }
    const bound = JSON.parse(raw)
    const source = order?.source
    if (
      order?.metadata?.managedBitrefill !== true ||
      bound.paymentId !== order?.id ||
      bound.ownerClaim !== value ||
      facts.invoiceId !== claim.invoiceId ||
      facts.address !== claim.address ||
      facts.amountAtomic.toString() !== claim.amountAtomic ||
      Date.parse(facts.expiresAt) !== Date.parse(claim.expiresAt) ||
      String(source?.chainId) !== bound.chainId ||
      source?.tokenSymbol !== bound.tokenSymbol ||
      source?.altToken ||
      order?.paymentHold ||
      String(order?.destination?.tokenAddress).toLowerCase() !== BASE_USDC_CONTRACT ||
      sourceUnits(bound.amount) !== sourceUnits(source?.amount) ||
      (bound.chainId === 'lightning' &&
        (bound.source?.lnInvoice !== source?.lnInvoice || source?.amountUnit !== 'sats')) ||
      (bound.chainId !== 'lightning' &&
        (bound.source?.receiverAddress !== source?.receiverAddress ||
          (bound.source?.receiverMemo ?? '') !== (source?.receiverMemo ?? '')))
    ) {
      return { ok: false, terminal: true, reason: 'managed deposit does not match frozen order' }
    }
    const expected = sourceUnits(bound.amount)
    const received = sourceUnits(source?.amountReceived)
    if (!expected || received === null || received < expected) {
      return { ok: false, terminal: false, reason: 'full managed source amount not confirmed' }
    }
    return {
      ok: true,
      managed: true,
      receipt: {
        chainId: bound.chainId,
        tokenSymbol: bound.tokenSymbol,
        amountUnit: bound.chainId === 'lightning' ? 'sats' : bound.tokenSymbol,
        due: sourceDecimal(expected),
        received: sourceDecimal(received),
        excess: sourceDecimal(received - expected),
      },
    }
  } catch {
    return { ok: false, terminal: false, reason: 'managed funding binding unreadable' }
  }
}

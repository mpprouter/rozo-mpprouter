/**
 * The three referral members of an intents order's metadata (coordinator
 * decision 1, W4c) and their HMAC binding, written by create-invoice and
 * checked by the settle gate:
 *   referralSubsidy           marker object { v, grantId, kid } from vouchers/issue
 *   referralGiftCreditAtomic  decimal string, the credit
 *   referralVoucher           the voucher { payload, signatureHex }
 *   referralBinding           HMAC over the three plus the intents order id
 *
 * Binding scheme mirrors metadata.bitrefill (bitrefill-binding.ts): a key
 * derived from PAYINVOICE_ADMIN_SECRET with a versioned label, then HMAC-SHA256
 * over a canonical message. A client cannot write a valid binding.
 */

import { jcs } from './subsidy-voucher'

export const REFERRAL_BINDING_VERSION = 'referral-order-binding-v1'
export const REFERRAL_MEMBERS = ['referralSubsidy', 'referralGiftCreditAtomic', 'referralVoucher'] as const

async function hmacHex(key: string, message: string): Promise<string> {
  const enc = new TextEncoder()
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(message)))
  return Array.from(sig, (b) => b.toString(16).padStart(2, '0')).join('')
}

export function referralBindingMessage(intentsOrderId: string, m: { referralSubsidy: unknown; referralGiftCreditAtomic: unknown; referralVoucher: unknown }): string {
  // JSON round trip: absent / undefined members become null or drop out, so
  // the message is defined for any stored metadata shape.
  const norm = (x: unknown) => (x === undefined ? null : JSON.parse(JSON.stringify(x)))
  return `${REFERRAL_BINDING_VERSION}\n${jcs({
    intentsOrderId,
    referralGiftCreditAtomic: norm(m.referralGiftCreditAtomic),
    referralSubsidy: norm(m.referralSubsidy),
    referralVoucher: norm(m.referralVoucher),
  })}`
}

export async function computeReferralBinding(
  adminSecret: string,
  intentsOrderId: string,
  m: { referralSubsidy: unknown; referralGiftCreditAtomic: unknown; referralVoucher: unknown },
): Promise<string> {
  const derived = await hmacHex(adminSecret, `${REFERRAL_BINDING_VERSION}-key`)
  return hmacHex(derived, referralBindingMessage(intentsOrderId, m))
}

/** The four metadata members create-invoice writes in the same create call. */
export async function referralMetadataBlock(
  adminSecret: string,
  intentsOrderId: string,
  m: { referralSubsidy: unknown; referralGiftCreditAtomic: string; referralVoucher: unknown },
): Promise<Record<string, unknown>> {
  return { ...m, referralBinding: await computeReferralBinding(adminSecret, intentsOrderId, m) }
}

/** Constant-time compare of two lower-case hex strings. */
export function sameHex(a: unknown, b: string): boolean {
  if (typeof a !== 'string' || a.length !== b.length) return false
  let d = 0
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return d === 0
}

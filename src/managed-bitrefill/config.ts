import type { Env } from '../index'
import { BITREFILL_FEE_BPS } from '../routes/bitrefill-binding'
import { parseUsdcAtomic } from '../routes/checkout-web-pricing'

export const decimal = (s: unknown): s is string =>
  typeof s === 'string' && /^\d{1,9}(\.\d{1,6})?$/.test(s) && parseUsdcAtomic(s) > 0n

export async function deliveryKey(env: Env) {
  const raw = Uint8Array.from(atob(env.BITREFILL_MANAGED_DELIVERY_KEY ?? ''), (c) => c.charCodeAt(0))
  if (raw.length !== 32) throw new Error('Invalid delivery key')
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

export function procurementConfigured(e: Env) {
  return (
    e.BITREFILL_PROCUREMENT_ENABLED === 'true' &&
    e.BITREFILL_ENABLED === 'true' &&
    e.BITREFILL_FUNDER_SEND_ENABLED === 'true' &&
    Boolean(e.BITREFILL_API_KEY) &&
    Boolean(e.BITREFILL_MANAGED_OWNERS?.trim()) &&
    Boolean(e.BITREFILL_MANAGED_PRODUCTS?.trim()) &&
    decimal(e.BITREFILL_MANAGED_MAX_USD) &&
    decimal(e.BITREFILL_MANAGED_DAILY_USD) &&
    /^\d{1,6}$/.test(e.BITREFILL_MANAGED_DAILY_COUNT ?? '') &&
    Number(e.BITREFILL_MANAGED_DAILY_COUNT) > 0 &&
    e.BITREFILL_MANAGED_FEE_BPS === String(BITREFILL_FEE_BPS) &&
    /^[1-9]\d{0,2}$/.test(e.BITREFILL_MANAGED_RETENTION_DAYS ?? '')
  )
}

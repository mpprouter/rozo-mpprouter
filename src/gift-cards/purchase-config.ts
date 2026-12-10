/**
 * Gift purchase API configuration (docs/gift-purchase-api.md).
 *
 * Every flag is a ROUTER_CONFIG_JSON key (expandEnv exposes it as env[KEY])
 * and is default OFF:
 *  - GIFT_PURCHASE_API_ENABLED  exactly "true": the /v1 catalog, quote, order,
 *    delegation and claim-alias paths exist. Anything else: they answer the
 *    Worker's ordinary 404 exactly as before.
 *  - GIFT_PURCHASE_PRODUCTS     comma-separated product ids that are
 *    `buyable` through this API. They must also be approved catalog products
 *    (GIFT_BITREFILL_PRODUCTS_JSON); a product only there is browse_only.
 *  - GIFT_CATALOG_PUBLIC        exactly "true": the catalog is anonymous and
 *    returns only the public fields. Otherwise it needs a buyer credential.
 */
import type { GiftEnv } from './auth'
import { approvedCatalogProducts, type ApprovedProduct } from './bitrefill-catalog'
import { passkeyClaimConfig } from './passkey-claim'
import { pilotConfig, purchaseIdentityConfig } from './pilot'
import { RETIRED_FUNDER_ADDRESS_20261124, resolveFunder } from '../funder-address'
import { EVM_BLOCKED_ADDRESSES } from '../evm-blocked-addresses'

type PurchaseEnv = GiftEnv & {
  BITREFILL_FUNDER_SEND_ENABLED?: string
  FUNDER_TIERS_ENABLED?: string
  FUNDER_T3_BACKEND?: string
}

export function purchaseApiEnabled(env: GiftEnv): boolean {
  return env.GIFT_PURCHASE_API_ENABLED === 'true'
}
export function catalogPublic(env: GiftEnv): boolean {
  return env.GIFT_CATALOG_PUBLIC === 'true'
}
/** Approved catalog products (browse), any brand. Empty on invalid config. */
export function catalogProducts(env: GiftEnv): ApprovedProduct[] {
  return approvedCatalogProducts(env.GIFT_BITREFILL_PRODUCTS_JSON) ?? []
}
/** Product ids admitted for purchase. Invalid tokens are dropped. */
export function purchaseProductIds(env: GiftEnv): Set<string> {
  const raw = typeof env.GIFT_PURCHASE_PRODUCTS === 'string' ? env.GIFT_PURCHASE_PRODUCTS : ''
  return new Set(raw.split(',').map(x => x.trim()).filter(x => /^[a-z0-9][a-z0-9_-]{0,127}$/.test(x)))
}

export type PrecheckFailure = 'api_disabled' | 'pilot_unconfigured' | 'new_orders_paused' | 'funder_send_off' | 'funder_unavailable' | 'funder_blocked'
export type FunderPrecheck = { ok: true; funder: string; tier: string } | { ok: false; reason: PrecheckFailure }

/**
 * Funder-only precheck, run BEFORE any eligibility call, slot or capacity
 * reservation, supplier invoice or Intents call for a new order or payable
 * quote. Pure: reads configuration only, never the network.
 *
 * The Bitrefill funder wallet must be the T3B tier wallet resolveFunder picks
 * for kind "bitrefill" (FUNDER_TIERS_ENABLED on, isolated backend). Tiers off
 * or phase 2a (legacy funder) pause new purchases: the safer reading of
 * "resolveFunder returns the Bitrefill tier wallet".
 */
export function funderPrecheck(env: GiftEnv, amountAtomic: bigint): FunderPrecheck {
  const e = env as PurchaseEnv
  if (!purchaseApiEnabled(e)) return { ok: false, reason: 'api_disabled' }
  if (!pilotConfig(e)) return { ok: false, reason: 'pilot_unconfigured' }
  if (e.GIFT_NEW_ORDERS_PAUSED === 'true') return { ok: false, reason: 'new_orders_paused' }
  if (e.BITREFILL_FUNDER_SEND_ENABLED !== 'true') return { ok: false, reason: 'funder_send_off' }
  const funder = resolveFunder(e, 'bitrefill', amountAtomic > 0n ? amountAtomic : 1n)
  if (!funder.ok || funder.tier !== 'T3B') return { ok: false, reason: 'funder_unavailable' }
  const lower = funder.address.toLowerCase()
  if (EVM_BLOCKED_ADDRESSES.includes(lower) || lower === RETIRED_FUNDER_ADDRESS_20261124.toLowerCase() || /^0x0{40}$/.test(lower)) {
    return { ok: false, reason: 'funder_blocked' }
  }
  return { ok: true, funder: funder.address, tier: funder.tier }
}


/** Admission for a fresh Cryptorefills quote. Status and claims do not use this switch. */
export function cryptorefillsAdmitted(env: GiftEnv, product: string): boolean {
  const channel=env.GIFT_CRYPTOR_CHANNEL
  return purchaseApiEnabled(env) && env.GIFT_CRYPTOR_NEW_ORDERS==='true' && env.GIFT_NEW_ORDERS_PAUSED!=='true' &&
    !!purchaseIdentityConfig(env) && !!passkeyClaimConfig(env) &&
    env.GIFT_CRYPTOR_PRODUCTS?.split(',').map(x=>x.trim()).includes(product)===true &&
    (channel==='public' || channel==='partner' && !!env.CRYPTOR_PARTNER_TOKEN && !!env.CRYPTOR_PARTNER_ID)
}

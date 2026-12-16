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
 *  - GIFT_XLM_ENABLED           exactly "true": native Stellar XLM may pay a gift
 *    card, only for a quote asked with ?beta=xlm and only while XLM@1500 is
 *    listed in NATIVE_SOURCES_BETA.
 *  - GIFT_ZEC_ENABLED           exactly "true": transparent ZEC may pay a gift
 *    card, only while ZEC@9133 is listed in NATIVE_SOURCES_BETA and ZEC_RAIL is
 *    "custody". No query flag: it is listed like any other coin.
 *  - GIFT_SHORTFALL_BPS         how far below the asked amount a confirmed payin may
 *                               be and still deliver the card, in basis points, 1 to
 *                               200. Absent, 0 or anything else: not at all. ZEC has
 *                               its own floor and ignores this.
 *  - GIFT_LIGHTNING_ENABLED     "true": Bitcoin over Lightning may pay a gift card.
 *    "beta": only for requests the chat backend marked as a test page.
 *  - GIFT_TRON_USDT_ENABLED, GIFT_TRX_ENABLED, GIFT_TON_USDT_ENABLED
 *                               the same two levels for USDT and TRX on TRON and
 *                               USDT on TON (alpha-coins.ts).
 */
import type { GiftEnv } from './auth'
import { XLM_KEY, ZEC_KEY, betaParamSymbols, parseBetaNativeSources, parseZecRail } from '../routes/native-sources'
import { approvedCatalogProducts, type ApprovedProduct } from './bitrefill-catalog'
import { pilotConfig } from './pilot'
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
/** Native XLM is open for gift cards on this deployment (its own switch and the router's XLM Beta switch). */
export function giftXlmOpen(env: GiftEnv): boolean {
  return env.GIFT_XLM_ENABLED === 'true' && parseBetaNativeSources((env as { NATIVE_SOURCES_BETA?: string }).NATIVE_SOURCES_BETA).has(XLM_KEY)
}
/** ... and this request opted in with ?beta=xlm. */
export function giftXlmRequested(env: GiftEnv, url: URL): boolean {
  return giftXlmOpen(env) && betaParamSymbols(url).has('xlm')
}
/**
 * Transparent ZEC can be ordered on this deployment. Custody rail only: the near
 * rail needs a longer-lived invoice than Bitrefill issues. GIFT_ZEC_ENABLED:
 * "true" = offered to everyone, "beta" = offered only to requests that carry
 * ?beta=zec (the chat backend adds it for test pages), anything else = off.
 */
export function giftZecOpen(env: GiftEnv): boolean {
  const e = env as { NATIVE_SOURCES_BETA?: string; ZEC_RAIL?: string }
  return (env.GIFT_ZEC_ENABLED === 'true' || env.GIFT_ZEC_ENABLED === 'beta') && parseBetaNativeSources(e.NATIVE_SOURCES_BETA).has(ZEC_KEY) && parseZecRail(e.ZEC_RAIL) === 'custody'
}
/** ... and this request is offered it. */
export function giftZecOffered(env: GiftEnv, marked: boolean): boolean {
  return giftZecOpen(env) && (env.GIFT_ZEC_ENABLED === 'true' || marked)
}
/** Accepted payin shortfall in basis points: 0 unless GIFT_SHORTFALL_BPS is a whole number from 1 to 200. */
export function giftShortfallBps(env: GiftEnv): bigint {
  const v = env.GIFT_SHORTFALL_BPS ?? ''
  return /^[1-9]\d{0,2}$/.test(v) && Number(v) <= 200 ? BigInt(v) : 0n
}

/** Bitcoin over Lightning is offered to this request (same levels and marker as ZEC). */
export const giftLightningOffered = (env: GiftEnv, marked: boolean): boolean => env.GIFT_LIGHTNING_ENABLED === 'true' || (env.GIFT_LIGHTNING_ENABLED === 'beta' && marked)
export const giftZecMarked = (url: URL): boolean => betaParamSymbols(url).has('zec')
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

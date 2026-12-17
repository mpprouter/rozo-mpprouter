/**
 * Which Bitrefill account serves a product.
 *
 * Bitrefill refuses some products by the country of the ACCOUNT, not by IP:
 * our first account gets 403 country_restricted (CN) for openai-usa, the second
 * one (registered in the US) sells it. Products named in GIFT_SUPPLIER_US_PRODUCTS
 * use the second account; everything else is unchanged.
 *
 * The account is frozen in the selection of each supplier invoice, because only
 * the account that created an invoice can read its delivery. So changing the
 * list never affects an existing order, and BITREFILL_US_API_KEY must stay
 * bound while any order of that account is open. A missing key is refused,
 * never replaced by the other account.
 *
 * Fallback (founder 2026-12-17, GIFT_SUPPLIER_FALLBACK_ENABLED exactly "true"):
 * every other product still uses the first account, and the second one only when
 * the first is refused or down. Products listed for the US account never go back
 * to the first one: it cannot sell them.
 */
export type SupplierAccount = 'us'
type AccountEnv = { BITREFILL_API_KEY?: string; BITREFILL_US_API_KEY?: string; GIFT_SUPPLIER_US_PRODUCTS?: string; GIFT_SUPPLIER_FALLBACK_ENABLED?: string }

/** undefined = the first account, as on every record before 2026-12-17. */
export function supplierAccountFor(env: AccountEnv, productId: string): SupplierAccount | undefined {
  return (env.GIFT_SUPPLIER_US_PRODUCTS ?? '').split(',').some(x => x.trim() === productId && productId !== '') ? 'us' : undefined
}
export function supplierKey(env: AccountEnv, account: SupplierAccount | undefined): string {
  if (account === undefined) return env.BITREFILL_API_KEY ?? ''
  return account === 'us' ? env.BITREFILL_US_API_KEY ?? '' : ''
}
/** Accounts to try for a product, in order. */
export function supplierAccounts(env: AccountEnv, productId: string): (SupplierAccount | undefined)[] {
  const account = supplierAccountFor(env, productId)
  return account ? [account] : env.GIFT_SUPPLIER_FALLBACK_ENABLED === 'true' && env.BITREFILL_US_API_KEY ? [undefined, 'us'] : [undefined]
}
/** A read refused for the account or failed in transit. "Not found", sold out or an odd body is about the card, not the account. */
export const accountRefusal = (reason: string | undefined) => /^(?:http_(?:401|403|429|5\d\d)\b|transport$|no_key$)/.test(reason ?? '')

/**
 * Memo-free Stellar USDC deposits on create-invoice (default off).
 *
 * A caller may ask for an order-specific Stellar deposit address (no memo)
 * with the top-level body field `stellarPayinMode: "dedicated_address"`. The
 * router forwards it to rozo-intents-api as `source.stellarPayinMode` only
 * when STELLAR_DEDICATED_CREATE_INVOICE is exactly "on" and the source is
 * Stellar USDC without the contract pay-in intent. Otherwise the field is
 * ignored and the request is exactly what it was before.
 *
 * rozo-intents-api never falls back to the shared address by itself. When it
 * cannot allocate a dedicated address (switch, network, app policy, capacity,
 * a transient error) or the order id already exists in the other mode, the
 * router sends the same create once more without the field: the order is then
 * the classic shared address plus memo. One order is never both: rozo-intents
 * keys the mode on (appId, orderId) and refuses a second mode with 409.
 */

export const STELLAR_PAYIN_MODE_DEDICATED = 'dedicated_address' as const

export function stellarDedicatedCreateOn(env: { STELLAR_DEDICATED_CREATE_INVOICE?: string }): boolean {
  return (env.STELLAR_DEDICATED_CREATE_INVOICE ?? '').trim() === 'on'
}

/** Whether this create forwards stellarPayinMode to rozo-intents-api. */
export function wantsStellarDedicated(
  env: { STELLAR_DEDICATED_CREATE_INVOICE?: string },
  requested: unknown,
  source: { chainId: string; tokenSymbol: string },
  payinIntent: string | null,
): boolean {
  return (
    stellarDedicatedCreateOn(env) &&
    requested === STELLAR_PAYIN_MODE_DEDICATED &&
    source.chainId === '1500' &&
    source.tokenSymbol.toUpperCase() === 'USDC' &&
    payinIntent === null
  )
}

/**
 * rozo-intents-api refusals after which the router retries without the
 * dedicated field (shared/stellar-dedicated-payin.ts DEDICATED_ERRORS, plus
 * payinModeConflict for an order id that already exists in classic mode).
 * Anything else (validation, rate limit, unknown) is returned as it is.
 */
const FALLBACK_CODES = new Set([
  'stellarDedicatedAddressDisabled',
  'stellarDedicatedAddressNetworkMismatch',
  'stellarDedicatedAddressNotAllowed',
  'stellarDedicatedAddressCapacity',
  'stellarDedicatedAddressUnavailable',
  'stellarPayinModeUnsupported',
  'payinModeConflict',
])

export function dedicatedFallbackReason(status: number, text: string): string | null {
  if (status !== 400 && status !== 403 && status !== 409 && status !== 503) return null
  let body: any
  try {
    body = JSON.parse(text)
  } catch {
    return null
  }
  const code = typeof body?.code === 'string' ? body.code : typeof body?.error === 'string' ? body.error : null
  return code && FALLBACK_CODES.has(code) ? code : null
}

/** The same intents create body without the dedicated request. */
export function withoutDedicated<T extends { source?: Record<string, unknown> }>(body: T): T {
  if (!body.source || !('stellarPayinMode' in body.source)) return body
  const { stellarPayinMode: _drop, ...source } = body.source
  return { ...body, source }
}

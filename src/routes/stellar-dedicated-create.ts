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
 * cannot allocate or route a dedicated address before any order row exists
 * (PRE_ROW_DEDICATED_REFUSALS), the router sends the same create once more
 * without the field: the order is then the classic shared address plus memo.
 * One order is never both: rozo-intents keys the mode on (appId, orderId) and
 * refuses a second mode with 409, which is never retried.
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
 * The rozo-intents-api refusals that happen BEFORE an order row exists and are
 * caused by the dedicated request: (status, code) pairs, nothing else. After
 * one of them nothing was written, so the router creates the same order once
 * more without the field (shared address plus memo). Every refusal that means
 * an order already exists (orderIdConflict, payinModeConflict) or that is not
 * about the pay-in mode (validation, rate limit, quota, 5xx without a code) is
 * returned as it is: one order, one pay-in method. The full upstream create
 * path, with the reason each pair is here or not, is tabled in
 * tests/create-invoice-stellar-dedicated.test.ts.
 */
export const PRE_ROW_DEDICATED_REFUSALS: ReadonlyArray<readonly [number, string]> = Object.freeze([
  [400, 'invalidStellarPayinMode'],
  [400, 'stellarPayinModeUnsupported'],
  [403, 'stellarDedicatedAddressNotAllowed'],
  [503, 'stellarDedicatedAddressDisabled'],
  [503, 'stellarDedicatedAddressNetworkMismatch'],
  [503, 'stellarDedicatedAddressCapacity'],
  [503, 'stellarDedicatedAddressUnavailable'],
  [409, 'stellarDedicatedAddressDestinationMismatch'],
  [503, 'stellarRouteUnavailable'],
] as const)

const PRE_ROW = new Set(PRE_ROW_DEDICATED_REFUSALS.map(([st, c]) => `${st}:${c}`))

/**
 * The upstream error code of a refusal. rozo-intents-api answers
 * `{ error: { code, message }, requestId }`; a flat `{ code }` is accepted too.
 */
export function upstreamErrorCode(text: string): string | null {
  let body: any
  try {
    body = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof body?.error?.code === 'string') return body.error.code
  return typeof body?.code === 'string' ? body.code : null
}

/** The fallback reason, or null when the refusal must be returned as it is. */
export function dedicatedFallbackReason(status: number, text: string): string | null {
  const code = upstreamErrorCode(text)
  return code && PRE_ROW.has(`${status}:${code}`) ? code : null
}

/** The same intents create body without the dedicated request. */
export function withoutDedicated<T extends { source?: Record<string, unknown> }>(body: T): T {
  if (!body.source || !('stellarPayinMode' in body.source)) return body
  const { stellarPayinMode: _drop, ...source } = body.source
  return { ...body, source }
}

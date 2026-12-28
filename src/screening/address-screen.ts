/**
 * Address screening. The router ships no list: the operator supplies one.
 *
 * Default source: the BLOCKED_ADDRESSES variable, addresses separated by
 * commas or whitespace. To use another source (KV, a screening provider),
 * implement AddressScreen and return it from addressScreen().
 */
export interface AddressScreen {
  isBlocked(address: string): boolean | Promise<boolean>
}

export interface ScreeningEnv {
  BLOCKED_ADDRESSES?: string
}

/** The configured list cannot be used. Callers must refuse, not continue. */
export class ScreeningUnavailableError extends Error {}

const ADDRESS = /^(0x[0-9a-fA-F]{40}|[GC][A-Z2-7]{55}|[1-9A-HJ-NP-Za-km-z]{32,44})$/

/** EVM addresses are case-insensitive; Stellar and Solana ones are not. */
export function normalizeAddress(address: string): string {
  const trimmed = address.trim()
  return /^0x/i.test(trimmed) ? trimmed.toLowerCase() : trimmed
}

/** Throws on an entry that is not an address: a typo must not unblock it. */
export function parseBlockedAddresses(raw: string): ReadonlySet<string> {
  const entries = raw.split(/[\s,]+/).filter(Boolean)
  const bad = entries.findIndex((entry) => !ADDRESS.test(entry))
  if (bad >= 0) throw new ScreeningUnavailableError(`BLOCKED_ADDRESSES entry ${bad + 1} is not an address`)
  return new Set(entries.map(normalizeAddress))
}

/** null when the operator configured no list. */
export function addressScreen(env: ScreeningEnv): AddressScreen | null {
  if (!env.BLOCKED_ADDRESSES?.trim()) return null
  const blocked = parseBlockedAddresses(env.BLOCKED_ADDRESSES)
  return { isBlocked: (address) => blocked.has(normalizeAddress(address)) }
}

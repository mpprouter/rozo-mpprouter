/**
 * The payer classification lists (LEDGER_INTERNAL_PAYERS,
 * LEDGER_UNRESOLVED_PAYERS) as sets of sha256 digests.
 *
 * An entry is either the sha256 hex digest of an address or the address
 * itself; an address is hashed on the way in, so both forms classify the same
 * payer. Prefer digests for your own wallets, so that the addresses are not
 * readable in the configuration. A clear address works too.
 *
 * The digest is the one `order_ledger_stats.payer_digest` stores (sha256 of
 * the address text as UTF-8, lowercase hex; see statRowOf in order-ledger.ts),
 * so /v1/stats binds a list entry straight into its query.
 *
 * No wallet address is 64 hex characters (Stellar is 56 base32, EVM is 0x plus
 * 40 hex), so an entry is never ambiguous.
 */

import { createHash } from 'node:crypto'

const DIGEST = /^[0-9a-f]{64}$/i

/** sha256 of the payer text, lowercase hex. */
export function payerDigest(payer: string): string {
  return createHash('sha256').update(payer, 'utf8').digest('hex')
}

/** A comma-separated list of addresses and / or digests, as a set of digests. */
export function payerDigestSet(raw: string | undefined): Set<string> {
  const out = new Set<string>()
  for (const part of (raw ?? '').split(',')) {
    const entry = part.trim()
    if (!entry) continue
    out.add(DIGEST.test(entry) ? entry.toLowerCase() : payerDigest(entry))
  }
  return out
}

import { moneroBase58Encode, moneroChecksum } from '../../src/routes/xmr-beta-pricing'

/**
 * A checksummed Monero address with the given network byte (mainnet: 18
 * standard, 42 subaddress, 19 integrated). Synthetic keys: never fund it.
 */
export function makeMoneroAddress(tag: number, seed = 1): string {
  const len = tag === 19 ? 1 + 64 + 8 : 1 + 64
  const body = new Uint8Array(len)
  body[0] = tag
  for (let i = 1; i < len; i++) body[i] = (i * 31 + seed * 17) & 0xff
  const full = new Uint8Array(len + 4)
  full.set(body)
  full.set(moneroChecksum(body), len)
  return moneroBase58Encode(full)
}

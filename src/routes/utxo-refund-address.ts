/**
 * Refund address validation for the NEAR 1Click pilot coins (LTC, DOGE, BCH).
 *
 * 1Click binds refundTo at quote time and refunds the payer there if the swap
 * cannot complete, so a wrong or mistyped address loses the payer's coins.
 * Every accepted address has its checksum verified, not just its prefix:
 *   - LTC: segwit `ltc1...` (bech32 / bech32m, BIP173 / BIP350) and legacy
 *     base58check L (P2PKH 0x30), M (P2SH 0x32), 3 (P2SH 0x05). MWEB
 *     (`ltcmweb1...`) is refused: 1Click cannot refund to it.
 *   - DOGE: legacy base58check D (P2PKH 0x1e), 9 / A (P2SH 0x16).
 *   - BCH: CashAddr P2PKH / P2SH (160-bit hash), with or without the
 *     `bitcoincash:` prefix, single case, polymod checksum; legacy
 *     base58check 1 (P2PKH 0x00) and 3 (P2SH 0x05).
 * Small, dependency-free and pure (WebCrypto SHA-256 only).
 */

import { decodeSegwitAddress } from './bech32'

export type NearPilotSymbol = 'LTC' | 'DOGE' | 'BCH'

const MAX_LEN = 128
const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

/** Decode base58 to bytes (leading '1' = 0x00 byte). Null on a character outside the alphabet. */
function base58Decode(s: string): Uint8Array | null {
  if (!s) return null
  let num = 0n
  for (const ch of s) {
    const v = B58_ALPHABET.indexOf(ch)
    if (v < 0) return null
    num = num * 58n + BigInt(v)
  }
  const body: number[] = []
  while (num > 0n) {
    body.unshift(Number(num & 0xffn))
    num >>= 8n
  }
  let zeros = 0
  while (zeros < s.length && s[zeros] === '1') zeros++
  return new Uint8Array([...new Array(zeros).fill(0), ...body])
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
}

/**
 * Base58check payload of a legacy address: 1 version byte + 20-byte hash,
 * with the 4-byte double-SHA-256 checksum verified. Null on any violation.
 */
export async function decodeBase58Check(addr: string): Promise<{ version: number; hash: Uint8Array } | null> {
  if (typeof addr !== 'string' || addr.length < 26 || addr.length > 35) return null
  const raw = base58Decode(addr)
  if (!raw || raw.length !== 25) return null
  const payload = raw.slice(0, 21)
  const check = (await sha256(await sha256(payload))).slice(0, 4)
  for (let i = 0; i < 4; i++) if (check[i] !== raw[21 + i]) return null
  return { version: payload[0], hash: payload.slice(1) }
}

// ── CashAddr (Bitcoin Cash) ─────────────────────────────────────────────────

const CASHADDR_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
const CASHADDR_PREFIX = 'bitcoincash'

function cashPolymod(values: number[]): bigint {
  const GEN = [0x98f2bc8e61n, 0x79b76d99e2n, 0xf33e5fb3c4n, 0xae2eabe2a8n, 0x1e4f43e470n]
  let c = 1n
  for (const d of values) {
    const c0 = c >> 35n
    c = ((c & 0x07ffffffffn) << 5n) ^ BigInt(d)
    for (let i = 0; i < 5; i++) if ((c0 >> BigInt(i)) & 1n) c ^= GEN[i]
  }
  return c ^ 1n
}

/**
 * Decode a mainnet CashAddr ("bitcoincash:q..." or bare "q..."). Single case
 * only; checksum verified over the `bitcoincash` prefix whether or not it was
 * written. Returns the address type (0 = P2PKH, 1 = P2SH) and the 20-byte
 * hash; any other size, type or a non-zero padding is refused.
 */
export function decodeCashAddr(addr: string): { type: 0 | 1; hash: Uint8Array } | null {
  if (typeof addr !== 'string' || addr.length > 112) return null
  const hasLower = addr !== addr.toUpperCase()
  const hasUpper = addr !== addr.toLowerCase()
  if (hasLower && hasUpper) return null
  const s = addr.toLowerCase()
  const colon = s.indexOf(':')
  let payload = s
  if (colon !== -1) {
    if (s.slice(0, colon) !== CASHADDR_PREFIX) return null
    payload = s.slice(colon + 1)
  }
  if (payload.length !== 42) return null // 160-bit hash: 34 data + 8 checksum chars
  const data: number[] = []
  for (const ch of payload) {
    const v = CASHADDR_CHARSET.indexOf(ch)
    if (v < 0) return null
    data.push(v)
  }
  const prefixData = [...CASHADDR_PREFIX].map((c) => c.charCodeAt(0) & 31)
  if (cashPolymod([...prefixData, 0, ...data]) !== 0n) return null
  // 5-bit words -> bytes (34 words = 170 bits = 21 bytes + 2 zero padding bits).
  let acc = 0
  let bits = 0
  const bytes: number[] = []
  for (const w of data.slice(0, -8)) {
    acc = (acc << 5) | w
    bits += 5
    while (bits >= 8) {
      bits -= 8
      bytes.push((acc >> bits) & 0xff)
    }
    acc &= (1 << bits) - 1
  }
  if (bits >= 5 || acc !== 0 || bytes.length !== 21) return null
  const version = bytes[0]
  if (version & 0x80) return null // reserved bit
  const type = (version >> 3) & 0x0f
  if ((version & 0x07) !== 0) return null // size code 0 = 160-bit hash
  if (type !== 0 && type !== 1) return null
  return { type: type as 0 | 1, hash: new Uint8Array(bytes.slice(1)) }
}

// ── Per-coin rules ──────────────────────────────────────────────────────────

const LEGACY_VERSIONS: Readonly<Record<NearPilotSymbol, ReadonlySet<number>>> = {
  LTC: new Set([0x30, 0x32, 0x05]), // L, M, 3
  DOGE: new Set([0x1e, 0x16]), // D, 9 / A
  BCH: new Set([0x00, 0x05]), // 1, 3
}

const FORMAT_HINT: Readonly<Record<NearPilotSymbol, string>> = {
  LTC: 'a Litecoin address (ltc1..., L..., M... or 3...)',
  DOGE: 'a Dogecoin address (D..., A... or 9...)',
  BCH: 'a Bitcoin Cash address (bitcoincash:q..., q..., p..., 1... or 3...)',
}

const COIN_NAME: Readonly<Record<NearPilotSymbol, string>> = {
  LTC: 'LTC',
  DOGE: 'DOGE',
  BCH: 'BCH',
}

/** True when the address is valid for the coin, checksum included. */
export async function isValidUtxoRefundAddress(symbol: NearPilotSymbol, address: string): Promise<boolean> {
  if (typeof address !== 'string' || !address || address.length > MAX_LEN) return false
  if (symbol === 'LTC') {
    if (/^ltcmweb1/i.test(address)) return false
    if (/^ltc1/i.test(address)) return decodeSegwitAddress('ltc', address) !== null
  }
  if (symbol === 'BCH' && (/^bitcoincash:/i.test(address) || /^[qp]/i.test(address))) {
    return decodeCashAddr(address) !== null
  }
  if (!/^[1-9A-HJ-NP-Za-km-z]+$/.test(address)) return false
  const dec = await decodeBase58Check(address)
  return dec !== null && LEGACY_VERSIONS[symbol].has(dec.version)
}

/**
 * The payer's refund address for a pilot coin (body `refund_address`):
 * required, and valid for that coin with a verified checksum. Returned
 * trimmed, otherwise exactly as given (forwarded to rozo-intents-api as
 * source.refundAddress, which re-validates it).
 */
export async function resolveUtxoRefundAddress(
  symbol: NearPilotSymbol,
  raw: unknown,
): Promise<
  | { ok: true; address: string }
  | { ok: false; code: 'REFUND_ADDRESS_REQUIRED'; message: string }
> {
  const coin = COIN_NAME[symbol]
  const address = typeof raw === 'string' ? raw.trim() : ''
  if (!address) {
    return {
      ok: false,
      code: 'REFUND_ADDRESS_REQUIRED',
      message: `refund_address is required for ${coin}: ${FORMAT_HINT[symbol]} that receives the ${coin} back if the swap cannot complete.`,
    }
  }
  if (symbol === 'LTC' && /^ltcmweb1/i.test(address)) {
    return {
      ok: false,
      code: 'REFUND_ADDRESS_REQUIRED',
      message: 'Litecoin MWEB addresses (ltcmweb1...) cannot receive refunds. Use ' + FORMAT_HINT.LTC + '.',
    }
  }
  if (!(await isValidUtxoRefundAddress(symbol, address))) {
    return {
      ok: false,
      code: 'REFUND_ADDRESS_REQUIRED',
      message: `refund_address is not a valid ${coin} address. It must be ${FORMAT_HINT[symbol]}; check it for typos.`,
    }
  }
  return { ok: true, address }
}

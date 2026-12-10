/**
 * Founder-only pilot: Passkey claim mode (default off).
 *
 * Two switch groups, both exactly "true" and both requiring the live pilot:
 *  - GIFT_PILOT_PASSKEY_NEW_ORDERS: in-chat confirmation and order creation
 *    (confirm-chat, createFromChat); new orders are claim_mode "passkey".
 *  - GIFT_PILOT_PASSKEY_CLAIM_ENABLED: challenge, reveal and ack for orders
 *    already in claim_mode "passkey", through the dedicated issuer
 *    rozo-claim-passkey (GIFT_PASSKEY_CLAIM_PUBLIC_KEY).
 *
 * The challenge is stateless: prefix | order digest (16) | expiry ms (8) |
 * nonce (16) | HMAC-SHA256 over the preceding bytes (GIFT_PASSKEY_CHALLENGE_KEY).
 * One-time use is enforced only when a reveal reserves the nonce.
 * Landing verifies the signer and maps the wallet to its hash over a signed
 * server-to-server request (GIFT_PILOT_CLAIM_VERIFY_KEY).
 */
import type { GiftEnv } from './auth'
import { exactHttpsOrigin } from './authority'
import { pilotConfig, purchaseIdentityConfig } from './pilot'

export const CLAIM_CHALLENGE_PREFIX = 'rozo-gift-claim-v1:'
export const CLAIM_CHALLENGE_TTL_MS = 120_000
export const CLAIM_KEY_ID_DOMAIN = 'rozo-gift-claim-cred-v1\0'
export const CLAIM_RP_ID = 'rozo.ai'
/** Per source pseudonym: unproven or locally failed reveals per window. */
export const PASSKEY_SOURCE_LIMIT = 10
export const PASSKEY_SOURCE_WINDOW_MS = 600_000
/** Unproven channel: per order and Landing-wide, per minute. */
export const PASSKEY_UNPROVEN_ORDER_LIMIT = 30
export const PASSKEY_UNPROVEN_GLOBAL_LIMIT = 60
/** Proven channel: per order per minute (fault cap only). */
export const PASSKEY_PROVEN_ORDER_LIMIT = 10
export const PASSKEY_CHANNEL_WINDOW_MS = 60_000

const enc = new TextEncoder()
const edKey = /^[A-Za-z0-9_-]{43}$/
const hex64 = /^[a-f0-9]{64}$/
const PREFIX_BYTES = enc.encode(CLAIM_CHALLENGE_PREFIX)
const CHALLENGE_BYTES = PREFIX_BYTES.length + 16 + 8 + 16 + 32
const VERIFY_DOMAIN = 'rozo-gift-claim-verify-v1'
const VERIFY_PATH = '/api/chat-gift/claim-verify'

export const toHex = (b: Uint8Array) => Array.from(b, n => n.toString(16).padStart(2, '0')).join('')
const fromHex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], x => parseInt(x, 16))
const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
function unb64u(s: unknown, min: number, max: number): Uint8Array | null {
  if (typeof s !== 'string' || !s || s.length > Math.ceil(max * 4 / 3) + 2 || !/^[A-Za-z0-9_-]+$/.test(s)) return null
  try {
    const bytes = Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4)), c => c.charCodeAt(0))
    return bytes.length >= min && bytes.length <= max && b64u(bytes) === s ? bytes : null
  } catch { return null }
}
const sha256 = async (b: Uint8Array) => new Uint8Array(await crypto.subtle.digest('SHA-256', b))
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let i = 0
  for (const p of parts) { out.set(p, i); i += p.length }
  return out
}
async function hmac(key: string, data: Uint8Array) {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data))
}
function sameBytes(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false
  let d = 0
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i]
  return d === 0
}

export type ClaimVerifyResult = { kind: 'ok', wallet_hash: string, credential_hash: string } | { kind: 'invalid' } | { kind: 'unavailable' }
export interface PasskeyClaimConfig {
  challengeKey: string
  claimOrigin: string
  verify(assertion: Record<string, string>): Promise<ClaimVerifyResult>
  probe(): Promise<boolean>
}

/** New-order switch: live pilot plus exactly "true". */
export function passkeyNewOrdersEnabled(env: GiftEnv): boolean {
  return env.GIFT_PILOT_PASSKEY_NEW_ORDERS === 'true' && !!pilotConfig(env)
}

/**
 * Claim switch: fail closed (null) unless the live pilot is configured, the
 * switch is exactly "true" and every claim name is present, well formed and
 * distinct from the existing authority key.
 */
export function passkeyClaimConfig(env: GiftEnv): PasskeyClaimConfig | null {
  try {
    if (env.GIFT_PILOT_PASSKEY_CLAIM_ENABLED !== 'true' || !(pilotConfig(env) || ((env.GIFT_CRYPTOR_CHANNEL === 'public' || env.GIFT_CRYPTOR_CHANNEL === 'partner') && purchaseIdentityConfig(env)))) return null
    if (!env.GIFT_PASSKEY_CLAIM_PUBLIC_KEY || !edKey.test(env.GIFT_PASSKEY_CLAIM_PUBLIC_KEY)) return null
    const challengeKey = env.GIFT_PASSKEY_CHALLENGE_KEY ?? '', verifyKey = env.GIFT_PILOT_CLAIM_VERIFY_KEY ?? ''
    if (challengeKey.length < 32 || verifyKey.length < 32 || new Set([challengeKey, verifyKey, env.GIFT_PILOT_AUTHORITY_KEY]).size !== 3) return null
    const claimOrigin = exactHttpsOrigin(env.GIFT_CLAIM_ORIGIN)
    const origin = exactHttpsOrigin(env.GIFT_PILOT_AUTHORITY_ORIGIN)
    if (!claimOrigin || !origin) return null
    const binding = env.GIFT_PILOT_SESSION_AUTHORITY
    const transport = binding ? (url: string, init: RequestInit) => binding.fetch(url, init) : (url: string, init: RequestInit) => fetch(url, init)
    const call = async (payload: Record<string, unknown>) => {
      const raw = JSON.stringify(payload), stamp = String(Math.floor(Date.now() / 1000))
      const sig = toHex(await hmac(verifyKey, enc.encode(VERIFY_DOMAIN + '\n' + stamp + '\n' + raw)))
      return transport(origin + VERIFY_PATH, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-rozo-gift-claim-verify': stamp + '.' + sig },
        body: raw, redirect: 'error', signal: AbortSignal.timeout(5000),
      })
    }
    return {
      challengeKey, claimOrigin,
      async verify(assertion) {
        try {
          const r = await call(assertion)
          if (!r.ok) return { kind: 'unavailable' }
          const v = await r.json() as { verified?: unknown, wallet_hash?: unknown, credential_hash?: unknown }
          if (v.verified === false) return { kind: 'invalid' }
          if (v.verified !== true || typeof v.wallet_hash !== 'string' || !hex64.test(v.wallet_hash) || typeof v.credential_hash !== 'string' || !hex64.test(v.credential_hash)) return { kind: 'unavailable' }
          return { kind: 'ok', wallet_hash: v.wallet_hash, credential_hash: v.credential_hash }
        } catch { return { kind: 'unavailable' } }
      },
      async probe() {
        try {
          const r = await call({ probe: 'passkey-v1' })
          if (!r.ok) return false
          const v = await r.json() as { claim_verify?: unknown }
          return v.claim_verify === true
        } catch { return false }
      },
    }
  } catch { return null }
}

async function orderDigest(orderId: string) { return (await sha256(enc.encode(orderId))).subarray(0, 16) }

/** Stateless challenge, base64url. Nothing is stored. */
export async function issueClaimChallenge(key: string, orderId: string, now: number) {
  const expires = now + CLAIM_CHALLENGE_TTL_MS
  const exp = new Uint8Array(8)
  new DataView(exp.buffer).setBigUint64(0, BigInt(expires))
  const body = concat(PREFIX_BYTES, await orderDigest(orderId), exp, crypto.getRandomValues(new Uint8Array(16)))
  return { challenge: b64u(concat(body, await hmac(key, body))), expires }
}

/** The nonce (hex) and expiry when MAC, expiry and order all match, else null. */
export async function openClaimChallenge(key: string, challenge: string, orderId: string, now: number) {
  const bytes = unb64u(challenge, CHALLENGE_BYTES, CHALLENGE_BYTES)
  if (!bytes || !sameBytes(bytes.subarray(0, PREFIX_BYTES.length), PREFIX_BYTES)) return null
  const body = bytes.subarray(0, CHALLENGE_BYTES - 32), mac = bytes.subarray(CHALLENGE_BYTES - 32)
  if (!sameBytes(await hmac(key, body), mac)) return null
  let i = PREFIX_BYTES.length
  const digest = body.subarray(i, i + 16); i += 16
  const expires = Number(new DataView(body.buffer, body.byteOffset + i, 8).getBigUint64(0)); i += 8
  const nonce = body.subarray(i, i + 16)
  if (!sameBytes(digest, await orderDigest(orderId)) || !(expires > now) || expires > now + CLAIM_CHALLENGE_TTL_MS) return null
  return { nonce: toHex(nonce), expires }
}

/** Credential digest any party can compute from the raw credential id. */
export async function claimKeyId(rawCredentialId: Uint8Array) {
  return toHex(await sha256(concat(enc.encode(CLAIM_KEY_ID_DOMAIN), rawCredentialId)))
}
/** Digest sent with the session commit: SHA-256 over key_id hex + public key hex. */
export async function claimKeyDigest(k: { key_id: string, public_key: string }) {
  return toHex(await sha256(enc.encode(k.key_id + k.public_key)))
}
export type ClaimKey = { key_id: string, public_key: string }
export const validClaimKey = (v: unknown): v is ClaimKey => !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 2 &&
  typeof (v as ClaimKey).key_id === 'string' && hex64.test((v as ClaimKey).key_id) && typeof (v as ClaimKey).public_key === 'string' && /^04[a-f0-9]{128}$/.test((v as ClaimKey).public_key)

export interface ClaimAssertion { raw: Record<string, string>, credentialId: Uint8Array, clientData: Uint8Array, authData: Uint8Array, signature: Uint8Array, challenge: string }
/**
 * Exactly the four assertion fields; clientData type webauthn.get from the
 * exact claim origin, not cross-origin; authData rpIdHash = sha256(rozo.ai),
 * user present and verified, no attested data, backup flags consistent.
 */
export async function parseClaimAssertion(b: unknown, claimOrigin: string): Promise<ClaimAssertion | null> {
  try {
    if (!b || typeof b !== 'object' || Array.isArray(b)) return null
    const d = b as Record<string, unknown>
    const keys = ['credential_id', 'client_data', 'auth_data', 'signature']
    if (Object.keys(d).length !== 4 || !keys.every(k => typeof d[k] === 'string')) return null
    const credentialId = unb64u(d.credential_id, 12, 1024), clientData = unb64u(d.client_data, 64, 4096)
    const authData = unb64u(d.auth_data, 37, 1024), signature = unb64u(d.signature, 8, 80)
    if (!credentialId || !clientData || !authData || !signature) return null
    const client = JSON.parse(new TextDecoder().decode(clientData)) as Record<string, unknown>
    if (client.type !== 'webauthn.get' || client.origin !== claimOrigin || (client.crossOrigin !== undefined && client.crossOrigin !== false) || client.topOrigin !== undefined) return null
    if (typeof client.challenge !== 'string') return null
    if (!sameBytes(authData.subarray(0, 32), await sha256(enc.encode(CLAIM_RP_ID)))) return null
    const flags = authData[32]
    if ((flags & 0x05) !== 0x05 || (flags & 0x40) !== 0 || ((flags & 0x10) && !(flags & 0x08))) return null
    return { raw: Object.fromEntries(keys.map(k => [k, d[k] as string])), credentialId, clientData, authData, signature, challenge: client.challenge }
  } catch { return null }
}

/** ASN.1 DER ECDSA signature to the 64-byte r||s form WebCrypto expects. */
export function derToP1363(der: Uint8Array): Uint8Array | null {
  if (der.length < 8 || der[0] !== 0x30 || der[1] !== der.length - 2) return null
  let i = 2
  const out = new Uint8Array(64)
  for (let part = 0; part < 2; part++) {
    if (der[i] !== 0x02) return null
    const len = der[i + 1]
    let v = der.subarray(i + 2, i + 2 + len)
    if (v.length !== len || len === 0) return null
    while (v.length > 1 && v[0] === 0) v = v.subarray(1)
    if (v.length > 32) return null
    out.set(v, part * 32 + 32 - v.length)
    i += 2 + len
  }
  return i === der.length ? out : null
}

/** Local P-256 check over authData || sha256(clientData). */
export async function verifyClaimSignature(publicKeyHex: string, a: ClaimAssertion): Promise<boolean> {
  try {
    const sig = derToP1363(a.signature)
    if (!sig || !/^04[a-f0-9]{128}$/.test(publicKeyHex)) return false
    const key = await crypto.subtle.importKey('raw', fromHex(publicKeyHex), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sig, concat(a.authData, await sha256(a.clientData)))
  } catch { return false }
}

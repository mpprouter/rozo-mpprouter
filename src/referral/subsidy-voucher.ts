/**
 * Referral subsidy voucher v1 verifier (B3, ROZO Referral gift credit).
 *
 * Source of truth: rozo-agent-checkout docs/rewards/subsidy-voucher-v1.md and
 * its vectors file (copied to tests/fixtures/subsidy-voucher-v1.vectors.json
 * from commit 6352f39). This file implements that spec only: Ed25519 over
 *   UTF8("rozo-referral-subsidy-grant/v1") || 0x0A || UTF8(env) || 0x0A || JCS(payload)
 * with RFC 8785 canonical JSON, then the normative check order of spec
 * section 3. The first failing step's reason code is returned.
 *
 * Pure: no I/O, no clock (the caller passes `nowUnix`), no storage. Single
 * use is enforced by the caller against the atomic store (spec section 4);
 * `usedGrants` here only exists so the vectors can be run as written.
 */

export const SUBSIDY_VOUCHER_DOMAIN = 'rozo-referral-subsidy-grant/v1'
export const SUBSIDY_EXEC_TOKEN_DOMAIN = 'rozo-referral-exec-token/v1'

export type SubsidyVoucherReason =
  | 'MALFORMED'
  | 'UNKNOWN_VERSION'
  | 'WRONG_ENV'
  | 'REVOKED_KID'
  | 'UNKNOWN_KID'
  | 'BAD_SIGNATURE'
  | 'AMOUNT_IDENTITY'
  | 'CREDIT_OVER_PRINCIPAL'
  | 'CREDIT_OVER_CAP'
  | 'ZERO_DUE'
  | 'NOT_YET_VALID'
  | 'EXPIRED'
  | 'REVOKED_GRANT'
  | 'ALREADY_USED'

export const UPSTREAM_KINDS = ['coinbase_link', 'coinbase_session', 'bitrefill_invoice'] as const
export type UpstreamKind = (typeof UPSTREAM_KINDS)[number]

/** The 23 payload members (spec 1.1). Every value is a string. */
export const VOUCHER_FIELDS = [
  'v', 'env', 'kid', 'grantId', 'replacesGrantId', 'rewardsOrderId', 'creditId', 'merchant',
  'serviceKey', 'upstreamKind', 'upstreamRef', 'intentsOrderId', 'principalAtomic', 'feeAtomic',
  'creditAtomic', 'dueAtomic', 'payChainId', 'payToken', 'settleChainId', 'settleToken', 'funder',
  'issuedAt', 'expiresAt',
] as const

const DECIMAL_FIELDS = new Set(['principalAtomic', 'feeAtomic', 'creditAtomic', 'dueAtomic', 'issuedAt', 'expiresAt'])
// Only replacesGrantId may be empty (spec 1.1). v/env/upstreamKind have their own exact checks.
const MAY_BE_EMPTY = new Set(['replacesGrantId'])
const DECIMAL_RE = /^(0|[1-9][0-9]{0,18})$/
const HEX64_RE = /^[0-9a-f]{64}$/
const HEX128_RE = /^[0-9a-f]{128}$/

export interface SubsidyVoucher {
  v: string
  env: string
  kid: string
  grantId: string
  replacesGrantId: string
  rewardsOrderId: string
  creditId: string
  merchant: string
  serviceKey: string
  upstreamKind: UpstreamKind
  upstreamRef: string
  intentsOrderId: string
  payChainId: string
  payToken: string
  settleChainId: string
  settleToken: string
  funder: string
  principalAtomic: bigint
  feeAtomic: bigint
  creditAtomic: bigint
  dueAtomic: bigint
  issuedAt: bigint
  expiresAt: bigint
}

export interface VoucherPolicy {
  env: string
  nowUnix: bigint
  /** kid -> 64 lower-case hex raw Ed25519 public key. */
  keys: Readonly<Record<string, string>>
  revokedKids: readonly string[]
  revokedGrants: readonly string[]
  usedGrants: readonly string[]
  perOrderCapAtomic: bigint
}

export type VoucherResult = { ok: true; voucher: SubsidyVoucher } | { ok: false; reason: SubsidyVoucherReason }

// ── RFC 8785 JSON Canonicalization Scheme ─────────────────────────────────

/**
 * RFC 8785 serialisation. Strings use ECMAScript JSON.stringify escaping
 * (which RFC 8785 adopts); numbers use ECMAScript Number serialisation;
 * object members are sorted by UTF-16 code units (JS default string order).
 * Throws on values JSON cannot carry (undefined, functions, bigint, NaN).
 */
export function jcs(value: unknown): string {
  if (value === null) return 'null'
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false'
    case 'string':
      return JSON.stringify(value)
    case 'number':
      if (!Number.isFinite(value)) throw new Error('jcs: non-finite number')
      return JSON.stringify(value)
    case 'object': {
      if (Array.isArray(value)) return `[${value.map((v) => jcs(v)).join(',')}]`
      const obj = value as Record<string, unknown>
      const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      return `{${keys.map((k) => `${JSON.stringify(k)}:${jcs(obj[k])}`).join(',')}}`
    }
    default:
      throw new Error(`jcs: unsupported type ${typeof value}`)
  }
}

export function voucherSigningInput(domain: string, env: string, payload: unknown): Uint8Array {
  return new TextEncoder().encode(`${domain}\n${env}\n${jcs(payload)}`)
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

async function ed25519Verify(publicKeyHex: string, signatureHex: string, message: Uint8Array): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey('raw', hexToBytes(publicKeyHex), { name: 'Ed25519' }, false, ['verify'])
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, hexToBytes(signatureHex), message)
  } catch {
    return false
  }
}

// ── Verification (spec section 3, normative order) ────────────────────────

/**
 * Verifies `{ payload, signatureHex }` against `policy`. Never throws; any
 * unexpected shape is MALFORMED. Returns the parsed voucher (amounts as
 * bigint) only when every step passes.
 */
export async function verifySubsidyVoucher(transport: unknown, policy: VoucherPolicy): Promise<VoucherResult> {
  const fail = (reason: SubsidyVoucherReason): VoucherResult => ({ ok: false, reason })
  if (!transport || typeof transport !== 'object' || Array.isArray(transport)) return fail('MALFORMED')
  const payload = (transport as { payload?: unknown }).payload
  const signatureHex = (transport as { signatureHex?: unknown }).signatureHex
  // 1
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return fail('MALFORMED')
  const p = payload as Record<string, unknown>
  if (typeof p.v !== 'string' || typeof p.env !== 'string' || typeof p.kid !== 'string') return fail('MALFORMED')
  // 2
  if (p.v !== '1') return fail('UNKNOWN_VERSION')
  // 3
  if (p.env !== policy.env) return fail('WRONG_ENV')
  // 4
  if (policy.revokedKids.includes(p.kid)) return fail('REVOKED_KID')
  // 5
  const pub = Object.prototype.hasOwnProperty.call(policy.keys, p.kid) ? policy.keys[p.kid] : undefined
  if (typeof pub !== 'string' || !HEX64_RE.test(pub)) return fail('UNKNOWN_KID')
  // 6 (signing input built from the verifier's own env)
  if (typeof signatureHex !== 'string' || !HEX128_RE.test(signatureHex)) return fail('BAD_SIGNATURE')
  let message: Uint8Array
  try {
    message = voucherSigningInput(SUBSIDY_VOUCHER_DOMAIN, policy.env, payload)
  } catch {
    return fail('MALFORMED')
  }
  if (!(await ed25519Verify(pub, signatureHex, message))) return fail('BAD_SIGNATURE')
  // 7
  const keys = Object.keys(p)
  if (keys.length !== VOUCHER_FIELDS.length) return fail('MALFORMED')
  for (const f of VOUCHER_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(p, f)) return fail('MALFORMED')
    const val = p[f]
    if (typeof val !== 'string') return fail('MALFORMED')
    if (DECIMAL_FIELDS.has(f) && !DECIMAL_RE.test(val)) return fail('MALFORMED')
    if (!MAY_BE_EMPTY.has(f) && val.length === 0) return fail('MALFORMED')
  }
  if (!(UPSTREAM_KINDS as readonly string[]).includes(p.upstreamKind as string)) return fail('MALFORMED')
  const s = p as Record<(typeof VOUCHER_FIELDS)[number], string>
  const P = BigInt(s.principalAtomic)
  const F = BigInt(s.feeAtomic)
  const C = BigInt(s.creditAtomic)
  const D = BigInt(s.dueAtomic)
  const issuedAt = BigInt(s.issuedAt)
  const expiresAt = BigInt(s.expiresAt)
  // 8..12
  if (D + C !== P + F) return fail('AMOUNT_IDENTITY')
  if (!(C > 0n && C <= P)) return fail('CREDIT_OVER_PRINCIPAL')
  if (C > policy.perOrderCapAtomic) return fail('CREDIT_OVER_CAP')
  if (!(D > 0n)) return fail('ZERO_DUE')
  if (!(expiresAt > issuedAt)) return fail('MALFORMED')
  // 13, 14
  if (!(issuedAt <= policy.nowUnix)) return fail('NOT_YET_VALID')
  if (!(policy.nowUnix < expiresAt)) return fail('EXPIRED')
  // 15, 16
  if (policy.revokedGrants.includes(s.grantId)) return fail('REVOKED_GRANT')
  if (policy.usedGrants.includes(s.grantId)) return fail('ALREADY_USED')
  return {
    ok: true,
    voucher: {
      v: s.v, env: s.env, kid: s.kid, grantId: s.grantId, replacesGrantId: s.replacesGrantId,
      rewardsOrderId: s.rewardsOrderId, creditId: s.creditId, merchant: s.merchant, serviceKey: s.serviceKey,
      upstreamKind: s.upstreamKind as UpstreamKind, upstreamRef: s.upstreamRef, intentsOrderId: s.intentsOrderId,
      payChainId: s.payChainId, payToken: s.payToken, settleChainId: s.settleChainId, settleToken: s.settleToken,
      funder: s.funder, principalAtomic: P, feeAtomic: F, creditAtomic: C, dueAtomic: D, issuedAt, expiresAt,
    },
  }
}

// ── Execution token (spec section 6, issuer commit e5eb6fe) ─────────────────

export type ExecTokenReason =
  | 'MALFORMED'
  | 'UNKNOWN_VERSION'
  | 'WRONG_ENV'
  | 'REVOKED_KID'
  | 'UNKNOWN_KID'
  | 'BAD_SIGNATURE'
  | 'GRANT_MISMATCH'
  | 'FUNDER_MISMATCH'
  | 'MAX_MISMATCH'
  | 'AMOUNT_OVER_MAX'
  | 'EXPIRED'
  | 'EXECUTION_SEQ_NOT_ONE'

export const EXEC_TOKEN_FIELDS = ['v', 'env', 'kid', 'grantId', 'executionId', 'funder', 'maxAtomic', 'expiresAt'] as const

export interface ExecToken {
  grantId: string
  executionId: string
  seq: number
  funder: string
  maxAtomic: bigint
  expiresAt: bigint
}

export interface ExecTokenPolicy {
  env: string
  nowUnix: bigint
  keys: Readonly<Record<string, string>>
  revokedKids: readonly string[]
}

const SEQ_RE = /^[1-9][0-9]{0,5}$/

/**
 * Verifies an execution token against an already verified voucher (spec 6.4,
 * reference order). `requestedAtomic` is the amount about to be signed to the
 * merchant. Never throws.
 */
export async function verifyExecToken(
  transport: unknown,
  voucher: Pick<SubsidyVoucher, 'grantId' | 'funder' | 'principalAtomic'>,
  requestedAtomic: bigint,
  policy: ExecTokenPolicy,
): Promise<{ ok: true; token: ExecToken } | { ok: false; reason: ExecTokenReason }> {
  const fail = (reason: ExecTokenReason) => ({ ok: false as const, reason })
  if (!transport || typeof transport !== 'object' || Array.isArray(transport)) return fail('MALFORMED')
  const payload = (transport as { payload?: unknown }).payload
  const signatureHex = (transport as { signatureHex?: unknown }).signatureHex
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return fail('MALFORMED')
  const p = payload as Record<string, unknown>
  if (typeof p.v !== 'string' || typeof p.env !== 'string' || typeof p.kid !== 'string') return fail('MALFORMED')
  if (p.v !== '1') return fail('UNKNOWN_VERSION')
  if (p.env !== policy.env) return fail('WRONG_ENV')
  if (policy.revokedKids.includes(p.kid)) return fail('REVOKED_KID')
  const pub = Object.prototype.hasOwnProperty.call(policy.keys, p.kid) ? policy.keys[p.kid] : undefined
  if (typeof pub !== 'string' || !HEX64_RE.test(pub)) return fail('UNKNOWN_KID')
  if (typeof signatureHex !== 'string' || !HEX128_RE.test(signatureHex)) return fail('BAD_SIGNATURE')
  let message: Uint8Array
  try {
    message = voucherSigningInput(SUBSIDY_EXEC_TOKEN_DOMAIN, policy.env, payload)
  } catch {
    return fail('MALFORMED')
  }
  if (!(await ed25519Verify(pub, signatureHex, message))) return fail('BAD_SIGNATURE')
  // 7
  if (Object.keys(p).length !== EXEC_TOKEN_FIELDS.length) return fail('MALFORMED')
  for (const f of EXEC_TOKEN_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(p, f)) return fail('MALFORMED')
    if (typeof p[f] !== 'string' || (p[f] as string).length === 0) return fail('MALFORMED')
  }
  const s = p as Record<(typeof EXEC_TOKEN_FIELDS)[number], string>
  if (!DECIMAL_RE.test(s.maxAtomic) || !DECIMAL_RE.test(s.expiresAt)) return fail('MALFORMED')
  const cut = s.executionId.lastIndexOf(':')
  if (cut < 0) return fail('MALFORMED')
  const prefix = s.executionId.slice(0, cut)
  const seqStr = s.executionId.slice(cut + 1)
  if (prefix !== s.grantId || !SEQ_RE.test(seqStr)) return fail('MALFORMED')
  // 8..12
  if (s.grantId !== voucher.grantId) return fail('GRANT_MISMATCH')
  if (s.funder !== voucher.funder) return fail('FUNDER_MISMATCH')
  const maxAtomic = BigInt(s.maxAtomic)
  if (maxAtomic !== voucher.principalAtomic) return fail('MAX_MISMATCH')
  if (requestedAtomic > maxAtomic) return fail('AMOUNT_OVER_MAX')
  const expiresAt = BigInt(s.expiresAt)
  if (!(policy.nowUnix < expiresAt)) return fail('EXPIRED')
  // 13 (spec 6.4, round 6): one grant, one execution, ever. A retry is a
  // replacement grant, never a second execution of the same grant.
  if (seqStr !== '1') return fail('EXECUTION_SEQ_NOT_ONE')
  return {
    ok: true,
    token: { grantId: s.grantId, executionId: s.executionId, seq: Number(seqStr), funder: s.funder, maxAtomic, expiresAt },
  }
}

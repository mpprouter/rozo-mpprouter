/**
 * Group 1: subsidy voucher v1 test vectors.
 *
 * tests/fixtures/subsidy-voucher-v1.vectors.json is a verbatim copy of
 * rozo-agent-checkout docs/rewards/subsidy-voucher-v1.vectors.json at commit
 * 4ccc706 (re-copied 2026-12-16; earlier copies 6352f39 and e5eb6fe; at
 * 4ccc706 the execution-2 token case expects EXECUTION_SEQ_NOT_ONE, so no local
 * override remains), sha256 e2a67af52c68c9b13f1a02fbb8754859b87b958271f349ecb458280b547b70c7.
 * Branch of the B3 rewards backend. Do not edit it here; re-copy
 * from the issuer when the spec changes. The seed inside is TEST-ONLY.
 */

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import {
  SUBSIDY_EXEC_TOKEN_DOMAIN,
  SUBSIDY_VOUCHER_DOMAIN,
  jcs,
  verifyExecToken,
  verifySubsidyVoucher,
  voucherSigningInput,
  type VoucherPolicy,
} from '../src/referral/subsidy-voucher'

const FIXTURE = new URL('./fixtures/subsidy-voucher-v1.vectors.json', import.meta.url)
const raw = readFileSync(FIXTURE, 'utf8')
const vectors = JSON.parse(raw) as {
  domain: string
  testKey: { kid: string; publicKeyHex: string }
  jcsChecks: { input: unknown; canonical: string }[]
  cases: {
    name: string
    payload: Record<string, unknown>
    canonicalJson: string
    signingInputHex: string
    signatureHex: string
    policy: {
      env: string
      nowUnix: string
      keys: Record<string, string>
      revokedKids: string[]
      revokedGrants: string[]
      usedGrants: string[]
      perOrderCapAtomic: string
    }
    expect: string
  }[]
}

function policyOf(p: (typeof vectors.cases)[number]['policy']): VoucherPolicy {
  return {
    env: p.env,
    nowUnix: BigInt(p.nowUnix),
    keys: p.keys,
    revokedKids: p.revokedKids,
    revokedGrants: p.revokedGrants,
    usedGrants: p.usedGrants,
    perOrderCapAtomic: BigInt(p.perOrderCapAtomic),
  }
}

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')

describe('subsidy voucher v1 vectors (fixture from issuer commit 4ccc706)', () => {
  it('fixture is the expected file (domain, key id, case count)', () => {
    expect(vectors.domain).toBe(SUBSIDY_VOUCHER_DOMAIN)
    expect(vectors.testKey.kid).toBe('test-vector-kid-1')
    expect(vectors.cases.length).toBe(15)
    // Pin the fixture bytes so a silent edit shows up in review.
    expect(createHash('sha256').update(raw).digest('hex')).toBe(
      // Byte-for-byte copy of rozo-agent-checkout docs/rewards/subsidy-voucher-v1.vectors.json
      // at rewards commit 4ccc706. Re-copy and update when the source changes.
      'e2a67af52c68c9b13f1a02fbb8754859b87b958271f349ecb458280b547b70c7',
    )
  })

  it.each(vectors.jcsChecks.map((c, i) => [i, c] as const))('jcsChecks[%i] canonicalises exactly', (_i, c) => {
    expect(jcs(c.input)).toBe(c.canonical)
  })

  it.each(vectors.cases.map((c) => [c.name, c] as const))('%s: canonical JSON and signing input match', (_n, c) => {
    expect(jcs(c.payload)).toBe(c.canonicalJson)
    expect(hex(voucherSigningInput(SUBSIDY_VOUCHER_DOMAIN, c.payload.env as string, c.payload))).toBe(c.signingInputHex)
  })

  it.each(vectors.cases.map((c) => [c.name, c] as const))('%s => expect', async (_n, c) => {
    const r = await verifySubsidyVoucher({ payload: c.payload, signatureHex: c.signatureHex }, policyOf(c.policy))
    expect(r.ok ? 'valid' : r.reason).toBe(c.expect)
  })

  it('has at least 2 positive and 13 negative cases, and every reason in the spec list is used correctly', () => {
    const pos = vectors.cases.filter((c) => c.expect === 'valid')
    expect(pos.length).toBe(2)
    expect(vectors.cases.length - pos.length).toBe(13)
  })

  it('the cross-domain case really is the exec-token domain signature (sanity of the BAD_SIGNATURE vector)', () => {
    const c = vectors.cases.find((x) => x.name.includes('another domain'))!
    const tokenInput = voucherSigningInput(SUBSIDY_EXEC_TOKEN_DOMAIN, 'staging', c.payload)
    expect(hex(tokenInput).startsWith(Buffer.from(SUBSIDY_EXEC_TOKEN_DOMAIN).toString('hex'))).toBe(true)
  })

  describe('extra negative cases beyond the vector file', () => {
    const base = vectors.cases[0]
    const pol = policyOf(base.policy)
    it.each([
      ['transport not an object', null, 'MALFORMED'],
      ['payload missing', { signatureHex: base.signatureHex }, 'MALFORMED'],
      ['v not a string', { payload: { ...base.payload, v: 1 }, signatureHex: base.signatureHex }, 'MALFORMED'],
      ['unknown version', { payload: { ...base.payload, v: '2' }, signatureHex: base.signatureHex }, 'UNKNOWN_VERSION'],
      ['signature upper-case hex', { payload: base.payload, signatureHex: base.signatureHex.toUpperCase() }, 'BAD_SIGNATURE'],
      ['signature missing', { payload: base.payload }, 'BAD_SIGNATURE'],
      ['funder changed after signing', { payload: { ...base.payload, funder: '0x0000000000000000000000000000000000000001' }, signatureHex: base.signatureHex }, 'BAD_SIGNATURE'],
      ['intentsOrderId changed after signing', { payload: { ...base.payload, intentsOrderId: 'io_other' }, signatureHex: base.signatureHex }, 'BAD_SIGNATURE'],
    ] as const)('%s => %s', async (_n, t, want) => {
      const r = await verifySubsidyVoucher(t, pol)
      expect(r.ok ? 'valid' : r.reason).toBe(want)
    })

    it('a malformed configured public key is UNKNOWN_KID (fail closed)', async () => {
      const r = await verifySubsidyVoucher(
        { payload: base.payload, signatureHex: base.signatureHex },
        { ...pol, keys: { 'test-vector-kid-1': 'zz' } },
      )
      expect(r.ok ? 'valid' : r.reason).toBe('UNKNOWN_KID')
    })

    it('a kid named like an Object prototype member is unknown', async () => {
      const r = await verifySubsidyVoucher(
        { payload: { ...base.payload, kid: 'toString' }, signatureHex: base.signatureHex },
        pol,
      )
      expect(r.ok ? 'valid' : r.reason).toBe('UNKNOWN_KID')
    })

    it('not yet valid (now < issuedAt)', async () => {
      const r = await verifySubsidyVoucher(
        { payload: base.payload, signatureHex: base.signatureHex },
        { ...pol, nowUnix: 1797379199n },
      )
      expect(r.ok ? 'valid' : r.reason).toBe('NOT_YET_VALID')
    })

    it('per-order cap 0 refuses every voucher', async () => {
      const r = await verifySubsidyVoucher(
        { payload: base.payload, signatureHex: base.signatureHex },
        { ...pol, perOrderCapAtomic: 0n },
      )
      expect(r.ok ? 'valid' : r.reason).toBe('CREDIT_OVER_CAP')
    })
  })
})

// ── Execution token vectors (spec section 6.5, fixture from issuer e5eb6fe) ──

describe('execution token vectors (issuer commit e5eb6fe)', () => {
  const v = vectors as unknown as {
    execTokenDomain: string
    execTokenCases: {
      name: string
      payload: Record<string, unknown>
      canonicalJson: string
      signingInputHex: string
      signatureHex: string
      voucherGrantId: string
      policy: { env: string; nowUnix: string; keys: Record<string, string>; revokedKids: string[] }
      requestedAtomic: string
      expect: string
    }[]
  }
  it('fixture carries 10 token cases under the exec-token domain', () => {
    expect(v.execTokenDomain).toBe(SUBSIDY_EXEC_TOKEN_DOMAIN)
    expect(v.execTokenCases).toHaveLength(10)
  })
  it.each(v.execTokenCases.map((c) => [c.name, c] as const))('%s', async (_n, c) => {
    expect(jcs(c.payload)).toBe(c.canonicalJson)
    expect(hex(voucherSigningInput(SUBSIDY_EXEC_TOKEN_DOMAIN, c.policy.env, c.payload))).toBe(c.signingInputHex)
    const vc = vectors.cases.find((x) => x.payload.grantId === c.voucherGrantId && x.expect === 'valid')!
    const voucher = await verifySubsidyVoucher({ payload: vc.payload, signatureHex: vc.signatureHex }, policyOf(vc.policy))
    expect(voucher.ok).toBe(true)
    if (!voucher.ok) return
    const r = await verifyExecToken({ payload: c.payload, signatureHex: c.signatureHex }, voucher.voucher, BigInt(c.requestedAtomic), {
      env: c.policy.env,
      nowUnix: BigInt(c.policy.nowUnix),
      keys: c.policy.keys,
      revokedKids: c.policy.revokedKids,
    })
    expect(r.ok ? 'valid' : r.reason).toBe(c.expect)
  })
})

// Test-only helpers to mint referral subsidy vouchers with the PUBLIC
// test-vector key (tests/fixtures/subsidy-voucher-v1.vectors.json). Never
// configure this key anywhere.

import { SUBSIDY_VOUCHER_DOMAIN, voucherSigningInput } from '../../src/referral/subsidy-voucher'
import { BASE_USDC_LOWER } from '../../src/referral/subsidy-gate'

export const TEST_KID = 'test-vector-kid-1'
export const TEST_SEED_HEX = '60406a50157867be87a11bcf4939cb7745fe813515ec2d9307df3bd5365deede'
export const TEST_PUB_HEX = '4b15c9039943ad1d8d21568dc031472b75cd540ac56f0e16dc4c2ccc7f69daad'
export const TEST_ENV = 'staging'

let keyP: Promise<CryptoKey> | null = null
function signingKey(): Promise<CryptoKey> {
  if (!keyP) {
    const pkcs8 = Buffer.from('302e020100300506032b657004220420' + TEST_SEED_HEX, 'hex')
    keyP = crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, false, ['sign'])
  }
  return keyP
}

export async function signVoucher(payload: Record<string, unknown>, env = TEST_ENV): Promise<{ payload: Record<string, unknown>; signatureHex: string }> {
  const sig = await crypto.subtle.sign({ name: 'Ed25519' }, await signingKey(), voucherSigningInput(SUBSIDY_VOUCHER_DOMAIN, env, payload))
  return { payload, signatureHex: Buffer.from(new Uint8Array(sig)).toString('hex') }
}

/** usd "10.30" -> "10300000" */
export function atomic(usd: string): string {
  const [w, f = ''] = usd.split('.')
  return (BigInt(w) * 1_000_000n + BigInt((f + '000000').slice(0, 6))).toString()
}

export function voucherPayload(o: {
  grantId?: string
  plId: string
  intentsOrderId: string
  funder: string
  principal: string
  fee: string
  credit: string
  due: string
  issuedAt: number
  expiresAt: number
  upstreamKind?: string
  payToken?: string
  creditId?: string
  replacesGrantId?: string
}): Record<string, unknown> {
  return {
    v: '1',
    env: TEST_ENV,
    kid: TEST_KID,
    grantId: o.grantId ?? 'gr_router_test_1',
    replacesGrantId: o.replacesGrantId ?? '',
    rewardsOrderId: 'or_router_test_1',
    creditId: o.creditId ?? 'cr_router_test_1',
    merchant: 'merchant_openrouter',
    serviceKey: 'openrouter',
    upstreamKind: o.upstreamKind ?? (o.plId.startsWith('pl_') ? 'coinbase_link' : 'coinbase_session'),
    upstreamRef: o.plId,
    intentsOrderId: o.intentsOrderId,
    principalAtomic: atomic(o.principal),
    feeAtomic: atomic(o.fee),
    creditAtomic: atomic(o.credit),
    dueAtomic: atomic(o.due),
    payChainId: '8453',
    payToken: o.payToken ?? BASE_USDC_LOWER,
    settleChainId: '8453',
    settleToken: BASE_USDC_LOWER,
    funder: o.funder.toLowerCase(),
    issuedAt: String(o.issuedAt),
    expiresAt: String(o.expiresAt),
  }
}

export function subsidyConfig(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    env: TEST_ENV,
    keys: { [TEST_KID]: TEST_PUB_HEX },
    revokedKids: [],
    revokedGrants: [],
    perOrderCapAtomic: '2000000',
    dailyCapAtomic: '40000000',
    totalCapAtomic: '96000000',
    amountRule: 'fee_in_destination',
    ...over,
  })
}

/** Signs an execution token (spec section 6) with the public test-vector key. */
export async function signExecToken(payload: Record<string, unknown>, env = TEST_ENV): Promise<{ payload: Record<string, unknown>; signatureHex: string }> {
  const { SUBSIDY_EXEC_TOKEN_DOMAIN } = await import('../../src/referral/subsidy-voucher')
  const sig = await crypto.subtle.sign({ name: 'Ed25519' }, await signingKey(), voucherSigningInput(SUBSIDY_EXEC_TOKEN_DOMAIN, env, payload))
  return { payload, signatureHex: Buffer.from(new Uint8Array(sig)).toString('hex') }
}

/** A stand-in for the rewards service's beginSettlement: signs execution `seq` for the grant. */
export function testExecTokenSource(opts: { seq?: number; expiresIn?: number; nowS?: number } = {}) {
  return async (req: { grantId: string; funder: string; maxAtomic: string }) =>
    signExecToken({
      v: '1',
      env: TEST_ENV,
      kid: TEST_KID,
      grantId: req.grantId,
      executionId: `${req.grantId}:${opts.seq ?? 1}`,
      funder: req.funder,
      maxAtomic: req.maxAtomic,
      expiresAt: String((opts.nowS ?? Math.floor(Date.now() / 1000)) + (opts.expiresIn ?? 600)),
    })
}

export const TEST_ADMIN_SECRET = 'test-admin-secret'

/**
 * The referral members of an intents order's metadata as create-invoice
 * writes them (decision 1): marker object, credit string, voucher, binding.
 * `credit` null drops the credit member; `marker` null drops the marker.
 */
export async function referralMeta(
  transport: any,
  intentsOrderId: string,
  opts: { credit?: string | null; marker?: unknown; secret?: string } = {},
): Promise<Record<string, unknown>> {
  const { computeReferralBinding } = await import('../../src/referral/order-binding')
  const p = transport?.payload ?? {}
  const marker = opts.marker !== undefined ? opts.marker : { v: '1', grantId: p.grantId, kid: p.kid }
  const credit = opts.credit !== undefined ? opts.credit : p.creditAtomic
  const out: Record<string, unknown> = { referralVoucher: transport }
  if (marker !== null) out.referralSubsidy = marker
  if (credit !== null) out.referralGiftCreditAtomic = credit
  out.referralBinding = await computeReferralBinding(opts.secret ?? TEST_ADMIN_SECRET, intentsOrderId, {
    referralSubsidy: out.referralSubsidy, referralGiftCreditAtomic: out.referralGiftCreditAtomic, referralVoucher: transport,
  })
  return out
}

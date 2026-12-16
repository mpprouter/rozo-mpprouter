/**
 * ROZO Referral B3, MPP Router side (W2): voucher decision of the Coinbase
 * order binding gate, execution token, caps, single use and occupancy.
 *
 *   Group 2: worked example (invoice = principal $10.00, fee $0.30, credit $2.00, payable $8.30)
 *   Amount rule: fee_in_destination vs fee_not_in_destination
 *   P1: an order carrying a voucher never takes the plain path
 *   Group 3: exhaustive table fee/credit x flag x voucher x received x cap (540 cells)
 *   Group 5: concurrency, occupancy, release, storage errors
 *
 * Group 1 (vectors, incl. execution tokens) is tests/referral-subsidy-voucher.test.ts;
 * group 4 (end to end, no-voucher regression) is tests/referral-subsidy-webhook.test.ts.
 */

import { describe, it, expect } from 'vitest'
import {
  obtainSubsidyExecution,
  referralSubsidyDecision,
  reserveSubsidyGrant,
  subsidyAmountCheck,
  type SubsidyDecision,
} from '../src/referral/subsidy-gate'
import { doReserve, doRelease, reserveReferralSubsidy, type ReserveRequest } from '../src/referral/subsidy-reservation'
import { parseSubsidyConfig } from '../src/referral/subsidy-config'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'
import {
  atomic, signVoucher, subsidyConfig, testExecTokenSource, voucherPayload, signExecToken, TEST_PUB_HEX, TEST_KID, TEST_ENV, referralMeta, TEST_ADMIN_SECRET,
} from './helpers/referral-voucher'

const PL = 'pl_referralTest1'
const ROZO_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const FUNDER = '0x963bd9aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa7fc3'
const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const NOW_MS = Date.UTC(2026, 11, 16, 12, 0, 0)
const NOW_S = Math.floor(NOW_MS / 1000)
const SOURCE = testExecTokenSource({ nowS: NOW_S })

type Amounts = { principal: string; fee: string; credit: string; due: string }
const EX: Amounts = { principal: '10.00', fee: '0.30', credit: '2.00', due: '8.30' }

async function order(opts: {
  due: string
  received: string | null
  transport?: unknown
  orderId?: string
  receiver?: string
  destination?: string
  pricing?: { original: string; serviceFee: string; callerPays: string } | null
  /** referralGiftCreditAtomic; default: the voucher's creditAtomic when a voucher is present, else absent. null = absent. */
  marker?: string | null
}) {
  const tp = opts.transport as any
  // marker = the credit member (referralGiftCreditAtomic); null = absent.
  const credit =
    opts.marker !== undefined ? opts.marker : opts.transport !== undefined ? (typeof tp?.payload?.creditAtomic === 'string' ? tp.payload.creditAtomic : '2000000') : null
  const refm = opts.transport !== undefined
    ? await referralMeta(opts.transport, opts.orderId ?? PL, { credit })
    : credit !== null ? { referralGiftCreditAtomic: credit } : {}
  // The Router writes `...priced` (original / serviceFee / callerPays) into the
  // order metadata at create time (create-invoice.ts); default = the $10 example.
  const pricing = opts.pricing === undefined ? { original: '10.00', serviceFee: '0.30', callerPays: opts.due } : opts.pricing
  return {
    id: ROZO_ID,
    appId: 'merchant_openrouter',
    orderId: opts.orderId ?? PL,
    status: 'payment_payout_completed',
    source: { amount: opts.due, chainId: '8453', tokenSymbol: 'USDC', tokenAddress: BASE_USDC },
    destination: { amount: opts.destination ?? opts.due, chainId: '8453', tokenSymbol: 'USDC', receiverAddress: opts.receiver ?? FUNDER },
    ...(opts.received === null ? {} : { payout: { actualAmount: opts.received } }),
    metadata: {
      ...(pricing ?? {}),
      ...refm,
    },
  }
}

async function voucher(a: Amounts, over: Partial<Parameters<typeof voucherPayload>[0]> = {}) {
  return signVoucher(
    voucherPayload({ plId: PL, intentsOrderId: PL, funder: FUNDER, issuedAt: NOW_S - 60, expiresAt: NOW_S + 1800, ...a, ...over }),
  )
}

function env(over: Record<string, unknown> = {}) {
  return {
    REFERRAL_SUBSIDY_PAY_ENABLED: 'true',
    REFERRAL_SUBSIDY_CONFIG_JSON: subsidyConfig(),
    PAYINVOICE_ADMIN_SECRET: TEST_ADMIN_SECRET,
    ATOMIC_STORE: makeAtomicStoreMock(),
    ...over,
  } as any
}

/** Phase 1 (checks), 2a (execution token) and 2b (atomic reservation), as the settle path runs them. */
async function decide(e: any, o: any, invoice: string, destination: string, src: any = SOURCE): Promise<SubsidyDecision> {
  const d = await referralSubsidyDecision(
    e,
    { plId: PL, order: o, invoiceAtomic: BigInt(atomic(invoice)), orderDestinationAtomic: BigInt(atomic(destination)), allowSubsidy: true },
    { nowMs: () => NOW_MS, xmrOrigin: async () => 'not_xmr' },
  )
  if (d.kind !== 'ok') return d
  const x = await obtainSubsidyExecution(e, d.grant, BigInt(atomic(invoice)), { nowMs: () => NOW_MS, source: src })
  if (!x.ok) return { kind: 'refused', terminal: x.terminal, code: x.code }
  d.grant.executionId = x.executionId
  const r = await reserveSubsidyGrant(e, d.grant, x.executionId, { nowMs: () => NOW_MS })
  return r.ok ? d : { kind: 'refused', terminal: r.terminal, code: r.code }
}

const outcome = (d: SubsidyDecision) => (d.kind === 'ok' ? 'pay' : d.kind === 'none' ? 'none' : d.code)

// ── Group 2 ────────────────────────────────────────────────────────────────

describe('group 2: worked example (upstream invoice = principal 10.00, fee 0.30 kept by Rozo, credit 2.00, payable 8.30)', () => {
  it('received 8.30 passes, allocation 8.30, signs exactly the 10.00 bill; execution id comes from the token', async () => {
    const d = await decide(env(), await order({ due: '8.30', received: '8.30', transport: await voucher(EX) }), '10.00', '8.30')
    expect(d.kind).toBe('ok')
    if (d.kind !== 'ok') return
    expect(d.grant.allocatedAtomic).toBe(8_300_000n)
    expect(d.grant.allocatedAtomic + d.grant.creditAtomic - d.grant.feeAtomic).toBe(10_000_000n)
    expect(d.grant.executionId).toBe('gr_router_test_1:1')
  })
  it('a token for execution :2 is refused (one grant, one execution, ever)', async () => {
    const d = await decide(env(), await order({ due: '8.30', received: '8.30', transport: await voucher(EX) }), '10.00', '8.30', testExecTokenSource({ seq: 2, nowS: NOW_S }))
    expect(outcome(d)).toBe('EXEC_TOKEN_EXECUTION_SEQ_NOT_ONE')
  })
  it('received 8.29 fails (SHORT_PAID, terminal, no tolerance)', async () => {
    const d = await decide(env(), await order({ due: '8.30', received: '8.29', transport: await voucher(EX) }), '10.00', '8.30')
    expect(d).toEqual({ kind: 'refused', terminal: true, code: 'SHORT_PAID' })
  })
  it('received 8.299999 (one atomic unit short) fails', async () => {
    expect(outcome(await decide(env(), await order({ due: '8.30', received: '8.299999', transport: await voucher(EX) }), '10.00', '8.30'))).toBe('SHORT_PAID')
  })
  it('received 8.40 passes with allocation 8.30 (received recorded 8.40)', async () => {
    const d = await decide(env(), await order({ due: '8.30', received: '8.40', transport: await voucher(EX) }), '10.00', '8.30')
    expect(d.kind).toBe('ok')
    if (d.kind !== 'ok') return
    expect(d.grant.receivedAtomic).toBe(8_400_000n)
    expect(d.grant.allocatedAtomic).toBe(8_300_000n)
  })
  it('received with more than 6 decimals is unreadable (not truncated), held non-terminal', async () => {
    expect(await decide(env(), await order({ due: '8.30', received: '8.2999999', transport: await voucher(EX) }), '10.00', '8.30')).toEqual({
      kind: 'refused', terminal: false, code: 'RECEIVED_UNREADABLE',
    })
  })
  it('voucher principal 10.00 but the Coinbase invoice reads 10.01 fails', async () => {
    expect(outcome(await decide(env(), await order({ due: '8.30', received: '8.30', transport: await voucher(EX) }), '10.01', '8.30'))).toBe('PRINCIPAL_NOT_INVOICE')
  })
  it('the upstream invoice must equal the principal, never principal + fee: invoice 10.30 fails', async () => {
    expect(outcome(await decide(env(), await order({ due: '8.30', received: '8.30', transport: await voucher(EX) }), '10.30', '8.30'))).toBe('PRINCIPAL_NOT_INVOICE')
  })
  it('a voucher stating payable + credit != principal + fee fails (AMOUNT_IDENTITY)', async () => {
    const bad: Amounts = { principal: '10.01', fee: '0.30', credit: '2.00', due: '8.30' }
    expect(outcome(await decide(env(), await order({ due: '8.30', received: '8.30', transport: await voucher(bad) }), '10.01', '8.30'))).toBe('AMOUNT_IDENTITY')
  })
  it('credit 2.01 with per-order cap 2.00 fails (CREDIT_OVER_CAP)', async () => {
    const over: Amounts = { principal: '10.00', fee: '0.30', credit: '2.01', due: '8.29' }
    expect(outcome(await decide(env(), await order({ due: '8.29', received: '8.29', transport: await voucher(over) }), '10.00', '8.29'))).toBe('CREDIT_OVER_CAP')
  })
  it('all caps default 0 refuse (per order 0 => CREDIT_OVER_CAP; day 0 => DAILY_CAP; total 0 => TOTAL_CAP)', async () => {
    const o = async () => await order({ due: '8.30', received: '8.30', transport: await voucher(EX) })
    const zero = (k: string) => env({ REFERRAL_SUBSIDY_CONFIG_JSON: subsidyConfig({ [k]: '0' }) })
    expect(outcome(await decide(zero('perOrderCapAtomic'), await o(), '10.00', '8.30'))).toBe('CREDIT_OVER_CAP')
    expect(outcome(await decide(zero('dailyCapAtomic'), await o(), '10.00', '8.30'))).toBe('DAILY_CAP')
    expect(outcome(await decide(zero('totalCapAtomic'), await o(), '10.00', '8.30'))).toBe('TOTAL_CAP')
  })
  it('fail closed: config, keys, env, gift card voucher, XMR origin, path not opted in', async () => {
    const o = await order({ due: '8.30', received: '8.30', transport: await voucher(EX) })
    expect(outcome(await decide(env({ REFERRAL_SUBSIDY_CONFIG_JSON: undefined }), o, '10.00', '8.30'))).toBe('CONFIG_MISSING')
    expect(outcome(await decide(env({ REFERRAL_SUBSIDY_CONFIG_JSON: '{not json' }), o, '10.00', '8.30'))).toBe('CONFIG_MISSING')
    expect(outcome(await decide(env({ REFERRAL_SUBSIDY_CONFIG_JSON: subsidyConfig({ keys: {} }) }), o, '10.00', '8.30'))).toBe('UNKNOWN_KID')
    expect(outcome(await decide(env({ REFERRAL_SUBSIDY_CONFIG_JSON: subsidyConfig({ env: 'prod' }) }), o, '10.00', '8.30'))).toBe('WRONG_ENV')
    const gift = await order({ due: '8.30', received: '8.30', transport: await voucher(EX, { upstreamKind: 'bitrefill_invoice' }) })
    expect(outcome(await decide(env(), gift, '10.00', '8.30'))).toBe('GIFT_CARD_NOT_SUPPORTED')
    const run = (xmrOrigin: () => Promise<string>, allowSubsidy = true) =>
      referralSubsidyDecision(env(), { plId: PL, order: o, invoiceAtomic: 10_000_000n, orderDestinationAtomic: 8_300_000n, allowSubsidy }, { nowMs: () => NOW_MS, xmrOrigin })
    expect(outcome(await run(async () => 'xmr'))).toBe('XMR_ORDER_NOT_ELIGIBLE')
    expect(await run(async () => { throw new Error('down') })).toEqual({ kind: 'refused', terminal: false, code: 'XMR_ORIGIN_UNKNOWN' })
    expect(outcome(await run(async () => 'not_xmr', false))).toBe('SUBSIDY_NOT_ON_THIS_PATH')
  })
  it('a voucher field in any form is never "no voucher": garbage, null, unparseable metadata string', async () => {
    expect(outcome(await decide(env(), await order({ due: '8.30', received: '8.30', transport: 'garbage' }), '10.00', '8.30'))).toBe('MALFORMED')
    expect(outcome(await decide(env(), await order({ due: '8.30', received: '8.30', transport: null }), '10.00', '8.30'))).toBe('MALFORMED')
    // Unparseable metadata naming either marker is a referral order: refused (which code is secondary).
    for (const md of ['{"referralSubsidy": broken', '{"referralSubsidy": 1, "referralGiftCreditAtomic": broken', '{"referralGiftCreditAtomic": broken', '{"referralVoucher": x']) {
      const o = { ...(await order({ due: '8.30', received: '8.30' })), metadata: md }
      expect(outcome(await decide(env(), o, '10.00', '8.30'))).toBe('MARKER_WITHOUT_VOUCHER')
    }
  })
  it('binding fields: wrong link kind, pay chain, pay token, settle chain', async () => {
    const o = async (over: any) => await order({ due: '8.30', received: '8.30', transport: await voucher(EX, over) })
    expect(outcome(await decide(env(), await o({ upstreamKind: 'coinbase_session' }), '10.00', '8.30'))).toBe('UPSTREAM_KIND_MISMATCH')
    expect(outcome(await decide(env(), await o({ payToken: '0x0000000000000000000000000000000000000001' }), '10.00', '8.30'))).toBe('PAY_TOKEN_MISMATCH')
    const p = voucherPayload({ plId: PL, intentsOrderId: PL, funder: FUNDER, issuedAt: NOW_S - 60, expiresAt: NOW_S + 1800, ...EX })
    expect(outcome(await decide(env(), await order({ due: '8.30', received: '8.30', transport: await signVoucher({ ...p, payChainId: '1' }) }), '10.00', '8.30'))).toBe('PAY_CHAIN_MISMATCH')
    expect(outcome(await decide(env(), await order({ due: '8.30', received: '8.30', transport: await signVoucher({ ...p, settleChainId: '1' }) }), '10.00', '8.30'))).toBe('SETTLE_NOT_BASE_USDC')
  })
})

// ── Execution token in the gate ────────────────────────────────────────────

describe('execution token in the settle decision', () => {
  const ok = async (src: any) => decide(env(), await order({ due: '8.30', received: '8.30', transport: await voucher(EX) }), '10.00', '8.30', src)
  it('no token source configured (the production default today) => held, not terminal, nothing reserved', async () => {
    expect(await ok(null)).toEqual({ kind: 'refused', terminal: false, code: 'EXEC_TOKEN_UNAVAILABLE' })
  })
  it('source fails or returns nothing => EXEC_TOKEN_UNAVAILABLE', async () => {
    expect(outcome(await ok(async () => { throw new Error('x') }))).toBe('EXEC_TOKEN_UNAVAILABLE')
    expect(outcome(await ok(async () => null))).toBe('EXEC_TOKEN_UNAVAILABLE')
  })
  it('token for another grant, another funder, wrong max, expired, unsigned => refused', async () => {
    const tok = (over: Record<string, string>) => async (r: any) =>
      signExecToken({ v: '1', env: TEST_ENV, kid: TEST_KID, grantId: r.grantId, executionId: `${r.grantId}:1`, funder: r.funder, maxAtomic: r.maxAtomic, expiresAt: String(NOW_S + 600), ...over })
    expect(outcome(await ok(tok({ grantId: 'gr_other', executionId: 'gr_other:1' })))).toBe('EXEC_TOKEN_GRANT_MISMATCH')
    expect(outcome(await ok(tok({ funder: '0x0000000000000000000000000000000000000001' })))).toBe('EXEC_TOKEN_FUNDER_MISMATCH')
    expect(outcome(await ok(tok({ maxAtomic: '9999999' })))).toBe('EXEC_TOKEN_MAX_MISMATCH')
    expect(await ok(tok({ expiresAt: String(NOW_S) }))).toEqual({ kind: 'refused', terminal: false, code: 'EXEC_TOKEN_EXPIRED' })
    expect(outcome(await ok(async () => ({ payload: {}, signatureHex: '00' })))).toBe('EXEC_TOKEN_MALFORMED')
  })
})

// ── Amount rule ────────────────────────────────────────────────────────────

describe('amount rule: which destination amount a gift-credit order carries', () => {
  it('fee_in_destination (code-supported, mirror evidence): destination 8.30 == payable passes; 8.00 refused', async () => {
    expect(outcome(await decide(env(), await order({ due: '8.30', received: '8.30', transport: await voucher(EX) }), '10.00', '8.30'))).toBe('pay')
    expect(outcome(await decide(env(), await order({ due: '8.30', destination: '8.00', received: '8.30', transport: await voucher(EX) }), '10.00', '8.00'))).toBe('DESTINATION_NOT_EXPECTED')
  })
  it('fee_not_in_destination always refuses FEE_LEG_UNVERIFIED (signer b02a7e0): $100 bill, $5 fee, $10 credit, destination and received $90', async () => {
    const e = env({ REFERRAL_SUBSIDY_CONFIG_JSON: subsidyConfig({ amountRule: 'fee_not_in_destination', perOrderCapAtomic: '10000000' }) })
    const A: Amounts = { principal: '100.00', fee: '5.00', credit: '10.00', due: '95.00' }
    const pricing = { original: '100.00', serviceFee: '5.00', callerPays: '95.00' }
    expect(outcome(await decide(e, await order({ due: '95.00', destination: '90.00', received: '90.00', transport: await voucher(A), pricing }), '100.00', '90.00'))).toBe('FEE_LEG_UNVERIFIED')
    expect(outcome(await decide(e, await order({ due: '95.00', received: '95.00', transport: await voucher(A), pricing }), '100.00', '95.00'))).toBe('FEE_LEG_UNVERIFIED')
    // the same order under fee_in_destination with the full payable received passes
    const e2 = env({ REFERRAL_SUBSIDY_CONFIG_JSON: subsidyConfig({ perOrderCapAtomic: '10000000' }) })
    expect(outcome(await decide(e2, await order({ due: '95.00', received: '95.00', transport: await voucher(A), pricing }), '100.00', '95.00'))).toBe('pay')
    expect(outcome(await decide(e2, await order({ due: '95.00', destination: '90.00', received: '90.00', transport: await voucher(A), pricing }), '100.00', '90.00'))).toBe('DESTINATION_NOT_EXPECTED')
  })
  it('amountRule is required: unset or unknown refuses every voucher (CONFIG_MISSING)', async () => {
    const noRule = JSON.parse(subsidyConfig())
    delete noRule.amountRule
    const o = await order({ due: '8.30', received: '8.30', transport: await voucher(EX) })
    expect(outcome(await decide(env({ REFERRAL_SUBSIDY_CONFIG_JSON: JSON.stringify(noRule) }), o, '10.00', '8.30'))).toBe('CONFIG_MISSING')
    expect(outcome(await decide(env({ REFERRAL_SUBSIDY_CONFIG_JSON: subsidyConfig({ amountRule: 'either' }) }), o, '10.00', '8.30'))).toBe('CONFIG_MISSING')
  })
  it.each([
    ['fee_in_destination', '8.30', '8.30', true],
    ['fee_in_destination', '8.30', '8.299999', false],
    ['fee_in_destination', '8.299999', '8.30', false],
    ['fee_not_in_destination', '8.00', '8.00', false],
    ['fee_not_in_destination', '8.30', '8.30', false],
    ['fee_not_in_destination', '8.30', '9.00', false],
  ] as const)('subsidyAmountCheck %s: destination %s, received %s => ok %s', (rule, dest, recv, ok) => {
    const v = { principalAtomic: 10_000_000n, feeAtomic: 300_000n, creditAtomic: 2_000_000n, dueAtomic: 8_300_000n }
    expect(subsidyAmountCheck(rule, v, 10_000_000n, BigInt(atomic(dest)), BigInt(atomic(recv))).ok).toBe(ok)
  })
  it('the fee the order actually charged must be the voucher fee', async () => {
    const mk = async (pricing: any) => await order({ due: '8.30', received: '8.30', transport: await voucher(EX), pricing })
    expect(outcome(await decide(env(), await mk({ original: '10.00', serviceFee: '0.31', callerPays: '8.30' }), '10.00', '8.30'))).toBe('ORDER_FEE_MISMATCH')
    expect(outcome(await decide(env(), await mk({ original: '10.01', serviceFee: '0.30', callerPays: '8.30' }), '10.00', '8.30'))).toBe('ORDER_PRINCIPAL_MISMATCH')
    expect(outcome(await decide(env(), await mk({ original: '10.00', serviceFee: '0.30', callerPays: '10.30' }), '10.00', '8.30'))).toBe('ORDER_PAYABLE_MISMATCH')
    expect(outcome(await decide(env(), await mk(null), '10.00', '8.30'))).toBe('ORDER_PRICING_UNREADABLE')
  })
  it('phase 1 alone never reserves anything', async () => {
    const e = env()
    const d = await referralSubsidyDecision(
      e,
      { plId: PL, order: await order({ due: '8.30', received: '8.30', transport: await voucher(EX) }), invoiceAtomic: 10_000_000n, orderDestinationAtomic: 8_300_000n, allowSubsidy: true },
      { nowMs: () => NOW_MS, xmrOrigin: async () => 'not_xmr' },
    )
    expect(d.kind).toBe('ok')
    const stub = e.ATOMIC_STORE.get(e.ATOMIC_STORE.idFromName('referral-subsidy-v1'))
    const c = (await (await stub.fetch('https://x/referral-subsidy/read', { method: 'POST', body: JSON.stringify({ dayUtc: '2026-12-16' }) })).json()) as any
    expect(c).toEqual({ dayAtomic: '0', totalAtomic: '0' })
  })
})

// ── P1: payable above the invoice must not bypass the voucher checks ───────

describe('P1: fee above credit (payable > invoice) still takes the full voucher path', () => {
  const SMALL: Amounts = { principal: '10.00', fee: '0.30', credit: '0.20', due: '10.10' }
  const smallOrder = async (over: any = {}) =>
    await order({ due: '10.10', received: '10.10', transport: await voucher(SMALL, over), pricing: { original: '10.00', serviceFee: '0.30', callerPays: '10.10' } })
  it('principal $10, fee $0.30, credit $0.20: payable and destination $10.10 >= invoice, still verified and reserved', async () => {
    const e = env()
    expect(outcome(await decide(e, await smallOrder(), '10.00', '10.10'))).toBe('pay')
    const stub = e.ATOMIC_STORE.get(e.ATOMIC_STORE.idFromName('referral-subsidy-v1'))
    const c = (await (await stub.fetch('https://x/referral-subsidy/read', { method: 'POST', body: JSON.stringify({ dayUtc: '2026-12-16' }) })).json()) as any
    expect(c.totalAtomic).toBe('200000')
  })
  it('caps of 0 are NOT bypassed by a small credit', async () => {
    expect(outcome(await decide(env({ REFERRAL_SUBSIDY_CONFIG_JSON: subsidyConfig({ dailyCapAtomic: '0' }) }), await smallOrder(), '10.00', '10.10'))).toBe('DAILY_CAP')
  })
  it('an expired / unsigned small-credit voucher is refused, not paid as plain', async () => {
    expect(outcome(await decide(env(), await smallOrder({ issuedAt: NOW_S - 3600, expiresAt: NOW_S }), '10.00', '10.10'))).toBe('EXPIRED')
    const t = await voucher(SMALL)
    expect(outcome(await decide(env(), await order({ due: '10.10', received: '10.10', transport: { ...t, signatureHex: '0'.repeat(128) }, pricing: { original: '10.00', serviceFee: '0.30', callerPays: '10.10' } }), '10.00', '10.10'))).toBe('BAD_SIGNATURE')
  })
  it('repeating it cannot drain: a second grant for the same order / credit is OCCUPIED', async () => {
    const e = env()
    expect(outcome(await decide(e, await smallOrder(), '10.00', '10.10'))).toBe('pay')
    expect(outcome(await decide(e, await smallOrder({ grantId: 'gr_router_test_2' }), '10.00', '10.10'))).toBe('OCCUPIED')
  })
  it('a generic discount with neither referral marker is NOT a refusal (flag on or off): original path', async () => {
    const o = await order({ due: '10.10', received: '10.10', pricing: { original: '10.00', serviceFee: '0.30', callerPays: '10.10' } })
    expect(outcome(await decide(env(), o, '10.00', '10.10'))).toBe('none')
    expect(outcome(await decide(env({ REFERRAL_SUBSIDY_PAY_ENABLED: 'false' }), o, '10.00', '10.10'))).toBe('none')
  })
  it('explicit pricing marker: required with the voucher, must agree with it', async () => {
    const t = await voucher(SMALL)
    const pr = { original: '10.00', serviceFee: '0.30', callerPays: '10.10' }
    const mk = async (over: any) => await order({ due: '10.10', received: '10.10', pricing: pr, ...over })
    expect(outcome(await decide(env(), await mk({ marker: '200000' }), '10.00', '10.10'))).toBe('MARKER_WITHOUT_VOUCHER')
    expect(outcome(await decide(env({ REFERRAL_SUBSIDY_PAY_ENABLED: 'false' }), await mk({ marker: '200000' }), '10.00', '10.10'))).toBe('SUBSIDY_DISABLED')
    expect(outcome(await decide(env(), await mk({ transport: t, marker: null }), '10.00', '10.10'))).toBe('VOUCHER_WITHOUT_MARKER')
    expect(outcome(await decide(env(), await mk({ transport: t, marker: '200001' }), '10.00', '10.10'))).toBe('MARKER_MISMATCH')
    expect(outcome(await decide(env(), await mk({ transport: t, marker: '0.20' }), '10.00', '10.10'))).toBe('MARKER_MALFORMED')
    expect(outcome(await decide(env(), await mk({ transport: t, marker: '200000' }), '10.00', '10.10'))).toBe('pay')
  })
  it('no voucher and no discount: plain (none), whatever the amounts', async () => {
    const o = await order({ due: '10.30', received: '10.30', pricing: { original: '10.00', serviceFee: '0.30', callerPays: '10.30' } })
    expect(outcome(await decide(env(), o, '10.00', '10.30'))).toBe('none')
    expect(outcome(await decide(env(), await order({ due: '1.00', received: '1.00', pricing: null }), '3.00', '1.00'))).toBe('none')
  })
})

// ── Group 3 ────────────────────────────────────────────────────────────────

type VoucherKind = 'none' | 'stripped' | 'markerOnly' | 'valid' | 'invalid' | 'expired' | 'revoked' | 'wrongOrder' | 'wrongWallet' | 'reused'
type FeeCase = 'fee<credit' | 'fee==credit' | 'fee>credit'
type Recv = '<' | '==' | '>'
type Cap = 'available' | 'exhausted' | 'storageError'
const RECV: Recv[] = ['<', '==', '>']
const CAPS: Cap[] = ['available', 'exhausted', 'storageError']
const FEES: FeeCase[] = ['fee<credit', 'fee==credit', 'fee>credit']
// principal $10.00, credit $2.00; fee $1.00 / $2.00 / $3.00 => payable $9.00 / $10.00 / $11.00.
const FEE_AMOUNTS: Record<FeeCase, Amounts> = {
  'fee<credit': { principal: '10.00', fee: '1.00', credit: '2.00', due: '9.00' },
  'fee==credit': { principal: '10.00', fee: '2.00', credit: '2.00', due: '10.00' },
  'fee>credit': { principal: '10.00', fee: '3.00', credit: '2.00', due: '11.00' },
}
const RECEIVED: Record<FeeCase, Record<Recv, string>> = {
  'fee<credit': { '<': '8.99', '==': '9.00', '>': '9.10' },
  'fee==credit': { '<': '9.99', '==': '10.00', '>': '10.10' },
  'fee>credit': { '<': '10.99', '==': '11.00', '>': '11.10' },
}

// Columns of every row: received {<,==,>} x cap {available, exhausted, storageError},
// i.e. [<:avail, <:exh, <:err, ==:avail, ==:exh, ==:err, >:avail, >:exh, >:err].
// 'pay' = relaxed and paid; 'none' = no voucher field, no discount (original path);
// a code = held, not paid. STORAGE_ERROR is the only non-terminal hold here.
// 'none' = plain pricing (callerPays = original + fee); 'stripped' = discounted
// pricing, no voucher, no marker (a generic discount: original path, 'none');
// 'markerOnly' = the explicit referral pricing marker without a voucher.
const EXPECT_ON: Record<FeeCase, Record<VoucherKind, string[]>> = {
  'fee<credit': {
    none: ['none', 'none', 'none', 'none', 'none', 'none', 'none', 'none', 'none'],
    stripped: ['none', 'none', 'none', 'none', 'none', 'none', 'none', 'none', 'none'],
    markerOnly: ['MARKER_WITHOUT_VOUCHER', 'MARKER_WITHOUT_VOUCHER', 'MARKER_WITHOUT_VOUCHER', 'MARKER_WITHOUT_VOUCHER', 'MARKER_WITHOUT_VOUCHER', 'MARKER_WITHOUT_VOUCHER', 'MARKER_WITHOUT_VOUCHER', 'MARKER_WITHOUT_VOUCHER', 'MARKER_WITHOUT_VOUCHER'],
    valid: ['SHORT_PAID', 'SHORT_PAID', 'SHORT_PAID', 'pay', 'DAILY_CAP', 'STORAGE_ERROR', 'pay', 'DAILY_CAP', 'STORAGE_ERROR'],
    invalid: ['BAD_SIGNATURE', 'BAD_SIGNATURE', 'BAD_SIGNATURE', 'BAD_SIGNATURE', 'BAD_SIGNATURE', 'BAD_SIGNATURE', 'BAD_SIGNATURE', 'BAD_SIGNATURE', 'BAD_SIGNATURE'],
    expired: ['EXPIRED', 'EXPIRED', 'EXPIRED', 'EXPIRED', 'EXPIRED', 'EXPIRED', 'EXPIRED', 'EXPIRED', 'EXPIRED'],
    revoked: ['REVOKED_GRANT', 'REVOKED_GRANT', 'REVOKED_GRANT', 'REVOKED_GRANT', 'REVOKED_GRANT', 'REVOKED_GRANT', 'REVOKED_GRANT', 'REVOKED_GRANT', 'REVOKED_GRANT'],
    wrongOrder: ['ORDER_MISMATCH', 'ORDER_MISMATCH', 'ORDER_MISMATCH', 'ORDER_MISMATCH', 'ORDER_MISMATCH', 'ORDER_MISMATCH', 'ORDER_MISMATCH', 'ORDER_MISMATCH', 'ORDER_MISMATCH'],
    wrongWallet: ['FUNDER_MISMATCH', 'FUNDER_MISMATCH', 'FUNDER_MISMATCH', 'FUNDER_MISMATCH', 'FUNDER_MISMATCH', 'FUNDER_MISMATCH', 'FUNDER_MISMATCH', 'FUNDER_MISMATCH', 'FUNDER_MISMATCH'],
    reused: ['SHORT_PAID', 'SHORT_PAID', 'SHORT_PAID', 'ALREADY_USED', 'ALREADY_USED', 'STORAGE_ERROR', 'ALREADY_USED', 'ALREADY_USED', 'STORAGE_ERROR'],
  },
  'fee==credit': {
    none: ['none', 'none', 'none', 'none', 'none', 'none', 'none', 'none', 'none'],
    stripped: ['none', 'none', 'none', 'none', 'none', 'none', 'none', 'none', 'none'],
    markerOnly: ['MARKER_WITHOUT_VOUCHER', 'MARKER_WITHOUT_VOUCHER', 'MARKER_WITHOUT_VOUCHER', 'MARKER_WITHOUT_VOUCHER', 'MARKER_WITHOUT_VOUCHER', 'MARKER_WITHOUT_VOUCHER', 'MARKER_WITHOUT_VOUCHER', 'MARKER_WITHOUT_VOUCHER', 'MARKER_WITHOUT_VOUCHER'],
    valid: ['SHORT_PAID', 'SHORT_PAID', 'SHORT_PAID', 'pay', 'DAILY_CAP', 'STORAGE_ERROR', 'pay', 'DAILY_CAP', 'STORAGE_ERROR'],
    invalid: ['BAD_SIGNATURE', 'BAD_SIGNATURE', 'BAD_SIGNATURE', 'BAD_SIGNATURE', 'BAD_SIGNATURE', 'BAD_SIGNATURE', 'BAD_SIGNATURE', 'BAD_SIGNATURE', 'BAD_SIGNATURE'],
    expired: ['EXPIRED', 'EXPIRED', 'EXPIRED', 'EXPIRED', 'EXPIRED', 'EXPIRED', 'EXPIRED', 'EXPIRED', 'EXPIRED'],
    revoked: ['REVOKED_GRANT', 'REVOKED_GRANT', 'REVOKED_GRANT', 'REVOKED_GRANT', 'REVOKED_GRANT', 'REVOKED_GRANT', 'REVOKED_GRANT', 'REVOKED_GRANT', 'REVOKED_GRANT'],
    wrongOrder: ['ORDER_MISMATCH', 'ORDER_MISMATCH', 'ORDER_MISMATCH', 'ORDER_MISMATCH', 'ORDER_MISMATCH', 'ORDER_MISMATCH', 'ORDER_MISMATCH', 'ORDER_MISMATCH', 'ORDER_MISMATCH'],
    wrongWallet: ['FUNDER_MISMATCH', 'FUNDER_MISMATCH', 'FUNDER_MISMATCH', 'FUNDER_MISMATCH', 'FUNDER_MISMATCH', 'FUNDER_MISMATCH', 'FUNDER_MISMATCH', 'FUNDER_MISMATCH', 'FUNDER_MISMATCH'],
    reused: ['SHORT_PAID', 'SHORT_PAID', 'SHORT_PAID', 'ALREADY_USED', 'ALREADY_USED', 'STORAGE_ERROR', 'ALREADY_USED', 'ALREADY_USED', 'STORAGE_ERROR'],
  },
  'fee>credit': {
    none: ['none', 'none', 'none', 'none', 'none', 'none', 'none', 'none', 'none'],
    stripped: ['none', 'none', 'none', 'none', 'none', 'none', 'none', 'none', 'none'],
    markerOnly: ['MARKER_WITHOUT_VOUCHER', 'MARKER_WITHOUT_VOUCHER', 'MARKER_WITHOUT_VOUCHER', 'MARKER_WITHOUT_VOUCHER', 'MARKER_WITHOUT_VOUCHER', 'MARKER_WITHOUT_VOUCHER', 'MARKER_WITHOUT_VOUCHER', 'MARKER_WITHOUT_VOUCHER', 'MARKER_WITHOUT_VOUCHER'],
    valid: ['SHORT_PAID', 'SHORT_PAID', 'SHORT_PAID', 'pay', 'DAILY_CAP', 'STORAGE_ERROR', 'pay', 'DAILY_CAP', 'STORAGE_ERROR'],
    invalid: ['BAD_SIGNATURE', 'BAD_SIGNATURE', 'BAD_SIGNATURE', 'BAD_SIGNATURE', 'BAD_SIGNATURE', 'BAD_SIGNATURE', 'BAD_SIGNATURE', 'BAD_SIGNATURE', 'BAD_SIGNATURE'],
    expired: ['EXPIRED', 'EXPIRED', 'EXPIRED', 'EXPIRED', 'EXPIRED', 'EXPIRED', 'EXPIRED', 'EXPIRED', 'EXPIRED'],
    revoked: ['REVOKED_GRANT', 'REVOKED_GRANT', 'REVOKED_GRANT', 'REVOKED_GRANT', 'REVOKED_GRANT', 'REVOKED_GRANT', 'REVOKED_GRANT', 'REVOKED_GRANT', 'REVOKED_GRANT'],
    wrongOrder: ['ORDER_MISMATCH', 'ORDER_MISMATCH', 'ORDER_MISMATCH', 'ORDER_MISMATCH', 'ORDER_MISMATCH', 'ORDER_MISMATCH', 'ORDER_MISMATCH', 'ORDER_MISMATCH', 'ORDER_MISMATCH'],
    wrongWallet: ['FUNDER_MISMATCH', 'FUNDER_MISMATCH', 'FUNDER_MISMATCH', 'FUNDER_MISMATCH', 'FUNDER_MISMATCH', 'FUNDER_MISMATCH', 'FUNDER_MISMATCH', 'FUNDER_MISMATCH', 'FUNDER_MISMATCH'],
    reused: ['SHORT_PAID', 'SHORT_PAID', 'SHORT_PAID', 'ALREADY_USED', 'ALREADY_USED', 'STORAGE_ERROR', 'ALREADY_USED', 'ALREADY_USED', 'STORAGE_ERROR'],
  },
}
const EXPECT_OFF: Record<FeeCase, Record<VoucherKind, string[]>> = {
  'fee<credit': {
    none: ['none', 'none', 'none', 'none', 'none', 'none', 'none', 'none', 'none'],
    stripped: ['none', 'none', 'none', 'none', 'none', 'none', 'none', 'none', 'none'],
    markerOnly: ['SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED'],
    valid: ['SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED'],
    invalid: ['SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED'],
    expired: ['SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED'],
    revoked: ['SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED'],
    wrongOrder: ['SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED'],
    wrongWallet: ['SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED'],
    reused: ['SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED'],
  },
  'fee==credit': {
    none: ['none', 'none', 'none', 'none', 'none', 'none', 'none', 'none', 'none'],
    stripped: ['none', 'none', 'none', 'none', 'none', 'none', 'none', 'none', 'none'],
    markerOnly: ['SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED'],
    valid: ['SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED'],
    invalid: ['SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED'],
    expired: ['SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED'],
    revoked: ['SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED'],
    wrongOrder: ['SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED'],
    wrongWallet: ['SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED'],
    reused: ['SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED'],
  },
  'fee>credit': {
    none: ['none', 'none', 'none', 'none', 'none', 'none', 'none', 'none', 'none'],
    stripped: ['none', 'none', 'none', 'none', 'none', 'none', 'none', 'none', 'none'],
    markerOnly: ['SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED'],
    valid: ['SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED'],
    invalid: ['SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED'],
    expired: ['SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED'],
    revoked: ['SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED'],
    wrongOrder: ['SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED'],
    wrongWallet: ['SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED'],
    reused: ['SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED', 'SUBSIDY_DISABLED'],
  },
}

async function cell(fee: FeeCase, flag: boolean, vk: VoucherKind, recv: Recv, cap: Cap): Promise<SubsidyDecision> {
  const A = FEE_AMOUNTS[fee]
  const ns = makeAtomicStoreMock()
  const cfg: Record<string, unknown> = { dailyCapAtomic: '2000000' }
  if (vk === 'revoked') cfg.revokedGrants = ['gr_router_test_1']
  const e = env({ REFERRAL_SUBSIDY_PAY_ENABLED: flag ? 'true' : 'false', REFERRAL_SUBSIDY_CONFIG_JSON: subsidyConfig(cfg), ATOMIC_STORE: ns })
  const base: ReserveRequest = {
    grantId: 'x', executionId: 'x:1', amountAtomic: '2000000', dayUtc: '2026-12-16', binding: 'other',
    creditId: 'cr_other', intentsOrderId: 'pl_other', upstreamRef: 'pl_other',
    perOrderCapAtomic: '2000000', dailyCapAtomic: '2000000', totalCapAtomic: '96000000',
  }
  if (vk === 'reused') {
    // The same grant already consumed by another execution (outcome unknown).
    expect((await reserveReferralSubsidy({ ATOMIC_STORE: ns }, { ...base, grantId: 'gr_router_test_1', executionId: 'gr_router_test_1:9', binding: 'pl_other|x|y|z' })).ok).toBe(true)
  }
  if (cap === 'exhausted' && vk !== 'reused') {
    expect((await reserveReferralSubsidy({ ATOMIC_STORE: ns }, { ...base, grantId: 'gr_someone_else' })).ok).toBe(true)
  }
  if (cap === 'storageError') {
    e.ATOMIC_STORE = { idFromName: () => ({}), get: () => ({ fetch: async () => { throw new Error('DO unavailable') } }) }
  }
  let transport: unknown
  let pricing = { original: A.principal, serviceFee: A.fee, callerPays: A.due }
  switch (vk) {
    case 'none': transport = undefined; pricing = { ...pricing, callerPays: (Number(A.principal) + Number(A.fee)).toFixed(2) }; break
    case 'stripped': transport = undefined; break
    case 'markerOnly': transport = undefined; break
    case 'valid': case 'revoked': case 'reused': transport = await voucher(A); break
    case 'invalid': {
      const t = await voucher(A)
      transport = { ...t, signatureHex: t.signatureHex.replace(/^./, (c) => (c === '0' ? '1' : '0')) }
      break
    }
    case 'expired': transport = await voucher(A, { issuedAt: NOW_S - 3600, expiresAt: NOW_S }); break
    case 'wrongOrder': transport = await voucher(A, { intentsOrderId: 'pl_someOtherOrder' }); break
    case 'wrongWallet': transport = await voucher(A, { funder: '0xe6ebaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaae4db' }); break
  }
  const dest = vk === 'none' ? pricing.callerPays : A.due
  const marker = vk === 'markerOnly' ? atomic(A.credit) : undefined
  return decide(e, await order({ due: A.due, destination: dest, received: RECEIVED[fee][recv], transport, pricing, marker }), A.principal, dest)
}

describe('group 3: exhaustive table fee/credit x flag x voucher x received x cap (540 cells)', () => {
  for (const fee of FEES) {
    for (const flag of [true, false]) {
      for (const vk of Object.keys(EXPECT_ON[fee]) as VoucherKind[]) {
        RECV.forEach((recv, ri) => {
          CAPS.forEach((cap, ci) => {
            const want = (flag ? EXPECT_ON : EXPECT_OFF)[fee][vk][ri * 3 + ci]
            it(`${fee} | flag ${flag ? 'on' : 'off'} | voucher ${vk} | received ${recv} payable | cap ${cap} => ${want}`, async () => {
              const d = await cell(fee, flag, vk, recv, cap)
              expect(outcome(d)).toBe(want)
              if (d.kind === 'refused') expect(d.terminal).toBe(want !== 'STORAGE_ERROR')
            })
          })
        })
      }
    }
  }
})

// ── Group 5 ────────────────────────────────────────────────────────────────

function req(over: Partial<ReserveRequest> = {}): ReserveRequest {
  const g = over.grantId ?? 'gr_c'
  return {
    grantId: g, executionId: `${g}:1`, amountAtomic: '2000000', dayUtc: '2026-12-16', binding: 'b',
    creditId: `cr_${g}`, intentsOrderId: `io_${g}`, upstreamRef: `pl_${g}`,
    perOrderCapAtomic: '2000000', dailyCapAtomic: '2000000', totalCapAtomic: '96000000', ...over,
  }
}

/** A release request carrying the signer's terminal cancel-or-read answer. */
function ev(grantId: string, executionId: string, state: 'fenced' | 'refused' = 'fenced') {
  return { grantId, executionId, evidence: { source: 'signer_cancel_or_read', state, answer: { executionId, state, fencedNow: true, signed: false } } }
}

function racyStorage() {
  const m = new Map<string, unknown>()
  const tick = () => new Promise((r) => setImmediate(r))
  const txn = {
    get: async (k: string) => { await tick(); return m.get(k) },
    put: async (k: string, v: unknown) => { await tick(); m.set(k, v) },
    delete: async (k: string) => { await tick(); return m.delete(k) },
  }
  return { m, storage: { transaction: async (fn: any) => fn(txn) } as any }
}

describe('group 5: concurrency of cap reservation and voucher single use', () => {
  it('daily cap fits exactly 1: 10 different vouchers concurrently through the DO stub => exactly 1 reserved', async () => {
    const ns = makeAtomicStoreMock()
    const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => reserveReferralSubsidy({ ATOMIC_STORE: ns }, req({ grantId: `g${i}` }))))
    expect(rs.filter((r) => r.ok)).toHaveLength(1)
    expect(rs.filter((r) => !r.ok && r.reason === 'DAILY_CAP')).toHaveLength(9)
  })
  it('same voucher, 10 different bindings concurrently => exactly 1 consumes it, 9 ALREADY_USED', async () => {
    const ns = makeAtomicStoreMock()
    const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => reserveReferralSubsidy({ ATOMIC_STORE: ns }, req({ dailyCapAtomic: '40000000', binding: `order${i}` }))))
    expect(rs.filter((r) => r.ok)).toHaveLength(1)
    expect(rs.filter((r) => !r.ok && r.reason === 'ALREADY_USED')).toHaveLength(9)
  })
  it('exact replay of the same execution 10x concurrently => all ok, counted once', async () => {
    const { m, storage } = racyStorage()
    const rs = await Promise.all(Array.from({ length: 10 }, () => doReserve(storage, req({ dailyCapAtomic: '40000000' }))))
    expect(rs.every((r) => r.ok)).toBe(true)
    expect(rs.filter((r) => r.ok && !r.replay)).toHaveLength(1)
    expect(m.get('rs:day:2026-12-16')).toBe('2000000')
  })
  it('without any platform serialisation (racy storage), 10 concurrent vouchers on a 1-slot cap => exactly 1 (in-object queue)', async () => {
    const { m, storage } = racyStorage()
    const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => doReserve(storage, req({ grantId: `r${i}` }))))
    expect(rs.filter((r) => r.ok)).toHaveLength(1)
    expect(m.get('rs:day:2026-12-16')).toBe('2000000')
  })
  it('total cap enforced across days; a replay on the next UTC day reuses the first day', async () => {
    const { m, storage } = racyStorage()
    expect(await doReserve(storage, req({ totalCapAtomic: '2000000' }))).toEqual({ ok: true, replay: false, dayUtc: '2026-12-16' })
    expect(await doReserve(storage, req({ totalCapAtomic: '2000000', dayUtc: '2026-12-17' }))).toEqual({ ok: true, replay: true, dayUtc: '2026-12-16' })
    expect(m.get('rs:day:2026-12-17')).toBeUndefined()
    expect(await doReserve(storage, req({ grantId: 'g2', totalCapAtomic: '2000000', dayUtc: '2026-12-17' }))).toEqual({ ok: false, reason: 'TOTAL_CAP' })
  })
  it('release is idempotent per execution, keeps the voucher consumed, records its reason', async () => {
    const { m, storage } = racyStorage()
    await doReserve(storage, req())
    const rel = await Promise.all([1, 2, 3].map(() => doRelease(storage, ev('gr_c', 'gr_c:1'))))
    expect(rel.filter((r) => r.released)).toHaveLength(1)
    expect(m.get('rs:day:2026-12-16')).toBe('0')
    expect(m.get('rs:total')).toBe('0')
    expect((m.get('rs:grant:gr_c') as any).releasedReason).toBe('signer cancel-or-read: fenced')
    expect(JSON.parse((m.get('rs:grant:gr_c') as any).releaseEvidence).state).toBe('fenced')
    expect(await doReserve(storage, req())).toEqual({ ok: false, reason: 'ALREADY_USED' })
    expect(await doRelease(storage, ev('gr_c', 'gr_c:2'))).toEqual({ ok: false, released: false, reason: 'NO_SUCH_EXECUTION' })
  })
  it('storage error from the DO (non-200, junk body, throw, no binding) => STORAGE_ERROR', async () => {
    const mk = (fetch: () => Promise<Response>) => ({ ATOMIC_STORE: { idFromName: () => ({}), get: () => ({ fetch }) } as any })
    expect(await reserveReferralSubsidy(mk(async () => new Response('x', { status: 500 })), req())).toEqual({ ok: false, reason: 'STORAGE_ERROR' })
    expect(await reserveReferralSubsidy(mk(async () => Response.json({ ok: 'maybe' })), req())).toEqual({ ok: false, reason: 'STORAGE_ERROR' })
    expect(await reserveReferralSubsidy(mk(async () => { throw new Error('x') }), req())).toEqual({ ok: false, reason: 'STORAGE_ERROR' })
    expect(await reserveReferralSubsidy({}, req())).toEqual({ ok: false, reason: 'STORAGE_ERROR' })
  })
  it('a DO timeout after commit (unknown outcome) keeps the reservation; the retry is an exact replay', async () => {
    const ns = makeAtomicStoreMock()
    const real = ns.get(ns.idFromName('x'))
    let first = true
    const flaky = {
      ATOMIC_STORE: {
        idFromName: () => ({}),
        get: () => ({
          fetch: async (u: string, init: RequestInit) => {
            const res = await real.fetch(u, init)
            if (first) { first = false; throw new Error('timeout after commit') }
            return res
          },
        }),
      } as any,
    }
    expect(await reserveReferralSubsidy(flaky, req())).toEqual({ ok: false, reason: 'STORAGE_ERROR' })
    expect(await reserveReferralSubsidy(flaky, req())).toEqual({ ok: true, replay: true, dayUtc: '2026-12-16' })
    expect(await reserveReferralSubsidy({ ATOMIC_STORE: ns }, req({ grantId: 'other' }))).toEqual({ ok: false, reason: 'DAILY_CAP' })
  })
})

describe('occupancy: principal $100, fee $2, credit $10, received $92; grant A reserved, outcome unknown', () => {
  const caps = { perOrderCapAtomic: '10000000', dailyCapAtomic: '100000000', totalCapAtomic: '100000000' }
  const A = (): ReserveRequest => ({
    grantId: 'gr_A', executionId: 'gr_A:1', amountAtomic: '10000000', dayUtc: '2026-12-16', binding: 'pl_100|r|io_100|f',
    creditId: 'cr_1', intentsOrderId: 'io_100', upstreamRef: 'pl_100', ...caps,
  })
  const B = (over: Partial<ReserveRequest> = {}): ReserveRequest => ({ ...A(), grantId: 'gr_B', executionId: 'gr_B:1', ...over })
  it('the $100 voucher itself passes the gate with received $92 (payable 100 + 2 - 10)', async () => {
    const big: Amounts = { principal: '100.00', fee: '2.00', credit: '10.00', due: '92.00' }
    const e = env({ REFERRAL_SUBSIDY_CONFIG_JSON: subsidyConfig({ perOrderCapAtomic: '10000000' }) })
    const o = await order({ due: '92.00', received: '92.00', transport: await voucher(big), pricing: { original: '100.00', serviceFee: '2.00', callerPays: '92.00' } })
    expect(outcome(await decide(e, o, '100.00', '92.00'))).toBe('pay')
  })
  it('grant B for the same order, same credit and same invoice is refused', async () => {
    const { storage } = racyStorage()
    expect((await doReserve(storage, A())).ok).toBe(true)
    expect(await doReserve(storage, B())).toEqual({ ok: false, reason: 'OCCUPIED' })
  })
  it.each([
    ['same intents order only', { creditId: 'cr_2', upstreamRef: 'pl_200' }],
    ['same gift credit only', { intentsOrderId: 'io_200', upstreamRef: 'pl_200' }],
    ['same upstream invoice only', { creditId: 'cr_2', intentsOrderId: 'io_200' }],
  ] as const)('grant B sharing the %s is refused (OCCUPIED)', async (_n, over) => {
    const { storage } = racyStorage()
    await doReserve(storage, A())
    expect(await doReserve(storage, B({ ...over, binding: 'x' }))).toEqual({ ok: false, reason: 'OCCUPIED' })
  })
  it('replacesGrantId never frees an unknown outcome: B (replacing A) through the gate is OCCUPIED', async () => {
    const big: Amounts = { principal: '100.00', fee: '2.00', credit: '10.00', due: '92.00' }
    const e = env({ REFERRAL_SUBSIDY_CONFIG_JSON: subsidyConfig({ perOrderCapAtomic: '10000000' }) })
    const pricing = { original: '100.00', serviceFee: '2.00', callerPays: '92.00' }
    const oA = await order({ due: '92.00', received: '92.00', transport: await voucher(big, { grantId: 'gr_A' }), pricing })
    expect(outcome(await decide(e, oA, '100.00', '92.00'))).toBe('pay')
    const oB = await order({ due: '92.00', received: '92.00', transport: await voucher(big, { grantId: 'gr_B', replacesGrantId: 'gr_A' }), pricing })
    expect(outcome(await decide(e, oB, '100.00', '92.00'))).toBe('OCCUPIED')
  })
  it('after A is released (definitely not charged), B may reserve; A stays consumed', async () => {
    const { storage } = racyStorage()
    await doReserve(storage, A())
    expect((await doRelease(storage, ev('gr_A', 'gr_A:1'))).released).toBe(true)
    expect((await doReserve(storage, B())).ok).toBe(true)
    expect(await doReserve(storage, A())).toEqual({ ok: false, reason: 'ALREADY_USED' })
  })
  it('the per-order cap counts the order cumulative live reservations', async () => {
    const { m, storage } = racyStorage()
    await doReserve(storage, A())
    expect(m.get('rs:ordersum:io_100')).toBe('10000000')
    await doRelease(storage, ev('gr_A', 'gr_A:1'))
    expect(m.get('rs:ordersum:io_100')).toBe('0')
    // a pre-existing live sum on the order (e.g. from a release that failed) blocks a new grant over the cap
    m.set('rs:ordersum:io_100', '5000000')
    expect(await doReserve(storage, B())).toEqual({ ok: false, reason: 'PER_ORDER_CAP' })
  })
})

describe('config parser', () => {
  it('accepts the documented shape and rejects every malformed variant', () => {
    expect(parseSubsidyConfig(subsidyConfig())?.perOrderCapAtomic).toBe(2_000_000n)
    for (const bad of [
      undefined, '', 'null', '[]', subsidyConfig({ env: 'production' }), subsidyConfig({ keys: { [TEST_KID]: TEST_PUB_HEX.toUpperCase() } }),
      subsidyConfig({ revokedKids: 'x' }), subsidyConfig({ dailyCapAtomic: 2 }), subsidyConfig({ totalCapAtomic: '01' }),
      subsidyConfig({ perOrderCapAtomic: '-1' }), subsidyConfig({ amountRule: undefined }),
    ]) {
      expect(parseSubsidyConfig(bad)).toBeNull()
    }
  })
})

describe('round 5: the release route requires the signer\'s terminal proof', () => {
  const base = () => ({
    grantId: 'gr_p', executionId: 'gr_p:1', amountAtomic: '2000000', dayUtc: '2026-12-16', binding: 'b',
    creditId: 'cr_p', intentsOrderId: 'io_p', upstreamRef: 'pl_p', perOrderCapAtomic: '2000000', dailyCapAtomic: '2000000', totalCapAtomic: '2000000',
  })
  it.each([
    ['no evidence', { grantId: 'gr_p', executionId: 'gr_p:1' }],
    ['free-text reason only', { grantId: 'gr_p', executionId: 'gr_p:1', reason: 'paying save failed' }],
    ['state signing', { grantId: 'gr_p', executionId: 'gr_p:1', evidence: { source: 'signer_cancel_or_read', state: 'signing', answer: { executionId: 'gr_p:1', state: 'signing', signed: false } } }],
    ['answer for another execution', { grantId: 'gr_p', executionId: 'gr_p:1', evidence: { source: 'signer_cancel_or_read', state: 'fenced', answer: { executionId: 'gr_p:2', state: 'fenced', signed: false } } }],
    ['answer state differs', { grantId: 'gr_p', executionId: 'gr_p:1', evidence: { source: 'signer_cancel_or_read', state: 'fenced', answer: { executionId: 'gr_p:1', state: 'signing', signed: false } } }],
    ['answer signed not false', { grantId: 'gr_p', executionId: 'gr_p:1', evidence: { source: 'signer_cancel_or_read', state: 'fenced', answer: { executionId: 'gr_p:1', state: 'fenced' } } }],
    ['wrong source', { grantId: 'gr_p', executionId: 'gr_p:1', evidence: { source: 'pay_invoice', state: 'fenced', answer: { executionId: 'gr_p:1', state: 'fenced', signed: false } } }],
  ] as const)('%s => refused, reservation kept', async (_n, body) => {
    const { m, storage } = racyStorage()
    await doReserve(storage, base())
    expect(await doRelease(storage, body)).toEqual({ ok: false, released: false, reason: 'NO_TERMINAL_PROOF' })
    expect(m.get('rs:total')).toBe('2000000')
  })
  it('a signed grant is never released, even with proof', async () => {
    const { storage } = racyStorage()
    await doReserve(storage, base())
    const { doMarkSigned } = await import('../src/referral/subsidy-reservation')
    await doMarkSigned(storage, { grantId: 'gr_p', executionId: 'gr_p:1' })
    expect(await doRelease(storage, ev('gr_p', 'gr_p:1'))).toEqual({ ok: false, released: false, reason: 'SIGNED' })
  })
})

describe('decision 1: the three referral members and their HMAC binding', () => {
  const base = async (metaOver: (m: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>) => {
    const o = await order({ due: '8.30', received: '8.30', transport: await voucher(EX) })
    return { ...o, metadata: await metaOver({ ...(o.metadata as any) }) }
  }
  it('all three bound members => pay', async () => {
    expect(outcome(await decide(env(), await base((m) => m), '10.00', '8.30'))).toBe('pay')
  })
  it('marker object for another grant => MARKER_MISMATCH (binding recomputed so only the marker differs)', async () => {
    const o = await base(async (m) => ({ ...m, ...(await referralMeta(m.referralVoucher, PL, { marker: { v: '1', grantId: 'gr_other', kid: TEST_KID } })) }))
    expect(outcome(await decide(env(), o, '10.00', '8.30'))).toBe('MARKER_MISMATCH')
  })
  it('marker object with another kid => MARKER_MISMATCH', async () => {
    const o = await base(async (m) => ({ ...m, ...(await referralMeta(m.referralVoucher, PL, { marker: { v: '1', grantId: 'gr_router_test_1', kid: 'other' } })) }))
    expect(outcome(await decide(env(), o, '10.00', '8.30'))).toBe('MARKER_MISMATCH')
  })
  it('a member changed after binding (client-written) => REFERRAL_BINDING_INVALID', async () => {
    expect(outcome(await decide(env(), await base((m) => ({ ...m, referralGiftCreditAtomic: '2000000 ' })), '10.00', '8.30'))).toBe('MARKER_MALFORMED')
    expect(outcome(await decide(env(), await base((m) => ({ ...m, referralSubsidy: { v: '1', grantId: 'x', kid: 'y' } })), '10.00', '8.30'))).toBe('REFERRAL_BINDING_INVALID')
    expect(outcome(await decide(env(), await base((m) => ({ ...m, referralBinding: '0'.repeat(64) })), '10.00', '8.30'))).toBe('REFERRAL_BINDING_INVALID')
    expect(outcome(await decide(env(), await base((m) => { const c = { ...m }; delete c.referralBinding; return c }), '10.00', '8.30'))).toBe('REFERRAL_BINDING_INVALID')
  })
  it('binding made with another secret, or no admin secret configured => refused', async () => {
    const o = await base(async (m) => ({ ...m, ...(await referralMeta(m.referralVoucher, PL, { secret: 'attacker' })) }))
    expect(outcome(await decide(env(), o, '10.00', '8.30'))).toBe('REFERRAL_BINDING_INVALID')
    expect(outcome(await decide(env({ PAYINVOICE_ADMIN_SECRET: undefined }), await base((m) => m), '10.00', '8.30'))).toBe('CONFIG_MISSING')
  })
  it('any one or two of the three members => refused (marked but incomplete)', async () => {
    const drop = (...ks: string[]) => (m: Record<string, unknown>) => { const c = { ...m }; for (const k of ks) delete c[k]; return c }
    for (const [ks, code] of [
      [['referralVoucher'], 'MARKER_WITHOUT_VOUCHER'],
      [['referralSubsidy'], 'VOUCHER_WITHOUT_MARKER'],
      [['referralGiftCreditAtomic'], 'VOUCHER_WITHOUT_MARKER'],
      [['referralVoucher', 'referralSubsidy'], 'MARKER_WITHOUT_VOUCHER'],
      [['referralVoucher', 'referralGiftCreditAtomic'], 'MARKER_WITHOUT_VOUCHER'],
      [['referralSubsidy', 'referralGiftCreditAtomic'], 'VOUCHER_WITHOUT_MARKER'],
    ] as const) {
      expect(outcome(await decide(env(), await base(drop(...ks)), '10.00', '8.30')), ks.join('+')).toBe(code)
    }
  })
})

describe('decision 2: replace commit in the Durable Object (default bound 2)', () => {
  it('two replacements commit, the third is refused and listed once; a non-linking entry is refused', async () => {
    const { doReplaceCommit, doReadListed } = await import('../src/referral/subsidy-reservation')
    const m = new Map<string, unknown>()
    const tick = () => new Promise((r) => setImmediate(r))
    const txn = { get: async (k: string) => { await tick(); return m.get(k) }, put: async (k: string, v: unknown) => { await tick(); m.set(k, v) }, delete: async (k: string) => m.delete(k) }
    const storage: any = { transaction: async (fn: any) => fn(txn), list: async ({ prefix }: any) => new Map([...m].filter(([k]) => k.startsWith(prefix))), get: async (k: string) => m.get(k) }
    const reserveAndRelease = async (g: string) => {
      await doReserve(storage, req({ grantId: g, executionId: `${g}:1`, creditId: 'cr_o', intentsOrderId: 'io_o', upstreamRef: 'pl_o', dailyCapAtomic: '100000000' }))
      expect((await doRelease(storage, ev(g, `${g}:1`))).released).toBe(true)
    }
    const commit = (old: string, neu: string, replaces = old) =>
      doReplaceCommit(storage, { intentsOrderId: 'io_o', oldGrantId: old, plId: 'pl_o', entry: { grantId: neu, replacesGrantId: replaces }, gateHolder: null, maxReplacements: 2 })
    const done = (neu: string) => (storage.transaction(async (t: any) => {
      const c = await t.get('rs:clear:io_o'); await t.put('rs:clear:io_o', { ...c, status: 'done', newGrantId: neu })
    }))
    await reserveAndRelease('gA')
    expect(await commit('gA', 'gB', 'gX')).toMatchObject({ ok: false, reason: 'CHAIN_LINK_MISMATCH' })
    expect(await commit('gA', 'gB')).toMatchObject({ ok: true })
    expect(await commit('gA', 'gB')).toMatchObject({ ok: true, replay: true })
    await done('gB')
    await reserveAndRelease('gB')
    expect(await commit('gB', 'gC')).toMatchObject({ ok: true })
    await done('gC')
    await reserveAndRelease('gC')
    expect(await commit('gC', 'gD')).toMatchObject({ ok: false, reason: 'MAX_REPLACEMENTS' })
    expect(await commit('gC', 'gD')).toMatchObject({ ok: false, reason: 'MAX_REPLACEMENTS' })
    expect(await doReadListed(storage)).toMatchObject({ count: 1, orders: [{ intentsOrderId: 'io_o', reason: 'MAX_REPLACEMENTS' }] })
    // an unproven old grant is refused
    await doReserve(storage, req({ grantId: 'gZ', executionId: 'gZ:1', creditId: 'cr_z', intentsOrderId: 'io_z', upstreamRef: 'pl_z' }))
    expect(await doReplaceCommit(storage, { intentsOrderId: 'io_z', oldGrantId: 'gZ', plId: 'pl_z', entry: { grantId: 'gY', replacesGrantId: 'gZ' }, gateHolder: null, maxReplacements: 2 }))
      .toMatchObject({ ok: false, reason: 'OLD_GRANT_NOT_PROVEN' })
  })
})

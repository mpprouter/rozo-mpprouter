/**
 * ROZO Referral B3: the Router <-> signer (pay-invoice) contract.
 *
 * tests/fixtures/signer-pay-invoice-contract.json is copied from the signer
 * at rozoskills/shawn-local-skills commit b02a7e0 (see its `source`). A rename
 * on either side must fail here: the Router's outgoing body is built by the
 * production function payInvoiceRequestBody and compared field by field.
 *
 * Also: the signer response table (the internal integration notes
 * section 6), one test per row, through classifySignerOutcome.
 */

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { payInvoiceCaptured, payInvoiceRequestBody } from '../src/routes/webhook'
import { SUBSIDY_METADATA_KEY, SUBSIDY_PRICING_MARKER_KEY } from '../src/referral/subsidy-gate'
import { cancelOrReadRequestBody, classifyCancelOrRead, classifySignerOutcome, parseCancelOrRead } from '../src/referral/signer-outcome'
import { signVoucher, testExecTokenSource, voucherPayload } from './helpers/referral-voucher'

const C = JSON.parse(readFileSync(new URL('./fixtures/signer-pay-invoice-contract.json', import.meta.url), 'utf8'))
const PL = 'pl_contract1'
const T2 = '0x2000000000000000000000000000000000000002'
const ROZO = 'aaaaaaaa-0000-0000-0000-000000000001'

describe('pay-invoice request contract (signer b02a7e0)', () => {
  it('the fixture names the signer commit', () => {
    expect(C.source).toMatch(/e8f556b/)
  })

  it('a voucher order sends exactly the signer field names and values', async () => {
    const now = Math.floor(Date.now() / 1000)
    const voucher = await signVoucher(voucherPayload({
      plId: PL, intentsOrderId: PL, funder: T2, principal: '10.00', fee: '0.30', credit: '2.00', due: '8.30',
      issuedAt: now - 60, expiresAt: now + 1800,
    }))
    const token = await testExecTokenSource()({ grantId: 'gr_router_test_1', funder: T2, maxAtomic: '10000000' })
    const body = payInvoiceRequestBody(PL, undefined, T2, ROZO, undefined, undefined, { voucher, execToken: token })
    expect(Object.keys(body).sort()).toEqual([...C.requiredWith, C.voucherField, C.execTokenField].sort())
    expect(body.payment_id).toBe(PL)
    expect(body.expected_funder).toBe(T2)
    expect(body.rozo_payment_id).toBe(ROZO)
    expect(body[C.voucherField]).toEqual(voucher)
    expect(body[C.execTokenField]).toEqual(token)
    expect(Object.keys(body[C.voucherField] as object).sort()).toEqual([...C.transportMembers].sort())
    expect(Object.keys(body[C.execTokenField] as object).sort()).toEqual([...C.transportMembers].sort())
    for (const f of [...C.refusedFields, ...C.forbiddenWith]) expect(body, f).not.toHaveProperty(f)
    // The JSON that goes on the wire round-trips to the same object.
    expect(JSON.parse(JSON.stringify(body))).toEqual(body)
  })

  it('the order markers the signer reads are the ones the Router requires', () => {
    expect(SUBSIDY_METADATA_KEY).toBe(C.orderMarkers.voucher)
    expect(SUBSIDY_PRICING_MARKER_KEY).toBe(C.orderMarkers.credit)
  })

  it('a voucher never goes out without the tiered order path, or alongside forbidden fields', () => {
    const s = { voucher: {}, execToken: {} }
    expect(() => payInvoiceRequestBody(PL, undefined, undefined, ROZO, undefined, undefined, s)).toThrow()
    expect(() => payInvoiceRequestBody(PL, undefined, T2, undefined, undefined, undefined, s)).toThrow()
    expect(() => payInvoiceRequestBody(PL, undefined, T2, ROZO, 'tron_ton_alpha', undefined, s)).toThrow()
    expect(() => payInvoiceRequestBody(PL, undefined, T2, undefined, undefined, 'coupon', s)).toThrow()
  })

  it('subsidy_voucher_chain: present only for a replacement grant, superseded vouchers V0 first', () => {
    const v0 = { payload: { grantId: 'gA' }, signatureHex: 'a' }
    const v1 = { payload: { grantId: 'gB' }, signatureHex: 'b' }
    const eff = { payload: { grantId: 'gC' }, signatureHex: 'c' }
    const tok = { payload: {}, signatureHex: 't' }
    const none = payInvoiceRequestBody(PL, undefined, T2, ROZO, undefined, undefined, { voucher: eff, execToken: tok })
    expect(none).not.toHaveProperty(C.voucherChainField)
    const empty = payInvoiceRequestBody(PL, undefined, T2, ROZO, undefined, undefined, { voucher: eff, execToken: tok, chain: [] })
    expect(JSON.stringify(empty)).toBe(JSON.stringify(none))
    const withChain = payInvoiceRequestBody(PL, undefined, T2, ROZO, undefined, undefined, { voucher: eff, execToken: tok, chain: [v0, v1] })
    expect(withChain[C.voucherChainField]).toEqual([v0, v1])
  })

  it('the chain invariant list and bound match the signer (e8f556b)', async () => {
    const { CHAIN_INVARIANT_FIELDS, MAX_SUPERSEDED, chainInvariantMismatch } = await import('../src/referral/subsidy-gate')
    expect([...CHAIN_INVARIANT_FIELDS]).toEqual(C.chainInvariantFields)
    expect(MAX_SUPERSEDED).toBe(C.maxChain)
    const base = Object.fromEntries(C.chainInvariantFields.map((f: string) => [f, 'x']))
    expect(chainInvariantMismatch(base, { ...base, upstreamRef: 'other' })).toBeNull()
    for (const f of C.chainInvariantFields) expect(chainInvariantMismatch(base, { ...base, [f]: 'y' })).toBe(f)
    const { parseSubsidyConfig } = await import('../src/referral/subsidy-config')
    const { subsidyConfig } = await import('./helpers/referral-voucher')
    expect(parseSubsidyConfig(subsidyConfig({ maxReplacements: 2 }))).not.toBeNull()
    expect(parseSubsidyConfig(subsidyConfig({ maxReplacements: 3 }))).toBeNull()
  })

  it('plain bodies are unchanged (no subsidy fields)', () => {
    expect(payInvoiceRequestBody(PL)).toEqual({ payment_id: PL })
    expect(payInvoiceRequestBody(PL, undefined, T2, ROZO)).toEqual({ payment_id: PL, expected_funder: T2, rozo_payment_id: ROZO })
  })
})

// ── Signer response table (doc section 6), one test per row ────────────────

const ROWS: Array<[string, number, unknown, 'signed' | 'definitely_not_signed' | 'unknown']> = [
  ['200 captured', 200, { success: true, coinbase: { captured: true } }, 'signed'],
  ['200 v3 CAPTURE_SUCCEEDED', 200, { success: false, coinbase: { session: { status: 'PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED' } } }, 'signed'],
  ['200 v1 link used up', 200, { coinbase: { link: { usageCount: 1, maxUsage: 1 } } }, 'signed'],
  ['200 submitted, capture pending', 200, { success: false, coinbase: { captured: false, session: { status: 'PAYMENT_SESSION_STATUS_CAPTURE_PENDING' } } }, 'unknown'],
  ['200 with a refusal body', 200, { error: 'refused', code: 'SUBSIDY_VOUCHER_REFUSED', signed: false }, 'unknown'],
  ['200 unparseable body', 200, { raw: '<html>' }, 'unknown'],
  ['200 null body', 200, null, 'unknown'],
  ['400 SUBSIDY_PATH_UNSUPPORTED', 400, { code: 'SUBSIDY_PATH_UNSUPPORTED', signed: false }, 'unknown'],
  ['403 SUBSIDY_SIGN_DISABLED', 403, { code: 'SUBSIDY_SIGN_DISABLED', signed: false }, 'unknown'],
  ['409 SUBSIDY_BINDING_MISMATCH', 409, { code: 'SUBSIDY_BINDING_MISMATCH', signed: false }, 'unknown'],
  ['409 SUBSIDY_ORDER_PRICING', 409, { code: 'SUBSIDY_ORDER_PRICING', signed: false }, 'unknown'],
  ['409 SUBSIDY_MARKER_MISMATCH', 409, { code: 'SUBSIDY_MARKER_MISMATCH', signed: false }, 'unknown'],
  ['409 SUBSIDY_UNDERPAID', 409, { code: 'SUBSIDY_UNDERPAID', signed: false }, 'unknown'],
  ['409 SUBSIDY_AMOUNT (amount rule)', 409, { code: 'SUBSIDY_AMOUNT', signed: false }, 'unknown'],
  ['409 SUBSIDY_REQUIRED (marked order, no voucher; noVoucherMarkerGate)', 409, { code: 'SUBSIDY_REQUIRED', signed: false }, 'unknown'],
  ['409 funder_tier_mismatch', 409, { code: 'funder_tier_mismatch', signed: false }, 'unknown'],
  ['409 ORDER_NOT_PAID_OUT', 409, { code: 'ORDER_NOT_PAID_OUT', signed: false }, 'unknown'],
  ['409 ALPHA_ORDER_NOT_PAID_OUT', 409, { code: 'ALPHA_ORDER_NOT_PAID_OUT', signed: false }, 'unknown'],
  ['422 SUBSIDY_VOUCHER_REFUSED', 422, { code: 'SUBSIDY_VOUCHER_REFUSED', signed: false }, 'unknown'],
  ['422 SUBSIDY_AMOUNT_IDENTITY', 422, { code: 'SUBSIDY_AMOUNT_IDENTITY', signed: false }, 'unknown'],
  ['422 SUBSIDY_EXEC_TOKEN_REFUSED', 422, { code: 'SUBSIDY_EXEC_TOKEN_REFUSED', signed: false }, 'unknown'],
  ['429 SUBSIDY_DAILY_CAP (pre-check)', 429, { code: 'SUBSIDY_DAILY_CAP', signed: false }, 'unknown'],
  ['429 SUBSIDY_TOTAL_CAP (pre-check)', 429, { code: 'SUBSIDY_TOTAL_CAP', signed: false }, 'unknown'],
  ['503 SUBSIDY_CONFIG', 503, { code: 'SUBSIDY_CONFIG', signed: false }, 'unknown'],
  ['503 SUBSIDY_AMOUNT (destination / received unreadable)', 503, { code: 'SUBSIDY_AMOUNT', signed: false }, 'unknown'],
  ['503 ORDER_UNREADABLE', 503, { code: 'ORDER_UNREADABLE', signed: false }, 'unknown'],
  ['503 ALPHA_ORDER_UNREADABLE', 503, { code: 'ALPHA_ORDER_UNREADABLE', signed: false }, 'unknown'],
  ['502 COINBASE_PAYMENT_UNREADABLE', 502, { code: 'COINBASE_PAYMENT_UNREADABLE', signed: false }, 'unknown'],
  ['500 SUBSIDY_AMOUNT (guard)', 500, { code: 'SUBSIDY_AMOUNT', signed: false }, 'unknown'],
  ['500 SUBSIDY_FUNDER (guard)', 500, { code: 'SUBSIDY_FUNDER', signed: false }, 'unknown'],
  ['500 SUBSIDY_OPERATION (guard)', 500, { code: 'SUBSIDY_OPERATION', signed: false }, 'unknown'],
  ['500 SUBSIDY_STORE_ERROR (begin failed)', 500, { code: 'SUBSIDY_STORE_ERROR', signed: false }, 'unknown'],
  ['500 SUBSIDY_PER_ORDER_CAP (begin)', 500, { code: 'SUBSIDY_PER_ORDER_CAP', signed: false }, 'unknown'],
  ['500 SUBSIDY_DAILY_CAP (begin)', 500, { code: 'SUBSIDY_DAILY_CAP', signed: false }, 'unknown'],
  ['500 SUBSIDY_TOTAL_CAP (begin)', 500, { code: 'SUBSIDY_TOTAL_CAP', signed: false }, 'unknown'],
  ['500 SUBSIDY_EXECUTION_EXISTS', 500, { code: 'SUBSIDY_EXECUTION_EXISTS', signed: false }, 'unknown'],
  ['500 SUBSIDY_ALREADY_USED', 500, { code: 'SUBSIDY_ALREADY_USED', signed: false }, 'unknown'],
  ['500 SUBSIDY_CREDIT_IN_USE', 500, { code: 'SUBSIDY_CREDIT_IN_USE', signed: false }, 'unknown'],
  ['500 SUBSIDY_ORDER_IN_USE', 500, { code: 'SUBSIDY_ORDER_IN_USE', signed: false }, 'unknown'],
  ['500 SUBSIDY_UPSTREAM_IN_USE', 500, { code: 'SUBSIDY_UPSTREAM_IN_USE', signed: false }, 'unknown'],
  ['500 other tier-guard / KMS refusal (signed:false)', 500, { code: 'KMS_TIMEOUT', signed: false }, 'unknown'],
  ['500 coinbase pay failed (no signed field, KMS_SIGN_FAILED etc.)', 500, { error: 'coinbase pay failed (admin mode): x' }, 'unknown'],
  ['503 SUBSIDY_STORE_ERROR (cancel-or-read path)', 503, { code: 'SUBSIDY_STORE_ERROR', signed: false }, 'unknown'],
  ['403 without code (admin-only)', 403, { error: 'subsidy_cancel_or_read is admin-only', signed: false }, 'unknown'],
  ['4xx without signed:false', 409, { code: 'SUBSIDY_BINDING_MISMATCH' }, 'unknown'],
  ['signed:false but code on another status', 418, { code: 'SUBSIDY_VOUCHER_REFUSED', signed: false }, 'unknown'],
  ['transport error / timeout (status 0)', 0, { error: 'fetch threw' }, 'unknown'],
  ['gateway 502 without body', 502, { raw: 'bad gateway' }, 'unknown'],
  ['unparsed body', 500, null, 'unknown'],
]

describe('signer response table (doc section 6): only a 2xx that proves capture is signed; everything else unknown', () => {
  it.each(ROWS)('pay-invoice %s => class', (_n, status, body, want) => {
    expect(classifySignerOutcome({ ok: status >= 200 && status < 300, status, body }, payInvoiceCaptured)).toBe(want)
  })
})

// ── Cancel-or-read: the only outcome authority (fixture from signer b02a7e0) ──

const COR = JSON.parse(readFileSync(new URL('./fixtures/signer-cancel-or-read.json', import.meta.url), 'utf8'))

describe('cancel-or-read contract and classification', () => {
  it('request body uses the signer field name', () => {
    expect(cancelOrReadRequestBody('gr_test:1')).toEqual(COR.request)
  })
  it.each(COR.responses.map((r: any) => [r.name, r] as const))('cancel-or-read %s', (_n, r: any) => {
    const parsed = parseCancelOrRead(r.status, r.body, 'gr_test:1')
    expect(parsed.ok ? parsed.state : null).toBe(r.state)
    const want = r.state === 'fenced' || r.state === 'refused' ? 'definitely_not_signed' : r.state === 'signed' ? 'signed' : 'unknown'
    expect(classifyCancelOrRead(parsed)).toBe(want)
  })
  it('the fixture is the signer dfe4eaa shape', () => {
    expect(COR.source).toMatch(/dfe4eaa/)
  })
})

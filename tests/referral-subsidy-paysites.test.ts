/**
 * ROZO Referral B3, item 2 of round 3: every place in this repo that calls
 * pay-invoice, and the guarantee that an order carrying a referral marker
 * (metadata.referralSubsidy or metadata.referralGiftCreditAtomic) is never
 * paid through a request that is not the voucher path. Table:
 * the internal integration notes section 7 (rows S1 to S8).
 *
 * The completeness test fails when a new pay-invoice call site appears that
 * is not in PAY_SITES.
 */

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { verifyCoinbaseOrderBinding } from '../src/routes/webhook'
import { orderCarriesReferralMarker } from '../src/referral/subsidy-gate'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'
import { boundCoinbaseLink, boundRozoOrder } from './helpers/coinbase-binding'

const SRC = new URL('../src/', import.meta.url).pathname
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8')

// Every call that sends a pay-invoice request (pattern -> count per file).
const CALL_RE = /callAgentApiPayInvoice\(|callBitrefillPayInvoice\(|callStripePayInvoice\(|fetch\('https:\/\/agentapi\.rozo\.ai\/pay-invoice'|fetch\(AGENTAPI_PAY_INVOICE_URL|fetch\(BITREFILL_PAY_INVOICE_URL/g

// file -> number of matches (definitions included), with the table row(s).
const PAY_SITES: Record<string, { count: number; rows: string }> = {
  'routes/webhook.ts': { count: 3, rows: 'S1 settle send (+ definition and its fetch)' },
  'routes/coinbase-approved-repay.ts': { count: 1, rows: 'S2 approved-repay' },
  'routes/coupon.ts': { count: 2, rows: 'S3 coupon and makewhole (Coinbase + Stripe)' },
  'routes/upi-invoice.ts': { count: 3, rows: 'S4 UPI (Coinbase executor, verified funding, Stripe)' },
  'routes/stripe-fulfillment.ts': { count: 2, rows: 'S5 Stripe settle (+ definition)' },
  'routes/bitrefill-settle.ts': { count: 4, rows: 'S6 Bitrefill settle (+ definition, its fetch, retry)' },
  'routes/pay-invoice-admin.ts': { count: 1, rows: 'S7 admin manual pay' },
}

function walk(dir: string): string[] {
  const out: string[] = []
  for (const f of readdirSync(dir)) {
    const p = join(dir, f)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else if (p.endsWith('.ts') && !p.endsWith('.test.ts')) out.push(p)
  }
  return out
}

describe('pay-invoice call sites: completeness', () => {
  it('every pay-invoice call site in src is in the table (a new one fails here)', () => {
    const found: Record<string, number> = {}
    for (const p of walk(SRC)) {
      const n = (readFileSync(p, 'utf8').match(CALL_RE) ?? []).length
      if (n > 0) found[p.slice(SRC.length)] = n
    }
    expect(found).toEqual(Object.fromEntries(Object.entries(PAY_SITES).map(([k, v]) => [k, v.count])))
  })
})

describe('pay-invoice call sites: marked orders never paid outside the voucher path', () => {
  const before = (file: string, guard: string, call: string) => {
    const s = read(file)
    const g = s.indexOf(guard)
    const c = s.indexOf(call, g)
    expect(g, `${file}: ${guard}`).toBeGreaterThanOrEqual(0)
    expect(c, `${file}: ${call} after ${guard}`).toBeGreaterThan(g)
  }

  it('S1 settle: the binding decision (voucher-or-refuse) runs before the send', () => {
    before('routes/webhook.ts', 'const binding = await verifyCoinbaseOrderBinding(env, {', 'const send = () => callAgentApiPayInvoice(')
    // inside the binding: the referral decision precedes the amount comparison
    before('routes/webhook.ts', 'const sub = await referralSubsidyDecision(', 'if (invoiceAtomic > orderDestinationAtomic) {')
  })

  it('S2 approved-repay: the binding (no opt-in => any marker refused) runs before its pay call', () => {
    before('routes/coinbase-approved-repay.ts', 'verifyCoinbaseOrderBinding(', 'pay = await callAgentApiPayInvoice(')
    expect(read('routes/coinbase-approved-repay.ts')).not.toMatch(/allowReferralSubsidy/)
  })

  it('S3 coupon / makewhole and S4 UPI: no intents order in the request (never reached with an order)', () => {
    for (const f of ['routes/coupon.ts', 'routes/upi-invoice.ts']) {
      expect(read(f), f).not.toMatch(/rozoPaymentId|rozo_payment_id/)
    }
  })

  it('S5 Stripe settle: the marker refusal runs before the Stripe pay call (tiers on)', () => {
    before('routes/stripe-fulfillment.ts', 'if (orderCarriesReferralMarker(order)) {', 'payResult = await callStripePayInvoice(env, {')
  })

  it('S6 Bitrefill settle: the marker refusal runs before the Bitrefill pay call', () => {
    before('routes/bitrefill-settle.ts', 'orderCarriesReferralMarker(check.order)', 'let result = await callBitrefillPayInvoice(env, payload)')
  })

  it('S7 admin manual pay: every order of the invoice is read (fail closed) and a marker refuses before the call', () => {
    before('routes/pay-invoice-admin.ts', 'if (orders.some((o) => orderCarriesReferralMarker(o))) return REFERRAL_MARKER_REFUSAL', "upstream = await fetch('https://agentapi.rozo.ai/pay-invoice'")
    before('routes/pay-invoice-admin.ts', 'if (celoRefusal === REFERRAL_MARKER_REFUSAL) {', "upstream = await fetch('https://agentapi.rozo.ai/pay-invoice'")
  })

  it('S8 re-drives (Celo retry, sweep, XMR, TRON/TON alpha) never call pay-invoice directly', () => {
    for (const f of ['routes/celo-retry-run.ts', 'routes/coinbase-sweep.ts', 'routes/xmr-beta.ts', 'routes/xmr-beta-watch.ts', 'routes/tron-ton-alpha.ts']) {
      expect(read(f).match(CALL_RE), f).toBeNull()
    }
  })

  it('orderCarriesReferralMarker: either marker in any form; neither => false', () => {
    expect(orderCarriesReferralMarker({ metadata: { referralSubsidy: null } })).toBe(true)
    expect(orderCarriesReferralMarker({ metadata: { referralGiftCreditAtomic: '1' } })).toBe(true)
    expect(orderCarriesReferralMarker({ metadata: '{"referralGiftCreditAtomic": x' })).toBe(true)
    expect(orderCarriesReferralMarker({ metadata: { original: '10.00', serviceFee: '0.30', callerPays: '9.00' } })).toBe(false)
    expect(orderCarriesReferralMarker({})).toBe(false)
  })
})

// S2 through the real binding call (no opt-in), marker only and voucher+marker.
describe('S2 approved-repay binding refuses marked orders (flag on and off)', () => {
  const PL = 'pl_paysites1'
  const ROZO = 'cccccccc-3333-4444-5555-666666666666'
  beforeEach(() => vi.spyOn(console, 'log').mockImplementation(() => {}))
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })
  it.each([
    ['marker only, destination covers invoice', { referralGiftCreditAtomic: '200000' }, 'true', 'SUBSIDY_NOT_ON_THIS_PATH'],
    ['marker only, flag off', { referralGiftCreditAtomic: '200000' }, 'false', 'SUBSIDY_DISABLED'],
    ['voucher field only', { referralSubsidy: { payload: {}, signatureHex: '' } }, 'true', 'SUBSIDY_NOT_ON_THIS_PATH'],
  ] as const)('%s', async (_n, meta, flag, code) => {
    const order = boundRozoOrder(ROZO, PL, { destination: { amount: '10.30', chainId: '8453' }, metadata: meta })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.includes('payments.coinbase.com/next-api/')) return Response.json(boundCoinbaseLink(PL, '10.00'))
      if (url.includes('intentapiv4.rozo.ai')) return Response.json(order)
      return new Response('nope', { status: 404 })
    }))
    const env = { ATOMIC_STORE: makeAtomicStoreMock(), REFERRAL_SUBSIDY_PAY_ENABLED: flag, ROZO_INTENTS_API_KEY: 'k' } as any
    const r = await verifyCoinbaseOrderBinding(env, { plId: PL, rozoPaymentId: ROZO, eventType: 'payment_payout_completed', eventAppId: null }, { retryDelaysMs: [] })
    expect(r).toMatchObject({ ok: false, terminal: true, reason: `referral subsidy refused: ${code}` })
  })
})

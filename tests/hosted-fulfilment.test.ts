// Plan one fulfilment with simulated funds only. No real payout exists.
import { describe, expect, it } from 'vitest'
import {
  beginCollection, buyerStatus, confirmMerchant, expireUnfunded, MERCHANT_CONFIRM_GRACE_MS, openOrder, payMerchant, recordPayin,
  type FulfilmentDeps, type FulfilmentOrder,
} from '../src/routes/hosted-fulfilment'
import { buildHostedQuote, PAYOUT_WINDOW_MS, type QuoteConfig, type VerifiedHostedInvoice } from '../src/routes/hosted-quote'
import { memoryStore, simulatedPayout, type SimOutcome } from './helpers/hosted-fulfilment-sim'

const PAYEE = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'
const OTHER = 'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3'
const NOW = Date.parse('2026-12-02T00:00:00Z')
const DEADLINE = NOW + 15 * 60_000
const TARGET = { provider: 'btcpay', url: 'fixture' }
const DUE = 1767n // sats, payout amount
const TOTAL = 2067n // sats, buyer total: due + simulated cost 200 + test fee 100

const facts = (over: Partial<VerifiedHostedInvoice> = {}): VerifiedHostedInvoice => ({
  provider: 'btcpay', trusted: true, state: 'unpaid', payee: PAYEE, asset: 'BTC', network: 'Bitcoin',
  amountDue: '0.00001767', merchantAmount: { amount: '1.00', currency: 'USD' },
  gatewayFeeIncluded: { amount: '0.00000101', currency: 'BTC' }, deadline: new Date(DEADLINE).toISOString(), ...over,
})

function setup(outcome: SimOutcome = 'sent', enabled = true) {
  const clock = { t: NOW }
  const sim = simulatedPayout(outcome)
  let merchant: VerifiedHostedInvoice | null = facts()
  const store = memoryStore()
  const deps: FulfilmentDeps = {
    enabled, store, payout: sim.adapter, now: () => clock.t, payoutTimeoutMs: 20,
    readInvoice: async () => merchant,
  }
  const config: QuoteConfig = { fulfilmentEnabled: true, serviceFee: { amount: '0.00000100', currency: 'BTC' }, payout: sim.adapter }
  const quote = buildHostedQuote(facts(), config, clock.t)
  const open = async () => {
    expect((await openOrder(deps, 'o1', TARGET, facts(), quote)).ok).toBe(true)
    expect((await beginCollection(deps, 'o1')).order?.state).toBe('awaiting_payment')
  }
  const state = async () => (store.data.get('hosted-order:o1') as FulfilmentOrder | undefined)?.state
  return { clock, sim, deps, store, quote, open, state, setMerchant: (m: VerifiedHostedInvoice | null) => { merchant = m } }
}
const pay = (deps: FulfilmentDeps, amountAtomic: bigint, eventId = 'e1') => recordPayin(deps, 'o1', { eventId, currency: 'BTC', amountAtomic })

describe('plan one fulfilment (simulated funds)', () => {
  it('exact full payment: rechecks, pays the exact amount once, fulfils after merchant confirmation', async () => {
    const t = setup()
    expect(t.quote.buyerTotal).toEqual({ amount: '0.00002067', currency: 'BTC' })
    await t.open()
    expect((await pay(t.deps, TOTAL)).order?.state).toBe('paid_in')
    expect((await payMerchant(t.deps, 'o1')).order?.state).toBe('payout_sent')
    expect(t.sim.calls).toEqual([{ orderId: 'o1', payee: PAYEE, amountAtomic: DUE }])
    t.setMerchant(facts({ state: 'confirming' }))
    expect((await confirmMerchant(t.deps, 'o1')).code).toBe('AWAITING_MERCHANT')
    t.setMerchant(facts({ state: 'paid' }))
    expect((await confirmMerchant(t.deps, 'o1')).order?.state).toBe('fulfilled')
  })

  it('underpaid by one atomic unit: no adapter call', async () => {
    const t = setup()
    await t.open()
    expect((await pay(t.deps, TOTAL - 1n)).order).toMatchObject({ state: 'underpaid', receivedAtomic: (TOTAL - 1n).toString() })
    expect((await payMerchant(t.deps, 'o1')).ok).toBe(false)
    expect(t.sim.calls).toHaveLength(0)
    expect((await pay(t.deps, 1n, 'e2')).order?.state).toBe('paid_in')
  })

  it('overpaid: excess recorded separately, payout exact', async () => {
    const t = setup()
    await t.open()
    expect((await pay(t.deps, TOTAL + 500n)).order).toMatchObject({ state: 'overpaid_excess_recorded', receivedAtomic: TOTAL.toString(), excessAtomic: '500' })
    expect((await payMerchant(t.deps, 'o1')).order?.state).toBe('payout_sent')
    expect(t.sim.calls.map(c => c.amountAtomic)).toEqual([DUE])
    expect((await pay(t.deps, 7n, 'late')).order).toMatchObject({ state: 'payout_sent', excessAtomic: '507' })
  })

  it('duplicate pay-in callbacks, sequential and concurrent: one adapter call', async () => {
    const t = setup()
    await t.open()
    await pay(t.deps, TOTAL)
    expect((await pay(t.deps, TOTAL)).order).toMatchObject({ state: 'paid_in', receivedAtomic: TOTAL.toString(), excessAtomic: '0' })
    await Promise.all([pay(t.deps, TOTAL), pay(t.deps, TOTAL), pay(t.deps, TOTAL)])
    expect((await Promise.all([1, 2, 3, 4, 5].map(() => payMerchant(t.deps, 'o1')))).filter(r => r.ok)).toHaveLength(1)
    expect(await payMerchant(t.deps, 'o1')).toMatchObject({ ok: false, code: 'INVALID_STATE' })
    expect(t.sim.calls).toHaveLength(1)
  })

  it('concurrent distinct pay-ins are summed atomically', async () => {
    const t = setup()
    await t.open()
    await Promise.all([pay(t.deps, 1000n, 'a'), pay(t.deps, 1067n, 'b')])
    expect(await t.state()).toBe('paid_in')
  })

  it('near expiry at quote time: not collectable, no order', async () => {
    const t = setup()
    const late = buildHostedQuote(facts({ deadline: new Date(NOW + PAYOUT_WINDOW_MS + 60_000).toISOString() }),
      { fulfilmentEnabled: true, serviceFee: { amount: '0.00000100', currency: 'BTC' }, payout: t.sim.adapter }, NOW)
    expect(late).toMatchObject({ collectable: false, blockers: ['DEADLINE_TOO_CLOSE'] })
    expect(await openOrder(t.deps, 'o1', TARGET, facts(), late)).toEqual({ ok: false, code: 'NOT_COLLECTABLE' })
    expect(t.store.data.size).toBe(0)
  })

  it('near expiry after pay-in: refund locked, no payout', async () => {
    const t = setup()
    await t.open()
    await pay(t.deps, TOTAL)
    t.clock.t = DEADLINE - PAYOUT_WINDOW_MS + 1
    expect((await payMerchant(t.deps, 'o1')).order).toMatchObject({ state: 'refund_locked', reason: 'DEADLINE_TOO_CLOSE' })
    expect(t.sim.calls).toHaveLength(0)
    expect(buyerStatus('refund_locked').en).toMatch(/did not pay it/)
  })

  it('merchant shortened the deadline at recheck: no payout', async () => {
    const t = setup()
    await t.open()
    await pay(t.deps, TOTAL)
    t.setMerchant(facts({ deadline: new Date(NOW + PAYOUT_WINDOW_MS - 1).toISOString() }))
    expect((await payMerchant(t.deps, 'o1')).order?.state).toBe('refund_locked')
    expect(t.sim.calls).toHaveLength(0)
  })

  it.each(['paid', 'confirming', 'partially_paid'])('invoice already %s at recheck: no payout', async (state) => {
    const t = setup()
    await t.open()
    await pay(t.deps, TOTAL)
    t.setMerchant(facts({ state }))
    expect((await payMerchant(t.deps, 'o1')).order?.state).toBe('invoice_already_paid')
    expect(t.sim.calls).toHaveLength(0)
  })

  it.each([
    ['destination', { payee: OTHER }],
    ['amount', { amountDue: '0.00001768' }],
    ['network', { network: 'Lightning' }],
  ])('%s changed at recheck: manual review, no payout', async (_name, change) => {
    const t = setup()
    await t.open()
    await pay(t.deps, TOTAL)
    t.setMerchant(facts(change))
    expect((await payMerchant(t.deps, 'o1')).order).toMatchObject({ state: 'manual_review', reason: 'INVOICE_CHANGED' })
    expect(t.sim.calls).toHaveLength(0)
  })

  it('unreadable invoice at recheck: manual review, no payout', async () => {
    const t = setup()
    await t.open()
    await pay(t.deps, TOTAL)
    t.setMerchant(null)
    expect((await payMerchant(t.deps, 'o1')).order?.state).toBe('manual_review')
    expect(t.sim.calls).toHaveLength(0)
  })

  it.each(['unknown', 'throw', 'hang'] as const)('adapter %s: payout_unknown and never retried', async (outcome) => {
    const t = setup(outcome)
    await t.open()
    await pay(t.deps, TOTAL)
    expect((await payMerchant(t.deps, 'o1')).order?.state).toBe('payout_unknown')
    expect(await payMerchant(t.deps, 'o1')).toMatchObject({ ok: false, code: 'INVALID_STATE' })
    expect(await confirmMerchant(t.deps, 'o1')).toMatchObject({ ok: false, code: 'INVALID_STATE' })
    expect(t.sim.calls).toHaveLength(1)
  })

  it('merchant never confirms: never fulfilled, handed to operations after the grace period', async () => {
    const t = setup()
    await t.open()
    await pay(t.deps, TOTAL)
    await payMerchant(t.deps, 'o1')
    expect((await confirmMerchant(t.deps, 'o1')).code).toBe('AWAITING_MERCHANT')
    t.clock.t += MERCHANT_CONFIRM_GRACE_MS + 1
    expect((await confirmMerchant(t.deps, 'o1')).order?.state).toBe('manual_review')
    expect(await t.state()).not.toBe('fulfilled')
  })

  it('quote lapses: unfunded order expires, partly funded order is refund locked', async () => {
    const t = setup()
    await t.open()
    t.clock.t = DEADLINE
    expect((await expireUnfunded(t.deps, 'o1')).order?.state).toBe('expired_unpaid')
    const u = setup()
    await u.open()
    await pay(u.deps, 5n)
    u.clock.t = DEADLINE
    expect((await expireUnfunded(u.deps, 'o1')).order?.state).toBe('refund_locked')
    expect(t.sim.calls.length + u.sim.calls.length).toBe(0)
  })

  it('gate off: nothing is stored, no transitions past quote, zero adapter calls', async () => {
    const off = setup('sent', false)
    expect(await openOrder(off.deps, 'o1', TARGET, facts(), off.quote)).toEqual({ ok: false, code: 'FULFILMENT_DISABLED' })
    expect(off.store.data.size).toBe(0)
    const t = setup()
    expect((await openOrder(t.deps, 'o1', TARGET, facts(), t.quote)).ok).toBe(true)
    t.deps.enabled = false
    for (const step of [beginCollection(t.deps, 'o1'), pay(t.deps, TOTAL), payMerchant(t.deps, 'o1'), confirmMerchant(t.deps, 'o1'), expireUnfunded(t.deps, 'o1')]) {
      expect(await step).toEqual({ ok: false, code: 'FULFILMENT_DISABLED' })
    }
    expect(await t.state()).toBe('quoted')
    expect(t.sim.calls).toHaveLength(0)
  })

  it('no payout adapter: cannot open an order', async () => {
    const t = setup()
    t.deps.payout = null
    expect((await openOrder(t.deps, 'o1', TARGET, facts(), t.quote)).code).toBe('FULFILMENT_DISABLED')
  })
})

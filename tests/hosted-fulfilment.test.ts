// Plan one fulfilment with simulated funds only. No real payout exists.
import { describe, expect, it } from 'vitest'
import {
  beginCollection, buyerStatus, confirmMerchant, expireUnfunded, invoiceLockHash, MERCHANT_CONFIRM_GRACE_MS, openOrder, payMerchant,
  recordPayin, STALE_STEP_MS, sweepStale, type FulfilmentDeps, type FulfilmentOrder, type FulfilmentTarget,
} from '../src/routes/hosted-fulfilment'
import { PAYOUT_WINDOW_MS, type VerifiedHostedInvoice } from '../src/routes/hosted-quote'
import { memoryStore, simulatedPayout, type SimOutcome } from './helpers/hosted-fulfilment-sim'

const PAYEE = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'
const OTHER = 'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3'
const NOW = Date.parse('2026-12-02T00:00:00Z')
const DEADLINE = NOW + 15 * 60_000
const VALID_UNTIL = DEADLINE - PAYOUT_WINDOW_MS
const TARGET: FulfilmentTarget = { provider: 'btcpay', invoiceId: 'FakeInvoice123', url: 'https://btcpay.namecheap.com/invoice?id=FakeInvoice123' }
const DUE = 1767n // sats, payout amount
const TOTAL = 2067n // sats, buyer total: due + simulated cost 200 + test fee 100

const facts = (over: Partial<VerifiedHostedInvoice> = {}): VerifiedHostedInvoice => ({
  provider: 'btcpay', trusted: true, state: 'unpaid', payee: PAYEE, asset: 'BTC', network: 'Bitcoin',
  amountDue: '0.00001767', merchantAmount: { amount: '1.00', currency: 'USD' },
  gatewayFeeIncluded: { amount: '0.00000101', currency: 'BTC' }, deadline: new Date(DEADLINE).toISOString(), paidAmount: null, ...over,
})
const paidFacts = (over: Partial<VerifiedHostedInvoice> = {}) => facts({ state: 'paid', amountDue: '0', paidAmount: '0.00001767', ...over })

function setup(outcome: SimOutcome = 'sent', enabled = true, store: ReturnType<typeof memoryStore> = memoryStore()) {
  const clock = { t: NOW }
  const sim = simulatedPayout(outcome)
  let merchant: VerifiedHostedInvoice | null = facts()
  const deps: FulfilmentDeps = {
    enabled, store, payout: sim.adapter, serviceFee: { amount: '0.00000100', currency: 'BTC' },
    now: () => clock.t, payoutTimeoutMs: 20, readInvoice: async () => merchant,
  }
  const open = async (id = 'o1') => {
    const opened = await openOrder(deps, id, TARGET, facts())
    expect(opened.ok).toBe(true)
    expect((await beginCollection(deps, id)).order?.state).toBe('awaiting_payment')
    return opened
  }
  const get = (id = 'o1') => store.data.get('hosted-order:' + id) as FulfilmentOrder | undefined
  return { clock, sim, deps, store, open, get, setMerchant: (m: VerifiedHostedInvoice | null) => { merchant = m } }
}
const pay = (deps: FulfilmentDeps, amountAtomic: bigint, eventId = 'e1', id = 'o1') => recordPayin(deps, id, { eventId, currency: 'BTC', amountAtomic })

describe('plan one fulfilment (simulated funds)', () => {
  it('exact full payment: rechecks, pays the exact amount once, fulfils after merchant confirmation', async () => {
    const t = setup()
    expect((await t.open()).quote?.buyerTotal).toEqual({ amount: '0.00002067', currency: 'BTC' })
    expect((await pay(t.deps, TOTAL)).order?.state).toBe('paid_in')
    expect((await payMerchant(t.deps, 'o1')).order?.state).toBe('payout_sent')
    expect(t.sim.calls).toEqual([{ orderId: 'o1', payee: PAYEE, amountAtomic: DUE }])
    t.setMerchant(facts({ state: 'confirming' }))
    expect((await confirmMerchant(t.deps, 'o1')).code).toBe('AWAITING_MERCHANT')
    t.setMerchant(paidFacts())
    expect((await confirmMerchant(t.deps, 'o1')).order?.state).toBe('fulfilled')
  })

  it.each([
    ['asset', { asset: 'LBTC' }], ['network', { network: 'Lightning' }], ['payee', { payee: OTHER }],
    ['paid amount short', { paidAmount: '0.00001766' }], ['paid amount missing', { paidAmount: null }],
  ])('confirmation refuses a changed %s', async (_name, change) => {
    const t = setup()
    await t.open()
    await pay(t.deps, TOTAL)
    await payMerchant(t.deps, 'o1')
    t.setMerchant(paidFacts(change))
    expect((await confirmMerchant(t.deps, 'o1')).code).toBe('AWAITING_MERCHANT')
    expect(t.get()?.state).toBe('payout_sent')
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
    expect(t.get()?.state).toBe('paid_in')
  })

  it('two orders for the same merchant invoice racing: one payout, the other held for return', async () => {
    const t = setup()
    await t.open('o1')
    await t.open('o2')
    await Promise.all([pay(t.deps, TOTAL, 'a', 'o1'), pay(t.deps, TOTAL, 'b', 'o2')])
    const results = await Promise.all([payMerchant(t.deps, 'o1'), payMerchant(t.deps, 'o2')])
    expect(t.sim.calls).toHaveLength(1)
    const loser = results.find(r => !r.ok)!
    expect(loser).toMatchObject({ code: 'INVOICE_CLAIMED_BY_OTHER_ORDER', order: { state: 'refund_locked' } })
    expect(buyerStatus(loser.order!).en).toMatch(/another order.*held for return/)
    // The claimed invoice cannot be quoted again, and the lock key is a hash.
    expect(await openOrder(t.deps, 'o3', TARGET, facts())).toMatchObject({ ok: false, code: 'INVOICE_ALREADY_CLAIMED' })
    const keys = [...t.store.data.keys()].filter(k => k.startsWith('hosted-invoice-lock:'))
    expect(keys).toEqual(['hosted-invoice-lock:' + await invoiceLockHash(TARGET)])
    expect(keys[0]).not.toContain('FakeInvoice123')
  })

  it('near expiry at quote time: not collectable, no order', async () => {
    const t = setup()
    const late = await openOrder(t.deps, 'o1', TARGET, facts({ deadline: new Date(NOW + PAYOUT_WINDOW_MS + 60_000).toISOString() }))
    expect(late).toMatchObject({ ok: false, code: 'NOT_COLLECTABLE', quote: { collectable: false, blockers: ['DEADLINE_TOO_CLOSE'] } })
    expect(t.store.data.size).toBe(0)
  })

  it('openOrder rebuilds the quote from full facts and refuses a missing payee', async () => {
    const t = setup()
    expect(await openOrder(t.deps, 'o1', TARGET, facts({ payee: null }))).toMatchObject({ ok: false, code: 'NOT_COLLECTABLE' })
    expect((await openOrder(t.deps, 'o1', TARGET, facts())).order?.payee).toBe(PAYEE)
  })

  it('near expiry after pay-in: refund locked, no payout', async () => {
    const t = setup()
    await t.open()
    await pay(t.deps, TOTAL)
    t.clock.t = DEADLINE - PAYOUT_WINDOW_MS + 1
    expect((await payMerchant(t.deps, 'o1')).order).toMatchObject({ state: 'refund_locked', reason: 'DEADLINE_TOO_CLOSE' })
    expect(t.sim.calls).toHaveLength(0)
    expect(buyerStatus(t.get()!).en).toMatch(/did not pay it/)
  })

  it('pay-in after quote expiry, before the sweep: held, never paid out', async () => {
    const t = setup()
    await t.open()
    t.clock.t = VALID_UNTIL
    expect((await pay(t.deps, TOTAL)).order).toMatchObject({ state: 'late_payment_held', receivedAtomic: '0', excessAtomic: TOTAL.toString() })
    expect((await payMerchant(t.deps, 'o1')).code).toBe('INVALID_STATE')
    expect(t.sim.calls).toHaveLength(0)
    expect(buyerStatus(t.get()!).en).toMatch(/after the quote expired.*held for return/)
  })

  it('late remainder after a partial payment: held, never paid out', async () => {
    const t = setup()
    await t.open()
    await pay(t.deps, 1000n, 'a')
    t.clock.t = VALID_UNTIL + 1
    expect((await pay(t.deps, 1067n, 'b')).order).toMatchObject({ state: 'late_payment_held', receivedAtomic: '1000', excessAtomic: '1067' })
    expect(t.sim.calls).toHaveLength(0)
  })

  it('funds after expired_unpaid: no longer "nothing was charged"', async () => {
    const t = setup()
    await t.open()
    t.clock.t = VALID_UNTIL
    expect((await expireUnfunded(t.deps, 'o1')).order?.state).toBe('expired_unpaid')
    expect(buyerStatus(t.get()!).en).toMatch(/Nothing was charged/)
    expect((await pay(t.deps, TOTAL)).order?.state).toBe('late_payment_held')
    expect(buyerStatus(t.get()!).en).not.toMatch(/Nothing was charged/)
    expect((await payMerchant(t.deps, 'o1')).ok).toBe(false)
    expect(t.sim.calls).toHaveLength(0)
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

  it('stale rechecking_invoice: manual review without payout', async () => {
    const t = setup()
    await t.open()
    await pay(t.deps, TOTAL)
    t.store.data.set('hosted-order:o1', { ...t.get()!, state: 'rechecking_invoice', changedAt: t.clock.t })
    expect((await sweepStale(t.deps, 'o1')).code).toBe('NOT_STALE')
    t.clock.t += STALE_STEP_MS
    expect((await sweepStale(t.deps, 'o1')).order).toMatchObject({ state: 'manual_review', reason: 'RECHECK_INTERRUPTED' })
    expect((await payMerchant(t.deps, 'o1')).code).toBe('INVALID_STATE')
    expect(t.sim.calls).toHaveLength(0)
  })

  it('stale payout_claimed: payout_unknown, never re-sent', async () => {
    const t = setup()
    await t.open()
    await pay(t.deps, TOTAL)
    t.store.data.set('hosted-order:o1', { ...t.get()!, state: 'payout_claimed', changedAt: t.clock.t })
    t.clock.t += STALE_STEP_MS
    expect((await sweepStale(t.deps, 'o1')).order).toMatchObject({ state: 'payout_unknown', reason: 'PAYOUT_INTERRUPTED' })
    expect((await payMerchant(t.deps, 'o1')).code).toBe('INVALID_STATE')
    expect(t.sim.calls).toHaveLength(0)
  })

  it('adapter sent but the payout_sent write lost: explicit sent result, order not re-payable', async () => {
    const t = setup()
    await t.open()
    await pay(t.deps, TOTAL)
    // A sweep moves the claim on while the adapter is still sending.
    const send = t.sim.adapter.send.bind(t.sim.adapter)
    t.deps.payout = { ...t.sim.adapter, send: async (r) => {
      const out = await send(r)
      t.store.data.set('hosted-order:o1', { ...t.get()!, state: 'payout_unknown', reason: 'PAYOUT_INTERRUPTED' })
      return out
    } }
    const result = await payMerchant(t.deps, 'o1')
    expect(result).toMatchObject({ ok: false, code: 'PAYOUT_SENT_STATE_UNRECORDED', payoutSent: true, payoutReference: 'sim-1',
      order: { state: 'payout_unknown', payoutReference: 'sim-1' } })
    expect(result.order).toBeDefined()
    expect((await payMerchant(t.deps, 'o1')).code).toBe('INVALID_STATE')
    expect(t.sim.calls).toHaveLength(1)
  })

  it('a lost stop transition still returns the stored order', async () => {
    const t = setup()
    await t.open()
    await pay(t.deps, TOTAL)
    t.setMerchant(null)
    // The recheck read races a sweep that already moved the order.
    t.deps.readInvoice = async () => { t.store.data.set('hosted-order:o1', { ...t.get()!, state: 'manual_review', reason: 'RECHECK_INTERRUPTED' }); return null }
    expect(await payMerchant(t.deps, 'o1')).toMatchObject({ ok: false, code: 'RECHECK_UNREADABLE', order: { state: 'manual_review' } })
  })

  it('merchant never confirms: never fulfilled; buyer text says the merchant was paid', async () => {
    const t = setup()
    await t.open()
    await pay(t.deps, TOTAL)
    await payMerchant(t.deps, 'o1')
    expect((await confirmMerchant(t.deps, 'o1')).code).toBe('AWAITING_MERCHANT')
    t.clock.t += MERCHANT_CONFIRM_GRACE_MS + 1
    expect((await confirmMerchant(t.deps, 'o1')).order).toMatchObject({ state: 'manual_review', reason: 'MERCHANT_NOT_CONFIRMED' })
    expect(t.get()?.state).not.toBe('fulfilled')
    const text = buyerStatus(t.get()!)
    expect(text.en).toMatch(/We paid the merchant/)
    expect(text.en).not.toMatch(/stopped before paying/)
    expect(buyerStatus({ state: 'manual_review', reason: 'INVOICE_CHANGED' }).en).toMatch(/stopped before paying/)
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
    expect(await openOrder(off.deps, 'o1', TARGET, facts())).toEqual({ ok: false, code: 'FULFILMENT_DISABLED' })
    expect(off.store.data.size).toBe(0)
    const t = setup()
    expect((await openOrder(t.deps, 'o1', TARGET, facts())).ok).toBe(true)
    t.deps.enabled = false
    for (const step of [beginCollection(t.deps, 'o1'), pay(t.deps, TOTAL), payMerchant(t.deps, 'o1'), confirmMerchant(t.deps, 'o1'), expireUnfunded(t.deps, 'o1')]) {
      expect(await step).toEqual({ ok: false, code: 'FULFILMENT_DISABLED' })
    }
    expect(t.get()?.state).toBe('quoted')
    expect(t.sim.calls).toHaveLength(0)
  })

  it('no payout adapter or no approved fee: cannot open an order', async () => {
    const t = setup()
    t.deps.payout = null
    expect((await openOrder(t.deps, 'o1', TARGET, facts())).code).toBe('FULFILMENT_DISABLED')
    const u = setup()
    u.deps.serviceFee = null
    expect(await openOrder(u.deps, 'o1', TARGET, facts())).toMatchObject({ ok: false, code: 'NOT_COLLECTABLE', quote: { blockers: ['SERVICE_FEE_NOT_APPROVED'] } })
  })
})

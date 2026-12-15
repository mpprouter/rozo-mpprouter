/**
 * The hermetic gift simulator follows the same Bitrefill fee rule as the real
 * flow (founder 2026-12-15: fee 0 for new orders): it accepts a total of
 * invoice + fee for a frozen fee of 0 (new) or 100 bps (older quotes), and
 * refuses any other total.
 */
import { describe, expect, it } from 'vitest'
import { createGiftSimulator } from '../src/gift-cards/simulator'
import { BITREFILL_ACCEPTED_FEE_BPS, BITREFILL_FEE_BPS } from '../src/routes/bitrefill-binding'

const post = (sim: ReturnType<typeof createGiftSimulator>, path: string, body: unknown) =>
  sim.fetch('https://gift-simulator.internal/' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

async function invoiceFor(sim: ReturnType<typeof createGiftSimulator>) {
  const order_id = crypto.randomUUID()
  // US supplier price equals the face amount in the simulator.
  const r = await post(sim, 'invoice', { order_id, external: true, quote: { supplier_price: '30' } })
  expect(r.status).toBe(200)
  return order_id
}

describe('gift simulator fee rule', () => {
  it('new orders use fee 0; verification accepts exactly {0, 100}', () => {
    expect(BITREFILL_FEE_BPS).toBe(0)
    expect([...BITREFILL_ACCEPTED_FEE_BPS].sort((a, b) => a - b)).toEqual([0, 100])
  })

  it.each([
    ['30', 200, 'fee 0 (new)'],
    ['30.3', 200, 'fee 100 (legacy quote)'],
    ['30.15', 409, '50 bps'],
    ['30.31', 409, 'not invoice + an accepted fee'],
    ['29.99', 409, 'below the invoice'],
  ])('intents total %s -> %i (%s)', async (total, status) => {
    const sim = createGiftSimulator()
    const order_id = await invoiceFor(sim)
    const r = await post(sim, 'intents', { order_id, total, method: { chain_id: '8453', token_symbol: 'USDC' } })
    expect(r.status).toBe(status)
  })
})

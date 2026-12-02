// Test-only doubles for plan one fulfilment. The simulated payout adapter
// moves no funds and exists only under tests/, so production config cannot
// select it.
import type { FulfilmentStore } from '../../src/routes/hosted-fulfilment'
import type { PayoutAdapter } from '../../src/routes/hosted-quote'

export type SimOutcome = 'sent' | 'unknown' | 'throw' | 'hang'

export function simulatedPayout(outcome: SimOutcome = 'sent') {
  const calls: { orderId: string; payee: string; amountAtomic: bigint }[] = []
  const adapter: PayoutAdapter = {
    id: 'simulated',
    cost: (target) => (target.asset === 'BTC' ? { amount: '0.00000200', currency: 'BTC' } : null),
    async send(request) {
      calls.push({ orderId: request.orderId, payee: request.payee, amountAtomic: request.amountAtomic })
      if (outcome === 'throw') throw new Error('simulated network failure')
      if (outcome === 'hang') return new Promise(() => {})
      if (outcome === 'unknown') return { outcome: 'unknown' }
      return { outcome: 'sent', reference: 'sim-' + calls.length }
    },
  }
  return { adapter, calls }
}

/** In-memory store whose transactions run one at a time, like a Durable Object. */
export function memoryStore(): FulfilmentStore & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>()
  let queue: Promise<unknown> = Promise.resolve()
  return {
    data,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    transaction<T>(fn: (tx: any) => Promise<T>) {
      const run = queue.then(() => fn({
        get: async <V>(k: string) => structuredClone(data.get(k)) as V | undefined,
        put: async (k: string, v: unknown) => { data.set(k, structuredClone(v)) },
      }))
      queue = run.catch(() => undefined)
      return run as Promise<T>
    },
  }
}

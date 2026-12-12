import type { GiftEnv } from './auth'

export const publicGiftOrders = (env: GiftEnv) => env.GIFT_PUBLIC_ORDERS_ENABLED === 'true'
const LIMIT_SITE = 100
const LIMIT_BUYER = 10
const KEY = 'gift-order-counts-v1'
type Counts = { day: string; total: number; buyers: Record<string, number> }

function full(counts: Counts, owner: string) {
  return counts.total >= LIMIT_SITE || (counts.buyers[owner] ?? 0) >= LIMIT_BUYER
}

/** Advisory early check; the write transaction rechecks before creating anything. */
export async function publicOrderLimitReached(store: DurableObjectStorage, env: GiftEnv, owner: string, timestamp: number) {
  if (!publicGiftOrders(env)) return false
  const counts = await store.get<Counts>(KEY)
  return !!counts && counts.day === new Date(timestamp).toISOString().slice(0, 10) && full(counts, owner)
}

/** Called in the order write transaction, after idempotency and eligibility.
 * Seed once from orders already created on the first UTC day of the public
 * switch. Keep accounting across pilot rollback and re-enable on the same day.
 */
export async function admitNewGiftOrder(tx: DurableObjectTransaction, env: GiftEnv, owner: string, created: number) {
  const enforce = publicGiftOrders(env)
  let counts = await tx.get<Counts>(KEY)
  if (!enforce && !counts) return true
  const day = new Date(created).toISOString().slice(0, 10)
  if (counts?.day !== day) {
    const seed = !counts
    counts = { day, total: 0, buyers: {} }
    if (seed) {
      let startAfter: string | undefined
      do {
        const orders = await tx.list<{ owner: string; created?: number; changed: number }>({ prefix: 'o:', startAfter, limit: 128 })
        for (const [key, order] of orders) {
          startAfter = key
          if (new Date(order.created ?? order.changed).toISOString().slice(0, 10) !== day) continue
          counts.total++
          counts.buyers[order.owner] = (counts.buyers[order.owner] ?? 0) + 1
        }
        if (orders.size < 128) break
      } while (startAfter)
      await tx.put(KEY, counts)
    }
  }
  const buyer = counts.buyers[owner] ?? 0
  if (enforce && full(counts, owner)) return false
  counts.buyers[owner] = buyer + 1
  counts.total++
  await tx.put(KEY, counts)
  return true
}

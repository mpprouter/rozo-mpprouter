// Holds span UTC dates. Read the existing numeric spend counter and mutate
// holds in one storage transaction, sharing its version with ordinary CAS.
interface Hold { amount: string; until: number; owner: string }
export interface BudgetRequest extends Hold {
  op: 'hold' | 'release' | 'spend'
  key: string
  cap: string
  now: number
}
export interface BudgetResult { ok: boolean; before: string }

export async function stripeBudget(storage: DurableObjectStorage, body: unknown): Promise<BudgetResult> {
  const b = body as BudgetRequest
  if (!b || !['hold','release','spend'].includes(b.op) || !/^cpis_[a-zA-Z0-9_-]+$/.test(b.key) ||
      !/^[1-9]\d*$/.test(b.amount) || !/^[1-9]\d*$/.test(b.cap) || !b.owner ||
      !Number.isSafeInteger(b.now) || !Number.isSafeInteger(b.until)) throw new Error('Invalid budget request')
  const day = 'stripe-daily-spent:' + new Date(b.now).toISOString().slice(0, 10)
  const bucket = 'tta:stripe:holds'
  return storage.transaction(async txn => {
    const before = (await txn.get<string>('v:' + day)) ?? '0'
    if (!/^\d+$/.test(before)) throw new Error('Unreadable Stripe ledger')
    const holds = (await txn.get<Record<string, Hold>>(bucket)) ?? {}
    for (const [key, hold] of Object.entries(holds)) {
      if (hold.until <= b.now) delete holds[key]
    }
    const prev = holds[b.key]
    if (b.op === 'release') {
      if (prev?.owner === b.owner) delete holds[b.key]
    } else if (b.op === 'hold') {
      if (b.until <= b.now || (prev && prev.amount !== b.amount)) return { ok: false, before }
      const total = Object.values(holds).reduce((sum, h) => sum + BigInt(h.amount), BigInt(before))
      if (!prev && total + BigInt(b.amount) > BigInt(b.cap)) return { ok: false, before }
      // Shared holds cannot be released by a racing failed allocation.
      holds[b.key] = { amount: b.amount, until: Math.min(prev?.until ?? Infinity, b.until),
        owner: prev && prev.owner !== b.owner ? '' : b.owner }
    } else {
      const after = BigInt(before) + BigInt(b.amount)
      if (after > BigInt(b.cap) || (prev && prev.amount !== b.amount)) return { ok: false, before }
      const version = (await txn.get<number>('n:' + day)) ?? 0
      await txn.put('v:' + day, String(after))
      await txn.put('n:' + day, version + 1)
      delete holds[b.key]
    }
    await txn.put(bucket, holds)
    return { ok: true, before }
  })
}

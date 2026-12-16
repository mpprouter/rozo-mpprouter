import type { Env } from '../index'
import { casCommit, casDeleteIfValue, casRead, casScan } from '../routes/stripe-atomic'
import { RewardsClient, bodyKey } from './rewards-client'
import { referralSubsidyEnabled } from './subsidy-config'
import type { FulfillmentRecord } from '../routes/webhook'

const prefix = 'referral:guest:'
interface Binding {
  paymentId: string
  link: string
  principalCents: number
  feeCents: number
  guestHash: string
  created: number
}

export async function guestMarker(hash: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('guest:v1:' + hash))
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

export async function bindGuest(env: Env, paymentId: string, link: string, guestHash: string, principal: bigint, fee: bigint) {
  if (!referralSubsidyEnabled(env) || !/^[a-f0-9]{64}$/.test(guestHash)) return false
  if (!paymentId || !link || principal <= 0n || fee < 0n || principal % 10000n || fee % 10000n) return false
  const b: Binding = { paymentId, link, guestHash, principalCents: Number(principal / 10000n), feeCents: Number(fee / 10000n), created: Date.now() }
  const key = prefix + paymentId
  if (await casCommit(env, key, 0, JSON.stringify(b))) return true
  const raw = (await casRead(env, key)).value
  if (!raw) return false
  const prior: Binding = JSON.parse(raw)
  return prior.guestHash === guestHash && prior.paymentId === paymentId && prior.link === link &&
    prior.principalCents === b.principalCents && prior.feeCents === b.feeCents
}

export async function sweepGuests(env: Env, load: (env: Env, link: string) => Promise<FulfillmentRecord | null>) {
  if (!referralSubsidyEnabled(env)) return
  const entries = await casScan(env, prefix)
  const offset = Math.floor(Date.now() / 120000) * 20
  for (let i = 0; i < Math.min(entries.length, 20); i++) {
    const raw = entries[(offset + i) % entries.length]
    const b: Binding = JSON.parse(raw)
    const rec = await load(env, b.link)
    if (rec?.status !== 'paid' || !rec.paidAt || rec.settlingRozoPaymentId !== b.paymentId ||
        rec.pl_id !== b.link || rec.invoiceAmountAtomic !== String(BigInt(b.principalCents) * 10000n)) {
      if (Date.now() - b.created > 7 * 86400000) await casDeleteIfValue(env, prefix + b.paymentId, raw)
      continue
    }
    const body = { paymentId: b.paymentId, guestHash: b.guestHash, principalCents: b.principalCents, feeCents: b.feeCents, paidAt: rec.paidAt }
    const result = await new RewardsClient(env).paidOrder(body, await bodyKey('paid', b.paymentId, body))
    if (result.kind === 'ok') await casDeleteIfValue(env, prefix + b.paymentId, raw)
    else console.warn('referral_guest_pending', result.status)
  }
}

import { isBitrefillUuid } from '../routes/bitrefill-binding'
import { BITREFILL_GIFT_MAILBOX } from './procure'

const RECEIPTS = 'https://muggles-mail.eng3798.workers.dev/me/messages?limit=100'
// muggles-mail stores the envelope sender. Bitrefill's verified receipts
// use this Customer.io return-path domain; compare domains by exact equality.
const senderDomains = new Set(['bitrefill.com', 'cioeu91833.bitrefill.com'])
const invoiceLabel = /^[ \t]*Invoice[ \t]+ID:[ \t]*([^\r\n]*?)[ \t]*\r?$/gim

function matchesReceipt(value: unknown, invoiceId: string): boolean {
  if (!value || typeof value !== 'object') return false
  const msg = value as Record<string, unknown>
  if (msg.to !== BITREFILL_GIFT_MAILBOX || typeof msg.from !== 'string' || typeof msg.text !== 'string') return false
  const sender = /^[^@\s<>]+@([a-z0-9.-]+)$/i.exec(msg.from)
  if (!sender || !senderDomains.has(sender[1].toLowerCase())) return false
  const labels = Array.from(msg.text.matchAll(invoiceLabel))
  return labels.length === 1 && labels[0][1].toLowerCase() === invoiceId
}

/** Optional corroboration only. Neither mail content nor links authorize a payout or a reveal. */
export async function readMailboxReceipt(session: string, invoiceId: string): Promise<boolean> {
  if (!session || /[\r\n]/.test(session) || !isBitrefillUuid(invoiceId.toLowerCase())) return false
  const response = await fetch(RECEIPTS, {
    headers: { Authorization: 'Bearer ' + session, Accept: 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(8_000),
  })
  if (!response.ok) throw new Error('Bitrefill receipt mailbox unavailable')
  const body = await response.json<{inbox?: unknown; messages?: unknown}>().catch(() => null)
  if (body?.inbox !== 'bitrefill' || !Array.isArray(body.messages)) throw new Error('Unexpected Bitrefill receipt mailbox')
  return body.messages.some(message => matchesReceipt(message, invoiceId.toLowerCase()))
}

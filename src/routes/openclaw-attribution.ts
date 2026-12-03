// Opt-in reporting only. These fields never authorize, price, route, or settle
// a payment. The public quote ID is derived from the existing signed receipt;
// joining also requires the same anonymous install pseudonym and source.
import { sanitizeOrderAttribution } from './order-attribution'
import { quoteIdentity } from './quote-receipt'

type OpenClawSource = 'openclaw' | 'openclaw-first-touch'
export interface OpenClawQuoteAttribution {
  payment_entry: 'openclaw'
  reported_acquisition_source?: 'openclaw'
  visitor_id: string
  quote_id: string
}

export async function openClawQuoteAttribution(
  raw: unknown,
  receipt: string,
): Promise<OpenClawQuoteAttribution | null> {
  try {
    // Exact allowlist; no implicit inference from a generic Skill label.
    const attr = sanitizeOrderAttribution(raw)
    const source = attr?.utm_source as OpenClawSource | undefined
    if ((source !== 'openclaw' && source !== 'openclaw-first-touch') || !attr?.install_id) return null
    const identity = await quoteIdentity(receipt)
    if (!identity) return null
    const hash = new Uint8Array(await crypto.subtle.digest(
      'SHA-256', new TextEncoder().encode(`rozo-openclaw-install-v1:${attr.install_id}`),
    ))
    return {
      payment_entry: 'openclaw',
      ...(source === 'openclaw-first-touch' ? { reported_acquisition_source: 'openclaw' as const } : {}),
      visitor_id: Array.from(hash, b => b.toString(16).padStart(2, '0')).join(''),
      quote_id: identity.quoteId,
    }
  } catch {
    // An analytics outage or malformed reporting hint must not change payment.
    return null
  }
}

export function isOpenRouterQuote(merchant: string | null): boolean {
  return typeof merchant === 'string' && /^openrouter(?:,?\s+inc\.?)?$/i.test(merchant.trim())
}

export async function recordOpenClawAcceptedQuote(raw: unknown, receipt: string, merchant: string) {
  if (!isOpenRouterQuote(merchant)) return
  try {
    const event = await openClawQuoteAttribution(raw, receipt)
    if (event) console.log(JSON.stringify({ event: 'openclaw_quote_accepted_v1', ...event }))
  } catch {
    // Never change the quote response. No raw request, URL, token, account hash
    // or payment credential enters this telemetry event.
  }
}

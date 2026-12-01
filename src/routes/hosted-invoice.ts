import { readBoundedText } from '../services/provider-check'

const coinGate = /^https:\/\/pay\.coingate\.com\/invoice\/([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i
const namecheap = /^https:\/\/btcpay\.namecheap\.com\/(?:i\/|invoice\?id=)([A-Za-z0-9]{8,64})$/i

export function hostedInvoice(raw: string) {
  const cg = coinGate.exec(raw)
  if (cg) return { provider: 'coingate' as const, url: 'https://pay.coingate.com/invoice/' + cg[1] }
  const nc = namecheap.exec(raw)
  if (nc) return { provider: 'btcpay' as const, url: 'https://btcpay.namecheap.com/i/' + nc[1] + '/status' }
  return null
}

function decimal(value: unknown) {
  return typeof value === 'string' && /^\d{1,20}(?:\.\d{1,18})?$/.test(value) ? value : null
}

// JSON serializers may spell a small BTC fee using a negative exponent.
function decimalToken(token: string | undefined) {
  if (!token) return null
  const match = /^(\d{1,20})(?:\.(\d{1,18}))?[eE]-(\d{1,2})$/.exec(token)
  if (!match) return decimal(token)
  const digits = match[1] + (match[2] ?? '')
  const point = match[1].length - Number(match[3])
  const expanded = point <= 0 ? '0.' + '0'.repeat(-point) + digits : digits.slice(0, point) + '.' + digits.slice(point)
  return decimal(expanded)
}

function symbol(value: unknown) {
  return typeof value === 'string' && /^[A-Z][A-Z0-9]{1,9}$/.test(value) ? value : null
}

function fiatFace(raw: unknown, currency: string | null) {
  if (typeof raw !== 'string' || !currency) return null
  const prefix: Record<string, string> = { USD: '$', EUR: '€', GBP: '£' }
  let value = raw.trim()
  if (prefix[currency] && value.startsWith(prefix[currency])) value = value.slice(1).trim()
  if (value.endsWith(' ' + currency)) value = value.slice(0, -currency.length).trim()
  return decimal(value)
}

function expiry(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

export async function readHostedInvoice(target: NonNullable<ReturnType<typeof hostedInvoice>>) {
  const fail = (status: number, reason: string) => Response.json({ ok: false, provider: target.provider, reason }, { status })
  try {
    const response = await fetch(target.url, { headers: { Accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(6000) })
    if (response.status === 429) return fail(429, 'rate_limited')
    if ([401,403].includes(response.status)) return fail(422, 'access_required')
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (location) {
        const next = new URL(location, target.url)
        if (next.origin === new URL(target.url).origin && /\/(?:login|sign-in)(?:\/|$)/i.test(next.pathname)) return fail(422, 'access_required')
      }
    }
    if (!response.ok) return fail(502, 'unreadable')
    const body = await readBoundedText(response)
    if (!response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
      return fail(422, /type\s*=\s*["']password["']/i.test(body) ? 'access_required' : 'unreadable')
    }
    const data = JSON.parse(body, (key, value, context?: { source?: string }) =>
      key === 'networkFee' && typeof value === 'number' ? decimalToken(context?.source) : value)
    if (!data || typeof data !== 'object' || typeof data.status !== 'string') return fail(422, 'unreadable')
    const btc = target.provider === 'btcpay'
    const statuses: Record<string,string> = btc
      ? { new: 'unpaid', expired: 'expired', paid: 'confirming', confirmed: 'paid', complete: 'paid', invalid: 'invalid' }
      : { new: 'unpaid', pending: 'unpaid', confirming: 'confirming', paid: 'paid', expired: 'expired', invalid: 'invalid', canceled: 'invalid' }
    const state = Object.hasOwn(statuses, data.status) ? statuses[data.status] : 'unknown'
    const fiatCurrency = symbol(btc ? data.invoiceCurrency : data.price_currency)
    const face = btc ? fiatFace(data.orderAmountFiat, fiatCurrency) : decimal(data.price_amount)
    const onchain = btc && ['BTC', 'BTC-CHAIN'].includes(data.paymentMethodId)
    const asset = btc ? (onchain ? 'BTC' : null) : symbol(data.pay_currency)
    const networkFee = decimal(data.networkFee)
    // A processing fee can be denominated in the merchant's settlement
    // currency. Report it separately, never add it to the shopper's bill.
    const processing = !btc && Array.isArray(data.fees)
      ? data.fees.filter((item: {type?: string} | null) => item?.type === 'processing_fee') : []
    const feeAmount = processing.length === 1 ? decimal(processing[0].amount) : null
    const feeUnit = processing.length === 1 ? symbol(processing[0].currency?.symbol) : null
    const seconds = data.expirationSeconds
    const invoice = {
      provider: target.provider, payable: false, state,
      merchant: btc ? 'Namecheap' : null, fiatCurrency, fiatAmount: fiatCurrency ? decimal(face) : null,
      asset,
      network: onchain || (!btc && asset === 'BTC' && data.lightning_network === false) ? 'Bitcoin' : !btc && asset === 'BTC' && data.lightning_network === true ? 'Lightning' : null,
      amountDue: btc ? (onchain ? decimal(data.due) : null) : decimal(data.pay_amount),
      fee: onchain && networkFee ? networkFee + ' BTC' : null,
      processingFee: feeAmount && feeUnit ? feeAmount + ' ' + feeUnit : null,
      validBefore: btc && Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 31536000
        ? new Date(Date.now() + seconds * 1000).toISOString() : btc ? null : expiry(data.expire_at),
    }
    return Response.json({ ok: true, invoice })
  } catch {
    return fail(502, 'unreadable')
  }
}

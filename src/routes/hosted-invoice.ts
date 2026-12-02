import { readBoundedText } from '../services/provider-check'
import { buildHostedQuote, bitrefillQuote, HOSTED_QUOTE_CONFIG, type BitrefillLinkKind, type VerifiedHostedInvoice } from './hosted-quote'

const coinGate = /^https:\/\/pay\.coingate\.com\/invoice\/([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i
const namecheap = /^https:\/\/btcpay\.namecheap\.com\/(?:i\/|invoice\?id=)([A-Za-z0-9]{8,64})$/i

// Bitrefill link kinds, recognized by registered URL patterns only. Nothing
// behind a Bitrefill link is ever fetched.
// - A bare checkout URL is the customer's payment invoice.
// - A checkout URL with a fragment or query, and any gift or redeem URL, can
//   carry access to a purchased gift. Only its kind is reported.
// - A catalogue URL is a product page, not a bill.
const bitrefillHost = /^https:\/\/(?:www\.)?bitrefill\.com\//i
const bitrefillCheckout = /^https:\/\/(?:www\.)?bitrefill\.com\/checkout\/([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})\/?$/i
const bitrefillPrivate = /^https:\/\/(?:www\.)?bitrefill\.com\/(?:(?:[a-z]{2}\/[a-z]{2}(?:-[a-z]{2})?\/)?(?:gift|redeem)\/|checkout\/[a-f\d-]{36}\/?[?#])/i
const bitrefillProduct = /^https:\/\/(?:www\.)?bitrefill\.com\/(?:[a-z]{2}\/[a-z]{2}(?:-[a-z]{2})?\/)?(?:gift-cards|esims|refill)\/[a-z0-9-]{1,80}\/?$/i

export function hostedInvoice(raw: string) {
  const cg = coinGate.exec(raw)
  if (cg) return { provider: 'coingate' as const, url: 'https://api.coingate.com/api/v2/invoice/' + cg[1] }
  const nc = namecheap.exec(raw)
  if (nc) return { provider: 'btcpay' as const, url: 'https://btcpay.namecheap.com/invoice?id=' + nc[1], invoiceId: nc[1] }
  if (bitrefillHost.test(raw)) {
    if (bitrefillPrivate.test(raw)) return { provider: 'bitrefill' as const, linkKind: 'private_claim' as BitrefillLinkKind }
    const bf = bitrefillCheckout.exec(raw)
    if (bf) return { provider: 'bitrefill' as const, linkKind: 'invoice' as BitrefillLinkKind, url: 'https://www.bitrefill.com/checkout/' + bf[1].toLowerCase() }
    if (bitrefillProduct.test(raw)) return { provider: 'bitrefill' as const, linkKind: 'product_page' as BitrefillLinkKind, url: raw.toLowerCase() }
  }
  return null
}

type HostedTarget = NonNullable<ReturnType<typeof hostedInvoice>>
type FetchedTarget = Exclude<HostedTarget, { provider: 'bitrefill' }>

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

type Fetched = { ok: true; data: any; identity: boolean } | { ok: false; status: number; reason: string }

async function fetchModel(target: FetchedTarget): Promise<Fetched> {
  const fail = (status: number, reason: string): Fetched => ({ ok: false, status, reason })
  try {
    const btc = target.provider === 'btcpay'
    const response = await fetch(target.url, { headers: { Accept: btc ? 'text/html, application/json' : 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(6000) })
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
    const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
    let model = body
    if (contentType !== 'application/json') {
      // The public checkout embeds one JSON assignment inside an inline script.
      // Read only its literal data; scripts and URLs in the page are never executed or followed.
      const scripts = btc && contentType === 'text/html'
        ? Array.from(body.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi), m => m[1]) : []
      const models = scripts.flatMap(script => Array.from(
        script.matchAll(/^[ \t]*(?:const|var|let) initialSrvModel[ \t]*=[ \t]*(\{[^\r\n]*\})[ \t]*;?[ \t]*$/gm),
        match => match[1],
      ))
      if (models.length !== 1) {
        return fail(422, /type\s*=\s*["']password["']/i.test(body) ? 'access_required' : 'unreadable')
      }
      model = models[0]
    }
    const data = JSON.parse(model, (key, value, context?: { source?: string }) =>
      key === 'networkFee' && typeof value === 'number' ? decimalToken(context?.source) : value)
    const identity = btc && data?.invoiceId === target.invoiceId
    if (btc && contentType === 'text/html' && !identity) return fail(422, 'unreadable')
    if (!data || typeof data !== 'object' || typeof data.status !== 'string') return fail(422, 'unreadable')
    return { ok: true, data, identity }
  } catch {
    return fail(502, 'unreadable')
  }
}

function invoiceView(target: FetchedTarget, data: any, now: number) {
  const btc = target.provider === 'btcpay'
  const statuses: Record<string,string> = btc
    ? { new: 'unpaid', expired: 'expired', paid: 'confirming', confirmed: 'paid', complete: 'paid', invalid: 'invalid' }
    : { new: 'unpaid', pending: 'unpaid', confirming: 'confirming', paid: 'paid', expired: 'expired', invalid: 'invalid', canceled: 'invalid' }
  const status = data.status.toLowerCase()
  const state = Object.hasOwn(statuses, status) ? statuses[status] : 'unknown'
  const fiatCurrency = symbol(btc ? data.invoiceCurrency : data.price?.currency?.symbol)
  const face = btc ? fiatFace(data.orderAmountFiat, fiatCurrency) : decimal(data.price?.amount)
  const onchain = btc && ['BTC', 'BTC-CHAIN'].includes(data.paymentMethodId)
  const asset = btc ? (onchain ? 'BTC' : null) : symbol(data.pay?.currency?.symbol)
  const platform = !btc && asset ? data.pay?.currency?.platform?.title : null
  const network = typeof platform === 'string' && /^[A-Za-z0-9][A-Za-z0-9 .()-]{0,39}$/.test(platform) ? platform : null
  const networkFee = decimal(data.networkFee)
  // A processing fee can be denominated in the merchant's settlement
  // currency. Report it separately, never add it to the shopper's bill.
  const processing = !btc && Array.isArray(data.fees)
    ? data.fees.filter((item: {type?: string} | null) => item?.type === 'processing_fee') : []
  const feeAmount = processing.length === 1 ? decimal(processing[0].amount) : null
  const feeUnit = processing.length === 1 ? symbol(processing[0].currency?.symbol) : null
  const seconds = data.expirationSeconds
  return {
    provider: target.provider, payable: false as const, state,
    merchant: btc ? 'Namecheap' : null, fiatCurrency, fiatAmount: fiatCurrency ? decimal(face) : null,
    asset,
    network: onchain ? 'Bitcoin' : network,
    amountDue: btc ? (onchain ? decimal(data.due) : null) : decimal(data.pay?.amount),
    fee: onchain && networkFee ? networkFee + ' BTC' : null,
    processingFee: feeAmount && feeUnit ? feeAmount + ' ' + feeUnit : null,
    validBefore: btc && Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 31536000
      ? new Date(now + seconds * 1000).toISOString() : btc ? null : expiry(data.expire_at),
  }
}

// Facts the fulfilment flow may rely on. Only the Namecheap BTCPay model is a
// trusted source: the checkout is served by the registered gateway host and
// names the requested invoice. The payee is kept server-side.
function btcpayFacts(target: Extract<FetchedTarget, { provider: 'btcpay' }>, data: any, identity: boolean, now: number): VerifiedHostedInvoice {
  const view = invoiceView(target, data, now)
  const payee = typeof data.address === 'string' && data.address.length <= 90 ? data.address : null
  // BTCPay keeps status "new" while a partial payment sits on the invoice.
  // Only that unpaid status is overridden; a complete invoice stays paid.
  const paid = decimal(data.paid)
  return {
    provider: 'btcpay',
    trusted: identity,
    state: view.state === 'unpaid' && paid !== null && /[1-9]/.test(paid) ? 'partially_paid' : view.state,
    paidAmount: view.asset ? paid : null,
    payee,
    asset: view.asset,
    network: view.network,
    amountDue: view.amountDue,
    merchantAmount: view.fiatAmount && view.fiatCurrency ? { amount: view.fiatAmount, currency: view.fiatCurrency } : null,
    gatewayFeeIncluded: view.asset && decimal(data.networkFee) ? { amount: decimal(data.networkFee)!, currency: view.asset } : null,
    deadline: view.validBefore,
  }
}

/** Re-read a registered BTCPay invoice for the fulfilment recheck. */
export async function verifyHostedInvoice(target: HostedTarget, now = Date.now()): Promise<VerifiedHostedInvoice | null> {
  if (target.provider !== 'btcpay') return null
  const read = await fetchModel(target)
  return read.ok ? btcpayFacts(target, read.data, read.identity, now) : null
}

const bitrefillErrors: Record<BitrefillLinkKind, [string, string]> = {
  invoice: ['unverified_invoice', 'The Bitrefill amount and payment deadline could not be verified. No payment quote is available.'],
  product_page: ['product_page', 'This is a Bitrefill product page, not a bill. No payment quote is available.'],
  private_claim: ['private_claim_link', 'This Bitrefill link may grant access to a purchased gift. It was not opened. No payment quote is available.'],
}

export async function readHostedInvoice(target: HostedTarget) {
  if (target.provider === 'bitrefill') {
    // The merchant API can only read its own invoices. The guest MCP token
    // can expose gift codes and does not establish the payment deadline.
    const [reason, error] = bitrefillErrors[target.linkKind]
    return Response.json({
      ok: false, provider: 'bitrefill', payable: false,
      code: 'BITREFILL_UNVERIFIED', reason, linkKind: target.linkKind, error,
      quote: bitrefillQuote(target.linkKind),
    }, { status: 422, headers: { 'Cache-Control': 'no-store' } })
  }
  const read = await fetchModel(target)
  if (!read.ok) return Response.json({ ok: false, provider: target.provider, reason: read.reason }, { status: read.status })
  const now = Date.now()
  const invoice = invoiceView(target, read.data, now)
  if (target.provider !== 'btcpay') return Response.json({ ok: true, kind: 'hosted_invoice', invoice }, { headers: { 'Cache-Control': 'no-store' } })
  const quote = buildHostedQuote(btcpayFacts(target, read.data, read.identity, now), HOSTED_QUOTE_CONFIG, now)
  return Response.json({ ok: true, kind: 'hosted_invoice', invoice, quote }, { headers: { 'Cache-Control': 'no-store' } })
}

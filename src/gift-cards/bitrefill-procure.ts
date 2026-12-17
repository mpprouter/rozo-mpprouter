/**
 * Live Bitrefill supplier calls for the founder-only gift-card pilot.
 *
 * Ported from draft PR #382 (53aded81fc174859f5eac9ecbec35f068865e506)
 * src/managed-bitrefill/procure.ts: createUnpaidBitrefillInvoice and
 * readBitrefillDelivery with their strict response validation, plus the
 * package/range denomination selection they depend on. The draft's funding
 * guard and shared-mailbox gift delivery are deliberately NOT ported: the
 * invoice is created without a gift recipient, and delivery is read only from
 * the authenticated orders API (code, PIN and/or redemption link).
 *
 * Provider keys, invoice data and redemption material never leave this module
 * through errors: every failure collapses to one fixed message.
 */
import { bitrefillReceiverRefusal, isBitrefillUuid } from '../routes/bitrefill-binding'
import { formatUsdcAtomic, parseUsdcAtomic } from '../routes/checkout-web-pricing'
import type { SupplierAccount } from './supplier-account'

const ORIGIN = 'https://api.bitrefill.com'
const ORDER_ID = /^[a-zA-Z0-9_-]{1,128}$/
const SKU = /^[a-z0-9][a-z0-9_-]{0,127}$/
const FACE_CURRENCY = /^[A-Z]{3}$/
const MAX_RESPONSE = 256 * 1024
type Fields = Record<string, unknown>

/** The card as the supplier sells it, face value in the card's own currency. */
export interface BitrefillProductSelection {
  productId: string
  faceValue: string
  faceCurrency: string
  packageId?: string | number
  /** The supplier account that buys and delivers it; absent = the first account. */
  account?: SupplierAccount
}
export interface UnpaidBitrefillInvoice {
  invoiceId: string
  orderId: string
  amount: string
  address: string
  expiresAt: string
}
/** Redemption material. At least one field is present. Never logged. */
export interface BitrefillDelivery {
  code?: string
  pin?: string
  url?: string
}
export type BitrefillFetch = typeof fetch

/** Fixed failure. An unknown outcome must be reconciled, never retried. */
export class BitrefillProviderError extends Error {
  constructor() { super('Bitrefill provider unavailable') }
}
/** The supplier answered 401, 403 or 429: the request was not accepted, so nothing was created. */
export class BitrefillRefusedError extends BitrefillProviderError {}
/** The invoice exists upstream, but its data cannot be trusted. */
export class BitrefillInvoiceDataError extends Error {
  constructor(readonly invoiceId: string) { super('Bitrefill invoice details require reconciliation') }
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new BitrefillProviderError()
}
function fields(value: unknown): Fields {
  check(typeof value === 'object' && value !== null && !Array.isArray(value))
  return value as Fields
}
function atomic(value: unknown): bigint | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null
  const raw = String(value)
  return /^\d{1,9}(?:\.\d{1,6})?$/.test(raw) ? parseUsdcAtomic(raw) : null
}

async function request(apiKey: string, path: string, fetcher: BitrefillFetch, body?: unknown): Promise<Fields> {
  check(apiKey && !/[\r\n]/.test(apiKey))
  let result: Response
  try {
    result = await fetcher(ORIGIN + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.timeout(15_000),
    })
  } catch { throw new BitrefillProviderError() }
  if (!result.ok) {
    await result.body?.cancel().catch(() => {})
    throw [401, 403, 429].includes(result.status) ? new BitrefillRefusedError() : new BitrefillProviderError()
  }
  const text = await result.text().catch(() => '')
  if (!text || text.length > MAX_RESPONSE) throw new BitrefillProviderError()
  // Do not expose JSON syntax errors: some engines echo the raw provider body.
  let json: unknown
  try { json = JSON.parse(text) } catch { throw new BitrefillProviderError() }
  return fields(fields(json).data)
}

function denomination(product: Fields, productId: string, value: bigint, faceCurrency: string): BitrefillProductSelection | null {
  if (product.id !== productId || !FACE_CURRENCY.test(faceCurrency) || product.currency !== faceCurrency ||
      product.in_stock !== true || product.recipient_type !== 'none' ||
      (product.type !== undefined && product.type !== 'gift_card')) return null
  const selection = { productId, faceValue: formatUsdcAtomic(value), faceCurrency }
  for (const entry of Array.isArray(product.packages) ? product.packages : []) {
    const pkg = fields(entry)
    if (atomic(pkg.value) !== value || pkg.in_stock === false) continue
    const id = pkg.package_id ?? pkg.id
    check(typeof id === 'string' || typeof id === 'number')
    return { ...selection, packageId: id }
  }
  if (!product.range) return null
  const range = fields(product.range)
  const min = atomic(range.min), max = atomic(range.max), step = atomic(range.step)
  return min !== null && max !== null && step !== null && step > 0n &&
    value >= min && value <= max && (value - min) % step === 0n ? selection : null
}

/** Exact configured SKU, face currency and denomination, in stock. */
export async function lookupBitrefillProduct(apiKey: string, productId: string, faceValue: string, faceCurrency: string, fetcher: BitrefillFetch = fetch): Promise<BitrefillProductSelection> {
  check(SKU.test(productId) && FACE_CURRENCY.test(faceCurrency))
  const value = atomic(faceValue)
  check(value !== null && value > 0n)
  const selection = denomination(await request(apiKey, '/v2/products/' + productId, fetcher), productId, value, faceCurrency)
  check(selection)
  return selection
}

function verifyProduct(raw: unknown, selection: BitrefillProductSelection): void {
  const product = fields(raw)
  const value = atomic(product.value)
  check(product.id === selection.productId && FACE_CURRENCY.test(selection.faceCurrency) &&
    product.currency === selection.faceCurrency && value !== null && value === atomic(selection.faceValue))
}

function soleOrder(invoice: Fields, selection: BitrefillProductSelection): Fields {
  check(Array.isArray(invoice.orders) && invoice.orders.length === 1)
  const order = fields(invoice.orders[0])
  check(typeof order.id === 'string' && ORDER_ID.test(order.id))
  verifyProduct(order.product, selection)
  return order
}

/**
 * Must be called at most once per order, after a durable "attempted" marker:
 * invoice creation has no upstream idempotency key. Payment method usdc_base,
 * one line, no account balance debit (the invoice stays unpaid until the Rozo
 * Intents payout pays it).
 */
export async function createUnpaidBitrefillInvoice(apiKey: string, selection: BitrefillProductSelection, fetcher: BitrefillFetch = fetch): Promise<UnpaidBitrefillInvoice> {
  const invoice = await request(apiKey, '/v2/invoices', fetcher, {
    products: [{
      product_id: selection.productId, quantity: 1,
      ...(selection.packageId !== undefined ? { package_id: selection.packageId } : { value: Number(selection.faceValue) }),
    }],
    payment_method: 'usdc_base',
  })
  const invoiceId = invoice.id
  check(isBitrefillUuid(invoiceId))
  try {
    const order = soleOrder(invoice, selection)
    const payment = fields(invoice.payment)
    check(payment.method === 'usdc_base' && payment.status === 'unpaid' && payment.currency === 'USDC')
    // For live v2 USDC invoices price is not the decimal transfer amount.
    // Cross-check the canonical decimal and atomic fields without rounding.
    const amount = atomic(payment.amount)
    const base = payment.amount_base
    check(amount !== null && amount > 0n && payment.decimals === 6)
    check(typeof base === 'number' && Number.isSafeInteger(base) && BigInt(base) === amount)
    check(typeof payment.address === 'string' && !bitrefillReceiverRefusal(payment.address) && !/^0x0{40}$/i.test(payment.address))
    const expiresAt = payment.expires_at
    check(typeof expiresAt === 'string' && Number.isFinite(Date.parse(expiresAt)))
    return { invoiceId, orderId: order.id as string, amount: formatUsdcAtomic(amount), address: payment.address, expiresAt: new Date(Date.parse(expiresAt)).toISOString() }
  } catch {
    // Safe correlation only. Never retain or log the raw vendor response.
    throw new BitrefillInvoiceDataError(invoiceId)
  }
}

const GIFT_URL = /^https:\/\/(?:www\.)?bitrefill\.com\/gift\/[a-zA-Z0-9_-]{1,160}$/
const secretText = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 512 && !/[\u0000-\u001f]/.test(v)
function safeLink(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 2048) return false
  try {
    const u = new URL(v)
    return u.protocol === 'https:' && !u.username && !u.password && u.href === v
  } catch { return false }
}

/**
 * Read the delivered card for exactly this invoice and its single order line.
 * Returns null while not delivered yet. Supports a redemption link only, a
 * code only, or code plus PIN. Never fetches or follows the link.
 */
export async function readBitrefillDelivery(apiKey: string, invoiceId: string, orderId: string, selection: BitrefillProductSelection, fetcher: BitrefillFetch = fetch): Promise<BitrefillDelivery | null> {
  check(isBitrefillUuid(invoiceId) && ORDER_ID.test(orderId))
  const invoice = await request(apiKey, '/v2/invoices/' + invoiceId, fetcher)
  check(invoice.id === invoiceId && soleOrder(invoice, selection).id === orderId)
  if (invoice.status !== 'all_delivered' || fields(invoice.payment).status !== 'complete') return null
  const order = await request(apiKey, '/v2/orders/' + orderId, fetcher)
  check(order.id === orderId && fields(order.invoice).id === invoiceId)
  verifyProduct(order.product, selection)
  if (order.status !== 'delivered') return null
  const out: BitrefillDelivery = {}
  if (order.redemption_info !== undefined && order.redemption_info !== null) {
    const r = fields(order.redemption_info)
    if (r.code !== undefined && r.code !== null && r.code !== '') { check(secretText(r.code)); out.code = r.code as string }
    if (r.pin !== undefined && r.pin !== null && r.pin !== '') { check(secretText(r.pin) && out.code); out.pin = r.pin as string }
    if (r.link !== undefined && r.link !== null && r.link !== '') { check(safeLink(r.link)); out.url = r.link }
  }
  if (order.gift_info !== undefined && order.gift_info !== null && !out.url) {
    const g = fields(order.gift_info)
    if (g.gift_url !== undefined) { check(typeof g.gift_url === 'string' && GIFT_URL.test(g.gift_url)); out.url = g.gift_url }
  }
  // Delivered without any redemption material is not claimable: reconcile.
  check(out.code || out.url)
  return out
}

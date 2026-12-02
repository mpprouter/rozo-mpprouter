// Provider API keys, invoice access tokens, and gift URLs never leave this adapter
// through errors. Only the authenticated orders API supplies redemption material.
import { bitrefillReceiverRefusal, isBitrefillUuid } from '../routes/bitrefill-binding'
import { formatUsdcAtomic, parseUsdcAtomic } from '../routes/checkout-web-pricing'

export const BITREFILL_GIFT_MAILBOX = 'bitrefill@muggles.io'
const ORIGIN = 'https://api.bitrefill.com'
const ORDER_ID = /^[a-zA-Z0-9_-]{1,128}$/
const SKU = /^[a-z0-9][a-z0-9_-]{0,127}$/
type Fields = Record<string, unknown>

/**
 * The card as the supplier sells it: face value in the card's own currency
 * (e.g. 50 SGD). This is never a USD or USDC amount; the payable USDC amount
 * comes only from the supplier's unpaid invoice.
 */
export interface BitrefillProductSelection {
  productId: string
  faceValue: string
  faceCurrency: string
  packageId?: string | number
}

export const FACE_CURRENCY = /^[A-Z]{3}$/
/** Face value as typed by a buyer: up to 2 decimals, positive, canonical form. */
export const FACE_VALUE = /^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/

export interface BitrefillDelivery {
  link: string
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('Bitrefill returned inconsistent order data')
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

async function request(apiKey: string, path: string, body?: unknown): Promise<Response> {
  check(apiKey && !/[\r\n]/.test(apiKey))
  const result = await fetch(ORIGIN + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Authorization: 'Bearer ' + apiKey,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error', signal: AbortSignal.timeout(15_000),
  })
  if (!result.ok) throw new Error('Bitrefill provider request failed (' + result.status + ')')
  return result
}

async function readData(apiKey: string, path: string): Promise<Fields> {
  const result = await request(apiKey, '/v2/' + path)
  // Do not expose JSON syntax errors: some engines echo the raw provider response.
  const json: unknown = await result.json().catch(() => null)
  return fields(fields(json).data)
}

// `atomic` here is a 6-decimal fixed-point reading of a face value in the
// product's own currency (the supplier's `currency` field), not USDC.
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

/** Both callers restrict productId to the configured gift-card catalog. */
export async function lookupBitrefillProduct(
  apiKey: string,
  productId: string,
  faceValue: string,
  faceCurrency: string,
): Promise<BitrefillProductSelection> {
  check(SKU.test(productId) && FACE_CURRENCY.test(faceCurrency))
  const value = atomic(faceValue)
  check(value !== null && value > 0n)
  const selection = denomination(await readData(apiKey, 'products/' + productId), productId, value, faceCurrency)
  check(selection)
  return selection
}

/**
 * A product the buyer can be offered: same country, in stock, sold in the
 * requested face currency at the requested denomination. A product in a
 * different face currency is reported separately so the agent asks the buyer
 * which currency they mean; it is never converted.
 */
export type RegionalMatch =
  | { productId: string; country: string; faceValue: string; faceCurrency: string }
  | { productId: string; country: string; otherFaceCurrency: string }

export async function findRegionalProduct(
  apiKey: string,
  productId: string,
  country: string,
  faceValue: string,
  faceCurrency: string,
): Promise<RegionalMatch | null> {
  check(SKU.test(productId) && FACE_CURRENCY.test(faceCurrency))
  const value = atomic(faceValue)
  check(value !== null && value > 0n)
  const product = await readData(apiKey, 'products/' + productId)
  check(product.id === productId)
  if (product.country_code !== country || product.in_stock !== true || product.recipient_type !== 'none' ||
      (product.type !== undefined && product.type !== 'gift_card')) return null
  check(typeof product.currency === 'string' && FACE_CURRENCY.test(product.currency))
  if (product.currency !== faceCurrency) return { productId, country, otherFaceCurrency: product.currency }
  if (!denomination(product, productId, value, faceCurrency)) return null
  return { productId, country, faceValue, faceCurrency }
}

/** The supplier's product on an invoice or order: id, face value and face currency all match. */
function verifyProduct(raw: unknown, selection: BitrefillProductSelection): void {
  const product = fields(raw)
  const value = atomic(product.value)
  check(
    product.id === selection.productId &&
      FACE_CURRENCY.test(selection.faceCurrency) &&
      product.currency === selection.faceCurrency &&
      value !== null &&
      value === atomic(selection.faceValue),
  )
}

function soleOrder(invoice: Fields, selection: BitrefillProductSelection): Fields {
  check(Array.isArray(invoice.orders) && invoice.orders.length === 1)
  const order = fields(invoice.orders[0])
  check(typeof order.id === 'string' && ORDER_ID.test(order.id))
  verifyProduct(order.product, selection)
  return order
}

/** Must be called once under a durable claim: invoice creation has no idempotency key. */
export async function createUnpaidBitrefillInvoice(apiKey: string, selection: BitrefillProductSelection, refundAddress?: string) {
  const result = await request(apiKey, '/v2/invoices', {
    products: [{
      product_id: selection.productId, quantity: 1,
      ...(selection.packageId !== undefined ? { package_id: selection.packageId } : { value: Number(selection.faceValue) }),
      gift: { recipient_email: BITREFILL_GIFT_MAILBOX, recipient_name: 'Rozo', sender_name: 'Rozo' },
    }],
    email: BITREFILL_GIFT_MAILBOX, send_email: true, payment_method: 'usdc_base',
    ...(refundAddress ? { refund_address: refundAddress } : {}),
  })
  const data = fields(await result.json().catch(() => null)).data
  const invoice = fields(data)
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
    return { invoiceId, orderId: order.id as string, amount: formatUsdcAtomic(amount), address: payment.address, expiresAt }
  } catch {
    // Safe correlation only. Never retain or log the raw vendor response.
    throw new BitrefillInvoiceDataError(invoiceId)
  }
}

export class BitrefillInvoiceDataError extends Error {
  constructor(readonly invoiceId: string) {
    super('Bitrefill invoice details require reconciliation')
  }
}

/** Return the same gift link sent to our mailbox; never fetch or follow that link. */
export async function readBitrefillDelivery(apiKey: string, invoiceId: string, orderId: string, selection: BitrefillProductSelection): Promise<BitrefillDelivery | null> {
  check(isBitrefillUuid(invoiceId) && ORDER_ID.test(orderId))
  const invoice = await readData(apiKey, 'invoices/' + invoiceId)
  check(invoice.id === invoiceId && soleOrder(invoice, selection).id === orderId)
  if (invoice.status !== 'all_delivered' || fields(invoice.payment).status !== 'complete') return null
  const order = await readData(apiKey, 'orders/' + orderId)
  check(order.id === orderId && fields(order.invoice).id === invoiceId)
  verifyProduct(order.product, selection)
  if (order.status !== 'delivered') return null
  check(order.is_gift === true)
  const gift = fields(order.gift_info)
  check(gift.recipient_email === BITREFILL_GIFT_MAILBOX)
  check(typeof gift.gift_url === 'string' && /^https:\/\/(?:www\.)?bitrefill\.com\/gift\/[a-zA-Z0-9_-]{1,160}$/.test(gift.gift_url))
  return { link: gift.gift_url }
}

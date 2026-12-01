import { afterEach, describe, expect, it, vi } from 'vitest'
import { BITREFILL_GIFT_MAILBOX, createUnpaidBitrefillInvoice, lookupBitrefillProduct, readBitrefillDelivery } from '../src/managed-bitrefill/procure'

const invoiceId = '01234567-1111-2222-3333-0123456789ab'
const orderId = '615b35e2f616a8092ee45aff'
const product = { id: 'steam-usa', currency: 'USD', value: '20' }
const selection = { productId: product.id, valueUsd: '20' }
const address = '0x' + '12'.repeat(20)
const payment = { method: 'usdc_base', currency: 'USDC', price: 19125001, amount: '19.125001', amount_base: 19125001, decimals: 6, expires_at: '2030-01-01T01:00:00Z', status: 'unpaid', address }
const invoice = { id: invoiceId, orders: [{ id: orderId, product }], payment }
const link = 'https://www.bitrefill.com/gift/gift-simulated'
const order = { id: orderId, invoice: { id: invoiceId }, product, status: 'delivered', is_gift: true, gift_info: { recipient_email: BITREFILL_GIFT_MAILBOX, gift_url: link } }

afterEach(() => vi.restoreAllMocks())

describe('Bitrefill managed procurement provider contract', () => {
  it('checks actual availability, denomination and product identity before creation', async () => {
    const net = vi.spyOn(globalThis, 'fetch')
    net.mockResolvedValueOnce(Response.json({data: {...product, recipient_type: 'none', in_stock: true, packages: [{id: 'steam-usa<&>20', value: 20}]}}))
    expect(await lookupBitrefillProduct('test', 'steam-usa', '20.00')).toEqual({...selection, packageId: 'steam-usa<&>20'})
    await expect(lookupBitrefillProduct('test', '../orders', '20')).rejects.toThrow()
    expect(net).toHaveBeenCalledTimes(1)
  })

  it('creates an unpaid Base USDC invoice addressed to our gift mailbox and pins its price', async () => {
    const net = vi.spyOn(globalThis, 'fetch')
    net.mockResolvedValueOnce(Response.json({data: invoice}))
    const result = await createUnpaidBitrefillInvoice('test', selection)
    expect(result).toMatchObject({invoiceId, orderId, address, amount: '19.125001'})
    const args = JSON.parse(String(net.mock.calls[0][1]?.body))
    expect(args.payment_method).toBe('usdc_base')
    expect(args.products[0]).toMatchObject({product_id: 'steam-usa', value: 20, gift: {recipient_email: BITREFILL_GIFT_MAILBOX}})
    expect(net.mock.calls.flatMap(([url, options]) => [String(url), options?.redirect])).toEqual([
      'https://api.bitrefill.com/v2/invoices', 'error',
    ])
  })

  it.each([
    {payment: {...payment, amount: '1.0000001'}}, {payment: {...payment, method: 'usdc_polygon'}}, {payment: {...payment, amount_base: 19}},
    {payment: {...payment, status: 'paid'}}, {orders: []}, {orders: [{id: orderId, product: {...product, value: '10'}}]},
  ])('rejects ambiguous invoice details without a second buy', async mutation => {
    const net = vi.spyOn(globalThis, 'fetch')
    net.mockResolvedValueOnce(Response.json({data: {...invoice, ...mutation}}))
    await expect(createUnpaidBitrefillInvoice('test', selection)).rejects.toThrow()
    expect(net).toHaveBeenCalledTimes(1)
  })

  it('delivers exactly the authenticated gift associated with the complete invoice', async () => {
    const net = vi.spyOn(globalThis, 'fetch')
    net.mockResolvedValueOnce(Response.json({data: {...invoice, status: 'pending'}}))
    await expect(readBitrefillDelivery('test', invoiceId, orderId, selection)).resolves.toBeNull()
    net.mockResolvedValueOnce(Response.json({data: {...invoice, status: 'all_delivered',payment:{...payment,status:'complete'}}})).mockResolvedValueOnce(Response.json({ data: order }))
    expect(await readBitrefillDelivery('test', invoiceId, orderId, selection)).toEqual({link})
    expect(net).toHaveBeenCalledTimes(3)
  })

  it.each([
    {invoice: {id: 'another-invoice'}}, {id: 'another-order'},
    {gift_info: {...order.gift_info, recipient_email: 'another@example.org'}},
    {gift_info: {...order.gift_info, gift_url: 'https://bitrefill.com.attacker.example/gift/test'}},
  ])('rejects mixed ownership and unsafe gift URLs', async mutation => {
    const net = vi.spyOn(globalThis, 'fetch')
    net.mockResolvedValueOnce(Response.json({data: {...invoice, status: 'all_delivered',payment:{...payment,status:'complete'}}}))
    net.mockResolvedValueOnce(Response.json({data: {...order, ...mutation}}))
    await expect(readBitrefillDelivery('test', invoiceId, orderId, selection)).rejects.toThrow('inconsistent order data')
  })
})

it('uses the supplier country, stock, currency and face value for managed catalog results', async () => {
  const { findRegionalProduct } = await import('../src/managed-bitrefill/procure')
  const product = {
    id: 'netflix-example', country_code: 'US', currency: 'USD', in_stock: true,
    recipient_type: 'none', packages: [{ id: 1, value: 20, in_stock: true }],
  }
  const read = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_u, init) => {
    expect(init?.method).toBe('GET')
    return Response.json({ data: product })
  })
  const search = (country: string, value: string) => findRegionalProduct('fixture', product.id, country, value)
  expect(await search('US', '20')).toEqual({ productId: product.id, country: 'US', currency: 'USD', valueUsd: '20' })
  expect(await search('SG', '20')).toBeNull()
  expect(await search('US', '25')).toBeNull()
  product.currency = 'SGD'
  expect(await search('US', '20')).toMatchObject({ unsupportedFaceCurrency: 'SGD' })
  product.currency = 'USD'; product.in_stock = false
  expect(await search('US', '20')).toBeNull()
  expect(read).toHaveBeenCalledTimes(5)
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import { BITREFILL_GIFT_MAILBOX, createUnpaidBitrefillInvoice, lookupBitrefillProduct, readBitrefillDelivery } from '../src/managed-bitrefill/procure'

const invoiceId = '01234567-1111-2222-3333-0123456789ab'
const orderId = '615b35e2f616a8092ee45aff'
const product = { id: 'steam-usa', currency: 'USD', value: '20' }
const selection = { productId: product.id, faceValue: '20', faceCurrency: 'USD' }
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
    expect(await lookupBitrefillProduct('test', 'steam-usa', '20.00', 'USD')).toEqual({...selection, packageId: 'steam-usa<&>20'})
    await expect(lookupBitrefillProduct('test', '../orders', '20', 'USD')).rejects.toThrow()
    // A USD card is never selected for a request in another face currency.
    net.mockResolvedValueOnce(Response.json({data: {...product, recipient_type: 'none', in_stock: true, packages: [{id: 'steam-usa<&>20', value: 20}]}}))
    await expect(lookupBitrefillProduct('test', 'steam-usa', '20', 'SGD')).rejects.toThrow()
    expect(net).toHaveBeenCalledTimes(2)
  })

  it('keeps an SGD face value in SGD and takes the payable USDC amount only from the unpaid invoice', async () => {
    const sgd = { id: 'grabfood-singapore', currency: 'SGD', value: '50' }
    const net = vi.spyOn(globalThis, 'fetch')
    net.mockResolvedValueOnce(Response.json({data: {...sgd, country_code: 'SG', recipient_type: 'none', in_stock: true, packages: [{id: 'grabfood-singapore<&>50', value: 50}]}}))
    const chosen = await lookupBitrefillProduct('test', 'grabfood-singapore', '50', 'SGD')
    expect(chosen).toEqual({ productId: 'grabfood-singapore', faceValue: '50', faceCurrency: 'SGD', packageId: 'grabfood-singapore<&>50' })
    const usdc = { ...payment, amount: '38.912345', amount_base: 38912345 }
    net.mockResolvedValueOnce(Response.json({data: { id: invoiceId, orders: [{ id: orderId, product: sgd }], payment: usdc }}))
    const created = await createUnpaidBitrefillInvoice('test', chosen)
    expect(created).toMatchObject({ amount: '38.912345' })
    expect(JSON.parse(String(net.mock.calls[1][1]?.body)).products[0]).toMatchObject({ product_id: 'grabfood-singapore', package_id: 'grabfood-singapore<&>50' })
    // The invoice line must be the same card in the same currency.
    for (const wrong of [{ ...sgd, currency: 'USD' }, { ...sgd, value: '40' }, { ...sgd, currency: 'MYR' }]) {
      net.mockResolvedValueOnce(Response.json({data: { id: invoiceId, orders: [{ id: orderId, product: wrong }], payment: usdc }}))
      await expect(createUnpaidBitrefillInvoice('test', chosen)).rejects.toThrow()
    }
    // Delivery is verified against the supplier order: id, product, face value
    // and currency, gift recipient and status.
    const complete = { id: invoiceId, orders: [{ id: orderId, product: sgd }], payment: { ...usdc, status: 'complete' }, status: 'all_delivered' }
    const sgdOrder = { ...order, product: sgd }
    net.mockResolvedValueOnce(Response.json({ data: complete })).mockResolvedValueOnce(Response.json({ data: sgdOrder }))
    expect(await readBitrefillDelivery('test', invoiceId, orderId, chosen)).toEqual({ link })
    for (const mutation of [{ product: { ...sgd, currency: 'USD' } }, { status: 'processing' }]) {
      net.mockResolvedValueOnce(Response.json({ data: complete })).mockResolvedValueOnce(Response.json({ data: { ...sgdOrder, ...mutation } }))
      const read = readBitrefillDelivery('test', invoiceId, orderId, chosen)
      if ('status' in mutation) await expect(read).resolves.toBeNull()
      else await expect(read).rejects.toThrow('inconsistent order data')
    }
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
  const search = (country: string, value: string, currency = 'USD') => findRegionalProduct('fixture', product.id, country, value, currency)
  expect(await search('US', '20')).toEqual({ productId: product.id, country: 'US', faceValue: '20', faceCurrency: 'USD' })
  expect(await search('SG', '20')).toBeNull()
  expect(await search('US', '25')).toBeNull()
  product.currency = 'SGD'
  // The buyer asked for USD; the card is SGD: reported, never converted.
  expect(await search('US', '20')).toEqual({ productId: product.id, country: 'US', otherFaceCurrency: 'SGD' })
  expect(await search('US', '20', 'SGD')).toEqual({ productId: product.id, country: 'US', faceValue: '20', faceCurrency: 'SGD' })
  product.currency = 'USD'; product.in_stock = false
  expect(await search('US', '20')).toBeNull()
  expect(read).toHaveBeenCalledTimes(6)
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import { readMailboxReceipt } from '../src/managed-bitrefill/mailbox'

const id = '01234567-1111-2222-3333-0123456789ab'
const otherId = '01234567-1111-2222-3333-0123456789ac'
const receipt = { from: 'bounces@cioeu91833.bitrefill.com', to:'bitrefill@muggles.io', text: 'Use the invoice ID for your order.\r\nInvoice ID: '+id+'\r\n' }

afterEach(() => vi.restoreAllMocks())

describe('named gift mailbox receipt evidence', () => {
  it('accepts only the labeled invoice and fetches no mail links', async () => {
    const net = vi.spyOn(globalThis,'fetch').mockResolvedValue(Response.json({inbox:'bitrefill',messages:[receipt]}))
    expect(await readMailboxReceipt('test',id.toUpperCase())).toBe(true)
    expect(net).toHaveBeenCalledOnce()
    expect(net.mock.calls[0][0]).toBe('https://muggles-mail.eng3798.workers.dev/me/messages?limit=100')
    expect(net.mock.calls[0][1]?.redirect).toBe('error')
  })
  it.each([
    {to:'someone@muggles.io'}, {from:'a@bitrefill.com.spam.example'}, {from:'a@lookalikebitrefill.com'},
    {text:id}, {text:'Invoice ID: '+otherId}, {text:receipt.text+'Invoice ID: '+otherId}, {text:'Invoice ID: '+id+'x'},
  ])('ignores ambiguous or misaddressed evidence', async mutation => {
    vi.spyOn(globalThis,'fetch').mockResolvedValue(Response.json({inbox:'bitrefill',messages:[{...receipt,...mutation}]}))
    expect(await readMailboxReceipt('test',id)).toBe(false)
  })
  it('rejects a different scoped mailbox', async () => {
    vi.spyOn(globalThis,'fetch').mockResolvedValue(Response.json({inbox:'other',messages:[receipt]}))
    await expect(readMailboxReceipt('test',id)).rejects.toThrow('Unexpected Bitrefill receipt mailbox')
  })
})

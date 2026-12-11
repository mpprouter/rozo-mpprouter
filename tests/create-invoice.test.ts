import { describe, it, expect } from 'vitest'
import {
  computeCallerPaysAtomic,
  parseUsdc,
  formatUsdc,
  formatTitleAmount,
  buildTitle,
  buildFullAmountTitle,
  resolveSource,
  resolveClient,
  buildCheckoutTitle,
} from '../src/routes/create-invoice'
import {
  createQuoteReceipt,
  verifyQuoteReceipt,
} from '../src/routes/quote-receipt'
import {
  computeServiceFeeAtomic,
  isFeeEligibleMerchant,
  parseCheckoutWebFeeBps,
  resolveCheckoutPricing,
  resolveTrustedCheckoutChannel,
} from '../src/routes/checkout-web-pricing'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'

async function channelProof(ref: string, secret: string, now = Math.floor(Date.now() / 1000)): Promise<string> {
  const encoder = new TextEncoder()
  const b64 = (bytes: Uint8Array) => {
    let binary = ''
    for (const byte of bytes) binary += String.fromCharCode(byte)
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  }
  const refHash = b64(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(ref))))
  const payload = b64(encoder.encode(JSON.stringify({ v: 1, channel: 'agent-beta', refHash, iat: now, exp: now + 60 })))
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(payload)))
  return `${payload}.${b64(signature)}`
}

describe('quote receipt', () => {
  it('round-trips a signed quote and binds it to the payment id', async () => {
    const receipt = await createQuoteReceipt(
      'pl_test123',
      '105',
      'OpenRouter, Inc.',
      'test-secret',
      1_000,
    )
    await expect(
      verifyQuoteReceipt(receipt, 'pl_test123', 'test-secret', 1_001),
    ).resolves.toMatchObject({
      paymentId: 'pl_test123',
      amount: '105',
      merchant: 'OpenRouter, Inc.',
    })
    await expect(
      verifyQuoteReceipt(receipt, 'pl_other', 'test-secret', 1_001),
    ).resolves.toBeNull()
  })

  it('rejects tampered and expired receipts', async () => {
    const receipt = await createQuoteReceipt(
      'pl_test123',
      '105',
      'OpenRouter, Inc.',
      'test-secret',
      1_000,
    )
    await expect(
      verifyQuoteReceipt(`${receipt}x`, 'pl_test123', 'test-secret', 1_001),
    ).resolves.toBeNull()
    await expect(
      verifyQuoteReceipt(receipt, 'pl_test123', 'test-secret', 1_599),
    ).resolves.not.toBeNull()
    await expect(
      verifyQuoteReceipt(receipt, 'pl_test123', 'test-secret', 1_601),
    ).resolves.toBeNull()
  })

  it('rejects a signed v3 receipt above the code-level 100 bps ceiling', async () => {
    const receipt = await createQuoteReceipt(
      'pl_test123',
      '10',
      'OpenRouter, Inc.',
      'test-secret',
      1_000,
      {
        original: '10',
        serviceFee: '0.101',
        callerPays: '10.101',
        feeBps: 101,
        pricingVersion: 'checkout-web-fee-v3',
        client: null,
        channel: null,
      },
    )
    await expect(
      verifyQuoteReceipt(receipt, 'pl_test123', 'test-secret', 1_001),
    ).resolves.toBeNull()
  })

  it('is issued by quote-invoice and can be verified against its link id', async () => {
    const { handleQuoteInvoice } = await import('../src/routes/pay-invoice-admin')
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          linkId: 'paymentSession_test123',
          merchant: 'OpenRouter, Inc.',
          invoice: { amount: '1.05' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch
    try {
      const response = await handleQuoteInvoice(
        new Request('https://mpp.test/quote-invoice', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ payment_id: 'paymentSession_test123' }),
        }),
        { PAYINVOICE_ADMIN_SECRET: 'test-secret' } as import('../src/index').Env,
      )
      const body = await response.json() as any
      expect(response.status).toBe(200)
      expect(body.quoteReceipt).toEqual(expect.any(String))
      await expect(
        verifyQuoteReceipt(
          body.quoteReceipt,
          'paymentSession_test123',
          'test-secret',
        ),
      ).resolves.toMatchObject({ amount: '1.05', merchant: 'OpenRouter, Inc.' })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('binds the browser fee snapshot and returns the same priced quote', async () => {
    const { handleQuoteInvoice } = await import('../src/routes/pay-invoice-admin')
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      Response.json({
        linkId: 'pl_fee_quote',
        merchant: 'OpenRouter, Inc.',
        invoice: { amount: '10.01' },
      })) as typeof fetch
    try {
      const response = await handleQuoteInvoice(
        new Request('https://mpp.test/quote-invoice', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            payment_id: 'pl_fee_quote',
            client: 'rozo-checkout-web',
          }),
        }),
        {
          PAYINVOICE_ADMIN_SECRET: 'test-secret',
          CHECKOUT_WEB_FEE_BPS: '100',
        } as import('../src/index').Env,
      )
      const body = await response.json() as any
      expect(body).toMatchObject({
        original: '10.01',
        serviceFee: '0.11',
        callerPays: '10.12',
        feeBps: 100,
        pricingVersion: 'checkout-web-fee-v3',
      })
      expect(body.quote.callerPaysAtomicUsdc).toBe('10120000')
      await expect(
        verifyQuoteReceipt(body.quoteReceipt, 'pl_fee_quote', 'test-secret'),
      ).resolves.toMatchObject({
        v: 3,
        client: null,
        channel: null,
        original: '10.01',
        serviceFee: '0.11',
        callerPays: '10.12',
        feeBps: 100,
      })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('prices a lookalike or absent client label exactly like the browser', async () => {
    const { handleQuoteInvoice } = await import('../src/routes/pay-invoice-admin')
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () => Response.json({
      linkId: 'pl_fee_quote',
      merchant: 'OpenRouter, Inc.',
      invoice: { amount: '10' },
    })) as typeof fetch
    try {
      const response = await handleQuoteInvoice(
        new Request('https://mpp.test/quote-invoice', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            payment_id: 'pl_fee_quote',
            client: 'rozo-checkout-web!!!',
          }),
        }),
        {
          PAYINVOICE_ADMIN_SECRET: 'test-secret',
          CHECKOUT_WEB_FEE_BPS: '100',
        } as import('../src/index').Env,
      )
      const body = await response.json() as any
      expect(body.feeBps).toBe(100)
      expect(body.serviceFee).toBe('0.1')
      await expect(
        verifyQuoteReceipt(body.quoteReceipt, 'pl_fee_quote', 'test-secret'),
      ).resolves.toMatchObject({ client: null, feeBps: 100 })
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

describe('browser checkout fee policy', () => {
  it('authenticates only a fresh proof bound to the exact invoice reference', async () => {
    const proof = await channelProof('coinbase:pl_x', 'server-only-secret', 1_000)
    const config = { agentBetaSecret: 'server-only-secret', agentBetaFeeBps: '0' }
    await expect(resolveTrustedCheckoutChannel(
      new Request('https://mpp.test', { headers: { 'x-rozo-checkout-channel-proof': proof } }),
      'coinbase:pl_x',
      config,
      1_001,
    )).resolves.toEqual({ id: 'agent-beta', feeBps: 0 })
    await expect(resolveTrustedCheckoutChannel(
      new Request('https://mpp.test', { headers: { 'x-rozo-checkout-channel-proof': proof } }),
      'coinbase:pl_other',
      config,
      1_001,
    )).resolves.toBeNull()
    await expect(resolveTrustedCheckoutChannel(
      new Request('https://mpp.test', { headers: { 'x-rozo-checkout-channel-proof': proof } }),
      'coinbase:pl_x',
      { ...config, agentBetaFeeBps: 'not-a-rate' },
      1_001,
    )).resolves.toBeNull()
  })

  it('uses the authenticated Agent rate while a spoofed client label stays on the default rate', async () => {
    const { handleQuoteInvoice } = await import('../src/routes/pay-invoice-admin')
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () => Response.json({
      linkId: 'pl_channel_fee',
      merchant: 'OpenRouter, Inc.',
      invoice: { amount: '10' },
    })) as typeof fetch
    const env = {
      PAYINVOICE_ADMIN_SECRET: 'test-secret',
      CHECKOUT_WEB_FEE_BPS: '100',
      CHECKOUT_AGENT_BETA_CHANNEL_SECRET: 'server-only-secret',
      CHECKOUT_AGENT_BETA_FEE_BPS: '0',
    } as import('../src/index').Env
    try {
      const spoofed = await handleQuoteInvoice(new Request('https://mpp.test/quote-invoice', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ payment_id: 'pl_channel_fee', client: 'agent-beta' }),
      }), env)
      expect(await spoofed.json()).toMatchObject({ feeBps: 100, serviceFee: '0.1' })

      const proof = await channelProof('coinbase:pl_channel_fee', 'server-only-secret')
      const authenticated = await handleQuoteInvoice(new Request('https://mpp.test/quote-invoice', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-rozo-checkout-channel-proof': proof,
        },
        body: JSON.stringify({ payment_id: 'pl_channel_fee', client: 'anything' }),
      }), env)
      const body = await authenticated.json() as any
      expect(body).toMatchObject({ feeBps: 0, serviceFee: '0', callerPays: '10' })
      await expect(verifyQuoteReceipt(body.quoteReceipt, 'pl_channel_fee', 'test-secret'))
        .resolves.toMatchObject({ v: 3, channel: 'agent-beta', feeBps: 0 })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('charges every merchant on the checkout product line; the exemption set is empty', () => {
    for (const merchant of [
      'OpenRouter, Inc.',
      'OpenRouter',
      'Venice.ai',
      'Porkbun,LLC',
      'Ledgerly LLC',
      'QuikNode',
      'Compass Mining',
      'Some Merchant Nobody Has Seen Yet',
    ]) {
      expect(isFeeEligibleMerchant(merchant)).toBe(true)
    }
  })

  it('rounds a non-divisible 1% fee up to the next whole cent', () => {
    // $10.000001 -> 10.000001 cents -> 11 cents
    expect(computeServiceFeeAtomic(10_000_001n, 100)).toBe(110_000n)
    // dust still pays the 1-cent floor
    expect(computeServiceFeeAtomic(1n, 100)).toBe(10_000n)
    // $1.05 -> $0.0105 -> $0.02, so the user sees $1.07, never $1.0605
    expect(computeServiceFeeAtomic(1_050_000n, 100)).toBe(20_000n)
    // exact cents stay exact: $10 -> $0.10
    expect(computeServiceFeeAtomic(10_000_000n, 100)).toBe(100_000n)
  })

  it('defaults malformed, fractional, negative, and above-canary config to 0', () => {
    for (const raw of [undefined, '', '1.5', '-1', '101', '10000', 'abc']) {
      expect(parseCheckoutWebFeeBps(raw)).toBe(0)
    }
    expect(parseCheckoutWebFeeBps('100')).toBe(100)
  })

  it('hard-caps fee math at the approved 1% canary boundary', () => {
    expect(() => computeServiceFeeAtomic(10_000_000n, 101)).toThrow()
  })

  it('prices by product line: any merchant, regardless of the self-declared client', () => {
    for (const merchant of ['OpenRouter, Inc.', 'Venice.ai', 'Porkbun,LLC', 'openrouter']) {
      const priced = resolveCheckoutPricing(10_000_000n, merchant, '100')
      expect(priced.feeBps).toBe(100)
      expect(priced.serviceFeeAtomic).toBe(100_000n)
      expect(priced.callerPaysAtomic).toBe(10_100_000n)
    }
    // The env gate is the only off switch.
    expect(resolveCheckoutPricing(10_000_000n, 'Venice.ai', '0').feeBps).toBe(0)
    expect(resolveCheckoutPricing(10_000_000n, 'Venice.ai', undefined).feeBps).toBe(0)
  })

  it('shows the charged total and the Rozo attribution in the display title', () => {
    const pricing = resolveCheckoutPricing(10_000_000n, 'OpenRouter', '100')
    expect(buildCheckoutTitle('OpenRouter', pricing)).toBe(
      'Pay OpenRouter $10.10 via Rozo',
    )

    const subCent = resolveCheckoutPricing(10_010_000n, 'OpenRouter', '100')
    expect(buildCheckoutTitle('OpenRouter', subCent)).toBe(
      'Pay OpenRouter $10.12 via Rozo',
    )

    // Zero fee keeps the attribution so the checkout line reads the same
    // whether or not a fee applies.
    const free = resolveCheckoutPricing(10_000_000n, 'OpenRouter', '0')
    expect(buildCheckoutTitle('OpenRouter', free)).toBe('Pay OpenRouter $10 via Rozo')
  })
})

describe('parseUsdc', () => {
  it('parses integer dollars', () => {
    expect(parseUsdc('105')).toBe(105_000_000n)
  })

  it('parses .00 suffix', () => {
    expect(parseUsdc('10.00')).toBe(10_000_000n)
  })

  it('parses 2-decimal cents', () => {
    expect(parseUsdc('9.52')).toBe(9_520_000n)
  })

  it('parses full 6-decimal precision', () => {
    expect(parseUsdc('9.523809')).toBe(9_523_809n)
  })

  it('truncates beyond 6 decimals', () => {
    expect(parseUsdc('1.1234567')).toBe(1_123_456n)
  })

  it('rejects garbage', () => {
    expect(() => parseUsdc('abc')).toThrow()
  })
})

describe('formatUsdc', () => {
  it('strips trailing zeros', () => {
    expect(formatUsdc(100_000_000n)).toBe('100')
    expect(formatUsdc(10_000_000n)).toBe('10')
  })

  it('keeps non-zero fraction', () => {
    expect(formatUsdc(9_520_000n)).toBe('9.52')
    expect(formatUsdc(9_523_809n)).toBe('9.523809')
  })
})

describe('formatTitleAmount', () => {
  it('renders integers without decimal', () => {
    expect(formatTitleAmount(100_000_000n)).toBe('$100')
    expect(formatTitleAmount(5_000_000n)).toBe('$5')
  })

  it('renders non-integers with 2 decimals (truncated)', () => {
    expect(formatTitleAmount(9_520_000n)).toBe('$9.52')
    expect(formatTitleAmount(9_523_809n)).toBe('$9.52') // truncate, not round
  })

  it('handles $0.48 case', () => {
    expect(formatTitleAmount(480_000n)).toBe('$0.48')
  })
})

describe('computeCallerPaysAtomic — reference cases', () => {
  // Each row: invoice (USD) → expected callerPays (USD), expected discount (USD)
  const cases: Array<[string, string, string]> = [
    // small invoice: ratio (×100/105) wins over (invoice - 5)
    ['10', '9.523809', '0.476191'],
    ['50', '47.619047', '2.380953'],
    // breakeven: both formulas give the same answer
    ['105', '100', '5'],
    // large invoice: (invoice - 5) wins; discount capped at exactly $5
    ['210', '205', '5'],
    ['1000', '995', '5'],
  ]

  for (const [invoiceStr, expectedPaysStr, expectedDiscountStr] of cases) {
    it(`$${invoiceStr} → caller pays $${expectedPaysStr} (discount $${expectedDiscountStr})`, () => {
      const invoice = parseUsdc(invoiceStr)
      const pays = computeCallerPaysAtomic(invoice)
      const discount = invoice - pays
      expect(formatUsdc(pays)).toBe(expectedPaysStr)
      expect(formatUsdc(discount)).toBe(expectedDiscountStr)
      // Hard invariant: discount must never exceed $5.
      expect(discount).toBeLessThanOrEqual(5_000_000n)
    })
  }

  it('handles tiny invoices (under $5) without going negative', () => {
    // For $1 invoice: (invoice - 5) would be negative, so we clamp to 0
    // and use the ratio: 1 × 100 / 105 = 0.952380
    const invoice = parseUsdc('1')
    const pays = computeCallerPaysAtomic(invoice)
    expect(pays).toBeGreaterThan(0n)
    expect(pays).toBeLessThanOrEqual(invoice)
    // 1 × 1_000_000 × 100 / 105 = 952_380 atomic → formatUsdc strips
    // the trailing zero and returns "0.95238".
    expect(pays).toBe(952_380n)
    expect(formatUsdc(pays)).toBe('0.95238')
  })
})

describe('buildTitle', () => {
  it('formats the OpenRouter $105 → $100 example', () => {
    const title = buildTitle('OpenRouter, Inc.', parseUsdc('105'), parseUsdc('100'))
    expect(title).toBe('Pay OpenRouter, Inc. $100 (originally $105, $5 Discount)')
  })

  it('formats a small invoice with non-integer callerPays', () => {
    const invoice = parseUsdc('10')
    const pays = computeCallerPaysAtomic(invoice)
    const title = buildTitle('Acme', invoice, pays)
    // $10 - $9.523809 = $0.476191, displayed as $0.47 (truncated)
    expect(title).toBe('Pay Acme $9.52 (originally $10, $0.47 Discount)')
  })

  it('formats a large invoice with $5 cap', () => {
    const invoice = parseUsdc('210')
    const pays = computeCallerPaysAtomic(invoice)
    const title = buildTitle('OpenRouter, Inc.', invoice, pays)
    expect(title).toBe('Pay OpenRouter, Inc. $205 (originally $210, $5 Discount)')
  })
})

describe('buildFullAmountTitle (OpenRouter line — no discount)', () => {
  it('renders the full invoice amount with no discount clause', () => {
    expect(buildFullAmountTitle('OpenRouter, Inc.', parseUsdc('105'))).toBe(
      'Pay OpenRouter, Inc. $105',
    )
  })
  it('renders non-integer amounts to 2 decimals', () => {
    expect(buildFullAmountTitle('Acme', parseUsdc('9.52'))).toBe('Pay Acme $9.52')
  })
  it('has no "originally" / "Discount" text', () => {
    const t = buildFullAmountTitle('OpenRouter, Inc.', parseUsdc('210'))
    expect(t).not.toMatch(/originally/i)
    expect(t).not.toMatch(/discount/i)
  })
})

describe('resolveSource', () => {
  it('defaults to Base USDC when no source given', () => {
    const r = resolveSource(undefined)
    expect(r.error).toBeUndefined()
    expect(r.resolved).toEqual({
      chainId: '8453',
      tokenSymbol: 'USDC',
      tokenAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      warnings: [],
    })
  })

  it('defaults to Base USDC when source is null', () => {
    const r = resolveSource(null)
    expect(r.resolved?.chainId).toBe('8453')
  })

  it('resolves Stellar USDC and injects the canonical issuer', () => {
    const r = resolveSource({ chainId: 1500, tokenSymbol: 'USDC' })
    expect(r.error).toBeUndefined()
    expect(r.resolved?.chainId).toBe('1500')
    expect(r.resolved?.tokenSymbol).toBe('USDC')
    expect(r.resolved?.tokenAddress).toBe(
      'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
    )
    expect(r.resolved?.warnings).toEqual([])
  })

  it('resolves Arc USDC to the canonical ERC-20 view (founder 2026-10-28)', () => {
    // Arc: the 6-decimal ERC-20 view, never the native (18-decimal) balance.
    expect(resolveSource({ chainId: 5042, tokenSymbol: 'USDC' }).resolved?.tokenAddress).toBe('0x3600000000000000000000000000000000000000')
  })

  it('accepts Celo USDT / USDC (official); refuses native CELO, Arc USDT and native Arc coins', () => {
    expect(resolveSource({ chainId: 5042, tokenSymbol: 'USDT' }).error?.code).toBe('UNSUPPORTED_SOURCE')
    expect(resolveSource({ chainId: 42220, tokenSymbol: 'USDC' }).resolved?.tokenAddress).toBe('0xcebA9300f2b948710d2653dD7B07f33A8B32118C')
    expect(resolveSource({ chainId: 42220, tokenSymbol: 'USDT' }).resolved?.tokenAddress).toBe('0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e')
    expect(resolveSource({ chainId: 42220, tokenSymbol: 'CELO' }).error).toBeDefined()
    expect(resolveSource({ chainId: 5042, tokenSymbol: 'ETH' }).error).toBeDefined()
  })

  it('accepts chainId as a string', () => {
    const r = resolveSource({ chainId: '1500', tokenSymbol: 'USDC' })
    expect(r.resolved?.chainId).toBe('1500')
  })

  it('uppercases tokenSymbol', () => {
    const r = resolveSource({ chainId: 1, tokenSymbol: 'usdt' })
    expect(r.resolved?.tokenSymbol).toBe('USDT')
    expect(r.resolved?.tokenAddress).toBe('0xdAC17F958D2ee523a2206206994597C13D831ec7')
  })

  it('resolves Ethereum USDC and USDT to correct contracts', () => {
    expect(resolveSource({ chainId: 1, tokenSymbol: 'USDC' }).resolved?.tokenAddress).toBe(
      '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    )
    expect(resolveSource({ chainId: 1, tokenSymbol: 'USDT' }).resolved?.tokenAddress).toBe(
      '0xdAC17F958D2ee523a2206206994597C13D831ec7',
    )
  })

  it('ignores caller-supplied tokenAddress and warns', () => {
    const r = resolveSource({
      chainId: 1500,
      tokenSymbol: 'USDC',
      tokenAddress: 'USDC:GBADTESTNETWRONGISSUERABCDEFGHIJKLMNOPQR',
    })
    expect(r.resolved?.tokenAddress).toBe(
      'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
    )
    expect(r.resolved?.warnings).toHaveLength(1)
    expect(r.resolved?.warnings[0]).toMatch(/ignored/i)
    expect(r.resolved?.warnings[0]).toMatch(/tokenAddress/)
  })

  it('rejects unsupported chainId', () => {
    const r = resolveSource({ chainId: 42, tokenSymbol: 'USDC' })
    expect(r.resolved).toBeUndefined()
    expect(r.error?.code).toBe('UNSUPPORTED_SOURCE')
    expect(r.error?.message).toMatch(/42/)
    expect(r.error?.supported).toBeDefined()
  })

  it('rejects USDT on Base (whitelist enforced)', () => {
    const r = resolveSource({ chainId: 8453, tokenSymbol: 'USDT' })
    expect(r.error?.code).toBe('UNSUPPORTED_SOURCE')
    expect(r.error?.message).toMatch(/USDT/)
    expect(r.error?.message).toMatch(/8453/)
  })

  it('rejects USDT on Stellar (only USDC supported there)', () => {
    const r = resolveSource({ chainId: 1500, tokenSymbol: 'USDT' })
    expect(r.error?.code).toBe('UNSUPPORTED_SOURCE')
  })

  it('rejects EURC (intentionally not in whitelist)', () => {
    const r = resolveSource({ chainId: 1, tokenSymbol: 'EURC' })
    expect(r.error?.code).toBe('UNSUPPORTED_SOURCE')
  })

  it('rejects missing chainId', () => {
    const r = resolveSource({ tokenSymbol: 'USDC' })
    expect(r.error?.code).toBe('INVALID_SOURCE')
    expect(r.error?.message).toMatch(/chainId/)
  })

  it('rejects missing tokenSymbol', () => {
    const r = resolveSource({ chainId: 1500 })
    expect(r.error?.code).toBe('INVALID_SOURCE')
    expect(r.error?.message).toMatch(/tokenSymbol/)
  })

  it('rejects non-object source', () => {
    const r = resolveSource('stellar')
    expect(r.error?.code).toBe('INVALID_SOURCE')
  })

  it('resolves Lightning BTC (empty tokenAddress, no chain contract)', () => {
    const r = resolveSource({ chainId: 'lightning', tokenSymbol: 'BTC' })
    expect(r.error).toBeUndefined()
    expect(r.resolved).toEqual({
      chainId: 'lightning',
      tokenSymbol: 'BTC',
      tokenAddress: '',
      warnings: [],
    })
  })

  it('uppercases lightning tokenSymbol (btc → BTC)', () => {
    const r = resolveSource({ chainId: 'lightning', tokenSymbol: 'btc' })
    expect(r.resolved?.tokenSymbol).toBe('BTC')
  })

  it('rejects non-BTC token on lightning', () => {
    const r = resolveSource({ chainId: 'lightning', tokenSymbol: 'USDC' })
    expect(r.resolved).toBeUndefined()
    expect(r.error?.code).toBe('UNSUPPORTED_SOURCE')
    expect(r.error?.message).toMatch(/BTC/)
  })
})

// ── OpenRouter / Coinbase line: appId, no-discount, exactIn/exactOut split ───
// These drive handleCreateInvoice through the (non-Stripe) Coinbase path with a
// mocked quote-invoice upstream and a mocked Rozo intents API, then assert the
// intent-create body Rozo receives.
describe('handleCreateInvoice — OpenRouter/Coinbase line', () => {
  function makeEnv(feeBps?: string) {
    return {
      PAYINVOICE_ADMIN_SECRET: 'test-admin-secret',
      ROZO_INTENTS_API_KEY: 'test-key',
      ATOMIC_STORE: makeAtomicStoreMock(),
      CHECKOUT_WEB_FEE_BPS: feeBps,
    } as unknown as import('../src/index').Env
  }

  // Runs the handler with a body, capturing the JSON body POSTed to the Rozo
  // intents create endpoint. Quote upstream returns a fixed $105 OpenRouter
  // invoice; the order-lookup returns 404 (idempotency miss).
  async function run(
    body: Record<string, unknown>,
    feeBps?: string,
    merchant = 'OpenRouter, Inc.',
    quoteResponses: Response[] = [],
  ) {
    const { handleCreateInvoice } = await import('../src/routes/create-invoice')
    let createBody: any = null
    let quoteFetches = 0
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: any, init?: any) => {
      const u = typeof input === 'string' ? input : (input instanceof URL ? input.href : input.url)
      if (u.includes('/quote-invoice')) {
        quoteFetches += 1
        const injected = quoteResponses.shift()
        if (injected) return injected
        return new Response(
          JSON.stringify({
            invoice: { amount: '105' },
            merchant,
            linkId: 'pl_test123',
          }),
          { status: 200 },
        )
      }
      if (u.includes('/payments/order/')) {
        return new Response('{"error":{"code":"paymentNotFound","message":"Payment not found"}}', { status: 404 }) // idempotency miss
      }
      // The create call is a POST to the payment-api root.
      if (u.includes('/payment-api')) {
        createBody = init?.body ? JSON.parse(init.body) : null
        return new Response(
          JSON.stringify({ id: 'rozo-1', paymentLink: 'https://pay.rozo.ai/x', expiresAt: '2999-01-01T00:00:00.000Z' }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 200 })
    }) as typeof fetch
    try {
      const req = new Request('https://mpp.test/create-invoice', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const res = await handleCreateInvoice(req, makeEnv(feeBps))
      const json = JSON.parse(await res.text())
      return { status: res.status, json, createBody, quoteFetches }
    } finally {
      globalThis.fetch = originalFetch
    }
  }

  it('EVM default source → exactIn, appId=merchant_openrouter, full amount (no discount)', async () => {
    const { status, json, createBody } = await run({ payment_id: 'pl_test123' })
    expect(status).toBe(200)
    expect(createBody.appId).toBe('merchant_openrouter')
    expect(createBody.type).toBe('exactIn')
    // Full amount — NOT the discounted 100.
    expect(createBody.source.amount).toBe('105')
    expect(createBody.source.chainId).toBe('8453')
    expect(createBody.destination.amount).toBeUndefined()
    // Response reflects no discount.
    expect(json.callerPays).toBe('105')
    expect(json.discount).toBe('0')
    expect(json.title).toBe('Pay OpenRouter, Inc. $105 via Rozo')
  })

  it('retries a transient Coinbase session-readiness conflict before declaring the link expired', async () => {
    const transient = new Response(
      JSON.stringify({
        code: 'LINK_USED_OR_EXPIRED',
        message: 'Payment link has already been used or has expired.',
      }),
      { status: 409 },
    )
    const ready = new Response(
      JSON.stringify({
        invoice: { amount: '105' },
        merchant: 'OpenRouter, Inc.',
        linkId: 'paymentSession_test123',
      }),
      { status: 200 },
    )
    const { status, json, quoteFetches } = await run(
      { payment_id: 'paymentSession_test123' },
      undefined,
      'OpenRouter, Inc.',
      [transient, ready],
    )
    expect(status).toBe(200)
    expect(json.linkId).toBe('paymentSession_test123')
    expect(quoteFetches).toBe(2)
  })

  it('retries when LINK_USED_OR_EXPIRED is nested even if a different top-level code exists', async () => {
    const nestedConflict = new Response(
      JSON.stringify({
        code: 'UPSTREAM_ERROR',
        error: { code: 'LINK_USED_OR_EXPIRED' },
      }),
      { status: 409 },
    )
    const ready = new Response(
      JSON.stringify({
        invoice: { amount: '105' },
        merchant: 'OpenRouter, Inc.',
        linkId: 'paymentSession_test123',
      }),
      { status: 200 },
    )
    const { status, quoteFetches } = await run(
      { payment_id: 'paymentSession_test123' },
      undefined,
      'OpenRouter, Inc.',
      [nestedConflict, ready],
    )
    expect(status).toBe(200)
    expect(quoteFetches).toBe(2)
  })

  it('does not retry unrelated or malformed Coinbase 409 responses', async () => {
    for (const first of [
      new Response(JSON.stringify({ code: 'ORDER_ID_CONFLICT' }), { status: 409 }),
      new Response('not json', { status: 409 }),
      new Response('', { status: 409 }),
    ]) {
      const ready = new Response(
        JSON.stringify({ invoice: { amount: '105' }, merchant: 'OpenRouter, Inc.' }),
        { status: 200 },
      )
      const { status, quoteFetches } = await run(
        { payment_id: 'paymentSession_test123' },
        undefined,
        'OpenRouter, Inc.',
        [first, ready],
      )
      expect(status).toBe(409)
      expect(quoteFetches).toBe(1)
    }
  })

  it('does not retry generic-code conflicts that carry a definitive Coinbase state', async () => {
    for (const detail of [
      'payment session is not payable: PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED',
      'payment link is already fully used',
    ]) {
      const definitive = new Response(
        JSON.stringify({ code: 'LINK_USED_OR_EXPIRED', detail }),
        { status: 409 },
      )
      const ready = new Response(
        JSON.stringify({ invoice: { amount: '105' }, merchant: 'OpenRouter, Inc.' }),
        { status: 200 },
      )
      const { status, quoteFetches } = await run(
        { payment_id: 'paymentSession_test123' },
        undefined,
        'OpenRouter, Inc.',
        [definitive, ready],
      )
      expect(status).toBe(409)
      expect(quoteFetches).toBe(1)
    }
  })

  it('returns the second generic Coinbase conflict after exactly one retry', async () => {
    const conflict = () => new Response(
      JSON.stringify({ code: 'LINK_USED_OR_EXPIRED' }),
      { status: 409 },
    )
    const { status, json, quoteFetches } = await run(
      { payment_id: 'paymentSession_test123' },
      undefined,
      'OpenRouter, Inc.',
      [conflict(), conflict()],
    )
    expect(status).toBe(409)
    expect(json.code).toBe('LINK_USED_OR_EXPIRED')
    expect(quoteFetches).toBe(2)
  })

  it('Lightning source → exactOut, destination.amount full, source BTC no amount, appId=merchant_openrouter', async () => {
    const { status, createBody } = await run({
      payment_id: 'pl_test123',
      source: { chainId: 'lightning', tokenSymbol: 'BTC' },
    })
    expect(status).toBe(200)
    expect(createBody.appId).toBe('merchant_openrouter')
    expect(createBody.type).toBe('exactOut')
    expect(createBody.source).toEqual({ chainId: 'lightning', tokenSymbol: 'BTC' })
    expect(createBody.source.amount).toBeUndefined()
    expect(createBody.source.tokenAddress).toBeUndefined()
    // destination pins the full USDC the merchant receives.
    expect(createBody.destination.amount).toBe('105')
    expect(createBody.destination.chainId).toBe('8453')
    expect(createBody.destination.receiverAddress).toBe('0x282bE0C42E5c944b0285CEc363117AB077cC084A')
    expect(createBody.destination.tokenSymbol).toBe('USDC')
  })

  // 2026-11-01: a payer pasted the Base wallet wrapper, then a bare id. quote
  // signed the receipt for the real id, but create could not read the id from
  // that input, never matched the receipt and refused 9 creates in a row.
  it('accepts a fee receipt when the url is a bare id or the Base wallet wrapper', async () => {
    const session = 'paymentSession_31532424-74fd-474a-9f2f-fcf5f5d6ee82'
    const receiptFor = (id: string) => createQuoteReceipt(
      id,
      '105',
      'OpenRouter, Inc.',
      'test-admin-secret',
      Math.floor(Date.now() / 1000),
      {
        original: '105',
        serviceFee: '1.05',
        callerPays: '106.05',
        feeBps: 100,
        pricingVersion: 'checkout-web-fee-v3',
        client: null,
        channel: null,
      },
    )
    const cases: Array<[string, string]> = [
      ['pl_test123', 'pl_test123'],
      [session, session],
      [`payments.coinbase.com/payment-sessions/${session}`, session],
      [
        `https://wallet.coinbase.com/base-pay?paymentSessionId=${session}` +
          '&baseURL=https%3A%2F%2Fapi.cdp.coinbase.com%2Fplatform&amount=10.50&asset=usdc',
        session,
      ],
    ]
    for (const [url, id] of cases) {
      const { status, json, createBody, quoteFetches } = await run(
        { url, client: 'rozo-checkout-web', quoteReceipt: await receiptFor(id) },
        '100',
      )
      expect(status, url).toBe(200)
      expect(quoteFetches, url).toBe(0)
      expect(json.callerPays, url).toBe('106.05')
      expect(createBody.source.amount, url).toBe('106.05')
    }
  })

  it('charges the same 1% browser fee on stablecoin and Lightning and persists its breakdown', async () => {
    const quoteReceipt = await createQuoteReceipt(
      'pl_test123',
      '105',
      'OpenRouter, Inc.',
      'test-admin-secret',
      Math.floor(Date.now() / 1000),
      {
        original: '105',
        serviceFee: '1.05',
        callerPays: '106.05',
        feeBps: 100,
        pricingVersion: 'checkout-web-fee-v3',
        client: null,
        channel: null,
      },
    )
    for (const source of [
      undefined,
      { chainId: 'lightning', tokenSymbol: 'BTC' },
    ]) {
      const { status, json, createBody } = await run(
        {
          payment_id: 'pl_test123',
          client: 'rozo-checkout-web',
          quoteReceipt,
          ...(source ? { source } : {}),
        },
        '100',
      )
      expect(status).toBe(200)
      expect(json).toMatchObject({
        original: '105',
        serviceFee: '1.05',
        callerPays: '106.05',
        feeBps: 100,
        pricingVersion: 'checkout-web-fee-v3',
      })
      expect(createBody.type === 'exactOut'
        ? createBody.destination.amount
        : createBody.source.amount).toBe('106.05')
      expect(createBody.metadata).toMatchObject({
        client: 'rozo-checkout-web',
        original: '105',
        serviceFee: '1.05',
        callerPays: '106.05',
        feeBps: 100,
        pricingVersion: 'checkout-web-fee-v3',
      })
    }
  })

  it('refuses fee-bearing browser create without a v2 quote receipt', async () => {
    for (const source of [
      undefined,
      { chainId: 'lightning', tokenSymbol: 'BTC' },
    ]) {
      const { status, json, createBody } = await run(
        {
          payment_id: 'pl_test123',
          client: 'rozo-checkout-web',
          ...(source ? { source } : {}),
        },
        '100',
      )
      expect(status).toBe(409)
      expect(json.error.code).toBe('QUOTE_RECEIPT_REQUIRED')
      expect(createBody).toBeNull()
    }
  })

  it('charges API callers and non-OpenRouter merchants the same fee as the browser', async () => {
    // A receipt is required whenever the fee is on, so the create call itself
    // answers QUOTE_RECEIPT_REQUIRED; the point is that nobody is priced at 0
    // because of the client label or the merchant name.
    for (const [body, merchant] of [
      [{ payment_id: 'pl_test123', client: 'rozo-checkout-cli/1.0' }, undefined],
      [{ payment_id: 'pl_test123' }, undefined],
      [{ payment_id: 'pl_test123', client: 'rozo-checkout-web' }, 'Venice.ai'],
      [{ payment_id: 'pl_test123', client: 'rozo-checkout-web' }, 'OpenRouter Support'],
    ] as const) {
      const { status, json, createBody } = await run({ ...body }, '100', merchant)
      expect(status).toBe(409)
      expect(json.error.code).toBe('QUOTE_RECEIPT_REQUIRED')
      expect(createBody).toBeNull()
    }
  })

  it('uses a valid signed quote receipt without fetching the quote upstream again', async () => {
    const quoteReceipt = await createQuoteReceipt(
      'pl_test123',
      '77',
      'OpenRouter, Inc.',
      'test-admin-secret',
    )
    const { status, createBody, quoteFetches } = await run({
      payment_id: 'pl_test123',
      quoteReceipt,
    })
    expect(status).toBe(200)
    expect(quoteFetches).toBe(0)
    expect(createBody.source.amount).toBe('77')
  })

  it('honors the exact signed v3 browser price across quote → create', async () => {
    const quoteReceipt = await createQuoteReceipt(
      'pl_test123',
      '77',
      'OpenRouter, Inc.',
      'test-admin-secret',
      Math.floor(Date.now() / 1000),
      {
        original: '77',
        serviceFee: '0.77',
        callerPays: '77.77',
        feeBps: 100,
        pricingVersion: 'checkout-web-fee-v3',
        client: null,
        channel: null,
      },
    )
    // Even if the env changes during the receipt's 60-second TTL, the signed
    // snapshot is the price the browser was shown.
    const { status, json, createBody, quoteFetches } = await run({
      payment_id: 'pl_test123',
      client: 'rozo-checkout-web',
      quoteReceipt,
    }, '0')
    expect(status).toBe(200)
    expect(quoteFetches).toBe(0)
    expect(json.callerPays).toBe('77.77')
    expect(createBody.source.amount).toBe('77.77')
  })

  it('honors a signed agent-beta zero-fee receipt while the default remains 1%', async () => {
    const quoteReceipt = await createQuoteReceipt(
      'pl_test123',
      '77',
      'OpenRouter, Inc.',
      'test-admin-secret',
      Math.floor(Date.now() / 1000),
      {
        original: '77',
        serviceFee: '0',
        callerPays: '77',
        feeBps: 0,
        pricingVersion: 'checkout-web-fee-v3',
        client: null,
        channel: 'agent-beta',
      },
    )
    const { status, json, createBody, quoteFetches } = await run({
      payment_id: 'pl_test123',
      client: 'rozo-checkout-agent/0.1.0',
      quoteReceipt,
    }, '100')
    expect(status).toBe(200)
    expect(quoteFetches).toBe(0)
    expect(json).toMatchObject({ original: '77', serviceFee: '0', callerPays: '77', feeBps: 0 })
    expect(createBody.source.amount).toBe('77')
  })

  it('rejects a receipt signed under the previous pricing version once the fee is on', async () => {
    // Regression for the cross-deploy window: a receipt minted by the earlier
    // build carried pricingVersion v1 and could be zero-fee. It must not be
    // honoured under v3 even though its signature and amounts still verify.
    const quoteReceipt = await createQuoteReceipt(
      'pl_test123',
      '105',
      'OpenRouter, Inc.',
      'test-admin-secret',
      Math.floor(Date.now() / 1000),
      {
        original: '105',
        serviceFee: '0',
        callerPays: '105',
        feeBps: 0,
        pricingVersion: 'checkout-web-fee-v1',
        client: null,
        channel: null,
      },
    )
    const { status, json, createBody } = await run({
      payment_id: 'pl_test123',
      client: 'rozo-checkout-web',
      quoteReceipt,
    }, '100')
    expect(status).toBe(409)
    expect(json.error.code).toBe('QUOTE_RECEIPT_INVALID_OR_EXPIRED')
    expect(createBody).toBeNull()
  })

  it('keeps zero-fee legacy fallback for a tampered receipt', async () => {
    const quoteReceipt = await createQuoteReceipt(
      'pl_test123',
      '77',
      'OpenRouter, Inc.',
      'test-admin-secret',
    )
    const { status, json, createBody, quoteFetches } = await run({
      payment_id: 'pl_test123',
      quoteReceipt: `${quoteReceipt}x`,
    })
    expect(status).toBe(200)
    expect(json.serviceFee).toBe('0')
    expect(quoteFetches).toBe(1)
    expect(createBody.source.amount).toBe('105')
  })

  it('keeps zero-fee legacy fallback for an expired receipt', async () => {
    const quoteReceipt = await createQuoteReceipt(
      'pl_test123',
      '77',
      'OpenRouter, Inc.',
      'test-admin-secret',
      1_000,
    )
    const { status, json, createBody, quoteFetches } = await run({
      payment_id: 'pl_test123',
      quoteReceipt,
    })
    expect(status).toBe(200)
    expect(json.serviceFee).toBe('0')
    expect(quoteFetches).toBe(1)
    expect(createBody.source.amount).toBe('105')
  })

  it('rejects an invalid receipt once the browser fee is active', async () => {
    const { status, json, createBody } = await run({
      payment_id: 'pl_test123',
      client: 'rozo-checkout-web',
      quoteReceipt: 'tampered.receipt',
    }, '100')
    expect(status).toBe(409)
    expect(json.error.code).toBe('QUOTE_RECEIPT_INVALID_OR_EXPIRED')
    expect(createBody).toBeNull()
  })

  it('ignores a client-mismatched receipt while pricing is disabled', async () => {
    const quoteReceipt = await createQuoteReceipt(
      'pl_test123',
      '77',
      'OpenRouter, Inc.',
      'test-admin-secret',
      Math.floor(Date.now() / 1000),
      {
        original: '77',
        serviceFee: '0',
        callerPays: '77',
        feeBps: 0,
        pricingVersion: 'checkout-web-fee-v3',
        client: null,
        channel: null,
      },
    )
    const { status, json, createBody } = await run({
      payment_id: 'pl_test123',
      client: 'rozo-checkout-cli/1.0',
      quoteReceipt,
    })
    expect(status).toBe(200)
    expect(json.serviceFee).toBe('0')
    expect(createBody.source.amount).toBe('77')
  })

  it('rejects legacy v1 pricing when an enabled fee would change the shown total', async () => {
    const quoteReceipt = await createQuoteReceipt(
      'pl_test123',
      '77',
      'OpenRouter, Inc.',
      'test-admin-secret',
    )
    const { status, json, createBody } = await run({
      payment_id: 'pl_test123',
      client: 'rozo-checkout-web',
      quoteReceipt,
    }, '100')
    expect(status).toBe(409)
    expect(json.error.code).toBe('QUOTE_RECEIPT_INVALID_OR_EXPIRED')
    expect(createBody).toBeNull()
  })
})

// ── Stripe create-invoice must NEVER echo the URL or /pay/<blob> ─────────────
// create-invoice now resolves the Stripe session and (on success) creates a
// Rozo intent. Whatever the outcome (success, unpayable, expired, upstream
// error), the response must never contain the URL, the /pay/ path, or the
// replayable session blob. Regression test for the codex-flagged session-hash
// leak.
describe('handleCreateInvoice — Stripe URL never leaks the blob', () => {
  const BLOB = 'CDMSuperSecretReplayableBlob_ABC123xyz'
  const STRIPE_URL = `https://crypto.stripe.com/pay/${BLOB}`

  function makeEnv() {
    return {
      PAYINVOICE_ADMIN_SECRET: 'test-admin-secret',
      ROZO_INTENTS_API_KEY: 'test-key',
      MPP_STORE: makeKvStub(),
      ATOMIC_STORE: makeDoStub(),
      // AES-256 key (base64 of 32 bytes) so seedStripeRecord can encrypt the
      // capability instead of failing closed.
      INVOICE_CAPABILITY_ENCRYPTION_KEY: Buffer.from(new Uint8Array(32).fill(7)).toString('base64'),
    } as unknown as import('../src/index').Env
  }

  // Minimal in-memory KV stub.
  function makeKvStub() {
    const store = new Map<string, string>()
    return {
      get: async (k: string) => store.get(k) ?? null,
      put: async (k: string, v: string) => void store.set(k, v),
    }
  }

  // Minimal AtomicStoreDO stub (/read + /commit CAS) for seedStripeRecord.
  function makeDoStub() {
    const store = new Map<string, string>()
    const versions = new Map<string, number>()
    const stub = {
      async fetch(req: Request) {
        const url = new URL(req.url)
        const b: any = await req.json()
        if (url.pathname === '/read') {
          return Response.json({ value: store.get(b.key) ?? null, version: versions.get(b.key) ?? 0 })
        }
        const cur = versions.get(b.key) ?? 0
        if (cur !== b.expectedVersion) {
          return Response.json({ ok: false, value: store.get(b.key) ?? null, version: cur })
        }
        if (b.op === 'set') store.set(b.key, b.value)
        else store.delete(b.key)
        versions.set(b.key, b.expectedVersion + 1)
        return Response.json({ ok: true })
      },
    }
    return { idFromName: (n: string) => ({ name: n }), get: () => stub }
  }

  async function callWith(url: string, env = makeEnv()) {
    const { handleCreateInvoice } = await import('../src/routes/create-invoice')
    const req = new Request('https://mpp.test/create-invoice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url }),
    })
    const res = await handleCreateInvoice(req, env)
    const body = await res.text()
    return { status: res.status, body }
  }

  function assertNoLeak(body: string) {
    expect(body).not.toContain('crypto.stripe.com')
    expect(body).not.toContain(BLOB)
    expect(body).not.toContain('/pay/')
    expect(body).not.toContain('normalized_input')
  }

  // Success responses DO carry the caller's own URL back as `invoiceUrl` (the
  // client needs it to link to the merchant's invoice page, and the caller
  // supplied that exact string in this same request — see create-invoice.ts).
  // What must still hold is that this is the ONLY place it appears: not in the
  // Rozo metadata, not in an error field, and never alongside session secrets.
  function assertUrlOnlyAsEcho(body: string) {
    const json = JSON.parse(body)
    expect(json.invoiceUrl).toBe(STRIPE_URL)
    const rest = JSON.stringify({ ...json, invoiceUrl: undefined })
    expect(rest).not.toContain('crypto.stripe.com')
    expect(rest).not.toContain(BLOB)
    expect(rest).not.toContain('/pay/')
    expect(body).not.toContain('normalized_input')
  }

  it('never leaks the URL/blob when Stripe resolution fails (fake blob)', async () => {
    // A fake blob makes resume_payin_session 404 -> StripeResolveError; the
    // response must still be blob-free and provider-tagged.
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response('{"error":{"code":"paymentNotFound","message":"Payment not found"}}', { status: 404 })) as typeof fetch
    try {
      const { status, body } = await callWith(STRIPE_URL)
      // 410 expired (Stripe 404 maps to expired) — the exact code isn't the
      // point; the no-leak invariant is.
      expect([410, 502]).toContain(status)
      assertNoLeak(body)
      const json = JSON.parse(body)
      expect(json.provider).toBe('stripe_crypto')
      expect(json.ok).toBe(false)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('never leaks the URL/blob on the success path (mocked Stripe + Rozo)', async () => {
    const env = makeEnv()
    const originalFetch = globalThis.fetch
    // Mock: resume_payin_session -> query payin_session -> Rozo order lookup
    // (404 miss) -> Rozo create intent.
    globalThis.fetch = (async (input: any) => {
      const u = typeof input === 'string' ? input : (input instanceof URL ? input.href : input.url)
      if (u.includes('/resume_payin_session')) {
        return new Response(
          JSON.stringify({
            sessionId: 'cpis_test123',
            clientSecret: 'cs_secret_should_never_leak',
            publishableKey: 'pk_live_should_never_leak',
            mode: 'pay',
          }),
          { status: 200 },
        )
      }
      if (u.includes('/payin_session')) {
        return new Response(
          JSON.stringify({
            id: 'cpis_test123',
            state: 'checkout',
            business_name: 'Test Merchant',
            merchant: 'acct_test',
            payment_details: { amount: 1000, currency: 'usd' },
            supported_currencies: [
              {
                id: 'usdc.base',
                chain_id: 8453,
                currency_network: 'base',
                mainnet: true,
                asset_code: 'usdc',
                currency_minor_units: 6,
                contract_address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
                payment_options: ['wallet_connect'],
              },
            ],
            valid_before: '2999-01-01T00:00:00.000Z',
          }),
          { status: 200 },
        )
      }
      if (u.includes('/payments/order/')) {
        return new Response('{"error":{"code":"paymentNotFound","message":"Payment not found"}}', { status: 404 }) // idempotency miss
      }
      if (u.includes('/payment-api')) {
        return new Response(
          JSON.stringify({ id: 'rozo-pay-1', paymentLink: 'https://pay.rozo.ai/x', expiresAt: '2999-01-01T00:00:00.000Z' }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 200 })
    }) as typeof fetch
    try {
      const { status, body } = await callWith(STRIPE_URL, env)
      expect(status).toBe(200)
      assertUrlOnlyAsEcho(body)
      // client_secret / publishable key must never leak either.
      expect(body).not.toContain('cs_secret_should_never_leak')
      expect(body).not.toContain('pk_live_should_never_leak')
      const json = JSON.parse(body)
      expect(json.provider).toBe('stripe_crypto')
      expect(json.invoiceKey).toBe('cpis_test123')
      expect(json.merchantAccount).toBe('acct_test')
      // No discount (founder decision 2026-08-18): caller pays the full amount.
      expect(json.callerPays).toBe('10')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('fails closed (503, no payable link) when the capability key is unset (P1-1)', async () => {
    const env = makeEnv()
    // Remove the capability key: seedStripeRecord must refuse rather than store
    // the replayable URL in plaintext, and create-invoice must NOT hand back a
    // payable Rozo link for an order it can never settle.
    ;(env as any).INVOICE_CAPABILITY_ENCRYPTION_KEY = undefined
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: any) => {
      const u = typeof input === 'string' ? input : (input instanceof URL ? input.href : input.url)
      if (u.includes('/resume_payin_session')) {
        return new Response(
          JSON.stringify({ sessionId: 'cpis_test123', clientSecret: 'cs_x', publishableKey: 'pk_x', mode: 'pay' }),
          { status: 200 },
        )
      }
      if (u.includes('/payin_session')) {
        return new Response(
          JSON.stringify({
            id: 'cpis_test123',
            state: 'checkout',
            business_name: 'Test Merchant',
            merchant: 'acct_test',
            payment_details: { amount: 1000, currency: 'usd' },
            supported_currencies: [
              {
                id: 'usdc.base',
                chain_id: 8453,
                currency_network: 'base',
                mainnet: true,
                asset_code: 'usdc',
                currency_minor_units: 6,
                contract_address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
                payment_options: ['wallet_connect'],
              },
            ],
            valid_before: '2999-01-01T00:00:00.000Z',
          }),
          { status: 200 },
        )
      }
      if (u.includes('/payments/order/')) return new Response('{"error":{"code":"paymentNotFound","message":"Payment not found"}}', { status: 404 })
      if (u.includes('/payment-api')) {
        return new Response(
          JSON.stringify({ id: 'rozo-pay-1', paymentLink: 'https://pay.rozo.ai/x', expiresAt: '2999-01-01T00:00:00.000Z' }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 200 })
    }) as typeof fetch
    try {
      const { status, body } = await callWith(STRIPE_URL, env)
      expect(status).toBe(503)
      // No payable link handed back.
      expect(body).not.toContain('pay.rozo.ai')
      assertNoLeak(body)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

// ── Already-paid vs expired disambiguation on quote-upstream 409/410 ─────────
describe('handleCreateInvoice — already-paid vs expired', () => {
  function makeEnv() {
    return {
      PAYINVOICE_ADMIN_SECRET: 'test-admin-secret',
      ROZO_INTENTS_API_KEY: 'test-key',
      ATOMIC_STORE: makeAtomicStoreMock(),
    } as unknown as import('../src/index').Env
  }

  async function runWithQuoteError(status: number, detail: string) {
    const { handleCreateInvoice } = await import('../src/routes/create-invoice')
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: any) => {
      const u = typeof input === 'string' ? input : (input instanceof URL ? input.href : input.url)
      if (u.includes('/quote-invoice')) return new Response(detail, { status })
      return new Response('{}', { status: 200 })
    }) as typeof fetch
    try {
      const req = new Request('https://mpp.test/create-invoice', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: 'https://payments.coinbase.com/payment-sessions/paymentSession_e8d9fb75-eab1-4621-ae94-379b7f2836f6',
        }),
      })
      const res = await handleCreateInvoice(req, makeEnv())
      return { status: res.status, json: JSON.parse(await res.text()) }
    } finally {
      globalThis.fetch = originalFetch
    }
  }

  it('CAPTURE_SUCCEEDED session → PAYMENT_ALREADY_PAID with payment_status', async () => {
    const { status, json } = await runWithQuoteError(
      409,
      JSON.stringify({ error: 'payment session is not payable: PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED' }),
    )
    expect(status).toBe(409)
    expect(json.code).toBe('PAYMENT_ALREADY_PAID')
    expect(json.message).toMatch(/already been paid/i)
    expect(json.payment_status).toBe('PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED')
  })

  it('fully-used v1 link → PAYMENT_ALREADY_PAID', async () => {
    const { status, json } = await runWithQuoteError(
      409,
      JSON.stringify({ error: 'payment link already fully used (1/1)' }),
    )
    expect(status).toBe(409)
    expect(json.code).toBe('PAYMENT_ALREADY_PAID')
  })

  it('expired session (410) → LINK_USED_OR_EXPIRED unchanged', async () => {
    const { status, json } = await runWithQuoteError(
      410,
      JSON.stringify({ error: 'payment session expired' }),
    )
    expect(status).toBe(410)
    expect(json.code).toBe('LINK_USED_OR_EXPIRED')
  })

  it('other non-payable status (409) → LINK_USED_OR_EXPIRED with payment_status passthrough', async () => {
    const { status, json } = await runWithQuoteError(
      409,
      JSON.stringify({ error: 'payment session is not payable: PAYMENT_SESSION_STATUS_EXPIRED' }),
    )
    expect(status).toBe(409)
    expect(json.code).toBe('LINK_USED_OR_EXPIRED')
    expect(json.payment_status).toBe('PAYMENT_SESSION_STATUS_EXPIRED')
  })

  // A link Coinbase cannot find is the buyer's link being dead, not our
  // upstream being down. It used to come back as 502 QUOTE_FETCH_FAILED, which
  // both read as "server error" to the buyer and counted as one of our 5xx.
  it('unknown link (upstream 404) → 404 LINK_NOT_FOUND, not 502', async () => {
    const { status, json } = await runWithQuoteError(
      404,
      JSON.stringify({ code: 'LINK_NOT_FOUND', error: 'Coinbase has no payment link with that id' }),
    )
    expect(status).toBe(404)
    expect(json.code).toBe('LINK_NOT_FOUND')
  })

  it('other link-level upstream 4xx → 422 LINK_NOT_PAYABLE, not 502', async () => {
    const { status, json } = await runWithQuoteError(
      400,
      JSON.stringify({ error: 'Coinbase rejected this payment link' }),
    )
    expect(status).toBe(422)
    expect(json.code).toBe('LINK_NOT_PAYABLE')
  })

  // agentapi rejecting our admin secret (401/403) or throttling us (429) is our
  // outage, not a dead link: it must stay a 5xx so the alert still fires.
  it.each([401, 403, 408, 429])(
    'upstream %i (our fault) stays 502 QUOTE_FETCH_FAILED, not 422',
    async (status) => {
      const { status: got, json } = await runWithQuoteError(status, 'unauthorized')
      expect(got).toBe(502)
      expect(json.code).toBe('QUOTE_FETCH_FAILED')
    },
  )

  it('upstream 5xx stays 502 QUOTE_FETCH_FAILED', async () => {
    const { status, json } = await runWithQuoteError(500, 'upstream exploded')
    expect(status).toBe(502)
    expect(json.code).toBe('QUOTE_FETCH_FAILED')
  })
})

// ── Coinbase line: reuse of an existing intent ──────────────────────────────
// The reuse gate used to be expiry-only, so an unexpired order was handed back
// regardless of its status and regardless of the source the caller asked for.
// A caller wanting Solana USDT got a Stellar USDC link with reused:true / 200.
describe('handleCreateInvoice — Coinbase reuse gate', () => {
  function makeEnv(feeBps?: string, extra: Record<string, string> = {}) {
    return {
      PAYINVOICE_ADMIN_SECRET: 'test-admin-secret',
      ROZO_INTENTS_API_KEY: 'test-key',
      ATOMIC_STORE: makeAtomicStoreMock(),
      CHECKOUT_WEB_FEE_BPS: feeBps,
      ...extra,
    } as unknown as import('../src/index').Env
  }

  /** Runs the handler with an existing order row and a scripted rotation reply. */
  async function runReuse(
    existing: any,
    body: Record<string, unknown>,
    checkout: () => Response = () => new Response('{}', { status: 200 }),
    feeBps?: string,
    extraEnv: Record<string, string> = {},
  ) {
    const { handleCreateInvoice } = await import('../src/routes/create-invoice')
    let createBody: any = null
    let checkoutBody: any = null
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: any, init?: any) => {
      const u = typeof input === 'string' ? input : (input instanceof URL ? input.href : input.url)
      if (u.includes('/quote-invoice')) {
        return new Response(
          JSON.stringify({
            invoice: { amount: '105' },
            merchant: 'OpenRouter, Inc.',
            linkId: 'pl_test123',
          }),
          { status: 200 },
        )
      }
      if (u.includes('/payments/order/')) {
        return new Response(JSON.stringify(existing), { status: 200 })
      }
      if (u.includes('/checkout')) {
        checkoutBody = init?.body ? JSON.parse(init.body) : null
        return checkout()
      }
      // Full-row re-read after a failed rotation: the order is unchanged.
      if (init?.method === 'GET' && existing?.id && u.endsWith(`/payments/${existing.id}`)) {
        return new Response(JSON.stringify(existing), { status: 200 })
      }
      if (u.includes('/payment-api')) {
        createBody = init?.body ? JSON.parse(init.body) : null
        return new Response(
          JSON.stringify({ id: 'rozo-new', paymentLink: 'https://pay.rozo.ai/x', expiresAt: '2999-01-01T00:00:00.000Z' }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 200 })
    }) as typeof fetch
    try {
      const req = new Request('https://mpp.test/create-invoice', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const res = await handleCreateInvoice(req, makeEnv(feeBps, extraEnv))
      return { status: res.status, json: JSON.parse(await res.text()), createBody, checkoutBody }
    } finally {
      globalThis.fetch = originalFetch
    }
  }

  const unpaidStellar = {
    id: 'rozo-existing',
    status: 'payment_unpaid',
    paymentLink: 'https://pay.rozo.ai/existing',
    expiresAt: '2999-01-01T00:00:00.000Z',
    source: { chainId: '1500', tokenSymbol: 'USDC', amount: '105' },
  }

  it('rotates an unpaid order onto the requested source (the lost-sale incident)', async () => {
    const { status, json, createBody, checkoutBody } = await runReuse(
      unpaidStellar,
      { payment_id: 'pl_test123', source: { chainId: '900', tokenSymbol: 'USDT' } },
      () =>
        new Response(
          JSON.stringify({
            id: 'rozo-existing',
            status: 'payment_unpaid',
            paymentLink: 'https://pay.rozo.ai/rotated',
            expiresAt: '2999-03-01T00:00:00.000Z',
            source: { chainId: '900', tokenSymbol: 'USDT' },
          }),
          { status: 200 },
        ),
    )
    expect(status).toBe(200)
    expect(json.reused).toBe(true)
    expect(json.sourceRotated).toBe(true)
    expect(checkoutBody).toEqual({ source: { chainId: '900', tokenSymbol: 'USDT' } })
    expect(json.source).toEqual({ chainId: '900', tokenSymbol: 'USDT' })
    expect(json.paymentLink).toBe('https://pay.rozo.ai/rotated')
    expect(json.expiresAt).toBe('2999-03-01T00:00:00.000Z')
    // Reuse means no second order under the same pl_ id.
    expect(createBody).toBeNull()
  })

  it('keeps serving the existing order (with a warning) when rotation fails', async () => {
    const { status, json } = await runReuse(
      unpaidStellar,
      { payment_id: 'pl_test123', source: { chainId: '900', tokenSymbol: 'USDT' } },
      () => new Response(JSON.stringify({ error: 'checkoutNotAllowed' }), { status: 400 }),
    )
    expect(status).toBe(200)
    expect(json.reused).toBe(true)
    expect(json.sourceMismatch).toBe(true)
    expect(json.source).toEqual({ chainId: '1500', tokenSymbol: 'USDC' })
    expect(json.warnings.join(' ')).toContain('checkoutNotAllowed')
    expect(json.warnings.join(' ')).toContain('was not applied')
  })

  it('refuses to switch when money already sits on the current address (paymentDetected)', async () => {
    const { status, json, createBody } = await runReuse(
      unpaidStellar,
      { payment_id: 'pl_test123', source: { chainId: '900', tokenSymbol: 'USDT' } },
      () =>
        new Response(
          JSON.stringify({
            error: {
              code: 'paymentDetected',
              message: 'We received your payment of 10.5 USDC on BNB Chain. It is being processed, please do not pay again.',
            },
            data: {
              paymentId: 'rozo-existing',
              status: 'payment_unpaid',
              detected: { chainId: '56', chainName: 'BNB Chain', tokenSymbol: 'USDC', amount: '10.5', handling: 'cross_chain' },
            },
          }),
          { status: 409 },
        ),
    )
    expect(status).toBe(409)
    expect(json.code).toBe('PAYMENT_DETECTED')
    expect(json.error.code).toBe('PAYMENT_DETECTED')
    expect(json.error.message).toContain('do not pay again')
    expect(json.detected).toMatchObject({ chainId: '56', chainName: 'BNB Chain', tokenSymbol: 'USDC', amount: '10.5' })
    expect(json.rozoPaymentId).toBe('rozo-existing')
    // No address, no payment link, no new order.
    expect(json.paymentLink).toBeUndefined()
    expect(json.raw).toBeUndefined()
    expect(createBody).toBeNull()
  })

  it('passes previousAddressCheck through after a rotation the backend could not fully check', async () => {
    const { status, json } = await runReuse(
      unpaidStellar,
      { payment_id: 'pl_test123', source: { chainId: '900', tokenSymbol: 'USDT' } },
      () =>
        new Response(
          JSON.stringify({
            id: 'rozo-existing',
            status: 'payment_unpaid',
            paymentLink: 'https://pay.rozo.ai/rotated',
            expiresAt: '2999-03-01T00:00:00.000Z',
            source: { chainId: '900', tokenSymbol: 'USDT' },
            previousAddressCheck: 'unavailable',
          }),
          { status: 200 },
        ),
    )
    expect(status).toBe(200)
    expect(json.sourceRotated).toBe(true)
    expect(json.previousAddressCheck).toBe('unavailable')
  })

  it('old backend (no pre-switch check): rotation response has no previousAddressCheck', async () => {
    const { json } = await runReuse(
      unpaidStellar,
      { payment_id: 'pl_test123', source: { chainId: '900', tokenSymbol: 'USDT' } },
      () =>
        new Response(
          JSON.stringify({ id: 'rozo-existing', status: 'payment_unpaid', source: { chainId: '900', tokenSymbol: 'USDT' } }),
          { status: 200 },
        ),
    )
    expect(json.sourceRotated).toBe(true)
    expect(json.previousAddressCheck).toBeUndefined()
  })

  it('does not rotate when the requested source already matches', async () => {
    const { json, checkoutBody } = await runReuse(unpaidStellar, {
      payment_id: 'pl_test123',
      source: { chainId: '1500', tokenSymbol: 'USDC' },
    })
    expect(json.reused).toBe(true)
    expect(checkoutBody).toBeNull()
    expect(json.sourceRotated).toBeUndefined()
    expect(json.sourceMismatch).toBeUndefined()
    expect(json.warnings).toBeUndefined()
  })

  describe('keepExistingSource', () => {
    const rotatedResponse = () =>
      new Response(
        JSON.stringify({
          id: 'rozo-existing',
          status: 'payment_unpaid',
          paymentLink: 'https://pay.rozo.ai/rotated',
          expiresAt: '2999-03-01T00:00:00.000Z',
          source: { chainId: '900', tokenSymbol: 'USDT' },
        }),
        { status: 200 },
      )

    it('true + different source: no /checkout, existing order returned with sourceMismatch', async () => {
      const { status, json, createBody, checkoutBody } = await runReuse(
        unpaidStellar,
        { payment_id: 'pl_test123', source: { chainId: '900', tokenSymbol: 'USDT' }, keepExistingSource: true },
        () => { throw new Error('/checkout must not be called') },
      )
      expect(status).toBe(200)
      expect(checkoutBody).toBeNull()
      expect(createBody).toBeNull()
      expect(json.reused).toBe(true)
      expect(json.sourceMismatch).toBe(true)
      expect(json.sourceRotated).toBeUndefined()
      expect(json.rozoPaymentId).toBe('rozo-existing')
      expect(json.paymentLink).toBe('https://pay.rozo.ai/existing')
      expect(json.source).toEqual({ chainId: '1500', tokenSymbol: 'USDC' })
      const w = json.warnings.join(' ')
      expect(w).toContain('(caller_keeps_source)')
      expect(w).toContain('pay with the existing source')
      expect(w).toContain('wait for the order to expire')
    })

    it('true + same source: normal reuse, no warning', async () => {
      const { json, checkoutBody } = await runReuse(unpaidStellar, {
        payment_id: 'pl_test123',
        source: { chainId: '1500', tokenSymbol: 'USDC' },
        keepExistingSource: true,
      })
      expect(json.reused).toBe(true)
      expect(checkoutBody).toBeNull()
      expect(json.sourceMismatch).toBeUndefined()
      expect(json.warnings).toBeUndefined()
    })

    it('absent: rotates exactly as before (regression)', async () => {
      const body = { payment_id: 'pl_test123', source: { chainId: '900', tokenSymbol: 'USDT' } }
      const plain = await runReuse(unpaidStellar, body, rotatedResponse)
      expect(plain.json.sourceRotated).toBe(true)
      expect(plain.checkoutBody).toEqual({ source: { chainId: '900', tokenSymbol: 'USDT' } })
      // false is the same as absent
      const off = await runReuse(unpaidStellar, { ...body, keepExistingSource: false }, rotatedResponse)
      expect(off.status).toBe(plain.status)
      expect(off.json).toEqual(plain.json)
    })

    for (const value of ['true', 1, 'yes', null, {}, [true]]) {
      it(`non-boolean ${JSON.stringify(value)} is ignored: rotates as without the field`, async () => {
        const { status, json, checkoutBody } = await runReuse(
          unpaidStellar,
          { payment_id: 'pl_test123', source: { chainId: '900', tokenSymbol: 'USDT' }, keepExistingSource: value },
          rotatedResponse,
        )
        expect(status).toBe(200)
        expect(json.sourceRotated).toBe(true)
        expect(checkoutBody).toEqual({ source: { chainId: '900', tokenSymbol: 'USDT' } })
      })
    }

    it('true does not affect a fresh create', async () => {
      const { status, json, createBody } = await runReuse(
        null,
        { payment_id: 'pl_test123', source: { chainId: '900', tokenSymbol: 'USDT' }, keepExistingSource: true },
      )
      expect(status).toBe(200)
      expect(json.reused).toBeFalsy()
      expect(createBody).not.toBeNull()
      expect(createBody.keepExistingSource).toBeUndefined()
    })
  })

  it('fails closed when a legacy lookup omits both source amount and pricing metadata', async () => {
    const { status, json, createBody } = await runReuse(
      {
        ...unpaidStellar,
        source: { chainId: '1500', tokenSymbol: 'USDC' },
      },
      { payment_id: 'pl_test123', source: { chainId: '1500', tokenSymbol: 'USDC' } },
    )
    expect(status).toBe(409)
    expect(json.error.code).toBe('LEGACY_PRICING_ORDER_PENDING')
    expect(createBody).toBeNull()
  })

  it('fails closed when a lightning lookup omits both destination amount and pricing metadata', async () => {
    const { status, json, createBody } = await runReuse(
      {
        ...unpaidStellar,
        source: { chainId: 'lightning', tokenSymbol: 'BTC' },
      },
      { payment_id: 'pl_test123' },
    )
    expect(status).toBe(409)
    expect(json.error.code).toBe('LEGACY_PRICING_ORDER_PENDING')
    expect(createBody).toBeNull()
  })

  it('refuses to rotate a lightning order out while LIGHTNING_ROTATE_OUT_ENABLED is off', async () => {
    const { status, json, checkoutBody } = await runReuse(
      { ...unpaidStellar, source: { chainId: 'lightning', tokenSymbol: 'BTC' }, destination: { amount: '105' } },
      { payment_id: 'pl_test123', source: { chainId: '900', tokenSymbol: 'USDT' } },
    )
    expect(status).toBe(200)
    expect(checkoutBody).toBeNull()
    expect(json.sourceMismatch).toBe(true)
    expect(json.source).toEqual({ chainId: 'lightning', tokenSymbol: 'BTC' })
  })

  it('rotates a lightning order out to the requested source via /checkout', async () => {
    const { status, json, checkoutBody } = await runReuse(
      {
        ...unpaidStellar,
        source: { chainId: 'lightning', tokenSymbol: 'BTC' },
        destination: { amount: '105' },
      },
      { payment_id: 'pl_test123', source: { chainId: '900', tokenSymbol: 'USDT' } },
      () =>
        new Response(
          JSON.stringify({
            id: 'rozo-existing',
            status: 'payment_unpaid',
            paymentLink: 'https://pay.rozo.ai/rotated',
            expiresAt: '2999-03-01T00:00:00.000Z',
            source: { chainId: '900', tokenSymbol: 'USDT' },
          }),
          { status: 200 },
        ),
      undefined,
      { LIGHTNING_ROTATE_OUT_ENABLED: 'true' },
    )
    expect(status).toBe(200)
    expect(checkoutBody).toEqual({ source: { chainId: '900', tokenSymbol: 'USDT' } })
    expect(json.sourceRotated).toBe(true)
    expect(json.source).toEqual({ chainId: '900', tokenSymbol: 'USDT' })
  })

  it('rejects a zero-fee pending order when the browser canary price is now 1%', async () => {
    const quoteReceipt = await createQuoteReceipt(
      'pl_test123',
      '105',
      'OpenRouter, Inc.',
      'test-admin-secret',
      Math.floor(Date.now() / 1000),
      {
        original: '105',
        serviceFee: '1.05',
        callerPays: '106.05',
        feeBps: 100,
        pricingVersion: 'checkout-web-fee-v3',
        client: null,
        channel: null,
      },
    )
    const { status, json, checkoutBody } = await runReuse(
      unpaidStellar,
      {
        payment_id: 'pl_test123',
        client: 'rozo-checkout-web',
        quoteReceipt,
        source: { chainId: '1500', tokenSymbol: 'USDC' },
      },
      () => new Response('{}', { status: 200 }),
      '100',
    )
    expect(status).toBe(409)
    expect(json.error.code).toBe('LEGACY_PRICING_ORDER_PENDING')
    expect(checkoutBody).toBeNull()
  })

  it('rejects a fee-bearing row with unreadable amount after rollback to zero', async () => {
    const { status, json } = await runReuse(
      {
        ...unpaidStellar,
        source: { chainId: '1500', tokenSymbol: 'USDC' },
        metadata: {
          original: '105',
          serviceFee: '1.05',
          callerPays: '106.05',
          feeBps: 100,
          pricingVersion: 'checkout-web-fee-v3',
        },
      },
      { payment_id: 'pl_test123', source: { chainId: '1500', tokenSymbol: 'USDC' } },
    )
    expect(status).toBe(409)
    expect(json.error.code).toBe('LEGACY_PRICING_ORDER_PENDING')
  })

  it('reuses a fee-priced pending order when lookup omits metadata but amount matches', async () => {
    const quoteReceipt = await createQuoteReceipt(
      'pl_test123',
      '105',
      'OpenRouter, Inc.',
      'test-admin-secret',
      Math.floor(Date.now() / 1000),
      {
        original: '105',
        serviceFee: '1.05',
        callerPays: '106.05',
        feeBps: 100,
        pricingVersion: 'checkout-web-fee-v3',
        client: null,
        channel: null,
      },
    )
    const { status, json, createBody } = await runReuse(
      {
        ...unpaidStellar,
        source: { ...unpaidStellar.source, amount: '106.05' },
      },
      {
        payment_id: 'pl_test123',
        client: 'rozo-checkout-web',
        quoteReceipt,
      },
      () => new Response('{}', { status: 200 }),
      '100',
    )
    expect(status).toBe(200)
    expect(json.reused).toBe(true)
    expect(json.callerPays).toBe('106.05')
    expect(createBody).toBeNull()
  })

  it('409s an unexpired order that is no longer unpaid instead of reusing it', async () => {
    const { status, json, createBody } = await runReuse(
      { ...unpaidStellar, status: 'payment_completed' },
      { payment_id: 'pl_test123', source: { chainId: '900', tokenSymbol: 'USDT' } },
    )
    expect(status).toBe(409)
    expect(json.ok).toBe(false)
    expect(json.error.code).toBe('ORDER_ALREADY_ACTIVE')
    expect(json.status).toBe('payment_completed')
    expect(json.rozoPaymentId).toBe('rozo-existing')
    expect(json.linkId).toBe('pl_test123')
    expect(createBody).toBeNull()
  })
})


describe('caller provenance', () => {
  it('keeps a well-formed client label', () => {
    expect(resolveClient('rozo-checkout-cli/1.2.3')).toBe('rozo-checkout-cli/1.2.3')
    expect(resolveClient('  checkout-web  ')).toBe('checkout-web')
  })

  it('drops non-strings and empty labels instead of failing the payment', () => {
    // Provenance is telemetry on a money path: malformed input is discarded,
    // never turned into a 400 that would stop the order.
    for (const bad of [undefined, null, 42, {}, [], true, '', '   ']) {
      expect(resolveClient(bad)).toBeNull()
    }
  })

  it('strips anything that could survive into stored JSONB as markup or SQL', () => {
    expect(resolveClient('cli<script>"' + String.fromCharCode(10) + ' x')).toBe('cliscript x')
    expect(resolveClient("a'; DROP TABLE t; --")).toBe('a DROP TABLE t --')
    // Same charset the canonical attribution whitelist enforces, plus `/`.
    expect(resolveClient('a:b@c+d%e&f=g')).toBe('abcdefg')
  })

  it('caps the label and bounds the input before scanning it', () => {
    expect(resolveClient('a'.repeat(200))).toHaveLength(64)
    // A multi-megabyte value must not cost a full-length regex pass to discard.
    const huge = 'a'.repeat(5_000_000)
    const started = Date.now()
    expect(resolveClient(huge)).toHaveLength(64)
    expect(Date.now() - started).toBeLessThan(1_000)
  })
})

// Plan 2 (§5.2), Coinbase branch: a /checkout refusal on intents' status gate
// (checkoutNotAllowed + `Payment status is "<s>". Only payment_unpaid can be
// re-targeted.`) proves nothing was written, so an in-flight/settled status is
// refused directly without refetchPaymentRow. Everything else keeps the
// re-read, and a failed re-read is still 502 INTENTS_API_FAILED/order_lookup.
describe('handleCreateInvoice — Coinbase rotation refused on the status gate', () => {
  const existing = {
    id: 'rozo-existing-sc',
    status: 'payment_unpaid',
    paymentLink: 'https://pay.rozo.ai/existing',
    expiresAt: '2999-01-01T00:00:00.000Z',
    source: { chainId: '1500', tokenSymbol: 'USDC', amount: '105' },
  }

  async function run(checkout: () => Response) {
    const { handleCreateInvoice } = await import('../src/routes/create-invoice')
    let refetchCount = 0
    let createCalled = false
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: any, init?: any) => {
      const u = typeof input === 'string' ? input : (input instanceof URL ? input.href : input.url)
      if (u.includes('/quote-invoice')) {
        return new Response(
          JSON.stringify({ invoice: { amount: '105' }, merchant: 'OpenRouter, Inc.', linkId: 'pl_test123' }),
          { status: 200 },
        )
      }
      if (u.includes('/payments/order/')) {
        return new Response(JSON.stringify(existing), { status: 200 })
      }
      if (u.includes('/checkout')) return checkout()
      if ((!init?.method || init.method === 'GET') && u.endsWith(`/payments/${existing.id}`)) {
        refetchCount++
        // The re-read fails: if it runs, the contract is 502.
        return new Response('down', { status: 503 })
      }
      if (u.includes('/payment-api')) {
        createCalled = true
        return new Response(JSON.stringify({ id: 'rozo-new' }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    }) as typeof fetch
    try {
      const res = await handleCreateInvoice(
        new Request('https://mpp.test/create-invoice', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ payment_id: 'pl_test123', source: { chainId: '900', tokenSymbol: 'USDT' } }),
        }),
        {
          PAYINVOICE_ADMIN_SECRET: 'test-admin-secret',
          ROZO_INTENTS_API_KEY: 'test-key',
          ATOMIC_STORE: makeAtomicStoreMock(),
        } as unknown as import('../src/index').Env,
      )
      return { status: res.status, json: JSON.parse(await res.text()), refetchCount, createCalled }
    } finally {
      globalThis.fetch = originalFetch
    }
  }

  const statusGate = (status: string) => () =>
    new Response(
      JSON.stringify({
        error: {
          code: 'checkoutNotAllowed',
          message: `Payment status is "${status}". Only payment_unpaid can be re-targeted.`,
        },
        requestId: 'r1',
      }),
      { status: 400 },
    )

  it.each(['payment_started', 'payment_payin_completed', 'payment_completed'])(
    'terminal status %s in the error body: 409 ORDER_ALREADY_ACTIVE, refetchPaymentRow not called',
    async (s) => {
      const { status, json, refetchCount, createCalled } = await run(statusGate(s))
      expect(refetchCount).toBe(0)
      expect(status).toBe(409)
      expect(json.error.code).toBe('ORDER_ALREADY_ACTIVE')
      expect(json.status).toBe(s)
      expect(json.rozoPaymentId).toBe('rozo-existing-sc')
      expect(json.paymentLink).toBeUndefined()
      expect(createCalled).toBe(false)
    },
  )

  it.each([
    ['non-terminal status (payment_expired)', statusGate('payment_expired')],
    ['unknown status', statusGate('payment_something_new')],
    ['checkoutNotAllowed for a gate other than status', () =>
      new Response(JSON.stringify({ error: { code: 'checkoutNotAllowed', message: 'Source rotation is not supported for EURC orders.' } }), { status: 400 })],
    ['statusChanged (409)', () =>
      new Response(JSON.stringify({ error: { code: 'statusChanged', message: 'Payment status changed during rotation. Reload the order.' } }), { status: 409 })],
    ['5xx non-JSON', () => new Response('upstream exploded', { status: 500 })],
    ['network error', () => { throw new TypeError('network connection lost') }],
  ])('%s: refetchPaymentRow runs; unreadable → 502 INTENTS_API_FAILED / order_lookup', async (_label, reply) => {
    const { status, json, refetchCount, createCalled } = await run(reply)
    expect(refetchCount).toBe(1)
    expect(status).toBe(502)
    expect(json.code).toBe('INTENTS_API_FAILED')
    expect(json.stage).toBe('order_lookup')
    expect(json.paymentLink).toBeUndefined()
    expect(createCalled).toBe(false)
  })
})

/**
 * create-invoice writes order-level attribution to metadata.attribution.
 *
 * Pins the 2026-09-25 contract shared with agent.rozo.ai, checkout.rozo.ai and
 * the @rozoai/checkout skill: whitelisted keys only, sanitized, client derived
 * from the User-Agent when absent, written on creation only, and never able to
 * change pricing, routing, validation or the response.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleCreateInvoice } from '../src/routes/create-invoice'
import { handleQuoteInvoice } from '../src/routes/pay-invoice-admin'
import {
  buildOrderAttribution,
  clientFromUserAgent,
  countryFromRequest,
  sanitizeOrderAttribution,
} from '../src/routes/order-attribution'
import type { Env } from '../src/index'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'

// ── Unit: sanitizer ───────────────────────────────────────────────────────────

describe('sanitizeOrderAttribution', () => {
  it('keeps only whitelisted string keys', () => {
    expect(
      sanitizeOrderAttribution({
        client: 'rozo-agent-web/1.2.0',
        utm_source: 'x',
        utm_medium: 'social',
        utm_campaign: 'launch',
        utm_content: 'post-1',
        utm_term: 'dropped',
        ref: 'dropped',
        evil: 'dropped',
        referrer: 'https://checkout.rozo.ai/blog/post-1?q=secret#frag',
        landing_path: '/btc?utm_source=x#top',
      }),
    ).toEqual({
      client: 'rozo-agent-web/1.2.0',
      utm_source: 'x',
      utm_medium: 'social',
      utm_campaign: 'launch',
      utm_content: 'post-1',
      referrer: 'https://checkout.rozo.ai/blog/post-1',
      landing_path: '/btc',
    })
  })

  it('drops non-string values', () => {
    expect(
      sanitizeOrderAttribution({ client: 42, utm_source: { a: 1 }, utm_medium: ['x'], utm_campaign: null }),
    ).toBeNull()
  })

  it('strips control and invisible format characters', () => {
    expect(
      sanitizeOrderAttribution({ utm_source: 'goo\u0000gle​‮\n', client: '\u0007' }),
    ).toEqual({ utm_source: 'google' })
  })

  it('truncates to the per-key caps', () => {
    const out = sanitizeOrderAttribution({
      client: 'c'.repeat(500),
      utm_campaign: 'u'.repeat(500),
      landing_path: '/' + 'p'.repeat(1000),
      referrer: 'https://agent.rozo.ai/' + 'r'.repeat(2000),
    })!
    expect(out.client!.length).toBe(64)
    expect(out.utm_campaign!.length).toBe(100)
    expect(out.landing_path!.length).toBe(256)
    expect(out.referrer!.length).toBe(512)
    expect(out.referrer!.startsWith('https://agent.rozo.ai/')).toBe(true)
  })

  it('drops non-http referrers and unparseable ones', () => {
    expect(sanitizeOrderAttribution({ referrer: 'javascript:alert(1)' })).toBeNull()
    expect(sanitizeOrderAttribution({ referrer: 'not a url' })).toBeNull()
    expect(sanitizeOrderAttribution({ referrer: 'https://user:pw@checkout.rozo.ai/p?q=1' })).toEqual({
      referrer: 'https://checkout.rozo.ai/p',
    })
  })

  it('keeps only the origin of a third-party referrer (path may carry PII)', () => {
    expect(sanitizeOrderAttribution({ referrer: 'https://mail.example.com/u/alice@example.com/inbox' })).toEqual({
      referrer: 'https://mail.example.com',
    })
    expect(sanitizeOrderAttribution({ referrer: 'https://evilrozo.ai/secret' })).toEqual({
      referrer: 'https://evilrozo.ai',
    })
    expect(sanitizeOrderAttribution({ referrer: 'https://rozo.ai.evil.com/secret' })).toEqual({
      referrer: 'https://rozo.ai.evil.com',
    })
  })

  it('returns null for missing, non-object, array and empty input', () => {
    expect(sanitizeOrderAttribution(undefined)).toBeNull()
    expect(sanitizeOrderAttribution('utm_source=x')).toBeNull()
    expect(sanitizeOrderAttribution(['x'])).toBeNull()
    expect(sanitizeOrderAttribution({})).toBeNull()
  })
})

// ── Unit: identity fields (install_id / account_hash, contract 2026-10-09) ───

const INSTALL_ID = '3f2b8c1e-9a4d-4b7e-8c21-0d5e6f7a8b9c'
const ACCOUNT_HASH = 'a'.repeat(32) + '0123456789abcdef'.repeat(2)

describe('sanitizeOrderAttribution — identity fields', () => {
  it('passes through a valid install_id and account_hash', () => {
    expect(sanitizeOrderAttribution({ install_id: INSTALL_ID, account_hash: ACCOUNT_HASH })).toEqual({
      install_id: INSTALL_ID,
      account_hash: ACCOUNT_HASH,
    })
  })

  it('drops invalid install_id values silently and keeps the rest', () => {
    const bad: unknown[] = [
      INSTALL_ID.toUpperCase(), // uppercase is not canonical
      ` ${INSTALL_ID}`, // whitespace is not trimmed into validity
      `{${INSTALL_ID}}`,
      '3f2b8c1e-9a4d-1b7e-8c21-0d5e6f7a8b9c', // version 1
      '3f2b8c1e-9a4d-4b7e-cc21-0d5e6f7a8b9c', // bad variant
      '3f2b8c1e9a4d4b7e8c210d5e6f7a8b9c', // no dashes
      INSTALL_ID + '\n',
      123,
      null,
      { id: INSTALL_ID },
    ]
    for (const install_id of bad) {
      expect(sanitizeOrderAttribution({ install_id, utm_source: 'x' })).toEqual({ utm_source: 'x' })
    }
  })

  it('drops invalid account_hash values silently (incl. a raw key)', () => {
    const bad: unknown[] = [
      ACCOUNT_HASH.toUpperCase(),
      ACCOUNT_HASH.slice(1),
      ACCOUNT_HASH + '0',
      'g'.repeat(64),
      'sk-or-v1-' + 'a'.repeat(64), // raw OpenRouter key must never be stored
      ['x'],
      64,
    ]
    for (const account_hash of bad) {
      expect(sanitizeOrderAttribution({ account_hash })).toBeNull()
    }
  })
})

describe('sanitizeOrderAttribution — agent conversation join (cs, src)', () => {
  const CS = '3f2b6c1e-9a4d-4e7b-8c21-0d5e6f7a8b9c'
  it('keeps a lowercase UUID cs and the rozo_homepage src', () => {
    expect(sanitizeOrderAttribution({ cs: CS, src: 'rozo_homepage' })).toEqual({ cs: CS, src: 'rozo_homepage' })
  })
  it('drops malformed cs and unknown src values silently', () => {
    const badCs: unknown[] = [CS.toUpperCase(), CS.slice(1), `${CS} `, `{${CS}}`, 'x', 7, ['a']]
    for (const cs of badCs) expect(sanitizeOrderAttribution({ cs })).toBeNull()
    const badSrc: unknown[] = ['checkout', 'ROZO_HOMEPAGE', 'rozo_homepage ', '<b>', 1]
    for (const src of badSrc) expect(sanitizeOrderAttribution({ src })).toBeNull()
  })
})

describe('clientFromUserAgent', () => {
  it('recognizes the checkout skill', () => {
    expect(clientFromUserAgent('rozo-checkout-skill/0.1.12 node/22')).toBe('rozo-checkout-skill/0.1.12')
  })
  it('labels Mozilla UAs as browser', () => {
    expect(clientFromUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')).toBe('browser')
  })
  it('falls back to unknown', () => {
    expect(clientFromUserAgent('node')).toBe('unknown')
    expect(clientFromUserAgent(null)).toBe('unknown')
    expect(clientFromUserAgent('')).toBe('unknown')
  })
  it('caps a long skill version at 64 chars', () => {
    expect(clientFromUserAgent('rozo-checkout-skill/' + '1'.repeat(200)).length).toBe(64)
  })
})

describe('buildOrderAttribution', () => {
  const req = (ua?: string) =>
    new Request('https://mpp.test/x', { headers: ua ? { 'user-agent': ua } : {} })

  it('an explicit client wins over the User-Agent', () => {
    expect(buildOrderAttribution({ client: 'rozo-checkout-web' }, req('Mozilla/5.0'))).toEqual({
      client: 'rozo-checkout-web',
    })
  })
  it('derives client from the User-Agent when absent', () => {
    expect(buildOrderAttribution({ utm_source: 'x' }, req('Mozilla/5.0'))).toEqual({
      utm_source: 'x',
      client: 'browser',
    })
    expect(buildOrderAttribution(undefined, req('rozo-checkout-skill/0.1.12'))).toEqual({
      client: 'rozo-checkout-skill/0.1.12',
    })
    expect(buildOrderAttribution('garbage', req())).toEqual({ client: 'unknown' })
  })
})

describe('countryFromRequest', () => {
  const req = (country?: string) =>
    new Request('https://mpp.test/x', { headers: country !== undefined ? { 'cf-ipcountry': country } : {} })

  it('reads the Cloudflare country header', () => {
    expect(countryFromRequest(req('US'))).toBe('US')
    expect(countryFromRequest(req(' in '))).toBe('IN')
  })
  it('prefers the edge-set request.cf.country over the header', () => {
    const r = new Request('https://mpp.test/x', { headers: { 'cf-ipcountry': 'US' } })
    Object.defineProperty(r, 'cf', { value: { country: 'JP' } })
    expect(countryFromRequest(r)).toBe('JP')
  })
  it('omits unknown, Tor, malformed and missing values', () => {
    expect(countryFromRequest(req('XX'))).toBeNull()
    expect(countryFromRequest(req('T1'))).toBeNull()
    expect(countryFromRequest(req('USA'))).toBeNull()
    expect(countryFromRequest(req('1'))).toBeNull()
    expect(countryFromRequest(req(''))).toBeNull()
    expect(countryFromRequest(req())).toBeNull()
  })
})

describe('buildOrderAttribution — country', () => {
  it('adds the server-derived country', () => {
    const r = new Request('https://mpp.test/x', { headers: { 'cf-ipcountry': 'BR', 'user-agent': 'Mozilla/5.0' } })
    expect(buildOrderAttribution({ utm_source: 'x' }, r)).toEqual({ utm_source: 'x', client: 'browser', country: 'BR' })
  })
  it('never takes country from the body', () => {
    const noHeader = new Request('https://mpp.test/x')
    expect(buildOrderAttribution({ country: 'US' }, noHeader)).toEqual({ client: 'unknown' })
    const withHeader = new Request('https://mpp.test/x', { headers: { 'cf-ipcountry': 'ID' } })
    expect(buildOrderAttribution({ country: 'US' }, withHeader)).toEqual({ client: 'unknown', country: 'ID' })
  })
})

// ── Integration: create-invoice (Coinbase line) ───────────────────────────────

function makeEnv(): Env {
  const store = new Map<string, string>()
  return {
    PAYINVOICE_ADMIN_SECRET: 'test-admin-secret',
    ROZO_INTENTS_API_KEY: 'test-key',
    ATOMIC_STORE: makeAtomicStoreMock(),
    MPP_STORE: {
      get: async (k: string) => store.get(k) ?? null,
      put: async (k: string, v: string) => void store.set(k, v),
    },
  } as unknown as Env
}

const PAYMENT_ID = 'paymentSession_attribution_test'
let createdIntent: any = null
let existingIntent: any = null
let nonGetCalls: string[] = []

function installFetchMock() {
  createdIntent = null
  existingIntent = null
  nonGetCalls = []
  vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: any, init?: any) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (init?.method && init.method !== 'GET') nonGetCalls.push(`${init.method} ${u}`)
    if (u.includes('/quote-invoice')) {
      return new Response(
        JSON.stringify({ invoice: { amount: '10' }, merchant: 'OpenRouter, Inc', linkId: PAYMENT_ID }),
        { status: 200 },
      )
    }
    if (u.includes('/payments/order/')) {
      return existingIntent
        ? new Response(JSON.stringify(existingIntent), { status: 200 })
        : new Response('{"error":{"code":"paymentNotFound","message":"Payment not found"}}', { status: 404 })
    }
    if (u.includes('/payment-api') && init?.method === 'POST') {
      createdIntent = JSON.parse(String(init?.body ?? '{}'))
      return new Response(
        JSON.stringify({ id: 'rozo-pay-1', paymentLink: 'https://pay.rozo.ai/x', expiresAt: '2999-01-01T00:00:00.000Z' }),
        { status: 200 },
      )
    }
    if (u.includes('/payment-api')) {
      return new Response(JSON.stringify({ status: 'payment_unpaid' }), { status: 200 })
    }
    return new Response('{}', { status: 200 })
  }) as typeof fetch)
}

async function createInvoice(body: Record<string, unknown> | string, ua?: string, country?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (ua) headers['user-agent'] = ua
  if (country) headers['cf-ipcountry'] = country
  const res = await handleCreateInvoice(
    new Request('https://mpp.test/create-invoice', {
      method: 'POST',
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    makeEnv(),
  )
  return { status: res.status, json: (await res.json()) as any }
}

const EVM_SOURCE = { chainId: '8453', tokenSymbol: 'USDC' }
const LIGHTNING_SOURCE = { chainId: 'lightning', tokenSymbol: 'BTC' }

beforeEach(() => installFetchMock())
afterEach(() => vi.restoreAllMocks())

describe('create-invoice — metadata.attribution', () => {
  it('writes sanitized attribution on the EVM (exactIn) path', async () => {
    const { status } = await createInvoice({
      payment_id: PAYMENT_ID,
      source: EVM_SOURCE,
      attribution: {
        client: 'rozo-checkout-web/landing',
        utm_source: 'x',
        referrer: 'https://t.co/abc?amp=1',
        landing_path: '/zh?utm_source=x',
        junk: 'dropped',
      },
    })
    expect(status).toBe(200)
    expect(createdIntent.metadata.attribution).toEqual({
      client: 'rozo-checkout-web/landing',
      utm_source: 'x',
      referrer: 'https://t.co',
      landing_path: '/zh',
    })
    // Existing metadata keys are untouched.
    expect(createdIntent.metadata.source).toBe('mpprouter-create-invoice')
    expect(createdIntent.metadata.coinbasePaymentLinkId).toBeTruthy()
  })

  it('writes it on the Lightning (exactOut) path too', async () => {
    const { status } = await createInvoice(
      { payment_id: PAYMENT_ID, source: LIGHTNING_SOURCE, attribution: { utm_medium: 'email' } },
      'Mozilla/5.0 (X11; Linux x86_64)',
    )
    expect(status).toBe(200)
    expect(createdIntent.type).toBe('exactOut')
    expect(createdIntent.metadata.attribution).toEqual({ utm_medium: 'email', client: 'browser' })
  })

  it('records the cf-ipcountry country on the created order', async () => {
    await createInvoice({ payment_id: PAYMENT_ID, source: EVM_SOURCE }, 'Mozilla/5.0', 'IN')
    expect(createdIntent.metadata.attribution).toEqual({ client: 'browser', country: 'IN' })
  })

  it('derives client from the User-Agent when no attribution is sent', async () => {
    await createInvoice({ payment_id: PAYMENT_ID, source: EVM_SOURCE }, 'rozo-checkout-skill/0.1.12')
    expect(createdIntent.metadata.attribution).toEqual({ client: 'rozo-checkout-skill/0.1.12' })
  })

  it('never changes pricing, routing, title or response for any attribution shape', async () => {
    const baseline = await createInvoice({ payment_id: PAYMENT_ID, source: EVM_SOURCE })
    const baseIntent = createdIntent
    const shapes: unknown[] = [
      'a string',
      ['an', 'array'],
      42,
      null,
      { client: { nested: true }, utm_source: 7 },
      { client: 'x'.repeat(100_000), referrer: '\u0000'.repeat(10_000) },
      { client: 'rozo-checkout-web' },
    ]
    for (const attribution of shapes) {
      installFetchMock()
      const run = await createInvoice({ payment_id: PAYMENT_ID, source: EVM_SOURCE, attribution })
      expect(run.status).toBe(baseline.status)
      expect(run.json).toEqual(baseline.json)
      const { metadata: m1, attribution: _a1, ...rest1 } = createdIntent
      const { metadata: m0, attribution: _a0, ...rest0 } = baseIntent
      expect(rest1).toEqual(rest0)
      const { attribution: _x, ...md1 } = m1
      const { attribution: _y, ...md0 } = m0
      expect(md1).toEqual(md0)
      vi.restoreAllMocks()
    }
  })

  it('writes install_id and account_hash on create', async () => {
    const { status } = await createInvoice(
      {
        payment_id: PAYMENT_ID,
        source: EVM_SOURCE,
        attribution: { install_id: INSTALL_ID, account_hash: ACCOUNT_HASH },
      },
      'rozo-checkout-skill/0.2.0',
    )
    expect(status).toBe(200)
    expect(createdIntent.metadata.attribution).toEqual({
      client: 'rozo-checkout-skill/0.2.0',
      install_id: INSTALL_ID,
      account_hash: ACCOUNT_HASH,
    })
  })

  it('strips identity fields from the forwarded top-level attribution', async () => {
    await createInvoice({
      payment_id: PAYMENT_ID,
      source: EVM_SOURCE,
      attribution: { utm_source: 'x', install_id: 'not-a-uuid', account_hash: 'sk-or-v1-raw-key' },
    })
    expect(createdIntent.attribution).toEqual({ utm_source: 'x' })
    expect(createdIntent.attribution).not.toHaveProperty('install_id')
    expect(createdIntent.attribution).not.toHaveProperty('account_hash')
    expect(JSON.stringify(createdIntent)).not.toContain('sk-or-v1-raw-key')

    // Valid values travel only inside metadata.attribution.
    installFetchMock()
    await createInvoice({
      payment_id: PAYMENT_ID,
      source: EVM_SOURCE,
      attribution: { install_id: INSTALL_ID, account_hash: ACCOUNT_HASH },
    })
    expect(createdIntent).not.toHaveProperty('attribution')
    expect(createdIntent.metadata.attribution.install_id).toBe(INSTALL_ID)
    expect(createdIntent.metadata.attribution.account_hash).toBe(ACCOUNT_HASH)
  })

  it('drops invalid identity fields without failing the create', async () => {
    const baseline = await createInvoice({ payment_id: PAYMENT_ID, source: EVM_SOURCE }, 'rozo-checkout-skill/0.2.0')
    installFetchMock()
    const run = await createInvoice(
      {
        payment_id: PAYMENT_ID,
        source: EVM_SOURCE,
        attribution: { install_id: 'not-a-uuid', account_hash: 'sk-or-v1-raw-key' },
      },
      'rozo-checkout-skill/0.2.0',
    )
    expect(run.status).toBe(baseline.status)
    expect(run.json).toEqual(baseline.json)
    expect(createdIntent.metadata.attribution).toEqual({ client: 'rozo-checkout-skill/0.2.0' })
    expect(JSON.stringify(createdIntent.metadata)).not.toContain('sk-or-v1-raw-key')
  })

  it('does not write identity fields when an existing unpaid order is reused', async () => {
    existingIntent = {
      id: 'rozo-existing',
      status: 'payment_unpaid',
      paymentLink: 'https://pay.rozo.ai/existing',
      expiresAt: '2999-01-01T00:00:00.000Z',
      source: { chainId: '8453', tokenSymbol: 'USDC', amount: '10' },
    }
    const { status, json } = await createInvoice({
      payment_id: PAYMENT_ID,
      source: EVM_SOURCE,
      attribution: { install_id: INSTALL_ID, account_hash: ACCOUNT_HASH },
    })
    expect(status).toBe(200)
    expect(json.reused).toBe(true)
    expect(createdIntent).toBeNull()
    expect(nonGetCalls.filter((c) => c.includes('payment-api'))).toEqual([])
  })

  it('does not write attribution when an existing unpaid order is reused', async () => {
    existingIntent = {
      id: 'rozo-existing',
      status: 'payment_unpaid',
      paymentLink: 'https://pay.rozo.ai/existing',
      expiresAt: '2999-01-01T00:00:00.000Z',
      source: { chainId: '8453', tokenSymbol: 'USDC', amount: '10' },
    }
    const { status, json } = await createInvoice({
      payment_id: PAYMENT_ID,
      source: EVM_SOURCE,
      attribution: { client: 'second-caller', utm_source: 'overwrite-attempt' },
    })
    expect(status).toBe(200)
    expect(json.reused).toBe(true)
    expect(createdIntent).toBeNull()
    // No write of any kind reached upstream (no create, no metadata patch).
    expect(nonGetCalls.filter((c) => c.includes('payment-api'))).toEqual([])
  })
})

describe('OpenClaw explicit quote to create analytics', () => {
  const quoteRequest = async (attribution: unknown) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const resp = await handleQuoteInvoice(new Request('https://mpp.test/quote-invoice', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ payment_id: PAYMENT_ID, attribution }),
    }), makeEnv())
    const event = log.mock.calls.map(([value]) => value).find(value =>
      typeof value === 'string' && value.includes('openclaw_quote_accepted_v1'))
    log.mockRestore()
    expect(resp.status).toBe(200)
    return { quote: await resp.json() as any, event: event ? JSON.parse(event) : null }
  }

  it.each(['openclaw', 'openclaw-first-touch'])('matches accepted %s quote to written order, without raw credentials', async (utm_source) => {
    const attribution = { utm_source, install_id: INSTALL_ID, account_hash: 'not-a-hash', private_key: 'not-for-logs' }
    const { quote, event } = await quoteRequest(attribution)
    expect(event).toEqual({
      event: 'openclaw_quote_accepted_v1', payment_entry: 'openclaw',
      ...(utm_source === 'openclaw-first-touch' ? { reported_acquisition_source: 'openclaw' } : {}),
      visitor_id: expect.stringMatching(/^[0-9a-f]{64}$/), quote_id: quote.quoteId,
    })
    expect(JSON.stringify(event)).not.toContain(INSTALL_ID)
    expect(JSON.stringify(event)).not.toContain('not-for-logs')
    expect(JSON.stringify(event)).not.toContain(PAYMENT_ID)
    const { status } = await createInvoice({ payment_id: PAYMENT_ID, source: EVM_SOURCE,
      quoteReceipt: quote.quoteReceipt, attribution })
    expect(status).toBe(200)
    const { event: _event, ...expected } = event
    expect(createdIntent.metadata.openclaw_analytics).toEqual(expected)
    expect(createdIntent.metadata.attribution.utm_source).toBe(utm_source)
  })

  it.each([{ utm_source: 'openclaw' }, { client: 'rozo-checkout-skill/1' },
    { utm_source: 'openclaw', install_id: 'invalid' }])('ignores missing opt-in or invalid identity', async attribution => {
    const { quote, event } = await quoteRequest(attribution)
    expect(event).toBeNull()
    const { status } = await createInvoice({ payment_id: PAYMENT_ID, source: EVM_SOURCE,
      quoteReceipt: quote.quoteReceipt, attribution })
    expect(status).toBe(200)
    expect(createdIntent.metadata.openclaw_analytics).toBeUndefined()
  })

  it('does not attach quote analytics without a verified receipt', async () => {
    const attribution = { utm_source: 'openclaw', install_id: INSTALL_ID }
    const { status } = await createInvoice({ payment_id: PAYMENT_ID, source: EVM_SOURCE, attribution })
    expect(status).toBe(200)
    expect(createdIntent.metadata.openclaw_analytics).toBeUndefined()
  })

  it('keeps an acquisition claim unjoined if it differs from the accepted quote', async () => {
    const { quote, event } = await quoteRequest({ utm_source: 'openclaw', install_id: INSTALL_ID })
    const { status } = await createInvoice({ payment_id: PAYMENT_ID, source: EVM_SOURCE,
      quoteReceipt: quote.quoteReceipt, attribution: {
        utm_source: 'openclaw-first-touch', install_id: INSTALL_ID,
      } })
    expect(status).toBe(200)
    expect(event.reported_acquisition_source).toBeUndefined()
    // Same pseudonym/quote, different self-reported source: exact analytics
    // join includes this field and therefore must not count this as first touch.
    expect(createdIntent.metadata.openclaw_analytics.reported_acquisition_source).toBe('openclaw')
  })

  it('does not write a new pseudonym after opt-out between quote and create', async () => {
    const { quote } = await quoteRequest({ utm_source: 'openclaw', install_id: INSTALL_ID })
    const { status } = await createInvoice({ payment_id: PAYMENT_ID, source: EVM_SOURCE,
      quoteReceipt: quote.quoteReceipt, attribution: { utm_source: 'openclaw' } })
    expect(status).toBe(200)
    expect(createdIntent.metadata.openclaw_analytics).toBeUndefined()
    expect(createdIntent.metadata.attribution.install_id).toBeUndefined()
  })

  it('does not treat a different installation as the same quote visitor', async () => {
    const { quote, event } = await quoteRequest({ utm_source: 'openclaw', install_id: INSTALL_ID })
    const { status } = await createInvoice({ payment_id: PAYMENT_ID, source: EVM_SOURCE,
      quoteReceipt: quote.quoteReceipt, attribution: {
        utm_source: 'openclaw', install_id: '9f2b8c1e-9a4d-4b7e-8c21-0d5e6f7a8b9c',
      } })
    expect(status).toBe(200)
    expect(createdIntent.metadata.openclaw_analytics.visitor_id).not.toBe(event.visitor_id)
  })
})

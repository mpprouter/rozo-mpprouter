import { describe, it, expect, vi, afterEach } from 'vitest'

// The Celo gate reads the Rozo order on every Stripe settle and refuses when
// the chain is unknown (celo-finality.ts). These tests cover other chains, so
// that read answers a Base order; no real network is touched.
vi.mock('../src/routes/webhook', async (importOriginal) => {
  const mod: any = await importOriginal()
  return { ...mod, fetchRozoPaymentById: async (_env: unknown, id: string) => ({ id, source: { chainId: '8453' } }) }
})
import {
  isStripeOrderId,
  stripeOrderId,
  invoiceKeyFromOrderId,
  stripeKvKey,
  dailySpentKey,
  maskInvoiceKey,
  seedStripeRecord,
  readDailySpentAtomic,
  reserveDailySpend,
  releaseDailySpend,
  handleStripeWebhookEvent,
  callStripePayInvoice,
} from '../src/routes/stripe-fulfillment'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'
import * as alerts from '../src/utils/alert'
import { clearCeloRetry, enqueueCeloRetry, listCeloRetries, runCeloRetries } from '../src/routes/celo-retry'
import { expireStripeCap } from '../src/routes/stripe-fulfillment'
import { casRead } from '../src/routes/stripe-atomic'
import { checkoutBacklogKey, stopCheckout } from '../src/routes/checkout-control'
import {
  encryptCapability,
  decryptCapability,
  CapabilityCryptoError,
} from '../src/routes/invoice-capability-crypto'
import type { Env } from '../src/index'

// ── In-memory AtomicStoreDO mock ────────────────────────────────────────────
// Implements the DO's /read + /commit versioned-CAS contract so the code under
// test exercises the SAME linearizable path it uses in production. Storage is a
// single Map keyed by `v:<k>` / `n:<k>`, mirroring the real DO's key layout.
// Calls other than the Celo gate's read of the Rozo order (GET /payments/:id),
// which runs on every Stripe settle event since the order is the authority on
// the source chain (celo-finality.ts).
function nonOrderReads(spy: { mock: { calls: unknown[][] } }): unknown[][] {
  return spy.mock.calls.filter((c) => !/\/payment-api\/payments\/[^/]+$/.test(String(c[0])))
}

function makeDoNamespace() {
  const store = new Map<string, string>() // v:<k>
  const versions = new Map<string, number>() // n:<k>
  const stub = {
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url)
      const body: any = await req.json()
      if (url.pathname === '/scan') {
        return Response.json({ values: [...store].filter(([k]) => k.startsWith(body.prefix)).map(([, v]) => v) })
      }
      if (url.pathname === '/read') {
        return Response.json({
          value: store.get(body.key) ?? null,
          version: versions.get(body.key) ?? 0,
        })
      }
      if (url.pathname === '/commit') {
        const cur = versions.get(body.key) ?? 0
        if (cur !== body.expectedVersion) {
          return Response.json({ ok: false, value: store.get(body.key) ?? null, version: cur })
        }
        if (body.op === 'set') store.set(body.key, body.value)
        else store.delete(body.key)
        versions.set(body.key, body.expectedVersion + 1)
        return Response.json({ ok: true })
      }
      return new Response('Not Found', { status: 404 })
    },
  }
  return {
    _store: store,
    idFromName: (_n: string) => ({ name: _n }),
    get: (_id: any) => stub,
  }
}

// KV stub — still used for the shared Coinbase reserved-counter (unchanged).
function makeKv() {
  const store = new Map<string, string>()
  return {
    store,
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => void store.set(k, v),
    delete: async (k: string) => void store.delete(k),
  }
}

// Fixed 32-byte AES-256 key (base64) for capability encryption in tests.
const TEST_CAP_KEY = Buffer.from(new Uint8Array(32).fill(7)).toString('base64')

function makeEnv(opts: { kv?: ReturnType<typeof makeKv>; ns?: ReturnType<typeof makeDoNamespace>; extra?: Partial<Env> } = {}): Env {
  const kv = opts.kv ?? makeKv()
  const ns = opts.ns ?? makeDoNamespace()
  return {
    MPP_STORE: kv as any,
    ATOMIC_STORE: ns as any,
    PAYINVOICE_ADMIN_SECRET: 'admin',
    ROZO_INTENTS_API_KEY: 'key',
    BASE_RPC_URL: undefined,
    INVOICE_CAPABILITY_ENCRYPTION_KEY: TEST_CAP_KEY,
    ...opts.extra,
  } as unknown as Env
}

// Read a fulfillment record out of the mock DO for assertions.
async function loadRec(env: Env, invoiceKey: string): Promise<any> {
  const { value } = await casRead(env, stripeKvKey(invoiceKey))
  return value ? JSON.parse(value) : null
}

describe('order-id + kv-key helpers', () => {
  it('classifies and round-trips provider-qualified order ids', () => {
    const oid = stripeOrderId('cpis_abc')
    expect(oid).toBe('stripe_crypto_cpis_abc')
    expect(isStripeOrderId(oid)).toBe(true)
    expect(isStripeOrderId('pl_coinbase')).toBe(false)
    expect(isStripeOrderId(null)).toBe(false)
    expect(invoiceKeyFromOrderId(oid)).toBe('cpis_abc')
  })

  it('uses a distinct v2 namespace (never collides with Coinbase key)', () => {
    expect(stripeKvKey('cpis_abc')).toBe('invoice-fulfillment:v2:stripe_crypto:cpis_abc')
    expect(stripeKvKey('cpis_abc')).not.toBe('invoice-fulfillment:cpis_abc')
  })

  it('masks the invoice key for logs (prefix + last 4)', () => {
    expect(maskInvoiceKey('cpis_1234567890abcd')).toBe('cpis_1234…abcd')
    expect(maskInvoiceKey('cpis_x')).toBe('cpis_…')
  })

  it('keys the daily ledger by UTC date', () => {
    const d = new Date(Date.UTC(2026, 6, 12, 23, 59))
    expect(dailySpentKey(d)).toBe('stripe-daily-spent:2026-07-12')
  })
})

describe('daily-spend ledger (atomic reserve/release)', () => {
  it('reads 0 when unset; reserve advances and returns the pre-spend', async () => {
    const env = makeEnv()
    const now = new Date(Date.UTC(2026, 6, 12))
    expect(await readDailySpentAtomic(env, now)).toBe(0n)
    expect(await reserveDailySpend(env, now, 5_000_000n)).toBe(0n) // pre-spend was 0
    expect(await readDailySpentAtomic(env, now)).toBe(5_000_000n)
    expect(await reserveDailySpend(env, now, 3_000_000n)).toBe(5_000_000n)
    expect(await readDailySpentAtomic(env, now)).toBe(8_000_000n)
  })

  it('enforces both inclusive Stripe ceilings without limiting Coinbase', async () => {
    const env = makeEnv()
    const now = new Date('2026-12-17T23:59:59Z')
    expect(await reserveDailySpend(env, now, 500_000_001n)).toBeNull()
    expect(await reserveDailySpend(env, now, 500_000_000n)).toBe(0n)
    expect(await reserveDailySpend(env, now, 200_000_000n)).toBe(500_000_000n)
    expect(await reserveDailySpend(env, now, 500_000_000n)).toBe(700_000_000n)
    expect(await reserveDailySpend(env, now, 1n)).toBeNull()
    expect(await reserveDailySpend(env, now, 501_000_000n, 'coinbase')).toBe(0n)
    expect(await reserveDailySpend(env, new Date(now.getTime()+1000), 500_000_000n)).toBe(0n)
  })

  it('refuses a reservation that would exceed the daily cap (returns null, no advance)', async () => {
    const env = makeEnv({ extra: { STRIPE_FULFILLMENT_DAILY_CAP_USD: '200' } as any })
    const now = new Date(Date.UTC(2026, 6, 12))
    await reserveDailySpend(env, now, 190_000_000n) // $190 spent
    const rejected = await reserveDailySpend(env, now, 30_000_000n) // +$30 → $220 > $200
    expect(rejected).toBeNull()
    expect(await readDailySpentAtomic(env, now)).toBe(190_000_000n) // unchanged
  })

  it('releases reserved headroom, never below zero', async () => {
    const env = makeEnv()
    const now = new Date(Date.UTC(2026, 6, 12))
    await reserveDailySpend(env, now, 5_000_000n)
    await releaseDailySpend(env, now, 3_000_000n)
    expect(await readDailySpentAtomic(env, now)).toBe(2_000_000n)
    await releaseDailySpend(env, now, 999_000_000n)
    expect(await readDailySpentAtomic(env, now)).toBe(0n)
  })
})

describe('seedStripeRecord', () => {
  it('persists locked fields incl. the Stripe URL (never in the event log)', async () => {
    const env = makeEnv()
    await seedStripeRecord(env, {
      invoiceKey: 'cpis_seed',
      merchantAccount: 'acct_seed',
      invoiceAmountAtomic: '18190000',
      invoiceCurrency: 'usd',
      lockFingerprint: 'sha256:abc',
      stripeUrl: 'https://crypto.stripe.com/pay/SECRETBLOB',
      rozoPaymentId: 'rp1',
    })
    const rec = await loadRec(env, 'cpis_seed')
    expect(rec.merchantAccount).toBe('acct_seed')
    expect(rec.invoiceAmountAtomic).toBe('18190000')
    expect(rec.lockFingerprint).toBe('sha256:abc')
    expect(rec.status).toBe('rozo_payment_created')
    // The URL is stored ENCRYPTED (design §6): the plaintext / replayable blob
    // must NOT appear anywhere in the persisted record, and there is no
    // plaintext stripeUrl field.
    expect(rec.stripeUrl).toBeUndefined()
    expect(rec.stripeUrlEncrypted).toBeTruthy()
    expect(JSON.stringify(rec)).not.toContain('SECRETBLOB')
    expect(JSON.stringify(rec)).not.toContain('crypto.stripe.com')
    // ...and it decrypts back to the original URL.
    expect(await decryptCapability(rec.stripeUrlEncrypted, env)).toBe(
      'https://crypto.stripe.com/pay/SECRETBLOB',
    )
    expect(JSON.stringify(rec.events)).not.toContain('SECRETBLOB')
  })

  it('is monotonic: a re-seed NEVER rolls an in-flight record backward (P0-3)', async () => {
    const env = makeEnv()
    const args = {
      invoiceKey: 'cpis_mono',
      merchantAccount: 'acct_m',
      invoiceAmountAtomic: '10000000',
      invoiceCurrency: 'usd',
      lockFingerprint: 'sha256:m',
      stripeUrl: 'https://crypto.stripe.com/pay/M',
      rozoPaymentId: 'rp-m',
    }
    await seedStripeRecord(env, args)
    // Simulate the webhook having advanced the record to provider_submitted.
    const rec = await loadRec(env, 'cpis_mono')
    rec.status = 'provider_submitted'
    // write it back through the DO at the current version
    const { version } = await casRead(env, stripeKvKey('cpis_mono'))
    await (env.ATOMIC_STORE as any).get(null).fetch(
      new Request('https://x/commit', { method: 'POST', body: JSON.stringify({ key: stripeKvKey('cpis_mono'), expectedVersion: version, op: 'set', value: JSON.stringify(rec) }) }),
    )
    // A duplicate/concurrent create-invoice re-seeds — must NOT roll back.
    await seedStripeRecord(env, args)
    const after = await loadRec(env, 'cpis_mono')
    expect(after.status).toBe('provider_submitted')
  })
})

describe('invoice capability encryption (design §6)', () => {
  const URL = 'https://crypto.stripe.com/pay/CDMxxSECRETBLOBxx'

  it('round-trips: decrypt(encrypt(url)) === url', async () => {
    const env = makeEnv()
    const blob = await encryptCapability(URL, env)
    expect(await decryptCapability(blob, env)).toBe(URL)
  })

  it('ciphertext never contains the plaintext URL or the /pay/ blob', async () => {
    const env = makeEnv()
    const blob = await encryptCapability(URL, env)
    expect(blob).not.toContain('crypto.stripe.com')
    expect(blob).not.toContain('CDMxxSECRETBLOBxx')
    expect(blob.startsWith('v1:')).toBe(true) // self-describing, key-id prefixed
  })

  it('uses a fresh IV each time (same plaintext → different blob)', async () => {
    const env = makeEnv()
    const a = await encryptCapability(URL, env)
    const b = await encryptCapability(URL, env)
    expect(a).not.toBe(b)
    expect(await decryptCapability(a, env)).toBe(URL)
    expect(await decryptCapability(b, env)).toBe(URL)
  })

  it('decrypt fails under a different key (auth-tag rejects it)', async () => {
    const env1 = makeEnv()
    const otherKey = Buffer.from(new Uint8Array(32).fill(9)).toString('base64')
    const env2 = makeEnv({ extra: { INVOICE_CAPABILITY_ENCRYPTION_KEY: otherKey } as any })
    const blob = await encryptCapability(URL, env1)
    await expect(decryptCapability(blob, env2)).rejects.toBeInstanceOf(CapabilityCryptoError)
  })

  it('fails closed: encrypt throws when no key is configured', async () => {
    const env = makeEnv({ extra: { INVOICE_CAPABILITY_ENCRYPTION_KEY: undefined } as any })
    await expect(encryptCapability(URL, env)).rejects.toBeInstanceOf(CapabilityCryptoError)
  })

  it('seed fails closed (no plaintext fallback) when no key is configured', async () => {
    const env = makeEnv({ extra: { INVOICE_CAPABILITY_ENCRYPTION_KEY: undefined } as any })
    await expect(
      seedStripeRecord(env, {
        invoiceKey: 'cpis_nokey',
        merchantAccount: 'acct_x',
        invoiceAmountAtomic: '1000000',
        invoiceCurrency: 'usd',
        lockFingerprint: 'sha256:x',
        stripeUrl: URL,
        rozoPaymentId: 'rp',
      }),
    ).rejects.toBeInstanceOf(CapabilityCryptoError)
    // Nothing persisted — no partial/plaintext record left behind.
    expect(await loadRec(env, 'cpis_nokey')).toBeNull()
  })

  it('rotation: a blob sealed with the previous key still decrypts', async () => {
    const oldKey = Buffer.from(new Uint8Array(32).fill(1)).toString('base64')
    const newKey = Buffer.from(new Uint8Array(32).fill(2)).toString('base64')
    const oldEnv = makeEnv({
      extra: { INVOICE_CAPABILITY_ENCRYPTION_KEY: oldKey, INVOICE_CAPABILITY_KEY_ID: 'v1' } as any,
    })
    const blob = await encryptCapability(URL, oldEnv)
    // After rotation: current key is v2, old key kept as previous for decrypt.
    const rotated = makeEnv({
      extra: {
        INVOICE_CAPABILITY_ENCRYPTION_KEY: newKey,
        INVOICE_CAPABILITY_KEY_ID: 'v2',
        INVOICE_CAPABILITY_ENCRYPTION_KEY_PREVIOUS: oldKey,
        INVOICE_CAPABILITY_KEY_ID_PREVIOUS: 'v1',
      } as any,
    })
    expect(await decryptCapability(blob, rotated)).toBe(URL)
  })

  it('decrypt rejects a malformed blob', async () => {
    const env = makeEnv()
    await expect(decryptCapability('not-a-blob', env)).rejects.toBeInstanceOf(CapabilityCryptoError)
  })
})

describe('callStripePayInvoice', () => {
  afterEach(() => vi.restoreAllMocks())

  it('sends the required lock binding + daily ledger to pay-invoice', async () => {
    let sentBody: any = null
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_u, init: any) => {
      sentBody = JSON.parse(init.body)
      return new Response(JSON.stringify({ success: true }), { status: 200 })
    })
    const r = await callStripePayInvoice(makeEnv(), {
      stripeUrl: 'https://crypto.stripe.com/pay/X',
      expectedMerchantAccount: 'acct_x',
      expectedAmountAtomic: '18190000',
      spentTodayAtomic: '5000000',
    })
    expect(r.ok).toBe(true)
    expect(sentBody.expected_merchant_account).toBe('acct_x')
    expect(sentBody.expected_amount_atomic).toBe('18190000')
    expect(sentBody.spent_today_atomic).toBe('5000000')
    expect(sentBody.url).toBe('https://crypto.stripe.com/pay/X')
  })

  it('detects the fail-closed disabled 403 response', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: 'Stripe fulfillment disabled (fail-closed).', code: 'stripe_fulfillment_disabled' }), { status: 403 }),
    )
    const r = await callStripePayInvoice(makeEnv(), {
      stripeUrl: 'https://crypto.stripe.com/pay/X',
      expectedMerchantAccount: 'acct_x',
      expectedAmountAtomic: '1',
      spentTodayAtomic: '0',
    })
    expect(r.disabled).toBe(true)
    expect(r.ok).toBe(false)
  })
})

describe('handleStripeWebhookEvent', () => {
  afterEach(() => vi.restoreAllMocks())

  async function seed(env: Env, key = 'cpis_wh') {
    await seedStripeRecord(env, {
      invoiceKey: key,
      merchantAccount: 'acct_wh',
      invoiceAmountAtomic: '10000000', // $10
      invoiceCurrency: 'usd',
      lockFingerprint: 'sha256:zz',
      stripeUrl: 'https://crypto.stripe.com/pay/WHBLOB',
      rozoPaymentId: 'rp-wh',
    })
  }

  const evt = (over: Partial<any> = {}) => ({
    eventId: 'ev', eventType: 'payment_payout_completed',
    orderId: 'stripe_crypto_cpis_wh', rozoPaymentId: 'rp-wh', invoiceAmountStr: '10.00',
    // The webhook always passes the order's source chain (Celo gate input).
    sourceChainId: '8453',
    ...over,
  })

  it('records provider_disabled (not a failure) when pay-invoice is fail-closed', async () => {
    const kv = makeKv()
    const env = makeEnv({ kv })
    await seed(env)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ code: 'stripe_fulfillment_disabled', error: 'disabled' }), { status: 403 }),
    )
    const now = new Date(Date.UTC(2026, 6, 12))
    const summary = await handleStripeWebhookEvent(env, evt({ eventId: 'ev1' }), now)
    expect(summary.status).toBe('provider_disabled')
    // The shared KV pool counter was removed; nothing writes it.
    expect(await kv.get('funder-reserved-atomic')).toBeNull()
    // no money moved → daily ledger back to 0 (reservation released).
    expect(await readDailySpentAtomic(env, now)).toBe(0n)
  })

  it('checkout emergency stop: no signing, claim stepped back to payout_seen, order indexed', async () => {
    const env = makeEnv()
    await seed(env)
    await stopCheckout(env, { reason: 'drill', actor: 'test', requestId: 's1' })
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const summary = await handleStripeWebhookEvent(env, evt({ eventId: 'evPaused' }), new Date(Date.UTC(2026, 6, 12)))
    expect(summary.deferred).toBe('checkout_paused')
    expect(nonOrderReads(fetchSpy)).toHaveLength(0)
    expect((await loadRec(env, 'cpis_wh')).status).toBe('payout_seen')
    const entry = JSON.parse((await casRead(env, checkoutBacklogKey('stripe_crypto_cpis_wh'))).value!)
    expect(entry).toMatchObject({ provider: 'stripe', ref: 'stripe_crypto_cpis_wh', rozoPaymentId: 'rp-wh' })
  })

  it('does not double-fire while a settlement is in flight (guard, P0-1)', async () => {
    const env = makeEnv()
    await seed(env)
    // Force provider_paying via the DO.
    const rec = await loadRec(env, 'cpis_wh')
    rec.status = 'provider_paying'
    const { version } = await casRead(env, stripeKvKey('cpis_wh'))
    await (env.ATOMIC_STORE as any).get(null).fetch(
      new Request('https://x/commit', { method: 'POST', body: JSON.stringify({ key: stripeKvKey('cpis_wh'), expectedVersion: version, op: 'set', value: JSON.stringify(rec) }) }),
    )
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const summary = await handleStripeWebhookEvent(env, evt({ eventId: 'ev2' }), new Date(Date.UTC(2026, 6, 12)))
    expect(summary.already_in_flight).toBe(true)
    expect(nonOrderReads(fetchSpy)).toHaveLength(0)
  })

  it('two concurrent events → only ONE reaches pay-invoice (double-sign serializer)', async () => {
    const env = makeEnv()
    await seed(env)
    let payInvoiceCalls = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const u = typeof input === 'string' ? input : (input instanceof URL ? input.href : input.url)
      if (u.includes('pay-invoice') || u.includes('agentapi')) {
        payInvoiceCalls++
        return new Response(JSON.stringify({ success: true }), { status: 200 })
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x' + (1_000_000_000n).toString(16).padStart(64, '0') }), { status: 200 })
    })
    const now = new Date(Date.UTC(2026, 6, 12))
    // Fire two settlement-driving events concurrently against the same invoice.
    const [a, b] = await Promise.all([
      handleStripeWebhookEvent(env, evt({ eventId: 'evA' }), now),
      handleStripeWebhookEvent(env, evt({ eventId: 'evB', eventType: 'payment_payin_completed' }), now),
    ])
    // Exactly one settles; the other is guarded as in_flight (or defers).
    expect(payInvoiceCalls).toBe(1)
    const settled = [a, b].filter((r) => r.status === 'provider_submitted')
    expect(settled.length).toBe(1)
    // Daily ledger advanced by exactly ONE invoice amount.
    expect(await readDailySpentAtomic(env, now)).toBe(10_000_000n)
  })

  it('transport failure → provider_submitted_ambiguous (NON-retryable, no re-fire) (P0-2)', async () => {
    const env = makeEnv()
    await seed(env)
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const u = typeof input === 'string' ? input : (input instanceof URL ? input.href : input.url)
      if (u.includes('pay-invoice') || u.includes('agentapi')) {
        throw new Error('network reset')
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x' + (1_000_000_000n).toString(16).padStart(64, '0') }), { status: 200 })
    })
    const now = new Date(Date.UTC(2026, 6, 12))
    const first = await handleStripeWebhookEvent(env, evt({ eventId: 'ev-amb1' }), now)
    expect(first.status).toBe('provider_submitted_ambiguous')
    expect(first.ambiguous).toBe(true)
    // A subsequent event MUST be guarded — no second pay-invoice attempt.
    let secondCalledPayInvoice = false
    vi.restoreAllMocks()
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const u = typeof input === 'string' ? input : (input instanceof URL ? input.href : input.url)
      if (u.includes('pay-invoice') || u.includes('agentapi')) { secondCalledPayInvoice = true; return new Response('{}', { status: 200 }) }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x' + (1_000_000_000n).toString(16).padStart(64, '0') }), { status: 200 })
    })
    const second = await handleStripeWebhookEvent(env, evt({ eventId: 'ev-amb2' }), now)
    expect(second.already_in_flight).toBe(true)
    expect(secondCalledPayInvoice).toBe(false)
  })

  it('falls into manual_review when the locked binding is missing', async () => {
    const env = makeEnv()
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const summary = await handleStripeWebhookEvent(env, evt({ eventId: 'ev3', orderId: 'stripe_crypto_cpis_missing', rozoPaymentId: 'rp-missing' }), new Date(Date.UTC(2026, 6, 12)))
    expect(summary.deferred).toBe('missing_lock_binding')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('manual_review is terminal: a later event never reclaims + auto-submits (P1)', async () => {
    const env = makeEnv()
    // First event with no seeded lock binding → manual_review, no fetch.
    const first = await handleStripeWebhookEvent(env, evt({ eventId: 'evmr1', orderId: 'stripe_crypto_cpis_mr', rozoPaymentId: 'rp-mr' }), new Date(Date.UTC(2026, 6, 12)))
    expect(first.deferred).toBe('missing_lock_binding')
    // Now a fully-valid seed appears late AND a payout event arrives. The
    // record is already manual_review — it must NOT be reclaimed for settlement.
    await seedStripeRecord(env, {
      invoiceKey: 'cpis_mr',
      orderId: 'stripe_crypto_cpis_mr',
      merchantAccount: 'acct_mr',
      invoiceAmountAtomic: '10000000',
      lockFingerprint: 'sha256:mr',
      stripeUrl: 'https://crypto.stripe.com/pay/CDMmr',
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const summary = await handleStripeWebhookEvent(env, evt({ eventId: 'evmr2', orderId: 'stripe_crypto_cpis_mr', eventType: 'payment_payout_completed' }), new Date(Date.UTC(2026, 6, 12)))
    // Stays terminal manual_review; pay-invoice is never called.
    expect(nonOrderReads(fetchSpy)).toHaveLength(0)
    const rec = await loadRec(env, 'cpis_mr')
    expect(rec.status).toBe('manual_review')
  })

  it('advances to provider_submitted + bumps daily ledger on accept; stores WHITELISTED result (P1-2)', async () => {
    const env = makeEnv()
    await seed(env)
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const u = typeof input === 'string' ? input : (input instanceof URL ? input.href : input.url)
      if (u.includes('pay-invoice') || u.includes('agentapi')) {
        // Downstream echoes a secret-shaped field — must NOT be stored verbatim.
        return new Response(JSON.stringify({ success: true, state: 'purchase_complete', client_secret: 'cs_LEAK', url: 'https://crypto.stripe.com/pay/LEAK' }), { status: 200 })
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x' + (1_000_000_000n).toString(16).padStart(64, '0') }), { status: 200 })
    })
    const now = new Date(Date.UTC(2026, 6, 12))
    const summary = await handleStripeWebhookEvent(env, evt({ eventId: 'ev4' }), now)
    expect(summary.status).toBe('provider_submitted')
    expect(await readDailySpentAtomic(env, now)).toBe(10_000_000n)
    const rec = await loadRec(env, 'cpis_wh')
    // Whitelisted projection only — no client_secret / url leaked into storage.
    expect(JSON.stringify(rec.providerResult)).not.toContain('cs_LEAK')
    expect(JSON.stringify(rec.providerResult)).not.toContain('crypto.stripe.com/pay/LEAK')
    expect(rec.providerResult.success).toBe(true)
    expect(rec.providerResult.state).toBe('purchase_complete')
  })
})

describe('handleStripeWebhookEvent: tiered funders', () => {
  afterEach(() => vi.restoreAllMocks())
  const T3B = '0x4000000000000000000000000000000000000004'
  const TIERS = {
    FUNDER_TIERS_ENABLED: 'true',
    FUNDER_T1_ADDRESS: '0x1000000000000000000000000000000000000001',
    FUNDER_T2_ADDRESS: '0x2000000000000000000000000000000000000002',
    FUNDER_T3A_ADDRESS: '0x3000000000000000000000000000000000000003',
    FUNDER_T3B_ADDRESS: T3B,
  } as Partial<Env>
  const LEGACY = '0x282bE0C42E5c944b0285CEc363117AB077cC084A'

  async function seed(env: Env, validBefore?: string, stripeAlpha = false) {
    await seedStripeRecord(env, {
      invoiceKey: 'cpis_tier', validBefore, stripeAlpha,
      merchantAccount: 'acct_tier',
      invoiceAmountAtomic: '10000000',
      invoiceCurrency: 'usd',
      lockFingerprint: 'sha256:tt',
      stripeUrl: 'https://crypto.stripe.com/pay/TIERBLOB',
      rozoPaymentId: 'rp-tier',
    })
  }
  const evt = (eventId: string, eventType = 'payment_payout_completed') => ({
    eventId, eventType,
    orderId: 'stripe_crypto_cpis_tier', rozoPaymentId: 'rp-tier', invoiceAmountStr: '10.00', sourceChainId: '8453',
  })
  function upstream(
    receiver: string | null,
    orderStatus = 'payment_payout_completed',
    pay: { status: number; body: unknown } = { status: 200, body: { success: true } },
  ) {
    const seen = { payBodies: [] as any[], balanceOf: [] as string[] }
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
      const u = typeof input === 'string' ? input : (input instanceof URL ? input.href : input.url)
      if (u.includes('pay-invoice')) {
        seen.payBodies.push(JSON.parse(String(init?.body)))
        return new Response(JSON.stringify(pay.body), { status: pay.status })
      }
      if (/\/payments\/rp-tier$/.test(u)) {
        return receiver === null
          ? new Response('nf', { status: 404 })
          : Response.json({ id: 'rp-tier', status: orderStatus, source: { chainId: '8453' }, destination: { chainId: '8453', receiverAddress: receiver } })
      }
      const data: string = JSON.parse(String(init?.body ?? '{}'))?.params?.[0]?.data ?? ''
      if (data.startsWith('0x70a08231')) seen.balanceOf.push('0x' + data.slice(-40))
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x' + (1_000_000_000n).toString(16).padStart(64, '0') }), { status: 200 })
    })
    return seen
  }

  it('settles an alpha payment after the display deadline only once, charging the correct day', async () => {
    const env = makeEnv({ extra: { ATOMIC_STORE: makeAtomicStoreMock() } })
    const seen = upstream(LEGACY)
    const now = new Date('2026-12-17T12:40:00Z')
    await seed(env, '2026-12-17T13:00:00Z', true)
    await Promise.all(['first', 'duplicate'].map(id => handleStripeWebhookEvent(env, evt(id), now)))
    expect(seen.payBodies).toHaveLength(1)
    expect(await readDailySpentAtomic(env, now)).toBe(10_000_000n)
  })

  it('sends a late alpha payment to manual review once without calling the signer', async () => {
    const env = makeEnv({ extra: { ATOMIC_STORE: makeAtomicStoreMock() } })
    const seen = upstream(LEGACY)
    const alert = vi.spyOn(alerts, 'sendAlert').mockResolvedValue(true)
    const now = new Date('2026-12-17T13:00:00Z')
    await seed(env, now.toISOString(), true)
    await handleStripeWebhookEvent(env, evt('expired'), now)
    await handleStripeWebhookEvent(env, evt('expired-again'), now)
    expect(seen.payBodies).toHaveLength(0)
    expect(alert).toHaveBeenCalledTimes(1)
    expect((await loadRec(env, 'cpis_tier')).status).toBe('manual_review')
  })

  async function capped(validBefore?: string) {
    const env = makeEnv({ extra: { CELO_FULFILLMENT_PAUSED: 'off' } })
    const now = new Date('2026-12-17T10:00:00Z')
    const seen = upstream(LEGACY)
    vi.spyOn(alerts, 'alertSinkConfigured').mockReturnValue(true)
    const alert = vi.spyOn(alerts, 'sendAlert').mockResolvedValue(true)
    await seed(env, validBefore)
    for (const value of [500_000_000n, 500_000_000n, 200_000_000n]) await reserveDailySpend(env, now, value)
    const result = await handleStripeWebhookEvent(env, evt('only-payout'), now)
    expect(result.deferred).toBe('daily_cap_reached')
    expect(seen.payBodies).toHaveLength(0)
    return { env, now, seen, alert }
  }

  it('queues payout alone, preserves the cap across reschedules and pays once after UTC reset', async () => {
    const deadline = '2026-12-18T01:00:00Z'
    const { env, now, seen, alert } = await capped(deadline)
    await handleStripeWebhookEvent(env, evt('duplicate'), now)
    await enqueueCeloRetry(env, { provider: 'stripe', ref: evt('x').orderId, eventType: 'payment_payin_completed',
      reason: 'other hold', rozoPaymentId: 'rp-tier' }, now)
    expect(alert).toHaveBeenCalledTimes(1)
    expect(String(alert.mock.calls[0][1])).toContain(deadline)
    expect(String(alert.mock.calls[0][1])).toContain('10.00')
    const reset = new Date('2026-12-18T00:00:00Z')
    const drive = vi.fn(async () => handleStripeWebhookEvent(env, evt('retry'), reset))
    await runCeloRetries(env, drive, new Date('2026-12-17T16:00:00Z'), expireStripeCap)
    expect(drive).not.toHaveBeenCalled()
    expect((await listCeloRetries(env))[0].nextAt).toBe(reset.toISOString())
    await runCeloRetries(env, drive, reset, expireStripeCap)
    await handleStripeWebhookEvent(env, evt('late'), reset)
    expect(seen.payBodies).toHaveLength(1)
    expect(await listCeloRetries(env)).toEqual([])
    expect(await readDailySpentAtomic(env, reset)).toBe(10_000_000n)
  })

  it('repairs a lost queue on an expired payout replay without paying', async () => {
    const { env, seen } = await capped('2026-12-17T15:00:00Z')
    await clearCeloRetry(env, evt('x').orderId)
    const at = new Date('2026-12-18T01:00:00Z')
    await handleStripeWebhookEvent(env, evt('redelivery'), at)
    expect(await listCeloRetries(env)).toHaveLength(1)
    await runCeloRetries(env, vi.fn(), at, expireStripeCap)
    expect((await loadRec(env, 'cpis_tier')).status).toBe('manual_review')
    expect(seen.payBodies).toHaveLength(0)
  })

  it.each(['2026-12-17T15:00:00Z', undefined])('stops at deadline %s and retries failed manual alerts', async deadline => {
    const { env, seen, alert } = await capped(deadline)
    const drive = vi.fn()
    const at = new Date('2026-12-17T15:00:00Z')
    alert.mockResolvedValueOnce(false)
    await runCeloRetries(env, drive, at, expireStripeCap)
    expect(await listCeloRetries(env)).toHaveLength(1)
    expect(Date.parse((await listCeloRetries(env))[0].nextAt)).toBeGreaterThan(at.getTime())
    at.setUTCMinutes(6)
    await runCeloRetries(env, drive, at, expireStripeCap)
    await runCeloRetries(env, drive, at, expireStripeCap)
    expect(alert).toHaveBeenCalledTimes(3)
    expect(String(alert.mock.calls[2][1])).toContain('Manual review')
    expect(await listCeloRetries(env)).toEqual([])
    expect((await loadRec(env, 'cpis_tier')).status).toBe('manual_review')
    expect(drive).not.toHaveBeenCalled()
    expect(seen.payBodies).toHaveLength(0)
  })

  it('flag off: legacy pay body (no expected_funder), legacy balance address', async () => {
    const env = makeEnv()
    await seed(env)
    const seen = upstream(LEGACY)
    const s = await handleStripeWebhookEvent(env, evt('t-off'), new Date(Date.UTC(2026, 6, 12)))
    expect(s.status).toBe('provider_submitted')
    expect(Object.keys(seen.payBodies[0]).sort()).toEqual(['expected_amount_atomic', 'expected_merchant_account', 'spent_today_atomic', 'url'])
    expect(seen.balanceOf).toEqual([LEGACY.toLowerCase()])
  })

  it('flag on: order paid to T3B -> T3B balance and expected_funder T3B', async () => {
    const env = makeEnv({ extra: TIERS })
    await seed(env)
    const seen = upstream(T3B)
    const s = await handleStripeWebhookEvent(env, evt('t-on'), new Date(Date.UTC(2026, 6, 12)))
    expect(s.status).toBe('provider_submitted')
    expect(seen.payBodies[0].expected_funder).toBe(T3B)
    expect(seen.payBodies[0].rozo_payment_id).toBe('rp-tier')
    expect(seen.balanceOf).toEqual([T3B.toLowerCase()])
  })

  it('phase 2a (FUNDER_T3_BACKEND=legacy): Stripe settles on the legacy funder, expected_funder = legacy', async () => {
    const env = makeEnv({ extra: { ...TIERS, FUNDER_T3B_ADDRESS: undefined, FUNDER_T3_BACKEND: 'legacy' } as Partial<Env> })
    await seed(env)
    const seen = upstream(LEGACY)
    const s = await handleStripeWebhookEvent(env, evt('t-2a'), new Date(Date.UTC(2026, 6, 12)))
    expect(s.status).toBe('provider_submitted')
    expect(seen.payBodies[0].expected_funder).toBe(LEGACY)
    expect(seen.payBodies[0].rozo_payment_id).toBe('rp-tier')
    expect(seen.balanceOf).toEqual([LEGACY.toLowerCase()])
  })

  it('flag on: order paid to a non-funder wallet -> manual_review, nothing signed', async () => {
    const env = makeEnv({ extra: TIERS })
    await seed(env)
    const seen = upstream('0x9999999999999999999999999999999999999999')
    const s = await handleStripeWebhookEvent(env, evt('t-mm'), new Date(Date.UTC(2026, 6, 12)))
    expect(s.status).toBe('manual_review')
    expect(seen.payBodies).toHaveLength(0)
    expect((await loadRec(env, 'cpis_tier')).failureReason).toMatch(/FUNDER_TIER_RECEIVER_MISMATCH/)
  })

  it('flag on, phase 2b: an order created before the switch (legacy destination) is paid by the legacy funder', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const env = makeEnv({ extra: TIERS })
    await seed(env)
    const seen = upstream(LEGACY)
    const s = await handleStripeWebhookEvent(env, evt('t-leg'), new Date(Date.UTC(2026, 6, 12)))
    expect(s.status).toBe('provider_submitted')
    expect(seen.payBodies[0].expected_funder).toBe(LEGACY)
  })

  it('flag on: a Stripe order that paid out to T2 is paid by T2 (range warning, not blocked)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const T2 = '0x2000000000000000000000000000000000000002'
    const env = makeEnv({ extra: TIERS })
    await seed(env)
    const seen = upstream(T2)
    const s = await handleStripeWebhookEvent(env, evt('t-recv'), new Date(Date.UTC(2026, 6, 12)))
    expect(s.status).toBe('provider_submitted')
    expect(seen.payBodies[0].expected_funder).toBe(T2)
    expect(seen.balanceOf).toEqual([T2.toLowerCase()])
  })

  it('flag on: order unreadable -> deferred and re-drivable, nothing signed', async () => {
    const env = makeEnv({ extra: TIERS })
    await seed(env)
    const seen = upstream(null)
    const s = await handleStripeWebhookEvent(env, evt('t-ur'), new Date(Date.UTC(2026, 6, 12)))
    expect(s.deferred).toBe('funder_tier_order_unreadable')
    expect(seen.payBodies).toHaveLength(0)
    expect((await loadRec(env, 'cpis_tier')).status).toBe('payout_seen')
  })

  it('flag on: a 409 funder_tier_mismatch is a definite refusal, not ambiguous', async () => {
    const r409 = new Response(JSON.stringify({ signed: false, code: 'funder_tier_mismatch' }), { status: 409 })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(r409)
    const r = await callStripePayInvoice(makeEnv({ extra: TIERS }), {
      stripeUrl: 'https://crypto.stripe.com/pay/X', expectedMerchantAccount: 'acct', expectedAmountAtomic: '1', spentTodayAtomic: '0', expectedFunder: T3B,
    })
    expect(r).toMatchObject({ ok: false, status: 409, ambiguous: false, disabled: false })
  })

  // ── Pay only after the order paid out (2026-11-24 stranded orders) ─────────

  it('flag on, payin_completed while the order is not paid out: no pay, pre-pay status, re-drive queued; payout_completed then pays once', async () => {
    const env = makeEnv({ extra: TIERS })
    await seed(env)
    const day = new Date(Date.UTC(2026, 6, 12))
    let seen = upstream(T3B, 'payment_payin_completed')
    const s1 = await handleStripeWebhookEvent(env, evt('t-payin', 'payment_payin_completed'), day)
    expect(s1.deferred).toBe('awaiting_payout')
    expect(seen.payBodies).toHaveLength(0)
    expect((await loadRec(env, 'cpis_tier')).status).toBe('payin_seen')
    expect(await readDailySpentAtomic(env, day)).toBe(0n)
    const queued = await casRead(env, 'celo-retry:v1:stripe_crypto_cpis_tier')
    expect(JSON.parse(queued.value!).provider).toBe('stripe')
    vi.restoreAllMocks()
    seen = upstream(T3B, 'payment_payout_completed')
    const s2 = await handleStripeWebhookEvent(env, evt('t-payout'), day)
    expect(s2.status).toBe('provider_submitted')
    expect(seen.payBodies).toHaveLength(1)
    expect(seen.payBodies[0].rozo_payment_id).toBe('rp-tier')
  })

  it('flag off, payin_completed: pays on the payin event exactly as before (order not read)', async () => {
    const env = makeEnv()
    await seed(env)
    const seen = upstream(LEGACY, 'payment_payin_completed')
    const s = await handleStripeWebhookEvent(env, evt('t-off-payin', 'payment_payin_completed'), new Date(Date.UTC(2026, 6, 12)))
    expect(s.status).toBe('provider_submitted')
    expect(seen.payBodies).toHaveLength(1)
    expect('expected_funder' in seen.payBodies[0]).toBe(false)
  })

  it('flag on: a signer 409 ORDER_NOT_PAID_OUT (signed:false) is not ready: claim stepped back, spend released, no alert', async () => {
    const env = makeEnv({ extra: { ...TIERS, DINGTALK_ACCESS_TOKEN: 'dt' } as Partial<Env> })
    await seed(env)
    const day = new Date(Date.UTC(2026, 6, 12))
    const seen = upstream(LEGACY, 'payment_payout_completed', {
      status: 409,
      body: { error: 'order payout has no Base tx hash', code: 'ORDER_NOT_PAID_OUT', signed: false },
    })
    const s = await handleStripeWebhookEvent(env, evt('t-npo'), day)
    expect(s.deferred).toBe('awaiting_payout')
    expect(seen.payBodies).toHaveLength(1)
    const r = await loadRec(env, 'cpis_tier')
    expect(r.status).toBe('payout_seen')
    expect(await readDailySpentAtomic(env, day)).toBe(0n)
    const calls = (globalThis.fetch as any).mock.calls.map((c: any[]) => String(typeof c[0] === 'string' ? c[0] : c[0].url ?? c[0]))
    expect(calls.some((u: string) => u.includes('dingtalk'))).toBe(false)
  })

  it('flag on: a signer 409 funder_tier_mismatch is still a terminal failed_provider', async () => {
    const env = makeEnv({ extra: TIERS })
    await seed(env)
    upstream(T3B, 'payment_payout_completed', { status: 409, body: { code: 'funder_tier_mismatch', signed: false } })
    const s = await handleStripeWebhookEvent(env, evt('t-mm409'), new Date(Date.UTC(2026, 6, 12)))
    expect(s.status).toBe('failed_provider')
  })
})

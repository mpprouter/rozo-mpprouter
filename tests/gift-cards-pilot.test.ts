/* Founder-only live pilot: hermetic tests with fake Bitrefill, fake Rozo
 * Intents payment-api and fake Landing authority. No network, no funds. The
 * real ledger, real supplier adapter and main's real direct-pay create path
 * run against these fakes. */
import { createHmac } from 'node:crypto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// The local install lacks @solana/kit; stub the one module that needs it
// (Solana relink checks are unrelated to the Base/Stellar pilot).
vi.mock('../src/routes/relink-solana', () => ({ checkSolanaDepositUnfunded: async () => false, isSolanaLegRow: () => false, solanaDepositAddressOf: () => null, SOLANA_CHAIN_ID: '900' }))

import { GiftCardLedger, giftRoute, OPERATOR_REASONS, PAY_PAGE_STYLE, PAY_PAGE_STYLE_HASH } from '../src/gift-cards/ledger'
import { SimulationStorage } from '../src/gift-cards/simulation-harness'
import { hash, type GiftEnv } from '../src/gift-cards/auth'
import { BITREFILL_APP_ID as PILOT_APP_ID, bitrefillOrderId as pilotOrderId, INTENTS_PAID_OUT, INTENTS_PAYIN_DETECTED, pilotConfig, createPilotSupplier, PILOT_ASSETS } from '../src/gift-cards/pilot'
import { BITREFILL_APP_ID, bitrefillOrderId } from '../src/routes/bitrefill-invoice'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'

const WALLET = 'b'.repeat(64)
const CLAIM = 'https://claim.pilot.invalid'
const PAY_ORIGIN = 'https://apiserver.pilot.invalid'
const AUTH_ORIGIN = 'https://landing.pilot.invalid'
const AUTH_KEY = 'synthetic-pilot-authority-key-'.repeat(2)
const PRODUCT = 'netflix-usa-test'
const GB_PRODUCT = 'netflix-gb-test'
const SINK = '0x' + 'ab'.repeat(20)
const b64 = (x: Uint8Array) => Buffer.from(x).toString('base64url')
let clock = 0
const at = (ms: number) => { clock = ms; vi.setSystemTime(ms) }
type Delivery = { code?: string, pin?: string, link?: string, gift_url?: string } | null

async function fixture(over: Partial<GiftEnv & Record<string, unknown>> = {}) {
  const calls: Record<string, number> = {}
  const count = (k: string) => { calls[k] = (calls[k] ?? 0) + 1 }
  const bitrefill = {
    invoices: new Map<string, any>(), loseInvoice: false, badInvoice: false, delivered: null as Delivery, onInvoice: undefined as undefined | (() => void), invoiceTtlMs: 60 * 60000,
  }
  const intents = { rows: new Map<string, any>(), loseCreate: false, fee: '0.05', omitSourceAsset: false, createStatus: 0, createAfter: false, hideRows: false, readError: false, createGate: undefined as undefined | Promise<void>, omitExpires: false, memo: 'memo123' }
  const authority = { current: null as null | { sid: string, wallet_hash: string, generation: string }, grants: new Map<string, string>(), commitHook: undefined as undefined | (() => void), commitStatus: 200 }
  let n = 0
  const net = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
    const url = new URL(typeof input === 'string' ? input : input.url ?? String(input))
    const method = init?.method ?? 'GET', body = init?.body ? JSON.parse(String(init.body)) : undefined
    if (url.origin === 'https://api.bitrefill.com') {
      expect(init?.redirect).toBe('error')
      if (url.pathname === '/v2/products/' + PRODUCT) { count('bitrefill:product'); return Response.json({ data: { id: PRODUCT, name: 'Netflix USA', country_code: 'US', currency: 'USD', in_stock: true, recipient_type: 'none', packages: [{ id: 'p30', value: 30 }, { id: 'p60', value: 60 }] } }) }
      if (url.pathname === '/v2/products/' + GB_PRODUCT) { count('bitrefill:product'); return Response.json({ data: { id: GB_PRODUCT, name: 'Netflix UK', country_code: 'GB', currency: 'GBP', in_stock: true, recipient_type: 'none', packages: [{ id: 'g50', value: 50 }] } }) }
      if (url.pathname === '/v2/invoices' && method === 'POST') {
        count('bitrefill:invoice')
        expect(body.payment_method).toBe('usdc_base')
        expect(body.products).toHaveLength(1)
        expect(JSON.stringify(body)).not.toMatch(/recipient_email|gift/)
        bitrefill.onInvoice?.()
        const id = crypto.randomUUID(), line = 'line' + (++n)
        const gb = body.products[0].product_id === GB_PRODUCT
        const value = gb ? '50' : body.products[0].package_id === 'p60' ? '60' : '30'
        const inv = { id, orders: [{ id: line, product: { id: body.products[0].product_id, currency: gb ? 'GBP' : 'USD', value } }], payment: { method: 'usdc_base', currency: 'USDC', amount: value + '.5', amount_base: Number(value) * 1e6 + 500000, decimals: 6, expires_at: new Date(Date.now() + bitrefill.invoiceTtlMs).toISOString(), status: 'unpaid', address: SINK } }
        if (bitrefill.badInvoice) inv.payment.decimals = 18
        bitrefill.invoices.set(id, inv)
        if (bitrefill.loseInvoice) throw Error('synthetic response lost')
        return Response.json({ data: inv })
      }
      const inv = url.pathname.match(/^\/v2\/invoices\/(.+)$/), ord = url.pathname.match(/^\/v2\/orders\/(.+)$/)
      if (inv) {
        count('bitrefill:invoice-read')
        const x = bitrefill.invoices.get(inv[1])
        return Response.json({ data: { ...x, status: bitrefill.delivered ? 'all_delivered' : 'pending', payment: { ...x.payment, status: bitrefill.delivered ? 'complete' : 'unpaid' } } })
      }
      if (ord) {
        count('bitrefill:order-read')
        const x = [...bitrefill.invoices.values()].find(i => i.orders[0].id === ord[1])
        const d = bitrefill.delivered!
        return Response.json({ data: { id: ord[1], invoice: { id: x.id }, product: x.orders[0].product, status: 'delivered', redemption_info: { ...d.code && { code: d.code }, ...d.pin && { pin: d.pin }, ...d.link && { link: d.link } }, ...d.gift_url && { gift_info: { gift_url: d.gift_url } } } })
      }
      return new Response(null, { status: 404 })
    }
    if (url.origin === 'https://intentapiv4.rozo.ai') {
      const read = url.pathname.match(/\/payments\/order\/([^/]+)\/([^/]+)$/)
      if (read) {
        count('intents:read')
        if (intents.readError) return new Response(null, { status: 502 })
        const row = read[1] === BITREFILL_APP_ID && !intents.hideRows ? intents.rows.get(decodeURIComponent(read[2])) : undefined
        return row ? Response.json(structuredClone(row)) : Response.json({ error: { code: 'paymentNotFound' } }, { status: 404 })
      }
      if (method === 'POST' && url.pathname.endsWith('/payment-api/')) {
        count('intents:create')
        if (intents.createGate) await intents.createGate
        expect(body.appId).toBe(BITREFILL_APP_ID)
        expect(body.type).toBe('exactOut')
        if (intents.createStatus && !intents.createAfter) return Response.json({ error: { code: 'invalidRequest', message: 'synthetic' } }, { status: intents.createStatus })
        if (intents.rows.has(body.orderId)) return Response.json({ error: { code: 'orderIdConflict' } }, { status: 409 })
        const stellar = body.source.chainId === '1500'
        const total = (Number(body.destination.amount) + Number(intents.fee)).toFixed(2)
        // Production shape (rozo-intents-api shared/database.ts convertToResponseV2,
        // read statically): tokenAddress always present ('' when unknown), payin
        // and payout fields null until they happen, expiresAt omitted when NULL,
        // Stellar amounts with 7 decimals.
        const row: any = { id: 'pay-' + (++n), appId: body.appId, orderId: body.orderId, status: 'payment_unpaid',
          ...!intents.omitExpires && { expiresAt: new Date(Date.now() + 60 * 60000).toISOString() },
          source: { chainId: body.source.chainId, tokenSymbol: body.source.tokenSymbol, tokenAddress: intents.omitSourceAsset ? '' : stellar ? 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN' : '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
            receiverAddress: stellar ? 'G' + 'A'.repeat(55) : '0x' + 'cd'.repeat(20), receiverMemo: stellar ? intents.memo : null, amount: stellar ? total + '00000' : total,
            senderAddress: null, txHash: null, amountReceived: null, confirmedAt: null },
          destination: { chainId: body.destination.chainId, tokenSymbol: body.destination.tokenSymbol, tokenAddress: body.destination.tokenAddress ?? '', receiverAddress: body.destination.receiverAddress, receiverMemo: null, amount: body.destination.amount, txHash: null, confirmedAt: null } }
        intents.rows.set(body.orderId, row)
        if (intents.loseCreate) { intents.loseCreate = false; throw Error('synthetic intents response lost') }
        // Upstream created the order, then answered with a caller error.
        if (intents.createAfter) return Response.json({ error: { code: 'invalidRequest', message: 'synthetic' } }, { status: intents.createStatus })
        return Response.json({ id: row.id, source: row.source, expiresAt: row.expiresAt })
      }
      return new Response(null, { status: 404 })
    }
    if (url.origin === AUTH_ORIGIN && url.pathname === '/api/chat-gift/authority') {
      const raw = String(init?.body), h = new Headers(init?.headers)
      const [stamp, sig] = (h.get('x-rozo-gift-authority') ?? '').split('.')
      expect(sig).toBe(createHmac('sha256', AUTH_KEY).update('rozo-verified-sim-authority-v1\n' + stamp + '\n' + raw).digest('hex'))
      const x = JSON.parse(raw)
      if (x.consent) {
        count('authority:commit')
        authority.commitHook?.()
        if (authority.commitStatus !== 200) return new Response(null, { status: authority.commitStatus })
        const { consent, fingerprint, ...ref } = x
        if (authority.grants.has(consent)) return Response.json({ authorized: authority.grants.get(consent) === fingerprint })
        const ok = JSON.stringify(ref) === JSON.stringify(authority.current)
        if (ok) authority.grants.set(consent, fingerprint)
        return Response.json({ authorized: ok })
      }
      count('authority:check')
      return Response.json({ active: JSON.stringify(x) === JSON.stringify(authority.current) })
    }
    throw Error('unexpected network ' + url.href)
  })
  const key = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
  const ckey = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
  const okey = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
  const pub = async (k: CryptoKeyPair) => b64(new Uint8Array(await crypto.subtle.exportKey('raw', k.publicKey)))
  const store = new SimulationStorage()
  const env: any = {
    GIFT_PILOT_LIVE_ENABLED: 'true', GIFT_PILOT_WALLETS: WALLET, GIFT_OWNER_SALT: 'p'.repeat(32), GIFT_CLAIM_ORIGIN: CLAIM,
    GIFT_CONTENT_KEY: Buffer.alloc(32, 3).toString('base64'), GIFT_BUYER_PUBLIC_KEY: await pub(key), GIFT_CLAIM_PUBLIC_KEY: await pub(ckey), GIFT_OPERATOR_PUBLIC_KEY: await pub(okey),
    BITREFILL_API_KEY: 'synthetic-bitrefill-key', GIFT_BITREFILL_PRODUCTS_JSON: JSON.stringify([{ brand: 'NETFLIX', billing_country: 'US', face_currency: 'USD', product_id: PRODUCT }, { brand: 'NETFLIX', billing_country: 'GB', face_currency: 'GBP', product_id: GB_PRODUCT }]),
    GIFT_PILOT_FEE_BPS: '0', GIFT_PILOT_MAX_FACE_USD: '100', GIFT_PILOT_MAX_ORDERS: '3', GIFT_PILOT_PAYMENT_ORIGIN: PAY_ORIGIN,
    GIFT_PILOT_AUTHORITY_ORIGIN: AUTH_ORIGIN, GIFT_PILOT_AUTHORITY_KEY: AUTH_KEY,
    BITREFILL_ENABLED: 'true', ROZO_BITREFILL_API_KEY: 'synthetic-bitrefill-intents-key', ROZO_INTENTS_API_KEY: 'synthetic-intents-key', ATOMIC_STORE: makeAtomicStoreMock(),
    ...over,
  }
  const ledger = new GiftCardLedger({ storage: store } as any, env)
  env.GIFT_CARDS = { idFromName: (name: string) => { expect(name).toBe('pilot-ledger-v1'); return {} }, get: () => ({ fetch: (r: Request) => ledger.fetch(r) }) }
  async function request(path: string, { sub = 'owner-from-wallet-hash-0001', claim = false, post, idem = '', wallet, envClaim = 'pilot' }: { sub?: string, claim?: boolean, post?: any, idem?: string, wallet?: string, envClaim?: string } = {}) {
    const method = post === undefined ? 'GET' : 'POST', raw = post === undefined ? '' : JSON.stringify(post)
    const h = new Headers({ 'content-type': 'application/json', 'idempotency-key': idem })
    if (claim) h.set('origin', CLAIM)
    const t = Math.floor(Date.now() / 1000)
    const payload = { iss: claim ? 'rozo-claim' : 'rozo-checkout', aud: 'gift-cards', env: envClaim, sub, wallet, iat: t, exp: t + 60, jti: crypto.randomUUID(), method, path: '/v1/gift-cards' + path, body_sha256: await hash(raw), idempotency_key: idem }
    const p = b64(Buffer.from(JSON.stringify({ alg: 'EdDSA' }))) + '.' + b64(Buffer.from(JSON.stringify(payload)))
    h.set('x-gift-buyer', p + '.' + b64(new Uint8Array(await crypto.subtle.sign('Ed25519', (claim ? ckey : key).privateKey, Buffer.from(p)))))
    return giftRoute(new Request(PAY_ORIGIN + '/v1/gift-cards' + path, { method, headers: h, ...post !== undefined && { body: raw } }), env)
  }
  async function operator(post: any, { signer = okey, iss = 'rozo-gift-operator', origin }: { signer?: CryptoKeyPair, iss?: string, origin?: string } = {}) {
    const raw = JSON.stringify(post), t = Math.floor(Date.now() / 1000)
    const payload = { iss, aud: 'gift-cards', env: 'pilot', sub: 'founder-ops', iat: t, exp: t + 60, jti: crypto.randomUUID(), method: 'POST', path: '/v1/gift-cards/operator/resolve', body_sha256: await hash(raw) }
    const p = b64(Buffer.from(JSON.stringify({ alg: 'EdDSA' }))) + '.' + b64(Buffer.from(JSON.stringify(payload)))
    const h = new Headers({ 'content-type': 'application/json', 'x-gift-operator': p + '.' + b64(new Uint8Array(await crypto.subtle.sign('Ed25519', signer.privateKey, Buffer.from(p)))) })
    if (origin) h.set('origin', origin)
    return giftRoute(new Request(PAY_ORIGIN + '/v1/gift-cards/operator/resolve', { method: 'POST', headers: h, body: raw }), env)
  }
  const order = (id: string) => store.data.get('o:' + id) as any
  const row = () => [...intents.rows.values()][0]
  return { request, operator, env, store, ledger, calls, bitrefill, intents, authority, order, row, net, okey, ckey }
}
type F = Awaited<ReturnType<typeof fixture>>
const J = async (r: Promise<Response> | Response) => (await (await r).json()) as any

const ref = (generation = 'c'.repeat(64)) => ({ sid: 'a'.repeat(64), wallet_hash: WALLET, generation })
async function bind(f: F, sub?: string, r = ref()) {
  f.authority.current = r
  return f.request('/wallet/bind-verified', { sub, post: { authority_ref: r }, wallet: WALLET })
}
async function quote(f: F, sub?: string, face = '30') {
  return f.request('/quotes', { sub, post: { brand: 'NETFLIX', billing_country: 'US', face_currency: 'USD', face_amount: face }, idem: crypto.randomUUID() })
}
async function confirm(f: F, q: any, claimSub = 'claim-browser-pilot-0001', buyer?: string, chain_id = '8453') {
  const claim = { claim: true, sub: claimSub }
  const secret = crypto.randomUUID(), csrf = crypto.randomUUID(), challenge = crypto.randomUUID()
  const hashes = { claim_hash: await hash(secret), csrf_hash: await hash(csrf), challenge_hash: await hash(challenge) }
  const pair = await J(f.request('/quotes/' + q.quote_id + '/pair/start', { ...claim, post: hashes }))
  const approve = await f.request('/quotes/' + q.quote_id + '/pair/approve', { sub: buyer, post: { pairing_id: pair.pairing_id, challenge_hash: hashes.challenge_hash } })
  const fields = { version: q.version, billing_country: q.billing_country, face_currency: q.face_currency, face_amount: q.face_amount, chain_id, token_symbol: 'USDC' }
  const confirmArgs = { ...claim, post: { ...fields, pairing_id: pair.pairing_id, challenge, csrf, claim_hash: hashes.claim_hash } }
  const c = approve.status === 200 ? await J(f.request('/quotes/' + q.quote_id + '/confirm', confirmArgs)) : {}
  return { approve, claim, secret, csrf, confirmArgs, args: { ...claim, post: { ...fields, quote_id: q.quote_id, confirmation: c.confirmation }, idem: crypto.randomUUID() } }
}
async function setup(f: F, chain = '8453') {
  expect((await bind(f)).status).toBe(200)
  const q = await J(quote(f))
  expect(q.quote_id).toBeTruthy()
  return { q, ...await confirm(f, q, undefined, undefined, chain) }
}
async function created(f: F, chain = '8453') {
  const s = await setup(f, chain)
  const o = await J(f.request('/orders', s.args))
  return { s, o }
}
const payin = (f: F, over: any = {}) => { const r = f.row(); r.status = 'payment_payin_completed'; r.source.amountReceived = r.source.amount; r.source.confirmedAt = new Date().toISOString(); r.source.txHash = '0x' + '2'.repeat(64); r.source.senderAddress = '0x' + '3'.repeat(40); Object.assign(r, over) }
const payout = (f: F) => { const r = f.row(); r.status = 'payment_payout_completed'; r.destination.txHash = '0x' + '1'.repeat(64) }
const reveal = (f: F, id: string, s: any, receipt = crypto.randomUUID()) => f.request('/orders/' + id + '/reveal', { ...s.claim, post: { claim_secret: s.secret, csrf: s.csrf, receipt_id: receipt } })
const tick = async (f: F, ms = 61000) => { at(clock + ms); await f.ledger.alarm() }

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); at(Date.UTC(2026, 11, 4, 10, 0, 0)) })
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('pilot configuration', () => {
  it('fails closed (404, zero upstream calls) unless every required name is valid; fee bps must be 0', async () => {
    expect(PILOT_APP_ID).toBe(BITREFILL_APP_ID)
    expect(pilotOrderId('x')).toBe(bitrefillOrderId('x'))
    for (const [k, v] of [['GIFT_PILOT_LIVE_ENABLED', undefined], ['GIFT_PILOT_FEE_BPS', '100'], ['GIFT_PILOT_FEE_BPS', undefined], ['GIFT_PILOT_MAX_ORDERS', undefined],
      ['GIFT_PILOT_MAX_FACE_USD', undefined], ['BITREFILL_API_KEY', undefined], ['GIFT_PILOT_AUTHORITY_KEY', undefined], ['GIFT_PILOT_AUTHORITY_ORIGIN', 'http://landing.pilot.invalid'],
      ['GIFT_PILOT_WALLETS', 'verified-sim:' + WALLET], ['GIFT_PILOT_PAYMENT_ORIGIN', undefined], ['GIFT_SIMULATION_ENABLED', 'true'], ['ROZO_BITREFILL_API_KEY', undefined], ['BITREFILL_ENABLED', 'false']] as const) {
      const f = await fixture({ [k]: v })
      expect(pilotConfig(f.env)).toBeNull()
      f.authority.current = ref()
      expect((await f.request('/wallet/bind-verified', { post: { authority_ref: ref() }, wallet: WALLET })).status).toBe(404)
      expect(f.net).not.toHaveBeenCalled()
    }
    const ok = await fixture()
    expect(pilotConfig(ok.env)).not.toBeNull()
  })
  it('wallet claim is the bare wallet hash; simulation tokens and prefixed wallets are refused; legacy challenge bind is closed', async () => {
    const f = await fixture()
    f.authority.current = ref()
    expect((await f.request('/wallet/bind-verified', { post: { authority_ref: ref() }, wallet: 'verified-sim:' + WALLET })).status).toBe(404)
    expect((await f.request('/wallet/bind-verified', { post: { authority_ref: ref() }, wallet: WALLET, envClaim: 'simulation' })).status).toBe(404)
    expect((await f.request('/wallet/challenge', { post: {} })).status).toBe(404)
    expect((await bind(f)).status).toBe(200)
    // The owner is pinned to one wallet hash for ever.
    const other = { ...ref(), wallet_hash: 'e'.repeat(64) }
    f.env.GIFT_PILOT_WALLETS = WALLET + ',' + 'e'.repeat(64)
    f.authority.current = other
    expect((await f.request('/wallet/bind-verified', { post: { authority_ref: other }, wallet: 'e'.repeat(64) })).status).toBe(404)
  })
})

describe('pilot happy path and contract', () => {
  it('quote has no price; order shows invoice+intents pricing, deadline, deposit and payment link; states advance to ready; reveal returns code and pin only', async () => {
    const f = await fixture()
    const { s, o } = await created(f)
    expect(s.q).toMatchObject({ price_locked: false, payment_currency: 'USDC' })
    expect(s.q.supplier_price).toBeUndefined()
    expect(o.state).toBe('awaiting_payment')
    expect(o.payment_url).toMatch(new RegExp('^' + PAY_ORIGIN + '/v1/gift-cards/pay/[0-9a-f-]{36}$'))
    const inv = [...f.bitrefill.invoices.values()][0]
    // R4: once the invoice exists, the quote TTL no longer bounds payment.
    expect(Date.parse(o.expires_at)).toBe(Date.parse(inv.payment.expires_at) - 600000)
    expect(Date.parse(o.expires_at)).toBeGreaterThan(Date.parse(s.q.expires_at))
    const view = await J(f.request('/orders/' + o.order_id))
    expect(view).toMatchObject({ state: 'awaiting_payment', supplier_price: '30.5', fee: '0.05', total: '30.55', deposit: { chain_id: '8453', token_symbol: 'USDC', amount: '30.55' } })
    expect(f.row()).toMatchObject({ appId: BITREFILL_APP_ID, orderId: 'bitrefill_' + inv.id, destination: { receiverAddress: SINK, amount: '30.5', chainId: '8453' } })
    // Public ordinary payment link: exact deposit, amount, network, deadline.
    const page = await J(giftRoute(new Request(o.payment_url, { headers: { accept: 'application/json' } }), f.env))
    expect(page).toMatchObject({ payable: true, total: '30.55', network: 'Base', token_symbol: 'USDC', deposit_address: '0x' + 'cd'.repeat(20), expires_at: o.expires_at })
    expect(JSON.stringify(page)).not.toContain(o.order_id)
    expect((await giftRoute(new Request(o.payment_url, { method: 'POST', headers: { 'content-type': 'application/json' } }), f.env)).status).toBe(404)
    payin(f)
    // Owner reads poll at most once per 10 s per order.
    at(clock + 11000)
    const received = await J(f.request('/orders/' + o.order_id))
    expect(received).toMatchObject({ state: 'payment_received', funding_verified: true, paid_amount: '30.55', paid_currency: 'USDC' })
    expect(received.payment_url).toBeUndefined()
    payout(f)
    await tick(f)
    expect(f.order(o.order_id).state).toBe('supplier_paid')
    f.bitrefill.delivered = { code: 'NFLX-SECRET-CODE', pin: '4321' }
    await tick(f)
    expect(f.order(o.order_id).state).toBe('ready')
    expect(JSON.stringify(f.order(o.order_id))).not.toContain('NFLX-SECRET-CODE')
    const r = await J(reveal(f, o.order_id, s))
    expect(r).toEqual({ code: 'NFLX-SECRET-CODE', pin: '4321' })
    const list = await J(f.request('/orders'))
    expect(list.orders).toHaveLength(1)
    expect(Object.keys(list.orders[0]).sort()).toEqual(['billing_country', 'brand', 'created_at', 'face_amount', 'face_currency', 'fee', 'order_id', 'paid_amount', 'paid_currency', 'payment_currency', 'state', 'supplier_price', 'total', 'updated_at'])
    expect(JSON.stringify(list)).not.toMatch(/claim_url|claim_hash|NFLX|bitrefill_|pay-|deposit|payment_url/)
    expect(f.calls['bitrefill:invoice']).toBe(1)
    expect(f.calls['intents:create']).toBe(1)
  })
  it('delivery shapes: URL only, code only, code+PIN, not yet delivered', async () => {
    for (const [d, expected] of [
      [{ link: 'https://redeem.example.invalid/r/abc' }, { url: 'https://redeem.example.invalid/r/abc' }],
      [{ gift_url: 'https://www.bitrefill.com/gift/abc123' }, { url: 'https://www.bitrefill.com/gift/abc123' }],
      [{ code: 'ONLY-CODE' }, { code: 'ONLY-CODE' }],
      [{ code: 'C', pin: '99' }, { code: 'C', pin: '99' }],
    ] as const) {
      const f = await fixture()
      const { s, o } = await created(f)
      payin(f); payout(f)
      await tick(f)
      expect(f.order(o.order_id).state).toBe('supplier_paid')
      await tick(f)
      expect(f.order(o.order_id).state).toBe('supplier_paid') // not yet delivered
      f.bitrefill.delivered = d as any
      await tick(f)
      expect(await J(reveal(f, o.order_id, s))).toEqual(expected)
    }
  })
  it('stable owner across logout and re-login (new source session generation): orders visible, can buy again', async () => {
    const f = await fixture()
    const { o } = await created(f)
    // Same passkey wallet, new Landing session: same sub (owner), new authority generation.
    expect((await bind(f, undefined, { ...ref('d'.repeat(64)), sid: 'f'.repeat(64) })).status).toBe(200)
    expect((await J(f.request('/wallet/status'))).order_id).toBe(o.order_id)
    expect((await J(f.request('/orders'))).orders[0].order_id).toBe(o.order_id)
    const q2 = await J(quote(f))
    const c2 = await confirm(f, q2, 'claim-browser-pilot-0002')
    expect((await J(f.request('/orders', c2.args))).state).toBe('awaiting_payment')
    expect((await J(f.request('/orders'))).orders.map((x: any) => x.order_id)[1]).toBe(o.order_id)
  })
})

describe('pilot failure shapes', () => {
  it('invoice create response lost: durable marker first, manual_review, never a second invoice', async () => {
    const f = await fixture()
    f.bitrefill.loseInvoice = true
    const { s, o } = await created(f)
    expect(o.state).toBe('manual_review')
    expect(o.case_reason).toBe('INVOICE_OUTCOME_UNKNOWN')
    for (let i = 0; i < 3; i++) await tick(f)
    await f.request('/orders', { ...s.args, idem: crypto.randomUUID() })
    await f.request('/orders/' + o.order_id)
    expect(f.calls['bitrefill:invoice']).toBe(1)
    expect(f.calls['intents:create'] ?? 0).toBe(0)
  })
  it('invoice data that cannot be trusted goes to manual_review without a payment entry', async () => {
    const f = await fixture()
    f.bitrefill.badInvoice = true
    const { o } = await created(f)
    expect(o).toMatchObject({ state: 'manual_review', case_reason: 'INVOICE_DATA_MISMATCH' })
    expect(o.payment_url).toBeUndefined()
    expect(f.calls['intents:create'] ?? 0).toBe(0)
  })
  it('intents create response lost: retry is idempotent through bitrefill_<invoiceId>', async () => {
    const f = await fixture()
    f.intents.loseCreate = true
    const { o } = await created(f)
    expect(o.state).toBe('invoice_created')
    expect(o.payment_url).toBeUndefined()
    await tick(f)
    const v = await J(f.request('/orders/' + o.order_id))
    expect(v.state).toBe('awaiting_payment')
    expect(f.calls['intents:create']).toBe(1)
    expect(f.intents.rows.size).toBe(1)
    expect(f.calls['bitrefill:invoice']).toBe(1)
  })
  it('payin amount or asset mismatch: manual_review, no verified receipt', async () => {
    for (const bad of [{ amountReceived: '30.54' }, { chainId: '1500' }, { tokenSymbol: 'USDT' }]) {
      const f = await fixture()
      const { o } = await created(f)
      payin(f); Object.assign(f.row().source, bad)
      const v = await J(f.request('/orders/' + o.order_id))
      expect(v).toMatchObject({ state: 'manual_review', case_reason: 'PAYIN_EVIDENCE_MISMATCH', funding_verified: false })
      expect(v.paid_amount).toBeUndefined()
    }
  })
  it('duplicate payin observations (concurrent reads and alarms) record one receipt and one transition', async () => {
    const f = await fixture()
    const { o } = await created(f)
    payin(f)
    const order = f.order(o.order_id)
    await Promise.all([0, 1, 2, 3].map(() => (f.ledger as any).advancePilot(order)))
    await tick(f)
    expect(f.order(o.order_id).state).toBe('payment_received')
    expect([...f.store.data.keys()].filter(k => k.startsWith('event:'))).toHaveLength(1)
  })
  it('payout failed goes to manual_review; payout unknown times out to manual_review and recovers read-only', async () => {
    const f = await fixture()
    const { o } = await created(f)
    payin(f)
    await f.request('/orders/' + o.order_id)
    f.row().status = 'payment_failed'
    await tick(f)
    expect(f.order(o.order_id)).toMatchObject({ state: 'manual_review', case_reason: 'PAYOUT_FAILED' })
    const g = await fixture()
    const x = await created(g)
    payin(g)
    await g.request('/orders/' + x.o.order_id)
    g.row().status = 'payment_mystery_status'
    await tick(g)
    expect(g.order(x.o.order_id).state).toBe('payment_received')
    await tick(g, 16 * 60000)
    expect(g.order(x.o.order_id)).toMatchObject({ state: 'manual_review', case_reason: 'PAYOUT_STATUS_UNKNOWN', reconcile_stage: 'payout' })
    payout(g)
    await tick(g)
    expect(g.order(x.o.order_id).state).toBe('supplier_paid')
    expect(g.calls['bitrefill:invoice']).toBe(1)
  })
  it('payin after the payment deadline: manual_review with a truthful reason; no payment entry after expiry', async () => {
    const f = await fixture()
    const { o } = await created(f)
    at(Date.parse(o.expires_at) + 1000)
    await f.ledger.alarm()
    expect(f.order(o.order_id).state).toBe('expired')
    const v = await J(f.request('/orders/' + o.order_id))
    expect(v.payment_url).toBeUndefined()
    expect(v.deposit).toBeUndefined()
    expect((await J(giftRoute(new Request(f.order(o.order_id).payment.payment_url, { headers: { accept: 'application/json' } }), f.env)))).toEqual({ state: 'expired', payable: false })
    payin(f)
    await tick(f)
    expect(f.order(o.order_id)).toMatchObject({ state: 'manual_review', case_reason: 'LATE_OR_EXPIRED_PAYIN', funding_verified: true })
    for (let i = 0; i < 3; i++) await tick(f)
    expect(f.order(o.order_id).state).toBe('manual_review')
    expect(f.calls['bitrefill:invoice']).toBe(1)
  })
  it('two tabs creating at once: one order, one invoice, one intents order', async () => {
    const f = await fixture()
    const s = await setup(f)
    const rs = await Promise.all([0, 1, 2, 3].map(() => J(f.request('/orders', { ...s.args, idem: crypto.randomUUID() }))))
    expect(new Set(rs.map(r => r.order_id)).size).toBe(1)
    expect(f.calls['bitrefill:invoice']).toBe(1)
    expect(f.calls['intents:create']).toBe(1)
  })
  it('P1-1: allowlist revoked between confirm and create is re-checked inside the final create transaction', async () => {
    const f = await fixture()
    const s = await setup(f)
    // The source authority still grants (it does not know the Router allowlist).
    f.authority.commitHook = () => { f.env.GIFT_PILOT_WALLETS = 'e'.repeat(64) }
    const r = await f.request('/orders', s.args)
    expect(r.status).toBe(409)
    expect([...f.store.data.keys()].filter(k => k.startsWith('o:'))).toHaveLength(0)
    expect(f.calls['bitrefill:invoice'] ?? 0).toBe(0)
  })
  it('authority commit unknown fails closed: AUTHORITY_OUTCOME_UNKNOWN, no order, no invoice', async () => {
    const f = await fixture()
    const s = await setup(f)
    f.authority.commitStatus = 503
    const r = await f.request('/orders', s.args)
    expect(r.status).toBe(503)
    expect((await r.json() as any).error).toBe('AUTHORITY_OUTCOME_UNKNOWN')
    expect(f.calls['bitrefill:invoice'] ?? 0).toBe(0)
  })
  it('kill switch covers quote, pair approval, confirmation and create; mid-flow it blocks the first payment entry; paid orders keep fulfilling', async () => {
    const f = await fixture()
    const live = await created(f)
    await bind(f)
    const q = await J(quote(f))
    f.env.GIFT_NEW_ORDERS_PAUSED = 'true'
    expect((await quote(f)).status).toBe(503)
    // pair/start (claim side) and pair/approve (buyer side) are both paused.
    const claim = { claim: true, sub: 'claim-browser-pilot-0003' }
    const hashes = { claim_hash: 'a'.repeat(64), csrf_hash: 'b'.repeat(64), challenge_hash: 'c'.repeat(64) }
    expect((await f.request('/quotes/' + q.quote_id + '/pair/start', { ...claim, post: hashes })).status).toBe(503)
    f.env.GIFT_NEW_ORDERS_PAUSED = 'false'
    const pairing = await J(f.request('/quotes/' + q.quote_id + '/pair/start', { ...claim, post: hashes }))
    f.env.GIFT_NEW_ORDERS_PAUSED = 'true'
    expect((await f.request('/quotes/' + q.quote_id + '/pair/approve', { post: { pairing_id: pairing.pairing_id, challenge_hash: hashes.challenge_hash } })).status).toBe(503)
    // An already approved pairing cannot be confirmed while paused.
    f.env.GIFT_NEW_ORDERS_PAUSED = 'false'
    const qa = await J(quote(f))
    const secret = crypto.randomUUID(), csrf = crypto.randomUUID(), challenge = crypto.randomUUID()
    const h2 = { claim_hash: await hash(secret), csrf_hash: await hash(csrf), challenge_hash: await hash(challenge) }
    const p2 = await J(f.request('/quotes/' + qa.quote_id + '/pair/start', { ...claim, post: h2 }))
    expect((await f.request('/quotes/' + qa.quote_id + '/pair/approve', { post: { pairing_id: p2.pairing_id, challenge_hash: h2.challenge_hash } })).status).toBe(200)
    f.env.GIFT_NEW_ORDERS_PAUSED = 'true'
    expect((await f.request('/quotes/' + qa.quote_id + '/confirm', { ...claim, post: { version: qa.version, billing_country: 'US', face_currency: 'USD', face_amount: '30', chain_id: '8453', token_symbol: 'USDC', pairing_id: p2.pairing_id, challenge, csrf, claim_hash: h2.claim_hash } })).status).toBe(503)
    f.env.GIFT_NEW_ORDERS_PAUSED = 'false'
    const q2 = await J(quote(f))
    const c2 = await confirm(f, q2, 'claim-browser-pilot-0004')
    f.env.GIFT_NEW_ORDERS_PAUSED = 'true'
    expect((await f.request('/orders', c2.args)).status).toBe(409)
    // Flip during the invoice call: invoice exists, but no payment entry opens.
    f.env.GIFT_NEW_ORDERS_PAUSED = 'false'
    const q3 = await J(quote(f))
    const c3 = await confirm(f, q3, 'claim-browser-pilot-0005')
    f.bitrefill.onInvoice = () => { f.env.GIFT_NEW_ORDERS_PAUSED = 'true' }
    const o3 = await J(f.request('/orders', c3.args))
    expect(o3).toMatchObject({ state: 'cancelled', case_reason: 'ENTRY_PAUSED_BEFORE_PAYMENT' })
    expect(o3.payment_url).toBeUndefined()
    expect(f.calls['intents:create']).toBe(1)
    // The earlier paid order completes while paused.
    payin(f); payout(f)
    await tick(f)
    f.bitrefill.delivered = { code: 'PAUSED-BUT-PAID' }
    await tick(f)
    expect(f.order(live.o.order_id).state).toBe('ready')
  })
  it('limits: face amount above GIFT_PILOT_MAX_FACE_USD and GIFT_PILOT_MAX_ORDERS reached', async () => {
    const f = await fixture({ GIFT_PILOT_MAX_FACE_USD: '50', GIFT_PILOT_MAX_ORDERS: '1' })
    await bind(f)
    expect((await J(quote(f, undefined, '60'))).error).toBe('LIMIT_EXCEEDED')
    // A second buyer confirms while capacity is still free...
    const B = 'owner-from-wallet-hash-0002'
    await bind(f, B)
    const qb = await J(quote(f, B))
    const cb = await confirm(f, qb, 'claim-browser-pilot-0008', B)
    await created(f)
    // ...then the only slot is taken: create says so distinctly, nothing created.
    const rb = await f.request('/orders', cb.args)
    expect(rb.status).toBe(409)
    expect((await rb.json() as any).error).toBe('PILOT_ORDER_LIMIT_REACHED')
    expect([...f.store.data.keys()].filter(k => k.startsWith('o:'))).toHaveLength(1)
    // Quote answers early with the same code; status explains before picking a card.
    const q = await f.request('/quotes', { post: { brand: 'NETFLIX', billing_country: 'US', face_currency: 'USD', face_amount: '30' }, idem: crypto.randomUUID() })
    expect(q.status).toBe(409)
    expect((await q.json() as any).error).toBe('PILOT_ORDER_LIMIT_REACHED')
    expect(await J(f.request('/wallet/status'))).toMatchObject({ can_start_purchase: false, purchase_block_reason: 'order_limit_reached' })
    expect(f.calls['bitrefill:invoice']).toBe(1)
  })
  it('another owner with the order id gets 404 everywhere; list excludes it', async () => {
    const f = await fixture()
    const { s, o } = await created(f)
    const B = { sub: 'other-owner-wallet-0002' }, BC = { claim: true, sub: 'claim-browser-other-01' }
    for (const r of [
      await f.request('/orders/' + o.order_id, B), await f.request('/orders/' + o.order_id, BC),
      await f.request('/orders/' + o.order_id + '/retry', { ...B, post: {} }), await f.request('/orders/' + o.order_id + '/wallet/request', { ...B, post: {} }),
      await f.request('/orders/recover', BC), await f.request('/orders/' + o.order_id + '/reveal', { ...BC, post: { claim_secret: s.secret, csrf: s.csrf, receipt_id: crypto.randomUUID() } }),
    ]) expect(r.status).toBe(404)
    expect((await J(f.request('/orders', B))).orders).toEqual([])
  })
  it('P1-3: after allowlist removal and source logout, existing order reads, list, recover and claim still work; new purchases are blocked', async () => {
    const f = await fixture()
    const { s, o } = await created(f)
    payin(f); payout(f); await tick(f)
    f.bitrefill.delivered = { code: 'STILL-MINE' }
    await tick(f)
    f.env.GIFT_PILOT_WALLETS = 'e'.repeat(64)
    f.authority.current = null
    expect((await J(f.request('/orders/' + o.order_id))).state).toBe('ready')
    expect((await J(f.request('/orders'))).orders[0].order_id).toBe(o.order_id)
    expect((await J(f.request('/wallet/status'))).order_id).toBe(o.order_id)
    expect((await J(f.request('/orders/recover', s.claim))).order_id).toBe(o.order_id)
    expect(await J(reveal(f, o.order_id, s))).toEqual({ code: 'STILL-MINE' })
    expect((await quote(f)).status).toBe(404)
  })
})

describe('P1-4 operator resolve', () => {
  it('signed operator only; manual_review to closed or refund_review with fixed reason; idempotent; audited; releases slot; never touches money', async () => {
    const f = await fixture({ GIFT_PILOT_MAX_ORDERS: '1' })
    f.bitrefill.loseInvoice = true
    const { o } = await created(f)
    f.bitrefill.loseInvoice = false
    const body = { order_id: o.order_id, request_id: crypto.randomUUID(), to: 'closed', reason: 'CLOSED_NO_FUNDS_RECEIVED', release_slot: true, note: 'checked Bitrefill dashboard' }
    const net = f.net.mock.calls.length
    const stranger = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
    expect((await f.operator(body, { signer: stranger })).status).toBe(404)
    expect((await f.operator(body, { signer: f.ckey })).status).toBe(404)
    expect((await f.operator(body, { iss: 'rozo-checkout' })).status).toBe(404)
    expect((await f.operator(body, { origin: CLAIM })).status).toBe(404)
    // A buyer token cannot reach it either.
    expect((await f.request('/operator/resolve', { post: body })).status).toBe(404)
    expect((await f.operator({ ...body, reason: 'free text from operator' })).status).toBe(400)
    expect((await f.operator({ ...body, to: 'refund_review' })).status).toBe(400)
    const r = await J(f.operator(body))
    expect(r).toMatchObject({ state: 'closed', case_reason: 'CLOSED_NO_FUNDS_RECEIVED', replayed: false })
    expect((await J(f.operator(body))).replayed).toBe(true)
    expect((await f.operator({ ...body, reason: 'CLOSED_RESOLVED_BY_SUPPORT' })).status).toBe(409)
    expect((await f.operator({ ...body, request_id: crypto.randomUUID() })).status).toBe(409) // no longer manual_review
    expect(f.store.data.get('audit:' + o.order_id)).toHaveLength(1)
    expect(f.net.mock.calls.length).toBe(net) // no upstream call of any kind
    const v = await J(f.request('/orders/' + o.order_id))
    expect(v).toMatchObject({ state: 'closed', case_reason: 'CLOSED_NO_FUNDS_RECEIVED' })
    expect(JSON.stringify(v)).not.toContain('dashboard')
    expect(OPERATOR_REASONS).toContain(v.case_reason)
    // Slot released: a new order is possible again with GIFT_PILOT_MAX_ORDERS=1.
    const q = await J(quote(f))
    const c = await confirm(f, q, 'claim-browser-pilot-0007')
    expect((await J(f.request('/orders', c.args))).state).toBe('awaiting_payment')
  })
})

const slots = (f: F) => (f.store.data.get('pilot-slots') as string[] | undefined) ?? []

describe('review P1-A: intents create outcome', () => {
  it('lost create response, then a 4xx on retry: the existing order is adopted read-only, never cancelled', async () => {
    const f = await fixture()
    f.intents.loseCreate = true
    const { o } = await created(f)
    expect(o.state).toBe('invoice_created')
    expect(f.order(o.order_id).paymentAttempted).toBe(true)
    f.intents.createStatus = 400 // e.g. INVOICE_EXPIRING-style validation on retry
    await tick(f)
    expect(f.order(o.order_id).state).toBe('awaiting_payment')
    expect(f.calls['intents:create']).toBe(1)
    expect(slots(f)).toContain(o.order_id)
  })
  it('round 2 P1-2: first attempt 400 after upstream created the order, lookup missing at first then visible: adopted, never cancelled', async () => {
    const f = await fixture()
    f.intents.createStatus = 400; f.intents.createAfter = true; f.intents.hideRows = true
    const { o } = await created(f)
    expect(o.state).toBe('invoice_created')
    expect(slots(f)).toContain(o.order_id)
    await tick(f)
    expect(f.order(o.order_id).state).toBe('invoice_created')
    f.intents.hideRows = false
    await tick(f)
    expect(f.order(o.order_id).state).toBe('awaiting_payment')
    expect(f.calls['intents:create']).toBe(1)
  })
  it('round 2 P1-2: an upstream 4xx is never a definite refusal; after the recovery window it is manual_review with the slot kept', async () => {
    const f = await fixture()
    f.intents.createStatus = 400
    const { o } = await created(f)
    expect(o.state).toBe('invoice_created')
    await tick(f)
    expect(f.order(o.order_id).state).toBe('invoice_created')
    await tick(f, 15 * 60000)
    expect(f.order(o.order_id)).toMatchObject({ state: 'manual_review', case_reason: 'PAYMENT_OPEN_OUTCOME_UNKNOWN', reconcile_stage: 'payment_open' })
    expect(slots(f)).toContain(o.order_id)
    expect(f.calls['intents:create']).toBe(1)
  })
  it('round 2 P1-2: the direct handler refuses an expiring invoice locally, before any outbound call', async () => {
    const f = await fixture()
    const inv = { invoice_id: crypto.randomUUID(), line_id: 'l1', chain_id: '8453' as const, token_address: PILOT_ASSETS['8453:USDC'].assetId.toLowerCase(), address: SINK, amount: '30.5', expires_at: new Date(Date.now() + 4 * 60000).toISOString(), external: true as const }
    expect(await createPilotSupplier(f.env).openPayment(inv, { chain_id: '8453', token_symbol: 'USDC' })).toEqual({ ok: false, outcome: 'local_refusal' })
    expect(f.calls['intents:create'] ?? 0).toBe(0)
    expect(f.calls['intents:read'] ?? 0).toBe(0)
  })
  it('round 2 P1-2: a local refusal is the only create outcome that cancels; slot released', async () => {
    const f = await fixture()
    const real = createPilotSupplier(f.env)
    ;(f.ledger as any).supplierInstance = { ...real, openPayment: async () => ({ ok: false, outcome: 'local_refusal' }) }
    const { o } = await created(f)
    expect(o).toMatchObject({ state: 'cancelled', case_reason: 'PAYMENT_OPEN_REFUSED' })
    expect(slots(f)).not.toContain(o.order_id)
  })
  it('round 4 a: payment window under 5 minutes before invoice expiry minus the 10 minute payout margin is refused locally', async () => {
    const f = await fixture()
    f.bitrefill.invoiceTtlMs = 12 * 60000 // deadline = invoice - 10 min = 2 min away
    const { o } = await created(f)
    expect(o).toMatchObject({ state: 'cancelled', case_reason: 'PAYMENT_WINDOW_TOO_SHORT' })
    expect(o.payment_url).toBeUndefined()
    expect(slots(f)).not.toContain(o.order_id)
    expect(f.calls['intents:create'] ?? 0).toBe(0)
    const g = await fixture()
    g.bitrefill.invoiceTtlMs = 20 * 60000 // deadline = 10 min away: payable, ends 10 min before invoice expiry
    const x = await created(g)
    expect(x.o.state).toBe('awaiting_payment')
    expect(Date.parse(x.o.expires_at)).toBe(Date.parse([...g.bitrefill.invoices.values()][0].payment.expires_at) - 600000)
  })
  it('round 2 P1-1: response lost, lookup temporarily missing then visible: adopted with exactly one POST', async () => {
    const f = await fixture()
    f.intents.loseCreate = true; f.intents.hideRows = true
    const { o } = await created(f)
    for (let i = 0; i < 3; i++) { await tick(f); at(clock + 11000); await f.request('/orders/' + o.order_id) }
    expect(f.order(o.order_id).state).toBe('invoice_created')
    f.intents.hideRows = false
    await tick(f)
    expect(f.order(o.order_id).state).toBe('awaiting_payment')
    expect(f.calls['intents:create']).toBe(1)
  })
  it('round 2 P1-1: concurrent alarm and owner reads while the first POST is in flight never send a second POST', async () => {
    const f = await fixture()
    let release!: () => void
    f.intents.createGate = new Promise<void>(r => { release = r })
    const s = await setup(f)
    const first = f.request('/orders', s.args)
    for (let i = 0; i < 20 && !f.calls['intents:create']; i++) await new Promise(r => setTimeout(r, 5))
    expect(f.calls['intents:create']).toBe(1)
    const oid = [...f.store.data.keys()].find(k => k.startsWith('o:'))!.slice(2)
    await Promise.all([f.ledger.alarm(), f.request('/orders/' + oid), f.request('/orders', { ...s.args, idem: crypto.randomUUID() }), (f.ledger as any).openPilotPayment(f.order(oid))])
    release()
    await first
    await tick(f)
    expect(f.order(oid).state).toBe('awaiting_payment')
    expect(f.calls['intents:create']).toBe(1)
  })
  it('manual_review payment_open still adopts a later-visible order (read-only)', async () => {
    const f = await fixture()
    f.intents.loseCreate = true; f.intents.hideRows = true
    const { o } = await created(f)
    await tick(f, 16 * 60000)
    expect(f.order(o.order_id)).toMatchObject({ state: 'manual_review', reconcile_stage: 'payment_open' })
    f.intents.hideRows = false
    await tick(f)
    // Still inside the invoice-based payment window: adopted and payable.
    expect(f.order(o.order_id).state).toBe('awaiting_payment')
    expect(f.order(o.order_id).payment.payment_id).toBe(f.row().id)
    // Past the payment deadline the same recovery adopts without a payment entry.
    const g = await fixture()
    g.intents.loseCreate = true; g.intents.hideRows = true
    const x = await created(g)
    at(Date.parse([...g.bitrefill.invoices.values()][0].payment.expires_at) - 9 * 60000)
    await g.ledger.alarm()
    expect(g.order(x.o.order_id)).toMatchObject({ state: 'manual_review', reconcile_stage: 'payment_open' })
    g.intents.hideRows = false
    await tick(g)
    expect(g.order(x.o.order_id).state).toBe('expired')
    expect(f.calls['intents:create']).toBe(1)
  })
  it('intents reads unavailable: never treated as definite; no cancellation, slot kept', async () => {
    const f = await fixture()
    f.intents.createStatus = 400; f.intents.readError = true
    const { o } = await created(f)
    expect(f.order(o.order_id).state).toBe('invoice_created')
    await tick(f)
    expect(['invoice_created', 'manual_review']).toContain(f.order(o.order_id).state)
    expect(slots(f)).toContain(o.order_id)
  })
})

describe('review P1-B: caps at every payment-opening step', () => {
  it('current face cap is re-checked inside the final create transaction', async () => {
    const f = await fixture()
    const s = await setup(f)
    f.env.GIFT_PILOT_MAX_FACE_USD = '20'
    expect((await f.request('/orders', s.args)).status).toBe(409)
    expect(f.calls['bitrefill:invoice'] ?? 0).toBe(0)
  })
  it('a stuck invoice_created order cannot open a payment after the cap is lowered', async () => {
    const f = await fixture()
    f.intents.createStatus = 503 // unknown outcome, order stays invoice_created
    const { o } = await created(f)
    expect(o.state).toBe('invoice_created')
    f.intents.createStatus = 0
    f.env.GIFT_PILOT_MAX_FACE_USD = '20'
    await tick(f)
    const v = await J(f.request('/orders/' + o.order_id))
    expect(v).toMatchObject({ state: 'manual_review', case_reason: 'PILOT_LIMIT_EXCEEDED' })
    expect(v.payment_url).toBeUndefined()
    expect(f.intents.rows.size).toBe(0)
  })
  it('non-USD: invoice USDC above the cap is cancelled in the same transaction that stores the invoice; no intents order', async () => {
    const f = await fixture({ GIFT_PILOT_MAX_FACE_USD: '40' })
    await bind(f)
    const q = await J(f.request('/quotes', { post: { brand: 'NETFLIX', billing_country: 'GB', face_currency: 'GBP', face_amount: '50' }, idem: crypto.randomUUID() }))
    expect(q.quote_id).toBeTruthy()
    const c = await confirm(f, q)
    const o = await J(f.request('/orders', c.args))
    expect(o).toMatchObject({ state: 'cancelled', case_reason: 'PILOT_LIMIT_EXCEEDED' })
    expect(f.order(o.order_id).invoice).toBeTruthy()
    expect(f.calls['intents:create'] ?? 0).toBe(0)
    expect(slots(f)).not.toContain(o.order_id)
  })
})

describe('review P1-C: canonical asset evidence', () => {
  it('missing source asset identifier: no payment entry is published; manual_review after the deadline, slot kept', async () => {
    const f = await fixture()
    f.intents.omitSourceAsset = true
    const { o } = await created(f)
    expect(o.state).toBe('invoice_created')
    expect(o.payment_url).toBeUndefined()
    await tick(f)
    expect(f.order(o.order_id).state).toBe('invoice_created')
    at(Date.parse(f.order(o.order_id).q.expires_at) + 1000)
    await f.ledger.alarm()
    expect(f.order(o.order_id)).toMatchObject({ state: 'manual_review', case_reason: 'PAYMENT_EVIDENCE_INCOMPLETE', reconcile_stage: 'payment_open' })
    expect(f.order(o.order_id).payment).toBeUndefined()
    expect(slots(f)).toContain(o.order_id)
  })
  it('wrong destination contract on the created order: PAYMENT_OPEN_EVIDENCE_MISMATCH', async () => {
    const f = await fixture()
    f.intents.loseCreate = true
    const { o } = await created(f)
    f.row().destination.tokenAddress = '0x' + '99'.repeat(20)
    await tick(f)
    expect(f.order(o.order_id)).toMatchObject({ state: 'manual_review', case_reason: 'PAYMENT_OPEN_EVIDENCE_MISMATCH' })
  })
  it('payin observation: wrong destination symbol or source asset is a mismatch; missing amountReceived waits then surfaces', async () => {
    for (const [mutate, reason] of [
      [(r: any) => { r.destination.tokenSymbol = 'USDT' }, 'PAYIN_EVIDENCE_MISMATCH'],
      [(r: any) => { r.source.tokenAddress = '0x' + '77'.repeat(20) }, 'PAYIN_EVIDENCE_MISMATCH'],
    ] as const) {
      const f = await fixture()
      const { o } = await created(f)
      payin(f); mutate(f.row())
      await tick(f)
      expect(f.order(o.order_id)).toMatchObject({ state: 'manual_review', case_reason: reason })
      expect(f.order(o.order_id).funding_verified).toBeUndefined()
    }
    const f = await fixture()
    const { o } = await created(f)
    payin(f); delete f.row().source.amountReceived
    await tick(f)
    expect(f.order(o.order_id).state).toBe('awaiting_payment')
    await tick(f, 16 * 60000)
    expect(f.order(o.order_id)).toMatchObject({ state: 'manual_review', case_reason: 'PAYIN_EVIDENCE_INCOMPLETE' })
    expect(f.order(o.order_id).funding_verified).toBeUndefined()
  })
  it('round 3: expired first, on-time payment observed later resumes the normal path and keeps the slot', async () => {
    const f = await fixture()
    const { s, o } = await created(f)
    at(clock + 60000)
    const paidAt = new Date().toISOString()
    f.row().source.amountReceived = f.row().source.amount; f.row().source.confirmedAt = paidAt // Intents status still lags
    at(Date.parse(o.expires_at) + 1000)
    await f.ledger.alarm()
    expect(f.order(o.order_id).state).toBe('expired')
    expect(slots(f)).toContain(o.order_id)
    f.row().status = 'payment_payin_completed'
    await tick(f)
    expect(f.order(o.order_id)).toMatchObject({ state: 'payment_received', funding_verified: true })
    payout(f); await tick(f)
    f.bitrefill.delivered = { code: 'ON-TIME' }
    await tick(f)
    expect(f.order(o.order_id).state).toBe('ready')
    expect(await J(reveal(f, o.order_id, s))).toEqual({ code: 'ON-TIME' })
    expect(slots(f)).toContain(o.order_id)
  })
  it('round 2 P1-3: missing payin time is incomplete evidence; an on-time payin first seen after the deadline is never labeled late', async () => {
    for (const bad of [undefined, 'not-a-date']) {
      const f = await fixture()
      const { o } = await created(f)
      at(clock + 60000)
      payin(f)
      if (bad === undefined) delete f.row().source.confirmedAt; else f.row().source.confirmedAt = bad
      at(Date.parse(o.expires_at) + 1000)
      await f.ledger.alarm()
      expect(f.order(o.order_id).state).toBe('awaiting_payment')
      expect(f.order(o.order_id).funding_verified).toBeUndefined()
      await tick(f, 16 * 60000)
      expect(f.order(o.order_id)).toMatchObject({ state: 'manual_review', case_reason: 'PAYIN_EVIDENCE_INCOMPLETE' })
      expect(f.order(o.order_id).paidReceipt).toBeUndefined()
    }
  })
  it('payout without tx hash is pending verification, then surfaces and recovers when the hash appears', async () => {
    const f = await fixture()
    const { o } = await created(f)
    payin(f); await tick(f)
    f.row().status = 'payment_payout_completed'
    await tick(f)
    expect(f.order(o.order_id).state).toBe('payment_received')
    await tick(f, 16 * 60000)
    expect(f.order(o.order_id)).toMatchObject({ state: 'manual_review', case_reason: 'PAYOUT_EVIDENCE_INCOMPLETE', reconcile_stage: 'payout' })
    payout(f)
    await tick(f)
    expect(f.order(o.order_id).state).toBe('supplier_paid')
  })
})

describe('round 3: eligibility is a purchase check, not an auth check', () => {
  it('after revocation, reads work with and without the wallet claim; purchase steps fail with zero invoice calls; a foreign wallet claim is refused', async () => {
    const f = await fixture()
    const { s, o } = await created(f)
    const invoices = f.calls['bitrefill:invoice']
    f.env.GIFT_PILOT_WALLETS = 'e'.repeat(64)
    for (const wallet of [WALLET, undefined]) {
      expect((await f.request('/orders/' + o.order_id, { wallet })).status).toBe(200)
      expect((await J(f.request('/orders', { wallet }))).orders[0].order_id).toBe(o.order_id)
      expect((await J(f.request('/wallet/status', { wallet }))).order_id).toBe(o.order_id)
      expect((await f.request('/quotes', { wallet, post: { brand: 'NETFLIX', billing_country: 'US', face_currency: 'USD', face_amount: '30' }, idem: crypto.randomUUID() })).status).toBe(404)
    }
    expect((await J(f.request('/orders/recover', s.claim))).order_id).toBe(o.order_id)
    expect((await f.request('/wallet/bind-verified', { post: { authority_ref: ref() }, wallet: WALLET })).status).toBe(404)
    // Replaying the old confirmation can only return the existing order, never a new one.
    await f.request('/orders', { ...s.args, idem: crypto.randomUUID() })
    expect([...f.store.data.keys()].filter(k => k.startsWith('o:'))).toHaveLength(1)
    expect((await f.request('/orders/' + o.order_id, { wallet: 'e'.repeat(64) })).status).toBe(404)
    expect((await f.request('/orders/' + o.order_id, { wallet: 'verified-sim:' + WALLET })).status).toBe(404)
    expect(f.calls['bitrefill:invoice']).toBe(invoices)
  })
})

describe('round 4', () => {
  it('P1-1: pair/start writes nothing for an unknown quote or a revoked buyer', async () => {
    const f = await fixture()
    await bind(f)
    const q = await J(quote(f))
    const claim = { claim: true, sub: 'claim-browser-pilot-0101' }
    const hashes = { claim_hash: 'a'.repeat(64), csrf_hash: 'b'.repeat(64), challenge_hash: 'c'.repeat(64) }
    const pairs = () => [...f.store.data.keys()].filter(k => k.startsWith('pair:')).length
    expect((await f.request('/quotes/' + crypto.randomUUID() + '/pair/start', { ...claim, post: hashes })).status).toBe(404)
    f.env.GIFT_PILOT_WALLETS = 'e'.repeat(64)
    expect((await f.request('/quotes/' + q.quote_id + '/pair/start', { ...claim, post: hashes })).status).toBe(404)
    f.env.GIFT_PILOT_WALLETS = WALLET
    f.authority.current = null // source session ended
    expect((await f.request('/quotes/' + q.quote_id + '/pair/start', { ...claim, post: hashes })).status).toBe(404)
    expect(pairs()).toBe(0)
    f.authority.current = ref()
    expect((await f.request('/quotes/' + q.quote_id + '/pair/start', { ...claim, post: hashes })).status).toBe(200)
    expect(pairs()).toBe(1)
  })
  it('P1-2: allowlist revoked before the first Intents create: cancelled, slot released, no create; already-attempted orders keep reconciling', async () => {
    const f = await fixture()
    f.bitrefill.onInvoice = () => { f.env.GIFT_PILOT_WALLETS = 'e'.repeat(64) }
    const { o } = await created(f)
    expect(o).toMatchObject({ state: 'cancelled', case_reason: 'PRE_PAYMENT_ELIGIBILITY_REVOKED' })
    expect(o.payment_url).toBeUndefined()
    expect(slots(f)).not.toContain(o.order_id)
    expect(f.calls['intents:create'] ?? 0).toBe(0)
    const g = await fixture()
    g.intents.loseCreate = true
    const x = await created(g)
    g.env.GIFT_PILOT_WALLETS = 'e'.repeat(64)
    await tick(g)
    expect(g.order(x.o.order_id).state).toBe('awaiting_payment')
    expect(g.calls['intents:create']).toBe(1)
  })
  it('b: payout confirmed after invoice expiry: supplier_paid flagged SUPPLIER_WINDOW_UNCERTAIN, ready only on real delivery, else DELIVERY_TIMEOUT with context', async () => {
    const f = await fixture()
    const { s, o } = await created(f)
    payin(f); await tick(f)
    const invExp = Date.parse([...f.bitrefill.invoices.values()][0].payment.expires_at)
    payout(f); f.row().destination.confirmedAt = new Date(invExp + 60000).toISOString()
    await tick(f)
    expect(f.order(o.order_id)).toMatchObject({ state: 'supplier_paid', case_reason: 'SUPPLIER_WINDOW_UNCERTAIN', supplier_window_uncertain: true, payout_time: { upper_bound: false } })
    const view = await J(f.request('/orders/' + o.order_id))
    expect(view).toMatchObject({ state: 'supplier_paid', paid_to_supplier: true, supplier_delivered: false, case_reason: 'SUPPLIER_WINDOW_UNCERTAIN' })
    await tick(f, 16 * 60000)
    expect(f.order(o.order_id)).toMatchObject({ state: 'manual_review', case_reason: 'DELIVERY_TIMEOUT', supplier_window_uncertain: true, reconcile_stage: 'delivery' })
    f.bitrefill.delivered = { code: 'LATE-BUT-DELIVERED' }
    await tick(f)
    expect(f.order(o.order_id).state).toBe('ready')
    expect(await J(reveal(f, o.order_id, s))).toEqual({ code: 'LATE-BUT-DELIVERED' })
  })
  it('b: without destination.confirmedAt the first-observed time is an upper bound', async () => {
    const f = await fixture()
    const { o } = await created(f)
    payin(f); await tick(f)
    payout(f)
    await tick(f)
    expect(f.order(o.order_id)).toMatchObject({ state: 'supplier_paid', payout_time: { upper_bound: true } })
    expect(f.order(o.order_id).case_reason).toBeUndefined()
    const g = await fixture()
    const x = await created(g)
    payin(g); await tick(g)
    payout(g)
    at(Date.parse([...g.bitrefill.invoices.values()][0].payment.expires_at) + 1000)
    await g.ledger.alarm()
    expect(g.order(x.o.order_id)).toMatchObject({ state: 'supplier_paid', case_reason: 'SUPPLIER_WINDOW_UNCERTAIN', payout_time: { upper_bound: true } })
  })
})

describe('round 5: empty allowlist stops new purchases only', () => {
  it('GIFT_PILOT_WALLETS set to empty: paid order still reaches ready and is revealable; new purchase steps refused with zero invoice calls; undefined disables everything', async () => {
    for (const empty of ['', ' , ,']) {
      const f = await fixture()
      const { s, o } = await created(f)
      const invoices = f.calls['bitrefill:invoice']
      // A quote prepared before the list is emptied cannot be confirmed afterwards.
      const q2 = await J(quote(f))
      f.env.GIFT_PILOT_WALLETS = empty
      expect(pilotConfig(f.env)).not.toBeNull()
      payin(f); await tick(f)
      payout(f); await tick(f)
      f.bitrefill.delivered = { code: 'EMPTY-LIST-OK' }
      await tick(f)
      expect(f.order(o.order_id).state).toBe('ready')
      expect((await J(f.request('/orders/' + o.order_id))).state).toBe('ready')
      expect((await J(f.request('/orders'))).orders[0].order_id).toBe(o.order_id)
      expect(await J(reveal(f, o.order_id, s))).toEqual({ code: 'EMPTY-LIST-OK' })
      expect((await quote(f)).status).toBe(404)
      const claim = { claim: true, sub: 'claim-browser-pilot-0201' }
      expect((await f.request('/quotes/' + q2.quote_id + '/pair/start', { ...claim, post: { claim_hash: 'a'.repeat(64), csrf_hash: 'b'.repeat(64), challenge_hash: 'c'.repeat(64) } })).status).toBe(404)
      expect((await f.request('/wallet/bind-verified', { post: { authority_ref: ref() }, wallet: WALLET })).status).toBe(404)
      expect(f.calls['bitrefill:invoice']).toBe(invoices)
    }
    const g = await fixture()
    const { s, o } = await created(g)
    delete g.env.GIFT_PILOT_WALLETS
    expect(pilotConfig(g.env)).toBeNull()
    expect((await g.request('/orders/' + o.order_id)).status).toBe(404)
    expect((await g.request('/orders')).status).toBe(404)
    expect((await reveal(g, o.order_id, s)).status).toBe(404)
  })
})

const decodeHtml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
const codes = (html: string) => [...html.matchAll(/<(code|pre)>([^<]*)<\/\1>/g)].map(m => decodeHtml(m[2]))

describe('integration round: production-shaped Intents rows and buyer UX', () => {
  it('Stellar source: 7-decimal amounts, memo from source.receiverMemo, payin verified exactly', async () => {
    const f = await fixture()
    const { o } = await created(f, 'stellar')
    expect(f.row().source.amount).toBe('30.5500000')
    const v = await J(f.request('/orders/' + o.order_id))
    expect(v).toMatchObject({ state: 'awaiting_payment', total: '30.55', fee: '0.05', deposit: { chain_id: 'stellar', memo: 'memo123', amount: '30.55' } })
    expect(f.order(o.order_id).payment.wallet_instructions.amount_atoms).toBe('305500000')
    payin(f)
    at(clock + 11000)
    expect(await J(f.request('/orders/' + o.order_id))).toMatchObject({ state: 'payment_received', paid_amount: '30.55' })
  })
  it('pay page escapes without losing characters; HTML-decoded memo and address equal the JSON values', async () => {
    for (const memo of ['gift/123 +=-_.:', '1234567890', 'a&b<c>"d\'']) {
      const f = await fixture()
      f.intents.memo = memo
      const { o } = await created(f, 'stellar')
      const url = f.order(o.order_id).payment.payment_url
      const page = await J(giftRoute(new Request(url, { headers: { accept: 'application/json' } }), f.env))
      const html = await (await giftRoute(new Request(url), f.env)).text()
      expect(page.memo).toBe(memo)
      const c = codes(html)
      expect(c).toContain(page.deposit_address)
      expect(c).toContain(memo)
      expect(html).not.toMatch(/<(?!\/?(?:p|code|pre|style|h1|meta|title)\b|!doctype)/i)
      expect(html).toContain('UTC')
      expect(html).toMatch(/请在/)
    }
  })
  it('memo over 28 bytes is a mismatch and never published', async () => {
    const f = await fixture()
    f.intents.memo = 'x'.repeat(29)
    const { o } = await created(f, 'stellar')
    expect(f.order(o.order_id)).toMatchObject({ state: 'manual_review', case_reason: 'PAYMENT_OPEN_EVIDENCE_MISMATCH' })
    expect(f.order(o.order_id).payment).toBeUndefined()
  })
  it('round 7: memo a human cannot retype (double, leading, trailing space, tab, control, non-ASCII) is never published; manual review after the window', async () => {
    for (const memo of ['gift  123', ' gift123', 'gift123 ', 'gift\t123', 'bad\u0007memo', 'café']) {
      const f = await fixture()
      f.intents.memo = memo
      const { o } = await created(f, 'stellar')
      expect(o.state).toBe('invoice_created')
      expect(o.payment_url).toBeUndefined()
      await tick(f, 16 * 60000)
      expect(f.order(o.order_id)).toMatchObject({ state: 'manual_review', case_reason: 'PAYMENT_EVIDENCE_INCOMPLETE', reconcile_stage: 'payment_open' })
      expect(f.order(o.order_id).payment).toBeUndefined()
    }
  })
  it('round 7: pay page preserves whitespace with <pre>, and its only style is allowed by the CSP hash', async () => {
    const { createHash } = await import('node:crypto')
    expect('sha256-' + createHash('sha256').update(PAY_PAGE_STYLE).digest('base64')).toBe(PAY_PAGE_STYLE_HASH)
    const f = await fixture()
    f.intents.memo = 'gift 123'
    const { o } = await created(f, 'stellar')
    const res = await giftRoute(new Request(f.order(o.order_id).payment.payment_url), f.env)
    expect(res.headers.get('content-security-policy')).toContain("style-src '" + PAY_PAGE_STYLE_HASH + "'")
    const html = await res.text()
    expect(html).toContain('<pre>gift 123</pre>')
    expect(html).toContain('<style>' + PAY_PAGE_STYLE + '</style>')
  })
  it('row without expiresAt: adopted with the invoice-based deadline', async () => {
    const f = await fixture()
    f.intents.omitExpires = true
    const { o } = await created(f)
    expect(o.state).toBe('awaiting_payment')
    expect(Date.parse(o.expires_at)).toBe(Date.parse([...f.bitrefill.invoices.values()][0].payment.expires_at) - 600000)
  })
  it('bounced row (txHash and amountReceived set, confirmedAt null) never becomes payment_received', async () => {
    const f = await fixture()
    const { o } = await created(f)
    const r = f.row()
    Object.assign(r, { status: 'payment_bounced', bounceCode: 'AMOUNT_MISMATCH', refundStatus: 'pending' })
    Object.assign(r.source, { txHash: '0x' + '4'.repeat(64), senderAddress: '0x' + '5'.repeat(40), amountReceived: '29', confirmedAt: null })
    await tick(f)
    expect(f.order(o.order_id)).toMatchObject({ state: 'manual_review', case_reason: 'PAYIN_RETURNED_UPSTREAM' })
    expect(f.order(o.order_id).funding_verified).toBeUndefined()
  })
  it('payout_review hold stays payment_received, then surfaces PAYOUT_HELD_IN_INTENTS_REVIEW', async () => {
    const f = await fixture()
    const { o } = await created(f)
    payin(f); await tick(f)
    f.row().status = 'payment_payout_review'
    await tick(f)
    expect(f.order(o.order_id).state).toBe('payment_received')
    await tick(f, 16 * 60000)
    expect(f.order(o.order_id)).toMatchObject({ state: 'manual_review', case_reason: 'PAYOUT_HELD_IN_INTENTS_REVIEW', reconcile_stage: 'payout' })
    payout(f); await tick(f)
    expect(f.order(o.order_id).state).toBe('supplier_paid')
  })
  it('R1: catalog lists only USD values within the current cap; nothing left is sold_out', async () => {
    const f = await fixture({ GIFT_PILOT_MAX_FACE_USD: '30' })
    await bind(f)
    const us = (await J(f.request('/catalog/NETFLIX?billing_country=US'))).regions[0]
    expect(us).toMatchObject({ face_amounts: ['30'], status: 'available', pilot_cap_limited: true })
    f.env.GIFT_PILOT_MAX_FACE_USD = '20'
    const none = (await J(f.request('/catalog/NETFLIX?billing_country=US'))).regions[0]
    expect(none).toMatchObject({ face_amounts: [], status: 'sold_out', pilot_cap_limited: true })
  })
  it('R2/R3: status explains purchase availability; a finished order is not active', async () => {
    const f = await fixture()
    const st0 = await J(bind(f))
    expect(st0).toMatchObject({ can_start_purchase: true })
    expect(st0.active_order_id).toBeUndefined()
    const { s, o } = await created(f)
    expect(await J(f.request('/wallet/status'))).toMatchObject({ order_id: o.order_id, active_order_id: o.order_id, can_start_purchase: true })
    payin(f); payout(f); await tick(f)
    f.bitrefill.delivered = { code: 'DONE' }
    await tick(f)
    const receipt = crypto.randomUUID()
    await reveal(f, o.order_id, s, receipt)
    const st = await J(f.request('/wallet/status'))
    expect(st.order_id).toBe(o.order_id)
    expect(st.active_order_id).toBeUndefined()
    f.env.GIFT_NEW_ORDERS_PAUSED = 'true'
    expect(await J(f.request('/wallet/status'))).toMatchObject({ can_start_purchase: false, purchase_block_reason: 'paused' })
    f.env.GIFT_NEW_ORDERS_PAUSED = 'false'; f.env.GIFT_PILOT_WALLETS = ''
    expect(await J(f.request('/wallet/status'))).toMatchObject({ can_start_purchase: false, purchase_block_reason: 'not_eligible' })
  })
  it('R6: order list rows carry expires_at only while payable', async () => {
    const f = await fixture()
    const { o } = await created(f)
    expect((await J(f.request('/orders'))).orders[0]).toMatchObject({ order_id: o.order_id, brand: 'NETFLIX', expires_at: o.expires_at })
    at(Date.parse(o.expires_at) + 1000)
    expect((await J(f.request('/orders'))).orders[0].expires_at).toBeUndefined()
  })
})

describe('review P1-D: bounded fair polling', () => {
  it('GIFT_PILOT_MAX_ORDERS has a hard ceiling of 20', async () => {
    expect(pilotConfig((await fixture({ GIFT_PILOT_MAX_ORDERS: '20' })).env)).not.toBeNull()
    for (const v of ['21', '0', '1.5', '100']) expect(pilotConfig((await fixture({ GIFT_PILOT_MAX_ORDERS: v })).env)).toBeNull()
  })
  it('round-robin cursor reaches every order with pending work; ready orders are not polled', async () => {
    const f = await fixture()
    const t = Date.now(), ids: string[] = []
    for (let i = 0; i < 30; i++) {
      const id = crypto.randomUUID(); ids.push(id)
      const ready = i >= 25
      f.store.data.set('o:' + id, { pilot: true, order_id: id, owner: 'x', state: ready ? 'ready' : 'awaiting_payment', changed: t, q: {}, method: {}, pair: {}, ...ready ? { delivery: { iv: [], cipher: [] }, claim_until: t + 86400000 } : { payment: { expires_at: new Date(t + 600000).toISOString() } } })
    }
    f.store.data.set('pilot-orders', ids)
    f.store.data.set('ledger-mode', 'pilot')
    const seen = new Map<string, number>()
    const spy = vi.spyOn(f.ledger as any, 'advancePilot').mockImplementation(async (o: any) => { seen.set(o.order_id, (seen.get(o.order_id) ?? 0) + 1) })
    await f.ledger.alarm(); await f.ledger.alarm()
    for (const id of ids.slice(0, 25)) expect(seen.get(id)).toBeGreaterThanOrEqual(1)
    for (const id of ids.slice(25)) expect(seen.has(id)).toBe(false)
    expect(spy.mock.calls.length).toBe(40)
  })
})

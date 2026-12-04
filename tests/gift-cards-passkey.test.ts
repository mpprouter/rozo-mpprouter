/* Passkey claim mode for the founder-only pilot: hermetic tests with fake
 * Bitrefill, fake Rozo Intents, fake Landing authority and a fake Landing
 * claim-verify endpoint. Real P-256 passkey keys are generated per test; no
 * network, no funds. Test gift codes are synthetic placeholders. */
import { createHash, createHmac } from 'node:crypto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('../src/routes/relink-solana', () => ({ checkSolanaDepositUnfunded: async () => false, isSolanaLegRow: () => false, solanaDepositAddressOf: () => null, SOLANA_CHAIN_ID: '900' }))

import { GiftCardLedger, giftRoute } from '../src/gift-cards/ledger'
import { SimulationStorage } from '../src/gift-cards/simulation-harness'
import { hash } from '../src/gift-cards/auth'
import { BITREFILL_APP_ID } from '../src/routes/bitrefill-invoice'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'
import { claimKeyId, derToP1363, openClaimChallenge, passkeyClaimConfig, passkeyNewOrdersEnabled, CLAIM_CHALLENGE_TTL_MS } from '../src/gift-cards/passkey-claim'

const WALLET = 'b'.repeat(64)
const CLAIM = 'https://claim.pilot.invalid'
const PAY_ORIGIN = 'https://apiserver.pilot.invalid'
const AUTH_ORIGIN = 'https://landing.pilot.invalid'
const AUTH_KEY = 'synthetic-pilot-authority-key-'.repeat(2)
const VERIFY_KEY = 'synthetic-claim-verify-key-'.repeat(2)
const CHALLENGE_KEY = 'synthetic-claim-challenge-key-'.repeat(2)
const PRODUCT = 'netflix-usa-test'
const SINK = '0x' + 'ab'.repeat(20)
const FAKE_CODE = 'TEST-PLACEHOLDER-CODE'
const b64 = (x: Uint8Array) => Buffer.from(x).toString('base64url')
let clock = 0
const at = (ms: number) => { clock = ms; vi.setSystemTime(ms) }

type Passkey = { id: Uint8Array, keys: CryptoKeyPair, publicHex: string, keyId: string }
async function newPasskey(): Promise<Passkey> {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair
  const id = crypto.getRandomValues(new Uint8Array(16))
  const publicHex = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('hex')
  return { id, keys, publicHex, keyId: await claimKeyId(id) }
}
function toDer(sig: Uint8Array) {
  const int = (b: Uint8Array) => { let i = 0; while (i < b.length - 1 && b[i] === 0) i++; let v = b.subarray(i); if (v[0] & 0x80) v = Uint8Array.from([0, ...v]); return Uint8Array.from([0x02, v.length, ...v]) }
  const r = int(sig.subarray(0, 32)), s = int(sig.subarray(32))
  return Uint8Array.from([0x30, r.length + s.length, ...r, ...s])
}
async function assertion(pk: Passkey, challenge: string, { origin = CLAIM, flags = 0x05, rp = 'rozo.ai' } = {}) {
  const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false }))
  const authData = Buffer.concat([createHash('sha256').update(rp).digest(), Buffer.from([flags, 0, 0, 0, 1])])
  const signed = Buffer.concat([authData, createHash('sha256').update(clientData).digest()])
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pk.keys.privateKey, signed))
  return { credential_id: b64(pk.id), client_data: b64(clientData), auth_data: b64(authData), signature: b64(toDer(sig)) }
}

async function fixture(over: Record<string, unknown> = {}) {
  const calls: Record<string, number> = {}
  const count = (k: string) => { calls[k] = (calls[k] ?? 0) + 1 }
  const bitrefill = { invoices: new Map<string, any>(), delivered: null as any }
  const intents = { rows: new Map<string, any>() }
  const authority = { current: null as null | { sid: string, wallet_hash: string, generation: string }, grants: new Map<string, string>(), claimDigest: '' as string }
  // Landing claim-verify fake: signers by base64url credential id.
  const landing = { probe: true as boolean, status: 200, signers: new Map<string, { key: CryptoKey, wallet: string }>(), verifyCalls: 0, probeCalls: 0, hang: false }
  let n = 0
  const net = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
    const url = new URL(typeof input === 'string' ? input : input.url ?? String(input))
    const method = init?.method ?? 'GET', body = init?.body ? JSON.parse(String(init.body)) : undefined
    if (url.origin === 'https://api.bitrefill.com') {
      if (url.pathname === '/v2/products/' + PRODUCT) { count('bitrefill:product'); return Response.json({ data: { id: PRODUCT, name: 'Netflix USA', country_code: 'US', currency: 'USD', in_stock: true, recipient_type: 'none', packages: [{ id: 'p30', value: 30 }] } }) }
      if (url.pathname === '/v2/invoices' && method === 'POST') {
        count('bitrefill:invoice')
        const id = crypto.randomUUID(), line = 'line' + (++n)
        const inv = { id, orders: [{ id: line, product: { id: PRODUCT, currency: 'USD', value: '30' } }], payment: { method: 'usdc_base', currency: 'USDC', amount: '30.5', amount_base: 30500000, decimals: 6, expires_at: new Date(Date.now() + 3600000).toISOString(), status: 'unpaid', address: SINK } }
        bitrefill.invoices.set(id, inv)
        return Response.json({ data: inv })
      }
      const inv = url.pathname.match(/^\/v2\/invoices\/(.+)$/), ord = url.pathname.match(/^\/v2\/orders\/(.+)$/)
      if (inv) { const x = bitrefill.invoices.get(inv[1]); return Response.json({ data: { ...x, status: bitrefill.delivered ? 'all_delivered' : 'pending', payment: { ...x.payment, status: bitrefill.delivered ? 'complete' : 'unpaid' } } }) }
      if (ord) { const x = [...bitrefill.invoices.values()].find(i => i.orders[0].id === ord[1]); return Response.json({ data: { id: ord[1], invoice: { id: x.id }, product: x.orders[0].product, status: 'delivered', redemption_info: { code: bitrefill.delivered.code } } }) }
      return new Response(null, { status: 404 })
    }
    if (url.origin === 'https://intentapiv4.rozo.ai') {
      const read = url.pathname.match(/\/payments\/order\/([^/]+)\/([^/]+)$/)
      if (read) { const row = read[1] === BITREFILL_APP_ID ? intents.rows.get(decodeURIComponent(read[2])) : undefined; return row ? Response.json(structuredClone(row)) : Response.json({ error: { code: 'paymentNotFound' } }, { status: 404 }) }
      if (method === 'POST' && url.pathname.endsWith('/payment-api/')) {
        count('intents:create')
        const total = (Number(body.destination.amount) + 0.05).toFixed(2)
        const row: any = { id: 'pay-' + (++n), appId: body.appId, orderId: body.orderId, status: 'payment_unpaid', expiresAt: new Date(Date.now() + 3600000).toISOString(),
          source: { chainId: body.source.chainId, tokenSymbol: body.source.tokenSymbol, tokenAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', receiverAddress: '0x' + 'cd'.repeat(20), receiverMemo: null, amount: total, senderAddress: null, txHash: null, amountReceived: null, confirmedAt: null },
          destination: { chainId: body.destination.chainId, tokenSymbol: body.destination.tokenSymbol, tokenAddress: body.destination.tokenAddress ?? '', receiverAddress: body.destination.receiverAddress, receiverMemo: null, amount: body.destination.amount, txHash: null, confirmedAt: null } }
        intents.rows.set(body.orderId, row)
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
        count(x.claim_key_digest ? 'authority:commit-claim' : 'authority:commit')
        const { consent, fingerprint, claim_key_digest, ...ref } = x
        if (authority.grants.has(consent)) return Response.json({ authorized: authority.grants.get(consent) === fingerprint })
        const ok = JSON.stringify(ref) === JSON.stringify(authority.current) && (!claim_key_digest || claim_key_digest === authority.claimDigest)
        if (ok) authority.grants.set(consent, fingerprint)
        return Response.json({ authorized: ok })
      }
      count('authority:check')
      return Response.json({ active: JSON.stringify(x) === JSON.stringify(authority.current) })
    }
    if (url.origin === AUTH_ORIGIN && url.pathname === '/api/chat-gift/claim-verify') {
      const raw = String(init?.body), h = new Headers(init?.headers)
      const [stamp, sig] = (h.get('x-rozo-gift-claim-verify') ?? '').split('.')
      expect(init?.redirect).toBe('error')
      expect(sig).toBe(createHmac('sha256', VERIFY_KEY).update('rozo-gift-claim-verify-v1\n' + stamp + '\n' + raw).digest('hex'))
      const x = JSON.parse(raw)
      if (landing.hang) await new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Error('aborted'))))
      if (landing.status !== 200) return new Response(null, { status: landing.status })
      if (x.probe) { landing.probeCalls++; return Response.json({ claim_verify: landing.probe }) }
      landing.verifyCalls++
      const signer = landing.signers.get(x.credential_id)
      if (!signer) return Response.json({ verified: false })
      const clientData = Buffer.from(x.client_data, 'base64url'), authData = Buffer.from(x.auth_data, 'base64url')
      const raw64 = derToP1363(new Uint8Array(Buffer.from(x.signature, 'base64url')))!
      const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, signer.key, raw64, Buffer.concat([authData, createHash('sha256').update(clientData).digest()]))
      return Response.json(ok ? { verified: true, wallet_hash: signer.wallet, credential_hash: 'f'.repeat(64) } : { verified: false })
    }
    throw Error('unexpected network ' + url.href)
  })
  const key = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
  const ckey = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
  const pkey = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
  const okey = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
  const pub = async (k: CryptoKeyPair) => b64(new Uint8Array(await crypto.subtle.exportKey('raw', k.publicKey)))
  const store = new SimulationStorage()
  const env: any = {
    GIFT_PILOT_LIVE_ENABLED: 'true', GIFT_PILOT_WALLETS: WALLET, GIFT_OWNER_SALT: 'p'.repeat(32), GIFT_CLAIM_ORIGIN: CLAIM,
    GIFT_CONTENT_KEY: Buffer.alloc(32, 3).toString('base64'), GIFT_BUYER_PUBLIC_KEY: await pub(key), GIFT_CLAIM_PUBLIC_KEY: await pub(ckey), GIFT_OPERATOR_PUBLIC_KEY: await pub(okey),
    BITREFILL_API_KEY: 'synthetic-bitrefill-key', GIFT_BITREFILL_PRODUCTS_JSON: JSON.stringify([{ brand: 'NETFLIX', billing_country: 'US', face_currency: 'USD', product_id: PRODUCT }]),
    GIFT_PILOT_FEE_BPS: '0', GIFT_PILOT_MAX_FACE_USD: '100', GIFT_PILOT_MAX_ORDERS: '3', GIFT_PILOT_PAYMENT_ORIGIN: PAY_ORIGIN,
    GIFT_PILOT_AUTHORITY_ORIGIN: AUTH_ORIGIN, GIFT_PILOT_AUTHORITY_KEY: AUTH_KEY,
    BITREFILL_ENABLED: 'true', ROZO_BITREFILL_API_KEY: 'synthetic-bitrefill-intents-key', ROZO_INTENTS_API_KEY: 'synthetic-intents-key', ATOMIC_STORE: makeAtomicStoreMock(),
    GIFT_PILOT_PASSKEY_NEW_ORDERS: 'true', GIFT_PILOT_PASSKEY_CLAIM_ENABLED: 'true', GIFT_PASSKEY_CLAIM_PUBLIC_KEY: await pub(pkey),
    GIFT_PASSKEY_CHALLENGE_KEY: CHALLENGE_KEY, GIFT_PILOT_CLAIM_VERIFY_KEY: VERIFY_KEY,
    ...over,
  }
  const ledger = new GiftCardLedger({ storage: store } as any, env)
  env.GIFT_CARDS = { idFromName: () => ({}), get: () => ({ fetch: (r: Request) => ledger.fetch(r) }) }
  type Opts = { sub?: string, post?: any, idem?: string, wallet?: string, iss?: string, capability?: boolean, signer?: CryptoKeyPair, origin?: string | null }
  async function request(path: string, { sub = 'owner-from-wallet-hash-0001', post, idem = '', wallet, iss = 'rozo-checkout', capability, signer, origin }: Opts = {}) {
    const method = post === undefined ? 'GET' : 'POST', raw = post === undefined ? '' : JSON.stringify(post)
    const h = new Headers({ 'content-type': 'application/json', 'idempotency-key': idem })
    const claimLike = iss === 'rozo-claim' || iss === 'rozo-claim-passkey'
    if (origin !== null && (origin || claimLike)) h.set('origin', origin ?? CLAIM)
    const t = Math.floor(Date.now() / 1000)
    const payload = { iss, aud: 'gift-cards', env: 'pilot', sub, wallet, iat: t, exp: t + 60, jti: crypto.randomUUID(), method, path: '/v1/gift-cards' + path, body_sha256: await hash(raw), idempotency_key: idem, ...capability && { claim_capability: 'passkey-v1' } }
    const p = b64(Buffer.from(JSON.stringify({ alg: 'EdDSA' }))) + '.' + b64(Buffer.from(JSON.stringify(payload)))
    const k = signer ?? (iss === 'rozo-claim' ? ckey : iss === 'rozo-claim-passkey' ? pkey : key)
    h.set('x-gift-buyer', p + '.' + b64(new Uint8Array(await crypto.subtle.sign('Ed25519', k.privateKey, Buffer.from(p)))))
    return giftRoute(new Request(PAY_ORIGIN + '/v1/gift-cards' + path, { method, headers: h, ...post !== undefined && { body: raw } }), env)
  }
  async function operator(path: string) {
    const raw = '{}', t = Math.floor(Date.now() / 1000)
    const payload = { iss: 'rozo-gift-operator', aud: 'gift-cards', env: 'pilot', sub: 'founder-ops', iat: t, exp: t + 60, jti: crypto.randomUUID(), method: 'POST', path: '/v1/gift-cards' + path, body_sha256: await hash(raw) }
    const p = b64(Buffer.from(JSON.stringify({ alg: 'EdDSA' }))) + '.' + b64(Buffer.from(JSON.stringify(payload)))
    const h = new Headers({ 'content-type': 'application/json', 'x-gift-operator': p + '.' + b64(new Uint8Array(await crypto.subtle.sign('Ed25519', okey.privateKey, Buffer.from(p)))) })
    return giftRoute(new Request(PAY_ORIGIN + '/v1/gift-cards' + path, { method: 'POST', headers: h, body: raw }), env)
  }
  const order = (id: string) => store.data.get('o:' + id) as any
  const row = () => [...intents.rows.values()][0]
  return { request, operator, env, store, ledger, calls, bitrefill, intents, authority, landing, order, row, net, pkey }
}
type F = Awaited<ReturnType<typeof fixture>>
const J = async (r: Promise<Response> | Response) => (await (await r).json()) as any
const ref = (generation = 'c'.repeat(64)) => ({ sid: 'a'.repeat(64), wallet_hash: WALLET, generation })
async function bind(f: F, sub?: string) {
  f.authority.current = ref()
  return f.request('/wallet/bind-verified', { sub, post: { authority_ref: ref() }, wallet: WALLET })
}
const fields = (q: any, chain_id = '8453') => ({ version: q.version, billing_country: q.billing_country, face_currency: q.face_currency, face_amount: q.face_amount, chain_id, token_symbol: 'USDC' })
async function chatSetup(f: F, pk: Passkey) {
  expect((await bind(f)).status).toBe(200)
  f.authority.claimDigest = createHash('sha256').update(pk.keyId + pk.publicHex).digest('hex')
  const q = await J(f.request('/quotes', { post: { brand: 'NETFLIX', billing_country: 'US', face_currency: 'USD', face_amount: '30' }, idem: crypto.randomUUID() }))
  expect(q.quote_id).toBeTruthy()
  return q
}
const confirmChat = (f: F, q: any, chain = '8453') => f.request('/quotes/' + q.quote_id + '/confirm-chat', { post: fields(q, chain) })
const createChat = (f: F, q: any, confirmation: string, pk: Passkey | null, { idem = crypto.randomUUID(), capability = true, chain = '8453' } = {}) =>
  f.request('/orders', { post: { ...fields(q, chain), quote_id: q.quote_id, confirmation, ...pk && { claim_key: { key_id: pk.keyId, public_key: pk.publicHex } } }, idem, capability })
async function chatOrder(f: F, pk: Passkey) {
  const q = await chatSetup(f, pk)
  const c = await J(confirmChat(f, q))
  expect(c.confirmation).toBeTruthy()
  const o = await J(createChat(f, q, c.confirmation, pk))
  return { q, c, o }
}
const tick = async (f: F, ms = 61000) => { at(clock + ms); await f.ledger.alarm() }
async function deliver(f: F, id: string) {
  const r = f.row(); r.status = 'payment_payin_completed'; r.source.amountReceived = r.source.amount; r.source.confirmedAt = new Date().toISOString(); r.source.txHash = '0x' + '2'.repeat(64); r.source.senderAddress = '0x' + '3'.repeat(40)
  await tick(f)
  r.status = 'payment_payout_completed'; r.destination.txHash = '0x' + '1'.repeat(64)
  await tick(f)
  f.bitrefill.delivered = { code: FAKE_CODE }
  await tick(f)
  expect(f.order(id).state).toBe('ready')
}
const pkPath = (id: string, action: string) => '/claim-passkey/' + id + '/' + action
const challenge = async (f: F, id: string, sub = 'source-pseudonym-0001') => (await J(f.request(pkPath(id, 'challenge'), { iss: 'rozo-claim-passkey', sub, post: {} }))).challenge as string
const reveal = (f: F, id: string, a: any, sub = 'source-pseudonym-0001') => f.request(pkPath(id, 'reveal'), { iss: 'rozo-claim-passkey', sub, post: a })
const ack = (f: F, id: string, token: string) => f.request(pkPath(id, 'ack'), { iss: 'rozo-claim-passkey', sub: 'source-pseudonym-0001', post: { ack_token: token } })
// The Passkey each fixture's order was created with.
const passkeys = new WeakMap<object, Passkey>()
async function readyOrder(f: F) {
  const pk = await newPasskey()
  f.landing.signers.set(b64(pk.id), { key: pk.keys.publicKey, wallet: WALLET })
  passkeys.set(f, pk)
  const r = await chatOrder(f, pk)
  await deliver(f, r.o.order_id)
  return { ...r, pk, id: r.o.order_id as string }
}
async function readyPasskeyOf(f: F, _id: string) { return passkeys.get(f)! }

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); at(Date.UTC(2026, 11, 4, 10, 0, 0)) })
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('switches', () => {
  it('every switch is default off: new routes 404 and the passkey issuer is refused', async () => {
    const f = await fixture({ GIFT_PILOT_PASSKEY_NEW_ORDERS: undefined, GIFT_PILOT_PASSKEY_CLAIM_ENABLED: undefined })
    expect(passkeyNewOrdersEnabled(f.env)).toBe(false)
    expect(passkeyClaimConfig(f.env)).toBeNull()
    const pk = await newPasskey()
    const q = await chatSetup(f, pk)
    expect((await confirmChat(f, q)).status).toBe(404)
    expect((await createChat(f, q, crypto.randomUUID(), pk)).status).toBe(404)
    expect((await f.request(pkPath(crypto.randomUUID(), 'challenge'), { iss: 'rozo-claim-passkey', post: {} })).status).toBe(404)
    expect(f.calls['bitrefill:invoice'] ?? 0).toBe(0)
    expect(f.landing.probeCalls + f.landing.verifyCalls).toBe(0)
    expect([...f.store.data.keys()].some(k => k.startsWith('chat-confirmation:') || k.startsWith('claim-nonce'))).toBe(false)
  })
  it('claim config fails closed on a missing, short or reused key, and needs the live pilot', async () => {
    for (const over of [{ GIFT_PASSKEY_CLAIM_PUBLIC_KEY: undefined }, { GIFT_PASSKEY_CHALLENGE_KEY: 'short' }, { GIFT_PILOT_CLAIM_VERIFY_KEY: AUTH_KEY },
      { GIFT_PASSKEY_CHALLENGE_KEY: VERIFY_KEY }, { GIFT_PILOT_PASSKEY_CLAIM_ENABLED: '1' }, { GIFT_PILOT_LIVE_ENABLED: undefined }]) {
      expect(passkeyClaimConfig((await fixture(over)).env)).toBeNull()
    }
    expect(passkeyNewOrdersEnabled((await fixture({ GIFT_PILOT_PASSKEY_NEW_ORDERS: '1' })).env)).toBe(false)
  })
  it('the passkey issuer never reaches a legacy, buyer or order path', async () => {
    const f = await fixture()
    const { id } = await readyOrder(f)
    for (const path of ['/orders/' + id, '/orders/' + id + '/reveal', '/orders', '/wallet/status', '/quotes'])
      expect((await f.request(path, { iss: 'rozo-claim-passkey', post: {} })).status).toBe(404)
    expect((await f.request(pkPath(id, 'challenge'), { iss: 'rozo-claim-passkey', post: {}, origin: 'https://rozo.ai' })).status).toBe(404)
    // A buyer or legacy claim token cannot call the passkey handlers.
    expect((await f.request(pkPath(id, 'challenge'), { post: {} })).status).toBe(404)
    expect((await f.request(pkPath(id, 'challenge'), { iss: 'rozo-claim', post: {} })).status).toBe(404)
  })
})

describe('in-chat order creation', () => {
  it('happy path: Passkey-mode order with immutable claim key, claim_url /claim-pk/, one invoice', async () => {
    const f = await fixture()
    const pk = await newPasskey()
    const { q, c, o } = await chatOrder(f, pk)
    expect(o.state).toBe('awaiting_payment')
    const stored = f.order(o.order_id)
    expect(stored).toMatchObject({ claim_mode: 'passkey', claim_keys: [{ key_id: pk.keyId, public_key: pk.publicHex }] })
    expect(stored.pair.claim_session).toBe('')
    expect(f.store.data.get('quote-order:' + q.quote_id)).toBe(o.order_id)
    expect(f.calls['authority:commit-claim']).toBe(1)
    expect(f.calls['authority:commit'] ?? 0).toBe(0)
    expect(f.landing.probeCalls).toBe(1)
    expect(f.calls['bitrefill:invoice']).toBe(1)
    // No pairing or claim-session keys are touched.
    expect([...f.store.data.keys()].some(k => /^(pair:|claim:|claim-latest-order:|c:)/.test(k))).toBe(false)
    await deliver(f, o.order_id)
    const view = await J(f.request('/orders/' + o.order_id))
    expect(view.claim_url).toBe(CLAIM + '/claim-pk/' + o.order_id)
    expect(JSON.stringify(view)).not.toContain(FAKE_CODE)
    void c
  })
  it('PASSKEY_CLAIM_UNAVAILABLE without the Agent capability, with the Router claim switch off, or when Landing says no / is down; nothing reserved or invoiced', async () => {
    for (const setup of [
      { capability: false }, { over: { GIFT_PILOT_PASSKEY_CLAIM_ENABLED: undefined } }, { probe: false }, { status: 503 }, { hang: true },
    ] as const) {
      const f = await fixture('over' in setup ? setup.over : {})
      if ('probe' in setup) f.landing.probe = setup.probe
      if ('status' in setup) f.landing.status = setup.status
      if ('hang' in setup) f.landing.hang = true
      const pk = await newPasskey()
      const q = await chatSetup(f, pk)
      const c = await J(confirmChat(f, q))
      const r = await createChat(f, q, c.confirmation, pk, { capability: 'capability' in setup ? setup.capability : true })
      expect(r.status).toBe(409)
      expect((await r.json()).error).toBe('PASSKEY_CLAIM_UNAVAILABLE')
      expect(f.store.data.get('pilot-slots') ?? []).toHaveLength(0)
      expect(f.calls['bitrefill:invoice'] ?? 0).toBe(0)
      expect(f.calls['authority:commit-claim'] ?? 0).toBe(0)
    }
  }, 20000)
  it('PASSKEY_RELOGIN_REQUIRED when no trusted claim key travels with the order; a mismatching key is refused by the session commit', async () => {
    const f = await fixture()
    const pk = await newPasskey()
    const q = await chatSetup(f, pk)
    const c = await J(confirmChat(f, q))
    const r = await createChat(f, q, c.confirmation, null)
    expect(r.status).toBe(409)
    expect((await r.json()).error).toBe('PASSKEY_RELOGIN_REQUIRED')
    expect(f.calls['bitrefill:invoice'] ?? 0).toBe(0)
    expect(f.store.data.get('pilot-slots') ?? []).toHaveLength(0)
    // A claim key that is not the session's own: the session refuses consent.
    const other = await newPasskey()
    expect((await createChat(f, q, c.confirmation, other)).status).toBe(404)
    expect(f.calls['bitrefill:invoice'] ?? 0).toBe(0)
    expect(f.store.data.get('pilot-slots') ?? []).toHaveLength(0)
  })
  it('idempotency: same key, new key with the same confirmation, and confirm-chat recovery after the quote expired all return the one order; no second invoice', async () => {
    const f = await fixture()
    const pk = await newPasskey()
    const q = await chatSetup(f, pk)
    const c = await J(confirmChat(f, q))
    expect((await J(confirmChat(f, q))).confirmation).toBe(c.confirmation)
    const idem = crypto.randomUUID()
    const o = await J(createChat(f, q, c.confirmation, pk, { idem }))
    expect((await J(createChat(f, q, c.confirmation, pk, { idem }))).order_id).toBe(o.order_id)
    expect((await J(createChat(f, q, c.confirmation, pk))).order_id).toBe(o.order_id)
    at(clock + 16 * 60000)
    await bind(f) // the BFF re-binds the verified session on every request
    expect(await J(confirmChat(f, q))).toEqual({ confirmation: c.confirmation, order_id: o.order_id })
    // Different payment method: conflict.
    const changed = await confirmChat(f, q, 'stellar')
    expect(changed.status).toBe(409)
    expect((await changed.json()).error).toBe('CONFIRMATION_METHOD_CONFLICT')
    // Same key with another body: conflict, never a second order.
    expect((await createChat(f, q, c.confirmation, pk, { idem, chain: 'stellar' })).status).not.toBe(200)
    expect(f.calls['bitrefill:invoice']).toBe(1)
    // Another buyer cannot see or reuse the quote.
    expect((await f.request('/quotes/' + q.quote_id + '/confirm-chat', { sub: 'another-owner-sub-000002', post: fields(q) })).status).toBe(404)
  })
  it('confirm-chat refuses an expired, stale or paused quote and writes nothing', async () => {
    const f = await fixture()
    const pk = await newPasskey()
    const q = await chatSetup(f, pk)
    f.env.GIFT_NEW_ORDERS_PAUSED = 'true'
    expect((await confirmChat(f, q)).status).toBe(503)
    f.env.GIFT_NEW_ORDERS_PAUSED = undefined
    const bad = await f.request('/quotes/' + q.quote_id + '/confirm-chat', { post: { ...fields(q), chain_id: '1' } })
    expect(bad.status).toBe(403)
    at(clock + 16 * 60000)
    await bind(f)
    const expired = await confirmChat(f, q)
    expect(expired.status).toBe(409)
    expect((await expired.json()).error).toBe('QUOTE_EXPIRED')
    expect([...f.store.data.keys()].some(k => k.startsWith('chat-confirmation:'))).toBe(false)
  })
  it('one quote never yields orders of both modes', async () => {
    const f = await fixture()
    const pk = await newPasskey()
    const { q } = await chatOrder(f, pk)
    // Legacy pairing on the same quote is refused.
    const hashes = { claim_hash: await hash('s'), csrf_hash: await hash('c'), challenge_hash: await hash('h') }
    expect((await f.request('/quotes/' + q.quote_id + '/pair/start', { iss: 'rozo-claim', sub: 'claim-browser-pilot-0001', post: hashes })).status).toBe(404)
    // A quote with a legacy order is refused by confirm-chat.
    const f2 = await fixture()
    const pk2 = await newPasskey()
    const q2 = await chatSetup(f2, pk2)
    f2.store.data.set('quote-order:' + q2.quote_id, 'legacy-order')
    const r = await confirmChat(f2, q2)
    expect(r.status).toBe(409)
    expect((await r.json()).error).toBe('QUOTE_ALREADY_ORDERED')
  })
  it('pilot order limit: PILOT_ORDER_LIMIT_REACHED and no slot taken', async () => {
    const f = await fixture({ GIFT_PILOT_MAX_ORDERS: '1' })
    const pk = await newPasskey()
    await chatOrder(f, pk)
    const q = await J(f.request('/quotes', { post: { brand: 'NETFLIX', billing_country: 'US', face_currency: 'USD', face_amount: '30' }, idem: crypto.randomUUID() }))
    expect(q.error).toBe('PILOT_ORDER_LIMIT_REACHED')
    expect(f.store.data.get('pilot-slots')).toHaveLength(1)
  })
})

describe('passkey reveal and ack', () => {
  it('happy path: reveal returns the code and a confirm token; audit has passkey_reveal; ack removes the code for good', async () => {
    const f = await fixture()
    const { id } = await readyOrder(f)
    const signer = await readyPasskeyOf(f, id)
    const ch = await challenge(f, id)
    const r = await J(reveal(f, id, await assertion(signer, ch)))
    expect(r.code).toBe(FAKE_CODE)
    expect(r.ack_token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(f.order(id).state).toBe('claimed')
    expect(JSON.stringify(f.order(id))).not.toContain(r.ack_token)
    expect(JSON.stringify(f.order(id))).not.toContain(FAKE_CODE)
    expect(f.store.data.get('audit:' + id)).toEqual([expect.objectContaining({ action: 'passkey_reveal', credential: 'ffffffff' })])
    expect(await J(ack(f, id, r.ack_token))).toEqual({ acknowledged: true })
    expect(await J(ack(f, id, r.ack_token))).toEqual({ acknowledged: true })
    expect(f.order(id).delivery).toBeUndefined()
    const again = await reveal(f, id, await assertion(signer, await challenge(f, id)))
    expect(again.status).toBe(404)
  })
  it('each reveal voids the previous confirm token', async () => {
    const f = await fixture()
    const { id } = await readyOrder(f)
    const signer = await readyPasskeyOf(f, id)
    const first = await J(reveal(f, id, await assertion(signer, await challenge(f, id))))
    const second = await J(reveal(f, id, await assertion(signer, await challenge(f, id))))
    expect(second.code).toBe(FAKE_CODE)
    expect(second.ack_token).not.toBe(first.ack_token)
    expect((await ack(f, id, first.ack_token)).status).toBe(404)
    expect(f.order(id).delivery).toBeDefined()
    expect(await J(ack(f, id, second.ack_token))).toEqual({ acknowledged: true })
  })
  it('challenge expiry (120 s), replay, wrong order, tampered MAC, wrong origin and wrong rpId are refused', async () => {
    const f = await fixture()
    const { id } = await readyOrder(f)
    const signer = await readyPasskeyOf(f, id)
    // Expired.
    const old = await challenge(f, id)
    at(clock + CLAIM_CHALLENGE_TTL_MS + 1000)
    expect((await reveal(f, id, await assertion(signer, old))).status).toBe(404)
    // Replay: the same assertion twice.
    const a = await assertion(signer, await challenge(f, id))
    expect((await reveal(f, id, a)).status).toBe(200)
    expect((await reveal(f, id, a)).status).toBe(404)
    // A challenge for another order.
    const other = await challenge(f, crypto.randomUUID())
    expect((await reveal(f, id, await assertion(signer, other))).status).toBe(404)
    expect(await openClaimChallenge(CHALLENGE_KEY, other, id, Date.now())).toBeNull()
    // Tampered MAC.
    const good = await challenge(f, id)
    const bytes = Buffer.from(good, 'base64url'); bytes[bytes.length - 1] ^= 1
    expect((await reveal(f, id, await assertion(signer, b64(bytes)))).status).toBe(404)
    // Login prefix challenge, other origins, other rpId.
    const login = b64(Buffer.concat([Buffer.from('rozo-chat-wallet-login-v1:'), Buffer.alloc(32, 7)]))
    expect((await reveal(f, id, await assertion(signer, login))).status).toBe(404)
    for (const origin of ['https://rozo.ai', 'https://wallet.rozo.ai', CLAIM + '.evil.com'])
      expect((await reveal(f, id, await assertion(signer, await challenge(f, id), { origin }))).status).toBe(404)
    expect((await reveal(f, id, await assertion(signer, await challenge(f, id), { rp: 'evil.example' }))).status).toBe(404)
    // User verification flag missing.
    expect((await reveal(f, id, await assertion(signer, await challenge(f, id), { flags: 0x01 }))).status).toBe(404)
  })
  it('concurrent reveals with one challenge: only one succeeds', async () => {
    const f = await fixture()
    const { id } = await readyOrder(f)
    const signer = await readyPasskeyOf(f, id)
    const a = await assertion(signer, await challenge(f, id))
    const results = await Promise.all([reveal(f, id, a), reveal(f, id, a)])
    expect(results.map(r => r.status).sort()).toEqual([200, 404])
  })
  it('wrong wallet: Landing maps the signer to another wallet hash, 404 and the order stays ready', async () => {
    const f = await fixture()
    const { id } = await readyOrder(f)
    const stranger = await newPasskey()
    f.landing.signers.set(b64(stranger.id), { key: stranger.keys.publicKey, wallet: 'e'.repeat(64) })
    expect((await reveal(f, id, await assertion(stranger, await challenge(f, id)))).status).toBe(404)
    expect(f.order(id).state).toBe('ready')
    // Unknown credential: Landing says not verified.
    const unknown = await newPasskey()
    expect((await reveal(f, id, await assertion(unknown, await challenge(f, id)))).status).toBe(404)
  })
  it('another Passkey of the same wallet (unproven channel) can still reveal through Landing', async () => {
    const f = await fixture()
    const { id } = await readyOrder(f)
    const second = await newPasskey()
    f.landing.signers.set(b64(second.id), { key: second.keys.publicKey, wallet: WALLET })
    expect((await J(reveal(f, id, await assertion(second, await challenge(f, id))))).code).toBe(FAKE_CODE)
  })
  it('a listed claim key with a bad signature fails locally: no Landing call, no channel quota', async () => {
    const f = await fixture()
    const { id } = await readyOrder(f)
    const signer = await readyPasskeyOf(f, id)
    const a = await assertion(signer, await challenge(f, id))
    const sig = Buffer.from(a.signature, 'base64url'); sig[sig.length - 1] ^= 1
    const before = f.landing.verifyCalls
    expect((await reveal(f, id, { ...a, signature: b64(sig) })).status).toBe(404)
    expect(f.landing.verifyCalls).toBe(before)
    expect(f.store.data.get('pk-ou:' + id)).toBeUndefined()
    expect(f.store.data.get('pk-landing')).toBeUndefined()
  })
  it('rate limits: unproven requests are limited per source; proven requests pass from the same source; proven fault cap per order', async () => {
    const f = await fixture()
    const { id } = await readyOrder(f)
    const signer = await readyPasskeyOf(f, id)
    const stranger = await newPasskey()
    for (let i = 0; i < 10; i++) expect((await reveal(f, id, await assertion(stranger, await challenge(f, id)))).status).toBe(404)
    const limited = await reveal(f, id, await assertion(stranger, await challenge(f, id)))
    expect(limited.status).toBe(429)
    expect((await limited.json()).error).toBe('PASSKEY_UNPROVEN_RATE_LIMITED')
    // Same source, the order's own Passkey: still works.
    expect((await J(reveal(f, id, await assertion(signer, await challenge(f, id))))).code).toBe(FAKE_CODE)
    // Unproven channel full for the order (other sources): proven still works.
    f.store.data.set('pk-ou:' + id, { w: Math.floor(Date.now() / 60000), n: 30 })
    f.store.data.set('pk-landing', { w: Math.floor(Date.now() / 60000), n: 60 })
    expect((await reveal(f, id, await assertion(stranger, await challenge(f, id, 'another-source-00002')), 'another-source-00002')).status).toBe(429)
    expect((await J(reveal(f, id, await assertion(signer, await challenge(f, id))))).code).toBe(FAKE_CODE)
    // Proven fault cap: 10 per order per minute.
    for (let i = 0; i < 8; i++) expect((await reveal(f, id, await assertion(signer, await challenge(f, id)))).status).toBe(200)
    expect((await reveal(f, id, await assertion(signer, await challenge(f, id)))).status).toBe(429)
    at(clock + 61000)
    expect((await reveal(f, id, await assertion(signer, await challenge(f, id)))).status).toBe(200)
  })
  it('Landing unavailable: 503, the reservation is released and the same challenge can retry', async () => {
    const f = await fixture()
    const { id } = await readyOrder(f)
    const signer = await readyPasskeyOf(f, id)
    const a = await assertion(signer, await challenge(f, id))
    f.landing.status = 503
    const r = await reveal(f, id, a)
    expect(r.status).toBe(503)
    expect((await r.json()).error).toBe('CLAIM_VERIFY_UNAVAILABLE')
    expect(f.order(id).state).toBe('ready')
    f.landing.status = 200
    expect((await J(reveal(f, id, a))).code).toBe(FAKE_CODE)
  })
  it('before delivery only the state is returned; after claim_until the code is never shown and the order is not claimed', async () => {
    const f = await fixture()
    const pk = await newPasskey()
    f.landing.signers.set(b64(pk.id), { key: pk.keys.publicKey, wallet: WALLET })
    const { o } = await chatOrder(f, pk)
    expect(await J(reveal(f, o.order_id, await assertion(pk, await challenge(f, o.order_id))))).toEqual({ state: 'awaiting_payment' })
    await deliver(f, o.order_id)
    // Past the claim window, before the alarm purges the content.
    f.store.data.set('o:' + o.order_id, { ...f.order(o.order_id), claim_until: Date.now() - 1 })
    expect((await reveal(f, o.order_id, await assertion(pk, await challenge(f, o.order_id)))).status).toBe(404)
    expect(f.order(o.order_id).state).toBe('ready')
    // Delivery already removed.
    f.store.data.set('o:' + o.order_id, { ...f.order(o.order_id), claim_until: Date.now() + 3600000, delivery: undefined })
    expect((await reveal(f, o.order_id, await assertion(pk, await challenge(f, o.order_id)))).status).toBe(404)
  })
  it('legacy claim identity cannot read or reveal a Passkey-mode order; passkey handlers refuse legacy orders', async () => {
    const f = await fixture()
    const { id } = await readyOrder(f)
    f.store.data.set('claim:' + 'x', { owner: f.order(id).owner })
    expect((await f.request('/orders/' + id, { iss: 'rozo-claim', sub: 'claim-browser-pilot-0001' })).status).toBe(404)
    expect((await f.request('/orders/' + id + '/reveal', { iss: 'rozo-claim', sub: 'claim-browser-pilot-0001', post: { claim_secret: 'x', csrf: 'y', receipt_id: crypto.randomUUID() } })).status).toBe(404)
    // A legacy order (no claim_mode) is invisible to the passkey handlers.
    const legacyId = crypto.randomUUID()
    f.store.data.set('o:' + legacyId, { ...f.order(id), order_id: legacyId, claim_mode: undefined, claim_keys: undefined })
    const signer = await readyPasskeyOf(f, id)
    expect((await reveal(f, legacyId, await assertion(signer, await challenge(f, legacyId)))).status).toBe(404)
  })
  it('the challenge answer has the same shape for unknown orders and stores nothing', async () => {
    const f = await fixture()
    const before = f.store.data.size
    const r = await J(f.request(pkPath(crypto.randomUUID(), 'challenge'), { iss: 'rozo-claim-passkey', post: {} }))
    expect(Object.keys(r).sort()).toEqual(['challenge', 'expires_at', 'rp_id'])
    // Only the ledger mode pin and the consumed JWT id are written.
    expect([...f.store.data.keys()].slice(before).every(k => k.startsWith('jti:') || k === 'ledger-mode')).toBe(true)
  })
  it('operator status counts open Passkey-mode orders', async () => {
    const f = await fixture()
    expect(await J(f.operator('/operator/passkey-claim-status'))).toMatchObject({ passkey_open_orders: 0, new_orders_enabled: true, claim_enabled: true })
    const { id } = await readyOrder(f)
    expect((await J(f.operator('/operator/passkey-claim-status'))).passkey_open_orders).toBe(1)
    const signer = await readyPasskeyOf(f, id)
    const r = await J(reveal(f, id, await assertion(signer, await challenge(f, id))))
    await ack(f, id, r.ack_token)
    expect((await J(f.operator('/operator/passkey-claim-status'))).passkey_open_orders).toBe(0)
    expect((await f.request('/operator/passkey-claim-status', { post: {} })).status).toBe(404)
  })
})

describe('legacy flow with every Passkey switch on', () => {
  it('pair, confirm, create and the legacy reveal still work; the order is legacy mode with a /claim/ url', async () => {
    const f = await fixture()
    expect((await bind(f)).status).toBe(200)
    const q = await J(f.request('/quotes', { post: { brand: 'NETFLIX', billing_country: 'US', face_currency: 'USD', face_amount: '30' }, idem: crypto.randomUUID() }))
    const claim = { iss: 'rozo-claim', sub: 'claim-browser-pilot-0001' }
    const secret = crypto.randomUUID(), csrf = crypto.randomUUID(), ch = crypto.randomUUID()
    const hashes = { claim_hash: await hash(secret), csrf_hash: await hash(csrf), challenge_hash: await hash(ch) }
    const pair = await J(f.request('/quotes/' + q.quote_id + '/pair/start', { ...claim, post: hashes }))
    expect((await f.request('/quotes/' + q.quote_id + '/pair/approve', { post: { pairing_id: pair.pairing_id, challenge_hash: hashes.challenge_hash } })).status).toBe(200)
    const c = await J(f.request('/quotes/' + q.quote_id + '/confirm', { ...claim, post: { ...fields(q), pairing_id: pair.pairing_id, challenge: ch, csrf, claim_hash: hashes.claim_hash } }))
    const o = await J(f.request('/orders', { ...claim, post: { ...fields(q), quote_id: q.quote_id, confirmation: c.confirmation }, idem: crypto.randomUUID() }))
    expect(o.state).toBe('awaiting_payment')
    expect(f.order(o.order_id).claim_mode).toBeUndefined()
    expect(f.store.data.get('quote-order:' + q.quote_id)).toBe(o.order_id)
    await deliver(f, o.order_id)
    const view = await J(f.request('/orders/' + o.order_id, claim))
    expect(view.claim_url).toBe(CLAIM + '/claim/' + o.order_id)
    const r = await J(f.request('/orders/' + o.order_id + '/reveal', { ...claim, post: { claim_secret: secret, csrf, receipt_id: crypto.randomUUID() } }))
    expect(r).toEqual({ code: FAKE_CODE })
    // The chat path cannot take over a quote that already has a legacy order.
    const r2 = await confirmChat(f, q)
    expect(r2.status).toBe(409)
    // Passkey handlers refuse the legacy order.
    const pk = await newPasskey()
    expect((await reveal(f, o.order_id, await assertion(pk, await challenge(f, o.order_id)))).status).toBe(404)
  })
})

describe('shared vectors', () => {
  it('key_id is SHA-256 of the domain and the raw credential id (same vector as Landing)', async () => {
    expect(await claimKeyId(Uint8Array.from({ length: 16 }, (_, i) => i + 1))).toBe('0dea33f87a990fcbb0ab6a591c90bbd4b7aedfd03d5d93971a24cee5cbbc6b43')
  })
  it('DER signatures with and without leading zero bytes convert to 64-byte r||s', () => {
    const r = new Uint8Array(32).fill(0x80), s = new Uint8Array(32); s[31] = 5
    const raw = derToP1363(toDer(Uint8Array.from([...r, ...s])))!
    expect([...raw]).toEqual([...r, ...s])
    expect(derToP1363(Uint8Array.from([0x30, 3, 2, 1, 1]))).toBeNull()
  })
})


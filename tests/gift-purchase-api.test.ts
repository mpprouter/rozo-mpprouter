import { tonRawToFriendly } from '../src/routes/tron-ton-alpha'
import { GIFT_TRON_HELD_MAX } from '../src/gift-cards/alpha-coins'
import { StrKey } from '@stellar/stellar-sdk'
import { zecMinAmount } from '../src/gift-cards/purchase-api'
import { SOLANA_STABLE_MINTS } from '../src/routes/native-sources'
/* Gift purchase API (src/gift-cards/purchase-*.ts): hermetic tests. Fake
 * Bitrefill (US Netflix and US Steam, sanitized), fake Rozo Intents
 * payment-api (merchant_openrouter funder orders and wallet_bitrefillpay
 * legacy orders), fake Landing authority and claim-verify, fake pay-invoice
 * and fake Base RPC. The real ledger, real funder create, real webhook settle
 * and real sweep run against them. No network, no funds; card codes are
 * synthetic placeholders. */
import { createHash, createHmac } from 'node:crypto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('../src/routes/relink-solana', () => ({ checkSolanaDepositUnfunded: async () => false, isSolanaLegRow: () => false, solanaDepositAddressOf: () => null, SOLANA_CHAIN_ID: '900' }))

import { GiftCardLedger, giftRoute } from '../src/gift-cards/ledger'
import { PurchaseLedger } from '../src/gift-cards/purchase-api'
import { SimulationStorage } from '../src/gift-cards/simulation-harness'
import { hash } from '../src/gift-cards/auth'
import { purchaseRoute, PURCHASE_API_ROUTES } from '../src/gift-cards/purchase-route'
import { claimKeyId, derToP1363 } from '../src/gift-cards/passkey-claim'
import { approvedCatalogProducts, approvedProducts, parseProductPackages, readBitrefillProductJson, type DetailDiag } from '../src/gift-cards/bitrefill-catalog'
import { bitrefillMetadataBlock, computeBitrefillBinding } from '../src/routes/bitrefill-binding'
import { handleRozoWebhook } from '../src/routes/webhook'
import { sweepBitrefillFulfillments } from '../src/routes/bitrefill-settle'
import { handleCreateInvoice } from '../src/routes/create-invoice'
import { readBitrefillCapacityRecord } from '../src/routes/bitrefill-capacity'
import { spec } from '../src/routes/openapi'
import { computeServiceFeeAtomic, formatUsdcAtomic, parseUsdcAtomic } from '../src/routes/checkout-web-pricing'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'
import { openAlphaPayment } from '../src/gift-cards/alpha-coins'

const WALLET = 'b'.repeat(64)
const WALLET2 = 'e'.repeat(64)
const SUB = 'owner-from-wallet-hash-0001'
const SUB2 = 'owner-from-wallet-hash-0002'
const CLAIM = 'https://claim.pilot.invalid'
const ORIGIN = 'https://apiserver.pilot.invalid'
const AUTH_ORIGIN = 'https://landing.pilot.invalid'
const AUTH_KEY = 'synthetic-pilot-authority-key-'.repeat(2)
const VERIFY_KEY = 'synthetic-claim-verify-key-'.repeat(2)
const CHALLENGE_KEY = 'synthetic-claim-challenge-key-'.repeat(2)
const ADMIN = 'synthetic-payinvoice-admin'
const WEBHOOK_SECRET = 'synthetic-webhook-secret'
const SINK = '0x' + 'ab'.repeat(20) // Bitrefill invoice receiving address (sanitized)
const T3B = '0x4000000000000000000000000000000000000004'
const DEPOSIT_BASE = '0x' + 'cd'.repeat(20)
const DEPOSIT_STELLAR = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 42))
const FAKE_CODE = 'TEST-PLACEHOLDER-CODE-7731'
const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const b64 = (x: Uint8Array) => Buffer.from(x).toString('base64url')
let clock = 0
const at = (ms: number) => { clock = ms; vi.setSystemTime(ms) }

const BRANDS = [
  { product: 'netflix-usa', name: 'Netflix USA', packages: [['netflix-usa<&>30', 30], ['netflix-usa<&>60', 60]] as [string, number][], pick: 'netflix-usa<&>30', face: '30' },
  { product: 'steam-usa', name: 'Steam USA', packages: [['steam-usa<&>20', 20], ['steam-usa<&>30', 30], ['steam-usa<&>50', 50]] as [string, number][], pick: 'steam-usa<&>20', face: '20' },
]
type Brand = typeof BRANDS[number]
const VIETNAM: Brand = { product: 'steam-vietnam', name: 'Steam Vietnam', packages: [['steam-vietnam<&>100000', 100000]], pick: 'steam-vietnam<&>100000', face: '100000' }
// Live Bitrefill shape (2026-12-15): name "OpenAI ChatGPT USA", fixed 20..240 USD packages.
const OPENAI_USA: Brand = { product: 'openai-usa', name: 'OpenAI ChatGPT USA', packages: Array.from({ length: 12 }, (_, i) => ['openai-usa<&>' + (i + 1) * 20, (i + 1) * 20] as [string, number]), pick: 'openai-usa<&>20', face: '20' }
const mockProducts = [...BRANDS, VIETNAM, OPENAI_USA]
// Upstream search fixture (other regions and brands). The API must never call
// it: search is answered from the approved list (tests assert zero calls).
const SEARCH = [
  { id: 'netflix-usa', name: 'Netflix USA', country_code: 'US', currency: 'USD', in_stock: true },
  { id: 'netflix-united-kingdom', name: 'Netflix UK', country_code: 'GB', currency: 'GBP', in_stock: true },
  { id: 'netflix-usa', name: 'Netflix Canada', country_code: 'CA', currency: 'CAD', in_stock: true },
  { id: 'steam-usa', name: 'Steam USA', country_code: 'US', currency: 'USD', in_stock: true },
  { id: 'steam-europe', name: 'Steam EU', country_code: 'DE', currency: 'EUR', in_stock: true },
  { id: 'steam-usa', name: 'Steam USA', country_code: 'GB', currency: 'GBP', in_stock: true },
]

// Passkeys (same construction as tests/gift-cards-passkey.test.ts).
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
async function assertion(pk: Passkey, challenge: string) {
  const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin: CLAIM, crossOrigin: false }))
  const authData = Buffer.concat([createHash('sha256').update('rozo.ai').digest(), Buffer.from([0x05, 0, 0, 0, 1])])
  const signed = Buffer.concat([authData, createHash('sha256').update(clientData).digest()])
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pk.keys.privateKey, signed))
  return { credential_id: b64(pk.id), client_data: b64(clientData), auth_data: b64(authData), signature: b64(toDer(sig)) }
}

// Synthetic Base chain for the authorization-bound transfer proof.
const AU_TOPIC = '0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5'
const TR_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const pad32 = (a: string) => '0x' + a.toLowerCase().replace(/^0x/, '').padStart(64, '0')

function makeKv() {
  const store = new Map<string, string>()
  return {
    _store: store,
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => void store.set(k, v),
    delete: async (k: string) => void store.delete(k),
    list: async ({ prefix }: { prefix?: string } = {}) => ({ keys: [...store.keys()].filter(k => !prefix || k.startsWith(prefix)).map(name => ({ name })), list_complete: true, cursor: undefined }),
  }
}

const TRON_ADDRESS = 'T' + 'A'.repeat(33), TON_RAW = '0:' + 'ab'.repeat(32)
async function fixture(over: Record<string, unknown> = {}) {
  const calls: Record<string, number> = {}
  const count = (k: string) => { calls[k] = (calls[k] ?? 0) + 1 }
  const bitrefill = { deliveryMode: 'code', refuse: undefined as undefined | ((account: string, method: string, path: string) => number | 'drop' | undefined), invoices: new Map<string, any>(), delivered: new Set<string>(), searchFails: false, detailCountry: {} as Record<string, string>,
    // Open catalog: list pages by country (gift card filter / exclusion filter), dynamic product details, supplier USDC amounts.
    list: {} as Record<string, any[]>, excluded: {} as Record<string, any[]>, listFails: false, dynamic: new Map<string, any>(), dynamicAmount: {} as Record<string, string>,
    // Custom amounts: supplier range per pinned product, invoice request lines seen, and an override of the invoice line value.
    range: {} as Record<string, any>, invoiceLines: [] as any[], lineValue: undefined as string | undefined }
  const intents = { alpha: undefined as Response | Error | undefined, alphaPatch: {} as Record<string, unknown>, alphaBodies: [] as any[], zecRefusal: undefined as string | undefined, zecRow: {} as Record<string, unknown>, lnRow: undefined as Record<string, unknown> | undefined, dryrun: undefined as Response | Error | undefined, dryruns: [] as any[], xlmRefusal: undefined as string | undefined, leaveRow: false, xlmRow: {} as Record<string, unknown>, quoteExpiresAt: undefined as string | undefined, dedicated: 'ready', sourceTokenAddress: undefined as string | undefined, rows: new Map<string, any>(), createMode: 'ok' as 'ok' | 'lost' | 'wrongDestination', sourceAmount: undefined as string | undefined, sourceReceiver: undefined as string | undefined }
  const authority = { active: new Set<string>() }
  const landing = { signers: new Map<string, { key: CryptoKey, wallet: string }>() }
  const pay = { mode: 'paid' as 'paid' | 'throw' }
  const rpc = { authUsed: false, amount: 0n }
  const responses: string[] = []
  let n = 0
  const net = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
    const url = new URL(typeof input === 'string' ? input : input.url ?? String(input))
    const method = init?.method ?? (typeof input === 'object' ? input.method : undefined) ?? 'GET'
    const raw = init?.body ? String(init.body) : ''
    const body = raw && raw.startsWith('{') ? JSON.parse(raw) : undefined
    if (url.origin === 'https://api.bitrefill.com') {
      const status = bitrefill.refuse?.(init?.headers?.Authorization === 'Bearer synthetic-us-key' ? 'us' : 'first', method, url.pathname)
      if (status === 'drop') throw new TypeError('network')
      if (status) return Response.json({ error_code: 'country_restricted' }, { status })
      if (url.pathname === '/v2/products') {
        const c = url.searchParams.get('country')!, cats = url.searchParams.get('category')!.split(','), start = Number(url.searchParams.get('start')), limit = Number(url.searchParams.get('limit'))
        const exclusion = cats.includes('payment-cards')
        count(exclusion ? 'bitrefill:list-excluded' : 'bitrefill:list')
        expect(method).toBe('GET')
        expect(init?.redirect).toBe('error')
        if (bitrefill.listFails) return new Response(null, { status: 502 })
        const rows = (exclusion ? bitrefill.excluded[c] : bitrefill.list[c]) ?? []
        return Response.json({ meta: { start, limit }, data: rows.slice(start, start + limit) })
      }
      const dyn = bitrefill.dynamic.get(url.pathname.replace('/v2/products/', ''))
      if (dyn && url.pathname.startsWith('/v2/products/')) { count('bitrefill:product'); count('bitrefill:dynamic-detail'); return Response.json({ data: structuredClone(dyn) }) }
      const b = mockProducts.find(x => url.pathname === '/v2/products/' + x.product)
      if (b) { count('bitrefill:product'); return Response.json({ data: { id: b.product, name: b.name, country_code: bitrefill.detailCountry[b.product] ?? (b === VIETNAM ? 'VN' : 'US'), currency: b === VIETNAM ? 'VND' : 'USD', in_stock: true, recipient_type: 'none', type: 'gift_card', packages: b.packages.map(([package_id, value]) => ({ package_id, value })), ...bitrefill.range[b.product] !== undefined && { range: bitrefill.range[b.product] } } }) }
      if (url.pathname === '/v2/products/search') { count('bitrefill:search'); return bitrefill.searchFails ? new Response(null, { status: 502 }) : Response.json({ data: SEARCH }) }
      if (url.pathname === '/v2/invoices' && method === 'POST') {
        count('bitrefill:invoice')
        const p = body.products[0], d = bitrefill.dynamic.get(p.product_id)
        const b2 = d ? { product: d.id, packages: d.packages.map((x: any) => [x.id ?? x.package_id, x.value]) as [string, number][] } : mockProducts.find(x => x.product === p.product_id)!
        bitrefill.invoiceLines.push(structuredClone(p))
        const value = bitrefill.lineValue ?? (p.package_id !== undefined ? String(b2.packages.find(([id]) => id === p.package_id)![1]) : String(p.value))
        const id = crypto.randomUUID()
        const supplierAmount = b2 === OPENAI_USA ? bitrefill.dynamicAmount[b2.product] ?? value : d ? bitrefill.dynamicAmount[d.id] ?? value + '.5' : b2 === VIETNAM ? '4.25' : value + '.5'
        const inv = { id, orders: [{ id: 'line' + (++n), product: { id: p.product_id, currency: d ? d.currency : b2 === VIETNAM ? 'VND' : 'USD', value } }], payment: { method: 'usdc_base', currency: 'USDC', amount: supplierAmount, amount_base: Number(supplierAmount) * 1e6, decimals: 6, expires_at: new Date(Date.now() + 3600000).toISOString(), status: 'unpaid', address: SINK } }
        bitrefill.invoices.set(id, inv)
        return Response.json({ data: inv })
      }
      const inv = url.pathname.match(/^\/v2\/invoices\/(.+)$/), ord = url.pathname.match(/^\/v2\/orders\/(.+)$/)
      if (inv) { count('bitrefill:invoice-read'); const x = bitrefill.invoices.get(inv[1]); const done = bitrefill.delivered.has(inv[1]); return Response.json({ data: { ...x, status: done ? 'all_delivered' : 'pending', payment: { ...x.payment, status: done ? 'complete' : 'unpaid' } } }) }
      if (ord) { count('bitrefill:order-read'); const x = [...bitrefill.invoices.values()].find(i => i.orders[0].id === ord[1]); return Response.json({ data: { id: ord[1], invoice: { id: x.id }, product: x.orders[0].product, status: bitrefill.deliveryMode === 'failed' ? 'failed' : 'delivered', redemption_info: bitrefill.deliveryMode === 'empty' ? {} : bitrefill.deliveryMode === 'link' ? { link: 'https://redeem.example.invalid/r/private-fixture' } : { code: FAKE_CODE } } }) }
      return new Response(null, { status: 404 })
    }
    if (url.origin === 'https://intentapiv4.rozo.ai') {
      const byOrder = url.pathname.match(/\/payments\/order\/([^/]+)\/([^/]+)$/)
      if (byOrder) {
        count('intents:read')
        const row = intents.rows.get(decodeURIComponent(byOrder[2]))
        return row && row.appId === decodeURIComponent(byOrder[1]) ? Response.json(structuredClone(row)) : Response.json({ error: { code: 'paymentNotFound' } }, { status: 404 })
      }
      if (url.pathname.endsWith('/functions/v1/tron-ton-alpha')) {
        count('intents:alpha')
        intents.alphaBodies.push(body)
        if (intents.alpha instanceof Error) throw intents.alpha
        if (intents.alpha instanceof Response) return intents.alpha.clone()
        // Live answer shape (handler.ts optionResponse); addresses are synthetic.
        const ton = body.network === 'ton', gross = body.baseServiceUsd + body.existingAppFeeUsd
        const expected = body.token === 'TRX' ? (Math.ceil(gross * 35.7) / 10).toFixed(1) : (Math.ceil(gross * 100 - 1e-6) / 100).toFixed(2)
        return Response.json({ alpha: true, network: body.network, tokenSymbol: body.token, expectedAmount: expected, expectedAmountAtomic: String(Math.round(Number(expected) * 1e6)), // TRX as read live 2026-12-16: 20.30 asked, 72.9 TRX, grossUsd 20.507487.
          grossUsd: body.token === 'TRX' ? Math.round(gross * 1.01022 * 1e6) / 1e6 : Number(expected),
          tokenIdentity: ton ? '0:b113a994b5024a16719f69139328eb759596c38a25f59028b146fecdc3621dfe' : body.token === 'TRX' ? 'native' : 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
          ...ton ? { receivingAddressRaw: TON_RAW, receivingAddressDisplay: tonRawToFriendly(TON_RAW), receivingAddress: tonRawToFriendly(TON_RAW), paymentReference: '100228', addressPerOrder: true } : { receivingAddress: TRON_ADDRESS, paymentReference: null },
          expiresAt: new Date(Date.now() + 3600000).toISOString(), ...intents.alphaPatch })
      }
      if (url.pathname.endsWith('/delivered')) { count('intents:delivered'); return Response.json({ ok: true }) }
      const byId = url.pathname.match(/\/payments\/([0-9a-f-]{36})$/)
      if (byId && method === 'GET') { count('intents:read-id'); const row = [...intents.rows.values()].find(r => r.id === byId[1]); return row ? Response.json(structuredClone(row)) : new Response(null, { status: 404 }) }
      if (method === 'POST' && url.pathname.endsWith('/payment-api/') && url.search === '?dryrun=true') {
        count('intents:dryrun')
        intents.dryruns.push(body)
        if (intents.dryrun instanceof Error) throw intents.dryrun
        return intents.dryrun ?? Response.json({ error: { code: 'x' } }, { status: 503 })
      }
      if (method === 'POST' && url.pathname.endsWith('/payment-api/')) {
        count('intents:create')
        if (intents.rows.has(body.orderId)) return Response.json({ error: { code: 'orderIdConflict' } }, { status: 409 })
        const stellar = body.source.chainId === '1500'
        const xlm = stellar && body.source.tokenSymbol === 'XLM'
        // Native XLM refused (limit or pause): 503, nothing inserted.
        if (xlm && intents.xlmRefusal && !intents.leaveRow) return Response.json({ error: { code: 'nativePayinPaused', message: intents.xlmRefusal } }, { status: 503 })
        const dedicated = body.source.stellarPayinMode === 'dedicated_address' && intents.dedicated !== 'legacy'
        if (body.intent || !stellar) expect(body.source.stellarPayinMode).toBeUndefined()
        const amount = intents.sourceAmount ?? (Number(body.destination.amount) + 0.05).toFixed(stellar ? 7 : 6).replace(/0+$/, '').replace(/\.$/, '')
        const row: any = { id: crypto.randomUUID(), appId: body.appId, orderId: body.orderId, status: 'payment_unpaid', expiresAt: new Date(Date.now() + 3600000).toISOString(), metadata: body.metadata,
          source: { ...(body.intent === 'stellar_payin_contracts' && { receiverAddressContract: 'CAQPKW5AUPEA4C7OERZRUCBWT5RZDSETO4PR5REVRC5MT4CF3PBSKXQC', receiverMemoContract: 'memo_1234567890123' }), chainId: body.source.chainId, tokenSymbol: body.source.tokenSymbol, tokenAddress: intents.sourceTokenAddress ?? (stellar ? 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN' : BASE_USDC), receiverAddress: intents.sourceReceiver ?? (stellar ? DEPOSIT_STELLAR : DEPOSIT_BASE), receiverMemo: stellar && (!dedicated || intents.dedicated === 'memo') ? (body.intent ? 'memo-7731' : '12345678') : null,
            ...(dedicated && { stellarPayin: { mode: 'dedicated_address', status: intents.dedicated === 'pending' ? 'pending' : 'ready' } }), amount, amountReceived: null, confirmedAt: null, txHash: null },
          destination: { chainId: body.destination.chainId, tokenSymbol: body.destination.tokenSymbol, tokenAddress: body.destination.tokenAddress, receiverAddress: intents.createMode === 'wrongDestination' ? '0x' + '77'.repeat(20) : body.destination.receiverAddress, amount: body.destination.amount, txHash: null, confirmedAt: null } }
        if (body.source.chainId === '9133') {
          if (intents.zecRefusal) {
            if (intents.leaveRow) intents.rows.set(body.orderId, row)
            return Response.json({ error: { code: intents.zecRefusal, message: 'stated' } }, { status: 400 })
          }
          const lock = intents.quoteExpiresAt ?? new Date(Date.now() + 30 * 60_000).toISOString()
          // Field values as the live API returns them (read from a real unpaid order, 2026-12-16).
          Object.assign(row.source, { tokenAddress: 'ZEC', receiverAddress: 't1' + 'a'.repeat(33), receiverMemo: null, amount: '0.07869693', minAcceptedAmount: '0.07715847',
            zec: { rail: 'zec_custody', receive: 'transparent', requiredConfirmations: 1, confirmations: 0, requiredZat: '7869693', receivedZat: '0', payinState: 'awaiting', quoteExpiresAt: lock }, ...intents.zecRow })
          row.quoteExpiresAt = lock
          row.expiresAt = new Date(Date.now() + 12.5 * 3600000).toISOString()
        }
        if (body.source.chainId === 'lightning') {
          // Live shape (unpaid order, 2026-12-16): sats, the invoice in lnInvoice, no receiver address.
          const sats = intents.sourceAmount ?? '44752'
          Object.assign(row.source, { tokenAddress: '', receiverAddress: '', amount: sats, amountUnit: 'sats', lnInvoice: 'lnbc' + sats + '0n1' + 'q'.repeat(300), ...intents.lnRow })
        }
        if (xlm) {
          Object.assign(row.source, { tokenAddress: 'native', receiverMemo: 'rz0123456789ABCDEFGHJKMN', ...intents.xlmRow })
          // Price lock 60 minutes, the order itself stays open 12 hours longer.
          row.quoteExpiresAt = intents.quoteExpiresAt ?? new Date(Date.now() + 3600000).toISOString()
          row.expiresAt = new Date(Date.now() + 13 * 3600000).toISOString()
        }
        intents.rows.set(body.orderId, row)
        if (intents.xlmRefusal) return Response.json({ error: { code: 'nativePayinPaused', message: intents.xlmRefusal } }, { status: 503 })
        if (intents.createMode === 'lost') throw Error('synthetic intents response lost')
        return Response.json({ id: row.id, source: row.source, expiresAt: row.expiresAt, destination: { receiverAddress: row.destination.receiverAddress } })
      }
      return new Response(null, { status: 404 })
    }
    if (url.origin === AUTH_ORIGIN && url.pathname === '/api/chat-gift/authority') {
      const x = JSON.parse(raw)
      count('authority:check')
      return Response.json({ active: authority.active.has(JSON.stringify(x)) })
    }
    if (url.origin === AUTH_ORIGIN && url.pathname === '/api/chat-gift/claim-verify') {
      const h = new Headers(init?.headers)
      const [stamp, sig] = (h.get('x-rozo-gift-claim-verify') ?? '').split('.')
      expect(sig).toBe(createHmac('sha256', VERIFY_KEY).update('rozo-gift-claim-verify-v1\n' + stamp + '\n' + raw).digest('hex'))
      const x = JSON.parse(raw)
      if (x.probe) return Response.json({ claim_verify: true })
      count('landing:verify')
      const signer = landing.signers.get(x.credential_id)
      if (!signer) return Response.json({ verified: false })
      const clientData = Buffer.from(x.client_data, 'base64url'), authData = Buffer.from(x.auth_data, 'base64url')
      const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, signer.key, derToP1363(new Uint8Array(Buffer.from(x.signature, 'base64url')))!, Buffer.concat([authData, createHash('sha256').update(clientData).digest()]))
      return Response.json(ok ? { verified: true, wallet_hash: signer.wallet, credential_hash: 'f'.repeat(64) } : { verified: false })
    }
    if (url.href === 'https://agentapi.rozo.ai/pay-invoice') {
      count('pay')
      expect(body.provider).toBe('bitrefill')
      expect(body.expected_funder).toBe(T3B)
      rpc.amount = BigInt(body.expected.amount_atomic)
      if (pay.mode === 'throw') throw Error('synthetic pay-invoice timeout')
      return Response.json({ provider: 'bitrefill', ok: true, status: 'paid', signed: true, transaction: '0x' + '9'.repeat(64), validBefore: 1 })
    }
    if (body?.jsonrpc) {
      count('rpc')
      const m = body.method, params = body.params
      if (m === 'eth_blockNumber') return Response.json({ jsonrpc: '2.0', id: 1, result: '0x1000000' })
      if (m === 'eth_getBlockByNumber') {
        const k = Number(BigInt(String(params[0]))), ts = Math.floor(Date.now() / 1000) - (0x1000000 - k) * 2
        return Response.json({ jsonrpc: '2.0', id: 1, result: { number: '0x' + k.toString(16), timestamp: '0x' + ts.toString(16) } })
      }
      const authLog = (nonce: string, tx: string) => ({ address: BASE_USDC.toLowerCase(), topics: [AU_TOPIC, pad32(T3B), nonce.toLowerCase()], data: '0x', transactionHash: tx, removed: false })
      if (m === 'eth_getLogs') return Response.json({ jsonrpc: '2.0', id: 1, result: rpc.authUsed ? [authLog(params[0].topics[2], params[0].topics[2])] : [] })
      if (m === 'eth_getTransactionReceipt') {
        const tx = String(params[0])
        return Response.json({ jsonrpc: '2.0', id: 1, result: { status: '0x1', transactionHash: tx, logs: [authLog(tx, tx), { address: BASE_USDC.toLowerCase(), topics: [TR_TOPIC, pad32(T3B), pad32(SINK)], data: '0x' + rpc.amount.toString(16).padStart(64, '0'), removed: false }] } })
      }
      const data: string = params?.[0]?.data ?? ''
      if (data.startsWith('0xe94a0102')) return Response.json({ jsonrpc: '2.0', id: 1, result: '0x' + (rpc.authUsed ? '1' : '0').padStart(64, '0') })
      return Response.json({ jsonrpc: '2.0', id: 1, result: '0x' + (10n ** 12n).toString(16) })
    }
    throw Error('unexpected network ' + url.href)
  })
  const key = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
  const ckey = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
  const pkey = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
  const pub = async (k: CryptoKeyPair) => b64(new Uint8Array(await crypto.subtle.exportKey('raw', k.publicKey)))
  const store = new SimulationStorage()
  const kv = makeKv()
  const env: any = {
    GIFT_PILOT_LIVE_ENABLED: 'true', GIFT_PILOT_WALLETS: WALLET + ',' + WALLET2, GIFT_OWNER_SALT: 'p'.repeat(32), GIFT_CLAIM_ORIGIN: CLAIM,
    GIFT_CONTENT_KEY: Buffer.alloc(32, 3).toString('base64'), GIFT_BUYER_PUBLIC_KEY: await pub(key), GIFT_CLAIM_PUBLIC_KEY: await pub(ckey),
    BITREFILL_API_KEY: 'synthetic-bitrefill-key',
    GIFT_BITREFILL_PRODUCTS_JSON: JSON.stringify([{ brand: 'NETFLIX', billing_country: 'US', face_currency: 'USD', product_id: 'netflix-usa' }, { brand: 'STEAM', billing_country: 'US', face_currency: 'USD', product_id: 'steam-usa' }]),
    GIFT_PILOT_FEE_BPS: '0', GIFT_PILOT_MAX_FACE_USD: '100', GIFT_PILOT_MAX_ORDERS: '10', GIFT_PILOT_PAYMENT_ORIGIN: ORIGIN,
    GIFT_PILOT_AUTHORITY_ORIGIN: AUTH_ORIGIN, GIFT_PILOT_AUTHORITY_KEY: AUTH_KEY,
    GIFT_PILOT_PASSKEY_CLAIM_ENABLED: 'true', GIFT_PASSKEY_CLAIM_PUBLIC_KEY: await pub(pkey), GIFT_PASSKEY_CHALLENGE_KEY: CHALLENGE_KEY, GIFT_PILOT_CLAIM_VERIFY_KEY: VERIFY_KEY,
    BITREFILL_ENABLED: 'true', ROZO_BITREFILL_API_KEY: 'synthetic-bitrefill-intents-key', ROZO_INTENTS_API_KEY: 'synthetic-intents-key', ATOMIC_STORE: makeAtomicStoreMock(),
    MPP_STORE: kv, PAYINVOICE_ADMIN_SECRET: ADMIN, ROZO_WEBHOOK_SECRET: WEBHOOK_SECRET, BASE_RPC_URL: 'https://rpc.test/primary', ROZO_DELIVERED_REPORT_ENABLED: 'true',
    BITREFILL_FUNDER_SEND_ENABLED: 'true',
    FUNDER_TIERS_ENABLED: 'true', FUNDER_T1_ADDRESS: '0x1000000000000000000000000000000000000001', FUNDER_T2_ADDRESS: '0x2000000000000000000000000000000000000002',
    FUNDER_T3A_ADDRESS: '0x3000000000000000000000000000000000000003', FUNDER_T3B_ADDRESS: T3B, FUNDER_T3_BACKEND: 'isolated',
    GIFT_PURCHASE_API_ENABLED: 'true', GIFT_LIGHTNING_ENABLED: 'true', GIFT_PURCHASE_PRODUCTS: 'netflix-usa,steam-usa',
    ...over,
  }
  const ledger = new GiftCardLedger({ storage: store } as any, env)
  env.GIFT_CARDS = { idFromName: (name: string) => { expect(name).toBe('pilot-ledger-v1'); return {} }, get: () => ({ fetch: (r: Request) => ledger.fetch(r) }) }

  const sign = async (k: CryptoKeyPair, payload: Record<string, unknown>) => {
    const p = b64(Buffer.from(JSON.stringify({ alg: 'EdDSA' }))) + '.' + b64(Buffer.from(JSON.stringify(payload)))
    return p + '.' + b64(new Uint8Array(await crypto.subtle.sign('Ed25519', k.privateKey, Buffer.from(p))))
  }
  type Cred = { guest: string; wallet?: string } | { jws: string, wallet?: string | null } | { dlg: string } | { claim: string } | null
  async function api(method: string, path: string, { cred = { jws: SUB } as Cred, body, idem = '' }: { cred?: Cred, body?: unknown, idem?: string } = {}) {
    const raw = body === undefined ? '' : JSON.stringify(body)
    const h = new Headers({ 'content-type': 'application/json' })
    if (idem) h.set('idempotency-key', idem)
    if (cred && ('jws' in cred || 'guest' in cred)) {
      const guest = 'guest' in cred
      const t = Math.floor(Date.now() / 1000), u = new URL(ORIGIN + path)
      const wallet = guest ? cred.wallet : cred.wallet === null ? undefined : cred.wallet ?? (cred.jws === SUB2 ? WALLET2 : WALLET)
      h.set('authorization', 'Bearer ' + await sign(key, { iss: guest ? 'rozo-gift-guest' : 'rozo-checkout', aud: 'gift-cards', env: 'pilot', sub: guest ? cred.guest : cred.jws, wallet, iat: t, exp: t + 60, jti: crypto.randomUUID(), method, path: u.pathname + u.search, body_sha256: await hash(raw), idempotency_key: idem }))
    } else if (cred && 'dlg' in cred) h.set('authorization', 'Bearer ' + cred.dlg)
    else if (cred && 'claim' in cred) {
      const t = Math.floor(Date.now() / 1000)
      h.set('origin', CLAIM)
      h.set('authorization', 'Bearer ' + await sign(pkey, { iss: 'rozo-claim-passkey', aud: 'gift-cards', env: 'pilot', sub: cred.claim, iat: t, exp: t + 60, jti: crypto.randomUUID(), method, path, body_sha256: await hash(raw), idempotency_key: idem }))
    }
    const r = await purchaseRoute(new Request(ORIGIN + path, { method, headers: h, ...(method !== 'GET' && method !== 'DELETE' && { body: raw }) }), env)
    if (!r) return { status: 0, json: null as any, text: '', headers: new Headers() }
    const text = await r.text()
    responses.push(text)
    return { status: r.status, json: text ? JSON.parse(text) : null, text, headers: r.headers }
  }
  async function bind(sub = SUB, wallet = WALLET) {
    const r = { sid: (sub === SUB ? 'a' : 'f').repeat(64), wallet_hash: wallet, generation: 'c'.repeat(64) }
    authority.active.add(JSON.stringify(r))
    const raw = JSON.stringify({ authority_ref: r }), t = Math.floor(Date.now() / 1000)
    const h = new Headers({ 'content-type': 'application/json', 'idempotency-key': '' })
    h.set('x-gift-buyer', await sign(key, { iss: 'rozo-checkout', aud: 'gift-cards', env: 'pilot', sub, wallet, iat: t, exp: t + 60, jti: crypto.randomUUID(), method: 'POST', path: '/v1/gift-cards/wallet/bind-verified', body_sha256: await hash(raw), idempotency_key: '' }))
    const res = await giftRoute(new Request(ORIGIN + '/v1/gift-cards/wallet/bind-verified', { method: 'POST', headers: h, body: raw }), env)
    expect(res.status).toBe(200)
    return r
  }
  async function webhook(row: any, type = 'payment_payout_completed') {
    const evt = { event_id: 'evt-' + crypto.randomUUID(), type, timestamp: new Date().toISOString(), data: { id: row.id, appId: row.appId, orderId: row.orderId, status: type, source: { chainId: row.source.chainId } } }
    const b = JSON.stringify(evt), ts = Date.now().toString()
    const sig = createHmac('sha256', WEBHOOK_SECRET).update(`${ts}.${b}`).digest('hex')
    const r = await handleRozoWebhook(new Request(ORIGIN + '/v1/services/rozo-agent-api/webhook', { method: 'POST', headers: { 'x-rozo-timestamp': ts, 'x-rozo-signature': 'sha256=' + sig, 'content-type': 'application/json' }, body: b }), env)
    return r.json() as Promise<any>
  }
  const order = (id: string) => store.data.get('o:' + id) as any
  const rowOf = (id: string) => intents.rows.get('bitrefill_' + order(id).invoice.invoice_id)
  const fetches = () => net.mock.calls.length
  return { api, bind, webhook, env, store, kv, ledger, calls, bitrefill, intents, authority, landing, pay, rpc, order, rowOf, fetches, responses, net }
}
type F = Awaited<ReturnType<typeof fixture>>

const step = (ms = 11_000) => at(clock + ms)
const quoteBody = (b: Brand, source = { chainId: '8453', tokenSymbol: 'USDC' }, pkg = b.pick) => ({ product_id: b.product, package_id: pkg, source })
const orderBody = (quote_id: string) => ({ quote_id, payment_method: 'wallet', delivery: { channel: 'chat' } })
const confirmedUS = (id: string) => ({ ...orderBody(id), openai_us_confirmation: id })
async function buy(f: F, b: Brand, { cred = { jws: SUB } as any, source = { chainId: '8453', tokenSymbol: 'USDC' }, idem = 'idem-' + crypto.randomUUID() } = {}) {
  if (b.product === OPENAI_USA.product) f.intents.sourceAmount = b.face
  const q = await f.api('POST', '/v1/quotes', { cred, body: quoteBody(b, source) })
  expect(q.status).toBe(200)
  expect(q.json.status).toBe('payable')
  const o = await f.api('POST', '/v1/orders', { cred, body: b.product === OPENAI_USA.product ? confirmedUS(q.json.quote_id) : orderBody(q.json.quote_id), idem })
  expect(o.status).toBe(201)
  return { q: q.json, o: o.json }
}
const payin = (row: any, { received, at: when }: { received?: string, at?: number } = {}) => {
  row.status = 'payment_payin_completed'; row.source.amountReceived = received ?? row.source.amount
  row.source.confirmedAt = new Date(when ?? Date.now()).toISOString(); row.source.txHash = '0x' + '2'.repeat(64)
}
const payoutCompleted = (row: any) => { row.status = 'payment_payout_completed'; row.destination.txHash = '0x' + '1'.repeat(64); row.destination.confirmedAt = new Date().toISOString() }
async function claimCode(f: F, id: string, pk: Passkey, sub = 'claim-source-0001') {
  const c = await f.api('POST', '/v1/orders/' + id + '/claim/challenge', { cred: { claim: sub }, body: {} })
  expect(c.status).toBe(200)
  return f.api('POST', '/v1/orders/' + id + '/claim', { cred: { claim: sub }, body: await assertion(pk, c.json.challenge) })
}

let logs: string[] = []
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] }); at(Date.UTC(2026, 11, 8, 10, 0, 0))
  logs = []
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')) })
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('catalog', () => {
  it('flag off: every purchase path falls through to the Worker 404, zero calls', async () => {
    const f = await fixture({ GIFT_PURCHASE_API_ENABLED: undefined })
    for (const [m, p] of [['GET', '/v1/catalog'], ['GET', '/v1/catalog/netflix-usa'], ['POST', '/v1/quotes'], ['POST', '/v1/orders'], ['GET', '/v1/orders'], ['POST', '/v1/buyer/delegations']])
      expect((await f.api(m, p, { body: m === 'POST' ? {} : undefined })).status).toBe(0)
    expect(f.fetches()).toBe(0)
    // The Worker then answers its ordinary text 404, as before.
    const worker = (await import('../src/index')).default
    const r = await worker.fetch(new Request(ORIGIN + '/v1/catalog'), f.env, { waitUntil: () => {}, passThroughOnException: () => {} } as any)
    expect(r.status).toBe(404)
    expect(await r.text()).toContain('Not found: /v1/catalog')
  })

  it('requires a credential unless public; public returns only the whitelisted fields; live packages per brand', async () => {
    const f = await fixture()
    expect((await f.api('GET', '/v1/catalog', { cred: null })).status).toBe(401)
    await f.bind()
    const list = await f.api('GET', '/v1/catalog?country=US')
    expect(list.status).toBe(200)
    expect(list.headers.get('cache-control')).toBe('private, no-store')
    expect(list.json.items.map((i: any) => [i.product_id, i.inventory_status, i.purchase_status])).toEqual([['netflix-usa', 'available', 'buyable'], ['steam-usa', 'available', 'buyable']])
    for (const b of BRANDS) {
      const d = await f.api('GET', '/v1/catalog/' + b.product)
      expect(d.json.packages).toEqual(b.packages.map(([package_id, v]) => ({ package_id, face_amount: String(v) })))
      expect(d.json.purchase_schema.properties.package_id.enum).toEqual(b.packages.map(([id]) => id))
      expect(d.json.purchase_schema.properties.source.properties.chainId.enum).not.toContain('42220')
    }
    const pub = await fixture({ GIFT_CATALOG_PUBLIC: 'true', GIFT_PURCHASE_PRODUCTS: 'netflix-usa' })
    const anon = await pub.api('GET', '/v1/catalog', { cred: null })
    expect(anon.status).toBe(200)
    for (const i of anon.json.items) expect(Object.keys(i).sort()).toEqual(['brand', 'category', 'country', 'face_currency', 'inventory_status', 'observed_at', 'product_id', 'purchase_status'])
    // Steam is approved for browse but not on GIFT_PURCHASE_PRODUCTS.
    expect(anon.json.items.find((i: any) => i.product_id === 'steam-usa').purchase_status).toBe('browse_only')
    // Anonymous never quotes.
    expect((await pub.api('POST', '/v1/quotes', { cred: null, body: quoteBody(BRANDS[0]) })).status).toBe(401)
  })

  it('search is answered from the approved list only (no upstream search); a non-US upstream detail is never available', async () => {
    const f = await fixture()
    await f.bind()
    for (const [q, want] of [['netflix', ['netflix-usa']], ['Steam', ['steam-usa']], ['steam-europe', []]] as const) {
      const r = await f.api('GET', '/v1/catalog?query=' + q + '&country=US')
      expect(r.json.items.map((i: any) => i.product_id)).toEqual(want)
    }
    expect(f.calls['bitrefill:search']).toBeUndefined()
    expect((await f.api('GET', '/v1/catalog?query=' + encodeURIComponent('<script>'))).json).toMatchObject({ error: 'INPUT_REQUIRED', fields: ['query'] })
    expect((await f.api('GET', '/v1/catalog?query=' + 'a'.repeat(65))).status).toBe(422)
    // The upstream detail of an approved id that reports another region is dropped.
    const g = await fixture()
    await g.bind()
    g.bitrefill.detailCountry['steam-usa'] = 'GB'
    const list = await g.api('GET', '/v1/catalog?country=US')
    expect(list.json.items.find((i: any) => i.product_id === 'steam-usa').inventory_status).toBe('unknown')
    expect((await g.api('GET', '/v1/catalog/steam-usa')).json.packages).toEqual([])
    // Legacy Netflix view never sees Steam.
    expect(approvedCatalogProducts(f.env.GIFT_BITREFILL_PRODUCTS_JSON)!.map(p => p.product_id)).toEqual(['netflix-usa', 'steam-usa'])
    expect(approvedProducts(f.env.GIFT_BITREFILL_PRODUCTS_JSON)!.map(p => p.product_id)).toEqual(['netflix-usa'])
  })

  it('anonymous searches share one upstream read per product per TTL; an exhausted budget makes no upstream call', async () => {
    const f = await fixture({ GIFT_CATALOG_PUBLIC: 'true' })
    await f.bind() // initializes the ledger
    const rs = await Promise.all(Array.from({ length: 8 }, () => f.api('GET', '/v1/catalog?query=netflix', { cred: null })))
    expect(rs.every(r => r.status === 200 && r.json.items[0].inventory_status === 'available')).toBe(true)
    for (let i = 0; i < 5; i++) await f.api('GET', '/v1/catalog?query=steam', { cred: null })
    expect(f.calls['bitrefill:product']).toBe(2)
    at(clock + 6 * 60_000)
    f.store.data.set('pcat-rate:' + new Date(Date.now()).toISOString().slice(0, 10), 500)
    const before = f.fetches()
    for (let i = 0; i < 5; i++) expect((await f.api('GET', '/v1/catalog?query=netflix', { cred: null })).status).toBe(200)
    expect(f.fetches()).toBe(before)
  })
})

describe.each(BRANDS)('purchase lifecycle: $product', (b) => {
  it('quote -> order -> payin -> payout started -> payout completed -> supplier paid -> delivered -> ready_to_claim, four stages separately; claim once', async () => {
    const f = await fixture()
    await f.bind()
    const pk = await newPasskey()
    f.landing.signers.set(b64(pk.id), { key: pk.keys.publicKey, wallet: WALLET })
    const { q, o } = await buy(f, b)
    const face = Number(b.face), supplier = (face + 0.5).toString()
    expect(q).toMatchObject({ status: 'payable', face: { amount: b.face, currency: 'USD' }, supplier: { amount: supplier, currency: 'USDC' }, service_fee: { bps: 0, currency: 'USDC' }, source: { chainId: '8453', tokenSymbol: 'USDC' } })
    // Bitrefill funder fee is 0 since 2026-12-15 (BITREFILL_FEE_BPS = 0).
    const inv = parseUsdcAtomic(supplier), fee = computeServiceFeeAtomic(inv, 0)
    expect(fee).toBe(0n)
    expect(q.service_fee.amount).toBe('0')
    expect(q.total.amount).toBe(formatUsdcAtomic(inv + fee))
    expect(f.calls['bitrefill:invoice']).toBe(1)
    const row = f.rowOf(o.order_id)
    expect(row).toMatchObject({ appId: 'merchant_openrouter', destination: { receiverAddress: T3B, chainId: '8453', amount: q.total.amount } })
    expect(o).toMatchObject({ payment_status: 'awaiting_funds', fulfillment_status: 'pending', payout: { status: 'none' }, supplier_settlement: { status: 'none' } })
    expect(o.next_action).toMatchObject({ type: 'pay', payment: { rozoPaymentId: row.id, chainId: '8453', tokenSymbol: 'USDC', tokenAddress: BASE_USDC, amount: row.source.amount, receiverAddress: DEPOSIT_BASE } })
    expect(JSON.stringify(o).toLowerCase()).not.toContain(SINK.toLowerCase())
    expect(JSON.stringify(o).toLowerCase()).not.toContain(T3B.toLowerCase())

    payin(row); step()
    let v = (await f.api('GET', '/v1/orders/' + o.order_id)).json
    expect(v).toMatchObject({ payment_status: 'received', payout: { status: 'none' }, supplier_settlement: { status: 'none' }, fulfillment_status: 'processing', next_action: { type: 'wait' } })
    row.status = 'payment_payout_started'; step()
    v = (await f.api('GET', '/v1/orders/' + o.order_id)).json
    expect(v.payout).toEqual({ status: 'started' })
    payoutCompleted(row); step()
    v = (await f.api('GET', '/v1/orders/' + o.order_id)).json
    expect(v).toMatchObject({ payout: { status: 'completed', tx_hash: '0x' + '1'.repeat(64) }, supplier_settlement: { status: 'none' }, fulfillment_status: 'processing' })

    // Rozo webhook -> funder settle: managed invoice admitted by the ledger (no env allowlist).
    expect(f.env.BITREFILL_FUNDER_ALLOWED_INVOICES).toBeUndefined()
    const settled = await f.webhook(row)
    expect(settled.status ?? settled.result?.status ?? JSON.stringify(settled)).toBeTruthy()
    expect(f.calls.pay).toBe(1)
    step()
    v = (await f.api('GET', '/v1/orders/' + o.order_id)).json
    // Supplier paid, not delivered yet: processing, no claim action.
    expect(v).toMatchObject({ supplier_settlement: { status: 'paid' }, fulfillment_status: 'processing', next_action: { type: 'wait' } })
    f.bitrefill.delivered.add(f.order(o.order_id).invoice.invoice_id); step()
    v = (await f.api('GET', '/v1/orders/' + o.order_id)).json
    expect(v).toMatchObject({ payment_status: 'received', payout: { status: 'completed' }, supplier_settlement: { status: 'paid' }, fulfillment_status: 'ready_to_claim', next_action: { type: 'open_owner_claim_page', url: CLAIM + '/claim-pk/' + o.order_id } })

    const claimed = await claimCode(f, o.order_id, pk)
    expect(claimed.status).toBe(200)
    expect(claimed.json.code).toBe(FAKE_CODE)
    // The code is only in the claim reveal, never in any order response or log.
    const orderBodies = f.responses.filter(t => !t.includes('"ack_token"'))
    expect(orderBodies.join('\n')).not.toContain(FAKE_CODE)
    expect((await f.api('GET', '/v1/orders')).text).not.toContain(FAKE_CODE)
    expect(logs.join('\n')).not.toContain(FAKE_CODE)
    expect(f.calls['intents:create']).toBe(1)
  })

  it('duplicate webhooks and the cron sweep never pay twice', async () => {
    const f = await fixture()
    await f.bind()
    const { o } = await buy(f, b)
    const row = f.rowOf(o.order_id)
    payin(row); payoutCompleted(row)
    await f.webhook(row); await f.webhook(row); await f.webhook(row)
    await sweepBitrefillFulfillments(f.env, Date.now())
    await f.ledger.alarm()
    await sweepBitrefillFulfillments(f.env, Date.now())
    expect(f.calls.pay).toBe(1)
  })

  it('underpaid and late payins -> review_required, zero pay-invoice calls', async () => {
    const f = await fixture()
    await f.bind()
    const under = await buy(f, b)
    const r1 = f.rowOf(under.o.order_id)
    payin(r1, { received: '1' }); step()
    expect((await f.api('GET', '/v1/orders/' + under.o.order_id)).json).toMatchObject({ payment_status: 'review_required', fulfillment_status: 'review_required', case_reason: 'UNDERPAID', next_action: { type: 'contact_support' } })
    payoutCompleted(r1)
    expect(await f.webhook(r1)).toMatchObject({ deferred: 'managed_not_attested', reason: 'UNDERPAID' })

    await f.bind(SUB2, WALLET2)
    const late = await buy(f, b, { cred: { jws: SUB2 } })
    const r2 = f.rowOf(late.o.order_id), payBy = Date.parse(late.o.next_action.pay_by)
    at(payBy + 60_000)
    payin(r2); payoutCompleted(r2)
    expect(await f.webhook(r2)).toMatchObject({ deferred: 'managed_not_attested', reason: 'LATE_PAYIN' })
    expect((await f.api('GET', '/v1/orders/' + late.o.order_id, { cred: { jws: SUB2 } })).json).toMatchObject({ payment_status: 'review_required', case_reason: 'LATE_PAYIN' })
    await sweepBitrefillFulfillments(f.env, Date.now())
    expect(f.calls.pay ?? 0).toBe(0)
  })

  it('supplier pay timeout -> unknown, no second pay, resolved read-only by the sweep', async () => {
    const f = await fixture()
    await f.bind()
    const { o } = await buy(f, b)
    const row = f.rowOf(o.order_id)
    payin(row); payoutCompleted(row)
    f.pay.mode = 'throw'
    await f.webhook(row)
    expect(f.calls.pay).toBe(1)
    step()
    expect((await f.api('GET', '/v1/orders/' + o.order_id)).json).toMatchObject({ supplier_settlement: { status: 'unknown' }, fulfillment_status: 'processing' })
    await f.webhook(row)
    f.rpc.authUsed = true
    at(clock + 11 * 60_000)
    await sweepBitrefillFulfillments(f.env, Date.now())
    expect(f.calls.pay).toBe(1)
    step()
    expect((await f.api('GET', '/v1/orders/' + o.order_id)).json.supplier_settlement).toEqual({ status: 'paid' })
  })

  it('payer, another buyer and a delegation cannot claim; another buyer gets 404; original buyer re-login restores the order', async () => {
    const f = await fixture()
    await f.bind()
    await f.bind(SUB2, WALLET2)
    const mine = await newPasskey(), theirs = await newPasskey()
    f.landing.signers.set(b64(mine.id), { key: mine.keys.publicKey, wallet: WALLET })
    f.landing.signers.set(b64(theirs.id), { key: theirs.keys.publicKey, wallet: WALLET2 })
    const { o } = await buy(f, b)
    const row = f.rowOf(o.order_id)
    payin(row); payoutCompleted(row); await f.webhook(row)
    f.bitrefill.delivered.add(f.order(o.order_id).invoice.invoice_id)
    await f.ledger.alarm()
    expect(f.order(o.order_id).state).toBe('ready')
    expect((await f.api('GET', '/v1/orders/' + o.order_id, { cred: { jws: SUB2 } })).status).toBe(404)
    expect((await f.api('GET', '/v1/orders', { cred: { jws: SUB2 } })).json.orders).toEqual([])
    // The payer's (or another buyer's) passkey resolves to another wallet.
    expect((await claimCode(f, o.order_id, theirs)).status).toBe(404)
    // A delegation never reaches the claim.
    const d = await f.api('POST', '/v1/buyer/delegations', { body: { label: 'cli' } })
    expect((await f.api('POST', '/v1/orders/' + o.order_id + '/claim', { cred: { dlg: d.json.secret }, body: {} })).status).toBe(404)
    expect((await f.api('POST', '/v1/orders/' + o.order_id + '/claim/challenge', { cred: { dlg: d.json.secret }, body: {} })).status).toBe(404)
    // Re-login: a brand new JWS for the same buyer and wallet.
    const list = await f.api('GET', '/v1/orders')
    expect(list.json.orders.map((x: any) => x.order_id)).toEqual([o.order_id])
    expect(list.json.orders[0].next_action).toEqual({ type: 'open_owner_claim_page', url: CLAIM + '/claim-pk/' + o.order_id })
    expect((await claimCode(f, o.order_id, mine)).json.code).toBe(FAKE_CODE)
  })
})

describe('order confirmation rules', () => {
  it('two allowed sources settle to the same Base USDC funder destination', async () => {
    const f = await fixture()
    await f.bind(); await f.bind(SUB2, WALLET2)
    const a = await buy(f, BRANDS[0], { source: { chainId: '8453', tokenSymbol: 'USDC' } })
    const s = await buy(f, BRANDS[1], { cred: { jws: SUB2 }, source: { chainId: '1500', tokenSymbol: 'USDC' } })
    const ra = f.rowOf(a.o.order_id), rs = f.rowOf(s.o.order_id)
    for (const r of [ra, rs]) expect(r.destination).toMatchObject({ chainId: '8453', tokenSymbol: 'USDC', tokenAddress: BASE_USDC, receiverAddress: T3B })
    expect(s.o.next_action.payment).toMatchObject({ chainId: '1500', tokenSymbol: 'USDC', receiverAddress: DEPOSIT_STELLAR })
    expect(s.o.next_action.payment).not.toHaveProperty('memo')
  })

  it('keeps the memo for connected Stellar wallet orders', async () => {
    const f = await fixture()
    await f.bind()
    const source = { chainId: '1500', tokenSymbol: 'USDC', stellarWallet: true }
    const { o } = await buy(f, BRANDS[0], { source })
    expect(o.next_action.payment).toMatchObject({ stellarWallet: true, memo: '12345678', receiverAddress: DEPOSIT_STELLAR })
  })

  it('waits for a dedicated address on the same order before exposing a QR target', async () => {
    const f = await fixture()
    await f.bind()
    f.intents.dedicated = 'pending'
    f.intents.sourceReceiver = ''
    const { o } = await buy(f, BRANDS[0], { source: { chainId: '1500', tokenSymbol: 'USDC' } })
    expect(o.next_action.type).toBe('wait')
    const src = f.rowOf(o.order_id).source
    src.stellarPayin.status = 'ready'
    src.receiverAddress = DEPOSIT_STELLAR
    step()
    const v = (await f.api('GET', '/v1/orders/' + o.order_id)).json
    expect(v.next_action.payment.receiverAddress).toBe(DEPOSIT_STELLAR)
    expect(v.next_action.payment).not.toHaveProperty('memo')
    expect(f.calls['intents:create']).toBe(1)
  })

  it.each(['legacy', 'memo', 'invalid'])('refuses a %s response to a dedicated request', async mode => {
    const f = await fixture()
    await f.bind()
    f.intents.dedicated = mode
    if (mode === 'invalid') f.intents.sourceReceiver = 'G' + 'D'.repeat(55)
    const { o } = await buy(f, BRANDS[0], { source: { chainId: '1500', tokenSymbol: 'USDC' } })
    expect(o.next_action.payment).toBeUndefined()
  })

  it('keeps the classic quote distinct from a Rozo Wallet contract quote and returns the read-back rail', async () => {
    const f = await fixture()
    await f.bind()
    const source = { chainId: '1500', tokenSymbol: 'USDC' }
    const classic = await f.api('POST', '/v1/quotes', { body: quoteBody(BRANDS[0], source) })
    const contract = { ...source, intent: 'stellar_payin_contracts' }
    const { q, o } = await buy(f, BRANDS[0], { source: contract })
    expect(q.quote_id).not.toBe(classic.json.quote_id)
    expect(o.next_action.payment).toMatchObject({ receiverAddressContract: 'CAQPKW5AUPEA4C7OERZRUCBWT5RZDSETO4PR5REVRC5MT4CF3PBSKXQC', receiverMemoContract: 'memo_1234567890123' })
    const other = { ...contract, chainId: '8453' }
    expect((await f.api('POST', '/v1/quotes', { body: quoteBody(BRANDS[0], other) })).status).toBe(422)
  })

  it('unsupported source and missing fields -> 422 with allowed values', async () => {
    const f = await fixture()
    await f.bind()
    const missing = await f.api('POST', '/v1/quotes', { body: { product_id: 'netflix-usa' } })
    expect(missing).toMatchObject({ status: 422, json: { error: 'INPUT_REQUIRED', fields: ['package_id', 'source'] } })
    for (const source of [{ chainId: '42220', tokenSymbol: 'USDT' }, { chainId: '9000', tokenSymbol: 'BTC' }, { chainId: '8453', tokenSymbol: 'ZEC' }]) {
      const r = await f.api('POST', '/v1/quotes', { body: quoteBody(BRANDS[0], source) })
      expect(r.status).toBe(422)
      expect(r.json.error).toBe('UNSUPPORTED_SOURCE')
      expect(r.json.allowed['8453']).toEqual(['USDC'])
      expect(r.json.allowed['42220']).toBeUndefined()
    }
    const pkg = await f.api('POST', '/v1/quotes', { body: quoteBody(BRANDS[1], undefined, 'steam-usa<&>999') })
    expect(pkg.json).toMatchObject({ error: 'INPUT_REQUIRED', fields: ['package_id'], allowed: { package_id: ['steam-usa<&>20', 'steam-usa<&>30', 'steam-usa<&>50'] } })
    expect(f.calls['bitrefill:invoice'] ?? 0).toBe(0)
  })

  it('concurrent identical quotes share one invoice', async () => {
    const f = await fixture()
    await f.bind()
    const [x, y] = await Promise.all([f.api('POST', '/v1/quotes', { body: quoteBody(BRANDS[0]) }), f.api('POST', '/v1/quotes', { body: quoteBody(BRANDS[0]) })])
    expect(x.json.status).toBe('payable')
    expect(y.json.quote_id).toBe(x.json.quote_id)
    expect(f.calls['bitrefill:invoice']).toBe(1)
  })

  it('double submit through JWS and a delegation at once: exactly one order and one Intents create', async () => {
    const f = await fixture()
    await f.bind()
    const d = (await f.api('POST', '/v1/buyer/delegations', { body: { label: 'mcp' } })).json
    const q = (await f.api('POST', '/v1/quotes', { body: quoteBody(BRANDS[1]) })).json
    const [a, c] = await Promise.all([
      f.api('POST', '/v1/orders', { body: orderBody(q.quote_id), idem: 'web-key-0001' }),
      f.api('POST', '/v1/orders', { cred: { dlg: d.secret }, body: orderBody(q.quote_id), idem: 'cli-key-0001' }),
    ])
    expect([a.status, c.status].sort()).toEqual([200, 201])
    expect(a.json.order_id).toBe(c.json.order_id)
    expect(f.calls['intents:create']).toBe(1)
  })

  it('same key different body 409; different key same confirmation returns the original; changed method on the quote 409; expired quote 409 REQUOTE', async () => {
    const f = await fixture()
    await f.bind()
    const q1 = (await f.api('POST', '/v1/quotes', { body: quoteBody(BRANDS[0]) })).json
    const q2 = (await f.api('POST', '/v1/quotes', { body: quoteBody(BRANDS[1]) })).json
    const first = await f.api('POST', '/v1/orders', { body: orderBody(q1.quote_id), idem: 'same-key-0001' })
    expect(first.status).toBe(201)
    expect((await f.api('POST', '/v1/orders', { body: orderBody(q2.quote_id), idem: 'same-key-0001' })).json.error).toBe('IDEMPOTENCY_CONFLICT')
    const again = await f.api('POST', '/v1/orders', { body: orderBody(q1.quote_id), idem: 'other-key-0001' })
    expect(again).toMatchObject({ status: 200, json: { order_id: first.json.order_id } })
    const changed = await f.api('POST', '/v1/orders', { body: { ...orderBody(q1.quote_id), payment_method: 'card' }, idem: 'other-key-0002' })
    expect(changed).toMatchObject({ status: 409, json: { error: 'QUOTE_ALREADY_ORDERED' } })
    const changedDelivery = await f.api('POST', '/v1/orders', { body: { ...orderBody(q1.quote_id), delivery: { channel: 'email' } }, idem: 'other-key-0003' })
    expect(changedDelivery.status).toBe(409)
    expect(f.calls['intents:create']).toBe(1)
    at(clock + 16 * 60_000)
    const expired = await f.api('POST', '/v1/orders', { body: orderBody(q2.quote_id), idem: 'late-key-0001' })
    expect(expired).toMatchObject({ status: 409, json: { error: 'REQUOTE_REQUIRED' } })
    expect((await f.api('POST', '/v1/orders', { body: orderBody(q2.quote_id) })).json).toMatchObject({ error: 'INPUT_REQUIRED', fields: ['Idempotency-Key'] })
  })

  it('intents create response lost: the claim is kept and the order is recovered read-only, never re-created', async () => {
    const f = await fixture()
    await f.bind()
    f.intents.createMode = 'lost'
    const q = (await f.api('POST', '/v1/quotes', { body: quoteBody(BRANDS[0]) })).json
    const o = await f.api('POST', '/v1/orders', { body: orderBody(q.quote_id), idem: 'lost-key-0001' })
    expect(o.json).toMatchObject({ payment_status: 'awaiting_funds', next_action: { type: 'wait' } })
    f.intents.createMode = 'ok'
    step()
    const v = (await f.api('GET', '/v1/orders/' + o.json.order_id)).json
    expect(v.next_action.type).toBe('pay')
    expect(f.calls['intents:create']).toBe(1)
  })

  it('created order paying another wallet: no payment instructions, review', async () => {
    const f = await fixture()
    await f.bind()
    f.intents.createMode = 'wrongDestination'
    const q = (await f.api('POST', '/v1/quotes', { body: quoteBody(BRANDS[1]) })).json
    const o = await f.api('POST', '/v1/orders', { body: orderBody(q.quote_id), idem: 'wrong-dest-0001' })
    expect(o.json).toMatchObject({ fulfillment_status: 'review_required', case_reason: 'FUNDER_DESTINATION_MISMATCH' })
    expect(o.json.next_action.type).not.toBe('pay')
  })
})

describe('funder-only precheck and managed invoices', () => {
  it('funder send off: indicative quote, 503 PURCHASE_PAUSED order, zero reservations and zero outbound calls', async () => {
    const f = await fixture()
    await f.bind()
    const q = (await f.api('POST', '/v1/quotes', { body: quoteBody(BRANDS[0]) })).json
    expect(q.status).toBe('payable')
    const slots = JSON.stringify(f.store.data.get('pilot-slots'))
    f.env.BITREFILL_FUNDER_SEND_ENABLED = 'false'
    const before = f.fetches()
    const q2 = await f.api('POST', '/v1/quotes', { body: quoteBody(BRANDS[1]) })
    expect(q2.json).toMatchObject({ status: 'indicative', reason: 'purchase_paused', quote_id: null })
    const o = await f.api('POST', '/v1/orders', { body: orderBody(q.quote_id), idem: 'paused-key-0001' })
    expect(o).toMatchObject({ status: 503, json: { error: 'PURCHASE_PAUSED' } })
    expect(f.fetches()).toBe(before)
    expect(JSON.stringify(f.store.data.get('pilot-slots'))).toBe(slots)
    expect([...f.store.data.keys()].some(k => k.startsWith('managed-invoice:'))).toBe(false)
    // Same for the other precheck inputs.
    for (const over of [{ GIFT_NEW_ORDERS_PAUSED: 'true' }, { FUNDER_T3_BACKEND: 'legacy' }, { FUNDER_TIERS_ENABLED: 'false' }]) {
      const g = await fixture(over)
      await g.bind()
      const n = g.fetches()
      expect((await g.api('POST', '/v1/quotes', { body: quoteBody(BRANDS[0]) })).json.status).toBe('indicative')
      expect(g.fetches()).toBe(n)
    }
  })

  it('direct POST to the public create-invoice with a managed invoice id is refused before any reservation or Intents call', async () => {
    const f = await fixture({ BITREFILL_FUNDER_ALLOWED_INVOICES: '*' })
    await f.bind()
    const { o } = await buy(f, BRANDS[0])
    const inv = f.order(o.order_id).invoice
    const cap = JSON.stringify(await readBitrefillCapacityRecord(f.env, 'bitrefill_' + inv.invoice_id))
    const before = { fetch: f.fetches(), create: f.calls['intents:create'] }
    for (const id of [inv.invoice_id, inv.invoice_id.toUpperCase()]) {
      const r = await handleCreateInvoice(new Request(ORIGIN + '/v1/services/rozo-agent-api/create-invoice', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'bitrefill', bitrefill: { invoiceId: id, address: inv.address, amount: inv.amount, expiresAt: inv.expires_at }, source: { chainId: '8453', tokenSymbol: 'USDC' } }),
      }), f.env)
      expect(r.status).toBe(409)
      expect((await r.json() as any).error).toBe('INVOICE_MANAGED')
    }
    expect(f.fetches()).toBe(before.fetch)
    expect(f.calls['intents:create']).toBe(before.create)
    expect(JSON.stringify(await readBitrefillCapacityRecord(f.env, 'bitrefill_' + inv.invoice_id))).toBe(cap)
  })

  it('a legacy pilot order (no settlement field) still settles through the direct path', async () => {
    const f = await fixture()
    await f.bind() // initializes the ledger mode (alarms of an uninitialized ledger do nothing)
    const invoiceId = crypto.randomUUID(), oid = crypto.randomUUID(), payId = crypto.randomUUID(), t = Date.now()
    const invoice = { invoice_id: invoiceId, line_id: 'line-legacy', chain_id: '8453', token_address: BASE_USDC.toLowerCase(), address: SINK, amount: '30.5', expires_at: new Date(t + 3600000).toISOString(), external: true }
    f.bitrefill.invoices.set(invoiceId, { id: invoiceId, orders: [{ id: 'line-legacy', product: { id: 'netflix-usa', currency: 'USD', value: '30' } }], payment: { method: 'usdc_base', currency: 'USDC', amount: '30.5', amount_base: 30500000, decimals: 6, expires_at: invoice.expires_at, status: 'unpaid', address: SINK } })
    const payment = { payment_id: payId, payment_url: ORIGIN + '/v1/gift-cards/pay/x', expires_at: new Date(t + 3000000).toISOString(), chain_id: '8453', token_symbol: 'USDC', total: '30.55', deposit: { chain_id: '8453', token_symbol: 'USDC', address: DEPOSIT_BASE, amount: '30.55' } }
    f.store.data.set('o:' + oid, { pilot: true, order_id: oid, owner: 'legacy-owner', q: { brand: 'NETFLIX', billing_country: 'US', face_currency: 'USD', face_amount: '30', payment_currency: 'USDC', expires_at: new Date(t).toISOString(), payment_methods: [], quote_id: 'q', version: 'v', generation: 'g', product: 'netflix-usa', owner: 'legacy-owner' },
      method: { chain_id: '8453', token_symbol: 'USDC' }, pair: { claim_session: '' }, state: 'awaiting_payment', created: t, changed: t, invoice, payment, selection: { productId: 'netflix-usa', faceValue: '30', faceCurrency: 'USD', packageId: 'netflix-usa<&>30' }, claim_mode: 'passkey', claim_keys: [] })
    f.store.data.set('pilot-orders', [oid]); f.store.data.set('pilot-slots', [oid])
    f.intents.rows.set('bitrefill_' + invoiceId, { id: payId, appId: 'wallet_bitrefillpay', orderId: 'bitrefill_' + invoiceId, status: 'payment_payout_completed',
      source: { chainId: '8453', tokenSymbol: 'USDC', tokenAddress: BASE_USDC, amount: '30.55', amountReceived: '30.55', confirmedAt: new Date(t).toISOString() },
      destination: { chainId: '8453', tokenSymbol: 'USDC', tokenAddress: BASE_USDC, receiverAddress: SINK, amount: '30.5', txHash: '0x' + '1'.repeat(64) } })
    await f.ledger.alarm(); await f.ledger.alarm()
    expect(f.order(oid).state).toBe('supplier_paid')
    expect(f.order(oid).settlement).toBeUndefined()
    // The webhook ignores wallet_bitrefillpay orders: nothing to pay from a funder.
    expect((await f.webhook(f.intents.rows.get('bitrefill_' + invoiceId))).ignored).toBe('bitrefill order settles directly')
    expect(f.calls.pay ?? 0).toBe(0)
    expect(f.calls['intents:create'] ?? 0).toBe(0)
    // Legacy orders are invisible to the purchase API.
    expect((await f.api('GET', '/v1/orders/' + oid)).status).toBe(404)
  })
})

describe('buyer delegations', () => {
  it('create (secret once), list without secrets, use for catalog/quote/order/status, cap 5, revoke and expiry -> 401, scope denial', async () => {
    const f = await fixture()
    await f.bind()
    const c = await f.api('POST', '/v1/buyer/delegations', { body: { label: 'laptop', ttl_days: 30 } })
    expect(c.status).toBe(201)
    expect(c.json.secret).toMatch(/^gb_live_[A-Za-z0-9_-]{43}$/)
    expect(c.json.scopes).toEqual(['catalog', 'quote', 'order:create', 'order:read'])
    expect(JSON.stringify([...f.store.data.values()])).not.toContain(c.json.secret)
    const list = await f.api('GET', '/v1/buyer/delegations')
    expect(list.json.delegations).toHaveLength(1)
    expect(list.text).not.toContain(c.json.secret)
    const dlg = { dlg: c.json.secret }
    expect((await f.api('GET', '/v1/catalog', { cred: dlg })).status).toBe(200)
    const { o } = await buy(f, BRANDS[1], { cred: dlg })
    expect((await f.api('GET', '/v1/orders/' + o.order_id, { cred: dlg })).json.order_id).toBe(o.order_id)
    expect((await f.api('GET', '/v1/orders', { cred: dlg })).json.orders).toHaveLength(1)
    expect((await f.api('GET', '/v1/buyer/delegations')).json.delegations[0].last_used_at).not.toBeNull()
    // Management never with a delegation.
    expect((await f.api('POST', '/v1/buyer/delegations', { cred: dlg, body: {} })).status).toBe(404)
    expect((await f.api('GET', '/v1/buyer/delegations', { cred: dlg })).status).toBe(404)
    // Another buyer's order is not readable with this delegation.
    await f.bind(SUB2, WALLET2)
    const other = await buy(f, BRANDS[0], { cred: { jws: SUB2 } })
    expect((await f.api('GET', '/v1/orders/' + other.o.order_id, { cred: dlg })).status).toBe(404)
    // Cap of 5 active.
    for (let i = 0; i < 4; i++) expect((await f.api('POST', '/v1/buyer/delegations', { body: {} })).status).toBe(201)
    expect((await f.api('POST', '/v1/buyer/delegations', { body: {} })).json.error).toBe('DELEGATION_LIMIT_REACHED')
    // Revoke -> 401.
    expect((await f.api('DELETE', '/v1/buyer/delegations/' + c.json.id)).json.status).toBe('revoked')
    expect((await f.api('GET', '/v1/orders', { cred: dlg })).status).toBe(401)
    expect((await f.api('POST', '/v1/buyer/delegations', { body: {} })).status).toBe(201)
    // Expiry -> 401.
    const short = (await f.api('POST', '/v1/buyer/delegations', { body: { ttl_days: 1 } }))
    expect(short.status).toBe(409)
    const g = await fixture()
    await g.bind()
    expect((await g.api('POST', '/v1/buyer/delegations', { body: { ttl_days: 91 } })).json.fields).toEqual(['ttl_days'])
    const e = (await g.api('POST', '/v1/buyer/delegations', { body: { ttl_days: 1 } })).json
    expect((await g.api('GET', '/v1/orders', { cred: { dlg: e.secret } })).status).toBe(200)
    at(clock + 86_400_000 + 1000)
    expect((await g.api('GET', '/v1/orders', { cred: { dlg: e.secret } })).status).toBe(401)
    // Unknown and malformed tokens.
    expect((await g.api('GET', '/v1/orders', { cred: { dlg: 'gb_live_' + 'A'.repeat(43) } })).status).toBe(401)
    // Legacy routes keep refusing Authorization headers.
    const legacy = await giftRoute(new Request(ORIGIN + '/v1/gift-cards/catalog/NETFLIX', { headers: { authorization: 'Bearer ' + e.secret } }), g.env)
    expect(legacy.status).toBe(404)
  })

  it('a delegation is only as eligible as its buyer: wallet removed from the allowlist -> 401 for every delegated call incl. reads and replays; the JWS buyer still reads', async () => {
    const f = await fixture()
    await f.bind()
    const d = (await f.api('POST', '/v1/buyer/delegations', { body: {} })).json
    const q = (await f.api('POST', '/v1/quotes', { cred: { dlg: d.secret }, body: quoteBody(BRANDS[0]) })).json
    const o = await f.api('POST', '/v1/orders', { cred: { dlg: d.secret }, body: orderBody(q.quote_id), idem: 'dlg-replay-0001' })
    expect(o.status).toBe(201)
    f.env.GIFT_PILOT_WALLETS = WALLET2
    for (const [m, p, body, idem] of [['POST', '/v1/quotes', quoteBody(BRANDS[0]), ''], ['GET', '/v1/orders', undefined, ''], ['GET', '/v1/orders/' + o.json.order_id, undefined, ''],
      ['POST', '/v1/orders', orderBody(q.quote_id), 'dlg-replay-0001'], ['GET', '/v1/catalog', undefined, '']] as const)
      expect((await f.api(m, p, { cred: { dlg: d.secret }, body, idem })).status).toBe(401)
    const web = await f.api('GET', '/v1/orders')
    expect(web.status).toBe(200)
    expect(web.json.orders.map((x: any) => x.order_id)).toEqual([o.json.order_id])
  })

  it('index never drops a live credential: 60 create/revoke rotations keep it listed, counted and usable; never more than 5 active', async () => {
    const f = await fixture()
    await f.bind()
    const keep = (await f.api('POST', '/v1/buyer/delegations', { body: { label: 'long-lived' } })).json
    for (let i = 0; i < 60; i++) {
      const c = (await f.api('POST', '/v1/buyer/delegations', { body: { label: 'rot' + i } })).json
      expect((await f.api('DELETE', '/v1/buyer/delegations/' + c.id)).status).toBe(200)
    }
    const list = (await f.api('GET', '/v1/buyer/delegations')).json.delegations
    expect(list.filter((x: any) => x.status === 'active').map((x: any) => x.id)).toEqual([keep.id])
    // 1 active + at most 20 kept history at the last create + the one revoked after it.
    expect(list.length).toBeLessThanOrEqual(22)
    expect((await f.api('GET', '/v1/orders', { cred: { dlg: keep.secret } })).status).toBe(200)
    for (let i = 0; i < 4; i++) expect((await f.api('POST', '/v1/buyer/delegations', { body: {} })).status).toBe(201)
    expect((await f.api('POST', '/v1/buyer/delegations', { body: {} })).json.error).toBe('DELEGATION_LIMIT_REACHED')
    expect((await f.api('GET', '/v1/buyer/delegations')).json.delegations.filter((x: any) => x.status === 'active')).toHaveLength(5)
    // A record no longer tracked by its owner's index never authenticates.
    const owner = [...f.store.data.keys()].find(k => k.startsWith('dlg-owner:'))!
    f.store.data.set(owner, (f.store.data.get(owner) as string[]).filter(x => x !== keep.id))
    expect((await f.api('GET', '/v1/orders', { cred: { dlg: keep.secret } })).status).toBe(401)
  })
})

describe('review fixes', () => {
  it('A1: with BITREFILL_FUNDER_ALLOWED_INVOICES="*", late and underpaid managed orders are never paid; a non-managed allowlisted invoice settles as before', async () => {
    const f = await fixture({ BITREFILL_FUNDER_ALLOWED_INVOICES: '*' })
    await f.bind(); await f.bind(SUB2, WALLET2)
    const under = await buy(f, BRANDS[0])
    const r1 = f.rowOf(under.o.order_id)
    payin(r1, { received: '1' }); payoutCompleted(r1)
    expect(await f.webhook(r1)).toMatchObject({ deferred: 'managed_not_attested', reason: 'UNDERPAID' })
    const late = await buy(f, BRANDS[1], { cred: { jws: SUB2 } })
    const r2 = f.rowOf(late.o.order_id)
    at(Date.parse(late.o.next_action.pay_by) + 60_000)
    payin(r2); payoutCompleted(r2)
    expect(await f.webhook(r2)).toMatchObject({ deferred: 'managed_not_attested', reason: 'LATE_PAYIN' })
    await sweepBitrefillFulfillments(f.env, Date.now())
    expect(f.calls.pay ?? 0).toBe(0)
    expect(logs.join('\n')).toContain('gift ledger did not attest')
    // Non-managed invoice, allowlisted by "*": settles exactly as before.
    const invoiceId = crypto.randomUUID(), facts = { invoiceId, address: SINK, amountAtomic: 40_500_000n, expiresAt: new Date(Date.now() + 40 * 60_000).toISOString(), feeBps: 100, serviceFeeAtomic: 410_000n, callerPaysAtomic: 40_910_000n }
    const row = { id: crypto.randomUUID(), appId: 'merchant_openrouter', orderId: 'bitrefill_' + invoiceId, status: 'payment_payout_completed', source: { chainId: '8453', tokenSymbol: 'USDC', amount: '40.96' },
      destination: { chainId: '8453', receiverAddress: T3B, tokenSymbol: 'USDC', amount: '40.91', txHash: '0x' + '3'.repeat(64) },
      metadata: { provider: 'bitrefill', bitrefill: { v: 1, ...facts, amountAtomic: '40500000', serviceFeeAtomic: '410000', callerPaysAtomic: '40910000', binding: await computeBitrefillBinding(ADMIN, facts) } } }
    f.intents.rows.set(row.orderId, row)
    expect((await f.webhook(row)).status).toBe('paid')
    expect(f.calls.pay).toBe(1)
  })

  it('A1: ledger unreachable while the purchase API is on -> nothing paid, even with "*"', async () => {
    const f = await fixture({ BITREFILL_FUNDER_ALLOWED_INVOICES: '*' })
    await f.bind()
    const { o } = await buy(f, BRANDS[0])
    const row = f.rowOf(o.order_id)
    payin(row); payoutCompleted(row)
    f.env.GIFT_CARDS = { idFromName: () => ({}), get: () => ({ fetch: async () => { throw Error('ledger down') } }) }
    expect((await f.webhook(row)).deferred).toBe('ledger_unavailable')
    await sweepBitrefillFulfillments(f.env, Date.now())
    expect(f.calls.pay ?? 0).toBe(0)
  })

  it('Lightning is offered only while GIFT_LIGHTNING_ENABLED is on, or to a marked page on beta', async () => {
    for (const [level, plain, marked] of [[undefined, 422, 422], ['false', 422, 422], ['beta', 422, 200], ['true', 200, 200]] as const) {
      const f = await fixture({ GIFT_LIGHTNING_ENABLED: level })
      await f.bind()
      const ask = (q: string) => f.api('POST', '/v1/quotes' + q, { body: quoteBody(BRANDS[0], { chainId: 'lightning', tokenSymbol: 'BTC' }) })
      expect([(await ask('')).status, (await ask('?beta=xlm,zec')).status], String(level)).toEqual([plain, marked])
    }
  })

  it('A2: 8- and 18-decimal source amounts: instructions, exact pay, 1-unit underpay, overpay', async () => {
    const f = await fixture({ NATIVE_SOURCES: 'BNB@56' })
    await f.bind()
    const run = async (amount: string, received: string) => {
      f.intents.sourceAmount = amount
      const { o } = await buy(f, BRANDS[1], { source: { chainId: '56', tokenSymbol: 'BNB' } })
      expect(o.next_action).toMatchObject({ type: 'pay', payment: { chainId: '56', tokenSymbol: 'BNB', amount } })
      payin(f.rowOf(o.order_id), { received }); step()
      return (await f.api('GET', '/v1/orders/' + o.order_id)).json
    }
    expect(await run('0.00030123', '0.00030123')).toMatchObject({ payment_status: 'received', paid: { amount: '0.00030123', currency: 'BNB' } })
    expect(await run('0.00030123', '0.00030122')).toMatchObject({ payment_status: 'review_required', case_reason: 'UNDERPAID' })
    expect(await run('0.000301230000000001', '0.000301230000000001')).toMatchObject({ payment_status: 'received', paid: { amount: '0.000301230000000001' } })
    expect(await run('0.000301230000000001', '0.00030123')).toMatchObject({ payment_status: 'review_required', case_reason: 'UNDERPAID' })
    expect(await run('0.000301230000000001', '0.000301230000000002')).toMatchObject({ payment_status: 'received', paid: { amount: '0.000301230000000002' } })
  })

  it('A3: flag off -> public create-invoice makes no ledger call (a throwing ledger stub changes nothing); flag on + ledger failure -> 503, no reservation, no outbound', async () => {
    const create = async (env: any, invoiceId: string) => {
      const r = await handleCreateInvoice(new Request(ORIGIN + '/v1/services/rozo-agent-api/create-invoice', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'bitrefill', bitrefill: { invoiceId, address: SINK, amount: '30.5', expiresAt: new Date(Date.now() + 40 * 60_000).toISOString() }, source: { chainId: '8453', tokenSymbol: 'USDC' } }),
      }), env)
      return { status: r.status, body: await r.json() as any }
    }
    let ledgerCalls = 0
    const throwing = { idFromName: () => { ledgerCalls++; throw Error('ledger down') }, get: () => { ledgerCalls++; throw Error('ledger down') } }
    const off = await fixture({ GIFT_PURCHASE_API_ENABLED: undefined, BITREFILL_FUNDER_ALLOWED_INVOICES: '*' })
    off.env.GIFT_CARDS = throwing
    const a = await create(off.env, crypto.randomUUID())
    const plain = await fixture({ GIFT_PURCHASE_API_ENABLED: undefined, BITREFILL_FUNDER_ALLOWED_INVOICES: '*' })
    delete plain.env.GIFT_CARDS
    const b = await create(plain.env, crypto.randomUUID())
    expect(ledgerCalls).toBe(0)
    expect(a.status).toBe(200)
    expect([a.status, Object.keys(a.body).sort()]).toEqual([b.status, Object.keys(b.body).sort()])
    expect(a.body.model).toBe('funder')
    const on = await fixture({ BITREFILL_FUNDER_ALLOWED_INVOICES: '*' })
    on.env.GIFT_CARDS = throwing
    const before = on.fetches(), id = crypto.randomUUID()
    const c = await create(on.env, id)
    expect(c).toMatchObject({ status: 503, body: { error: 'RETRY_LATER' } })
    expect(on.fetches()).toBe(before)
    expect(await readBitrefillCapacityRecord(on.env, 'bitrefill_' + id)).toBeNull()
  })
})

describe('openapi', () => {
  it('every purchase route has an OpenAPI operation and vice versa', () => {
    const paths = spec.paths as Record<string, Record<string, unknown>>
    const documented = Object.entries(paths)
      .filter(([p]) => /^\/v1\/(catalog|quotes|orders|buyer)/.test(p))
      .flatMap(([p, ops]) => Object.keys(ops).map(m => m + ' ' + p)).sort()
    expect(documented).toEqual(PURCHASE_API_ROUTES.map(([m, p]) => m + ' ' + p).sort())
    expect((spec.components as any).securitySchemes.buyerBearer.scheme).toBe('bearer')
    for (const s of ['CatalogItem', 'CatalogDetail', 'Quote', 'Order', 'NextAction', 'PurchaseError']) expect((spec.components as any).schemas[s]).toBeTruthy()
  })
})

describe('managed marker on the Intents order (re-review)', () => {
  const counting = (answer?: unknown) => {
    const s = { calls: 0 }
    const stub = { idFromName: () => { s.calls++; return {} }, get: () => ({ fetch: async () => { s.calls++; if (answer === undefined) throw Error('ledger down'); return Response.json(answer) } }) }
    return { s, stub }
  }
  const unmanagedRow = async (f: F) => {
    const invoiceId = crypto.randomUUID(), facts = { invoiceId, address: SINK, amountAtomic: 40_500_000n, expiresAt: new Date(Date.now() + 40 * 60_000).toISOString(), feeBps: 100, serviceFeeAtomic: 410_000n, callerPaysAtomic: 40_910_000n }
    const row = { id: crypto.randomUUID(), appId: 'merchant_openrouter', orderId: 'bitrefill_' + invoiceId, status: 'payment_payout_completed', source: { chainId: '8453', tokenSymbol: 'USDC', amount: '40.96' },
      destination: { chainId: '8453', receiverAddress: T3B, tokenSymbol: 'USDC', amount: '40.91', txHash: '0x' + '3'.repeat(64) },
      metadata: { provider: 'bitrefill', bitrefill: { v: 1, ...facts, amountAtomic: '40500000', serviceFeeAtomic: '410000', callerPaysAtomic: '40910000', binding: await computeBitrefillBinding(ADMIN, facts) } } }
    f.intents.rows.set(row.orderId, row)
    return row
  }

  it('(d) the ledger create puts gift_managed next to (not inside) metadata.bitrefill; the managed happy path pays once', async () => {
    const f = await fixture()
    await f.bind()
    const { o } = await buy(f, BRANDS[0])
    const row = f.rowOf(o.order_id)
    expect(row.metadata.gift_managed).toEqual({ v: 1, order_id: o.order_id })
    expect(Object.keys(row.metadata.bitrefill).sort()).toEqual(['address', 'amountAtomic', 'binding', 'callerPaysAtomic', 'expiresAt', 'feeBps', 'invoiceId', 'serviceFeeAtomic', 'v'])
    const { binding, ...facts } = row.metadata.bitrefill
    expect(await computeBitrefillBinding(ADMIN, { ...facts, amountAtomic: BigInt(facts.amountAtomic), serviceFeeAtomic: BigInt(facts.serviceFeeAtomic), callerPaysAtomic: BigInt(facts.callerPaysAtomic) })).toBe(binding)
    payin(row); payoutCompleted(row)
    await f.webhook(row); await f.webhook(row)
    expect(f.calls.pay).toBe(1)
  })

  it('(a) flag OFF + allowlist "*": a frozen managed order is never paid, ledger down or up', async () => {
    const f = await fixture()
    await f.bind()
    const { o } = await buy(f, BRANDS[1])
    const row = f.rowOf(o.order_id)
    payin(row, { received: '1' }); step()
    expect((await f.api('GET', '/v1/orders/' + o.order_id)).json.case_reason).toBe('UNDERPAID')
    payoutCompleted(row)
    f.env.GIFT_PURCHASE_API_ENABLED = undefined
    f.env.BITREFILL_FUNDER_ALLOWED_INVOICES = '*'
    const ledger = f.env.GIFT_CARDS
    f.env.GIFT_CARDS = counting().stub
    expect((await f.webhook(row)).deferred).toBe('ledger_unavailable')
    await sweepBitrefillFulfillments(f.env, Date.now())
    f.env.GIFT_CARDS = ledger
    expect(await f.webhook(row)).toMatchObject({ deferred: 'managed_not_attested', reason: 'UNDERPAID' })
    await sweepBitrefillFulfillments(f.env, Date.now())
    expect(f.calls.pay ?? 0).toBe(0)
  })

  it('(b) flag OFF + unmarked allowlisted invoice settles as on main with zero ledger calls', async () => {
    const f = await fixture({ GIFT_PURCHASE_API_ENABLED: undefined, BITREFILL_FUNDER_ALLOWED_INVOICES: '*' })
    const c = counting()
    f.env.GIFT_CARDS = c.stub
    const row = await unmanagedRow(f)
    expect((await f.webhook(row)).status).toBe('paid')
    await sweepBitrefillFulfillments(f.env, Date.now())
    expect(f.calls.pay).toBe(1)
    expect(c.s.calls).toBe(0)
  })

  it('(c) flag OFF + empty allowlist + unmarked invoice: refused as on main even if a ledger would say permitted; no ledger call', async () => {
    const f = await fixture({ GIFT_PURCHASE_API_ENABLED: undefined })
    const c = counting({ managed: true, permitted: true })
    f.env.GIFT_CARDS = c.stub
    const row = await unmanagedRow(f)
    expect((await f.webhook(row)).deferred).toBe('invoice_not_allowlisted')
    await sweepBitrefillFulfillments(f.env, Date.now())
    expect(f.calls.pay ?? 0).toBe(0)
    expect(c.s.calls).toBe(0)
  })

  it('(e) the public create-invoice never carries a caller-supplied gift_managed marker', async () => {
    const f = await fixture({ BITREFILL_FUNDER_ALLOWED_INVOICES: '*' })
    const id = crypto.randomUUID(), fake = { v: 1, order_id: crypto.randomUUID() }
    const r = await handleCreateInvoice(new Request(ORIGIN + '/v1/services/rozo-agent-api/create-invoice', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'bitrefill', bitrefill: { invoiceId: id, address: SINK, amount: '30.5', expiresAt: new Date(Date.now() + 40 * 60_000).toISOString(), gift_managed: fake, metadata: { gift_managed: fake } },
        source: { chainId: '8453', tokenSymbol: 'USDC' }, metadata: { gift_managed: fake }, gift_managed: fake, attribution: { metadata: { gift_managed: fake } }, client: 'gift_managed' }),
    }), f.env)
    expect(r.status).toBe(200)
    const created = f.intents.rows.get('bitrefill_' + id)
    expect(created.metadata.gift_managed).toBeUndefined()
    expect(JSON.stringify(created.metadata)).not.toContain(fake.order_id)
    expect(created.metadata.bitrefill.invoiceId).toBe(id)
  })

  it('send switch off at payout time: once on, the sweep re-drives a managed order through the attestation and pays once; an unmarked non-allowlisted one stays refused', async () => {
    const f = await fixture()
    await f.bind()
    const { o } = await buy(f, BRANDS[0])
    const row = f.rowOf(o.order_id)
    payin(row); payoutCompleted(row)
    f.env.BITREFILL_FUNDER_SEND_ENABLED = 'false'
    const plain = await unmanagedRow(f)
    for (const r of [row, plain]) expect((await f.webhook(r)).deferred).toBe('funder_send_disabled')
    await sweepBitrefillFulfillments(f.env, Date.now())
    expect(f.calls.pay ?? 0).toBe(0)
    const rec = (r: any) => JSON.parse(f.kv._store.get('invoice-fulfillment:' + r.orderId)!)
    expect(rec(row).giftManagedUnknown).toBe(true)
    f.env.BITREFILL_FUNDER_SEND_ENABLED = 'true'
    expect(f.env.BITREFILL_FUNDER_ALLOWED_INVOICES).toBeUndefined()
    for (let i = 0; i < 3; i++) { at(clock + 3 * 60_000); await sweepBitrefillFulfillments(f.env, Date.now()) }
    expect(f.calls.pay).toBe(1)
    expect(rec(row)).toMatchObject({ status: 'paid', giftManaged: true })
    // The unmarked, non-allowlisted invoice: re-run once through the normal decision, refused, flag cleared, no more re-drives.
    expect(rec(plain).status).not.toBe('paid')
    expect(rec(plain).giftManagedUnknown).toBeUndefined()
    expect(rec(plain).bitrefillRedrives).toBe(1)
    expect(rec(plain).events.some((e: any) => e.kind === 'bitrefill_invoice_not_allowlisted')).toBe(true)
  })

  it('(4) recovery read with a marker naming another ledger order -> review, no payment instructions', async () => {
    const f = await fixture()
    await f.bind()
    f.intents.createMode = 'lost'
    const q = (await f.api('POST', '/v1/quotes', { body: quoteBody(BRANDS[0]) })).json
    const o = (await f.api('POST', '/v1/orders', { body: orderBody(q.quote_id), idem: 'marker-key-0001' })).json
    f.rowOf(o.order_id).metadata.gift_managed = { v: 1, order_id: crypto.randomUUID() }
    step()
    const v = (await f.api('GET', '/v1/orders/' + o.order_id)).json
    expect(v).toMatchObject({ fulfillment_status: 'review_required', case_reason: 'GIFT_MARKER_MISMATCH' })
    expect(v.next_action.type).not.toBe('pay')
  })
})

describe('Bitrefill fee 0 since 2026-12-15, legacy 1% orders keep working', () => {
  const b = BRANDS[0]
  /** Rewrite a just-created order and its Intents row as if both were frozen at feeBps before the deploy. */
  async function freezeAs(f: F, orderId: string, feeBps: number) {
    const o = f.order(orderId), row = f.rowOf(orderId)
    const inv = parseUsdcAtomic(o.invoice.amount)
    const fee = computeServiceFeeAtomic(inv, feeBps)
    const total = formatUsdcAtomic(inv + fee)
    f.store.data.set('o:' + orderId, { ...o, pricing: { supplier: o.pricing.supplier, fee: formatUsdcAtomic(fee), fee_bps: feeBps, total } })
    row.metadata.bitrefill = await bitrefillMetadataBlock(ADMIN, {
      invoiceId: o.invoice.invoice_id, address: o.invoice.address, amountAtomic: inv, expiresAt: row.metadata.bitrefill.expiresAt,
      feeBps, serviceFeeAtomic: fee, callerPaysAtomic: inv + fee,
    })
    row.destination.amount = total
    return { inv, fee, total }
  }

  it('a new quote and order carry fee 0: total equals the supplier invoice', async () => {
    const f = await fixture()
    await f.bind()
    const { q, o } = await buy(f, b)
    expect(q.service_fee).toEqual({ amount: '0', currency: 'USDC', bps: 0 })
    expect(q.total.amount).toBe(q.supplier.amount)
    expect(o.service_fee).toEqual({ amount: '0', currency: 'USDC', bps: 0 })
    const row = f.rowOf(o.order_id)
    expect(row.metadata.bitrefill.feeBps).toBe(0)
    expect(row.destination.amount).toBe(q.supplier.amount)
  })

  it('a legacy order frozen at 100 bps is still verified, paid out and settled at its frozen price', async () => {
    const f = await fixture()
    await f.bind()
    const { o } = await buy(f, b)
    const { inv, fee } = await freezeAs(f, o.order_id, 100)
    expect(fee).toBeGreaterThan(0n)
    const row = f.rowOf(o.order_id)
    payin(row); step()
    let v = (await f.api('GET', '/v1/orders/' + o.order_id)).json
    expect(v).toMatchObject({ payment_status: 'received', service_fee: { bps: 100, amount: formatUsdcAtomic(fee) } })
    payoutCompleted(row); step()
    await f.webhook(row)
    expect(f.calls.pay).toBe(1)
    // The funder pays Bitrefill the invoice amount only.
    expect(f.rpc.amount).toBe(inv)
  })

  it('a frozen fee outside {0, 100} is refused (fail closed): manual review, no payment', async () => {
    const f = await fixture()
    await f.bind()
    const { o } = await buy(f, b)
    await freezeAs(f, o.order_id, 50)
    const row = f.rowOf(o.order_id)
    payin(row); step()
    await f.api('GET', '/v1/orders/' + o.order_id)
    expect(f.order(o.order_id)).toMatchObject({ state: 'manual_review', case_reason: 'PAYIN_EVIDENCE_MISMATCH' })
    payoutCompleted(row)
    await f.webhook(row)
    expect(f.calls.pay ?? 0).toBe(0)
  })

  it('an order quoted at one fee but frozen at another is refused', async () => {
    const f = await fixture()
    await f.bind()
    const { o } = await buy(f, b)
    await freezeAs(f, o.order_id, 100)
    // The order still says 0 bps but the Intents row is frozen at 100.
    const cur = f.order(o.order_id)
    f.store.data.set('o:' + o.order_id, { ...cur, pricing: { ...cur.pricing, fee_bps: 0 } })
    payin(f.rowOf(o.order_id)); step()
    await f.api('GET', '/v1/orders/' + o.order_id)
    expect(f.order(o.order_id)).toMatchObject({ state: 'manual_review', case_reason: 'PAYIN_EVIDENCE_MISMATCH' })
  })

  it('a live 1% quote from before the change is not ordered and not reused: requote, then a fee 0 quote', async () => {
    const f = await fixture()
    await f.bind()
    const q = await f.api('POST', '/v1/quotes', { body: quoteBody(b) })
    expect(q.json.service_fee.bps).toBe(0)
    const stored = f.store.data.get('pq:' + q.json.quote_id) as any
    const inv = parseUsdcAtomic(stored.pricing.supplier), fee = computeServiceFeeAtomic(inv, 100)
    f.store.data.set('pq:' + q.json.quote_id, { ...stored, pricing: { ...stored.pricing, fee: formatUsdcAtomic(fee), fee_bps: 100, total: formatUsdcAtomic(inv + fee) } })
    const o = await f.api('POST', '/v1/orders', { body: orderBody(q.json.quote_id), idem: 'idem-' + crypto.randomUUID() })
    expect(o.status).toBe(409)
    expect(o.json).toMatchObject({ error: 'REQUOTE_REQUIRED', reason: 'pricing_changed' })
    expect(f.calls['intents:create'] ?? 0).toBe(0)
    const again = await f.api('POST', '/v1/quotes', { body: quoteBody(b) })
    expect(again.json.quote_id).not.toBe(q.json.quote_id)
    expect(again.json.service_fee).toEqual({ amount: '0', currency: 'USDC', bps: 0 })
    const ok = await f.api('POST', '/v1/orders', { body: orderBody(again.json.quote_id), idem: 'idem-' + crypto.randomUUID() })
    expect(ok.status).toBe(201)
  })
})

describe('regional Bitrefill whitelist pilot', () => {
  const grab = ['GRABFOOD', 'TH', 'THB', 'grabfood-thailand']
  it('limits OpenAI to the US SKU in USD and requires explicit configuration', () => {
    const accept = (row: string[]) => approvedCatalogProducts(JSON.stringify([row]))
    expect(accept(['OPENAI','US','USD','openai-usa'])?.[0].brand).toBe('OPENAI')
    expect(accept(['OPENAI','GB','USD','openai-usa'])).toBeNull()
    expect(accept(['OPENAI','US','EUR','openai-usa'])).toBeNull()
    expect(accept(['OPENAI','US','USD','other-usa'])).toBeNull()
  })
  it('accepts the live OpenAI product names and refuses other countries or prefixes', () => {
    const p = approvedCatalogProducts(JSON.stringify([['OPENAI', 'US', 'USD', 'openai-usa']]))![0]
    const product = (name: string) => ({ data: { id: 'openai-usa', name, currency: 'USD', country_code: 'US', in_stock: true, recipient_type: 'none', type: 'gift_card',
      packages: [{ id: 'openai-usa<&>20', value: 20 }] } })
    for (const ok of ['OpenAI ChatGPT USA', 'OpenAI', 'OpenAI ChatGPT', 'OpenAI ChatGPT US', 'OpenAI Gift Card', 'openai chatgpt usa'])
      expect(parseProductPackages(product(ok), p).status, ok).toBe('available')
    for (const bad of ['OpenAI ChatGPT Brazil', 'NotOpenAI', 'OpenAI ChatGPT USA Plus', 'Fake OpenAI ChatGPT USA', 'OpenAI USAX', 'OpenAIUSA'])
      expect(() => parseProductPackages(product(bad), p), bad).toThrow()
  })
  it('a refused detail records which check failed as a fixed reason code, never the body', async () => {
    const p = approvedCatalogProducts(JSON.stringify([['OPENAI', 'US', 'USD', 'openai-usa']]))![0]
    const good = { id: 'openai-usa', name: 'OpenAI ChatGPT USA', currency: 'USD', country_code: 'US', in_stock: true, recipient_type: 'none', type: 'gift_card', packages: [{ id: 'openai-usa<&>20', value: 20 }] }
    const reason = (data: unknown) => { const d: DetailDiag = {}; try { parseProductPackages({ data }, p, true, d) } catch { /* refused */ } return d.reason }
    expect(reason(good)).toBeUndefined()
    expect(reason({ ...good, id: 'openai-us' })).toBe('id')
    expect(reason({ ...good, country_code: 'GB' })).toBe('country')
    expect(reason({ ...good, country: 'us' })).toBe('country_conflict')
    expect(reason({ ...good, currency: 'EUR' })).toBe('currency')
    expect(reason({ ...good, in_stock: undefined })).toBe('in_stock_type')
    expect(reason({ ...good, recipient_type: 'email' })).toBe('recipient_type')
    expect(reason({ ...good, type: 'topup' })).toBe('type')
    expect(reason({ ...good, name: 'OpenAI ChatGPT Brazil' })).toBe('name')
    expect(reason({ ...good, packages: [{ id: 'x', value: '20.001' }] })).toBe('package_value')
    expect(reason({ ...good, packages: [{ value: 20 }] })).toBe('package_id')
    expect(reason({ ...good, packages: undefined, range: { min: 15, max: 250, step: 0.03 } })).toBe('range_grid')
    expect(reason({ ...good, packages: undefined })).toBe('no_denomination')
    const read = async (res: Response | Error) => { const d: DetailDiag = {}; await readBitrefillProductJson('k', 'openai-usa', (async () => { if (res instanceof Error) throw res; return res }) as typeof fetch, d).catch(() => {}); return d.reason }
    expect(await read(new Response('secret', { status: 403 }))).toBe('http_403')
    expect(await read(new Response('', { status: 502 }))).toBe('http_502')
    expect(await read(new Response('', { status: 404 }))).toBe('http_404')
    expect(await read(new Response('', { status: 429 }))).toBe('http_429')
    expect(await read(new Error('net with key k'))).toBe('transport')
    expect(await read(new Response('not json'))).toBe('json')
    expect(await read(new Response('x'.repeat(256 * 1024 + 1)))).toBe('too_large')
    await expect(readBitrefillProductJson('k', 'openai-usa', (async () => { throw new Error('net with key k') }) as typeof fetch)).rejects.toThrow('provider catalog unavailable')
  })
  it('OpenAI offers only fixed packages, never the custom amount range', () => {
    const p = approvedCatalogProducts(JSON.stringify([['OPENAI', 'US', 'USD', 'openai-usa']]))![0]
    const detail = parseProductPackages({ data: { id: 'openai-usa', name: 'OpenAI ChatGPT USA', currency: 'USD', country_code: 'US', in_stock: true, recipient_type: 'none', type: 'gift_card',
      packages: OPENAI_USA.packages.map(([id, value]) => ({ id, value })), range: { min: 15, max: 250, step: 0.01 } } }, p)
    expect(detail.packages.map(x => x.face_amount)).toEqual(['20', '40', '60', '80', '100', '120', '140', '160', '180', '200', '220', '240'])
    expect(detail.packages.every(x => x.package_id === 'openai-usa<&>' + x.face_amount)).toBe(true)
  })
  it('production-like OpenAI config: public buyer sees 20..120 under the 120 face cap, larger packages refused, order at fee 0', async () => {
    const f = await fixture({ GIFT_PILOT_MAX_FACE_USD: '120', GIFT_PUBLIC_ORDERS_ENABLED: 'true',
      GIFT_OPENAI_US_APPROVED: 'true', GIFT_PURCHASE_PRODUCTS: 'netflix-usa,steam-usa,openai-usa',
      GIFT_BITREFILL_PRODUCTS_JSON: JSON.stringify([['NETFLIX', 'US', 'USD', 'netflix-usa'], ['STEAM', 'US', 'USD', 'steam-usa'], ['OPENAI', 'US', 'USD', 'openai-usa']]) })
    await f.bind()
    const catalog = await f.api('GET', '/v1/catalog/openai-usa')
    expect(catalog.status).toBe(200)
    expect(catalog.json).toMatchObject({ product_id: 'openai-usa', brand: 'OpenAI (US only)', country: 'US', face_currency: 'USD', inventory_status: 'available', purchase_status: 'buyable' })
    expect(catalog.json.purchase_schema.properties.package_id.enum).toEqual([20, 40, 60, 80, 100, 120].map(v => 'openai-usa<&>' + v))
    expect(catalog.json.packages.map((x: { face_amount: string }) => x.face_amount)).toEqual(['20', '40', '60', '80', '100', '120'])
    const over = await f.api('POST', '/v1/quotes', { body: quoteBody(OPENAI_USA, undefined, 'openai-usa<&>140') })
    expect(over.status).toBe(422)
    expect(f.calls['bitrefill:invoice'] ?? 0).toBe(0)
    const { q, o } = await buy(f, { ...OPENAI_USA, pick: 'openai-usa<&>120', face: '120' })
    expect(q).toMatchObject({ face: { amount: '120', currency: 'USD' }, supplier: { amount: '120' }, service_fee: { amount: '0', bps: 0 }, total: { amount: '120' } })
    expect(o.brand).toBe('OpenAI (US only)')
    expect(f.rowOf(o.order_id).metadata.bitrefill.feeBps).toBe(0)
  })
  const choices = [grab, ['STEAM', 'VN', 'VND', 'steam-vietnam'], ['NETFLIX', 'EU', 'EUR', 'netflix-eu']]
  it('accepts the provider region tuples and rejects unsupported regions, currencies and Grab products', () => {
    expect(approvedCatalogProducts(JSON.stringify(choices))?.length).toBe(3)
    for (const invalid of [
      ['GRABFOOD', 'TH', 'THB', 'grabmart-thailand'],
      ['GRABFOOD', 'VN', 'VND', 'grabfood-thailand'],
      ['STEAM', 'VN', 'USD', 'steam-vietnam'],
      ['NETFLIX', 'EU', 'GBP', 'netflix-eu'],
    ]) expect(approvedCatalogProducts(JSON.stringify([...choices, invalid]))).toBeNull()
  })
  it.each([['120', 'payable'], ['4', 'indicative']])('uses the supplier USDC amount for a cached VND package (cap %s)', async (cap, status) => {
    const f = await fixture({ GIFT_PILOT_MAX_FACE_USD: cap, GIFT_PURCHASE_PRODUCTS: VIETNAM.product,
      GIFT_BITREFILL_PRODUCTS_JSON: JSON.stringify(choices) })
    await f.bind()
    const catalog = await f.api('GET', '/v1/catalog/' + VIETNAM.product)
    expect(catalog.json.packages[0].face_amount).toBe('100000')
    const q = await f.api('POST', '/v1/quotes', { body: quoteBody(VIETNAM) })
    expect(q.json).toMatchObject({ status, face: { amount: '100000', currency: 'VND' } })
    if (status === 'indicative') expect(q.json.reason).toBe('limit_exceeded')
    else expect(q.json.supplier).toEqual({ amount: '4.25', currency: 'USDC' })
  })
  it('offers only the 50 THB GrabFood package and requires the exact provider identity', () => {
    const p = approvedCatalogProducts(JSON.stringify([grab]))![0]
    const product = { id: p.product_id, name: 'GrabFood Thailand', currency: 'THB', country_code: 'TH', in_stock: true, recipient_type: 'none',
      packages: [50, 100].map(value => ({ value, id: 'grabfood-thailand<&>' + value })).concat([{ value: 50, id: 'another-package' }]) }
    expect(parseProductPackages({ data: product }, p).packages).toEqual([{ package_id: 'grabfood-thailand<&>50', face_amount: '50' }])
    expect(() => parseProductPackages({ data: { ...product, name: 'GrabMart Thailand' } }, p)).toThrow()
  })
})

describe('guest pilot ownership', () => {
  const alice = { guest: 'gift_guest_7aaa954d-096d-41ce-8ab9-c262997bd684' }
  const bob = { guest: 'gift_guest_49ead8a1-857d-45de-8767-34979a50ac3a' }
  it('admits new guest browsers only after the switch, preserving ownership after rollback', async () => {
    const f = await fixture({ GIFT_PUBLIC_ORDERS_ENABLED: 'true', GIFT_PILOT_MAX_ORDERS: '1' })
    const { o } = await buy(f, BRANDS[0], { cred: alice })
    const other = await buy(f, BRANDS[0], { cred: bob })
    expect(other.o.order_id).not.toBe(o.order_id)
    expect((await f.api('GET', '/v1/orders/' + o.order_id, { cred: bob })).status).toBe(404)
    f.env.GIFT_PUBLIC_ORDERS_ENABLED = 'false'
    expect((await f.api('GET', '/v1/orders/' + o.order_id, { cred: alice })).status).toBe(200)
    expect((await f.api('POST', '/v1/quotes', { cred: alice, body: quoteBody(BRANDS[1]) })).status).toBe(404)
  })

  it('opens v1 buying to a verified non-pilot wallet, with owner-only claim and no delegation privileges', async () => {
    const f = await fixture({ GIFT_PUBLIC_ORDERS_ENABLED: 'true', GIFT_PILOT_WALLETS: WALLET2 })
    expect((await f.api('GET', '/v1/catalog')).status).toBe(404)
    const ref = await f.bind()
    const { o } = await buy(f, BRANDS[0], { source: { chainId: '1500', tokenSymbol: 'USDC' } })
    expect(o.next_action.payment.chainId).toBe('1500')
    expect((await f.api('POST', '/v1/buyer/delegations', { body: { label: 'cli' } })).status).toBe(404)
    f.authority.active.delete(JSON.stringify(ref))
    expect((await f.api('POST', '/v1/quotes', { body: quoteBody(BRANDS[1]) })).status).toBe(404)
    f.authority.active.add(JSON.stringify(ref))
    f.env.GIFT_PILOT_PASSKEY_CLAIM_ENABLED = 'false'
    expect((await f.api('GET', '/v1/catalog')).status).toBe(404)
    f.env.GIFT_PILOT_PASSKEY_CLAIM_ENABLED = 'true'
    f.env.GIFT_PUBLIC_ORDERS_ENABLED = 'false'
    expect((await f.api('POST', '/v1/quotes', { body: quoteBody(BRANDS[1]) })).status).toBe(404)
    expect((await f.api('GET', '/v1/orders/' + o.order_id)).status).toBe(200)
    const row = f.rowOf(o.order_id)
    payin(row); payoutCompleted(row); await f.webhook(row)
    f.bitrefill.delivered.add(f.order(o.order_id).invoice.invoice_id)
    await f.ledger.alarm()
    const owner = await newPasskey(), other = await newPasskey()
    f.landing.signers.set(b64(owner.id), { key: owner.keys.publicKey, wallet: WALLET })
    f.landing.signers.set(b64(other.id), { key: other.keys.publicKey, wallet: WALLET2 })
    expect((await claimCode(f, o.order_id, other)).status).toBe(404)
    expect((await claimCode(f, o.order_id, owner)).json.code).toBe(FAKE_CODE)
  })

  it('counts existing same-day orders, enforces the last site slot atomically, and rolls at midnight UTC', async () => {
    const f = await fixture({ GIFT_PUBLIC_ORDERS_ENABLED: 'true' })
    for (let i = 0; i < 99; i++) await f.store.put('o:historical' + i, { owner: 'customer-' + i, created: clock })
    const create = async (cred: typeof alice) => {
      const q = await f.api('POST', '/v1/quotes', { cred, body: quoteBody(BRANDS[0]) })
      return () => f.api('POST', '/v1/orders', { cred, body: orderBody(q.json.quote_id), idem: 'public-site-key' })
    }
    const a = await create(alice), b = await create(bob)
    const results = await Promise.all([a(), b()])
    expect(results.map(r => r.status).sort()).toEqual([201, 409])
    expect(results.find(r => r.status === 409)?.json.error).toBe('ORDER_LIMIT_REACHED')
    const winner = results[0].status === 201 ? a : b
    expect((await winner()).status).toBe(200)
    at(Date.parse(new Date(clock).toISOString().slice(0, 10) + 'T00:00:00Z') + 86_400_000)
    expect((await buy(f, BRANDS[0], { cred: bob })).o.next_action.type).toBe('pay')
  })

  it('limits each owner to ten orders per UTC day, even after pilot rollback/re-enable', async () => {
    const f = await fixture({ GIFT_PUBLIC_ORDERS_ENABLED: 'true' })
    const { o } = await buy(f, BRANDS[0], { cred: alice })
    const counts = await f.store.get('gift-order-counts-v1') as { total: number; buyers: Record<string, number> }
    counts.total = 9
    counts.buyers[f.order(o.order_id).owner] = 9
    await f.store.put('gift-order-counts-v1', counts)
    f.env.GIFT_PUBLIC_ORDERS_ENABLED = 'false'
    f.env.GIFT_PILOT_GUEST_DIGESTS = await hash(alice.guest)
    await buy(f, BRANDS[1], { cred: alice })
    f.env.GIFT_PUBLIC_ORDERS_ENABLED = 'true'
    const q = await f.api('POST', '/v1/quotes', { cred: alice, body: quoteBody(BRANDS[0]) })
    expect(q.json).toMatchObject({ status: 'indicative', reason: 'order_limit_reached' })
    expect((await buy(f, BRANDS[0], { cred: bob })).o.next_action.type).toBe('pay')
  })

  it.each([['USDC', SOLANA_STABLE_MINTS.USDC, 6], ['USDT', SOLANA_STABLE_MINTS.USDT, 6], ['SOL', 'native', 9]] as const)(
    'returns verified decimals for new and existing Solana %s orders', async (symbol, mint, decimals) => {
      const f = await fixture({ GIFT_PUBLIC_ORDERS_ENABLED: 'true', NATIVE_SOURCES: 'SOL@900' })
      f.intents.sourceTokenAddress = mint
      const { o } = await buy(f, BRANDS[0], { cred: alice, source: { chainId: '900', tokenSymbol: symbol } })
      expect(o.next_action.payment).toMatchObject({ tokenAddress: mint, decimals })
      const old = f.order(o.order_id)
      delete old.payment.decimals
      const read = () => f.api('GET', '/v1/orders/' + o.order_id, { cred: alice })
      expect((await read()).json.next_action.payment.decimals).toBe(decimals)
      old.payment.tokenAddress = mint.toUpperCase()
      expect((await read()).json.next_action.type).not.toBe('pay')
    })
  it('requires individual admission, separates issuers, and enforces the same order slots without a wallet', async () => {
    const f = await fixture({ GIFT_PILOT_MAX_ORDERS: '1' })
    expect((await f.api('GET', '/v1/catalog', { cred: alice })).status).toBe(404)
    f.env.GIFT_PILOT_GUEST_DIGESTS = '*'
    expect((await f.api('POST', '/v1/quotes', { cred: alice, body: quoteBody(BRANDS[0]) })).status).toBe(404)
    expect(f.calls['bitrefill:invoice']).toBeUndefined()
    f.env.GIFT_PILOT_GUEST_DIGESTS = await hash(alice.guest)
    expect((await f.api('GET', '/v1/catalog', { cred: { ...alice, wallet: WALLET } })).status).toBe(401)
    expect((await f.api('GET', '/v1/catalog', { cred: { jws: alice.guest, wallet: null } })).status).toBe(404)
    expect((await f.api('GET', '/v1/buyer/delegations', { cred: alice })).status).toBe(404)
    const { o } = await buy(f, BRANDS[0], { cred: alice })
    expect(o.next_action.type).toBe('pay')
    expect(f.order(o.order_id)).toMatchObject({ wallet: '', claim_mode: 'guest' })
    f.env.GIFT_PILOT_GUEST_DIGESTS += ',' + await hash(bob.guest)
    const capped = await f.api('POST', '/v1/quotes', { cred: bob, body: quoteBody(BRANDS[1]) })
    expect(capped.json).toMatchObject({ status: 'indicative', reason: 'order_limit_reached' })
    expect((await f.api('GET', '/v1/orders/' + o.order_id, { cred: bob })).status).toBe(404)
    expect((await f.api('GET', '/v1/orders', { cred: bob })).json.orders).toHaveLength(0)
  })
  it('recovers the owner gift after a dropped reveal, isolates it and erases only on explicit owner ACK', async () => {
    const f = await fixture({ GIFT_PILOT_GUEST_DIGESTS: await hash(alice.guest) })
    const { o } = await buy(f, BRANDS[1], { cred: alice })
    const path = '/v1/orders/' + o.order_id, reveal = path + '/guest-claim', ack = reveal + '/ack'
    expect((await f.api('POST', reveal, { cred: alice, body: {} })).status).toBe(404)
    const row = f.rowOf(o.order_id)
    payin(row); step()
    await f.api('GET', path, { cred: alice })
    payoutCompleted(row); step()
    await f.api('GET', path, { cred: alice })
    await f.webhook(row)
    step()
    await f.api('GET', path, { cred: alice })
    f.bitrefill.delivered.add(f.order(o.order_id).invoice.invoice_id)
    delete f.env.GIFT_PILOT_GUEST_DIGESTS
    step()
    const ready = await f.api('GET', path, { cred: alice })
    expect(ready.json.next_action).toEqual({ type: 'claim_with_guest_session' })
    expect(ready.text).not.toContain(FAKE_CODE)
    for (const cred of [bob, { jws: alice.guest }, null]) {
      expect((await f.api('POST', reveal, { cred, body: {} })).status).toBe(cred ? 404 : 401)
    }
    const first = await f.api('POST', reveal, { cred: alice, body: {} })
    expect(first.headers.get('cache-control')).toBe('private, no-store')
    expect(first.json.code).toBe(FAKE_CODE)
    const again = await f.api('POST', reveal, { cred: alice, body: {} })
    expect(again.json.code).toBe(FAKE_CODE)
    expect(again.json.ack_token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(again.json.ack_token).not.toBe(first.json.ack_token)
    expect((await f.api('POST', ack, { cred: alice, body: { ack_token: first.json.ack_token } })).status).toBe(404)
    expect((await f.api('POST', ack, { cred: bob, body: { ack_token: again.json.ack_token } })).status).toBe(404)
    for (let i = 0; i < 2; i++) {
      expect((await f.api('POST', ack, { cred: alice, body: { ack_token: again.json.ack_token } })).json).toEqual({ acknowledged: true })
    }
    expect((await f.api('POST', reveal, { cred: alice, body: {} })).status).toBe(404)
    expect(f.order(o.order_id).delivery).toBeUndefined()
    expect(logs.join('\n')).not.toContain(FAKE_CODE)
  })
})

describe('open gift card catalog (GIFT_OPEN_CATALOG_ENABLED)', () => {
  const amazon = (over: Record<string, unknown> = {}) => ({ id: 'amazon-usa', name: 'Amazon.com USA', country_code: 'US', currency: 'USD', recipient_type: 'none', in_stock: true,
    packages: [25, 100, 250, 250.01, 500].map(v => ({ id: 'amazon-usa<&>' + v, value: v })), range: { min: 5, max: 2000, step: 0.01 }, ...over })
  const visa = { id: 'vanilla-visa-usa', name: 'Vanilla Visa USA', country_code: 'US', currency: 'USD', recipient_type: 'none', in_stock: true, packages: [{ id: 'v<&>50', value: 50 }] }
  const hidden = { id: 'prepaid-hidden-usa', name: 'Shop Card USA', country_code: 'US', currency: 'USD', recipient_type: 'none', in_stock: true, packages: [{ id: 'h<&>50', value: 50 }] }
  const phone = { id: 'att-usa', name: 'AT&T Refill', country_code: 'US', currency: 'USD', recipient_type: 'phone_number', in_stock: true, packages: [{ id: 'a<&>10', value: 10 }] }
  const steamAgain = { id: 'steam-usa', name: 'Different Name USA', country_code: 'US', currency: 'USD', recipient_type: 'none', in_stock: true, packages: [{ id: 'steam-usa<&>20', value: 20 }] }
  const zalando = { id: 'zalando-germany', name: 'Zalando Germany', country_code: 'DE', currency: 'EUR', recipient_type: 'none', in_stock: true, packages: [{ id: 'zalando-germany<&>200', value: 200 }] }
  async function open(over: Record<string, unknown> = {}) {
    const f = await fixture({ GIFT_OPEN_CATALOG_ENABLED: 'true', GIFT_PILOT_MAX_FACE_USD: '250', GIFT_PUBLIC_ORDERS_ENABLED: 'true', ...over })
    f.bitrefill.list.US = [amazon(), visa, hidden, phone, steamAgain]
    f.bitrefill.excluded.US = [hidden]
    f.bitrefill.list.DE = [zalando]
    f.bitrefill.dynamic.set('amazon-usa', amazon())
    f.bitrefill.dynamic.set('zalando-germany', zalando)
    await f.bind()
    return f
  }
  const AMAZON: Brand = { product: 'amazon-usa', name: 'Amazon.com USA', packages: [], pick: 'amazon-usa<&>100', face: '100' }

  it('switch off: the catalog is byte for byte today (no list call, new parameters ignored)', async () => {
    const base = await fixture()
    await base.bind()
    const before = (await base.api('GET', '/v1/catalog?country=US')).text
    expect(JSON.parse(before).items).toHaveLength(2)
    for (const off of [undefined, 'false', 'TRUE', '1']) {
      vi.restoreAllMocks()
      const f = await fixture({ GIFT_OPEN_CATALOG_ENABLED: off })
      await f.bind()
      f.bitrefill.list.US = [amazon()]
      expect((await f.api('GET', '/v1/catalog?country=US')).text.replace(/"observed_at":"[^"]*"/g, '')).toBe(before.replace(/"observed_at":"[^"]*"/g, ''))
      const ignored = (await f.api('GET', '/v1/catalog?country=US&q=amazon&limit=1&cursor=5')).json
      expect(Object.keys(ignored)).toEqual(['items'])
      expect(ignored.items.map((x: any) => x.product_id)).toEqual(['netflix-usa', 'steam-usa'])
      expect((await f.api('GET', '/v1/catalog/amazon-usa')).status).toBe(404)
      expect((await f.api('POST', '/v1/quotes', { body: quoteBody(AMAZON) })).status).toBe(422)
      expect(f.calls['bitrefill:list'] ?? 0).toBe(0)
    }
  })

  it('lists pinned first, then sellable dynamic cards; exclusions, recipient products and pinned duplicates are refused', async () => {
    const f = await open()
    const r = await f.api('GET', '/v1/catalog?country=US')
    expect(r.status).toBe(200)
    expect(r.json.items.map((x: any) => x.product_id)).toEqual(['netflix-usa', 'steam-usa', 'amazon-usa'])
    expect(r.json.items[1].brand).toBe('Steam')
    expect(r.json.items[2]).toEqual({ product_id: 'amazon-usa', brand: 'Amazon.com USA', category: 'gift_card', country: 'US', face_currency: 'USD', inventory_status: 'available',
      observed_at: new Date(Date.now()).toISOString(), purchase_status: 'buyable' })
    expect(r.json).toMatchObject({ total: 3, next_cursor: null })
    expect(JSON.stringify(r.json).toLowerCase()).not.toContain('bitrefill')
    // A second read within the TTL is served from cache.
    const calls = f.calls['bitrefill:list']
    await f.api('GET', '/v1/catalog?country=US')
    expect(f.calls['bitrefill:list']).toBe(calls)
    // q, limit and cursor.
    expect((await f.api('GET', '/v1/catalog?country=US&q=amaz')).json.items.map((x: any) => x.product_id)).toEqual(['amazon-usa'])
    const p1 = await f.api('GET', '/v1/catalog?country=US&limit=2')
    expect(p1.json.items).toHaveLength(2)
    expect(p1.json.next_cursor).toBe('2')
    const p2 = await f.api('GET', '/v1/catalog?country=US&limit=2&cursor=2')
    expect(p2.json.items.map((x: any) => x.product_id)).toEqual(['amazon-usa'])
    expect(p2.json.next_cursor).toBeNull()
    // Without a country only pinned products are listed.
    expect((await f.api('GET', '/v1/catalog')).json.items.every((x: any) => x.product_id !== 'amazon-usa')).toBe(true)
    for (const bad of ['country=USA', 'limit=0', 'limit=101', 'cursor=-1', 'q=' + 'a'.repeat(65)])
      expect((await f.api('GET', '/v1/catalog?' + bad)).status, bad).toBe(422)
  })

  it('pinned products keep working when the supplier list is down', async () => {
    const f = await open()
    f.bitrefill.listFails = true
    const r = await f.api('GET', '/v1/catalog?country=US')
    expect(r.json.items.map((x: any) => x.product_id)).toEqual(['netflix-usa', 'steam-usa'])
    await buy(f, BRANDS[0])
  })

  it('dynamic product: detail lists only fixed packages under the 250 cap; quote and order at fee 0 charge the supplier invoice amount', async () => {
    const f = await open()
    await f.api('GET', '/v1/catalog?country=US')
    const d = await f.api('GET', '/v1/catalog/amazon-usa')
    expect(d.status).toBe(200)
    expect(d.json.packages.map((x: any) => x.face_amount)).toEqual(['25', '100', '250'])
    f.bitrefill.dynamicAmount['amazon-usa'] = '99.1'
    const { q, o } = await buy(f, AMAZON)
    expect(q).toMatchObject({ face: { amount: '100', currency: 'USD' }, supplier: { amount: '99.1' }, service_fee: { amount: '0', bps: 0 }, total: { amount: '99.1' } })
    expect(o).toMatchObject({ product_id: 'amazon-usa', brand: 'Amazon.com USA', country: 'US', total: { amount: '99.1' } })
    expect(f.rowOf(o.order_id).destination.amount).toBe('99.1')
    expect(f.order(o.order_id).product.brand).toBe('Amazon.com USA')
  })

  it('cap 250: 250 is orderable, 250.01 is refused (USD face); non-USD uses the supplier invoice amount', async () => {
    const f = await open()
    await f.api('GET', '/v1/catalog?country=US')
    const ok = await f.api('POST', '/v1/quotes', { body: quoteBody(AMAZON, undefined, 'amazon-usa<&>250') })
    expect(ok.json).toMatchObject({ status: 'payable', face: { amount: '250' } })
    const over = await f.api('POST', '/v1/quotes', { body: quoteBody(AMAZON, undefined, 'amazon-usa<&>250.01') })
    expect(over.status).toBe(422)
    expect(over.json.allowed.package_id).not.toContain('amazon-usa<&>250.01')
    await f.api('GET', '/v1/catalog?country=DE')
    const Z: Brand = { product: 'zalando-germany', name: '', packages: [], pick: 'zalando-germany<&>200', face: '200' }
    f.bitrefill.dynamicAmount['zalando-germany'] = '250'
    expect((await f.api('POST', '/v1/quotes', { body: quoteBody(Z) })).json).toMatchObject({ status: 'payable', supplier: { amount: '250' } })
    const g = await open()
    await g.api('GET', '/v1/catalog?country=DE')
    g.bitrefill.dynamicAmount['zalando-germany'] = '250.01'
    expect((await g.api('POST', '/v1/quotes', { body: quoteBody(Z) })).json).toMatchObject({ status: 'indicative', reason: 'limit_exceeded' })
  })

  it('public clamp is 250 even when the configured cap is higher', async () => {
    const f = await open({ GIFT_PILOT_MAX_FACE_USD: '300' })
    await f.api('GET', '/v1/catalog?country=US')
    expect((await f.api('GET', '/v1/catalog/amazon-usa')).json.packages.map((x: any) => x.face_amount)).toEqual(['25', '100', '250'])
  })

  it.each([
    ['excluded category on the detail', (f: F) => f.bitrefill.dynamic.set('amazon-usa', amazon({ categories: ['payment-cards'] }))],
    ['now on the exclusion list', (f: F) => { f.bitrefill.excluded.US = [amazon()] }],
    ['out of stock', (f: F) => f.bitrefill.dynamic.set('amazon-usa', amazon({ in_stock: false }))],
    ['country changed', (f: F) => f.bitrefill.dynamic.set('amazon-usa', amazon({ country_code: 'CA' }))],
    ['currency changed', (f: F) => f.bitrefill.dynamic.set('amazon-usa', amazon({ currency: 'CAD' }))],
    ['needs a recipient', (f: F) => f.bitrefill.dynamic.set('amazon-usa', amazon({ recipient_type: 'email' }))],
    ['renamed to a prepaid card', (f: F) => f.bitrefill.dynamic.set('amazon-usa', amazon({ name: 'Amazon Prepaid Visa' }))],
    ['operator denylist', (f: F) => { f.env.GIFT_OPEN_CATALOG_DENYLIST = 'amazon-usa' }],
  ])('order-time recheck refuses a product that changed since listing: %s', async (_, change) => {
    const f = await open()
    await f.api('GET', '/v1/catalog?country=US')
    // Between quote and order.
    const q = await f.api('POST', '/v1/quotes', { body: quoteBody(AMAZON) })
    expect(q.json.status).toBe('payable')
    const invoices = f.calls['bitrefill:invoice']
    change(f)
    const o = await f.api('POST', '/v1/orders', { body: orderBody(q.json.quote_id), idem: 'idem-' + crypto.randomUUID() })
    expect(o.status).toBe(503)
    expect(o.json).toMatchObject({ error: 'PURCHASE_PAUSED' })
    expect(f.calls['intents:create'] ?? 0).toBe(0)
    // A new quote is refused before any supplier invoice.
    const again = await f.api('POST', '/v1/quotes', { body: quoteBody(AMAZON, undefined, 'amazon-usa<&>25') })
    expect(again.json.status === 'indicative' || again.status === 422).toBe(true)
    expect(f.calls['bitrefill:invoice']).toBe(invoices)
  })

  it('kill switches: switch off after quoting, and GIFT_NEW_ORDERS_PAUSED', async () => {
    const f = await open()
    await f.api('GET', '/v1/catalog?country=US')
    const q = await f.api('POST', '/v1/quotes', { body: quoteBody(AMAZON) })
    f.env.GIFT_OPEN_CATALOG_ENABLED = 'false'
    expect((await f.api('POST', '/v1/orders', { body: orderBody(q.json.quote_id), idem: 'idem-' + crypto.randomUUID() })).json).toMatchObject({ error: 'PURCHASE_PAUSED', reason: 'browse_only' })
    f.env.GIFT_OPEN_CATALOG_ENABLED = 'true'
    f.env.GIFT_NEW_ORDERS_PAUSED = 'true'
    expect((await f.api('POST', '/v1/quotes', { body: quoteBody(AMAZON) })).json).toMatchObject({ status: 'indicative', reason: 'purchase_paused' })
    expect((await f.api('POST', '/v1/orders', { body: orderBody(q.json.quote_id), idem: 'idem-' + crypto.randomUUID() })).status).toBe(503)
  })

  it('budget exhausted: stale cache is served without supplier calls; invalid countries never reach the supplier or storage', async () => {
    // Anonymous public catalog (the rozo.ai guest proxy case).
    const f = await open({ GIFT_CATALOG_PUBLIC: 'true' })
    const anon = (path: string) => f.api('GET', path, { cred: null })
    await anon('/v1/catalog?country=US')
    const calls = f.calls['bitrefill:list']
    at(clock + 7 * 3_600_000)
    f.store.data.set('ocat-rate:' + new Date(clock).toISOString().slice(0, 10), 300)
    const r = await anon('/v1/catalog?country=US')
    expect(r.json, JSON.stringify(r.json)).toHaveProperty('items')
    expect(r.json.items.map((x: any) => x.product_id)).toContain('amazon-usa')
    expect(f.calls['bitrefill:list']).toBe(calls)
    const before = f.store.data.size
    for (const c of ['ZZ', 'QQ', 'AA'])
      expect((await anon('/v1/catalog?country=' + c)).json.items).toEqual([])
    expect(f.calls['bitrefill:list']).toBe(calls)
    expect([...f.store.data.keys()].filter(k => /^ocat:(ZZ|QQ|AA)/.test(k))).toEqual([])
    expect(f.store.data.size).toBe(before)
  })
})

describe('custom face amounts (GIFT_CUSTOM_AMOUNT_ENABLED)', () => {
  const OPENAI_ENV = { GIFT_PILOT_MAX_FACE_USD: '250', GIFT_PUBLIC_ORDERS_ENABLED: 'true',
    GIFT_OPENAI_US_APPROVED: 'true', GIFT_PURCHASE_PRODUCTS: 'netflix-usa,steam-usa,openai-usa',
    GIFT_BITREFILL_PRODUCTS_JSON: JSON.stringify([['NETFLIX', 'US', 'USD', 'netflix-usa'], ['STEAM', 'US', 'USD', 'steam-usa'], ['OPENAI', 'US', 'USD', 'openai-usa']]) }
  // Live shape (2026-12-15): fixed packages 20..240 plus a range 15..250 step 5.
  const RANGE = { min: 15, max: 250, step: 5, price_rate: 1 }
  async function openai(over: Record<string, unknown> = {}) {
    const f = await fixture({ ...OPENAI_ENV, GIFT_CUSTOM_AMOUNT_ENABLED: 'true', ...over })
    f.bitrefill.range['openai-usa'] = RANGE
    f.intents.sourceAmount = '25'
    await f.bind()
    return f
  }
  const faceQuote = (face: unknown, product = 'openai-usa') => ({ product_id: product, face_amount: face, source: { chainId: '8453', tokenSymbol: 'USDC' } })

  it.each(['24.5', '25.5'])('stops before collection if the supplier asks for %s on a $25 card', async price => {
    const f = await openai()
    f.bitrefill.dynamicAmount['openai-usa'] = price
    const r = await f.api('POST', '/v1/quotes', { body: faceQuote('25') })
    expect(r.json).toMatchObject({ status: 'indicative', quote_id: null })
    expect(f.calls['intents:create'] ?? 0).toBe(0)
  })

  it('requires explicit product approval at both quote and order time, independent of inventory', async () => {
    const f = await openai({ GIFT_OPENAI_US_APPROVED: undefined })
    expect((await f.api('GET', '/v1/catalog/openai-usa')).json.purchase_status).toBe('browse_only')
    expect((await f.api('POST', '/v1/quotes', { body: faceQuote('25') })).json.quote_id).toBeNull()
    expect(f.calls['bitrefill:invoice'] ?? 0).toBe(0)
    f.env.GIFT_OPENAI_US_APPROVED = 'true'
    const q = await f.api('POST', '/v1/quotes', { body: faceQuote('25') })
    expect(q.json.requires_openai_us_confirmation).toBe(true)
    f.env.GIFT_OPENAI_US_APPROVED = 'false'
    expect((await f.api('POST', '/v1/orders', { body: confirmedUS(q.json.quote_id), idem: crypto.randomUUID() })).status).toBe(503)
    expect(f.calls['intents:create'] ?? 0).toBe(0)
  })

  it.each(['failed', 'empty', 'link'])('checks the child order before a private claim when new purchases pause (%s)', async mode => {
    const f = await openai()
    const { o } = await buy(f, OPENAI_USA)
    const row = f.rowOf(o.order_id)
    payin(row); payoutCompleted(row); step()
    await f.webhook(row)
    f.env.GIFT_NEW_ORDERS_PAUSED = 'true'
    f.bitrefill.deliveryMode = mode
    f.bitrefill.delivered.add(f.order(o.order_id).invoice.invoice_id)
    step()
    const read = await f.api('GET', '/v1/orders/' + o.order_id)
    expect(read.status).toBe(200)
    expect(read.json.fulfillment_status === 'ready_to_claim').toBe(mode === 'link')
    expect(read.text).not.toContain('private-fixture')
    expect(read.text).not.toContain(FAKE_CODE)
    if (mode === 'link') expect(read.json.next_action.type).toBe('open_owner_claim_page')
    const list = await f.api('GET', '/v1/orders')
    expect(list.text).not.toContain('private-fixture')
    expect(list.text).not.toContain(FAKE_CODE)
  })

  it.each(['25.05', '25'])('checks cross-chain stablecoin cost before locking an invoice (%s)', async amount => {
    const f = await openai()
    f.intents.dryrun = Response.json({ status: 'dryrun', source: { tokenSymbol: 'USDC', amount } })
    const r = await f.api('POST', '/v1/quotes', { body: { ...faceQuote('25'), source: { chainId: '1', tokenSymbol: 'USDC' } } })
    expect(r.json.status).toBe(amount === '25' ? 'payable' : 'indicative')
    expect(f.calls['bitrefill:invoice'] ?? 0).toBe(amount === '25' ? 1 : 0)
    expect(f.calls['intents:create'] ?? 0).toBe(0)
  })

  it('withholds an unpriced cross-chain USDT route and skips the bridge estimate for Base USDC', async () => {
    const f = await openai()
    const r = await f.api('POST', '/v1/quotes', { body: { ...faceQuote('25'), source: { chainId: '1', tokenSymbol: 'USDT' } } })
    expect(r.json.status).toBe('indicative')
    expect(f.calls['intents:dryrun']).toBe(1)
    expect(f.calls['bitrefill:invoice'] ?? 0).toBe(0)
    const local = await f.api('POST', '/v1/quotes', { body: faceQuote('25') })
    expect(local.json.status).toBe('payable')
    expect(f.calls['intents:dryrun']).toBe(1)
  })

  it('withholds payment instructions when the Base transfer includes a surcharge', async () => {
    const f = await openai()
    f.intents.sourceAmount = '25.05'
    const q = await f.api('POST', '/v1/quotes', { body: faceQuote('25') })
    const r = await f.api('POST', '/v1/orders', { body: confirmedUS(q.json.quote_id), idem: crypto.randomUUID() })
    expect(r.json).toMatchObject({ case_reason: 'FACE_AMOUNT_MISMATCH', next_action: { type: 'contact_support' } })
    expect(r.json.next_action.payment).toBeUndefined()
  })

  it.each(['missing', 'pending', 'under', 'over', 'wrongToken', 'wrongChain', 'empty'])('only an evidenced empty expiry allows requoting (%s)', async mode => {
    const f = await openai()
    const { o } = await buy(f, OPENAI_USA)
    const row = f.rowOf(o.order_id)
    if (mode === 'missing') f.intents.rows.clear()
    if (mode === 'empty') row.status = 'payment_expired'
    if (['under', 'over', 'wrongToken', 'wrongChain'].includes(mode)) {
      payin(row, { received: mode === 'under' ? '19.99' : mode === 'over' ? '21' : '20' })
      if (mode === 'wrongToken') row.source.tokenSymbol = 'USDT'
      if (mode === 'wrongChain') row.source.chainId = '1'
    }
    at(Date.parse(o.next_action.pay_by) + 60_000)
    if (mode === 'pending' || mode === 'missing') {
      expect((await f.api('GET', '/v1/orders/' + o.order_id)).json.next_action.type).toBe('wait')
      step(16 * 60_000)
    }
    const r = await f.api('GET', '/v1/orders/' + o.order_id)
    expect(r.json.next_action.type).toBe(mode === 'empty' ? 'requote' : 'contact_support')
  })

  it('requires a new confirmation for a $30 ETH quote, without treating dollars as ETH', async () => {
    const f = await openai({ NATIVE_SOURCES: 'ETH@8453' })
    const body = faceQuote('30')
    const original = await f.api('POST', '/v1/quotes', { body })
    expect(original.json.total.amount).toBe('30')
    f.intents.dryrun = Response.json({ status: 'dryrun', source: { tokenSymbol: 'ETH', amount: '0.00941' } })
    const changed = await f.api('POST', '/v1/quotes', { body: { ...body, source: { chainId: '8453', tokenSymbol: 'ETH' } } })
    expect(changed.json).toMatchObject({ status: 'payable', total: { amount: '30' }, source_estimate: { amount: '0.00941', currency: 'ETH' } })
    expect((await f.api('POST', '/v1/orders', { body: confirmedUS(original.json.quote_id), idem: crypto.randomUUID() })).status).toBe(409)
    expect(f.calls['intents:create'] ?? 0).toBe(0)
  })

  it('binds explicit US eligibility to the latest review and never revives an old confirmation', async () => {
    const f = await openai()
    const quote = async (amount: string) => (await f.api('POST', '/v1/quotes', { body: faceQuote(amount) })).json.quote_id
    const submit = (body: object) => f.api('POST', '/v1/orders', { body, idem: crypto.randomUUID() })
    const a = await quote('25')
    expect((await submit(orderBody(a))).status).toBe(422)
    const b = await quote('30')
    expect((await submit({ ...orderBody(b), openai_us_confirmation: a })).status).toBe(422)
    expect((await submit(confirmedUS(a))).status).toBe(409)
    const again = await quote('25')
    expect(again).not.toBe(a)
    expect((await submit(confirmedUS(a))).status).toBe(409)
    expect(f.calls['intents:create'] ?? 0).toBe(0)
    expect((await submit(confirmedUS(again))).status).toBe(201)
  })

  it('detail offers the clipped range and a schema with both options', async () => {
    const f = await openai()
    const d = await f.api('GET', '/v1/catalog/openai-usa')
    expect(d.status).toBe(200)
    expect(d.json.packages.map((x: any) => x.face_amount)).toEqual(['20', '40', '60', '80', '100', '120', '140', '160', '180', '200', '220', '240'])
    expect(d.json.range).toEqual({ min: '15', max: '250', step: '5', currency: 'USD' })
    expect(d.json.purchase_schema.required).toEqual(['product_id', 'source'])
    expect(d.json.purchase_schema.oneOf).toEqual([{ required: ['package_id'] }, { required: ['face_amount'] }])
    expect(d.json.purchase_schema.properties.face_amount).toMatchObject({ type: 'string', 'x-minimum': '15', 'x-maximum': '250', 'x-step': '5' })
    expect(JSON.stringify(d.json).toLowerCase()).not.toContain('bitrefill')
    // Cap below the supplier max: max clipped down onto the grid.
    const g = await openai({ GIFT_PILOT_MAX_FACE_USD: '122' })
    expect((await g.api('GET', '/v1/catalog/openai-usa')).json.range).toEqual({ min: '15', max: '120', step: '5', currency: 'USD' })
    // Cap below min: no range at all.
    const h = await openai({ GIFT_PILOT_MAX_FACE_USD: '10' })
    expect((await h.api('GET', '/v1/catalog/openai-usa')).json).not.toHaveProperty('range')
  })

  it('OpenAI: 15, 25 and 250 quote as custom values; 255 and 12 are refused before any supplier call', async () => {
    const f = await openai()
    for (const face of ['15', '25', '250']) {
      const q = await f.api('POST', '/v1/quotes', { body: faceQuote(face) })
      expect(q.status, face).toBe(200)
      expect(q.json).toMatchObject({ status: 'payable', package_id: null, amount_type: 'custom', face: { amount: face, currency: 'USD' }, supplier: { amount: face }, service_fee: { amount: '0', bps: 0 }, total: { amount: face } })
      // The supplier invoice is for exactly this value, without a package.
      expect(f.bitrefill.invoiceLines.at(-1)).toEqual({ product_id: 'openai-usa', quantity: 1, value: Number(face) })
      // Release the open invoice so the per-buyer open limit does not interfere.
      for (const [k, a] of [...f.store.data.entries()]) if (k.startsWith('pinv:') && (a as any).state === 'created') f.store.data.set(k, { ...(a as any), state: 'released' })
    }
    const invoices = f.calls['bitrefill:invoice']
    for (const [face, reason] of [['255', 'above_max'], ['12', 'below_min'], ['17', 'off_grid']]) {
      const r = await f.api('POST', '/v1/quotes', { body: faceQuote(face) })
      expect(r.status, face).toBe(422)
      expect(r.json).toMatchObject({ error: 'INPUT_REQUIRED', fields: ['face_amount'], reason, allowed: { range: { min: '15', max: '250', step: '5', currency: 'USD' } } })
    }
    expect(f.calls['bitrefill:invoice']).toBe(invoices)
  })

  it('a face amount equal to a package buys that package (same card value)', async () => {
    const f = await openai()
    const q = await f.api('POST', '/v1/quotes', { body: faceQuote('40') })
    expect(q.json).toMatchObject({ status: 'payable', package_id: 'openai-usa<&>40', face: { amount: '40' } })
    expect(q.json).not.toHaveProperty('amount_type')
    expect(f.bitrefill.invoiceLines.at(-1)).toEqual({ product_id: 'openai-usa', quantity: 1, package_id: 'openai-usa<&>40' })
    // The package path for the same value shares the same open invoice.
    const p = await f.api('POST', '/v1/quotes', { body: quoteBody({ ...OPENAI_USA, pick: 'openai-usa<&>40', face: '40' }) })
    expect(p.json.quote_id).toBe(q.json.quote_id)
    expect(f.calls['bitrefill:invoice']).toBe(1)
  })

  it.each([
    ['face 3 decimals', { face_amount: '25.001' }, ['face_amount']],
    ['negative', { face_amount: '-25' }, ['face_amount']],
    ['zero', { face_amount: '0' }, ['face_amount']],
    ['zero decimals', { face_amount: '0.00' }, ['face_amount']],
    ['non numeric', { face_amount: 'abc' }, ['face_amount']],
    ['number not string', { face_amount: 25 }, ['face_amount']],
    ['exponent', { face_amount: '2.5e1' }, ['face_amount']],
    ['leading zero', { face_amount: '025' }, ['face_amount']],
    ['both', { face_amount: '25', package_id: 'openai-usa<&>20' }, ['package_id', 'face_amount']],
    ['neither', {}, ['package_id', 'face_amount']],
  ])('grid validation refuses: %s', async (_, extra, fields) => {
    const f = await openai()
    const r = await f.api('POST', '/v1/quotes', { body: { product_id: 'openai-usa', source: { chainId: '8453', tokenSymbol: 'USDC' }, ...extra } })
    expect(r.status).toBe(422)
    expect(r.json.fields).toEqual(fields)
    expect(f.calls['bitrefill:invoice'] ?? 0).toBe(0)
  })

  it('order: 25 settles as 25 (invoice amount, fee 0), order view marks the custom value, replay never creates another invoice', async () => {
    const f = await openai()
    const q = await f.api('POST', '/v1/quotes', { body: faceQuote('25') })
    const again = await f.api('POST', '/v1/quotes', { body: faceQuote('25.00') })
    expect(again.json.quote_id).toBe(q.json.quote_id)
    expect(f.calls['bitrefill:invoice']).toBe(1)
    const idem = 'idem-' + crypto.randomUUID()
    const o = await f.api('POST', '/v1/orders', { body: confirmedUS(q.json.quote_id), idem })
    expect(o.status).toBe(201)
    expect(o.json).toMatchObject({ product_id: 'openai-usa', package_id: null, amount_type: 'custom', face: { amount: '25', currency: 'USD' }, total: { amount: '25' } })
    const stored = f.order(o.json.order_id)
    expect(stored.product).toMatchObject({ face_amount: '25', package_id: '', custom: true })
    expect(stored.selection).toEqual({ productId: 'openai-usa', faceValue: '25', faceCurrency: 'USD' })
    expect(o.json.next_action.payment.amount).toBe('25')
    expect(f.rowOf(o.json.order_id).destination.amount).toBe('25')
    const replay = await f.api('POST', '/v1/orders', { body: confirmedUS(q.json.quote_id), idem })
    expect(replay.json.order_id).toBe(o.json.order_id)
    expect(f.calls['bitrefill:invoice']).toBe(1)
    expect(f.calls['intents:create']).toBe(1)
    // A quote for 250 is a separate invoice; the 25 order still reads 25.
    const q250 = await f.api('POST', '/v1/quotes', { body: faceQuote('250') })
    expect(q250.json).toMatchObject({ status: 'payable', amount_type: 'custom', face: { amount: '250' }, total: { amount: '250' } })
    expect(q250.json.quote_id).not.toBe(q.json.quote_id)
    expect(f.order(o.json.order_id).invoice.amount).toBe('25')
    // Delivery is read against the frozen value.
    const row = f.rowOf(o.json.order_id)
    payin(row); payoutCompleted(row)
    await f.webhook(row)
    f.bitrefill.delivered.add(f.order(o.json.order_id).invoice.invoice_id)
    step()
    const read = await f.api('GET', '/v1/orders/' + o.json.order_id)
    expect(read.json.fulfillment_status).toBe('ready_to_claim')
  })

  it('supplier invoice line for another value is refused (no quote, nothing payable)', async () => {
    const f = await openai()
    f.bitrefill.lineValue = '250'
    const r = await f.api('POST', '/v1/quotes', { body: faceQuote('25') })
    expect(r.json).toMatchObject({ status: 'indicative', reason: 'supplier_unavailable', quote_id: null, package_id: null, amount_type: 'custom' })
    expect(f.calls['intents:create'] ?? 0).toBe(0)
  })

  it('order-time recheck refuses when the range shrank or vanished; switch off after quoting refuses', async () => {
    for (const change of [(f: F) => { f.bitrefill.range['openai-usa'] = { min: 50, max: 250, step: 5 } }, (f: F) => { delete f.bitrefill.range['openai-usa'] },
      (f: F) => { f.bitrefill.range['openai-usa'] = { min: 15, max: 250, step: 10 } }, (f: F) => { f.env.GIFT_CUSTOM_AMOUNT_ENABLED = 'false' }]) {
      vi.restoreAllMocks()
      const f = await openai()
      const q = await f.api('POST', '/v1/quotes', { body: faceQuote('25') })
      expect(q.json.status).toBe('payable')
      change(f)
      const o = await f.api('POST', '/v1/orders', { body: confirmedUS(q.json.quote_id), idem: 'idem-' + crypto.randomUUID() })
      expect(o.status).toBe(503)
      expect(o.json).toMatchObject({ error: 'PURCHASE_PAUSED', reason: 'product_unavailable' })
      expect(f.calls['intents:create'] ?? 0).toBe(0)
    }
    // The pinned order-time recheck is a fresh supplier read, not the cache.
    const f = await openai()
    const q = await f.api('POST', '/v1/quotes', { body: faceQuote('25') })
    const reads = f.calls['bitrefill:product']
    expect((await f.api('POST', '/v1/orders', { body: confirmedUS(q.json.quote_id), idem: 'idem-' + crypto.randomUUID() })).status).toBe(201)
    expect(f.calls['bitrefill:product']).toBe(reads + 1)
  })

  it('switch off: detail, quotes and errors are exactly as before', async () => {
    const on = await openai()
    const offs = []
    for (const off of [undefined, 'false', 'TRUE']) {
      vi.restoreAllMocks()
      const f = await fixture({ ...OPENAI_ENV, GIFT_CUSTOM_AMOUNT_ENABLED: off })
      f.bitrefill.range['openai-usa'] = RANGE
      await f.bind()
      const base = await fixture({ ...OPENAI_ENV })
      await base.bind()
      const strip = (t: string) => t.replace(/"observed_at":"[^"]*"/g, '')
      expect(strip((await f.api('GET', '/v1/catalog/openai-usa')).text)).toBe(strip((await base.api('GET', '/v1/catalog/openai-usa')).text))
      for (const body of [faceQuote('25'), { ...faceQuote('25'), package_id: 'openai-usa<&>20' }, { product_id: 'openai-usa', source: { chainId: '8453', tokenSymbol: 'USDC' } }])
        expect((await f.api('POST', '/v1/quotes', { body })).text).toBe((await base.api('POST', '/v1/quotes', { body })).text)
      expect(f.calls['bitrefill:invoice'] ?? 0).toBe(0)
      offs.push(f)
    }
    expect(on.env.GIFT_CUSTOM_AMOUNT_ENABLED).toBe('true')
  })

  it('zero-decimal currency: integer grid only', async () => {
    const f = await fixture({ GIFT_CUSTOM_AMOUNT_ENABLED: 'true', GIFT_PUBLIC_ORDERS_ENABLED: 'true', GIFT_PILOT_MAX_FACE_USD: '250',
      GIFT_PURCHASE_PRODUCTS: 'netflix-usa,steam-usa,steam-vietnam',
      GIFT_BITREFILL_PRODUCTS_JSON: JSON.stringify([['NETFLIX', 'US', 'USD', 'netflix-usa'], ['STEAM', 'US', 'USD', 'steam-usa'], ['STEAM', 'VN', 'VND', 'steam-vietnam']]) })
    f.bitrefill.range['steam-vietnam'] = { min: 50000, max: 2000000, step: 10000 }
    await f.bind()
    const d = await f.api('GET', '/v1/catalog/steam-vietnam')
    // Non-USD: not clipped by the USD face cap (bounded by the USDC invoice caps after pricing).
    expect(d.json.range).toEqual({ min: '50000', max: '2000000', step: '10000', currency: 'VND' })
    expect((await f.api('POST', '/v1/quotes', { body: faceQuote('60000.5', 'steam-vietnam') })).json).toMatchObject({ fields: ['face_amount'], reason: 'format' })
    expect((await f.api('POST', '/v1/quotes', { body: faceQuote('65000', 'steam-vietnam') })).json).toMatchObject({ reason: 'off_grid' })
    const ok = await f.api('POST', '/v1/quotes', { body: faceQuote('60000', 'steam-vietnam') })
    expect(ok.json).toMatchObject({ status: 'payable', amount_type: 'custom', face: { amount: '60000', currency: 'VND' } })
    // A fractional supplier step on a zero-decimal currency: no range offered.
    const g = await fixture({ GIFT_CUSTOM_AMOUNT_ENABLED: 'true', GIFT_PUBLIC_ORDERS_ENABLED: 'true', GIFT_PILOT_MAX_FACE_USD: '250',
      GIFT_PURCHASE_PRODUCTS: 'netflix-usa,steam-usa,steam-vietnam',
      GIFT_BITREFILL_PRODUCTS_JSON: JSON.stringify([['NETFLIX', 'US', 'USD', 'netflix-usa'], ['STEAM', 'US', 'USD', 'steam-usa'], ['STEAM', 'VN', 'VND', 'steam-vietnam']]) })
    g.bitrefill.range['steam-vietnam'] = { min: 50000, max: 50001, step: 0.5 }
    await g.bind()
    expect((await g.api('GET', '/v1/catalog/steam-vietnam')).json).not.toHaveProperty('range')
  })

  it('non-USD: a custom value whose invoice exceeds the USDC cap is refused before anything is payable', async () => {
    // INR range up to 10,000: not clipped by the USD face cap, so the cap is
    // checked on the supplier invoice amount (as for packages today).
    const g = await fixture({ GIFT_CUSTOM_AMOUNT_ENABLED: 'true', GIFT_PUBLIC_ORDERS_ENABLED: 'true', GIFT_PILOT_MAX_FACE_USD: '250', GIFT_OPEN_CATALOG_ENABLED: 'true' })
    await g.bind()
    const shop = { id: 'shop-india', name: 'Shop India', country_code: 'IN', currency: 'INR', recipient_type: 'none', in_stock: true, range: { min: 100, max: 10000, step: 1 } }
    g.bitrefill.list.IN = [shop]
    g.bitrefill.dynamic.set('shop-india', { ...shop, packages: [] })
    await g.api('GET', '/v1/catalog?country=IN')
    expect((await g.api('GET', '/v1/catalog/shop-india')).json.range).toEqual({ min: '100', max: '10000', step: '1', currency: 'INR' })
    g.bitrefill.dynamicAmount['shop-india'] = '250.01'
    expect((await g.api('POST', '/v1/quotes', { body: faceQuote('10000', 'shop-india') })).json).toMatchObject({ status: 'indicative', reason: 'limit_exceeded', quote_id: null, amount_type: 'custom' })
    g.bitrefill.dynamicAmount['shop-india'] = '120.4'
    // The same value reuses its frozen invoice (still over the cap); another value gets its own.
    expect((await g.api('POST', '/v1/quotes', { body: faceQuote('10000', 'shop-india') })).json).toMatchObject({ status: 'indicative', reason: 'limit_exceeded' })
    expect((await g.api('POST', '/v1/quotes', { body: faceQuote('9999', 'shop-india') })).json).toMatchObject({ status: 'payable', total: { amount: '120.4' } })
    expect(g.calls['intents:create'] ?? 0).toBe(0)
  })

  it('open catalog: a range-only product is admitted and quoted only while the switch is on', async () => {
    const shop = { id: 'shop-usa', name: 'Shop USA', country_code: 'US', currency: 'USD', recipient_type: 'none', in_stock: true, range: { min: 10, max: 500, step: 0.01 } }
    const f = await fixture({ GIFT_CUSTOM_AMOUNT_ENABLED: 'true', GIFT_OPEN_CATALOG_ENABLED: 'true', GIFT_PILOT_MAX_FACE_USD: '250', GIFT_PUBLIC_ORDERS_ENABLED: 'true' })
    f.bitrefill.list.US = [shop]
    f.bitrefill.dynamic.set('shop-usa', { ...shop, packages: [] })
    await f.bind()
    expect((await f.api('GET', '/v1/catalog?country=US')).json.items.map((x: any) => x.product_id)).toContain('shop-usa')
    const d = await f.api('GET', '/v1/catalog/shop-usa')
    expect(d.json).toMatchObject({ inventory_status: 'available', packages: [], range: { min: '10', max: '250', step: '0.01', currency: 'USD' } })
    expect(d.json.purchase_schema.properties.package_id.enum).toEqual([])
    f.bitrefill.dynamicAmount['shop-usa'] = '33.33'
    const q = await f.api('POST', '/v1/quotes', { body: faceQuote('33.33', 'shop-usa') })
    expect(q.json).toMatchObject({ status: 'payable', amount_type: 'custom', face: { amount: '33.33' }, total: { amount: '33.33' } })
    const o = await f.api('POST', '/v1/orders', { body: orderBody(q.json.quote_id), idem: 'idem-' + crypto.randomUUID() })
    expect(o.status).toBe(201)
    expect(o.json).toMatchObject({ product_id: 'shop-usa', amount_type: 'custom', face: { amount: '33.33' } })
    // Off: hidden from the list, unknown to detail and quote.
    f.env.GIFT_CUSTOM_AMOUNT_ENABLED = 'false'
    expect((await f.api('GET', '/v1/catalog?country=US')).json.items.map((x: any) => x.product_id)).not.toContain('shop-usa')
    expect((await f.api('GET', '/v1/catalog/shop-usa')).status).toBe(404)
    // Switch off with an open catalog list refreshed: not admitted at all.
    const g = await fixture({ GIFT_OPEN_CATALOG_ENABLED: 'true', GIFT_PILOT_MAX_FACE_USD: '250', GIFT_PUBLIC_ORDERS_ENABLED: 'true' })
    g.bitrefill.list.US = [shop]
    await g.bind()
    expect((await g.api('GET', '/v1/catalog?country=US')).json.items.map((x: any) => x.product_id)).not.toContain('shop-usa')
  })
})

describe('native XLM for gift cards (GIFT_XLM_ENABLED, ?beta=xlm)', () => {
  const b = BRANDS[0], XLM = { chainId: '1500', tokenSymbol: 'XLM' }, MEMO = 'rz0123456789ABCDEFGHJKMN'
  const ON = { GIFT_XLM_ENABLED: 'true', NATIVE_SOURCES: 'ETH@8453,SOL@900', NATIVE_SOURCES_BETA: 'ZEC@9133,XLM@1500' }
  const ask = (f: F, path = '/v1/quotes?beta=xlm', source: Record<string, string> = XLM) => f.api('POST', path, { body: quoteBody(b, source as typeof XLM) })
  async function buyXlm(f: F) {
    const q = await ask(f)
    expect(q.json.status).toBe('payable')
    const o = await f.api('POST', '/v1/orders', { body: orderBody(q.json.quote_id), idem: 'idem-' + crypto.randomUUID() })
    expect(o.status).toBe(201)
    return { q: q.json, o: o.json }
  }
  const read = async (f: F, id: string) => { step(); return (await f.api('GET', '/v1/orders/' + id)).json }

  it('closed unless the switch, the router XLM Beta entry and ?beta=xlm are all present; nothing else changes', async () => {
    const closed: [Record<string, unknown>, string][] = [
      [{ ...ON, GIFT_XLM_ENABLED: undefined }, '?beta=xlm'], [{ ...ON, GIFT_XLM_ENABLED: 'TRUE' }, '?beta=xlm'],
      [{ ...ON, NATIVE_SOURCES_BETA: 'ZEC@9133' }, '?beta=xlm'], [ON, ''], [ON, '?beta=zec'], [{ ...ON, NATIVE_SOURCES: 'XLM@1500' }, ''],
    ]
    for (const [env, query] of closed) {
      const f = await fixture(env)
      await f.bind()
      const r = await ask(f, '/v1/quotes' + query)
      expect(r).toMatchObject({ status: 422, json: { error: 'UNSUPPORTED_SOURCE' } })
      expect(r.json.allowed['1500']).not.toContain('XLM')
      expect((await f.api('GET', '/v1/catalog/' + b.product + query)).text).not.toContain('XLM')
      expect(f.calls['bitrefill:invoice'] ?? 0).toBe(0)
    }
    const f = await fixture(ON)
    await f.bind()
    const pairs = (await f.api('GET', '/v1/catalog/' + b.product + '?beta=xlm')).json.purchase_schema.properties.source['x-allowed-pairs']
    expect(pairs).toContainEqual(XLM)
    expect(pairs.some((p: any) => ['ZEC', 'BTC'].includes(p.tokenSymbol) && p.chainId !== 'lightning')).toBe(false)
    // The other Beta coins stay closed, and the other sources are as before.
    expect((await ask(f, '/v1/quotes?beta=xlm,zec', { chainId: '9133', tokenSymbol: 'ZEC' })).status).toBe(422)
    expect((await ask(f, '/v1/quotes?beta=xlm', { chainId: '1500', tokenSymbol: 'XLM', intent: 'stellar_payin_contracts' })).status).toBe(422)
    expect((await ask(f, '/v1/quotes', { chainId: '900', tokenSymbol: 'SOL' })).json.status).toBe('payable')
  })

  it('the public Bitrefill create never opens XLM, switch on or not', async () => {
    const f = await fixture({ ...ON, BITREFILL_FUNDER_ALLOWED_INVOICES: '*' })
    const r = await handleCreateInvoice(new Request(ORIGIN + '/v1/services/rozo-agent-api/create-invoice?beta=xlm', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'bitrefill', bitrefill: { invoiceId: crypto.randomUUID(), address: SINK, amount: '30.5', expiresAt: new Date(Date.now() + 50 * 60_000).toISOString() }, source: XLM }) }), f.env)
    expect(r.status).toBe(400)
    expect(await r.text()).toContain('UNSUPPORTED_SOURCE')
    expect(f.calls['intents:create'] ?? 0).toBe(0)
  })

  it('pays with the order memo, settles once and is never created twice', async () => {
    const f = await fixture(ON)
    await f.bind()
    const q = await ask(f), idem = 'idem-xlm-0001', body = orderBody(q.json.quote_id)
    const [a, c] = await Promise.all([f.api('POST', '/v1/orders', { body, idem }), f.api('POST', '/v1/orders', { body, idem: 'idem-xlm-0002' })])
    const again = await f.api('POST', '/v1/orders', { body, idem })
    expect(new Set([a, c, again].map(x => x.json.order_id)).size).toBe(1)
    expect(f.calls['intents:create']).toBe(1)
    const id = a.json.order_id, row = f.rowOf(id)
    expect(row).toMatchObject({ appId: 'merchant_openrouter', source: { chainId: '1500', tokenSymbol: 'XLM' } })
    const o = await read(f, id)
    expect(o.next_action).toMatchObject({ type: 'pay', payment: { chainId: '1500', tokenSymbol: 'XLM', tokenAddress: 'native', receiverAddress: DEPOSIT_STELLAR, memo: MEMO, decimals: 7, amount: row.source.amount } })
    // The Bitrefill bill (minus the settlement margin) ends before the 60 minute price lock.
    expect(Date.parse(o.next_action.pay_by)).toBeLessThan(Date.parse(row.quoteExpiresAt))
    payin(row); payoutCompleted(row)
    await f.webhook(row); await f.webhook(row)
    expect(f.calls.pay).toBe(1)
    expect(await read(f, id)).toMatchObject({ payment_status: 'received', paid: { currency: 'XLM' }, supplier_settlement: { status: 'paid' } })
  })

  it('pay_by never passes the price lock', async () => {
    const f = await fixture(ON)
    await f.bind()
    f.intents.quoteExpiresAt = new Date(Date.now() + 15 * 60_000).toISOString()
    const { o } = await buyXlm(f)
    expect(Date.parse(o.next_action.pay_by)).toBe(Date.parse(f.intents.quoteExpiresAt))
  })

  it('no memo, an unusable memo, address or amount, another token or no price lock -> review, no payment instructions', async () => {
    const bad: [Record<string, unknown>, string | undefined][] = [
      [{ receiverMemo: null }, undefined], [{ receiverMemo: 'x'.repeat(29) }, undefined], [{ receiverAddress: 'G' + 'A'.repeat(55) }, undefined],
      [{ amount: '1.12345678' }, undefined], [{ tokenAddress: 'XLM:' + DEPOSIT_STELLAR }, undefined], [{}, ''],
      [{ receiverMemo: null, stellarPayin: { mode: 'dedicated_address', status: 'ready' } }, undefined],
    ]
    for (const [xlmRow, lock] of bad) {
      const f = await fixture(ON)
      await f.bind()
      Object.assign(f.intents, { xlmRow, quoteExpiresAt: lock })
      const { o } = await buyXlm(f)
      expect(o).toMatchObject({ payment_status: 'review_required', case_reason: 'PAYMENT_EVIDENCE_MISMATCH', next_action: { type: 'contact_support' } })
      expect(JSON.stringify(o)).not.toContain('receiverAddress')
    }
  })

  it('underpaid, late and changed-memo payins go to review and never pay the bill', async () => {
    const cases: [string, (row: any, payBy: number) => void][] = [
      ['UNDERPAID', row => payin(row, { received: (Number(row.source.amount) - 0.0000001).toFixed(7) })],
      // The bill is over; the payment still arrived inside the order's own late window.
      ['LATE_PAYIN', (row, payBy) => { at(payBy + 1000); payin(row) }],
      ['LATE_PAYIN', (row, payBy) => { at(payBy + 3 * 3600_000); payin(row) }],
      // A late pay-in repriced upstream no longer matches the shown instructions.
      ['PAYIN_EVIDENCE_MISMATCH', (row, payBy) => { at(payBy + 3600_000); row.source.amount = '99.5'; payin(row) }],
      ['PAYIN_EVIDENCE_MISMATCH', row => { row.source.receiverMemo = 'rzZZZZZZZZZZZZZZZZZZZZZZ'; payin(row) }],
    ]
    for (const [reason, act] of cases) {
      const f = await fixture(ON)
      await f.bind()
      const { o } = await buyXlm(f), row = f.rowOf(o.order_id)
      act(row, Date.parse(o.next_action.pay_by))
      payoutCompleted(row)
      expect(await f.webhook(row)).toMatchObject({ deferred: 'managed_not_attested', reason })
      expect(await read(f, o.order_id)).toMatchObject({ payment_status: 'review_required', case_reason: reason, next_action: { type: 'contact_support' } })
      await sweepBitrefillFulfillments(f.env, Date.now())
      expect(f.calls.pay ?? 0).toBe(0)
    }
  })

  it('a native quote shows the estimated coin amount; any failure only leaves it out', async () => {
    const dry = (tokenSymbol: string, amount: unknown, status = 200) => Response.json({ status: 'dryrun', source: { tokenSymbol, amount } }, { status })
    for (const [source, query] of [[XLM, '?beta=xlm'], [{ chainId: '8453', tokenSymbol: 'ETH' }, '']] as const) {
      const f = await fixture(ON)
      await f.bind()
      f.intents.dryrun = dry(source.tokenSymbol, '262.1234567')
      const q = await ask(f, '/v1/quotes' + query, source)
      expect(q.json).toMatchObject({ status: 'payable', source_estimate: { amount: '262.1234567', currency: source.tokenSymbol } })
      expect(f.intents.dryruns[0]).toMatchObject({ type: 'exactOut', source, destination: { chainId: '8453', tokenSymbol: 'USDC', amount: q.json.total.amount } })
      expect(f.intents.dryruns[0].orderId).toBeUndefined()
      for (const bad of [new Error('timeout'), undefined, dry('USDC', '1'), dry(source.tokenSymbol, '0'), dry(source.tokenSymbol, 'x'), dry(source.tokenSymbol, '1', 500)]) {
        f.intents.dryrun = bad
        const r = await ask(f, '/v1/quotes' + query, source)
        expect(r.json.status).toBe('payable')
        expect(r.json.source_estimate).toBeUndefined()
      }
      expect(f.calls['intents:create'] ?? 0).toBe(0)
    }
    const f = await fixture(ON)
    await f.bind()
    await ask(f, '/v1/quotes', { chainId: '8453', tokenSymbol: 'USDC' })
    expect(f.calls['intents:dryrun'] ?? 0).toBe(0)
  })

  it('unpaid until the bill ends: no payment instructions, the buyer is asked to requote', async () => {
    const f = await fixture(ON)
    await f.bind()
    const { o } = await buyXlm(f)
    at(Date.parse(o.next_action.pay_by) + 1)
    expect(await read(f, o.order_id)).toMatchObject({ payment_status: 'expired', next_action: { type: 'requote' } })
  })

  it('a stated XLM refusal closes the order only when the slot reads back empty', async () => {
    const f = await fixture(ON)
    await f.bind()
    f.intents.xlmRefusal = "XLM has reached today's limit"
    const { o } = await buyXlm(f)
    expect(o).toMatchObject({ payment_status: 'expired', case_reason: 'PAYMENT_OPEN_REFUSED:XLM_LIMIT_REACHED', next_action: { type: 'requote' } })
    f.intents.xlmRefusal = undefined
    expect((await buy(f, b)).o.next_action.type).toBe('pay')
    expect(f.calls['bitrefill:invoice']).toBe(2)

    // The same answer with an order left behind is an unknown outcome: adopted read-only, never re-created.
    const g = await fixture(ON)
    await g.bind()
    Object.assign(g.intents, { xlmRefusal: 'XLM is paused', leaveRow: true })
    const left = (await buyXlm(g)).o
    expect(left.case_reason).toBeUndefined()
    g.intents.xlmRefusal = undefined
    expect((await read(g, left.order_id)).next_action).toMatchObject({ type: 'pay', payment: { memo: MEMO } })
    expect(g.calls['intents:create']).toBe(1)
  })

  it('switched off between quote and order: requote, no order; an order already created still settles', async () => {
    const f = await fixture(ON)
    await f.bind()
    const { o } = await buyXlm(f)
    const q = await ask(f)
    f.env.GIFT_XLM_ENABLED = 'false'
    expect(await f.api('POST', '/v1/orders', { body: orderBody(q.json.quote_id), idem: 'idem-xlm-off1' })).toMatchObject({ status: 409, json: { error: 'REQUOTE_REQUIRED', reason: 'source_unavailable' } })
    expect(f.calls['intents:create']).toBe(1)
    const row = f.rowOf(o.order_id)
    payin(row); payoutCompleted(row)
    await f.webhook(row)
    expect(f.calls.pay).toBe(1)
  })
})

describe('transparent ZEC for gift cards (GIFT_ZEC_ENABLED, custody rail)', () => {
  const b = BRANDS[0], ZEC = { chainId: '9133', tokenSymbol: 'ZEC' }
  const ON = { GIFT_ZEC_ENABLED: 'true', NATIVE_SOURCES: 'ETH@8453,SOL@900', NATIVE_SOURCES_BETA: 'ZEC@9133,BTC@9000', ZEC_RAIL: 'custody' }
  const ask = (f: F, source: Record<string, string> = ZEC) => f.api('POST', '/v1/quotes', { body: quoteBody(b, source as typeof ZEC) })
  async function open(env: Record<string, unknown> = ON) { const f = await fixture(env); await f.bind(); return f }
  async function buyZec(f: F) {
    const q = await ask(f)
    expect(q.json.status).toBe('payable')
    const o = await f.api('POST', '/v1/orders', { body: orderBody(q.json.quote_id), idem: 'idem-' + crypto.randomUUID() })
    expect(o.status).toBe(201)
    return o.json
  }
  const read = async (f: F, id: string) => { step(); return (await f.api('GET', '/v1/orders/' + id)).json }
  const block = (row: any, patch: Record<string, unknown>) => { row.source.zec = { ...row.source.zec, ...patch } }

  it('closed unless the switch, the Beta entry and the custody rail are all present', async () => {
    for (const env of [{ ...ON, GIFT_ZEC_ENABLED: undefined }, { ...ON, GIFT_ZEC_ENABLED: 'TRUE' }, { ...ON, NATIVE_SOURCES_BETA: '' }, { ...ON, ZEC_RAIL: 'near' }, { ...ON, ZEC_RAIL: undefined }]) {
      const f = await open(env), r = await ask(f)
      expect(r).toMatchObject({ status: 422, json: { error: 'UNSUPPORTED_SOURCE' } })
      expect(JSON.stringify(r.json.allowed)).not.toContain('ZEC')
      expect(f.calls['bitrefill:invoice'] ?? 0).toBe(0)
    }
    const f = await open()
    const pairs = (await f.api('GET', '/v1/catalog/' + b.product)).json.purchase_schema.properties.source['x-allowed-pairs']
    expect(pairs).toContainEqual(ZEC)
    expect(pairs.some((p: any) => p.chainId === '9000')).toBe(false)
    expect((await ask(f, { chainId: '9000', tokenSymbol: 'BTC' })).status).toBe(422)
  })

  it('"beta" offers ZEC only to marked requests; the order itself needs no marker', async () => {
    const f = await open({ ...ON, GIFT_ZEC_ENABLED: 'beta' })
    const pairs = async (q: string) => JSON.stringify((await f.api('GET', '/v1/catalog/' + b.product + q)).json.purchase_schema)
    expect(await pairs('')).not.toContain('9133')
    expect(await pairs('?beta=xlm')).not.toContain('9133')
    expect(await pairs('?beta=xlm,zec')).toContain('9133')
    expect(await ask(f)).toMatchObject({ status: 422, json: { error: 'UNSUPPORTED_SOURCE' } })
    const q = await f.api('POST', '/v1/quotes?beta=xlm,zec', { body: quoteBody(b, ZEC) })
    expect(q.json.status).toBe('payable')
    const o = await f.api('POST', '/v1/orders', { body: orderBody(q.json.quote_id), idem: 'idem-' + crypto.randomUUID() })
    expect(o.json).toMatchObject({ payment_status: 'awaiting_funds', next_action: { type: 'pay', payment: { tokenSymbol: 'ZEC', tokenAddress: 'ZEC' } } })
  })

  // tokenAddress, amount and receiver form as payment-api returned them for real unpaid orders (read 2026-12-16; receivers replaced).
  // Amount fields exactly as the live API returned them on paid orders (2026-12-16); addresses are synthetic.
  const PAID: { c: string; t: string; source: Record<string, unknown> }[] = [
    { c: '1', t: 'ETH', source: { amount: '0.0361', amountReceived: '0.0361' } }, { c: '1', t: 'USDC', source: { amount: '25.250000', amountReceived: '25.25' } },
    { c: '1', t: 'USDT', source: { amount: '10.610000', amountReceived: '10.61' } }, { c: '137', t: 'POL', source: { amount: '554.95', amountReceived: '554.95' } },
    { c: '137', t: 'USDC', source: { amount: '21.210000', amountReceived: '22.000000' } }, { c: '137', t: 'USDT', source: { amount: '53.030000', amountReceived: '53.030000' } },
    { c: '42161', t: 'ETH', source: { amount: '0.00449', amountReceived: '0.00449' } }, { c: '42161', t: 'USDC', source: { amount: '30.300000', amountReceived: '30.340000' } },
    { c: '42161', t: 'USDT', source: { amount: '26.520000', amountReceived: '26.520000' } }, { c: '5042', t: 'USDC', source: { amount: '10.610000', amountReceived: '10.610000' } },
    { c: '56', t: 'BNB', source: { amount: '0.0492', amountReceived: '0.04920126' } }, { c: '56', t: 'USDC', source: { amount: '10.610000', amountReceived: '10.610000' } },
    { c: '56', t: 'USDT', source: { amount: '10.610000', amountReceived: '10.610000' } }, { c: '8453', t: 'ETH', source: { amount: '0.00941', amountReceived: '0.00941' } }, { c: '8453', t: 'USDC', source: { amount: '20', amountReceived: '20.000000' } },
    { c: '900', t: 'SOL', source: { amount: '0.3340', amountReceived: '0.334' } }, { c: '900', t: 'USDC', source: { amount: '18.030000', amountReceived: '18.030012' } },
    { c: '900', t: 'USDT', source: { amount: '10.610000', amountReceived: '10.617804' } }, { c: '9133', t: 'ZEC', source: { amount: '0.05130456', amountReceived: '0.05130456' } },
    { c: '1500', t: 'XLM', source: { amount: '8.7448', amountReceived: '8.7448000' } }, { c: 'lightning', t: 'BTC', source: { amount: '21882', amountReceived: null } },
  ]
  it('the paid response of every offered coin is accepted and settles once', async () => {
    for (const { c, t, source: s } of PAID) {
      const f = await open({ ...ON, GIFT_XLM_ENABLED: 'true', NATIVE_SOURCES: 'ETH@1,ETH@8453,ETH@42161,BNB@56,POL@137,SOL@900', NATIVE_SOURCES_BETA: 'ZEC@9133,XLM@1500' })
      Object.assign(f.intents, { sourceAmount: s.amount, zecRow: { amount: s.amount, minAcceptedAmount: s.minAcceptedAmount }, ...c === '900' && { sourceTokenAddress: t === 'SOL' ? 'native' : SOLANA_STABLE_MINTS[t as 'USDC'] } })
      const q = await f.api('POST', '/v1/quotes?beta=xlm,zec', { body: quoteBody(b, { chainId: c, tokenSymbol: t }) })
      expect(q.json.status, t + c).toBe('payable')
      const o = await f.api('POST', '/v1/orders', { body: orderBody(q.json.quote_id), idem: 'idem-' + crypto.randomUUID() })
      expect(o.json.payment_status, t + c).toBe('awaiting_funds')
      const row = f.rowOf(o.json.order_id)
      payin(row)
      Object.assign(row.source, { amountReceived: s.amountReceived })
      payoutCompleted(row)
      await f.webhook(row); await f.webhook(row)
      expect((await f.api('GET', '/v1/orders/' + o.json.order_id)).json, t + c).toMatchObject({ payment_status: 'received', supplier_settlement: { status: 'paid' } })
      expect(f.calls.pay, t + c).toBe(1)
    }
  })

  it('a paid order that goes to review tells a person once; an order nobody could pay does not', async () => {
    const tell = vi.spyOn(PurchaseLedger.prototype as any, 'tell').mockResolvedValue(undefined)
    const run = async (received: string) => {
      const f = await open(ON), q = await ask(f, { chainId: '56', tokenSymbol: 'USDT' })
      const o = await f.api('POST', '/v1/orders', { body: orderBody(q.json.quote_id), idem: 'idem-' + crypto.randomUUID() }), row = f.rowOf(o.json.order_id)
      payin(row, { received: received === 'all' ? row.source.amount : received }); payoutCompleted(row)
      await f.webhook(row)
      return { f, id: o.json.order_id as string }
    }
    const short = await run('5')
    for (let i = 0; i < 3; i++) { step(); await short.f.ledger.alarm() }
    expect(tell).toHaveBeenCalledTimes(1)
    expect(tell.mock.calls[0]![0]).toMatch(new RegExp(`^Gift card order ${short.id} needs review: UNDERPAID\\.\\n.*USDT on chain 56, received 5 of `))
    tell.mockClear()
    // Bill paid, card never delivered.
    const late = await run('all')
    expect(late.f.calls.pay).toBe(1)
    await late.f.ledger.alarm()
    expect(tell).not.toHaveBeenCalled()
    step(61 * 60_000)
    await late.f.ledger.alarm(); step(); await late.f.ledger.alarm()
    expect(tell).toHaveBeenCalledTimes(1)
    expect(tell.mock.calls[0]![0]).toContain('needs review: DELIVERY_TIMEOUT')
    tell.mockRestore()
  })

  it('a small shortfall delivers the card only up to GIFT_SHORTFALL_BPS, and not at all by default', async () => {
    const run = async (bps: string | undefined, received: string) => {
      const f = await open({ ...ON, GIFT_SHORTFALL_BPS: bps })
      f.intents.sourceAmount = '21.210001'
      const q = await ask(f, { chainId: '56', tokenSymbol: 'USDT' })
      const o = await f.api('POST', '/v1/orders', { body: orderBody(q.json.quote_id), idem: 'idem-' + crypto.randomUUID() })
      const row = f.rowOf(o.json.order_id)
      payin(row, { received }); payoutCompleted(row)
      await f.webhook(row)
      const j = (await f.api('GET', '/v1/orders/' + o.json.order_id)).json
      return [j.payment_status, j.case_reason ?? null, f.calls.pay ?? 0]
    }
    const review = ['review_required', 'UNDERPAID', 0], paid = ['received', null, 1]
    for (const off of [undefined, '', '0', '201', '2%', '-1', '1.5', '0200']) expect(await run(off, '21.21'), String(off)).toEqual(review)
    expect(await run('200', '21.1')).toEqual(paid)
    // 98% of 21.210001 is 20.78580098.
    expect(await run('200', '20.78580098')).toEqual(paid)
    expect(await run('200', '20.78580097')).toEqual(review)
    expect(await run('52', '20.79')).toEqual(review)
    // ZEC without its own floor upstream still needs the full amount.
    const z = await open({ ...ON, GIFT_SHORTFALL_BPS: '200' })
    z.intents.zecRow = { amount: '0.05', minAcceptedAmount: undefined }
    const q = await ask(z, { chainId: '9133', tokenSymbol: 'ZEC' })
    const o = await z.api('POST', '/v1/orders', { body: orderBody(q.json.quote_id), idem: 'idem-' + crypto.randomUUID() })
    const row = z.rowOf(o.json.order_id)
    payin(row, { received: '0.0499' })
    expect((await z.api('GET', '/v1/orders/' + o.json.order_id)).json.case_reason).toBe('UNDERPAID')
  })

  it('a Lightning order shows its invoice in BTC, and only an invoice for exactly that amount', async () => {
    const LN = { chainId: 'lightning', tokenSymbol: 'BTC' }
    const buyLn = async (lnRow?: Record<string, unknown>) => {
      const f = await open()
      f.intents.lnRow = lnRow
      const q = await ask(f, LN)
      return { f, o: (await f.api('POST', '/v1/orders', { body: orderBody(q.json.quote_id), idem: 'idem-' + crypto.randomUUID() })).json }
    }
    const { f, o } = await buyLn()
    expect(o.next_action.payment).toMatchObject({ ...LN, amount: '0.00044752', decimals: 8, receiverAddress: 'lnbc447520n1' + 'q'.repeat(300) })
    const row = f.rowOf(o.order_id)
    payin(row); row.source.amountReceived = null
    expect((await f.api('GET', '/v1/orders/' + o.order_id)).json).toMatchObject({ payment_status: 'received', paid: { amount: '0.00044752', currency: 'BTC' } })
    for (const bad of [{ lnInvoice: undefined }, { lnInvoice: 'lnbc447530n1' + 'q'.repeat(300) }, { lnInvoice: 'lnbc1' + 'q'.repeat(300) }, { lnInvoice: 'lntb447520n1' + 'q'.repeat(300) }, { amountUnit: undefined }, { amount: '0.00044752' }, { receiverAddress: 'bc1' + 'q'.repeat(39) }])
      expect((await buyLn(bad)).o, JSON.stringify(bad).slice(0, 40)).toMatchObject({ payment_status: 'review_required', case_reason: 'PAYMENT_EVIDENCE_MISMATCH' })
  })

  it('every offered coin opens a payable order from the live response shape', async () => {
    const evm = '0x' + '00'.repeat(20)
    const live: [string, string, string, string, string | undefined][] = [
      ['1', 'ETH', evm, '0.0162', undefined], ['8453', 'ETH', evm, '0.0162', undefined], ['42161', 'ETH', evm, '0.0162', undefined],
      ['56', 'BNB', evm, '0.0465', undefined], ['137', 'POL', evm, '349.32', undefined],
      ['900', 'SOL', 'native', '0.3611', '4Nd1mYVv8ok3Y2rVYbqBWAfJ8Tj6C1W3QeZ5r3n9wXyK'],
    ]
    for (const [chainId, tokenSymbol, tokenAddress, amount, receiver] of live) {
      const f = await open({ ...ON, NATIVE_SOURCES: 'ETH@1,ETH@8453,ETH@42161,BNB@56,POL@137,SOL@900' })
      Object.assign(f.intents, { sourceTokenAddress: tokenAddress, sourceAmount: amount, sourceReceiver: receiver })
      const q = await ask(f, { chainId, tokenSymbol })
      expect(q.json.status, tokenSymbol + chainId).toBe('payable')
      const o = await f.api('POST', '/v1/orders', { body: orderBody(q.json.quote_id), idem: 'idem-' + crypto.randomUUID() })
      expect(o.json, tokenSymbol + chainId).toMatchObject({ payment_status: 'awaiting_funds', next_action: { type: 'pay', payment: { chainId, tokenSymbol, amount } } })
    }
  })

  it('the estimate carries a bill expiry, without which upstream prices no ZEC', async () => {
    const f = await open()
    f.intents.dryrun = Response.json({ status: 'dryrun', source: { tokenSymbol: 'ZEC', amount: '0.07869693' } })
    expect((await ask(f)).json.source_estimate).toEqual({ amount: '0.07869693', currency: 'ZEC' })
    expect(Date.parse(f.intents.dryruns[0].metadata.merchant_link_expires_at) - Date.now()).toBe(60 * 60_000)
  })

  it('the public Bitrefill create never opens ZEC', async () => {
    const f = await fixture({ ...ON, BITREFILL_FUNDER_ALLOWED_INVOICES: '*' })
    const r = await handleCreateInvoice(new Request(ORIGIN + '/v1/services/rozo-agent-api/create-invoice?beta=zec', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'bitrefill', bitrefill: { invoiceId: crypto.randomUUID(), address: SINK, amount: '30.5', expiresAt: new Date(Date.now() + 55 * 60_000).toISOString() }, source: ZEC }) }), f.env)
    expect(r.status).toBe(400)
    expect(f.calls['intents:create'] ?? 0).toBe(0)
  })

  it('shows one t1 address, pay_by is the 30 minute price lock, and settles once', async () => {
    const f = await open(), o = await buyZec(f), row = f.rowOf(o.order_id)
    expect(row.metadata).toMatchObject({ zec_refund_address_none: true, merchant_link_expires_at: row.metadata.bitrefillExpiresAt })
    expect(o.next_action).toMatchObject({ type: 'pay', payment: { ...ZEC, amount: '0.07869693', decimals: 8, receiverAddress: 't1' + 'a'.repeat(33) } })
    expect(o.next_action.pay_by).toBe(row.quoteExpiresAt)
    payin(row); payoutCompleted(row)
    await f.webhook(row); await f.webhook(row)
    expect(f.calls.pay).toBe(1)
    expect(await read(f, o.order_id)).toMatchObject({ payment_status: 'received', supplier_settlement: { status: 'paid' } })
  })

  it('a payment seen before the lock ends is never answered with requote, and settles when it confirms after it', async () => {
    const f = await open(), o = await buyZec(f), row = f.rowOf(o.order_id), payBy = Date.parse(o.next_action.pay_by)
    at(payBy - 30_000)
    block(row, { payinState: 'seen', receivedZat: '7869693' })
    expect(await read(f, o.order_id)).toMatchObject({ payment_status: 'awaiting_funds', payment_detected: true, next_action: { type: 'wait' } })
    at(payBy + 3 * 60_000)
    expect(await read(f, o.order_id)).toMatchObject({ payment_status: 'awaiting_funds', next_action: { type: 'wait' } })
    payin(row); payoutCompleted(row)
    await f.webhook(row)
    expect(f.calls.pay).toBe(1)
  })

  it('a payment first read after the order expired reopens the wait; one that vanishes expires again', async () => {
    const f = await open(), o = await buyZec(f), row = f.rowOf(o.order_id), payBy = Date.parse(o.next_action.pay_by)
    at(payBy + 1000)
    expect(await read(f, o.order_id)).toMatchObject({ payment_status: 'awaiting_funds', next_action: { type: 'wait' } })
    at(payBy + 3 * 60_000 + 1000)
    expect((await read(f, o.order_id)).next_action.type).toBe('requote')
    block(row, { payinState: 'confirming', receivedZat: '7869693' })
    at(payBy + 4 * 60_000)
    expect((await read(f, o.order_id)).next_action.type).toBe('wait')
    block(row, { payinState: 'expired', receivedZat: '0' })
    at(payBy + 5 * 60_000)
    const gone = await read(f, o.order_id)
    expect(gone).toMatchObject({ payment_status: 'expired', next_action: { type: 'requote' } })
    expect(gone.payment_detected).toBeUndefined()
  })

  it('short within the stated tolerance settles; below it, late or too late for the bill goes to review unpaid', async () => {
    const f = await open(), ok = await buyZec(f), row = f.rowOf(ok.order_id)
    payin(row, { received: '0.07715847' }); payoutCompleted(row)
    await f.webhook(row)
    expect(f.calls.pay).toBe(1)
    const cases: [string, (row: any, payBy: number) => void][] = [
      ['UNDERPAID', r => { payin(r, { received: '0.07715846' }); payoutCompleted(r) }],
      ['UNDERPAID', r => block(r, { payinState: 'underpaid', receivedZat: '100' })],
      ['LATE_PAYIN', (r, t) => { at(t + 60_000); block(r, { payinState: 'late_review', receivedZat: '7869693' }) }],
      ['LATE_PAYIN', (r, t) => { at(t + 21 * 60_000); payin(r); payoutCompleted(r) }],
      // Still unconfirmed when the bill can no longer be paid: never an endless wait.
      ['LATE_PAYIN', (r, t) => { at(t + 21 * 60_000); block(r, { payinState: 'confirming', receivedZat: '7869693' }) }],
    ]
    for (const [reason, act] of cases) {
      const g = await open(), o = await buyZec(g), r = g.rowOf(o.order_id)
      act(r, Date.parse(o.next_action.pay_by))
      expect(await read(g, o.order_id)).toMatchObject({ payment_status: 'review_required', case_reason: reason })
      await g.webhook(r)
      expect(g.calls.pay ?? 0).toBe(0)
    }
  })

  it('the upstream tolerance is capped at 2%', () => {
    expect(zecMinAmount({ source: { amount: '1', minAcceptedAmount: '0.98' } })).toBe('0.98')
    expect(zecMinAmount({ source: { amount: '1', minAcceptedAmount: '0.995' } })).toBe('0.995')
    // A real 20 USD order: upstream takes 5% less, a card is delivered for at most 2% less.
    expect(zecMinAmount({ source: { amount: '0.03214002', minAcceptedAmount: '0.03054894' } })).toBe('0.0314972196')
    for (const bad of ['0', '1.1', undefined, 'x']) expect(zecMinAmount({ source: { amount: '1', minAcceptedAmount: bad } })).toBeUndefined()
  })

  it('an older open bill is replaced for ZEC, and still shared by the other coins', async () => {
    const f = await open(), USDC = { chainId: '8453', tokenSymbol: 'USDC' }
    expect((await ask(f, USDC)).json.status).toBe('payable')
    at(Date.now() + 10 * 60_000)
    expect((await ask(f, USDC)).json.status).toBe('payable')
    expect(f.calls['bitrefill:invoice']).toBe(1)
    at(Date.now() + 3 * 60_000)
    expect((await ask(f)).json).toMatchObject({ status: 'payable' })
    expect(f.calls['bitrefill:invoice']).toBe(2)
    expect((await ask(f)).json.status).toBe('payable')
    expect(f.calls['bitrefill:invoice']).toBe(2)
  })

  it('a wrong address, memo, precision or missing lock shows no payment instructions', async () => {
    for (const zecRow of [{ receiverAddress: 'u1' + 'a'.repeat(60) }, { receiverMemo: 'x' }, { amount: '0.123456789' }, { tokenAddress: '0x' + '1'.repeat(40) }]) {
      const f = await open()
      f.intents.zecRow = zecRow
      expect(await buyZec(f)).toMatchObject({ payment_status: 'review_required', case_reason: 'PAYMENT_EVIDENCE_MISMATCH' })
    }
    const f = await open()
    f.intents.quoteExpiresAt = ''
    expect((await buyZec(f)).payment_status).toBe('review_required')
  })

  it('a stated refusal closes the order only when no order was left behind; switched off means requote', async () => {
    const f = await open()
    f.intents.zecRefusal = 'ZEC_NOT_ENABLED'
    expect(await buyZec(f)).toMatchObject({ case_reason: 'PAYMENT_OPEN_REFUSED:ZEC_NOT_ENABLED', next_action: { type: 'requote' } })
    const g = await open()
    Object.assign(g.intents, { zecRefusal: 'ZEC_NOT_ENABLED', leaveRow: true })
    expect((await buyZec(g)).case_reason).toBeUndefined()
    const h = await open(), q = await ask(h)
    h.env.GIFT_ZEC_ENABLED = 'false'
    expect(await h.api('POST', '/v1/orders', { body: orderBody(q.json.quote_id), idem: 'idem-zec-off01' })).toMatchObject({ status: 409, json: { reason: 'source_unavailable' } })
  })
})

describe('USDT and TRX on TRON, USDT on TON', () => {
  const b = BRANDS[0]
  const TRON = { chainId: '728126428', tokenSymbol: 'USDT' }, TRX = { chainId: '728126428', tokenSymbol: 'TRX' }, TON = { chainId: '1600', tokenSymbol: 'USDT' }
  const FLAG = { GIFT_TRON_USDT_ENABLED: TRON, GIFT_TRX_ENABLED: TRX, GIFT_TON_USDT_ENABLED: TON }
  const ON = { GIFT_TRON_USDT_ENABLED: 'true', GIFT_TRX_ENABLED: 'true', GIFT_TON_USDT_ENABLED: 'true', GIFT_SHORTFALL_BPS: '200' }
  async function open(env: Record<string, unknown> = ON) { const f = await fixture(env); await f.bind(); return f }
  const ask = (f: F, source: typeof TRON, q = '') => f.api('POST', '/v1/quotes' + q, { body: quoteBody(b, source) })
  const order = (f: F, quote: string) => f.api('POST', '/v1/orders', { body: orderBody(quote), idem: 'idem-' + crypto.randomUUID() })
  async function bought(f: F, source: typeof TRON) {
    const q = (await ask(f, source)).json
    expect(q.status).toBe('payable')
    const o = await order(f, q.quote_id)
    expect(o.status).toBe(201)
    return { q, o: o.json, row: f.rowOf(o.json.order_id) }
  }
  const read = async (f: F, id: string) => { step(); return (await f.api('GET', '/v1/orders/' + id)).json }
  /** The paid row as the live API returns it: Base USDC source, no received amount, the evidence in source.alpha. */
  const paid = (row: any, o: any, source: typeof TRON, patch: Record<string, unknown> = {}, when = Date.now()) => {
    const atomic = String(Math.round(Number(o.next_action.payment.amount) * 1e6)), ton = source.chainId === '1600'
    row.status = 'payment_payin_completed'
    row.source.confirmedAt = new Date(when).toISOString()
    row.source.alpha = { network: ton ? 'ton' : 'tron', chainId: source.chainId, token: source.tokenSymbol, receivingAddress: ton ? TON_RAW : TRON_ADDRESS, txHash: 'synthetic', eventIndex: '0',
      amountAtomic: atomic, reservedAmountAtomic: atomic, paymentReference: ton ? '100228' : null, matchStatus: 'matched', ...patch }
  }

  it('each coin has its own switch, and beta is for marked pages only', async () => {
    for (const [flag, source] of Object.entries(FLAG)) {
      const f = await open({ [flag]: 'beta' })
      for (const other of Object.values(FLAG)) expect((await ask(f, other)).status).toBe(422)
      const pairs = async (q: string) => (await f.api('GET', '/v1/catalog/' + b.product + q)).json.purchase_schema.properties.source['x-allowed-pairs']
      expect(await pairs('')).not.toContainEqual(source)
      expect((await pairs('?beta=xlm,zec')).filter((p: any) => ['1600', '728126428'].includes(p.chainId))).toEqual([source])
      expect((await ask(f, source, '?beta=zec')).json.status).toBe('payable')
    }
    const off = await open({ GIFT_TRX_ENABLED: 'TRUE' })
    expect((await ask(off, TRX)).status).toBe(422)
  })

  it('shows the fee on the quote, and only the option address on the order; pays the bill once', async () => {
    for (const source of Object.values(FLAG)) {
      const f = await open(), { q, o, row } = await bought(f, source)
      const ton = source.chainId === '1600', free = source !== TRON, total = Number(q.total.amount)
      const fee = free ? 0 : Math.max(total / 100, 0.3)
      if (free) { expect(q).not.toHaveProperty('network_fee'); expect(o).not.toHaveProperty('network_fee') } else expect(Number(q.network_fee.amount)).toBeCloseTo(fee, 5)
      expect(o.network_fee).toEqual(q.network_fee)
      const p = o.next_action.payment
      expect(p).toMatchObject({ ...source, decimals: 6, receiverAddress: ton ? tonRawToFriendly(TON_RAW) : TRON_ADDRESS })
      expect(p.memo).toBeUndefined()
      if (source.tokenSymbol === 'USDT') { const extra = Number(p.amount) - total - fee; expect(extra).toBeGreaterThanOrEqual(-1e-6); expect(extra).toBeLessThan(0.01) }
      expect(JSON.stringify(o)).not.toContain(DEPOSIT_BASE)
      expect(Date.parse(o.next_action.pay_by)).toBeLessThanOrEqual(Date.parse(f.order(o.order_id).invoice.expires_at) - 600_000)
      expect(f.intents.alphaBodies[0]).toMatchObject({ merchantOrderId: row.orderId, providerInvoiceKey: row.orderId, baseServiceUsd: Number(row.metadata.original), token: source.tokenSymbol })
      paid(row, o, source); payoutCompleted(row)
      await f.webhook(row); await f.webhook(row)
      expect(await read(f, o.order_id)).toMatchObject({ payment_status: 'received', supplier_settlement: { status: 'paid' }, paid: { currency: source.tokenSymbol } })
      expect(f.calls.pay).toBe(1)
    }
  })

  it('a price with fractions of a cent is paid rounded up to the next cent, and not a cent more', async () => {
    for (const [source, cents, networkFee] of [[TON, '20.13', undefined], [TRON, '20.43', '0.3']] as const) {
      const f = await open()
      const pay = () => openAlphaPayment({ ROZO_INTENTS_API_KEY: 'synthetic' } as any, { source, intents_order_id: 'bitrefill_x', pricing: { supplier: '20.123456', total: '20.123456' } }, 'pay', Date.now())
      const r: any = await pay()
      expect(r).toMatchObject({ kind: 'ok', payment: { amount: cents } })
      expect(r.networkFee).toBe(networkFee)
      f.intents.alphaPatch = { grossUsd: Number(cents) + 0.01 }
      expect(await pay()).toEqual({ kind: 'refused', reason: 'FEE_CHANGED' })
    }
  })

  it('short, over, topped up, late and foreign payments', async () => {
    const run = async (patch: (atomic: number) => Record<string, unknown>, after = 60_000, source = TON) => {
      const f = await open(), { o, row } = await bought(f, source)
      const n = Math.round(Number(o.next_action.payment.amount) * 1e6)
      step(after)
      paid(row, o, source, patch(n)); payoutCompleted(row)
      await f.webhook(row)
      const j = await read(f, o.order_id)
      return [j.payment_status, j.case_reason ?? null, f.calls.pay ?? 0]
    }
    const ok = ['received', null, 1], review = (r: string) => ['review_required', r, 0]
    expect(await run(n => ({ amountAtomic: String(Math.ceil(n * 0.99)) }))).toEqual(ok)
    expect(await run(n => ({ amountAtomic: String(Math.floor(n * 1.05)) }))).toEqual(ok)
    expect(await run(n => ({ amountAtomic: '2000000', topUp: { totalAtomic: String(n), legs: [] } }))).toEqual(ok)
    expect(await run(n => ({ amountAtomic: String(Math.floor(n * 0.97)) }))).toEqual(review('UNDERPAID'))
    expect(await run(() => ({ receivingAddress: '0:' + 'cd'.repeat(32) }))).toEqual(review('PAYIN_EVIDENCE_MISMATCH'))
    expect(await run(() => ({ reservedAmountAtomic: '1' }))).toEqual(review('PAYIN_EVIDENCE_MISMATCH'))
    expect(await run(() => ({ token: 'TON' }))).toEqual(review('PAYIN_EVIDENCE_MISMATCH'))
    expect(await run(() => ({}), 60_000, TRX)).toEqual(ok)
    // After pay_by (50 minutes) but well before the bill ends: still delivered.
    expect(await run(() => ({}), 52 * 60_000)).toEqual(ok)
    expect(await run(() => ({}), 56 * 60_000)).toEqual(review('LATE_PAYIN'))
  })

  it('hides the address at pay_by, waits for a payment on its way, then asks for a new quote', async () => {
    const f = await open(), { o } = await bought(f, TRON)
    step(Date.parse(o.next_action.pay_by) - Date.now() + 1000)
    const late = await read(f, o.order_id)
    expect(late).toMatchObject({ payment_status: 'awaiting_funds', next_action: { type: 'wait' } })
    expect(JSON.stringify(late)).not.toContain(TRON_ADDRESS)
    step(6 * 60_000)
    expect(await read(f, o.order_id)).toMatchObject({ payment_status: 'expired', next_action: { type: 'requote' } })
  })

  it('a shortfall that is not credited goes to review instead of asking for the full amount again', async () => {
    const f = await open(), { o, row } = await bought(f, TRON)
    row.amountMismatch = { direction: 'underpay', receivedAmount: '5', canTopUp: true }
    expect(await read(f, o.order_id)).toMatchObject({ payment_status: 'review_required', case_reason: 'UNDERPAID' })
    expect(f.calls.pay ?? 0).toBe(0)
  })

  it('a refused, changed or unreadable option never shows an address', async () => {
    const refuse: [Response | Error | undefined, Record<string, unknown>, string][] = [
      [Response.json({ error: 'pool_exhausted' }, { status: 503 }), {}, 'POOL_EXHAUSTED'], [Response.json({ error: 'daily_budget_exhausted' }, { status: 422 }), {}, 'DAILY_BUDGET_EXHAUSTED'],
      [undefined, { grossUsd: 99 }, 'FEE_CHANGED'], [undefined, { expectedAmountAtomic: '1' }, 'OPTION_INVALID'], [undefined, { expired: true }, 'OPTION_EXPIRED'],
    ]
    for (const [answer, patch, reason] of refuse) {
      const f = await open()
      f.intents.alpha = answer; f.intents.alphaPatch = patch
      const q = await ask(f, TRON), o = await order(f, q.json.quote_id)
      expect(o.json).toMatchObject({ payment_status: 'expired', case_reason: 'PAYMENT_OPEN_REFUSED:' + reason, next_action: { type: 'requote' } })
    }
    const high = await open()
    const hq = (await ask(high, TRX)).json
    high.intents.alphaPatch = { grossUsd: Number(hq.total.amount) * 1.05 + 0.5 }
    expect((await order(high, hq.quote_id)).json.case_reason).toBe('PAYMENT_OPEN_REFUSED:FEE_CHANGED')
    // A flat fee on top of the 1% in the rate (20.00: 20.50 instead of 20.23) is too much as well.
    const trx = (gross: number) => {
      high.intents.alphaPatch = { grossUsd: gross }
      return openAlphaPayment({ ROZO_INTENTS_API_KEY: 'synthetic' } as any, { source: TRX, intents_order_id: 'bitrefill_x', pricing: { supplier: '20', total: '20' } }, 'pay', Date.now())
    }
    expect(await trx(20.503484)).toEqual({ kind: 'refused', reason: 'FEE_CHANGED' })
    expect(await trx(20.225)).toMatchObject({ kind: 'ok' })
    expect(await trx(20.225)).not.toHaveProperty('networkFee')
    // A lower fee upstream is the one shown.
    const low = await open()
    const lq = (await ask(low, TRON)).json
    low.intents.alphaPatch = { grossUsd: Number(lq.total.amount) + 0.1 }
    expect((await order(low, lq.quote_id)).json.network_fee.amount).toBe('0.1')
    // Upstream down: the order waits, recovers, and gives up after 15 minutes.
    const f = await open()
    f.intents.alpha = Error('timeout')
    const q = await ask(f, TRON), o = await order(f, q.json.quote_id)
    expect(o.json).toMatchObject({ payment_status: 'awaiting_funds', next_action: { type: 'wait' } })
    f.intents.alpha = undefined
    expect((await read(f, o.json.order_id)).next_action.type).toBe('pay')
    const g = await open()
    g.intents.alpha = Response.json({}, { status: 502 })
    const p = await order(g, (await ask(g, TON)).json.quote_id)
    step(16 * 60_000)
    expect((await read(g, p.json.order_id)).case_reason).toBe('PAYMENT_OPEN_REFUSED:OPTION_TIMEOUT')
  })

  it('one buyer holds at most three TRON addresses with unpaid orders', async () => {
    const f = await open(), ids: string[] = []
    const state = async (id: string, s: string) => f.store.put('o:' + id, { ...await f.store.get<any>('o:' + id), state: s })
    for (let i = 0; i < 3; i++) {
      const o = await order(f, (await ask(f, i % 2 ? TRX : TRON)).json.quote_id)
      expect(o.status).toBe(201); ids.push(o.json.order_id); step()
    }
    expect((await ask(f, TRON)).json).toMatchObject({ status: 'indicative', reason: 'source_unpaid_orders' })
    expect((await ask(f, TON)).json.status).toBe('payable')
    // A quote taken earlier does not get around it.
    await state(ids[0]!, 'payment_received')
    const q = (await ask(f, TRON)).json
    await state(ids[0]!, 'awaiting_payment')
    expect(await order(f, q.quote_id)).toMatchObject({ status: 409, json: { error: 'REQUOTE_REQUIRED' } })
    // Expired still rests; paid, refused and old ones do not count.
    await state(ids[0]!, 'expired')
    expect((await ask(f, TRX)).json.reason).toBe('source_unpaid_orders')
    for (const s of ['payment_received', 'manual_review', 'ready', 'cancelled']) {
      await state(ids[0]!, s); step()
      expect((await ask(f, TRX)).json.reason, s).not.toBe('source_unpaid_orders')
    }
    await state(ids[0]!, 'expired')
    for (const [hours, reason] of [[48, 'source_unpaid_orders'], [50, undefined]] as const) {
      await f.store.put('o:' + ids[0]!, { ...await f.store.get<any>('o:' + ids[0]!), created: Date.now() - hours * 3600_000 }); step()
      expect((await ask(f, TRX)).json.reason).toBe(reason)
    }
  })

  it('TRON orders stop while gift orders hold their share of addresses; TON goes on', async () => {
    const f = await open(), q = await ask(f, TRX), p = await ask(f, TRON), t = Date.now(), H = 3600_000
    const held = (n: number, age: number) => Array.from({ length: n }, () => t - age)
    await f.store.put('gift-tron-held-v1', held(GIFT_TRON_HELD_MAX, 48 * H))
    expect((await ask(f, TRON)).json).toMatchObject({ status: 'indicative', reason: 'source_busy' })
    expect(await order(f, q.json.quote_id)).toMatchObject({ status: 409, json: { error: 'REQUOTE_REQUIRED' } })
    expect((await ask(f, TON)).json.status).toBe('payable')
    // An address rested for two days counts no more; this order takes the last place.
    const tell = vi.spyOn(PurchaseLedger.prototype as any, 'tell').mockResolvedValue(undefined)
    await f.store.put('gift-tron-held-v1', [...held(5, 50 * H), ...held(GIFT_TRON_HELD_MAX - 1, 47 * H)])
    expect((await order(f, q.json.quote_id)).status).toBe(201)
    expect(await f.store.get('gift-tron-held-v1')).toHaveLength(GIFT_TRON_HELD_MAX)
    expect(tell).toHaveBeenCalledTimes(1)
    expect(tell.mock.calls[0]![0]).toContain('at their limit')
    expect((await order(f, p.json.quote_id)).status).toBe(409)
    expect(tell).toHaveBeenCalledTimes(1)
    tell.mockRestore()
  })
})

describe('second supplier account (GIFT_SUPPLIER_US_PRODUCTS)', () => {
  const US = { GIFT_SUPPLIER_US_PRODUCTS: 'openai-usa, steam-usa', BITREFILL_US_API_KEY: 'synthetic-us-key' }
  const STEAM = BRANDS.find(x => x.product === 'steam-usa')!, NETFLIX = BRANDS.find(x => x.product === 'netflix-usa')!
  /** Which key each supplier request carried, oldest first. */
  const used = (f: F) => f.net.mock.calls.filter((c: any) => String(c[0]).startsWith('https://api.bitrefill.com')).map((c: any) => [new URL(String(c[0])).pathname.split('/')[2], c[1].headers.Authorization === 'Bearer synthetic-us-key' ? 'us' : 'first'])
  const deliver = async (f: F, orderId: string) => {
    const row = f.rowOf(orderId)
    payin(row); payoutCompleted(row); step()
    await f.webhook(row); step()
    f.bitrefill.delivered.add(f.order(orderId).invoice.invoice_id)
    const before = used(f).length; step()
    const v = (await f.api('GET', '/v1/orders/' + orderId)).json
    return { v, keys: used(f).slice(before) }
  }
  it('a listed card is read, bought and delivered with the second key; others never touch it', async () => {
    const f = await fixture(US)
    await f.bind()
    const { o } = await buy(f, STEAM)
    expect(new Set(used(f).map(x => x[1]))).toEqual(new Set(['us']))
    expect(used(f).map(x => x[0])).toContain('invoices')
    expect(f.order(o.order_id).selection.account).toBe('us')
    const d = await deliver(f, o.order_id)
    expect(d.v.fulfillment_status).toBe('ready_to_claim')
    expect(d.keys).toEqual([['invoices', 'us'], ['orders', 'us']])
    const before = used(f).length
    const n = await buy(f, NETFLIX)
    expect(new Set(used(f).slice(before).map(x => x[1]))).toEqual(new Set(['first']))
    expect(f.order(n.o.order_id).selection).not.toHaveProperty('account')
  })
  it('an open order keeps its account when the list changes, in both directions', async () => {
    const f = await fixture(US)
    await f.bind()
    const a = await buy(f, STEAM)
    f.env.GIFT_SUPPLIER_US_PRODUCTS = ''
    expect(await deliver(f, a.o.order_id)).toMatchObject({ v: { fulfillment_status: 'ready_to_claim' }, keys: [['invoices', 'us'], ['orders', 'us']] })
    const g = await fixture({ ...US, GIFT_SUPPLIER_US_PRODUCTS: '' })
    await g.bind()
    const b = await buy(g, STEAM)
    g.env.GIFT_SUPPLIER_US_PRODUCTS = 'steam-usa'
    expect(await deliver(g, b.o.order_id)).toMatchObject({ v: { fulfillment_status: 'ready_to_claim' }, keys: [['invoices', 'first'], ['orders', 'first']] })
  })
  it('a missing second key refuses the card instead of using the first account', async () => {
    const f = await fixture({ ...US, BITREFILL_US_API_KEY: undefined })
    await f.bind()
    expect((await f.api('GET', '/v1/catalog/steam-usa')).json.inventory_status).toBe('unknown')
    expect((await f.api('POST', '/v1/quotes', { body: quoteBody(STEAM) })).status).not.toBe(201)
    expect(used(f)).toEqual([])
  })
  it('the account and keys never reach a buyer or a log', async () => {
    const f = await fixture(US)
    await f.bind()
    await buy(f, STEAM)
    const out = f.responses.join('\n') + logs.join('\n')
    expect(out).not.toContain('synthetic-us-key')
    expect(out).not.toContain('"account"')
  })
})

describe('refused card alert', () => {
  const setup = () => {
    const m = new Map<string, any>()
    const store: any = { get: async (k: string) => m.get(k), put: async (k: string, v: any) => { m.set(k, structuredClone(v)) }, delete: async (k: string) => m.delete(k), transaction: async (fn: any) => fn(store) }
    const led = new PurchaseLedger({ store, env: {} } as any) as any
    const told: string[] = []
    led.tell = async (t: string) => { told.push(t) }
    return { led, told, p: { brand: 'OPENAI', billing_country: 'US', face_currency: 'USD', product_id: 'openai-usa' } }
  }
  it('second failure in a row alerts once, recovery alerts once', async () => {
    const { led, told, p } = setup()
    await led.watchPinned(p, 'http_403 country_restricted'); expect(told).toHaveLength(0)
    await led.watchPinned(p, 'http_403 country_restricted'); await led.watchPinned(p, 'http_403 country_restricted')
    expect(told).toHaveLength(1); expect(told[0]).toContain('openai-usa'); expect(told[0]).toContain('country_restricted')
    await led.watchPinned(p, null); await led.watchPinned(p, null)
    expect(told).toHaveLength(2)
  })
  it('one blip never alerts', async () => {
    const { led, told, p } = setup()
    await led.watchPinned(p, 'transport'); await led.watchPinned(p, null); await led.watchPinned(p, 'transport')
    expect(told).toHaveLength(0)
  })
  it('the refusal reason carries the supplier machine code only', async () => {
    const read = async (body: string) => { const d: DetailDiag = {}; await readBitrefillProductJson('k', 'openai-usa', (async () => new Response(body, { status: 403 })) as typeof fetch, d).catch(() => {}); return d.reason }
    expect(await read(JSON.stringify({ error_code: 'country_restricted', message: 'secret text (CN)' }))).toBe('http_403 country_restricted')
    expect(await read(JSON.stringify({ error_code: 'Bad code 1' }))).toBe('http_403')
    expect(await read('<html>')).toBe('http_403')
  })
})

describe('backup supplier account (GIFT_SUPPLIER_FALLBACK_ENABLED)', () => {
  const ON = { GIFT_SUPPLIER_US_PRODUCTS: 'openai-usa', BITREFILL_US_API_KEY: 'synthetic-us-key', GIFT_SUPPLIER_FALLBACK_ENABLED: 'true' }
  const STEAM = BRANDS.find(x => x.product === 'steam-usa')!
  const used = (f: F) => f.net.mock.calls.filter((c: any) => String(c[0]).startsWith('https://api.bitrefill.com')).map((c: any) => (c[1].method ?? 'GET') + ' ' + new URL(String(c[0])).pathname.split('/')[2] + ' ' + (c[1].headers.Authorization === 'Bearer synthetic-us-key' ? 'us' : 'first'))
  it('healthy first account: the second one is never called', async () => {
    const f = await fixture(ON); await f.bind()
    const { o } = await buy(f, STEAM)
    expect(used(f).every(x => x.endsWith('first'))).toBe(true)
    expect(f.order(o.order_id).selection).not.toHaveProperty('account')
  })
  for (const why of [401, 403, 429, 503, 'drop'] as const) it('first account read fails with ' + why + ': the second reads, buys and delivers', async () => {
    const f = await fixture(ON); await f.bind()
    f.bitrefill.refuse = a => a === 'first' ? why : undefined
    const { o } = await buy(f, STEAM)
    expect(used(f).filter(x => x.startsWith('POST'))).toEqual(['POST invoices us'])
    expect(f.order(o.order_id).selection.account).toBe('us')
    f.bitrefill.refuse = undefined
    const row = f.rowOf(o.order_id); payin(row); payoutCompleted(row); step(); await f.webhook(row); step()
    f.bitrefill.delivered.add(f.order(o.order_id).invoice.invoice_id)
    const before = used(f).length; step()
    expect((await f.api('GET', '/v1/orders/' + o.order_id)).json.fulfillment_status).toBe('ready_to_claim')
    expect(used(f).slice(before)).toEqual(['GET invoices us', 'GET orders us'])
  })
  it('a 404 is about the card: no second account', async () => {
    const f = await fixture(ON); await f.bind()
    f.bitrefill.refuse = (_a, _m, path) => path.startsWith('/v2/products/') ? 404 : undefined
    expect((await f.api('GET', '/v1/catalog/steam-usa')).json.inventory_status).toBe('unknown')
    expect(used(f)).toEqual(['GET products first'])
  })
  it('invoice refused (429): created once on the second account, stored with it', async () => {
    const f = await fixture(ON); await f.bind()
    f.bitrefill.refuse = (a, m) => a === 'first' && m === 'POST' ? 429 : undefined
    const { o } = await buy(f, STEAM)
    expect(used(f).filter(x => x.startsWith('POST'))).toEqual(['POST invoices first', 'POST invoices us'])
    expect(f.order(o.order_id).selection.account).toBe('us')
    expect(f.calls['bitrefill:invoice']).toBe(1)
  })
  for (const why of ['drop', 502] as const) it('invoice outcome unknown (' + why + '): never created again on the other account', async () => {
    const f = await fixture(ON); await f.bind()
    f.bitrefill.refuse = (_a, m) => m === 'POST' ? why : undefined
    await f.api('POST', '/v1/quotes', { body: quoteBody(STEAM) })
    expect(used(f).filter(x => x.startsWith('POST'))).toEqual(['POST invoices first'])
  })
  it('switch off: no fallback for reads or invoices', async () => {
    const f = await fixture({ ...ON, GIFT_SUPPLIER_FALLBACK_ENABLED: 'false' }); await f.bind()
    f.bitrefill.refuse = (a, m) => a === 'first' && m === 'POST' ? 403 : undefined
    await f.api('POST', '/v1/quotes', { body: quoteBody(STEAM) })
    expect(used(f).every(x => x.endsWith('first'))).toBe(true)
  })
  it('a card listed for the second account never falls back to the first', async () => {
    const f = await fixture({ ...ON, GIFT_SUPPLIER_US_PRODUCTS: 'steam-usa' }); await f.bind()
    f.bitrefill.refuse = () => 403
    await f.api('GET', '/v1/catalog/steam-usa')
    expect(used(f)).toEqual(['GET products us'])
  })
})

describe('pinned card check', () => {
  const run = async (f: F) => { const l = (f.ledger as any).purchase(); await l.sweepPinned() }
  const alerts = (f: F) => { const l = (f.ledger as any).purchase(), told: string[] = []; l.tell = async (t: string) => { told.push(t) }; return told }
  it('reads every pinned card in turn without visitors; a refused one is told after the repeat read', async () => {
    const f = await fixture({ GIFT_PINNED_SWEEP_ENABLED: 'true' }); await f.bind()
    const told = alerts(f)
    f.bitrefill.refuse = (_a, _m, path) => path.endsWith('/netflix-usa') ? 403 : undefined
    await run(f); expect(told).toHaveLength(0)
    await run(f); expect(f.calls['bitrefill:product'] ?? 0).toBe(0)
    step(6 * 60_000 + 1); await run(f)
    expect(told).toHaveLength(1); expect(told[0]).toContain('netflix-usa'); expect(told[0]).toContain('country_restricted')
    step(3 * 3_600_000); await run(f)
    expect(f.calls['bitrefill:product']).toBe(1)
  })
  it('off by default', async () => {
    const f = await fixture(); await f.bind(); const n = f.fetches()
    await run(f); expect(f.fetches()).toBe(n)
  })
  it('at most 5 refused card messages per UTC day', async () => {
    const f = await fixture(); const told = alerts(f), l = (f.ledger as any).purchase()
    for (let i = 0; i < 8; i++) for (let k = 0; k < 2; k++) await l.watchPinned({ product_id: 'card-' + i }, 'http_401')
    expect(told).toHaveLength(5); expect(told[4]).toContain('last such message today')
  })
})

describe('paid but no card after 5 minutes', () => {
  const setup = async () => {
    const f = await fixture(); await f.bind()
    const l = (f.ledger as any).purchase(), told: string[] = []
    const send = { ok: true }
    l.tell = async (t: string) => { told.push(t); return send.ok }
    const { o } = await buy(f, BRANDS[0]!)
    const row = f.rowOf(o.order_id); payin(row); payoutCompleted(row); step(); await f.webhook(row)
    return { f, l, told, send, id: o.order_id as string }
  }
  it('tells ops once, keeps checking and still delivers', async () => {
    const { f, l, told, id } = await setup()
    step(60_000); await l.alarm(); expect(told).toHaveLength(0)
    step(5 * 60_000); await l.alarm()
    expect(told).toHaveLength(1); expect(told[0]).toContain(id); expect(told[0]).toContain('no card after')
    step(60_000); await l.alarm(); expect(told).toHaveLength(1)
    f.bitrefill.delivered.add(f.order(id).invoice.invoice_id)
    step(60_000); await l.alarm()
    expect(f.order(id).state).toBe('ready'); expect(told).toHaveLength(1)
  })
  it('a message that could not be sent is tried again, then never repeated', async () => {
    const { l, told, send } = await setup()
    send.ok = false; step(6 * 60_000); await l.alarm(); expect(told).toHaveLength(1)
    send.ok = true; step(60_000); await l.alarm(); expect(told).toHaveLength(2)
    step(60_000); await l.alarm(); expect(told).toHaveLength(2)
  })
  it('a card delivered in time: no message', async () => {
    const { f, l, told, id } = await setup()
    f.bitrefill.delivered.add(f.order(id).invoice.invoice_id)
    step(60_000); await l.alarm(); step(10 * 60_000); await l.alarm()
    expect(f.order(id).state).toBe('ready'); expect(told).toHaveLength(0)
  })
})

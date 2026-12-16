/**
 * NEAR 1Click pilot coins: LTC@9001, DOGE@9003, BCH@9004 (founder 2026-12-13,
 * OpenRouter only). Same rail as near ZEC (deposit to a single-use 1Click
 * address, refund to the payer's own address), so this suite follows
 * create-invoice-zec.test.ts. Invariants from the shared spec:
 *   N1 ZEC and every other coin unchanged
 *   N2 near rail only (link floor = near value whatever ZEC_RAIL says)
 *   N3 refund address mandatory, checksum-verified per coin
 *   N4 default off: NATIVE_SOURCES_BETA + ?beta=<symbol>
 *   N5 OpenRouter (or rozotest_) only
 *   N6 per-order cap 500 on callerPays
 *   N7 offline: every fetch below is a local mock
 */

import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ZEC_REFUND_DIGEST_KEY,
  ZEC_CUSTODY_MIN_LINK_LIFE_MS,
  ZEC_MIN_LINK_LIFE_MS,
  handleCreateInvoice,
  nearPilotUpstreamError,
  refundAddressDigest,
  zecUpstreamError,
} from '../src/routes/create-invoice'
import { handleQuoteInvoice } from '../src/routes/pay-invoice-admin'
import { handleRozoWebhook } from '../src/routes/webhook'
import { allowedSources } from '../src/gift-cards/purchase-api'
import { classifyCreateFailure } from '../src/routes/create-failure-alert'
import {
  ALL_NATIVE_SOURCES,
  BETA_NATIVE_SOURCES,
  PUBLIC_BETA_NATIVE_SOURCES,
  NEAR_PILOT_MAX_USD,
  ORDER_CAP_USD,
  STABLE_SOURCES,
  ZEC_MAX_USD,
  isOpenRouterOnlyNativeSource,
  nativeMaxUsdBySource,
  nativeMaxUsdFor,
  nativeMinUsd,
  orderCapUsdFor,
  parseBetaNativeSources,
  parseNativeSources,
  signTestPaymentId,
  sourceMeta,
  supportedSources,
  withBetaSources,
  withoutOpenRouterOnlySources,
} from '../src/routes/native-sources'
import {
  decodeBase58Check,
  decodeCashAddr,
  isValidUtxoRefundAddress,
  resolveUtxoRefundAddress,
  type NearPilotSymbol,
} from '../src/routes/utxo-refund-address'
import { funderOrderCapAtomic } from '../src/funder-address'
import type { Env } from '../src/index'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'

// ── Independent address encoders (node:crypto, not the code under test) ─────

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
function b58encode(bytes: Uint8Array): string {
  let n = BigInt('0x' + (Buffer.from(bytes).toString('hex') || '0'))
  let out = ''
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out
    n /= 58n
  }
  for (const b of bytes) {
    if (b !== 0) break
    out = '1' + out
  }
  return out
}
function b58check(version: number, hash: Uint8Array): string {
  const payload = Buffer.concat([Buffer.from([version]), Buffer.from(hash)])
  const sum = createHash('sha256').update(createHash('sha256').update(payload).digest()).digest().subarray(0, 4)
  return b58encode(Buffer.concat([payload, sum]))
}
const BECH = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
function bechPolymod(v: number[]): number {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]
  let c = 1
  for (const x of v) {
    const t = c >>> 25
    c = ((c & 0x1ffffff) << 5) ^ x
    for (let i = 0; i < 5; i++) if ((t >>> i) & 1) c ^= G[i]
  }
  return c >>> 0
}
function segwit(hrp: string, version: number, program: Uint8Array): string {
  const words: number[] = [version]
  let acc = 0
  let bits = 0
  for (const b of program) {
    acc = (acc << 8) | b
    bits += 8
    while (bits >= 5) {
      bits -= 5
      words.push((acc >> bits) & 31)
    }
  }
  if (bits > 0) words.push((acc << (5 - bits)) & 31)
  const exp = [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)]
  const konst = version === 0 ? 1 : 0x2bc830a3
  const mod = bechPolymod([...exp, ...words, 0, 0, 0, 0, 0, 0]) ^ konst
  const chk = [0, 1, 2, 3, 4, 5].map((i) => (mod >>> (5 * (5 - i))) & 31)
  return hrp + '1' + [...words, ...chk].map((w) => BECH[w]).join('')
}
const h20 = (seed: number) => new Uint8Array(20).map((_, i) => (seed * 31 + i * 7) & 0xff)
const h32 = (seed: number) => new Uint8Array(32).map((_, i) => (seed * 13 + i * 5) & 0xff)
/** Change one character to another valid one of the same alphabet (checksum now wrong). */
function typo(addr: string, alphabet: string, at = addr.length - 3): string {
  const c = addr[at]
  const i = alphabet.indexOf(c.toLowerCase() === c ? c : c)
  const next = alphabet[(i + 1) % alphabet.length]
  return addr.slice(0, at) + next + addr.slice(at + 1)
}

const LTC_P2PKH = b58check(0x30, h20(1)) // L...
const LTC_P2SH_M = b58check(0x32, h20(2)) // M...
const LTC_P2SH_3 = b58check(0x05, h20(3)) // 3...
const LTC_P2WPKH = segwit('ltc', 0, h20(4)) // ltc1q...
const LTC_P2WSH = segwit('ltc', 0, h32(5))
const LTC_P2TR = segwit('ltc', 1, h32(6)) // ltc1p..., bech32m
const DOGE_P2PKH = b58check(0x1e, h20(7)) // D...
const DOGE_P2SH = b58check(0x16, h20(8)) // 9... or A...
const DOGE_P2SH_2 = b58check(0x16, new Uint8Array(20)) // all-zero hash: leading 9
// CashAddr spec test vectors with their legacy equivalents.
const BCH_CASH_P2PKH = 'bitcoincash:qr6m7j9njldwwzlg9v7v53unlr4jkmx6eylep8ekg2' // hash f5bf48b3...
const BCH_LEGACY_1 = '1PQPheJQSauxRPTxzNMUco1XmoCyPoEJCp'
const BCH_CASH_P2SH = 'bitcoincash:ppm2qsznhks23z7629mms6s4cwef74vcwvn0h829pq' // hash 76a04053...
const BCH_LEGACY_3 = '3CWFddi6m4ndiGyKqzYvsFYagqDLPVMTzC'

describe('address test vectors (sanity of the fixtures themselves)', () => {
  it('generated legacy addresses have the expected leading characters', () => {
    expect(LTC_P2PKH[0]).toBe('L')
    expect(LTC_P2SH_M[0]).toBe('M')
    expect(LTC_P2SH_3[0]).toBe('3')
    expect(LTC_P2WPKH.startsWith('ltc1q')).toBe(true)
    expect(LTC_P2TR.startsWith('ltc1p')).toBe(true)
    expect(DOGE_P2PKH[0]).toBe('D')
    expect(['9', 'A']).toContain(DOGE_P2SH[0])
    expect(['9', 'A']).toContain(DOGE_P2SH_2[0])
    expect(DOGE_P2SH[0] === DOGE_P2SH_2[0]).toBe(false) // both 9 and A covered
  })

  it('the CashAddr spec vectors decode to the same hash as their legacy forms', async () => {
    const p2pkh = decodeCashAddr(BCH_CASH_P2PKH)
    const p2sh = decodeCashAddr(BCH_CASH_P2SH)
    expect(p2pkh?.type).toBe(0)
    expect(p2sh?.type).toBe(1)
    expect(Buffer.from(p2pkh!.hash).toString('hex')).toBe('f5bf48b397dae70be82b3cca4793f8eb2b6cdac9')
    expect(Buffer.from(p2sh!.hash).toString('hex')).toBe('76a04053bda0a88bda5177b86a15c3b29f559873')
    expect(Buffer.from((await decodeBase58Check(BCH_LEGACY_1))!.hash).toString('hex')).toBe('f5bf48b397dae70be82b3cca4793f8eb2b6cdac9')
    expect(Buffer.from((await decodeBase58Check(BCH_LEGACY_3))!.hash).toString('hex')).toBe('76a04053bda0a88bda5177b86a15c3b29f559873')
  })
})

describe('N3 refund address validation per coin', () => {
  const valid: Record<NearPilotSymbol, string[]> = {
    LTC: [LTC_P2PKH, LTC_P2SH_M, LTC_P2SH_3, LTC_P2WPKH, LTC_P2WSH, LTC_P2TR, LTC_P2WPKH.toUpperCase()],
    DOGE: [DOGE_P2PKH, DOGE_P2SH, DOGE_P2SH_2],
    BCH: [
      BCH_CASH_P2PKH,
      BCH_CASH_P2SH,
      BCH_CASH_P2PKH.slice('bitcoincash:'.length), // without prefix
      BCH_CASH_P2SH.slice('bitcoincash:'.length),
      BCH_CASH_P2PKH.toUpperCase(),
      BCH_LEGACY_1,
      BCH_LEGACY_3,
    ],
  }
  const invalid: Record<NearPilotSymbol, Array<[string, string]>> = {
    LTC: [
      ['bad checksum (legacy)', typo(LTC_P2PKH, B58)],
      ['bad checksum (bech32)', typo(LTC_P2WPKH, BECH)],
      ['MWEB', 'ltcmweb1qq0lyw2ddpn3s6x3m7vpcye7cdgm3lj6qh7vwv8ty5g8w8mwq9xzjzqgv76h8ckpq4mz0ldcnp8ztsjks7lqm6qtv8gnckl52eh0mj7j5c6h3e3vy'],
      ['wrong coin: DOGE', DOGE_P2PKH],
      ['wrong coin: BTC P2PKH', '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'],
      ['wrong coin: BTC segwit', segwit('bc', 0, h20(4))],
      ['wrong coin: testnet ltc', segwit('tltc', 0, h20(4))],
      ['wrong coin: BCH CashAddr', BCH_CASH_P2PKH],
      ['mixed case bech32', LTC_P2WPKH.slice(0, 6) + LTC_P2WPKH.slice(6).toUpperCase()],
      ['garbage', 'not-an-address'],
      ['ZEC transparent', 't1Rv4exT7bqhZqi2j7xz8bUHDMxwosrjADU'],
    ],
    DOGE: [
      ['bad checksum', typo(DOGE_P2PKH, B58)],
      ['wrong coin: LTC', LTC_P2PKH],
      ['wrong coin: BTC', '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'],
      ['wrong coin: BTC P2SH', BCH_LEGACY_3],
      ['wrong coin: LTC segwit', LTC_P2WPKH],
      ['garbage', 'D' + 'x'.repeat(33)],
      ['EVM', '0x4C3f2E391498e2590bd327a7A1CAA68Dd42c4647'],
    ],
    BCH: [
      ['bad checksum (CashAddr)', typo(BCH_CASH_P2PKH, BECH)],
      ['bad checksum (bare CashAddr)', typo(BCH_CASH_P2PKH.slice(12), BECH)],
      ['bad checksum (legacy)', typo(BCH_LEGACY_1, B58)],
      ['mixed case CashAddr', 'bitcoincash:' + BCH_CASH_P2PKH.slice(12, 20).toUpperCase() + BCH_CASH_P2PKH.slice(20)],
      ['wrong prefix (testnet)', 'bchtest:' + BCH_CASH_P2PKH.slice(12)],
      ['wrong coin: LTC', LTC_P2PKH],
      ['wrong coin: DOGE', DOGE_P2PKH],
      ['wrong coin: BTC segwit', segwit('bc', 0, h20(4))],
      ['garbage', 'bitcoincash:'],
    ],
  }

  for (const sym of ['LTC', 'DOGE', 'BCH'] as const) {
    it(`${sym}: accepts every valid form`, async () => {
      for (const a of valid[sym]) expect(await isValidUtxoRefundAddress(sym, a), a).toBe(true)
    })
    it(`${sym}: refuses bad checksums, other coins and junk`, async () => {
      for (const [label, a] of invalid[sym]) {
        expect(await isValidUtxoRefundAddress(sym, a), label).toBe(false)
        const r = await resolveUtxoRefundAddress(sym, a)
        expect(r.ok, label).toBe(false)
        if (!r.ok) expect(r.code).toBe('REFUND_ADDRESS_REQUIRED')
      }
    })
    it(`${sym}: a missing or blank refund address is refused`, async () => {
      for (const raw of [undefined, null, '', '   ', 42, {}]) {
        const r = await resolveUtxoRefundAddress(sym, raw)
        expect(r.ok).toBe(false)
        if (!r.ok) {
          expect(r.code).toBe('REFUND_ADDRESS_REQUIRED')
          expect(r.message).toContain(sym)
        }
      }
    })
  }

  it('LTC MWEB gets its own explanation', async () => {
    const r = await resolveUtxoRefundAddress('LTC', 'ltcmweb1qq0lyw2ddpn3s6x3m7vpcye7cdgm3lj6qh7vwv8')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.message).toContain('MWEB')
  })

  it('a valid address is returned trimmed, otherwise as given', async () => {
    expect(await resolveUtxoRefundAddress('BCH', `  ${BCH_CASH_P2PKH.slice(12)} `)).toEqual({ ok: true, address: BCH_CASH_P2PKH.slice(12) })
  })
})

// ── Source table, gates and caps ────────────────────────────────────────────

const PROD_NATIVE = 'ETH@8453,ETH@1,BNB@56,SOL@900,ETH@42161,POL@137'
const PILOT = [
  { sym: 'LTC' as const, chainId: '9001', key: 'LTC@9001', eta: 900, refund: LTC_P2WPKH, other: LTC_P2PKH },
  { sym: 'DOGE' as const, chainId: '9003', key: 'DOGE@9003', eta: 600, refund: DOGE_P2PKH, other: DOGE_P2SH },
  { sym: 'BCH' as const, chainId: '9004', key: 'BCH@9004', eta: 3600, refund: BCH_CASH_P2PKH, other: BCH_LEGACY_1 },
]
const ALL_PILOT_BETA = 'ZEC@9133,BTC@9000,LTC@9001,DOGE@9003,BCH@9004'

describe('pilot source table (N4, N6)', () => {
  it('beta only: never GA, never opened by NATIVE_SOURCES or the rozotest set', () => {
    for (const p of PILOT) {
      expect(ALL_NATIVE_SOURCES.has(p.key)).toBe(false)
      expect(BETA_NATIVE_SOURCES.has(p.key)).toBe(true)
      expect(parseNativeSources(`${PROD_NATIVE},${p.key}`).has(p.key)).toBe(false)
      expect(isOpenRouterOnlyNativeSource(p.chainId, p.sym)).toBe(true)
      expect(isOpenRouterOnlyNativeSource(p.chainId, p.sym.toLowerCase())).toBe(true)
    }
    for (const [c, s] of [['9133', 'ZEC'], ['9000', 'BTC'], ['8453', 'ETH'], ['8453', 'USDC'], ['9001', 'BTC'], ['lightning', 'BTC']]) {
      expect(isOpenRouterOnlyNativeSource(c, s), `${s}@${c}`).toBe(false)
    }
  })

  it('Public Beta (2026-12-13): opens whenever listed in NATIVE_SOURCES_BETA, with or without ?beta=', () => {
    const base = parseNativeSources(PROD_NATIVE)
    for (const p of PILOT) {
      const lc = p.sym.toLowerCase()
      expect(PUBLIC_BETA_NATIVE_SOURCES.has(p.key)).toBe(true)
      // not listed: closed even with the param
      expect(withBetaSources(base, 'ZEC@9133,BTC@9000', `https://x/q?beta=${lc}`).has(p.key)).toBe(false)
      expect(withBetaSources(base, '', `https://x/q?beta=${lc}`).has(p.key)).toBe(false)
      expect(withBetaSources(base, undefined, 'https://x/q').has(p.key)).toBe(false)
      // listed, no param / another param: open, and the other beta coins stay closed
      const noParam = withBetaSources(base, ALL_PILOT_BETA, 'https://x/q')
      expect(noParam.has(p.key)).toBe(true)
      expect(noParam.has('ZEC@9133')).toBe(false)
      expect(noParam.has('BTC@9000')).toBe(false)
      expect(withBetaSources(base, ALL_PILOT_BETA, 'https://x/q?beta=zec').has(p.key)).toBe(true)
      expect(withBetaSources(base, ALL_PILOT_BETA, null).has(p.key)).toBe(true)
      // listed + param
      const open = withBetaSources(base, ALL_PILOT_BETA, `https://x/q?beta=${lc}`)
      expect(open.has(p.key)).toBe(true)
      expect(open.has('ZEC@9133')).toBe(false)
      expect(open.has('BTC@9000')).toBe(false)
      expect(supportedSources(STABLE_SOURCES, open)[p.chainId]).toEqual([p.sym])
    }
    expect([...parseBetaNativeSources(ALL_PILOT_BETA)].sort()).toEqual(['BCH@9004', 'BTC@9000', 'DOGE@9003', 'LTC@9001', 'ZEC@9133'])
  })

  it('production NATIVE_SOURCES_BETA lists the pilot coins and, last, the hidden XLM beta', async () => {
    const { readFileSync } = await import('node:fs')
    const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8')
    const line = toml.split('\n').find((l) => /^NATIVE_SOURCES_BETA\s*=/.test(l))
    expect(line).toBe(`NATIVE_SOURCES_BETA = "${ALL_PILOT_BETA},XLM@1500"`)
    const value = line!.split('"')[1]
    expect([...parseBetaNativeSources(value)].sort()).toEqual(['BCH@9004', 'BTC@9000', 'DOGE@9003', 'LTC@9001', 'XLM@1500', 'ZEC@9133'])
    // Listed is not public: XLM joins only a request that carries ?beta=xlm.
    const base = parseNativeSources('ETH@8453')
    expect(withBetaSources(base, value, 'https://x/q').has('XLM@1500')).toBe(false)
    expect(withBetaSources(base, value, 'https://x/q?beta=zec').has('XLM@1500')).toBe(false)
    expect(withBetaSources(base, value, 'https://x/q?beta=xlm').has('XLM@1500')).toBe(true)
  })

  it('sourceMeta: near rail metadata on either ZEC_RAIL, no confirmations, no min', () => {
    const open = new Set(PILOT.map((p) => p.key))
    for (const rail of ['near', 'custody'] as const) {
      const meta = sourceMeta(open, rail)
      for (const p of PILOT) {
        expect(meta[p.key]).toEqual({ eta_seconds: p.eta, refund_address_required: true, beta: true, address_single_use: true })
      }
    }
    expect(nativeMinUsd(open)).toEqual({})
    expect(sourceMeta(parseNativeSources(PROD_NATIVE))).toEqual({})
  })

  it('cap is exactly 500 on callerPays; NATIVE_MAX_USD neither raises nor lowers it; other caps unchanged', () => {
    expect(NEAR_PILOT_MAX_USD).toBe(500)
    for (const p of PILOT) {
      for (const rail of ['near', 'custody'] as const) {
        for (const raw of [undefined, '', 'garbage', '0', '100', '499.99', '3500', '20000']) {
          expect(nativeMaxUsdFor(p.chainId, raw, rail), `${p.sym} ${rail} ${raw}`).toBe(500)
        }
      }
      expect(orderCapUsdFor(p.chainId, p.sym)).toBe(500)
    }
    expect(nativeMaxUsdBySource(new Set(PILOT.map((p) => p.key)), '100')).toEqual({ '9001': { LTC: 500 }, '9003': { DOGE: 500 }, '9004': { BCH: 500 } })
    // N1: existing coins keep their caps.
    for (const rail of ['near', 'custody'] as const) expect(nativeMaxUsdFor('9133', '100', rail)).toBe(ZEC_MAX_USD)
    expect(nativeMaxUsdFor('8453', undefined)).toBe(ORDER_CAP_USD)
    expect(nativeMaxUsdFor('8453', '100')).toBe(100)
    expect(nativeMaxUsdFor('137', undefined)).toBe(3500)
    expect(nativeMaxUsdFor('9000', undefined)).toBe(3500)
    expect(orderCapUsdFor('8453', 'USDC')).toBe(10700)
  })

  it('funder ceiling for a pilot-sourced Coinbase order is ORDER_CAP_USD (unchanged rule for "other" sources)', () => {
    for (const p of PILOT) {
      expect(funderOrderCapAtomic('coinbase', { chainId: p.chainId, tokenSymbol: p.sym })).toBe(BigInt(ORDER_CAP_USD) * 1_000_000n)
    }
  })

  it('withoutOpenRouterOnlySources drops only the pilot coins', () => {
    const all = new Set(['ETH@8453', 'ZEC@9133', 'BTC@9000', ...PILOT.map((p) => p.key)])
    expect([...withoutOpenRouterOnlySources(all)].sort()).toEqual(['BTC@9000', 'ETH@8453', 'ZEC@9133'])
  })
})

// ── create-invoice / quote-invoice harness (all fetches mocked) ─────────────

const SECRET = 'test-link-secret'
const SESSION_ID = 'paymentSession_near_pilot_test'

function makeKvStub() {
  const store = new Map<string, string>()
  return {
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => void store.set(k, v),
  }
}

function makeEnv(extra: Record<string, string> = {}): Env {
  return {
    PAYINVOICE_ADMIN_SECRET: 'test-admin-secret',
    ROZO_INTENTS_API_KEY: 'test-key',
    ATOMIC_STORE: makeAtomicStoreMock(),
    ROZO_TEST_LINK_SECRET: SECRET,
    MPP_STORE: makeKvStub(),
    NATIVE_SOURCES: PROD_NATIVE,
    NATIVE_SOURCES_BETA: ALL_PILOT_BETA,
    ...extra,
  } as unknown as Env
}

let createdIntent: any = null
let createCalls = 0
let quoteAmount = '10.5'
let merchant = 'OpenRouter, Inc'
let linkExpiresAt: string | null = null
let createAnswer: (() => Response) | null = null
let existingOrder: any = null
let fetchedUrls: string[] = []
const inMinutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString()

beforeEach(() => {
  createdIntent = null
  createCalls = 0
  quoteAmount = '10.5'
  merchant = 'OpenRouter, Inc'
  linkExpiresAt = inMinutes(24 * 60)
  createAnswer = null
  existingOrder = null
  fetchedUrls = []
  vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: any, init?: any) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    fetchedUrls.push(u)
    if (u.includes('payments.coinbase.com/next-api/')) {
      if (!linkExpiresAt) return new Response('boom', { status: 500 })
      return new Response(JSON.stringify({
        paymentSessionId: SESSION_ID,
        status: 'PAYMENT_SESSION_STATUS_CREATED',
        amount: quoteAmount,
        asset: 'usdc',
        expiresAt: linkExpiresAt,
        customerDisplay: { merchantName: merchant },
        target: {
          paymentTargetWallet: { address: '0x4C3f2E391498e2590bd327a7A1CAA68Dd42c4647', network: 'PAYMENT_TARGET_NETWORK_BASE' },
        },
      }), { status: 200 })
    }
    if (u.includes('/quote-invoice')) {
      return new Response(JSON.stringify({ invoice: { amount: quoteAmount }, merchant, linkId: SESSION_ID }), { status: 200 })
    }
    if (u.includes('/payments/order/')) {
      const row = u.endsWith(`/${SESSION_ID}`) ? existingOrder : null
      return row ? new Response(JSON.stringify(row), { status: 200 }) : new Response('{"error":{"code":"paymentNotFound","message":"Payment not found"}}', { status: 404 })
    }
    if (u.includes('/payment-api') && init?.method === 'POST') {
      createCalls++
      createdIntent = JSON.parse(String(init?.body ?? '{}'))
      if (createAnswer) return createAnswer()
      return new Response(JSON.stringify({
        id: 'rozo-pay-pilot',
        provider: 'near',
        paymentLink: 'https://pay.rozo.ai/p',
        expiresAt: '2999-01-01T01:00:00.000Z',
        quoteExpiresAt: '2999-01-01T01:00:00.000Z',
        source: { chainId: createdIntent.source.chainId, tokenSymbol: createdIntent.source.tokenSymbol, amount: '0.12345678', receiverAddress: 'near-deposit-address-xxxx' },
      }), { status: 200 })
    }
    if (u.includes('/payment-api') && existingOrder?.id && u.endsWith(`/payments/${existingOrder.id}`)) {
      return new Response(JSON.stringify(existingOrder), { status: 200 })
    }
    if (u.includes('/payment-api')) return new Response(JSON.stringify({ status: 'payment_unpaid' }), { status: 200 })
    return new Response('{}', { status: 200 })
  }) as typeof fetch)
})

afterEach(() => vi.restoreAllMocks())

async function post(
  handler: (r: Request, e: Env) => Promise<Response>,
  body: Record<string, unknown>,
  { env = makeEnv(), query = '' }: { env?: Env; query?: string } = {},
) {
  const res = await handler(
    new Request(`https://mpp.test/x${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    env,
  )
  return { status: res.status, json: (await res.json()) as any }
}

const src = (p: (typeof PILOT)[number]) => ({ chainId: p.chainId, tokenSymbol: p.sym })
const beta = (p: (typeof PILOT)[number]) => `?beta=${p.sym.toLowerCase()}`

describe('N4 gate matrix on create-invoice', () => {
  for (const p of PILOT) {
    it(`${p.sym}: not listed in NATIVE_SOURCES_BETA -> UNSUPPORTED_SOURCE even with ?beta=`, async () => {
      const r = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: src(p), refund_address: p.refund }, {
        env: makeEnv({ NATIVE_SOURCES_BETA: 'ZEC@9133,BTC@9000' }), query: beta(p),
      })
      expect(r.status).toBe(400)
      expect(r.json.code).toBe('UNSUPPORTED_SOURCE')
      expect(createCalls).toBe(0)
    })
    it(`${p.sym}: listed, no ?beta= -> Public Beta order (2026-12-13)`, async () => {
      const r = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: src(p), refund_address: p.refund })
      expect(r.status).toBe(200)
      expect(createCalls).toBe(1)
      expect(createdIntent.source).toEqual({ chainId: p.chainId, tokenSymbol: p.sym, refundAddress: p.refund })
    })
    it(`${p.sym}: listed, no ?beta=, no refund address -> still refused`, async () => {
      const r = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: src(p) })
      expect(r.status).toBe(400)
      expect(createCalls).toBe(0)
    })
    it(`${p.sym}: listed + ?beta= -> exactOut order with the fixed contract body`, async () => {
      const r = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: src(p), refund_address: ` ${p.refund} ` }, { query: beta(p) })
      expect(r.status).toBe(200)
      expect(createCalls).toBe(1)
      expect(createdIntent.appId).toBe('merchant_openrouter')
      expect(createdIntent.type).toBe('exactOut')
      expect(createdIntent.source).toEqual({ chainId: p.chainId, tokenSymbol: p.sym, refundAddress: p.refund })
      expect(createdIntent.destination.chainId).toBe('8453')
      expect(createdIntent.destination.tokenSymbol).toBe('USDC')
      expect(createdIntent.destination.amount).toBe(r.json.callerPays ?? createdIntent.destination.amount)
      expect(Date.parse(createdIntent.metadata.merchant_link_expires_at)).toBeGreaterThan(Date.now() + ZEC_MIN_LINK_LIFE_MS)
      expect(createdIntent.metadata[ZEC_REFUND_DIGEST_KEY]).toBe(await refundAddressDigest(p.refund))
      expect(JSON.stringify(createdIntent.metadata)).not.toContain(p.refund)
      expect(createdIntent.source.shielded).toBeUndefined()
    })
  }
})

describe('N3 on create-invoice', () => {
  for (const p of PILOT) {
    it(`${p.sym}: missing refund address is refused before any order call`, async () => {
      const r = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: src(p) }, { query: beta(p) })
      expect(r.status).toBe(400)
      expect(r.json.code).toBe('REFUND_ADDRESS_REQUIRED')
      expect(createCalls).toBe(0)
    })
    it(`${p.sym}: missing refund address is refused under ZEC_RAIL=custody too (never optional)`, async () => {
      const r = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: src(p) }, { env: makeEnv({ ZEC_RAIL: 'custody' }), query: beta(p) })
      expect(r.status).toBe(400)
      expect(r.json.code).toBe('REFUND_ADDRESS_REQUIRED')
      expect(createCalls).toBe(0)
    })
    it(`${p.sym}: a refund address with a bad checksum or of another coin is refused`, async () => {
      const wrong = p.sym === 'LTC' ? DOGE_P2PKH : LTC_P2PKH
      for (const a of [typo(p.other, B58), wrong, '0x4C3f2E391498e2590bd327a7A1CAA68Dd42c4647']) {
        const r = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: src(p), refund_address: a }, { query: beta(p) })
        expect(r.status, a).toBe(400)
        expect(r.json.code).toBe('REFUND_ADDRESS_REQUIRED')
      }
      expect(createCalls).toBe(0)
    })
  }
  it('LTC: an MWEB refund address is refused', async () => {
    const r = await post(handleCreateInvoice, {
      payment_id: SESSION_ID, source: src(PILOT[0]), refund_address: 'ltcmweb1qq0lyw2ddpn3s6x3m7vpcye7cdgm3lj6qh7vwv8',
    }, { query: '?beta=ltc' })
    expect(r.status).toBe(400)
    expect(r.json.message).toContain('MWEB')
    expect(createCalls).toBe(0)
  })
})

describe('N6 cap on create-invoice', () => {
  // No browser fee configured in this harness: callerPays = invoice amount.
  for (const p of PILOT) {
    it(`${p.sym}: callerPays 500.01 is refused, 500.00 passes`, async () => {
      quoteAmount = '500.01'
      const over = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: src(p), refund_address: p.refund }, { query: beta(p) })
      expect(over.status).toBe(400)
      expect(over.json.code).toBe('UNSUPPORTED_SOURCE')
      expect(over.json.message).toContain('$500')
      expect(createCalls).toBe(0)
      quoteAmount = '500'
      const at = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: src(p), refund_address: p.refund }, { query: beta(p) })
      expect(at.status).toBe(200)
      expect(Number(createdIntent.destination.amount)).toBe(500)
    })
  }
  it('ETH is unaffected: 600 passes (ORDER_CAP_USD)', async () => {
    quoteAmount = '600'
    const r = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: { chainId: '8453', tokenSymbol: 'ETH' } })
    expect(r.status).toBe(200)
  })
})

describe('N2 link floor: always the near value (75 min) for the pilot coins', () => {
  for (const rail of [undefined, 'near', 'custody']) {
    for (const p of PILOT) {
      it(`${p.sym} ZEC_RAIL=${rail ?? 'unset'}: 74 min refused, 76 min accepted`, async () => {
        const env = () => makeEnv(rail ? { ZEC_RAIL: rail } : {})
        linkExpiresAt = inMinutes(74)
        const short = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: src(p), refund_address: p.refund }, { env: env(), query: beta(p) })
        expect(short.status).toBe(400)
        expect(short.json.code).toBe('MERCHANT_LINK_EXPIRES_TOO_SOON')
        expect(short.json.message).toContain(p.sym)
        expect(short.json.message).toContain('75 minutes')
        expect(createCalls).toBe(0)
        linkExpiresAt = inMinutes(76)
        const ok = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: src(p), refund_address: p.refund }, { env: env(), query: beta(p) })
        expect(ok.status).toBe(200)
      })
    }
  }
  it('unknown link expiry fails closed', async () => {
    linkExpiresAt = null
    const r = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: src(PILOT[0]), refund_address: PILOT[0].refund }, { query: '?beta=ltc' })
    expect(r.status).toBe(400)
    expect(r.json.code).toBe('MERCHANT_LINK_EXPIRES_TOO_SOON')
  })
  it('N1: ZEC under custody still uses its custody floor (43.75 min), not 75', async () => {
    expect(ZEC_CUSTODY_MIN_LINK_LIFE_MS).toBeLessThan(ZEC_MIN_LINK_LIFE_MS)
    linkExpiresAt = inMinutes(50)
    const r = await post(handleCreateInvoice, {
      payment_id: SESSION_ID, source: { chainId: '9133', tokenSymbol: 'ZEC' }, refund_address: 't1Rv4exT7bqhZqi2j7xz8bUHDMxwosrjADU',
    }, { env: makeEnv({ ZEC_RAIL: 'custody' }), query: '?beta=zec' })
    expect(r.status).toBe(200)
  })
})

describe('N5 OpenRouter only', () => {
  for (const p of PILOT) {
    it(`${p.sym}: OpenRouter spellings accepted`, async () => {
      for (const m of ['OpenRouter', 'OpenRouter, Inc', 'openrouter inc.']) {
        merchant = m
        const r = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: src(p), refund_address: p.refund }, { query: beta(p) })
        expect(r.status, m).toBe(200)
      }
    })
    it(`${p.sym}: Venice and any other Coinbase merchant refused before any order read or write`, async () => {
      for (const m of ['Venice.ai', 'Acme Corp', 'OpenRouter Clone', 'openrouter.ai']) {
        merchant = m
        fetchedUrls = []
        const r = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: src(p), refund_address: p.refund }, { query: beta(p) })
        expect(r.status, m).toBe(400)
        expect(r.json.code).toBe('UNSUPPORTED_SOURCE')
        expect(r.json.message).toContain('OpenRouter')
        expect(fetchedUrls.some((u) => u.includes('/payments/order/'))).toBe(false)
      }
      expect(createCalls).toBe(0)
    })
    it(`${p.sym}: Stripe invoices refuse it`, async () => {
      const r = await post(handleCreateInvoice, {
        url: 'https://crypto.stripe.com/pay/CDMTestBlob_ABC123xyz', source: src(p), refund_address: p.refund,
      }, { query: beta(p) })
      expect(r.status).toBe(400)
      expect(r.json.code).toBe('UNSUPPORTED_SOURCE')
      expect(createCalls).toBe(0)
    })
    for (const funder of ['false', 'true']) {
      it(`${p.sym}: Bitrefill invoices refuse it (funder model ${funder})`, async () => {
        const env = makeEnv({
          BITREFILL_ENABLED: 'true',
          BITREFILL_FUNDER_SEND_ENABLED: funder,
          BITREFILL_FUNDER_ALLOWED_INVOICES: '*',
          ROZO_BITREFILL_API_KEY: 'bitrefill-key',
          // Even listed in both vars, a beta coin never opens on Bitrefill.
          NATIVE_SOURCES: `${PROD_NATIVE},${p.key}`,
        })
        const r = await post(handleCreateInvoice, {
          provider: 'bitrefill',
          bitrefill: {
            invoiceId: 'ec9482de-1111-4222-8333-34a72b96b321',
            address: '0x1111111111111111111111111111111111111111',
            amount: '12.345678',
            expiresAt: inMinutes(15),
          },
          source: src(p),
          refund_address: p.refund,
        }, { env, query: beta(p) })
        expect(r.status).toBe(400)
        expect(r.json.error ?? r.json.code).toBe('UNSUPPORTED_SOURCE')
        expect(createCalls).toBe(0)
      })
    }
  }
  it('gift cards never list them, even if NATIVE_SOURCES names them', () => {
    const s = allowedSources({ NATIVE_SOURCES: `${PROD_NATIVE},LTC@9001,DOGE@9003,BCH@9004` } as any)
    for (const p of PILOT) expect(s[p.chainId]).toBeUndefined()
  })
})

describe('quote-invoice listing', () => {
  for (const p of PILOT) {
    it(`${p.sym}: hidden without NATIVE_SOURCES_BETA, shown for OpenRouter when listed (Public Beta, no ?beta= needed)`, async () => {
      const off = await post(handleQuoteInvoice as any, { payment_id: SESSION_ID }, { env: makeEnv({ NATIVE_SOURCES_BETA: 'ZEC@9133,BTC@9000' }), query: beta(p) })
      expect(off.status).toBe(200)
      expect(off.json.supportedSources[p.chainId]).toBeUndefined()
      expect(off.json.sourceMeta[p.key]).toBeUndefined()
      expect(off.json.nativeMaxUsd[p.chainId]).toBeUndefined()
      const noParam = await post(handleQuoteInvoice as any, { payment_id: SESSION_ID })
      expect(noParam.json.supportedSources[p.chainId]).toEqual([p.sym])
      expect(noParam.json.sourceMeta[p.key]).toEqual({ eta_seconds: p.eta, refund_address_required: true, beta: true, address_single_use: true })
      expect(noParam.json.nativeMaxUsd[p.chainId]).toEqual({ [p.sym]: 500 })
      // Public Beta of the pilot coins does not open ZEC or on-chain BTC.
      expect(noParam.json.supportedSources['9133']).toBeUndefined()
      const on = await post(handleQuoteInvoice as any, { payment_id: SESSION_ID }, { query: beta(p) })
      expect(on.json.supportedSources[p.chainId]).toEqual([p.sym])
      expect(on.json.sourceMeta[p.key].refund_address_required).toBe(true)
      expect(on.json.nativeMaxUsd[p.chainId]).toEqual({ [p.sym]: 500 })
    })
    it(`${p.sym}: never listed for a non-OpenRouter merchant`, async () => {
      merchant = 'Venice.ai'
      const r = await post(handleQuoteInvoice as any, { payment_id: SESSION_ID }, { query: `${beta(p)},zec` })
      expect(r.status).toBe(200)
      expect(r.json.supportedSources[p.chainId]).toBeUndefined()
      expect(r.json.sourceMeta[p.key]).toBeUndefined()
      const plain = await post(handleQuoteInvoice as any, { payment_id: SESSION_ID })
      expect(plain.json.supportedSources[p.chainId]).toBeUndefined()
      expect(plain.json.sourceMeta[p.key]).toBeUndefined()
      expect(r.json.supportedSources['9133']).toEqual(['ZEC']) // N1: ZEC listing unchanged
    })
  }
})

describe('existing-order reuse binds the refund address per coin', () => {
  function rowFrom(intent: any) {
    return {
      id: 'rozo-pay-existing',
      status: 'payment_unpaid',
      paymentLink: 'https://pay.rozo.ai/existing',
      expiresAt: '2999-01-01T01:00:00.000Z',
      source: { chainId: intent.source.chainId, tokenSymbol: intent.source.tokenSymbol, amount: '0.12345678' },
      destination: { ...intent.destination },
      metadata: { ...intent.metadata },
    }
  }
  for (const p of PILOT) {
    it(`${p.sym}: same address reuses, another address is 409 naming ${p.sym}`, async () => {
      expect((await post(handleCreateInvoice, { payment_id: SESSION_ID, source: src(p), refund_address: p.refund }, { query: beta(p) })).status).toBe(200)
      existingOrder = rowFrom(createdIntent)
      createCalls = 0
      const same = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: src(p), refund_address: p.refund }, { query: beta(p) })
      expect(same.status).toBe(200)
      expect(same.json.reused).toBe(true)
      expect(createCalls).toBe(0)
      const other = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: src(p), refund_address: p.other }, { query: beta(p) })
      expect(other.status).toBe(409)
      expect(other.json.code).toBe('REFUND_ADDRESS_MISMATCH')
      expect(other.json.message).toContain(`unpaid ${p.sym} order`)
      expect(other.json.paymentLink).toBeUndefined()
      expect(createCalls).toBe(0)
    })
    it(`${p.sym}: an existing ETH order is never rotated onto ${p.sym} (no refund address on /checkout)`, async () => {
      existingOrder = {
        id: 'rozo-pay-existing',
        status: 'payment_unpaid',
        paymentLink: 'https://pay.rozo.ai/existing',
        expiresAt: '2999-01-01T01:00:00.000Z',
        quoteExpiresAt: '2999-01-01T01:00:00.000Z',
        source: { chainId: '8453', tokenSymbol: 'ETH', amount: '0.0031' },
        destination: { chainId: '8453', tokenSymbol: 'USDC', amount: '10.5' },
        metadata: {},
      }
      const r = await post(handleCreateInvoice, { payment_id: SESSION_ID, source: src(p), refund_address: p.refund }, { query: beta(p) })
      expect(fetchedUrls.some((u) => u.includes('/checkout'))).toBe(false)
      expect(createCalls).toBe(0)
      expect(r.json.sourceMismatch === true || r.status >= 400).toBe(true)
    })
  }
})

describe('upstream refusals (rozo-intents-api #1317 vocabulary)', () => {
  const ZEC_SRC = { chainId: '9133', tokenSymbol: 'ZEC' }
  const T1 = 't1Rv4exT7bqhZqi2j7xz8bUHDMxwosrjADU'
  const create = (p: (typeof PILOT)[number]) =>
    post(handleCreateInvoice, { payment_id: SESSION_ID, source: src(p), refund_address: p.refund }, { query: beta(p) })
  const createZec = () =>
    post(handleCreateInvoice, { payment_id: SESSION_ID, source: ZEC_SRC, refund_address: T1 }, { query: '?beta=zec' })

  for (const p of PILOT) {
    it(`${p.sym}: the coin's own and the neutral codes pass through with the upstream status and message`, async () => {
      const cases: Array<[number, any, string, string]> = [
        [403, { error: { code: `${p.sym}_NOT_ENABLED`, message: `${p.sym} is not enabled` }, data: { errorCode: `${p.sym}_NOT_ENABLED` } }, `${p.sym}_NOT_ENABLED`, `${p.sym} is not enabled`],
        [400, { error: { code: 'invalidRequest', message: 'exactOut only' }, data: { errorCode: `${p.sym}_REQUIRES_EXACT_OUT` } }, `${p.sym}_REQUIRES_EXACT_OUT`, 'exactOut only'],
        [400, { error: { code: 'REFUND_ADDRESS_REQUIRED', message: 'refund address invalid' } }, 'REFUND_ADDRESS_REQUIRED', 'refund address invalid'],
        [400, { error: { code: 'MERCHANT_LINK_EXPIRES_TOO_SOON', message: 'soon' } }, 'MERCHANT_LINK_EXPIRES_TOO_SOON', 'soon'],
        [400, { error: { code: 'QUOTE_DRIFT', message: 'drift' }, data: { errorCode: 'QUOTE_DRIFT' } }, 'QUOTE_DRIFT', 'drift'],
        [400, { error: { code: 'amountTooHigh', message: 'too high' }, data: { errorCode: 'EXCEEDS_LIMIT' } }, 'EXCEEDS_LIMIT', 'too high'],
      ]
      for (const [status, body, expected, message] of cases) {
        createAnswer = () => new Response(JSON.stringify(body), { status })
        const r = await create(p)
        expect(r.status, `${p.sym} ${expected}`).toBe(status)
        expect(r.json.code).toBe(expected)
        expect(r.json.message).toBe(message)
        expect(r.json.upstream_status).toBe(status)
      }
    })

    if (p.sym === 'LTC') {
      it('LTC: an upstream MWEB refusal (REFUND_ADDRESS_REQUIRED, details.reason mweb) passes through', async () => {
        createAnswer = () => new Response(JSON.stringify({
          error: { code: 'REFUND_ADDRESS_REQUIRED', message: 'MWEB addresses cannot receive refunds', details: { reason: 'mweb' } },
        }), { status: 400 })
        const r = await create(p)
        expect(r.status).toBe(400)
        expect(r.json.code).toBe('REFUND_ADDRESS_REQUIRED')
        expect(r.json.message).toBe('MWEB addresses cannot receive refunds')
      })
    }

    it(`${p.sym}: a code with no upstream message gets the router fallback`, async () => {
      createAnswer = () => new Response(JSON.stringify({ data: { errorCode: `${p.sym}_NOT_ENABLED` } }), { status: 403 })
      const r = await create(p)
      expect(r.json.message).toBe(`${p.sym} payments are not available for this order. Pay with another coin.`)
    })

    // Same treatment as ZEC today: none of these is passed through for ZEC
    // (generic 502 INTENTS_API_FAILED, create_http_error). Compared against a
    // ZEC create answered with the identical body.
    for (const [status, extra] of [
      [400, 'ROUTE_NOT_SUPPORTED_BY_PROVIDER'],
      [502, 'NEAR_QUOTE_UNREADABLE'],
      [502, 'NEAR_QUOTE_FAILED'],
      [400, 'NEAR_QUOTE_FAILED'], // 1Click "amount too low" surfaces as NEAR_QUOTE_FAILED
      [500, 'NEAR_HUB_UNCONFIGURED'],
      [400, 'FEE_EXCEEDS_AMOUNT'],
      // Never emitted on this path; not pre-allowed either.
      [403, 'NATIVE_NOT_ENABLED'],
      [403, 'DOGE_NOT_ENABLED_X'],
    ] as Array<[number, string]>) {
      it(`${p.sym}: ${extra} (${status}) is handled exactly like ZEC (generic 502)`, async () => {
        const body = { error: { code: extra, message: 'upstream detail' }, data: { errorCode: extra } }
        createAnswer = () => new Response(JSON.stringify(body), { status })
        const pilot = await create(p)
        const zec = await createZec()
        expect(pilot.status).toBe(zec.status)
        expect(pilot.json.code).toBe(zec.json.code)
        expect(pilot.json.stage).toBe(zec.json.stage)
        expect(pilot.json.message).toBe(zec.json.message)
        expect(pilot.json.hint).toBe(zec.json.hint)
        expect(classifyCreateFailure(pilot.status, pilot.json)).toEqual(classifyCreateFailure(zec.status, zec.json))
        // Pin today's ZEC answer so a change to it is noticed.
        expect(zec.status).toBe(502)
        expect(zec.json.code).toBe('INTENTS_API_FAILED')
        expect(zec.json.stage).toBe('create_http_error')
        expect(zec.json.message).toBe(`Rozo intents API returned ${status}.`)
      })
    }
    it(`${p.sym}: a ZEC_NOT_ENABLED body is not shown on a ${p.sym} order (generic 502)`, async () => {
      createAnswer = () => new Response(JSON.stringify({ data: { errorCode: 'ZEC_NOT_ENABLED' } }), { status: 403 })
      const r = await create(p)
      expect(r.status).toBe(502)
      expect(r.json.code).toBe('INTENTS_API_FAILED')
    })
    it(`${p.sym}: an AMOUNT_BELOW_MIN body is not pre-allowed (generic 502)`, async () => {
      createAnswer = () => new Response(JSON.stringify({ error: { code: 'amountTooLow', message: 'low' }, data: { errorCode: 'AMOUNT_BELOW_MIN', minAmount: 5 } }), { status: 400 })
      const r = await create(p)
      expect(r.status).toBe(502)
      expect(r.json.code).toBe('INTENTS_API_FAILED')
    })
  }

  it('failure alerts: the passed-through pilot codes are user-caused like their ZEC equivalents', () => {
    for (const sym of ['LTC', 'DOGE', 'BCH']) {
      for (const [code, status] of [[`${sym}_NOT_ENABLED`, 403], [`${sym}_REQUIRES_EXACT_OUT`, 400]] as const) {
        const v = classifyCreateFailure(status, { code, error: code, message: 'm', upstream_status: status })
        expect(v.alert, code).toBe(false)
        expect(v.code).toBe(code)
      }
    }
    expect(classifyCreateFailure(403, { code: 'ZEC_NOT_ENABLED', upstream_status: 403 }).alert).toBe(false)
  })

  it('pure helpers: another coin\'s code is not passed; ZEC helper unchanged', () => {
    const body = (c: string) => JSON.stringify({ data: { errorCode: c } })
    expect(nearPilotUpstreamError('LTC', 403, body('DOGE_NOT_ENABLED'))).toBeNull()
    expect(nearPilotUpstreamError('LTC', 403, body('ZEC_NOT_ENABLED'))).toBeNull()
    expect(nearPilotUpstreamError('LTC', 403, body('NATIVE_NOT_ENABLED'))).toBeNull()
    expect(nearPilotUpstreamError('LTC', 400, JSON.stringify({ error: { code: 'amountTooLow' }, data: { errorCode: 'AMOUNT_BELOW_MIN' } }))).toBeNull()
    expect(nearPilotUpstreamError('LTC', 500, body('LTC_NOT_ENABLED'))).toBeNull()
    expect(nearPilotUpstreamError('LTC', 403, body('LTC_NOT_ENABLED'))).toEqual({ code: 'LTC_NOT_ENABLED', message: 'LTC payments are not available for this order. Pay with another coin.' })
    expect(zecUpstreamError(403, body('ZEC_NOT_ENABLED'))?.code).toBe('ZEC_NOT_ENABLED')
    expect(zecUpstreamError(403, body('LTC_NOT_ENABLED'))).toBeNull()
  })
})

describe('rozotest_ invoice (internal test, never pays Coinbase)', () => {
  for (const p of PILOT) {
    it(`${p.sym}: a $20 test invoice is accepted only with the beta listing (Public Beta: param optional), with a synthetic link horizon`, async () => {
      const id = await signTestPaymentId(SECRET, 2000, `pilot${p.sym.toLowerCase()}1`)
      const notListed = await post(handleCreateInvoice, { payment_id: id, source: src(p), refund_address: p.refund }, {
        env: makeEnv({ NATIVE_SOURCES_BETA: 'ZEC@9133' }), query: beta(p),
      })
      expect(notListed.status).toBe(400)
      expect(createCalls).toBe(0)
      linkExpiresAt = null // no external link is read for a test invoice
      const r = await post(handleCreateInvoice, { payment_id: id, source: src(p), refund_address: p.refund }, { env: makeEnv({ ZEC_RAIL: 'custody' }), query: beta(p) })
      expect(r.status).toBe(200)
      expect(createdIntent.metadata.testMode).toBe(true)
      expect(createdIntent.source).toEqual({ chainId: p.chainId, tokenSymbol: p.sym, refundAddress: p.refund })
      expect(Date.parse(createdIntent.metadata.merchant_link_expires_at)).toBeGreaterThan(Date.now() + 23 * 3600_000)
      expect(fetchedUrls.some((u) => u.includes('coinbase.com'))).toBe(false)
    })
  }
  it('a test id above $20 cannot be minted or verified (cap unchanged)', async () => {
    await expect(signTestPaymentId(SECRET, 2001, 'pilotover1')).rejects.toThrow()
    const forged = 'rozotest_2001_pilotover1_0123456789abcdef'
    const r = await post(handleCreateInvoice, { payment_id: forged, source: src(PILOT[0]), refund_address: PILOT[0].refund }, { query: '?beta=ltc' })
    expect(r.status).toBe(400)
    expect(createCalls).toBe(0)
  })
})

describe('webhook: a pilot-coin rozotest_ order closes as test_settled without any Coinbase call', () => {
  const WEBHOOK_SECRET = 'test-webhook-secret'
  const RPID = '11111111-2222-4333-8444-555555555555'
  async function signed(evt: unknown): Promise<Request> {
    const body = JSON.stringify(evt)
    const ts = Date.now().toString()
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(WEBHOOK_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    const sig = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${ts}.${body}`)))]
      .map((b) => b.toString(16).padStart(2, '0')).join('')
    return new Request('https://apiserver.mpprouter.dev/v1/services/rozo-agent-api/webhook', {
      method: 'POST',
      headers: { 'x-rozo-timestamp': ts, 'x-rozo-signature': `sha256=${sig}`, 'content-type': 'application/json' },
      body,
    })
  }
  for (const p of PILOT) {
    it(`${p.sym}`, async () => {
      vi.restoreAllMocks()
      const store = new Map<string, string>()
      const env = {
        MPP_STORE: { _store: store, get: async (k: string) => store.get(k) ?? null, put: async (k: string, v: string) => void store.set(k, v), delete: async (k: string) => void store.delete(k) },
        ATOMIC_STORE: makeAtomicStoreMock(),
        ROZO_WEBHOOK_SECRET: WEBHOOK_SECRET,
        PAYINVOICE_ADMIN_SECRET: 'admin',
        BASE_RPC_URL: 'https://rpc.test/primary',
        ROZO_INTENTS_API_KEY: 'k',
      } as any
      const other: string[] = []
      vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: any, init?: RequestInit) => {
        const u = String(input instanceof Request ? input.url : input)
        if (/\/payment-api\/payments\/[^/]+$/.test(u) && (!init?.method || init.method === 'GET')) {
          return new Response(JSON.stringify({ id: RPID, source: { chainId: p.chainId, tokenSymbol: p.sym } }), { status: 200 })
        }
        other.push(u)
        return new Response('{}', { status: 200 })
      }) as typeof fetch)
      vi.spyOn(console, 'log').mockImplementation(() => {})
      const id = await signTestPaymentId(SECRET, 2000, `pilotwh${p.sym.toLowerCase()}`)
      const base = { data: { id: RPID, orderId: id, source: { amount: '0.12345678', chainId: p.chainId, tokenSymbol: p.sym }, destination: { amount: '20.20' } } }
      const r1 = await handleRozoWebhook(await signed({ ...base, event_id: `${p.sym}-1`, type: 'payment_payin_completed' }), env)
      expect(await r1.json()).toMatchObject({ ok: true, test_invoice: true })
      const r2 = await handleRozoWebhook(await signed({ ...base, event_id: `${p.sym}-2`, type: 'payment_payout_completed' }), env)
      expect(await r2.json()).toMatchObject({ ok: true, test_invoice: true, status: 'test_settled' })
      expect(other.filter((u) => /coinbase|pay-invoice|agentapi/i.test(u))).toEqual([])
      expect(JSON.parse(store.get(`invoice-fulfillment:${id}`)!).status).toBe('test_settled')
    })
  }
})

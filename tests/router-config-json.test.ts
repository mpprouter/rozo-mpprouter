/**
 * ROUTER_CONFIG_JSON (src/utils/expand-env.ts): several plain config values in
 * one text binding, because the Worker is capped at 128 text bindings.
 *
 * 1. expandEnv() contract: precedence, malformed JSON, non-string values,
 *    collisions with non-text bindings, purity.
 * 2. Parity: the values moved out of [vars] on 2026-12-07 are byte-for-byte
 *    the values wrangler.toml had at dbe3af8, and the excluded money caps and
 *    fee stay individual.
 * 3. Coverage: every entry point that receives env (default fetch/scheduled
 *    and every Durable Object constructor taking env) routes it through
 *    expandEnv. A missed entry point would silently lose the moved config.
 */
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import worker from '../src/index'
import { GiftCardLedger } from '../src/gift-cards/ledger'
import { pilotConfig } from '../src/gift-cards/pilot'
import { approvedCatalogProducts } from '../src/gift-cards/bitrefill-catalog'
import { handlePlaygroundConfig } from '../src/routes/playground'
import { ROUTER_CONFIG_KEY, expandEnv, resetExpandEnvForTests } from '../src/utils/expand-env'

const root = new URL('../', import.meta.url)
const read = (path: string) => readFileSync(new URL(path, root), 'utf8')

// Values of the moved keys in wrangler.toml at dbe3af8 (before this change).
// Public config only; no secrets.
const MOVED: Record<string, string> = {
  INTENTS_WARMUP: 'on',
  GIFT_CELO_ENABLED: 'true',
  CELO_FAST_FULFILLMENT_ENABLED: 'true',
  INTERCOM_TICKET_TYPE_ID: '4',
  REFERRAL_SUBSIDY_PAY_ENABLED: 'false',
  GIFT_PILOT_LIVE_ENABLED: 'true',
  GIFT_CLAIM_ORIGIN: 'https://gift.rozo.ai',
  GIFT_PILOT_AUTHORITY_ORIGIN: 'https://rozo.ai',
  GIFT_PILOT_PAYMENT_ORIGIN: 'https://apiserver.mpprouter.dev',
  GIFT_PILOT_PASSKEY_CLAIM_ENABLED: 'true',
  GIFT_PILOT_PASSKEY_NEW_ORDERS: 'true',
  GIFT_BITREFILL_PRODUCTS_JSON: '[["GRABFOOD","TH","THB","grabfood-thailand"],["NETFLIX","AE","AED","netflix-united-arab-emirates"],["NETFLIX","AU","AUD","netflix-australia"],["NETFLIX","BR","BRL","netflix-brazil"],["NETFLIX","CH","CHF","netflix-switzerland"],["NETFLIX","CO","COP","netflix-colombia"],["NETFLIX","EU","EUR","netflix-eu"],["NETFLIX","FR","EUR","netflix-france"],["NETFLIX","GB","GBP","netflix-united-kingdom"],["NETFLIX","MX","MXN","netflix-mexico"],["NETFLIX","PL","PLN","netflix-poland"],["NETFLIX","SA","SAR","netflix-saudi-arabia"],["NETFLIX","US","USD","netflix-usa"],["NETFLIX","ZA","ZAR","netflix-south-africa"],["STEAM","AE","AED","steam-united-arab-emirates"],["STEAM","BR","BRL","steam-brazil"],["STEAM","CL","CLP","steam-chile"],["STEAM","CO","COP","steam-colombia"],["STEAM","HK","HKD","steam-hong-kong"],["STEAM","ID","IDR","steam-indonesia"],["STEAM","IN","INR","steam-india"],["STEAM","KW","KWD","steam-kuwait"],["STEAM","MX","MXN","steam-mexico"],["STEAM","MY","MYR","steam-malaysia"],["STEAM","PE","PEN","steam-peru"],["STEAM","PH","PHP","steam-philippines"],["STEAM","PL","PLN","steam-poland"],["STEAM","SG","SGD","steam-singapore"],["STEAM","TH","THB","steam-thailand"],["STEAM","TW","TWD","steam-taiwan"],["STEAM","US","USD","steam-usa"],["STEAM","UY","UYU","steam-uruguay"],["STEAM","VN","VND","steam-vietnam"],["STEAM","ZA","ZAR","steam-south-africa"],["NETFLIX","TR","TRY","netflix-turkey"],["OPENAI","US","USD","openai-usa"]]',
  // Added 2026-12-08: gift purchase API internal beta (founder).
  GIFT_PURCHASE_API_ENABLED: 'true',
  GIFT_PUBLIC_ORDERS_ENABLED: 'true',
  GIFT_PURCHASE_PRODUCTS: 'grabfood-thailand,netflix-united-arab-emirates,netflix-australia,netflix-brazil,netflix-switzerland,netflix-colombia,netflix-eu,netflix-france,netflix-united-kingdom,netflix-mexico,netflix-poland,netflix-saudi-arabia,netflix-usa,netflix-south-africa,steam-united-arab-emirates,steam-brazil,steam-chile,steam-colombia,steam-hong-kong,steam-indonesia,steam-india,steam-kuwait,steam-mexico,steam-malaysia,steam-peru,steam-philippines,steam-poland,steam-singapore,steam-thailand,steam-taiwan,steam-usa,steam-uruguay,steam-vietnam,steam-south-africa,openai-usa',
  BITREFILL_FUNDER_SEND_ENABLED: 'true',
  // Added 2026-12-15: open gift card catalog (founder).
  GIFT_OPEN_CATALOG_ENABLED: 'true',
  GIFT_OPEN_CATALOG_DENYLIST: 'netflix-hong-kong',
  // Added 2026-12-15: custom face amounts on supplier ranges (founder).
  GIFT_CUSTOM_AMOUNT_ENABLED: 'true',
  GIFT_XLM_ENABLED: 'true',
  GIFT_SUPPLIER_US_PRODUCTS: 'openai-usa',
  GIFT_SUPPLIER_FALLBACK_ENABLED: 'true',
  GIFT_PINNED_SWEEP_ENABLED: 'true',
  GIFT_ZEC_ENABLED: 'true',
  GIFT_LIGHTNING_ENABLED: 'true',
  GIFT_SHORTFALL_BPS: '200',
  GIFT_TRON_USDT_ENABLED: 'true',
  GIFT_TRX_ENABLED: 'true',
  GIFT_TON_USDT_ENABLED: 'true',
  // Added 2026-12-09: XMR Beta mode switch, off until the launch is approved.
  XMR_BETA_MODE: 'on',
  PLAYGROUND_ENABLED: 'true',
  PLAYGROUND_TURNSTILE_SITE_KEY: '0x4AAAAAAEOlP1MJ1iX6PnZl',
  PLAYGROUND_TURNSTILE_DISABLED: 'true',
  PLAYGROUND_CHANNEL_ENABLED: 'true',
  PLAYGROUND_CHAT_MODELS_DISABLED: 'anthropic,openai,gemini',
  PLAYGROUND_CHANNEL_FACTORY: 'CCR2HE6CAMBYNUQG4N27CH5EAYELGYTQIONTYJ72K63XQZSL23OV7RTX',
  PLAYGROUND_CHANNEL_TO: 'GBD64XFGJHG42CEVQKH4TYCIAMEHVBMW7A24KS22TKOSSA73IVW3CYIK',
  PLAYGROUND_CHANNEL_WASM_HASH: 'd6717aa80e0a1e6f5e6e6b5a8a4c00219ecbd1d3c5be61a44134324dd56e7df2',
  // Added 2026-12-16 directly in ROUTER_CONFIG_JSON (#455).
  STELLAR_DEDICATED_CREATE_INVOICE: 'on',
  // Added 2026-12-16 directly in ROUTER_CONFIG_JSON, default off.
  STELLAR_DEDICATED_CREATE_REGION: 'off',
}

// Money caps and the fee in these groups stay individual [vars] on purpose.
const KEPT_INDIVIDUAL: Record<string, string> = {
  GIFT_PILOT_MAX_FACE_USD: '250',
  GIFT_PILOT_MAX_ORDERS: '10',
  GIFT_PILOT_FEE_BPS: '0',
  PLAYGROUND_GLOBAL_CAP_USD: '200',
}

/** The [vars] table of wrangler.toml, as raw text. */
function varsSection(toml: string): string {
  const start = toml.indexOf('\n[vars]\n')
  expect(start).toBeGreaterThan(0)
  const rest = toml.slice(start + 8)
  const next = rest.search(/^\[/m)
  return next < 0 ? rest : rest.slice(0, next)
}

/** ROUTER_CONFIG_JSON as wrangler sees it (TOML multi-line literal string). */
function routerConfigFromToml(): string {
  const m = read('wrangler.toml').match(/^ROUTER_CONFIG_JSON = '''\n([\s\S]*?)'''$/m)
  expect(m).not.toBeNull()
  return m![1]
}

/** Simple `KEY = "value"` lines of [vars] (enough for the kept caps). */
function individualVars(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const m of varsSection(read('wrangler.toml')).matchAll(/^([A-Z0-9_]+)\s*=\s*"([^"]*)"\s*$/gm)) out[m[1]] = m[2]
  return out
}

afterEach(() => {
  resetExpandEnvForTests()
  vi.restoreAllMocks()
})

describe('expandEnv', () => {
  const cfg = (o: unknown) => JSON.stringify(o)

  it('returns env unchanged when ROUTER_CONFIG_JSON is absent or empty', () => {
    const a = { X: '1' }
    expect(expandEnv(a)).toBe(a)
    const b = { X: '1', [ROUTER_CONFIG_KEY]: '' }
    expect(expandEnv(b)).toBe(b)
  })

  it('adds missing keys', () => {
    const env = { [ROUTER_CONFIG_KEY]: cfg({ A: 'a', B: 'b' }), C: 'c' }
    const out = expandEnv(env) as Record<string, unknown>
    expect(out.A).toBe('a')
    expect(out.B).toBe('b')
    expect(out.C).toBe('c')
  })

  it('an individually bound var or secret always wins, including an empty string', () => {
    const env = { [ROUTER_CONFIG_KEY]: cfg({ A: 'json', B: 'json', C: 'json' }), A: 'individual', B: '' }
    const out = expandEnv(env) as Record<string, unknown>
    expect(out.A).toBe('individual')
    expect(out.B).toBe('')
    expect(out.C).toBe('json')
  })

  it('never replaces a non-text binding (KV, D1, DO namespace, service)', () => {
    const kv = { get() {} }, ns = { idFromName() {} }, svc = { fetch() {} }
    const env = {
      [ROUTER_CONFIG_KEY]: cfg({ MPP_STORE: 'x', GIFT_CARDS: 'x', AUTHORITY: 'x', Z: 'z' }),
      MPP_STORE: kv, GIFT_CARDS: ns, AUTHORITY: svc,
    }
    const out = expandEnv(env) as Record<string, unknown>
    expect(out.MPP_STORE).toBe(kv)
    expect(out.GIFT_CARDS).toBe(ns)
    expect(out.AUTHORITY).toBe(svc)
    expect(out.Z).toBe('z')
  })

  it('ignores non-string values and prototype keys', () => {
    const env = { [ROUTER_CONFIG_KEY]: '{"N":1,"T":true,"O":{"a":"b"},"L":["x"],"U":null,"S":"s","__proto__":"p","constructor":"c"}' }
    const out = expandEnv(env) as Record<string, unknown>
    for (const k of ['N', 'T', 'O', 'L', 'U']) expect(Object.prototype.hasOwnProperty.call(out, k)).toBe(false)
    expect(out.S).toBe('s')
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype)
    expect(Object.prototype.hasOwnProperty.call(out, 'constructor')).toBe(false)
  })

  it('malformed JSON or a non-object: env unchanged, warned once, raw value never logged', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const raw of ['{not json', '["A"]', 'null', '"str"', '42']) {
      const env = { [ROUTER_CONFIG_KEY]: raw, X: '1' }
      expect(expandEnv(env)).toBe(env)
    }
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).not.toContain('not json')
  })

  it('is pure and idempotent, and keeps every original property', () => {
    const env: Record<string, unknown> = { [ROUTER_CONFIG_KEY]: cfg({ A: 'a' }), K: 'k' }
    Object.defineProperty(env, 'HIDDEN', { value: 'h', enumerable: false })
    const out = expandEnv(env) as Record<string, unknown>
    expect(out).not.toBe(env)
    expect('A' in env).toBe(false)
    expect(out.HIDDEN).toBe('h')
    expect(out.K).toBe('k')
    expect(expandEnv(out)).toBe(out)
    // Spreading the result (as some code does) keeps the added keys.
    expect({ ...out }.A).toBe('a')
  })
})

describe('wrangler.toml parity for the keys moved on 2026-12-07', () => {
  it('ROUTER_CONFIG_JSON yields exactly the previous value of every moved key', () => {
    const raw = routerConfigFromToml()
    const parsed = JSON.parse(raw) as Record<string, unknown>
    expect(Object.keys(parsed).sort()).toEqual(Object.keys(MOVED).sort())
    const out = expandEnv({ [ROUTER_CONFIG_KEY]: raw }) as Record<string, unknown>
    for (const [k, v] of Object.entries(MOVED)) expect(out[k], k).toBe(v)
  })

  it('moved keys are no longer individual [vars]; money caps and the fee still are', () => {
    const vars = varsSection(read('wrangler.toml'))
    for (const k of Object.keys(MOVED)) expect(vars, k).not.toMatch(new RegExp(`^${k}\\s*=`, 'm'))
    const individual = individualVars()
    for (const [k, v] of Object.entries(KEPT_INDIVIDUAL)) expect(individual[k], k).toBe(v)
    expect(individual.OPTIMISTIC_THRESHOLD).toBeUndefined()
    expect(individual.RATE_LIMIT_MAX).toBeUndefined()
  })

  it('the JSON never carries funder, fee, cap or secret-shaped keys, and fits the 5 KB var limit', () => {
    const raw = routerConfigFromToml()
    for (const k of Object.keys(JSON.parse(raw))) {
      // A Turnstile SITE key is public by design; any other *_KEY is not allowed.
      expect(k, k).not.toMatch(/^FUNDER_|_FEE_BPS$|_CAP_USD$|_MAX_|_MAX$|SECRET|(?<!_SITE)_KEY$|TOKEN|PRIVATE|_RPC_URL/)
    }
    expect(new TextEncoder().encode(raw).length).toBeLessThan(5 * 1024)
  })

  it('keeps Netflix HK out of both catalogs while retaining Steam HK and US OpenAI', () => {
    const parsed = JSON.parse(routerConfigFromToml()) as Record<string, string>
    const raw = parsed.GIFT_BITREFILL_PRODUCTS_JSON
    expect(raw.length).toBeLessThanOrEqual(8192)
    const rows = JSON.parse(raw) as string[][]
    expect(rows.length).toBeLessThanOrEqual(64)
    const products = approvedCatalogProducts(raw)
    expect(products).not.toBeNull()
    // Every configured row survives validation (one bad row would drop all).
    expect(products!.map(p => p.product_id).sort()).toEqual(rows.map(r => r[3]).sort())
    expect(products!.length).toBe(36)
    expect(products!.some(p => p.product_id === 'netflix-hong-kong')).toBe(false)
    expect(parsed.GIFT_OPEN_CATALOG_DENYLIST.split(',')).toContain('netflix-hong-kong')
    expect(parsed.GIFT_PURCHASE_PRODUCTS.split(',')).toContain('steam-hong-kong')
    expect(products!.find(p => p.product_id === 'openai-usa')).toEqual({ brand: 'OPENAI', billing_country: 'US', face_currency: 'USD', product_id: 'openai-usa' })
    const buyable = parsed.GIFT_PURCHASE_PRODUCTS.split(',')
    expect(buyable).toContain('openai-usa')
    // Every buyable id is an approved catalog product.
    for (const id of buyable) expect(products!.some(p => p.product_id === id), id).toBe(true)
  })
})

describe('every entry point routes env through expandEnv', () => {
  const index = read('src/index.ts')

  it('default export: fetch and scheduled expand env first; no other handler exists', () => {
    const start = index.indexOf('\nexport default {\n')
    expect(start).toBeGreaterThan(0)
    const end = index.indexOf('\n}\n', start)
    const block = index.slice(start, end)
    const handlers = [...block.matchAll(/^ {2}(?:async )?(\w+)\s*\(([^)]*)\)/gm)].map(m => ({ name: m[1], params: m[2] }))
    expect(handlers.map(h => h.name).sort()).toEqual(['fetch', 'scheduled'])
    for (const h of handlers) {
      const after = block.slice(block.indexOf(`${h.name}(`))
      const firstLine = after.split('\n')[1].trim()
      expect(firstLine, h.name).toMatch(/^env = expandEnv\(env\)/)
    }
  })

  it('every Durable Object class bound in wrangler.toml expands env in its constructor (or takes no env)', () => {
    const classes = [...read('wrangler.toml').matchAll(/^class_name\s*=\s*"(\w+)"/gm)].map(m => m[1])
    expect(classes.sort()).toEqual(['AtomicStoreDO', 'GiftCardLedger', 'PlaygroundLedger'])
    for (const cls of classes) {
      const exp = index.match(new RegExp(`^export \\{ ${cls} \\} from '\\./([\\w/-]+)'`, 'm'))
      expect(exp, `${cls} is exported from src/index.ts`).not.toBeNull()
      const src = read(`src/${exp![1]}.ts`)
      const classStart = src.indexOf(`export class ${cls}`)
      expect(classStart, cls).toBeGreaterThanOrEqual(0)
      const ctor = src.slice(classStart).match(/constructor\s*\(([^)]*)\)\s*\{([^\n]*)/)
      expect(ctor, `${cls} constructor`).not.toBeNull()
      const params = ctor![1].split(',').map(p => p.trim()).filter(Boolean)
      if (params.length > 1) expect(ctor![2], `${cls} must expandEnv`).toContain('expandEnv(env)')
      expect(ctor![1], `${cls} must not keep the raw env as a parameter property`).not.toMatch(/(private|public|protected|readonly)\s+env/)
    }
  })

  it('GiftCardLedger sees moved keys when the runtime hands it only ROUTER_CONFIG_JSON', () => {
    const ledger = new GiftCardLedger({ storage: {} } as unknown as DurableObjectState, { [ROUTER_CONFIG_KEY]: routerConfigFromToml() } as never)
    const env = (ledger as unknown as { env: Record<string, unknown> }).env
    for (const [k, v] of Object.entries(MOVED)) expect(env[k], k).toBe(v)
  })
})

describe('behavior parity through the Worker', () => {
  const base = {
    STELLAR_NETWORK: 'stellar:pubnet',
    STELLAR_ROUTER_PUBLIC: 'GBJ7NMENUWLOA5Z5UC3YQROMMY3XKHZYAOYOFL2SXJUGNRVZVG5GAYBV',
    STELLAR_RPC_URL: 'https://soroban-rpc.example',
  }
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext

  it('GET /v1/playground/config is identical with individual vars and with ROUTER_CONFIG_JSON', async () => {
    const individual = { ...base, ...MOVED }
    const packed = { ...base, [ROUTER_CONFIG_KEY]: routerConfigFromToml() }
    const req = () => new Request('https://apiserver.mpprouter.dev/v1/playground/config')
    const a = await worker.fetch(req(), individual as never, ctx)
    const b = await worker.fetch(req(), packed as never, ctx)
    expect(a.status).toBe(200)
    expect(b.status).toBe(200)
    const [ta, tb] = [await a.text(), await b.text()]
    expect(tb).toBe(ta)
    expect(JSON.parse(tb).enabled).toBe(true)
    expect(JSON.parse(tb).channel.enabled).toBe(true)
    // And without the JSON the playground reports itself off (fail closed).
    const off = handlePlaygroundConfig(base as never, 'https://apiserver.mpprouter.dev')
    const offBody = await off.json() as { enabled: boolean, channel: { enabled: boolean } }
    expect(offBody.enabled).toBe(false)
    expect(offBody.channel.enabled).toBe(false)
  })

  it('gift pilot config resolves the same, and the gift route is live, only with the moved keys', async () => {
    const giftSecrets = {
      GIFT_CARDS: { idFromName: () => 'id', get: () => ({ fetch: async () => new Response('{}') }) },
      GIFT_BUYER_PUBLIC_KEY: 'A'.repeat(43),
      GIFT_CLAIM_PUBLIC_KEY: 'B'.repeat(43),
      GIFT_OWNER_SALT: 's'.repeat(32),
      GIFT_PILOT_WALLETS: 'a'.repeat(64),
      GIFT_CONTENT_KEY: btoa(String.fromCharCode(...new Uint8Array(32))),
      GIFT_PILOT_AUTHORITY_KEY: 'k'.repeat(32),
      BITREFILL_API_KEY: 'bitrefill-key',
      BITREFILL_ENABLED: 'true',
      ROZO_BITREFILL_API_KEY: 'rozo-bitrefill-key',
      ROZO_INTENTS_API_KEY: 'rozo-intents-key',
      ATOMIC_STORE: {},
      ...KEPT_INDIVIDUAL,
    }
    const individual = { ...giftSecrets, ...MOVED }
    const packed = expandEnv({ ...giftSecrets, [ROUTER_CONFIG_KEY]: routerConfigFromToml() })
    const pa = pilotConfig(individual as never), pb = pilotConfig(packed as never)
    expect(pa).not.toBeNull()
    expect(pb).not.toBeNull()
    expect({ ...pb, authority: undefined }).toEqual({ ...pa, authority: undefined })

    const quote = () => new Request('https://apiserver.mpprouter.dev/v1/gift-cards/quotes', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' })
    const r1 = await worker.fetch(quote(), { ...giftSecrets, [ROUTER_CONFIG_KEY]: routerConfigFromToml() } as never, ctx)
    expect(r1.status).toBe(415)
    const r0 = await worker.fetch(quote(), giftSecrets as never, ctx)
    expect(r0.status).toBe(404)
  })
})

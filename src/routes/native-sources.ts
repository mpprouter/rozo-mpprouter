// Native coin sources (ETH / BNB / POL / SOL, ZEC in beta) for the Coinbase checkout line, and
// the internal test payment id used to exercise it with small amounts.
//
// Founder 2026-09-27: native checkout is for merchant_openrouter (the appId
// every Coinbase order is created under). rozo-intents-api is the final gate
// (NATIVE_PAYIN_MERCHANTS); this Worker only rejects early and decides which
// coins the checkout offers. Chains open one at a time through the
// NATIVE_SOURCES var, e.g. "ETH@8453,ETH@1,BNB@56,SOL@900". Unset = none.
//
// Beta coins (ZEC on Zcash, 2026-10-10) are never opened by NATIVE_SOURCES
// alone: they are listed in NATIVE_SOURCES_BETA and only join the allowed set
// for a request that carries `?beta=<symbol>` (quote-invoice and
// create-invoice both read it). Without the param they are invisible and
// rejected as UNSUPPORTED_SOURCE.

// BTC here is on-chain Bitcoin (chain 9000, Beta). Lightning BTC is NOT a
// native source: it uses chainId 'lightning' and its own path in
// create-invoice. Anything that branches on the symbol 'BTC' must also check
// the chain (isBtcOnchain).
import { decodeSegwitAddress } from './bech32'

export type NativeSymbol = 'ETH' | 'BNB' | 'POL' | 'SOL' | 'ZEC' | 'BTC' | 'LTC' | 'DOGE' | 'BCH' | 'XLM'

/** Stablecoin sources every checkout accepts (moved from create-invoice so the
 * quote route can report the same table without an import cycle). */
export const STABLE_SOURCES: Record<string, readonly ('USDC' | 'USDT')[]> = {
  '1':    ['USDC', 'USDT'],   // Ethereum
  '56':   ['USDC', 'USDT'],   // BNB Smart Chain (BSC) — downstream sol/evm monitors live
  '137':  ['USDC', 'USDT'],   // Polygon
  '8453': ['USDC'],           // Base
  '42161': ['USDC', 'USDT'],  // Arbitrum One
  '900':  ['USDC', 'USDT'],   // Solana — USDT payin supported (sol-pool-monitor)
  '1500': ['USDC'],           // Stellar
  // Arc (founder 2026-10-28, /arc Beta page). Upstream intake is gated by
  // app_config arc_intake_enabled; when off, rozo-intents refuses the order.
  // Arc's native USDC is the same balance as its ERC-20 view, so only the
  // ERC-20 view is a source.
  '5042': ['USDC'],           // Arc
  // Celo USDT (0x4806...3D5e) and Celo USDC (0xcebA...118C), both 6 decimals.
  // Official since the 2026-11-23 small tests (were behind ?beta=celo, #338).
  // Every Celo-sourced settlement is gated by finality (celo-finality.ts,
  // paid ~25 to 30 minutes after the payin, CELO_FULFILLMENT_PAUSED stops it);
  // create-invoice (fresh create, reuse, conflict winner, hand-out) refuses a
  // link that expires within CELO_MIN_LINK_LIFE_MS with
  // MERCHANT_LINK_EXPIRES_TOO_SOON; the quote lists Celo without reading the
  // link expiry; Stripe and Bitrefill invoices never take Celo. Per-order, daily and outstanding Celo limits live in
  // rozo-intents-api (500 / 2,000 / 2,000 USD, both coins combined).
  '42220': ['USDT', 'USDC'],  // Celo
}

export const CELO_CHAIN = '42220'

/** True for a token a Celo order may pay in (Celo USDT / USDC); anything else or unknown is false (fail closed). */
export function celoTokenAccepted(tokenSymbol: string | null | undefined): boolean {
  const s = typeof tokenSymbol === 'string' ? tokenSymbol.trim().toUpperCase() : ''
  return (STABLE_SOURCES[CELO_CHAIN] as readonly string[]).includes(s)
}

/**
 * Beta stablecoin sources, keyed "TOKEN@chainId". Closed by default: a key
 * opens only when it is listed in NATIVE_SOURCES_BETA AND the request carries
 * `?beta=<param>` (the same two-step opt-in as the beta native coins, see
 * withBetaSources). Opening one adds it to the request's allowed set, which
 * supportedSources / stableTokensFor read. Empty since Celo moved to
 * STABLE_SOURCES; a stale "USDT@42220" / "USDC@42220" in NATIVE_SOURCES_BETA
 * is ignored, and `?beta=celo` is a harmless no-op.
 */
export const BETA_STABLE_SOURCES: Readonly<Record<string, { chainId: string; token: 'USDC' | 'USDT'; param: string }>> = {}

/** Stable tokens accepted on `chainId` for a request: STABLE_SOURCES plus any opened beta stable key. */
export function stableTokensFor(chainId: string, allowed: ReadonlySet<string> = new Set()): readonly ('USDC' | 'USDT')[] | undefined {
  const base = STABLE_SOURCES[chainId]
  const extra = Object.entries(BETA_STABLE_SOURCES)
    .filter(([key, d]) => d.chainId === chainId && allowed.has(key))
    .map(([, d]) => d.token)
  if (extra.length === 0) return base
  return [...new Set([...(base ?? []), ...extra])]
}


const nativeKey = (chainId: string, d: NativeSourceDef) => `${d.symbol}@${chainId}`

export interface NativeSourceDef {
  symbol: NativeSymbol
  tokenAddress: string
  /** Upstream route rozo-intents-api uses. Informational here (intents forces it). */
  provider?: 'near' | 'rozo'
  /** Per-coin cap on callerPays in USD; the lower of this and NATIVE_MAX_USD applies. */
  maxUsd?: number
  /** Typical seconds from deposit to settlement, for the checkout copy. */
  etaSeconds?: number
  /** The payer must give a refund address at create time (body `refund_address`). */
  refundAddressRequired?: boolean
  /** Opened only through NATIVE_SOURCES_BETA + `?beta=<symbol>`. */
  beta?: boolean
  /**
   * Public Beta: a beta coin that, while listed in NATIVE_SOURCES_BETA, is
   * open on every request with no `?beta=` param (still labelled beta in
   * sourceMeta). Removing it from NATIVE_SOURCES_BETA closes it again.
   */
  publicBeta?: boolean
  /**
   * Pays only OpenRouter Coinbase invoices (isOpenRouterQuote) or an internal
   * rozotest_ invoice; every other merchant, Stripe, Bitrefill and gift cards
   * refuse it. The coin's own maxUsd is its whole cap (NATIVE_MAX_USD neither
   * raises nor lowers it), like ZEC.
   */
  openRouterOnly?: boolean
}

/**
 * Single-order customer cap in USD, our fee included (callerPays), for the
 * native coins and ZEC. Also the funder tiers' order cap (funder-address.ts
 * FUNDER_ORDER_CAP_ATOMIC, applied there to the invoice amount the funder
 * signs for); the signer reads its own env ORDER_CAP_USD, keep it >= this
 * value. ONE place to change it in this repo (README "How to
 * change the order cap"); keep it equal to rozo-intents-api app_config
 * NATIVE_MAX_ORDER_USD_merchant_openrouter and NATIVE_MAX_ORDER_USD_ZEC, the
 * checkout (rozo-rescue-landing site/assets/js/caps.js) and rozo-checkout-mcp
 * src/coins.ts. Native: amount <= cap. ZEC has its own cap (ZEC_MAX_USD).
 * The NATIVE_MAX_USD env var still overrides the native default (not ZEC).
 * Every non-native source (stablecoins, Lightning) has the same default
 * cap on the invoice amount (orderCapUsdFor).
 * History: 3500 from 2026-11-24 after both funder tier phases went live
 * (founder "3500"), 1200 earlier on 2026-11-24 (founder "maybe update to
 * 1200 first"), native 12750 / ZEC 11699.99 from 2026-11-18.
 */
export const ORDER_CAP_USD = 3500
/**
 * Transparent ZEC cap on callerPays, its own constant (not derived from
 * ORDER_CAP_USD, not changed by NATIVE_MAX_USD). intents refuses at >=
 * NATIVE_MAX_ORDER_USD_ZEC (5000), so the router stops a cent below.
 * History: 4999.99 from 2026-12-07 (founder-approved per-order caps),
 * ORDER_CAP_USD - 0.01 (3499.99) before.
 */
export const ZEC_MAX_USD = 4999.99
/**
 * Funder ceiling for an order-backed Coinbase invoice (funder-address.ts
 * funderOrderCapAtomic, kind 'coinbase') whose pay-in source is NOT an
 * auto-return stablecoin, on the invoice amount the funder signs for: the
 * largest customer-side cap of those sources (transparent ZEC 4,999.99 on
 * callerPays, so its invoice is below it); each stays at its own lower cap
 * through orderCapUsdFor. Equal to the signer's COINBASE_ORDER_CAP_USD
 * (rozo-signer secret and KMS tier signer Lambda). An order paid from an
 * auto-return stablecoin (isAutoReturnStableSource) gets STABLE_ORDER_CAP_USD
 * instead, at create and again at settle from the order's own source. Every
 * other funder kind (Stripe, Bitrefill, TRON / TON alpha, no-order payments)
 * keeps ORDER_CAP_USD.
 */
export const FUNDER_COINBASE_ORDER_CAP_USD = 5000

/**
 * Per-order cap on callerPays (fee included) for the NEAR 1Click pilot coins
 * LTC, DOGE and BCH (founder 2026-12-13, OpenRouter only). A code constant,
 * not a var (the Worker is at its text-variable limit); keep it equal to the
 * rozo-intents-api per-coin cap for chains 9001 / 9003 / 9004.
 */
export const NEAR_PILOT_MAX_USD = 500

/**
 * Per-order cap on callerPays (fee included) for native Stellar XLM (founder
 * 2026-11-08 XLM-1 and 2026-12-15 X2 A: 500 USD). The effective cap is the
 * lower of this and NATIVE_MAX_USD (nativeMaxUsdFor). Keep equal to
 * rozo-intents-api NATIVE_MAX_ORDER_USD_XLM and the checkout page
 * (rozo-rescue-landing XLM_MAX_USD). A code constant: the Worker is at its
 * text-variable limit.
 */
export const XLM_MAX_USD = 500

export const SOLANA_STABLE_MINTS = {
  USDC: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  USDT: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
} as const

export const NATIVE_SOURCE_DEFS: Record<string, NativeSourceDef> = {
  '8453': { symbol: 'ETH', tokenAddress: '0x0000000000000000000000000000000000000000' },
  '1': { symbol: 'ETH', tokenAddress: '0x0000000000000000000000000000000000000000' },
  // Arbitrum ETH (founder 2026-10-06). Live gate: rozotest order ae7a060d.
  '42161': { symbol: 'ETH', tokenAddress: '0x0000000000000000000000000000000000000000' },
  '56': { symbol: 'BNB', tokenAddress: '0x0000000000000000000000000000000000000000' },
  // Polygon POL (18 decimals). rozo-intents-api accepts it for opted-in
  // merchants (merchant_openrouter, rozoAgent) since 2026-10-10.
  // POL keeps $3,500 per order when the native default rose to $12,750
  // (founder 2026-11-18, ZEC/native 13,500 design: intents POL_MAX_USD=3500).
  '137': { symbol: 'POL', tokenAddress: '0x0000000000000000000000000000000000000000', maxUsd: 3500 },
  '900': { symbol: 'SOL', tokenAddress: 'native' },
  // ZEC on Zcash (internal chain id 9133 = Zcash SLIP-44 coin type 133), routed
  // by rozo-intents-api through NEAR 1Click EXACT_OUTPUT to Base USDC. Beta
  // only; transparent (t1/t3) refund address required; no token address.
  '9133': {
    symbol: 'ZEC',
    tokenAddress: '',
    provider: 'near',
    // ZEC_MAX_USD, a cent below intents NATIVE_MAX_ORDER_USD_ZEC, like the
    // custody rail. Was 3499.99 before 2026-12-07, 11699.99 from 2026-11-18,
    // 3199.99 from 2026-11-14, 3500 from 2026-10-23, 3200 from 2026-10-21,
    // 2000 before.
    maxUsd: ZEC_MAX_USD,
    etaSeconds: 480,
    refundAddressRequired: true,
    beta: true,
  },
  // On-chain Bitcoin (Beta test version, founder 2026-11-18 "开"), internal
  // chain id 9000. rozo-intents-api custody rail: a per-order bc1q (P2WPKH)
  // address on our own wallet, 1 confirmation, exactOut to Base USDC. Opened
  // only through NATIVE_SOURCES_BETA "BTC@9000" + `?beta=btc`; rozo-intents-api
  // keeps its own switch (BTC_CUSTODY_MODE=test_only + app allowlist). Never
  // the Lightning path (chainId 'lightning'). Per-invoice band comes from
  // btcOnchainLimits (BTC_ONCHAIN_LIMITS): test_only $0.50 to $1.00 gross by
  // default, beta $10 to $3,500 ($1,200 before 2026-12-07). maxUsd here is
  // only the code ceiling; the create path always applies the lower
  // btcOnchainMaxUsd for the mode.
  '9000': {
    symbol: 'BTC',
    tokenAddress: '',
    provider: 'rozo',
    maxUsd: 3500,
    refundAddressRequired: false,
    beta: true,
  },
  // NEAR 1Click pilot coins (founder 2026-12-13: "bch, ltc, doge only detect
  // pay in and bridge out ... only for pay openrouter first"). Same rail as
  // near ZEC: the payer sends the coin to a single-use 1Click deposit
  // address, 1Click swaps it EXACT_OUTPUT to Base USDC and refunds to the
  // payer's own address (refund_address, mandatory, checksum-verified in
  // utxo-refund-address.ts). Rozo holds no wallet for these coins. Internal
  // chain ids from rozo-intents-api shared/native-create-protocol.ts.
  // OpenRouter invoices and rozotest_ invoices only. etaSeconds is a display
  // estimate. Public Beta from 2026-12-13 (founder: "if all resolved. make it
  // test on mainnet ... mention on the page as beta"): open on every request
  // while listed in NATIVE_SOURCES_BETA, no `?beta=` needed (publicBeta).
  '9001': {
    symbol: 'LTC',
    tokenAddress: '',
    provider: 'near',
    maxUsd: NEAR_PILOT_MAX_USD,
    etaSeconds: 900,
    refundAddressRequired: true,
    beta: true,
    publicBeta: true,
    openRouterOnly: true,
  },
  '9003': {
    symbol: 'DOGE',
    tokenAddress: '',
    provider: 'near',
    maxUsd: NEAR_PILOT_MAX_USD,
    etaSeconds: 600,
    refundAddressRequired: true,
    beta: true,
    publicBeta: true,
    openRouterOnly: true,
  },
  '9004': {
    symbol: 'BCH',
    tokenAddress: '',
    provider: 'near',
    maxUsd: NEAR_PILOT_MAX_USD,
    etaSeconds: 3600,
    refundAddressRequired: true,
    beta: true,
    publicBeta: true,
    openRouterOnly: true,
  },
  // Native Stellar XLM (hidden Beta, design 20261108-xlm-beta-openrouter
  // section 2(b) and 20261215-stellar-xlm-chat-payin section 7.3; founder
  // 2026-12-15: 500 USD per order, ?beta=xlm only, merchant_openrouter only).
  // Chain 1500 also carries the Stellar USDC stable source: every branch on
  // this def must also check the symbol (isNativeSymbol / isStellarXlm).
  // Opened only through NATIVE_SOURCES_BETA "XLM@1500" + `?beta=xlm`; never
  // publicBeta, never in the rozotest_ all-native set. Code deploy does NOT
  // list it in NATIVE_SOURCES_BETA: adding it is the founder's go-live step.
  // rozo-intents-api pays in on the shared Stellar hub with a strong
  // per-order MEMO_TEXT (rozo-address-service generateStrongMemo) and stays
  // the final gate (XLM_PAYIN_ENABLED, per-merchant table, daily cap).
  // No etaSeconds: not measured yet (design leaves it "fill in after measuring").
  '1500': {
    symbol: 'XLM',
    tokenAddress: 'native',
    provider: 'rozo',
    maxUsd: XLM_MAX_USD,
    refundAddressRequired: false,
    beta: true,
  },
}

/** Stellar network id (classic and native XLM). */
export const STELLAR_CHAIN_ID = '1500'
export const XLM_KEY = 'XLM@1500'
/** NATIVE_SOURCES_BETA key of transparent ZEC. */
export const ZEC_KEY = 'ZEC@9133'

/** True only for native XLM on Stellar (chain 1500). Stellar USDC is false. */
export function isStellarXlm(chainId: unknown, tokenSymbol: unknown): boolean {
  return String(chainId ?? '') === STELLAR_CHAIN_ID && String(tokenSymbol ?? '').toUpperCase() === 'XLM'
}

/**
 * True for a NEAR 1Click pilot coin (LTC@9001, DOGE@9003, BCH@9004): it may
 * pay only an OpenRouter Coinbase invoice or an internal rozotest_ invoice.
 * Unknown chain / symbol is false.
 */
export function isOpenRouterOnlyNativeSource(chainId: unknown, tokenSymbol: unknown): boolean {
  const def = NATIVE_SOURCE_DEFS[String(chainId ?? '')]
  return !!def && !!def.openRouterOnly && def.symbol === String(tokenSymbol ?? '').toUpperCase()
}

/**
 * `allowed` without the OpenRouter-only coins (for a quote whose merchant is
 * not OpenRouter): the NEAR pilot coins and native XLM (founder 2026-12-15
 * X2: merchant_openrouter only; every Coinbase order is filed under that
 * appId, so the router is what tells an OpenRouter invoice apart).
 */
export function withoutOpenRouterOnlySources(allowed: ReadonlySet<string>): ReadonlySet<string> {
  const out = new Set(allowed)
  for (const [chainId, d] of Object.entries(NATIVE_SOURCE_DEFS)) {
    if (d.openRouterOnly || isStellarXlm(chainId, d.symbol)) out.delete(nativeKey(chainId, d))
  }
  return out
}

// ── On-chain BTC (chain 9000, Beta) ─────────────────────────────────────────

export const BTC_ONCHAIN_CHAIN_ID = '9000'
export const BTC_ONCHAIN_KEY = 'BTC@9000'
/** Test-period (test_only) band per invoice, gross USD (callerPays, fee included). Code constants. */
export const BTC_ONCHAIN_MIN_USD = 0.5
export const BTC_ONCHAIN_MAX_USD = 1
/**
 * Beta band per invoice, gross USD (rozo-intents-api #1117, magic-numbers
 * BETA-BTC-MIN and BETA-ORDER-CAP). Used only when BTC_ONCHAIN_LIMITS is
 * exactly "beta"; the BTC_ONCHAIN_MAX_USD var may only lower the ceiling.
 * Max: 3500 from 2026-12-07 (founder-approved per-order caps), 1200 before.
 * rozo-intents-api (BTC code cap, exposure and daily caps) and the
 * withdraw-loop BTC payout cap must be raised before this ships.
 */
export const BTC_ONCHAIN_BETA_MIN_USD = 10
export const BTC_ONCHAIN_BETA_MAX_USD = 3500
/** Confirmations rozo-intents-api waits for before a test_only order counts as paid. */
export const BTC_ONCHAIN_REQUIRED_CONFIRMATIONS = 1
/**
 * Beta confirmation tiers (BETA-BTC-FRONT-CONF, mirrors rozo-intents-api
 * #1117): value <= $100: 1, < $600: 2, otherwise 3. rozo-intents-api is the
 * final judge (it also raises the tier on an overpay); the router only shows them.
 */
export const BTC_ONCHAIN_BETA_CONFIRMATION_TIERS: ReadonlyArray<{ max_usd: number | null; inclusive: boolean; confirmations: number }> = [
  { max_usd: 100, inclusive: true, confirmations: 1 },
  { max_usd: 600, inclusive: false, confirmations: 2 },
  { max_usd: null, inclusive: false, confirmations: 3 },
]

/**
 * Router limits profile for on-chain BTC, var BTC_ONCHAIN_LIMITS. Exactly
 * "beta" selects the Beta band; anything else (unset, blank, typo, case
 * variant) is test_only, so a missing or broken var can never raise a limit.
 * rozo-intents-api keeps its own mode (app_config BTC_CUSTODY_MODE) and stays
 * the final gate: a beta router in front of a test_only rozo-intents-api only
 * refuses more.
 */
export type BtcOnchainLimitsMode = 'test_only' | 'beta'
export function parseBtcOnchainLimits(raw: string | undefined): BtcOnchainLimitsMode {
  return raw === 'beta' ? 'beta' : 'test_only'
}

/** Per-invoice minimum (gross USD) for the mode. */
export function btcOnchainMinUsd(mode: BtcOnchainLimitsMode = 'test_only'): number {
  return mode === 'beta' ? BTC_ONCHAIN_BETA_MIN_USD : BTC_ONCHAIN_MIN_USD
}
/** BTC has 8 decimals; the payer is asked for an amount with at most this many. */
export const BTC_DECIMALS = 8

/** True only for on-chain BTC (chain 9000). Lightning BTC ('lightning') is false. */
export function isBtcOnchain(chainId: unknown, tokenSymbol: unknown): boolean {
  return String(chainId ?? '') === BTC_ONCHAIN_CHAIN_ID && String(tokenSymbol ?? '').toUpperCase() === 'BTC'
}

/**
 * The router's own on-chain BTC switch: BTC@9000 listed in NATIVE_SOURCES_BETA.
 * Deployment-wide, independent of the per-request `?beta=btc` opt-in, so an
 * order created with the opt-in stays reusable while the switch is on.
 * rozo-intents-api keeps its own switch (app_config BTC_CUSTODY_MODE), which
 * this Worker cannot read.
 */
export function btcOnchainSwitchOn(betaRaw: string | undefined): boolean {
  return parseBetaNativeSources(betaRaw).has(BTC_ONCHAIN_KEY)
}

/**
 * Per-invoice cap for on-chain BTC. The code constant for the mode is the
 * ceiling ($1 test_only, $3,500 beta); the BTC_ONCHAIN_MAX_USD var may only
 * lower it (a higher, zero, negative or unparseable value is ignored).
 */
export function btcOnchainMaxUsd(raw: string | undefined, mode: BtcOnchainLimitsMode = 'test_only'): number {
  const ceiling = mode === 'beta' ? BTC_ONCHAIN_BETA_MAX_USD : BTC_ONCHAIN_MAX_USD
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 && n < ceiling ? n : ceiling
}

/** Confirmations shown for a gross USD value under the mode (beta tiers; test_only always 1). */
export function btcOnchainRequiredConfirmations(mode: BtcOnchainLimitsMode, grossUsd: number): number {
  if (mode !== 'beta') return BTC_ONCHAIN_REQUIRED_CONFIRMATIONS
  // Unknown or unreadable value: the deepest tier (same fail-safe as rozo-intents-api).
  if (!Number.isFinite(grossUsd) || grossUsd < 0) return 3
  if (grossUsd <= 100) return 1
  if (grossUsd < 600) return 2
  return 3
}

/** P2WPKH mainnet address shape: bc1q + 38 bech32 characters (42 total), lowercase. */
const BC1Q_P2WPKH_RE = /^bc1q[02-9ac-hj-np-z]{38}$/
/**
 * P2WPKH mainnet address with a valid BIP173 checksum: lowercase bc1q shape,
 * and it decodes as witness v0 (bech32, not bech32m) with a 20-byte program
 * under HRP "bc". tb1/bcrt1, bc1p and a one-character typo are all refused.
 */
export function isBtcP2wpkhAddress(addr: unknown): boolean {
  if (typeof addr !== 'string' || !BC1Q_P2WPKH_RE.test(addr)) return false
  const dec = decodeSegwitAddress('bc', addr)
  return dec !== null && dec.version === 0 && dec.program.length === 20
}

/**
 * Any mainnet segwit address with a valid checksum: v0 bech32 (BIP173) or
 * v1+ bech32m (BIP350, e.g. bc1p taproot). Accepts all-lowercase or
 * all-uppercase; mixed case and other networks (tb1, bcrt1) are refused.
 */
export function isBtcMainnetSegwitAddress(addr: unknown): boolean {
  return typeof addr === 'string' && decodeSegwitAddress('bc', addr) !== null
}

/** Any on-chain Bitcoin address shape (bech32 bc1/tb1, legacy 1/3). Used to keep them off Lightning orders. */
export function looksLikeBtcOnchainAddress(addr: unknown): boolean {
  if (typeof addr !== 'string') return false
  return /^(bc1|tb1|bcrt1)[0-9a-z]{8,90}$/i.test(addr) || /^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(addr)
}


// ── ZEC rail (ZEC_RAIL var) ─────────────────────────────────────────────────
//
// The router cannot see which rail rozo-intents-api will pick for a new ZEC
// order (app_config ZEC_CUSTODY_MODE), so wrangler.toml carries the expected
// one for the metadata and pre-checks shown before create:
//   near    (default) NEAR 1Click deposit address; today's behaviour unchanged.
//   custody Rozo self-custody rail: a per-order t1 address on our own HD
//           wallet, 1 confirmation below $110, 2 from $110, 3 from $3,200, G < $11,700 (founder 2026-11-18;
//           G < $3200 from 2026-11-14, $3500 from 2026-10-23, $1100 before 2026-10-21).
// rozo-intents-api stays the final gate either way.

export type ZecRailMode = 'near' | 'custody'

/** Parse ZEC_RAIL. Anything but an exact "custody" keeps the near rail. */
export function parseZecRail(raw: string | undefined): ZecRailMode {
  return (raw ?? '').trim().toLowerCase() === 'custody' ? 'custody' : 'near'
}

/**
 * Confirmation tiers of the custody rail, by amount payable G in USD
 * (rozo-intents-api zec_custody_reserve: 3 confirmations from G >= $3,200,
 * intents #1126/#1127, founder 2026-11-18).
 */
export const ZEC_CUSTODY_CONFIRMATIONS = { under110: 1, from110: 2, from3200: 3 } as const

/** The deepest custody confirmation tier (what the router assumes before G is known). */
export const ZEC_CUSTODY_MAX_CONFIRMATIONS = Math.max(...Object.values(ZEC_CUSTODY_CONFIRMATIONS))

/** Custody quote lock, link safety margin and block target (rozo-intents-api shared/zec-custody.ts). */
export const ZEC_CUSTODY_QUOTE_LOCK_MIN = 30 // founder 2026-10-15 (was 10)
export const ZEC_CUSTODY_LINK_SAFETY_MARGIN_MIN = 10
export const ZEC_BLOCK_TARGET_SECONDS = 75

/**
 * ZEC def overrides when ZEC_RAIL = custody. G must stay strictly below
 * intents NATIVE_MAX_ORDER_USD_ZEC (ZEC_MAX_USD, under the 13,500 hard cap);
 * intents stays the final gate. Was 3499.99 before 2026-12-07, 11699.99 from
 * 2026-11-18, 3199.99 from 2026-11-14, 3499.99 from 2026-10-23, $1100 before 2026-10-21.
 * No arrival estimate: block times vary and the checkout must not promise one,
 * so sourceMeta omits eta_seconds for this rail.
 */
const ZEC_CUSTODY_OVERRIDE: Partial<NativeSourceDef> = {
  provider: 'rozo',
  maxUsd: ZEC_MAX_USD,
  etaSeconds: undefined,
  // Founder 2026-10-13: the deposit address is our own wallet, so the payer's
  // refund address is optional (late or short payments handled manually).
  refundAddressRequired: false,
}

/** The effective def for a chain under the given ZEC rail (only ZEC changes). */
export function nativeSourceDef(chainId: string, rail: ZecRailMode = 'near'): NativeSourceDef | undefined {
  const def = NATIVE_SOURCE_DEFS[chainId]
  if (!def) return undefined
  if (rail === 'custody' && def.symbol === 'ZEC') return { ...def, ...ZEC_CUSTODY_OVERRIDE }
  return def
}

/**
 * Every generally available native coin (beta coins excluded). Internal
 * rozotest_ invoices open this whole set; a beta coin still needs `?beta=`.
 */
export const ALL_NATIVE_SOURCES: ReadonlySet<string> = new Set(
  Object.entries(NATIVE_SOURCE_DEFS)
    .filter(([, d]) => !d.beta)
    .map(([chainId, d]) => nativeKey(chainId, d)),
)

/** Beta native coins: only reachable through NATIVE_SOURCES_BETA + `?beta=`. */
export const BETA_NATIVE_SOURCES: ReadonlySet<string> = new Set(
  Object.entries(NATIVE_SOURCE_DEFS)
    .filter(([, d]) => d.beta)
    .map(([chainId, d]) => nativeKey(chainId, d)),
)

/** Public Beta coins: beta coins open on every request while listed in NATIVE_SOURCES_BETA. */
export const PUBLIC_BETA_NATIVE_SOURCES: ReadonlySet<string> = new Set(
  Object.entries(NATIVE_SOURCE_DEFS)
    .filter(([, d]) => d.beta && d.publicBeta)
    .map(([chainId, d]) => nativeKey(chainId, d)),
)

/**
 * Parse the NATIVE_SOURCES var into "SYMBOL@chainId" keys we actually support.
 * Beta coins are dropped here: they open only per request (withBetaSources).
 */
export function parseNativeSources(raw: string | undefined): Set<string> {
  const out = new Set<string>()
  for (const part of (raw ?? '').split(',')) {
    const key = part.trim().toUpperCase()
    if (ALL_NATIVE_SOURCES.has(key)) out.add(key)
  }
  return out
}

/** Parse NATIVE_SOURCES_BETA ("ZEC@9133") into known beta keys (beta native coins and BETA_STABLE_SOURCES). */
export function parseBetaNativeSources(raw: string | undefined): Set<string> {
  const out = new Set<string>()
  for (const part of (raw ?? '').split(',')) {
    const key = part.trim().toUpperCase()
    if (BETA_NATIVE_SOURCES.has(key) || key in BETA_STABLE_SOURCES) out.add(key)
  }
  return out
}

/** Lowercased symbols named by a `?beta=` query param ("zec", "zec,foo"). */
export function betaParamSymbols(url: string | URL | null | undefined): Set<string> {
  const out = new Set<string>()
  if (!url) return out
  let parsed: URL
  try {
    parsed = typeof url === 'string' ? new URL(url) : url
  } catch {
    return out
  }
  for (const value of parsed.searchParams.getAll('beta')) {
    for (const part of value.split(',')) {
      const sym = part.trim().toLowerCase()
      if (sym) out.add(sym)
    }
  }
  return out
}

/**
 * `?beta=zec_shielded`: the caller wants the shielded-balance pay-in mode of
 * ZEC offered. It is a mode flag, not a coin: the coin itself still needs
 * `?beta=zec` (withBetaSources) and the custody rail (ZEC_RAIL).
 */
export const ZEC_SHIELDED_BETA = 'zec_shielded'

export function zecShieldedRequested(requestUrl: string | URL | null | undefined): boolean {
  return betaParamSymbols(requestUrl).has(ZEC_SHIELDED_BETA)
}

/** Shielded pay-in offered on this request: ZEC open, custody rail, and the mode flag present. */
export function zecShieldedAvailable(
  nativeAllowed: ReadonlySet<string>,
  zecRail: ZecRailMode,
  requestUrl: string | URL | null | undefined,
): boolean {
  return zecRail === 'custody' && nativeAllowed.has('ZEC@9133') && zecShieldedRequested(requestUrl)
}

/**
 * Per-invoice cap for a shielded ZEC order (ZEC_SHIELDED_MAX_USD, default
 * $3,500 from 2026-12-07, $1,200 before: founder 2026-11-02; keep equal to
 * intents app_config ZEC_SHIELD_CAPS.max_order_usd). The effective cap is
 * still the lower of this and the transparent ZEC cap (create-invoice).
 */
export const ZEC_SHIELDED_MAX_USD_DEFAULT = 3500
export function zecShieldedMaxUsd(raw: string | undefined): number {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : ZEC_SHIELDED_MAX_USD_DEFAULT
}

/**
 * The native set for one request: `base` plus each NATIVE_SOURCES_BETA coin
 * whose symbol the request named in `?beta=`, plus every listed Public Beta
 * coin (publicBeta) with or without the param. Nothing to add (no param, no
 * listed Public Beta coin) returns `base` unchanged.
 */
export function withBetaSources(
  base: ReadonlySet<string>,
  betaRaw: string | undefined,
  requestUrl: string | URL | null | undefined,
): ReadonlySet<string> {
  const asked = betaParamSymbols(requestUrl)
  const listed = parseBetaNativeSources(betaRaw)
  const publicKeys = [...listed].filter((key) => PUBLIC_BETA_NATIVE_SOURCES.has(key))
  if (asked.size === 0 && publicKeys.length === 0) return base
  const out = new Set(base)
  // Public Beta coins open with or without the param.
  for (const key of publicKeys) out.add(key)
  for (const key of listed) {
    // A beta stable source opens under its own param name (`?beta=celo`),
    // never under its token symbol (`?beta=usdt` would be ambiguous).
    const param = BETA_STABLE_SOURCES[key]?.param ?? key.split('@')[0].toLowerCase()
    if (asked.has(param)) out.add(key)
  }
  return out
}

/** Checkout metadata for an open native coin (see sourceMeta). */
export interface NativeSourceMeta {
  /** Omitted for the custody ZEC rail (no arrival estimate). */
  eta_seconds?: number
  refund_address_required: boolean
  beta: boolean
  /** The deposit address is valid for one payment only; never pay it twice. */
  address_single_use: boolean
  /**
   * Native XLM only: the order's receiverAddress may be the shared Stellar
   * hub, identified by the order's own receiverMemo. When the order carries a
   * memo the payer MUST send it (MEMO_TEXT); a payment without it is not
   * credited automatically.
   */
  memo_per_order?: true
  /** Custody ZEC only: confirmations required below $110 / from $110 / from $3,200 payable. */
  confirmations?: { under110: number; from110: number; from3200: number }
  /** Custody ZEC with `?beta=zec_shielded`: a shielded-balance pay-in may be requested (source.shielded=true). */
  shieldedAvailable?: true
  /** On-chain BTC only: confirmations before the order counts as paid (beta: the deepest tier, see confirmation_tiers). */
  required_confirmations?: number
  /** On-chain BTC only: per-invoice band for the limits mode, gross USD. */
  min_usd?: number
  max_usd?: number
  /** On-chain BTC, beta mode only: confirmations by order value (the order's own status block is authoritative). */
  confirmation_tiers?: ReadonlyArray<{ max_usd: number | null; inclusive: boolean; confirmations: number }>
}

/**
 * Per-coin checkout metadata for the native coins open on this request, keyed
 * "SYMBOL@chainId". Only coins that carry metadata (today: near-routed ZEC)
 * appear; supportedSources keeps its { chainId: string[] } shape.
 */
export function sourceMeta(
  nativeAllowed: ReadonlySet<string> = new Set(),
  zecRail: ZecRailMode = 'near',
  shieldedRequested = false,
  btcMaxRaw?: string,
  btcMode: BtcOnchainLimitsMode = 'test_only',
): Record<string, NativeSourceMeta> {
  const out: Record<string, NativeSourceMeta> = {}
  for (const chainId of Object.keys(NATIVE_SOURCE_DEFS)) {
    const d = nativeSourceDef(chainId, zecRail) as NativeSourceDef
    const key = nativeKey(chainId, d)
    if (!nativeAllowed.has(key)) continue
    if (d.etaSeconds === undefined && !d.refundAddressRequired && !d.beta) continue
    out[key] = {
      ...(d.provider === 'rozo' ? {} : { eta_seconds: d.etaSeconds ?? 0 }),
      refund_address_required: !!d.refundAddressRequired,
      beta: !!d.beta,
      // near 1Click deposit addresses are single-quote, single-use; custody
      // addresses are derived per order and watched for that order only.
      // Native XLM pays the shared Stellar hub: the address is reused, the
      // per-order memo is what identifies the payment (memo_per_order).
      address_single_use: !isStellarXlm(chainId, d.symbol) && (d.provider === 'near' || d.provider === 'rozo'),
      ...(isStellarXlm(chainId, d.symbol) ? { memo_per_order: true as const } : {}),
      ...(d.provider === 'rozo' && d.symbol === 'ZEC' ? { confirmations: { ...ZEC_CUSTODY_CONFIRMATIONS } } : {}),
      ...(d.provider === 'rozo' && d.symbol === 'ZEC' && shieldedRequested ? { shieldedAvailable: true as const } : {}),
      ...(isBtcOnchain(chainId, d.symbol)
        ? btcMode === 'beta'
          ? {
              required_confirmations: btcOnchainRequiredConfirmations('beta', Number.POSITIVE_INFINITY),
              min_usd: btcOnchainMinUsd('beta'),
              max_usd: btcOnchainMaxUsd(btcMaxRaw, 'beta'),
              confirmation_tiers: BTC_ONCHAIN_BETA_CONFIRMATION_TIERS,
            }
          : {
              required_confirmations: BTC_ONCHAIN_REQUIRED_CONFIRMATIONS,
              min_usd: BTC_ONCHAIN_MIN_USD,
              max_usd: btcOnchainMaxUsd(btcMaxRaw),
            }
        : {}),
    }
  }
  return out
}

/**
 * Per-chain USD order minimum for a native coin, mirrored from rozo-intents-api
 * `supabase/functions/shared/native-quote.ts` NATIVE_MIN_USD_DEFAULTS (read by
 * getNativeMinUsd, then nativeMinUsdFor in shared/native-payin-gates.ts).
 * Below it upstream rejects the order with `amountTooLow`. Upstream can raise
 * a chain through app_config NATIVE_MIN_USD_<chainId>; this Worker cannot see
 * that, so these are the built-in floors, and upstream stays the final gate.
 * Keep in sync when upstream changes. ZEC (near route) is priced by 1Click and
 * has no entry here.
 */
export const NATIVE_MIN_USD: Readonly<Record<string, number>> = {
  '1': 1, // Ethereum mainnet (gas-driven)
  '8453': 0.1,
  '42161': 0.1,
  '56': 0.1,
  '137': 0.1,
  '900': 1, // Solana (founder 2026-07-10)
  '9000': BTC_ONCHAIN_MIN_USD, // On-chain BTC test period (founder 2026-11-18)
  '1500': 0.1, // Native XLM (rozo-intents-api NATIVE_MIN_USD_DEFAULTS, design 20261108 section 2(b))
}

/**
 * Minimum order in USD for each native coin open on this request, shaped like
 * supportedSources: { "<chainId>": { "<SYMBOL>": minUsd } }. Additive, so
 * supportedSources keeps its shape for existing consumers. Coins without a
 * known minimum are left out.
 */
export function nativeMinUsd(
  nativeAllowed: ReadonlySet<string> = new Set(),
  btcMode: BtcOnchainLimitsMode = 'test_only',
): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {}
  for (const [chainId, def] of Object.entries(NATIVE_SOURCE_DEFS)) {
    if (!nativeAllowed.has(nativeKey(chainId, def))) continue
    const min = chainId === BTC_ONCHAIN_CHAIN_ID ? btcOnchainMinUsd(btcMode) : NATIVE_MIN_USD[chainId]
    if (typeof min !== 'number') continue
    out[chainId] = { ...(out[chainId] ?? {}), [def.symbol]: min }
  }
  return out
}

export function nativeSourceFor(
  chainId: string,
  tokenSymbol: string,
  allowed: ReadonlySet<string>,
): NativeSourceDef | null {
  const def = NATIVE_SOURCE_DEFS[chainId]
  if (!def || def.symbol !== tokenSymbol.toUpperCase()) return null
  return allowed.has(`${def.symbol}@${chainId}`) ? def : null
}

/**
 * Supported (chainId -> tokenSymbols) for a request: the stablecoin table plus
 * whichever native coins are open (NATIVE_SOURCES, or all of them for an
 * internal test invoice). The checkout renders its coin list from this.
 */
export function supportedSources(
  stable: Record<string, readonly string[]>,
  nativeAllowed: ReadonlySet<string> = new Set(),
): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const [chainId, tokens] of Object.entries(stable)) out[chainId] = [...tokens]
  for (const [key, d] of Object.entries(BETA_STABLE_SOURCES)) {
    if (!nativeAllowed.has(key)) continue
    const cur = out[d.chainId] ?? []
    if (!cur.includes(d.token)) out[d.chainId] = [...cur, d.token]
  }
  for (const [chainId, def] of Object.entries(NATIVE_SOURCE_DEFS)) {
    if (!nativeAllowed.has(`${def.symbol}@${chainId}`)) continue
    out[chainId] = [...(out[chainId] ?? []), def.symbol]
  }
  return out
}

export function isNativeSymbol(chainId: string, tokenSymbol: string): boolean {
  const def = NATIVE_SOURCE_DEFS[chainId]
  return !!def && def.symbol === tokenSymbol.toUpperCase()
}

/** Upper bound on callerPays for a native source: ORDER_CAP_USD incl. fee
 *  (intents NATIVE_MAX_ORDER_USD_merchant_openrouter under the
 *  MAX_NATIVE_PAYIN_USD 13,500 hard cap), unless the NATIVE_MAX_USD env var
 *  sets another value. Coins with their own lower maxUsd (POL, BTC) keep
 *  it through nativeMaxUsdFor; ZEC is governed by ZEC_MAX_USD alone. Was
 *  $12,750 from 2026-11-18, $3,500 from 2026-10-23, $3,200 from 2026-10-20,
 *  $2,000 before. */
export function nativeMaxUsd(raw: string | undefined): number {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : ORDER_CAP_USD
}

/**
 * Cap for one native coin: the lower of its own maxUsd and NATIVE_MAX_USD.
 * ZEC is the exception: its cap is its own maxUsd (ZEC_MAX_USD) on both
 * rails, and NATIVE_MAX_USD neither raises nor lowers it. The OpenRouter-only
 * pilot coins (LTC, DOGE, BCH) are the same: exactly NEAR_PILOT_MAX_USD.
 */
export function nativeMaxUsdFor(chainId: string, raw: string | undefined, zecRail: ZecRailMode = 'near'): number {
  const def = nativeSourceDef(chainId, zecRail)
  const own = def?.maxUsd
  if ((def?.symbol === 'ZEC' || def?.openRouterOnly) && typeof own === 'number' && own > 0) return own
  const global = nativeMaxUsd(raw)
  return typeof own === 'number' && own > 0 ? Math.min(own, global) : global
}

/**
 * Stablecoin per-order cap for the sources whose payins return to the Base
 * hub automatically (founder 2026-12-07 "提额 10700", about a 10,000-credit
 * invoice: invoice 10,500, callerPays 10,605 with the 1% fee). On the invoice
 * amount, like every non-native cap (SOURCE_ORDER_CAP_USD).
 */
export const STABLE_ORDER_CAP_USD = 10700

/**
 * Per-order cap in USD for a NON-native source, keyed "TOKEN@chainId"
 * (stablecoins, "BTC@lightning"). Compared to the Coinbase invoice amount,
 * the same quantity the funder ceiling has always used for these sources, so
 * an order whose invoice is within the cap but whose callerPays is a fee
 * above it stays accepted. Any source not listed here gets ORDER_CAP_USD:
 * Stellar USDC, Celo, Arc, Lightning, and TRON / TON USDT (alpha route) stay
 * at 3,500.
 */
export const SOURCE_ORDER_CAP_USD: Readonly<Record<string, number>> = {
  'USDC@8453': STABLE_ORDER_CAP_USD, // Base
  'USDC@1': STABLE_ORDER_CAP_USD, // Ethereum
  'USDT@1': STABLE_ORDER_CAP_USD,
  'USDC@42161': STABLE_ORDER_CAP_USD, // Arbitrum
  'USDT@42161': STABLE_ORDER_CAP_USD,
  'USDC@137': STABLE_ORDER_CAP_USD, // Polygon
  'USDT@137': STABLE_ORDER_CAP_USD,
  'USDC@56': STABLE_ORDER_CAP_USD, // BSC
  'USDT@56': STABLE_ORDER_CAP_USD,
  'USDC@900': STABLE_ORDER_CAP_USD, // Solana
  'USDT@900': STABLE_ORDER_CAP_USD,
}

/**
 * True only for a source whose cap is STABLE_ORDER_CAP_USD (the auto-return
 * stablecoins above). Missing or unknown chain / token is false. The funder
 * ceiling for a Coinbase invoice is STABLE_ORDER_CAP_USD only for these
 * (funder-address.ts funderOrderCapAtomic), so a Stellar, TRON, TON,
 * Lightning or native order can never be signed above FUNDER_COINBASE_ORDER_CAP_USD
 * even if it reached settlement with a larger invoice (e.g. an order rotated
 * to another source directly through intents). Keep equal to the signer's
 * AUTO_RETURN_STABLE_SOURCES (shawn-local-skills tier-signer refs.mjs and
 * pay-invoice order-destination.ts).
 */
export function isAutoReturnStableSource(chainId: unknown, tokenSymbol: unknown): boolean {
  if (chainId === undefined || chainId === null || typeof tokenSymbol !== 'string') return false
  return SOURCE_ORDER_CAP_USD[`${tokenSymbol.toUpperCase()}@${String(chainId)}`] === STABLE_ORDER_CAP_USD
}

/**
 * The customer-side per-order cap for ANY payment source, in USD.
 *   - native coin (ETH, BNB, POL, SOL, ZEC, on-chain BTC): nativeMaxUsdFor, on
 *     callerPays (fee included). On-chain BTC and shielded ZEC are further
 *     lowered by their own bands in create-invoice (btcOnchainMaxUsd,
 *     zecShieldedMaxUsd).
 *   - anything else (stablecoins on every chain, Lightning, and TRON / TON
 *     where a route asks): SOURCE_ORDER_CAP_USD, else ORDER_CAP_USD, on the
 *     invoice amount.
 * This is what keeps every source at its own limit now that the Coinbase
 * funder ceiling (FUNDER_COINBASE_ORDER_CAP_USD) is above ORDER_CAP_USD.
 */
export function orderCapUsdFor(
  chainId: string,
  tokenSymbol: string,
  rawNativeMax?: string,
  zecRail: ZecRailMode = 'near',
): number {
  if (isNativeSymbol(chainId, tokenSymbol)) return nativeMaxUsdFor(chainId, rawNativeMax, zecRail)
  return SOURCE_ORDER_CAP_USD[`${String(tokenSymbol).toUpperCase()}@${chainId}`] ?? ORDER_CAP_USD
}

/**
 * Maximum callerPays in USD per open native coin ({ chainId: { SYMBOL: usd } }),
 * the same caps create-invoice enforces before create: nativeMaxUsdFor, and for
 * on-chain BTC the lower btcOnchainMaxUsd of the limits mode. Transparent ZEC
 * only (a shielded order is further capped by ZEC_SHIELDED_MAX_USD).
 * rozo-intents-api stays the final gate.
 */
export function nativeMaxUsdBySource(
  nativeAllowed: ReadonlySet<string>,
  rawNativeMax: string | undefined,
  zecRail: ZecRailMode = 'near',
  btcMaxRaw?: string,
  btcMode: BtcOnchainLimitsMode = 'test_only',
): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {}
  for (const [chainId, def] of Object.entries(NATIVE_SOURCE_DEFS)) {
    if (!nativeAllowed.has(nativeKey(chainId, def))) continue
    const cap = nativeMaxUsdFor(chainId, rawNativeMax, zecRail)
    const max = isBtcOnchain(chainId, def.symbol) ? Math.min(cap, btcOnchainMaxUsd(btcMaxRaw, btcMode)) : cap
    out[chainId] = { ...(out[chainId] ?? {}), [def.symbol]: max }
  }
  return out
}

/** True for a native coin that needs a payer refund address (ZEC). */
export function nativeRequiresRefundAddress(chainId: string, tokenSymbol: string): boolean {
  const def = NATIVE_SOURCE_DEFS[chainId]
  return !!def && def.symbol === tokenSymbol.toUpperCase() && !!def.refundAddressRequired
}

/**
 * Whether the payer MUST send `refund_address` on this rail. A refund-address
 * coin (nativeRequiresRefundAddress, i.e. ZEC) needs it on the near rail but
 * not on the custody rail, where it is optional (still validated if given).
 */
export function nativeRefundAddressMandatory(
  chainId: string,
  tokenSymbol: string,
  rail: ZecRailMode = 'near',
): boolean {
  if (!nativeRequiresRefundAddress(chainId, tokenSymbol)) return false
  return !!nativeSourceDef(chainId, rail)?.refundAddressRequired
}

// ── Internal test payment id ────────────────────────────────────────────────
//
// rozotest_<cents>_<nonce>_<sig>: an invoice that exists only here, so native
// checkout can be exercised end to end with a few cents. The order is created
// exactly like a real Coinbase one (merchant_openrouter, exactOut to the
// settlement wallet); only the final Coinbase payment is skipped by the
// webhook. sig = first 16 hex of HMAC-SHA256(ROZO_TEST_LINK_SECRET,
// "<cents>.<nonce>"), so only holders of the secret can mint one. Unset
// secret = test ids are rejected.

export const TEST_PAYMENT_ID_PREFIX = 'rozotest_'
export const TEST_MAX_CENTS = 2000 // $20
const TEST_ID_RE = /^rozotest_(\d{1,5})_([a-z0-9]{6,32})_([0-9a-f]{16})$/

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message))
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export function isTestPaymentId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.startsWith(TEST_PAYMENT_ID_PREFIX)
}

/**
 * Fund-safety tripwire. Broader than isTestPaymentId on purpose: any id that
 * carries the test prefix anywhere (any case, behind a contract-variant
 * suffix, URL-encoded) is treated as a test id by the money paths, which
 * refuse it outright. A test order must never reach the funder or Coinbase.
 */
export function containsTestPaymentId(id: string | null | undefined): boolean {
  if (typeof id !== 'string') return false
  let decoded = id
  try {
    decoded = decodeURIComponent(id)
  } catch {
    // keep the raw form
  }
  return /rozotest_/i.test(id) || /rozotest_/i.test(decoded)
}

export class TestInvoiceFundGuardError extends Error {
  constructor(where: string) {
    super(`refused: test payment id reached ${where}; test orders are never paid on the merchant side`)
    this.name = 'TestInvoiceFundGuardError'
  }
}

export async function signTestPaymentId(secret: string, cents: number, nonce: string): Promise<string> {
  if (!Number.isInteger(cents) || cents < 1 || cents > TEST_MAX_CENTS) throw new Error('cents out of range')
  if (!/^[a-z0-9]{6,32}$/.test(nonce)) throw new Error('bad nonce')
  const sig = (await hmacHex(secret, `${cents}.${nonce}`)).slice(0, 16)
  return `${TEST_PAYMENT_ID_PREFIX}${cents}_${nonce}_${sig}`
}

/** Returns the invoice amount in cents for a validly signed test id, else null. */
export async function verifyTestPaymentId(secret: string | undefined, id: string): Promise<number | null> {
  if (!secret) return null
  const m = TEST_ID_RE.exec(id)
  if (!m) return null
  const cents = Number(m[1])
  if (!Number.isInteger(cents) || cents < 1 || cents > TEST_MAX_CENTS) return null
  const expected = (await hmacHex(secret, `${cents}.${m[2]}`)).slice(0, 16)
  // Constant-time compare over fixed-length hex.
  let diff = 0
  for (let i = 0; i < 16; i++) diff |= expected.charCodeAt(i) ^ m[3].charCodeAt(i)
  return diff === 0 ? cents : null
}

// XMR Beta acceptance test (founder 2026-12-13): one internal test invoice of
// exactly 30.00 USD, the XMR minimum (xmr-beta-pricing.ts). Same id format and
// secret as above; only the XMR route (xmr-beta.ts, and create-invoice when
// that route calls it) accepts this amount. Every other path keeps
// TEST_MAX_CENTS, so an id of this amount is refused there.
export const XMR_TEST_INVOICE_CENTS = 3000

/** Cents (always XMR_TEST_INVOICE_CENTS) for a validly signed XMR test id, else null. */
export async function verifyXmrTestPaymentId(secret: string | undefined, id: string): Promise<number | null> {
  if (!secret) return null
  const m = TEST_ID_RE.exec(id)
  // Canonical amount spelling only (no leading zeros), so one signed id is one link.
  if (!m || m[1] !== String(XMR_TEST_INVOICE_CENTS)) return null
  const expected = (await hmacHex(secret, `${XMR_TEST_INVOICE_CENTS}.${m[2]}`)).slice(0, 16)
  let diff = 0
  for (let i = 0; i < 16; i++) diff |= expected.charCodeAt(i) ^ m[3].charCodeAt(i)
  return diff === 0 ? XMR_TEST_INVOICE_CENTS : null
}

/**
 * Webhook side: the invoice cents of a test id whose amount only the XMR
 * route accepts (above TEST_MAX_CENTS), else null. No signature check: the
 * order was created only after one, and this only adds a hold.
 */
export function xmrTestInvoiceCentsOf(id: string | null | undefined): number | null {
  if (typeof id !== 'string') return null
  const m = TEST_ID_RE.exec(id)
  const cents = m ? Number(m[1]) : NaN
  return Number.isInteger(cents) && cents > TEST_MAX_CENTS ? cents : null
}

export const TEST_MERCHANT_NAME = 'Rozo Test Invoice'

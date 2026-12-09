/**
 * XMR Beta: the two third-party swap providers (Wagyu, ChangeNOW) and the
 * Kraken reference price. Server side only.
 *
 * Contracts (verified with live READ-ONLY calls on 2026-12-09; create paths
 * are exercised only against mocks):
 *
 * Wagyu (https://api.wagyu.xyz, public, no key):
 *   POST /v2/swaps/quote {fromChainId:0, fromToken:"XMR", toChainId, toToken,
 *     fromAmount:<piconero string>} -> {toAmount:<USDC atomic string>,
 *     fromAmountUsd:"103.97", feeFraction:0, minDepositUsd:25, toSymbol:"USDC"}.
 *     A below-minimum quote still answers 200; compare fromAmountUsd yourself.
 *   POST /v2/swaps (+ toAddress, refundAddress) -> {orderId, sessionId,
 *     depositAddress, depositAmount, depositChainId, depositTokenSymbol,
 *     toChainId, toToken, toAddress, expiresAt, status}. Creates a REAL order,
 *     has no idempotency key and must never be retried automatically.
 *   GET /v2/swaps/{id} with X-Session-ID (the owner credential, server only).
 *
 * ChangeNOW (https://api.changenow.io/v2, header x-changenow-api-key):
 *   GET /exchange/estimated-amount?fromCurrency=xmr&fromNetwork=xmr&
 *     toCurrency=usdc&toNetwork=base|arbitrum&fromAmount=<xmr>&flow=standard&
 *     type=direct -> {toAmount:<number>, depositFee, withdrawalFee, rateId:null,
 *     validUntil:null}. toAmount is already net of both fee fields (floating,
 *     all-in). Errors: 400 {error:"deposit_too_small"|"pair_is_inactive"|...}.
 *   GET /exchange/min-amount?... -> {minAmount:<xmr number>}
 *   POST /exchange {fromCurrency, fromNetwork, toCurrency, toNetwork,
 *     fromAmount, address, refundAddress, flow:"standard", type:"direct"}
 *     -> {id, payinAddress, payinExtraId?, payoutAddress, fromAmount, toAmount,
 *     toCurrency, toNetwork, ...}. Creates a REAL exchange.
 *   GET /exchange/by-id?id= -> {status: new|waiting|confirming|exchanging|
 *     sending|finished|failed|refunded|verifying, amountFrom, amountTo,
 *     payinHash, payoutHash, refundHash, ...}
 *   Native USDC tickers (from /exchange/currencies): usdc/base
 *   (0x833589fC...2913) and usdc/arbitrum (0xaf88d065...5831). Never
 *   arbusdce (USDC.e).
 *
 * Kraken: GET /0/public/Ticker?pair=XMRUSD -> result.<key>.b[0] (best bid).
 *
 * No secret, full payment link or provider credential is ever logged.
 */

import {
  XMR_USDC_BY_CHAIN,
  formatXmr,
  isMoneroMainnetAddress,
  parsePriceE8,
  parseUsdcDown,
  parseXmrAtomic,
  type ProviderQuote,
  type XmrChainId,
  type XmrProvider,
} from './xmr-beta-pricing'

export const WAGYU_BASE = 'https://api.wagyu.xyz'
export const CHANGENOW_BASE = 'https://api.changenow.io/v2'
export const KRAKEN_TICKER_URL = 'https://api.kraken.com/0/public/Ticker?pair=XMRUSD'

const QUOTE_TIMEOUT_MS = 6_000
const READ_TIMEOUT_MS = 6_000
// One create call. Long enough for a slow provider; a timeout is an UNKNOWN
// outcome (the order may exist) and is never retried.
const CREATE_TIMEOUT_MS = 20_000
const PRICE_TIMEOUT_MS = 4_000

export const CHANGENOW_NETWORK: Readonly<Record<XmrChainId, string>> = Object.freeze({
  8453: 'base',
  42161: 'arbitrum',
})

export interface ProviderEnv {
  CHANGENOWAPI_KEY?: string
}

async function readJson(r: Response): Promise<any | undefined> {
  try {
    return await r.json()
  } catch {
    return undefined
  }
}

function errName(e: unknown): string {
  return e instanceof Error ? e.name : 'error'
}

// ── Reference price ──────────────────────────────────────────────────────────

/** Kraken XMR/USD best bid as an 8-decimal integer, or null (fail closed upstream). */
export async function fetchKrakenXmrBidE8(): Promise<bigint | null> {
  try {
    const r = await fetch(KRAKEN_TICKER_URL, { signal: AbortSignal.timeout(PRICE_TIMEOUT_MS) })
    if (!r.ok) return null
    const body = await readJson(r)
    if (!body || (Array.isArray(body.error) && body.error.length > 0)) return null
    const result = body.result && typeof body.result === 'object' ? body.result : null
    if (!result) return null
    const key = Object.keys(result)[0]
    const bid = key ? result[key]?.b?.[0] : null
    return parsePriceE8(bid)
  } catch {
    return null
  }
}

// ── Quotes ───────────────────────────────────────────────────────────────────

function unavailable(provider: XmrProvider, chainId: XmrChainId, error: string): ProviderQuote {
  return {
    provider,
    chainId,
    available: false,
    estUsdcAtomic: null,
    belowMinimum: false,
    minimum: null,
    providerValuationCents: null,
    explicitFeeRate: null,
    feeFields: null,
    validUntil: null,
    error,
  }
}

function usdToCents(raw: unknown): bigint | null {
  const a = parseUsdcDown(typeof raw === 'number' ? raw : typeof raw === 'string' ? raw : null)
  return a === null ? null : a / 10_000n
}

export async function quoteWagyu(xmrAtomic: bigint, chainId: XmrChainId): Promise<ProviderQuote> {
  const toToken = XMR_USDC_BY_CHAIN[chainId]
  let r: Response
  try {
    r = await fetch(`${WAGYU_BASE}/v2/swaps/quote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fromChainId: 0, fromToken: 'XMR', toChainId: chainId, toToken, fromAmount: xmrAtomic.toString() }),
      signal: AbortSignal.timeout(QUOTE_TIMEOUT_MS),
    })
  } catch (e) {
    return unavailable('wagyu', chainId, `network_${errName(e)}`)
  }
  const body = await readJson(r)
  if (!r.ok || !body || typeof body !== 'object') {
    const code = typeof body?.code === 'string' ? body.code : typeof body?.error === 'string' ? body.error : ''
    return unavailable('wagyu', chainId, `http_${r.status}${code ? `_${code}`.slice(0, 48) : ''}`)
  }
  if (body.toSymbol !== 'USDC' || body.isXmrInput !== true || String(body.fromAmount) !== xmrAtomic.toString()) {
    return unavailable('wagyu', chainId, 'unexpected_quote_shape')
  }
  const toAmount = typeof body.toAmount === 'string' && /^\d+$/.test(body.toAmount) ? BigInt(body.toAmount) : null
  if (toAmount === null) return unavailable('wagyu', chainId, 'unexpected_quote_shape')
  const valuation = usdToCents(body.fromAmountUsd)
  const minUsd = typeof body.minDepositUsd === 'number' && Number.isFinite(body.minDepositUsd) ? body.minDepositUsd : null
  const minCents = minUsd === null ? null : BigInt(Math.ceil(minUsd * 100))
  const feeFraction = typeof body.feeFraction === 'number' && Number.isFinite(body.feeFraction) ? body.feeFraction : null
  return {
    provider: 'wagyu',
    chainId,
    available: true,
    estUsdcAtomic: toAmount,
    // Unknown valuation or minimum: treat as below the minimum (fail closed).
    belowMinimum: valuation === null || minCents === null || valuation < minCents,
    minimum: minUsd === null ? null : `${minUsd} USD`,
    providerValuationCents: valuation,
    explicitFeeRate: feeFraction !== null && feeFraction > 0 ? feeFraction : null,
    feeFields: { feeFraction, integratorFee: body.integratorFee ?? null, feeBreakdown: body.feeBreakdown ?? null },
    validUntil: null,
    error: null,
  }
}

interface MinCacheEntry { at: number; minAtomic: bigint | null }
const changenowMinCache = new Map<XmrChainId, MinCacheEntry>()
const CHANGENOW_MIN_TTL_MS = 5 * 60_000

/** Test hook. */
export function resetXmrProviderCaches(): void {
  changenowMinCache.clear()
}

async function changenowMinAtomic(env: ProviderEnv, chainId: XmrChainId): Promise<bigint | null> {
  const cached = changenowMinCache.get(chainId)
  if (cached && Date.now() - cached.at < CHANGENOW_MIN_TTL_MS) return cached.minAtomic
  const qs = new URLSearchParams({
    fromCurrency: 'xmr', toCurrency: 'usdc', fromNetwork: 'xmr', toNetwork: CHANGENOW_NETWORK[chainId], flow: 'standard',
  })
  try {
    const r = await fetch(`${CHANGENOW_BASE}/exchange/min-amount?${qs}`, {
      headers: { 'x-changenow-api-key': env.CHANGENOWAPI_KEY ?? '' },
      signal: AbortSignal.timeout(QUOTE_TIMEOUT_MS),
    })
    const body = r.ok ? await readJson(r) : undefined
    const min = body ? parseXmrAtomic(body.minAmount) : null
    if (min !== null) changenowMinCache.set(chainId, { at: Date.now(), minAtomic: min })
    return min
  } catch {
    return null
  }
}

export async function quoteChangeNow(env: ProviderEnv, xmrAtomic: bigint, chainId: XmrChainId): Promise<ProviderQuote> {
  if (!env.CHANGENOWAPI_KEY) return unavailable('changenow', chainId, 'not_configured')
  const network = CHANGENOW_NETWORK[chainId]
  const qs = new URLSearchParams({
    fromCurrency: 'xmr', toCurrency: 'usdc', fromNetwork: 'xmr', toNetwork: network,
    fromAmount: formatXmr(xmrAtomic), flow: 'standard', type: 'direct',
  })
  const minP = changenowMinAtomic(env, chainId)
  let r: Response
  try {
    r = await fetch(`${CHANGENOW_BASE}/exchange/estimated-amount?${qs}`, {
      headers: { 'x-changenow-api-key': env.CHANGENOWAPI_KEY },
      signal: AbortSignal.timeout(QUOTE_TIMEOUT_MS),
    })
  } catch (e) {
    return unavailable('changenow', chainId, `network_${errName(e)}`)
  }
  const body = await readJson(r)
  const minAtomic = await minP
  if (!r.ok || !body || typeof body !== 'object') {
    const code = typeof body?.error === 'string' ? body.error.slice(0, 48) : ''
    const q = unavailable('changenow', chainId, `http_${r.status}${code ? `_${code}` : ''}`)
    if (code === 'deposit_too_small') {
      q.belowMinimum = true
      q.minimum = minAtomic === null ? null : `${formatXmr(minAtomic)} XMR`
    }
    return q
  }
  const sameAmount = parseXmrAtomic(body.fromAmount) === xmrAtomic
  if (body.toCurrency !== 'usdc' || body.toNetwork !== network || body.fromCurrency !== 'xmr' || !sameAmount) {
    return unavailable('changenow', chainId, 'unexpected_quote_shape')
  }
  const est = parseUsdcDown(body.toAmount)
  if (est === null) return unavailable('changenow', chainId, 'unexpected_quote_shape')
  return {
    provider: 'changenow',
    chainId,
    available: true,
    estUsdcAtomic: est,
    // Unknown minimum: fail closed.
    belowMinimum: minAtomic === null || xmrAtomic < minAtomic,
    minimum: minAtomic === null ? null : `${formatXmr(minAtomic)} XMR`,
    providerValuationCents: null,
    // ChangeNOW states fee AMOUNTS (deposit in XMR, withdrawal in USDC), not a
    // rate, and toAmount is already net of them: a floating all-in estimate.
    explicitFeeRate: null,
    feeFields: { depositFee: body.depositFee ?? null, withdrawalFee: body.withdrawalFee ?? null, flow: body.flow ?? null },
    validUntil: typeof body.validUntil === 'string' ? body.validUntil : null,
    error: null,
  }
}

export async function quoteProvider(env: ProviderEnv, provider: XmrProvider, xmrAtomic: bigint, chainId: XmrChainId): Promise<ProviderQuote> {
  try {
    return provider === 'wagyu' ? await quoteWagyu(xmrAtomic, chainId) : await quoteChangeNow(env, xmrAtomic, chainId)
  } catch (e) {
    return unavailable(provider, chainId, `exception_${errName(e)}`)
  }
}

// ── Create (never retried) ──────────────────────────────────────────────────

export interface CreateRequest {
  provider: XmrProvider
  chainId: XmrChainId
  xmrAtomic: bigint
  toAddress: string
  /**
   * The user's XMR refund address, or null when the user gave none. Null is
   * accepted only by providers in PROVIDERS_ALLOWING_NO_REFUND_ADDRESS; a
   * Rozo address is never substituted.
   */
  refundAddress: string | null
}

/**
 * Providers that verifiably accept a create with no refund address for an
 * XMR deposit (evidence checked 2026-12-09, no create call made):
 *   - Wagyu: OpenAPI (api.wagyu.xyz/v2/openapi.json) lists only fromChainId,
 *     toChainId, fromToken, toToken, fromAmount as required for POST
 *     /v2/swaps; docs.wagyu.xyz/deposits.md ("Refund addresses") names "a
 *     Monero deposit created without one" as a supported case, which then
 *     asks for one later (customerState action_required / refund_address,
 *     PUT /v2/orders/{id}/refund-address with the owner session).
 * ChangeNOW is NOT listed: its v2 docs give no requiredness for the field
 * (only an example that omits it and a response note "if you specified
 * it"), which is not proof that an XMR deposit can be created without it.
 */
export const PROVIDERS_ALLOWING_NO_REFUND_ADDRESS: readonly XmrProvider[] = ['wagyu']

export interface CreatedSwap {
  providerOrderId: string
  /** Wagyu sessionId. Server only, never returned to a client. */
  credential: string | null
  depositAddress: string
  extraId: string | null
  /** Provider expiry, when the provider states one. */
  expiresAt: string | null
  estimatedUsdcAtomic: bigint | null
}

export type CreateOutcome =
  | { kind: 'created'; swap: CreatedSwap }
  /** The provider definitely refused (4xx): no order exists. */
  | { kind: 'rejected'; status: number; code: string }
  /** Timeout, network error, 5xx or an unreadable success: the order MAY exist. */
  | { kind: 'unknown'; detail: string }
  /** The provider created something that does not match the request. Never shown. */
  | { kind: 'mismatch'; detail: string; providerOrderId: string | null }

function sameAddress(a: unknown, b: string): boolean {
  return typeof a === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase()
}

/** Wagyu create response checks (pure, exported for tests). */
export function verifyWagyuCreate(body: any, req: CreateRequest): CreateOutcome {
  const id = typeof body?.orderId === 'string' && /^[A-Za-z0-9:_-]{1,128}$/.test(body.orderId) ? body.orderId : null
  if (!id) return { kind: 'unknown', detail: 'wagyu_create_unreadable' }
  const session = typeof body.sessionId === 'string' && /^[0-9a-f-]{16,64}$/.test(body.sessionId) ? body.sessionId : null
  const problems: string[] = []
  if (!session) problems.push('session')
  if (!sameAddress(body.toAddress, req.toAddress)) problems.push('to_address')
  if (Number(body.toChainId) !== req.chainId) problems.push('to_chain')
  if (!sameAddress(body.toToken, XMR_USDC_BY_CHAIN[req.chainId])) problems.push('to_token')
  if (Number(body.depositChainId) !== 0 || String(body.depositTokenSymbol ?? '').toUpperCase() !== 'XMR') problems.push('deposit_asset')
  if (String(body.depositAmount ?? '') !== req.xmrAtomic.toString()) problems.push('deposit_amount')
  if (!isMoneroMainnetAddress(body.depositAddress)) problems.push('deposit_address')
  if (Array.isArray(body.payees) && body.payees.length > 1) problems.push('payees')
  if (problems.length) return { kind: 'mismatch', detail: `wagyu_${problems.join(',')}`, providerOrderId: id }
  const est = typeof body.expectedOutput === 'string' && /^\d+$/.test(body.expectedOutput) ? BigInt(body.expectedOutput) : null
  return {
    kind: 'created',
    swap: {
      providerOrderId: id,
      credential: session,
      depositAddress: String(body.depositAddress).trim(),
      extraId: null,
      expiresAt: typeof body.expiresAt === 'string' && Number.isFinite(Date.parse(body.expiresAt)) ? body.expiresAt : null,
      estimatedUsdcAtomic: est,
    },
  }
}

/** ChangeNOW create response checks (pure, exported for tests). */
export function verifyChangeNowCreate(body: any, req: CreateRequest): CreateOutcome {
  const id = typeof body?.id === 'string' && /^[A-Za-z0-9]{6,64}$/.test(body.id) ? body.id : null
  if (!id) return { kind: 'unknown', detail: 'changenow_create_unreadable' }
  const problems: string[] = []
  if (!sameAddress(body.payoutAddress, req.toAddress)) problems.push('to_address')
  if (body.toCurrency !== 'usdc' || body.toNetwork !== CHANGENOW_NETWORK[req.chainId]) problems.push('to_asset')
  if (body.fromCurrency !== 'xmr' || (body.fromNetwork !== undefined && body.fromNetwork !== 'xmr')) problems.push('deposit_asset')
  if (parseXmrAtomic(body.fromAmount) !== req.xmrAtomic) problems.push('deposit_amount')
  if (!isMoneroMainnetAddress(body.payinAddress)) problems.push('deposit_address')
  if (body.flow !== undefined && body.flow !== 'standard') problems.push('flow')
  if (problems.length) return { kind: 'mismatch', detail: `changenow_${problems.join(',')}`, providerOrderId: id }
  const extra = typeof body.payinExtraId === 'string' && body.payinExtraId.trim() ? body.payinExtraId.trim() : null
  return {
    kind: 'created',
    swap: {
      providerOrderId: id,
      credential: null,
      depositAddress: String(body.payinAddress).trim(),
      extraId: extra,
      expiresAt: typeof body.validUntil === 'string' && Number.isFinite(Date.parse(body.validUntil)) ? body.validUntil : null,
      estimatedUsdcAtomic: parseUsdcDown(body.toAmount),
    },
  }
}

/**
 * ONE create call. Never retried here or by any caller: a timeout or 5xx is
 * reported as `unknown` (the provider may have created an order whose
 * deposit address was never shown, so nothing can be paid into it).
 */
export async function createSwap(env: ProviderEnv, req: CreateRequest, signal?: AbortSignal): Promise<CreateOutcome> {
  // The caller's fenced deadline when given (xmr-beta-store.ts), else our own.
  const deadline = () => signal ?? AbortSignal.timeout(CREATE_TIMEOUT_MS)
  // Defensive: never send a create without a refund address to a provider
  // not proven to accept it (routing already excludes it).
  if (req.refundAddress === null && !PROVIDERS_ALLOWING_NO_REFUND_ADDRESS.includes(req.provider)) {
    return { kind: 'rejected', status: 0, code: 'refund_address_required' }
  }
  let r: Response
  try {
    if (req.provider === 'wagyu') {
      r = await fetch(`${WAGYU_BASE}/v2/swaps`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          fromChainId: 0,
          fromToken: 'XMR',
          toChainId: req.chainId,
          toToken: XMR_USDC_BY_CHAIN[req.chainId],
          fromAmount: req.xmrAtomic.toString(),
          toAddress: req.toAddress,
          ...(req.refundAddress !== null ? { refundAddress: req.refundAddress } : {}),
        }),
        signal: deadline(),
      })
    } else {
      if (!env.CHANGENOWAPI_KEY) return { kind: 'rejected', status: 0, code: 'not_configured' }
      r = await fetch(`${CHANGENOW_BASE}/exchange`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-changenow-api-key': env.CHANGENOWAPI_KEY },
        body: JSON.stringify({
          fromCurrency: 'xmr',
          fromNetwork: 'xmr',
          toCurrency: 'usdc',
          toNetwork: CHANGENOW_NETWORK[req.chainId],
          fromAmount: formatXmr(req.xmrAtomic),
          address: req.toAddress,
          refundAddress: req.refundAddress,
          flow: 'standard',
          type: 'direct',
        }),
        signal: deadline(),
      })
    }
  } catch (e) {
    return { kind: 'unknown', detail: `${req.provider}_network_${errName(e)}` }
  }
  const body = await readJson(r)
  if (r.status >= 500 || r.status === 408) return { kind: 'unknown', detail: `${req.provider}_http_${r.status}` }
  if (!r.ok) {
    const code = typeof body?.code === 'string' ? body.code : typeof body?.error === 'string' ? body.error : 'refused'
    return { kind: 'rejected', status: r.status, code: code.slice(0, 64) }
  }
  if (!body || typeof body !== 'object') return { kind: 'unknown', detail: `${req.provider}_create_unreadable` }
  return req.provider === 'wagyu' ? verifyWagyuCreate(body, req) : verifyChangeNowCreate(body, req)
}

// ── Order reads ──────────────────────────────────────────────────────────────

export interface ProviderOrderView {
  /** Provider's own status string. */
  providerState: string
  /** Normalized state from the provider's view alone (Rozo overlays it). */
  state:
    | 'awaiting_deposit'
    | 'deposit_detected'
    | 'swapping'
    | 'usdc_sent'
    | 'underpaid'
    | 'review'
    | 'refunding'
    | 'refunded'
    | 'expired'
    | 'failed'
  /** Final for the provider: no further USDC will be sent for this order. */
  final: boolean
  xmrReceived: string | null
  confirmations: number | null
  requiredConfirmations: number | null
  usdcSent: string | null
  payoutTxHash: string | null
  refund: { state: string; txHash: string | null } | null
}

function usdc6ToDecimal(atomic: string | null | undefined): string | null {
  if (typeof atomic !== 'string' || !/^\d+$/.test(atomic)) return null
  const a = BigInt(atomic)
  return `${a / 1_000_000n}.${(a % 1_000_000n).toString().padStart(6, '0')}`
}

/** Wagyu order read to a view (pure, exported for tests). */
export function wagyuView(o: any, chainId: XmrChainId): ProviderOrderView {
  const status = String(o?.status ?? 'unknown')
  const kind = String(o?.customerState?.kind ?? '')
  const reason = String(o?.customerState?.reason ?? o?.customerState?.code ?? '')
  const observed = o?.depositObserved === true || (typeof o?.observedDepositAmount === 'string' && /^[1-9]\d*$/.test(o.observedDepositAmount))
  const xmrReceived = typeof o?.observedDepositAmount === 'string' && /^\d+$/.test(o.observedDepositAmount)
    ? formatXmr(BigInt(o.observedDepositAmount), 12)
    : null
  const refundTx = typeof o?.refund?.txHash === 'string' ? o.refund.txHash : null
  // Completed in a different asset than native USDC on the order's chain is
  // never "sent": a human checks it.
  const delivered = o?.deliveredToken
  const deliveredOk = !delivered || (Number(delivered.chainId) === chainId && sameAddress(delivered.token, XMR_USDC_BY_CHAIN[chainId]))
  let state: ProviderOrderView['state']
  let final = false
  if (status === 'completed') {
    state = deliveredOk ? 'usdc_sent' : 'review'
    final = true
  } else if (status === 'refunded') {
    state = 'refunded'
    final = true
  } else if (o?.refundRecovery && typeof o.refundRecovery === 'object') {
    state = 'refunding'
  } else if (kind === 'paused' && /below_minimum/i.test(reason + JSON.stringify(o?.customerState ?? {}))) {
    state = 'underpaid'
  } else if (kind === 'action_required' || kind === 'paused') {
    state = 'review'
  } else if (status === 'awaiting_deposit') {
    state = observed ? 'deposit_detected' : 'awaiting_deposit'
  } else if (status === 'processing' || status === 'needs_review') {
    state = 'swapping'
  } else if (status === 'expired') {
    // Not final at Wagyu: a late deposit can still be handled there.
    state = observed ? 'review' : 'expired'
  } else if (status === 'failed') {
    state = observed ? 'review' : 'failed'
  } else {
    state = 'review'
  }
  return {
    providerState: status,
    state,
    final,
    xmrReceived,
    confirmations: typeof o?.confirmations === 'number' ? o.confirmations : null,
    requiredConfirmations: typeof o?.requiredConfirmations === 'number' ? o.requiredConfirmations : null,
    usdcSent: deliveredOk ? usdc6ToDecimal(o?.actualOutput) : null,
    payoutTxHash: typeof o?.receivingTxHash === 'string' ? o.receivingTxHash : null,
    refund: refundTx || status === 'refunded' || o?.refundRecovery
      ? { state: status === 'refunded' ? 'refunded' : 'in_progress', txHash: refundTx }
      : null,
  }
}

/** ChangeNOW order read to a view (pure, exported for tests). */
export function changenowView(o: any): ProviderOrderView {
  const status = String(o?.status ?? 'unknown')
  const amountFrom = typeof o?.amountFrom === 'number' || typeof o?.amountFrom === 'string' ? parseXmrAtomic(o.amountFrom) : null
  const amountTo = typeof o?.amountTo === 'number' || typeof o?.amountTo === 'string' ? parseUsdcDown(o.amountTo) : null
  const map: Record<string, ProviderOrderView['state']> = {
    new: 'awaiting_deposit',
    waiting: 'awaiting_deposit',
    confirming: 'deposit_detected',
    exchanging: 'swapping',
    sending: 'swapping',
    finished: 'usdc_sent',
    refunded: 'refunded',
    verifying: 'review',
    failed: amountFrom ? 'review' : 'failed',
  }
  const state = map[status] ?? 'review'
  const refundTx = typeof o?.refundHash === 'string' ? o.refundHash : null
  return {
    providerState: status,
    state,
    final: status === 'finished' || status === 'refunded',
    xmrReceived: amountFrom === null ? null : formatXmr(amountFrom, 12),
    confirmations: null,
    requiredConfirmations: null,
    usdcSent: status === 'finished' && amountTo !== null ? `${amountTo / 1_000_000n}.${(amountTo % 1_000_000n).toString().padStart(6, '0')}` : null,
    payoutTxHash: typeof o?.payoutHash === 'string' ? o.payoutHash : null,
    refund: refundTx || status === 'refunded' ? { state: status === 'refunded' ? 'refunded' : 'in_progress', txHash: refundTx } : null,
  }
}

/** Read one provider order. Null when it cannot be read (caller shows the last known state). */
export async function readSwap(
  env: ProviderEnv,
  provider: XmrProvider,
  providerOrderId: string,
  credential: string | null,
  chainId: XmrChainId,
): Promise<ProviderOrderView | null> {
  try {
    if (provider === 'wagyu') {
      if (!credential) return null
      const r = await fetch(`${WAGYU_BASE}/v2/swaps/${encodeURIComponent(providerOrderId)}`, {
        headers: { 'X-Session-ID': credential },
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      })
      if (!r.ok) return null
      const body = await readJson(r)
      return body && typeof body === 'object' ? wagyuView(body, chainId) : null
    }
    if (!env.CHANGENOWAPI_KEY) return null
    const r = await fetch(`${CHANGENOW_BASE}/exchange/by-id?id=${encodeURIComponent(providerOrderId)}`, {
      headers: { 'x-changenow-api-key': env.CHANGENOWAPI_KEY },
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    })
    if (!r.ok) return null
    const body = await readJson(r)
    return body && typeof body === 'object' ? changenowView(body) : null
  } catch {
    return null
  }
}

/**
 * Referral subsidy decision for the Coinbase order binding gate (B3, W2).
 *
 * Two phases, so a refusal by a later step of the settle path can never leave
 * a cap reservation behind:
 *
 *   1. referralSubsidyDecision (pure checks, no writes). Called by webhook.ts
 *      verifyCoinbaseOrderBindingOnce ONLY when the existing check would
 *      refuse (Coinbase invoice > order destination). Result kinds:
 *        none     -> flag off, or no voucher on the order: the caller returns
 *                    its original refusal unchanged.
 *        refused  -> a voucher was present but something failed: NOT paid
 *                    (terminal = order_binding_failed + human alert;
 *                    non-terminal = the existing bounded re-drive).
 *        ok       -> a prepared grant; NOTHING reserved yet.
 *   2. reserveSubsidyGrant (atomic cap reservation + voucher consumption).
 *      Called by settleCoinbaseEvent as the LAST step before `paying`, after
 *      every other refusal (funder, Celo, payout, balance, daily ledger,
 *      claim, exec gate, emergency stop). The settle record gets a
 *      `referral_subsidy_reserved` event, so a held reservation is always
 *      findable with its order and grant ids.
 *
 * Checks in phase 1, each enforced here independently of the rewards service:
 *   voucher signature / env / kid / revocation / expiry (spec section 3,
 *   usedGrants empty: single use is the atomic reservation in phase 2);
 *   upstreamKind is a Coinbase kind matching the link id (gift cards refused);
 *   upstreamRef == link id; intentsOrderId == order.orderId;
 *   merchant == the Coinbase app (merchant_openrouter);
 *   principalAtomic == the Coinbase invoice amount read by the Router;
 *   the pricing the Router wrote on the order (metadata original /
 *   serviceFee / callerPays) == voucher principal / fee / payable;
 *   payable + credit == principal + fee (and 0 < credit <= principal);
 *   funder == order destination receiver; settle chain/token == Base USDC on
 *   both voucher and order; pay chain/token == order source;
 *   the amount rule (subsidyAmountCheck, chosen by required config);
 *   the order is not an XMR-origin order (the XMR 3% cover never stacks).
 */

import { OPENROUTER_APP_ID } from '../routes/existing-order'
import { parseSubsidyConfig, referralSubsidyEnabled, type SubsidyAmountRule, type SubsidyConfig } from './subsidy-config'
import { reserveReferralSubsidy, utcDay, type ReserveOutcome, type ReserveRequest } from './subsidy-reservation'
import { verifyExecToken, verifySubsidyVoucher, type SubsidyVoucher } from './subsidy-voucher'
import { bodyKey, RewardsClient, type RewardsEnv } from './rewards-client'
import { computeReferralBinding, sameHex } from './order-binding'

export const BASE_CHAIN_ID = '8453'
export const BASE_USDC_LOWER = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
/** order.metadata member carrying `{ payload, signatureHex }`. */
export const SUBSIDY_METADATA_KEY = 'referralSubsidy'
/**
 * Explicit referral pricing marker: the gift credit in USDC atomic units as a
 * decimal string, written by create-invoice in the same write as the voucher
 * (the internal integration notes section 2). Either marker present =>
 * the voucher path is mandatory.
 */
export const SUBSIDY_PRICING_MARKER_KEY = 'referralGiftCreditAtomic'

export interface SubsidyGrant {
  grantId: string
  executionId: string
  rewardsOrderId: string
  creditAtomic: bigint
  feeAtomic: bigint
  dueAtomic: bigint
  principalAtomic: bigint
  receivedAtomic: bigint
  allocatedAtomic: bigint
  funder: string
  /** The order's payout transaction to the funder (intents destination.txHash), when present. */
  payoutTxHash: string | null
  amountRule: SubsidyAmountRule
  /** The voucher transport exactly as read from the order, forwarded to the signer as `subsidy_voucher`. */
  voucherTransport: unknown
  /**
   * Superseded vouchers, full, in order from the order's metadata voucher to
   * the one before the effective voucher; empty when there was no
   * replacement. Forwarded as `subsidy_voucher_chain` so the signer, which
   * cannot see the Router's chain, can verify the replacement links.
   */
  voucherChain: unknown[]
  /** The verified execution token transport, forwarded as `subsidy_exec_token` (set in phase 2a). */
  execToken: unknown
  /** Everything phase 2 needs; built in phase 1 from the voucher and config. */
  reserve: Omit<ReserveRequest, 'dayUtc' | 'executionId'>
}

export type SubsidyDecision =
  | { kind: 'none' }
  | { kind: 'refused'; terminal: boolean; code: string }
  | { kind: 'ok'; grant: SubsidyGrant }

export interface SubsidyGateDeps {
  nowMs?: () => number
  /**
   * Decision 2: the replacement chain for an intents order (Durable Object).
   * Returns the last chain entry's voucher and marker, null when no chain, or
   * 'error' when the chain cannot be read (held, not terminal).
   */
  effectiveVoucher?: (intentsOrderId: string, metadataVoucher: unknown) => Promise<{ voucher: unknown; marker: unknown; superseded?: unknown[] } | null | 'error'>
  /** 'xmr' | 'not_xmr' | 'unknown' for this order (webhook.ts xmrOriginDetail). */
  xmrOrigin: () => Promise<string>
}

/**
 * Whether the order carries a voucher field IN ANY FORM (including null or
 * malformed), and its value. Metadata that is a string which does not parse
 * counts as present when it mentions the key: never "no voucher" by accident.
 */
export function readVoucherTransport(order: any): { present: boolean; transport: unknown } {
  const r = readReferralMembers(order)
  return { present: r.any, transport: r.voucher }
}

/** metadata member carrying the voucher { payload, signatureHex } (decision 1). */
export const SUBSIDY_VOUCHER_KEY = 'referralVoucher'
export const SUBSIDY_BINDING_KEY = 'referralBinding'

/**
 * The three referral members (coordinator decision 1): `referralSubsidy`
 * (marker object { v, grantId, kid }), `referralGiftCreditAtomic` (decimal
 * string), `referralVoucher` (the voucher). Any one present => a referral
 * order. Unparseable metadata naming any of them counts as present.
 */
export function readReferralMembers(order: any): {
  any: boolean
  voucherPresent: boolean; voucher: unknown
  markerPresent: boolean; marker: unknown
  creditPresent: boolean; credit: unknown
  binding: unknown
} {
  const raw = order?.metadata
  const meta = orderMetadata(order)
  const names = [SUBSIDY_METADATA_KEY, SUBSIDY_PRICING_MARKER_KEY, SUBSIDY_VOUCHER_KEY]
  if (!meta) {
    const any = typeof raw === 'string' && names.some((n) => raw.includes(n))
    return { any, voucherPresent: false, voucher: null, markerPresent: false, marker: null, creditPresent: false, credit: null, binding: null }
  }
  const has = (k: string) => Object.prototype.hasOwnProperty.call(meta, k)
  return {
    any: names.some(has),
    voucherPresent: has(SUBSIDY_VOUCHER_KEY), voucher: has(SUBSIDY_VOUCHER_KEY) ? meta[SUBSIDY_VOUCHER_KEY] : null,
    markerPresent: has(SUBSIDY_METADATA_KEY), marker: has(SUBSIDY_METADATA_KEY) ? meta[SUBSIDY_METADATA_KEY] : null,
    creditPresent: has(SUBSIDY_PRICING_MARKER_KEY), credit: has(SUBSIDY_PRICING_MARKER_KEY) ? meta[SUBSIDY_PRICING_MARKER_KEY] : null,
    binding: has(SUBSIDY_BINDING_KEY) ? meta[SUBSIDY_BINDING_KEY] : null,
  }
}

/** Whether the order carries the explicit referral pricing marker, in any form. */
export function readPricingMarker(order: any): { present: boolean; value: unknown } {
  const raw = order?.metadata
  const meta = orderMetadata(order)
  if (!meta) {
    if (typeof raw === 'string' && raw.includes(SUBSIDY_PRICING_MARKER_KEY)) return { present: true, value: null }
    return { present: false, value: null }
  }
  if (!Object.prototype.hasOwnProperty.call(meta, SUBSIDY_PRICING_MARKER_KEY)) return { present: false, value: null }
  return { present: true, value: meta[SUBSIDY_PRICING_MARKER_KEY] }
}

function orderMetadata(order: any): Record<string, unknown> | null {
  let meta = order?.metadata
  if (typeof meta === 'string') {
    try {
      meta = JSON.parse(meta)
    } catch {
      return null
    }
  }
  return meta && typeof meta === 'object' && !Array.isArray(meta) ? (meta as Record<string, unknown>) : null
}

const ATOMIC_DEC_RE = /^(\d+)(?:\.(\d{1,6}))?$/
/** Strict USDC decimal -> atomic. More than 6 decimals is refused, never truncated. */
export function strictUsdcAtomic(v: unknown): bigint | null {
  if (typeof v !== 'string' && typeof v !== 'number') return null
  const s = String(v)
  const m = s.match(ATOMIC_DEC_RE)
  if (!m) return null
  return BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? '').padEnd(6, '0'))
}

const lower = (v: unknown) => (typeof v === 'string' ? v.toLowerCase() : '')

function kindMatchesLink(kind: string, plId: string): boolean {
  if (kind === 'coinbase_link') return plId.startsWith('pl_')
  if (kind === 'coinbase_session') return plId.startsWith('paymentSession_')
  return false
}

/**
 * THE amount rule, mirroring the signer's subsidyAmountCheck
 * (shawn-local-skills b02a7e0 pay-invoice subsidy-sign.ts). Invariant: cash
 * verified as received by the funder for this order must be at least the
 * user's payable (principal + fee - credit); pricing metadata is never proof
 * that a fee was paid. The rule is still a REQUIRED config value.
 *
 *  fee_in_destination (147 real stablecoin orders since 2026-12-08 had
 *    destination == source): destination == payable, received >= payable,
 *    allocated = payable, allocated + credit - fee == invoice.
 *  fee_not_in_destination: ALWAYS REFUSED (FEE_LEG_UNVERIFIED). The fee
 *    would arrive through a separate leg nothing here can verify. Example
 *    refused: principal $100, fee $5, credit $10, payable $95, destination
 *    and received $90 (used to pass under the old rule).
 * Zero tolerance.
 */
export function subsidyAmountCheck(
  rule: SubsidyAmountRule,
  v: Pick<SubsidyVoucher, 'principalAtomic' | 'feeAtomic' | 'creditAtomic' | 'dueAtomic'>,
  invoiceAtomic: bigint,
  orderDestinationAtomic: bigint,
  receivedAtomic: bigint,
): { ok: true; allocatedAtomic: bigint } | { ok: false; code: string } {
  if (rule !== 'fee_in_destination') return { ok: false, code: 'FEE_LEG_UNVERIFIED' }
  if (orderDestinationAtomic !== v.dueAtomic) return { ok: false, code: 'DESTINATION_NOT_EXPECTED' }
  if (receivedAtomic < v.dueAtomic) return { ok: false, code: 'SHORT_PAID' }
  const allocatedAtomic = v.dueAtomic
  if (allocatedAtomic + v.creditAtomic - v.feeAtomic !== invoiceAtomic) return { ok: false, code: 'ALLOCATION_NOT_INVOICE' }
  return { ok: true, allocatedAtomic }
}

/**
 * True when the order carries either referral marker (metadata.referralSubsidy
 * or metadata.referralGiftCreditAtomic) in any form. Such an order may be paid
 * only through the voucher path of the Coinbase settle (webhook.ts); every
 * other pay-invoice call site refuses it before the call
 * (the internal integration notes section 7).
 */
export function orderCarriesReferralMarker(order: any): boolean {
  return readReferralMembers(order).any
}

/** Field-by-field binding of a verified voucher to the Router's own reads. */
function bindingMismatch(v: SubsidyVoucher, plId: string, order: any, invoiceAtomic: bigint): string | null {
  if (v.upstreamKind === 'bitrefill_invoice') return 'GIFT_CARD_NOT_SUPPORTED'
  if (!kindMatchesLink(v.upstreamKind, plId)) return 'UPSTREAM_KIND_MISMATCH'
  if (v.upstreamRef !== plId) return 'UPSTREAM_REF_MISMATCH'
  if (typeof order?.orderId !== 'string' || v.intentsOrderId !== order.orderId) return 'ORDER_MISMATCH'
  if (v.merchant !== OPENROUTER_APP_ID || order?.appId !== OPENROUTER_APP_ID) return 'MERCHANT_MISMATCH'
  if (v.principalAtomic !== invoiceAtomic) return 'PRINCIPAL_NOT_INVOICE'
  // Re-checked here although the verifier enforced them (independent check).
  if (v.dueAtomic + v.creditAtomic !== v.principalAtomic + v.feeAtomic) return 'AMOUNT_IDENTITY'
  if (!(v.creditAtomic > 0n && v.creditAtomic <= v.principalAtomic)) return 'CREDIT_OVER_PRINCIPAL'
  // The pricing the Router itself wrote on the order at create time
  // (create-invoice.ts metadata `...priced`): the fee the order actually
  // charged must be the voucher's fee, and so on.
  const meta = orderMetadata(order)
  const original = strictUsdcAtomic(meta?.original)
  const serviceFee = strictUsdcAtomic(meta?.serviceFee)
  const callerPays = strictUsdcAtomic(meta?.callerPays)
  if (original === null || serviceFee === null || callerPays === null) return 'ORDER_PRICING_UNREADABLE'
  if (original !== v.principalAtomic) return 'ORDER_PRINCIPAL_MISMATCH'
  if (serviceFee !== v.feeAtomic) return 'ORDER_FEE_MISMATCH'
  if (callerPays !== v.dueAtomic) return 'ORDER_PAYABLE_MISMATCH'
  const dest = order?.destination ?? {}
  if (lower(v.funder) !== v.funder || v.funder !== lower(dest.receiverAddress ?? order?.destination_receiver_address)) {
    return 'FUNDER_MISMATCH'
  }
  if (v.settleChainId !== BASE_CHAIN_ID || v.settleToken !== BASE_USDC_LOWER) return 'SETTLE_NOT_BASE_USDC'
  if (String(dest.chainId ?? '') !== BASE_CHAIN_ID || String(dest.tokenSymbol ?? '').toUpperCase() !== 'USDC') {
    return 'ORDER_DESTINATION_NOT_BASE_USDC'
  }
  if (dest.tokenAddress !== undefined && dest.tokenAddress !== null && lower(dest.tokenAddress) !== BASE_USDC_LOWER) {
    return 'ORDER_DESTINATION_NOT_BASE_USDC'
  }
  const src = order?.source ?? {}
  if (v.payChainId !== String(src.chainId ?? '')) return 'PAY_CHAIN_MISMATCH'
  if (typeof src.tokenAddress !== 'string' || v.payToken !== src.tokenAddress.toLowerCase()) return 'PAY_TOKEN_MISMATCH'
  return null
}

/** Phase 1: checks only, no writes. */
export async function referralSubsidyDecision(
  env: { REFERRAL_SUBSIDY_PAY_ENABLED?: string; REFERRAL_SUBSIDY_CONFIG_JSON?: string; PAYINVOICE_ADMIN_SECRET?: string },
  input: { plId: string; order: any; invoiceAtomic: bigint; orderDestinationAtomic: bigint; allowSubsidy?: boolean },
  deps: SubsidyGateDeps,
): Promise<SubsidyDecision> {
  const refuse = (code: string, terminal = true): SubsidyDecision => ({ kind: 'refused', terminal, code })
  const m = readReferralMembers(input.order)
  // None of the three members: the original logic, whatever the pricing looks
  // like (coupons, zero-fee merchants, promotions, older orders...).
  if (!m.any) return { kind: 'none' }
  // From here the order is a referral order: it is fully verified, bound and
  // (in phase 2) reserved, or refused. Never the plain path.
  if (!referralSubsidyEnabled(env)) return refuse('SUBSIDY_DISABLED')
  if (input.allowSubsidy === false) return refuse('SUBSIDY_NOT_ON_THIS_PATH')
  if (!m.voucherPresent) return refuse('MARKER_WITHOUT_VOUCHER')
  if (!m.markerPresent || !m.creditPresent) return refuse('VOUCHER_WITHOUT_MARKER')
  const markerAtomic = typeof m.credit === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(m.credit) ? BigInt(m.credit) : null
  if (markerAtomic === null) return refuse('MARKER_MALFORMED')
  // HMAC binding written by create-invoice (order-binding.ts): only the
  // Router can have written these members.
  if (!env.PAYINVOICE_ADMIN_SECRET) return refuse('CONFIG_MISSING')
  const intentsOrderIdOnOrder = typeof input.order?.orderId === 'string' ? input.order.orderId : ''
  let expectBinding = ''
  try {
    expectBinding = await computeReferralBinding(env.PAYINVOICE_ADMIN_SECRET, intentsOrderIdOnOrder, {
      referralSubsidy: m.marker, referralGiftCreditAtomic: m.credit, referralVoucher: m.voucher,
    })
  } catch {
    return refuse('REFERRAL_BINDING_INVALID')
  }
  if (!expectBinding || !sameHex(m.binding, expectBinding)) return refuse('REFERRAL_BINDING_INVALID')
  // Decision 2: the effective voucher is the last entry of the Router's own
  // replacement chain for this order (Durable Object), else the metadata one.
  let transport: unknown = m.voucher
  let markerObj: unknown = m.marker
  let superseded: unknown[] = []
  if (deps.effectiveVoucher) {
    const eff = await deps.effectiveVoucher(intentsOrderIdOnOrder, m.voucher)
    if (eff === 'error') return refuse('CHAIN_UNREADABLE', false)
    if (eff) {
      transport = eff.voucher
      markerObj = eff.marker
      superseded = eff.superseded ?? []
    }
  }

  const cfg: SubsidyConfig | null = parseSubsidyConfig(env.REFERRAL_SUBSIDY_CONFIG_JSON)
  if (!cfg) return refuse('CONFIG_MISSING')
  const nowMs = (deps.nowMs ?? Date.now)()
  const verified = await verifySubsidyVoucher(transport, {
    env: cfg.env,
    nowUnix: BigInt(Math.floor(nowMs / 1000)),
    keys: cfg.keys,
    revokedKids: cfg.revokedKids,
    revokedGrants: cfg.revokedGrants,
    usedGrants: [],
    perOrderCapAtomic: cfg.perOrderCapAtomic,
  })
  if (!verified.ok) return refuse(verified.reason)
  const v = verified.voucher
  if (markerAtomic !== v.creditAtomic) return refuse('MARKER_MISMATCH')
  const mo = markerObj as any
  if (!mo || typeof mo !== 'object' || mo.v !== '1' || mo.grantId !== v.grantId || mo.kid !== v.kid) return refuse('MARKER_MISMATCH')

  const mismatch = bindingMismatch(v, input.plId, input.order, input.invoiceAtomic)
  if (mismatch) return refuse(mismatch)

  // Trusted received: what intents reports it actually paid out to the
  // funder. Required; never capped by the quote; never tolerance-adjusted.
  const actualRaw = input.order?.payout?.actualAmount
  const receivedAtomic = actualRaw === undefined || actualRaw === null ? null : strictUsdcAtomic(actualRaw)
  if (receivedAtomic === null) return refuse('RECEIVED_UNREADABLE', false)
  const amounts = subsidyAmountCheck(cfg.amountRule, v, input.invoiceAtomic, input.orderDestinationAtomic, receivedAtomic)
  if (!amounts.ok) return refuse(amounts.code)

  let xmr: string
  try {
    xmr = await deps.xmrOrigin()
  } catch {
    xmr = 'unknown'
  }
  if (xmr === 'unknown') return refuse('XMR_ORIGIN_UNKNOWN', false)
  if (xmr !== 'not_xmr') return refuse('XMR_ORDER_NOT_ELIGIBLE')

  const rozoPaymentId = typeof input.order?.id === 'string' ? input.order.id : ''
  return {
    kind: 'ok',
    grant: {
      grantId: v.grantId,
      executionId: '', // set from the verified execution token in phase 2
      rewardsOrderId: v.rewardsOrderId,
      creditAtomic: v.creditAtomic,
      feeAtomic: v.feeAtomic,
      dueAtomic: v.dueAtomic,
      principalAtomic: v.principalAtomic,
      receivedAtomic,
      allocatedAtomic: amounts.allocatedAtomic,
      funder: v.funder,
      payoutTxHash: typeof input.order?.destination?.txHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(input.order.destination.txHash)
        ? input.order.destination.txHash.toLowerCase()
        : null,
      amountRule: cfg.amountRule,
      voucherTransport: transport,
      voucherChain: superseded,
      execToken: null,
      reserve: {
        grantId: v.grantId,
        creditId: v.creditId,
        intentsOrderId: v.intentsOrderId,
        upstreamRef: v.upstreamRef,
        rewardsOrderId: v.rewardsOrderId,
        voucherJson: JSON.stringify(transport),
        amountAtomic: v.creditAtomic.toString(),
        binding: `${input.plId}|${rozoPaymentId}|${v.intentsOrderId}|${v.funder}`,
        perOrderCapAtomic: cfg.perOrderCapAtomic.toString(),
        dailyCapAtomic: cfg.dailyCapAtomic.toString(),
        totalCapAtomic: cfg.totalCapAtomic.toString(),
      },
    },
  }
}

/**
 * Execution token source: the rewards service's beginSettlement(grantId,
 * executionId) (design 1.5, spec section 6). NOT BUILT in the Router yet: the
 * default is "none configured", so every voucher order is held (non-terminal,
 * nothing reserved, nothing paid) until a real client is registered. Tests
 * register a signer with the public test-vector key.
 */
export type ExecTokenSource = (req: {
  grantId: string
  executionId: string
  funder: string
  maxAtomic: string
  rewardsOrderId: string
  arrivals: Array<{ chain: string; token: string; txHash: string; logIndex: number; amountAtomic: string; funder: string }>
}) => Promise<unknown | null>

/**
 * The production token source: the rewards service's POST /settlements/begin
 * (router-internal-v1 4b) through RewardsClient. Arrivals: the order's payout
 * transaction to the funder as reported by intents (destination.txHash, the
 * trusted received amount). logIndex is not known to the Router: 0 is sent
 * (see the internal integration notes section 10).
 * Any refusal or unknown answer yields no token (the order stays held).
 */
export function rewardsBeginSource(env: RewardsEnv, fetchImpl?: typeof fetch): ExecTokenSource {
  return async (req) => {
    // Key = grant + hash of the canonical arrivals snapshot: an identical
    // retry reuses it; after a top-up (new arrivals) a stored refusal is
    // re-evaluated under a new key (round 16 P1-1).
    const body = { grantId: req.grantId, arrivals: req.arrivals }
    const r = await new RewardsClient(env, { fetch: fetchImpl }).beginSettlement(body, await bodyKey('begin', `${req.grantId}:1`, body))
    if (r.kind !== 'ok') return null
    if (r.body.executionId !== `${req.grantId}:1`) return null
    return r.body.token ?? null
  }
}

let execTokenSource: ExecTokenSource | null = null
export function setReferralExecTokenSource(src: ExecTokenSource | null): void {
  execTokenSource = src
}

/**
 * Phase 2a: obtain and verify the execution token. The execution id used
 * from here on is the VERIFIED token's (spec 6.1), never a Router constant.
 * `requestedAtomic` = the Coinbase invoice amount about to be paid.
 */
export async function obtainSubsidyExecution(
  env: { REFERRAL_SUBSIDY_CONFIG_JSON?: string },
  grant: SubsidyGrant,
  requestedAtomic: bigint,
  deps: { nowMs?: () => number; source?: ExecTokenSource | null } = {},
): Promise<{ ok: true; executionId: string; execToken: unknown } | { ok: false; terminal: boolean; code: string }> {
  const cfg = parseSubsidyConfig(env.REFERRAL_SUBSIDY_CONFIG_JSON)
  if (!cfg) return { ok: false, terminal: true, code: 'CONFIG_MISSING' }
  const source = deps.source !== undefined ? deps.source : execTokenSource ?? rewardsBeginSource(env as RewardsEnv)
  if (!source) return { ok: false, terminal: false, code: 'EXEC_TOKEN_UNAVAILABLE' }
  let transport: unknown
  try {
    transport = await source({
      grantId: grant.grantId,
      executionId: `${grant.grantId}:1`, // requested; the token decides
      funder: grant.funder,
      maxAtomic: grant.principalAtomic.toString(),
      rewardsOrderId: grant.rewardsOrderId,
      // router-internal-v1 4b (round 10): canonical chain "8453", the settle
      // token, lower-case tx hash. logIndex: v1 counts ONE arrival per
      // transaction hash and sends 0.
      arrivals: grant.payoutTxHash
        ? [{ chain: '8453', token: BASE_USDC_LOWER, txHash: grant.payoutTxHash, logIndex: 0, amountAtomic: grant.receivedAtomic.toString(), funder: grant.funder }]
        : [],
    })
  } catch {
    transport = null
  }
  if (transport === null || transport === undefined) return { ok: false, terminal: false, code: 'EXEC_TOKEN_UNAVAILABLE' }
  const nowMs = (deps.nowMs ?? Date.now)()
  const r = await verifyExecToken(
    transport,
    { grantId: grant.grantId, funder: grant.funder, principalAtomic: grant.principalAtomic },
    requestedAtomic,
    { env: cfg.env, nowUnix: BigInt(Math.floor(nowMs / 1000)), keys: cfg.keys, revokedKids: cfg.revokedKids },
  )
  if (!r.ok) return { ok: false, terminal: r.reason !== 'EXPIRED', code: `EXEC_TOKEN_${r.reason}` }
  return { ok: true, executionId: r.token.executionId, execToken: transport }
}

/**
 * Phase 2b: atomic cap reservation + voucher consumption + occupancy (credit,
 * intents order, upstream invoice). STORAGE_ERROR is non-terminal (nothing
 * paid, retry); everything else terminal. The day is the UTC day of the
 * FIRST reservation.
 */
export async function reserveSubsidyGrant(
  env: { ATOMIC_STORE?: DurableObjectNamespace },
  grant: SubsidyGrant,
  executionId: string,
  deps: { nowMs?: () => number; reserve?: (req: ReserveRequest) => Promise<ReserveOutcome> } = {},
): Promise<{ ok: true; dayUtc: string; replay: boolean } | { ok: false; terminal: boolean; code: string }> {
  const nowMs = (deps.nowMs ?? Date.now)()
  const res = await (deps.reserve ?? ((r) => reserveReferralSubsidy(env, r)))({ ...grant.reserve, executionId, dayUtc: utcDay(nowMs) })
  if (!res.ok) return { ok: false, terminal: res.reason !== 'STORAGE_ERROR', code: res.reason }
  return { ok: true, dayUtc: res.dayUtc, replay: res.replay }
}

/**
 * The signer's chain rule 5 (shawn-local-skills e8f556b,
 * REFERRAL_SUBSIDY_PATHS.md): these members must be equal across every
 * voucher of a replacement chain. Only `upstreamRef` may differ there
 * (replace-invoice); the Router's own automatic re-drive is a same-invoice
 * reissue and additionally requires `upstreamRef` equal.
 */
export const CHAIN_INVARIANT_FIELDS = [
  'env', 'intentsOrderId', 'rewardsOrderId', 'creditId', 'creditAtomic', 'principalAtomic', 'feeAtomic', 'dueAtomic',
  'payChainId', 'payToken', 'settleChainId', 'settleToken', 'funder', 'merchant', 'serviceKey', 'upstreamKind',
] as const

/** First invariant field that differs between two voucher payloads, or null. */
export function chainInvariantMismatch(a: any, b: any): string | null {
  for (const f of CHAIN_INVARIANT_FIELDS) {
    if (String(a?.[f]) !== String(b?.[f])) return f
  }
  return null
}

/** Hard bound on superseded entries (signer rule 1). */
export const MAX_SUPERSEDED = 2

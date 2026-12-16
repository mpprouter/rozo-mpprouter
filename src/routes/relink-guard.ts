/**
 * Re-order guard: may a payment link get a NEW Rozo order after its earlier
 * order(s) expired?
 *
 * Upstream keeps an orderId taken forever, so before this guard an unpaid
 * order that expired dead-ended its payment link: every later create-invoice
 * answered 409 even though the Coinbase / Stripe link itself was still unpaid
 * and payable (2026-10-06, order 152b4e90). create-invoice now creates a
 * fresh order under a deterministic `__retryN` sibling orderId, but ONLY when
 * every earlier order for the link passes this guard:
 *
 *  1. upstream closed it as `payment_expired` (an order still `payment_unpaid`
 *     past expiresAt can still take a payment, up to ~2 hours, so it blocks);
 *  2. the order row carries no funding evidence on any rail (source tx,
 *     sender, received amount, confirmation, payout tx, refund / bounce state,
 *     merchant delivery marks);
 *  3. rozo-intents-api's read-only omni scan (tx-match ?q=<order id>, which
 *     reads the canonical USDC/USDT balance of EVERY EVM deposit address the
 *     order ever handed out, rotated-away legs included, on every recovery
 *     chain, and detects swept forwarders) proves the order unfunded:
 *       - a funds verdict (already_paid, funds_on_expected_chain,
 *         funds_on_other_chain, funds_in_substitute_token,
 *         funds_in_other_token, swept_unattributed) blocks as
 *         `previous_order_funds_found`;
 *       - `nothing_found` passes, EXCEPT when the order's current pay-in leg
 *         is Solana (the scan never reads Solana, so it only covered
 *         rotated-away EVM legs): then step 4 must pass too;
 *       - `unsupported_chain` (no EVM leg the scan can read) passes only for
 *         a Solana pay-in leg that passes step 4; for Stellar, TRON, TON, a
 *         shared-hub stub or anything else it blocks as
 *         `previous_order_unverifiable`;
 *       - `lookup_failed`, any unknown verdict, or no definitive answer
 *         blocks as `previous_order_unverifiable` (never as funds found);
 *  4. Solana pay-in leg only (relink-solana.ts): the order's own pool
 *     deposit address (source.receiverAddress, no memo) and every token
 *     account it owns show no inbound credit in any transaction and zero
 *     balances. Evidence of a credit blocks as `previous_order_funds_found`;
 *     an RPC error, timeout, busy address, odd shape or a hub-memo row blocks
 *     as `previous_order_unverifiable`.
 *
 * Anything else fails closed. The guard never writes anything and never
 * touches the old order: late payments to it are still recognised by the
 * existing recovery paths (monitors, evm/sol/stellar payin rechecks,
 * tx-match), and because every sibling shares the one per-link fulfillment
 * record the provider invoice can still only be settled once.
 */
import type { Env } from '../index'
import { checkSolanaDepositUnfunded, isSolanaLegRow, solanaDepositAddressOf } from './relink-solana'

export const TX_MATCH_URL = 'https://intentapiv4.rozo.ai/functions/v1/tx-match'

const SCAN_TIMEOUT_MS = 10_000

export type RelinkBlockReason =
  /** Upstream has not closed the order as payment_expired yet. */
  | 'previous_order_not_closed'
  /** The order row itself records a payin, payout, refund or delivery. */
  | 'previous_order_funded'
  /** The on-chain scan found funds on (or swept from) one of its addresses. */
  | 'previous_order_funds_found'
  /**
   * No definitive answer: scan rate limit, outage or shape, lookup_failed, an
   * unknown verdict, a network the scan cannot read (Stellar, TRON, TON), or a
   * Solana check that could not prove the address untouched.
   */
  | 'previous_order_unverifiable'

export type RelinkCheck =
  | { ok: true }
  | {
      ok: false
      reason: RelinkBlockReason
      rozoPaymentId: string | null
      status: string | null
      expiresAt: string | null
    }

function nonEmpty(v: unknown): boolean {
  return v !== null && v !== undefined && v !== '' && v !== false
}

function positiveAmount(v: unknown): boolean {
  if (v === null || v === undefined || v === '') return false
  const n = Number(v)
  return !Number.isFinite(n) || n > 0
}

/**
 * Funding evidence recorded on a payment-api (v2 caller view) row, or null
 * when the row shows none. Pure; exported for tests.
 */
export function rowFundingEvidence(row: any): string | null {
  const src = row?.source ?? {}
  const dst = row?.destination ?? {}
  const checks: Array<[string, boolean]> = [
    ['source.txHash', nonEmpty(src.txHash ?? row?.source_tx_hash)],
    ['source.senderAddress', nonEmpty(src.senderAddress ?? row?.source_sender_address)],
    ['source.confirmedAt', nonEmpty(src.confirmedAt ?? row?.source_confirmed_at)],
    ['source.amountReceived', positiveAmount(src.amountReceived ?? row?.source_amount_received)],
    ['source.altToken', nonEmpty(src.altToken)],
    ['destination.txHash', nonEmpty(dst.txHash ?? row?.destination_tx_hash)],
    ['destination.confirmedAt', nonEmpty(dst.confirmedAt ?? row?.destination_confirmed_at)],
    ['refundStatus', nonEmpty(row?.refundStatus) && row.refundStatus !== 'none'],
    ['refundTxHash', nonEmpty(row?.refundTxHash)],
    ['bounceCode', nonEmpty(row?.bounceCode)],
    ['amountMismatch', nonEmpty(row?.amountMismatch)],
    // A late or held pay-in (intents paymentHold: late_payin, manual_review, mixed_tokens): money is here (2026-12-16).
    ['paymentHold', nonEmpty(row?.paymentHold)],
    ['customerNotice', nonEmpty(row?.customerNotice)],
    ['merchantNotifiedAt', nonEmpty(row?.merchantNotifiedAt)],
    ['merchantDeliveredAt', nonEmpty(row?.merchantDeliveredAt)],
  ]
  const hit = checks.find(([, present]) => present)
  return hit ? hit[0] : null
}

/**
 * An unpaid ZEC custody order whose QUOTE has expired with nothing received
 * (rozo-intents-api source.zec: rail zec_custody, payinState 'expired',
 * receivedZat '0'), and no funding evidence anywhere on the row. Upstream
 * keeps such an order payment_unpaid until its link window (expiresAt, about
 * 12 h) ends, but the custody ledger has already closed its pay-in: a late
 * payment to its address (transparent t1 or shielded pool address) becomes
 * anomaly funds, never a payout. So it is not a live order for this link and
 * a fresh order (either pay-in mode) may replace it. Read from the row the
 * order lookup already returned; no extra request. Anything else (funds seen,
 * any other payinState, a malformed block) stays live / blocking.
 * 2026-11-02 incident: payment 22291f1a (quote expired 02:38Z, link 14:38Z)
 * blocked a shielded create for 12 hours as a mode mismatch.
 */
export function zecQuoteExpiredUnfunded(row: any): boolean {
  const status = row?.status ?? row?.payment_status ?? null
  if (status !== 'payment_unpaid') return false
  const src = row?.source
  // The order itself must be a ZEC order (chain 9133), not just carry a zec block.
  if (String(src?.chainId ?? src?.source_chain_id ?? '') !== '9133') return false
  if (String(src?.tokenSymbol ?? '').toUpperCase() !== 'ZEC') return false
  const z = src?.zec
  if (!z || typeof z !== 'object') return false
  // The full, well-formed custody status block (same contract as webhook.ts
  // pickZecCustodyStatus); anything missing or contradictory keeps it live.
  if (z.rail !== 'zec_custody') return false
  if (z.receive !== undefined && z.receive !== 'shielded' && z.receive !== 'transparent') return false
  if (z.requiredConfirmations !== 1 && z.requiredConfirmations !== 2 && z.requiredConfirmations !== 3) return false
  if (typeof z.requiredZat !== 'string' || !/^\d{1,20}$/.test(z.requiredZat)) return false
  if (typeof z.quoteExpiresAt !== 'string' || !Number.isFinite(Date.parse(z.quoteExpiresAt))) return false
  // Closed pay-in with nothing received and nothing confirmed.
  if (z.payinState !== 'expired' || z.receivedZat !== '0' || z.confirmations !== 0) return false
  // The quote really is over (a clock-skewed 'expired' with a future quote is not trusted).
  if (Date.parse(z.quoteExpiresAt) > Date.now()) return false
  return rowFundingEvidence(row) === null
}

/**
 * On-chain BTC twin of zecQuoteExpiredUnfunded (chain 9000, rozo-intents-api
 * source.btc, rail btc_custody; contract inferred from the ZEC custody block
 * with sat in place of zat). An unpaid on-chain BTC order whose quote expired
 * with nothing received, nothing confirmed and no funding evidence is not
 * live: a fresh order may replace it. Anything else stays live / blocking.
 * Never true for a Lightning order (chainId 'lightning').
 */
export function btcQuoteExpiredUnfunded(row: any): boolean {
  const status = row?.status ?? row?.payment_status ?? null
  if (status !== 'payment_unpaid') return false
  const src = row?.source
  if (String(src?.chainId ?? src?.source_chain_id ?? '') !== '9000') return false
  if (String(src?.tokenSymbol ?? '').toUpperCase() !== 'BTC') return false
  const b = src?.btc
  if (!b || typeof b !== 'object') return false
  if (b.rail !== 'btc_custody') return false
  if (b.requiredConfirmations !== 1) return false
  if (typeof b.requiredSat !== 'string' || !/^\d{1,20}$/.test(b.requiredSat)) return false
  if (typeof b.quoteExpiresAt !== 'string' || !Number.isFinite(Date.parse(b.quoteExpiresAt))) return false
  if (b.payinState !== 'expired' || b.receivedSat !== '0' || b.confirmations !== 0) return false
  if (Date.parse(b.quoteExpiresAt) > Date.now()) return false
  return rowFundingEvidence(row) === null
}

/**
 * A native XLM order (chain 1500) whose payment instructions were never
 * published: no receiver address, no memo, no memo-free dedicated address
 * block, and no funding evidence on the row. rozo-intents-api inserts an XLM
 * order without address and memo and publishes them only after its capacity
 * reservation succeeds; a refused reservation deletes the row or, if the
 * delete fails, bounces it. Nothing can be matched to such an order
 * (monitor-stellar matches native XLM by hub + memo), so once it is no longer
 * payment_unpaid-and-live it never blocks a new order for the link.
 * A payment_unpaid, unexpired unpublished row is still treated as live
 * (create-invoice refuses with XLM_PAY_INSTRUCTIONS_MISSING): it may be an
 * order whose create is still in flight and about to be published, and
 * replacing it then could leave two payable orders for one bill.
 */
export function xlmNeverPublished(row: any): boolean {
  if (!row || typeof row !== 'object') return false
  const src = row.source
  if (String(src?.chainId ?? '') !== '1500' || String(src?.tokenSymbol ?? '').toUpperCase() !== 'XLM') return false
  const status = row?.status ?? row?.payment_status ?? null
  if (status !== 'payment_unpaid' && status !== 'payment_bounced' && status !== 'payment_expired') return false
  const empty = (v: unknown) => v === undefined || v === null || v === ''
  if (!empty(src?.receiverAddress) || !empty(src?.receiverMemo)) return false
  if (src?.stellarPayin != null) return false
  if (!empty(src?.receiverAddressContract) || !empty(src?.receiverMemoContract)) return false
  // When rozo-intents-api drops such an order by bouncing it, its caller view
  // always carries a bounceCode, and for this internal cleanup it is the
  // generic one (the specific internal error code is not exposed). For a row
  // that never had payment instructions, only that generic code is ignored;
  // any other bounce code, and every received-amount, tx, sender, refund or
  // delivery field, still counts as funding evidence.
  const generic = status === 'payment_bounced' && XLM_DROP_BOUNCE_CODES.has(String(row?.bounceCode ?? ''))
  return rowFundingEvidence(generic ? { ...row, bounceCode: undefined } : row) === null
}

/** Caller-view bounceCode of an XLM order dropped before publication (generic internal error only). */
const XLM_DROP_BOUNCE_CODES: ReadonlySet<string> = new Set(['internal_error'])

/** A custody-rail order (ZEC or on-chain BTC) whose quote expired unfunded. */
export function custodyQuoteExpiredUnfunded(row: any): boolean {
  return zecQuoteExpiredUnfunded(row) || btcQuoteExpiredUnfunded(row)
}

function blocked(row: any, reason: RelinkBlockReason): RelinkCheck {
  return {
    ok: false,
    reason,
    rozoPaymentId: typeof row?.id === 'string' ? row.id : null,
    status: row?.status ?? row?.payment_status ?? null,
    expiresAt: row?.expiresAt ?? null,
  }
}

/**
 * Ask tx-match for the on-chain verdict of one order. Returns the verdict
 * string, or null when no definitive single-order answer came back.
 */
async function scanVerdict(orderId: string, expectedStatus: string = 'payment_expired'): Promise<string | null> {
  let resp: Response
  try {
    resp = await fetch(`${TX_MATCH_URL}?q=${encodeURIComponent(orderId)}`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(SCAN_TIMEOUT_MS),
    })
  } catch {
    return null
  }
  if (resp.status !== 200) return null
  const body: any = await resp.json().catch(() => null)
  const orders = Array.isArray(body?.orders) ? body.orders : null
  if (!orders || orders.length !== 1) return null
  const only = orders[0]
  if (only?.order_id !== orderId) return null
  // The scan reads the order's status too; it must still agree.
  if (only?.status !== expectedStatus) return 'status_changed'
  return typeof only?.verdict === 'string' ? only.verdict : null
}

/**
 * Guard one earlier order for the link. Never throws.
 *
 * `expiredUnpaid` (create-invoice stale stablecoin re-quote only): an order
 * upstream still holds as payment_unpaid, but whose expiresAt has passed, is
 * checked exactly like a payment_expired one (row evidence, then the same
 * on-chain scan, which must still read payment_unpaid). The caller never
 * mints a second order with this proof: it re-quotes that same order in
 * place, so a payment that lands later is still recorded on it.
 */
export async function checkPreviousOrderUnfunded(
  env: Env,
  row: any,
  opts: { expiredUnpaid?: boolean } = {},
): Promise<RelinkCheck> {
  const status = row?.status ?? row?.payment_status ?? null
  const id = typeof row?.id === 'string' ? row.id : null
  // Native XLM order that never got an address or memo: nothing can pay it.
  // Checked before the generic evidence test because rozo-intents-api's
  // caller view of such a dropped row carries a generic bounceCode;
  // xlmNeverPublished still refuses any real evidence. Only reached for a row
  // that is not live (bounced, expired, or unpaid past expiresAt).
  if (id && xlmNeverPublished(row)) return { ok: true }
  if (rowFundingEvidence(row)) return blocked(row, 'previous_order_funded')
  // ZEC custody order whose quote expired unfunded: the custody ledger (not
  // the EVM omni scan, which never covers Zcash) is the authority, and it
  // reports nothing received. Late funds there become anomaly funds.
  if (id && custodyQuoteExpiredUnfunded(row)) return { ok: true }
  const expiry = Date.parse(row?.expiresAt ?? '')
  const unpaidPastExpiry =
    opts.expiredUnpaid === true && status === 'payment_unpaid' && Number.isFinite(expiry) && expiry <= Date.now()
  if ((status !== 'payment_expired' && !unpaidPastExpiry) || !id) return blocked(row, 'previous_order_not_closed')
  const verdict = await scanVerdict(id, unpaidPastExpiry ? 'payment_unpaid' : 'payment_expired')
  if (verdict === null) return blocked(row, 'previous_order_unverifiable')
  if (verdict === 'status_changed') return blocked(row, 'previous_order_not_closed')
  if (SCAN_FUNDS_VERDICTS.has(verdict)) return blocked(row, 'previous_order_funds_found')
  if (verdict !== 'nothing_found' && verdict !== 'unsupported_chain') {
    // lookup_failed, or a verdict this guard does not know: not proven either way.
    return blocked(row, 'previous_order_unverifiable')
  }
  // The scan only reads EVM legs. A Solana pay-in leg is invisible to it
  // (unsupported_chain, or nothing_found when only rotated-away EVM legs were
  // read), so it needs its own on-chain proof.
  if (isSolanaLegRow(row)) return checkSolanaLeg(env, row)
  if (verdict === 'nothing_found') return { ok: true }
  // Stellar, TRON, TON, a shared-hub EVM stub leg, anything else: unreadable.
  return blocked(row, 'previous_order_unverifiable')
}

/**
 * tx-match verdicts (rozo-intents-api shared/payin-scan-core.ts ScanVerdict)
 * that mean funds reached, or were swept from, one of the order's addresses.
 */
const SCAN_FUNDS_VERDICTS: ReadonlySet<string> = new Set([
  'already_paid',
  'funds_on_expected_chain',
  'funds_on_other_chain',
  'funds_in_substitute_token',
  'funds_in_other_token',
  'swept_unattributed',
])

async function checkSolanaLeg(env: Env, row: any): Promise<RelinkCheck> {
  const owner = solanaDepositAddressOf(row)
  // Missing address, or a shared hub + memo order: no per-order address to read.
  if (!owner) return blocked(row, 'previous_order_unverifiable')
  const res = await checkSolanaDepositUnfunded(owner, env?.X402_SOLANA_RPC_URL)
  if (res.kind === 'unfunded') return { ok: true }
  console.log(
    `[relink-guard] solana leg ${String(row?.id ?? '').slice(0, 8)} ${res.kind}: ` +
      (res.kind === 'funds_found' ? res.evidence : res.why),
  )
  return blocked(row, res.kind === 'funds_found' ? 'previous_order_funds_found' : 'previous_order_unverifiable')
}

/** Guard every earlier order; the first failure wins. Never throws. */
export async function checkPreviousOrdersUnfunded(env: Env, rows: any[]): Promise<RelinkCheck> {
  const results = await Promise.all(rows.map((r) => checkPreviousOrderUnfunded(env, r)))
  // Funded beats unverifiable beats not-closed: report the strongest reason.
  const rank: Record<RelinkBlockReason, number> = {
    previous_order_funds_found: 3,
    previous_order_funded: 3,
    previous_order_unverifiable: 2,
    previous_order_not_closed: 1,
  }
  let worst: RelinkCheck = { ok: true }
  for (const r of results) {
    if (r.ok) continue
    if (worst.ok || rank[r.reason] > rank[worst.reason]) worst = r
  }
  return worst
}

export const PREVIOUS_ORDER_FUNDED_MESSAGE =
  'An earlier order for this payment link received a payment. Do not pay again: ' +
  'check its status, or contact support with the order number.'

export const PREVIOUS_ORDER_PENDING_MESSAGE =
  'We are checking the previous payment before this same link can be used again. ' +
  'Do not send to the old payment details. If you already paid, do not pay again. ' +
  'Check the order status. You can continue with this link only after the previous payment has been safely checked.'

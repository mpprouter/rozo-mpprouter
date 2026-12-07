/**
 * Stellar x402 Server — stellar.x402-in branch of the MPP Router proxy.
 *
 * Architecture
 * ------------
 * Agents that speak the x402 payment protocol (Coinbase's @x402/core
 * spec) over the Stellar network can hit the exact same public URLs
 * as legacy Stellar MPP (mppx) agents. When `classifyAuth()` sees an
 * x402 credential whose `payTo` matches this router's Stellar x402
 * recipient address, the proxy dispatches here instead of to the
 * Stellar mppx verify path.
 *
 * Flow, for one inbound stellar.x402 request:
 *   1. `parseStellarX402Header()` decodes the base64url payload from
 *      the `Authorization: Payment ...` header using the official
 *      `parsePaymentPayload` zod schema from `@x402/core/schemas`.
 *   2. `isAmountAcceptable()` applies the router's overpay tolerance
 *      policy (reject underpay, accept exact, accept overpay up to
 *      max(10¢, 10% of merchant quote) — the delta is router margin).
 *   3. `checkAndReserveNonce()` reserves the agent's Soroban auth
 *      entry nonce in KV so two concurrent workers can't both accept
 *      the same payment. This is a pre-broadcast guard on top of
 *      Soroban's own replay protection (the signed auth entry is
 *      single-use on-chain).
 *   4. `buildPaymentRequirementsForAgentAmount()` constructs a
 *      `PaymentRequirements` object that EXACTLY matches what the
 *      agent signed (scheme, network, asset, payTo, amount). The
 *      @x402/stellar `ExactStellarScheme` does strict equality on
 *      these fields, so passing the agent's own amount is the only
 *      way to make verify pass when the agent overpaid.
 *   5. `getFacilitator(env)` returns a lazily-initialized singleton
 *      `x402Facilitator` bound to the router's Stellar signer.
 *      `verify()` runs Soroban simulation + auth-entry validation.
 *   6. The proxy then pays the downstream merchant from the existing
 *      Tempo pool (unchanged — see `tempo-client.ts`).
 *   7. ONLY after merchant 2xx, `settleStellarX402()` submits the
 *      agent's signed Soroban invoke on chain, transferring their
 *      USDC to STELLAR_X402_PAY_TO. If merchant fails we never
 *      broadcast, so agent funds never move.
 *
 * Replay guards:
 *   - Chain-level: Soroban auth entry nonces are single-use; any
 *     replay after settle fails with DuplicateAuthNonce on chain.
 *   - KV-level (this file): pre-broadcast reservation in MPP_STORE
 *     under `stellar_x402:nonce:<from>:<nonce>`. TTL is capped at
 *     1 hour (Soroban auth entries typically expire much sooner,
 *     but we don't parse expiration here — the chain is the
 *     authoritative time-window enforcer).
 *
 * Runtime considerations:
 *   - The facilitator is lazily instantiated on first request per
 *     Worker isolate; @x402/stellar's `ExactStellarScheme` is a
 *     small class, the expensive thing is the Ed25519 signer setup
 *     which wraps `@stellar/stellar-sdk`'s `Keypair.fromSecret`.
 *   - Confirmed via a bundle-compatibility spike that
 *     `@x402/stellar/exact/facilitator` + its
 *     `@stellar/stellar-sdk/contract` dependency load cleanly in a
 *     Cloudflare Worker with `nodejs_compat` enabled. Bundle size
 *     impact: ~1.2 MB raw / ~230 KB gzipped.
 *
 * This module does NOT own any proxy routing logic. It exposes a
 * small set of functions the proxy calls. Keeping the x402 surface
 * here means the proxy file stays a flat top-to-bottom "classify
 * → probe merchant → verify → pay merchant → settle" script, and
 * stellar.x402 lands as one more branch parallel to the existing
 * stellar.charge / stellar.channel ones.
 */

import { scrubRpcSecret, stellarRpcUrl } from '../utils/stellar-rpc'
import { currentInclusionBid, INCLUSION_BID_CAP_STROOPS, refreshInclusionBid } from './stellar-inclusion-bid'
import { x402Facilitator } from '@x402/core/facilitator'
import { parsePaymentPayload } from '@x402/core/schemas'
// Use the unified PaymentPayload type from `@x402/core/types` rather
// than the zod-derived one from `@x402/core/schemas`. The schemas
// export is a V1|V2 discriminated union where V1 lacks the
// `accepted` field; the types export is the post-normalization
// shape (V2-only for our purposes) with `accepted` required.
// facilitator.verify() takes the types-export shape.
import type {
  PaymentPayload,
  PaymentRequirements,
  Network,
} from '@x402/core/types'
import { safeBase64Decode, safeBase64Encode } from '@x402/core/utils'
import {
  createEd25519Signer,
  getUsdcAddress,
} from '@x402/stellar'
import { ExactStellarScheme } from '@x402/stellar/exact/facilitator'
import { AsyncLocalStorage } from 'node:async_hooks'
import {
  Networks,
  StrKey,
  TransactionBuilder,
  rpc,
  scValToNative,
  type Transaction,
} from '@stellar/stellar-sdk'
import type { RouteOperator } from '../services/merchants-types'
import type { Env } from '../index'

// ---------------------------------------------------------------------
// Settlement tracing
// ---------------------------------------------------------------------

/**
 * Total time one settlement may hold the response. Below the ~120 s after
 * which clients were seen to give up (2026-11-06), and below the 30 s a Worker
 * keeps running after a disconnect, so the result is still written.
 */
export const SETTLE_WAIT_MS = 28_000
const SETTLE_POLL_INTERVAL_MS = 2_000
const SETTLE_RETRY_DELAY_MS = 1_500
/** No second attempt unless it can plausibly finish inside SETTLE_WAIT_MS. */
const SETTLE_RETRY_MIN_REMAINING_MS = 10_000
const MAX_TRACED_CAUSES = 6
const MAX_CAUSE_CHARS = 300

/**
 * What the library knows but does not return. It reduces every RPC error to a
 * generic errorReason (`unexpected_verify_error`), drops the sendTransaction
 * status, and hides the tx hash until it returns. Per-call, hence the
 * AsyncLocalStorage: the facilitator is an isolate-wide singleton.
 */
interface SettleTrace {
  /** Every envelope we signed. Any of them could still land until it expires. */
  hashes: string[]
  /** Set once the RPC accepted a tx (PENDING). Rules out a retry. */
  accepted: boolean
  /** Latest getTransaction / sendTransaction status. */
  rpcStatus?: string
  /** True when the chain applied the tx and it failed. */
  failedOnChain: boolean
  causes: string[]
  /** Set at the deadline: a still-running attempt must not sign anything new. */
  abandoned: boolean
  /** The one permitted retry has been used. */
  retried?: boolean
  deadlineMs: number
  onSigned?: (hashes: readonly string[]) => Promise<void>
}

const settleTrace = new AsyncLocalStorage<SettleTrace>()

function describeCause(value: unknown): string {
  if (!(value instanceof Error) && (typeof value !== 'object' || value === null)) return String(value)
  const err = value as { name?: string; message?: string; response?: { status?: number; data?: unknown }; cause?: unknown }
  const parts = [err.message ? `${err.name ?? 'Error'}: ${err.message}` : JSON.stringify(value)]
  if (err.response?.status !== undefined) parts.push(`status=${err.response.status}`)
  if (err.response?.data !== undefined) parts.push(`data=${JSON.stringify(err.response.data)}`)
  if (err.cause !== undefined) parts.push(`cause=${describeCause(err.cause)}`)
  return parts.join(' ')
}

function addCause(trace: SettleTrace, cause: string): void {
  if (trace.causes.length < MAX_TRACED_CAUSES) trace.causes.push(scrubRpcSecret(cause).slice(0, MAX_CAUSE_CHARS))
}

/**
 * The only place the library reports the real error is console.error. Copy it
 * into the current settlement's trace; output outside a settlement is untouched.
 */
const originalConsoleError = console.error.bind(console)
console.error = (...args: unknown[]) => {
  const trace = settleTrace.getStore()
  if (trace) addCause(trace, args.map(describeCause).join(' '))
  originalConsoleError(...args)
}

/** The library discards the sendTransaction status and error code; keep them. */
const originalSendTransaction = rpc.Server.prototype.sendTransaction
rpc.Server.prototype.sendTransaction = async function tracedSendTransaction(
  this: rpc.Server,
  ...args: Parameters<typeof originalSendTransaction>
) {
  const trace = settleTrace.getStore()
  // The caller already has this settlement's result and hash list; a tx sent
  // now could land with nothing left to find it.
  if (trace?.abandoned) throw new Error('settlement deadline passed; not submitting')
  try {
    const result = await originalSendTransaction.apply(this, args)
    if (trace) {
      trace.rpcStatus = result.status
      if (result.status === 'PENDING') trace.accepted = true
      else addCause(trace, `sendTransaction status=${result.status}${sendErrorCode(result)}`)
    }
    return result
  } catch (err) {
    if (trace) addCause(trace, `sendTransaction threw: ${describeCause(err)}`)
    throw err
  }
}

function sendErrorCode(result: { errorResult?: { result(): { switch(): { name: string } } } }): string {
  try {
    const code = result.errorResult?.result().switch().name
    return code ? ` code=${code}` : ''
  } catch {
    return ''
  }
}

type FacilitatorSigner = ReturnType<typeof createEd25519Signer>

/** Records each envelope's hash, durably, before the library can submit it. */
function traceSigner(signer: FacilitatorSigner): FacilitatorSigner {
  return {
    ...signer,
    signTransaction: async (xdr, opts) => {
      const trace = settleTrace.getStore()
      if (trace?.abandoned) {
        return { signedTxXdr: '', error: { code: -1, message: 'settlement deadline passed' } }
      }
      const signed = await signer.signTransaction(xdr, opts)
      if (trace && signed.signedTxXdr && !signed.error && opts?.networkPassphrase) {
        const tx = TransactionBuilder.fromXDR(signed.signedTxXdr, opts.networkPassphrase)
        trace.hashes.push(tx.hash().toString('hex'))
        await trace.onSigned?.(trace.hashes)
      }
      return signed
    },
  }
}

/**
 * Extra ledgers allowed past the library's own signature-expiration ceiling.
 *
 * Both the client and the library's verify derive the ceiling from a live
 * estimate: `ledger + ceil(maxTimeoutSeconds / estimate)`, where the estimate
 * is `Math.ceil` of the mean close time of the last 20 Horizon ledgers. On
 * mainnet that mean sits at about 5.0 s, so the estimate flips between 5 and 6
 * from one read to the next, which moves the ceiling between +60 and +50
 * ledgers for our 300 s. A client that signed under 5 (+60) can pass verify
 * under 5 and then fail settle's re-verify under 6 (+50, plus the library's 2
 * ledgers of tolerance), after the upstream has already served the call. Seen
 * on 2026-12-07 14:05 UTC as `invalid_exact_stellar_signature_expiration_too_far`.
 *
 * 15 covers the largest gap between two adjacent estimates at or above 4 s
 * (ceil(300/4) - ceil(300/5) = 15, then 10 for 5 versus 6), with the 2-ledger
 * library tolerance left as margin for ledgers that close between the client's
 * read and ours. The ceiling stays a hard number: at the current estimate of 5
 * a client may set expiration at most `currentLedger + 60 + 2 + 15` = 77
 * ledgers, about 6.4 minutes. The signed auth entry is still single-use (its
 * nonce is consumed on chain), and the router's replay key lives 3600 s, far
 * longer than this window.
 */
export const SIGNATURE_EXPIRATION_HEADROOM_LEDGERS = 15

/**
 * Widen only the expiration ceiling that the library passes to
 * `validateAuthEntries`. In @x402/stellar 2.28.0 that `maxLedger` argument is
 * used for that one comparison and nothing else; every other auth check in the
 * method (credential type, facilitator not in auth, no sub-invocations, payer
 * signed, nothing pending) runs unchanged, and amount, recipient, asset, fee
 * and simulation checks happen before it. The settlement transaction's own
 * time bound comes from `requirements.maxTimeoutSeconds` and is untouched, so
 * services/x402-settlement.ts keeps its 300 s expiry assumption.
 *
 * If the library changes the method's name or arity we leave it alone and log:
 * the result is the stricter, unpatched behavior, never a looser one.
 */
export function allowLedgerEstimateDrift(scheme: ExactStellarScheme): boolean {
  const target = scheme as unknown as {
    validateAuthEntries?: (...args: unknown[]) => unknown
  }
  const original = target.validateAuthEntries
  if (typeof original !== 'function' || original.length !== 6) {
    console.error('[stellar-x402] validateAuthEntries signature changed; expiration headroom not applied')
    return false
  }
  target.validateAuthEntries = function (
    this: unknown,
    invokeOp: unknown,
    facilitatorAddresses: unknown,
    fromAddress: unknown,
    maxLedger: unknown,
    transaction: unknown,
    simResponse: unknown,
  ) {
    const ceiling =
      typeof maxLedger === 'number' && Number.isSafeInteger(maxLedger)
        ? maxLedger + SIGNATURE_EXPIRATION_HEADROOM_LEDGERS
        : maxLedger
    return original.call(this, invokeOp, facilitatorAddresses, fromAddress, ceiling, transaction, simResponse)
  }
  return true
}

/**
 * The library polls `maxTimeoutSeconds` times, one per second. That value is
 * 300 and stays 300: in 2.28.0 verify() derives the signature-expiration
 * ceiling from it (see allowLedgerEstimateDrift) and settle() uses it as the
 * settlement transaction's time bound, which x402-settlement.ts relies on.
 * So replace only the wait, which ends at this settlement's deadline.
 */
function boundSettlementPolling(scheme: ExactStellarScheme): void {
  const target = scheme as unknown as {
    pollForTransaction: (server: rpc.Server, hash: string) => Promise<{ success: boolean }>
  }
  target.pollForTransaction = async (server, hash) => {
    const trace = settleTrace.getStore()
    const deadline = trace?.deadlineMs ?? Date.now() + SETTLE_WAIT_MS
    while (Date.now() < deadline && !trace?.abandoned) {
      try {
        const result = await server.getTransaction(hash)
        if (trace) trace.rpcStatus = result.status
        if (result.status === 'SUCCESS') return { success: true }
        if (result.status === 'FAILED') {
          if (trace) trace.failedOnChain = true
          return { success: false }
        }
      } catch (err) {
        if (trace) addCause(trace, `getTransaction threw: ${describeCause(err)}`)
      }
      await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_INTERVAL_MS))
    }
    return { success: false }
  }
}

// ---------------------------------------------------------------------
// Facilitator singleton
// ---------------------------------------------------------------------

/**
 * In-Worker-isolate singleton for the facilitator. `@x402/core`'s
 * `x402Facilitator` holds a registration table and a reference to
 * the underlying Stellar signer; both are cheap but we want to
 * create them at most once per isolate.
 *
 * Cached key includes the rpc URL and network so a mid-isolate
 * config change (which shouldn't happen in Workers) forces a
 * rebuild. The inclusion bid is part of the key because the scheme
 * only takes it at construction; a settlement already running keeps
 * the instance it started with.
 */
let cachedFacilitator:
  | { facilitator: x402Facilitator; rpcUrl: string; network: string; inclusionBid: number }
  | null = null

function getFacilitator(env: Env): x402Facilitator {
  const rpcUrl = stellarRpcUrl(env)
  const inclusionBid = currentInclusionBid()
  if (
    cachedFacilitator &&
    cachedFacilitator.rpcUrl === rpcUrl &&
    cachedFacilitator.network === env.STELLAR_NETWORK &&
    cachedFacilitator.inclusionBid === inclusionBid
  ) {
    return cachedFacilitator.facilitator
  }

  const network = env.STELLAR_NETWORK as Network
  // createEd25519Signer wraps Keypair.fromSecret + basicNodeSigner
  // from @stellar/stellar-sdk/contract. The `defaultNetwork` arg
  // sets the network passphrase used when signTransaction is called
  // without an explicit override — we pass the router's configured
  // network.
  const signer = traceSigner(createEd25519Signer(
    env.STELLAR_X402_FACILITATOR_SECRET,
    network,
  ))

  const scheme = new ExactStellarScheme([signer], {
    rpcConfig: { url: rpcUrl },
    // areFeesSponsored defaults to true — the facilitator pays tx
    // fees on behalf of the agent. This matches our gas-sponsor
    // wallet model where the router's STELLAR_GAS_SECRET account
    // holds XLM specifically for this purpose.
    //
    // maxTransactionFeeStroops MUST be set. The library default is
    // 50_000, and verify() checks the client fee two-sidedly:
    //
    //   fee >= simResponse.minResourceFee   (else fee_below_minimum)
    //   fee <= maxTransactionFeeStroops     (else fee_exceeds_maximum)
    //
    // A real mainnet SAC transfer simulates at ~141_535 stroops, which
    // is already above the default ceiling — so the acceptable window
    // was EMPTY and no client could ever settle via x402 on mainnet.
    // Measured 2026-07-31 against a live challenge; every attempt
    // returned invalid_exact_stellar_payload_fee_exceeds_maximum.
    //
    // 500_000 stroops (0.05 XLM) leaves ~3.5x headroom over today's
    // resource fee for congestion and future ledger cost changes,
    // while still bounding what the sponsor can be made to pay per
    // call. Fees come from the router's gas-sponsor wallet, so this
    // is a real spend ceiling, not a formality.
    //
    // The inclusion bid counts against this ceiling and can rise between the
    // pre-request verify and settle's re-verify, so leave room for its cap:
    // the merchant is already paid by then.
    maxTransactionFeeStroops: 500_000 + INCLUSION_BID_CAP_STROOPS,
    // Added on top of the resource fee. See stellar-inclusion-bid.ts.
    inclusionFeeStroops: inclusionBid,
  })
  boundSettlementPolling(scheme)
  allowLedgerEstimateDrift(scheme)

  const facilitator = new x402Facilitator()
  facilitator.register(network, scheme)

  cachedFacilitator = {
    facilitator,
    rpcUrl,
    network: env.STELLAR_NETWORK,
    inclusionBid,
  }
  return facilitator
}

// ---------------------------------------------------------------------
// Header parsing / fast classification
// ---------------------------------------------------------------------

/**
 * Decode an `Authorization: Payment <base64url>` header into a
 * validated `PaymentPayload`. Returns null on ANY failure — the
 * caller falls back to the existing `passthrough` behavior so we
 * never break non-x402 agents that happen to reuse the `Payment`
 * prefix for their own auth scheme.
 */
export function parseStellarX402Header(
  authHeader: string,
): PaymentPayload | null {
  if (!authHeader) return null
  const trimmed = authHeader.trim()
  if (!/^Payment\s+/i.test(trimmed)) return null
  const encoded = trimmed.replace(/^Payment\s+/i, '').trim()
  if (!encoded) return null
  let decoded: string
  try {
    decoded = safeBase64Decode(encoded)
  } catch {
    return null
  }
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(decoded)
  } catch {
    return null
  }
  const result = parsePaymentPayload(parsedJson)
  if (!result.success) return null
  // Phase 1 supports x402 V2 only — V1 omits the `accepted` block
  // we need for dispatch + verify. V1 credentials fall through.
  if (result.data.x402Version !== 2) return null
  return result.data as unknown as PaymentPayload
}

/**
 * Fast check — does this header parse as an x402 credential whose
 * `payTo` is the router's Stellar recipient? Used by `classifyAuth`
 * to decide whether to route into the stellar.x402 branch. Does NOT
 * do signature verification or Soroban simulation; that happens
 * later via the `prepare`/`verify` two-phase split.
 *
 * Comparison rules:
 *   - `payload.accepted.scheme` must be 'exact'
 *   - `payload.accepted.network` must equal env.STELLAR_NETWORK
 *   - `payload.accepted.payTo` must equal env.STELLAR_X402_PAY_TO
 *     (Stellar addresses are case-sensitive — we compare exactly)
 */
export function isStellarX402ForThisRouter(
  authHeader: string,
  env: Env,
  /**
   * Direct-settlement override: the provider's own Stellar address, for a
   * route carrying an `operator`. When present it REPLACES the router
   * address in the comparison below rather than being added to it — a
   * credential paying our pool on a provider's route is not a payment we
   * should claim, because the provider would then serve a call nobody paid
   * them for. Snapshot routes pass nothing and the check is unchanged.
   *
   * Must come from the signature-verified registration record, never from
   * the request.
   */
  expectedPayTo?: string,
): boolean {
  if (env.X402_ENABLED !== 'true') return false
  const payTo = expectedPayTo ?? env.STELLAR_X402_PAY_TO
  if (!payTo) return false
  const payload = parseStellarX402Header(authHeader)
  if (!payload) return false
  if (payload.accepted.scheme !== 'exact') return false
  if (payload.accepted.network !== env.STELLAR_NETWORK) return false
  if (payload.accepted.payTo !== payTo) return false
  return true
}

// ---------------------------------------------------------------------
// Amount tolerance policy
// ---------------------------------------------------------------------

/**
 * Stellar USDC uses 7 decimals (not 6 like EVM). 10¢ = 0.10 USDC =
 * 1_000_000 base units at 7 decimals.
 *
 * This absolute-overpay tolerance keeps small merchant quotes
 * workable (on a 1¢ quote the 10% rule gives 0.1¢, which floors to
 * nothing, so we fall back to this).
 */
const ABSOLUTE_OVERPAY_TOLERANCE_BASE_UNITS_7DP = 1_000_000n

/**
 * Is the agent's signed amount acceptable for a merchant quoting
 * `merchant` base units (7 decimals)?
 *
 * Policy (locked in during the design conversation in tasks/todo.md):
 *   - signed < merchant         → reject (underpay)
 *   - signed === merchant       → accept (exact)
 *   - signed > merchant, overpay ≤ max(10¢, 10% of merchant)
 *                               → accept (overpay within tolerance;
 *                                 the delta is router margin)
 *   - signed > merchant, larger → reject (agent probably miscomputed,
 *                                 refuse rather than silently
 *                                 draining their wallet)
 *
 * bigint throughout — inputs are on-chain base units which can exceed
 * Number.MAX_SAFE_INTEGER for high-value calls.
 */
export function isAmountAcceptable(
  signed: bigint,
  merchant: bigint,
): { ok: true } | { ok: false; reason: string } {
  if (signed < merchant) {
    return {
      ok: false,
      reason: `underpay: signed ${signed} < merchant quote ${merchant}`,
    }
  }
  if (signed === merchant) return { ok: true }
  const overpay = signed - merchant
  const relativeTolerance = merchant / 10n // 10% of merchant, integer floor
  if (
    overpay <= ABSOLUTE_OVERPAY_TOLERANCE_BASE_UNITS_7DP ||
    overpay <= relativeTolerance
  ) {
    return { ok: true }
  }
  return {
    ok: false,
    reason:
      `overpay ${overpay} exceeds max(10¢=${ABSOLUTE_OVERPAY_TOLERANCE_BASE_UNITS_7DP}, ` +
      `10%=${relativeTolerance}) of merchant quote ${merchant}`,
  }
}

// ---------------------------------------------------------------------
// Replay guard (KV-level, pre-broadcast)
// ---------------------------------------------------------------------

/**
 * KV key derived from the 128-bit hash of the signed Soroban tx
 * XDR. Same XDR → same hash → KV collision → replay rejected.
 * Different XDR (different auth entry nonce inside Soroban) →
 * different hash → KV miss → new payment accepted.
 */
function nonceKeyFromHash(payloadHash: string): string {
  return `stellar_x402:payload:${payloadHash}`
}

/**
 * Atomically reserve the signed payload in KV so a concurrent
 * worker can't double-spend the same authorization. Returns
 * `{ ok: false }` on replay, `{ ok: true, release }` on first use.
 *
 * Not atomic in the strict sense — Cloudflare KV is eventually
 * consistent, so two workers racing within ~1s may both see "new"
 * and both attempt submission. Soroban's own nonce enforcement
 * catches this at the chain level (one submit reverts with
 * DuplicateAuthNonce), so the economic loss is bounded to one
 * wasted XLM tx fee. For strict once-and-only-once semantics we'd
 * migrate to a Durable Object — same residual as the existing
 * mppx path (see proxy.ts comments around line 705).
 *
 * TTL is hardcoded to 1 hour. Soroban auth entries typically expire
 * within a few ledgers (~30 seconds each), so after an hour any
 * replay would be refused by the chain anyway — the KV entry just
 * wastes a bit of storage. We could parse the exact expiration
 * ledger from the auth entry but it's not worth the code.
 */
const NONCE_TTL_SECONDS = 3600

export async function checkAndReserveNonce(
  env: Env,
  payloadHash: string,
): Promise<{ ok: true; release: () => Promise<void> } | { ok: false }> {
  const key = nonceKeyFromHash(payloadHash)
  const existing = await env.MPP_STORE.get(key)
  if (existing) return { ok: false }
  await env.MPP_STORE.put(key, '1', { expirationTtl: NONCE_TTL_SECONDS })
  return {
    ok: true,
    release: async () => {
      try {
        await env.MPP_STORE.delete(key)
      } catch (err: any) {
        console.error(
          `[stellar-x402] nonce release failed for ${key}: ${err.message}`,
        )
      }
    },
  }
}

// ---------------------------------------------------------------------
// PaymentRequirements construction
// ---------------------------------------------------------------------

/**
 * Build the `PaymentRequirements` we hand to `facilitator.verify()`.
 *
 * IMPORTANT: `ExactStellarScheme` does STRICT equality on every
 * field (scheme, network, asset, payTo, amount — matching the same
 * pattern as the EVM exact scheme). That means the amount we pass
 * must equal the value the agent signed, NOT the merchant's quote.
 * Overpay tolerance is enforced by `isAmountAcceptable()` BEFORE
 * calling this function; once past that check, the agent's signed
 * amount is what we require.
 *
 * `asset` resolves to the network-specific USDC Soroban Asset
 * Contract address via `getUsdcAddress()`, exported from
 * `@x402/stellar`. For `stellar:pubnet` that's
 * `CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75`.
 */
export function buildPaymentRequirementsForAgentAmount(
  env: Env,
  agentSignedAmount: bigint,
  /**
   * The recipient the facilitator verifies and settles against. The
   * router pool by default; the PROVIDER's own address for a
   * direct-settlement route. This is the field that decides where the
   * buyer's money goes, so callers on a provider route must pass it —
   * a default here is the wrong default for them.
   */
  payTo: string = env.STELLAR_X402_PAY_TO,
): PaymentRequirements {
  const network = env.STELLAR_NETWORK as Network
  const asset = getUsdcAddress(network)
  return {
    scheme: 'exact',
    network,
    amount: agentSignedAmount.toString(),
    asset,
    payTo,
    // Stellar auth entries have their own shorter expiration
    // baked in at sign time. This field is mostly advisory for
    // x402-over-HTTP clients deciding how long to cache the
    // 402 challenge.
    maxTimeoutSeconds: 300,
    // @x402/stellar's ExactStellarScheme does not require any
    // specific `extra` fields (unlike @x402/evm which needs
    // EIP-712 domain name/version). getExtra() on the facilitator
    // only adds `areFeesSponsored` for discovery. We leave this
    // empty.
    extra: {},
  }
}

/**
 * Build the base64-encoded value for the `Payment-Required` HTTP
 * header that x402-spec-compliant clients read on a 402 response.
 *
 * Why this exists: when a vanilla x402 client (e.g.
 * `@x402/core/client`'s `x402HTTPClient.getPaymentRequiredResponse`)
 * receives a 402 from the router, it looks for a `PAYMENT-REQUIRED`
 * header to learn what to sign. The router's mppx 402 path emits
 * the legacy `WWW-Authenticate: Payment ...` format that
 * vanilla x402 clients don't understand. To make those clients
 * work without any custom code, we ALSO inject a standard x402
 * `Payment-Required` header on the same response. mppx clients
 * ignore the new header (they still read `WWW-Authenticate`),
 * x402 clients ignore the `WWW-Authenticate` (they read
 * `Payment-Required`). One 402 serves both audiences.
 *
 * Inputs:
 *   - `env` — for `X402_ENABLED`, `STELLAR_NETWORK`, `STELLAR_X402_PAY_TO`
 *   - `merchantQuoteTempoBaseUnits` — the merchant's live quote in
 *     Tempo USDC base units (6 decimals). We multiply by 10n to
 *     convert to Stellar USDC base units (7 decimals) since that's
 *     what the agent must sign.
 *   - `resourceUrl` — the agent's request URL, echoed back in the
 *     `resource.url` field per x402 spec
 *
 * Returns the base64 string ready to drop into a header value, or
 * `null` when `X402_ENABLED !== 'true'` (in which case the router
 * skips dual-format injection entirely and only emits mppx format).
 *
 * Note on `extra.areFeesSponsored: true` — required by
 * `@x402/stellar/exact/client` at sign time. The router IS
 * sponsoring fees (its `ExactStellarScheme` defaults to
 * `areFeesSponsored: true` and the facilitator pays from
 * `STELLAR_X402_FACILITATOR_SECRET`'s XLM balance), so this is
 * truthful, not aspirational.
 */
export function buildX402PaymentRequiredHeader(
  env: Env,
  merchantQuoteTempoBaseUnits: bigint,
  resourceUrl: string,
  operator?: RouteOperator,
): string | null {
  if (env.X402_ENABLED !== 'true') return null

  // Convert Tempo 6dp → Stellar 7dp (×10). Same conversion the
  // dispatch branch does on the way in. Keep these two call sites
  // consistent — if you ever add a non-USDC-6 merchant, both must
  // change together.
  const stellarAmount = merchantQuoteTempoBaseUnits * 10n
  const network = env.STELLAR_NETWORK as Network

  const accepts = operator
    ? buildOperatorAccepts(operator, merchantQuoteTempoBaseUnits, stellarAmount, network)
    : env.STELLAR_X402_PAY_TO
      ? [
          {
            scheme: 'exact',
            network,
            amount: stellarAmount.toString(),
            asset: getUsdcAddress(network),
            payTo: env.STELLAR_X402_PAY_TO,
            maxTimeoutSeconds: 300,
            extra: { areFeesSponsored: true },
          },
        ]
      : []

  if (accepts.length === 0) return null

  const paymentRequired = {
    x402Version: 2,
    error: 'Payment required',
    resource: { url: resourceUrl },
    accepts,
  }

  return safeBase64Encode(JSON.stringify(paymentRequired))
}

/**
 * One `accepts[]` entry per chain the provider settles on.
 *
 * This is the multi-chain half of provider onboarding, and it is a
 * discovery requirement before it is a payment one. Measured across 800
 * Bazaar records: Base carries 957 accepts, Solana 359, `stellar:pubnet`
 * 8 — from two providers. A Stellar-only listing is close to invisible, so
 * a provider who already has a Base address keeps it and adds a Stellar
 * leg rather than migrating to one.
 *
 * Every `payTo` here is the PROVIDER's own address on that chain, each one
 * signature-proven at registration. There is deliberately no ROZO entry in
 * the list: a buyer who picks any option pays the provider directly, which
 * is the property the Tranche 3 payout gate asks about, and an "or pay us
 * instead" entry would quietly reintroduce the custody we removed.
 *
 * ## Decimals, and why they are not one constant
 *
 * Stellar USDC is 7dp; USDC on Base and Solana is 6dp. The router's
 * internal quote is Tempo USDC at 6dp. Emitting the ×10 Stellar figure on
 * an EVM entry would ask the buyer to sign for ten times the price — the
 * same class of bug as the 1,000,000× overcharge this file's history
 * records — so each entry is denominated from the source quote in its own
 * chain's units rather than converted from its neighbour.
 */
function buildOperatorAccepts(
  operator: RouteOperator,
  quoteTempoBaseUnits6: bigint,
  stellarAmount7: bigint,
  routerNetwork: Network,
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const payout of operator.payouts) {
    if (payout.network.startsWith('stellar:')) {
      out.push({
        scheme: 'exact',
        network: payout.network,
        amount: stellarAmount7.toString(),
        // The USDC SAC for the network the ROUTER runs on. A provider
        // registering a testnet payout while we serve pubnet would produce
        // an asset/network pair that cannot settle; registration already
        // refuses that, and this keeps the two consistent if it ever
        // changes.
        asset: getUsdcAddress(payout.network === routerNetwork ? routerNetwork : (payout.network as Network)),
        payTo: payout.payTo,
        maxTimeoutSeconds: 300,
        // Fee sponsorship is OURS to offer and it applies to the Stellar
        // leg we facilitate. We claim it only here, never on a chain where
        // we do not run the facilitator and therefore could not honour it.
        extra: { areFeesSponsored: true },
      })
      continue
    }
    // Base / Solana and anything else the provider proved: 6dp USDC,
    // settled by the buyer's own x402 client against the provider's
    // address, with no ROZO facilitator in the path.
    out.push({
      scheme: 'exact',
      network: payout.network,
      amount: quoteTempoBaseUnits6.toString(),
      asset: payout.asset || 'USDC',
      payTo: payout.payTo,
      maxTimeoutSeconds: 300,
      extra: { areFeesSponsored: false },
    })
  }
  return out
}

// ---------------------------------------------------------------------
// Top-level verify / settle helpers (thin wrappers around the facilitator)
// ---------------------------------------------------------------------

/**
 * Shape of what @x402/stellar/exact/client emits in `payload.payload`:
 *
 *   { transaction: <base64url XDR string> }
 *
 * That's it — one field. The source account, Soroban auth nonce,
 * amount, destination, etc. are all encoded inside the XDR. The
 * facilitator parses them via `@stellar/stellar-sdk`'s
 * Transaction.fromXDR() during verify().
 *
 * We don't need to decode the XDR here. For the router's KV replay
 * guard we just hash the XDR string itself — same XDR → same hash,
 * different XDR → different hash. Since Soroban auth entries embed
 * a one-shot nonce that changes per submission, this is correct
 * replay detection at the payload level (not the payer level, but
 * that's fine: a single payer can legitimately have many active
 * payments in flight).
 */
type StellarExactPayload = {
  transaction?: string
}

/**
 * Compute a stable 32-char identifier for an XDR string. Uses
 * Web Crypto SHA-256 which is available in Cloudflare Workers
 * without any polyfill. We truncate to 32 hex chars (128 bits)
 * which is more than enough to avoid collision under any sane
 * load.
 */
async function hashXdr(xdr: string): Promise<string> {
  const encoded = new TextEncoder().encode(xdr)
  const hash = await crypto.subtle.digest('SHA-256', encoded)
  const bytes = new Uint8Array(hash)
  let hex = ''
  for (let i = 0; i < 16; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0')
  }
  return hex
}

/**
 * Map our `STELLAR_NETWORK` tag onto the SDK's network passphrase.
 * Returns null for anything we don't recognise so callers degrade to
 * "payer unknown" instead of throwing inside a payment hot path.
 */
function passphraseFor(network: string): string | null {
  if (network === 'stellar:pubnet') return Networks.PUBLIC
  if (network === 'stellar:testnet') return Networks.TESTNET
  return null
}

/**
 * Decode the paying account out of the agent's signed x402 XDR.
 *
 * Why not just use the envelope source account: the envelope source is
 * whoever pays the *network fee*, which is not necessarily whoever pays
 * the *invoice*. This router already runs a separate gas sponsor
 * (`GB5LCX...`, published in /health), and fee-bump / sponsored
 * submission is a normal Soroban pattern. Attributing ledger rows to a
 * sponsor would silently collapse many distinct agents onto one
 * address — precisely the opposite of what the unique-payer count
 * needs. So we read the SAC `transfer(from, to, amount)` invocation and
 * take `from`, falling back to the envelope source only when no
 * transfer op is present.
 *
 * NEVER throws. A malformed or unexpected XDR yields null and the
 * caller records `payer: null`, exactly as before this function
 * existed. Payment correctness must not depend on attribution.
 */
export function extractPayerFromXdr(xdrString: string, network: string): string | null {
  const passphrase = passphraseFor(network)
  if (!passphrase) return null
  try {
    const tx = TransactionBuilder.fromXDR(xdrString, passphrase) as Transaction
    for (const op of tx.operations) {
      if (op.type !== 'invokeHostFunction') continue
      const fn = op.func
      if (fn.switch().name !== 'hostFunctionTypeInvokeContract') continue
      const invocation = fn.invokeContract()
      if (invocation.functionName().toString() !== 'transfer') continue
      const args = invocation.args()
      if (args.length < 1) continue
      const from = String(scValToNative(args[0]))
      if (StrKey.isValidEd25519PublicKey(from)) return from
      // Contract-address payers (smart wallets) are valid payers too and
      // are stable identifiers, so keep them rather than dropping to the
      // envelope source.
      if (StrKey.isValidContract(from)) return from
    }
    const source = tx.source
    return StrKey.isValidEd25519PublicKey(source) ? source : null
  } catch {
    return null
  }
}

async function extractPayloadIdentity(
  payload: PaymentPayload,
  network: string,
): Promise<{ payloadHash: string; payer: string | null } | null> {
  const raw = payload.payload as StellarExactPayload | undefined
  if (!raw || typeof raw.transaction !== 'string' || raw.transaction.length === 0) {
    return null
  }
  const payloadHash = await hashXdr(raw.transaction)
  return { payloadHash, payer: extractPayerFromXdr(raw.transaction, network) }
}

export type StellarX402VerifyFail = {
  ok: false
  reason: string
  statusCode: number
}

/**
 * Phase A — local-only inbound preparation. Parses the header,
 * extracts the signed amount + payload hash, applies the overpay
 * tolerance policy, and builds the `PaymentRequirements` we'll
 * later hand to the facilitator. Does NOT touch KV and does NOT
 * make any RPC calls.
 *
 * The proxy MUST call this BEFORE checking the KV replay guard,
 * which in turn MUST run BEFORE the chain-side `verifyStellarX402WithFacilitator`
 * call. This ordering exists for one specific reason: the facilitator's
 * verify() runs a Soroban `simulateTransaction` against the live
 * network, and a replayed payload's auth nonce has already been
 * consumed on chain — simulate fails with
 * `invalid_exact_stellar_payload_simulation_failed`. We want the
 * KV-level guard to fire FIRST and return a clean
 * `replay detected` error instead of leaking the chain-level
 * detail (which is also slower because it round-trips RPC).
 *
 * Returns a sum type so the proxy can branch on prepare-stage
 * failures (malformed header, underpay, etc.) without ever
 * touching KV.
 */
export type StellarX402PrepareOk = {
  ok: true
  payload: PaymentPayload
  requirements: PaymentRequirements
  signedAmount: bigint
  payloadHash: string
  /**
   * Paying Stellar account decoded from the signed XDR, or null when the
   * payload shape prevented attribution. Used only for ledger
   * attribution — never for authorization decisions.
   */
  payer: string | null
}
export type StellarX402PrepareFail = StellarX402VerifyFail

export async function prepareStellarX402Inbound(
  env: Env,
  authHeader: string,
  merchantQuoteBaseUnits: bigint,
  /** Recipient this route settles to; the router pool when omitted. */
  expectedPayTo?: string,
): Promise<StellarX402PrepareOk | StellarX402PrepareFail> {
  const payload = parseStellarX402Header(authHeader)
  if (!payload) {
    return {
      ok: false,
      reason: 'invalid stellar x402 payload format',
      statusCode: 402,
    }
  }
  const payTo = expectedPayTo ?? env.STELLAR_X402_PAY_TO
  if (!payTo || payload.accepted?.payTo !== payTo) {
    return {
      ok: false,
      reason: 'stellar x402 payload pays a different recipient than this route settles to',
      statusCode: 402,
    }
  }
  // Parse the agent's signed amount from the payload's own `accepted`
  // block. @x402/stellar stores the committed amount there during
  // payload construction — `payload.accepted.amount` is a base-unit
  // integer string at the network's token decimals (7 for USDC).
  let signedAmount: bigint
  try {
    signedAmount = BigInt(payload.accepted.amount)
  } catch {
    return {
      ok: false,
      reason: `stellar x402 payload has non-integer accepted.amount: ${payload.accepted.amount}`,
      statusCode: 402,
    }
  }
  const amountCheck = isAmountAcceptable(signedAmount, merchantQuoteBaseUnits)
  if (!amountCheck.ok) {
    return {
      ok: false,
      reason: `stellar x402 amount rejected: ${amountCheck.reason}`,
      statusCode: 402,
    }
  }
  // Extract the opaque payload identity. @x402/stellar puts only
  // `{ transaction: <XDR> }` in payload.payload — we hash the XDR
  // as our dedup key for the KV replay guard the proxy will run
  // next.
  const identity = await extractPayloadIdentity(payload, env.STELLAR_NETWORK)
  if (!identity) {
    return {
      ok: false,
      reason:
        'stellar x402 payload missing `transaction` XDR (unexpected shape for exact scheme)',
      statusCode: 402,
    }
  }
  const requirements = buildPaymentRequirementsForAgentAmount(env, signedAmount, payTo)
  return {
    ok: true,
    payload,
    requirements,
    signedAmount,
    payloadHash: identity.payloadHash,
    payer: identity.payer,
  }
}

/**
 * Phase B — chain-side facilitator verify. Runs Soroban simulate
 * against the live network through the @x402/stellar
 * `ExactStellarScheme` facilitator. RPC calls happen here.
 *
 * The proxy MUST call this AFTER `checkAndReserveNonce` succeeds —
 * see `prepareStellarX402Inbound`'s docstring for why.
 */
export async function verifyStellarX402WithFacilitator(
  env: Env,
  payload: PaymentPayload,
  requirements: PaymentRequirements,
): Promise<{ ok: true } | StellarX402VerifyFail> {
  let facilitator: x402Facilitator
  try {
    facilitator = getFacilitator(env)
  } catch (err: any) {
    return {
      ok: false,
      reason: `stellar x402 facilitator init failed: ${err.message}`,
      statusCode: 500,
    }
  }
  let verifyResult
  try {
    verifyResult = await facilitator.verify(payload, requirements)
  } catch (err: any) {
    return {
      ok: false,
      reason: `stellar x402 verify threw: ${err.message}`,
      statusCode: 402,
    }
  }
  if (!verifyResult.isValid) {
    return {
      ok: false,
      reason: `stellar x402 verify failed: ${verifyResult.invalidReason ?? 'unknown'}`,
      statusCode: 402,
    }
  }
  return { ok: true }
}

export type StellarX402SettleResult = {
  success: boolean
  /** `unknown`: a signed tx may still land. See services/x402-settlement.ts. */
  outcome: 'settled' | 'failed' | 'unknown'
  /** On a non-settled outcome, the last signed hash, not proof of payment. */
  transaction?: string
  errorReason?: string
  errorMessage?: string
  attemptedTxs: string[]
  rpcStatus?: string
  /** Underlying errors the library logged but did not return. */
  causes: string[]
}

/**
 * Submit the agent's signed Soroban invoke on chain. Called ONLY
 * after the downstream merchant has returned 2xx, so the router
 * never collects USDC for a request the agent didn't actually get
 * served.
 *
 * No sponsor mode for Stellar — `areFeesSponsored` is baked into
 * the scheme at construction time and we always pay the few-stroop
 * tx fees out of the facilitator's XLM balance. If you want to
 * skip broadcast entirely, flip `X402_ENABLED=false` at the env
 * level; there's no in-between for Stellar.
 */
export async function settleStellarX402(
  env: Env,
  payload: PaymentPayload,
  requirements: PaymentRequirements,
  opts: { onSigned?: (hashes: readonly string[]) => Promise<void> } = {},
): Promise<StellarX402SettleResult> {
  try {
    getFacilitator(env)
  } catch (err: any) {
    return {
      success: false,
      outcome: 'failed',
      errorReason: 'facilitator_init_failed',
      errorMessage: scrubRpcSecret(String(err.message)),
      attemptedTxs: [],
      causes: [],
    }
  }
  return scrubSettleResult(await runBoundedSettlement(
    async () => {
      // Inside the bounded run so the read counts against the deadline. Only
      // the bid may change here: the signed auth entry is taken from the
      // payload untouched, so its single-use nonce still rules out a double
      // charge across a retry. The retry reuses the cached reading.
      await refreshInclusionBid(stellarRpcUrl(env))
      return getFacilitator(env).settle(payload, requirements)
    },
    opts.onSigned,
  ))
}

/**
 * These fields reach the 200 response's PAYMENT-RESPONSE and
 * X-Payment-Settle-Reason headers, and the replay cache, none of which the
 * error-response guard sees.
 */
export function scrubSettleResult(result: StellarX402SettleResult): StellarX402SettleResult {
  return {
    ...result,
    errorReason: result.errorReason === undefined ? undefined : scrubRpcSecret(result.errorReason),
    errorMessage: result.errorMessage === undefined ? undefined : scrubRpcSecret(result.errorMessage),
    causes: result.causes.map(scrubRpcSecret),
  }
}

/**
 * Failures raised before the RPC accepted a tx. A second attempt cannot charge
 * twice: it resubmits the same client-signed auth entry, the library rejects
 * any entry without address credentials (validateAuthEntries), and those
 * credentials carry a nonce the Soroban host consumes on first use. If the
 * first attempt did land, the retry fails simulation, and the first hash is
 * still resolved from attemptedTxs.
 */
const RETRYABLE_SETTLE_REASONS = new Set([
  'unexpected_verify_error',
  'unexpected_settle_error',
  'settle_exact_stellar_transaction_submission_failed',
])

interface SettleAttemptResult {
  success: boolean
  transaction?: string
  errorReason?: string
  errorMessage?: string
}

/** Exported for tests: the library's RPC calls cannot be injected. */
export async function runBoundedSettlement(
  attempt: () => Promise<SettleAttemptResult>,
  onSigned?: (hashes: readonly string[]) => Promise<void>,
  waitMs: number = SETTLE_WAIT_MS,
  traceHook?: (trace: SettleTrace) => void,
): Promise<StellarX402SettleResult> {
  const startedAt = Date.now()
  const trace: SettleTrace = {
    hashes: [],
    accepted: false,
    failedOnChain: false,
    causes: [],
    abandoned: false,
    deadlineMs: startedAt + waitMs,
    onSigned,
  }
  traceHook?.(trace)

  const attempts = settleTrace.run(trace, async (): Promise<SettleAttemptResult> => {
    for (;;) {
      let result: SettleAttemptResult
      try {
        result = await attempt()
      } catch (err: any) {
        addCause(trace, describeCause(err))
        result = {
          success: false,
          errorReason: err?.errorReason ?? 'settle_threw',
          errorMessage: err?.errorMessage ?? err?.message,
        }
      }
      const retryable =
        !result.success &&
        !trace.accepted &&
        !trace.retried &&
        RETRYABLE_SETTLE_REASONS.has(result.errorReason ?? '') &&
        trace.deadlineMs - Date.now() >= SETTLE_RETRY_MIN_REMAINING_MS
      if (!retryable) return result
      trace.retried = true
      await new Promise((resolve) => setTimeout(resolve, SETTLE_RETRY_DELAY_MS))
    }
  })

  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), waitMs)
  })
  const result = await Promise.race([attempts, deadline])
  clearTimeout(timer)
  if (result === null) trace.abandoned = true

  const shared = {
    attemptedTxs: [...trace.hashes],
    rpcStatus: trace.rpcStatus,
    causes: [...trace.causes],
  }
  if (result?.success) {
    return { ...shared, success: true, outcome: 'settled', transaction: result.transaction }
  }
  // A signed envelope that the chain has not rejected may still land until its
  // time bound passes. Only the resolver can call that one failed.
  const definitelyFailed =
    result !== null &&
    (trace.hashes.length === 0 || (trace.failedOnChain && trace.hashes.length === 1))
  return {
    ...shared,
    success: false,
    outcome: definitelyFailed ? 'failed' : 'unknown',
    transaction: trace.hashes[trace.hashes.length - 1],
    errorReason: result?.errorReason ?? 'settle_wait_exceeded',
    errorMessage: result?.errorMessage ?? trace.causes[0],
  }}

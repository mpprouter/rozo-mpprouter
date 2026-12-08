/**
 * Minimal Stellar x402 "exact" payer for the scheduled paid eval.
 *
 * Wire format matched to the router (read, not guessed):
 *   - 402 quote: base64 JSON in the `PAYMENT-REQUIRED` header, x402 v2
 *     `{ x402Version: 2, resource, accepts: [PaymentRequirements] }`
 *     (src/mpp/stellar-x402-server.ts buildX402PaymentRequiredHeader).
 *   - Paid retry: base64 JSON `{ x402Version: 2, resource, accepted, payload:
 *     { transaction } }` in the `PAYMENT-SIGNATURE` header. The proxy turns it
 *     into `Payment <b64>` (src/routes/proxy.ts, payment-signature header),
 *     then parseStellarX402Header / isStellarX402ForThisRouter /
 *     prepareStellarX402Inbound check x402Version 2, accepted.scheme,
 *     accepted.network, accepted.payTo and accepted.amount, and the
 *     facilitator verifies payload.transaction against those requirements.
 *   - Receipt: `PAYMENT-RESPONSE` (base64 JSON { success, transaction,
 *     network, payer?, errorReason? }), `X-Payment-Tx`,
 *     `X-Payment-Settle-Status` on the 200 (src/routes/proxy.ts).
 *
 * The signed transaction is built by @x402/stellar's ExactStellarScheme
 * client (already in the lockfile; the router's facilitator is the same
 * package). It signs only the Soroban auth entry for
 * USDC.transfer(from=wallet, to=payTo, amount); the router sponsors the fee.
 *
 * Safety rules enforced BEFORE anything is signed:
 *   - x402Version 2, scheme exact, network stellar:pubnet
 *   - asset is the Circle USDC SAC on pubnet
 *   - payTo is taken from the quote, but must equal expectedPayTo when the
 *     caller supplies one, and is never a retired or poisoned address
 *   - amount is a positive integer <= the per-call cap, and the run budget
 *     can absorb it (the reservation is never released once signing starts)
 *   - quote not older than its maxTimeoutSeconds (and that value is sane)
 * While signing, the signing callback itself checks the exact auth preimage
 * (network id, USDC.transfer(wallet, payTo, amount), no sub-invocations,
 * expiration bounded by Horizon's latest ledger) and signs at most once, so a
 * dishonest Soroban RPC cannot get anything else signed.
 * After signing and BEFORE sending, the signed XDR is decoded and its
 * invocation and auth entries must be exactly that one transfer.
 *
 * Secret: read only from process.env.E2E_STELLAR_SECRET by loadSignerFromEnv.
 * Never accepted as an argument, never logged, never written to disk. Every
 * error string that leaves this module passes through redactSecrets.
 *
 * Ambiguous outcomes (timeout or network error after the paid request was
 * sent) are reported as OUTCOME_UNKNOWN and are never retried: a second
 * signature could pay twice.
 */

import { Buffer } from 'node:buffer'
import { Address, Keypair, Networks, TransactionBuilder, hash, scValToNative, xdr } from '@stellar/stellar-sdk'

export const STELLAR_PUBNET = 'stellar:pubnet'
/** Circle USDC Stellar Asset Contract on pubnet (== @x402/stellar USDC_PUBNET_ADDRESS). */
export const USDC_PUBNET_SAC = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75'
export const USDC_DECIMALS = 7
/** Hard ceilings. Env may lower the caps, never raise them past these. */
export const HARD_PER_CALL_USD = '0.10'
export const HARD_PER_RUN_USD = '1.00'
/** A quote that asks for a longer authorization window than this is refused. */
export const MAX_QUOTE_TIMEOUT_SECONDS = 600
/** Refuse to sign when less than this remains of the quote window. */
export const QUOTE_SAFETY_MARGIN_MS = 30_000
export const DEFAULT_STELLAR_RPC_URL = 'https://soroban-rpc.mainnet.stellar.gateway.fm'

/** Current E2E wallet (public). The secret must derive to this address. */
export const CURRENT_E2E_WALLET = 'GATR4HD5YKWKR7TMXG6CTRXGFB54EB7SKVXOKJ355HBTDURSIN4X3TQL'
/**
 * Addresses that must never sign or receive: retired E2E wallets (leaked
 * keys) and the poisoning lookalike of the current one. See the wallet
 * blacklist in the ainative operating charter.
 */
export const BLOCKED_STELLAR_ADDRESSES = new Set([
  'GD5R4HTO5Y22ZNBD2ZZDJHFYN5JDYHDHG3VINLPM2ZU7HCIHUMI2BB4U', // retired E2E wallet, merged 2026-10-23
  'GAN3YSPDH5VW7YFJJFUJH7LIYTJBWGH3GJMKOG6FP5RKHXGNMPX44UYY', // older E2E wallet, leaked 2026-07-03
  'GATRVAF3BZQVHE3ZOUCZ4UHEMAKI7TEVTGVYDEKO35MGCTP6CWH53TQL', // lookalike of the current E2E wallet
])

/** Scrub anything shaped like a Stellar secret seed. */
export function redactSecrets(text) {
  if (text == null) return text
  return String(text).replace(/S[A-Z2-7]{55}/g, 'S<redacted-stellar-secret>')
}

export function mask(addr) {
  if (typeof addr !== 'string' || addr.length < 12) return String(addr)
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`
}

/** Exact decimal USD string -> 7dp base units (bigint). Throws on bad input. */
export function usdToUnits7(usd) {
  const s = String(usd).trim()
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s)
  if (!m) throw new Error(`not a decimal amount: ${s}`)
  const frac = (m[2] || '')
  if (frac.length > USDC_DECIMALS && /[1-9]/.test(frac.slice(USDC_DECIMALS))) {
    throw new Error(`more than ${USDC_DECIMALS} decimals: ${s}`)
  }
  return BigInt(m[1]) * 10n ** BigInt(USDC_DECIMALS) + BigInt((frac + '0'.repeat(USDC_DECIMALS)).slice(0, USDC_DECIMALS))
}

export function units7ToUsd(units) {
  const u = BigInt(units)
  const whole = u / 10n ** 7n
  const frac = (u % 10n ** 7n).toString().padStart(7, '0')
  return `${whole}.${frac}`
}

/**
 * Resolve caps from env-style strings, clamped to the hard ceilings.
 * Returns { perCallUnits, perRunUnits } or throws when a value is above the
 * ceiling (a config mistake should stop the run, not be silently ignored).
 */
export function resolveCaps({ maxAutoUsd = HARD_PER_CALL_USD, maxRunUsd = HARD_PER_RUN_USD } = {}) {
  const perCallUnits = usdToUnits7(maxAutoUsd)
  const perRunUnits = usdToUnits7(maxRunUsd)
  if (perCallUnits <= 0n || perRunUnits <= 0n) throw new Error('caps must be positive')
  if (perCallUnits > usdToUnits7(HARD_PER_CALL_USD)) throw new Error(`MAX_AUTO_USD ${maxAutoUsd} exceeds hard ceiling ${HARD_PER_CALL_USD}`)
  if (perRunUnits > usdToUnits7(HARD_PER_RUN_USD)) throw new Error(`MAX_RUN_USD ${maxRunUsd} exceeds hard ceiling ${HARD_PER_RUN_USD}`)
  return { perCallUnits, perRunUnits }
}

/**
 * Per-run spending budget. reserve() is called before signing and is never
 * undone: once a payment may have been authorized it counts as spent, so a
 * failure path can never free room for another payment.
 */
export function createRunBudget(perRunUnits) {
  let reserved = 0n
  const cap = BigInt(perRunUnits)
  return {
    get reservedUnits() { return reserved },
    get capUnits() { return cap },
    canReserve(units) { return BigInt(units) > 0n && reserved + BigInt(units) <= cap },
    reserve(units) {
      const u = BigInt(units)
      if (u <= 0n || reserved + u > cap) return false
      reserved += u
      return true
    },
  }
}

/** Decode a base64 JSON header value; null when absent or malformed. */
export function decodeB64Json(value) {
  if (!value) return null
  try {
    return JSON.parse(Buffer.from(String(value).trim(), 'base64').toString('utf8'))
  } catch {
    return null
  }
}

/** Parse the x402 v2 quote from a 402 response's headers. */
export function parseQuote(headers) {
  const raw = typeof headers.get === 'function' ? headers.get('payment-required') : headers['payment-required']
  const q = decodeB64Json(raw)
  if (!q || typeof q !== 'object') return { ok: false, reason: 'no parsable PAYMENT-REQUIRED header on the 402' }
  if (q.x402Version !== 2) return { ok: false, reason: `unsupported x402Version ${q.x402Version}` }
  if (!Array.isArray(q.accepts) || !q.accepts.length) return { ok: false, reason: 'quote has no accepts entries' }
  return { ok: true, quote: q }
}

/**
 * Pick the Stellar pubnet exact requirement and validate it against every
 * pre-signing rule. Returns { ok: true, requirement, amountUnits } or
 * { ok: false, reason }.
 */
export function validateRequirement(quote, {
  perCallUnits,
  budget,
  fetchedAtMs,
  nowMs = Date.now(),
  expectedPayTo,
  payerAddress,
}) {
  const req = (quote.accepts || []).find((a) => a && a.scheme === 'exact' && a.network === STELLAR_PUBNET)
  if (!req) return { ok: false, reason: 'no exact / stellar:pubnet entry in quote' }
  if (req.asset !== USDC_PUBNET_SAC) return { ok: false, reason: `asset is not Circle USDC on pubnet: ${req.asset}` }
  if (typeof req.payTo !== 'string' || !/^G[A-Z2-7]{55}$/.test(req.payTo)) return { ok: false, reason: 'payTo is not a Stellar account address' }
  if (BLOCKED_STELLAR_ADDRESSES.has(req.payTo)) return { ok: false, reason: `payTo ${mask(req.payTo)} is a blocked address` }
  if (expectedPayTo && req.payTo !== expectedPayTo) return { ok: false, reason: `payTo ${mask(req.payTo)} != expected ${mask(expectedPayTo)}` }
  if (payerAddress && req.payTo === payerAddress) return { ok: false, reason: 'payTo is the payer itself' }
  if (typeof req.amount !== 'string' || !/^[1-9]\d*$/.test(req.amount)) return { ok: false, reason: `amount is not a positive integer string: ${req.amount}` }
  const amountUnits = BigInt(req.amount)
  if (amountUnits > BigInt(perCallUnits)) return { ok: false, reason: `quote ${units7ToUsd(amountUnits)} USDC exceeds per-call cap ${units7ToUsd(perCallUnits)}` }
  if (budget && !budget.canReserve(amountUnits)) return { ok: false, reason: `run budget exhausted (${units7ToUsd(budget.reservedUnits)} of ${units7ToUsd(budget.capUnits)} used)` }
  const t = req.maxTimeoutSeconds
  if (typeof t !== 'number' || !Number.isFinite(t) || t <= 0 || t > MAX_QUOTE_TIMEOUT_SECONDS) return { ok: false, reason: `bad maxTimeoutSeconds ${t}` }
  if (typeof fetchedAtMs !== 'number') return { ok: false, reason: 'quote fetch time unknown' }
  if (nowMs > fetchedAtMs + t * 1000 - QUOTE_SAFETY_MARGIN_MS) return { ok: false, reason: 'quote expired' }
  if (!req.extra || req.extra.areFeesSponsored !== true) return { ok: false, reason: 'quote does not sponsor fees (areFeesSponsored != true)' }
  return { ok: true, requirement: req, amountUnits }
}

function invocationMatches(contractId, fnName, args, { signer, payTo, amountUnits }) {
  if (contractId !== USDC_PUBNET_SAC) return `contract ${contractId} is not USDC`
  if (fnName !== 'transfer') return `function ${fnName} is not transfer`
  if (args.length !== 3) return `transfer has ${args.length} args`
  const [from, to, amount] = args
  if (from !== signer) return 'transfer from != payer'
  if (to !== payTo) return 'transfer to != payTo'
  if (typeof amount !== 'bigint' || amount !== BigInt(amountUnits)) return 'transfer amount != quote amount'
  return null
}

/**
 * Decode the signed XDR and confirm it authorizes exactly
 * USDC.transfer(signer, payTo, amount) and nothing else.
 */
export function verifySignedTransaction(xdrB64, { signer, payTo, amountUnits, networkPassphrase = Networks.PUBLIC }) {
  let tx
  try {
    tx = TransactionBuilder.fromXDR(xdrB64, networkPassphrase)
  } catch (e) {
    return { ok: false, reason: `signed XDR does not decode: ${redactSecrets(e?.message || e)}` }
  }
  if (!tx.operations || tx.operations.length !== 1) return { ok: false, reason: 'expected exactly one operation' }
  const op = tx.operations[0]
  if (op.type !== 'invokeHostFunction') return { ok: false, reason: `operation is ${op.type}` }
  if (op.func.switch().name !== 'hostFunctionTypeInvokeContract') return { ok: false, reason: 'host function is not invokeContract' }
  const ic = op.func.invokeContract()
  const bad = invocationMatches(
    Address.fromScAddress(ic.contractAddress()).toString(),
    ic.functionName().toString(),
    ic.args().map((a) => scValToNative(a)),
    { signer, payTo, amountUnits },
  )
  if (bad) return { ok: false, reason: `host function: ${bad}` }
  const auth = op.auth || []
  if (auth.length !== 1) return { ok: false, reason: `expected 1 auth entry, got ${auth.length}` }
  for (const entry of auth) {
    const creds = entry.credentials()
    const kind = creds.switch().name
    let addrCreds
    if (kind === 'sorobanCredentialsAddress') addrCreds = creds.address()
    else if (kind === 'sorobanCredentialsAddressV2') addrCreds = creds.addressV2()
    else return { ok: false, reason: `auth entry credential kind ${kind}` }
    if (Address.fromScAddress(addrCreds.address()).toString() !== signer) return { ok: false, reason: 'auth entry is not for the payer' }
    const inv = entry.rootInvocation()
    if (inv.subInvocations().length !== 0) return { ok: false, reason: 'auth entry has sub-invocations' }
    const fn = inv.function()
    if (fn.switch().name !== 'sorobanAuthorizedFunctionTypeContractFn') return { ok: false, reason: 'auth entry is not a contract call' }
    const c = fn.contractFn()
    const badAuth = invocationMatches(
      Address.fromScAddress(c.contractAddress()).toString(),
      c.functionName().toString(),
      c.args().map((a) => scValToNative(a)),
      { signer, payTo, amountUnits },
    )
    if (badAuth) return { ok: false, reason: `auth entry: ${badAuth}` }
  }
  return { ok: true }
}

/**
 * Policy check run INSIDE the signing callback, on the exact preimage about to
 * be signed. The simulation that produced the auth entry came from an RPC we
 * do not control, so this is the check that actually bounds what the key
 * authorizes; verifySignedTransaction afterwards is a second line.
 * Requires: pubnet network id, a single USDC.transfer(signer, payTo, amount)
 * with no sub-invocations, and an expiration ledger no later than maxLedger
 * (derived from Horizon, an independent source).
 */
export function checkAuthPreimage(preimageB64, { signer, payTo, amountUnits, maxLedger, networkPassphrase = Networks.PUBLIC }) {
  let pre
  try {
    pre = xdr.HashIdPreimage.fromXDR(preimageB64, 'base64')
  } catch {
    return 'auth preimage does not decode'
  }
  if (pre.switch().name !== 'envelopeTypeSorobanAuthorization') return `preimage type ${pre.switch().name}`
  const a = pre.sorobanAuthorization()
  if (!Buffer.from(a.networkId()).equals(hash(Buffer.from(networkPassphrase)))) return 'preimage is not for pubnet'
  const exp = Number(a.signatureExpirationLedger())
  if (!Number.isInteger(maxLedger) || exp > maxLedger) return `expiration ledger ${exp} beyond allowed ${maxLedger}`
  const inv = a.invocation()
  if (inv.subInvocations().length !== 0) return 'invocation has sub-invocations'
  const fn = inv.function()
  if (fn.switch().name !== 'sorobanAuthorizedFunctionTypeContractFn') return 'invocation is not a contract call'
  const c = fn.contractFn()
  return invocationMatches(
    Address.fromScAddress(c.contractAddress()).toString(),
    c.functionName().toString(),
    c.args().map((x) => scValToNative(x)),
    { signer, payTo, amountUnits },
  )
}

/**
 * A ClientStellarSigner that signs at most ONE auth entry, and only after
 * checkAuthPreimage passes. Anything else throws before the key is used.
 */
export function createGuardedSigner(keypair, policy) {
  const signer = keypair.publicKey()
  let used = false
  return {
    address: signer,
    /** True once a signature has been produced (it may then have left this process). */
    get signed() { return used },
    signAuthEntry: async (preimageB64) => {
      if (used) throw new Error('refusing a second auth signature for one payment')
      if (typeof policy.deadlineMs === 'number' && Date.now() > policy.deadlineMs) throw new Error('refusing to sign: quote expired')
      const bad = checkAuthPreimage(preimageB64, { ...policy, signer })
      if (bad) throw new Error(`refusing to sign: ${bad}`)
      used = true
      const signedAuthEntry = keypair.sign(hash(Buffer.from(preimageB64, 'base64'))).toString('base64')
      return { signedAuthEntry, signerAddress: signer }
    },
  }
}

async function horizonLatestLedger(fetchImpl = globalThis.fetch) {
  const r = await fetchImpl('https://horizon.stellar.org/', { signal: AbortSignal.timeout(15_000) })
  if (!r.ok) throw new Error(`horizon ${r.status}`)
  const j = await r.json()
  const n = Number(j.core_latest_ledger ?? j.history_latest_ledger)
  if (!Number.isInteger(n) || n <= 0) throw new Error('horizon returned no latest ledger')
  return n
}

/** Upper bound on the auth expiration: the quote window at >= 4 s ledgers, plus slack. */
export function maxExpirationLedger(latestLedger, maxTimeoutSeconds) {
  return latestLedger + Math.ceil(maxTimeoutSeconds / 4) + 20
}

export function encodePaymentHeader(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
}

/**
 * Build the signer from process.env.E2E_STELLAR_SECRET. Returns
 * { address, buildPayload(requirement) } and never exposes the seed.
 * Refuses blocked addresses and, when E2E_STELLAR_ADDRESS is set (or by
 * default), any wallet other than the expected one.
 */
export async function loadSignerFromEnv({
  env = process.env,
  expectedAddress = env.E2E_STELLAR_ADDRESS || CURRENT_E2E_WALLET,
  rpcUrl = env.STELLAR_RPC_URL || DEFAULT_STELLAR_RPC_URL,
} = {}) {
  const seed = (env.E2E_STELLAR_SECRET || '').trim()
  if (!seed) throw new Error('E2E_STELLAR_SECRET is not set')
  let keypair
  try {
    keypair = Keypair.fromSecret(seed)
  } catch {
    throw new Error('E2E_STELLAR_SECRET is not a valid Stellar secret seed')
  }
  const address = keypair.publicKey()
  if (BLOCKED_STELLAR_ADDRESSES.has(address)) throw new Error(`E2E_STELLAR_SECRET derives to blocked wallet ${mask(address)}; refusing`)
  if (address !== expectedAddress) throw new Error(`E2E_STELLAR_SECRET derives to ${mask(address)}, expected ${mask(expectedAddress)}; refusing`)
  const { ExactStellarScheme } = await import('@x402/stellar/exact/client')
  return {
    address,
    async buildPayload(requirement, { deadlineMs } = {}) {
      // Fresh guarded signer per payment: one signature, policy-checked.
      const maxLedger = maxExpirationLedger(await horizonLatestLedger(), requirement.maxTimeoutSeconds)
      const guarded = createGuardedSigner(keypair, {
        deadlineMs,
        payTo: requirement.payTo,
        amountUnits: BigInt(requirement.amount),
        maxLedger,
      })
      const scheme = new ExactStellarScheme(guarded, { url: rpcUrl })
      try {
        const out = await scheme.createPaymentPayload(2, requirement)
        return out.payload.transaction
      } catch (e) {
        // The library re-simulates AFTER signing, so a late failure means a
        // valid signed authorization may already be with the RPC.
        const err = new Error(redactSecrets(e?.message || String(e)))
        err.signed = guarded.signed
        throw err
      }
    },
  }
}

/** Key names and value types only (no values), so a PASS_WEAK row says what came back. */
export function describeShape(j, depth = 2) {
  const walk = (v, d) => {
    if (v === null) return 'null'
    if (Array.isArray(v)) return `[${v.length ? walk(v[0], d - 1) : ''}]`
    if (typeof v !== 'object') return typeof v
    if (d <= 0) return '{..}'
    return `{${Object.keys(v).slice(0, 12).map((k) => `${k}:${walk(v[k], d - 1)}`).join(',')}}`
  }
  return `shape=${walk(j, depth)}`.slice(0, 240)
}

/**
 * The decisive part of a router 5xx for the result row. The router wraps the
 * merchant's own error as a JSON string in `detail` (proxy.ts "Merchant
 * payment failed"), and a problem+json merchant body puts its reason after
 * ~190 characters of envelope, so a plain 200-character prefix cut it off
 * (2026-12-07 14:33 UTC firecrawl row ended at "Payment verif"). Pull the
 * merchant's status, title and detail out instead; fall back to the prefix.
 */
export function summarizeRouterFailure(json, text) {
  const flat = (s, n) => redactSecrets(String(s).replace(/\s+/g, ' ').trim()).slice(0, n)
  const fallback = flat(text ?? '', 200)
  // Never throw: a hostile or odd body must still yield the FAIL row.
  try {
    return summarizeEnvelope(json, flat) ?? fallback
  } catch {
    return fallback
  }
}

function summarizeEnvelope(json, flat) {
  if (!json || typeof json !== 'object' || typeof json.error !== 'string') return null
  const parts = [json.error]
  if (typeof json.status === 'number' || typeof json.status === 'string') parts.push(`merchant ${json.status}`)
  let inner = null
  if (typeof json.detail === 'string') {
    try { inner = JSON.parse(json.detail) } catch {}
  }
  if (inner && typeof inner === 'object') {
    if (typeof inner.title === 'string') parts.push(inner.title)
    const reason = inner.detail ?? inner.error?.message ?? inner.error ?? inner.message
    if (reason != null) parts.push(typeof reason === 'string' ? reason : JSON.stringify(reason))
  } else if (json.detail != null) {
    parts.push(typeof json.detail === 'string' ? json.detail : JSON.stringify(json.detail))
  }
  return flat(parts.join(': '), 300)
}

function unwrapRouterBody(j) {
  return j && j.success === true && j.data !== undefined ? j.data : j
}

async function readBody(res) {
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { text, json }
}

/**
 * One x402 check. Steps: unpaid request -> parse + validate quote -> (dry run
 * stops here) -> reserve budget -> sign -> verify XDR -> paid request once.
 *
 * Result: { verdict, blame, detail, http_status, latency_ms, amount_usd,
 *           settlement_tx, payer, settle_status, paid_attempted }
 * verdict: PASS | PASS_WEAK | FAIL | SKIP | OUTCOME_UNKNOWN | DRY_RUN_OK
 */
export async function payX402Once({
  url,
  method = 'POST',
  body,
  okCheck = () => true,
  signer,
  budget,
  perCallUnits,
  expectedPayTo,
  dryRun = false,
  fetchImpl = globalThis.fetch,
  timeoutMs = 120_000,
  now = () => Date.now(),
}) {
  const reqInit = () => ({
    method,
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const base = { http_status: null, latency_ms: null, amount_usd: null, settlement_tx: null, payer: null, settle_status: null, paid_attempted: false }

  // 1. Unpaid request.
  let first
  const fetchedAtMs = now()
  try {
    first = await fetchImpl(url, { ...reqInit(), redirect: 'manual', signal: AbortSignal.timeout(30_000) })
  } catch (e) {
    return { ...base, verdict: 'FAIL', blame: 'unknown', detail: `unpaid request failed: ${redactSecrets(e?.message || e)}` }
  }
  if (first.status !== 402) {
    const t = (await first.text().catch(() => '')).slice(0, 160)
    return { ...base, http_status: first.status, verdict: 'FAIL', blame: 'us', detail: `expected 402 quote, got ${first.status}: ${redactSecrets(t)}` }
  }
  const parsed = parseQuote(first.headers)
  await first.text().catch(() => '')
  if (!parsed.ok) return { ...base, http_status: 402, verdict: 'FAIL', blame: 'us', detail: parsed.reason }

  // 2. Validate before any key material is touched.
  const v = validateRequirement(parsed.quote, {
    perCallUnits, budget, fetchedAtMs, nowMs: now(), expectedPayTo, payerAddress: signer?.address,
  })
  if (!v.ok) {
    const budgetStop = /run budget exhausted/.test(v.reason)
    return { ...base, http_status: 402, verdict: budgetStop ? 'SKIP' : 'FAIL', blame: budgetStop ? 'none' : 'us', detail: `quote refused before signing: ${v.reason}` }
  }
  const amountUsd = units7ToUsd(v.amountUnits)
  if (dryRun) {
    return { ...base, http_status: 402, amount_usd: amountUsd, verdict: 'DRY_RUN_OK', blame: 'none', detail: `dry run: valid quote ${amountUsd} USDC to ${mask(v.requirement.payTo)}, not signed` }
  }
  if (!signer) return { ...base, http_status: 402, verdict: 'FAIL', blame: 'us', detail: 'no signer configured' }

  // 3. Reserve, then sign. The reservation is permanent from here on.
  if (!budget || !budget.reserve(v.amountUnits)) {
    return { ...base, http_status: 402, verdict: 'SKIP', blame: 'none', detail: 'run budget exhausted' }
  }
  let xdrB64
  try {
    xdrB64 = await signer.buildPayload(v.requirement, {
      deadlineMs: fetchedAtMs + v.requirement.maxTimeoutSeconds * 1000 - QUOTE_SAFETY_MARGIN_MS,
    })
  } catch (e) {
    const msg = redactSecrets(e?.message || e).slice(0, 200)
    if (e?.signed) {
      // Signed, then the library's post-sign simulate failed: the RPC may hold
      // a submittable authorization. Not retried; needs an on-chain check.
      return { ...base, paid_attempted: true, http_status: 402, amount_usd: amountUsd, payer: signer.address, verdict: 'OUTCOME_UNKNOWN', blame: 'unknown', detail: `failed after signing (signed auth reached the RPC, not sent to router): ${msg}; not retried; check chain by payer` }
    }
    return { ...base, http_status: 402, amount_usd: amountUsd, verdict: 'FAIL', blame: 'us', detail: `building signed payload failed before signing: ${msg}` }
  }
  // From here a signature exists and the RPC has seen it during the library's
  // post-sign simulate, so a stop is OUTCOME_UNKNOWN, never "not paid".
  const signedNotSent = (why) => ({
    ...base, paid_attempted: true, http_status: 402, amount_usd: amountUsd, payer: signer.address,
    verdict: 'OUTCOME_UNKNOWN', blame: 'unknown', detail: `${why}; not sent to router, but the signed auth reached the RPC; check chain by payer`,
  })
  const check = verifySignedTransaction(xdrB64, { signer: signer.address, payTo: v.requirement.payTo, amountUnits: v.amountUnits })
  if (!check.ok) return signedNotSent(`signed payload failed self-check: ${check.reason}`)
  if (now() > fetchedAtMs + v.requirement.maxTimeoutSeconds * 1000 - QUOTE_SAFETY_MARGIN_MS) {
    return signedNotSent('quote expired while signing')
  }
  const header = encodePaymentHeader({
    x402Version: 2,
    resource: parsed.quote.resource,
    accepted: v.requirement,
    payload: { transaction: xdrB64 },
  })

  // 4. Paid request, exactly once.
  const t0 = now()
  let res
  try {
    const init = reqInit()
    init.headers['payment-signature'] = header
    // redirect: 'manual' so the payment header can never be forwarded to
    // another host by a 307/308.
    res = await fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
  } catch (e) {
    return {
      ...base, paid_attempted: true, amount_usd: amountUsd, payer: signer.address, latency_ms: now() - t0,
      verdict: 'OUTCOME_UNKNOWN', blame: 'unknown',
      detail: `paid request sent, no response (${redactSecrets(e?.name || e?.message || e)}); not retried; check the ledger by payer`,
    }
  }
  let out
  try {
    out = await readBody(res)
  } catch (e) {
    return {
      ...base, paid_attempted: true, http_status: res.status, amount_usd: amountUsd, payer: signer.address, latency_ms: now() - t0,
      verdict: 'OUTCOME_UNKNOWN', blame: 'unknown', detail: `response body lost (${redactSecrets(e?.name || e?.message || e)}); not retried`,
    }
  }
  const latency = now() - t0
  const receipt = decodeB64Json(res.headers.get('payment-response'))
  const settleStatus = res.headers.get('x-payment-settle-status')
  const txHash = (receipt && receipt.success && receipt.transaction) || res.headers.get('x-payment-tx') || null
  const common = {
    ...base, paid_attempted: true, http_status: res.status, latency_ms: latency, amount_usd: amountUsd,
    settlement_tx: txHash, payer: signer.address, settle_status: settleStatus,
  }
  const snippet = redactSecrets(out.text.replace(/\s+/g, ' ').slice(0, 200))
  if (res.status === 200) {
    if (settleStatus && settleStatus !== 'settled') {
      return { ...common, verdict: 'FAIL', blame: 'us', detail: `served but settlement ${settleStatus}${receipt?.errorReason ? `: ${receipt.errorReason}` : ''}` }
    }
    if (!txHash) return { ...common, verdict: 'PASS_WEAK', blame: 'none', detail: '200 but no settlement tx in headers (manual check)' }
    if (out.json && okCheck(unwrapRouterBody(out.json))) return { ...common, verdict: 'PASS', blame: 'none', detail: 'x402 paid, settled, valid upstream body' }
    return { ...common, verdict: 'PASS_WEAK', blame: 'none', detail: `x402 paid and settled, body shape unexpected (manual check); ${describeShape(out.json)}` }
  }
  if (res.status >= 300 && res.status < 400) {
    return { ...common, verdict: 'OUTCOME_UNKNOWN', blame: 'us', detail: `router answered the paid request with redirect ${res.status} (not followed); not retried; check the ledger by payer` }
  }
  if (res.status === 402) return { ...common, verdict: 'FAIL', blame: 'us', detail: `router rejected payment (402, not settled): ${snippet}` }
  if (res.status >= 500) return { ...common, verdict: 'FAIL', blame: res.status === 502 ? 'merchant' : 'us', detail: `${res.status} (router does not settle on merchant failure): ${summarizeRouterFailure(out.json, out.text)}` }
  return { ...common, verdict: 'FAIL', blame: 'unknown', detail: `${res.status}: ${snippet}` }
}

/** Public ledger row for a settlement tx; tolerant of absence and of a missing protocol field. */
export async function lookupLedgerByTx(base, tx, { fetchImpl = globalThis.fetch } = {}) {
  if (!/^[0-9a-f]{64}$/i.test(String(tx || ''))) return null
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetchImpl(`${base}/v1/ledger?tx=${tx}`, { signal: AbortSignal.timeout(15_000) })
      if (r.status === 429 || r.status === 503 || r.status === 404) {
        await new Promise((ok) => setTimeout(ok, 1500))
        continue
      }
      if (!r.ok) return null
      const j = await r.json()
      const e = j?.entry
      if (!e) return null
      return { order_id: e.order_id ?? null, protocol: e.protocol ?? null, status: e.status ?? null, settlement_status: e.settlement_status ?? null }
    } catch {
      return null
    }
  }
  return null
}

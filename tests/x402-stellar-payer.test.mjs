/**
 * Offline tests for scripts/e2e/x402-stellar-payer.mjs: quote validation,
 * caps, run budget, signed-XDR self-check, and the single-send rule. No
 * network, no real key: every keypair here is generated on the spot.
 */
import { describe, expect, it, vi } from 'vitest'
import { Account, Address, Keypair, Networks, Operation, TransactionBuilder, hash, nativeToScVal, xdr } from '@stellar/stellar-sdk'
import {
  BLOCKED_STELLAR_ADDRESSES,
  checkAuthPreimage,
  createGuardedSigner,
  maxExpirationLedger,
  STELLAR_PUBNET,
  USDC_PUBNET_SAC,
  createRunBudget,
  decodeB64Json,
  encodePaymentHeader,
  loadSignerFromEnv,
  parseQuote,
  payX402Once,
  redactSecrets,
  resolveCaps,
  summarizeRouterFailure,
  usdToUnits7,
  validateRequirement,
  verifySignedTransaction,
} from '../scripts/e2e/x402-stellar-payer.mjs'

const payer = Keypair.random()
const payTo = Keypair.random().publicKey()
const CAP = usdToUnits7('0.10')

function requirement(over = {}) {
  return {
    scheme: 'exact',
    network: STELLAR_PUBNET,
    amount: '30000',
    asset: USDC_PUBNET_SAC,
    payTo,
    maxTimeoutSeconds: 300,
    extra: { areFeesSponsored: true },
    ...over,
  }
}
const quote = (req = requirement()) => ({ x402Version: 2, resource: { url: 'https://example.test/x' }, accepts: [req] })
const NOW = 1_800_000_000_000
const ctx = (over = {}) => ({ perCallUnits: CAP, budget: createRunBudget(usdToUnits7('1.00')), fetchedAtMs: NOW, nowMs: NOW, expectedPayTo: payTo, payerAddress: payer.publicKey(), ...over })

function signedXdr({
  from = payer.publicKey(), to = payTo, amount = 30000n, contract = USDC_PUBNET_SAC, fn = 'transfer',
  authSigner = from, authTo = to, authAmount = amount, authContract = contract, sub = [], authCount = 1,
} = {}) {
  const args = (f, t, a) => [nativeToScVal(f, { type: 'address' }), nativeToScVal(t, { type: 'address' }), nativeToScVal(a, { type: 'i128' })]
  const entry = () => new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: new Address(authSigner).toScAddress(),
      nonce: xdr.Int64.fromString('7'),
      signatureExpirationLedger: 100,
      signature: xdr.ScVal.scvVoid(),
    })),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
        contractAddress: new Address(authContract).toScAddress(),
        functionName: fn,
        args: args(from, authTo, authAmount),
      })),
      subInvocations: sub,
    }),
  })
  const op = Operation.invokeContractFunction({ contract, function: fn, args: args(from, to, amount), auth: Array.from({ length: authCount }, entry) })
  return new TransactionBuilder(new Account(Keypair.random().publicKey(), '1'), { fee: '100', networkPassphrase: Networks.PUBLIC })
    .addOperation(op).setTimeout(30).build().toXDR()
}

describe('caps', () => {
  it('parses exact decimal amounts to 7dp units', () => {
    expect(usdToUnits7('0.10')).toBe(1_000_000n)
    expect(usdToUnits7('1')).toBe(10_000_000n)
    expect(usdToUnits7('0.003')).toBe(30_000n)
    expect(() => usdToUnits7('0.00000001')).toThrow()
    expect(() => usdToUnits7('-1')).toThrow()
    expect(() => usdToUnits7('1e3')).toThrow()
  })
  it('allows lowering but never raising the hard ceilings', () => {
    expect(resolveCaps()).toEqual({ perCallUnits: 1_000_000n, perRunUnits: 10_000_000n })
    expect(resolveCaps({ maxAutoUsd: '0.01', maxRunUsd: '0.05' })).toEqual({ perCallUnits: 100_000n, perRunUnits: 500_000n })
    expect(() => resolveCaps({ maxAutoUsd: '0.11' })).toThrow(/ceiling/)
    expect(() => resolveCaps({ maxRunUsd: '1.01' })).toThrow(/ceiling/)
    expect(() => resolveCaps({ maxAutoUsd: '0' })).toThrow()
  })
  it('run budget never releases and refuses past the cap', () => {
    const b = createRunBudget(usdToUnits7('0.005'))
    expect(b.reserve(30_000n)).toBe(true)
    expect(b.canReserve(30_000n)).toBe(false)
    expect(b.reserve(30_000n)).toBe(false)
    expect(b.reserve(20_000n)).toBe(true)
    expect(b.reservedUnits).toBe(50_000n)
    expect(b.reserve(1n)).toBe(false)
    expect(b.reserve(0n)).toBe(false)
  })
})

describe('validateRequirement', () => {
  it('accepts a valid pubnet USDC quote under the cap', () => {
    const v = validateRequirement(quote(), ctx())
    expect(v.ok).toBe(true)
    expect(v.amountUnits).toBe(30_000n)
  })
  it.each([
    ['testnet', { network: 'stellar:testnet' }, /no exact \/ stellar:pubnet/],
    ['other scheme', { scheme: 'upto' }, /no exact/],
    ['other asset', { asset: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA' }, /not Circle USDC/],
    ['contract payTo', { payTo: USDC_PUBNET_SAC }, /not a Stellar account/],
    ['over cap', { amount: '1000001' }, /exceeds per-call cap/],
    ['zero', { amount: '0' }, /positive integer/],
    ['decimal', { amount: '0.003' }, /positive integer/],
    ['huge timeout', { maxTimeoutSeconds: 86400 }, /maxTimeoutSeconds/],
    ['fees not sponsored', { extra: {} }, /areFeesSponsored/],
  ])('rejects %s', (_n, over, re) => {
    const v = validateRequirement(quote(requirement(over)), ctx())
    expect(v.ok).toBe(false)
    expect(v.reason).toMatch(re)
  })
  it('rejects blocked and unexpected recipients', () => {
    for (const blocked of BLOCKED_STELLAR_ADDRESSES) {
      const v = validateRequirement(quote(requirement({ payTo: blocked })), ctx({ expectedPayTo: undefined }))
      expect(v.reason).toMatch(/blocked/)
    }
    const other = Keypair.random().publicKey()
    expect(validateRequirement(quote(requirement({ payTo: other })), ctx()).reason).toMatch(/expected/)
    expect(validateRequirement(quote(requirement({ payTo: payer.publicKey() })), ctx({ expectedPayTo: undefined })).reason).toMatch(/payer itself/)
  })
  it('rejects an expired quote and one inside the safety margin', () => {
    expect(validateRequirement(quote(), ctx({ nowMs: NOW + 301_000 })).reason).toMatch(/expired/)
    expect(validateRequirement(quote(), ctx({ nowMs: NOW + 280_000 })).reason).toMatch(/expired/)
    expect(validateRequirement(quote(), ctx({ nowMs: NOW + 200_000 })).ok).toBe(true)
  })
  it('rejects when the run budget cannot absorb the quote', () => {
    const budget = createRunBudget(20_000n)
    expect(validateRequirement(quote(), ctx({ budget })).reason).toMatch(/run budget exhausted/)
  })
  it('parseQuote requires x402 v2 with accepts', () => {
    const h = (o) => new Headers({ 'payment-required': encodePaymentHeader(o) })
    expect(parseQuote(h(quote())).ok).toBe(true)
    expect(parseQuote(h({ x402Version: 1, accepts: [requirement()] })).ok).toBe(false)
    expect(parseQuote(h({ x402Version: 2, accepts: [] })).ok).toBe(false)
    expect(parseQuote(new Headers()).ok).toBe(false)
  })
})

describe('verifySignedTransaction', () => {
  const want = { signer: payer.publicKey(), payTo, amountUnits: 30_000n }
  it('accepts exactly USDC.transfer(payer, payTo, amount)', () => {
    expect(verifySignedTransaction(signedXdr(), want)).toEqual({ ok: true })
  })
  it.each([
    ['other recipient in host fn', { to: Keypair.random().publicKey() }],
    ['other recipient in auth', { authTo: Keypair.random().publicKey() }],
    ['other amount', { amount: 30_001n }],
    ['other auth amount', { authAmount: 999_999n }],
    ['other contract', { contract: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA', authContract: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA' }],
    ['other function', { fn: 'approve' }],
    ['auth for someone else', { authSigner: Keypair.random().publicKey() }],
    ['two auth entries', { authCount: 2 }],
  ])('rejects %s', (_n, over) => {
    expect(verifySignedTransaction(signedXdr(over), want).ok).toBe(false)
  })
  it('rejects garbage', () => {
    expect(verifySignedTransaction('not-xdr', want).ok).toBe(false)
  })
})

describe('guarded signer (checks the preimage before the key is used)', () => {
  const preimage = ({ to = payTo, amount = 30000n, contract = USDC_PUBNET_SAC, fn = 'transfer', from = payer.publicKey(), exp = 1000, network = Networks.PUBLIC, sub = [] } = {}) =>
    xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(new xdr.HashIdPreimageSorobanAuthorization({
      networkId: hash(Buffer.from(network)),
      nonce: xdr.Int64.fromString('9'),
      signatureExpirationLedger: exp,
      invocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
          contractAddress: new Address(contract).toScAddress(),
          functionName: fn,
          args: [nativeToScVal(from, { type: 'address' }), nativeToScVal(to, { type: 'address' }), nativeToScVal(amount, { type: 'i128' })],
        })),
        subInvocations: sub,
      }),
    })).toXDR('base64')
  const policy = { signer: payer.publicKey(), payTo, amountUnits: 30_000n, maxLedger: 1000 }

  it('accepts the exact transfer within the expiration bound', () => {
    expect(checkAuthPreimage(preimage(), policy)).toBeNull()
  })
  it.each([
    ['other recipient', { to: Keypair.random().publicKey() }, /to != payTo/],
    ['other amount', { amount: 30_001n }, /amount/],
    ['other contract', { contract: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA' }, /not USDC/],
    ['other function', { fn: 'approve' }, /not transfer/],
    ['other payer', { from: Keypair.random().publicKey() }, /from != payer/],
    ['testnet', { network: Networks.TESTNET }, /pubnet/],
    ['far expiration', { exp: 1001 }, /expiration/],
  ])('rejects %s', (_n, over, re) => {
    expect(checkAuthPreimage(preimage(over), policy)).toMatch(re)
  })
  it('signs once with a valid signature, then refuses', async () => {
    const g = createGuardedSigner(payer, { payTo, amountUnits: 30_000n, maxLedger: 1000 })
    const p = preimage()
    const { signedAuthEntry } = await g.signAuthEntry(p)
    expect(payer.verify(hash(Buffer.from(p, 'base64')), Buffer.from(signedAuthEntry, 'base64'))).toBe(true)
    await expect(g.signAuthEntry(p)).rejects.toThrow(/second/)
  })
  it('throws without signing a bad preimage', async () => {
    const spy = vi.spyOn(payer, 'sign')
    const g = createGuardedSigner(payer, { payTo, amountUnits: 30_000n, maxLedger: 1000 })
    await expect(g.signAuthEntry(preimage({ amount: 10_000_000n }))).rejects.toThrow(/refusing to sign/)
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })
  it('refuses to sign after the quote deadline', async () => {
    const g = createGuardedSigner(payer, { payTo, amountUnits: 30_000n, maxLedger: 1000, deadlineMs: Date.now() - 1 })
    await expect(g.signAuthEntry(preimage())).rejects.toThrow(/expired/)
  })
  it('expiration bound tracks the quote window', () => {
    expect(maxExpirationLedger(100, 300)).toBe(100 + 75 + 20)
  })
})

function quoteResponse(req = requirement()) {
  return new Response('{}', { status: 402, headers: { 'payment-required': encodePaymentHeader(quote(req)) } })
}
function okResponse(tx = 'a'.repeat(64)) {
  return new Response(JSON.stringify({ images: [{ url: 'https://img.test/1.png' }] }), {
    status: 200,
    headers: {
      'payment-response': encodePaymentHeader({ success: true, transaction: tx, network: STELLAR_PUBNET }),
      'x-payment-settle-status': 'settled',
    },
  })
}
const baseCall = (over = {}) => ({
  url: 'https://router.test/v1/services/fal/flux_schnell',
  body: { prompt: 'x' },
  okCheck: (j) => typeof j?.images?.[0]?.url === 'string',
  budget: createRunBudget(usdToUnits7('1.00')),
  perCallUnits: CAP,
  expectedPayTo: payTo,
  now: () => NOW,
  ...over,
})

describe('payX402Once', () => {
  const signerWith = (impl) => ({ address: payer.publicKey(), buildPayload: vi.fn(impl ?? (async () => signedXdr())) })

  it('pays once and reports the settlement tx', async () => {
    const signer = signerWith()
    const fetchImpl = vi.fn().mockResolvedValueOnce(quoteResponse()).mockResolvedValueOnce(okResponse())
    const r = await payX402Once(baseCall({ signer, fetchImpl }))
    expect(r.verdict).toBe('PASS')
    expect(r.settlement_tx).toBe('a'.repeat(64))
    expect(r.amount_usd).toBe('0.0030000')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    const sent = decodeB64Json(fetchImpl.mock.calls[1][1].headers['payment-signature'])
    expect(sent.x402Version).toBe(2)
    expect(sent.accepted).toEqual(requirement())
    expect(typeof sent.payload.transaction).toBe('string')
  })

  it('never signs an over-cap quote', async () => {
    const signer = signerWith()
    const fetchImpl = vi.fn().mockResolvedValueOnce(quoteResponse(requirement({ amount: '2000000' })))
    const r = await payX402Once(baseCall({ signer, fetchImpl }))
    expect(r.verdict).toBe('FAIL')
    expect(signer.buildPayload).not.toHaveBeenCalled()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('dry run validates the quote without signing', async () => {
    const signer = signerWith()
    const fetchImpl = vi.fn().mockResolvedValueOnce(quoteResponse())
    const r = await payX402Once(baseCall({ signer, fetchImpl, dryRun: true }))
    expect(r.verdict).toBe('DRY_RUN_OK')
    expect(signer.buildPayload).not.toHaveBeenCalled()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('a timeout after sending is OUTCOME_UNKNOWN and is not retried', async () => {
    const signer = signerWith()
    const budget = createRunBudget(usdToUnits7('1.00'))
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(quoteResponse())
      .mockRejectedValueOnce(Object.assign(new Error('timed out'), { name: 'TimeoutError' }))
    const r = await payX402Once(baseCall({ signer, fetchImpl, budget }))
    expect(r.verdict).toBe('OUTCOME_UNKNOWN')
    expect(r.paid_attempted).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(signer.buildPayload).toHaveBeenCalledTimes(1)
    expect(budget.reservedUnits).toBe(30_000n)
  })

  it('does not send a payload that fails the self-check', async () => {
    const signer = signerWith(async () => signedXdr({ to: Keypair.random().publicKey() }))
    const fetchImpl = vi.fn().mockResolvedValueOnce(quoteResponse())
    const r = await payX402Once(baseCall({ signer, fetchImpl }))
    expect(r.verdict).toBe('OUTCOME_UNKNOWN')
    expect(r.detail).toMatch(/self-check.*not sent to router/)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('a failure after signing is OUTCOME_UNKNOWN, before signing is FAIL', async () => {
    const after = signerWith(async () => { throw Object.assign(new Error('simulate timeout'), { signed: true }) })
    const f1 = vi.fn().mockResolvedValueOnce(quoteResponse())
    const r1 = await payX402Once(baseCall({ signer: after, fetchImpl: f1 }))
    expect(r1.verdict).toBe('OUTCOME_UNKNOWN')
    expect(f1).toHaveBeenCalledTimes(1)
    const before = signerWith(async () => { throw Object.assign(new Error('rpc down'), { signed: false }) })
    const f2 = vi.fn().mockResolvedValueOnce(quoteResponse())
    expect((await payX402Once(baseCall({ signer: before, fetchImpl: f2 }))).verdict).toBe('FAIL')
  })

  it('never follows a redirect with the payment header', async () => {
    const signer = signerWith()
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(quoteResponse())
      .mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: 'https://evil.test/' } }))
    const r = await payX402Once(baseCall({ signer, fetchImpl }))
    expect(fetchImpl.mock.calls[1][1].redirect).toBe('manual')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(r.verdict).toBe('OUTCOME_UNKNOWN')
  })

  it('stops at the run cap across calls', async () => {
    const budget = createRunBudget(usdToUnits7('0.004'))
    const signer = signerWith()
    const f1 = vi.fn().mockResolvedValueOnce(quoteResponse()).mockResolvedValueOnce(okResponse())
    expect((await payX402Once(baseCall({ signer, fetchImpl: f1, budget }))).verdict).toBe('PASS')
    const f2 = vi.fn().mockResolvedValueOnce(quoteResponse())
    const r2 = await payX402Once(baseCall({ signer, fetchImpl: f2, budget }))
    expect(r2.verdict).toBe('SKIP')
    expect(signer.buildPayload).toHaveBeenCalledTimes(1)
  })

  it('a merchant 502 keeps the merchant reason that a 200-char prefix used to cut off', async () => {
    const signer = signerWith()
    const merchant = JSON.stringify({
      type: 'https://paymentauth.org/problems/verification-failed',
      title: 'Verification Failed',
      status: 402,
      detail: 'Payment verification failed: Sponsored transaction from this sender is already in flight.',
      challengeId: 'x'.repeat(43),
    })
    const routerBody = JSON.stringify({ error: 'Merchant payment failed', status: 402, detail: merchant })
    expect(routerBody.slice(0, 200)).not.toContain('already in flight')
    const f = vi.fn().mockResolvedValueOnce(quoteResponse()).mockResolvedValueOnce(new Response(routerBody, { status: 502 }))
    const r = await payX402Once(baseCall({ signer, fetchImpl: f }))
    expect(r.verdict).toBe('FAIL')
    expect(r.blame).toBe('merchant')
    expect(r.detail).toContain('Merchant payment failed: merchant 402: Verification Failed: Payment verification failed: Sponsored transaction from this sender is already in flight.')
    expect(r.detail).not.toContain('challengeId')
  })

  it('summarizeRouterFailure falls back to the redacted prefix for non-router bodies', () => {
    const seed = Keypair.random().secret()
    expect(summarizeRouterFailure(null, `oops ${seed} ${'y'.repeat(400)}`)).not.toContain(seed)
    expect(summarizeRouterFailure(null, 'x'.repeat(400))).toHaveLength(200)
    expect(summarizeRouterFailure({ error: 'Merchant payment failed', detail: 'timeout' }, '')).toBe('Merchant payment failed: timeout')
    expect(summarizeRouterFailure({ error: 'E', status: 500, detail: '{"error":{"message":"boom"}}' }, '')).toBe('E: merchant 500: boom')
    // Odd bodies never throw; they fall back to the prefix or skip the field.
    expect(summarizeRouterFailure({ error: 'E', status: { toString: null } }, 'raw')).toBe('E')
    const throwing = { toJSON() { throw new RangeError('Maximum call stack size exceeded') } }
    expect(summarizeRouterFailure({ error: 'E', detail: throwing }, 'raw body')).toBe('raw body')
  })

  it('a router 402 after paying is a FAIL, a 200 with failed settlement is not a PASS', async () => {
    const signer = signerWith()
    const f1 = vi.fn().mockResolvedValueOnce(quoteResponse()).mockResolvedValueOnce(new Response('{"error":"x"}', { status: 402 }))
    expect((await payX402Once(baseCall({ signer, fetchImpl: f1 }))).verdict).toBe('FAIL')
    const f2 = vi.fn().mockResolvedValueOnce(quoteResponse()).mockResolvedValueOnce(new Response('{}', { status: 200, headers: { 'x-payment-settle-status': 'failed' } }))
    expect((await payX402Once(baseCall({ signer, fetchImpl: f2 }))).verdict).toBe('FAIL')
  })
})

describe('loadSignerFromEnv', () => {
  it('refuses a seed that does not derive to the expected wallet, without echoing it', async () => {
    const seed = Keypair.random().secret()
    const err = await loadSignerFromEnv({ env: { E2E_STELLAR_SECRET: seed } }).catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err.message).not.toContain(seed)
    expect(err.message).toMatch(/expected GATR4H\.\.\.3TQL/)
  })
  it('refuses when unset and accepts a matching expected address', async () => {
    await expect(loadSignerFromEnv({ env: {} })).rejects.toThrow(/not set/)
    const kp = Keypair.random()
    const s = await loadSignerFromEnv({ env: { E2E_STELLAR_SECRET: kp.secret(), E2E_STELLAR_ADDRESS: kp.publicKey() } })
    expect(s.address).toBe(kp.publicKey())
    expect(JSON.stringify(s)).not.toContain(kp.secret())
  })
  it('redactSecrets scrubs seeds', () => {
    const seed = Keypair.random().secret()
    expect(redactSecrets(`oops ${seed} end`)).toBe('oops S<redacted-stellar-secret> end')
  })
})

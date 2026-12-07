/**
 * Signature-expiration headroom for x402 exact on Stellar.
 *
 * These run the REAL @x402/stellar `validateAuthEntries` (the method verify
 * and settle's re-verify both call) on hand-built auth entries, so a library
 * upgrade that moves the check or changes its arguments fails here.
 *
 * Every "passes the expiration check" entry carries one sub-invocation, which
 * the library rejects right AFTER the expiration comparison with
 * `invalid_exact_stellar_payload_has_subinvocations`. Seeing that reason
 * proves the expiration check passed without needing a live simulation.
 */
import { describe, it, expect, vi } from 'vitest'
import { Address, Keypair, xdr } from '@stellar/stellar-sdk'
import { createEd25519Signer, getUsdcAddress } from '@x402/stellar'
import { ExactStellarScheme } from '@x402/stellar/exact/facilitator'
import {
  allowLedgerEstimateDrift,
  SIGNATURE_EXPIRATION_HEADROOM_LEDGERS,
} from './stellar-x402-server'

const NETWORK = 'stellar:pubnet' as const
const MAX_TIMEOUT_SECONDS = 300
const LIBRARY_TOLERANCE = 2
const TOO_FAR = 'invalid_exact_stellar_signature_expiration_too_far'
const PASSED_EXPIRATION = 'invalid_exact_stellar_payload_has_subinvocations'

const facilitatorKey = Keypair.random()
const payer = Keypair.random().publicKey()
const usdc = getUsdcAddress(NETWORK)

function newScheme(): ExactStellarScheme {
  return new ExactStellarScheme([createEd25519Signer(facilitatorKey.secret(), NETWORK)], {
    rpcConfig: { url: 'https://rpc.invalid' },
  })
}

function invocation(subs: xdr.SorobanAuthorizedInvocation[] = []): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(usdc).toScAddress(),
        functionName: 'transfer',
        args: [],
      }),
    ),
    subInvocations: subs,
  })
}

function authEntry(
  address: string,
  expirationLedger: number,
  opts: { withSubInvocation?: boolean; sourceAccount?: boolean } = {},
): xdr.SorobanAuthorizationEntry {
  const credentials = opts.sourceAccount
    ? xdr.SorobanCredentials.sorobanCredentialsSourceAccount()
    : xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({
          address: new Address(address).toScAddress(),
          nonce: xdr.Int64.fromString('1'),
          signatureExpirationLedger: expirationLedger,
          signature: xdr.ScVal.scvVoid(),
        }),
      )
  return new xdr.SorobanAuthorizationEntry({
    credentials,
    rootInvocation: invocation(opts.withSubInvocation === false ? [] : [invocation()]),
  })
}

type Validate = (
  invokeOp: unknown,
  facilitatorAddresses: Set<string>,
  fromAddress: string,
  maxLedger: number,
  transaction: unknown,
  simResponse: unknown,
) => { invalidReason?: string } | undefined

function validator(scheme: ExactStellarScheme): Validate {
  const fn = (scheme as unknown as { validateAuthEntries: Validate }).validateAuthEntries
  return (...args) => fn.apply(scheme, args)
}

/** The library's ceiling: currentLedger + ceil(maxTimeoutSeconds / estimate). */
function libraryMaxLedger(currentLedger: number, estimateSeconds: number): number {
  return currentLedger + Math.ceil(MAX_TIMEOUT_SECONDS / estimateSeconds)
}

function reasonFor(scheme: ExactStellarScheme, entry: xdr.SorobanAuthorizationEntry, maxLedger: number) {
  const facilitators = new Set([facilitatorKey.publicKey()])
  return validator(scheme)({ auth: [entry] }, facilitators, payer, maxLedger, {}, {})?.invalidReason
}

describe('signature expiration headroom (real @x402/stellar validateAuthEntries)', () => {
  // Client signs at ledger L0 while the estimate reads 5 s; the router
  // settles a few ledgers later while it reads 6 s. 2026-12-07 14:05 UTC.
  const L0 = 60_000_000
  const clientExpiration = libraryMaxLedger(L0, 5) // L0 + 60
  const settleLedger = L0 + 3 // ~17 s upstream
  const settleMaxLedger = libraryMaxLedger(settleLedger, 6) // L0 + 53

  it('reproduces the failure on the unpatched library', () => {
    expect(reasonFor(newScheme(), authEntry(payer, clientExpiration), settleMaxLedger)).toBe(TOO_FAR)
  })

  it('estimate 5 at sign and 6 at settle now passes the expiration check', () => {
    const scheme = newScheme()
    expect(allowLedgerEstimateDrift(scheme)).toBe(true)
    expect(reasonFor(scheme, authEntry(payer, clientExpiration), settleMaxLedger)).toBe(PASSED_EXPIRATION)
  })

  it('estimate 5 at sign and 6 at verify, same ledger, no longer 402s', () => {
    const scheme = newScheme()
    allowLedgerEstimateDrift(scheme)
    expect(reasonFor(scheme, authEntry(payer, clientExpiration), libraryMaxLedger(L0, 6))).toBe(PASSED_EXPIRATION)
  })

  it('estimate 4 at sign and 5 at verify passes too (largest adjacent gap at or above 4 s)', () => {
    const scheme = newScheme()
    allowLedgerEstimateDrift(scheme)
    expect(reasonFor(scheme, authEntry(payer, libraryMaxLedger(L0, 4)), libraryMaxLedger(L0, 5))).toBe(
      PASSED_EXPIRATION,
    )
  })

  it('accepts exactly the new ceiling and rejects one ledger past it', () => {
    const scheme = newScheme()
    allowLedgerEstimateDrift(scheme)
    const maxLedger = libraryMaxLedger(L0, 5)
    const ceiling = maxLedger + LIBRARY_TOLERANCE + SIGNATURE_EXPIRATION_HEADROOM_LEDGERS
    expect(ceiling - L0).toBe(77)
    expect(reasonFor(scheme, authEntry(payer, ceiling), maxLedger)).toBe(PASSED_EXPIRATION)
    expect(reasonFor(scheme, authEntry(payer, ceiling + 1), maxLedger)).toBe(TOO_FAR)
  })

  it('still rejects an expiration far in the future', () => {
    const scheme = newScheme()
    allowLedgerEstimateDrift(scheme)
    expect(reasonFor(scheme, authEntry(payer, L0 + 100_000), libraryMaxLedger(L0, 5))).toBe(TOO_FAR)
  })

  it('leaves the other auth checks unchanged', () => {
    const scheme = newScheme()
    allowLedgerEstimateDrift(scheme)
    const maxLedger = libraryMaxLedger(L0, 5)
    expect(
      reasonFor(scheme, authEntry(facilitatorKey.publicKey(), L0 + 10), maxLedger),
    ).toBe('invalid_exact_stellar_payload_facilitator_in_auth')
    expect(
      reasonFor(scheme, authEntry(payer, L0 + 10, { sourceAccount: true }), maxLedger),
    ).toBe('invalid_exact_stellar_payload_unsupported_credential_type')
    expect(
      validator(scheme)({ auth: [] }, new Set([facilitatorKey.publicKey()]), payer, maxLedger, {}, {})?.invalidReason,
    ).toBe('invalid_exact_stellar_payload_no_auth_entries')
    // Facilitator in auth is still rejected even with an expiration that
    // only the headroom admits.
    expect(
      reasonFor(scheme, authEntry(facilitatorKey.publicKey(), maxLedger + LIBRARY_TOLERANCE + 5), maxLedger),
    ).toBe('invalid_exact_stellar_payload_facilitator_in_auth')
  })

  it('does not patch, and logs, when the library method no longer matches', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const fake = { validateAuthEntries: (_a: unknown) => undefined } as unknown as ExactStellarScheme
    const before = (fake as unknown as { validateAuthEntries: unknown }).validateAuthEntries
    expect(allowLedgerEstimateDrift(fake)).toBe(false)
    expect((fake as unknown as { validateAuthEntries: unknown }).validateAuthEntries).toBe(before)
    expect(allowLedgerEstimateDrift({} as unknown as ExactStellarScheme)).toBe(false)
    expect(errSpy).toHaveBeenCalled()
    errSpy.mockRestore()
  })
})

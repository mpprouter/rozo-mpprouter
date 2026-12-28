/**
 * Address screening: an operator-supplied list refuses payments and
 * registrations before anything is verified, submitted or stored.
 */
import { Account, Asset, Keypair, Operation, TransactionBuilder, Networks, nativeToScVal, Address } from '@stellar/stellar-sdk'
import { Credential } from 'mppx'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RouterEnv } from '../src/router-env'

const inner = vi.hoisted(() => vi.fn(async () => new Response('served')))
vi.mock('../src/routes/proxy-core', () => ({ createProxyHandler: () => inner }))

import { handleProxy } from '../src/routes/proxy'
import { addressScreen, parseBlockedAddresses, ScreeningUnavailableError, type ScreeningEnv } from '../src/screening/address-screen'
import { screenJsonBody } from '../src/screening/screen-request'

const BLOCKED = Keypair.random().publicKey()
const PAYER = Keypair.random().publicKey()
const POOL = Keypair.random().publicKey()
const EVM = '0x' + 'aB'.repeat(20)
const ctx = {} as ExecutionContext
const env = (list?: string) => ({ STELLAR_NETWORK: 'stellar:pubnet', BLOCKED_ADDRESSES: list }) as unknown as RouterEnv & ScreeningEnv
const b64 = (value: unknown) => btoa(JSON.stringify(value))

function transferXdr(from: string, source = PAYER): string {
  return new TransactionBuilder(new Account(source, '1'), { fee: '100', networkPassphrase: Networks.PUBLIC })
    .addOperation(Operation.invokeContractFunction({
      contract: Asset.native().contractId(Networks.PUBLIC),
      function: 'transfer',
      args: [new Address(from).toScVal(), new Address(POOL).toScVal(), nativeToScVal(1n, { type: 'i128' })],
    }))
    .setTimeout(0).build().toXDR()
}

const x402 = (from: string) => b64({
  x402Version: 2,
  resource: { url: 'https://router.example.com/v1/services/x/y' },
  accepted: { scheme: 'exact', network: 'stellar:pubnet', asset: 'USDC', amount: '1', payTo: POOL, maxTimeoutSeconds: 60, extra: {} },
  payload: { transaction: transferXdr(from) },
})

const mpp = (source: string, payload: Record<string, unknown> = {}) => Credential.serialize({
  challenge: { id: 'c1', realm: 'router.example.com', method: 'stellar', intent: 'charge', request: { amount: '1' } },
  payload,
  source: `did:pkh:stellar:pubnet:${source}`,
} as never)

const call = (headers: Record<string, string>, list?: string) =>
  handleProxy(new Request('https://router.example.com/v1/services/x/y', { method: 'POST', headers }), env(list), ctx)

beforeEach(() => inner.mockClear())

describe('paid calls', () => {
  it.each([
    ['x402 payment-signature', () => ({ 'payment-signature': x402(BLOCKED) })],
    ['x402 authorization', () => ({ authorization: `Payment ${x402(BLOCKED)}` })],
    ['MPP credential source', () => ({ authorization: mpp(BLOCKED) })],
    ['MPP transfer behind another source', () => ({ authorization: mpp(PAYER, { transaction: transferXdr(BLOCKED) }) })],
  ])('refuses a blocked payer: %s', async (_name, headers) => {
    const response = await call(headers(), `${EVM}, ${BLOCKED}`)
    expect(response.status).toBe(403)
    expect(await response.text()).not.toContain(BLOCKED)
    expect(inner).not.toHaveBeenCalled()
  })

  it('serves a payer who is not listed, and requests without a credential', async () => {
    expect((await call({ 'payment-signature': x402(PAYER) }, BLOCKED)).status).toBe(200)
    expect((await call({ authorization: mpp(PAYER) }, BLOCKED)).status).toBe(200)
    expect((await call({ authorization: 'Bearer token' }, BLOCKED)).status).toBe(200)
    expect((await call({}, BLOCKED)).status).toBe(200)
    expect(inner).toHaveBeenCalledTimes(4)
  })

  it('refuses a credential whose payer cannot be read, only when a list is set', async () => {
    expect((await call({ authorization: 'Payment not-a-credential' }, BLOCKED)).status).toBe(403)
    expect(inner).not.toHaveBeenCalled()
    expect((await call({ authorization: 'Payment not-a-credential' })).status).toBe(200)
  })

  it('stops paid calls when the list has a bad entry', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await call({ 'payment-signature': x402(PAYER) }, `${BLOCKED} typo`)).status).toBe(503)
    expect(inner).not.toHaveBeenCalled()
    error.mockRestore()
  })
})

describe('JSON bodies', () => {
  const post = (body: unknown) => new Request('https://router.example.com/v1/providers/register', { method: 'POST', body: JSON.stringify(body) })

  it('finds a blocked address in any field and leaves the body readable', async () => {
    const request = post({ payouts: [{ network: 'eip155:8453', pay_to: EVM.toLowerCase() }] })
    expect((await screenJsonBody(request, env(EVM)))?.status).toBe(403)
    expect(await request.json()).toBeTruthy()
    expect(await screenJsonBody(post({ payouts: [{ pay_to: PAYER }] }), env(EVM))).toBeNull()
    expect(await screenJsonBody(post({ payouts: [{ pay_to: EVM }] }), env())).toBeNull()
  })
})

describe('the list', () => {
  it('is empty unless the operator sets one, and rejects malformed entries', () => {
    expect(addressScreen({})).toBeNull()
    expect(addressScreen({ BLOCKED_ADDRESSES: ' ' })).toBeNull()
    expect(() => parseBlockedAddresses('0x123')).toThrow(ScreeningUnavailableError)
    expect(addressScreen({ BLOCKED_ADDRESSES: `${EVM}\n${BLOCKED}` })?.isBlocked(EVM.toUpperCase().replace('0X', '0x'))).toBe(true)
  })
})

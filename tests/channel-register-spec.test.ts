/**
 * mpp-spec §3.4 channel registration — the spec body shape.
 *
 *   { channel, commitmentKey, salt, from, signature }
 *
 * Two checks the legacy body cannot perform: the channel must be the address
 * the factory deploys for (from, salt) (check 1), and the request must be
 * signed by `from` (check 6). Everything after that is the shared on-chain
 * verification, exercised in channel-register.test.ts.
 */

import { describe, expect, it, vi, beforeEach } from 'vitest'
import { Keypair, Networks } from '@stellar/stellar-sdk'

vi.mock('../src/mpp/rate-limit-do', () => ({
  checkAndBumpDailyLimit: vi.fn(async () => ({ ok: true, used: 1, limit: 30 })),
  utcDateKey: () => '2026-09-15',
}))

import { deriveChannelAddress, parseSaltHex } from '../src/playground/channel-address'
import {
  signChannelRegister,
  verifyChannelRegisterSignature,
} from '../src/playground/channel-register-auth'
import type { OnChainChannel } from '../src/playground/channel-onchain'
import { handleChannelRegister } from '../src/routes/playground-channel'

const USDC_SAC = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75'
const COLLECTOR = 'GDWM2FKQWKLQRODMJ66YPGLCJPEMTI45ICDSTN4QX2T637R6IV2FJ3ZG'
const FACTORY = 'CB2QKWMDDWW5UNLNJG427SZMLU6ERARRXBBSMBNMXYY44JT2UVI3YG2C'
const WASM_HASH = 'ab'.repeat(32)

const funderKp = Keypair.random()
const FUNDER = funderKp.publicKey()
const commitKp = Keypair.random()
const COMMIT_G = commitKp.publicKey()
const COMMIT_HEX = Buffer.from(commitKp.rawPublicKey()).toString('hex')
const SALT = Buffer.from('11'.repeat(32), 'hex')
const CHANNEL = deriveChannelAddress(FACTORY, FUNDER, SALT, Networks.PUBLIC)

describe('deriveChannelAddress', () => {

  it('parses hex salts with or without 0x and rejects anything else', () => {
    expect(parseSaltHex('11'.repeat(32))?.equals(SALT)).toBe(true)
    expect(parseSaltHex('0x' + '11'.repeat(32))?.equals(SALT)).toBe(true)
    expect(parseSaltHex('11'.repeat(31))).toBeNull()
    expect(parseSaltHex('zz'.repeat(32))).toBeNull()
    expect(parseSaltHex(42)).toBeNull()
  })
})

describe('channel register signature', () => {
  const tuple = { channel: CHANNEL, commitmentKey: COMMIT_G, saltHex: SALT.toString('hex'), from: FUNDER }

  it('rejects another key, a spliced tuple, and garbage', () => {
    const other = Keypair.random()
    expect(verifyChannelRegisterSignature(tuple, signChannelRegister(tuple, other))).toBe(false)
    const sig = signChannelRegister(tuple, funderKp)
    expect(verifyChannelRegisterSignature({ ...tuple, commitmentKey: other.publicKey() }, sig)).toBe(false)
    expect(verifyChannelRegisterSignature({ ...tuple, saltHex: '22'.repeat(32) }, sig)).toBe(false)
    expect(verifyChannelRegisterSignature(tuple, 'not base64!!')).toBe(false)
    expect(verifyChannelRegisterSignature(tuple, '')).toBe(false)
  })
})

// ---- endpoint -------------------------------------------------------------

function goodOnChain(overrides: Partial<OnChainChannel> = {}): OnChainChannel {
  return {
    token: USDC_SAC,
    from: FUNDER,
    to: COLLECTOR,
    commitmentKeyHex: COMMIT_HEX,
    refundWaitingPeriod: 100,
    balanceRaw: '2000000',
    wasmHash: WASM_HASH,
    closeEffectiveAtLedger: null,
    ...overrides,
  }
}

function makeKv() {
  const m = new Map<string, string>()
  return {
    map: m,
    get: vi.fn(async (k: string) => m.get(k) ?? null),
    put: vi.fn(async (k: string, v: string) => {
      m.set(k, v)
    }),
  }
}

function makeEnv(kv: ReturnType<typeof makeKv>) {
  return {
    STELLAR_NETWORK: 'stellar:pubnet',
    STELLAR_ROUTER_PUBLIC: 'GBJ7NMENUWLOA5Z5UC3YQROMMY3XKHZYAOYOFL2SXJUGNRVZVG5GAYBV',
    STELLAR_RPC_URL: 'https://rpc.example',
    MPP_STORE: kv,
    ATOMIC_STORE: {},
    PLAYGROUND_CHANNEL_ENABLED: 'true',
    PLAYGROUND_CHANNEL_TO: COLLECTOR,
    PLAYGROUND_CHANNEL_WASM_HASH: WASM_HASH,
    PLAYGROUND_CHANNEL_FACTORY: FACTORY,
  } as any
}

function registerReq(body: unknown) {
  return new Request('https://api.test/v1/playground/channel/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '1.2.3.4' },
    body: JSON.stringify(body),
  })
}

function specBody(overrides: Record<string, unknown> = {}, signer: Keypair = funderKp) {
  const base = { channel: CHANNEL, commitmentKey: COMMIT_G, salt: SALT.toString('hex'), from: FUNDER, ...overrides }
  const saltHex = (parseSaltHex(base.salt) ?? SALT).toString('hex')
  const signature = signChannelRegister(
    { channel: String(base.channel), commitmentKey: String(base.commitmentKey), saltHex, from: String(base.from) },
    signer,
  )
  return { ...base, signature, ...('signature' in overrides ? { signature: overrides.signature } : {}) }
}

describe('handleChannelRegister — spec body', () => {
  let kv: ReturnType<typeof makeKv>
  beforeEach(() => {
    kv = makeKv()
  })

  it('is idempotent: same signed body replays in camelCase without a chain read', async () => {
    const env = makeEnv(kv)
    await handleChannelRegister(registerReq(specBody()), env, { readChannelOnChain: async () => goodOnChain() })
    const read = vi.fn(async () => goodOnChain())
    const res = await handleChannelRegister(registerReq(specBody()), env, { readChannelOnChain: read })
    expect(res.status).toBe(200)
    expect((await res.json()).replayed).toBe(true)
    expect(read).not.toHaveBeenCalled()
  })

  it('rejects a bad salt (address_mismatch) before any chain read or KV write', async () => {
    const read = vi.fn(async () => goodOnChain())
    const res = await handleChannelRegister(registerReq(specBody({ salt: '22'.repeat(32) })), makeEnv(kv), { readChannelOnChain: read })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('address_mismatch')
    expect(read).not.toHaveBeenCalled()
    expect(kv.map.size).toBe(0)
  })

  it('rejects a malformed salt', async () => {
    const res = await handleChannelRegister(registerReq(specBody({ salt: 'abc' })), makeEnv(kv), { readChannelOnChain: async () => goodOnChain() })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('invalid_salt')
  })

  it('rejects a registration not signed by from (griefing, spec check 6)', async () => {
    const read = vi.fn(async () => goodOnChain())
    for (const body of [
      specBody({}, Keypair.random()), // someone else's key over the right tuple
      specBody({ signature: '' }),
      { channel: CHANNEL, commitmentKey: COMMIT_G, salt: SALT.toString('hex'), from: FUNDER }, // no signature
    ]) {
      const res = await handleChannelRegister(registerReq(body), makeEnv(kv), { readChannelOnChain: read })
      expect(res.status).toBe(401)
      expect((await res.json()).error).toBe('unauthenticated')
    }
    expect(read).not.toHaveBeenCalled()
    expect(kv.map.size).toBe(0)
  })

  it('rejects a from with a bad StrKey checksum as 400, not 500', async () => {
    const badFrom = FUNDER.slice(0, -1) + (FUNDER.endsWith('A') ? 'B' : 'A')
    const res = await handleChannelRegister(registerReq(specBody({ from: badFrom })), makeEnv(kv), { readChannelOnChain: async () => goodOnChain() })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('invalid_funder')
  })

  it('fails closed (503) when the factory is not configured', async () => {
    const env = { ...makeEnv(kv), PLAYGROUND_CHANNEL_FACTORY: '' }
    const res = await handleChannelRegister(registerReq(specBody()), env, { readChannelOnChain: async () => goodOnChain() })
    expect(res.status).toBe(503)
    expect((await res.json()).error).toBe('factory_not_configured')
  })

  it('rejects the legacy snake_case body with a pointed error, no chain read', async () => {
    const read = vi.fn(async () => goodOnChain())
    const res = await handleChannelRegister(
      registerReq({ channel_contract: CHANNEL, funder: FUNDER, commitment_key: COMMIT_G, token: USDC_SAC, network: 'stellar:pubnet', deposit_raw: '2000000' }),
      makeEnv(kv),
      { readChannelOnChain: read },
    )
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('legacy_body')
    expect(read).not.toHaveBeenCalled()
    expect(kv.map.size).toBe(0)
  })
})

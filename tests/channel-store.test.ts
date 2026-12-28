/**
 * Unit tests for src/mpp/channel-store.ts — the KV helpers that
 * persist Tempo channel state for the session path.
 *
 * Uses a fake in-memory KV that implements the subset of
 * KVNamespace the store actually touches (get, put, list). The
 * goal is to exercise the monotone-bump semantics and the JSON
 * round-trip without booting Miniflare.
 */

import { describe, it, expect, beforeEach } from 'vitest'
import {
  getTempoChannel,
  putTempoChannel,
  listTempoChannels,
  bumpCumulative,
  type TempoChannelState,
} from '../src/mpp/channel-store'

/**
 * Minimal in-memory KV that matches the subset of KVNamespace
 * used by channel-store.ts. Deliberately NOT a full KV polyfill —
 * adding more surface area here would only obscure what the store
 * actually depends on.
 */
function makeFakeKV() {
  const m = new Map<string, string>()
  return {
    async get(k: string) {
      return m.has(k) ? (m.get(k) as string) : null
    },
    async put(k: string, v: string) {
      m.set(k, v)
    },
    async list({ prefix, cursor }: { prefix: string; cursor?: string }) {
      const keys = [...m.keys()]
        .filter((k) => k.startsWith(prefix))
        .sort()
        .map((name) => ({ name }))
      return { keys, list_complete: true, cursor }
    },
    // Test-only helper; not part of the KVNamespace surface.
    _raw: m,
  }
}

function makeEnv() {
  return { MPP_STORE: makeFakeKV() } as any
}

function sampleState(overrides: Partial<TempoChannelState> = {}): TempoChannelState {
  return {
    channelId: '0xabc',
    escrowContract: '0xdef',
    payee: '0x111',
    currency: '0x222',
    chainId: 12345,
    authorizedSigner: '0x081fe923d8852a60efb0bc650fef2a9eb4df92fc',
    cumulativeRaw: '0',
    depositRaw: '5000000', // $5 at 6 decimals
    openedAt: '2026-04-10T00:00:00.000Z',
    ...overrides,
  }
}

describe('getTempoChannel', () => {
  let env: ReturnType<typeof makeEnv>
  beforeEach(() => {
    env = makeEnv()
  })

  it('returns null on a corrupt KV entry rather than throwing', async () => {
    // Hand-edited garbage simulating operator error.
    await env.MPP_STORE.put('tempoChannel:broken', '{ not valid json')
    expect(await getTempoChannel(env, 'broken')).toBeNull()
  })
})

describe('listTempoChannels', () => {
  it('returns every installed channel keyed by merchantId', async () => {
    const env = makeEnv()
    await putTempoChannel(env, 'openrouter', sampleState({ channelId: '0xaaa' }))
    await putTempoChannel(env, 'other', sampleState({ channelId: '0xbbb' }))
    const list = await listTempoChannels(env)
    expect(list).toHaveLength(2)
    const ids = list.map((e) => e.merchantId).sort()
    expect(ids).toEqual(['openrouter', 'other'])
  })

})

describe('bumpCumulative', () => {
  let env: ReturnType<typeof makeEnv>
  beforeEach(() => {
    env = makeEnv()
  })

  it('silently drops a bump with an equal value (no rewind, no update)', async () => {
    await putTempoChannel(env, 'openrouter', sampleState({ cumulativeRaw: '1000' }))
    await bumpCumulative(env, 'openrouter', '1000')
    const loaded = await getTempoChannel(env, 'openrouter')
    expect(loaded?.cumulativeRaw).toBe('1000')
    // Equal values mean "no new voucher" — lastVoucherAt stays unset.
    expect(loaded?.lastVoucherAt).toBeUndefined()
  })

  it('silently drops a bump with a lower value (race losing writer, not an error)', async () => {
    await putTempoChannel(env, 'openrouter', sampleState({ cumulativeRaw: '5000' }))
    await bumpCumulative(env, 'openrouter', '3000')
    const loaded = await getTempoChannel(env, 'openrouter')
    expect(loaded?.cumulativeRaw).toBe('5000')
  })

  it('throws when the incoming cumulative is not a non-negative integer string', async () => {
    await putTempoChannel(env, 'openrouter', sampleState())
    await expect(bumpCumulative(env, 'openrouter', '1.5')).rejects.toThrow(/non-negative integer/)
    await expect(bumpCumulative(env, 'openrouter', '-5')).rejects.toThrow(/non-negative integer/)
    await expect(bumpCumulative(env, 'openrouter', 'abc')).rejects.toThrow(/non-negative integer/)
  })

})

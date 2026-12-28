/**
 * Unit tests for src/mpp/stellar-channel-store.ts.
 *
 * These are pure unit tests against a fake in-memory KV — no
 * Miniflare, no network, no real Stellar RPC. The store is
 * deliberately simple (get / put / list, no monotone bump)
 * because mppx owns cumulative tracking under its own
 * `stellar:channel:*` prefix. We only verify that our sidecar
 * metadata round-trips cleanly and tolerates a corrupt entry
 * the same way the Tempo store does.
 */

import { describe, it, expect, beforeEach } from 'vitest'
import {
  getStellarChannel,
  putStellarChannel,
  listStellarChannels,
  type StellarChannelState,
} from '../src/mpp/stellar-channel-store'

/**
 * Fake KV that matches the subset of KVNamespace the store uses.
 * Mirrors tests/channel-store.test.ts to keep the two stores'
 * test harnesses shape-compatible — if we ever share infra
 * between them, the fakes line up.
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
    _raw: m,
  }
}

function makeEnv() {
  return { MPP_STORE: makeFakeKV() } as any
}

function sampleState(overrides: Partial<StellarChannelState> = {}): StellarChannelState {
  return {
    channelContract: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
    commitmentKey: 'GAK67E2ZPVO7S2ALE3M6RT5HKWLKOMWIYNCOIKIMXSBUV5RRRQI7B7K7',
    agentAccount: 'GAK67E2ZPVO7S2ALE3M6RT5HKWLKOMWIYNCOIKIMXSBUV5RRRQI7B7K7',
    currency: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
    network: 'stellar:pubnet',
    depositRaw: '10000000', // 1.00 USDC at 7 decimals
    openedAt: '2026-04-11T00:00:00.000Z',
    ...overrides,
  }
}

describe('getStellarChannel', () => {
  let env: ReturnType<typeof makeEnv>
  beforeEach(() => {
    env = makeEnv()
  })

  it('returns null when no channel is registered', async () => {
    expect(await getStellarChannel(env, 'CAAAAA...')).toBeNull()
  })

  it('returns null on a corrupt KV entry instead of throwing', async () => {
    // Simulate an operator who hand-edited a KV value and left
    // it broken. The store should degrade gracefully — returning
    // null lets the dispatch path treat the channel as unknown
    // and reject with 402 rather than 500.
    await env.MPP_STORE.put(
      'stellarChannel:CBADDDDDDD',
      '{ not valid json',
    )
    expect(await getStellarChannel(env, 'CBADDDDDDD')).toBeNull()
  })

})

describe('listStellarChannels', () => {
  it('returns every registered channel', async () => {
    const env = makeEnv()
    await putStellarChannel(env, 'CAAAAA', sampleState({ channelContract: 'CAAAAA' }))
    await putStellarChannel(env, 'CBBBBB', sampleState({ channelContract: 'CBBBBB' }))
    const list = await listStellarChannels(env)
    expect(list).toHaveLength(2)
    const contracts = list.map((e) => e.channelContract).sort()
    expect(contracts).toEqual(['CAAAAA', 'CBBBBB'])
  })

})


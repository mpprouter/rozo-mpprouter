import { describe, it, expect } from 'vitest'
import {
  ALLOWED_ASSETS,
  MAX_DELEGATION_DEPTH,
  SwarmAllowanceGuard,
} from '../examples/agentrail-swarm/src/swarm-guard'

const BASE_URL = 'https://apiserver.mpprouter.dev'
const VALID_URL = `${BASE_URL}/v1/services/firecrawl/scrape`
const USDC_SAC = ALLOWED_ASSETS['stellar:pubnet']
const PAY_TO = 'GDK3AVW3YE6UL3J4WLNKBMP65KSY32YPUKIOC6PXW65XJ3LEG3YIDXXB'

describe('SwarmAllowanceGuard', () => {
  it('enforces delegation caps, clamped deadlines, and subtree freeze', () => {
    const now = 1_796_000_000_000
    const guard = new SwarmAllowanceGuard({
      agentId: 'root',
      maxUsd: 0.1,
      maxPerCallUsd: 0.02,
      validUntilMs: now + 60_000,
    })

    const child = guard.delegateSubAgent({
      parentId: 'root',
      childId: 'worker-1',
      subMaxUsd: 0.01,
      maxPerCallUsd: 0.005,
      requestedValidUntilMs: now + 120_000, // exceeds parent; must clamp
      nowMs: now,
    })

    expect(child.validUntilMs).toBe(now + 60_000)
    expect(guard.remainingUsd(guard.getNode('root')!)).toBe(0.09)

    // Deducts $0.002 and records X-Request-Id receipt metadata
    guard.reserveSpend({
      agentId: 'worker-1',
      url: VALID_URL,
      baseUrl: BASE_URL,
      network: 'stellar:pubnet',
      asset: USDC_SAC,
      amountUsd: 0.002,
      payTo: PAY_TO,
      nowMs: now,
    })
    guard.attachReceipt('req_test_123', 'tx_abc')
    expect(guard.remainingUsd(guard.getNode('worker-1')!)).toBe(0.008)
    expect(guard.getLedger()[0]?.requestId).toBe('req_test_123')

    // Rejects per-call ceiling breach
    expect(() =>
      guard.assertCanPay({
        agentId: 'worker-1',
        url: VALID_URL,
        baseUrl: BASE_URL,
        network: 'stellar:pubnet',
        asset: USDC_SAC,
        amountUsd: 0.006,
        payTo: PAY_TO,
        nowMs: now,
      }),
    ).toThrow(/PerCallCeilingExceeded/)

    // Freezing root blocks descendant worker-1 immediately
    guard.freezeSubtree('root')
    expect(() =>
      guard.assertCanPay({
        agentId: 'worker-1',
        url: VALID_URL,
        baseUrl: BASE_URL,
        network: 'stellar:pubnet',
        asset: USDC_SAC,
        amountUsd: 0.002,
        payTo: PAY_TO,
        nowMs: now,
      }),
    ).toThrow(/AncestorFrozen/)
  })

  it('rejects untrusted asset, untrusted origin, and max depth overflow', () => {
    const now = 1_796_000_000_000
    const guard = new SwarmAllowanceGuard({
      agentId: 'd0',
      maxUsd: 1,
      maxPerCallUsd: 0.5,
      validUntilMs: now + 60_000,
    })

    expect(() =>
      guard.assertCanPay({
        agentId: 'd0',
        url: 'https://apiserver.mpprouter.dev.evil.example/v1/services/x',
        baseUrl: BASE_URL,
        network: 'stellar:pubnet',
        asset: USDC_SAC,
        amountUsd: 0.002,
        payTo: PAY_TO,
        nowMs: now,
      }),
    ).toThrow(/UntrustedTargetUrl/)

    expect(() =>
      guard.assertCanPay({
        agentId: 'd0',
        url: VALID_URL,
        baseUrl: BASE_URL,
        network: 'stellar:pubnet',
        asset: 'CWRONGASSET',
        amountUsd: 0.002,
        payTo: PAY_TO,
        nowMs: now,
      }),
    ).toThrow(/UntrustedAsset/)

    let parent = 'd0'
    for (let d = 1; d < MAX_DELEGATION_DEPTH; d += 1) {
      guard.delegateSubAgent({
        parentId: parent,
        childId: `d${d}`,
        subMaxUsd: 0.1,
        maxPerCallUsd: 0.05,
        requestedValidUntilMs: now + 30_000,
        nowMs: now,
      })
      parent = `d${d}`
    }

    expect(() =>
      guard.delegateSubAgent({
        parentId: parent,
        childId: 'd_too_deep',
        subMaxUsd: 0.01,
        maxPerCallUsd: 0.01,
        requestedValidUntilMs: now + 30_000,
        nowMs: now,
      }),
    ).toThrow(/MaxDepthExceeded/)
  })
})

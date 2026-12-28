import { describe, it, expect, vi } from 'vitest'
import {
  classifyOutcome,
  serviceIdFromRouteId,
  getRouteQuality,
} from '../src/services/route-metrics'
import type { Env } from '../src/index'


describe('serviceIdFromRouteId', () => {

  it('returns the whole id when there is no underscore', () => {
    expect(serviceIdFromRouteId('firecrawl')).toBe('firecrawl')
  })
})

describe('classifyOutcome', () => {

  it('blames the provider for 5xx and for a missing status', () => {
    expect(classifyOutcome(500)).toBe('provider_fault')
    expect(classifyOutcome(502)).toBe('provider_fault')
    // No status at all: transport failure, timeout or throw.
    expect(classifyOutcome(undefined)).toBe('provider_fault')
  })

  it('blames the caller for an ordinary bad request, not the provider', () => {
    // This is the distortion the whole attribution exists for: most of the
    // 47 lifetime calls that were non-2xx were our own malformed parameters.
    expect(classifyOutcome(400)).toBe('caller_error')
    expect(classifyOutcome(404)).toBe('caller_error')
  })

  it('does not call an accepted-but-unresolved async call a success', () => {
    // 202 means "ask again later". job-status can still fail, reject or time
    // the job out and refund it, and this row is written before that verdict
    // exists — so recording ok here would let every failed async job inflate
    // the provider's success rate permanently.
    expect(classifyOutcome(202)).toBe('pending')
    // ...unless we already know delivery failed, which outranks it.
    expect(classifyOutcome(202, { deliveryFailed: true })).toBe('provider_fault')
  })

  it('attributes a known router-side failure to us, not the provider', () => {
    // A session channel we never installed says nothing about the provider.
    expect(classifyOutcome(undefined, { routerSideFailure: true })).toBe('router_fault')
    expect(classifyOutcome(500, { routerSideFailure: true })).toBe('router_fault')
  })

  it('treats 408 and 429 as the provider refusing to serve', () => {
    expect(classifyOutcome(408)).toBe('provider_fault')
    expect(classifyOutcome(429)).toBe('provider_fault')
  })

  it('splits auth rejections between us and the provider, never the caller', () => {
    expect(classifyOutcome(403, { routerHoldsCredential: true })).toBe('router_fault')
    expect(classifyOutcome(401, { routerHoldsCredential: true })).toBe('router_fault')
    expect(classifyOutcome(403, { routerHoldsCredential: false })).toBe('provider_fault')
    expect(classifyOutcome(401)).toBe('provider_fault')
  })
})

describe('getRouteQuality', () => {

  it('degrades to empty stats instead of throwing when the read fails', async () => {
    const db = { prepare: () => ({ all: () => Promise.reject(new Error('d1 down')) }) } as any
    const env = { ROUTE_METRICS_DB: db } as unknown as Env
    // The catalog must still render if the metrics read is broken.
    const q = await getRouteQuality(env)
    expect(q.all.calls).toBe(0)
  })

})

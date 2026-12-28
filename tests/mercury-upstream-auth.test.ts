/**
 * Pure-function tests for the two building blocks of the Mercury MVP
 * router-held-credential path: converting a fixed USD price into the
 * base-unit-6 amount every other 402 challenge in this file uses, and
 * injecting the router-held credential into the upstream request without
 * ever forwarding the agent's own Authorization header.
 */

import { describe, it, expect } from 'vitest'
import { fixedPriceToBaseUnits6, injectUpstreamAuth, sanitizeUpstreamErrorDetail } from '../src/routes/proxy'
import type { Env } from '../src/index'

describe('fixedPriceToBaseUnits6', () => {

  it('handles whole-dollar and sub-cent amounts exactly', () => {
    expect(fixedPriceToBaseUnits6('1')).toBe('1000000')
    expect(fixedPriceToBaseUnits6('0.000001')).toBe('1')
    expect(fixedPriceToBaseUnits6('0')).toBe('0')
  })

  it('rejects more than 6 fractional digits rather than silently truncating', () => {
    expect(() => fixedPriceToBaseUnits6('0.0000001')).toThrow()
  })

  it('rejects non-decimal input', () => {
    expect(() => fixedPriceToBaseUnits6('abc')).toThrow()
    expect(() => fixedPriceToBaseUnits6('-0.01')).toThrow()
  })
})

describe('injectUpstreamAuth', () => {
  const route = {
    upstreamAuth: { secretBinding: 'MERCURYDATA_MAINNET_JWT', header: 'Authorization', scheme: 'bearer' as const },
  }

  it('sends the raw token with scheme:"raw" (no Bearer prefix)', () => {
    const env = { MERCURYDATA_MAINNET_JWT: 'raw-value' } as unknown as Env
    const rawRoute = { upstreamAuth: { ...route.upstreamAuth, scheme: 'raw' as const } }
    const headers = injectUpstreamAuth({}, rawRoute, env)
    expect(headers.get('Authorization')).toBe('raw-value')
  })

  it('no-ops (does not set the header) when the secret is unset in this environment', () => {
    const env = {} as unknown as Env
    const headers = injectUpstreamAuth({}, route, env)
    expect(headers.has('Authorization')).toBe(false)
  })

  it('no-ops for a route with no upstreamAuth at all', () => {
    const env = { MERCURYDATA_MAINNET_JWT: 'super-secret-token' } as unknown as Env
    const headers = injectUpstreamAuth({}, {}, env)
    expect(headers.has('Authorization')).toBe(false)
  })

})

describe('sanitizeUpstreamErrorDetail', () => {
  // SECURITY: upstreamAuth routes carry a
  // router-held credential (e.g. the Mercury JWT) on the outbound
  // request. Reflecting the raw upstream error body back to the caller
  // risks leaking that credential if the upstream ever echoes request
  // state in its error output.
  it('withholds the raw upstream body for upstreamAuth routes, even if it contains a secret', () => {
    const leakyBody = JSON.stringify({
      error: 'unauthorized',
      // Simulates an upstream that echoes the request it received,
      // including our router-held credential — must never reach the caller.
      received_authorization: 'Bearer super-secret-mercury-jwt-do-not-leak',
    })
    const detail = sanitizeUpstreamErrorDetail(true, leakyBody)
    expect(detail).not.toContain('super-secret-mercury-jwt-do-not-leak')
    expect(detail).not.toContain('received_authorization')
    expect(detail).toBe('Upstream returned an error. Detail withheld for router-held-credential routes.')
  })

  it('keeps the old verbatim (first-500-chars) passthrough for non-upstreamAuth routes — byte-identical to pre-fix behavior', () => {
    const body = '{"error":"merchant says no","code":"MERCHANT_DOWN"}'
    expect(sanitizeUpstreamErrorDetail(false, body)).toBe(body.substring(0, 500))
  })

})

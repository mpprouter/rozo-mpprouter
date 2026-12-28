/**
 * Regression test for the merchant-leg Accept-Payment leak.
 *
 * The router pays merchants on its own terms; the agent's Accept-Payment
 * describes only what the agent can pay US with, and must not leak upstream.
 */

import { describe, it, expect } from 'vitest'
import { forwardHeaders } from '../src/routes/proxy'

function headerKeys(h: HeadersInit): string[] {
  return Object.keys(h as Record<string, string>).map((k) => k.toLowerCase())
}

describe('forwardHeaders', () => {

  it('still drops host and authorization by default, and keeps auth on request', () => {
    const request = new Request('https://router.example/v1/services/exa/search', {
      method: 'POST',
      headers: {
        Authorization: 'Payment abc',
        'Accept-Payment': 'stellar/charge',
        'X-Trace': 'keep-me',
      },
    })

    expect(headerKeys(forwardHeaders(request))).not.toContain('authorization')
    expect(headerKeys(forwardHeaders(request))).toContain('x-trace')

    const kept = headerKeys(forwardHeaders(request, { keepAuthorization: true }))
    expect(kept).toContain('authorization')
    // Accept-Payment stays stripped even in transparent-passthrough mode.
    expect(kept).not.toContain('accept-payment')
  })

  it('strips the agent x402 v2 credential on the merchant leg', () => {
    const request = new Request('https://router.example/v1/services/exa/search', {
      method: 'POST',
      headers: {
        'PAYMENT-SIGNATURE': 'eyJ4NDAyVmVyc2lvbiI6Mn0=',
        'Content-Type': 'application/json',
      },
    })
    const keys = headerKeys(forwardHeaders(request))
    expect(keys).not.toContain('payment-signature')
    expect(keys).toContain('content-type')
  })

})

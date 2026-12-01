/**
 * The zero-cost upstream 402 monitor must probe the SAME endpoint the Router
 * verified, not whatever the snapshot lists first (2026-12-01).
 *
 * openai's first paid POST in the snapshot is /v1/responses, which the Router
 * does not verify. When the merchant began requiring `max_output_tokens` on
 * /v1/responses (400 before the 402), the monitor paged "openai FAILING" while
 * the verified /v1/chat/completions route kept returning a healthy 402.
 */
import { describe, expect, it } from 'vitest'
import { OPERATOR_OVERLAY } from '../src/services/merchants'
// @ts-expect-error plain .mjs script without type declarations
import { VERIFIED, loadServices, upstreamFor } from '../scripts/e2e/monitor-verified.mjs'

type Route = { id: string; path: string; pathVars?: Record<string, string> }

/** Snapshot `:var` syntax to the overlay key's `{var}` syntax. */
const overlayPath = (path: string) => path.replace(/:([A-Za-z_]+)/g, '{$1}')

describe('monitor-verified routes', () => {
  const services = loadServices()

  it.each((VERIFIED as Route[]).map((r) => [r.id, r] as const))(
    '%s probes an OPERATOR_OVERLAY route that exists in the snapshot',
    (_id, route) => {
      // The overlay key is the route the Router actually serves. alchemy and
      // openrouter are currently verifiedMode:false yet still in the monitor
      // list; this test only pins the probed path to a served route.
      const overlay = OPERATOR_OVERLAY[`${route.id}::${overlayPath(route.path)}`]
      expect(overlay, `no OPERATOR_OVERLAY entry for ${route.id}::${route.path}`).toBeDefined()

      const up = upstreamFor(services, route)
      expect(up, `snapshot has no paid endpoint ${route.path} for ${route.id}`).not.toBeNull()
      // every `:var` placeholder must be substituted before probing
      expect(new URL(up.url).pathname).not.toContain(':')
    },
  )

  it('probes openai chat completions, not the unverified responses endpoint', () => {
    const route = (VERIFIED as Route[]).find((r) => r.id === 'openai')!
    const up = upstreamFor(services, route)
    expect(up.url).toBe('https://openai.mpp.tempo.xyz/v1/chat/completions')
  })

  it('returns null instead of falling back to another endpoint when the pinned path is gone', () => {
    expect(upstreamFor(services, { id: 'openai', path: '/v1/no-such-endpoint' })).toBeNull()
  })
})

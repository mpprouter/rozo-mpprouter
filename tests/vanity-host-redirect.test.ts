import { describe, expect, it } from 'vitest'
import worker from '../src/index'
import type { Env } from '../src/index'
import { vanityHostRedirect } from '../src/utils/brand'

/**
 * mpprouter.rozo.ai must answer every request with a 301 to the same path and
 * query on www.mpprouter.dev, before any routing. The env below is empty on
 * purpose: if the redirect ran after any binding access, these would throw.
 */
const env = {} as unknown as Env
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext

const call = (url: string, init: RequestInit = {}) => worker.fetch(new Request(url, init), env, ctx)

describe('mpprouter.rozo.ai vanity redirect', () => {
  it('redirects / to www.mpprouter.dev', async () => {
    const res = await call('https://mpprouter.rozo.ai/')
    expect(res.status).toBe(301)
    expect(res.headers.get('Location')).toBe('https://www.mpprouter.dev/')
  })

  it('keeps a deep path and query string', async () => {
    const res = await call('https://mpprouter.rozo.ai/docs/agents/quickstart?ref=x&utm_source=y%20z')
    expect(res.status).toBe(301)
    expect(res.headers.get('Location')).toBe(
      'https://www.mpprouter.dev/docs/agents/quickstart?ref=x&utm_source=y%20z',
    )
  })

  it('redirects a POST without touching routing', async () => {
    const res = await call('https://mpprouter.rozo.ai/v1/services/openai/chat?x=1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hello: 'world' }),
    })
    expect(res.status).toBe(301)
    expect(res.headers.get('Location')).toBe('https://www.mpprouter.dev/v1/services/openai/chat?x=1')
  })

  it('redirects OPTIONS too (runs before the CORS preflight)', async () => {
    const res = await call('https://mpprouter.rozo.ai/anything', { method: 'OPTIONS' })
    expect(res.status).toBe(301)
  })

  it('matches the hostname case-insensitively', () => {
    const res = vanityHostRedirect(new Request('https://MPPRouter.Rozo.AI/a?b=c'))
    expect(res?.status).toBe(301)
    expect(res?.headers.get('Location')).toBe('https://www.mpprouter.dev/a?b=c')
  })

  it('leaves apiserver.mpprouter.dev and lookalike hosts alone', async () => {
    for (const host of ['apiserver.mpprouter.dev', 'coupon.rozo.ai', 'x.mpprouter.rozo.ai', 'mpprouter.rozo.ai.evil.com']) {
      expect(vanityHostRedirect(new Request(`https://${host}/`))).toBeNull()
    }
    const res = await call('https://apiserver.mpprouter.dev/no-such-path-for-redirect-test')
    expect(res.status).toBe(404)
    expect(res.headers.get('Location')).toBeNull()
    expect(await res.text()).toContain('Not found: /no-such-path-for-redirect-test')
  })
})

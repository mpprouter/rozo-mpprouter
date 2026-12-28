/** The entry point binds the generic parts, and the sample config matches it. */
import { readFileSync } from 'node:fs'
import { Keypair } from '@stellar/stellar-sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as entry from '../src/index'
import { AtomicStoreCore } from '../src/mpp/atomic-store-core'
import { redactForAlert } from '../src/utils/alert-redaction'
import { alertSinkConfigured, sendAlert } from '../src/utils/alert'

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
const worker = entry.default as unknown as { fetch(request: Request, env: unknown, ctx: ExecutionContext): Promise<Response> }
const get = (path: string, env: Record<string, unknown> = {}, init?: RequestInit) =>
  worker.fetch(new Request(`https://router.example.com${path}`, init), { STELLAR_NETWORK: 'stellar:pubnet', ...env }, ctx)

afterEach(() => vi.unstubAllGlobals())

describe('entry point', () => {
  it('exports every Durable Object class the sample config binds', () => {
    const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8')
    const classes = [...toml.matchAll(/class_name = "(\w+)"/g)].map((m) => m[1])
    expect(classes.sort()).toEqual(['AtomicStoreDO', 'PlaygroundLedger'])
    for (const name of classes) expect(entry).toHaveProperty(name)
    expect(entry.AtomicStoreDO.prototype).toBeInstanceOf(AtomicStoreCore)
  })

  it('serves discovery documents and a real 404', async () => {
    const spec = await (await get('/openapi.json')).json() as { openapi: string; servers: Array<{ url: string }> }
    expect(spec.openapi).toMatch(/^3\.1/)
    expect(spec.servers[0].url).toBe('https://router.example.com')
    expect((await get('/no-such-path')).status).toBe(404)
  })

  it('keeps optional surfaces off by default', async () => {
    expect((await get('/v1/playground/session/open', {}, { method: 'POST', body: '{}' })).status).toBe(404)
    expect((await get('/v1/providers/challenge')).status).toBe(404)
  })

  it('screens provider registrations before the handler runs', async () => {
    const blocked = Keypair.random().publicKey()
    const response = await get('/v1/providers/register', { PROVIDERS_ENDPOINT_ENABLED: 'true', BLOCKED_ADDRESSES: blocked }, {
      method: 'POST', body: JSON.stringify({ payouts: [{ network: 'stellar:pubnet', pay_to: blocked }] }),
    })
    expect(response.status).toBe(403)
  })
})

describe('alert webhook', () => {
  it('reports delivery only on a 2xx, and never throws or logs the URL', async () => {
    const env = { ALERT_WEBHOOK_URL: 'https://hooks.example.com/secret-path' }
    expect(alertSinkConfigured({})).toBe(false)
    expect(await sendAlert({}, redactForAlert('x'))).toBe(false)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await sendAlert(env, redactForAlert('low balance'))).toBe(true)
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }))
    expect(await sendAlert(env, redactForAlert('low balance'))).toBe(false)
    fetchMock.mockRejectedValueOnce(new Error(env.ALERT_WEBHOOK_URL))
    expect(await sendAlert(env, redactForAlert('low balance'))).toBe(false)
    expect(warn.mock.calls.flat().join(' ')).not.toContain('secret-path')
    warn.mockRestore()
  })
})

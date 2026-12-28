import type * as alertModule from '../src/utils/alert'
import { rpc } from '@stellar/stellar-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Env } from '../src/index'
import { checkAndBumpWindowLimit } from '../src/mpp/rate-limit-do'
import { scrubSettleResult } from '../src/mpp/stellar-x402-server'
import { handlePlaygroundConfig } from '../src/routes/playground'
import { settleAndRecordX402 } from '../src/services/x402-settlement'
import { sendAlert } from '../src/utils/alert'
import { redactForAlert } from '../src/utils/alert-redaction'
import { forgetStellarRpcSecret, safeLogArg, scrubErrorResponse, stellarRpcUrl } from '../src/utils/stellar-rpc'

vi.mock('../src/mpp/rate-limit-do', () => ({ checkAndBumpWindowLimit: vi.fn() }))
vi.mock('../src/utils/alert', async (original) => ({
  ...(await original<typeof alertModule>()),
  alertSinkConfigured: () => true,
  sendAlert: vi.fn(async () => true),
}))

const PUBLIC = 'https://public-rpc.example'
const KEY = 'fakeKeyNotReal1234567890abcdef'
const KEYED = `https://stellar-mainnet.g.alchemy.com/v2/${KEY}`

const keyed = { STELLAR_RPC_URL: PUBLIC, STELLAR_RPC_URL_PRIMARY: KEYED }

beforeEach(() => forgetStellarRpcSecret())
afterEach(() => {
  forgetStellarRpcSecret()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})


describe('key containment', () => {

  it('scrubs every settlement field that reaches a 200 response or the replay cache', () => {
    stellarRpcUrl(keyed)
    const out = scrubSettleResult({
      success: false,
      outcome: 'failed',
      errorReason: `reason ${KEYED}`,
      errorMessage: `message ${KEYED}`,
      attemptedTxs: [],
      causes: [`cause ${KEYED}`],
    })
    expect(JSON.stringify(out)).not.toContain(KEY)
  })

  it('scrubs log arguments, including SDK error config', () => {
    stellarRpcUrl(keyed)
    const err = Object.assign(new Error('Request failed with status code 429'), { config: { url: KEYED } })
    expect(String(safeLogArg(err))).not.toContain(KEY)
    expect(String(safeLogArg(`POST ${KEYED}`))).not.toContain(KEY)
    expect(String(safeLogArg({ url: KEYED }))).not.toContain(KEY)
    const plain = { ok: true }
    expect(safeLogArg(plain)).toBe(plain)
  })

  it('does not advertise the key in the public playground config', async () => {
    const res = handlePlaygroundConfig({
      ...keyed,
      PLAYGROUND_ENABLED: 'true',
      PLAYGROUND_CHANNEL_ENABLED: 'true',
      STELLAR_NETWORK: 'stellar:pubnet',
    } as never, 'https://api.test')
    const text = await res.text()
    expect(text).not.toContain(KEY)
  })

  it('keeps a real SDK RPC error out of alerts and logs', async () => {
    stellarRpcUrl(keyed)
    vi.stubGlobal('fetch', vi.fn(async () => new Response('rate limited', { status: 429 })))
    const err = await new rpc.Server(KEYED).getLatestLedger().catch((e: unknown) => e)
    expect(err).toBeTruthy()
    expect(String(redactForAlert(err))).not.toContain(KEY)
    expect(String(redactForAlert({ config: { url: KEYED } }))).not.toContain(KEY)
  })

  it('removes the key from error responses but leaves success responses alone', async () => {
    stellarRpcUrl(keyed)
    const bad = await scrubErrorResponse(new Response(JSON.stringify({ detail: `POST ${KEYED} failed` }), {
      status: 402,
      headers: { 'content-type': 'application/problem+json', 'x-debug': KEYED },
    }))
    expect(bad.status).toBe(402)
    expect(await bad.text()).not.toContain(KEY)
    expect(bad.headers.get('x-debug')).not.toContain(KEY)

    const ok = new Response('fine', { status: 200 })
    expect(await scrubErrorResponse(ok)).toBe(ok)
  })

  it('sends an oversized or locked error body unscanned rather than failing', async () => {
    stellarRpcUrl(keyed)
    const big = new Response('x'.repeat(300 * 1024), { status: 502, headers: { 'content-type': 'text/plain' } })
    expect(await scrubErrorResponse(big)).toBe(big)
    expect((await big.text()).length).toBe(300 * 1024)

    const locked = new Response('nope', { status: 500, headers: { 'content-type': 'text/plain' } })
    locked.body!.getReader()
    expect(await scrubErrorResponse(locked)).toBe(locked)
  })

  it('does not wait on a stalled error stream', async () => {
    stellarRpcUrl(keyed)
    vi.useFakeTimers()
    try {
      const stalled = new Response(new ReadableStream({ start() {} }), {
        status: 502,
        headers: { 'content-type': 'text/plain' },
      })
      const pending = scrubErrorResponse(stalled)
      await vi.advanceTimersByTimeAsync(2_100)
      expect(await pending).toBe(stalled)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not rewrite a streamed error body', async () => {
    stellarRpcUrl(keyed)
    const res = new Response('data: x\n\n', { status: 500, headers: { 'content-type': 'text/event-stream' } })
    expect(await scrubErrorResponse(res)).toBe(res)
  })
})

describe('settlement persistence', () => {
  it('stores and alerts a URL-bearing failure without the key', async () => {
    stellarRpcUrl(keyed)
    vi.mocked(checkAndBumpWindowLimit).mockResolvedValue({ ok: true, used: 1, limit: 1 })
    vi.mocked(sendAlert).mockClear()
    const store = new Map<string, string>()
    const env = {
      ...keyed,
      MPP_STORE: {
        get: async (k: string) => store.get(k) ?? null,
        put: async (k: string, v: string) => void store.set(k, v),
        delete: async (k: string) => void store.delete(k),
      },
    } as unknown as Env
    const pending: Promise<unknown>[] = []
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) } as unknown as ExecutionContext

    await settleAndRecordX402({
      env,
      ctx,
      payload: {} as never,
      requirements: {} as never,
      routeId: 'deepseek_chat',
      payer: 'GPAYER',
      amountUsd: '0.035',
      requestPath: '/chat',
      upstreamStatus: 200,
      latencyMs: 10,
      settle: async () => ({
        success: false,
        outcome: 'failed',
        errorReason: 'unexpected_settle_error',
        errorMessage: `POST ${KEYED} returned 429`,
        attemptedTxs: [],
        causes: [`Error: request to ${KEYED} failed`],
      }),
    })
    await Promise.all(pending)

    const rows = [...store.values()].join('\n')
    expect(rows).toContain('unexpected_settle_error')
    expect(rows).not.toContain(KEY)
    const alerts = vi.mocked(sendAlert).mock.calls.map((call) => String(call[1])).join('\n')
    expect(alerts).not.toContain(KEY)
  })
})

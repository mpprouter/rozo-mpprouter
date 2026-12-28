import { beforeEach, describe, expect, it, vi } from 'vitest'

const { handleProxySpy } = vi.hoisted(() => ({ handleProxySpy: vi.fn() }))
vi.mock('../src/routes/proxy', () => ({ handleProxy: handleProxySpy }))

import { classifyFacadeStatus, FACADE_MODELS, handleChatCompletions, handleModels, isModelSubstitution } from '../src/routes/chat-completions'
import { PUBLIC_SERVICE_ROUTES } from '../src/services/merchants'
import type { Env } from '../src/index'

function context(): ExecutionContext {
  return { waitUntil: vi.fn(), passThroughOnException: vi.fn(), props: {} } as unknown as ExecutionContext
}

function request(body: unknown, headers: HeadersInit = {}): Request {
  return new Request('https://apiserver.mpprouter.dev/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

describe('OpenAI chat completions facade', () => {
  beforeEach(() => handleProxySpy.mockReset())

  it('lists only currently paid-verified models', async () => {
    const response = handleModels()
    const body = await response.json() as { data: Array<{ id: string }> }
    expect(body.data.map(model => model.id).sort()).toEqual([
      'claude-haiku-4-5', 'claude-opus-4-8', 'claude-opus-5', 'claude-sonnet-5',
      'deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-pro', 'grok-4.3',
      'mistral-medium-2604',
      'openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'sonar',
    ])
  })

  it('derives every facade model from a live catalog route', () => {
    for (const model of FACADE_MODELS) {
      const route = PUBLIC_SERVICE_ROUTES.find(entry => entry.publicPath === model.route)
      expect(route, `no catalog route for ${model.id}`).toBeDefined()
      expect(route!.service).toBe(model.provider)
      expect(route!.verifiedMode).not.toBe(false)
    }
  })

  it('explains why a registered-but-unavailable model was rejected', async () => {
    const response = await handleChatCompletions(
      request({ model: 'grok-3-mini', messages: [] }), {} as Env, context(),
    )
    expect(response.status).toBe(400)
    const body = await response.json() as { error: { message: string } }
    expect(body.error.message).toContain('grok-3-mini is currently unavailable')
    expect(body.error.message).toContain('grok-4.3')
    expect(handleProxySpy).not.toHaveBeenCalled()
  })

  it('rejects unknown models before the payment proxy', async () => {
    const response = await handleChatCompletions(
      request({ model: 'made-up-model', messages: [] }), {} as Env, context(),
    )
    expect(response.status).toBe(400)
    expect(handleProxySpy).not.toHaveBeenCalled()
  })

  it('rejects streaming before the payment proxy', async () => {
    const response = await handleChatCompletions(
      request({ model: 'deepseek-v4-flash', messages: [], stream: true }), {} as Env, context(),
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: 'stream_not_supported' } })
    expect(handleProxySpy).not.toHaveBeenCalled()
  })

  it('drops OpenAI Bearer placeholders but preserves payment headers', async () => {
    handleProxySpy.mockResolvedValue(new Response('{}', { status: 402 }))
    await handleChatCompletions(
      request(
        { model: 'deepseek-v4-flash', messages: [] },
        { Authorization: 'Bearer x402', 'Payment-Signature': 'signed-payload', 'X-Request-Id': 'req_auth' },
      ),
      {} as Env,
      context(),
    )
    const proxied = handleProxySpy.mock.calls[0][0] as Request
    expect(proxied.headers.has('Authorization')).toBe(false)
    expect(proxied.headers.get('Payment-Signature')).toBe('signed-payload')
    expect(proxied.headers.get('X-Request-Id')).toBe('req_auth')
  })

  it('does not route to an unavailable fallback after terminal failure', async () => {
    handleProxySpy.mockResolvedValueOnce(new Response('{"error":"upstream"}', { status: 502 }))
    const response = await handleChatCompletions(
      request({ model: 'deepseek-v4-flash', messages: [] }), {} as Env, context(),
    )
    expect(handleProxySpy).toHaveBeenCalledTimes(1)
    expect(response.status).toBe(502)
    expect(response.headers.has('X-MPPRouter-Fallback-Reason')).toBe(false)
  })

  it('records missing usage as null instead of zero', async () => {
    const run = vi.fn().mockResolvedValue({ success: true })
    const bind = vi.fn(() => ({ run }))
    const prepare = vi.fn(() => ({ bind }))
    const env = { USAGE_DB: { prepare } } as unknown as Env
    const ctx = context()
    handleProxySpy.mockResolvedValue(new Response('{"choices":[]}', {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))
    await handleChatCompletions(
      request({ model: 'deepseek-v4-flash', messages: [] }, { 'X-Request-Id': 'req_test' }),
      env,
      ctx,
    )
    const task = (ctx.waitUntil as ReturnType<typeof vi.fn>).mock.calls[0][0] as Promise<void>
    await task
    const values = bind.mock.calls[0]
    expect(values.slice(8, 11)).toEqual([null, null, null])
  })

  describe('isModelSubstitution', () => {
    it('treats a pinned build of the same model as not a substitution', () => {
      expect(isModelSubstitution('claude-haiku-4-5', 'claude-haiku-4-5-20251001')).toBe(false)
      expect(isModelSubstitution('gpt-4o', 'gpt-4o.2024-08-06')).toBe(false)
      expect(isModelSubstitution('sonar', 'sonar')).toBe(false)
    })

  })

  it('records the model the merchant says it served, and flags a substitution', async () => {
    // How the grok substitution was caught: we asked for one model and the
    // merchant answered with another. Reading that off the response body by
    // hand does not scale, so the ledger records it.
    const run = vi.fn().mockResolvedValue({ success: true })
    const bind = vi.fn(() => ({ run }))
    const prepare = vi.fn(() => ({ bind }))
    const env = { USAGE_DB: { prepare } } as unknown as Env
    const ctx = context()
    handleProxySpy.mockResolvedValue(new Response(JSON.stringify({
      success: true,
      data: { id: 'c1', object: 'chat.completion', model: 'grok-4.3', choices: [] },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    await handleChatCompletions(
      request({ model: 'deepseek-v4-flash', messages: [] }), env, ctx,
    )
    await ((ctx.waitUntil as ReturnType<typeof vi.fn>).mock.calls[0][0] as Promise<void>)
    const evidence = JSON.parse(bind.mock.calls[0][15] as string)
    expect(evidence.served_model).toBe('grok-4.3')
    expect(evidence.model_substituted).toBe(true)
  })

  it('classifies final delivery and settlement independently from fallback', () => {
    expect(classifyFacadeStatus(new Response('{}', { status: 502 }), null, 'primary_failed')).toBe('failed')
    expect(classifyFacadeStatus(new Response('{}', {
      status: 200,
      headers: { 'X-MPPRouter-Quoted-Amount': '0.004', 'X-Payment-Settle-Status': 'failed' },
    }), '0.004', 'primary_failed')).toBe('delivered_unsettled')
    expect(classifyFacadeStatus(new Response('{}', { status: 200 }), null, null)).toBe('passthrough')
    expect(classifyFacadeStatus(new Response('{}', { status: 200 }), '0.004', 'primary_failed')).toBe('fallback_used')
    expect(classifyFacadeStatus(new Response('{}', {
      status: 502,
      headers: { 'X-MPPRouter-Quoted-Amount': '0.008', 'Refund-Status': 'pending' },
    }), '0.008', null)).toBe('failed')
  })
})

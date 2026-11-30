import { describe, expect, it, vi } from 'vitest'
import { handleHealth } from '../src/routes/health'
import type { Env } from '../src/index'

describe('public KV health probe', () => {
  it.each([null, 'ok'])('reads even when no marker was provisioned (%s)', async value => {
    const store = { get: vi.fn().mockResolvedValue(value), put: vi.fn(), delete: vi.fn() }
    const env = { MPP_STORE: store } as unknown as Env
    const responses = await Promise.all([handleHealth(env), handleHealth(env)])
    for (const response of responses) {
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ status: 'ok', kv_store: 'ok', kv_probe: 'read' })
    }
    expect(store.get).toHaveBeenCalledTimes(2)
    expect(store.put).not.toHaveBeenCalled()
    expect(store.delete).not.toHaveBeenCalled()
  })

  it('returns a stable degraded signal without returning internal errors', async () => {
    const env = { MPP_STORE: { get: vi.fn().mockRejectedValue(new Error('sensitive internal detail')) } } as unknown as Env
    const response = await handleHealth(env)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ status: 'ok', kv_store: 'error: read failed', kv_probe: 'read' })
  })
})

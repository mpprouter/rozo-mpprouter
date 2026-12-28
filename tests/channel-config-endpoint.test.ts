/**
 * GET /v1/playground/config — the `channel` block must carry exactly the
 * fields the frontend needs to build the Soroban open tx.
 */
import { describe, expect, it } from 'vitest'
import { handlePlaygroundConfig } from '../src/routes/playground'

const ROUTER = 'GBJ7NMENUWLOA5Z5UC3YQROMMY3XKHZYAOYOFL2SXJUGNRVZVG5GAYBV'
const COLLECTOR = 'GDWM2FKQWKLQRODMJ66YPGLCJPEMTI45ICDSTN4QX2T637R6IV2FJ3ZG'
const FACTORY = 'C' + 'D'.repeat(55)

function env(overrides: Record<string, unknown> = {}) {
  return {
    PLAYGROUND_ENABLED: 'true',
    PLAYGROUND_CHANNEL_ENABLED: 'true',
    PLAYGROUND_CHANNEL_FACTORY: FACTORY,
    PLAYGROUND_CHANNEL_TO: COLLECTOR,
    STELLAR_NETWORK: 'stellar:pubnet',
    STELLAR_ROUTER_PUBLIC: ROUTER,
    STELLAR_RPC_URL: 'https://soroban-rpc.example',
    ...overrides,
  } as any
}

describe('playground config — channel block', () => {

  it('uses the testnet passphrase when the router is on testnet', async () => {
    const res = handlePlaygroundConfig(env({ STELLAR_NETWORK: 'stellar:testnet' }), 'https://api.test')
    const body = (await res.json()) as any
    expect(body.channel.network_passphrase).toBe('Test SDF Network ; September 2015')
  })
})

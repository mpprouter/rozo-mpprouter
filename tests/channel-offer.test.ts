/**
 * mpp-spec §3.4 channel offer — the `scheme: "channel"` entry the metered
 * channel endpoints put in their 402 `accepts[]`, and the same object in
 * GET /v1/playground/config for discovery.
 */
import { describe, expect, it } from 'vitest'
import { Transport } from 'mppx/client'
import {
  channelOffer,
  withChannelOffer,
} from '../src/playground/channel-offer'

const COLLECTOR = 'GDWM2FKQWKLQRODMJ66YPGLCJPEMTI45ICDSTN4QX2T637R6IV2FJ3ZG'
const FACTORY = 'CB2QKWMDDWW5UNLNJG427SZMLU6ERARRXBBSMBNMXYY44JT2UVI3YG2C'
const WASM = '1de601712ea0d117d220a65af62f7fee32731dc764f278556af768878608e407'

function env(overrides: Record<string, unknown> = {}) {
  return {
    PLAYGROUND_ENABLED: 'true',
    PLAYGROUND_CHANNEL_ENABLED: 'true',
    PLAYGROUND_CHANNEL_FACTORY: FACTORY,
    PLAYGROUND_CHANNEL_TO: COLLECTOR,
    PLAYGROUND_CHANNEL_WASM_HASH: WASM,
    STELLAR_NETWORK: 'stellar:pubnet',
    STELLAR_ROUTER_PUBLIC: 'GBJ7NMENUWLOA5Z5UC3YQROMMY3XKHZYAOYOFL2SXJUGNRVZVG5GAYBV',
    STELLAR_RPC_URL: 'https://rpc.example',
    ...overrides,
  } as any
}

describe('channelOffer', () => {
  it('is null when any trust anchor is missing or the surface is off (fail closed)', () => {
    expect(channelOffer(env({ PLAYGROUND_CHANNEL_FACTORY: '' }), 'https://x.test')).toBeNull()
    expect(channelOffer(env({ PLAYGROUND_CHANNEL_TO: '' }), 'https://x.test')).toBeNull()
    expect(channelOffer(env({ PLAYGROUND_CHANNEL_WASM_HASH: 'zz' }), 'https://x.test')).toBeNull()
    expect(channelOffer(env({ PLAYGROUND_CHANNEL_ENABLED: 'false' }), 'https://x.test')).toBeNull()
  })
})

describe('offer envelope in the 402 body', () => {

  it('merges into an existing JSON 402 body, keeps headers, never adds Payment-Required', async () => {
    const orig = new Response('{"error":"channel_not_registered","hint":"x"}', {
      status: 402,
      headers: { 'WWW-Authenticate': 'Payment abc', 'content-type': 'application/json' },
    })
    const res = await withChannelOffer(orig, env(), 'https://x.test/v1/playground/channel/chat', 1n)
    expect(res.status).toBe(402)
    expect(res.headers.get('WWW-Authenticate')).toBe('Payment abc')
    expect(res.headers.get('Payment-Required')).toBeNull()
    const body = (await res.json()) as any
    expect(body.error).toBe('channel_not_registered')
    expect(body.hint).toBe('x')
    expect(body.accepts[0].scheme).toBe('channel')
    expect(body.accepts[0].amount).toBe('1')
  })

  it('leaves a non-JSON body alone, and is a no-op with no offer', async () => {
    const html = new Response('<html>pay</html>', { status: 402, headers: { 'content-type': 'text/html' } })
    const res = await withChannelOffer(html, env(), 'https://x.test/a', 1n)
    expect(await res.text()).toBe('<html>pay</html>')
    expect(res.headers.get('content-type')).toBe('text/html')

    const same = new Response('x', { status: 402 })
    expect(await withChannelOffer(same, env({ PLAYGROUND_CHANNEL_FACTORY: '' }), 'https://x.test/a')).toBe(same)
  })

  it("mppx 0.7.0's own client parser still reads our 402 (the regression the header version caused)", async () => {
    // A real mppx WWW-Authenticate challenge line; the parser must find it and
    // must not throw on anything else we add to the response.
    const wwwAuth =
      'Payment id="c1", realm="x.test", method="stellar-channel", intent="charge", request="eyJhbW91bnQiOiIwLjAyIn0", expires="2099-01-01T00:00:00.000Z"'
    const orig = new Response(null, { status: 402, headers: { 'WWW-Authenticate': wwwAuth } })
    const res = await withChannelOffer(orig, env(), 'https://x.test/v1/playground/channel/chat', 220000n)
    const t = Transport.http()
    const challenges = t.getChallenges ? t.getChallenges(res) : [t.getChallenge(res)]
    expect(challenges.length).toBeGreaterThanOrEqual(1)
    expect((challenges[0] as any).method).toBe('stellar-channel')
  })
})

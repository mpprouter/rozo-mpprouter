/**
 * RewardsClient: the MPP Router side of the rewards service internal API
 * (rozo-agent-checkout docs/rewards/router-internal-v1.md, commit 79b1372;
 * fixtures copied to tests/fixtures/router-internal-v1.fixtures.json).
 *
 * - HMAC-SHA256 headers x-rozo-kid / -timestamp / -nonce / -signature over
 *   "rozo-rewards-router/v1\n<METHOD>\n<path>\n<ts>\n<nonce>\n<sha256(body)>"
 *   (contract section 2). The key is read from env at call time
 *   (REFERRAL_REWARDS_HMAC_KEY, 64 hex, a Worker secret) and never logged.
 * - Every POST carries an idempotency-key chosen per logical operation.
 * - Every call has an explicit deadline. A timeout, a transport error, a 5xx,
 *   a non-JSON body or any answer that is not the contract's shape is an
 *   `unknown` result: the caller changes nothing and retries later.
 * - Config: `rewardsBaseUrl` and `rewardsHmacKid` in REFERRAL_SUBSIDY_CONFIG_JSON
 *   (optional there, so nothing new is needed while the flag is off). Missing
 *   config or key: every call is `unknown` (fail closed, no outbound call).
 */

import { parseSubsidyConfig } from './subsidy-config'
import { jcs } from './subsidy-voucher'

export const REWARDS_ROUTER_PREFIX = '/internal/router/v1'
export const REWARDS_SIGNING_DOMAIN = 'rozo-rewards-router/v1'
export const REWARDS_CALL_DEADLINE_MS = 5000

export type RewardsResult =
  | { kind: 'ok'; status: number; body: any }
  | { kind: 'refused'; status: number; code: string; reason: string | null; body: any }
  | { kind: 'unknown'; why: string; status: number }

export interface RewardsEnv {
  REFERRAL_SUBSIDY_CONFIG_JSON?: string
  REFERRAL_REWARDS_HMAC_KEY?: string
}

const HEX64 = /^[0-9a-f]{64}$/
const KEY_RE = /^[A-Za-z0-9_:.-]{8,128}$/

function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', bytes))
}

async function hmacHex(keyHex: string, msg: string): Promise<string> {
  const key = new Uint8Array(keyHex.match(/../g)!.map((h) => parseInt(h, 16)))
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return hex(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg)))
}

/**
 * Idempotency key per logical operation AND exact body (round 16 P1-1): the
 * same operation with a byte-identical canonical body reuses the key (the
 * stored answer comes back); a changed body (new arrivals, a re-fetched
 * signer answer) gets a new key, so a stored refusal is re-evaluated.
 */
export async function bodyKey(op: string, id: string, body: unknown): Promise<string> {
  const h = await sha256Hex(new TextEncoder().encode(jcs(body)))
  const k = `${op}:${id}:${h.slice(0, 24)}`
  return k.length <= 128 ? k : `${op}:${h}`
}

export function newNonce(): string {
  const b = new Uint8Array(18)
  crypto.getRandomValues(b)
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** The exact signing string of contract section 2. */
export async function rewardsSigningString(method: string, path: string, ts: string, nonce: string, body: Uint8Array): Promise<string> {
  return [REWARDS_SIGNING_DOMAIN, method.toUpperCase(), path, ts, nonce, await sha256Hex(body)].join('\n')
}

export async function signRewardsRequest(
  keyHex: string,
  kid: string,
  method: string,
  path: string,
  body: Uint8Array,
  nowMs: number,
  nonce = newNonce(),
): Promise<Record<string, string>> {
  const ts = String(Math.floor(nowMs / 1000))
  const sig = await hmacHex(keyHex, await rewardsSigningString(method, path, ts, nonce, body))
  return { 'x-rozo-kid': kid, 'x-rozo-timestamp': ts, 'x-rozo-nonce': nonce, 'x-rozo-signature': sig }
}

/**
 * Contract status/code pairs (router-internal-v1 sections 3 and 5):
 *   200 ok:true                        ok
 *   400 BAD_REQUEST                    final (stored under the key)
 *   401 UNAUTHENTICATED                retryable (never touches the key; clock or nonce)
 *   404 NOT_FOUND                      final
 *   409 INVALID_STATE                  final
 *   409 NOT_TERMINAL                   final
 *   409 IDEMPOTENCY_CONFLICT           final for that key (keys are body-derived, so a changed body never reuses one)
 *   409 IN_PROGRESS                    retryable (first request with the key still running; retry the same key)
 *   503 SERVICE_UNAVAILABLE, any 5xx   retryable (not stored)
 *   timeout, transport, non-JSON, any other shape: retryable (unknown)
 * Retryable answers are returned as `unknown`: nothing is listed or finished.
 */
function classify(status: number, body: any): RewardsResult {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return { kind: 'unknown', why: 'non-JSON or non-object body', status }
  if (status >= 500) return { kind: 'unknown', why: `HTTP ${status}`, status }
  if (status === 409 && body.ok === false && body.error?.code === 'IN_PROGRESS') return { kind: 'unknown', why: 'IN_PROGRESS', status }
  if (status === 401) return { kind: 'unknown', why: `UNAUTHENTICATED:${body.error?.reason ?? ''}`, status }
  if (status === 200 && body.ok === true) return { kind: 'ok', status, body }
  if (status >= 400 && status < 500 && body.ok === false && body.error && typeof body.error.code === 'string') {
    return { kind: 'refused', status, code: body.error.code, reason: typeof body.error.reason === 'string' ? body.error.reason : null, body }
  }
  return { kind: 'unknown', why: `non-contract answer HTTP ${status}`, status }
}

export class RewardsClient {
  constructor(
    private readonly env: RewardsEnv,
    private readonly opts: { fetch?: typeof fetch; nowMs?: () => number; deadlineMs?: number } = {},
  ) {}

  private config(): { base: string; kid: string; key: string } | null {
    const cfg = parseSubsidyConfig(this.env.REFERRAL_SUBSIDY_CONFIG_JSON)
    const key = this.env.REFERRAL_REWARDS_HMAC_KEY
    if (!cfg || !cfg.rewardsBaseUrl || !cfg.rewardsHmacKid || typeof key !== 'string' || !HEX64.test(key)) return null
    return { base: cfg.rewardsBaseUrl.replace(/\/+$/, ''), kid: cfg.rewardsHmacKid, key }
  }

  async call(method: 'GET' | 'POST', subpath: string, body: unknown, idempotencyKey?: string): Promise<RewardsResult> {
    const c = this.config()
    if (!c) return { kind: 'unknown', why: 'rewards client not configured', status: 0 }
    if (method === 'POST' && (!idempotencyKey || !KEY_RE.test(idempotencyKey))) {
      return { kind: 'unknown', why: 'bad idempotency key', status: 0 }
    }
    const path = `${REWARDS_ROUTER_PREFIX}${subpath}`
    const bytes = method === 'POST' ? new TextEncoder().encode(JSON.stringify(body)) : new Uint8Array(0)
    const now = (this.opts.nowMs ?? Date.now)()
    try {
      const headers: Record<string, string> = await signRewardsRequest(c.key, c.kid, method, path, bytes, now)
      if (method === 'POST') {
        headers['content-type'] = 'application/json'
        headers['idempotency-key'] = idempotencyKey as string
      }
      const res = await (this.opts.fetch ?? fetch)(`${c.base}${path}`, {
        method,
        headers,
        ...(method === 'POST' ? { body: bytes } : {}),
        signal: AbortSignal.timeout(this.opts.deadlineMs ?? REWARDS_CALL_DEADLINE_MS),
      })
      const text = await res.text()
      let parsed: any = null
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = null
      }
      return classify(res.status, parsed)
    } catch (e) {
      return { kind: 'unknown', why: `transport: ${(e as Error)?.name ?? 'error'}`, status: 0 }
    }
  }

  issue(body: Record<string, unknown>, key: string) {
    return this.call('POST', '/vouchers/issue', body, key)
  }
  replace(body: Record<string, unknown>, key: string) {
    return this.call('POST', '/vouchers/replace', body, key)
  }
  beginSettlement(body: Record<string, unknown>, key: string) {
    return this.call('POST', '/settlements/begin', body, key)
  }
  paidOrder(body: Record<string, unknown>, key: string) {
    return this.call('POST', '/paid-orders', body, key)
  }
  recordOutcome(body: Record<string, unknown>, key: string) {
    return this.call('POST', '/outcomes', body, key)
  }
  abandon(body: Record<string, unknown>, key: string) {
    return this.call('POST', '/vouchers/abandon', body, key)
  }
  getGrant(grantId: string) {
    return this.call('GET', `/grants/${encodeURIComponent(grantId)}`, undefined)
  }
}

// ── 401 visibility (ruling): count streaks per pending record ───────────────

export const REWARDS_401_LIST_AFTER_MS = 30 * 60_000
let clock: () => number = () => Date.now()
/** Tests only: override the clock used for 401 streaks. */
export function setReferralClockForTests(fn: (() => number) | null): void {
  clock = fn ?? (() => Date.now())
}
/** 401 answers seen since the last reset (the sweep summary reads and resets it). */
export const rewards401Counter = { seen: 0 }

/**
 * Record the outcome of a rewards call for one pending record. A 401 extends
 * the record's streak; after 30 minutes of nothing but 401 the order is listed
 * once for a human (`REWARDS_UNAUTHENTICATED`) while the record keeps
 * retrying (it is never finished or dropped here). Any other answer clears the
 * streak. Never throws; never logs the key or signature.
 */
export async function noteRewardsAnswer(
  env: { ATOMIC_STORE?: DurableObjectNamespace },
  record: string,
  intentsOrderId: string,
  r: RewardsResult,
): Promise<void> {
  const { auth401, listedConfirmed } = await import('./subsidy-reservation')
  try {
    const is401 = r.kind === 'unknown' && r.status === 401
    if (!is401) {
      await auth401(env, { record, op: 'clear' })
      return
    }
    rewards401Counter.seen++
    const s = await auth401(env, { record, op: 'note', at: new Date(clock()).toISOString() })
    if (s.ok && !s.listed && s.firstAt && clock() - Date.parse(s.firstAt) >= REWARDS_401_LIST_AFTER_MS) {
      if (await listedConfirmed(env, intentsOrderId, 'REWARDS_UNAUTHENTICATED')) await auth401(env, { record, op: 'listed' })
    }
  } catch {
    // visibility only; the record keeps its own retry state
  }
}

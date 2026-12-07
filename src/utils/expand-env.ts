/**
 * ROUTER_CONFIG_JSON: several plain config values packed into ONE text binding.
 *
 * Why: Cloudflare caps a Worker at 128 text bindings (plain vars + secrets
 * together). This Worker hit the cap on 2026-12-07 (a deploy adding one var
 * failed with error 10055). Low-risk plain config moves into one JSON var so
 * new settings do not each cost a binding slot.
 *
 * Contract of expandEnv(env):
 *  - ROUTER_CONFIG_JSON must be a JSON object whose values are strings. Each
 *    key becomes available as env[key], exactly as if it were its own [vars]
 *    entry.
 *  - An individually bound key always wins: a [vars] entry, a secret, a
 *    dashboard override or a non-text binding (KV, D1, Durable Object,
 *    service) with the same name is never replaced.
 *  - Non-string values are ignored. Malformed JSON (or a non-object) is
 *    logged once per isolate and env is returned unchanged.
 *  - Pure: env itself is never mutated; a copy is returned only when a key is
 *    actually added. The parsed JSON is cached per raw string, and calling it
 *    twice is a no-op.
 *
 * Every entry point that receives env (default fetch / scheduled, and every
 * Durable Object constructor that takes env) must pass it through here; see
 * tests/router-config-json.test.ts, which checks this statically.
 *
 * Do not put secrets, money caps, fee values or payout addresses in the JSON:
 * keep those as individual bindings so they stay visible and reviewable one
 * by one.
 */

export const ROUTER_CONFIG_KEY = 'ROUTER_CONFIG_JSON'

const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

let warnedMalformed = false
let parsedRaw: string | undefined
let parsedValues: ReadonlyArray<[string, string]> | null = null

/** Test hook: forget the parse cache and the once-only warning. */
export function resetExpandEnvForTests(): void {
  warnedMalformed = false
  parsedRaw = undefined
  parsedValues = null
}

function parseConfig(raw: string): ReadonlyArray<[string, string]> | null {
  if (raw === parsedRaw) return parsedValues
  let values: ReadonlyArray<[string, string]> | null = null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      values = Object.entries(parsed as Record<string, unknown>).filter(
        (e): e is [string, string] => typeof e[1] === 'string' && !RESERVED_KEYS.has(e[0]),
      )
    }
  } catch {
    values = null
  }
  if (values === null && !warnedMalformed) {
    warnedMalformed = true
    // Never log the raw value.
    console.warn(`[router-config] ${ROUTER_CONFIG_KEY} is not a JSON object; ignored`)
  }
  parsedRaw = raw
  parsedValues = values
  return values
}

function isBound(env: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(env, key)
    && (env as Record<string, unknown>)[key] !== undefined
}

export function expandEnv<T extends object>(env: T): T {
  const raw = (env as Record<string, unknown>)[ROUTER_CONFIG_KEY]
  if (typeof raw !== 'string' || raw === '') return env
  const values = parseConfig(raw)
  const extra = values ? values.filter(([k]) => !isBound(env, k)) : []
  if (extra.length === 0) return env
  // Copy every own property (enumerable or not) of the runtime env, then add
  // the missing keys as ordinary enumerable data properties.
  const out = Object.create(
    Object.getPrototypeOf(env),
    Object.getOwnPropertyDescriptors(env),
  ) as Record<string, unknown>
  for (const [k, v] of extra) {
    Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true })
  }
  return out as T
}

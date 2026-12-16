/**
 * Referral subsidy configuration (B3). Fail closed on every path.
 *
 * REFERRAL_SUBSIDY_PAY_ENABLED: exactly "true" enables the voucher path in
 * the Coinbase order binding gate. Default (absent) is off. Low-risk flag,
 * it may live in ROUTER_CONFIG_JSON.
 *
 * REFERRAL_SUBSIDY_CONFIG_JSON: ONE text binding (the Worker is at the 128
 * text-binding limit) holding public keys, revocation lists and money caps.
 * It must be its own binding, never inside ROUTER_CONFIG_JSON (money caps):
 *   {
 *     "env": "prod" | "staging" | "dev",
 *     "keys": { "<kid>": "<64 lower-case hex Ed25519 public key>" },
 *     "revokedKids": ["<kid>"],
 *     "revokedGrants": ["<grantId>"],
 *     "perOrderCapAtomic": "<decimal USDC atomic>",
 *     "dailyCapAtomic": "<decimal USDC atomic, per UTC day>",
 *     "totalCapAtomic": "<decimal USDC atomic, cumulative>",
 *     "amountRule": "fee_in_destination" | "fee_not_in_destination"
 *   }
 *   (optional) "rewardsBaseUrl": "https://...", "rewardsHmacKid": "<kid>"
 *   with the HMAC key itself in the Worker secret REFERRAL_REWARDS_HMAC_KEY.
 * amountRule is REQUIRED (no default): which comparison subsidyAmountCheck
 * (subsidy-gate.ts) applies. See the internal integration notes.
 * Any missing member, wrong type, unknown env, malformed key or non-canonical
 * decimal makes the whole config null, and the caller refuses every voucher.
 * A missing cap is NOT defaulted to anything but refusal.
 */

const DECIMAL_RE = /^(0|[1-9][0-9]{0,18})$/
const HEX64_RE = /^[0-9a-f]{64}$/
const ENVS = new Set(['prod', 'staging', 'dev'])
export const SUBSIDY_AMOUNT_RULES = ['fee_in_destination', 'fee_not_in_destination'] as const
export type SubsidyAmountRule = (typeof SUBSIDY_AMOUNT_RULES)[number]

export interface SubsidyConfig {
  env: string
  keys: Readonly<Record<string, string>>
  revokedKids: readonly string[]
  revokedGrants: readonly string[]
  perOrderCapAtomic: bigint
  dailyCapAtomic: bigint
  totalCapAtomic: bigint
  amountRule: SubsidyAmountRule
  /** Rewards service internal API (router-internal-v1). Optional: missing => every rewards call is unknown. */
  rewardsBaseUrl: string | null
  rewardsHmacKid: string | null
  /** Decision 2: replacements per order before the order is held for a human (default 2). */
  maxReplacements: number
}

export function referralSubsidyEnabled(env: { REFERRAL_SUBSIDY_PAY_ENABLED?: string }): boolean {
  return env.REFERRAL_SUBSIDY_PAY_ENABLED === 'true'
}

function stringList(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null
  if (!v.every((x) => typeof x === 'string' && x.length > 0)) return null
  return v as string[]
}

export function parseSubsidyConfig(raw: unknown): SubsidyConfig | null {
  if (typeof raw !== 'string' || raw.length === 0) return null
  let o: unknown
  try {
    o = JSON.parse(raw)
  } catch {
    return null
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null
  const c = o as Record<string, unknown>
  if (typeof c.env !== 'string' || !ENVS.has(c.env)) return null
  if (!c.keys || typeof c.keys !== 'object' || Array.isArray(c.keys)) return null
  const keys: Record<string, string> = Object.create(null)
  for (const [kid, pub] of Object.entries(c.keys as Record<string, unknown>)) {
    if (kid.length === 0 || typeof pub !== 'string' || !HEX64_RE.test(pub)) return null
    keys[kid] = pub
  }
  const revokedKids = stringList(c.revokedKids)
  const revokedGrants = stringList(c.revokedGrants)
  if (!revokedKids || !revokedGrants) return null
  const caps: bigint[] = []
  for (const name of ['perOrderCapAtomic', 'dailyCapAtomic', 'totalCapAtomic']) {
    const v = c[name]
    if (typeof v !== 'string' || !DECIMAL_RE.test(v)) return null
    caps.push(BigInt(v))
  }
  if (typeof c.amountRule !== 'string' || !(SUBSIDY_AMOUNT_RULES as readonly string[]).includes(c.amountRule)) return null
  let rewardsBaseUrl: string | null = null
  if (c.rewardsBaseUrl !== undefined) {
    if (typeof c.rewardsBaseUrl !== 'string' || !/^https:\/\/[^\s/?#]+(\/[^\s?#]*)?$/.test(c.rewardsBaseUrl)) return null
    rewardsBaseUrl = c.rewardsBaseUrl
  }
  let rewardsHmacKid: string | null = null
  if (c.rewardsHmacKid !== undefined) {
    if (typeof c.rewardsHmacKid !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(c.rewardsHmacKid)) return null
    rewardsHmacKid = c.rewardsHmacKid
  }
  let maxReplacements = 2
  if (c.maxReplacements !== undefined) {
    // Hard maximum 2 superseded entries (signer e8f556b rule 1, product rule).
    if (typeof c.maxReplacements !== 'number' || !Number.isInteger(c.maxReplacements) || c.maxReplacements < 0 || c.maxReplacements > 2) return null
    maxReplacements = c.maxReplacements
  }
  return {
    maxReplacements,
    rewardsBaseUrl,
    rewardsHmacKid,
    amountRule: c.amountRule as SubsidyAmountRule,
    env: c.env,
    keys,
    revokedKids,
    revokedGrants,
    perOrderCapAtomic: caps[0],
    dailyCapAtomic: caps[1],
    totalCapAtomic: caps[2],
  }
}

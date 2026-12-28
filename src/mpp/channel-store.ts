/**
 * Tempo channel state store — thin KV helpers.
 *
 * V1 scope: one channel per merchant, no locks, no cache, no
 * history. We persist exactly enough to rebuild the Tempo client's
 * voucher context on a cold start of the Cloudflare Worker.
 *
 * Why no in-memory cache: Cloudflare Workers spin isolates up and
 * down unpredictably, so any per-isolate cache would either be
 * stale on the next invocation or force us to deal with cache
 * invalidation races. KV is cheap enough (single read + single
 * write per paid request) that the simpler design wins.
 *
 * Why no fail-closed logic in `get()`: mppx's tempo.session server
 * code rejects a stale cumulative voucher at the merchant on sign
 * verification — we propagate that failure rather than trying to
 * re-implement voucher freshness checks here.
 */

import { privateKeyToAccount } from 'viem/accounts'
import type { RouterEnv as Env } from '../router-env'

/**
 * A single Tempo payment channel the Router has opened against
 * one upstream merchant. The shape mirrors what mppx's
 * `tempo.session()` manual-mode context expects for the `voucher`
 * action, plus the metadata the operator scripts need to inspect
 * channels without having to replay the on-chain open transaction.
 */
export type TempoChannelState = {
  /** Opaque channel id assigned by the Tempo escrow contract at open. */
  channelId: `0x${string}`
  /** Address of the escrow contract holding the channel's deposit. */
  escrowContract: `0x${string}`
  /** Merchant (payee) address — where vouchers settle to. */
  payee: `0x${string}`
  /** Token contract (e.g. Tempo USDC) used for this channel. */
  currency: `0x${string}`
  /** EVM chain id (Tempo L2). */
  chainId: number
  /**
   * EVM address of the signer the Router uses to sign vouchers for
   * this channel. Normally equals the Router's Tempo wallet derived
   * from TEMPO_ROUTER_PRIVATE_KEY.
   */
  authorizedSigner: `0x${string}`
  /**
   * TIP-1034 channel descriptor — the struct that uniquely identifies
   * this channel on-chain. Required by the mppx 0.7.0 TIP-1034
   * session method when building manual-mode voucher credentials.
   *
   * Shape: { authorizedSigner, expiringNonceHash, operator, payee,
   *          payer, salt, token }
   *
   * Populated at channel open by the operator's open-channel tool
   * via the `sessionStore.set(channel)` callback (mppx 0.7.0 API).
   * Absent on channels opened with pre-0.7.0 mppx — those channels
   * must be re-opened before the TIP-1034 session path can serve vouchers.
   */
  descriptor?: {
    authorizedSigner: `0x${string}`
    expiringNonceHash: `0x${string}`
    operator: `0x${string}`
    payee: `0x${string}`
    payer: `0x${string}`
    salt: `0x${string}`
    token: `0x${string}`
  }
  /**
   * Cumulative voucher amount in TOKEN BASE UNITS as a decimal
   * string (not hex, not scientific). Monotone: never decreases.
   * Every successful upstream 2xx response bumps this by the
   * merchant's 402 amount.
   *
   * Stored as a string because JavaScript `number` cannot hold
   * arbitrary-precision integers and JSON cannot round-trip bigint.
   */
  cumulativeRaw: string
  /**
   * Total deposit locked into the channel at open, in the same
   * token base units. When `cumulativeRaw` reaches `depositRaw`
   * the channel is drained and must be closed and re-opened.
   * Operator scripts read this to compute remaining balance.
   */
  depositRaw: string
  /** ISO-8601 timestamp at channel open. */
  openedAt: string
  /**
   * ISO-8601 timestamp of the most recent cumulative bump. Purely
   * informational — used by inspect-channels to show the operator
   * when the channel was last touched. Not read by the hot path.
   */
  lastVoucherAt?: string
}

/**
 * KV key layout:
 *   tempoChannel:<merchantId>  → JSON-encoded TempoChannelState
 *
 * `merchantId` is the same string used as the route's `id` field
 * in `src/services/merchants.ts`, e.g. `"openrouter"`. Keeping
 * these in lockstep is the operator's job — there is no foreign
 * key enforcement in KV.
 */
const KEY_PREFIX = 'tempoChannel:'

/**
 * Second slot used across a router key rotation. A voucher only redeems when
 * signed by the channel's on-chain `authorizedSigner`, and a Worker secret
 * change cannot be atomic with a KV write, so during a rotation the entries for
 * both keys exist and each Worker version picks the one its own key can sign.
 * Rolling the secrets back therefore also rolls the channels back.
 */
const ALT_KEY_PREFIX = 'tempoChannelAlt:'

function key(merchantId: string): string {
  return `${KEY_PREFIX}${merchantId}`
}

function altKey(merchantId: string): string {
  return `${ALT_KEY_PREFIX}${merchantId}`
}

async function readSlot(env: Env, kvKey: string): Promise<TempoChannelState | null> {
  const raw = await env.MPP_STORE.get(kvKey)
  if (!raw) return null
  try {
    return JSON.parse(raw) as TempoChannelState
  } catch {
    // Corrupt or hand-edited value. Treat as "no channel" — the
    // operator will have to reopen. Swallowing this rather than
    // throwing keeps a single bad KV entry from breaking the
    // charge-mode routes that share the Worker.
    return null
  }
}

/**
 * The address that actually signs vouchers. Derived from the key rather than
 * read from TEMPO_ROUTER_ADDRESS, so a mismatched secret pair cannot select a
 * channel this key is unable to sign for.
 */
function routerSigner(env: Env): string | null {
  const privateKey = env.TEMPO_ROUTER_PRIVATE_KEY
  if (privateKey) return privateKeyToAccount(privateKey as `0x${string}`).address.toLowerCase()
  return env.TEMPO_ROUTER_ADDRESS?.toLowerCase() ?? null
}

function signedByRouter(env: Env, state: TempoChannelState): boolean {
  const signer = state.authorizedSigner?.toLowerCase()
  const router = routerSigner(env)
  // No key configured means nothing can be signed; only then is there nothing to compare.
  return router === null || signer === router
}

/**
 * Find the slot holding a channel the current router key can sign for. A
 * channel in neither slot is reported as absent: signing it would produce a
 * voucher the merchant must reject, while the watermark still advanced.
 */
async function resolveChannel(
  env: Env,
  merchantId: string,
): Promise<{ kvKey: string; state: TempoChannelState } | null> {
  const primaryKey = key(merchantId)
  const primary = await readSlot(env, primaryKey)
  if (primary && signedByRouter(env, primary)) return { kvKey: primaryKey, state: primary }
  const alternateKey = altKey(merchantId)
  const alternate = await readSlot(env, alternateKey)
  if (alternate && signedByRouter(env, alternate)) return { kvKey: alternateKey, state: alternate }
  return null
}

/**
 * Read the current channel state for a merchant. Returns `null`
 * if no channel signable by the current router key is installed —
 * callers must treat this as "session path unavailable, fall back
 * or fail loudly".
 */
export async function getTempoChannel(
  env: Env,
  merchantId: string,
): Promise<TempoChannelState | null> {
  return (await resolveChannel(env, merchantId))?.state ?? null
}

/**
 * Overwrite the full channel state for a merchant. Used by
 * the operator's open-channel tool at channel open and by
 * the operator's channel inspection tool when the operator needs to
 * hand-edit state in response to a recovery scenario.
 *
 * This is a blind put — it does NOT preserve existing
 * `cumulativeRaw`. If you want to advance the watermark from
 * the hot path, use `bumpCumulative` instead.
 */
export async function putTempoChannel(
  env: Env,
  merchantId: string,
  state: TempoChannelState,
): Promise<void> {
  await env.MPP_STORE.put(key(merchantId), JSON.stringify(state))
}

/**
 * List every merchant that currently has a Tempo channel
 * installed. Used by the operator's channel inspection tool; not called
 * from the hot path.
 *
 * KV's list() is eventually consistent across data centers, so
 * two operator runs within a few seconds may see slightly
 * different results after a put. That's fine for an inspection
 * tool.
 */
export async function listTempoChannels(
  env: Env,
): Promise<Array<{ merchantId: string; state: TempoChannelState }>> {
  const out: Array<{ merchantId: string; state: TempoChannelState }> = []
  let cursor: string | undefined
  do {
    const page = await env.MPP_STORE.list({ prefix: KEY_PREFIX, cursor })
    for (const k of page.keys) {
      const merchantId = k.name.slice(KEY_PREFIX.length)
      const state = await readSlot(env, k.name)
      if (state) out.push({ merchantId, state })
    }
    cursor = page.list_complete ? undefined : page.cursor
  } while (cursor)
  return out
}

/**
 * Monotone cumulative update. Called from the session path's
 * `onChannelUpdate` callback after a 2xx upstream response.
 *
 * Contract: `stored.cumulativeRaw = max(stored, incoming)`. If
 * `incoming` is lower than `stored` we silently drop the write —
 * that can only happen if two in-flight requests race and the
 * slower one lands second with stale data. The larger value is
 * the correct watermark; we never rewind.
 *
 * Uses BigInt for the comparison so amounts can exceed 2^53.
 *
 * Race window: Cloudflare KV is eventually consistent across
 * colos, so two concurrent bumps CAN both read the same old
 * value and write the same new value without last-writer-wins
 * detecting the collision. In practice mppx's tempo.session
 * server code rejects a non-strictly-monotonic voucher at the
 * merchant, so a lost bump becomes a lost request (HTTP error)
 * rather than a silent double-spend. We trade that narrow
 * failure mode for the simplicity of no locks.
 */
export async function bumpCumulative(
  env: Env,
  merchantId: string,
  newCumulativeRaw: string,
): Promise<void> {
  if (!/^\d+$/.test(newCumulativeRaw)) {
    throw new Error(
      `bumpCumulative: cumulative must be non-negative integer string, got ${newCumulativeRaw}`,
    )
  }
  const resolved = await resolveChannel(env, merchantId)
  const current = resolved?.state
  if (!resolved || !current) {
    // No channel means no session to bump. This should never
    // happen in practice — callers read the channel before
    // signing a voucher — but we refuse rather than silently
    // installing a partial record.
    throw new Error(`bumpCumulative: no channel for merchant ${merchantId}`)
  }
  const stored = BigInt(current.cumulativeRaw)
  const incoming = BigInt(newCumulativeRaw)
  if (incoming <= stored) return
  const next: TempoChannelState = {
    ...current,
    cumulativeRaw: incoming.toString(),
    lastVoucherAt: new Date().toISOString(),
  }
  await env.MPP_STORE.put(resolved.kvKey, JSON.stringify(next))
}

/**
 * KV channel key a route pays through on the tempo.session path: the
 * operator-set `sessionChannelKey` when present, else the route id.
 */
export function sessionChannelKeyFor(route: { id: string; sessionChannelKey?: string }): string {
  return route.sessionChannelKey || route.id
}

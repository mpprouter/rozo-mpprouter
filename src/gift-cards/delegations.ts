/**
 * Revocable buyer delegation credentials for CLI / MCP agents (purchase API).
 *
 * Secret: "gb_live_" + base64url(32 random bytes). Only SHA-256(secret) is
 * stored, under `dlg:<hash>`, in the gift ledger Durable Object. A record is
 * bound to the creating buyer (owner = hashed sub, wallet = bound wallet
 * hash) and carries fixed scopes:
 *   catalog, quote, order:create, order:read
 * Never: claim, wallet binding, delegation management. Management needs a
 * per-request JWS from the verified web session (enforced by the caller).
 * Expiry default 30 days, max 90; at most 5 active per buyer; last-used is
 * recorded; each credential is rate limited.
 */
export const DELEGATION_PREFIX = 'gb_live_'
export const DELEGATION_SCOPES = ['catalog', 'quote', 'order:create', 'order:read'] as const
export type DelegationScope = typeof DELEGATION_SCOPES[number]
export const DELEGATION_DEFAULT_DAYS = 30
export const DELEGATION_MAX_DAYS = 90
export const DELEGATION_MAX_ACTIVE = 5
/** Requests per credential per window. */
export const DELEGATION_RATE_LIMIT = 60
export const DELEGATION_RATE_WINDOW_MS = 60_000
/** last_used is written at most this often (saves writes). */
const LAST_USED_RESOLUTION_MS = 60_000
/** Revoked / expired ids kept in the owner index for listing. */
export const DELEGATION_HISTORY_KEPT = 20
const DAY = 86_400_000

export interface DelegationRecord {
  id: string
  hash: string
  owner: string
  wallet: string
  label: string
  scopes: DelegationScope[]
  created: number
  expires: number
  last_used?: number
  revoked?: number
}
type Store = Pick<DurableObjectStorage, 'get' | 'put'>

const enc = new TextEncoder()
const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), n => n.toString(16).padStart(2, '0')).join('')
const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

/** Format check only; 43 base64url chars = 32 bytes of entropy. */
export function isDelegationToken(token: string): boolean {
  return token.startsWith(DELEGATION_PREFIX) && /^[A-Za-z0-9_-]{43}$/.test(token.slice(DELEGATION_PREFIX.length))
}
export async function delegationHash(token: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(token)))
}
/** Constant-time equality of two equal-format hex digests. */
export function sameDigest(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let d = 0
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return d === 0
}
export function newDelegationSecret(): string {
  return DELEGATION_PREFIX + b64u(crypto.getRandomValues(new Uint8Array(32)))
}
export function delegationView(r: DelegationRecord, now: number) {
  return {
    id: r.id, label: r.label, scopes: r.scopes,
    created_at: new Date(r.created).toISOString(), expires_at: new Date(r.expires).toISOString(),
    last_used_at: r.last_used ? new Date(r.last_used).toISOString() : null,
    status: r.revoked ? 'revoked' : r.expires <= now ? 'expired' : 'active',
  }
}
export const activeDelegation = (r: DelegationRecord | undefined, now: number): r is DelegationRecord =>
  !!r && !r.revoked && r.expires > now

/**
 * Parse a create body: {label?: string <= 64 printable, ttl_days?: 1..90}.
 * Returns the error field names, or the values.
 */
export function parseDelegationBody(b: Record<string, unknown>): { ok: true; label: string; days: number } | { ok: false; fields: string[] } {
  const bad: string[] = []
  if (Object.keys(b).some(k => k !== 'label' && k !== 'ttl_days')) bad.push(...Object.keys(b).filter(k => k !== 'label' && k !== 'ttl_days'))
  const label = b.label === undefined ? '' : b.label
  if (typeof label !== 'string' || label.length > 64 || /[\u0000-\u001f\u007f]/.test(label)) bad.push('label')
  const days = b.ttl_days === undefined ? DELEGATION_DEFAULT_DAYS : b.ttl_days
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > DELEGATION_MAX_DAYS) bad.push('ttl_days')
  return bad.length ? { ok: false, fields: bad } : { ok: true, label: label as string, days: days as number }
}

/** Atomic create inside the caller's transaction. null = cap reached. */
export async function createDelegation(tx: Store, owner: string, wallet: string, label: string, days: number, now: number): Promise<{ record: DelegationRecord; secret: string } | null> {
  const ids = await tx.get<string[]>('dlg-owner:' + owner) ?? []
  // Classify the FULL index: active ids are never dropped (they must stay
  // listed, counted and authenticable); only revoked or expired history is
  // pruned, keeping the most recent DELEGATION_HISTORY_KEPT of it.
  const active: string[] = [], inactive: string[] = []
  for (const id of ids) {
    const h = await tx.get<string>('dlg-id:' + id)
    ;(activeDelegation(h ? await tx.get<DelegationRecord>('dlg:' + h) : undefined, now) ? active : inactive).push(id)
  }
  if (active.length >= DELEGATION_MAX_ACTIVE) return null
  const secret = newDelegationSecret(), hash = await delegationHash(secret), id = 'dlg_' + crypto.randomUUID().replace(/-/g, '')
  const record: DelegationRecord = { id, hash, owner, wallet, label, scopes: [...DELEGATION_SCOPES], created: now, expires: now + days * DAY }
  const keepHistory = new Set(inactive.slice(-DELEGATION_HISTORY_KEPT))
  const index = [...ids.filter(x => active.includes(x) || keepHistory.has(x)), id]
  await tx.put({ ['dlg:' + hash]: record, ['dlg-id:' + id]: hash, ['dlg-owner:' + owner]: index })
  return { record, secret }
}

/**
 * Resolve a presented token hash. Returns the active record (and refreshes
 * last_used), or null for unknown, revoked or expired. Lookup is by digest
 * key; the stored digest is compared again in constant time.
 */
export async function resolveDelegation(tx: Store, presentedHash: string, now: number): Promise<DelegationRecord | null> {
  if (!/^[a-f0-9]{64}$/.test(presentedHash)) return null
  const r = await tx.get<DelegationRecord>('dlg:' + presentedHash)
  if (!r || !sameDigest(r.hash, presentedHash) || !activeDelegation(r, now)) return null
  // Must still be tracked by its owner's index (listed, counted, revocable).
  if (!(await tx.get<string[]>('dlg-owner:' + r.owner) ?? []).includes(r.id)) return null
  if (!r.last_used || now - r.last_used >= LAST_USED_RESOLUTION_MS) await tx.put('dlg:' + presentedHash, { ...r, last_used: now })
  return { ...r, last_used: now }
}

export async function listDelegations(tx: Store, owner: string, now: number) {
  const ids = await tx.get<string[]>('dlg-owner:' + owner) ?? []
  const out = []
  for (const id of [...ids].reverse()) {
    const h = await tx.get<string>('dlg-id:' + id)
    const r = h ? await tx.get<DelegationRecord>('dlg:' + h) : undefined
    if (r && r.owner === owner) out.push(delegationView(r, now))
  }
  return out
}

/** Revoke by id; only its owner. false = not found (answer 404). */
export async function revokeDelegation(tx: Store, owner: string, id: string, now: number): Promise<boolean> {
  if (!/^dlg_[a-f0-9]{32}$/.test(id)) return false
  const h = await tx.get<string>('dlg-id:' + id)
  const r = h ? await tx.get<DelegationRecord>('dlg:' + h) : undefined
  if (!r || r.owner !== owner) return false
  if (!r.revoked) await tx.put('dlg:' + r.hash, { ...r, revoked: now })
  return true
}

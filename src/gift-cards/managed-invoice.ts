/**
 * Managed Bitrefill invoices: invoices the gift purchase API opened itself
 * and bound to one ledger order (src/gift-cards/purchase-api.ts). Two
 * read paths outside the ledger ask the ledger Durable Object about them:
 *
 *  - check : the PUBLIC create-invoice (provider bitrefill) refuses a managed
 *            invoice id before any reservation or outbound call.
 *  - attest: the funder settle handler admits a managed invoice that is not on
 *            BITREFILL_FUNDER_ALLOWED_INVOICES only when the ledger attests a
 *            funder order whose payin was verified on time and is not frozen.
 *
 * The request is internal (a Durable Object stub call with a header no HTTP
 * route can set); it never depends on the purchase API flag, so paid orders
 * keep settling after new purchases are closed.
 */
export const PURCHASE_LEDGER_NAME = 'pilot-ledger-v1'
export const MANAGED_INTERNAL_HEADER = 'x-purchase-internal'

type Namespace = { idFromName(name: string): unknown; get(id: unknown): { fetch(r: Request): Promise<Response> } }

/**
 * Marker the ledger puts on the Intents order it creates for a managed
 * purchase: metadata.gift_managed = { v: 1, order_id }. A SIBLING of the HMAC
 * bound metadata.bitrefill block (never inside it). Only the in-process
 * ledger create sets it (bitrefill-invoice.ts handleBitrefillFunderCreate with
 * a ManagedInvoiceAuthorization); the public create-invoice builds metadata
 * server-side from fixed fields and cannot carry it.
 */
export type GiftManagedMarker = { v: 1; order_id: string }
export const GIFT_MANAGED_METADATA_KEY = 'gift_managed'
/** The marker of an Intents order row, or null when absent. Malformed = treated as present but unusable (order_id ''), so it can never be paid without an attestation. */
export function giftManagedMarker(order: unknown): GiftManagedMarker | null {
  let meta = (order as { metadata?: unknown } | null)?.metadata
  if (typeof meta === 'string') { try { meta = JSON.parse(meta) } catch { return null } }
  if (!meta || typeof meta !== 'object' || !(GIFT_MANAGED_METADATA_KEY in meta)) return null
  const m = (meta as Record<string, unknown>)[GIFT_MANAGED_METADATA_KEY] as Record<string, unknown> | null
  return m && typeof m === 'object' && m.v === 1 && typeof m.order_id === 'string' && /^[a-f0-9-]{36}$/.test(m.order_id)
    ? { v: 1, order_id: m.order_id } : { v: 1, order_id: '' }
}

/** True when the purchase API master flag is on (GIFT_PURCHASE_API_ENABLED). */
export function purchaseFlagOn(env: { GIFT_PURCHASE_API_ENABLED?: string }): boolean {
  return env.GIFT_PURCHASE_API_ENABLED === 'true'
}

export type SettleVerdict =
  | { kind: 'not_managed' }
  | { kind: 'permitted' }
  | { kind: 'refused'; reason: string }
  | { kind: 'error' }

/**
 * Settle-side view of one invoice: is it managed by the gift ledger and, if
 * so, does the ledger attest it (on-time verified payin, not frozen)? For a
 * managed invoice this verdict is MANDATORY whatever the env allowlist says.
 * 'error' = the ledger could not answer.
 */
export async function managedSettleVerdict(env: { GIFT_CARDS?: unknown }, invoiceId: string, rozoPaymentId: string | null | undefined, ledgerOrderId: string): Promise<SettleVerdict> {
  // A marked order without a reachable ledger is never paid.
  const ns = env.GIFT_CARDS as Namespace | undefined
  if (!ns) return { kind: 'error' }
  const id = invoiceId.trim().toLowerCase()
  if (!/^[a-z0-9_-]{1,128}$/.test(id) || !/^[a-f0-9-]{36}$/.test(ledgerOrderId)) return { kind: 'refused', reason: 'MARKER_INVALID' }
  try {
    const stub = ns.get(ns.idFromName(PURCHASE_LEDGER_NAME))
    const q = new URLSearchParams({ order: ledgerOrderId, ...(rozoPaymentId ? { rozo: rozoPaymentId } : {}) })
    const r = await stub.fetch(new Request('https://gift.internal/__purchase-internal/attest/' + id + '?' + q.toString(), {
      method: 'POST', headers: { [MANAGED_INTERNAL_HEADER]: 'attest' },
    }))
    if (!r.ok) return { kind: 'error' }
    const v = await r.json() as { managed?: unknown, permitted?: unknown, reason?: unknown }
    if (v.managed === false && v.permitted === false) return { kind: 'not_managed' }
    if (v.managed !== true || typeof v.permitted !== 'boolean') return { kind: 'error' }
    if (v.permitted) return { kind: 'permitted' }
    return { kind: 'refused', reason: typeof v.reason === 'string' && /^[A-Z0-9_:]{1,64}$/.test(v.reason) ? v.reason : 'NOT_ATTESTED' }
  } catch {
    return { kind: 'error' }
  }
}

/**
 * 'yes' / 'no', or 'error' when the ledger could not answer (callers fail
 * closed). No binding = no ledger = no managed invoice can exist: 'no'.
 */
export async function queryManagedInvoice(
  env: { GIFT_CARDS?: unknown },
  kind: 'check' | 'attest',
  invoiceId: string,
  rozoPaymentId?: string | null,
): Promise<'yes' | 'no' | 'error'> {
  const ns = env.GIFT_CARDS as Namespace | undefined
  if (!ns) return 'no'
  const id = invoiceId.trim().toLowerCase()
  if (!/^[a-z0-9_-]{1,128}$/.test(id)) return kind === 'check' ? 'no' : 'error'
  try {
    const stub = ns.get(ns.idFromName(PURCHASE_LEDGER_NAME))
    const r = await stub.fetch(new Request('https://gift.internal/__purchase-internal/' + kind + '/' + id + (rozoPaymentId ? '?rozo=' + encodeURIComponent(rozoPaymentId) : ''), {
      method: 'POST', headers: { [MANAGED_INTERNAL_HEADER]: kind },
    }))
    if (!r.ok) return 'error'
    const v = await r.json() as { managed?: unknown, permitted?: unknown }
    const answer = kind === 'check' ? v.managed : v.permitted
    return answer === true ? 'yes' : answer === false ? 'no' : 'error'
  } catch {
    return 'error'
  }
}

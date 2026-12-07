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

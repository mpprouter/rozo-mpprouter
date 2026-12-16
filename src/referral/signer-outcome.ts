/**
 * Outcome authority for ROZO Referral voucher executions (round 4 rule,
 * shared by the Router, the signer and the rewards service):
 *
 *   A subsidy reservation is released only on DURABLE TERMINAL PROOF that the
 *   execution did not sign and can never sign. After a pay-invoice request has
 *   been sent for an execution id, every non-success answer is `unknown`.
 *   The only authority is the signer's `subsidy_cancel_or_read`.
 *
 * Classes:
 *   signed                 pay-invoice 2xx, or cancel-or-read state `signed`.
 *   definitely_not_signed  ONLY cancel-or-read state `fenced` or `refused`.
 *   unknown                everything else (any pay-invoice refusal, `signing`,
 *                          `released`, errors, anything unparsed).
 *
 * Signer reference: shawn-local-skills commit dfe4eaa, REFERRAL_SUBSIDY_PATHS.md
 * "Outcome authority" and index.ts cancelOrReadBody, pinned in
 * tests/fixtures/signer-cancel-or-read.json behind this one adapter.
 */

export type SignerOutcomeClass = 'signed' | 'definitely_not_signed' | 'unknown'

/**
 * A pay-invoice answer is `signed` only when it is a 2xx AND its body proves
 * the payment by the same rule the non-voucher path uses to treat an answer
 * as paid (webhook.ts payInvoiceCaptured: `success === true`, `captured ===
 * true`, `coinbase.captured === true`, session status
 * `PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED`, or a v1 link with usageCount >=
 * maxUsage). A 2xx with a pending capture, a refusal body or an unparsed body
 * is `unknown`, resolved by cancel-or-read. Every non-2xx is `unknown`.
 * `isCaptured` is webhook.ts payInvoiceCaptured (passed in to avoid an import cycle).
 */
export function classifySignerOutcome(
  r: { ok: boolean; status: number; body: any },
  isCaptured: (body: any) => boolean,
): SignerOutcomeClass {
  return r.ok && r.status >= 200 && r.status < 300 && isCaptured(r.body) ? 'signed' : 'unknown'
}

export type CancelOrReadState = 'fenced' | 'refused' | 'signing' | 'signed'
export type CancelOrReadResult =
  | { ok: true; state: CancelOrReadState; record: Record<string, unknown>; rawText?: string; fetchedAt?: string }
  | { ok: false; error: string; status: number; raw?: unknown }

/** Request body of the signer's cancel-or-read (admin, x-admin-secret). */
export function cancelOrReadRequestBody(executionId: string): Record<string, unknown> {
  return { subsidy_cancel_or_read: executionId }
}

const STATES: ReadonlySet<string> = new Set(['fenced', 'refused', 'signing', 'signed'])

/**
 * Parses the signer's answer (shawn-local-skills dfe4eaa, REFERRAL_SUBSIDY_PATHS.md
 * "Outcome authority", index.ts cancelOrReadBody): HTTP 200 and
 * `{ executionId, state, fencedNow, signed: false, execution? | fencedAt? }`.
 * The execution id must equal the one asked, `state` one of the four, and the
 * top-level `signed` must be false. Anything else (400, 403, 503
 * SUBSIDY_STORE_ERROR, another id, an unknown state, an unparsed body) is an
 * error, i.e. unknown.
 */
export function parseCancelOrRead(status: number, body: any, executionId: string): CancelOrReadResult {
  const err = (error: string): CancelOrReadResult => ({ ok: false, error, status, raw: body })
  if (status !== 200) return err(`cancel-or-read HTTP ${status}`)
  if (!body || typeof body !== 'object' || Array.isArray(body)) return err('cancel-or-read body unreadable')
  if (body.executionId !== executionId) return err('cancel-or-read answered another execution id')
  if (typeof body.state !== 'string' || !STATES.has(body.state)) return err(`cancel-or-read state ${String(body.state)} not decisive`)
  if (body.signed !== false) return err('cancel-or-read top-level signed is not false')
  return { ok: true, state: body.state as CancelOrReadState, record: body }
}

export function classifyCancelOrRead(r: CancelOrReadResult): SignerOutcomeClass {
  if (!r.ok) return 'unknown'
  if (r.state === 'fenced' || r.state === 'refused') return 'definitely_not_signed'
  if (r.state === 'signed') return 'signed'
  return 'unknown'
}

export const SIGNER_PAY_INVOICE_URL = 'https://agentapi.rozo.ai/pay-invoice'
const CANCEL_OR_READ_TIMEOUT_MS = 8000

/** Calls the signer's cancel-or-read. Never throws; any failure is an error result. */
export async function callSubsidyCancelOrRead(
  env: { PAYINVOICE_ADMIN_SECRET?: string },
  executionId: string,
): Promise<CancelOrReadResult> {
  if (!env.PAYINVOICE_ADMIN_SECRET) return { ok: false, error: 'PAYINVOICE_ADMIN_SECRET missing', status: 0 }
  try {
    const resp = await fetch(SIGNER_PAY_INVOICE_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-secret': env.PAYINVOICE_ADMIN_SECRET },
      body: JSON.stringify(cancelOrReadRequestBody(executionId)),
      signal: AbortSignal.timeout(CANCEL_OR_READ_TIMEOUT_MS),
    })
    const text = await resp.text()
    let body: any = null
    try {
      body = JSON.parse(text)
    } catch {
      body = null
    }
    const parsed = parseCancelOrRead(resp.status, body, executionId)
    // Keep the signer's body byte for byte and when we fetched it: the rewards
    // contract (pending revision) wants it forwarded verbatim with an attestation.
    return parsed.ok ? { ...parsed, rawText: text, fetchedAt: new Date().toISOString() } : parsed
  } catch (e) {
    return { ok: false, error: `cancel-or-read transport: ${(e as Error)?.message ?? 'error'}`, status: 0 }
  }
}

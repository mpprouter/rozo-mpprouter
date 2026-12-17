/**
 * Where supplier requests leave from. The gift card ledger is one Durable
 * Object and Cloudflare never moves it, so every Bitrefill request leaves from
 * the place where that object was first created. A supplier that refuses a
 * product by region (openai-usa, HTTP 403 since 2026-12-16) then refuses it for
 * every buyer. This reads the same product once from a second instance that is
 * created in the eastern US and logs both places and the status.
 *
 * Read only: one GET, status code only. No body, key or headers leave here, and
 * the result never changes what a buyer sees.
 */
export const US_EGRESS_INSTANCE = 'us-egress-v1'
export const EGRESS_PROBE_INTERVAL_MS = 60 * 60_000
const SKU = /^[a-z0-9][a-z0-9_-]{0,127}$/
const TIMEOUT_MS = 10_000

export type Egress = { loc: string | null; colo: string | null }
type Namespace = { idFromName(name: string): DurableObjectId; get(id: DurableObjectId, options?: { locationHint?: DurableObjectLocationHint }): { fetch(r: Request): Promise<Response> } }

export async function egressOf(fetcher: typeof fetch = fetch): Promise<Egress> {
  try {
    const text = await (await fetcher('https://www.cloudflare.com/cdn-cgi/trace', { signal: AbortSignal.timeout(TIMEOUT_MS) })).text()
    return { loc: /^loc=([A-Z0-9]{2})$/m.exec(text)?.[1] ?? null, colo: /^colo=([A-Z]{3})$/m.exec(text)?.[1] ?? null }
  } catch { return { loc: null, colo: null } }
}

/** Runs inside the US instance. */
export async function answerProbe(req: Request, apiKey: string | undefined, fetcher: typeof fetch = fetch): Promise<Response> {
  const sku = /^\/probe\/([^/]+)$/.exec(new URL(req.url).pathname)?.[1] ?? ''
  if (!SKU.test(sku) || !apiKey || /[\r\n]/.test(apiKey)) return Response.json({ error: 'NOT_FOUND' }, { status: 404 })
  const [from, status] = await Promise.all([egressOf(fetcher), (async () => {
    try {
      const r = await fetcher('https://api.bitrefill.com/v2/products/' + sku, { method: 'GET', headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) })
      await r.body?.cancel().catch(() => {})
      return r.status
    } catch { return null }
  })()])
  return Response.json({ ...from, status })
}

/** Runs in the ledger after a refusal. Never throws. */
export async function compareEgress(ns: Namespace | undefined, sku: string, fetcher: typeof fetch = fetch): Promise<{ here: Egress; us: Egress & { status: number | null } } | null> {
  if (!ns || !SKU.test(sku)) return null
  try {
    const stub = ns.get(ns.idFromName(US_EGRESS_INSTANCE), { locationHint: 'enam' })
    const [here, res] = await Promise.all([egressOf(fetcher), stub.fetch(new Request('https://gift.internal/probe/' + sku))])
    if (!res.ok) return null
    return { here, us: await res.json() }
  } catch { return null }
}

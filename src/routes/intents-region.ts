/**
 * Optional fixed region for the memo-free Stellar create (default off).
 *
 * Allocating a dedicated address makes many sequential upstream round trips,
 * so it is faster next to the data than next to the buyer. With
 * STELLAR_DEDICATED_CREATE_REGION set to a region id (for example
 * "us-east-1"), only a create that asks for a dedicated address carries
 * `?forceFunctionRegion=<region>`. Every other request is unchanged.
 *
 * A request with a fixed region is NOT rerouted when that region is down
 * (https://supabase.com/docs/guides/functions/regional-invocation), and an
 * unknown region id is silently served elsewhere. So the region is used only
 * after a read-only OPTIONS was answered from exactly that region, moments
 * before the create. No answer in time, an error or another region: the create
 * is sent without a region, as before.
 *
 * The create itself is never repeated because of the region. If it fails or
 * times out after being sent, the outcome is unknown and is reported as such.
 */
import { INTENTS_WARMUP_URL } from '../utils/intents-warmup'

/** The probe starts before the quote, so this rarely adds any wait. */
export const REGION_PROBE_TIMEOUT_MS = 1_500

/** The configured region id, or null when off, unset or malformed. */
export function dedicatedCreateRegion(env: { STELLAR_DEDICATED_CREATE_REGION?: string }): string | null {
  const v = (env.STELLAR_DEDICATED_CREATE_REGION ?? '').trim()
  return /^[a-z]{2}-[a-z]+-[1-9]$/.test(v) ? v : null
}

export function withRegion(url: string, region: string | null): string {
  if (!region) return url
  const u = new URL(url)
  u.searchParams.set('forceFunctionRegion', region)
  return u.href
}

/**
 * The region when it answers right now, else null. Sends no key and writes
 * nothing. Never throws, and settles within REGION_PROBE_TIMEOUT_MS whatever
 * the request does.
 */
export async function probeRegion(region: string | null, fetchImpl: typeof fetch = fetch): Promise<string | null> {
  if (!region) return null
  const abort = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<string>((resolve) => {
    timer = setTimeout(() => {
      resolve('timeout')
      abort.abort()
    }, REGION_PROBE_TIMEOUT_MS)
  })
  // 'ok', or why the region is not used.
  const ask = async (): Promise<string> => {
    try {
      const resp = await fetchImpl(withRegion(INTENTS_WARMUP_URL, region), { method: 'OPTIONS', signal: abort.signal })
      // Release the connection without waiting for it.
      void resp.body?.cancel().catch(() => undefined)
      if (!resp.ok) return `status_${resp.status}`
      return resp.headers.get('x-sb-edge-region') === region ? 'ok' : 'other_region'
    } catch (err) {
      return (err as Error)?.name ?? 'Error'
    }
  }
  const outcome = await Promise.race([ask(), deadline])
  clearTimeout(timer)
  if (outcome === 'ok') return region
  console.warn(JSON.stringify({ event: 'create_invoice.region_not_used', region, reason: outcome }))
  return null
}

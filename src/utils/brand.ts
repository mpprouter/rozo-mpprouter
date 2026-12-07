/**
 * Human-facing brand for HTML pages the Worker serves itself (founder
 * 2026-12-07: "MPP Router (powered by ROZO)", with ROZO linking to rozo.ai).
 *
 * Only for page chrome a person reads (titles, headers, footers). Do NOT use
 * it in JSON/API fields, protocol metadata, headers, alerts or logs: agents,
 * tests and dashboards match on those strings.
 */
export const BRAND_NAME = 'MPP Router'
export const BRAND_FULL = 'MPP Router (powered by ROZO)'
export const ROZO_URL = 'https://rozo.ai'

/** "powered by ROZO" with ROZO as an external link to rozo.ai. Static HTML. */
export const POWERED_BY_ROZO_HTML =
  `powered by <a href="${ROZO_URL}" target="_blank" rel="noopener">ROZO</a>`

/**
 * mpprouter.rozo.ai is a vanity hostname: every request to it, any method,
 * is a 301 to the same path and query on www.mpprouter.dev. Runs before any
 * auth, payment, Durable Object or KV work.
 */
export const ROZO_VANITY_HOST = 'mpprouter.rozo.ai'
export const ROZO_VANITY_TARGET = 'https://www.mpprouter.dev'

export function vanityHostRedirect(request: Request): Response | null {
  const url = new URL(request.url)
  if (url.hostname.toLowerCase() !== ROZO_VANITY_HOST) return null
  return new Response(null, {
    status: 301,
    headers: { Location: ROZO_VANITY_TARGET + url.pathname + url.search },
  })
}

/**
 * CORS for the MPP Router worker.
 *
 * The router is a public paid-API gateway — agents and browser apps
 * (e.g. demo at http://localhost:3001) call it cross-origin. We
 * therefore allow any origin, and explicitly expose the 402-challenge
 * response headers so JS clients running mppx / x402 can read them.
 *
 *   Request headers we accept:
 *     - authorization        (mppx + x402 V1 credential)
 *     - payment-signature    (x402 V2 credential)
 *     - content-type
 *     - x-request-id
 *     - plus whatever the entry point adds (CorsOptions.requestHeaders)
 *
 *   Response headers we expose to JS:
 *     - www-authenticate     (mppx 402 challenge)
 *     - payment-required     (x402 402 challenge)
 *     - x-request-id
 *     - retry-after          (429 backoff, read by browser UIs)
 *     - payment-response / x-payment-* / x-mpprouter-* / refund-*
 *                            (settlement receipt + refund status on paid
 *                             responses, read by browser wallets)
 *
 * Echoing the Origin (rather than `*`) keeps the door open for
 * credentialed requests later without a code change.
 */

const ALLOWED_REQUEST_HEADERS = [
  'authorization',
  'content-type',
  'payment-signature',
  'x-request-id',
  'x-mpp-client-id',
  // mppx/x402 channel-voucher retry sends the credential in these headers
  'accept-payment',
  'x-payment',
  'payment',
]

const EXPOSED_RESPONSE_HEADERS = [
  'www-authenticate',
  'payment-required',
  'x-request-id',
  // 402 challenge headers the browser mppx client must read
  'accept-payment',
  'payment',
  // 429 backoff. Without this a browser UI cannot read Retry-After
  // cross-origin — the header is present on the wire but hidden from JS — so
  // the client has no way to back off correctly.
  'retry-after',
  // Settlement receipt / status headers on a paid response. A browser
  // x402 client (a wallet paying on the user's behalf) needs these to show
  // the user what was settled and whether a refund is in flight; without
  // exposing them the headers are on the wire but invisible to JS.
  'payment-response',
  'x-payment-tx',
  'x-payment-method',
  'x-payment-settle-status',
  'x-payment-settle-reason',
  'x-mpprouter-quoted-amount',
  'x-mpprouter-upstream-cost',
  'x-mpprouter-payer',
  'x-mpprouter-request-id',
  'x-mpprouter-provider',
  'x-mpprouter-model',
  'x-idempotent',
  'refund-status',
  'refund-status-url',
  'refund-id',
  'refund-mode',
  // Rate-limit headers: how long to wait and which tier the caller is on.
  'retry-after',
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-tier',
  'x-ratelimit-window',
  'x-ratelimit-scope',
]

const ALLOWED_METHODS = 'GET, POST, OPTIONS'

export interface CorsOptions {
  /** Request headers this deployment accepts in addition to the ones above. */
  requestHeaders?: readonly string[]
  /** Response headers this deployment exposes in addition to the ones above. */
  responseHeaders?: readonly string[]
}

export interface Cors {
  handlePreflight(request: Request): Response
  withCors(request: Request, response: Response): Response
}

export function createCors(options: CorsOptions = {}): Cors {
  const allowed = [...ALLOWED_REQUEST_HEADERS, ...(options.requestHeaders ?? [])].join(', ')
  const exposed = [...EXPOSED_RESPONSE_HEADERS, ...(options.responseHeaders ?? [])].join(', ')

  function corsHeaders(request: Request): Record<string, string> {
    const origin = request.headers.get('origin') ?? '*'
    return {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': ALLOWED_METHODS,
      'access-control-allow-headers': allowed,
      'access-control-expose-headers': exposed,
      'access-control-max-age': '86400',
      vary: 'Origin',
    }
  }

  return {
    handlePreflight(request) {
      return new Response(null, { status: 204, headers: corsHeaders(request) })
    },
    withCors(request, response) {
      const headers = new Headers(response.headers)
      for (const [k, v] of Object.entries(corsHeaders(request))) headers.set(k, v)
      // Keep the API domain out of search indexes: it is a machine-facing
      // gateway, not a page for humans to find. This header only affects
      // search-engine crawlers, never agent / API consumers.
      headers.set('x-robots-tag', 'noindex, nofollow')
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      })
    },
  }
}

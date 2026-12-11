/**
 * Gift purchase API, HTTP layer (docs/gift-purchase-api.md).
 *
 * Paths at the Worker root, JSON, every response `Cache-Control: private,
 * no-store`:
 *   GET    /v1/catalog                       GET /v1/catalog/{product_id}
 *   POST   /v1/quotes                        POST /v1/orders
 *   GET    /v1/orders                        GET  /v1/orders/{order_id}
 *   POST   /v1/orders/{order_id}/claim/challenge
 *   POST   /v1/orders/{order_id}/claim
 *   POST   /v1/buyer/delegations             GET  /v1/buyer/delegations
 *   DELETE /v1/buyer/delegations/{id}
 *
 * Returns null (the Worker answers its ordinary 404, byte for byte as before)
 * unless GIFT_PURCHASE_API_ENABLED is exactly "true" and the live pilot
 * ledger is configured.
 *
 * Credentials: `Authorization: Bearer <token>` only (these paths only).
 *   - per-request EdDSA JWS: authenticate() with the token passed explicitly;
 *     same aud/env/method/path/body hash/idempotency key/60 s/jti checks.
 *   - gb_live_<secret> delegation: forwarded to the ledger as its SHA-256.
 * Claim aliases accept only the rozo-claim-passkey issuer (with its Origin
 * rule) and forward to the existing Passkey challenge / reveal handler.
 */
import { authenticate, type GiftEnv } from './auth'
import { giftLedgerStub } from './purchase-ledger-stub'
import { purchaseApiEnabled, catalogPublic } from './purchase-config'
import { delegationHash, isDelegationToken } from './delegations'
import { purchaseLedgerAvailable } from './ledger'
import { perr } from './purchase-api'

/** Every purchase route, as [method, OpenAPI path template]. The OpenAPI test checks parity. */
export const PURCHASE_API_ROUTES: ReadonlyArray<readonly [string, string]> = [
  ['get', '/v1/catalog'],
  ['get', '/v1/catalog/{product_id}'],
  ['post', '/v1/quotes'],
  ['post', '/v1/orders'],
  ['get', '/v1/orders'],
  ['get', '/v1/orders/{order_id}'],
  ['post', '/v1/orders/{order_id}/claim/challenge'],
  ['post', '/v1/orders/{order_id}/claim'],
  ['post', '/v1/orders/{order_id}/guest-claim'],
  ['post', '/v1/orders/{order_id}/guest-claim/ack'],
  ['post', '/v1/buyer/delegations'],
  ['get', '/v1/buyer/delegations'],
  ['delete', '/v1/buyer/delegations/{delegation_id}'],
]

const ROUTES: Array<[string, RegExp]> = [
  ['GET', /^\/v1\/catalog$/], ['GET', /^\/v1\/catalog\/[^/]+$/],
  ['POST', /^\/v1\/quotes$/], ['POST', /^\/v1\/orders$/], ['GET', /^\/v1\/orders$/], ['GET', /^\/v1\/orders\/[^/]+$/],
  ['POST', /^\/v1\/orders\/[^/]+\/claim\/challenge$/], ['POST', /^\/v1\/orders\/[^/]+\/claim$/],
  ['POST', /^\/v1\/orders\/[a-f0-9-]{36}\/guest-claim(?:\/ack)?$/],
  ['POST', /^\/v1\/buyer\/delegations$/], ['GET', /^\/v1\/buyer\/delegations$/], ['DELETE', /^\/v1\/buyer\/delegations\/[^/]+$/],
]
/** Path prefixes owned by this API once enabled (other methods get 404 JSON). */
const OWNED = /^\/v1\/(?:catalog(?:\/|$)|quotes$|orders(?:\/|$)|buyer\/delegations(?:\/|$))/

export async function purchaseRoute(req: Request, env: GiftEnv): Promise<Response | null> {
  const url = new URL(req.url)
  if (!OWNED.test(url.pathname)) return null
  if (!purchaseApiEnabled(env) || !purchaseLedgerAvailable(env)) return null
  if (!ROUTES.some(([m, re]) => m === req.method && re.test(url.pathname))) return perr(404, 'NOT_FOUND')
  if (url.protocol !== 'https:') return perr(400, 'HTTPS_REQUIRED')
  let body = ''
  if (req.method === 'POST') {
    if (!req.headers.get('content-type')?.startsWith('application/json')) return perr(415, 'JSON_REQUIRED')
    body = await req.text()
    if (body.length > 8192) return perr(413, 'BODY_TOO_LARGE')
  }
  const auth = req.headers.get('authorization')
  const bearer = auth && /^Bearer [A-Za-z0-9._~+/=-]{1,4096}$/.test(auth) ? auth.slice(7) : null
  if (auth && !bearer) return perr(401, 'UNAUTHENTICATED')
  const stub = giftLedgerStub(env)
  const h = new Headers({ 'content-type': 'application/json', 'x-purchase-api': '1', 'idempotency-key': req.headers.get('idempotency-key') ?? '' })

  // Claim aliases: exactly the existing Passkey claim, nothing new.
  const claim = url.pathname.match(/^\/v1\/orders\/([^/]+)\/claim(\/challenge)?$/)
  if (claim) {
    if (!bearer || isDelegationToken(bearer)) return perr(404, 'NOT_FOUND')
    const buyer = await authenticate(req, body, env, 'pilot', bearer)
    if (!buyer?.claimPasskey || !/^[a-f0-9-]{36}$/.test(claim[1])) return perr(404, 'NOT_FOUND')
    const legacy = new Headers({ 'content-type': 'application/json', 'x-owner': buyer.sub, 'x-wallet': '', 'x-claim': 'false', 'x-wallet-actor': 'false',
      'x-jti': buyer.jti, 'x-exp': String(buyer.exp), 'x-claim-passkey': 'true', 'x-origin': req.headers.get('origin') ?? '', accept: req.headers.get('accept') ?? '', 'idempotency-key': req.headers.get('idempotency-key') ?? '' })
    return stub.fetch(new Request('https://gift.internal/claim-passkey/' + claim[1] + (claim[2] ? '/challenge' : '/reveal'), { method: 'POST', headers: legacy, body }))
  }

  if (!bearer) {
    if (!(catalogPublic(env) && req.method === 'GET' && /^\/v1\/catalog(?:\/|$)/.test(url.pathname))) return perr(401, 'UNAUTHENTICATED')
    h.set('x-p-cred', 'anon')
  } else if (isDelegationToken(bearer)) {
    h.set('x-p-cred', 'delegation')
    h.set('x-p-dlg', await delegationHash(bearer))
  } else {
    const buyer = await authenticate(req, body, env, 'pilot', bearer)
    // Only the buyer issuer (rozo-checkout) reaches these routes.
    if (!buyer || buyer.claim || buyer.walletActor || buyer.claimPasskey) return perr(401, 'UNAUTHENTICATED')
    h.set('x-p-cred', buyer.guestDigest ? 'guest' : 'jws')
    if (buyer.guestDigest) h.set('x-p-guest', buyer.guestDigest)
    h.set('x-p-owner', buyer.sub)
    h.set('x-p-wallet', buyer.wallet)
    h.set('x-p-jti', buyer.jti)
    h.set('x-p-exp', String(buyer.exp))
  }
  const route = url.pathname.slice('/v1'.length)
  return stub.fetch(new Request('https://gift.internal/__purchase' + route + url.search, { method: req.method, headers: h, ...(req.method === 'POST' && { body }) }))
}

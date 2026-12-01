import type { Env } from '../index'
import { findRegionalProduct } from './procure'
import { requirePartnerSession } from '../routes/partner-auth'

export const MANAGED_PREFIX = '/v1/bitrefill/managed'
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
export const split = (value?: string) =>
  (value ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)

export function reply(value: unknown, status = 200, html = false): Response {
  return new Response(html ? String(value) : JSON.stringify(value), {
    status,
    headers: {
      'Content-Type': html ? 'text/html; charset=utf-8' : 'application/json',
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy':
        "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    },
  })
}

export async function managedRoute(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url)
  if (url.protocol !== 'https:') return reply({ error: 'HTTPS_REQUIRED' }, 400)
  const route = url.pathname.slice(MANAGED_PREFIX.length)
  if (!env.MANAGED_BITREFILL) return reply({ error: 'NOT_FOUND' }, 404)
  const store = env.MANAGED_BITREFILL.get(env.MANAGED_BITREFILL.idFromName('ledger-v1'))
  const fields = route.split('/')
  const isPay = req.method === 'GET' && fields.length === 3 && fields[1] === 'pay' && uuid.test(fields[2])
  let owner = ''
  if (!isPay) {
    if (req.method === 'POST' && req.headers.has('cookie') && req.headers.get('origin') !== url.origin)
      return reply({ error: 'ORIGIN_MISMATCH' }, 403)
    const session = await requirePartnerSession(req, env)
    if (
      !session.ok &&
      session.response.status === 401 &&
      req.method === 'GET' &&
      fields[1] === 'orders' &&
      fields[3] === 'view' &&
      req.headers.get('accept')?.includes('text/html')
    ) {
      if (url.hostname === 'apiserver.mpprouter.dev')
        return new Response(null, {
          status: 303,
          headers: {
            location: 'https://coupon.rozo.ai' + url.pathname,
            'referrer-policy': 'no-referrer',
            'cache-control': 'no-store',
          },
        })
      return reply(
        '<title>Claim your gift card</title><p>Sign in with the account that placed the order, then reopen your claim link.</p><a href="/partner">Partner account</a>',
        401,
        true,
      )
    }
    if (!session.ok) return reply({ error: 'UNAUTHORIZED' }, session.response.status)
    owner = session.partnerId
    if (!split(env.BITREFILL_MANAGED_OWNERS).includes(owner)) return reply({ error: 'NOT_FOUND' }, 404)
    if (route === '/products' && req.method === 'GET') {
      const query = (url.searchParams.get('q') ?? '').toLowerCase()
      const catalog = split(env.BITREFILL_MANAGED_PRODUCTS)
      if (!['country', 'valueUsd', 'faceValue', 'faceCurrency'].some((key) => url.searchParams.has(key)))
        return reply({ products: catalog.filter((id) => id.includes(query)).map((productId) => ({ productId, currency: 'USD' })) })
      const country = url.searchParams.get('country') ?? ''
      const legacyUsd = url.searchParams.has('valueUsd')
      if (legacyUsd && (url.searchParams.has('faceValue') || url.searchParams.has('faceCurrency')))
        return reply({ error: 'INVALID_PRODUCT_FILTER' }, 400)
      const faceValue = url.searchParams.get(legacyUsd ? 'valueUsd' : 'faceValue') ?? ''
      const faceCurrency = legacyUsd ? 'USD' : url.searchParams.get('faceCurrency') ?? ''
      if (!/^[A-Z]{2}$/.test(country) || !/^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/.test(faceValue) ||
          !/^[A-Z]{3}$/.test(faceCurrency) || Number(faceValue) <= 0 || !query.trim()) return reply({ error: 'INVALID_PRODUCT_FILTER' }, 400)
      const compact = (label: string) => label.replace(/[\s_-]+/g, '').toLowerCase()
      const term = compact(query)
      if (!term) return reply({ error: 'INVALID_PRODUCT_FILTER' }, 400)
      const ids = catalog.filter((id) => term === 'grabfood'
        ? /^grab[\s_-]*food(?:[\s_-]|$)/i.test(id) : compact(id).includes(term))
      if (!ids.length) return reply({ products: [] })
      if (!env.BITREFILL_API_KEY) return reply({ error: 'CATALOG_UNAVAILABLE' }, 503)
      // Keep each interactive search within the provider and Worker request budget.
      if (ids.length > 8) return reply({ error: 'NARROW_PRODUCT_SEARCH' }, 422)
      try {
        const matches = await Promise.all(ids.map((id) => findRegionalProduct(env.BITREFILL_API_KEY!, id, country, faceValue, faceCurrency)))
        return reply({
          products: matches.filter((row) => row?.currency === 'USD'),
          unsupportedProducts: matches.filter((row) => row?.unsupportedFaceCurrency),
        })
      } catch {
        return reply({ error: 'CATALOG_UNAVAILABLE' }, 503)
      }
    }
  }
  const headers = new Headers({
    'x-owner': owner,
    accept: req.headers.get('accept')?.includes('text/html') ? 'text/html' : 'application/json',
    'idempotency-key': req.headers.get('idempotency-key') ?? '',
  })
  const ip = req.headers.get('cf-connecting-ip')
  if (ip) headers.set('cf-connecting-ip', ip)
  let body: string | undefined
  if (req.method === 'POST' && (route === '/quotes' || route === '/orders')) {
    if (!req.headers.get('content-type')?.startsWith('application/json'))
      return reply({ error: 'JSON_REQUIRED' }, 415)
    const reader = req.body?.getReader()
    if (!reader) return reply({ error: 'INVALID_BODY' }, 400)
    const chunks: Uint8Array[] = []
    let size = 0
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.length
      if (size > 2048) {
        await reader.cancel()
        return reply({ error: 'BODY_TOO_LARGE' }, 413)
      }
      chunks.push(chunk.value)
    }
    body = await new Blob(chunks).text()
  }
  return store.fetch(new Request(url.origin + route, { method: req.method, headers, body }))
}

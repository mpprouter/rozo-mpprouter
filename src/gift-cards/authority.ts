/**
 * Signed session-authority client shared by the local simulation bridge and
 * the founder-only pilot. The ledger calls an internal Fetcher at
 * https://gift-session-authority.internal/{check,commit}; this client forwards
 * the exact immutable reference body to the Landing route
 * POST <origin>/api/chat-gift/authority with header
 * `x-rozo-gift-authority: <unix seconds>.<hex HMAC-SHA256>` over
 * "rozo-verified-sim-authority-v1\n<stamp>\n<raw body>" (the simulation
 * bridge's exact shape; the key is environment-specific). It refuses
 * redirects and returns only the active/authorized boolean.
 */
const DOMAIN = 'rozo-verified-sim-authority-v1'
const AUTHORITY_PATH = '/api/chat-gift/authority'

/** Exact `https://host[:port]` with nothing else, or null. */
export function exactHttpsOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  try {
    const u = new URL(raw)
    if (u.protocol !== 'https:' || u.username || u.password || u.pathname !== '/' || u.search || u.hash || u.origin !== raw) return null
    return u.origin
  } catch { return null }
}

/**
 * `transport` is used for the outbound request: global fetch for an HTTPS
 * origin, or a service binding's fetch when the authority is a bound Worker.
 */
export function createGiftAuthorityClient(origin: string, key: string, transport: (input: string, init: RequestInit) => Promise<Response>): Fetcher {
  const target = exactHttpsOrigin(origin)
  if (!target || key.length < 32) throw Error('gift authority unavailable')
  return {
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      try {
        const req = new Request(input, init), url = new URL(req.url)
        // commit-claim: the Passkey-mode consent, which also carries the
        // digest of the claim key the session stored at login.
        const claimCommit = url.href === 'https://gift-session-authority.internal/commit-claim'
        const commit = claimCommit || url.href === 'https://gift-session-authority.internal/commit'
        if ((!commit && url.href !== 'https://gift-session-authority.internal/check') || req.method !== 'POST')
          return Response.json({ active: false }, { status: 404 })
        const raw = await req.text()
        if (raw.length > 512) return Response.json({ active: false }, { status: 400 })
        const ref = JSON.parse(raw)
        const fields = claimCommit ? ['sid', 'wallet_hash', 'generation', 'consent', 'fingerprint', 'claim_key_digest'] : commit ? ['sid', 'wallet_hash', 'generation', 'consent', 'fingerprint'] : ['sid', 'wallet_hash', 'generation']
        if (!ref || Object.keys(ref).length !== fields.length || !fields.every(k => typeof ref[k] === 'string' && /^[a-f0-9]{64}$/.test(ref[k])))
          return Response.json({ active: false }, { status: 400 })
        const stamp = String(Math.floor(Date.now() / 1000))
        const hmac = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
        const inputBytes = new TextEncoder().encode(DOMAIN + '\n' + stamp + '\n' + raw)
        const digest = Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', hmac, inputBytes)), b => b.toString(16).padStart(2, '0')).join('')
        const response = await transport(target + AUTHORITY_PATH, {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-rozo-gift-authority': stamp + '.' + digest },
          body: raw, redirect: 'error', signal: AbortSignal.any([req.signal, AbortSignal.timeout(5000)]),
        })
        if (!response.ok) return Response.json({ active: false }, { status: 503 })
        const result = await response.json() as { active?: boolean, authorized?: boolean }
        if (commit) return typeof result.authorized === 'boolean' ? Response.json({ authorized: result.authorized }) : Response.json({ authorized: false }, { status: 503 })
        return Response.json({ active: result.active === true })
      } catch { return Response.json({ active: false }, { status: 503 }) }
    },
  } as Fetcher
}

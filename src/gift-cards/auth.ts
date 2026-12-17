export interface Buyer {
  sub: string
  wallet: string
  claim: boolean
  walletActor: boolean
  jti: string
  exp: number
  /** rozo-claim-passkey issuer (only while the Passkey claim switch is on). */
  claimPasskey?: boolean
  /** rozo-checkout token that carries claim_capability "passkey-v1". */
  claimCapability?: boolean
  guestDigest?: string
}
export interface GiftEnv {
  GIFT_CARDS?: DurableObjectNamespace
  GIFT_SIMULATION_ENABLED?: string
  GIFT_READONLY_CATALOG_ENABLED?: string
  GIFT_READONLY_BITREFILL_KEY?: string
  GIFT_BITREFILL_PRODUCTS_JSON?: string
  GIFT_NEW_ORDERS_PAUSED?: string
  GIFT_BUYER_PUBLIC_KEY?: string
  GIFT_CLAIM_PUBLIC_KEY?: string
  GIFT_WALLET_PUBLIC_KEY?: string
  GIFT_OWNER_SALT?: string
  GIFT_PILOT_WALLETS?: string
  GIFT_CLAIM_ORIGIN?: string
  GIFT_SIM_ADAPTER?: Fetcher
  GIFT_SIM_SESSION_AUTHORITY?: Fetcher
  GIFT_SIM_PAYMENT_ORIGIN?: string
  GIFT_CONTENT_KEY?: string
  // Founder-only live pilot (docs/gift-cards-pilot.md). Off unless every
  // required name is present and valid; see pilotConfig().
  GIFT_PILOT_LIVE_ENABLED?: string
  GIFT_PILOT_MAX_FACE_USD?: string
  GIFT_PILOT_MAX_ORDERS?: string
  GIFT_PILOT_FEE_BPS?: string
  GIFT_PILOT_PAYMENT_ORIGIN?: string
  GIFT_PILOT_AUTHORITY_ORIGIN?: string
  GIFT_PILOT_AUTHORITY_KEY?: string
  GIFT_PILOT_SESSION_AUTHORITY?: Fetcher
  GIFT_OPERATOR_PUBLIC_KEY?: string
  BITREFILL_API_KEY?: string
  // Second supplier account (supplier-account.ts) and the product ids it serves.
  BITREFILL_US_API_KEY?: string
  GIFT_SUPPLIER_US_PRODUCTS?: string
  // Exactly "true" to enable: second account as backup, and the pinned card check.
  GIFT_SUPPLIER_FALLBACK_ENABLED?: string
  GIFT_PINNED_SWEEP_ENABLED?: string
  // Passkey claim mode (passkey-claim.ts). Every name is default off.
  GIFT_PILOT_PASSKEY_NEW_ORDERS?: string
  GIFT_PILOT_PASSKEY_CLAIM_ENABLED?: string
  GIFT_PASSKEY_CLAIM_PUBLIC_KEY?: string
  GIFT_PASSKEY_CHALLENGE_KEY?: string
  GIFT_PILOT_CLAIM_VERIFY_KEY?: string
  // Purchase API (purchase-config.ts). Read from ROUTER_CONFIG_JSON keys;
  // every name is default off. See docs/gift-purchase-api.md.
  GIFT_PURCHASE_API_ENABLED?: string
  GIFT_PURCHASE_PRODUCTS?: string
  GIFT_OPENAI_US_APPROVED?: string
  GIFT_PUBLIC_ORDERS_ENABLED?: string
  GIFT_PILOT_GUEST_DIGESTS?: string
  GIFT_CATALOG_PUBLIC?: string
  // Open gift card catalog (open-catalog.ts). Exactly "true" to enable.
  GIFT_OPEN_CATALOG_ENABLED?: string
  GIFT_OPEN_CATALOG_DENYLIST?: string
  // Custom face amounts on supplier ranges (custom-amount.ts). Exactly "true" to enable.
  GIFT_CUSTOM_AMOUNT_ENABLED?: string
  /** Native XLM as a gift card source (purchase-config.ts giftXlmOpen). Exactly "true" = on. */
  GIFT_XLM_ENABLED?: string
  /** Transparent ZEC as a gift card source (purchase-config.ts giftZecOpen). "true" = everyone, "beta" = marked requests only. */
  GIFT_ZEC_ENABLED?: string
  GIFT_LIGHTNING_ENABLED?: string
  GIFT_TRON_USDT_ENABLED?: string
  GIFT_TRX_ENABLED?: string
  GIFT_TON_USDT_ENABLED?: string
  GIFT_SHORTFALL_BPS?: string
}
export type GiftAuthMode='simulation'|'readonly-catalog'|'pilot'
const enc = new TextEncoder()
export const hash = async (s: string) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s))), n => n.toString(16).padStart(2, '0')).join('')
const decode = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))
const parse = (s: string) => JSON.parse(new TextDecoder().decode(decode(s)))
/**
 * `bearer`: only the purchase API (/v1 catalog, quotes, orders, buyer
 * delegations, claim aliases) passes the token it read from
 * `Authorization: Bearer`. The verification is otherwise identical. Without
 * it (every legacy /v1/gift-cards/* call) an Authorization header is refused
 * exactly as before.
 */
export async function authenticate(request: Request, body: string, env: GiftEnv, mode:GiftAuthMode='simulation', bearer?: string): Promise<Buyer | null> {
  try {
    if (!env.GIFT_BUYER_PUBLIC_KEY || !env.GIFT_OWNER_SALT || env.GIFT_OWNER_SALT.length < 32 || (bearer === undefined && request.headers.has('authorization')) || request.headers.has('cookie')) return null
    if (bearer !== undefined && request.headers.has('x-gift-buyer')) return null
    const token = bearer ?? request.headers.get('X-Gift-Buyer') ?? ''
    if (token.length > 4096) return null
    const parts = token.split('.')
    if (parts.length !== 3 || parts.some(p => !/^[A-Za-z0-9_-]+$/.test(p))) return null
    const [head, payload, sig] = parts
    if (parse(head).alg !== 'EdDSA') return null
    const c = parse(payload)
    const claim = c.iss === 'rozo-claim'
    const walletActor=c.iss==='rozo-wallet'
    // Passkey claim issuer: recognized only in pilot mode with its switch on.
    const passkey = c.iss === 'rozo-claim-passkey' && mode === 'pilot' && env.GIFT_PILOT_PASSKEY_CLAIM_ENABLED === 'true'
    const pub = passkey ? env.GIFT_PASSKEY_CLAIM_PUBLIC_KEY : walletActor ? env.GIFT_WALLET_PUBLIC_KEY : claim ? env.GIFT_CLAIM_PUBLIC_KEY : env.GIFT_BUYER_PUBLIC_KEY
    if (!pub || ((claim || passkey) && request.headers.get('origin') !== env.GIFT_CLAIM_ORIGIN)) return null
    const key = await crypto.subtle.importKey('raw', decode(pub), {name:'Ed25519'}, false, ['verify'])
    if (!await crypto.subtle.verify('Ed25519', key, decode(sig), enc.encode(head + '.' + payload))) return null
    const url = new URL(request.url)
    const now = Math.floor(Date.now()/1000)
    if (passkey) {
      if (c.aud !== 'gift-cards' || c.env !== mode || c.method !== request.method || c.path !== url.pathname + url.search ||
        (c.idempotency_key ?? '') !== (request.headers.get('idempotency-key') ?? '') || c.body_sha256 !== await hash(body) ||
        !Number.isInteger(c.iat) || !Number.isInteger(c.exp) || c.iat > now + 5 || c.exp < now || c.exp <= c.iat || c.exp - c.iat > 60 ||
        typeof c.sub !== 'string' || !/^[A-Za-z0-9:_-]{16,128}$/.test(c.sub) || typeof c.jti !== 'string' || !/^[A-Za-z0-9_-]{20,128}$/.test(c.jti) ||
        c.wallet !== undefined || c.claim_capability !== undefined) return null
      return {sub:await hash(env.GIFT_OWNER_SALT + '\0' + c.iss + '\0' + c.sub),wallet:'',claim:false,walletActor:false,claimPasskey:true,jti:c.jti,exp:c.exp}
    }
    const guest = c.iss === 'rozo-gift-guest' && mode === 'pilot' && bearer !== undefined
    if (guest && (typeof c.sub !== 'string' || !/^gift_guest_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(c.sub) ||
      c.wallet !== undefined || c.claim_capability !== undefined)) return null
    if ((!walletActor && !claim && !guest && c.iss !== 'rozo-checkout') || c.aud !== 'gift-cards' || c.env !== mode || (mode==='readonly-catalog' && (claim||walletActor)) || c.method !== request.method ||
      c.path !== url.pathname + url.search || (c.idempotency_key ?? '') !== (request.headers.get('idempotency-key') ?? '') || c.body_sha256 !== await hash(body) ||
      !Number.isInteger(c.iat) || !Number.isInteger(c.exp) || c.iat > now + 5 || c.exp < now || c.exp <= c.iat || c.exp - c.iat > 60 ||
      typeof c.sub !== 'string' || !/^[A-Za-z0-9:_-]{16,128}$/.test(c.sub) || typeof c.jti !== 'string' || !/^[A-Za-z0-9_-]{20,128}$/.test(c.jti) ||
      // Pilot: only the format of a present wallet claim is checked here. The
      // allowlist is purchase eligibility, enforced by the ledger operations
      // that start or advance a NEW purchase, so reads of existing orders keep
      // working after revocation. The ledger also pins owner to wallet.
      (!claim && c.wallet !== undefined && (typeof c.wallet !== 'string' || (mode === 'pilot' ? !/^[a-f0-9]{64}$/.test(c.wallet) : !env.GIFT_PILOT_WALLETS?.split(',').map(x=>x.trim()).includes(c.wallet)))) || (claim && c.wallet !== undefined)) return null
    const buyer: Buyer = {sub:await hash(env.GIFT_OWNER_SALT + '\0' + c.iss + '\0' + c.sub),wallet:c.wallet??'',claim,walletActor,jti:c.jti,exp:c.exp}
    if (guest) buyer.guestDigest = await hash(c.sub)
    if (c.iss === 'rozo-checkout' && c.claim_capability === 'passkey-v1') buyer.claimCapability = true
    return buyer
  } catch { return null }
}

export interface Operator { id: string, jti: string, exp: number }
/**
 * Operator-only token for manual-review resolution. Separate issuer
 * (`rozo-gift-operator`) and key (GIFT_OPERATOR_PUBLIC_KEY), never held by
 * the Landing BFF or the Agent. Requests carrying browser or buyer
 * credentials (Origin, Cookie, Authorization, X-Gift-Buyer) are refused.
 */
export async function authenticateOperator(request: Request, body: string, env: GiftEnv, mode: GiftAuthMode): Promise<Operator | null> {
  try {
    if (!env.GIFT_OPERATOR_PUBLIC_KEY || !/^[A-Za-z0-9_-]{43}$/.test(env.GIFT_OPERATOR_PUBLIC_KEY) || request.method !== 'POST' ||
      ['origin', 'cookie', 'authorization', 'x-gift-buyer'].some(h => request.headers.has(h))) return null
    const token = request.headers.get('X-Gift-Operator') ?? ''
    if (token.length > 4096) return null
    const parts = token.split('.')
    if (parts.length !== 3 || parts.some(p => !/^[A-Za-z0-9_-]+$/.test(p))) return null
    const [head, payload, sig] = parts
    if (parse(head).alg !== 'EdDSA') return null
    const key = await crypto.subtle.importKey('raw', decode(env.GIFT_OPERATOR_PUBLIC_KEY), {name:'Ed25519'}, false, ['verify'])
    if (!await crypto.subtle.verify('Ed25519', key, decode(sig), enc.encode(head + '.' + payload))) return null
    const c = parse(payload), url = new URL(request.url), now = Math.floor(Date.now()/1000)
    if (c.iss !== 'rozo-gift-operator' || c.aud !== 'gift-cards' || c.env !== mode || c.method !== 'POST' || c.path !== url.pathname + url.search ||
      c.body_sha256 !== await hash(body) || !Number.isInteger(c.iat) || !Number.isInteger(c.exp) || c.iat > now + 5 || c.exp < now || c.exp <= c.iat || c.exp - c.iat > 60 ||
      typeof c.sub !== 'string' || !/^[A-Za-z0-9:_.@-]{3,64}$/.test(c.sub) || typeof c.jti !== 'string' || !/^[A-Za-z0-9_-]{20,128}$/.test(c.jti)) return null
    return {id:c.sub,jti:c.jti,exp:c.exp}
  } catch { return null }
}


import { API_ORIGIN } from '../site'
import mppSnapshot from './mpp-catalog-snapshot.json'
import { buildRoutesFromMppSnapshot } from './build-routes'
import { operatorCatalogFields, withEnvDirectSettlement } from './catalog-direct-settlement'
import type {
  PublicServiceRoute,
  PublicServiceRouteOverlay,
  PublicCatalogEntry,
} from './merchants-types'

// Stellar mainnet USDC Stellar Asset Contract. Used only as a public example
// value in the discovery manifest: it is a real, permanently live contract, so
// the published example URL keeps answering 402 rather than rotting.
const USDC_SAC_CONTRACT_ID = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75'

// Re-export types from `merchants-types.ts` so existing imports
// like `import type { PublicServiceRoute } from './services/merchants'`
// continue to work.
export type {
  PublicServiceRoute,
  PublicServiceRouteOverlay,
  PublicCatalogEntry,
} from './merchants-types'

// ---------------------------------------------------------------------
// Operator overlay
// ---------------------------------------------------------------------

/**
 * Per-route operator-only overrides applied during route generation.
 * Keyed by `${serviceId}::${upstreamPath}` where upstreamPath uses
 * `{name}` placeholder syntax (the post-rewrite shape).
 *
 * Use this for:
 * - Stable historical IDs / publicPaths so old client bookmarks work
 * - verifiedMode flags from real end-to-end testing
 * - Session-channel mode flips (when the operator has opened a KV
 *   channel via the operator's open-channel tool)
 * - placeholderDefaults for path-templated upstreams
 *
 * Each entry's session-mode flag MUST match a key in
 * the operator's open-channel tool so
 * `payMerchantSession` reads the right `tempoChannel:<id>` KV record.
 */
/**
 * Service-level overlay — applied to EVERY route of a service before
 * the per-route `OPERATOR_OVERLAY` below (which still wins on any
 * field it sets).
 *
 * This exists for whole-provider outages. Marking 45 routes broken one
 * key at a time is error-prone and invites a half-disabled provider,
 * which is worse than either state: the catalog keeps advertising the
 * routes someone forgot, and agents keep paying into them.
 *
 * Only `verifiedMode` / `verifiedNote` are honoured here on purpose.
 * Identity fields (id, publicPath, placeholderDefaults) are per-route
 * by nature and must stay in OPERATOR_OVERLAY.
 */
export const SERVICE_OVERLAY: Record<string, PublicServiceRouteOverlay> = {
  nansen: {
    verifiedMode: false,
    verifiedNote:
      'Upstream returns 402 without a WWW-Authenticate challenge header on ' +
      'every probed route (10/10 on 2026-07-31), so no payment can be ' +
      'constructed. Disabled provider-wide until the merchant emits a valid ' +
      'challenge; re-probe before re-enabling.',
  },
}

const RECOMMENDED_SERVICE_IDS = new Set([
  'coingecko_simple_price',
  'deepseek_chat',
  'exa_search',
  'firecrawl_scrape',
  'groq_chat',
  'mistral_mistral_chat',
  'parallel_search',
  'perplexity_perplexity_chat',
  'tavily_tavily_search',
])

const MERCURY_DIRECT_SETTLEMENT = {
  providerId: 'mercurydata',
  providerName: 'Mercury Data',
  payToBinding: 'MERCURYDATA_X402_ADDRESS',
} as const

export const OPERATOR_OVERLAY: Record<string, PublicServiceRouteOverlay> = {
  'parallel::/api/search': {
    id: 'parallel_search',
    publicPath: '/v1/services/parallel/search',
    verifiedMode: 'charge',
    chargeVerified: true,
    chargeVerifiedAt: '2026-04-11T00:00:00Z',
  },
  // Exa AI Search
  'exa::/search': {
    id: 'exa_search',
    publicPath: '/v1/services/exa/search',
    verifiedMode: 'charge',
    chargeVerified: true,
    chargeVerifiedAt: '2026-04-11T00:00:00Z',
  },
  'firecrawl::/v2/scrape': {
    id: 'firecrawl_scrape',
    publicPath: '/v1/services/firecrawl/scrape',
    verifiedMode: 'charge',
    chargeVerified: true,
    chargeVerifiedAt: '2026-04-11T00:00:00Z',
  },
  'openrouter::/v1/chat/completions': {
    id: 'openrouter_chat',
    publicPath: '/v1/services/openrouter/chat',
    upstreamPaymentMethod: 'tempo.session',
    verifiedMode: false,
    verifiedNote:
      "Merchant's upstream OpenRouter authentication is missing, invalid or " +
      'revoked: 401 "User not found." after the payment settles. Reproduced ' +
      'bypassing the router (2026-08-01). Filed upstream as tempoxyz/mpp#852; ' +
      're-verify with a real paid call before re-enabling. Re-tested 2026-08-09: still 401 "User not found." — merchant key still bad.',
  },
  'anthropic::/v1/chat/completions': {
    id: 'anthropic_chat_completions',
    publicPath: '/v1/services/anthropic/chat_completions',
    upstreamPaymentMethod: 'tempo.session',
    sessionChannelKey: 'anthropic_messages',
    verifiedMode: 'session',
    sessionVerified: true,
    sessionVerifiedAt: '2026-11-07T00:00:00Z',
    verifiedNote:
      'Delivers completions. Re-verified 2026-11-07 with a real paid call ' +
      'through the router (claude-haiku-4-5, settled 0.001 USDC, 200 with a ' +
      'completion, no refund) on the new USDC.e session channel it shares ' +
      'with anthropic_messages.',
    facade: {
      models: [
        { id: 'claude-opus-5', available: true },
        { id: 'claude-sonnet-5', available: true },
        { id: 'claude-opus-4-8', available: true },
        { id: 'claude-haiku-4-5', available: true },
      ],
    },
  },
  'anthropic::/v1/messages': {
    id: 'anthropic_messages',
    publicPath: '/v1/services/anthropic/messages',
    upstreamPaymentMethod: 'tempo.session',
    verifiedMode: 'session',
    sessionVerified: true,
    sessionVerifiedAt: '2026-11-07T00:00:00Z',
    verifiedNote:
      'Delivers completions. Re-verified 2026-11-07 with a real paid call ' +
      'through the router (claude-haiku-4-5, 200 + native completion, no ' +
      'refund) on the new USDC.e session channel. Verify through the router, ' +
      'not a direct merchant probe.',
  },
  'openai::/v1/chat/completions': {
    id: 'openai_chat',
    publicPath: '/v1/services/openai/chat',
    upstreamPaymentMethod: 'tempo.session',
    verifiedMode: 'session',
    sessionVerified: true,
    sessionVerifiedAt: '2026-11-07T00:00:00Z',
    verifiedNote:
      'Delivers completions. Re-verified 2026-11-07 with a real paid call ' +
      'through the router (gpt-4o-mini, 200 + chat completion, no refund) on ' +
      'the new USDC.e session channel.',
  },
  'gemini::/{version}/models/*': {
    id: 'gemini_generate',
    publicPath: '/v1/services/gemini/generate',
    upstreamPaymentMethod: 'tempo.session',
    upstreamPath: '/{version}/models/{model}:generateContent',
    verifiedMode: false,
    verifiedNote:
      'Session/payment layer verified 2026-06-22 (descriptor captured). ' +
      'Upstream 404 fixed via upstreamPath override — the snapshot wildcard ' +
      '`/{version}/models/*` is now templated as ' +
      '`/{version}/models/{model}:generateContent`. Re-tested with a real ' +
      'paid call 2026-08-09: the path fix works (the request now reaches ' +
      "Google), but the merchant's own Google API key is rejected — 400 " +
      '"API key not valid". Stays verifiedMode:false until the merchant ' +
      'fixes its key.',
    placeholderDefaults: { version: 'v1beta', model: 'gemini-2.0-flash' },
  },
  'dune::/api/v1/sql/execute': {
    id: 'dune_execute',
    publicPath: '/v1/services/dune/execute',
    upstreamPaymentMethod: 'tempo.session',
    verifiedMode: false,
    verifiedNote:
      'Not listed for now: this route is comparatively expensive ' +
      '($0.05–$4 per request) and has not been verified end-to-end by Rozo. ' +
      'If you need Dune SQL through the router, contact us and we will ' +
      'enable it on request.',
  },
  // Modal Sandbox — body shape issue
  'modal::/sandbox/exec': {
    id: 'modal_exec',
    publicPath: '/v1/services/modal/exec',
    upstreamPaymentMethod: 'tempo.session',
    verifiedMode: false,
    verifiedNote:
      'Merchant returns tempo.charge instead of session despite mpp.dev catalog. ' +
      'Router charge fallback fires correctly, but the modal forwarder rejects ' +
      'an empty {} body with 500. Need to find a body shape modal accepts.',
  },
  'alchemy::/{network}/v2': {
    id: 'alchemy_rpc',
    publicPath: '/v1/services/alchemy/rpc',
    upstreamPaymentMethod: 'tempo.charge',
    verifiedMode: false,
    verifiedNote:
      'Pay-then-fail on 2026-08-01: the Stellar payment settled, then the ' +
      "merchant's upstream (tempo-mainnet.g.alchemy.com) returned 403 and the " +
      'call failed with no result. Delisted until the merchant is fixed; ' +
      're-verify with a real paid call before re-enabling.',
    placeholderDefaults: { network: 'eth-mainnet' },
  },
  'tavily::/tavily/search': {
    verifiedMode: 'charge',
    chargeVerified: true,
    chargeVerifiedAt: '2026-08-10T00:00:00Z',
  },
  'grok::/grok/chat': {
    verifiedMode: 'charge',
    chargeVerified: true,
    chargeVerifiedAt: '2026-08-01T00:00:00Z',
    facade: {
      models: [
        { id: 'grok-4.3', available: true },
        {
          id: 'grok-3-mini',
          available: false,
          unavailableReason: 'The upstream silently serves grok-4.3 for this id (paid probes 2026-08-24). Use grok-4.3 so the model you request is the model you get.',
        },
      ],
    },
  },
  'mistral::/mistral/chat': {
    verifiedMode: 'charge',
    chargeVerified: true,
    chargeVerifiedAt: '2026-08-01T00:00:00Z',
    facade: {
      models: [
        { id: 'mistral-medium-2604', available: true },
        {
          id: 'mistral-medium-2505',
          available: false,
          unavailableReason:
            'Upstream retired this id: the paid /mistral/models listing on 2026-09-08 no longer includes it. Use mistral-medium-2604.',
        },
      ],
    },
  },
  'perplexity::/perplexity/chat': {
    verifiedMode: 'charge',
    chargeVerified: true,
    chargeVerifiedAt: '2026-08-01T00:00:00Z',
    facade: { models: [{ id: 'sonar', available: true }] },
  },
  'deepgram::/deepgram/list-models': {
    verifiedMode: 'charge',
    chargeVerified: true,
    chargeVerifiedAt: '2026-08-01T00:00:00Z',
  },
  'rpc::/': {
    id: 'tempo_rpc',
    publicPath: '/v1/services/tempo/rpc',
    upstreamPaymentMethod: 'tempo.session',
    verifiedMode: false,
    verifiedNote:
      'Pay-then-fail on 2026-08-01: payment settles and the merchant returns ' +
      'an async job id, but polling that job returns 401 forever, so the paid ' +
      'result is unobtainable. Delisted until the merchant is fixed. ' +
      'A 2026-08-09 re-test returned 202 again — that is the START of this ' +
      'failure, not proof of delivery, so it stays delisted until a test ' +
      'polls the job to completion.',
  },
  'deepseek::/deepseek/chat': {
    id: 'deepseek_chat',
    publicPath: '/v1/services/deepseek/chat',
    upstreamPaymentMethod: 'tempo.charge',
    verifiedMode: 'charge',
    chargeVerified: true,
    chargeVerifiedAt: '2026-06-22T00:00:00Z',
    facade: {
      models: [
        { id: 'deepseek-flash', available: true },
        { id: 'deepseek-v4-flash', available: true },
        { id: 'deepseek-v4-pro', available: true },
      ],
    },
  },
  'groq::/groq/chat': {
    id: 'groq_chat',
    publicPath: '/v1/services/groq/chat',
    upstreamPaymentMethod: 'tempo.charge',
    verifiedMode: 'charge',
    chargeVerified: true,
    chargeVerifiedAt: '2026-09-02T00:00:00Z',
    verifiedNote:
      'Verified end-to-end with real payments on 2026-09-02: ' +
      'openai/gpt-oss-20b and openai/gpt-oss-120b return live Groq ' +
      'completions through the router. llama-3.1-8b-instant and ' +
      'llama-3.3-70b-versatile are no longer served by this merchant ' +
      '(model_not_found after payment; the router refunds automatically). ' +
      'The OpenAI-compatible facade rejects those ids before payment; the ' +
      'raw route still forwards them. Re-checked twice weekly by the ' +
      'scheduled charge eval.',
    // Facade: retired ids stay documented-but-rejected (400 before any
    // payment) instead of vanishing; evidence in the comment above.
    facade: {
      models: [
        { id: 'openai/gpt-oss-20b', available: true },
        { id: 'openai/gpt-oss-120b', available: true },
        {
          id: 'llama-3.1-8b-instant',
          available: false,
          unavailableReason: 'Merchant no longer serves this model: paid probes on 2026-08-24 and 2026-09-02 returned model_not_found. Use openai/gpt-oss-20b.',
        },
        {
          id: 'llama-3.3-70b-versatile',
          available: false,
          unavailableReason: 'Merchant no longer serves this model: paid probe on 2026-09-02 returned model_not_found. Use openai/gpt-oss-20b.',
        },
      ],
    },
  },
  'coingecko::/coingecko/simple-price': {
    id: 'coingecko_simple_price',
    publicPath: '/v1/services/coingecko/simple-price',
    upstreamPaymentMethod: 'tempo.charge',
    verifiedMode: 'charge',
    chargeVerified: true,
    chargeVerifiedAt: '2026-06-22T00:00:00Z',
  },
  'quicknode::/{network}': {
    id: 'quicknode_rpc',
    publicPath: '/v1/services/quicknode/rpc',
    upstreamPaymentMethod: 'tempo.charge',
    placeholderDefaults: { network: 'ethereum-mainnet' },
    verifiedMode: false,
    verifiedNote:
      'We paid OK (charge) but QuickNode merchant returned 502/5xx on ' +
      'ethereum-mainnet eth_blockNumber. Merchant-side, same pattern as alchemy. ' +
      'Re-verify when QuickNode upstream is fixed.',
  },
  'fal::/fal-ai/flux/schnell': {
    verifiedMode: 'charge',
    chargeVerified: true,
    chargeVerifiedAt: '2026-08-18T00:00:00Z',
    verifiedNote:
      'charge-verified 2026-08-18T00:00:00Z, Stellar tx ' +
      'withheld ' +
      '(see docs/verified-services.md). $0.003/request, returned a real ' +
      'generated image URL. Cheapest deterministic fal.ai model — the ' +
      'pricier flux-pro / video routes remain unprobed.',
  },
  'alphavantage::/alphavantage/company-overview': {
    verifiedMode: 'charge',
    chargeVerified: true,
    chargeVerifiedAt: '2026-08-18T00:00:00Z',
    verifiedNote:
      'charge-verified 2026-08-18T00:00:00Z, Stellar tx ' +
      'withheld ' +
      '(see docs/verified-services.md). $0.008/request, returned a full ' +
      'IBM fundamentals record. The other 25 Alpha Vantage routes share ' +
      'this price and upstream but are individually unprobed.',
  },
  'openweather::/openweather/current-weather': {
    verifiedMode: 'charge',
    chargeVerified: true,
    chargeVerifiedAt: '2026-08-18T00:00:00Z',
    verifiedNote:
      'charge-verified 2026-08-18T00:00:00Z, Stellar tx ' +
      'withheld ' +
      '(see docs/verified-services.md). $0.006/request, returned live ' +
      'San Francisco conditions.',
  },
  'deepl::/deepl/languages': {
    verifiedMode: 'charge',
    chargeVerified: true,
    chargeVerifiedAt: '2026-08-18T00:00:00Z',
    verifiedNote:
      'charge-verified 2026-08-18T00:00:00Z, Stellar tx ' +
      'withheld ' +
      '(see docs/verified-services.md). $0.005/request, returned the full ' +
      'supported-language list. Picked over deepl/translate because ' +
      'translate is dynamically priced ($0.025+, scales with text length) ' +
      'and so is a poor fixed-cost verification target.',
  },
  'mapbox::/mapbox/geocode-forward': {
    verifiedMode: 'charge',
    chargeVerified: true,
    chargeVerifiedAt: '2026-08-18T00:00:00Z',
    verifiedNote:
      'charge-verified 2026-08-18T00:00:00Z, Stellar tx ' +
      'withheld ' +
      '(see docs/verified-services.md). $0.00375/request, returned a real ' +
      'GeoJSON FeatureCollection for "San Francisco". Fills the maps slot ' +
      'because every googlemaps route 404s on the deployed Router (its ' +
      'build predates this snapshot) — see docs/verified-services.md.',
  },
  'wolframalpha::/wolframalpha/short-answer': {
    verifiedMode: 'charge',
    chargeVerified: true,
    chargeVerifiedAt: '2026-08-18T00:00:00Z',
    verifiedNote:
      'charge-verified 2026-08-18T00:00:00Z, Stellar tx ' +
      'withheld ' +
      '(see docs/verified-services.md). $0.055/request — the most ' +
      'expensive of this round — returned "4" for input "2+2". Note the ' +
      'body key is `i`, not `input`; the merchant pre-validates and 400s ' +
      'before the 402 challenge is issued if it is missing.',
  },
  'mercury::GET::/events/by-contract/{contract_id}': {
    upstreamPath: '/rest/events/by-contract/{contract_id}',
    exampleParams: { contract_id: USDC_SAC_CONTRACT_ID },
    id: 'mercury_events_by_contract',
    publicPath: '/v1/services/mercury/events/by-contract',
    upstreamAuth: { secretBinding: 'MERCURYDATA_MAINNET_JWT', header: 'Authorization', scheme: 'bearer' },
    fixedPricing: { amountUsd: '0.001' },
    rateLimit: { perDay: 1000 },
    verifiedMode: 'charge',
    chargeVerified: true,
    chargeVerifiedAt: '2026-08-11T00:00:00Z',
    launchGate: 'MERCURY_LAUNCH_MODE',
    directSettlement: MERCURY_DIRECT_SETTLEMENT,
    verifiedNote:
      'charge-verified 2026-08-11T00:00:00Z, ' +
      'Stellar tx withheld ' +
      '(see docs/verified-services.md). $0.001/call, 1,000/day cap, router-held credential.',
  },
  'mercury::GET::/events/by-ledger': {
    upstreamPath: '/rest/events/by-ledger',
    id: 'mercury_events_by_ledger',
    publicPath: '/v1/services/mercury/events/by-ledger',
    upstreamAuth: { secretBinding: 'MERCURYDATA_MAINNET_JWT', header: 'Authorization', scheme: 'bearer' },
    fixedPricing: { amountUsd: '0.001' },
    rateLimit: { perDay: 1000 },
    verifiedMode: 'charge',
    chargeVerified: true,
    chargeVerifiedAt: '2026-08-18T00:00:00Z',
    directSettlement: MERCURY_DIRECT_SETTLEMENT,
    verifiedNote:
      'charge-verified 2026-08-18T00:00:00Z, ' +
      'Stellar tx withheld ' +
      '(see docs/verified-services.md). Previously delisted after the 2026-08-11 attempt saw ' +
      'slow (40s+) / 500 responses; provider diagnosed a query-plan issue on ledger ranges away ' +
      'from the chain tip and shipped a fix on 2026-08-15. Re-verified on a narrow range ' +
      '(start_ledger=50000000, end_ledger=50000010) returning real Soroban events. ' +
      'NOTE: very wide ledger ranges remain bounded by a server-side timeout by design. ' +
      '$0.001/call, 1,000/day cap, router-held credential.',
  },
  'mercury::GET::/txs/by-contract/{contract_id}': {
    upstreamPath: '/rest/txs/by-contract/{contract_id}',
    exampleParams: { contract_id: USDC_SAC_CONTRACT_ID },
    id: 'mercury_txs_by_contract',
    publicPath: '/v1/services/mercury/txs/by-contract',
    upstreamAuth: { secretBinding: 'MERCURYDATA_MAINNET_JWT', header: 'Authorization', scheme: 'bearer' },
    fixedPricing: { amountUsd: '0.001' },
    rateLimit: { perDay: 1000 },
    verifiedMode: 'charge',
    chargeVerified: true,
    chargeVerifiedAt: '2026-08-11T00:00:00Z',
    launchGate: 'MERCURY_LAUNCH_MODE',
    directSettlement: MERCURY_DIRECT_SETTLEMENT,
    verifiedNote:
      'charge-verified 2026-08-11T00:00:00Z, ' +
      'Stellar tx withheld ' +
      '(see docs/verified-services.md). $0.001/call, 1,000/day cap, router-held credential.',
  },
  'mercury::GET::/txs/by-hash/{tx_hash}': {
    upstreamPath: '/rest/txs/by-hash/{tx_hash}',
    exampleParams: { tx_hash: '0000000000000000000000000000000000000000000000000000000000000000' },
    id: 'mercury_txs_by_hash',
    publicPath: '/v1/services/mercury/txs/by-hash',
    upstreamAuth: { secretBinding: 'MERCURYDATA_MAINNET_JWT', header: 'Authorization', scheme: 'bearer' },
    fixedPricing: { amountUsd: '0.001' },
    rateLimit: { perDay: 1000 },
    verifiedMode: 'charge',
    chargeVerified: true,
    chargeVerifiedAt: '2026-08-11T00:00:00Z',
    launchGate: 'MERCURY_LAUNCH_MODE',
    directSettlement: MERCURY_DIRECT_SETTLEMENT,
    verifiedNote:
      'charge-verified 2026-08-11T00:00:00Z, ' +
      'Stellar tx withheld ' +
      '(see docs/verified-services.md). $0.001/call, 1,000/day cap, router-held credential.',
  },
  'storage::/{key}': {
    id: 'storage_upload',
    publicPath: '/v1/services/storage/upload',
    verifiedMode: false,
    verifiedNote:
      'Multipart upload endpoint (POST /:key) was removed from the mpp.dev ' +
      'catalog; paid calls on 2026-10-24 settled, got an empty merchant ' +
      'response and were auto-refunded. Re-probe before re-enabling.',
    chargeVerified: false,
    chargeVerifiedAt: '2026-04-11T00:00:00Z',
    placeholderDefaults: { key: 'upload' },
  },
}

// ---------------------------------------------------------------------
// Route table (generated from snapshot at module load)
// ---------------------------------------------------------------------

/**
 * The full route table the router serves. Generated from
 * `mpp-catalog-snapshot.json` + `OPERATOR_OVERLAY` at module load.
 * Effectively immutable for the lifetime of the Worker isolate.
 *
 * Length drifts with the snapshot (88 services × a handful of paid POST
 * endpoints each, after filtering out free/non-POST routes). Do NOT
 * hardcode a count here — inspect `PUBLIC_SERVICE_ROUTES.length` at
 * runtime. Only a small operator-verified subset (those carrying
 * `verifiedMode: 'charge' | 'session'`) is actually chargeable; the rest
 * are listed as `payment_status: "untested"` and carry no stellar block.
 */
export const PUBLIC_SERVICE_ROUTES: PublicServiceRoute[] =
  buildRoutesFromMppSnapshot(
    mppSnapshot as any,
    OPERATOR_OVERLAY,
    SERVICE_OVERLAY,
  )

// ---------------------------------------------------------------------
// Catalog rendering
// ---------------------------------------------------------------------

function stellarIntentsFor(route: PublicServiceRoute): Array<'charge'> {
  if (route.verifiedMode === false) return []
  return ['charge']
}

/**
 * Minimal env shape `listPublicCatalog` needs to decide whether to
 * attach the `methods.stellar_x402` block. Typed as a subset rather
 * than importing the full `Env` from `src/index.ts` to avoid a
 * circular dependency (index.ts imports routes which eventually
 * import this file).
 */
export type CatalogEnvView = {
  X402_ENABLED?: string
  /** Payout binding for env-bound direct settlement (`PublicServiceRoute.directSettlement`). */
  MERCURYDATA_X402_ADDRESS?: string
  STELLAR_NETWORK?: string
  STELLAR_X402_PAY_TO?: string
  STELLAR_ROUTER_PUBLIC?: string
}

/**
 * USDC asset identifier for the Stellar x402 `asset` field in the
 * public catalog. @x402/stellar's default parser treats USDC
 * specially; this is advertised to clients so they know which
 * Stellar token we accept.
 */
const STELLAR_X402_ASSET = 'USDC'
const STELLAR_USDC_SAC_BY_NETWORK: Record<string, string> = {
  'stellar:pubnet': 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
  'stellar:testnet': 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
}

const RECOMMENDED_WALLET_PREFLIGHT: Array<
  'account_exists' | 'classic_usdc_trustline' | 'usdc_balance_gte_amount' | 'xlm_reserve_ok'
> = [
  'account_exists',
  'classic_usdc_trustline',
  'usdc_balance_gte_amount',
  'xlm_reserve_ok',
]

function parseFixedUsdPrice(price: string): string | null {
  const m = /^\$([0-9]+(?:\.[0-9]+)?)\/request$/.exec(price.trim())
  if (!m) return null
  return m[1]
}

function toStellarUsdc7(amountDecimal: string): string | null {
  if (!/^\d+(?:\.\d+)?$/.test(amountDecimal)) return null
  const [whole, fracRaw = ''] = amountDecimal.split('.')
  if (fracRaw.length > 7) return null
  return `${whole}.${fracRaw.padEnd(7, '0')}`
}

function getUsdcSacForNetwork(network?: string): string | undefined {
  if (!network) return undefined
  return STELLAR_USDC_SAC_BY_NETWORK[network] ?? STELLAR_USDC_SAC_BY_NETWORK['stellar:pubnet']
}

export function listPublicCatalog(env?: CatalogEnvView): PublicCatalogEntry[] {
  // Single place to decide stellar.x402 inclusion — don't scatter
  // the check across every entry.
  const stellarX402Block =
    env?.X402_ENABLED === 'true' &&
    env.STELLAR_NETWORK &&
    env.STELLAR_X402_PAY_TO
      ? {
          scheme: 'exact' as const,
          network: env.STELLAR_NETWORK,
          pay_to: env.STELLAR_X402_PAY_TO,
          asset: STELLAR_X402_ASSET,
        }
      : null

  return PUBLIC_SERVICE_ROUTES.map(route => {
    const stellarIntents = stellarIntentsFor(route)
    const paymentTier: Pick<
      PublicCatalogEntry,
      'payment_status' | 'payment_enabled' | 'payment_status_note'
    > =
      route.verifiedMode === false
        ? {
            payment_status: 'unavailable',
            payment_enabled: false,
            payment_status_note:
              route.verifiedNote ??
              'Route is known-broken (merchant error or bad upstream path) and is not chargeable.',
          }
        : route.verifiedMode === 'charge' || route.verifiedMode === 'session'
          ? { payment_status: 'verified', payment_enabled: true }
          : {
              payment_status: 'available',
              payment_enabled: true,
              payment_status_note:
                'Route is payable but has not been verified end-to-end by Rozo. ' +
                'Check charge_rozo_verified / session_rozo_verified before relying on it.',
            }
    const entry: PublicCatalogEntry = {
      id: route.id,
      name: route.name,
      // Backward-compat: keep `category` (singular) populated
      // with the first category for v1 clients that don't know
      // about the array.
      category: route.categories[0] ?? 'misc',
      categories: route.categories,
      description: route.description,
      public_path: route.publicPath,
      method: route.method,
      ...(requiredPathParams(route).length > 0
        ? { path_params: requiredPathParams(route) }
        : {}),
      ...(exampleParamsFor(route) ? { example_params: exampleParamsFor(route)! } : {}),
      price: route.price,
      payment_method: route.paymentMethod,
      network: route.network,
      asset: route.asset,
      status: route.docs?.llmsTxt ? 'active' : 'limited',
      ...(route.docs?.llmsTxt ? {} : {
        status_note: 'llms_txt not available — use with caution; agents may not know how to construct request bodies.',
      }),
      ...paymentTier,
      // Per-mode verification flags. `?? null` so the catalog ALWAYS carries
      // the 4 keys (clients don't have to handle missing keys); null = N/A
      // for this mode or never tested in it.
      charge_rozo_verified: route.chargeVerified ?? null,
      charge_rozo_verified_at: route.chargeVerifiedAt ?? null,
      session_rozo_verified: route.sessionVerified ?? null,
      session_rozo_verified_at: route.sessionVerifiedAt ?? null,
      ...(RECOMMENDED_SERVICE_IDS.has(route.id) ? { recommended: true as const } : {}),
      docs_url: `${API_ORIGIN}/docs/integration#${route.id.replace(/_/g, '-')}`,
      methods: {
        // Only include `stellar` when the route has usable intents —
        // broken routes (verifiedMode === false) get no stellar block.
        ...(stellarIntents.length > 0 ? { stellar: { intents: stellarIntents } } : {}),
        // Only include `stellar_x402` when the feature flag is on AND
        // the route has stellar intents — don't advertise x402 payment
        // for a route where stellar is disabled.
        ...(stellarIntents.length > 0 && stellarX402Block ? { stellar_x402: stellarX402Block } : {}),
        tempo: {
          intents: ['charge'] as Array<'charge' | 'session'>,
          role: 'upstream' as const,
        },
      },
    }
    if (stellarIntents.length > 0) {
      const dialect: 'mpp' | 'both' =
        stellarX402Block ? 'both' : 'mpp'
      const mppPayTo = env?.STELLAR_ROUTER_PUBLIC
      const x402PayTo = env?.STELLAR_X402_PAY_TO
      let payTo: string | undefined
      if (dialect === 'mpp') {
        payTo = mppPayTo
      } else if (mppPayTo && x402PayTo && mppPayTo === x402PayTo) {
        // Only expose a single pay_to for "both" when they are
        // actually the same address. Otherwise omit to avoid guessing.
        payTo = mppPayTo
      }

      const fixedUsd = parseFixedUsdPrice(route.price)
      const amountUsdc = fixedUsd ? toStellarUsdc7(fixedUsd) : null
      const paymentHints: NonNullable<PublicCatalogEntry['payment_hints']> = {
        network: env?.STELLAR_NETWORK,
        intent: stellarIntents[0] === 'charge' ? 'charge' : 'channel',
        dialect,
        ...(payTo ? { pay_to: payTo } : {}),
        ...(amountUsdc ? { amount_usdc: amountUsdc } : {}),
        ...(env?.STELLAR_NETWORK ? { asset_sac: getUsdcSacForNetwork(env.STELLAR_NETWORK) } : {}),
        requires_classic_usdc_trustline: true,
        recommended_wallet_preflight: RECOMMENDED_WALLET_PREFLIGHT,
      }
      entry.payment_hints = paymentHints
    }
    if (route.docs) {
      entry.docs = {
        ...(route.docs.homepage ? { homepage: route.docs.homepage } : {}),
        ...(route.docs.llmsTxt ? { llms_txt: route.docs.llmsTxt } : {}),
        ...(route.docs.apiReference ? { api_reference: route.docs.apiReference } : {}),
      }
    }
    if (route.verifiedMode !== undefined) {
      entry.verified_mode = route.verifiedMode
    }
    if (route.verifiedNote !== undefined) {
      entry.verified_note = route.verifiedNote
    }
    const direct = withEnvDirectSettlement(route, env as Record<string, unknown> | undefined)
    if (direct.operator) {
      Object.assign(entry, operatorCatalogFields(direct, env))
      // A malformed binding resolves to an operator with no payouts: the
      // proxy answers 503, so the catalog must not call the route payable.
      if (direct.operator.payouts.length === 0) {
        entry.payment_status = 'unavailable'
        entry.payment_enabled = false
        entry.payment_status_note = 'Provider settlement address is misconfigured; the route is not chargeable until it is fixed.'
        delete entry.payment_hints
      }
    }
    return entry
  })
}

// ---------------------------------------------------------------------
// Route lookup + path placeholder resolution
// ---------------------------------------------------------------------

/**
 * Placeholder names in `route.upstreamPath` that the caller must
 * supply as query params, i.e. those without an operator default.
 * Deliberately shares its regex with `resolveUpstreamPath` below —
 * if the catalog and the resolver ever disagree about what is
 * required, agents get 400s they cannot act on.
 */
export function requiredPathParams(
  route: Pick<PublicServiceRoute, 'upstreamPath' | 'placeholderDefaults'>,
): string[] {
  const defaults = route.placeholderDefaults ?? {}
  const names = new Set<string>()
  for (const m of route.upstreamPath.matchAll(/\{([A-Za-z0-9_]+)\}/g)) {
    const name = m[1]
    if (!Object.prototype.hasOwnProperty.call(defaults, name)) names.add(name)
  }
  return [...names]
}

/**
 * Example values for a route's required parameters, or undefined.
 *
 * Undefined unless EVERY required parameter has a value: a partially filled
 * example still 400s, and publishing one would recreate the exact failure it
 * exists to prevent.
 */
export function exampleParamsFor(
  route: Pick<PublicServiceRoute, 'upstreamPath' | 'placeholderDefaults' | 'exampleParams'>,
): Record<string, string> | undefined {
  const required = requiredPathParams(route)
  if (required.length === 0) return undefined
  const examples = route.exampleParams ?? {}
  if (!required.every(name => typeof examples[name] === 'string' && examples[name].length > 0)) {
    return undefined
  }
  return Object.fromEntries(required.map(name => [name, examples[name]]))
}

export function getRouteByPublicPath(
  pathname: string,
  method: string,
): PublicServiceRoute | undefined {
  return PUBLIC_SERVICE_ROUTES.find(
    route => route.publicPath === pathname && route.method === method.toUpperCase(),
  )
}

/**
 * Return every method registered for `pathname`, regardless of HTTP
 * method. Used by the proxy to distinguish "path doesn't exist" (→ 400)
 * from "path exists but wrong method" (→ 405 with allowed_methods),
 * so agents that default to GET get an actionable hint instead of a
 * misleading 'Unknown public service route' error.
 */
export function getAllowedMethodsForPath(pathname: string): string[] {
  const methods = new Set<string>()
  for (const route of PUBLIC_SERVICE_ROUTES) {
    if (route.publicPath === pathname) methods.add(route.method)
  }
  return [...methods]
}

/**
 * Whitelist for `{placeholder}` substitution values. Restricts to
 * model-name-style identifiers so a client cannot inject path
 * traversal (`../`), query strings (`?`), or anchors (`#`).
 *
 * If you need to widen this for a future placeholder type (e.g.
 * an arbitrary network id with `/` in it), do it per-placeholder
 * with a route-specific override, NOT by relaxing this regex.
 */
const PLACEHOLDER_VALUE_PATTERN = /^[A-Za-z0-9._-]+$/

export class UpstreamPathPlaceholderError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UpstreamPathPlaceholderError'
  }
}

/**
 * Substitute `{placeholder}` tokens in `route.upstreamPath` from a
 * URLSearchParams (request URL query). Falls back to per-route
 * defaults; throws when neither has a value, or when a value fails
 * validation. Returns the path with substitutions applied AND the
 * set of consumed param names so the proxy can strip them from the
 * forwarded query string.
 */
export function resolveUpstreamPath(
  route: Pick<PublicServiceRoute, 'upstreamPath' | 'placeholderDefaults' | 'id'>,
  searchParams: URLSearchParams,
): { path: string; consumed: Set<string> } {
  const consumed = new Set<string>()
  const defaults = route.placeholderDefaults ?? {}
  const path = route.upstreamPath.replace(/\{([A-Za-z0-9_]+)\}/g, (_match, name: string) => {
    const fromQuery = searchParams.get(name)
    let value: string | undefined
    if (fromQuery !== null) {
      value = fromQuery
      consumed.add(name)
    } else if (Object.prototype.hasOwnProperty.call(defaults, name)) {
      value = defaults[name]
    } else {
      throw new UpstreamPathPlaceholderError(
        `Route ${route.id} requires {${name}} placeholder but no value was supplied. ` +
          `Path parameters are supplied as QUERY PARAMS on the router URL, not as path ` +
          `segments and not in the body: retry with ?${name}=<value>. The router ` +
          `substitutes it into the upstream path and strips it from the forwarded query. ` +
          `The full list for a route is the 'path_params' field in GET /v1/services/catalog.`,
      )
    }
    if (!PLACEHOLDER_VALUE_PATTERN.test(value)) {
      throw new UpstreamPathPlaceholderError(
        `Route ${route.id} {${name}} placeholder value ${JSON.stringify(value)} ` +
          `must match ${PLACEHOLDER_VALUE_PATTERN}`,
      )
    }
    return value
  })
  return { path, consumed }
}

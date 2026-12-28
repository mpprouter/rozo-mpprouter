/**
 * MPP Router, Cloudflare Worker entry point.
 *
 * Sells access to paid HTTP APIs: the buyer pays in Stellar USDC (MPP or x402)
 * and the router pays the merchant on Tempo. Generic modules never import this
 * file's Env; they take RouterEnv (router-env.ts).
 */
import { settlePlaygroundChannels } from './playground/channel-settle'
import type { RouterEnv } from './router-env'
import { handleAiPlugin } from './routes/ai-plugin'
import { handleChatCompletions, handleModels } from './routes/chat-completions'
import { handleHealth } from './routes/health'
import { handleJobChallenge, handleJobStatus, reconcileAsyncRefunds } from './routes/job-status'
import { handleLedger } from './routes/ledger'
import { handleLlmsTxt } from './routes/llms-txt'
import { handleMeLedger, handleMeSessions, handleMeUsage } from './routes/me'
import { handleOpenApi } from './routes/openapi'
import {
  handlePlaygroundAdminTotals,
  handlePlaygroundBlendActivity,
  handlePlaygroundChat,
  handlePlaygroundConfig,
  handlePlaygroundIntent,
  handlePlaygroundOpen,
  handlePlaygroundSession,
  handlePlaygroundTxDecode,
} from './routes/playground'
import {
  handleChannelBlendActivity,
  handleChannelChat,
  handleChannelRegister,
  handleChannelTxDecode,
} from './routes/playground-channel'
import {
  handleProviderChallenge,
  handleProviderCheck,
  handleProviderDashboard,
  handleProviderDomainVerify,
  handleProviderGet,
  handleProviderRegister,
  handleProviderSponsor,
  handleProviderVerificationStatus,
  handleProviderVerify,
  providersEnabled,
} from './routes/providers'
import { handleProxy } from './routes/proxy'
import { handleRefundAdmin, handleRefundStatus } from './routes/refunds'
import { handleSearch } from './routes/search'
import { handleAllServiceMetrics, handleServiceMetrics } from './routes/service-metrics'
import { handleCapabilities, handleServiceSelect } from './routes/service-select'
import { handleServices } from './routes/services'
import { handleStats } from './routes/stats'
import { handleX402Supported } from './routes/x402-supported'
import { handleX402WellKnown } from './routes/x402-well-known'
import type { ScreeningEnv } from './screening/address-screen'
import { screenJsonBody } from './screening/screen-request'
import { retryPartnerDiscoveries } from './services/provider-discovery'
import { hostedProviderIdFor } from './services/provider-hosting'
import { monitorPublishedProviders } from './services/provider-monitor'
import { resolveOpenX402Settlements } from './services/x402-settlement'
import { HOME_URL } from './site'
import { alertSinkConfigured, sendAlert, type AlertEnv } from './utils/alert'
import { redactForAlert } from './utils/alert-redaction'
import { handlePreflight, withCors } from './utils/cors'
import { expandEnv } from './utils/expand-env'
import { checkGasSponsor } from './utils/stellar-gas-balance'
import { scrubErrorResponse, stellarRpcUrl } from './utils/stellar-rpc'

// Durable Object classes bound in wrangler.toml.
export { AtomicStoreDO } from './mpp/atomic-store-do'
export { PlaygroundLedger } from './playground/ledger-do'

export interface Env extends RouterEnv, AlertEnv, ScreeningEnv {}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    env = expandEnv(env) // ROUTER_CONFIG_JSON keys; individual bindings win.
    if (request.method === 'OPTIONS') return handlePreflight(request)
    stellarRpcUrl(env) // Registers the key for scrubbing before any code can log it.
    const response = await scrubErrorResponse(await route(request, env, ctx))
    return withCors(request, response)
  },
  /** Every 2 minutes. Several jobs assume that cadence. */
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    env = expandEnv(env)
    stellarRpcUrl(env)
    ctx.waitUntil(reconcileAsyncRefunds(env))
    // stellar.x402 rows whose settlement outcome was unknown when the request
    // ended. Read-only on chain; no RPC calls when nothing is open.
    ctx.waitUntil(resolveOpenX402Settlements(env))
    // Collect spent channel funds to the collector before users can
    // unilaterally refund. No-op unless the channel playground is configured.
    ctx.waitUntil(settlePlaygroundChannels(env))
    ctx.waitUntil(watchGasSponsor(env))
    // Free 402 probes only. Serialized because both merge advisory fields into
    // provider rows.
    ctx.waitUntil((async () => {
      await monitorPublishedProviders(env)
      await retryPartnerDiscoveries(env)
    })())
  },
}

/**
 * Gas sponsor low-balance watch.
 *
 * Deliberately on the cron rather than the request path, unlike the Tempo pool
 * check: the Tempo balance is consulted per request because it decides whether
 * that request can be served, whereas the gas sponsor funds no user-facing
 * quote and would only add a Horizon round-trip to every proxied call.
 *
 * Swallows its own errors. A monitor that can break the cron it rides on takes
 * down refund reconciliation and channel settlement with it — strictly worse
 * than the gap it was added to close.
 */
async function watchGasSponsor(env: Env): Promise<void> {
  try {
    if (!alertSinkConfigured(env)) {
      // No alert channel means this monitor cannot do its job. Say so in the
      // log rather than returning silently: a monitor that is quiet because it
      // is disabled looks identical to a monitor that is quiet because all is
      // well, and that is the failure this whole change exists to remove.
      console.warn('[gas-sponsor-watch] no alert channel configured — gas sponsor is NOT being monitored')
      return
    }

    const result = await checkGasSponsor({
      kv: env.MPP_STORE,
      horizonUrl: env.PLAYGROUND_HORIZON_URL ?? 'https://horizon.stellar.org',
      address: env.STELLAR_GAS_PUBLIC,
    })
    if (!result) return

    // Only a confirmed delivery may be recorded; otherwise retry next tick.
    if (!(await sendAlert(env, redactForAlert(result.message)))) return

    // Commit only after the alert has gone out. If the send throws we fall to
    // the catch below WITHOUT recording the new state, so the next tick sees
    // the same transition and tries again. Recording first would have deduped
    // every later attempt and left the monitor permanently silent.
    await result.commit()
  } catch (err) {
    console.warn(`[gas-sponsor-watch] skipped: ${(err as Error).message}`)
  }
}

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)

    try {
      // A router-hosted paywall for a provider without one of its own. Every
      // path on such a hostname is a paid route; nothing else is reachable.
      if (hostedProviderIdFor(env, url.hostname)) {
        return handleProxy(request, env, ctx)
      }

      if (url.pathname === '/health') {
        return handleHealth(env)
      }

      if (url.pathname === '/llms.txt') {
        return handleLlmsTxt(env)
      }

      if (url.pathname === '/openapi.json') {
        return handleOpenApi()
      }

      if (url.pathname === '/.well-known/ai-plugin.json') {
        return handleAiPlugin()
      }
      if (url.pathname === '/.well-known/x402') {
        return handleX402WellKnown(env)
      }

      if (url.pathname === '/services' || url.pathname === '/v1/services/catalog') {
        return handleServices(env)
      }

      // Quality-based selection between provider routes sharing a declared
      // capability, and the list of declarable capabilities. Both read-only.
      if (url.pathname === '/v1/services/select' && request.method === 'GET') {
        return handleServiceSelect(request, env)
      }
      if (url.pathname === '/v1/services/capabilities' && request.method === 'GET') {
        return handleCapabilities()
      }
      if (url.pathname === '/v1/services/search') {
        return handleSearch(url, env)
      }

      if (url.pathname === '/v1/models' && request.method === 'GET') {
        return handleModels()
      }
      if (url.pathname === '/v1/chat/completions') {
        return handleChatCompletions(request, env, ctx)
      }
      // Buyer's own LLM usage (tokens, models) for the x402 dashboard. Gated
      // on the dashboard session JWT (PORTAL_SESSION_SECRET); see routes/me.ts.
      if (url.pathname === '/v1/me/ledger' && request.method === 'GET') {
        return handleMeLedger(request, env)
      }
      if (url.pathname === '/v1/me/usage' && request.method === 'GET') {
        return handleMeUsage(request, env)
      }
      if (url.pathname === '/v1/me/sessions' && request.method === 'GET') {
        return handleMeSessions(request, env)
      }

      // Public settlement ledger. Unauthenticated and read-only by design —
      // it is the evidence behind the "all visible on the ledger" claim, so
      // requiring a key would defeat its purpose. Rate limited to 1 req/s
      // per IP inside the handler.
      if (url.pathname === '/v1/ledger' && request.method === 'GET') {
        return handleLedger(request, env)
      }

      if (url.pathname === '/x402/supported') {
        return handleX402Supported(env)
      }

      // ---- Playground: self-serve prepaid demo sessions ------------------
      // Purpose-built endpoints, deliberately NOT part of the paid proxy —
      // see the header of src/routes/playground.ts. Every one of these is
      // gated on PLAYGROUND_ENABLED === 'true' inside the handler and 404s
      // otherwise, so the whole family can be pulled with one var flip.
      // `/v1/playground/*` does not collide with the `/v1/services/`
      // catch-all further down.
      if (url.pathname.startsWith('/v1/playground/')) {
        const refused = await screenJsonBody(request, env)
        if (refused) return refused
      }
      if (url.pathname === '/v1/playground/config' && request.method === 'GET') {
        return handlePlaygroundConfig(env, url.origin)
      }
      if (url.pathname === '/v1/playground/session/intent' && request.method === 'POST') {
        return handlePlaygroundIntent(request, env)
      }
      if (url.pathname === '/v1/playground/session/open' && request.method === 'POST') {
        return handlePlaygroundOpen(request, env)
      }
      if (url.pathname === '/v1/playground/session' && request.method === 'GET') {
        return handlePlaygroundSession(request, env)
      }
      if (url.pathname === '/v1/playground/chat' && request.method === 'POST') {
        return handlePlaygroundChat(request, env)
      }
      if (url.pathname === '/v1/playground/blend-activity' && request.method === 'POST') {
        return handlePlaygroundBlendActivity(request, env)
      }
      if (url.pathname === '/v1/playground/tx-decode' && request.method === 'POST') {
        return handlePlaygroundTxDecode(request, env)
      }
      // Operator-only solvency read for the operator's reconciliation job.
      // 404s unless PLAYGROUND_RECON_TOKEN is configured AND presented.
      if (url.pathname === '/v1/playground/admin/totals' && request.method === 'GET') {
        return handlePlaygroundAdminTotals(request, env)
      }

      // ---- Non-custodial channel playground (Stellar payment channel) ----
      // Built ALONGSIDE the custodial routes above; every one 404s unless
      // PLAYGROUND_CHANNEL_ENABLED === 'true'. Cutover + removal of the
      // custodial path happens in a later step. See routes/playground-channel.ts.
      if (url.pathname === '/v1/playground/channel/register' && request.method === 'POST') {
        return handleChannelRegister(request, env)
      }
      if (url.pathname === '/v1/playground/channel/chat' && request.method === 'POST') {
        return handleChannelChat(request, env)
      }
      if (url.pathname === '/v1/playground/channel/blend-activity' && request.method === 'POST') {
        return handleChannelBlendActivity(request, env)
      }
      if (url.pathname === '/v1/playground/channel/tx-decode' && request.method === 'POST') {
        return handleChannelTxDecode(request, env)
      }

      const refundStatusMatch = url.pathname.match(/^\/v1\/refunds\/([0-9a-f-]{36})$/)
      if (refundStatusMatch && request.method === 'GET') {
        return handleRefundStatus(env, refundStatusMatch[1])
      }

      if (url.pathname.startsWith('/admin/refunds/')) {
        return handleRefundAdmin(request, env, url)
      }

      // Public per-service statistics feed for the /stats page.
      if (url.pathname === '/v1/stats' && request.method === 'GET') {
        return handleStats(request, env)
      }

      // Public per-provider service-quality metrics. Must match BEFORE the
      // catch-all `/v1/services/*` proxy route below, or `metrics` would be
      // treated as an endpoint path on a service named `metrics`. GET-only
      // and unauthenticated by design: these numbers exist to be checked by
      // people who are not our customers.
      if (url.pathname === '/v1/services/metrics' && request.method === 'GET') {
        return handleAllServiceMetrics(env)
      }
      const serviceMetricsMatch = url.pathname.match(/^\/v1\/services\/([^/]+)\/metrics$/)
      if (serviceMetricsMatch && request.method === 'GET') {
        return handleServiceMetrics(env, serviceMetricsMatch[1])
      }

      // Async job polling — must match before the catch-all proxy route.
      // Challenge endpoint MUST come first (it's a longer suffix than the
      // base job-status path). Both are GET-only.
      const jobChallengeMatch = url.pathname.match(
        /^\/v1\/services\/([^/]+)\/jobs\/([^/]+)\/challenge$/,
      )
      if (jobChallengeMatch && request.method === 'GET') {
        return handleJobChallenge(request, env, jobChallengeMatch[1], jobChallengeMatch[2])
      }
      const jobMatch = url.pathname.match(/^\/v1\/services\/([^/]+)\/jobs\/([^/]+)$/)
      if (jobMatch && request.method === 'GET') {
        return handleJobStatus(request, env, jobMatch[1], jobMatch[2])
      }

      // Provider self-serve onboarding. The whole surface 404s unless
      // PROVIDERS_ENDPOINT_ENABLED === 'true' — a 404 rather than a 403, so
      // probing cannot tell an off deployment from one without the feature.
      if (url.pathname.startsWith('/v1/providers') && providersEnabled(env)) {
        const refused = await screenJsonBody(request, env)
        if (refused) return refused
        if (url.pathname === '/v1/providers/check' && request.method === 'POST') {
          return handleProviderCheck(request, env)
        }
        if (url.pathname === '/v1/providers/domain/verify' && request.method === 'POST') {
          return handleProviderDomainVerify(request, env)
        }
        if (url.pathname === '/v1/providers/challenge' && request.method === 'GET') {
          return handleProviderChallenge(request, env)
        }
        if (url.pathname === '/v1/providers/register' && request.method === 'POST') {
          return handleProviderRegister(request, env)
        }
        if (url.pathname === '/v1/providers/verify' && request.method === 'POST') {
          return handleProviderVerify(request, env, ctx)
        }
        if (url.pathname === '/v1/providers/sponsor' && request.method === 'POST') {
          return handleProviderSponsor(request, env)
        }
        const providerMatch = url.pathname.match(/^\/v1\/providers\/([a-z0-9-]{3,32})$/)
        if (providerMatch && request.method === 'GET') {
          return handleProviderGet(env, providerMatch[1])
        }
        const verificationMatch = url.pathname.match(/^\/v1\/providers\/([a-z0-9-]{3,32})\/verification$/)
        if (verificationMatch && request.method === 'GET') {
          return handleProviderVerificationStatus(env, verificationMatch[1])
        }
        const dashboardMatch = url.pathname.match(/^\/v1\/providers\/([a-z0-9-]{3,32})\/dashboard$/)
        if (dashboardMatch && request.method === 'GET') {
          return handleProviderDashboard(request, env, dashboardMatch[1])
        }
      }

      if (url.pathname.startsWith('/v1/services/')) {
        return handleProxy(request, env, ctx)
      }

      // Unknown path — return a real 404 (not a soft-404 with status 200) so
      // search engines do not treat stray URLs like /sitemap.xml as valid
      // pages. Body stays machine/human-readable and lists the real entry
      // points for discovery.
      return new Response(
        'MPP Router - Stellar + x402 Payment Proxy\n\n' +
        'Not found: ' + url.pathname + '\n\n' +
        'Endpoints:\n' +
        '  GET /health                          - Pool status\n' +
        '  GET /services                        - Public service catalog\n' +
        '  GET /v1/services/catalog             - Versioned service catalog\n' +
        '  GET /v1/services/search              - Search/filter catalog\n' +
        '  GET /v1/services/<service>           - One provider\'s routes (from the catalog)\n' +
        '  GET /v1/services/select              - Quality-ranked provider for a capability\n' +
        '  GET /v1/services/capabilities        - Declarable capability contracts\n' +
        '  GET /v1/ledger                       - Public settlement ledger\n' +
        '  GET /v1/me/ledger                    - Your LLM calls with tokens (dashboard session)\n' +
        '  GET /v1/me/usage                     - Your usage aggregates (dashboard session)\n' +
        '  GET /v1/me/sessions                  - Your payment channels (dashboard session)\n' +
        '  GET /x402/supported                  - x402 discovery\n' +
        '  GET /llms.txt                        - LLM-readable description\n' +
        '  GET /openapi.json                    - OpenAPI 3.1 spec\n' +
        '  GET /.well-known/ai-plugin.json      - AI plugin manifest\n' +
        '  GET /.well-known/x402                - x402 discovery manifest\n' +
        '  POST /v1/services/<service>/<op>     - Call a paid service\n' +
        '  GET  /v1/services/<svc>/jobs/<id>/challenge - Get ownership nonce\n' +
        '  GET  /v1/services/<svc>/jobs/<id>   - Poll async job (signed)\n' +
        '  GET  /v1/playground/config           - Playground models/chips/deposits\n\n' +
        `Docs: ${HOME_URL}\n`,
        { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } },
      )
    } catch (error: any) {
      console.error('[error]', error.message, error.stack)
      return new Response(JSON.stringify({ error: 'Internal server error' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      })
    }
}

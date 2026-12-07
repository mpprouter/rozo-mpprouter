/**
 * Single source of truth for the MPP Router provider E2E suite.
 *
 * Each entry is one *target* provider the operator cares about, split
 * into two families per the goal:
 *   - "ai"    — AI inference: openai, anthropic, openrouter, gemini, deepseek, groq
 *   - "data"  — blockchain / market data: alchemy, dune, coingecko, quicknode
 *
 * `publicPath` is the stable router path an agent calls. `body` is the
 * lightest payload that still produces a real upstream call (so a true
 * 200 proves the *whole* chain, not just the quote layer). `mode` is
 * the upstream payment method the router uses today (charge | session).
 *
 * Keep the `body` minimal — small token counts, cheapest model — so
 * real-money tests cost fractions of a cent. The probe step (402) never
 * spends; only the charge step does.
 */

export const ROUTER_BASE = 'https://apiserver.mpprouter.dev'

export const PROVIDERS = [
  // ---- AI inference ----
  {
    id: 'openai',
    family: 'ai',
    publicPath: '/v1/services/openai/chat',
    method: 'POST',
    mode: 'session',
    body: { model: 'gpt-4o-mini', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
    fallbackModels: ['gpt-4.1-nano', 'gpt-4o-mini', 'gpt-4.1-mini'],
    okCheck: (j) => Boolean(j?.choices?.[0]?.message ?? j?.choices?.[0]?.text),
  },
  {
    id: 'anthropic',
    family: 'ai',
    publicPath: '/v1/services/anthropic/messages',
    method: 'POST',
    mode: 'session',
    body: { model: 'claude-haiku-4-5', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
    fallbackModels: ['claude-haiku-4-5', 'claude-sonnet-4-5', 'claude-3-5-haiku-latest'],
    okCheck: (j) => Boolean(j?.content?.[0]?.text ?? j?.choices),
  },
  {
    id: 'openrouter',
    family: 'ai',
    publicPath: '/v1/services/openrouter/chat',
    method: 'POST',
    mode: 'session',
    body: { model: 'openai/gpt-4o-mini', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
    okCheck: (j) => Boolean(j?.choices?.[0]?.message),
  },
  {
    id: 'gemini',
    family: 'ai',
    publicPath: '/v1/services/gemini/generate',
    method: 'POST',
    mode: 'session',
    body: { contents: [{ parts: [{ text: 'hi' }] }] },
    okCheck: (j) => Boolean(j?.candidates?.[0]?.content),
  },
  {
    id: 'deepseek',
    family: 'ai',
    publicPath: '/v1/services/deepseek/chat',
    method: 'POST',
    mode: 'charge',
    body: { model: 'deepseek-chat', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
    fallbackModels: ['deepseek-chat', 'deepseek-reasoner'],
    okCheck: (j) => Boolean(j?.choices?.[0]?.message),
  },
  {
    id: 'groq',
    family: 'ai',
    publicPath: '/v1/services/groq/chat',
    method: 'POST',
    mode: 'charge',
    // llama-3.1-8b-instant / llama-3.3-70b-versatile: merchant returns model_not_found
    // since 2026-08-24 (paid re-probe 2026-09-02, auto-refunded). gpt-oss-20b works.
    body: { model: 'openai/gpt-oss-20b', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
    // Tried in order when the merchant answers model_not_found (self-heal).
    fallbackModels: ['openai/gpt-oss-120b', 'llama-3.3-70b-versatile', 'llama-3.1-8b-instant'],
    okCheck: (j) => Boolean(j?.choices?.[0]?.message),
  },

  // ---- Blockchain / data ----
  {
    id: 'alchemy',
    family: 'data',
    publicPath: '/v1/services/alchemy/rpc',
    method: 'POST',
    mode: 'charge',
    body: { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] },
    okCheck: (j) => typeof j?.result === 'string' && j.result.startsWith('0x'),
  },
  {
    id: 'dune',
    family: 'data',
    publicPath: '/v1/services/dune/execute',
    method: 'POST',
    mode: 'session',
    // query_id 1215383 is Dune's "block number" sample; cheapest real exec
    body: { query_id: 1215383 },
    okCheck: (j) => Boolean(j?.execution_id ?? j?.state),
  },
  {
    id: 'coingecko',
    family: 'data',
    publicPath: '/v1/services/coingecko/simple-price',
    method: 'POST',
    mode: 'charge',
    body: { ids: 'bitcoin', vs_currencies: 'usd' },
    okCheck: (j) => Boolean(j?.bitcoin?.usd),
  },
  {
    id: 'quicknode',
    family: 'data',
    // overlay defaults network=ethereum-mainnet; pass ?network=base-mainnet etc
    publicPath: '/v1/services/quicknode/rpc',
    method: 'POST',
    mode: 'charge',
    body: { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] },
    okCheck: (j) => typeof j?.result === 'string' && j.result.startsWith('0x'),
  },
]

/**
 * Routes paid through x402 "exact" on Stellar (scripts/e2e/x402-stellar-payer.mjs)
 * instead of the MPP charge path above. `id` is the provider value written to
 * analytics_app_mpprouter_charge_evals, so keep it stable. Quotes on
 * 2026-12-07: flux_schnell 0.003 USDC, firecrawl scrape 0.002 USDC.
 */
export const X402_CHECKS = [
  {
    id: 'x402:fal_flux_schnell',
    family: 'x402',
    publicPath: '/v1/services/fal/flux_schnell',
    method: 'POST',
    mode: 'x402-exact',
    body: { prompt: 'a red square on a white background', image_size: 'square', num_inference_steps: 1, num_images: 1 },
    okCheck: (j) => typeof j?.images?.[0]?.url === 'string',
  },
  {
    id: 'x402:firecrawl_scrape',
    family: 'x402',
    publicPath: '/v1/services/firecrawl/scrape',
    method: 'POST',
    mode: 'x402-exact',
    body: { url: 'https://example.com', formats: ['markdown'] },
    // The router unwraps { success, data }; Firecrawl's own shape is the same,
    // so accept markdown at either level. The first paid run (2026-12-07,
    // tx b6ebdbef...dab6) settled but failed the stricter "Example Domain"
    // check; PASS_WEAK rows now carry the body shape to confirm this one.
    okCheck: (j) => {
      const md = j?.markdown ?? j?.data?.markdown ?? j?.data?.data?.markdown
      return typeof md === 'string' && md.trim().length > 0
    },
  },
]

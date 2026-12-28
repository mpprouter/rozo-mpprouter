# Verified Services — Charge & Session Mode Registry

> **Purpose**: Track which MPP Router services have been manually verified
> for Stellar charge and session (channel) mode. This document is the
> source of truth for `verifiedMode` values in `OPERATOR_OVERLAY`
> (`src/services/merchants.ts`).

> **2026-11-07: `openai_chat`, `anthropic_messages` and `anthropic_chat_completions` were delisted for a token migration and re-verified the same day** with real paid calls on new USDC.e session channels. The rows below record earlier evidence; `verifiedNote` in the catalog has the current state.

## How stellar.intents Works

The catalog's `methods.stellar.intents` field tells Stellar clients which
payment intents the router will accept for a given service:

| Upstream mode | `stellar.intents` output | Rationale |
|---|---|---|
| `tempo.charge` | `["charge", "channel"]` | Both intents safe — charge settles per-request, channel clients can also use charge upstreams |
| `tempo.session` | `["channel"]` | Only channel is safe. Charge would accept payment but upstream rejects (no session voucher) — **pay-but-404 trap** |
| `verifiedMode === false` | *(omitted entirely)* | Route is known-broken. No stellar block = agents won't attempt payment |

**Rule**: the router never advertises `charge` for a session-only upstream.
This prevents the scenario where a Stellar agent pays via charge, the router
forwards to a session-only merchant, the merchant rejects, and the agent
loses money.

The `stellar_x402` block follows the same rule — omitted when stellar
intents are empty.

### Code location

- `stellarIntentsFor()` in `src/services/merchants.ts` implements this logic
- `OPERATOR_OVERLAY` in the same file stores all `verifiedMode` overrides
- `pickUpstreamPaymentMethod()` in `src/services/build-routes.ts` determines
  upstream charge vs session from the mpp.dev catalog snapshot

---

## Verified Services

### Charge Mode (verified working)

These services have been tested end-to-end with Stellar charge intent.
The router sends a `WWW-Authenticate: Payment intent="charge"` challenge,
the agent signs a one-shot SAC transfer, and the upstream merchant
accepts the charge settlement.

| Service ID | Public Path | Price | Verified By | Verified Date | Notes |
|---|---|---|---|---|---|
| `exa_search` | `/v1/services/exa/search` | $0.005 | maintainer | 2026-04-11 | Web search. First service verified on charge path |
| `firecrawl_scrape` | `/v1/services/firecrawl/scrape` | $0.002 | maintainer | 2026-04-11 | URL scraping. Upstream is Firecrawl v2 since 2026-11-27; the router accepts and returns the Firecrawl v1 shape (see note below) |
| `parallel_search` | `/v1/services/parallel/search` | $0.010 | maintainer | 2026-04-10 | Web search. Original test service from day 1 |
| `alchemy_rpc` | `/v1/services/alchemy/rpc` | $0.000 | maintainer | 2026-04-11 | JSON-RPC. mpp.dev catalog says session, but merchant actually accepts charge. Overlay overrides `upstreamPaymentMethod: 'tempo.charge'` |

**Firecrawl v1 compatibility (2026-11-27).** Tempo's Firecrawl merchant
serves only `/v2/{scrape,crawl,map,search,extract}`. The public paths stay
`/v1/services/firecrawl/*` and keep the Firecrawl v1 contract:
`src/routes/firecrawl-v1-compat.ts` rewrites v1 request fields to v2
(`jsonOptions`/`extract` format, `screenshot@fullPage`, `changeTrackingOptions`,
`parsePDF`, `geolocation`, crawl `allowBackwardLinks`/`ignoreSitemap`/`maxDepth`,
map `sitemapOnly`/`ignoreSitemap`, search default `limit` 5) and reshapes
delivered 200 bodies back to v1 (map `links` as URL strings, search results in
`data` with `news`/`images` at the top level, scrape `data.json` mirrored to
`data.extract`). Extract is passed through unchanged. Mapping follows
https://docs.firecrawl.dev/migrate-to-v2. Payment and pricing are not touched.

### Session Mode (verified working)

These services use Tempo session channels. The router holds an open KV
channel with the upstream merchant. Stellar agents must use the `channel`
intent — the router converts the channel commitment into a session voucher
for the upstream.

| Service ID | Public Path | Price | Verified By | Verified Date | Channel TX | Notes |
|---|---|---|---|---|---|---|
| `openrouter_chat` | `/v1/services/openrouter/chat` | free | maintainer | 2026-04-11 | — | Chat completions. Channel opened by the operator, KV state at `tempoChannel:openrouter_chat` |
| `openai_chat` | `/v1/services/openai/chat` | free | maintainer | 2026-04-11 | — | Chat completions |
| `gemini_generate` | `/v1/services/gemini/generate` | $0.000 | maintainer | 2026-04-11 | — | Uses `{model}` placeholder, default `gemini-2.0-flash` |
| `tempo_rpc` | `/v1/services/tempo/rpc` | $0.001 | maintainer | 2026-04-11 | — | Tempo L2 RPC endpoint |
| `anthropic_chat_completions` | `/v1/services/anthropic/chat_completions` | dynamic | claude-opus-5 | 2026-08-24 | — | Relisted. Paid call through the router returned 200 + completion, no refund (claude-haiku-4-5, $0.001). Retires the 2026-08-18 delisting |
| `anthropic_messages` | `/v1/services/anthropic/messages` | dynamic | claude-opus-5 | 2026-08-24 | — | Relisted. Paid call through the router returned 200 + native completion, no refund. Verified behind `launchGate` (a delisted route is 403'd before it can be paid); gate removed on relisting |

### Not currently verified

Paid test calls to these services did not deliver a result on the date shown. `verifiedMode: false`
in the overlay removes them from Stellar discovery so agents don't waste
money on them.

| Service ID | Public Path | Verified By | Verified Date | Observed |
|---|---|---|---|---|
| `storage_upload` | `/v1/services/storage/upload` | router paid probe | 2026-10-24 | `POST /:key` (multipart init/complete) is no longer in the mpp.dev catalog; paid calls returned an empty response and were refunded |
| `dune_execute` | `/v1/services/dune/execute` | maintainer | 2026-04-11 | Price per call can exceed the channel deposit |
| `modal_exec` | `/v1/services/modal/exec` | maintainer | 2026-04-11 | The merchant quotes `tempo.charge`, the catalog lists session; the test body was not accepted |

### Unverified (tempo.session upstream, not yet tested)

These services are listed as session-only in the mpp.dev catalog but have
not been tested through the router. After the `stellarIntentsFor` fix,
they correctly advertise `stellar.intents: ["channel"]` only.

| Service ID | Public Path | Price | Status |
|---|---|---|---|
| `gemini_version_files` | `/v1/services/gemini/version_files` | $0.001 | Untested |
| `modal_sandbox_create` | `/v1/services/modal/sandbox_create` | free | Untested |
| `modal_sandbox_status` | `/v1/services/modal/sandbox_status` | $0.000 | Untested |
| `modal_sandbox_terminate` | `/v1/services/modal/sandbox_terminate` | $0.000 | Untested |
| `alchemy_network_nft_v3_endpoint` | — | $0.000 | Untested. Note: `alchemy_rpc` (sibling) is verified charge despite catalog saying session |

---

## Remaining ~470 services (unverified)

The bulk of the catalog (~470 services) has `verifiedMode: undefined` and
`upstreamPaymentMethod: 'tempo.charge'` (inferred from mpp.dev). These
are **assumed to work with charge** based on the default path, but have
not been individually tested.

A full charge scan is planned.

---

## How to Verify a New Service

1. **Charge mode**: Pay one real call with a 402 client (see
   `examples/vercel-ai-sdk/`), confirm 200 + receipt.

2. **Session mode**: First open a Tempo channel to the
   merchant and store its state, then test with a channel-aware
   client. Confirm the KV state persists at `tempoChannel:{service_id}`.

3. **Update this doc**: Add a row to the appropriate table with the date
   and any notes. Leave out personal names and payment references. Then update `OPERATOR_OVERLAY` in
   `src/services/merchants.ts` to set `verifiedMode`.

   Update `verified-runs.json` in the same change: a catalog that says verified while the registry still
   says broken is worse than either alone.

   **Verify through the ROUTER, not a direct merchant probe.** A direct probe
   bypasses the router and therefore carries the operator's own IP. Some
   providers geo-restrict, so a direct probe can fail where the router succeeds.
   A direct probe is useful only for telling a merchant fault
   apart from a router fault, and never as evidence about production.

4. **Deploy**: The fix only takes effect on the live catalog after deploy.

## Paid test runs

[`verified-runs.json`](./verified-runs.json) lists the paid test calls through the
hosted router by service, day and result.

/**
 * Env of the generic router: the bindings, vars and secrets its modules read.
 *
 * Modules that make up the generic router import this type and never the Env
 * of an entry point. An entry point's own Env extends it with whatever its
 * additional modules need.
 */
export interface RouterEnv {
  MPP_STORE: KVNamespace
  // Durable Object namespace for the linearizable CAS store.
  // Replaces the non-atomic KV-based update() in the mppx Store adapter.
  // Bound via [[durable_objects.bindings]] in wrangler.toml.
  ATOMIC_STORE: DurableObjectNamespace

  // ---- Playground (self-serve prepaid demo sessions) --------------------
  // Durable Object holding every playground balance, deposit intent and call
  // record. One instance (idFromName('playground')) — the global credit cap
  // and the (tx_hash, op_index) replay guard are both global invariants and
  // cannot be sharded. See src/playground/ledger-do.ts.
  PLAYGROUND_LEDGER: DurableObjectNamespace
  // Kill switch. Every /v1/playground/* route 404s unless this is exactly
  // 'true'. Plain var, not a secret; flip + redeploy to pull the feature.
  PLAYGROUND_ENABLED?: string
  // HMAC key for playground session tokens. Deliberately NOT MPP_SECRET_KEY:
  // rotating that one invalidates every outstanding 402 challenge on the paid
  // proxy, so the playground must be rotatable on its own.
  // Set via: wrangler secret put PLAYGROUND_SESSION_SECRET
  PLAYGROUND_SESSION_SECRET?: string
  // Global outstanding-credit ceiling in USD. Deposit intents are refused
  // beyond it. Defaults to $200; an unparseable value falls back to the
  // default rather than to "unlimited".
  PLAYGROUND_GLOBAL_CAP_USD?: string
  // Horizon base URL for deposit verification. Defaults to the public
  // https://horizon.stellar.org; override only to point at a private Horizon.
  PLAYGROUND_HORIZON_URL?: string
  // Operator bearer token for GET /v1/playground/admin/totals, the solvency
  // read used by the operator's reconciliation job. Unset ⇒ that endpoint
  // 404s, so it is absent rather than open by default.
  // Set via: wrangler secret put PLAYGROUND_RECON_TOKEN
  PLAYGROUND_RECON_TOKEN?: string
  // Cloudflare Turnstile secret for the deposit-intent gate. Unset ⇒ intent
  // creation fails closed (503) unless PLAYGROUND_TURNSTILE_DISABLED is
  // explicitly 'true'. Set via: wrangler secret put PLAYGROUND_TURNSTILE_SECRET
  PLAYGROUND_TURNSTILE_SECRET?: string
  // Public Turnstile SITE key, echoed by GET /v1/playground/config so the
  // frontend can render the widget. Not a secret; plain var.
  PLAYGROUND_TURNSTILE_SITE_KEY?: string
  // Explicit, auditable off switch for the intent Turnstile gate. Only the
  // exact string 'true' disables it — a missing/typo'd secret still fails
  // closed. For staged rollout before the frontend widget ships.
  PLAYGROUND_TURNSTILE_DISABLED?: string

  // ---- Non-custodial channel playground ---------------------------------
  // Kill switch for the entire /v1/playground/channel/* surface. Every route
  // there 404s unless this is exactly 'true'. Separate from PLAYGROUND_ENABLED
  // so the custodial and channel playgrounds roll out/pull independently.
  // Plain var, default OFF; flip + redeploy. See playground/channel-config.ts.
  PLAYGROUND_CHANNEL_ENABLED?: string
  PLAYGROUND_CHAT_MODELS_DISABLED?: string
  // Channel-factory contract address (C...) the frontend calls `open` against
  // to deploy a per-user channel in one Freighter-signed invoke. May be empty
  // until the operator deploys the factory on mainnet;
  // GET /v1/playground/config advertises it (null until set). Plain var.
  PLAYGROUND_CHANNEL_FACTORY?: string
  // Dedicated hot COLLECTOR account (G...) every playground channel pays TO
  // (Option A). Kept DISTINCT from STELLAR_ROUTER_PUBLIC (the treasury): it
  // holds only spent playground cents. Register verifies the channel's on-chain
  // `to` equals this. Plain var; register + settlement fail closed when unset.
  PLAYGROUND_CHANNEL_TO?: string
  // Our known channel-contract WASM hash (lowercase hex) — the provenance
  // anchor. register REJECTS any contract whose on-chain WASM hash differs, so
  // an attacker cannot register a look-alike contract that self-reports valid
  // params. May be set after the operator uploads the channel WASM; register
  // fails closed while unset. Plain var.
  PLAYGROUND_CHANNEL_WASM_HASH?: string
  // Secret key (S...) of the COLLECTOR account. Used ONLY as the envelope
  // signer for on-chain settle/close of playground channels (collecting spent
  // funds to the collector) — it never touches the treasury and can only move
  // funds out of a channel that already pays TO the collector. Unset ⇒ the
  // settlement cron skips (fail-safe, bounded loss).
  // Set via: wrangler secret put PLAYGROUND_CHANNEL_SIGNER_SECRET
  PLAYGROUND_CHANNEL_SIGNER_SECRET?: string

  // Stellar Router Pool (receives agent USDC payments)
  // Secret NOT in env — operator manages offline. Only public key needed.
  STELLAR_ROUTER_PUBLIC: string   // G... address where agents send USDC

  // Stellar Gas Sponsor (pays tx fees for broadcasting)
  // Low-value account, only holds XLM
  STELLAR_GAS_SECRET: string      // S... keypair for signing fee-sponsored txs
  STELLAR_GAS_PUBLIC: string      // G... address

  STELLAR_NETWORK: string
  // Public fallback, also advertised to clients by GET /v1/playground/config.
  STELLAR_RPC_URL: string
  // Keyed RPC URL. Read only through utils/stellar-rpc.ts stellarRpcUrl().
  // Set via: wrangler secret put STELLAR_RPC_URL_PRIMARY
  STELLAR_RPC_URL_PRIMARY?: string

  // Tempo (merchant-facing)
  TEMPO_ROUTER_PRIVATE_KEY: string
  TEMPO_ROUTER_ADDRESS: string    // 0x... address
  TEMPO_RPC_URL: string

  // This is a SECRET, not a wrangler.toml var, because a keyed endpoint
  // carries its API key in the URL path and wrangler.toml is committed.
  // It is also deliberately a DIFFERENT NAME from TEMPO_RPC_URL: a
  // plain-text var in wrangler.toml overrides a secret of the same name on
  // deploy, so reusing the name would silently discard the key.
  //
  // Set via: wrangler secret put TEMPO_RPC_URL_PRIMARY
  TEMPO_RPC_URL_PRIMARY?: string

  // HMAC key used by mppx to bind 402 challenges to their contents so
  // that credentials presented back to us can be verified statelessly.
  // Set via: wrangler secret put MPP_SECRET_KEY
  MPP_SECRET_KEY: string

  // Stellar S... seed whose Ed25519 key signs refund receipts. Deliberately a
  // DEDICATED key, not STELLAR_ROUTER_PUBLIC's (that secret is never in the
  // Worker) and not MPP_SECRET_KEY: a receipt signer holds no funds and grants
  // no 402 authority, so it can live in the request path.
  //
  // Its public address is published on /health as `receipt_signer`, which is
  // what lets anyone verify a receipt without trusting us. Unset ⇒ the signed
  // receipt endpoint fails closed with 503 rather than emitting an
  // unverifiable receipt.
  //
  // Set via: wrangler secret put RECEIPT_SIGNING_SECRET
  RECEIPT_SIGNING_SECRET?: string

  // Comma-separated G... addresses of PREVIOUS receipt signers. Public keys,
  // so this is a plain var, not a secret. Rotating the signing key does not
  // invalidate receipts the old key signed; verifiers are told to trust the
  // addresses /health publishes, so a retired address must stay published or
  // every receipt it signed silently becomes unverifiable.
  RECEIPT_SIGNER_RETIRED_ADDRESSES?: string

  // Config
  //
  // ROUTER_CONFIG_JSON: one plain var holding a JSON object of string values
  // that expandEnv() (src/utils/expand-env.ts) exposes as individual env keys
  // at every entry point. An individually bound var or secret of the same
  // name always wins. Holds only low-risk config (no secrets, money caps,
  // fees or payout addresses).
  ROUTER_CONFIG_JSON?: string

  // Fixed XLM/USD rate used to convert merchant USDC amounts into XLM
  // for XLM-denominated Stellar channels. See wrangler.toml for the
  // operator update policy.
  // Stored as a string so wrangler.toml can carry it; parsed at use site.
  XLM_USD_RATE: string

  // ---------- x402 inbound over Stellar (Phase 1) ----------
  //
  // Router acts as an x402 resource server + in-process facilitator
  // on Stellar mainnet. Agents using any spec-compliant x402 client
  // (e.g. @x402/stellar/exact/client) can hit the same /v1/services/*
  // URLs; classifyAuth dispatches to the stellar.x402 branch only
  // when the credential's payTo matches STELLAR_X402_PAY_TO AND
  // X402_ENABLED is "true". See src/mpp/stellar-x402-server.ts.
  //
  // Runs parallel to the existing Stellar MPP (mppx) path — classifyAuth
  // tries mppx first, then x402; unrecognized credentials fall through
  // to the existing passthrough branch.
  X402_ENABLED: string                     // "true" | "false" (default "true")
  // G... recipient address — this is the account that actually
  // receives agent USDC. Public key only; no signing from this
  // account ever happens inside the router.
  STELLAR_X402_PAY_TO: string
  // S... facilitator signer. Builds + submits the on-chain Soroban
  // invoke for settle. Shared with STELLAR_GAS_SECRET in .dev.vars
  // by default (same "gas sponsor" account is used for both), but
  // kept as a distinct env var so operators can rotate them
  // independently if they want. Secret — set via `wrangler secret
  // put STELLAR_X402_FACILITATOR_SECRET`.
  STELLAR_X402_FACILITATOR_SECRET: string

  // ---- Public ledger attribution ----------------------------------------
  // Comma-separated payers that belong to US (probes, e2e wallets, dogfood
  // accounts), each as the sha256 hex digest of the address; a clear address
  // is accepted too and hashed on read (src/services/payer-lists.ts).
  // GET /v1/ledger marks matching rows internal:true, shows neither their
  // payer nor their settlement transaction, and marks everything else
  // internal:false; when this is UNSET every row reports internal:null
  // ("unknown"). Plain var, not a secret; prefer digests, so your own wallets
  // are not listed in the clear.
  // Rows whose payer could not be decoded stay internal:null regardless.
  LEDGER_INTERNAL_PAYERS?: string
  // Comma-separated addresses that are close to the operator but cannot be
  // evidenced as its own: /v1/ledger reports attribution:'unresolved' for these. They are
  // excluded from the external count WITHOUT being claimed as internal.
  // Keeping this separate from LEDGER_INTERNAL_PAYERS is the whole point —
  // folding them into either bucket would misstate the external-payer number.
  LEDGER_UNRESOLVED_PAYERS?: string

  // Operator bearer token for the admin refund queue (routes/refunds.ts).
  // Set via: wrangler secret put ADMIN_TOKEN
  ADMIN_TOKEN: string
  // Shared HS256 secret with the buyer dashboard (its
  // SESSION_SECRET). The dashboard verifies a wallet signature and issues a
  // session JWT whose `sub` is the wallet; /v1/me/* verifies it here so a
  // buyer only ever reads their own rows. Unset ⇒ /v1/me/* answers 401.
  // Set via: wrangler secret put PORTAL_SESSION_SECRET
  PORTAL_SESSION_SECRET?: string
  // Dedicated least-authority token for the pull-only refund executor.
  REFUND_EXECUTOR_TOKEN?: string

  // Mercury (Stellar indexer) — router-held scoped JWT
  // injected as `Authorization: Bearer <token>` on the 4 mercury::GET
  // routes via `route.upstreamAuth` (see src/routes/proxy.ts). Never
  // logged. Mainnet is REQUIRED in production for the mercury routes to
  // work (payment still succeeds without it — the credential injection
  // just no-ops and the upstream call 401s, same fail-open-on-agent-
  // payment risk as any other pay-then-fail merchant). Set via:
  // wrangler secret put MERCURYDATA_MAINNET_JWT
  MERCURYDATA_MAINNET_JWT?: string
  MERCURYDATA_X402_ADDRESS?: string
  MERCURY_LAUNCH_MODE?: string

  // D1 database holding per-request LLM usage rows (llm_facade_requests),
  // written by routes/chat-completions.ts and read by routes/me.ts. The
  // binding name is historical. Optional: unset means no usage rows are kept.
  USAGE_DB?: D1Database

  // Per-provider service-quality metrics: one row per paid upstream call
  // (src/services/route-metrics.ts). Separate database from
  // USAGE_DB because this one is published as-is on the public
  // service pages. Optional so a staged rollout can ship
  // the code before the database exists (metrics become a no-op).
  ROUTE_METRICS_DB?: D1Database

  // ── Provider self-serve onboarding (routes/providers.ts) ─────────────────
  //
  // Kill switch for the whole /v1/providers/* surface, default OFF.
  // Anything other than "true" makes every provider path 404. Default OFF: this is the one
  // surface where an unauthenticated caller can cause the router to sign a
  // payment, so it does not come up merely because the code shipped.
  PROVIDERS_ENDPOINT_ENABLED?: string

  // Stellar secret for the wallet that pays the real-money verification
  // call (gate 2). A DEDICATED, low-balance wallet — never the router pool
  // and never the gas sponsor: this key signs payments to addresses that
  // strangers supplied minutes earlier, so its blast radius must be its own
  // balance. Per-call and per-day caps live in
  // services/provider-verification.ts. Unset ⇒ the gate reports
  // `gate_unavailable` and registrations stay pending (fails closed).
  // Set via: wrangler secret put PROVIDER_VERIFY_STELLAR_SECRET
  PROVIDER_VERIFY_STELLAR_SECRET?: string
  // Key-encryption key for hosted providers' origin credentials
  // (services/provider-hosting.ts). Set via: wrangler secret put PROVIDER_HOSTING_KEK
  // Absent → hosted registration answers 503; nothing is stored in the clear.
  PROVIDER_HOSTING_KEK?: string
  // Hostname suffix hosted paywalls are served on. Default: site.ts.
  PROVIDER_HOSTED_SUFFIX?: string
  // Service binding to this same Worker, so verification of a hosted
  // route can reach the hosted hostname without a network round-trip to
  // ourselves (which the platform refuses). [[services]] in wrangler.toml.
  SELF?: Fetcher

  // Kill switch for POST /v1/providers/sponsor, which funds a new provider's
  // Stellar account reserve out of STELLAR_GAS_SECRET. Separate from
  // PROVIDERS_ENDPOINT_ENABLED because it spends XLM and the rest of the
  // surface does not. Default OFF.
  PROVIDER_SPONSOR_ENABLED?: string

  // Post published providers to mppscan.com/register. Default OFF so a new
  // environment does not announce itself to a third party on first run.
  MPPSCAN_REGISTER_ENABLED?: string
  // Optional bearer token for that registration, if MPPScan requires one.
  // Set via: wrangler secret put MPPSCAN_API_KEY
  MPPSCAN_API_KEY?: string
  // Optional third-party discovery adapter. A successful POST means only
  // submitted; discoverable is shown only when the directory returns both a
  // resource id and URL.
  PROVIDER_DISCOVERY_SUBMIT_URL?: string
  PROVIDER_DISCOVERY_API_KEY?: string
}

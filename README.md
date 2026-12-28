# MPP Router

A Cloudflare Worker that lets software agents pay for HTTP APIs per call, in
USDC on Stellar, without an account or an API key at each provider.

- The buyer calls `POST /v1/services/{service}/{operation}` and gets `402
  Payment Required` with a price.
- It pays with the [MPP](https://mpp.dev) `Payment` scheme (single charges or
  payment channels) or with [x402](https://www.x402.org) `exact` on Stellar, and
  repeats the call.
- The router pays the merchant on Tempo (some provider routes settle directly
  with the provider instead), returns the response, and records the
  call in a public ledger. An eligible paid call that was not delivered is queued
  for a refund, which your refund executor sends.

The hosted instance is at `https://apiserver.mpprouter.dev`. You can use it
without running anything:

```bash
curl https://apiserver.mpprouter.dev/v1/services/catalog
curl -i -X POST https://apiserver.mpprouter.dev/v1/services/openai/chat \
  -H 'Content-Type: application/json' \
  -d '{"model":"gpt-4o-mini","max_tokens":16,"messages":[{"role":"user","content":"Say hi in three words."}]}'
```

The second command returns a 402 with the quote. To pay it from code, follow the
[Vercel AI SDK guide](docs/guides/vercel-ai-sdk.md) or use the
[agent wallet skill](https://github.com/mpprouter/stellar-agent-wallet-skill).

## What is in this repository

The public edition of the router: the payment protocols, catalog, provider
registration and relay, proxy, public ledger, refund queue and receipts,
playground and rate limiting, with their tests.

The hosted instance also includes operator-specific integrations that are not
distributed here. The following are left for you to supply:

| Part | What you need to do |
| --- | --- |
| Refund execution (needed before you take real payments) | The Worker queues, verifies and signs receipts for refunds. The process that holds the pool key and sends the money is yours. It uses the pull API under `/admin/refunds/` (`src/routes/refunds.ts`). |
| Tempo channels | Session routes need a channel opened to each merchant and its state stored under `tempoChannel:{id}` (`src/mpp/channel-store.ts`). Charge routes work without one. |
| Address screening | Your own list in `BLOCKED_ADDRESSES`, or your own `AddressScreen` in `src/screening/`. The repository ships no list. It checks the payer of each paid call and the addresses named in registrations. It does not see the sender of a plain on-chain deposit, and an address added later does not end a playground session that is already open. |
| Alerts | `ALERT_WEBHOOK_URL`, or your own channel in `src/utils/alert.ts`. |
| Catalog | `src/services/mpp-catalog-snapshot.json` is a snapshot of the public catalog; the verified flags describe the hosted instance, not yours. |

## Run it

Requires Node.js 22 or later.

```bash
npm ci --ignore-scripts
npm run typecheck
npm test
npm run build      # wrangler deploy --dry-run, needs no account
```

To deploy your own instance:

1. Start with a separate test Worker: its own name (also in the `SELF` binding), KV
   and D1 ids, secrets and addresses, and `STELLAR_NETWORK = "stellar:testnet"` with
   a testnet RPC URL (and `PLAYGROUND_HORIZON_URL` if you turn the playground on).
   Stellar testnet does not switch Tempo to a testnet: do not configure a funded
   Tempo key while you test.
2. Set your hostnames and contact in `src/site.ts`. Do this before the first deploy: the hostname
   is the realm of every payment challenge.
3. Create a KV namespace and put its id and your addresses in `wrangler.toml`.
4. Usage rows and metrics each need a D1 database. Put the ids in
   `wrangler.toml` and run `npx wrangler d1 migrations apply <name> --remote`
   for each, or delete the two `[[d1_databases]]` blocks.
5. Set the secrets listed at the end of `wrangler.toml`. Use separate keys for
   separate roles, and keep the pool key out of the Worker.
6. For mainnet, run a refund executor, deploy, then make one small paid call and one refund
   before announcing the URL.

You hold the keys and the money. Review the code and test with minimal amounts
first. The software comes with no warranty (see [LICENSE](LICENSE)).

## Endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /health` | Pool addresses and receipt signer |
| `GET /v1/services/catalog`, `/v1/services/search`, `/v1/services/select` | Discovery |
| `POST /v1/services/{service}/{operation}` | Paid call |
| `POST /v1/chat/completions`, `GET /v1/models` | OpenAI-compatible facade |
| `GET /v1/ledger`, `/v1/stats`, `/v1/services/{service}/metrics` | Public records |
| `GET /v1/refunds/{id}` | Refund status and signed receipt |
| `/v1/providers/*` | Self-serve provider registration (off by default) |
| `/v1/playground/*` | Prepaid and channel playgrounds (off by default) |
| `GET /openapi.json`, `/llms.txt`, `/.well-known/x402` | Machine-readable descriptions |

## Documentation

- [Protocol specification](docs/spec/README.md)
- [Pay from a Vercel AI SDK agent](docs/guides/vercel-ai-sdk.md)
- [Playground design](docs/playground.md)
- [Verified services and paid test runs](docs/verified-services.md) of the hosted instance
- [Independent contract audit: summary and scope](audit/README.md)

## Recover an unused Stellar channel balance

The channel funder can recover the remaining balance without the router. This is
the escape hatch if the router is down.

```bash
npm run refund-channel -- status --channel <C...>
npm run refund-channel -- start --channel <C...> --source <identity> --dry-run
# after the waiting period
npm run refund-channel -- claim --channel <C...> --source <identity> --dry-run
```

`--dry-run` prints the Stellar CLI command. Without it, the command is submitted
to mainnet (`--network testnet` for testnet). `start` begins closing the channel:
the router stops serving paid calls on it. `<identity>` is a key name in your
local Stellar CLI; the key never leaves it. The router
requires a waiting period of exactly 100 ledgers (about 8 to 10 minutes), its
window to submit the latest voucher after you start closing.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md). Pull requests are reviewed weekly and
land through the source repository. Report vulnerabilities privately as described
in [SECURITY.md](SECURITY.md).

BSD 2-Clause License.

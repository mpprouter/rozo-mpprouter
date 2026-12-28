# Contributing

Thanks for helping. This repository is the public edition of MPP Router. `main` is
synchronized from a separate source repository, which affects how your change
lands:

1. You open a pull request here.
2. Maintainers review external pull requests once a week.
3. An accepted change is imported into the source repository, with you credited
   as the author of the commit, and tested against the full suite.
4. The next sync publishes it back here. We then close your pull request with a
   link to the synced commit. It is closed rather than merged, because `main` is
   written by the sync only.

## Before you open a pull request

```bash
npm ci --ignore-scripts
npm run typecheck
npm test
npm run build      # wrangler deploy --dry-run, publishes nothing
```

- Keep a change to one topic. For anything large, open an issue first.
- Add a test for a behaviour change. Changes to payment, settlement, refund or
  channel code need a test for the failure case too.
- Never commit keys, tokens, real customer data or production configuration.
  Tests use generated keys.
- By contributing you agree that your work is licensed under the
  [BSD 2-Clause License](LICENSE).

## Where things are

| Path | Content |
| --- | --- |
| `src/index.ts` | Entry point: routes and cron jobs |
| `src/site.ts` | Hostnames, contact and credits of your deployment |
| `src/routes/proxy-core.ts` | The paid proxy: challenge, verify, pay the merchant, settle or refund |
| `src/mpp/` | MPP and x402 payment code, channels, the atomic store |
| `src/services/` | Catalog, provider registration, ledger, metrics |
| `src/playground/` | Prepaid and channel playgrounds |
| `src/refund/` | Refund queue and signed receipts |
| `src/screening/` | Address screening with an operator-supplied list |
| `docs/spec/` | Protocol specification |

`*-core.ts` files are generic. The file of the same name without `-core` binds
the parts of one deployment to it (alert channel, extra CORS headers, extra
OpenAPI paths). Put your own integration there. Code in a `-core` file must not
import a binding file.

Security issues: see [SECURITY.md](SECURITY.md), not a pull request.

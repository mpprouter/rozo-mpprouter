# Security policy

This software moves money. Please report vulnerabilities privately.

**Report through GitHub:** open the repository's *Security* tab and choose
*Report a vulnerability*
(<https://github.com/mpprouter/rozo-mpprouter/security/advisories/new>).
Do not open a public issue or pull request for a vulnerability.

Please include the affected file or endpoint, what an attacker gains, and steps
or a test that reproduces it. Use your own accounts and testnet or minimal
amounts. Do not access other people's data, move funds that are not yours, or
load-test the hosted service.

## Scope

- In scope: the code in this repository, and the same code running on the hosted
  router at `apiserver.mpprouter.dev`.
- The Soroban contracts live in
  [`mpprouter/one-way-channel`](https://github.com/mpprouter/one-way-channel).
  Report contract issues there.
- Out of scope: the third-party APIs in the catalog, and findings that need a
  leaked operator key.

Fixes are made in the source repository, deployed to the hosted router, and then
published here. Only the latest `main` is supported.

See [`audit/`](audit/README.md) for the scope of independent reviews.

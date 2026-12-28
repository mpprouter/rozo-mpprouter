# Security audit index

Entry point for security reviewers.

- Engagement scope and focus areas: [`scope.md`](scope.md).
- Audit target: the Soroban contracts in
  [`mpprouter/one-way-channel`](https://github.com/mpprouter/one-way-channel),
  branch `v1`.
- The off-chain router in this repository is a deferred second engagement. It
  has not been independently audited.
- Independent report: **HackenProof Private Security Audit, final report
  2026-09-11** (audit window 2026-09-02 to 2026-09-08, target commit
  `a2eb837`). 10 findings: 0 critical, 0 high, 1 medium, 3 low, 6 informational,
  all resolved before the final report. `scope.md` was written before the code
  freeze, so the commit it names is older than the audited one.

Automated tooling: CI type-checks, runs the test suite and bundles the Worker on
every pull request.

Never commit service tokens, wallet keys, signed transaction envelopes, or
unpublished vendor reports to this directory.

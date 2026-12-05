# MPP Router × AgentRail & Soroban Swarm Allowance

Bounded multi-agent Stellar USDC payments over MPP Router's `x402 v2` flow (`https://apiserver.mpprouter.dev`), pairing [AgentRail](https://github.com/SorobanAgents/agentrail) scoped-allowance guardrails with [soroban-swarm-allowance](https://github.com/SorobanAgents/soroban-swarm-allowance) delegation trees.

See [`docs/guides/agentrail-swarm.md`](../../docs/guides/agentrail-swarm.md) for architecture and contract details.

## Quickstart

```bash
npm install

# Free — live catalog discovery + 402 decode + delegation & subtree freeze checks ($0.00)
npm run demo:free

# Paid — single guarded call against a verified endpoint (~$0.002 Stellar USDC)
STELLAR_SECRET=S... npm run demo:paid

# Typecheck
npm run typecheck
```

## Guardrails Enforced Before Signing

- **Delegation Tree & Clamped Deadlines:** Parent orchestrators reserve sub-budgets (`subMaxUsd`, `maxPerCallUsd`) for worker agents; child deadlines clamp automatically to parent `validUntilMs`.
- **1-Step Subtree Kill-Switch:** Freezing an ancestor immediately blocks descendant signing (`AncestorFrozen`).
- **Asset & Origin Pinning:** Refuses any `402` challenge pointing outside `apiserver.mpprouter.dev/v1/*` or outside Circle's mainnet Stellar USDC SAC (`CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75`).

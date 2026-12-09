# Bounded Multi-Agent Payments with AgentRail & Soroban Swarm Allowance

Runnable code: [`examples/agentrail-swarm/`](../../examples/agentrail-swarm/).

## Why pair Swarm Allowance with MPP Router?

When a parent orchestrator agent spins up worker agents that pay `402`-gated APIs on MPP Router (`https://apiserver.mpprouter.dev`), a single prompt injection or runaway retry loop shouldn't drain the root treasury:

1. **Pre-sign Guard (`SwarmAllowanceGuard`)**: Enforces hierarchical sub-budgets (`root -> worker`), per-call USD ceilings, clamped deadlines, Circle USDC SAC asset pinning (`CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75`), and same-origin `/v1/*` checks before calling `authorizeEntry`.
2. **Instant Subtree Freeze**: Freezing any parent node immediately halts all descendant payments.
3. **Optional On-Chain Settlement Contracts (Third-Party)**:
   > **Disclaimer:** The `SorobanAgents` contracts listed below are independent third-party contracts and are **not audited or endorsed by MPP Router**. Verify contract IDs and source code independently before mainnet use.
   - [`SorobanAgents/agentrail`](https://github.com/SorobanAgents/agentrail) — Protocol 30 `ScopedAllowance` + MCP server & CLI
   - [`SorobanAgents/soroban-swarm-allowance`](https://github.com/SorobanAgents/soroban-swarm-allowance) — Protocol 30 on-chain delegation tree up to depth 8 (Testnet: `CACOOQDXYS5KW42CEPV4UAYGGBXCJW5RX5UOJ7THDDFV5GIHJR2M56DW`)
   - [`SorobanAgents/soroban-inference-escrow`](https://github.com/SorobanAgents/soroban-inference-escrow) — Native Ed25519 encrypted-delivery verification (`CAYMWEJLIFOOR7JGQLECW7Y4LQRZAE3U2K43PJG4J6DNV4GKOMQUNY7C`)

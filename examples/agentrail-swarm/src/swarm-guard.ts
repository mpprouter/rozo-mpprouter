/**
 * AgentRail + Soroban Swarm Allowance client-side guardrail for MPP Router.
 *
 * Mirrors the on-chain invariants of:
 * - SorobanAgents/agentrail (ScopedAllowance + per-epoch cap enforcement)
 * - SorobanAgents/soroban-swarm-allowance (hierarchical parent -> child sub-budgets,
 *   clamped expiry deadlines, and 1-call subtree freeze kill-switch)
 *
 * Zero framework or network dependencies — runs deterministically before any
 * Soroban auth entry is signed or submitted to MPP Router.
 */

export const MAX_DELEGATION_DEPTH = 8;

export const ALLOWED_ASSETS: Record<string, string> = {
  // Circle USDC on Stellar Mainnet (issuer GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN)
  "stellar:pubnet": "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75",
};

export interface SwarmAgentNode {
  agentId: string;
  parentId: string | null;
  maxUsd: number;
  spentUsd: number;
  delegatedUsd: number;
  maxPerCallUsd: number;
  validUntilMs: number;
  depth: number;
  frozen: boolean;
}

export interface SpendCheckInput {
  agentId: string;
  url: string;
  baseUrl: string;
  network: string;
  asset: string;
  amountUsd: number;
  payTo: string;
  expectPayTo?: string;
  areFeesSponsored?: boolean;
  nowMs?: number;
}

export interface SpendAuditEntry {
  agentId: string;
  url: string;
  amountUsd: number;
  payTo: string;
  timestampIso: string;
  requestId?: string;
  settlementTx?: string;
}

export function isSameOriginV1Url(candidate: string, baseUrl: string): boolean {
  try {
    const a = new URL(candidate);
    const b = new URL(baseUrl);
    return (
      a.protocol === b.protocol &&
      a.host === b.host &&
      a.pathname.startsWith("/v1/")
    );
  } catch {
    return false;
  }
}

export class SwarmAllowanceGuard {
  private readonly nodes: Map<string, SwarmAgentNode> = new Map();
  private readonly ledger: SpendAuditEntry[] = [];

  constructor(root: {
    agentId: string;
    maxUsd: number;
    maxPerCallUsd: number;
    validUntilMs: number;
  }) {
    if (root.maxUsd <= 0 || root.maxPerCallUsd <= 0) {
      throw new Error("Root maxUsd and maxPerCallUsd must be positive");
    }
    this.nodes.set(root.agentId, {
      agentId: root.agentId,
      parentId: null,
      maxUsd: root.maxUsd,
      spentUsd: 0,
      delegatedUsd: 0,
      maxPerCallUsd: root.maxPerCallUsd,
      validUntilMs: root.validUntilMs,
      depth: 0,
      frozen: false,
    });
  }

  public remainingUsd(node: SwarmAgentNode): number {
    return Math.max(0, Number((node.maxUsd - node.spentUsd - node.delegatedUsd).toFixed(7)));
  }

  /**
   * Delegate a strictly bounded slice of parent's remaining budget to a worker sub-agent.
   * Child expiry is clamped to parent's validUntilMs so descendants never outlive ancestors.
   */
  public delegateSubAgent(params: {
    parentId: string;
    childId: string;
    subMaxUsd: number;
    maxPerCallUsd: number;
    requestedValidUntilMs: number;
    nowMs?: number;
  }): SwarmAgentNode {
    const now = params.nowMs ?? Date.now();
    if (this.nodes.has(params.childId)) {
      throw new Error(`NodeAlreadyExists: ${params.childId}`);
    }
    if (params.subMaxUsd <= 0 || params.maxPerCallUsd <= 0) {
      throw new Error("InvalidAmount: delegation caps must be positive");
    }

    const parent = this.nodes.get(params.parentId);
    if (!parent) {
      throw new Error(`NodeNotFound: ${params.parentId}`);
    }
    this.assertNodeAndAncestorsActive(parent, now);

    if (parent.depth + 1 >= MAX_DELEGATION_DEPTH) {
      throw new Error(`MaxDepthExceeded: depth ${parent.depth + 1} >= ${MAX_DELEGATION_DEPTH}`);
    }

    const remaining = this.remainingUsd(parent);
    if (params.subMaxUsd > remaining + 1e-12) {
      throw new Error(`CapExceeded: requested $${params.subMaxUsd} > remaining $${remaining}`);
    }

    const effectiveExpiry = Math.min(params.requestedValidUntilMs, parent.validUntilMs);
    if (effectiveExpiry <= now) {
      throw new Error("InvalidExpiry: effective deadline is already in the past");
    }

    parent.delegatedUsd = Number((parent.delegatedUsd + params.subMaxUsd).toFixed(7));

    const child: SwarmAgentNode = {
      agentId: params.childId,
      parentId: parent.agentId,
      maxUsd: params.subMaxUsd,
      spentUsd: 0,
      delegatedUsd: 0,
      maxPerCallUsd: Math.min(params.maxPerCallUsd, params.subMaxUsd),
      validUntilMs: effectiveExpiry,
      depth: parent.depth + 1,
      frozen: false,
    };
    this.nodes.set(child.agentId, child);
    return { ...child };
  }

  /**
   * Pre-signing check executed before constructing any Soroban authorization entry.
   */
  public assertCanPay(input: SpendCheckInput): void {
    const now = input.nowMs ?? Date.now();
    if (!isSameOriginV1Url(input.url, input.baseUrl)) {
      throw new Error(`UntrustedTargetUrl: ${input.url} does not match ${input.baseUrl}/v1/*`);
    }
    if (input.areFeesSponsored === false) {
      throw new Error("UnsupportedFeePolicy: expected sponsored Stellar x402 fees");
    }

    const pinnedAsset = ALLOWED_ASSETS[input.network];
    if (!pinnedAsset || input.asset !== pinnedAsset) {
      throw new Error(`UntrustedAsset: ${input.asset} is not pinned for ${input.network}`);
    }
    if (input.expectPayTo && input.payTo !== input.expectPayTo) {
      throw new Error(`UnexpectedPayTo: ${input.payTo} !== ${input.expectPayTo}`);
    }
    if (input.amountUsd <= 0) {
      throw new Error("InvalidAmount: payment amount must be positive");
    }

    const node = this.nodes.get(input.agentId);
    if (!node) {
      throw new Error(`NodeNotFound: ${input.agentId}`);
    }
    this.assertNodeAndAncestorsActive(node, now);

    if (input.amountUsd > node.maxPerCallUsd + 1e-12) {
      throw new Error(
        `PerCallCeilingExceeded: $${input.amountUsd} > $${node.maxPerCallUsd} for ${input.agentId}`,
      );
    }
    const remaining = this.remainingUsd(node);
    if (input.amountUsd > remaining + 1e-12) {
      throw new Error(
        `CapExceeded: $${input.amountUsd} > remaining $${remaining} for ${input.agentId}`,
      );
    }
  }

  /**
   * Deduct spent amount (CEI style before submitting signed payment) and record receipt metadata.
   */
  public reserveSpend(input: SpendCheckInput): void {
    this.assertCanPay(input);
    const node = this.nodes.get(input.agentId)!;
    node.spentUsd = Number((node.spentUsd + input.amountUsd).toFixed(7));
    this.ledger.push({
      agentId: input.agentId,
      url: input.url,
      amountUsd: input.amountUsd,
      payTo: input.payTo,
      timestampIso: new Date(input.nowMs ?? Date.now()).toISOString(),
    });
  }

  public attachReceipt(requestId?: string, settlementTx?: string): void {
    const last = this.ledger[this.ledger.length - 1];
    if (!last) return;
    if (requestId) last.requestId = requestId;
    if (settlementTx) last.settlementTx = settlementTx;
  }

  /**
   * Instant subtree kill-switch: freezes `targetAgentId` so it and all descendants
   * fail `assertCanPay` on every subsequent call.
   */
  public freezeSubtree(targetAgentId: string): void {
    const node = this.nodes.get(targetAgentId);
    if (!node) {
      throw new Error(`NodeNotFound: ${targetAgentId}`);
    }
    node.frozen = true;
  }

  public getNode(agentId: string): SwarmAgentNode | undefined {
    const node = this.nodes.get(agentId);
    return node ? { ...node } : undefined;
  }

  public getLedger(): readonly SpendAuditEntry[] {
    return [...this.ledger];
  }

  private assertNodeAndAncestorsActive(node: SwarmAgentNode, nowMs: number): void {
    let curr: SwarmAgentNode | undefined = node;
    let hops = 0;
    while (curr) {
      if (hops >= MAX_DELEGATION_DEPTH) {
        throw new Error("MaxDepthExceeded");
      }
      if (curr.frozen) {
        throw new Error(hops === 0 ? `NodeFrozen: ${curr.agentId}` : `AncestorFrozen: ${curr.agentId}`);
      }
      if (nowMs > curr.validUntilMs) {
        throw new Error(hops === 0 ? `NodeExpired: ${curr.agentId}` : `AncestorExpired: ${curr.agentId}`);
      }
      curr = curr.parentId ? this.nodes.get(curr.parentId) : undefined;
      hops += 1;
    }
  }
}

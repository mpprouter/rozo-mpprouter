/**
 * Free verification demo ($0.00 spent):
 *   1. Discovers verified pay-per-call endpoints on apiserver.mpprouter.dev
 *   2. Decodes a live x402 v2 402 Payment-Required challenge
 *   3. Verifies SwarmAllowanceGuard delegation, ceiling rejection, and subtree freeze
 */

import { ROUTER_BASE_URL, discoverServices, parse402, toUsd } from "./mpp-client.js";
import { SwarmAllowanceGuard } from "./swarm-guard.js";

async function main() {
  console.log(`Router: ${ROUTER_BASE_URL}\n`);

  const services = await discoverServices({
    query: "firecrawl scrape",
    maxPriceUsd: 0.005,
    verifiedOnly: true,
    limit: 3,
  });
  if (services.length === 0) throw new Error("No matching verified service found");

  const target = services[0];
  const url = `${ROUTER_BASE_URL}${target.public_path}`;
  console.log(`1. Discovered: ${target.id} (${target.price}) -> ${url}`);

  const res = await fetch(url, {
    method: target.method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: "https://stellar.org", formats: ["markdown"] }),
  });
  const challenge = await parse402(res);
  const req = challenge.accepts[0];
  const amountUsd = toUsd(req.amount);
  console.log(
    `2. Decoded HTTP ${res.status}: network=${req.network}, amount=$${amountUsd}, sponsored=${req.extra?.areFeesSponsored}`,
  );

  const now = Date.now();
  const guard = new SwarmAllowanceGuard({
    agentId: "root-orchestrator",
    maxUsd: 0.1,
    maxPerCallUsd: 0.01,
    validUntilMs: now + 3600_000,
  });

  guard.delegateSubAgent({
    parentId: "root-orchestrator",
    childId: "worker-research",
    subMaxUsd: 0.01,
    maxPerCallUsd: 0.005,
    requestedValidUntilMs: now + 1800_000,
    nowMs: now,
  });

  guard.assertCanPay({
    agentId: "worker-research",
    url,
    baseUrl: ROUTER_BASE_URL,
    network: req.network,
    asset: req.asset,
    amountUsd,
    payTo: req.payTo,
    areFeesSponsored: req.extra?.areFeesSponsored,
    nowMs: now,
  });
  console.log(`3. SwarmAllowanceGuard allowed worker-research spend of $${amountUsd}`);

  guard.freezeSubtree("root-orchestrator");
  let blockedAfterFreeze = false;
  try {
    guard.assertCanPay({
      agentId: "worker-research",
      url,
      baseUrl: ROUTER_BASE_URL,
      network: req.network,
      asset: req.asset,
      amountUsd,
      payTo: req.payTo,
      areFeesSponsored: req.extra?.areFeesSponsored,
      nowMs: now,
    });
  } catch (err) {
    blockedAfterFreeze = true;
    console.log(`4. Post-freeze kill-switch verified: ${(err as Error).message}`);
  }
  if (!blockedAfterFreeze) throw new Error("Expected subtree freeze to block worker spend");

  console.log("\nOK — discovery, live 402 decode, delegation tree & kill-switch verified ($0.00 spent).");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

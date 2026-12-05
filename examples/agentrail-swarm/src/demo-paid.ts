/**
 * Live paid call wrapped by AgentRail SwarmAllowanceGuard (~$0.002 Stellar USDC).
 *
 *   STELLAR_SECRET=S... npm run demo:paid
 */

import { ROUTER_BASE_URL, discoverServices, payWithSwarmGuard } from "./mpp-client.js";
import { SwarmAllowanceGuard } from "./swarm-guard.js";

async function main() {
  const stellarSecret = process.env.STELLAR_SECRET;
  if (!stellarSecret) {
    throw new Error("Set STELLAR_SECRET=S... (Stellar mainnet wallet with USDC) before running demo:paid");
  }

  const services = await discoverServices({
    query: "firecrawl scrape",
    maxPriceUsd: 0.005,
    verifiedOnly: true,
    limit: 3,
  });
  if (services.length === 0) throw new Error("No matching verified service found");

  const target = services[0];
  const url = `${ROUTER_BASE_URL}${target.public_path}`;
  const now = Date.now();

  const guard = new SwarmAllowanceGuard({
    agentId: "root-orchestrator",
    maxUsd: 0.05,
    maxPerCallUsd: 0.005,
    validUntilMs: now + 3600_000,
  });
  guard.delegateSubAgent({
    parentId: "root-orchestrator",
    childId: "worker-scraper",
    subMaxUsd: 0.01,
    maxPerCallUsd: 0.005,
    requestedValidUntilMs: now + 1800_000,
    nowMs: now,
  });

  console.log(`Calling ${target.id} (${target.price}) under worker-scraper cap...`);
  const result = await payWithSwarmGuard({
    guard,
    agentId: "worker-scraper",
    url,
    method: target.method,
    body: { url: "https://stellar.org", formats: ["markdown"] },
    stellarSecret,
  });

  console.log({
    status: result.status,
    paidUsd: result.paidUsd,
    settlement: result.settlement,
    requestId: result.requestId,
    settlementTx: result.settlementTx,
    workerRemainingUsd: guard.remainingUsd(guard.getNode("worker-scraper")!),
  });
  console.log("Response preview:", JSON.stringify(result.data).slice(0, 240));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

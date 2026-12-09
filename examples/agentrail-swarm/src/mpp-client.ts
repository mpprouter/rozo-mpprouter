/**
 * MPP Router x402 v2 client wrapped by AgentRail SwarmAllowanceGuard.
 *
 * Uses @stellar/stellar-sdk to sign a sponsored Soroban SAC USDC transfer
 * auth entry only after SwarmAllowanceGuard verifies asset pinning, origin,
 * delegation expiry, ancestor freeze state, and per-call / subtree caps.
 */

import {
  Account,
  Address,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  authorizeEntry,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { SwarmAllowanceGuard } from "./swarm-guard.js";

export const ROUTER_BASE_URL =
  process.env.MPP_ROUTER_URL ?? "https://apiserver.mpprouter.dev";

const DEFAULT_RPC_URL =
  process.env.STELLAR_RPC_URL ?? "https://mainnet.sorobanrpc.com";

const ALL_ZEROS_PUBKEY =
  "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

const CONSERVATIVE_LEDGER_CLOSE_SECONDS = 6;

export interface CatalogService {
  id: string;
  name: string;
  description: string;
  public_path: string;
  method: string;
  price: string;
  status: string;
  charge_rozo_verified?: boolean | null;
  categories?: string[];
}

export interface PaymentRequirements {
  scheme: "exact";
  network: "stellar:pubnet" | "stellar:testnet";
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: { areFeesSponsored?: boolean };
}

export interface Challenge {
  x402Version: number;
  accepts: PaymentRequirements[];
}

export interface GuardedCallResult {
  status: number;
  data: unknown;
  paidUsd: number;
  settlement?: "settled" | "failed" | "not-settled";
  settlementTx?: string;
  requestId?: string;
  payTo?: string;
  receipt?: string;
}

export function priceUsd(service: CatalogService): number | null {
  const m = /^\$([0-9]*\.?[0-9]+)\s*\/\s*request$/.exec((service.price ?? "").trim());
  return m ? Number(m[1]) : null;
}

export function toUsd(amountBaseUnits: string, decimals = 7): number {
  return Number(amountBaseUnits) / 10 ** decimals;
}

export async function discoverServices(opts: {
  query: string;
  maxPriceUsd?: number;
  limit?: number;
  verifiedOnly?: boolean;
  baseUrl?: string;
}): Promise<CatalogService[]> {
  const baseUrl = opts.baseUrl ?? ROUTER_BASE_URL;
  const res = await fetch(`${baseUrl}/services`);
  if (!res.ok) {
    throw new Error(`Catalog fetch failed: HTTP ${res.status}`);
  }
  const catalog = (await res.json()) as { services: CatalogService[] };
  const terms = opts.query.toLowerCase().split(/\s+/).filter(Boolean);

  return catalog.services
    .filter((s) => s.status !== "unavailable")
    .filter((s) => !opts.verifiedOnly || s.charge_rozo_verified === true)
    .filter((s) => {
      if (opts.maxPriceUsd === undefined) return true;
      const p = priceUsd(s);
      return p !== null && p <= opts.maxPriceUsd;
    })
    .map((s) => {
      const hay = [s.id, s.name, s.description, ...(s.categories ?? [])]
        .join(" ")
        .toLowerCase();
      return { s, score: terms.filter((t) => hay.includes(t)).length };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || (priceUsd(a.s) ?? 1) - (priceUsd(b.s) ?? 1))
    .slice(0, opts.limit ?? 5)
    .map((x) => x.s);
}

export async function parse402(res: Response): Promise<Challenge> {
  const header = res.headers.get("payment-required");
  if (header) {
    return JSON.parse(Buffer.from(header, "base64").toString("utf8")) as Challenge;
  }
  const body = (await res.clone().json()) as Partial<Challenge>;
  if (body?.accepts?.length) return body as Challenge;
  throw new Error("402 response carried no x402 challenge");
}

async function signSacTransfer(
  secret: string,
  req: PaymentRequirements,
  rpcUrl: string,
): Promise<string> {
  const keypair = Keypair.fromSecret(secret);
  const networkPassphrase =
    req.network === "stellar:pubnet" ? Networks.PUBLIC : Networks.TESTNET;
  const server = new rpc.Server(rpcUrl, { allowHttp: false });
  const signerPubkey = keypair.publicKey();

  const op = new Contract(req.asset).call(
    "transfer",
    nativeToScVal(Address.fromString(signerPubkey), { type: "address" }),
    nativeToScVal(Address.fromString(req.payTo), { type: "address" }),
    nativeToScVal(BigInt(req.amount), { type: "i128" }),
  );

  const builtTx = new TransactionBuilder(new Account(ALL_ZEROS_PUBKEY, "0"), {
    fee: "0",
    networkPassphrase,
  })
    .addOperation(op)
    .setTimeout(req.maxTimeoutSeconds)
    .build();

  const sim = await server.simulateTransaction(builtTx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`Simulation failed: ${sim.error}`);
  }
  if (!sim.result?.auth) {
    throw new Error("Simulation returned no auth entries");
  }

  const validUntilLedger =
    sim.latestLedger +
    Math.ceil(req.maxTimeoutSeconds / CONSERVATIVE_LEDGER_CLOSE_SECONDS);

  const signedAuth = await Promise.all(
    sim.result.auth.map((entry: xdr.SorobanAuthorizationEntry) =>
      authorizeEntry(entry, keypair, validUntilLedger, networkPassphrase),
    ),
  );

  const envelope = rpc.assembleTransaction(builtTx, sim).build().toEnvelope();
  envelope.v1().tx().operations()[0].body().invokeHostFunctionOp().auth(signedAuth);

  return envelope.toXDR("base64");
}

export async function payWithSwarmGuard(opts: {
  guard: SwarmAllowanceGuard;
  agentId: string;
  url: string;
  method?: string;
  body?: unknown;
  stellarSecret: string;
  expectPayTo?: string;
  baseUrl?: string;
  rpcUrl?: string;
}): Promise<GuardedCallResult> {
  const baseUrl = opts.baseUrl ?? ROUTER_BASE_URL;
  const method = opts.method ?? "POST";
  const init: RequestInit = {
    method,
    headers: { "content-type": "application/json" },
    body: method === "GET" ? undefined : JSON.stringify(opts.body ?? {}),
  };

  const first = await fetch(opts.url, init);
  if (first.status !== 402) {
    return {
      status: first.status,
      data: await readBody(first),
      paidUsd: 0,
      requestId: first.headers.get("x-request-id") ?? undefined,
    };
  }

  const challenge = await parse402(first);
  const requirement = challenge.accepts.find(
    (a) => a.scheme === "exact" && a.network.startsWith("stellar:"),
  );
  if (!requirement) {
    throw new Error("No Stellar `exact` payment option in 402 challenge");
  }

  const amountUsd = toUsd(requirement.amount);

  // Enforce hierarchical SwarmAllowanceGuard invariants BEFORE signing.
  opts.guard.reserveSpend({
    agentId: opts.agentId,
    url: opts.url,
    baseUrl,
    network: requirement.network,
    asset: requirement.asset,
    amountUsd,
    payTo: requirement.payTo,
    expectPayTo: opts.expectPayTo,
    areFeesSponsored: requirement.extra?.areFeesSponsored,
  });

  const transactionXdr = await signSacTransfer(
    opts.stellarSecret,
    requirement,
    opts.rpcUrl ?? DEFAULT_RPC_URL,
  );

  const payload =
    challenge.x402Version >= 2
      ? {
          x402Version: challenge.x402Version,
          accepted: requirement,
          payload: { transaction: transactionXdr },
        }
      : {
          x402Version: challenge.x402Version,
          scheme: "exact" as const,
          network: requirement.network,
          payload: { transaction: transactionXdr },
        };

  const paid = await fetch(opts.url, {
    ...init,
    headers: {
      ...(init.headers as Record<string, string>),
      "Payment-Signature": Buffer.from(JSON.stringify(payload), "utf8").toString("base64"),
    },
  });

  const settleStatus = paid.headers.get("x-payment-settle-status");
  const requestId = paid.headers.get("x-request-id") ?? undefined;
  const settlementTx = paid.headers.get("x-payment-tx") ?? undefined;
  const is2xx = paid.status >= 200 && paid.status < 300;
  const settled =
    settleStatus === "settled" || (settleStatus !== "failed" && is2xx);

  opts.guard.attachReceipt(requestId, settlementTx);

  return {
    status: paid.status,
    data: await readBody(paid),
    paidUsd: settled ? amountUsd : 0,
    settlement:
      settleStatus === "failed"
        ? "failed"
        : settled
          ? "settled"
          : "not-settled",
    settlementTx,
    requestId,
    payTo: requirement.payTo,
    receipt: paid.headers.get("payment-receipt") ?? undefined,
  };
}

async function readBody(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

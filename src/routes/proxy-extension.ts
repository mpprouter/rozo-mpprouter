/**
 * What an entry point must supply to build the paid proxy
 * (createProxyHandler in proxy-core.ts). Every field is required, so leaving
 * one out does not compile; pass `bridge: null` to state that there is none.
 */
import type { RefundReason } from '../refund/refund'
import type { RouterEnv } from '../router-env'
import type { AlertSink } from '../utils/alert-sink'

/** Outcome of paying (or trying to pay) the merchant for one call. */
export type MerchantPayResult =
  | {
      kind: 'ok'
      body: string
      contentType: string
      merchantResponse: Response
      /** HTTP status from merchant — 200 for sync, 202 for async jobs */
      merchantStatus: number
      /** Wall-clock ms for the actual upstream call. Order-ledger use only. */
      latencyMs?: number
    }
  | {
      kind: 'error'
      response: Response
      refundReason?: RefundReason
      /**
       * HTTP status the merchant actually returned, when it returned one at
       * all. Absent for transport failures/throws, where no upstream status
       * exists. Kept separate from `response.status` (always the router's own
       * 502/503) so the order ledger records what the upstream said, not what
       * we told the caller.
       */
      merchantStatus?: number
      /** Wall-clock ms for the upstream call. Order-ledger use only. */
      latencyMs?: number
      /**
       * True when the failure is OURS (or the agent's setup), not the
       * provider's — a session channel that was never installed, say. It
       * cannot be inferred from `refundReason`, which reuses `upstream_5xx`
       * for this case and is therefore indistinguishable from a real
       * provider 5xx. Without this flag the provider is penalised in its
       * published success rate for a fault it had no part in.
       */
      routerSideFailure?: boolean
    }

export interface BridgeRoute {
  service?: string
  operation?: string
  upstreamHost?: string
  upstreamPath?: string
}

export interface BridgePayRequest {
  env: RouterEnv
  merchantUrl: string
  method: string
  /** The caller's headers after the proxy's forwarding allowlist. */
  headers: Headers
  requestBody: string | undefined
}

/**
 * A route the buyer pays as usual (Stellar / x402) but that the operator
 * settles with its own backend instead of a Tempo payment.
 */
export interface OperatorBridge {
  matches(route: BridgeRoute): boolean
  /** Whether `pay` may be used; without it the route follows the normal path. */
  holdsCredential(env: RouterEnv): boolean
  /**
   * The price, when the upstream answered 402 without a WWW-Authenticate
   * header. Runs before any challenge is issued: a returned Response is sent
   * as is and nobody is charged. `amount` is in base units (6 decimals).
   */
  quote(env: RouterEnv, requestBody: string | undefined, upstream402: Response): Promise<{ amount: string } | { response: Response }>
  /**
   * Settle after the buyer's payment was verified. An error result goes
   * through the proxy's normal refund path. Any check that must refuse before
   * the upstream call belongs at the top of this method.
   */
  pay(req: BridgePayRequest): Promise<MerchantPayResult>
}

export interface ProxyExtension {
  alerts: AlertSink
  bridge: OperatorBridge | null
}

export type ProxyHandler = (request: Request, env: RouterEnv, ctx: ExecutionContext) => Promise<Response>

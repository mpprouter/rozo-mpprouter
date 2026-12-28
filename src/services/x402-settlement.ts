/** x402 settlement with this deployment's alert channel (utils/alert.ts). */
import type { Env } from '../index'
import { routerAlertSink } from '../utils/router-alert-sink'
import { resolveOpenX402Settlements as resolveOpen, settleAndRecordX402 as settleAndRecord, type ResolverDeps, type SettleAndRecordParams } from './x402-settlement-core'

export * from './x402-settlement-core'

export function settleAndRecordX402(p: Omit<SettleAndRecordParams, 'alerts'>): ReturnType<typeof settleAndRecord> {
  return settleAndRecord({ ...p, alerts: routerAlertSink })
}

export function resolveOpenX402Settlements(env: Env, deps: Omit<ResolverDeps, 'alerts'> = {}): Promise<void> {
  return resolveOpen(env, { ...deps, alerts: routerAlertSink })
}

// On-chain proof that the funder wallet paid a Coinbase invoice: a Base USDC
// Transfer from `from` of exactly `amountAtomic` in [startMs, startMs + windowMs].
// Read-only (eth_getBlockByNumber / eth_getLogs).
// Returns true only for exactly one such transfer; false otherwise, or null
// when no RPC gave a complete answer (unknown, never "no").
//
// Block range: located by block timestamp (gallop back from the head, then
// bisect), never from an assumed block interval. Base produced 2 s blocks when
// this was first written and 0.2 s blocks by 2026-11 (order 4de56fc1: the old
// 2 s estimate scanned the wrong range and never found the transfer).

import { FALLBACK_BASE_RPCS, redactRpcUrl } from './base-usdc-balance'

const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
// eth_getLogs block span per request; public Base RPCs reject large ranges.
export const LOGS_CHUNK_BLOCKS = 1000
// Refuse to scan more than this many blocks in one proof (a bad timestamp
// search must not turn into hundreds of log requests).
const MAX_SCAN_BLOCKS = 50_000
// Cap on block-header reads per timestamp search (gallop + bisect).
export const BLOCK_SEARCH_MAX_STEPS = 64
// First backward gallop step from the head, in blocks.
const GALLOP_START_BLOCKS = 256

async function rpc(url: string, method: string, params: unknown[]): Promise<any> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const json = (await res.json()) as { result?: unknown; error?: unknown }
  if (json.error || json.result === undefined || json.result === null) throw new Error('rpc error')
  return json.result
}

const hex = (n: number) => '0x' + n.toString(16)

function blockTimestampReader(url: string, memo: Map<number, number>) {
  let reads = 0
  return async (n: number): Promise<number> => {
    const hit = memo.get(n)
    if (hit !== undefined) return hit
    if (++reads > BLOCK_SEARCH_MAX_STEPS * 2) throw new Error('block search step cap')
    const blk = await rpc(url, 'eth_getBlockByNumber', [hex(n), false])
    const ts = Number(blk.timestamp)
    if (!Number.isFinite(ts)) throw new Error('bad block timestamp')
    memo.set(n, ts)
    return ts
  }
}

/**
 * Last block whose timestamp is <= targetSec, searching in [floorBlock, headNum].
 * Returns floorBlock - 1 when even floorBlock is later than targetSec.
 * Timestamps are non-decreasing (several 0.2 s blocks share one second).
 */
export async function lastBlockAtOrBefore(
  tsOf: (n: number) => Promise<number>,
  targetSec: number,
  headNum: number,
  floorBlock = 0,
): Promise<number> {
  if ((await tsOf(headNum)) <= targetSec) return headNum
  // Invariant: ts(hi) > targetSec. Gallop back until ts(lo) <= targetSec.
  let hi = headNum
  let step = GALLOP_START_BLOCKS
  let lo = Math.max(floorBlock, hi - step)
  let steps = 0
  while ((await tsOf(lo)) > targetSec) {
    if (lo === floorBlock) return floorBlock - 1
    if (++steps > BLOCK_SEARCH_MAX_STEPS) throw new Error('block search step cap')
    hi = lo
    step *= 4
    lo = Math.max(floorBlock, hi - step)
  }
  // ts(lo) <= targetSec < ts(hi)
  while (hi - lo > 1) {
    if (++steps > BLOCK_SEARCH_MAX_STEPS) throw new Error('block search step cap')
    const mid = lo + Math.floor((hi - lo) / 2)
    if ((await tsOf(mid)) <= targetSec) lo = mid
    else hi = mid
  }
  return lo
}

export async function funderTransferExists(
  from: string,
  amountAtomic: bigint,
  startMs: number,
  windowMs: number,
  primaryRpcUrl?: string,
): Promise<boolean | null> {
  if (!(windowMs >= 0)) return false
  const candidates = primaryRpcUrl ? [primaryRpcUrl, ...FALLBACK_BASE_RPCS] : FALLBACK_BASE_RPCS
  const fromTopic = '0x' + from.toLowerCase().replace(/^0x/, '').padStart(64, '0')
  const endMs = startMs + windowMs
  // Block timestamps have 1 s resolution: a block stamped in the gate's second
  // may hold a transfer sent after the gate.
  const startSec = Math.floor(startMs / 1000)
  const endSec = Math.floor(endMs / 1000)
  for (const url of candidates) {
    try {
      const head = await rpc(url, 'eth_getBlockByNumber', ['latest', false])
      const headNum = Number(head.number)
      const headSec = Number(head.timestamp)
      if (!Number.isFinite(headNum) || !Number.isFinite(headSec)) throw new Error('bad head')
      // The window has not fully elapsed on chain (or this node lags): a second
      // matching transfer could still land, so "exactly one" is not provable yet.
      if (headSec < endSec) throw new Error('head before window end')
      const memo = new Map<number, number>([[headNum, headSec]])
      const tsOf = blockTimestampReader(url, memo)
      // First block that can be stamped >= startSec.
      const startBlock = (await lastBlockAtOrBefore(tsOf, startSec - 1, headNum)) + 1
      const endBlock = await lastBlockAtOrBefore(tsOf, endSec, headNum, startBlock)
      if (endBlock < startBlock) return false
      if (endBlock - startBlock + 1 > MAX_SCAN_BLOCKS) throw new Error('scan range too large')
      // Exactly one match: two same-amount transfers in the window cannot be
      // told apart (shared funder, same-priced invoices), so treat as no proof.
      let matches = 0
      for (let lo = startBlock; lo <= endBlock; lo += LOGS_CHUNK_BLOCKS) {
        const hi = Math.min(endBlock, lo + LOGS_CHUNK_BLOCKS - 1)
        const logs = (await rpc(url, 'eth_getLogs', [
          { address: BASE_USDC, fromBlock: hex(lo), toBlock: hex(hi), topics: [TRANSFER_TOPIC, fromTopic] },
        ])) as Array<{ data: string; blockNumber: string }>
        if (!Array.isArray(logs)) throw new Error('bad logs')
        for (const l of logs) {
          if (BigInt(l.data) !== amountAtomic) continue
          // Re-check each match's real block time against the window.
          const t = (await tsOf(Number(l.blockNumber))) * 1000
          if (t >= startSec * 1000 && t <= endMs) matches++
        }
      }
      return matches === 1
    } catch (e) {
      console.warn(`[funder-transfer] ${redactRpcUrl(url)} failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return null
}

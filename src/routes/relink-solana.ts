/**
 * Relink guard, Solana leg: did an expired Solana order's deposit address
 * ever receive anything?
 *
 * rozo-intents-api's tx-match scan only reads EVM deposit addresses, so for an
 * order whose pay-in leg is Solana (chain 900) it answers `unsupported_chain`.
 * This module gives the relink guard a positive, chain-appropriate answer
 * instead, read-only, from public chain data.
 *
 * Facts it relies on (rozo-intents-api, origin/main 2026-12-01):
 *  - A Solana order's deposit address is a pool owner pubkey from
 *    solana_intent_pool, assigned to ONE order (assign_sol_pool_address) and
 *    never handed out again: rows only become 'available' from 'building'
 *    (mark_sol_pool_built), every release / expiry path retires them.
 *  - The caller-view row exposes it as source.receiverAddress
 *    (shared/database.ts, source_receiver_address), with no memo. A hub-memo
 *    order (intent solana_hub_memo, or the pool-exhausted fallback) carries a
 *    receiverMemo and a SHARED hub address: it cannot be checked here.
 *  - The build tx (fee payer pays) creates the owner's standard USDC and USDT
 *    associated token accounts; customers pay USDC / USDT into those, native
 *    SOL straight to the owner. Paid funds are swept to the hub by the owner,
 *    and ATAs are closed (rent to the fee payer) after the late window.
 *
 * So an untouched address shows only our own build (and possibly close)
 * transactions, none of which ever increases the owner's lamports or any token
 * balance it owns. The check: read the signatures of the owner, its USDC and
 * USDT ATAs and any other token account it owns, read every one of those
 * transactions, and require that none credited the owner (lamports) or a token
 * account owned by it, plus zero current balances. Anything else is not
 * "nothing received":
 *  - evidence of an inbound credit or a non-zero balance -> 'funds_found';
 *  - an RPC error, timeout, rate limit, unexpected shape, a busy address
 *    (signature cap reached), a token account we did not read, or a hub-memo /
 *    malformed row -> 'unverifiable'.
 * Never throws, never writes.
 */
import { address, getAddressEncoder, getProgramDerivedAddress } from '@solana/kit'

export const SOLANA_CHAIN_ID = '900'
export const SOLANA_PUBLIC_RPC = 'https://api.mainnet-beta.solana.com'

const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB'
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'

/** An address with this many signatures (or more) is not a fresh pool address. */
export const SOLANA_SIG_LIMIT = 10
/** Total transactions read per order; more means "cannot prove". */
export const SOLANA_TX_LIMIT = 12
/** Extra (non USDC / USDT ATA) token accounts we are willing to read. */
const EXTRA_TOKEN_ACCOUNT_LIMIT = 3
/** Whole-check budget; every RPC call shares it. */
const SOLANA_CHECK_TIMEOUT_MS = 8_000

const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/
const UINT_RE = /^\d{1,30}$/

export type SolanaLegCheck =
  | { kind: 'unfunded' }
  | { kind: 'funds_found'; evidence: string }
  | { kind: 'unverifiable'; why: string }

class Unverifiable extends Error {}

/** True when the row's current pay-in leg is Solana. */
export function isSolanaLegRow(row: any): boolean {
  return String(row?.source?.chainId ?? row?.source_chain_id ?? '') === SOLANA_CHAIN_ID
}

/**
 * The per-order Solana deposit address of a row, or null when the row does
 * not carry one we can check (missing, malformed, or a shared hub + memo).
 */
export function solanaDepositAddressOf(row: any): string | null {
  const src = row?.source ?? {}
  const memo = src.receiverMemo ?? row?.source_receiver_memo ?? null
  if (memo !== null && memo !== undefined && memo !== '') return null
  const owner = src.receiverAddress ?? row?.source_receiver_address ?? null
  if (typeof owner !== 'string' || !BASE58_RE.test(owner)) return null
  return owner
}

async function ataOf(owner: string, mint: string): Promise<string> {
  const enc = getAddressEncoder()
  const [pda] = await getProgramDerivedAddress({
    programAddress: address(ATA_PROGRAM),
    seeds: [enc.encode(address(owner)), enc.encode(address(TOKEN_PROGRAM)), enc.encode(address(mint))],
  })
  return pda
}

function rpcClient(url: string, signal: AbortSignal) {
  let id = 0
  return async (method: string, params: unknown[]): Promise<any> => {
    let resp: Response
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
        signal,
      })
    } catch {
      throw new Unverifiable(`${method}: network`)
    }
    if (resp.status !== 200) throw new Unverifiable(`${method}: http ${resp.status}`)
    const body: any = await resp.json().catch(() => null)
    if (!body || typeof body !== 'object' || body.error || !('result' in body)) {
      throw new Unverifiable(`${method}: bad response`)
    }
    return body.result
  }
}

type Rpc = ReturnType<typeof rpcClient>

async function signaturesOf(rpc: Rpc, addr: string): Promise<string[]> {
  const res = await rpc('getSignaturesForAddress', [addr, { limit: SOLANA_SIG_LIMIT, commitment: 'confirmed' }])
  if (!Array.isArray(res)) throw new Unverifiable('getSignaturesForAddress: shape')
  if (res.length >= SOLANA_SIG_LIMIT) throw new Unverifiable('busy address')
  return res.map((s: any) => {
    if (typeof s?.signature !== 'string' || !s.signature) throw new Unverifiable('signature: shape')
    return s.signature
  })
}

function accountKeyAt(keys: any[], i: number): string | null {
  const k = keys[i]
  if (typeof k === 'string') return k
  if (k && typeof k.pubkey === 'string') return k.pubkey
  return null
}

/**
 * Inbound credit to `owner` in one jsonParsed transaction: lamports to the
 * owner, or an increase on any token account the owner owns. Returns the
 * evidence string, or null. Throws Unverifiable on an unexpected shape, or
 * when the tx touches an owner token account outside `known`.
 */
export function inboundCreditIn(tx: any, owner: string, known: ReadonlySet<string>): string | null {
  const meta = tx?.meta
  const keys = tx?.transaction?.message?.accountKeys
  if (!meta || !Array.isArray(keys)) throw new Unverifiable('tx: shape')
  const pre = meta.preBalances
  const post = meta.postBalances
  if (!Array.isArray(pre) || !Array.isArray(post) || pre.length !== keys.length || post.length !== keys.length) {
    throw new Unverifiable('tx: balances shape')
  }
  for (let i = 0; i < keys.length; i++) {
    const k = accountKeyAt(keys, i)
    if (k === null) throw new Unverifiable('tx: key shape')
    if (k !== owner) continue
    if (typeof pre[i] !== 'number' || typeof post[i] !== 'number') throw new Unverifiable('tx: lamports shape')
    if (post[i] > pre[i]) return `lamports+${post[i] - pre[i]}`
  }
  const preTok = meta.preTokenBalances ?? []
  const postTok = meta.postTokenBalances ?? []
  if (!Array.isArray(preTok) || !Array.isArray(postTok)) throw new Unverifiable('tx: token balances shape')
  const amountOf = (b: any): bigint => {
    const a = b?.uiTokenAmount?.amount
    if (typeof a !== 'string' || !UINT_RE.test(a)) throw new Unverifiable('tx: token amount shape')
    return BigInt(a)
  }
  const before = new Map<number, bigint>()
  for (const b of preTok) {
    if (!Number.isInteger(b?.accountIndex)) throw new Unverifiable('tx: token index shape')
    before.set(b.accountIndex, amountOf(b))
  }
  for (const b of postTok) {
    if (!Number.isInteger(b?.accountIndex)) throw new Unverifiable('tx: token index shape')
    const acct = accountKeyAt(keys, b.accountIndex)
    if (acct === null) throw new Unverifiable('tx: token account shape')
    const ownedByOwner = b?.owner === owner || known.has(acct)
    if (!ownedByOwner) continue
    const delta = amountOf(b) - (before.get(b.accountIndex) ?? 0n)
    if (delta > 0n) return `token+${delta} ${String(b?.mint ?? '?')}`
    if (!known.has(acct)) throw new Unverifiable('tx: unread owner token account')
  }
  return null
}

/**
 * Positive evidence that a per-order Solana deposit address never received
 * anything. Never throws. `rpcUrl` defaults to the public mainnet RPC.
 */
export async function checkSolanaDepositUnfunded(owner: string, rpcUrl?: string): Promise<SolanaLegCheck> {
  try {
    if (!BASE58_RE.test(owner)) return { kind: 'unverifiable', why: 'bad address' }
    const rpc = rpcClient(rpcUrl || SOLANA_PUBLIC_RPC, AbortSignal.timeout(SOLANA_CHECK_TIMEOUT_MS))
    const [usdcAta, usdtAta] = await Promise.all([ataOf(owner, USDC_MINT), ataOf(owner, USDT_MINT)])
    const known = new Set<string>([usdcAta, usdtAta])

    const [ownerSigs, usdcSigs, usdtSigs, lamports, tokenAccounts] = await Promise.all([
      signaturesOf(rpc, owner),
      signaturesOf(rpc, usdcAta),
      signaturesOf(rpc, usdtAta),
      rpc('getBalance', [owner, { commitment: 'confirmed' }]),
      rpc('getTokenAccountsByOwner', [owner, { programId: TOKEN_PROGRAM }, { encoding: 'jsonParsed', commitment: 'confirmed' }]),
    ])

    if (typeof lamports?.value !== 'number') return { kind: 'unverifiable', why: 'getBalance: shape' }
    if (lamports.value > 0) return { kind: 'funds_found', evidence: `owner balance ${lamports.value} lamports` }

    const accts = tokenAccounts?.value
    if (!Array.isArray(accts)) return { kind: 'unverifiable', why: 'getTokenAccountsByOwner: shape' }
    const extras: string[] = []
    for (const a of accts) {
      const pubkey = a?.pubkey
      const amount = a?.account?.data?.parsed?.info?.tokenAmount?.amount
      if (typeof pubkey !== 'string' || typeof amount !== 'string' || !UINT_RE.test(amount)) {
        return { kind: 'unverifiable', why: 'token account: shape' }
      }
      if (BigInt(amount) > 0n) return { kind: 'funds_found', evidence: `token account ${pubkey} holds ${amount}` }
      if (!known.has(pubkey)) extras.push(pubkey)
    }
    if (extras.length > EXTRA_TOKEN_ACCOUNT_LIMIT) return { kind: 'unverifiable', why: 'too many token accounts' }
    for (const e of extras) known.add(e)
    const extraSigs = await Promise.all(extras.map((e) => signaturesOf(rpc, e)))

    const sigs = [...new Set([...ownerSigs, ...usdcSigs, ...usdtSigs, ...extraSigs.flat()])]
    if (sigs.length > SOLANA_TX_LIMIT) return { kind: 'unverifiable', why: 'too many transactions' }
    const txs = await Promise.all(
      sigs.map((s) =>
        rpc('getTransaction', [s, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }]),
      ),
    )
    for (let i = 0; i < txs.length; i++) {
      if (!txs[i]) return { kind: 'unverifiable', why: 'transaction not found' }
      const credit = inboundCreditIn(txs[i], owner, known)
      if (credit) return { kind: 'funds_found', evidence: `${sigs[i]}: ${credit}` }
    }
    return { kind: 'unfunded' }
  } catch (e) {
    return { kind: 'unverifiable', why: e instanceof Unverifiable ? e.message : 'unexpected error' }
  }
}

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
 * USDT ATAs and any other token account it owns (SPL Token and Token-2022),
 * read every one of those transactions, and require that none credited a
 * token account owned by it, none credited the owner's lamports at or after
 * the build slot, every token balance is zero, and the owner's lamports are
 * fully explained by pre-build credits (normally 0; intents records such a
 * non-customer baseline at build time). Anything else is not "nothing
 * received":
 *  - evidence of an inbound credit or a non-zero token balance -> 'funds_found';
 *  - an RPC error, timeout, rate limit, unexpected shape, a busy address
 *    (signature cap reached), a token account we did not read, an owner
 *    lamport balance no read transaction explains, or a hub-memo / malformed
 *    row -> 'unverifiable'.
 * Never throws, never writes.
 */
import { address, getAddressEncoder, getProgramDerivedAddress } from '@solana/kit'

export const SOLANA_CHAIN_ID = '900'
export const SOLANA_PUBLIC_RPC = 'https://api.mainnet-beta.solana.com'

const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB'
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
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
  const lamports = ownerLamportCredit(tx, owner)
  if (lamports > 0n) return `lamports+${lamports}`
  return tokenCreditIn(tx, owner, known)
}

/** Lamports credited to `owner` by one jsonParsed transaction (0n if none). */
export function ownerLamportCredit(tx: any, owner: string): bigint {
  const meta = tx?.meta
  const keys = tx?.transaction?.message?.accountKeys
  if (!meta || !Array.isArray(keys)) throw new Unverifiable('tx: shape')
  const pre = meta.preBalances
  const post = meta.postBalances
  if (!Array.isArray(pre) || !Array.isArray(post) || pre.length !== keys.length || post.length !== keys.length) {
    throw new Unverifiable('tx: balances shape')
  }
  let credit = 0n
  for (let i = 0; i < keys.length; i++) {
    const k = accountKeyAt(keys, i)
    if (k === null) throw new Unverifiable('tx: key shape')
    if (k !== owner) continue
    if (!Number.isSafeInteger(pre[i]) || !Number.isSafeInteger(post[i])) throw new Unverifiable('tx: lamports shape')
    if (post[i] > pre[i]) credit += BigInt(post[i] - pre[i])
  }
  return credit
}

/**
 * Our pool build tx: it creates BOTH of the owner's USDC and USDT ATAs (they
 * appear after it and not before it). rozo-intents-api replenishPool
 * (sol-intent-pool.ts:421-428) sends it while the pool row is still
 * 'building', i.e. before any order can be assigned the address.
 */
function isAtaCreationTx(tx: any, usdcAta: string, usdtAta: string): boolean {
  const keys = tx?.transaction?.message?.accountKeys
  const preTok = tx?.meta?.preTokenBalances ?? []
  const postTok = tx?.meta?.postTokenBalances ?? []
  if (!Array.isArray(keys) || !Array.isArray(preTok) || !Array.isArray(postTok)) return false
  const keysOf = (list: any[]) => new Set(list.map((b) => accountKeyAt(keys, b?.accountIndex)))
  const before = keysOf(preTok)
  const after = keysOf(postTok)
  return after.has(usdcAta) && after.has(usdtAta) && !before.has(usdcAta) && !before.has(usdtAta)
}

/** Increase on any token account the owner owns, as evidence, or null. */
function tokenCreditIn(tx: any, owner: string, known: ReadonlySet<string>): string | null {
  const meta = tx?.meta
  const keys = tx?.transaction?.message?.accountKeys
  if (!meta || !Array.isArray(keys)) throw new Unverifiable('tx: shape')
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

    const tokenAccountsOf = (programId: string) =>
      rpc('getTokenAccountsByOwner', [owner, { programId }, { encoding: 'jsonParsed', commitment: 'confirmed' }])
    const [ownerSigs, usdcSigs, usdtSigs, lamports, splAccounts, token2022Accounts] = await Promise.all([
      signaturesOf(rpc, owner),
      signaturesOf(rpc, usdcAta),
      signaturesOf(rpc, usdtAta),
      rpc('getBalance', [owner, { commitment: 'confirmed' }]),
      tokenAccountsOf(TOKEN_PROGRAM),
      tokenAccountsOf(TOKEN_2022_PROGRAM),
    ])

    if (!Number.isSafeInteger(lamports?.value) || lamports.value < 0) {
      return { kind: 'unverifiable', why: 'getBalance: shape' }
    }

    // Every token account the owner has, under both token programs.
    const splList = splAccounts?.value
    const t22List = token2022Accounts?.value
    if (!Array.isArray(splList) || !Array.isArray(t22List)) {
      return { kind: 'unverifiable', why: 'getTokenAccountsByOwner: shape' }
    }
    const extras: string[] = []
    for (const a of [...splList, ...t22List]) {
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
    if (txs.some((t) => !t)) return { kind: 'unverifiable', why: 'transaction not found' }

    // The build slot: the earliest tx that created both ATAs. Before it the
    // pool row was 'building' (not assignable, not on the webhook), so no
    // customer could have had this address yet.
    let buildSlot: number | null = null
    for (const t of txs) {
      if (isAtaCreationTx(t, usdcAta, usdtAta) && Number.isSafeInteger(t.slot)) {
        buildSlot = buildSlot === null ? t.slot : Math.min(buildSlot, t.slot)
      }
    }

    let preBuildLamports = 0n
    for (let i = 0; i < txs.length; i++) {
      const token = tokenCreditIn(txs[i], owner, known)
      if (token) return { kind: 'funds_found', evidence: `${sigs[i]}: ${token}` }
      const lamportCredit = ownerLamportCredit(txs[i], owner)
      if (lamportCredit === 0n) continue
      // A credit strictly before the build slot is the non-customer native
      // baseline intents records at build time (record_sol_pool_native_baseline,
      // sol-intent-pool.ts:1035-1046). Any later credit could be a customer.
      if (buildSlot !== null && Number.isSafeInteger(txs[i].slot) && txs[i].slot < buildSlot) {
        preBuildLamports += lamportCredit
        continue
      }
      return { kind: 'funds_found', evidence: `${sigs[i]}: lamports+${lamportCredit}` }
    }

    // A built, unpaid owner rests at 0 lamports (the fee payer pays every fee
    // and rent; sweeps drain it to exactly 0). A balance is acceptable only
    // when the pre-build baseline credits fully explain it. A balance no read
    // tx explains is ambiguous: not proof of a customer payment, not proof of
    // nothing either.
    if (BigInt(lamports.value) > preBuildLamports) {
      return { kind: 'unverifiable', why: `owner balance ${lamports.value} lamports not explained by a read transaction` }
    }
    return { kind: 'unfunded' }
  } catch (e) {
    return { kind: 'unverifiable', why: e instanceof Unverifiable ? e.message : 'unexpected error' }
  }
}

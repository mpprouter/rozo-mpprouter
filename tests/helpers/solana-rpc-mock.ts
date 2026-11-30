/**
 * Minimal Solana JSON-RPC fake for relink-solana.ts tests.
 *
 * Fixture addresses are the real 2026-11-29 case (order cd59bbf7, owner
 * 5aMXVW...t5H7): its USDC / USDT ATAs and the single build transaction were
 * read from mainnet on 2026-12-01 and are reproduced here.
 */

export const OWNER = '5aMXVW22hCnv3qFJEWgXM5oqKwUT1LowBTKMpFzet5H7'
export const USDC_ATA = 'HKsHxDyiGWXHEGmqCMc5oDkvRB4g5x4pwN8C1bxr1FxP'
export const USDT_ATA = '75xtPPBsg7bAWm4j7vh74iDZ8wXTyQ2hNnRCSwJi6odG'
export const FEE_PAYER = 'EtnNuWRL9Dq6aM5ei65PnfQxJmfQxGtPxihZrUDQg2Dm'
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
export const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB'
export const BUILD_SIG = '5vmfXDpgRrAbdKAv48WmoT286fdL172qzpPyCZguMkNNr24v8zKHQQipNfpkg7pdJYnVKZdNgkiS5e3D9jtRfXgc'
export const PAYER = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin'

/** The real build tx: fee payer creates both ATAs, owner untouched. */
export function buildTx() {
  return {
    slot: 470947815,
    meta: {
      err: null,
      preBalances: [138777489, 0, 0, 1, 0, 3388612899, 563055488440, 214030024851, 240130698],
      postBalances: [135795609, 1488440, 1488440, 1, 0, 3388612899, 563055488440, 214030024851, 240130698],
      preTokenBalances: [],
      postTokenBalances: [
        { accountIndex: 1, mint: USDT_MINT, owner: OWNER, uiTokenAmount: { amount: '0', decimals: 6 } },
        { accountIndex: 2, mint: USDC_MINT, owner: OWNER, uiTokenAmount: { amount: '0', decimals: 6 } },
      ],
    },
    transaction: {
      message: {
        accountKeys: [
          FEE_PAYER, USDT_ATA, USDC_ATA, '11111111111111111111111111111111', OWNER,
          'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL', USDC_MINT, USDT_MINT,
          'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
        ].map((pubkey) => ({ pubkey })),
      },
    },
  }
}

/** A customer USDC transfer of `amount` base units into the owner's USDC ATA. */
export function usdcTransferTx(amount: string) {
  return {
    slot: 470950000,
    meta: {
      err: null,
      preBalances: [5000000, 2039280, 1488440],
      postBalances: [4995000, 2039280, 1488440],
      preTokenBalances: [
        { accountIndex: 1, mint: USDC_MINT, owner: PAYER, uiTokenAmount: { amount: '50000000' } },
        { accountIndex: 2, mint: USDC_MINT, owner: OWNER, uiTokenAmount: { amount: '0' } },
      ],
      postTokenBalances: [
        { accountIndex: 1, mint: USDC_MINT, owner: PAYER, uiTokenAmount: { amount: String(50000000n - BigInt(amount)) } },
        { accountIndex: 2, mint: USDC_MINT, owner: OWNER, uiTokenAmount: { amount } },
      ],
    },
    transaction: {
      message: {
        accountKeys: [{ pubkey: PAYER }, { pubkey: 'PayerAta1111111111111111111111111111111111' }, { pubkey: USDC_ATA }],
      },
    },
  }
}

/** Native SOL sent to the owner at `slot` (default: after the build slot). */
export function solTransferTx(lamports: number, slot = 470950000) {
  return {
    slot,
    meta: {
      err: null,
      preBalances: [10_000_000_000, 0, 1],
      postBalances: [10_000_000_000 - lamports - 5000, lamports, 1],
      preTokenBalances: [],
      postTokenBalances: [],
    },
    transaction: { message: { accountKeys: [PAYER, OWNER, '11111111111111111111111111111111'] } },
  }
}

export interface ChainState {
  sigs: Record<string, string[]>
  lamports: number
  /** program defaults to the legacy SPL Token program. */
  tokenAccounts: Array<{ pubkey: string; amount: string; program?: string }>
  txs: Record<string, unknown>
  /** Override one method's raw JSON-RPC answer (or throw). */
  fail?: (method: string, params: any[]) => Response | 'throw' | null
}

export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'

/** A clean, untouched pool address: only the build tx, zero balances. */
export function cleanChain(): ChainState {
  return {
    sigs: { [OWNER]: [BUILD_SIG], [USDC_ATA]: [BUILD_SIG], [USDT_ATA]: [BUILD_SIG] },
    lamports: 0,
    tokenAccounts: [{ pubkey: USDT_ATA, amount: '0' }, { pubkey: USDC_ATA, amount: '0' }],
    txs: { [BUILD_SIG]: buildTx() },
  }
}

/** Answer one Solana JSON-RPC request body from `state`. */
export function solanaRpcAnswer(state: ChainState, body: any): Response {
  const { method, params, id } = body
  const forced = state.fail?.(method, params)
  if (forced === 'throw') throw new Error('rpc down')
  if (forced) return forced
  const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result })
  switch (method) {
    case 'getSignaturesForAddress':
      return ok((state.sigs[params[0]] ?? []).map((signature) => ({ signature, err: null })))
    case 'getBalance':
      return ok({ context: { slot: 1 }, value: params[0] === OWNER ? state.lamports : 0 })
    case 'getTokenAccountsByOwner':
      return ok({
        context: { slot: 1 },
        value: state.tokenAccounts.filter((a) => (a.program ?? TOKEN_PROGRAM) === params[1]?.programId).map((a) => ({
          pubkey: a.pubkey,
          account: { data: { parsed: { info: { owner: OWNER, tokenAmount: { amount: a.amount } } } } },
        })),
      })
    case 'getTransaction':
      return ok(state.txs[params[0]] ?? null)
    default:
      return Response.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'nope' } })
  }
}

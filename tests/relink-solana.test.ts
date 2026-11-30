/**
 * relink-solana.ts: positive on-chain proof that an expired Solana order's
 * per-order pool deposit address never received anything.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  checkSolanaDepositUnfunded,
  inboundCreditIn,
  isSolanaLegRow,
  SOLANA_PUBLIC_RPC,
  SOLANA_SIG_LIMIT,
  solanaDepositAddressOf,
} from '../src/routes/relink-solana'
import {
  BUILD_SIG,
  buildTx,
  cleanChain,
  FEE_PAYER,
  OWNER,
  solanaRpcAnswer,
  solTransferTx,
  usdcTransferTx,
  USDC_ATA,
  USDT_ATA,
  type ChainState,
} from './helpers/solana-rpc-mock'
let state: ChainState
let rpcCalls: Array<{ url: string; method: string }>

beforeEach(() => {
  state = cleanChain()
  rpcCalls = []
  vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input.url
    const body = JSON.parse(String(init?.body ?? '{}'))
    rpcCalls.push({ url, method: body.method })
    return solanaRpcAnswer(state, body)
  }) as typeof fetch)
})
afterEach(() => vi.restoreAllMocks())

describe('row helpers', () => {
  it('reads the per-order Solana address from source.receiverAddress', () => {
    const row = { source: { chainId: '900', receiverAddress: OWNER, receiverMemo: null } }
    expect(isSolanaLegRow(row)).toBe(true)
    expect(solanaDepositAddressOf(row)).toBe(OWNER)
    expect(solanaDepositAddressOf({ source_chain_id: '900', source_receiver_address: OWNER })).toBe(OWNER)
  })
  it('a hub + memo order, a missing or malformed address has no checkable address', () => {
    expect(solanaDepositAddressOf({ source: { receiverAddress: OWNER, receiverMemo: '12345' } })).toBeNull()
    expect(solanaDepositAddressOf({ source: { receiverAddress: '' } })).toBeNull()
    expect(solanaDepositAddressOf({ source: {} })).toBeNull()
    expect(solanaDepositAddressOf({ source: { receiverAddress: '0x963bd9c6F6d18c816f6DDBB75456E499c0CF7Fc3' } })).toBeNull()
  })
  it('only chain 900 is a Solana leg', () => {
    expect(isSolanaLegRow({ source: { chainId: '8453' } })).toBe(false)
    expect(isSolanaLegRow({ source: { chainId: 900 } })).toBe(true)
  })
})

describe('checkSolanaDepositUnfunded', () => {
  it('untouched pool address (only our build tx, zero balances) -> unfunded', async () => {
    expect(await checkSolanaDepositUnfunded(OWNER)).toEqual({ kind: 'unfunded' })
    // Derived ATAs are the real ones, read on the public RPC by default.
    expect(rpcCalls.every((c) => c.url === SOLANA_PUBLIC_RPC)).toBe(true)
    expect(rpcCalls.filter((c) => c.method === 'getTransaction')).toHaveLength(1)
  })

  it('uses the configured RPC when given', async () => {
    await checkSolanaDepositUnfunded(OWNER, 'https://rpc.example/solana')
    expect(rpcCalls.every((c) => c.url === 'https://rpc.example/solana')).toBe(true)
  })

  it('no signatures at all and zero balances -> unfunded', async () => {
    state.sigs = {}
    state.txs = {}
    expect(await checkSolanaDepositUnfunded(OWNER)).toEqual({ kind: 'unfunded' })
  })

  it('a USDC credit into the ATA (then swept, balance 0 now) -> funds_found', async () => {
    state.sigs[USDC_ATA] = ['payUsdc', BUILD_SIG]
    state.txs.payUsdc = usdcTransferTx('10610000')
    const r = await checkSolanaDepositUnfunded(OWNER)
    expect(r.kind).toBe('funds_found')
    expect((r as any).evidence).toContain('payUsdc')
  })

  it('dust is still a credit -> funds_found', async () => {
    state.sigs[USDC_ATA] = ['dust', BUILD_SIG]
    state.txs.dust = usdcTransferTx('1')
    expect((await checkSolanaDepositUnfunded(OWNER)).kind).toBe('funds_found')
  })

  it('native SOL to the owner -> funds_found', async () => {
    state.sigs[OWNER] = ['paySol', BUILD_SIG]
    state.txs.paySol = solTransferTx(50_000_000)
    expect((await checkSolanaDepositUnfunded(OWNER)).kind).toBe('funds_found')
  })

  it('non-zero owner lamports -> funds_found', async () => {
    state.lamports = 1_000_000
    expect((await checkSolanaDepositUnfunded(OWNER)).kind).toBe('funds_found')
  })

  it('non-zero token account balance -> funds_found', async () => {
    state.tokenAccounts[1].amount = '10610000'
    expect((await checkSolanaDepositUnfunded(OWNER)).kind).toBe('funds_found')
  })

  it('a funded token account of another mint -> funds_found', async () => {
    state.tokenAccounts.push({ pubkey: 'Other1111111111111111111111111111111111111', amount: '5' })
    expect((await checkSolanaDepositUnfunded(OWNER)).kind).toBe('funds_found')
  })

  it('an empty token account of another mint is read too', async () => {
    const extra = 'Other1111111111111111111111111111111111111'
    state.tokenAccounts.push({ pubkey: extra, amount: '0' })
    state.sigs[extra] = []
    expect(await checkSolanaDepositUnfunded(OWNER)).toEqual({ kind: 'unfunded' })
    expect(rpcCalls.filter((c) => c.method === 'getSignaturesForAddress')).toHaveLength(4)
  })

  it('a tx touching an owner token account we did not read -> unverifiable', async () => {
    state.sigs[OWNER] = ['mystery', BUILD_SIG]
    state.txs.mystery = {
      meta: {
        preBalances: [1, 1],
        postBalances: [1, 1],
        preTokenBalances: [{ accountIndex: 1, owner: OWNER, uiTokenAmount: { amount: '0' } }],
        postTokenBalances: [{ accountIndex: 1, owner: OWNER, uiTokenAmount: { amount: '0' } }],
      },
      transaction: { message: { accountKeys: [OWNER, 'Unread111111111111111111111111111111111111'] } },
    }
    expect((await checkSolanaDepositUnfunded(OWNER)).kind).toBe('unverifiable')
  })

  it.each([
    ['getSignaturesForAddress 429', 'getSignaturesForAddress', () => new Response('slow down', { status: 429 })],
    ['getSignaturesForAddress network error', 'getSignaturesForAddress', () => 'throw' as const],
    ['getTransaction json-rpc error', 'getTransaction', () => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'busy' } })],
    ['getTransaction bad shape', 'getTransaction', () => Response.json({ jsonrpc: '2.0', id: 1, result: { meta: null } })],
    ['getTransaction not found', 'getTransaction', () => Response.json({ jsonrpc: '2.0', id: 1, result: null })],
    ['getBalance bad shape', 'getBalance', () => Response.json({ jsonrpc: '2.0', id: 1, result: { value: 'x' } })],
    ['getTokenAccountsByOwner non-json', 'getTokenAccountsByOwner', () => new Response('<html>', { status: 200 })],
    ['getTokenAccountsByOwner 500', 'getTokenAccountsByOwner', () => new Response('boom', { status: 500 })],
  ])('%s -> unverifiable', async (_k, method, answer) => {
    state.fail = (m) => (m === method ? answer() : null)
    expect((await checkSolanaDepositUnfunded(OWNER)).kind).toBe('unverifiable')
  })

  it('timeout (abort) -> unverifiable', async () => {
    ;(globalThis.fetch as any).mockImplementation(async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    })
    expect((await checkSolanaDepositUnfunded(OWNER)).kind).toBe('unverifiable')
  })

  it('a busy address (signature cap reached, e.g. a shared hub) -> unverifiable', async () => {
    state.sigs[OWNER] = Array.from({ length: SOLANA_SIG_LIMIT }, (_, i) => `s${i}`)
    expect((await checkSolanaDepositUnfunded(OWNER)).kind).toBe('unverifiable')
  })

  it('a malformed address -> unverifiable, no RPC call', async () => {
    expect((await checkSolanaDepositUnfunded('not-an-address')).kind).toBe('unverifiable')
    expect(rpcCalls).toEqual([])
  })
})

describe('inboundCreditIn', () => {
  it('our build tx credits nothing', () => {
    expect(inboundCreditIn(buildTx(), OWNER, new Set([USDC_ATA, USDT_ATA]))).toBeNull()
  })
  it('a closing tx (ATA emptied, rent to fee payer) credits nothing', () => {
    const tx = {
      meta: {
        preBalances: [100, 1488440, 0],
        postBalances: [1488540, 0, 0],
        preTokenBalances: [{ accountIndex: 1, owner: OWNER, uiTokenAmount: { amount: '0' } }],
        postTokenBalances: [],
      },
      transaction: { message: { accountKeys: [FEE_PAYER, USDC_ATA, OWNER] } },
    }
    expect(inboundCreditIn(tx, OWNER, new Set([USDC_ATA, USDT_ATA]))).toBeNull()
  })
})

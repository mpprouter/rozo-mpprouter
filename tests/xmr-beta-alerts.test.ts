/**
 * XMR Beta alerting (src/routes/xmr-beta-alerts.ts, xmr-beta-watch.ts and the
 * reporting hooks in webhook.ts / celo-retry.ts): the ID block, guard notes,
 * the open-order watch and quote health. The alert transport is mocked; no
 * provider, Coinbase or Rozo call is made (watch dependencies are injected).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as alertModule from '../src/utils/alert'

const sent: string[] = []
const failed: string[] = []
let deliver = true
vi.mock('../src/utils/alert', async (importOriginal) => {
  // `typeof import(...)` as a type argument trips the Semgrep CE TypeScript
  // parser; a type-only namespace import is equivalent.
  const real = await importOriginal<typeof alertModule>()
  return {
    ...real,
    alertSinkConfigured: () => true,
    sendAlert: vi.fn(async (_env: unknown, content: unknown) => {
      if (!deliver) {
        failed.push(String(content))
        return false
      }
      sent.push(String(content))
      return true
    }),
  }
})

import type { Env } from '../src/index'
import { makeAtomicStoreMock } from './helpers/atomic-store-mock'
import { makeMoneroAddress } from './helpers/monero'
import { severityOf } from '../src/utils/alert'
import {
  XMR_ALERT_LIMITS,
  formatXmrIdBlock,
  isProviderOutageError,
  recordQuoteHealth,
  reportXmrGuardNote,
  stepQuoteHealth,
  xmrIdsOf,
} from '../src/routes/xmr-beta-alerts'
import {
  addXmrOpenOrder,
  handleXmrBetaAdminOpen,
  judgeXmrPoll,
  listXmrOpenOrders,
  sweepXmrOpenOrders,
  xmrOpenKey,
  type WatchDeps,
} from '../src/routes/xmr-beta-watch'
import { updateLinkRecord, linkInstance, swapKey, type XmrAttempt } from '../src/routes/xmr-beta-store'
import { buildInvoiceFailureAlert, sendInvoiceFailureAlert, xmrReceiptGuard, xmrReceiptGuardDecision } from '../src/routes/webhook'
import { gaveUpAlertText } from '../src/routes/celo-retry'
import { casUpdate } from '../src/routes/stripe-atomic'
import { quoteObservation } from '../src/routes/xmr-beta'
import type { ProviderOrderView } from '../src/routes/xmr-beta-providers'

const PL = 'pl_xmrAlertTest01'
const ROZO_ID = '11111111-2222-4333-8444-555555555555'
const DEPOSIT = makeMoneroAddress(42, 3)
const RECEIVE = '0x3333333333333333333333333333333333333333'
const CREDENTIAL = 'abcdef01-2345-6789-abcd-ef0123456789'
const XMR_ATOMIC = 150_000_000_000n // 0.15 XMR

function kv() {
  const m = new Map<string, string>()
  return {
    map: m,
    get: async (k: string) => m.get(k) ?? null,
    put: async (k: string, v: string) => { m.set(k, v) },
    delete: async (k: string) => { m.delete(k) },
    list: async () => ({ keys: [], list_complete: true }),
  }
}

function makeEnv(extra: Record<string, unknown> = {}): Env {
  return {
    XMR_BETA_MODE: 'on',
    ATOMIC_STORE: makeAtomicStoreMock(),
    MPP_STORE: kv(),
    USAGE_READ_TOKEN: 'read-token-for-tests',
    ...extra,
  } as unknown as Env
}

let T0 = Date.parse('2026-12-09T00:00:00Z')

function attempt(over: Partial<XmrAttempt> = {}): XmrAttempt {
  return {
    orderId: 'xmr_aaaaaaaaaaaaaaaaaaaaaaaa',
    state: 'active',
    claimedAt: T0,
    providerCalled: true,
    refundAddressProvided: true,
    provider: 'wagyu',
    chainId: 8453,
    xmrAtomic: XMR_ATOMIC.toString(),
    requiredAtomic: '50500000',
    estimatedAtomic: '51000000',
    creditsCents: '5000',
    grossCents: '5150',
    feeLabel: 'provider_fee',
    quoteId: null,
    merchant: 'OpenRouter, Inc',
    rozoPaymentId: ROZO_ID,
    receiveAddress: RECEIVE,
    rozoExpiresAt: new Date(T0 + 60 * 60_000).toISOString(),
    providerOrderId: 'wg_order_123',
    credential: CREDENTIAL,
    depositAddress: DEPOSIT,
    extraId: null,
    expiresAt: new Date(T0 + 55 * 60_000).toISOString(),
    lockUntil: T0 + 125 * 60_000,
    ...over,
  }
}

async function seed(env: Env, a: XmrAttempt, linkId = PL): Promise<void> {
  await updateLinkRecord(env, linkId, (rec) => ({ next: { ...rec, attempts: [...rec.attempts, a] }, result: null }))
}

function view(over: Partial<ProviderOrderView> = {}): ProviderOrderView {
  return {
    providerState: 'awaiting_deposit',
    state: 'awaiting_deposit',
    final: false,
    xmrReceived: null,
    confirmations: null,
    requiredConfirmations: null,
    usdcSent: null,
    payoutTxHash: null,
    refund: null,
    ...over,
  }
}

function deps(over: Partial<WatchDeps> & { view?: () => ProviderOrderView | null; fulfillment?: () => string | null } = {}): WatchDeps {
  return {
    readSwap: over.readSwap ?? (async () => (over.view ? over.view() : view())),
    fulfillmentStatus: over.fulfillmentStatus ?? (async () => (over.fulfillment ? over.fulfillment() : null)),
    coinbaseSettled: over.coinbaseSettled ?? (async () => false),
  }
}

function assertNoSecrets(text: string): void {
  expect(text).not.toContain(DEPOSIT)
  expect(text).not.toContain(DEPOSIT.slice(0, 20))
  expect(text).not.toContain(CREDENTIAL)
  expect(text).not.toContain(RECEIVE)
  expect(text.toLowerCase()).not.toContain(RECEIVE.toLowerCase().slice(2, 20))
}

beforeEach(() => {
  sent.length = 0
  failed.length = 0
  deliver = true
  T0 = Date.parse('2026-12-09T00:00:00Z')
})
afterEach(() => vi.restoreAllMocks())

// ── ID block ─────────────────────────────────────────────────────────────────

describe('XMR ID block', () => {
  it('names the XMR order, provider + swap id, Rozo payment and Coinbase link; never addresses or the credential', () => {
    const block = formatXmrIdBlock(xmrIdsOf(attempt(), PL))
    expect(block).toContain('XMR order: xmr_aaaaaaaaaaaaaaaaaaaaaaaa')
    expect(block).toContain('Provider: wagyu, swap ID: wg_order_123')
    expect(block).toContain(`Rozo payment: ${ROZO_ID}`)
    expect(block).toContain(`Coinbase link: ${PL}`)
    assertNoSecrets(block)
  })

  it('prints an unexpected value as "unreadable" instead of echoing it', () => {
    const block = formatXmrIdBlock({ orderId: 'xmr_x', providerOrderId: DEPOSIT, rozoPaymentId: 'https://evil.example/?a=b', linkId: PL })
    expect(block).toContain('swap ID: unreadable')
    expect(block).toContain('Rozo payment: unreadable')
    assertNoSecrets(block)
  })

  it('missing ids print as none / unknown', () => {
    expect(formatXmrIdBlock({ linkId: PL })).toContain('XMR order: none')
    expect(formatXmrIdBlock({ linkId: PL })).toContain('swap ID: none yet')
  })
})

// ── Receipt guard notes ──────────────────────────────────────────────────────

function order(received: string | null) {
  return { id: ROZO_ID, source: { chainId: 8453, tokenSymbol: 'USDC', ...(received === null ? {} : { amountReceived: received }) } }
}

describe('receipt guard notes (decisions unchanged)', () => {
  it('shortfall above the cover: same terminal hold as before, plus a note with the ids', async () => {
    const env = makeEnv()
    await seed(env, attempt())
    const d = await xmrReceiptGuardDecision(env, PL, order('40.00'), 50_000_000n)
    const legacy = await xmrReceiptGuard(env, PL, order('40.00'), 50_000_000n)
    expect(d.hold).toEqual(legacy)
    expect(d.hold).toMatchObject({ ok: false, terminal: true })
    expect(d.note?.kind).toBe('hold_shortfall')
    expect(d.note?.ids?.providerOrderId).toBe('wg_order_123')
  })

  it('covered shortfall passes (null hold) with a covered note; exact receipt has no note', async () => {
    const env = makeEnv()
    await seed(env, attempt())
    const covered = await xmrReceiptGuardDecision(env, PL, order('49.00'), 50_000_000n)
    expect(covered.hold).toBeNull()
    expect(covered.note?.kind).toBe('covered')
    const exact = await xmrReceiptGuardDecision(env, PL, order('50.00'), 50_000_000n)
    expect(exact).toEqual({ hold: null, note: null })
    const notXmr = await xmrReceiptGuardDecision(env, PL, { ...order('1.00'), id: 'other' }, 50_000_000n)
    expect(notXmr).toEqual({ hold: null, note: null })
  })

  it('amount unreadable: same non-terminal hold, note kind hold_amount_unreadable', async () => {
    const env = makeEnv()
    await seed(env, attempt())
    const d = await xmrReceiptGuardDecision(env, PL, order(null), 50_000_000n)
    expect(d.hold).toEqual({ ok: false, terminal: false, reason: 'XMR order: confirmed amount received unreadable' })
    expect(d.note?.kind).toBe('hold_amount_unreadable')
  })

  it('swap record unreadable: same non-terminal hold, note without ids', async () => {
    const env = makeEnv()
    await casUpdate(env, swapKey(PL), () => ({ op: 'set', value: '{"broken":true}', result: null }), linkInstance(PL))
    const d = await xmrReceiptGuardDecision(env, PL, order('50.00'), 50_000_000n)
    expect(d.hold).toMatchObject({ ok: false, terminal: false })
    expect(d.note?.kind).toBe('hold_record_unreadable')
    expect(d.note?.ids).toBeNull()
  })

  it('hold alert is sent once per order and reason, with ids and amounts, no secrets', async () => {
    const env = makeEnv()
    await seed(env, attempt())
    const d = await xmrReceiptGuardDecision(env, PL, order('40.00'), 50_000_000n)
    await reportXmrGuardNote(env, d.note!)
    await reportXmrGuardNote(env, d.note!)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('XMR Beta: 🚨 XMR order HELD')
    expect(sent[0]).toContain('Invoice: 50.00 USDC')
    expect(sent[0]).toContain('40.00 USDC')
    expect(sent[0]).toContain('Short by 10.00 USDC')
    expect(sent[0]).toContain('XMR order: xmr_aaaaaaaaaaaaaaaaaaaaaaaa')
    expect(sent[0]).toContain(`Rozo payment: ${ROZO_ID}`)
    assertNoSecrets(sent[0])
    expect(severityOf(sent[0])).toBe('error')
  })

  it('covered shortfall sends one info-level alert with the covered amount', async () => {
    const env = makeEnv()
    await seed(env, attempt())
    const d = await xmrReceiptGuardDecision(env, PL, order('49.20'), 50_000_000n)
    await reportXmrGuardNote(env, d.note!)
    await reportXmrGuardNote(env, d.note!)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('Rozo covered an XMR shortfall of 0.80 USDC')
    expect(severityOf(sent[0])).toBe('info')
  })

  it('an undelivered guard alert releases its claim so the next retry alerts again', async () => {
    const env = makeEnv()
    await seed(env, attempt())
    const d = await xmrReceiptGuardDecision(env, PL, order(null), 50_000_000n)
    deliver = false
    await reportXmrGuardNote(env, d.note!)
    expect(failed).toHaveLength(1)
    deliver = true
    await reportXmrGuardNote(env, d.note!)
    await reportXmrGuardNote(env, d.note!)
    expect(sent).toHaveLength(1)
    const unreadable = { kind: 'hold_record_unreadable' as const, linkId: PL, rozoPaymentId: ROZO_ID, ids: null, receivedAtomic: null, invoiceAtomic: 50_000_000n, coverBps: 300n }
    deliver = false
    await reportXmrGuardNote(env, unreadable)
    deliver = true
    await reportXmrGuardNote(env, unreadable)
    expect(sent.filter((t) => t.includes('swap record unreadable'))).toHaveLength(1)
  })

  it('record unreadable alert is deduped per link through KV', async () => {
    const env = makeEnv()
    const note = { kind: 'hold_record_unreadable' as const, linkId: PL, rozoPaymentId: ROZO_ID, ids: null, receivedAtomic: null, invoiceAtomic: 50_000_000n, coverBps: 300n }
    await reportXmrGuardNote(env, note)
    await reportXmrGuardNote(env, note)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('swap record unreadable')
    expect(sent[0]).toContain(`Coinbase link: ${PL}`)
  })
})

// ── Generic Coinbase alerts and the 3-hour follow-up ─────────────────────────

describe('generic settlement alerts carry the XMR ID block', () => {
  it('buildInvoiceFailureAlert appends the block when given', () => {
    const text = buildInvoiceFailureAlert({
      kind: 'failed_pay_invoice', plId: PL, invoiceAtomic: 50_000_000n, funderBalanceAtomic: null,
      failureReason: 'agentapi pay-invoice 409', xmr: xmrIdsOf(attempt(), PL),
    })
    expect(text).toContain('XMR Beta order:')
    expect(text).toContain('Provider: wagyu, swap ID: wg_order_123')
    assertNoSecrets(text)
  })

  it('sendInvoiceFailureAlert looks the XMR order up from the Rozo payment id', async () => {
    const env = makeEnv()
    await seed(env, attempt())
    await sendInvoiceFailureAlert(env, {
      kind: 'failed_insufficient_balance', plId: PL, invoiceAtomic: 50_000_000n, funderBalanceAtomic: 1n,
      failureReason: 'funder balance 1 < invoice 50000000', rozoPaymentId: ROZO_ID,
    })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('XMR order: xmr_aaaaaaaaaaaaaaaaaaaaaaaa')
    // A non-XMR order of the same link: no block.
    await sendInvoiceFailureAlert(env, {
      kind: 'failed_pay_invoice', plId: PL, invoiceAtomic: 50_000_000n, funderBalanceAtomic: null,
      failureReason: 'x', rozoPaymentId: 'not-the-xmr-order',
    })
    expect(sent[1]).not.toContain('XMR Beta order:')
  })

  it('the 3-hour give-up for an XMR hold is not titled as a Celo payin', () => {
    const base = { provider: 'coinbase' as const, ref: PL, rozoPaymentId: ROZO_ID, eventType: 'payment_payout_completed', firstAt: 'x', nextAt: 'y', attempts: 9 }
    const xmr = gaveUpAlertText({ ...base, lastReason: 'order binding unverified: XMR order: confirmed amount received unreadable' })
    expect(xmr).toContain('XMR Beta order NOT paid after 3 hours')
    expect(xmr).not.toContain('Celo payin')
    expect(xmr).toContain(ROZO_ID)
    const celo = gaveUpAlertText({ ...base, lastReason: 'celo block not finalized' })
    expect(celo).toContain('Celo payin NOT paid after 3 hours')
  })
})

// ── Open-order watch ─────────────────────────────────────────────────────────

async function watched(env: Env, a = attempt()): Promise<void> {
  await seed(env, a)
  await addXmrOpenOrder(env, a, PL, T0)
}

const POLL = XMR_ALERT_LIMITS.pollEveryMs

describe('open-order watch: index', () => {
  it('adds an entry with public ids only and polls it only after the interval', async () => {
    const env = makeEnv()
    await watched(env)
    const list = await listXmrOpenOrders(env)
    expect(list).toHaveLength(1)
    const raw = JSON.stringify(list[0])
    assertNoSecrets(raw)
    let reads = 0
    const d = deps({ readSwap: async () => { reads++; return view() } })
    expect((await sweepXmrOpenOrders(env, T0 + 60_000, d)).polled).toBe(0)
    expect((await sweepXmrOpenOrders(env, T0 + POLL, d)).polled).toBe(1)
    // Polled again only after another interval.
    expect((await sweepXmrOpenOrders(env, T0 + POLL + 2 * 60_000, d)).polled).toBe(0)
    expect(reads).toBe(1)
  })

  it('a second add for the same order keeps the first entry', async () => {
    const env = makeEnv()
    await watched(env)
    await addXmrOpenOrder(env, attempt(), PL, T0 + 5 * POLL)
    const list = await listXmrOpenOrders(env)
    expect(list).toHaveLength(1)
    expect(list[0].activatedAt).toBe(T0)
  })

  it('removes the entry once the invoice is paid, with no alert', async () => {
    const env = makeEnv()
    await watched(env)
    const r = await sweepXmrOpenOrders(env, T0 + POLL, deps({ fulfillment: () => 'paid' }))
    expect(r.removed).toBe(1)
    expect(await listXmrOpenOrders(env)).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })

  it('never paid: after the window it polls slowly for a late deposit, then closes silently', async () => {
    const env = makeEnv()
    await watched(env)
    const d = deps({ view: () => view({ providerState: 'expired', state: 'expired' }) })
    const windowEnd = T0 + 125 * 60_000
    // Inside the window: kept.
    expect((await sweepXmrOpenOrders(env, T0 + 6 * POLL, d)).removed).toBe(0)
    // After lockUntil: kept, next poll only after the slow interval.
    expect((await sweepXmrOpenOrders(env, windowEnd + 60_000, d)).removed).toBe(0)
    expect((await listXmrOpenOrders(env))[0].nextPollAt).toBe(windowEnd + 60_000 + XMR_ALERT_LIMITS.lateDepositPollMs)
    expect((await sweepXmrOpenOrders(env, windowEnd + 60_000 + POLL, d)).polled).toBe(0)
    // After the grace: removed, no alert.
    expect((await sweepXmrOpenOrders(env, windowEnd + XMR_ALERT_LIMITS.lateDepositGraceMs, d)).removed).toBe(1)
    expect(sent).toHaveLength(0)
  })

  it('a late deposit during the grace still alerts', async () => {
    const env = makeEnv()
    await watched(env)
    let v = view({ providerState: 'expired', state: 'expired' })
    const d = deps({ view: () => v })
    const windowEnd = T0 + 125 * 60_000
    await sweepXmrOpenOrders(env, windowEnd + 60_000, d)
    v = view({ providerState: 'expired', state: 'review', xmrReceived: '0.150000000000' })
    await sweepXmrOpenOrders(env, windowEnd + 60_000 + XMR_ALERT_LIMITS.lateDepositPollMs, d)
    expect(sent.filter((t) => t.includes('arrived after the deposit window'))).toHaveLength(1)
  })

  it('hard age cap: one "still open" alert, then the entry is dropped', async () => {
    const env = makeEnv()
    await watched(env)
    const d = deps({ view: () => view({ providerState: 'processing', state: 'swapping', xmrReceived: '0.150000000000' }) })
    const r = await sweepXmrOpenOrders(env, T0 + XMR_ALERT_LIMITS.indexMaxAgeMs + 60_000, d)
    expect(r.removed).toBe(1)
    expect(sent.filter((t) => t.includes('still open after 48 h'))).toHaveLength(1)
    expect(await listXmrOpenOrders(env)).toHaveLength(0)
  })
})

describe('open-order watch: conditions', () => {
  it('row 4: refunded without a refund address alerts once (manual follow-up) and closes', async () => {
    const env = makeEnv()
    await watched(env, attempt({ refundAddressProvided: false }))
    const d = deps({ view: () => view({ providerState: 'refunded', state: 'refunded', final: true, xmrReceived: '0.150000000000' }) })
    await sweepXmrOpenOrders(env, T0 + POLL, d)
    await sweepXmrOpenOrders(env, T0 + 3 * POLL, d)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('XMR swap refunded')
    expect(sent[0]).toContain('NO refund address on file: manual follow-up with the provider is needed')
    expect(sent[0]).toContain('swap ID: wg_order_123')
    assertNoSecrets(sent[0])
    expect(await listXmrOpenOrders(env)).toHaveLength(0)
  })

  it('row 4: refunding with a refund address alerts once and keeps watching until refunded', async () => {
    const env = makeEnv()
    await watched(env)
    let v = view({ providerState: 'processing', state: 'refunding', xmrReceived: '0.150000000000' })
    const d = deps({ view: () => v })
    await sweepXmrOpenOrders(env, T0 + POLL, d)
    expect(await listXmrOpenOrders(env)).toHaveLength(1)
    v = view({ providerState: 'refunded', state: 'refunded', final: true, xmrReceived: '0.150000000000' })
    await sweepXmrOpenOrders(env, T0 + 2 * POLL, d)
    expect(sent).toHaveLength(2)
    expect(sent[0]).toContain('XMR swap being refunded')
    expect(sent[0]).toContain('refund address was given')
    expect(sent[1]).toContain('XMR swap refunded')
    expect(await listXmrOpenOrders(env)).toHaveLength(0)
  })

  it('row 3: a deposit different from the quoted amount alerts once', async () => {
    const env = makeEnv()
    await watched(env)
    const d = deps({ view: () => view({ providerState: 'processing', state: 'swapping', xmrReceived: '0.140000000000' }) })
    await sweepXmrOpenOrders(env, T0 + POLL, d)
    await sweepXmrOpenOrders(env, T0 + 2 * POLL, d)
    const amount = sent.filter((t) => t.includes('differs from the quoted amount'))
    expect(amount).toHaveLength(1)
    expect(amount[0]).toContain('XMR received: 0.140000000000; quoted: 0.15')
  })

  it('row 3: the exact quoted amount does not alert', async () => {
    const env = makeEnv()
    await watched(env)
    await sweepXmrOpenOrders(env, T0 + POLL, deps({ view: () => view({ providerState: 'processing', state: 'swapping', xmrReceived: '0.150000000000' }) }))
    expect(sent).toHaveLength(0)
  })

  it('row 2: a deposit after the window (Wagyu expired with a deposit) alerts once', async () => {
    const env = makeEnv()
    await watched(env)
    const d = deps({ view: () => view({ providerState: 'expired', state: 'review', xmrReceived: '0.150000000000' }) })
    await sweepXmrOpenOrders(env, T0 + POLL, d)
    await sweepXmrOpenOrders(env, T0 + 2 * POLL, d)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('arrived after the deposit window')
  })

  it('row 5: still processing 2 h after the deposit was first seen alerts once', async () => {
    const env = makeEnv()
    await watched(env)
    const d = deps({ view: () => view({ providerState: 'processing', state: 'swapping', xmrReceived: '0.150000000000' }) })
    await sweepXmrOpenOrders(env, T0 + POLL, d) // deposit first seen
    await sweepXmrOpenOrders(env, T0 + POLL + 60 * 60_000, d)
    expect(sent).toHaveLength(0)
    await sweepXmrOpenOrders(env, T0 + POLL + XMR_ALERT_LIMITS.stuckAfterDepositMs, d)
    await sweepXmrOpenOrders(env, T0 + 2 * POLL + XMR_ALERT_LIMITS.stuckAfterDepositMs, d)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('XMR swap stuck at wagyu')
  })

  it('rows 6 to 8: provider sent USDC but the invoice is not paid after 30 min alerts once with the Intents hint', async () => {
    const env = makeEnv()
    await watched(env)
    let status: string | null = 'payin_seen'
    const d = deps({
      view: () => view({ providerState: 'completed', state: 'usdc_sent', final: true, xmrReceived: '0.150000000000', usdcSent: '51.000000' }),
      fulfillment: () => status,
    })
    await sweepXmrOpenOrders(env, T0 + POLL, d)
    expect(sent).toHaveLength(0)
    await sweepXmrOpenOrders(env, T0 + POLL + XMR_ALERT_LIMITS.unsettledAfterUsdcSentMs, d)
    await sweepXmrOpenOrders(env, T0 + 2 * POLL + XMR_ALERT_LIMITS.unsettledAfterUsdcSentMs, d)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('Coinbase invoice is NOT paid')
    expect(sent[0]).toContain('"Payin refused on amount" / "NO matching order"')
    assertNoSecrets(sent[0])
    status = 'paid'
    await sweepXmrOpenOrders(env, T0 + 3 * POLL + XMR_ALERT_LIMITS.unsettledAfterUsdcSentMs, d)
    expect(await listXmrOpenOrders(env)).toHaveLength(0)
  })

  it('link paid by someone else alerts once', async () => {
    const env = makeEnv()
    await watched(env)
    const d = deps({ view: () => view(), coinbaseSettled: async () => true })
    await sweepXmrOpenOrders(env, T0 + POLL, d)
    await sweepXmrOpenOrders(env, T0 + 2 * POLL, d)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('Coinbase link already paid, but NOT by this router')
  })

  it('a settled link while the router is paying it is not "paid elsewhere"', async () => {
    const env = makeEnv()
    await watched(env)
    let calls = 0
    await sweepXmrOpenOrders(env, T0 + POLL, deps({ fulfillment: () => 'capture_pending', coinbaseSettled: async () => { calls++; return true } }))
    expect(calls).toBe(0)
    expect(sent).toHaveLength(0)
  })

  it('provider unreadable for 2 h alerts once', async () => {
    const env = makeEnv()
    await watched(env)
    const d = deps({ readSwap: async () => null })
    await sweepXmrOpenOrders(env, T0 + POLL, d)
    await sweepXmrOpenOrders(env, T0 + POLL + XMR_ALERT_LIMITS.providerUnreadableMs, d)
    await sweepXmrOpenOrders(env, T0 + 2 * POLL + XMR_ALERT_LIMITS.providerUnreadableMs, d)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('swap status unreadable')
  })

  it('judgeXmrPoll does not repeat an already alerted condition', () => {
    const entry = { v: 1 as const, orderId: 'xmr_aaaaaaaaaaaaaaaaaaaaaaaa', linkId: PL, provider: 'wagyu' as const, providerOrderId: 'wg_order_123', rozoPaymentId: ROZO_ID, chainId: 8453 as const, activatedAt: T0, nextPollAt: T0, alerted: { failed: T0 } }
    const v = judgeXmrPoll({ entry, attempt: attempt(), view: view({ providerState: 'failed', state: 'failed', final: true }), fulfillment: null, now: T0 + POLL })
    expect(v.alerts).toHaveLength(0)
    expect(v.remove).toBe('failed_or_refunded')
  })

  it('a non-final provider "failed" alerts but keeps the watch', () => {
    const entry = { v: 1 as const, orderId: 'xmr_aaaaaaaaaaaaaaaaaaaaaaaa', linkId: PL, provider: 'wagyu' as const, providerOrderId: 'wg_order_123', rozoPaymentId: ROZO_ID, chainId: 8453 as const, activatedAt: T0, nextPollAt: T0, alerted: {} }
    const v = judgeXmrPoll({ entry, attempt: attempt(), view: view({ providerState: 'failed', state: 'review', final: false, xmrReceived: '0.150000000000' }), fulfillment: null, now: T0 + POLL })
    expect(v.alerts.map((a) => a.cond)).toContain('failed')
    expect(v.remove).toBeNull()
  })

  it('a reported amount of zero on an expired order is no deposit: no alert, silent cleanup after the grace', () => {
    const entry = { v: 1 as const, orderId: 'xmr_aaaaaaaaaaaaaaaaaaaaaaaa', linkId: PL, provider: 'wagyu' as const, providerOrderId: 'wg_order_123', rozoPaymentId: ROZO_ID, chainId: 8453 as const, activatedAt: T0, nextPollAt: T0, alerted: {} }
    const zero = view({ providerState: 'expired', state: 'expired', xmrReceived: '0.0' })
    const v = judgeXmrPoll({ entry, attempt: attempt(), view: zero, fulfillment: null, now: T0 + 125 * 60_000 + XMR_ALERT_LIMITS.lateDepositGraceMs })
    expect(v.alerts).toEqual([])
    expect(v.remove).toBe('expired_unpaid')
    expect(v.patch.depositSeenAt).toBeUndefined()
  })

  it('row 2: a late deposit observed before its amount is readable still alerts', () => {
    const entry = { v: 1 as const, orderId: 'xmr_aaaaaaaaaaaaaaaaaaaaaaaa', linkId: PL, provider: 'wagyu' as const, providerOrderId: 'wg_order_123', rozoPaymentId: ROZO_ID, chainId: 8453 as const, activatedAt: T0, nextPollAt: T0, alerted: {} }
    const v = judgeXmrPoll({ entry, attempt: attempt(), view: view({ providerState: 'expired', state: 'review', xmrReceived: null }), fulfillment: null, now: T0 + 3 * 3_600_000 })
    expect(v.alerts.map((a) => a.cond)).toEqual(['late_deposit'])
    expect(v.alerts[0].lines[0]).toContain('observed, amount not reported yet')
    expect(v.remove).toBeNull()
  })
})

describe('open-order watch: isolation and bounds', () => {
  it('provider and Coinbase errors never throw out of the sweep', async () => {
    const env = makeEnv()
    await watched(env)
    const r = await sweepXmrOpenOrders(env, T0 + POLL, {
      readSwap: async () => { throw new Error('boom') },
      fulfillmentStatus: async () => { throw new Error('kv down') },
      coinbaseSettled: async () => { throw new Error('coinbase down') },
    })
    expect(r.errors).toBe(0)
    expect(r.polled).toBe(1)
  })

  it('one broken order does not stop the others', async () => {
    const env = makeEnv()
    const other = 'pl_xmrAlertTest02'
    await watched(env)
    const b = attempt({ orderId: 'xmr_bbbbbbbbbbbbbbbbbbbbbbbb' })
    await addXmrOpenOrder(env, b, other, T0 - 1) // due first
    await casUpdate(env, swapKey(other), () => ({ op: 'set', value: 'not json', result: null }), linkInstance(other))
    const r = await sweepXmrOpenOrders(env, T0 + POLL, deps())
    expect(r.errors).toBe(1)
    expect(r.polled).toBe(1)
  })

  it('an unreadable store makes the sweep a no-op, not a throw', async () => {
    const env = makeEnv({ ATOMIC_STORE: { idFromName: () => ({}), get: () => ({ fetch: async () => { throw new Error('do down') } }) } })
    const r = await sweepXmrOpenOrders(env, T0, deps())
    expect(r.errors).toBe(1)
  })

  it('polls at most scanBatch orders per tick', async () => {
    const env = makeEnv()
    for (let i = 0; i < 7; i++) {
      const linkId = `pl_xmrAlertBatch${i}`
      const a = attempt({ orderId: `xmr_${String(i).repeat(24)}` })
      await seed(env, a, linkId)
      await addXmrOpenOrder(env, a, linkId, T0)
    }
    const r = await sweepXmrOpenOrders(env, T0 + POLL, deps())
    expect(r.open).toBe(7)
    expect(r.polled).toBe(XMR_ALERT_LIMITS.scanBatch)
  })

  it('mode off does no work', async () => {
    const env = makeEnv()
    await watched(env)
    let reads = 0
    const r = await sweepXmrOpenOrders({ ...env, XMR_BETA_MODE: 'off' } as Env, T0 + POLL, deps({ readSwap: async () => { reads++; return null } }))
    expect(r).toEqual({ open: 0, polled: 0, alerts: 0, removed: 0, errors: 0, undelivered: 0, released: 0 })
    expect(reads).toBe(0)
  })

  it('drops an entry whose attempt is gone', async () => {
    const env = makeEnv()
    await addXmrOpenOrder(env, attempt(), PL, T0)
    const r = await sweepXmrOpenOrders(env, T0 + POLL, deps())
    expect(r.removed).toBe(1)
    expect(sent).toHaveLength(0)
  })

  it('an undelivered final alert is not deduped and the entry is not dropped until delivered', async () => {
    const env = makeEnv()
    await watched(env, attempt({ refundAddressProvided: false }))
    const d = deps({ view: () => view({ providerState: 'failed', state: 'failed', final: true }) })
    deliver = false
    const r = await sweepXmrOpenOrders(env, T0 + POLL, d)
    expect(r.undelivered).toBe(1)
    expect(r.removed).toBe(0)
    expect((await listXmrOpenOrders(env))[0].alerted).toEqual({})
    deliver = true
    const r2 = await sweepXmrOpenOrders(env, T0 + 2 * POLL, d)
    expect(r2.removed).toBe(1)
    expect(sent.filter((t) => t.includes('XMR swap failed'))).toHaveLength(1)
  })

  it('age cap: an undelivered "still open" alert keeps the entry until the absolute ceiling', async () => {
    const env = makeEnv()
    await watched(env)
    deliver = false
    const past = T0 + XMR_ALERT_LIMITS.indexMaxAgeMs + 60_000
    expect((await sweepXmrOpenOrders(env, past, deps())).removed).toBe(0)
    const ceiling = T0 + XMR_ALERT_LIMITS.indexMaxAgeMs + XMR_ALERT_LIMITS.undeliveredGraceMs + 60_000
    expect((await sweepXmrOpenOrders(env, ceiling, deps())).removed).toBe(1)
  })

  it('the index entry key is the documented prefix', () => {
    expect(xmrOpenKey('xmr_1')).toBe('xmr-open:v1:xmr_1')
  })
})

describe('admin open list', () => {
  const req = (token?: string) =>
    new Request('https://apiserver.mpprouter.dev/v1/services/rozo-agent-api/xmr-beta/admin/open', {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
  const auth = (r: Request, e: Env) => r.headers.get('Authorization') === `Bearer ${(e as any).USAGE_READ_TOKEN}`

  it('requires the read-only token and lists ids without addresses', async () => {
    const env = makeEnv()
    await watched(env)
    expect((await handleXmrBetaAdminOpen(req(), env, auth)).status).toBe(401)
    const res = await handleXmrBetaAdminOpen(req('read-token-for-tests'), env, auth)
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(JSON.parse(text).orders[0]).toMatchObject({ orderId: 'xmr_aaaaaaaaaaaaaaaaaaaaaaaa', providerSwapId: 'wg_order_123', rozoPaymentId: ROZO_ID })
    assertNoSecrets(text)
  })
})

// ── Quote health ─────────────────────────────────────────────────────────────

describe('quote health', () => {
  const M = 60_000

  it('alerts once when a provider errored for 15 min with 5 attempts, repeats hourly, then recovers', () => {
    let s = {}
    const all: string[] = []
    const step = (t: number, failed: boolean) => {
      const r = stepQuoteHealth(s, { 'err:wagyu': failed }, t)
      s = r.next
      all.push(...r.actions.map((a) => a.kind))
    }
    for (let i = 0; i <= 4; i++) step(T0 + i * 4 * M, true) // 0..16 min, 5 attempts
    expect(all).toEqual(['alert'])
    for (let t = 26; t < 76; t += 10) step(T0 + t * M, true)
    expect(all).toEqual(['alert'])
    step(T0 + 16 * M + 60 * M, true)
    expect(all).toEqual(['alert', 'repeat'])
    step(T0 + 90 * M, false)
    expect(all).toEqual(['alert', 'repeat', 'recovered'])
  })

  it('a quiet gap starts a fresh streak but keeps the alerted flag, so recovery is still sent', () => {
    let s = {}
    for (let i = 0; i <= 4; i++) s = stepQuoteHealth(s, { noroute: true }, T0 + i * 8 * M).next
    const gap = stepQuoteHealth(s, { noroute: true }, T0 + 32 * M + 3 * 60 * M)
    expect(gap.actions).toEqual([])
    expect(stepQuoteHealth(gap.next, { noroute: false }, T0 + 4 * 60 * M).actions.map((a) => a.kind)).toEqual(['recovered'])
  })

  it('needs both the window and the minimum attempts; providers are separate', () => {
    let s = {}
    const acts: string[] = []
    for (let i = 0; i < 4; i++) {
      const r = stepQuoteHealth(s, { 'err:wagyu': true, 'err:changenow': false }, T0 + i * 6 * M)
      s = r.next
      acts.push(...r.actions.map((a) => `${a.series}:${a.kind}`))
    }
    expect(acts).toEqual([]) // 4 attempts over 18 min
    const r = stepQuoteHealth(s, { 'err:wagyu': true, 'err:changenow': false }, T0 + 24 * M)
    expect(r.actions.map((a) => `${a.series}:${a.kind}`)).toEqual(['err:wagyu:alert'])
  })

  it('NO_ROUTE uses its own 30 min window', () => {
    let s = {}
    const acts: string[] = []
    for (let i = 0; i < 6; i++) {
      const r = stepQuoteHealth(s, { noroute: true }, T0 + i * 5 * M) // up to 25 min
      s = r.next
      acts.push(...r.actions.map((a) => a.kind))
    }
    expect(acts).toEqual([])
    expect(stepQuoteHealth(s, { noroute: true }, T0 + 31 * M).actions.map((a) => a.kind)).toEqual(['alert'])
  })

  it('quoteObservation: below-minimum is an answer, network and 429 are outages', () => {
    const q = (provider: 'wagyu' | 'changenow', available: boolean, error: string | null) => ({ provider, available, error }) as any
    expect(quoteObservation([q('wagyu', false, 'network_TimeoutError'), q('wagyu', false, 'http_429')], 'all_providers_unavailable'))
      .toEqual({ noroute: true, 'err:wagyu': true })
    expect(quoteObservation([q('changenow', false, 'http_400_deposit_too_small'), q('changenow', false, 'http_400_deposit_too_small')], 'no_eligible_quote'))
      .toEqual({ noroute: true, 'err:changenow': false })
    expect(quoteObservation([q('wagyu', true, null)], 'ok')).toEqual({ noroute: false, 'err:wagyu': false })
    expect(isProviderOutageError('not_configured')).toBe(false)
    expect(isProviderOutageError('http_503')).toBe(true)
  })

  it('an undelivered first quote alert is tried again on the next failing round', async () => {
    const env = makeEnv()
    deliver = false
    for (let i = 0; i <= 4; i++) await recordQuoteHealth(env, { 'err:wagyu': true }, T0 + i * 4 * 60_000)
    expect(failed).toHaveLength(1)
    deliver = true
    await recordQuoteHealth(env, { 'err:wagyu': true }, T0 + 20 * 60_000)
    expect(sent.filter((t) => t.includes('every wagyu quote call errored'))).toHaveLength(1)
  })

  it('recordQuoteHealth persists the streak and sends the alert and recovery', async () => {
    const env = makeEnv()
    for (let i = 0; i <= 5; i++) await recordQuoteHealth(env, { 'err:changenow': true }, T0 + i * 4 * 60_000)
    expect(sent.filter((t) => t.includes('every changenow quote call errored'))).toHaveLength(1)
    await recordQuoteHealth(env, { 'err:changenow': false }, T0 + 30 * 60_000)
    expect(sent.filter((t) => t.includes('recovered'))).toHaveLength(1)
  })
})

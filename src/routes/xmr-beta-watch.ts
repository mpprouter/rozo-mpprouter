/**
 * XMR Beta open-order watch: an index of XMR orders whose deposit address was
 * shown, scanned on the existing 2-minute cron, so a failed, stuck, late or
 * mismatched swap reaches the ops chat even when nobody polls the status page.
 *
 * READ-ONLY towards money: it reads the provider (the same readSwap the
 * status route uses), the router's fulfillment record and the Coinbase link,
 * and sends alerts. It never changes an attempt, a lock, a daily-cap
 * reservation, a fulfillment record or anything in Rozo Intents. Its only
 * writes are its own index entries.
 *
 * Storage: ATOMIC_STORE default instance, key `xmr-open:v1:<orderId>` (listed
 * with casScan like the Celo retry queue). The entry holds public ids and
 * timestamps only: never the provider credential or any address (those are
 * read from the per-link record at poll time).
 *
 * Bounds per cron tick: one scan, at most XMR_ALERT_LIMITS.scanBatch orders,
 * each polled at most every XMR_ALERT_LIMITS.pollEveryMs. Every order is
 * polled inside its own try/catch; nothing here throws out of the cron.
 */

import type { Env } from '../index'
import { casDeleteIfValue, casScan, casUpdate } from './stripe-atomic'
import { fetchCoinbasePayment, loadRecord, pickCoinbaseCallerSafe } from './webhook'
import { readSwap, type ProviderOrderView } from './xmr-beta-providers'
import { isTestPaymentId } from './native-sources'
import { parseXmrAtomic, type XmrChainId, type XmrProvider } from './xmr-beta-pricing'
import {
  DEADLINE_HIT,
  readLinkRecord,
  rebookDailyReservation,
  releaseAbandonedReservation,
  withDeadline,
  xmrBetaMode,
  type XmrAttempt,
} from './xmr-beta-store'

const COINBASE_READ_MS = 6_000
import { XMR_ALERT_LIMITS, sendXmrAlert, xmrIdsOf, type XmrAlertIds } from './xmr-beta-alerts'

export const XMR_OPEN_PREFIX = 'xmr-open:v1:'
export const xmrOpenKey = (orderId: string) => `${XMR_OPEN_PREFIX}${orderId}`

export interface XmrOpenEntry {
  v: 1
  orderId: string
  linkId: string
  provider: XmrProvider
  providerOrderId: string | null
  rozoPaymentId: string | null
  chainId: XmrChainId
  activatedAt: number
  nextPollAt: number
  /** First poll that saw the provider report a deposit. */
  depositSeenAt?: number
  /** First poll that saw the provider report USDC sent. */
  usdcSentSeenAt?: number
  /** Provider status unreadable since (reset on a good read). */
  unreadableSince?: number
  /** Condition to the time it was alerted: each condition alerts once per order. */
  alerted: Record<string, number>
  /** UTC day the daily-cap reservation was booked on (absent: never released by the watch). */
  reservedDay?: string
  /** Outcome of the abandoned-order release, once done. */
  released?: 'released' | 'absent' | 'day_over' | 'kept'
  /** The provider's own deposit deadline as answered at create time (null: not given). */
  providerExpiresAt?: number | null
  /** First poll that saw any money evidence; latched, blocks any release for good. */
  moneySeenAt?: number
  /** Money showed up and the re-book step ran (booked back, already present, or day over). */
  rebooked?: boolean
  /** The order completed after its reservation was released: how it was booked. */
  late?: 'rebooked' | 'day_over' | 'error'
}

// Conditions that mean money moved or may have moved for this order: any of
// them (alerted now or before) blocks a reservation release.
const DEPOSIT_CONDITIONS = ['failed', 'refunded', 'late_deposit', 'amount', 'review', 'stuck', 'unsettled', 'link_paid_elsewhere']

function hasAtomicStore(env: Env): boolean {
  return Boolean((env as { ATOMIC_STORE?: unknown }).ATOMIC_STORE)
}

export function parseOpenEntry(raw: string | null): XmrOpenEntry | null {
  if (!raw) return null
  try {
    const e = JSON.parse(raw) as XmrOpenEntry
    if (e && e.v === 1 && typeof e.orderId === 'string' && typeof e.linkId === 'string' && typeof e.activatedAt === 'number') {
      return { ...e, alerted: e.alerted && typeof e.alerted === 'object' ? e.alerted : {} }
    }
    return null
  } catch {
    return null
  }
}

/**
 * Add an order that just became active. First poll one interval later (the
 * user is still sending XMR). Throws on store error (caller alerts).
 */
export async function addXmrOpenOrder(
  env: Env,
  a: XmrAttempt,
  linkId: string,
  now = Date.now(),
  reservedDay?: string | null,
  providerExpiresAt?: string | null,
): Promise<void> {
  const providerExp = providerExpiresAt ? Date.parse(providerExpiresAt) : NaN
  const entry: XmrOpenEntry = {
    v: 1,
    orderId: a.orderId,
    linkId,
    provider: a.provider,
    providerOrderId: a.providerOrderId ?? null,
    rozoPaymentId: a.rozoPaymentId ?? null,
    chainId: a.chainId,
    activatedAt: now,
    nextPollAt: now + XMR_ALERT_LIMITS.pollEveryMs,
    alerted: {},
    ...(reservedDay && /^\d{4}-\d{2}-\d{2}$/.test(reservedDay) ? { reservedDay } : {}),
    providerExpiresAt: Number.isFinite(providerExp) ? providerExp : null,
  }
  await casUpdate<void>(env, xmrOpenKey(a.orderId), (cur) =>
    parseOpenEntry(cur) ? { op: 'noop', result: undefined } : { op: 'set', value: JSON.stringify(entry), result: undefined },
  )
}

export async function listXmrOpenOrders(env: Env): Promise<XmrOpenEntry[]> {
  const values = await casScan(env, XMR_OPEN_PREFIX)
  return values.map(parseOpenEntry).filter((e): e is XmrOpenEntry => e !== null)
}

// ── Dependencies (injectable for tests) ──────────────────────────────────────

export interface WatchDeps {
  readSwap: (env: Env, provider: XmrProvider, providerOrderId: string, credential: string | null, chainId: XmrChainId) => Promise<ProviderOrderView | null>
  /** Router fulfillment status of the Coinbase link, null when there is no record. */
  fulfillmentStatus: (env: Env, linkId: string) => Promise<string | null>
  /** True when Coinbase reports the link settled; null when unreadable. */
  coinbaseSettled: (linkId: string) => Promise<boolean | null>
}

export const defaultWatchDeps: WatchDeps = {
  readSwap: (env, p, id, cred, chain) => readSwap(env, p, id, cred, chain),
  fulfillmentStatus: async (env, linkId) => (await loadRecord(env, linkId))?.status ?? null,
  coinbaseSettled: async (linkId) => {
    // fetchCoinbasePayment has no timeout of its own: bound it here.
    const raw = await withDeadline(fetchCoinbasePayment(linkId), COINBASE_READ_MS)
    if (!raw || raw === DEADLINE_HIT) return null
    return pickCoinbaseCallerSafe(raw)?.settled === true
  },
}

// ── Conditions ───────────────────────────────────────────────────────────────

const SETTLED = new Set(['paid', 'test_settled'])
// Statuses in which the router itself sent (or may have sent) pay-invoice:
// a settled Coinbase link is then most likely ours, not someone else's.
const ROUTER_PAYING = new Set(['paying', 'capture_pending', 'pay_invoice_unknown', 'paid', 'test_settled', 'manual_review'])
const DEPOSIT_STATES = new Set(['deposit_detected', 'swapping', 'usdc_sent', 'underpaid'])

export interface WatchAlert {
  cond: string
  title: string
  lines: string[]
}

export interface PollVerdict {
  /** Entry fields to store (timestamps). */
  patch: Partial<Pick<XmrOpenEntry, 'depositSeenAt' | 'usdcSentSeenAt' | 'unreadableSince'>>
  alerts: WatchAlert[]
  /** Drop the entry after the alerts (final). */
  remove: null | 'settled' | 'failed_or_refunded' | 'expired_unpaid'
  /** Window over, no deposit yet: next poll after lateDepositPollMs. */
  slowPoll?: boolean
  /**
   * Never paid, as far as can be known: no deposit observed now or before,
   * and the provider deposit window, the link lock and the Rozo order expiry
   * plus the Intents 60 min grace have all passed. Its daily-cap reservation
   * may be released.
   */
  abandoned?: boolean
}

/** Intents still accepts a payin this long after the Rozo order expires. */
const INTENTS_SETTLEMENT_GRACE_MS = 60 * 60_000

/**
 * Earliest moment an unpaid order counts as abandoned; null when unknown.
 * Always: the link lock and the Rozo order expiry plus the Intents grace.
 * With `providerDeadline` (the provider's own deposit deadline, as it
 * answered at create time; attempt.expiresAt is clamped to the Rozo window so
 * it is not used): also that deadline, and unknown means never.
 */
export function abandonAfter(attempt: XmrAttempt, providerDeadline?: number | null): number | null {
  const times = [
    typeof attempt.lockUntil === 'number' ? attempt.lockUntil : NaN,
    attempt.rozoExpiresAt ? Date.parse(attempt.rozoExpiresAt) + INTENTS_SETTLEMENT_GRACE_MS : NaN,
  ]
  if (providerDeadline !== undefined) times.push(typeof providerDeadline === 'number' ? providerDeadline : NaN)
  // Every input must be known: a missing one is not evidence the window is over.
  if (times.some((t) => !Number.isFinite(t))) return null
  return Math.max(...times)
}

function mins(ms: number): number {
  return Math.round(ms / 60_000)
}

/**
 * Pure decision for one poll (exported for tests). `view` null = provider
 * unreadable. Conditions already in `entry.alerted` are not repeated.
 */
export function judgeXmrPoll(input: {
  entry: XmrOpenEntry
  attempt: XmrAttempt
  view: ProviderOrderView | null
  fulfillment: string | null
  now: number
}): PollVerdict {
  const { entry, attempt, view, fulfillment, now } = input
  const out: PollVerdict = { patch: {}, alerts: [], remove: null }
  const add = (cond: string, title: string, lines: string[]) => {
    if (!entry.alerted[cond]) out.alerts.push({ cond, title, lines })
  }
  if (fulfillment && SETTLED.has(fulfillment)) {
    out.remove = 'settled'
    return out
  }
  // Provider says expired: its own window is over, the Rozo-side windows must
  // be over too. Provider unreadable or still "awaiting": its recorded
  // deposit deadline must also have passed (unknown deadline: no release).
  const ourWindows = abandonAfter(attempt)
  const allWindows = abandonAfter(attempt, entry.providerExpiresAt ?? null)
  const noMoneyEver = entry.moneySeenAt === undefined && entry.depositSeenAt === undefined && entry.usdcSentSeenAt === undefined && fulfillment === null
  const windowsOver = allWindows !== null && now > allWindows
  if (!view) {
    const since = entry.unreadableSince ?? now
    out.patch.unreadableSince = since
    // The provider cannot say: abandoned only when every window is over and
    // no deposit was ever seen (by any earlier poll) and no router record.
    if (windowsOver && noMoneyEver) out.abandoned = true
    if (now - since >= XMR_ALERT_LIMITS.providerUnreadableMs) {
      add('unreadable', `⚠️ swap status unreadable at ${attempt.provider} for ${mins(now - since)} min`, [
        'The provider status API keeps failing for this order. Check the swap on the provider side by its swap ID.',
      ])
    }
    return out
  }
  if (entry.unreadableSince !== undefined) out.patch.unreadableSince = undefined

  // A reported amount of zero is "no deposit" (Wagyu reports '0' on expired
  // orders nobody paid); an unreadable amount counts as not reported.
  const receivedPositive = view.xmrReceived !== null && (parseXmrAtomic(view.xmrReceived) ?? 0n) > 0n
  const observed = DEPOSIT_STATES.has(view.state) || (receivedPositive && view.state !== 'awaiting_deposit')
  const depositSeenAt = entry.depositSeenAt ?? (observed ? now : undefined)
  if (depositSeenAt !== undefined && entry.depositSeenAt === undefined) out.patch.depositSeenAt = depositSeenAt
  const ps = view.providerState
  const refundOnFile = attempt.refundAddressProvided !== false

  // Row 4: swap failed or refunded.
  const failedOrRefund = ps === 'failed' || ps === 'refunded' || view.state === 'failed' || view.state === 'refunding' || view.state === 'refunded'
  if (failedOrRefund) {
    const what = view.state === 'refunded' || ps === 'refunded' ? 'refunded' : view.state === 'refunding' ? 'being refunded' : 'failed'
    // A completed refund is its own condition, so "failed" or "being
    // refunded" followed by "refunded" alerts twice (once each).
    add(what === 'refunded' ? 'refunded' : 'failed', `🚨 XMR swap ${what} at ${attempt.provider} (provider status ${ps})`, [
      `XMR received by the provider: ${view.xmrReceived ?? 'none reported'}. No USDC is expected for this order unless the provider recovers it.`,
      refundOnFile
        ? 'A refund address was given at order time, so the provider refunds to it. Confirm the refund, then tell the customer.'
        : 'NO refund address on file: manual follow-up with the provider is needed (contact them with the swap ID).',
    ])
    // Only a final provider state ends the watch: a non-final "failed" (Wagyu
    // can still recover or refund) keeps being scanned up to the age cap.
    if (view.final && view.state !== 'usdc_sent') out.remove = 'failed_or_refunded'
  }

  // Rows 2, 3: deposit after the window, or a different amount than quoted.
  // Wagyu reports a late deposit as expired + observed (normalized to
  // "review"), sometimes before the amount is readable.
  if (ps === 'expired' && (receivedPositive || view.state === 'review')) {
    add('late_deposit', `⚠️ XMR deposit arrived after the deposit window (${attempt.provider} status expired)`, [
      `XMR received: ${view.xmrReceived ?? 'observed, amount not reported yet'}; quoted: ${fmtXmrAtomic(attempt.xmrAtomic)}. The provider holds it; nothing swaps on its own.`,
      'Contact the provider with the swap ID: refund to the customer, or swap by hand to this order (check the Rozo order is still payable first).',
    ])
  }
  if (observed) {
    const got = receivedPositive ? parseXmrAtomic(view.xmrReceived) : null
    const quoted = BigInt(attempt.xmrAtomic)
    const off = got !== null && quoted > 0n && abs(got - quoted) * 10_000n > quoted * XMR_ALERT_LIMITS.depositToleranceBps
    if (off || view.state === 'underpaid') {
      add('amount', `⚠️ XMR deposit differs from the quoted amount (${attempt.provider})`, [
        `XMR received: ${view.xmrReceived ?? 'unknown'}; quoted: ${fmtXmrAtomic(attempt.xmrAtomic)}${view.state === 'underpaid' ? '; the provider paused it as below its minimum' : ''}.`,
        'Less XMR means less USDC (Rozo covers at most 3%, Rozo Intents accepts at most 1 USD short); more may land as overpay. Watch the Rozo order.',
      ])
    }
  }

  // Provider needs attention for another reason (action required, paused,
  // completed in the wrong asset, unknown status).
  if (view.state === 'review' && !failedOrRefund && ps !== 'expired') {
    add('review', `⚠️ XMR swap needs attention at ${attempt.provider} (provider status ${ps})`, [
      `XMR received: ${view.xmrReceived ?? 'none reported'}. Check the swap on the provider side by its swap ID${refundOnFile ? '' : ' (no refund address on file: the provider may be waiting for one)'}.`,
    ])
  }

  // Row 5: stuck after the deposit.
  if (depositSeenAt !== undefined && (view.state === 'deposit_detected' || view.state === 'swapping') && now - depositSeenAt >= XMR_ALERT_LIMITS.stuckAfterDepositMs) {
    add('stuck', `⚠️ XMR swap stuck at ${attempt.provider}: deposit seen ${mins(now - depositSeenAt)} min ago, still ${ps}`, [
      'No USDC yet. Check the swap with the provider by its swap ID.',
    ])
  }

  // Rows 6, 7, 8: provider says USDC sent, invoice still not paid here.
  if (view.state === 'usdc_sent') {
    const sentSeen = entry.usdcSentSeenAt ?? now
    if (entry.usdcSentSeenAt === undefined) out.patch.usdcSentSeenAt = sentSeen
    if (now - sentSeen >= XMR_ALERT_LIMITS.unsettledAfterUsdcSentMs) {
      add('unsettled', `🚨 provider sent the USDC ${mins(now - sentSeen)}+ min ago but the Coinbase invoice is NOT paid (router state ${fulfillment ?? 'none'})`, [
        `USDC sent by the provider: ${view.usdcSent ?? 'unknown'}${view.payoutTxHash ? `, tx ${view.payoutTxHash}` : ''}.`,
        'Likely late arrival, underpay beyond 1 USD or overpay beyond the band, which Rozo Intents refuses or cannot match.',
        `Check Rozo Intents alerts "Payin refused on amount" / "NO matching order" for this order's receive address (look it up from the Rozo payment).`,
      ])
    }
  }

  // Row 1: never paid. After the window the watch keeps polling slowly for a
  // late deposit (Wagyu "expired" is not final), then closes silently. The
  // attempt itself is not touched.
  if (!observed && !failedOrRefund && (view.state === 'expired' || view.state === 'awaiting_deposit')) {
    const windowEnd = typeof attempt.lockUntil === 'number' ? attempt.lockUntil : attempt.expiresAt ? Date.parse(attempt.expiresAt) : NaN
    if (Number.isFinite(windowEnd) && now > windowEnd) {
      if (now - windowEnd >= XMR_ALERT_LIMITS.lateDepositGraceMs) out.remove = 'expired_unpaid'
      else out.slowPoll = true
    }
    const providerSaysOver = view.state === 'expired' && ourWindows !== null && now > ourWindows
    if ((providerSaysOver || windowsOver) && noMoneyEver) out.abandoned = true
  }
  return out
}

function abs(x: bigint): bigint {
  return x < 0n ? -x : x
}

function fmtXmrAtomic(s: string): string {
  try {
    const a = BigInt(s)
    const unit = 10n ** 12n
    return `${a / unit}.${(a % unit).toString().padStart(12, '0').replace(/0+$/, '') || '0'}`
  } catch {
    return '?'
  }
}

// ── Cron ─────────────────────────────────────────────────────────────────────

export interface WatchRunResult {
  open: number
  polled: number
  alerts: number
  removed: number
  errors: number
  /** Alerts the channel did not confirm (re-sent on a later poll). */
  undelivered: number
  /** Daily-cap reservations released for abandoned orders. */
  released: number
}

/** Claim the poll: move nextPollAt forward atomically. Returns the claimed entry and its stored value. */
async function claimPoll(env: Env, orderId: string, now: number): Promise<{ entry: XmrOpenEntry; raw: string } | null> {
  return casUpdate(env, xmrOpenKey(orderId), (cur) => {
    const e = parseOpenEntry(cur)
    if (!e || e.nextPollAt > now) return { op: 'noop', result: null }
    const next: XmrOpenEntry = { ...e, nextPollAt: now + XMR_ALERT_LIMITS.pollEveryMs }
    const raw = JSON.stringify(next)
    return { op: 'set', value: raw, result: { entry: next, raw } }
  })
}

/** Store the poll outcome; returns the stored value (for a later exact delete). */
async function storeEntry(env: Env, orderId: string, expectedRaw: string, next: XmrOpenEntry): Promise<string | null> {
  return casUpdate(env, xmrOpenKey(orderId), (cur) => {
    if (cur !== expectedRaw) return { op: 'noop', result: null }
    const raw = JSON.stringify(next)
    return { op: 'set', value: raw, result: raw }
  })
}

async function removeEntry(env: Env, orderId: string, raw: string): Promise<boolean> {
  return casDeleteIfValue(env, xmrOpenKey(orderId), raw)
}

async function pollOne(env: Env, claimed: { entry: XmrOpenEntry; raw: string }, now: number, deps: WatchDeps, res: WatchRunResult): Promise<void> {
  const { entry } = claimed
  let raw = claimed.raw
  const baseIds: XmrAlertIds = {
    orderId: entry.orderId,
    provider: entry.provider,
    providerOrderId: entry.providerOrderId,
    rozoPaymentId: entry.rozoPaymentId,
    linkId: entry.linkId,
  }
  const sendAll = async (alerts: WatchAlert[], ids: XmrAlertIds): Promise<Record<string, number>> => {
    // Only a confirmed delivery marks a condition: an undelivered one is sent
    // again on the next poll.
    const done: Record<string, number> = {}
    for (const a of alerts) {
      if (await sendXmrAlert(env, a.title, a.lines, ids)) {
        done[a.cond] = now
        res.alerts++
      } else {
        res.undelivered++
      }
    }
    return done
  }

  // Hard age cap: one final alert, then the entry goes (never silently). If
  // that alert cannot be delivered the entry stays for the next poll, up to
  // the absolute ceiling (bounds the index when the channel is down for days).
  const age = now - entry.activatedAt
  if (age > XMR_ALERT_LIMITS.indexMaxAgeMs) {
    let delivered = Boolean(entry.alerted.max_age)
    if (!delivered) {
      delivered = await sendXmrAlert(env, `⚠️ XMR order still open after ${Math.round(XMR_ALERT_LIMITS.indexMaxAgeMs / 3_600_000)} h: watch stopped`, [
        `Conditions already alerted: ${Object.keys(entry.alerted).join(', ') || 'none'}. Check the swap and the Rozo order by hand; this order is no longer watched.`,
      ], baseIds)
      if (delivered) res.alerts++
      else res.undelivered++
    }
    if (delivered || age > XMR_ALERT_LIMITS.indexMaxAgeMs + XMR_ALERT_LIMITS.undeliveredGraceMs) {
      if (!delivered) console.warn('[xmr-watch] dropping watch past the absolute age ceiling without a delivered alert', entry.orderId)
      if (await removeEntry(env, entry.orderId, raw)) res.removed++
    }
    return
  }

  const rec = await readLinkRecord(env, entry.linkId)
  const attempt = rec.attempts.find((a) => a.orderId === entry.orderId) ?? null
  if (!attempt || (attempt.state !== 'active' && attempt.state !== 'released')) {
    // Not an order with a shown address any more (record trimmed or never
    // activated): nothing to watch.
    console.warn('[xmr-watch] attempt not found or not active; dropping watch', entry.orderId)
    if (await removeEntry(env, entry.orderId, raw)) res.removed++
    return
  }
  const ids = xmrIdsOf(attempt, entry.linkId)
  // A failed read is not "no record": it blocks a reservation release below.
  let fulfillmentKnown = true
  const fulfillment = await deps.fulfillmentStatus(env, entry.linkId).catch(() => {
    fulfillmentKnown = false
    return null
  })
  let view: ProviderOrderView | null = null
  if (attempt.providerOrderId) {
    try {
      view = await deps.readSwap(env, attempt.provider, attempt.providerOrderId, attempt.credential ?? null, attempt.chainId)
    } catch {
      view = null
    }
  }
  res.polled++
  const verdict = judgeXmrPoll({ entry, attempt, view, fulfillment, now })

  // Link paid by someone else: the Coinbase link is settled while the router
  // has not paid it. Read only while this order still needs watching.
  const extra: WatchAlert[] = []
  // An internal rozotest_ invoice has no Coinbase link: never read Coinbase for it.
  if (!verdict.remove && !entry.alerted.link_paid_elsewhere && !(fulfillment && ROUTER_PAYING.has(fulfillment)) && !isTestPaymentId(entry.linkId)) {
    const settled = await deps.coinbaseSettled(entry.linkId).catch(() => null)
    if (settled === true) {
      extra.push({
        cond: 'link_paid_elsewhere',
        title: '🚨 Coinbase link already paid, but NOT by this router, while the XMR swap is open',
        lines: [
          `Router state: ${fulfillment ?? 'none'}. If the swap still delivers USDC, the Rozo order gets money for an invoice that is already paid.`,
          'Check who paid the link and tell the customer; any refund of the USDC is a manual decision.',
        ],
      })
    }
  }

  // Daily-cap reservation of an abandoned order (founder decision 2026-12-09).
  // Money evidence: a deposit or USDC seen now or earlier, a router record, or
  // any money-related condition alerted now or earlier.
  const moneySeen =
    entry.moneySeenAt !== undefined ||
    entry.depositSeenAt !== undefined || verdict.patch.depositSeenAt !== undefined ||
    entry.usdcSentSeenAt !== undefined || verdict.patch.usdcSentSeenAt !== undefined ||
    fulfillment !== null ||
    DEPOSIT_CONDITIONS.some((c) => entry.alerted[c] !== undefined || [...verdict.alerts, ...extra].some((a) => a.cond === c))
  let released = entry.released
  if (entry.reservedDay && released === undefined && verdict.abandoned && !moneySeen && fulfillmentKnown) {
    try {
      // Idempotent CAS on the budget record: a second tick or a retry finds
      // the reservation absent and changes nothing.
      released = await releaseAbandonedReservation(env, entry.reservedDay, entry.orderId)
      if (released === 'released') res.released++
    } catch {
      released = undefined // store error: the reservation stays (conservative), retried next poll
    }
  }
  // Completed after its reservation was given back: never block or change
  // the payment; book the amount back to its original day when that day is
  // still running, and alert once. The budget record itself is the proof of
  // a release: the re-book is attempted whenever money shows up, whether or
  // not this entry managed to store its `released` mark ('present' = it was
  // never released: nothing to do). The re-book is tracked apart from the
  // alert, so a store error is retried on later polls.
  const knownReleased = released === 'released' || released === 'absent'
  let rebookDone = entry.rebooked === true
  let late = entry.late
  if (entry.reservedDay && moneySeen && !rebookDone) {
    try {
      const r = await rebookDailyReservation(env, entry.reservedDay, entry.orderId, BigInt(attempt.grossCents))
      rebookDone = true
      if (r === 'rebooked') late = 'rebooked'
      else if (r === 'day_over' && knownReleased) late = 'day_over'
    } catch {
      if (knownReleased && late === undefined) late = 'error'
    }
  }
  if (late !== undefined && !entry.alerted.completed_after_release) {
    extra.push({
      cond: 'completed_after_release',
      title: '⚠️ XMR order paid or deposited AFTER its daily-cap reservation was released',
      lines: [
        `The reservation (UTC ${entry.reservedDay}) had been released as abandoned; the payment is not blocked.`,
        late === 'rebooked'
          ? `Booked back to UTC ${entry.reservedDay}: that day's total may exceed the cap by this order's amount.`
          : late === 'day_over'
            ? `UTC ${entry.reservedDay} is over, so it was not booked back: that day's total exceeded the cap by up to this order's amount.`
            : 'Booking it back failed (store error): retried on the next polls; until then that day may exceed the cap by this order\'s amount.',
      ],
    })
  }
  const rebookPending = Boolean(entry.reservedDay) && moneySeen && !rebookDone

  const pending = [...verdict.alerts, ...extra]
  const done = await sendAll(pending, ids)
  const allDelivered = pending.every((a) => done[a.cond] !== undefined)
  // A final state is dropped only once its alerts are delivered and any
  // re-book is done; otherwise the entry stays (the age ceiling bounds it).
  if (verdict.remove && allDelivered && !rebookPending) {
    if (await removeEntry(env, entry.orderId, raw)) res.removed++
    return
  }
  const next: XmrOpenEntry = { ...entry, alerted: { ...entry.alerted, ...done }, ...(released !== undefined ? { released } : {}), ...(rebookDone ? { rebooked: true } : {}), ...(late !== undefined ? { late } : {}),
    ...(moneySeen && entry.moneySeenAt === undefined ? { moneySeenAt: now } : {}) }
  if (verdict.slowPoll) next.nextPollAt = now + XMR_ALERT_LIMITS.lateDepositPollMs
  for (const [k, v] of Object.entries(verdict.patch)) {
    if (v === undefined) delete (next as unknown as Record<string, unknown>)[k]
    else (next as unknown as Record<string, unknown>)[k] = v
  }
  const stored = await storeEntry(env, entry.orderId, raw, next)
  if (stored) raw = stored
}

/**
 * Cron entry point (2-minute cron). Never throws. Mode "off": no XMR work.
 */
export async function sweepXmrOpenOrders(env: Env, now = Date.now(), deps: WatchDeps = defaultWatchDeps): Promise<WatchRunResult> {
  const res: WatchRunResult = { open: 0, polled: 0, alerts: 0, removed: 0, errors: 0, undelivered: 0, released: 0 }
  try {
    if (xmrBetaMode(env) === 'off' || !hasAtomicStore(env)) return res
    const entries = await listXmrOpenOrders(env)
    res.open = entries.length
    const due = entries.filter((e) => e.nextPollAt <= now).sort((a, b) => a.nextPollAt - b.nextPollAt)
    for (const e of due.slice(0, XMR_ALERT_LIMITS.scanBatch)) {
      try {
        const claimed = await claimPoll(env, e.orderId, now)
        if (!claimed) continue
        await pollOne(env, claimed, now, deps, res)
      } catch (err) {
        res.errors++
        console.warn(`[xmr-watch] ${e.orderId} poll error (non-fatal): ${err instanceof Error ? err.name : 'error'}`)
      }
    }
  } catch (err) {
    res.errors++
    console.warn(`[xmr-watch] sweep error (non-fatal): ${err instanceof Error ? err.name : 'error'}`)
  }
  return res
}

// ── Read-only admin list ─────────────────────────────────────────────────────

/**
 * GET .../xmr-beta/admin/open with `Authorization: Bearer <USAGE_READ_TOKEN>`:
 * the open watch entries (public ids, state, ages). No addresses, no credential.
 */
export async function handleXmrBetaAdminOpen(request: Request, env: Env, authorized: (r: Request, e: Env) => boolean): Promise<Response> {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
  if (request.method !== 'GET') return json(405, { ok: false, code: 'METHOD_NOT_ALLOWED' })
  if (!authorized(request, env)) return json(401, { ok: false, code: 'UNAUTHORIZED' })
  if (!hasAtomicStore(env)) return json(503, { ok: false, code: 'SERVICE_UNAVAILABLE' })
  let entries: XmrOpenEntry[]
  try {
    entries = await listXmrOpenOrders(env)
  } catch {
    return json(503, { ok: false, code: 'SERVICE_UNAVAILABLE' })
  }
  const now = Date.now()
  return json(200, {
    ok: true,
    count: entries.length,
    orders: entries
      .sort((a, b) => a.activatedAt - b.activatedAt)
      .map((e) => ({
        orderId: e.orderId,
        provider: e.provider,
        providerSwapId: e.providerOrderId,
        rozoPaymentId: e.rozoPaymentId,
        linkId: e.linkId,
        chainId: e.chainId,
        ageMinutes: mins(now - e.activatedAt),
        depositSeenMinutesAgo: e.depositSeenAt ? mins(now - e.depositSeenAt) : null,
        usdcSentSeenMinutesAgo: e.usdcSentSeenAt ? mins(now - e.usdcSentSeenAt) : null,
        providerUnreadableMinutes: e.unreadableSince ? mins(now - e.unreadableSince) : null,
        nextPollInMinutes: Math.max(0, mins(e.nextPollAt - now)),
        alerted: Object.keys(e.alerted),
      })),
  })
}

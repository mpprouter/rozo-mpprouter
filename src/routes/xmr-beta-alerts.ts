/**
 * XMR Beta alerting: the ID block every XMR alert carries, the operational
 * thresholds (code constants, no env vars), the receipt-guard notes and the
 * quote-health counter.
 *
 * Alerting and alert bookkeeping only. Nothing here decides who is paid, how
 * much or when: the receipt guard (webhook.ts) still returns the same hold /
 * pass decisions; this module only reports them.
 *
 * Never placed in alert text: the Wagyu session credential, deposit (Monero)
 * addresses, receive addresses, refund addresses, payment link URLs.
 *
 * This module must not import webhook.ts (webhook.ts imports it).
 */

import type { Env } from '../index'
import { alertSinkConfigured, sendAlert } from '../utils/alert'
import { redactForAlert } from '../utils/alert-redaction'
import { casUpdate } from './stripe-atomic'
import {
  DEADLINE_HIT,
  patchAttempt,
  readLinkRecord,
  withDeadline,
  xmrBetaMode,
  type XmrAttempt,
} from './xmr-beta-store'

// ── Operational thresholds (agent-set, one place) ────────────────────────────

export const XMR_ALERT_LIMITS = {
  /** Each open XMR order is polled at the provider at most this often. */
  pollEveryMs: 10 * 60_000,
  /** At most this many open orders are polled per cron tick. */
  scanBatch: 5,
  /** Deposit seen at the provider, swap still not final after this: alert. */
  stuckAfterDepositMs: 2 * 3_600_000,
  /** Provider says USDC sent, invoice still not paid here after this: alert. */
  unsettledAfterUsdcSentMs: 30 * 60_000,
  /** Provider status unreadable for this long: alert. */
  providerUnreadableMs: 2 * 3_600_000,
  /** Watch entries older than this alert once ("still open") and are dropped. */
  indexMaxAgeMs: 48 * 3_600_000,
  /** If that final alert cannot be delivered, the entry is dropped anyway this much later. */
  undeliveredGraceMs: 24 * 3_600_000,
  /** Never-paid order: after the deposit window, keep watching this long for a late deposit, then drop silently. */
  lateDepositGraceMs: 24 * 3_600_000,
  /** Poll interval during that late-deposit grace. */
  lateDepositPollMs: 30 * 60_000,
  /** XMR received may differ from the quoted amount by this much (rounding). */
  depositToleranceBps: 10n,
  /** Quote calls to one provider all errored / rate limited for this long ... */
  quoteErrorWindowMs: 15 * 60_000,
  /** ... with at least this many attempts: alert. */
  quoteErrorMinAttempts: 5,
  /** Every quote request answered NO_ROUTE for this long ... */
  noRouteWindowMs: 30 * 60_000,
  /** ... with at least this many requests: alert. */
  noRouteMinAttempts: 5,
  /** While a quote-health condition lasts, repeat its alert at most this often. */
  quoteAlertRepeatMs: 60 * 60_000,
  /** Store reads made only for alert context give up after this. */
  contextReadMs: 2_000,
} as const

// ── ID block ─────────────────────────────────────────────────────────────────

export interface XmrAlertIds {
  orderId?: string | null
  provider?: string | null
  providerOrderId?: string | null
  rozoPaymentId?: string | null
  linkId?: string | null
}

/** Public identifiers only: anything else is replaced, never echoed. */
function safeId(v: unknown, max = 80): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim()
  if (!s || s.length > max || !/^[A-Za-z0-9:_.-]+$/.test(s)) return null
  return s
}

export function xmrIdsOf(a: Pick<XmrAttempt, 'orderId' | 'provider' | 'providerOrderId' | 'rozoPaymentId'>, linkId: string | null): XmrAlertIds {
  return {
    orderId: a.orderId,
    provider: a.provider,
    providerOrderId: a.providerOrderId ?? null,
    rozoPaymentId: a.rozoPaymentId ?? null,
    linkId,
  }
}

/**
 * The lines every XMR alert ends with. Only public ids, each checked against
 * a strict character set: an unexpected value prints as "unreadable", so no
 * address, credential or URL can reach the alert through here.
 */
export function formatXmrIdBlock(ids: XmrAlertIds): string {
  const show = (v: unknown, missing: string) => (v === null || v === undefined || v === '' ? missing : safeId(v) ?? 'unreadable')
  return [
    `XMR order: ${show(ids.orderId, 'none')}`,
    `Provider: ${show(ids.provider, 'unknown')}, swap ID: ${show(ids.providerOrderId, 'none yet')}`,
    `Rozo payment: ${show(ids.rozoPaymentId, 'unknown')}`,
    `Coinbase link: ${show(ids.linkId, 'unknown')}`,
  ].join('\n')
}

/**
 * Send one XMR Beta alert (ops chat). First line `[MPP Router] XMR Beta: <title>`,
 * then the body lines, then the ID block when ids are given. Never throws.
 * Returns true when an alert was handed to the sink.
 */
export async function sendXmrAlert(env: Env, title: string, lines: readonly string[] = [], ids?: XmrAlertIds): Promise<boolean> {
  const text = [`[MPP Router] XMR Beta: ${title}`, ...lines, ...(ids ? [formatXmrIdBlock(ids)] : [])].join('\n')
  try {
    if (!alertSinkConfigured(env)) {
      console.warn(`[xmr-beta] alert skipped (no alert channel): ${String(redactForAlert(text)).slice('[MPP Router] XMR Beta: '.length)}`)
      return false
    }
    // True only when the channel confirmed delivery: callers keep a condition
    // retryable (no dedupe mark, no index removal) until then.
    return (await sendAlert(env, redactForAlert(text))) === true
  } catch {
    console.warn('[xmr-beta] alert failed')
    return false
  }
}

export function fmtUsdc(atomic: bigint | null | undefined): string {
  if (atomic === null || atomic === undefined) return '?'
  const neg = atomic < 0n
  const a = neg ? -atomic : atomic
  const cents = (a + 5_000n) / 10_000n
  return `${neg ? '-' : ''}${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}`
}

/**
 * XMR ids for a Coinbase link when one of its XMR attempts (address shown)
 * paid into this Rozo order. Read only for alert context; null on any error,
 * timeout, mode "off", or a non-XMR order. Never throws.
 */
export async function xmrIdsForOrder(env: Env, linkId: string, rozoPaymentId: string | null | undefined): Promise<XmrAlertIds | null> {
  if (!rozoPaymentId || xmrBetaMode(env) === 'off') return null
  if (!(env as { ATOMIC_STORE?: unknown }).ATOMIC_STORE) return null
  try {
    const rec = await withDeadline(readLinkRecord(env, linkId), XMR_ALERT_LIMITS.contextReadMs)
    if (rec === DEADLINE_HIT) return null
    const a = rec.attempts.find((x) => x.rozoPaymentId === rozoPaymentId && (x.state === 'active' || x.state === 'released'))
    return a ? xmrIdsOf(a, linkId) : null
  } catch {
    return null
  }
}

// ── Receipt guard notes (reported by webhook.ts, decided there) ──────────────

export type XmrGuardNoteKind = 'hold_shortfall' | 'hold_record_unreadable' | 'hold_amount_unreadable' | 'covered'

export interface XmrGuardNote {
  kind: XmrGuardNoteKind
  linkId: string
  rozoPaymentId: string | null
  /** Null only for hold_record_unreadable (the record could not be read). */
  ids: XmrAlertIds | null
  receivedAtomic: bigint | null
  invoiceAtomic: bigint
  coverBps: bigint
}

const UNREADABLE_MARK_PREFIX = 'xmrb:alerted:record-unreadable:'
const UNREADABLE_MARK_TTL_S = 24 * 3600

/**
 * Claim "alerted" for (order, kind) once. XMR orders: a flag on the attempt in
 * the strongly consistent per-link record. Record unreadable: a 24 h KV marker
 * per link (eventually consistent, so a rare duplicate is possible; a store
 * outage cannot use the record it failed to read). A claim error answers true
 * (a duplicate alert is preferred to a missing one).
 */
export async function claimGuardAlert(env: Env, note: XmrGuardNote, now = Date.now()): Promise<boolean> {
  try {
    if (note.kind === 'hold_record_unreadable' || !note.ids?.orderId) {
      const key = `${UNREADABLE_MARK_PREFIX}${note.kind}:${note.linkId}`
      if (await env.MPP_STORE.get(key)) return false
      await env.MPP_STORE.put(key, String(now), { expirationTtl: UNREADABLE_MARK_TTL_S })
      return true
    }
    const flag = `guard_${note.kind}`
    let claimed = false
    await patchAttempt(env, note.linkId, note.ids.orderId, (a) => {
      claimed = false
      if (a.alerts?.[flag]) return null
      claimed = true
      return { alerts: { ...(a.alerts ?? {}), [flag]: now } }
    })
    return claimed
  } catch {
    return true
  }
}

/** Undo a claim whose alert was not delivered. Best effort, never throws. */
export async function releaseGuardAlert(env: Env, note: XmrGuardNote): Promise<void> {
  try {
    if (note.kind === 'hold_record_unreadable' || !note.ids?.orderId) {
      await env.MPP_STORE.delete(`${UNREADABLE_MARK_PREFIX}${note.kind}:${note.linkId}`)
      return
    }
    const flag = `guard_${note.kind}`
    await patchAttempt(env, note.linkId, note.ids.orderId, (a) => {
      if (!a.alerts?.[flag]) return null
      const { [flag]: _drop, ...rest } = a.alerts
      return { alerts: rest }
    })
  } catch {
    // The mark stays: at worst this outcome is not re-alerted.
  }
}

/** One XMR alert per (order, guard outcome). Never throws. Decisions are not touched. */
export async function reportXmrGuardNote(env: Env, note: XmrGuardNote): Promise<void> {
  try {
    if (!(await claimGuardAlert(env, note))) return
    const amounts = [
      `Invoice: ${fmtUsdc(note.invoiceAtomic)} USDC, confirmed received by the Rozo order: ${note.receivedAtomic === null ? 'unreadable' : `${fmtUsdc(note.receivedAtomic)} USDC`}`,
    ]
    const ids = note.ids ?? { linkId: note.linkId, rozoPaymentId: note.rozoPaymentId }
    let delivered = false
    if (note.kind === 'hold_shortfall') {
      const short = note.receivedAtomic === null ? null : note.invoiceAtomic - note.receivedAtomic
      delivered = await sendXmrAlert(env, '🚨 XMR order HELD, not paid: USDC received is short by more than the Rozo cover', [
        ...amounts,
        `Short by ${fmtUsdc(short)} USDC; Rozo covers at most ${Number(note.coverBps) / 100}% of the invoice.`,
        'Nothing was paid. Decide by hand: credit, top up or refund (Coinbase link not paid).',
      ], ids)
    } else if (note.kind === 'hold_record_unreadable') {
      delivered = await sendXmrAlert(env, '⚠️ Settlement HELD: XMR swap record unreadable, cannot tell if this is an XMR order', [
        ...amounts,
        'Not paid yet; retried automatically for up to 3 hours. Check the ATOMIC_STORE Durable Object if this repeats.',
      ], ids)
    } else if (note.kind === 'hold_amount_unreadable') {
      delivered = await sendXmrAlert(env, '⚠️ XMR order HELD: amount received by the Rozo order is unreadable', [
        ...amounts,
        'Not paid yet; retried automatically for up to 3 hours. Check the Rozo order in Rozo Intents.',
      ], ids)
    } else {
      const covered = note.receivedAtomic === null ? null : note.invoiceAtomic - note.receivedAtomic
      delivered = await sendXmrAlert(env, `ℹ️ Rozo covered an XMR shortfall of ${fmtUsdc(covered)} USDC`, [
        ...amounts,
        `Within the ${Number(note.coverBps) / 100}% cover: the invoice is being paid in full. No action needed.`,
      ], ids)
    }
    // Not delivered: release the claim so the next settlement retry alerts again.
    if (!delivered) await releaseGuardAlert(env, note)
  } catch {
    console.warn('[xmr-beta] guard alert failed')
  }
}

// ── Quote health (rows 12, 13) ───────────────────────────────────────────────

const QUOTE_HEALTH_INSTANCE = 'xmr-beta:budget'
const QUOTE_HEALTH_KEY = 'quote-health:v1'

interface Streak {
  /** First failure of the current unbroken streak (ms). */
  since: number
  count: number
  last: number
  /** Last alert sent for this streak (ms); set while the condition is alerting. */
  alertedAt?: number
}
type QuoteHealthState = Record<string, Streak>

export type QuoteSeries = 'err:wagyu' | 'err:changenow' | 'noroute'

/** One observation: for each series, true = failure, false = success, absent = no data. */
export type QuoteObservation = Partial<Record<QuoteSeries, boolean>>

export interface QuoteHealthAction {
  series: QuoteSeries
  kind: 'alert' | 'repeat' | 'recovered'
  count: number
  since: number
}

function seriesLimits(s: QuoteSeries): { windowMs: number; min: number } {
  return s === 'noroute'
    ? { windowMs: XMR_ALERT_LIMITS.noRouteWindowMs, min: XMR_ALERT_LIMITS.noRouteMinAttempts }
    : { windowMs: XMR_ALERT_LIMITS.quoteErrorWindowMs, min: XMR_ALERT_LIMITS.quoteErrorMinAttempts }
}

function parseHealth(raw: string | null): QuoteHealthState {
  if (!raw) return {}
  try {
    const o = JSON.parse(raw)
    return o && typeof o === 'object' && !Array.isArray(o) ? (o as QuoteHealthState) : {}
  } catch {
    return {}
  }
}

/** Pure step (exported for tests): new state and the alerts to send. */
export function stepQuoteHealth(state: QuoteHealthState, obs: QuoteObservation, now: number): { next: QuoteHealthState; actions: QuoteHealthAction[] } {
  const next: QuoteHealthState = { ...state }
  const actions: QuoteHealthAction[] = []
  for (const [series, failed] of Object.entries(obs) as Array<[QuoteSeries, boolean | undefined]>) {
    if (failed === undefined) continue
    const { windowMs, min } = seriesLimits(series)
    const cur = next[series]
    if (!failed) {
      if (cur?.alertedAt) actions.push({ series, kind: 'recovered', count: cur.count, since: cur.since })
      delete next[series]
      continue
    }
    // A long silence starts a fresh streak (no traffic is not evidence).
    const fresh = !cur || now - cur.last > 2 * windowMs
    const s: Streak = fresh
      ? { since: now, count: 1, last: now, ...(cur?.alertedAt ? { alertedAt: cur.alertedAt } : {}) }
      : { ...cur, count: cur.count + 1, last: now }
    if (now - s.since >= windowMs && s.count >= min) {
      if (!s.alertedAt) {
        s.alertedAt = now
        actions.push({ series, kind: 'alert', count: s.count, since: s.since })
      } else if (now - s.alertedAt >= XMR_ALERT_LIMITS.quoteAlertRepeatMs) {
        s.alertedAt = now
        actions.push({ series, kind: 'repeat', count: s.count, since: s.since })
      }
    }
    next[series] = s
  }
  return { next, actions }
}

/**
 * Provider-side error (outage, rate limit, unreadable answer). Not counted: a
 * business refusal (below minimum, pair inactive) and `not_configured` (a
 * provider deliberately left without a key is not an outage).
 */
export function isProviderOutageError(error: string | null): boolean {
  if (!error) return false
  return /^(network_|exception_|unexpected_quote_shape$)/.test(error) || /^http_(5\d\d|429|408)(_|$)/.test(error)
}

/**
 * Record one quote round and send what it triggers. Never throws, never
 * changes the quote answer. The store write has a deadline.
 */
export async function recordQuoteHealth(env: Env, obs: QuoteObservation, now = Date.now()): Promise<void> {
  if (Object.keys(obs).length === 0) return
  if (!(env as { ATOMIC_STORE?: unknown }).ATOMIC_STORE) return
  let actions: QuoteHealthAction[]
  try {
    const r = await withDeadline(
      casUpdate<QuoteHealthAction[]>(env, QUOTE_HEALTH_KEY, (raw) => {
        const { next, actions } = stepQuoteHealth(parseHealth(raw), obs, now)
        return { op: 'set', value: JSON.stringify(next), result: actions }
      }, QUOTE_HEALTH_INSTANCE),
      XMR_ALERT_LIMITS.contextReadMs,
    )
    if (r === DEADLINE_HIT) return
    actions = r
  } catch {
    return
  }
  for (const a of actions) {
    const mins = Math.round((now - a.since) / 60_000)
    const what = a.series === 'noroute' ? 'every XMR quote answered NO_ROUTE' : `every ${a.series.slice(4)} quote call errored or was rate limited`
    if (a.kind === 'recovered') {
      await sendXmrAlert(env, `✅ recovered: ${a.series === 'noroute' ? 'XMR quotes find a route again' : `${a.series.slice(4)} quotes answer again`}`, [
        `The condition lasted about ${mins} min (${a.count} failed attempts).`,
      ])
    } else {
      const delivered = await sendXmrAlert(env, `⚠️ ${what} for ${mins} min (${a.count} attempts)${a.kind === 'repeat' ? ', still ongoing' : ''}`, [
        a.series === 'noroute'
          ? 'Users cannot pay with XMR right now. Check provider status, the Kraken reference price and the quote logs (KV xmrb:quote:).'
          : `The ${a.series.slice(4)} quote API looks down or is rate limiting us. Orders fall back to the other provider when it quotes.`,
        `Repeats at most hourly while it lasts; one message on recovery.`,
      ])
      // First alert not delivered: clear the mark so the next failing round
      // tries again (a repeat that fails just waits for the next hour).
      if (!delivered && a.kind === 'alert') await clearQuoteAlertMark(env, a.series, now)
    }
  }
}

async function clearQuoteAlertMark(env: Env, series: QuoteSeries, alertedAt: number): Promise<void> {
  try {
    await withDeadline(
      casUpdate<void>(env, QUOTE_HEALTH_KEY, (raw) => {
        const state = parseHealth(raw)
        const cur = state[series]
        if (!cur || cur.alertedAt !== alertedAt) return { op: 'noop', result: undefined }
        const { alertedAt: _drop, ...rest } = cur
        return { op: 'set', value: JSON.stringify({ ...state, [series]: rest }), result: undefined }
      }, QUOTE_HEALTH_INSTANCE),
      XMR_ALERT_LIMITS.contextReadMs,
    )
  } catch {
    // Mark stays; the hourly repeat still fires while the outage lasts.
  }
}

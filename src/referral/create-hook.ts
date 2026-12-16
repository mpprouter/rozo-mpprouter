/**
 * create-invoice side of ROZO Referral B3 (W4c, decision 1 and 3).
 *
 * When the caller presents a rewards order (`rewardsOrderId`, router-internal-v1
 * section 4a), create-invoice calls POST /vouchers/issue with the mapping it
 * is about to create, checks the answer against its own facts, and writes the
 * voucher plus both markers and their HMAC binding into the intents order
 * metadata in the SAME create call, with source.amount and metadata.callerPays
 * set to the voucher's payable. Any failure here happens before the intents
 * order exists: nothing is created.
 *
 * Without `rewardsOrderId` nothing in this file runs and the create request is
 * byte-for-byte unchanged (flag on or off).
 */

import { OPENROUTER_APP_ID } from '../routes/existing-order'
import { parseSubsidyConfig, referralSubsidyEnabled } from './subsidy-config'
import { bodyKey, noteRewardsAnswer, RewardsClient, type RewardsEnv } from './rewards-client'
import { verifySubsidyVoucher } from './subsidy-voucher'
import { referralMetadataBlock } from './order-binding'
import { callSubsidyCancelOrRead } from './signer-outcome'
import { abandonPending, createUnknown, listCreateUnknown, listedConfirmed } from './subsidy-reservation'
import { lookupIntentsOrder } from '../routes/existing-order'

async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * vouchers/abandon (router-internal-v1 4f, round 11): the voucher was issued
 * but the intents order was never created. Fence `<grantId>:1` at the signer
 * with cancel-or-read (for an unseen id this writes the permanent tombstone),
 * then forward the verbatim answer. Unknown at either step: the grant is
 * recorded abandon-pending in the Durable Object and the sweep finishes it.
 * A stored refusal (e.g. CASH_ARRIVED_USE_REPLACE) lists the order for a human.
 * Never throws; never changes the user-facing create answer.
 */
export async function abandonReferralGrant(
  env: RewardsEnv & { PAYINVOICE_ADMIN_SECRET?: string; ATOMIC_STORE?: DurableObjectNamespace },
  grantId: string,
  intentsOrderId: string,
  deps: { fetch?: typeof fetch } = {},
): Promise<'abandoned' | 'pending' | 'listed'> {
  const pending = async () => {
    await abandonPending(env, grantId, 'add', intentsOrderId).catch(() => undefined)
    return 'pending' as const
  }
  try {
    const cor = await callSubsidyCancelOrRead(env, `${grantId}:1`)
    if (!cor.ok || typeof cor.rawText !== 'string') return pending()
    if (cor.state !== 'fenced' && cor.state !== 'refused') {
      if (!(await listedConfirmed(env, intentsOrderId, `ABANDON_SIGNER_${cor.state.toUpperCase()}`))) return pending()
      await abandonPending(env, grantId, 'done').catch(() => undefined)
      return 'listed'
    }
    // The body changes on every attempt (re-fetched signer answer, fetch
    // time), so the key is body-derived: an identical retry reuses it, a new
    // answer gets a new key instead of IDEMPOTENCY_CONFLICT.
    const abody = { grantId, signerResponse: { body: cor.rawText, sha256: await sha256Hex(cor.rawText) }, fetchedBy: 'router', fetchedAt: cor.fetchedAt ?? new Date().toISOString() }
    const r = await new RewardsClient(env, { fetch: deps.fetch }).abandon(abody, await bodyKey('abandon', grantId, abody))
    await noteRewardsAnswer(env, `abandon:${grantId}`, intentsOrderId, r)
    if (r.kind === 'unknown') return pending()
    if (r.kind === 'refused') {
      if (!(await listedConfirmed(env, intentsOrderId, `ABANDON_REFUSED:${r.reason ?? r.code}`))) return pending()
      await abandonPending(env, grantId, 'done').catch(() => undefined)
      return 'listed'
    }
    await abandonPending(env, grantId, 'done').catch(() => undefined)
    return 'abandoned'
  } catch {
    return pending()
  }
}

const ORDER_ID_RE = /^[A-Za-z0-9_:.-]{1,128}$/
const BASE_CHAIN = '8453'
const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'

export type ReferralCreateRefusal = { ok: false; status: number; code: string; message: string }

/** Validates the request field before anything else runs. */
export function checkReferralRequest(
  env: { REFERRAL_SUBSIDY_PAY_ENABLED?: string },
  raw: unknown,
): { ok: true; rewardsOrderId: string | null } | ReferralCreateRefusal {
  if (raw === undefined) return { ok: true, rewardsOrderId: null }
  if (!referralSubsidyEnabled(env)) {
    return { ok: false, status: 400, code: 'REFERRAL_DISABLED', message: 'Referral gift credit is not available.' }
  }
  if (typeof raw !== 'string' || !ORDER_ID_RE.test(raw)) {
    return { ok: false, status: 400, code: 'INVALID_INPUT', message: 'rewardsOrderId must be a rewards order id.' }
  }
  return { ok: true, rewardsOrderId: raw }
}

function formatUsdc(atomic: bigint): string {
  const whole = atomic / 1_000_000n
  const frac = (atomic % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '')
  return frac ? `${whole}.${frac}` : whole.toString()
}

/**
 * Issue the voucher and return the create body to send instead of `body`.
 * Only for the exactIn Coinbase create with an EVM stablecoin source.
 */
export async function applyReferralToCreate(
  env: RewardsEnv & { PAYINVOICE_ADMIN_SECRET?: string; REFERRAL_SUBSIDY_PAY_ENABLED?: string },
  input: {
    rewardsOrderId: string
    linkId: string
    intentsOrderId: string | null
    funder: string
    payChainId: string
    payTokenAddress: string | undefined
    invoiceAtomic: bigint
    serviceFeeAtomic: bigint
    body: any
    exactIn: boolean
    nowMs?: number
  },
  deps: { fetch?: typeof fetch } = {},
): Promise<{ ok: true; body: any; dueAtomic: bigint; callerPays: string; grantId: string; intentsOrderId: string } | ReferralCreateRefusal> {
  const no = (status: number, code: string, message: string): ReferralCreateRefusal => ({ ok: false, status, code, message })
  const cfg = parseSubsidyConfig(env.REFERRAL_SUBSIDY_CONFIG_JSON)
  if (!cfg || !env.PAYINVOICE_ADMIN_SECRET) return no(503, 'REFERRAL_UNAVAILABLE', 'Referral gift credit is not available right now.')
  if (!input.exactIn || typeof input.payTokenAddress !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(input.payTokenAddress)) {
    return no(400, 'REFERRAL_UNSUPPORTED_SOURCE', 'Gift credit can be used only with a stablecoin payment on an EVM chain.')
  }
  if (!input.intentsOrderId) return no(409, 'REFERRAL_NO_ORDER_SLOT', 'No order slot is free for this invoice.')
  const upstreamKind = input.linkId.startsWith('pl_') ? 'coinbase_link' : input.linkId.startsWith('paymentSession_') ? 'coinbase_session' : null
  if (!upstreamKind) return no(400, 'REFERRAL_UNSUPPORTED_INVOICE', 'Gift credit applies to Coinbase invoices only.')
  const mapping = {
    rewardsOrderId: input.rewardsOrderId,
    upstreamKind,
    upstreamRef: input.linkId,
    intentsOrderId: input.intentsOrderId,
    funder: input.funder.toLowerCase(),
    merchant: OPENROUTER_APP_ID,
    payChainId: input.payChainId,
    payToken: input.payTokenAddress.toLowerCase(),
  }
  // Body-derived key: a retried create with the same mapping gets the stored
  // answer; a changed mapping (other funder or source) is evaluated afresh.
  const r = await new RewardsClient(env, { fetch: deps.fetch }).issue(mapping, await bodyKey('issue', `${input.rewardsOrderId}:${input.intentsOrderId}`, mapping))
  if (r.kind === 'unknown') return no(503, 'REFERRAL_UNAVAILABLE', 'Referral gift credit is not available right now. Nothing was created.')
  if (r.kind === 'refused') return no(r.status === 404 ? 404 : 409, `REFERRAL_${r.code}`, 'The gift credit could not be applied to this invoice. Nothing was created.')
  const b = r.body
  const voucher = b.voucher
  const v = await verifySubsidyVoucher(voucher, {
    env: cfg.env,
    nowUnix: BigInt(Math.floor((input.nowMs ?? Date.now()) / 1000)),
    keys: cfg.keys,
    revokedKids: cfg.revokedKids,
    revokedGrants: cfg.revokedGrants,
    usedGrants: [],
    perOrderCapAtomic: cfg.perOrderCapAtomic,
  })
  const issuedGrant = typeof b.grantId === 'string' ? b.grantId : null
  const bad = async () => {
    // The voucher was issued but this create will not happen: abandon it.
    if (issuedGrant) await abandonReferralGrant(env as any, issuedGrant, mapping.intentsOrderId, deps)
    return no(502, 'REFERRAL_VOUCHER_INVALID', 'The gift credit could not be verified. Nothing was created.')
  }
  if (!v.ok) return bad()
  const p = v.voucher
  if (
    b.grantId !== p.grantId || p.replacesGrantId !== '' ||
    p.rewardsOrderId !== mapping.rewardsOrderId || p.upstreamKind !== mapping.upstreamKind || p.upstreamRef !== mapping.upstreamRef ||
    p.intentsOrderId !== mapping.intentsOrderId || p.funder !== mapping.funder || p.merchant !== mapping.merchant ||
    p.payChainId !== mapping.payChainId || p.payToken !== mapping.payToken ||
    p.settleChainId !== BASE_CHAIN || p.settleToken !== BASE_USDC ||
    p.principalAtomic !== input.invoiceAtomic || p.feeAtomic !== input.serviceFeeAtomic
  ) return bad()
  const marker = b.metadata?.referralSubsidy
  const credit = b.metadata?.referralGiftCreditAtomic
  if (!marker || typeof marker !== 'object' || marker.v !== '1' || marker.grantId !== p.grantId || marker.kid !== p.kid) return bad()
  if (typeof credit !== 'string' || credit !== p.creditAtomic.toString()) return bad()
  const callerPays = formatUsdc(p.dueAtomic)
  const block = await referralMetadataBlock(env.PAYINVOICE_ADMIN_SECRET, mapping.intentsOrderId, {
    referralSubsidy: marker,
    referralGiftCreditAtomic: credit,
    referralVoucher: voucher,
  })
  const body = {
    ...input.body,
    source: { ...input.body.source, amount: callerPays },
    metadata: { ...input.body.metadata, callerPays, ...block },
  }
  return { ok: true, body, dueAtomic: p.dueAtomic, callerPays, grantId: p.grantId, intentsOrderId: mapping.intentsOrderId }
}

/** Round 12 ruling: record an intents create whose outcome is unknown (timeout, 5xx). Never throws. */
export async function recordReferralCreateUnknown(
  env: { ATOMIC_STORE?: DurableObjectNamespace },
  grantId: string,
  intentsOrderId: string,
  plId: string,
): Promise<void> {
  await createUnknown(env, { grantId, intentsOrderId, plId, op: 'add' }).catch(() => undefined)
}

export const CREATE_UNKNOWN_LIST_AFTER_MS = 30 * 60_000

/**
 * Sweep step for create-unknown records: read the intents order by the id the
 * Router generated. Found and carrying this voucher => drop the record. Found
 * without it => list for a human. Definite not-found => abandon the voucher.
 * Still unknown after 30 minutes => list once for a human (record dropped).
 */
export async function resolveReferralCreateUnknowns(
  env: any,
  opts: { limit: number; nowMs?: number },
): Promise<{ checked: number; dropped: number; abandoned: number; listed: number; kept: number }> {
  const out = { checked: 0, dropped: 0, abandoned: 0, listed: 0, kept: 0 }
  const { items } = await listCreateUnknown(env, opts.limit)
  const now = opts.nowMs ?? Date.now()
  for (const it of items) {
    out.checked++
    const look = await lookupIntentsOrder(env, OPENROUTER_APP_ID, it.intentsOrderId, AbortSignal.timeout(5000))
    if (look.state === 'found') {
      let meta = look.row?.metadata
      if (typeof meta === 'string') { try { meta = JSON.parse(meta) } catch { meta = null } }
      if (meta?.referralVoucher?.payload?.grantId === it.grantId) {
        out.dropped++
      } else {
        if (!(await listedConfirmed(env, it.intentsOrderId, 'CREATE_UNKNOWN_ORDER_WITHOUT_VOUCHER'))) {
          out.kept++
          continue
        }
        out.listed++
      }
      await createUnknown(env, { grantId: it.grantId, op: 'done' }).catch(() => undefined)
    } else if (look.state === 'missing') {
      await abandonReferralGrant(env, it.grantId, it.intentsOrderId)
      await createUnknown(env, { grantId: it.grantId, op: 'done' }).catch(() => undefined)
      out.abandoned++
    } else if (now - Date.parse(it.at) >= CREATE_UNKNOWN_LIST_AFTER_MS) {
      if (!(await listedConfirmed(env, it.intentsOrderId, 'CREATE_UNKNOWN'))) {
        out.kept++
        continue
      }
      await createUnknown(env, { grantId: it.grantId, op: 'done' }).catch(() => undefined)
      out.listed++
    } else {
      out.kept++
    }
  }
  return out
}

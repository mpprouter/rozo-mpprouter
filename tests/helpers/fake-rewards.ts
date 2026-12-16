// In-process stand-in for the rewards service internal API v1
// (router-internal-v1.md, rewards commit 00f4a4d, fixtures 7559a2c), built from its text and
// fixtures for Router tests only: HMAC auth, idempotency, issue, begin,
// outcomes, replace, grants. Vouchers and tokens are signed with the PUBLIC
// test-vector key. Not a reference implementation.

import { jcs } from '../../src/referral/subsidy-voucher'
import { rewardsSigningString } from '../../src/referral/rewards-client'
import { signExecToken, signVoucher, TEST_ENV, TEST_KID } from './referral-voucher'

export const FAKE_REWARDS_BASE = 'https://rewards.test'
export const FAKE_KID = 'router-k1'
export const FAKE_KEY = 'a1'.repeat(32)

type Order = {
  id: string; billRef: string; principal: bigint; fee: bigint; credit: bigint
  arrivals: Set<string>; received: bigint; liveGrant: string | null; settlement: string; creditId: string; status?: string
}
type Grant = {
  grantId: string; orderId: string; state: 'issued' | 'consumed' | 'revoked'; replacesGrantId: string; replacedBy: string | null
  mapping: Record<string, string>; execution: null | { executionId: string; state: string }; notChargedProof: boolean
  issuedAtMs: number
}

function hex(b: ArrayBuffer) { return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('') }
async function hmac(keyHex: string, msg: string) {
  const k = await crypto.subtle.importKey('raw', new Uint8Array(keyHex.match(/../g)!.map((h) => parseInt(h, 16))), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return hex(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg)))
}

export class FakeRewards {
  enabled = true
  issuingOn = true
  keys: Record<string, string> = { [FAKE_KID]: FAKE_KEY }
  orders = new Map<string, Order>()
  grants = new Map<string, Grant>()
  nonces = new Set<string>()
  idem = new Map<string, { bodyCanon: string; status: number; body: any }>()
  calls: Array<{ method: string; path: string; body: any }> = []
  /** Test hook: make the next N calls (matching a path fragment) fail at transport level. */
  down: Array<{ match: string; times: number }> = []
  /** Test hook: answer the next N calls (matching a path fragment) with 409 IN_PROGRESS (not stored). */
  inProgress: Array<{ match: string; times: number }> = []
  /** Test hook: refuse the next begin as underpaid while received is below payable + this (stored under the key). */
  underpaidBy = 0n
  nowMs = () => Date.now()
  /** Active bill mappings (round 12): freed only by abandon. */
  billInUse = new Map<string, string>()
  private seq = 0

  addOrder(id: string, billRef: string, principal = 10_000_000n, fee = 300_000n, credit = 2_000_000n, creditId = `cr_${id}`) {
    this.orders.set(id, { id, billRef, principal, fee, credit, arrivals: new Set(), received: 0n, liveGrant: null, settlement: 'none', creditId })
  }

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    const path = url.pathname + url.search
    const method = (init?.method ?? 'GET').toUpperCase()
    const bodyBytes = init?.body instanceof Uint8Array ? init.body : new TextEncoder().encode(typeof init?.body === 'string' ? init.body : '')
    const down = this.down.find((d) => path.includes(d.match) && d.times > 0)
    if (down) { down.times--; throw new TypeError('fetch failed') }
    const h = new Headers(init?.headers)
    const j = (status: number, body: any) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    const err = (status: number, code: string, reason: string, extra: Record<string, unknown> = {}) => j(status, { ok: false, error: { code, reason }, ...extra })
    if (!this.enabled || !path.startsWith('/internal/router/v1')) return err(404, 'NOT_FOUND', 'off')
    // section 2
    const kid = h.get('x-rozo-kid'), ts = h.get('x-rozo-timestamp'), nonce = h.get('x-rozo-nonce'), sig = h.get('x-rozo-signature')
    if (!kid || !ts || !nonce || !sig) return err(401, 'UNAUTHENTICATED', 'MISSING_HEADER')
    if (Object.keys(this.keys).length === 0) return err(401, 'UNAUTHENTICATED', 'NO_KEYS')
    const key = this.keys[kid]
    if (!key) return err(401, 'UNAUTHENTICATED', 'UNKNOWN_KID')
    if (Math.abs(Math.floor(this.nowMs() / 1000) - Number(ts)) > 300) return err(401, 'UNAUTHENTICATED', 'STALE_TIMESTAMP')
    const want = await hmac(key, await rewardsSigningString(method, path, ts, nonce, bodyBytes))
    if (want !== sig) return err(401, 'UNAUTHENTICATED', 'BAD_SIGNATURE')
    if (this.nonces.has(`${kid}|${nonce}`)) return err(401, 'UNAUTHENTICATED', 'REPLAYED_NONCE')
    this.nonces.add(`${kid}|${nonce}`)
    let body: any = null
    if (method === 'POST') {
      try { body = JSON.parse(new TextDecoder().decode(bodyBytes)) } catch { return err(400, 'BAD_REQUEST', 'json') }
    }
    this.calls.push({ method, path, body })
    const sub = path.slice('/internal/router/v1'.length)
    if (method === 'GET') {
      const m = sub.match(/^\/grants\/(.+)$/)
      if (!m) return err(404, 'NOT_FOUND', 'path')
      const g = this.grants.get(decodeURIComponent(m[1]))
      if (!g) return err(404, 'NOT_FOUND', 'grant')
      const o = this.orders.get(g.orderId)!
      return j(200, { ok: true, grant: { grantId: g.grantId, state: g.state, rewardsOrderId: g.orderId, replacesGrantId: g.replacesGrantId, replacedBy: g.replacedBy }, execution: g.execution, order: this.orderView(o) })
    }
    const ip = this.inProgress.find((d) => path.includes(d.match) && d.times > 0)
    if (ip) { ip.times--; return err(409, 'IN_PROGRESS', 'first request with this key still running') }
    const ik = h.get('idempotency-key')
    if (!ik || !/^[A-Za-z0-9_:.-]{8,128}$/.test(ik)) return err(400, 'BAD_REQUEST', 'idempotency-key')
    const canon = jcs(body)
    const prior = this.idem.get(`${sub}|${ik}`)
    if (prior) return prior.bodyCanon === canon ? j(prior.status, prior.body) : err(409, 'IDEMPOTENCY_CONFLICT', 'different body')
    const res = await this.handle(sub, body)
    if (res.status < 500 && res.status !== 401) this.idem.set(`${sub}|${ik}`, { bodyCanon: canon, status: res.status, body: res.body })
    return j(res.status, res.body)
  }

  private orderView(o: Order) {
    const due = o.principal + o.fee - o.credit
    const allocated = o.received < due ? o.received : due
    return {
      status: o.status ?? (o.received >= due ? 'paid' : 'awaiting_payment'), settlement: o.settlement,
      receivedAtomic: o.received.toString(), allocatedAtomic: allocated.toString(),
      remainingAtomic: (due > o.received ? due - o.received : 0n).toString(), excessAtomic: (o.received > due ? o.received - due : 0n).toString(),
    }
  }

  private terminal(answer: any, executionId: string) {
    return !!answer && typeof answer === 'object' && answer.executionId === executionId && (answer.state === 'fenced' || answer.state === 'refused') && answer.signed === false
  }

  /** round 10: { body: verbatim text, sha256 } + stated fetchedAt. 'bad' => 400, 'not' => 409 NOT_TERMINAL. */
  private async signerProof(resp: any, fetchedAt: any, executionId: string, g: Grant): Promise<'ok' | 'bad' | 'not'> {
    if (!resp || typeof resp.body !== 'string' || typeof resp.sha256 !== 'string') return 'bad'
    if (hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(resp.body))) !== resp.sha256) return 'bad'
    const t = Date.parse(fetchedAt)
    if (!Number.isFinite(t) || t > this.nowMs() + 5000 || t < g.issuedAtMs - 1000) return 'not'
    let ans: any
    try { ans = JSON.parse(resp.body) } catch { return 'not' }
    return this.terminal(ans, executionId) ? 'ok' : 'not'
  }

  private async mint(o: Order, mapping: Record<string, string>, replacesGrantId: string) {
    const grantId = `gr_fake_${++this.seq}`
    const now = Math.floor(this.nowMs() / 1000)
    const due = o.principal + o.fee - o.credit
    const voucher = await signVoucher({
      v: '1', env: TEST_ENV, kid: TEST_KID, grantId, replacesGrantId, rewardsOrderId: o.id, creditId: o.creditId,
      merchant: mapping.merchant, serviceKey: 'openrouter', upstreamKind: mapping.upstreamKind, upstreamRef: mapping.upstreamRef,
      intentsOrderId: mapping.intentsOrderId, principalAtomic: o.principal.toString(), feeAtomic: o.fee.toString(),
      creditAtomic: o.credit.toString(), dueAtomic: due.toString(), payChainId: mapping.payChainId, payToken: mapping.payToken,
      settleChainId: '8453', settleToken: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', funder: mapping.funder,
      issuedAt: String(now - 1), expiresAt: String(now + 3600),
    })
    this.grants.set(grantId, { grantId, orderId: o.id, state: 'issued', replacesGrantId, replacedBy: null, mapping, execution: null, notChargedProof: false, issuedAtMs: this.nowMs() })
    o.liveGrant = grantId
    return { ok: true, grantId, voucher, metadata: { referralSubsidy: { v: '1', grantId, kid: TEST_KID }, referralGiftCreditAtomic: o.credit.toString() } }
  }

  private async handle(sub: string, b: any): Promise<{ status: number; body: any }> {
    const bad = (reason: string) => ({ status: 400, body: { ok: false, error: { code: 'BAD_REQUEST', reason } } })
    const refuse = (status: number, code: string, reason: string, extra: Record<string, unknown> = {}) => ({ status, body: { ok: false, error: { code, reason }, ...extra } })
    const MAP = ['upstreamKind', 'upstreamRef', 'intentsOrderId', 'funder', 'merchant', 'payChainId', 'payToken']
    if (sub === '/vouchers/issue') {
      const allowed = ['rewardsOrderId', ...MAP]
      if (!b || Object.keys(b).some((k) => !allowed.includes(k)) || allowed.some((k) => typeof b[k] !== 'string')) return bad('members')
      if (!this.issuingOn) return refuse(503, 'SERVICE_UNAVAILABLE', 'issuing off')
      const o = this.orders.get(b.rewardsOrderId)
      if (!o) return refuse(404, 'NOT_FOUND', 'order')
      if (b.upstreamRef !== o.billRef) return refuse(409, 'INVALID_STATE', 'bill differs')
      if (o.liveGrant) return refuse(409, 'INVALID_STATE', 'order already has a live voucher')
      const holder = this.billInUse.get(b.upstreamRef)
      if (holder && holder !== o.id) return refuse(409, 'INVALID_STATE', 'BILL_MAPPED')
      this.billInUse.set(b.upstreamRef, o.id)
      return { status: 200, body: await this.mint(o, Object.fromEntries(MAP.map((k) => [k, b[k]])), '') }
    }
    if (sub === '/settlements/begin') {
      if (!b || typeof b.grantId !== 'string' || !Array.isArray(b.arrivals)) return bad('members')
      const g = this.grants.get(b.grantId)
      if (!g) return refuse(404, 'NOT_FOUND', 'grant')
      const o = this.orders.get(g.orderId)!
      const CHAINS = ['base', '8453', 'eip155:8453']
      for (const a of b.arrivals) {
        const keys = Object.keys(a ?? {}).sort().join(',')
        if (keys !== 'amountAtomic,chain,funder,logIndex,token,txHash') return bad('arrival members')
        if (typeof a.chain !== 'string' || !CHAINS.includes(a.chain.toLowerCase())) return bad('chain')
        if (typeof a.txHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(a.txHash) || !Number.isInteger(a.logIndex) || a.logIndex < 0) return bad('tx')
        if (typeof a.amountAtomic !== 'string' || !/^[1-9][0-9]*$/.test(a.amountAtomic)) return bad('amount')
        if (String(a.token).toLowerCase() !== '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913') return refuse(409, 'INVALID_STATE', 'ARRIVAL_TOKEN_MISMATCH')
        if (String(a.funder).toLowerCase() !== g.mapping.funder) return refuse(409, 'INVALID_STATE', 'ARRIVAL_RECIPIENT_MISMATCH')
      }
      for (const a of b.arrivals) {
        const k = `8453|${a.txHash.toLowerCase()}|${a.logIndex}`
        if (!o.arrivals.has(k)) { o.arrivals.add(k); o.received += BigInt(a.amountAtomic) }
      }
      if (g.state !== 'issued') return refuse(409, 'INVALID_STATE', 'GRANT_TERMINAL', { order: this.orderView(o) })
      if (this.underpaidBy > 0n && o.received < o.principal + o.fee - o.credit + this.underpaidBy) {
        // test hook: the service sees less cash than the Router reported (stored refusal, like a real underpayment)
        this.underpaidBy = 0n
        return refuse(409, 'INVALID_STATE', 'NOT_FULLY_ALLOCATED', { order: this.orderView(o) })
      }
      if (this.orderView(o).status !== 'paid') return refuse(409, 'INVALID_STATE', 'NOT_FULLY_ALLOCATED', { order: this.orderView(o) })
      const executionId = `${g.grantId}:1`
      if (!g.execution) g.execution = { executionId, state: 'settling' }
      o.settlement = 'settling'
      const token = await signExecToken({
        v: '1', env: TEST_ENV, kid: TEST_KID, grantId: g.grantId, executionId, funder: g.mapping.funder,
        maxAtomic: o.principal.toString(), expiresAt: String(Math.floor(this.nowMs() / 1000) + 600),
      })
      return { status: 200, body: { ok: true, executionId, token, order: this.orderView(o) } }
    }
    if (sub === '/outcomes') {
      if (!b || typeof b.executionId !== 'string' || !['unknown', 'not_charged', 'charged'].includes(b.outcome)) return bad('members')
      const g = [...this.grants.values()].find((x) => x.execution?.executionId === b.executionId)
      if (!g) return refuse(404, 'NOT_FOUND', 'execution')
      const o = this.orders.get(g.orderId)!
      if (b.outcome === 'unknown') { g.execution!.state = 'unknown'; return { status: 200, body: { ok: true, state: 'unknown' } } }
      if (b.outcome === 'charged') {
        const f = b.fact
        if (!f || typeof f !== 'object' || f.raw === null || typeof f.raw !== 'object') return bad('fact')
        const want = { coinbase_session: 'coinbase_session', coinbase_link: 'coinbase_link', bitrefill_invoice: 'onchain' }[g.mapping.upstreamKind as 'coinbase_session']
        if (f.type !== want) return refuse(409, 'INVALID_STATE', 'CHARGE_TYPE_NOT_FOR_MAPPING')
        const okType = f.type === 'coinbase_session' ? f.status === 'PAYMENT_SESSION_STATUS_CAPTURE_SUCCEEDED'
          : f.type === 'coinbase_link' ? Number.isInteger(f.usageCount) && Number.isInteger(f.maxUsage) && f.maxUsage >= 1 && f.usageCount >= f.maxUsage
          : typeof f.txHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(f.txHash)
        if (f.upstreamRef !== g.mapping.upstreamRef || f.amountAtomic !== o.principal.toString() || String(f.funder).toLowerCase() !== g.mapping.funder || !okType) {
          return refuse(409, 'INVALID_STATE', 'CHARGE_FACT_MISMATCH')
        }
        g.execution!.state = 'charged'; g.state = 'consumed'; o.settlement = 'charged'
        return { status: 200, body: { ok: true, state: 'charged' } }
      }
      const pr = await this.signerProof(b.signerResponse, b.fetchedAt, b.executionId, g)
      if (pr === 'bad') return bad('signerResponse')
      if (pr === 'not') return refuse(409, 'NOT_TERMINAL', 'not terminal')
      g.execution!.state = 'not_charged'; g.state = 'revoked'; g.notChargedProof = true; o.liveGrant = null; o.settlement = 'none'
      return { status: 200, body: { ok: true, state: 'not_charged' } }
    }
    if (sub === '/vouchers/replace') {
      if (!b || typeof b.rewardsOrderId !== 'string' || !['reissue', 'replace_invoice'].includes(b.mode)) return bad('members')
      const o = this.orders.get(b.rewardsOrderId)
      if (!o) return refuse(404, 'NOT_FOUND', 'order')
      const old = [...this.grants.values()].filter((x) => x.orderId === o.id).pop()
      if (!old) return refuse(409, 'INVALID_STATE', 'nothing to replace')
      let proven = old.notChargedProof
      if (b.oldExecutionSignerResponse !== undefined) {
        const pr = await this.signerProof(b.oldExecutionSignerResponse, b.fetchedAt, `${old.grantId}:1`, old)
        if (pr === 'bad') return bad('oldExecutionSignerResponse')
        proven = proven || pr === 'ok'
      }
      if (!proven) return refuse(409, 'NOT_TERMINAL', 'old execution not proven')
      // round 15: at most 2 replacements per order; replace-invoice may change only the invoice id
      const chainLen = [...this.grants.values()].filter((x) => x.orderId === o.id && x.replacesGrantId).length
      if (chainLen >= 2) return refuse(409, 'INVALID_STATE', 'REPLACE_CHAIN_TOO_LONG')
      if (b.mode === 'replace_invoice') {
        const m = b.mapping ?? {}
        if (m.upstreamKind !== old.mapping.upstreamKind) return refuse(409, 'INVALID_STATE', 'REPLACE_KIND_CHANGED')
        if (BigInt(b.principalCents) * 10_000n !== o.principal) return refuse(409, 'INVALID_STATE', 'REPLACE_PRINCIPAL_CHANGED')
        if (BigInt(b.feeCents) * 10_000n !== o.fee) return refuse(409, 'INVALID_STATE', 'REPLACE_FEE_CHANGED')
        if (m.intentsOrderId !== old.mapping.intentsOrderId) return refuse(409, 'INVALID_STATE', 'REPLACE_INTENTS_ORDER_CHANGED')
        if (String(m.funder).toLowerCase() !== old.mapping.funder) return refuse(409, 'INVALID_STATE', 'FUNDER_MUST_MATCH')
        if (m.merchant !== old.mapping.merchant || m.payChainId !== old.mapping.payChainId || m.payToken !== old.mapping.payToken) {
          return refuse(409, 'INVALID_STATE', 'REPLACE_PAYMENT_CHANGED')
        }
      }
      old.state = 'revoked'; old.notChargedProof = true; o.liveGrant = null
      const mapping = b.mode === 'replace_invoice' ? { ...b.mapping } : old.mapping
      if (b.mode === 'replace_invoice') o.billRef = mapping.upstreamRef
      const out = await this.mint(o, mapping, old.grantId)
      old.replacedBy = out.grantId
      return { status: 200, body: out }
    }
    if (sub === '/vouchers/abandon') {
      if (!b || typeof b.grantId !== 'string') return bad('members')
      const g = this.grants.get(b.grantId)
      if (!g) return refuse(404, 'NOT_FOUND', 'grant')
      const o = this.orders.get(g.orderId)!
      const pr = await this.signerProof(b.signerResponse, b.fetchedAt, `${g.grantId}:1`, g)
      if (pr === 'bad') return bad('signerResponse')
      if (pr === 'not') return refuse(409, 'NOT_TERMINAL', 'not terminal')
      if (g.state !== 'issued' || g.execution) return refuse(409, 'INVALID_STATE', 'EXECUTION_BEGUN')
      if (o.received > 0n || o.arrivals.size > 0) return refuse(409, 'INVALID_STATE', 'CASH_ARRIVED_USE_REPLACE')
      g.state = 'revoked'; g.execution = { executionId: `${g.grantId}:1`, state: 'fenced' }; o.liveGrant = null; o.status = 'cancelled'
      if (this.billInUse.get(g.mapping.upstreamRef) === o.id) this.billInUse.delete(g.mapping.upstreamRef)
      return { status: 200, body: { ok: true, grant: { grantId: g.grantId, state: 'revoked' }, order: { ...this.orderView(o), status: 'cancelled' } } }
    }
    return refuse(404, 'NOT_FOUND', 'path')
  }
}

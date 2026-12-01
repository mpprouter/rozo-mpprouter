import { alertSinkConfigured, sendAlert } from '../utils/alert'
import { redactForAlert } from '../utils/alert-redaction'
import { readMailboxReceipt } from './mailbox'
import { BITREFILL_MIN_REMAINING_MS, BITREFILL_MAX_REMAINING_MS } from '../routes/bitrefill-invoice'
import type { Env } from '../index'
import { BITREFILL_FEE_BPS } from '../routes/bitrefill-binding'
import { computeServiceFeeAtomic, formatUsdcAtomic, parseUsdcAtomic } from '../routes/checkout-web-pricing'
import {
  BitrefillInvoiceDataError,
  createUnpaidBitrefillInvoice,
  lookupBitrefillProduct,
  readBitrefillDelivery,
} from './procure'
import {
  ManagedPayinError,
  reserveManagedInvoice,
  getManagedFundingProgress,
  createBoundInvoicePayin,
  readBoundInvoiceSettlement,
} from './payin'
import { MANAGED_PREFIX, reply, split, uuid } from './routes'

type Invoice = Awaited<ReturnType<typeof createUnpaidBitrefillInvoice>>
type Selection = Awaited<ReturnType<typeof lookupBitrefillProduct>>
type Deposit = Awaited<ReturnType<typeof createBoundInvoicePayin>>
type State =
  | 'reserving'
  | 'quoted'
  | 'opening'
  | 'awaiting_payment'
  | 'paid'
  | 'ready'
  | 'delivered'
  | 'manual_review'
  | 'expired'
interface Order {
  id: string
  owner: string
  productId: string
  valueUsd: string
  state: State
  selection?: Selection
  invoice?: Invoice
  total?: string
  fee?: string
  deposit?: Deposit
  changedAt: number
  retentionDays?: number
  providerRef?: string
  receiptMatched?: boolean
  claimUntil?: number
  chainId?: string
  tokenSymbol?: string
  payToken?: string
  viewToken?: string
  redemption?: { iv: number[]; cipher: number[] }
}
// A crashed external write is ambiguous. Never repeat it. Allow finality and
// provider delivery a grace period before handing the order to operations.
const reconciliationWindow = 15 * 60_000
const error = (code: string, status: number) => reply({ error: code }, status)
const missing = () => error('NOT_FOUND', 404)
const key = (id: string) => 'order:' + id
const decimal = (s: unknown): s is string =>
  typeof s === 'string' && /^\d{1,9}(\.\d{1,6})?$/.test(s) && parseUsdcAtomic(s) > 0n
const escape = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
const page = (html: string) =>
  reply(
    '<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">' +
      html,
    200,
    true,
  )

async function deliveryKey(env: Env) {
  const raw = Uint8Array.from(atob(env.BITREFILL_MANAGED_DELIVERY_KEY ?? ''), (c) => c.charCodeAt(0))
  if (raw.length !== 32) throw new Error('Invalid delivery key')
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

export class ManagedBitrefillLedger {
  private store: DurableObjectStorage
  constructor(
    ctx: DurableObjectState,
    private env: Env,
  ) {
    this.store = ctx.storage
  }

  private enabled() {
    const e = this.env
    return (
      e.BITREFILL_PROCUREMENT_ENABLED === 'true' &&
      e.BITREFILL_ENABLED === 'true' &&
      e.BITREFILL_FUNDER_SEND_ENABLED === 'true' &&
      Boolean(e.BITREFILL_API_KEY) &&
      decimal(e.BITREFILL_MANAGED_MAX_USD) &&
      decimal(e.BITREFILL_MANAGED_DAILY_USD) &&
      /^\d{1,6}$/.test(e.BITREFILL_MANAGED_DAILY_COUNT ?? '') &&
      Number(e.BITREFILL_MANAGED_DAILY_COUNT) > 0 &&
      e.BITREFILL_MANAGED_FEE_BPS === String(BITREFILL_FEE_BPS) &&
      /^[1-9]\d{0,2}$/.test(e.BITREFILL_MANAGED_RETENTION_DAYS ?? '')
    )
  }

  // Every transition checks the predecessor in the same transaction as its write.
  private async move(id: string, from: State, to: State, patch: Partial<Order> = {}) {
    const changed = await this.store.transaction(async (tx) => {
      const o = await tx.get<Order>(key(id))
      if (!o || o.state !== from) return false
      await tx.put(key(id), { ...o, ...patch, state: to, changedAt: Date.now() })
      if (to === 'opening') {
        await tx.put('pending:' + id, id)
        if ((await tx.getAlarm()) === null) await tx.setAlarm(Date.now() + 60_000)
      }
      return true
    })
    if (changed && to === 'manual_review' && alertSinkConfigured(this.env)) {
      await sendAlert(
        this.env,
        redactForAlert('Bitrefill managed order ' + id + ' requires reconciliation after ' + from + '.'),
      )
    }
    return changed
  }

  private quoteView(o: Order) {
    return reply({
      quoteId: o.id,
      productId: o.productId,
      valueUsd: o.valueUsd,
      invoiceAmount: o.invoice!.amount,
      fee: o.fee,
      total: o.total,
      expiresAt: o.invoice!.expiresAt,
    })
  }

  private async quote(owner: string, idempotency: string, body: Record<string, unknown>) {
    if (
      !uuid.test(idempotency) ||
      typeof body.productId !== 'string' ||
      !split(this.env.BITREFILL_MANAGED_PRODUCTS).includes(body.productId) ||
      !decimal(body.valueUsd)
    )
      return error('INVALID_QUOTE', 400)
    const productId = body.productId,
      valueUsd = formatUsdcAtomic(parseUsdcAtomic(body.valueUsd))
    if (parseUsdcAtomic(valueUsd) > parseUsdcAtomic(this.env.BITREFILL_MANAGED_MAX_USD!))
      return error('ORDER_LIMIT', 403)
    const o: Order = {
      id: crypto.randomUUID(),
      owner,
      productId,
      valueUsd,
      changedAt: Date.now(),
      retentionDays: Number(this.env.BITREFILL_MANAGED_RETENTION_DAYS),
      state: 'reserving',
    }
    const day = new Date().toISOString().slice(0, 10)
    const result = await this.store.transaction(async (tx) => {
      const ik = 'idem:' + owner + ':' + idempotency
      const old = await tx.get<string>(ik)
      if (old) return old
      const count = (await tx.get<number>('n:' + day)) ?? 0
      if (count >= Number(this.env.BITREFILL_MANAGED_DAILY_COUNT)) return ''
      await tx.put({ [ik]: o.id, [key(o.id)]: o, ['n:' + day]: count + 1, ['pending:' + o.id]: o.id })
      if ((await tx.getAlarm()) === null) await tx.setAlarm(Date.now() + 60_000)
      return o.id
    })
    if (!result) return error('DAILY_LIMIT', 429)
    if (result !== o.id) {
      const prior = await this.store.get<Order>(key(result))
      if (!prior || prior.productId !== productId || prior.valueUsd !== valueUsd)
        return error('IDEMPOTENCY_CONFLICT', 409)
      return prior.invoice && prior.total
        ? this.quoteView(prior)
        : error('QUOTE_' + prior.state.toUpperCase(), 409)
    }
    try {
      const selection = await lookupBitrefillProduct(this.env.BITREFILL_API_KEY!, productId, valueUsd)
      if (!this.enabled()) throw new Error('Paused')
      const invoice = await createUnpaidBitrefillInvoice(this.env.BITREFILL_API_KEY!, selection)
      o.providerRef = invoice.invoiceId
      await reserveManagedInvoice(this.env, invoice, o.id)
      const remaining = Date.parse(invoice.expiresAt) - Date.now()
      if (!(remaining >= BITREFILL_MIN_REMAINING_MS && remaining <= BITREFILL_MAX_REMAINING_MS))
        throw new BitrefillInvoiceDataError(invoice.invoiceId)
      if (!decimal(invoice.amount)) throw new Error('Invalid invoice')
      const amount = parseUsdcAtomic(invoice.amount)
      const fee = computeServiceFeeAtomic(amount, BITREFILL_FEE_BPS)
      const quoted: Order = {
        ...o,
        state: 'quoted',
        selection,
        invoice,
        fee: formatUsdcAtomic(fee),
        total: formatUsdcAtomic(amount + fee),
      }
      const admitted = await this.store.transaction(async (tx) => {
        if ((await tx.get<Order>(key(o.id)))?.state !== 'reserving') return 'conflict'
        const used = BigInt((await tx.get<string>('amount:' + day)) ?? '0')
        if (
          used + amount > parseUsdcAtomic(this.env.BITREFILL_MANAGED_DAILY_USD!) ||
          amount > parseUsdcAtomic(this.env.BITREFILL_MANAGED_MAX_USD!)
        )
          return 'limit'
        if (await tx.get('invoice:' + invoice.invoiceId)) return 'conflict'
        await tx.put({
          ['amount:' + day]: String(used + amount),
          ['invoice:' + invoice.invoiceId]: o.id,
          [key(o.id)]: quoted,
        })
        return true
      })
      if (admitted === 'limit') {
        await this.move(o.id, 'reserving', 'expired', { providerRef: invoice.invoiceId })
        return error('CAPACITY_LIMIT', 429)
      }
      if (admitted !== true) throw new BitrefillInvoiceDataError(invoice.invoiceId)
      return this.quoteView(quoted)
    } catch (e) {
      await this.move(o.id, 'reserving', 'manual_review', {
        providerRef: e instanceof BitrefillInvoiceDataError ? e.invoiceId : o.providerRef,
      })
      return error('QUOTE_UNAVAILABLE', 409)
    }
  }

  private async open(o: Order, body: Record<string, unknown>, request: Request) {
    if (
      !o.invoice ||
      typeof body.chainId !== 'string' ||
      typeof body.tokenSymbol !== 'string' ||
      !/^[a-zA-Z0-9:_-]{1,64}$/.test(body.chainId) ||
      !/^[a-zA-Z0-9._-]{1,24}$/.test(body.tokenSymbol)
    )
      return error('INVALID_SOURCE', 400)
    if (o.deposit && o.chainId === body.chainId && o.tokenSymbol === body.tokenSymbol)
      return this.orderView(o, request, true)
    if (Date.parse(o.invoice.expiresAt) <= Date.now()) return error('QUOTE_EXPIRED', 409)
    if (
      !(await this.move(o.id, 'quoted', 'opening', { chainId: body.chainId, tokenSymbol: body.tokenSymbol }))
    )
      return error('ORDER_STATE_CONFLICT', 409)
    try {
      const deposit = await createBoundInvoicePayin(
        this.env,
        request,
        o.invoice,
        { chainId: body.chainId, tokenSymbol: body.tokenSymbol },
        o.id,
      )
      if (
        deposit.total !== o.total &&
        (!decimal(deposit.total) || parseUsdcAtomic(deposit.total) !== parseUsdcAtomic(o.total!))
      )
        throw new Error('Quote changed')
      const updated: Order = {
        ...o,
        chainId: body.chainId,
        tokenSymbol: body.tokenSymbol,
        state: 'awaiting_payment',
        payToken: crypto.randomUUID(),
        deposit,
      }
      // Schedule before publishing the deposit, even if the caller disconnects.
      await this.store.transaction(async (tx) => {
        if ((await tx.get<Order>(key(o.id)))?.state !== 'opening') throw new Error('Order state changed')
        if ((await tx.getAlarm()) === null) await tx.setAlarm(Date.now() + 60_000)
        await tx.put({
          [key(o.id)]: { ...updated, changedAt: Date.now() },
          ['pay:' + updated.payToken]: o.id,
          ['pending:' + o.id]: o.id,
        })
      })
      return this.orderView(updated, request, true)
    } catch (e) {
      if (e instanceof ManagedPayinError && e.code === 'UNSUPPORTED_SOURCE') {
        await this.move(o.id, 'opening', 'quoted', { chainId: undefined, tokenSymbol: undefined })
        return error('UNSUPPORTED_SOURCE', 400)
      }
      await this.move(o.id, 'opening', 'manual_review')
      return error('ORDER_REQUIRES_REVIEW', 409)
    }
  }

  private async orderView(o: Order, r: Request, withSource = false) {
    const prefix = new URL(r.url).origin + MANAGED_PREFIX
    const funding =
      !withSource && o.invoice && o.deposit
        ? await getManagedFundingProgress(this.env, o.invoice, o.deposit.paymentId, o.id)
        : null
    return reply({
      orderId: o.id,
      status: o.state,
      ...(funding ? { funding } : {}),
      ...(withSource && o.deposit
        ? {
            total: o.total,
            expiresAt: o.deposit.expiresAt,
            paymentUrl: prefix + '/pay/' + o.payToken,
          }
        : {}),
      ...(o.state === 'ready' && !this.paused()
        ? { viewUrl: prefix + '/orders/' + o.id + '/view/' + o.viewToken }
        : {}),
    })
  }
  private paused() {
    return this.env.BITREFILL_DELIVERY_PAUSED === 'true'
  }
  private async advance(o: Order) {
    if (!o.invoice || !o.selection || !o.deposit) return
    if (o.state === 'awaiting_payment') {
      const status = await readBoundInvoiceSettlement(this.env, o.invoice, o.deposit.paymentId, o.id)
      if (status === 'manual') {
        await this.move(o.id, o.state, 'manual_review')
        return
      }
      if (status === 'expired') {
        await this.move(o.id, o.state, 'expired')
        return
      }
      if (status !== 'paid') return
      if (!(await this.move(o.id, o.state, 'paid'))) return
      o.state = 'paid'
      o.changedAt = Date.now()
    }
    if (o.state === 'paid' && !this.paused() && this.env.BITREFILL_API_KEY) {
      const delivery = await readBitrefillDelivery(
        this.env.BITREFILL_API_KEY,
        o.invoice.invoiceId,
        o.invoice.orderId,
        o.selection,
      )
      if (!delivery) {
        if (Date.now() > o.changedAt + reconciliationWindow) await this.move(o.id, 'paid', 'manual_review')
        return
      }
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const receiptMatched = this.env.BITREFILL_MAILBOX_SESSION
        ? await readMailboxReceipt(this.env.BITREFILL_MAILBOX_SESSION, o.invoice.invoiceId).catch(() => false)
        : false
      const cipher = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(o.id) },
        await deliveryKey(this.env),
        new TextEncoder().encode(JSON.stringify(delivery)),
      )
      await this.move(o.id, 'paid', 'ready', {
        redemption: { iv: [...iv], cipher: [...new Uint8Array(cipher)] },
        receiptMatched,
        claimUntil: Date.now() + o.retentionDays! * 86400000,
        viewToken: crypto.randomUUID(),
      })
    }
  }

  async alarm() {
    // Rotate pending keys so a slow provider cannot starve newer orders.
    const pending = await this.store.list<string>({ prefix: 'pending:', limit: 32 })
    if (!pending.size) return
    await this.store.setAlarm(Date.now() + 60_000)
    for (const [entry, id] of pending) {
      const o = await this.store.get<Order>(key(id))
      if (o?.state === 'ready' && o.claimUntil && o.claimUntil <= Date.now())
        await this.move(id, 'ready', 'manual_review', { redemption: undefined, viewToken: undefined })
      if (o && ['reserving', 'opening'].includes(o.state) && Date.now() > o.changedAt + reconciliationWindow)
        await this.move(id, o.state, 'manual_review')
      if (o) {
        try {
          await this.advance(o)
        } catch {
          const deadline =
            o.state === 'awaiting_payment' && o.deposit ? Date.parse(o.deposit.expiresAt) : o.changedAt
          if (Date.now() > deadline + reconciliationWindow) await this.move(id, o.state, 'manual_review')
        }
      }
      await this.store.transaction(async (tx) => {
        const latest = await tx.get<Order>(key(id))
        await tx.delete(entry)
        if (latest && ['reserving', 'opening', 'paid', 'awaiting_payment', 'ready'].includes(latest.state))
          await tx.put('pending:z:' + Date.now() + ':' + id, id)
      })
    }
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname.split('/').slice(1)
    const method = request.method,
      owner = request.headers.get('x-owner') ?? ''
    if (path[0] === 'pay' && path.length === 2 && method === 'GET' && uuid.test(path[1])) {
      const id = await this.store.get<string>('pay:' + path[1])
      const o = id && (await this.store.get<Order>(key(id)))
      if (!o || !o.deposit || o.state !== 'awaiting_payment' || Date.parse(o.deposit.expiresAt) <= Date.now())
        return error('LINK_INACTIVE', 410)
      if (!o.invoice || !this.enabled() || !split(this.env.BITREFILL_MANAGED_OWNERS).includes(o.owner))
        return page(
          '<title>Payment paused</title><h1>Payment paused</h1><p>Check your order status before sending funds.</p>',
        )
      const funding = await getManagedFundingProgress(this.env, o.invoice, o.deposit.paymentId, o.id)
      if (!funding)
        return page(
          '<title>Checking payment</title><h1>Checking payment status</h1><p>Refresh before sending funds.</p>',
        )
      const { received, remaining, canTopUp } = funding
      if (remaining === '0')
        return page(
          '<title>Payment received</title><h1>Payment received</h1><p>Check the order for gift card delivery.</p>',
        )
      if (received !== '0' && !canTopUp)
        return page(
          '<title>Partial payment</title><h1>Partial payment received</h1><p>Further deposits are paused. Check your order status.</p>',
        )
      const source = o.deposit.source
      const fields: Record<string, string> = {
        Product: o.productId,
        'Face value': o.valueUsd + ' USD',
        'Network ID': source.chainId,
        [received === '0' ? 'Amount to send' : 'Remaining amount']:
          remaining + ' ' + (source.amountUnit ?? source.tokenSymbol),
        ...(source.receiverAddress ? { 'Deposit address': source.receiverAddress } : {}),
        ...(source.receiverMemo ? { 'Required memo': source.receiverMemo } : {}),
        ...(source.lnInvoice ? { 'Lightning invoice': source.lnInvoice } : {}),
        'Pay before (UTC)': o.deposit.expiresAt,
      }
      return page(
        '<title>Rozo payment</title><h1>Pay for your gift card</h1><dl>' +
          Object.entries(fields)
            .map(([label, value]) => '<dt>' + escape(label) + '</dt><dd>' + escape(value) + '</dd>')
            .join('') +
          '</dl>',
      )
    }
    if (!owner || !split(this.env.BITREFILL_MANAGED_OWNERS).includes(owner)) return missing()
    if (method === 'POST' && path.length === 1 && (path[0] === 'quotes' || path[0] === 'orders')) {
      if (!this.enabled()) return error('PROCUREMENT_DISABLED', 503)
      try {
        await deliveryKey(this.env)
      } catch {
        return error('DELIVERY_NOT_CONFIGURED', 503)
      }
      const body = await request.json<Record<string, unknown>>().catch(() => null)
      if (!body || typeof body !== 'object' || Array.isArray(body)) return error('INVALID_BODY', 400)
      if (path[0] === 'quotes') return this.quote(owner, request.headers.get('idempotency-key') ?? '', body)
      const o =
        typeof body.quoteId === 'string' &&
        uuid.test(body.quoteId) &&
        (await this.store.get<Order>(key(body.quoteId)))
      return o && o.owner === owner ? this.open(o, body, request) : missing()
    }
    if (path[0] !== 'orders' || !uuid.test(path[1] ?? '')) return missing()
    const o = await this.store.get<Order>(key(path[1]))
    if (!o || o.owner !== owner) return missing()
    if (path.length === 2 && method === 'GET') return this.orderView(o, request)
    if (
      this.paused() ||
      path.length !== 4 ||
      path[2] !== 'view' ||
      !o.viewToken ||
      path[3] !== o.viewToken ||
      o.state !== 'ready' ||
      !o.claimUntil ||
      o.claimUntil <= Date.now() ||
      !o.redemption
    )
      return missing()
    if (method === 'GET')
      return page(
        '<title>Claim gift card</title><form method="post"><button>Reveal my gift card once</button></form>',
      )
    if (method !== 'POST') return missing()
    const clear = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: new Uint8Array(o.redemption.iv),
        additionalData: new TextEncoder().encode(o.id),
      },
      await deliveryKey(this.env),
      new Uint8Array(o.redemption.cipher),
    )
    if (!(await this.move(o.id, 'ready', 'delivered', { redemption: undefined, viewToken: undefined })))
      return missing()
    const redemption = JSON.parse(new TextDecoder().decode(clear))
    if (request.headers.get('accept') === 'text/html')
      return page(
        '<title>Your gift card</title><h1>Your gift card</h1><p>Save this link before closing this page.</p><a rel="noreferrer" href="' +
          escape(redemption.link) +
          '">Open gift card</a>',
      )
    return reply({ redemption })
  }
}

/** Cryptorefills direct-wallet purchase. Each buyer confirms a validated, recipient-bound
 * quote. The order reservation precedes the ONLY upstream create. All recovery is GET. */
import { CR_QUOTE_FIELDS, CR_QUOTE_SCHEMA } from './cryptorefills-schema'
import { hash, type GiftEnv } from './auth'
import { cryptorefillsOffers, readCryptorefillsSelection } from './advisor-cryptorefills'
import { parseUsdcAtomic } from '../routes/checkout-web-pricing'
import { bitrefillReceiverRefusal } from '../routes/bitrefill-binding'
import { PILOT_ASSETS, purchaseIdentityConfig } from './pilot'
import { cryptorefillsAdmitted } from './purchase-config'
import {
  exactDecimal,
  pjson,
  perr,
  PURCHASE_INVOICE_RATE_PER_HOUR,
  PURCHASE_INVOICE_RATE_PER_DAY,
  PURCHASE_QUOTE_TTL_MS,
  PURCHASE_MIN_PAY_WINDOW_MS,
  type PurchaseHost,
} from './purchase-api'

const ORIGIN = 'https://api.cryptorefills.com'
const BASE = PILOT_ASSETS['8453:USDC']
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const MAX_RESPONSE = 128 * 1024
const ttl = 7 * 86400000
type Bag = Record<string, unknown>
const dict = (v: unknown): Bag => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Bag) : {})
type Seal = { iv: number[]; cipher: number[] }
type Channel = 'public' | 'partner'
type Quote = {
  quote_id: string
  owner: string
  wallet: string
  product_id: string
  brand: string
  country: string
  face: string
  face_currency: string
  provider: 'cryptorefills'
  channel: Channel
  total: string
  dynamic: boolean
  contact?: Seal
  expires: number
}
export type CrOrder = {
  settlement: 'cryptorefills'
  provider: 'cryptorefills'
  order_id: string
  owner: string
  wallet: string
  created: number
  changed: number
  quote_id: string
  claim_mode: 'passkey'
  claim_keys: []
  state:
    | 'opening'
    | 'awaiting_payment'
    | 'payment_started'
    | 'payment_received'
    | 'ready'
    | 'claimed'
    | 'expired'
    | 'manual_review'
    | 'closed'
    | 'refund_review'
  upstream_id?: string
  access?: Seal
  receiver?: string
  pay_by?: number
  status_unavailable_since?: number
  paid?: boolean
  delivery?: Seal
  claim_until?: number
  claim_acknowledged?: boolean
  case_reason?: string
}

function validEmail(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 254 && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(v)
}
async function seal(key: CryptoKey, id: string, value: string): Promise<Seal> {
  const iv = crypto.getRandomValues(new Uint8Array(12)),
    enc = new TextEncoder()
  const bytes = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(id) },
    key,
    enc.encode(value),
  )
  return { iv: Array.from(iv), cipher: Array.from(new Uint8Array(bytes)) }
}
async function unseal(key: CryptoKey, id: string, sealed: Seal) {
  const bytes = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: Uint8Array.from(sealed.iv), additionalData: new TextEncoder().encode(id) },
    key,
    Uint8Array.from(sealed.cipher),
  )
  return new TextDecoder().decode(bytes)
}
async function request(env: GiftEnv, channel: Channel, path: string, body?: Bag): Promise<Bag> {
  const headers: Record<string, string> = { Accept: 'application/json', 'Content-Type': 'application/json' }
  if (channel === 'partner') {
    if (!env.CRYPTOR_PARTNER_TOKEN || !env.CRYPTOR_PARTNER_ID) throw Error('partner unavailable')
    headers['X-Cr-Application'] = env.CRYPTOR_PARTNER_ID
    headers['X-CR-API-Auth-Token'] = env.CRYPTOR_PARTNER_TOKEN
  }
  const r = await fetch(ORIGIN + path, {
    method: body ? 'POST' : 'GET',
    body: body ? JSON.stringify(body) : undefined,
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  })
  if (!r.ok || !r.body) {
    await r.body?.cancel()
    throw Error('provider unavailable')
  }
  const reader = r.body.getReader(),
    decoder = new TextDecoder()
  let size = 0,
    text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_RESPONSE) {
      await reader.cancel()
      throw Error('invalid provider response')
    }
    text += decoder.decode(value, { stream: true })
  }
  return dict(JSON.parse(text + decoder.decode()))
}
function payload(q: Pick<Quote, 'brand' | 'country' | 'face' | 'face_currency' | 'dynamic'>, email: string) {
  return {
    user: { email, has_accepted_newsletter: false },
    payment: { type: 'via', coin: 'USDC', network: 'Base', payment_via: 'USER_WALLET' },
    deliveries: [
      {
        brand_name: q.brand,
        country_code: q.country,
        denomination: q.dynamic ? 'range' : q.face + ' ' + q.face_currency,
        ...(q.dynamic && { product_value: Number(q.face) }),
        beneficiary_account: email,
      },
    ],
    lang: 'en',
  }
}
function line(body: Bag, q: Quote, email: string): Bag | null {
  if (!Array.isArray(body.deliveries) || body.deliveries.length !== 1) return null
  const d = dict(dict(body.deliveries[0]).deliverable)
  if (d.brand_name !== q.brand || d.country_code !== q.country || d.beneficiary_account !== email) return null
  if (
    d.denomination !== q.face + ' ' + q.face_currency &&
    !(
      q.dynamic &&
      d.denomination === 'range' &&
      d.currency_code === q.face_currency &&
      typeof d.product_value === 'string' &&
      exactDecimal(d.product_value) === exactDecimal(q.face)
    )
  )
    return null
  return d
}
function matchesAmount(body: Bag, q: Quote) {
  return body.coin === 'USDC' && body.sandbox_mode !== true && exactDecimal(body.coin_amount) === exactDecimal(q.total)
}
async function validate(env: GiftEnv, q: Quote, email: string) {
  const data = await request(env, q.channel, '/v5/orders/validations', payload(q, email))
  const summary = dict(data.summary)
  return (
    (data.problems === undefined || (Array.isArray(data.problems) && data.problems.length === 0)) &&
    data.is_payment_processor_external === false &&
    exactDecimal(summary.coin_amount_to_pay_in_crypto) === exactDecimal(q.total) &&
    matchesAmount(data, q) &&
    !!line(data, q, email)
  )
}
/** Epoch seconds or an explicitly zoned ISO timestamp from the specific supplier order. */
function paymentDeadline(data: Bag, openedAt: number, channel: Channel): number | null {
  const created = typeof data.created_at === 'number' ? data.created_at * 1000 : NaN
  if (!Number.isSafeInteger(created) || created > Date.now() + 1000 || created < openedAt - 60000) return null
  const raw = data.expires_at
  const expires =
    typeof raw === 'number'
      ? raw * 1000
      : typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(raw)
        ? Date.parse(raw)
        : NaN
  // Public v5 direct wallet orders have a documented 30-minute window.
  // The partner contract does not establish the same fallback.
  const publicWindow = created + 30 * 60000
  if (raw === undefined) return channel === 'public' ? publicWindow - PURCHASE_MIN_PAY_WINDOW_MS : null
  if (!Number.isSafeInteger(expires) || expires <= Date.now()) return null
  return Math.min(expires, publicWindow) - PURCHASE_MIN_PAY_WINDOW_MS
}

function supplierView(q: Quote) {
  return {
    provider: q.provider,
    product_id: q.product_id,
    package_id: q.product_id,
    brand: q.brand,
    country: q.country,
    face: { amount: q.face, currency: q.face_currency },
    total: { amount: q.total, currency: 'USDC' },
    service_fee: { amount: '0', currency: 'USDC', bps: 0 },
    source: { chainId: '8453', tokenSymbol: 'USDC' },
  }
}

export class CryptorefillsOrders {
  constructor(private host: PurchaseHost) {}
  private get s() {
    return this.host.store
  }
  private async admitQuote(owner: string) {
    const now = Date.now(),
      hour = Math.floor(now / 3600000),
      day = Math.floor(now / 86400000)
    return this.s.transaction(async (tx) => {
      const buyerKey = 'cr-hour:' + owner
      const buyer = await tx.get<{ window: number; count: number }>(buyerKey)
      const global = await tx.get<{ window: number; count: number }>('cr-day')
      const used = buyer?.window === hour ? buyer.count : 0,
        daily = global?.window === day ? global.count : 0
      if (used >= PURCHASE_INVOICE_RATE_PER_HOUR || daily >= PURCHASE_INVOICE_RATE_PER_DAY) return false
      await tx.put({ [buyerKey]: { window: hour, count: used + 1 }, 'cr-day': { window: day, count: daily + 1 } })
      return true
    })
  }
  /** The shared catalog's explicit provider filter; list only admitted SKUs. */
  async catalog(params: URLSearchParams, productId?: string): Promise<Response> {
    const country = params.get('country') ?? '',
      brand = params.get('query') ?? 'Netflix'
    if (!/^[A-Z]{2}$/.test(country) || brand.toLowerCase() !== 'netflix')
      return perr(422, 'INPUT_REQUIRED', { fields: ['country', 'query'] })
    const permitted = (this.host.env.GIFT_CRYPTOR_PRODUCTS ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter((id) => UUID.test(id))
    if (!permitted.length || (productId && !permitted.includes(productId)))
      return productId ? perr(404, 'NOT_FOUND') : pjson({ items: [] })
    try {
      const rows = await cryptorefillsOffers(
        { category: 'gift_card', country, brand: 'Netflix', coin: 'USDC', network: 'BASE' },
        fetch,
      )
      const items = rows
        .filter((r) => permitted.includes(r.product_id) && (!productId || r.product_id === productId))
        .map((r) => ({
          provider: 'cryptorefills',
          product_id: r.product_id,
          brand: r.brand,
          country,
          category: 'gift_card',
          face_currency: r.face_currency,
          inventory_status: r.stock,
          observed_at: r.checked_at,
          purchase_status:
            r.stock === 'available' && r.network === 'BASE' && cryptorefillsAdmitted(this.host.env, r.product_id)
              ? 'buyable'
              : 'browse_only',
          packages: r.face ? [{ package_id: r.product_id, face_amount: r.face }] : [],
        }))
      return productId
        ? items.length
          ? pjson({ ...items[0], purchase_schema: CR_QUOTE_SCHEMA })
          : perr(404, 'NOT_FOUND')
        : pjson({ items })
    } catch {
      return perr(503, 'SUPPLIER_UNAVAILABLE')
    }
  }
  async quote(owner: string, wallet: string, b: Bag): Promise<Response> {
    const { country, brand, face_amount: face, product_id: product } = b,
      source = dict(b.source),
      delivery = dict(b.delivery),
      email = delivery.email
    if (
      Object.keys(b).some((k) => !CR_QUOTE_FIELDS.has(k)) ||
      Object.keys(source).some((k) => !['chainId', 'tokenSymbol'].includes(k)) ||
      Object.keys(delivery).some((k) => !['channel', 'email'].includes(k)) ||
      brand !== 'Netflix' ||
      !UUID.test(String(product)) ||
      typeof product !== 'string' ||
      typeof country !== 'string' ||
      !/^[A-Z]{2}$/.test(country) ||
      typeof face !== 'string' ||
      !/^\d{1,8}(\.\d{1,2})?$/.test(face) ||
      !validEmail(email) ||
      delivery.channel !== 'email' ||
      source.chainId !== '8453' ||
      source.tokenSymbol !== 'USDC'
    )
      return perr(422, 'INPUT_REQUIRED', {
        fields: ['product_id', 'brand', 'country', 'face_amount', 'source', 'delivery'],
      })
    const channel = this.host.env.GIFT_CRYPTOR_CHANNEL
    if ((channel !== 'public' && channel !== 'partner') || !cryptorefillsAdmitted(this.host.env, product))
      return perr(503, 'PURCHASE_PAUSED')
    if (!(await this.admitQuote(owner))) return perr(429, 'RATE_LIMITED')
    try {
      const selection = await readCryptorefillsSelection({
        country,
        brand,
        product_id: product,
        face,
        coin: 'USDC',
        payment_method: 'USDC-BASE',
      })
      if (selection.delivery_type !== 'by_email') return perr(422, 'UNSUPPORTED_DELIVERY')
      if (!/^\d+(?:\.\d{1,6})?$/.test(selection.price)) return perr(409, 'REQUOTE_REQUIRED')
      const amount = parseUsdcAtomic(selection.price)
      if (amount <= 0n || amount > purchaseIdentityConfig(this.host.env)!.maxFaceAtomic)
        return perr(409, 'REQUOTE_REQUIRED')
      const id = crypto.randomUUID()
      const q: Quote = {
        provider: 'cryptorefills',
        quote_id: id,
        owner,
        wallet,
        product_id: product,
        brand,
        country,
        face: selection.face,
        face_currency: selection.face_currency,
        total: selection.price,
        dynamic: selection.dynamic,
        channel,
        contact: await seal(await this.host.contentKey(), 'contact:' + id, email),
        expires: Date.now() + PURCHASE_QUOTE_TTL_MS,
      }
      if (!(await validate(this.host.env, q, email))) return perr(409, 'VALIDATION_FAILED')
      await this.s.transaction(async (tx) => {
        const pending = (await tx.get<{ id: string; expires: number }[]>('cr-pending')) ?? []
        await tx.put({ ['crq:' + id]: q, 'cr-pending': [...pending, { id, expires: q.expires }] })
        if ((await tx.getAlarm()) === null) await tx.setAlarm(Date.now() + 60000)
      })
      return pjson({
        ...supplierView(q),
        quote_id: id,
        status: 'payable',
        supplier: { amount: q.total, currency: 'USDC' },
        network_fee_note:
          'Total is the validated supplier charge in Base USDC. Your wallet estimates its own gas separately.',
        delivery: { channel: 'email', recipient_digest: await hash(id + '\0' + email) },
        powered_by: 'Cryptorefills',
        expires_at: new Date(q.expires).toISOString(),
      })
    } catch {
      return perr(503, 'SUPPLIER_UNAVAILABLE')
    }
  }
  async create(owner: string, key: string, qid: string, eligible: () => Promise<string | null>): Promise<Response> {
    const idem = 'po-idem:' + owner + ':' + key,
      byQuote = 'po-quote:' + owner + ':' + qid,
      fp = await hash(JSON.stringify(['purchase-v1', qid, 'wallet', 'email']))
    const q = await this.s.get<Quote>('crq:' + qid)
    if (!q || q.owner !== owner) return perr(404, 'NOT_FOUND')
    const prior =
      (await this.s.get<{ fp: string; oid: string }>(idem)) ?? (await this.s.get<{ fp: string; oid: string }>(byQuote))
    if (prior) {
      if (prior.fp !== fp) return perr(409, 'IDEMPOTENCY_CONFLICT')
      // Register this idempotency key even when a different one won the quote.
      const ok = await this.s.transaction(async (tx) => {
        const prev = await tx.get<{ fp: string; oid: string }>(idem)
        if (prev && (prev.fp !== fp || prev.oid !== prior.oid)) return false
        await tx.put(idem, prior)
        return true
      })
      return ok ? this.read(owner, prior.oid, false) : perr(409, 'IDEMPOTENCY_CONFLICT')
    }
    if (q.channel !== this.host.env.GIFT_CRYPTOR_CHANNEL || !cryptorefillsAdmitted(this.host.env, q.product_id))
      return perr(503, 'PURCHASE_PAUSED')
    if (q.expires <= Date.now() || (await eligible()) !== q.wallet) return perr(409, 'REQUOTE_REQUIRED')
    if (!q.contact || parseUsdcAtomic(q.total) > purchaseIdentityConfig(this.host.env)!.maxFaceAtomic)
      return perr(409, 'REQUOTE_REQUIRED')
    const email = await unseal(await this.host.contentKey(), 'contact:' + qid, q.contact)
    try {
      const fresh = await readCryptorefillsSelection({
        country: q.country,
        brand: q.brand,
        product_id: q.product_id,
        face: q.face,
        coin: 'USDC',
        payment_method: 'USDC-BASE',
      })
      if (
        fresh.dynamic !== q.dynamic ||
        fresh.face_currency !== q.face_currency ||
        exactDecimal(fresh.price) !== exactDecimal(q.total) ||
        !(await validate(this.host.env, q, email))
      )
        return perr(409, 'REQUOTE_REQUIRED')
    } catch {
      return perr(503, 'SUPPLIER_UNAVAILABLE')
    }
    const reserved = await this.s.transaction(async (tx) => {
      const a = await tx.get<{ fp: string; oid: string }>(idem),
        b = await tx.get<{ fp: string; oid: string }>(byQuote)
      if (a || b) return 'recover' as const
      if (
        q.expires <= Date.now() ||
        q.channel !== this.host.env.GIFT_CRYPTOR_CHANNEL ||
        !cryptorefillsAdmitted(this.host.env, q.product_id)
      )
        return 'paused' as const
      if (await this.host.slotFull(tx as unknown as DurableObjectStorage)) return 'limit' as const
      const id = crypto.randomUUID(),
        now = Date.now()
      const o: CrOrder = {
        provider: 'cryptorefills',
        settlement: 'cryptorefills',
        order_id: id,
        quote_id: qid,
        owner,
        wallet: q.wallet,
        created: now,
        changed: now,
        state: 'opening',
        claim_mode: 'passkey',
        claim_keys: [],
      }
      const link = { fp, oid: id }
      await tx.put({
        ['o:' + id]: o,
        'cr-pending': ((await tx.get<{ id: string; expires: number }[]>('cr-pending')) ?? []).filter(
          (entry) => entry.id !== qid,
        ),
        [idem]: link,
        [byQuote]: link,
        ['purchase-orders:' + owner]: [...((await tx.get<string[]>('purchase-orders:' + owner)) ?? []), id],
        'cr-active': [...((await tx.get<string[]>('cr-active')) ?? []), id],
        'pilot-slots': [...((await tx.get<string[]>('pilot-slots')) ?? []), id],
      })
      if ((await tx.getAlarm()) === null) await tx.setAlarm(now + 60000)
      return o
    })
    if (reserved === 'recover') return this.create(owner, key, qid, eligible)
    if (reserved === 'limit') return perr(409, 'ORDER_LIMIT_REACHED')
    if (reserved === 'paused') return perr(409, 'REQUOTE_REQUIRED')
    const o = reserved
    try {
      const data = await request(
        this.host.env,
        q.channel,
        q.channel === 'partner' ? '/v6/partner/orders' : '/v5/orders',
        payload(q, email),
      )
      const id = data.order_id,
        token = data.order_token
      if (typeof id !== 'string' || !UUID.test(id) || typeof token !== 'string' || !token || token.length > 4096)
        throw Error('unknown create')
      const meta = { upstream_id: id, access: await seal(await this.host.contentKey(), 'access:' + o.order_id, token) }
      // Preserve identifiers even on amount or network drift. Never display a mismatched invoice.
      if (
        !this.matchesPayment(data, q, email) ||
        data.order_state !== 'WaitingForPayment' ||
        typeof data.wallet_address !== 'string' ||
        !/^0x[0-9a-f]{40}$/i.test(data.wallet_address) ||
        bitrefillReceiverRefusal(data.wallet_address) !== null ||
        /^0x0{40}$/i.test(data.wallet_address)
      )
        await this.patch(o, { ...meta, state: 'manual_review', case_reason: 'SUPPLIER_ORDER_MISMATCH' })
      else {
        const deadline = paymentDeadline(data, o.created, q.channel)
        if (!deadline || deadline <= Date.now())
          await this.patch(o, { ...meta, state: 'manual_review', case_reason: 'SUPPLIER_WINDOW_UNKNOWN' })
        else
          await this.patch(o, {
            ...meta,
            state: 'awaiting_payment',
            receiver: data.wallet_address,
            pay_by: deadline,
          })
      }
    } catch {
      await this.patch(o, { state: 'manual_review', case_reason: 'SUPPLIER_CREATE_OUTCOME_UNKNOWN' })
    }
    return this.read(owner, o.order_id, false, 201)
  }
  private matchesPayment(data: Bag, q: Quote, email: string) {
    return (
      matchesAmount(data, q) &&
      typeof data.network === 'string' &&
      data.network.toLowerCase() === 'base' &&
      !!line(data, q, email)
    )
  }
  private patch(o: CrOrder, patch: Partial<CrOrder>) {
    return this.s.transaction(async (tx) => {
      const cur = await tx.get<CrOrder>('o:' + o.order_id)
      if (cur?.settlement !== 'cryptorefills' || cur.state !== o.state || cur.changed !== o.changed) return
      if (patch.state === 'ready' || patch.state === 'expired') {
        const q = await tx.get<Quote>('crq:' + o.quote_id)
        if (q?.contact) {
          const { contact, ...receipt } = q
          await tx.put('crq:' + o.quote_id, receipt)
        }
        patch = { ...patch, access: undefined }
      }
      await tx.put('o:' + o.order_id, { ...cur, ...patch, changed: Math.max(Date.now(), cur.changed + 1) })
    })
  }
  private async refreshSafe(o: CrOrder, q: Quote) {
    try {
      await this.refresh(o, q)
    } catch {
      // Never keep displaying a payable destination after an inconclusive supplier read.
      const since = o.status_unavailable_since ?? Date.now()
      await this.patch(o, {
        status_unavailable_since: since,
        ...(Date.now() - since >= PURCHASE_QUOTE_TTL_MS && {
          state: 'manual_review',
          case_reason: 'SUPPLIER_STATUS_UNAVAILABLE',
        }),
      })
    }
  }
  private async refresh(o: CrOrder, q: Quote) {
    if (o.state === 'opening') {
      if (Date.now() - o.created > 60000)
        await this.patch(o, { state: 'manual_review', case_reason: 'SUPPLIER_CREATE_OUTCOME_UNKNOWN' })
      return
    }
    if (o.state === 'ready' || o.state === 'claimed') {
      if (o.delivery && o.claim_until && o.claim_until <= Date.now())
        await this.patch(o, {
          delivery: undefined,
          ...(o.state === 'ready' && { state: 'manual_review', case_reason: 'UNCLAIMED_CONTENT_EXPIRED' }),
        })
      return
    }
    if (
      !q.contact ||
      !o.access ||
      !o.upstream_id ||
      ['manual_review', 'closed', 'refund_review', 'expired'].includes(o.state)
    )
      return
    const due = await this.s.transaction(async (tx) => {
      const last = (await tx.get<number>('ppoll:' + o.order_id)) ?? 0
      if (Date.now() - last < 10000) return false
      await tx.put('ppoll:' + o.order_id, Date.now())
      return true
    })
    if (!due) return
    const cryptoKey = await this.host.contentKey()
    const token = await unseal(cryptoKey, 'access:' + o.order_id, o.access)
    const data = await request(
      this.host.env,
      q.channel,
      '/v5/orders/' + o.upstream_id + '?ot=' + encodeURIComponent(token),
    )
    const email = await unseal(cryptoKey, 'contact:' + q.quote_id, q.contact)
    if (data.order_id !== o.upstream_id || !this.matchesPayment(data, q, email) || data.wallet_address !== o.receiver) {
      await this.patch(o, { state: 'manual_review', case_reason: 'SUPPLIER_ORDER_MISMATCH' })
      return
    }
    if (
      o.state === 'awaiting_payment' &&
      data.order_state === 'WaitingForPayment' &&
      data.payment_state === 'WalletCreated' &&
      data.expires_at !== undefined
    ) {
      const deadline = paymentDeadline(data, o.created, q.channel)
      if (!deadline || deadline <= Date.now()) {
        await this.patch(o, { state: 'manual_review', case_reason: 'SUPPLIER_WINDOW_UNKNOWN' })
        return
      }
      if (o.pay_by && deadline < o.pay_by) {
        await this.patch(o, { pay_by: deadline, status_unavailable_since: undefined })
        return
      }
    }
    if (
      o.status_unavailable_since &&
      data.order_state === 'WaitingForPayment' &&
      o.state === 'awaiting_payment' &&
      data.payment_state === 'WalletCreated'
    ) {
      await this.patch(o, { status_unavailable_since: undefined })
      return
    }
    const state = data.order_state
    // A partial transfer is no longer an ordinary unpaid invoice. Keep the
    // supplier reference; never ask the buyer to pay the original total again.
    if (state === 'PartialPaymentStarted' || data.payment_state === 'PartialPaymentStarted') {
      await this.patch(o, { state: 'manual_review', case_reason: 'SUPPLIER_PARTIAL_PAYMENT' })
      return
    }
    if (
      ['Expired', 'PaymentFailed', 'PaymentSetupFailed', 'Refunded', 'Canceled', 'WaitingForManualAction'].includes(
        String(state),
      )
    ) {
      await this.patch(o, {
        state: state === 'Expired' && !o.paid && data.payment_state === 'Expired' ? 'expired' : 'manual_review',
        case_reason: 'SUPPLIER_' + String(state).toUpperCase(),
      })
      return
    }
    if (state === 'PaymentStarted') {
      if (!o.paid) await this.patch(o, { state: 'payment_started' })
      return
    }
    if (data.payment_state !== 'PaymentReceived') return
    if (!['Done', 'Completed'].includes(String(state))) {
      await this.patch(o, { state: 'payment_received', paid: true })
      return
    }
    const d = line(data, q, email)!,
      code = d.pin_code
    if (typeof code !== 'string' || !code || code.length > 4096) {
      await this.patch(o, { state: 'manual_review', paid: true, case_reason: 'SUPPLIER_DELIVERY_MISSING' })
      return
    }
    const privateContent = {
      ...(code.startsWith('https://') ? { url: code } : { code }),
      ...(typeof d.security_code === 'string' && { pin: d.security_code }),
    }
    await this.patch(o, {
      state: 'ready',
      paid: true,
      delivery: await seal(cryptoKey, o.order_id, JSON.stringify(privateContent)),
      claim_until: Date.now() + ttl,
    })
  }
  private async view(o: CrOrder, q: Quote) {
    const ready =
      !!o.delivery && !!o.claim_until && o.claim_until > Date.now() && ['ready', 'claimed'].includes(o.state)
    const pay =
      o.state === 'awaiting_payment' && !o.status_unavailable_since && o.pay_by && o.pay_by > Date.now() && o.receiver
    return {
      ...supplierView(q),
      order_id: o.order_id,
      quote_id: q.quote_id,
      order_state: o.state,
      payment_status: o.paid
        ? 'received'
        : o.state === 'expired'
          ? 'expired'
          : ['manual_review', 'refund_review'].includes(o.state)
            ? 'review_required'
            : 'awaiting_funds',
      fulfillment_status: ready
        ? 'ready_to_claim'
        : o.state === 'claimed'
          ? 'completed'
          : ['manual_review', 'refund_review'].includes(o.state)
            ? 'review_required'
            : o.paid
              ? 'processing'
              : 'pending',
      supplier_settlement: { status: o.paid ? 'paid' : 'none' },
      payout: { status: 'none' },
      created_at: new Date(o.created).toISOString(),
      updated_at: new Date(o.changed).toISOString(),
      ...(o.case_reason && { case_reason: o.case_reason }),
      next_action: pay
        ? {
            type: 'pay',
            payment: {
              chainId: '8453',
              tokenSymbol: 'USDC',
              tokenAddress: BASE.assetId,
              amount: q.total,
              receiverAddress: o.receiver,
            },
            pay_by: new Date(o.pay_by!).toISOString(),
          }
        : ready
          ? { type: 'open_owner_claim_page', url: this.host.env.GIFT_CLAIM_ORIGIN + '/claim-pk/' + o.order_id }
          : ['manual_review', 'refund_review'].includes(o.state)
            ? { type: 'contact_support' }
            : o.state === 'expired'
              ? { type: 'requote' }
              : ['claimed', 'closed'].includes(o.state)
                ? { type: 'none' }
                : { type: 'wait', poll_after_seconds: 15 },
    }
  }
  async read(owner: string, id: string, refresh = true, status = 200): Promise<Response> {
    let o = await this.s.get<CrOrder>('o:' + id)
    if (o?.settlement !== 'cryptorefills' || o.owner !== owner) return perr(404, 'NOT_FOUND')
    const q = await this.s.get<Quote>('crq:' + o.quote_id)
    if (!q || q.owner !== owner) return perr(404, 'NOT_FOUND')
    if (refresh) {
      await this.refreshSafe(o, q)
      o = (await this.s.get<CrOrder>('o:' + id))!
    }
    return pjson(await this.view(o, q), status)
  }
  async alarm() {
    try {
      await this.s.transaction(async (tx) => {
        const pending = (await tx.get<{ id: string; expires: number }[]>('cr-pending')) ?? []
        const expired = pending.filter((x) => x.expires <= Date.now())
        if (!expired.length) return
        for (const entry of expired) await tx.delete('crq:' + entry.id)
        await tx.put(
          'cr-pending',
          pending.filter((x) => x.expires > Date.now()),
        )
      })
    } catch {
      /* Cleanup can retry independently of active orders. */
    }
    const ids = (await this.s.get<string[]>('cr-active')) ?? []
    for (const id of ids) {
      try {
        const o = await this.s.get<CrOrder>('o:' + id),
          q = o && (await this.s.get<Quote>('crq:' + o.quote_id))
        if (o && q) await this.refreshSafe(o, q)
        if (
          !o ||
          ['expired', 'manual_review', 'closed', 'refund_review'].includes(o.state) ||
          (o.state === 'claimed' && !o.delivery)
        )
          await this.s.transaction(async (tx) => {
            await tx.put(
              'cr-active',
              ((await tx.get<string[]>('cr-active')) ?? []).filter((x) => x !== id),
            )
          })
      } catch {
        /* One storage or supplier failure must not block other orders. */
      }
    }
  }
}

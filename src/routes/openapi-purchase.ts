/**
 * OpenAPI fragment for the gift purchase API (src/gift-cards/purchase-route.ts,
 * docs/gift-purchase-api.md). Merged into the static document by openapi.ts.
 * tests/gift-purchase-api.test.ts checks route / path parity both ways.
 */
const ref = (name: string) => ({ $ref: '#/components/schemas/' + name })
const json = (schema: unknown, example?: unknown, examples?: Record<string, { value: unknown }>) => ({
  'application/json': { schema, ...(example !== undefined && { example }), ...(examples && { examples }) },
})
const err = (description: string, example: unknown) => ({ description, content: json(ref('PurchaseError'), example) })
const E401 = err('Missing, invalid, expired or revoked credential.', { error: 'UNAUTHENTICATED' })
const E404 = err('Not found, or not visible to this buyer (never 403).', { error: 'NOT_FOUND' })
const E409 = err('Conflict: idempotency key reused with another body, quote already ordered with other options, or the quote must be renewed. On selection_changed discard the old selection and confirm the latest quote.', { error: 'REQUOTE_REQUIRED', reason: 'quote_expired' })
const E422 = err('Missing or invalid input. `fields` names them; `allowed` lists accepted values when known.', { error: 'INPUT_REQUIRED', fields: ['package_id'], allowed: { package_id: ['netflix-usa<&>30', 'netflix-usa<&>60'] } })
const E429 = { description: 'Rate limited. Honour Retry-After.', headers: { 'Retry-After': { schema: { type: 'integer' } } }, content: json(ref('PurchaseError'), { error: 'RATE_LIMITED' }) }
const E503 = err('New purchases are paused (funder path off, new orders paused, purchase not enabled for the product). Existing orders keep their status, settlement and claim.', { error: 'PURCHASE_PAUSED', reason: 'funder_send_off' })
const bearer = [{ buyerBearer: [] }]
const orderId = { name: 'order_id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }

const netflixQuote = {
  quote_id: '6f1c2d3e-0000-4000-8000-000000000001', status: 'payable', product_id: 'netflix-usa', package_id: 'netflix-usa<&>30',
  face: { amount: '30', currency: 'USD' }, supplier: { amount: '30.5', currency: 'USDC' }, service_fee: { amount: '0', currency: 'USDC', bps: 0 },
  total: { amount: '30.5', currency: 'USDC' }, source: { chainId: '8453', tokenSymbol: 'USDC' },
  network_fee_note: 'total is the Base USDC amount the order settles. The source network and bridge fee is added on the source side and shown in next_action.payment.amount after the order is created.',
  expires_at: '2026-12-08T10:15:00.000Z',
}
const openaiCustomQuote = { ...netflixQuote, requires_openai_us_confirmation: true, quote_id: '6f1c2d3e-0000-4000-8000-000000000003', product_id: 'openai-usa', package_id: null, amount_type: 'custom', face: { amount: '25', currency: 'USD' }, supplier: { amount: '25', currency: 'USDC' }, service_fee: { amount: '0', currency: 'USDC', bps: 0 }, total: { amount: '25', currency: 'USDC' } }
const steamQuote = { ...netflixQuote, quote_id: '6f1c2d3e-0000-4000-8000-000000000002', product_id: 'steam-usa', package_id: 'steam-usa<&>20', face: { amount: '20', currency: 'USD' }, supplier: { amount: '20.5', currency: 'USDC' }, service_fee: { amount: '0', currency: 'USDC', bps: 0 }, total: { amount: '20.5', currency: 'USDC' } }
const unpaidOrder = {
  order_id: '0a1b2c3d-0000-4000-8000-000000000001', product_id: 'netflix-usa', brand: 'Netflix', country: 'US', package_id: 'netflix-usa<&>30',
  face: { amount: '30', currency: 'USD' }, total: { amount: '30.5', currency: 'USDC' }, service_fee: { amount: '0', currency: 'USDC', bps: 0 },
  payment_status: 'awaiting_funds', payout: { status: 'none' }, supplier_settlement: { status: 'none' }, fulfillment_status: 'pending',
  next_action: { type: 'pay', payment: { rozoPaymentId: 'b6e1...c2f0', chainId: '8453', tokenSymbol: 'USDC', tokenAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', amount: '30.55', receiverAddress: '0xcdcdcd...cdcd' }, pay_by: '2026-12-08T10:50:00.000Z' },
  created_at: '2026-12-08T10:00:00.000Z', updated_at: '2026-12-08T10:00:01.000Z',
}
const readyOrder = {
  ...unpaidOrder, order_id: '0a1b2c3d-0000-4000-8000-000000000002', product_id: 'steam-usa', brand: 'Steam', package_id: 'steam-usa<&>20', face: { amount: '20', currency: 'USD' },
  total: { amount: '20.5', currency: 'USDC' }, service_fee: { amount: '0', currency: 'USDC', bps: 0 },
  payment_status: 'received', paid: { amount: '20.55', currency: 'USDC' }, payout: { status: 'completed', tx_hash: '0x1111...1111' },
  supplier_settlement: { status: 'paid' }, fulfillment_status: 'ready_to_claim', next_action: { type: 'open_owner_claim_page', url: 'https://gift.rozo.ai/claim-pk/0a1b2c3d-0000-4000-8000-000000000002' },
}
const catalogItem = { product_id: 'netflix-usa', brand: 'Netflix', category: 'gift_card', country: 'US', face_currency: 'USD', inventory_status: 'available', observed_at: '2026-12-08T10:00:00.000Z', purchase_status: 'buyable' }

export const purchaseOpenApiPaths = {
  '/v1/catalog': {
    get: {
      operationId: 'listGiftCatalog', tags: ['Gift purchase'], summary: 'Search approved gift card products',
      description: 'Only approved products appear: pinned products, and with the open catalog on, every gift card of the requested country that needs no recipient details and has fixed face values (prepaid payment cards and crypto products excluded). Open catalog products are listed only when `country` is given. Pinned products come first. Anonymous when the catalog is public; otherwise a buyer credential is required.',
      security: [{}, { buyerBearer: [] }],
      parameters: [
        { name: 'q', in: 'query', description: 'Brand name search (alias: query).', schema: { type: 'string', maxLength: 64 } },
        { name: 'query', in: 'query', schema: { type: 'string', maxLength: 64 } },
        { name: 'country', in: 'query', description: 'ISO 3166-1 alpha-2. Required to list open catalog products.', schema: { type: 'string', pattern: '^[A-Z]{2}$' } },
        { name: 'category', in: 'query', schema: { type: 'string', enum: ['gift_card'] } },
        { name: 'limit', in: 'query', description: 'Open catalog on: page size, default 50.', schema: { type: 'integer', minimum: 1, maximum: 100 } },
        { name: 'cursor', in: 'query', description: 'Open catalog on: next_cursor from the previous page.', schema: { type: 'string', pattern: '^[0-9]{1,5}$' } },
      ],
      responses: {
        '200': { description: 'Catalog items', content: json({ type: 'object', required: ['items'], properties: { items: { type: 'array', items: ref('CatalogItem') }, total: { type: 'integer', description: 'Open catalog on only.' }, next_cursor: { type: ['string', 'null'], description: 'Open catalog on only. null on the last page.' } } }, undefined, {
          netflix: { value: { items: [catalogItem] } },
          steam: { value: { items: [{ ...catalogItem, product_id: 'steam-usa', brand: 'Steam' }] } },
          open: { value: { items: [{ ...catalogItem, product_id: 'amazon-usa', brand: 'Amazon.com USA' }], total: 3, next_cursor: null } },
        }) },
        '401': E401, '404': E404, '422': E422,
      },
    },
  },
  '/v1/catalog/{product_id}': {
    get: {
      operationId: 'getGiftProduct', tags: ['Gift purchase'], summary: 'Live packages and purchase schema of one product',
      security: [{}, { buyerBearer: [] }],
      parameters: [{ name: 'product_id', in: 'path', required: true, schema: { type: 'string' } }],
      responses: {
        '200': { description: 'Product detail', content: json(ref('CatalogDetail'), undefined, {
          netflix: { value: { ...catalogItem, packages: [{ package_id: 'netflix-usa<&>30', face_amount: '30' }, { package_id: 'netflix-usa<&>60', face_amount: '60' }], purchase_schema: { type: 'object', required: ['product_id', 'package_id', 'source'] } } },
          steam: { value: { ...catalogItem, product_id: 'steam-usa', brand: 'Steam', packages: [{ package_id: 'steam-usa<&>20', face_amount: '20' }, { package_id: 'steam-usa<&>30', face_amount: '30' }, { package_id: 'steam-usa<&>50', face_amount: '50' }], purchase_schema: { type: 'object', required: ['product_id', 'package_id', 'source'] } } },
          openai_custom_amount: { value: { ...catalogItem, product_id: 'openai-usa', brand: 'OpenAI (US only)', packages: [{ package_id: 'openai-usa<&>20', face_amount: '20' }, { package_id: 'openai-usa<&>40', face_amount: '40' }], range: { min: '15', max: '250', step: '5', currency: 'USD' },
            purchase_schema: { type: 'object', required: ['product_id', 'source'], oneOf: [{ required: ['package_id'] }, { required: ['face_amount'] }] } } },
        }) },
        '401': E401, '404': E404,
      },
    },
  },
  '/v1/quotes': {
    post: {
      operationId: 'createGiftQuote', tags: ['Gift purchase'], summary: 'Price one package or custom face amount for one payment source',
      description: '`payable` only when a real unpaid supplier invoice is frozen for this buyer and package (or face amount) with enough pay window left. Otherwise `indicative` (no invoice). Send exactly one of `package_id` and `face_amount`; `face_amount` is accepted only when the product detail offers a `range` (min + n * step, at most 2 decimals). Invalid amounts are 422 with `fields: ["face_amount"]` and `reason` one of format, below_min, above_max, off_grid, no_range.',
      security: bearer,
      requestBody: { required: true, content: json(ref('QuoteRequest'), undefined, {
        netflix: { value: { product_id: 'netflix-usa', package_id: 'netflix-usa<&>30', source: { chainId: '8453', tokenSymbol: 'USDC' } } },
        steam: { value: { product_id: 'steam-usa', package_id: 'steam-usa<&>20', source: { chainId: '1500', tokenSymbol: 'USDC' } } },
        openai_custom_amount: { value: { product_id: 'openai-usa', face_amount: '25', source: { chainId: '8453', tokenSymbol: 'USDC' } } },
      }) },
      responses: { '200': { description: 'Quote', content: json(ref('Quote'), undefined, { netflix: { value: netflixQuote }, steam: { value: steamQuote }, openai_custom_amount: { value: openaiCustomQuote } }) }, '401': E401, '404': E404, '409': E409, '422': E422, '429': E429 },
    },
  },
  '/v1/orders': {
    post: {
      operationId: 'createGiftOrder', tags: ['Gift purchase'], summary: 'Confirm a payable quote',
      description: 'One order per buyer and quote. A retry with another Idempotency-Key and the same body returns the original order.',
      security: bearer,
      parameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,128}$' } }],
      requestBody: { required: true, content: json(ref('OrderRequest'), { quote_id: netflixQuote.quote_id, payment_method: 'wallet', delivery: { channel: 'chat' } }) },
      responses: {
        '200': { description: 'Existing order (retry)', content: json(ref('Order'), unpaidOrder) },
        '201': { description: 'Order created', content: json(ref('Order'), undefined, { netflix: { value: unpaidOrder }, steam: { value: { ...unpaidOrder, product_id: 'steam-usa', brand: 'Steam', package_id: 'steam-usa<&>20' } } }) },
        '401': E401, '404': E404, '409': E409, '422': E422, '429': E429, '503': E503,
      },
    },
    get: {
      operationId: 'listGiftOrders', tags: ['Gift purchase'], summary: 'Own orders, newest first (at most 20)', security: bearer,
      responses: { '200': { description: 'Orders', content: json({ type: 'object', properties: { orders: { type: 'array', items: ref('Order') } } }, { orders: [readyOrder, unpaidOrder] }) }, '401': E401, '429': E429 },
    },
  },
  '/v1/orders/{order_id}': {
    get: {
      operationId: 'getGiftOrder', tags: ['Gift purchase'], summary: 'Order status: payment, payout, supplier settlement, fulfillment', security: bearer, parameters: [orderId],
      responses: { '200': { description: 'Order', content: json(ref('Order'), undefined, { netflix: { value: unpaidOrder }, steam: { value: readyOrder } }) }, '401': E401, '404': E404, '429': E429 },
    },
  },
  '/v1/orders/{order_id}/claim/challenge': {
    post: {
      operationId: 'giftClaimChallenge', tags: ['Gift purchase'], summary: 'Passkey claim challenge (owner claim page only)',
      description: 'Alias of the existing Passkey claim challenge. Bearer must be the rozo-claim-passkey issuer from the claim origin. Body is `{}`.',
      security: bearer, parameters: [orderId], requestBody: { required: true, content: json({ type: 'object', maxProperties: 0 }, {}) },
      responses: { '200': { description: 'Challenge', content: json({ type: 'object', properties: { challenge: { type: 'string' }, expires_at: { type: 'string' }, rp_id: { type: 'string' } } }, { challenge: '<base64url>', expires_at: '2026-12-08T11:02:00.000Z', rp_id: 'rozo.ai' }) }, '404': E404 },
    },
  },
  '/v1/orders/{order_id}/claim': {
    post: {
      operationId: 'giftClaim', tags: ['Gift purchase'], summary: 'Reveal the card after Passkey verification (owner claim page only)',
      description: 'Alias of the existing Passkey reveal: one-time challenge, owner wallet binding, Landing verification. The card material appears only here.',
      security: bearer, parameters: [orderId],
      requestBody: { required: true, content: json({ type: 'object', required: ['credential_id', 'client_data', 'auth_data', 'signature'], properties: { credential_id: { type: 'string' }, client_data: { type: 'string' }, auth_data: { type: 'string' }, signature: { type: 'string' } } }) },
      responses: { '200': { description: 'Card material and an ack token', content: json({ type: 'object', properties: { code: { type: 'string' }, pin: { type: 'string' }, url: { type: 'string' }, ack_token: { type: 'string' } } }) }, '404': E404, '429': E429, '503': E503 },
    },
  },
  '/v1/orders/{order_id}/guest-claim': {
    post: { operationId: 'revealGuestGift', tags: ['Gift purchase'], summary: 'Reveal a delivered gift to its signed guest owner', security: bearer, parameters: [orderId],
      requestBody: { required: true, content: json({ type: 'object', maxProperties: 0 }, {}) },
      responses: { '200': { description: 'Private card material and the acknowledgement token', content: json({ type: 'object', required: ['ack_token'], properties: { code: { type: 'string' }, pin: { type: 'string' }, url: { type: 'string' }, ack_token: { type: 'string' } } }) }, '404': E404 } },
  },
  '/v1/orders/{order_id}/guest-claim/ack': {
    post: { operationId: 'ackGuestGift', tags: ['Gift purchase'], summary: 'Acknowledge saving the guest gift and erase its encrypted delivery', security: bearer, parameters: [orderId],
      requestBody: { required: true, content: json({ type: 'object', required: ['ack_token'], properties: { ack_token: { type: 'string' } } }) },
      responses: { '200': { description: 'Acknowledged', content: json({ type: 'object', properties: { acknowledged: { const: true } } }) }, '404': E404 } },
  },
  '/v1/buyer/delegations': {
    post: {
      operationId: 'createBuyerDelegation', tags: ['Gift purchase'], summary: 'Create a revocable agent credential (secret shown once)',
      description: 'Only with a per-request JWS from the verified web session. Scopes: catalog, quote, order:create, order:read. At most 5 active.',
      security: bearer, requestBody: { required: false, content: json({ type: 'object', properties: { label: { type: 'string', maxLength: 64 }, ttl_days: { type: 'integer', minimum: 1, maximum: 90, default: 30 } } }, { label: 'my laptop CLI', ttl_days: 30 }) },
      responses: { '201': { description: 'Created', content: json(ref('Delegation'), { id: 'dlg_0123456789abcdef0123456789abcdef', label: 'my laptop CLI', scopes: ['catalog', 'quote', 'order:create', 'order:read'], created_at: '2026-12-08T10:00:00.000Z', expires_at: '2027-01-07T10:00:00.000Z', last_used_at: null, status: 'active', secret: 'gb_live_<43 chars, shown once>' }) }, '401': E401, '404': E404, '409': err('Five active delegations already.', { error: 'DELEGATION_LIMIT_REACHED' }), '422': E422 },
    },
    get: {
      operationId: 'listBuyerDelegations', tags: ['Gift purchase'], summary: 'List delegations (never secrets)', security: bearer,
      responses: { '200': { description: 'Delegations', content: json({ type: 'object', properties: { delegations: { type: 'array', items: ref('Delegation') } } }) }, '401': E401, '404': E404 },
    },
  },
  '/v1/buyer/delegations/{delegation_id}': {
    delete: {
      operationId: 'revokeBuyerDelegation', tags: ['Gift purchase'], summary: 'Revoke a delegation', security: bearer,
      parameters: [{ name: 'delegation_id', in: 'path', required: true, schema: { type: 'string', pattern: '^dlg_[a-f0-9]{32}$' } }],
      responses: { '200': { description: 'Revoked', content: json({ type: 'object', properties: { id: { type: 'string' }, status: { const: 'revoked' } } }) }, '401': E401, '404': E404 },
    },
  },
}

const money = (currency?: string) => ({ type: 'object', required: ['amount', 'currency'], properties: { amount: { type: ['string', 'null'], pattern: '^\\d+(\\.\\d+)?$' }, currency: currency ? { const: currency } : { type: 'string' } } })

export const purchaseOpenApiSchemas = {
  PurchaseError: { type: 'object', required: ['error'], properties: { error: { type: 'string', enum: ['UNAUTHENTICATED', 'NOT_FOUND', 'INPUT_REQUIRED', 'UNSUPPORTED_SOURCE', 'IDEMPOTENCY_CONFLICT', 'QUOTE_ALREADY_ORDERED', 'REQUOTE_REQUIRED', 'ORDER_LIMIT_REACHED', 'DELEGATION_LIMIT_REACHED', 'RATE_LIMITED', 'PURCHASE_PAUSED', 'JSON_REQUIRED', 'BODY_TOO_LARGE', 'HTTPS_REQUIRED'] }, reason: { type: 'string' }, fields: { type: 'array', items: { type: 'string' } }, allowed: { type: 'object' } } },
  CatalogItem: { type: 'object', required: ['product_id', 'brand', 'category', 'country', 'face_currency', 'inventory_status', 'purchase_status'], properties: { product_id: { type: 'string' }, brand: { type: 'string' }, category: { const: 'gift_card' }, country: { type: 'string' }, face_currency: { type: 'string' }, inventory_status: { enum: ['available', 'sold_out', 'unknown'] }, observed_at: { type: ['string', 'null'], format: 'date-time' }, purchase_status: { enum: ['browse_only', 'buyable'] } } },
  CatalogDetail: { allOf: [ref('CatalogItem'), { type: 'object', required: ['packages', 'purchase_schema'], properties: { packages: { type: 'array', items: { type: 'object', required: ['package_id', 'face_amount'], properties: { package_id: { type: 'string' }, face_amount: { type: 'string' } } } }, range: { type: 'object', description: 'Present when a custom face amount may be ordered: min + n * step up to max (already within the face cap), in the card currency. The USDC price is known only from the quote.', required: ['min', 'max', 'step', 'currency'], properties: { min: { type: 'string' }, max: { type: 'string' }, step: { type: 'string' }, currency: { type: 'string' } } }, purchase_schema: { type: 'object', description: 'JSON Schema of the quote request for this product, with allowed values.' } } }] },
  QuoteRequest: { type: 'object', required: ['product_id', 'source'], oneOf: [{ required: ['package_id'] }, { required: ['face_amount'] }], additionalProperties: false, properties: { product_id: { type: 'string' }, package_id: { type: 'string' }, face_amount: { type: 'string', description: 'Card value as a decimal string (at most 2 decimals), only for products whose detail has a range. Send instead of package_id.' }, source: { type: 'object', required: ['chainId', 'tokenSymbol'], properties: { chainId: { type: 'string' }, tokenSymbol: { type: 'string' }, intent: { const: 'stellar_payin_contracts', description: 'Only for Stellar USDC contract payments.' } } } } },
  Quote: { type: 'object', required: ['quote_id', 'status', 'face', 'supplier', 'service_fee', 'total', 'source', 'expires_at'], properties: { requires_openai_us_confirmation: { type: 'boolean' }, quote_id: { type: ['string', 'null'] }, status: { enum: ['payable', 'indicative'] }, reason: { type: 'string' }, product_id: { type: 'string' }, package_id: { type: ['string', 'null'], description: 'null for a custom face amount' }, amount_type: { const: 'custom', description: 'Present only for a custom face amount.' }, face: money(), supplier: money('USDC'), service_fee: { allOf: [money('USDC'), { type: 'object', properties: { bps: { type: 'integer' } } }] }, total: money('USDC'), source: { type: 'object', properties: { chainId: { type: 'string' }, tokenSymbol: { type: 'string' }, intent: { const: 'stellar_payin_contracts', description: 'Only for Stellar USDC contract payments.' } } }, network_fee_note: { type: 'string' }, expires_at: { type: ['string', 'null'], format: 'date-time' } } },
  OrderRequest: { type: 'object', required: ['quote_id', 'payment_method', 'delivery'], additionalProperties: false, properties: { openai_us_confirmation: { type: 'string', format: 'uuid', description: 'Required only for openai-usa. Copy the current quote_id only after the buyer explicitly acknowledges US location, US account, USD web billing and eligible use. Never infer consent from chat.' }, quote_id: { type: 'string', format: 'uuid' }, payment_method: { const: 'wallet' }, delivery: { type: 'object', required: ['channel'], properties: { channel: { const: 'chat' } } } } },
  NextAction: { oneOf: [
    { type: 'object', required: ['type', 'payment', 'pay_by'], properties: { type: { const: 'pay' }, pay_by: { type: 'string', format: 'date-time' }, payment: { type: 'object', required: ['rozoPaymentId', 'chainId', 'tokenSymbol', 'tokenAddress', 'amount', 'receiverAddress'], properties: { rozoPaymentId: { type: 'string' }, chainId: { type: 'string' }, tokenSymbol: { type: 'string' }, tokenAddress: { type: 'string' }, amount: { type: 'string' }, receiverAddress: { type: 'string' }, memo: { type: 'string' }, decimals: { type: 'integer' }, receiverAddressContract: { type: 'string' }, receiverMemoContract: { type: 'string' } } } } },
    { type: 'object', required: ['type', 'url'], properties: { type: { const: 'open_owner_claim_page' }, url: { type: 'string', format: 'uri' } } },
    { type: 'object', required: ['type'], properties: { type: { enum: ['claim_with_guest_session', 'wait', 'requote', 'contact_support', 'none'] }, poll_after_seconds: { type: 'integer' } } },
  ] },
  Order: { type: 'object', required: ['order_id', 'payment_status', 'payout', 'supplier_settlement', 'fulfillment_status', 'next_action'], properties: {
    order_id: { type: 'string', format: 'uuid' }, product_id: { type: 'string' }, brand: { type: 'string' }, country: { type: 'string' }, package_id: { type: ['string', 'null'], description: 'null for a custom face amount' }, amount_type: { const: 'custom', description: 'Present only for a custom face amount.' },
    face: money(), total: money('USDC'), service_fee: money('USDC'), paid: money(),
    payment_status: { enum: ['awaiting_funds', 'received', 'review_required', 'expired'] },
    payout: { type: 'object', required: ['status'], properties: { status: { enum: ['none', 'started', 'completed'] }, tx_hash: { type: 'string' } } },
    supplier_settlement: { type: 'object', required: ['status'], properties: { status: { enum: ['none', 'paying', 'paid', 'unknown'] } } },
    fulfillment_status: { enum: ['pending', 'processing', 'ready_to_claim', 'completed', 'review_required'] },
    case_reason: { type: 'string' }, next_action: ref('NextAction'), created_at: { type: 'string' }, updated_at: { type: 'string' },
  } },
  Delegation: { type: 'object', required: ['id', 'scopes', 'created_at', 'expires_at', 'status'], properties: { id: { type: 'string' }, label: { type: 'string' }, scopes: { type: 'array', items: { enum: ['catalog', 'quote', 'order:create', 'order:read'] } }, created_at: { type: 'string' }, expires_at: { type: 'string' }, last_used_at: { type: ['string', 'null'] }, status: { enum: ['active', 'expired', 'revoked'] }, secret: { type: 'string', description: 'Only in the create response.' } } },
}

export const purchaseSecuritySchemes = {
  buyerBearer: {
    type: 'http', scheme: 'bearer',
    description: 'Either a per-request EdDSA JWS from the verified web session (aud gift-cards, env, method, path, body hash, idempotency key, at most 60 s, one-time jti), or a revocable delegation credential `gb_live_<secret>` for CLI and MCP agents.',
  },
}

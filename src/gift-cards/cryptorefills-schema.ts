/** Shared by catalog details, request validation and the OpenAPI document. */
export const CR_QUOTE_FIELDS = new Set(['provider', 'product_id', 'brand', 'country', 'face_amount', 'source', 'delivery'])
export const CR_QUOTE_SCHEMA = {
  type: 'object',
  required: [...CR_QUOTE_FIELDS],
  additionalProperties: false,
  properties: {
    provider: { const: 'cryptorefills' },
    product_id: { type: 'string', format: 'uuid' },
    brand: { const: 'Netflix' },
    country: { type: 'string', pattern: '^[A-Z]{2}$' },
    face_amount: { type: 'string', pattern: '^[0-9]+(\\.[0-9]{1,2})?$' },
    source: {
      type: 'object',
      required: ['chainId', 'tokenSymbol'],
      additionalProperties: false,
      properties: { chainId: { const: '8453' }, tokenSymbol: { const: 'USDC' } },
    },
    delivery: {
      type: 'object',
      required: ['channel', 'email'],
      additionalProperties: false,
      properties: { channel: { const: 'email' }, email: { type: 'string', format: 'email' } },
    },
  },
}

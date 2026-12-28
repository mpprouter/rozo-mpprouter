import { describe, expect, it } from 'vitest'
import { unwrapMerchantEnvelope } from '../src/playground/upstream'

describe('unwrapMerchantEnvelope', () => {
  it('unwraps the locus success envelope', () => {
    const inner = { choices: [{ message: { content: 'PONG' } }] }
    expect(unwrapMerchantEnvelope({ success: true, data: inner })).toBe(inner)
  })
})

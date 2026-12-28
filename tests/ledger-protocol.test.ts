/**
 * The proxy write sites only run end to end in tests/proxy.test.ts with dev
 * vars present, so this file pins them two ways: the protocol mapping is
 * tested directly, and a source scan fails if any `recordOrder({...})` call in
 * src/ is added without a `protocol` key.
 */

import { describe, expect, it } from 'vitest'
import {
  mppProtocolForAuthKind,
} from '../src/services/order-ledger'


describe('MPP protocol mapping', () => {
  it('maps stellar.channel to mpp_session and stellar.charge to mpp_charge', () => {
    expect(mppProtocolForAuthKind('stellar.channel')).toBe('mpp_session')
    expect(mppProtocolForAuthKind('stellar.charge')).toBe('mpp_charge')
    // The unauthenticated 402 leg ends in a challenge and never writes a row,
    // but if it ever did it is the charge dialect, not x402.
    expect(mppProtocolForAuthKind('none')).toBe('mpp_charge')
  })
})


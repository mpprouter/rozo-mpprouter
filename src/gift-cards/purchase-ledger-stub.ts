import type { GiftEnv } from './auth'
import { PURCHASE_LEDGER_NAME } from './managed-invoice'

/** The live pilot order ledger (the purchase API shares it). */
export function giftLedgerStub(env: GiftEnv): DurableObjectStub {
  const ns = env.GIFT_CARDS!
  return ns.get(ns.idFromName(PURCHASE_LEDGER_NAME))
}

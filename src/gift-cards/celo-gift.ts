import type { GiftEnv } from './auth'

export const GIFT_CELO_SETTLEMENT_MS = 40 * 60_000
export const GIFT_CELO_MIN_PAY_WINDOW_MS = 5 * 60_000

export const giftCeloEnabled = (env: Pick<GiftEnv, 'GIFT_CELO_ENABLED'>) => env.GIFT_CELO_ENABLED === 'true'
export const giftCeloPayBy = (expiresAt: string) => Date.parse(expiresAt) - GIFT_CELO_SETTLEMENT_MS

/**
 * Applies the address screen to incoming requests. Runs before any payment is
 * verified, submitted or forwarded. With no list configured nothing changes.
 *
 * Not covered: a payment that carries no address in the request, such as a
 * plain deposit to the custodial playground account, where the sender is only
 * visible on chain.
 */
import { Credential } from 'mppx'
import { extractPayerFromXdr, parseStellarX402Header } from '../mpp/stellar-x402-server'
import { addressScreen, type AddressScreen, type ScreeningEnv } from './address-screen'

type Env = ScreeningEnv & { STELLAR_NETWORK: string }

/** Headers that can carry a payment credential. */
const CREDENTIAL_HEADERS = ['authorization', 'payment-signature', 'x-payment']

const refuse = (status: number, error: string) => Response.json({ error }, { status })

/** Every address the credential says it pays from. Empty when none is readable. */
export function payersOf(headerValue: string, network: string): string[] {
  const value = /^Payment\s/i.test(headerValue.trim()) ? headerValue.trim() : `Payment ${headerValue.trim()}`
  const found = new Set<string>()
  const fromTransaction = (transaction: unknown) => {
    const payer = typeof transaction === 'string' ? extractPayerFromXdr(transaction, network) : null
    if (payer) found.add(payer)
  }
  try {
    const credential = Credential.deserialize(value) as { source?: unknown; payload?: { transaction?: unknown } }
    if (typeof credential.source === 'string') found.add(credential.source.split(':').at(-1) ?? '')
    fromTransaction(credential.payload?.transaction)
  } catch {
    // Not an MPP credential: try x402.
  }
  const x402 = parseStellarX402Header(value)
  fromTransaction((x402?.payload as { transaction?: unknown } | undefined)?.transaction)
  found.delete('')
  return [...found]
}

function screenOrRefusal(env: Env): AddressScreen | Response | null {
  try {
    return addressScreen(env)
  } catch (error) {
    console.error(`[screening] ${(error as Error).message}`)
    return refuse(503, 'Address screening is unavailable')
  }
}

async function anyBlocked(screen: AddressScreen, addresses: Iterable<string>): Promise<Response | null> {
  try {
    for (const address of addresses) if (await screen.isBlocked(address)) return refuse(403, 'Address not accepted')
    return null
  } catch {
    return refuse(503, 'Address screening is unavailable')
  }
}

/** Refuses a paid call from a blocked payer, or one whose payer is unreadable. */
export async function screenPayment(request: Request, env: Env): Promise<Response | null> {
  const values = CREDENTIAL_HEADERS
    .map((name) => ({ name, value: request.headers.get(name) }))
    .filter((h): h is { name: string; value: string } => !!h.value && (h.name !== 'authorization' || /^Payment\s/i.test(h.value.trim())))
  if (values.length === 0) return null
  const screen = screenOrRefusal(env)
  if (screen === null || screen instanceof Response) return screen
  for (const { value } of values) {
    const payers = payersOf(value, env.STELLAR_NETWORK)
    if (payers.length === 0) return refuse(403, 'Payer could not be identified')
    const blocked = await anyBlocked(screen, payers)
    if (blocked) return blocked
  }
  return null
}

function* strings(value: unknown): Iterable<string> {
  if (typeof value === 'string') yield value
  else if (value && typeof value === 'object') for (const item of Object.values(value)) yield* strings(item)
}

/** Refuses a JSON body that names a blocked address in any field (payouts, channel funders). */
export async function screenJsonBody(request: Request, env: Env): Promise<Response | null> {
  if (request.method === 'GET' || request.method === 'HEAD') return null
  const screen = screenOrRefusal(env)
  if (screen === null || screen instanceof Response) return screen
  let body: unknown
  try {
    body = await request.clone().json()
  } catch {
    return null // The handler rejects a body that is not JSON.
  }
  return anyBlocked(screen, strings(body))
}

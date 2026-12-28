/**
 * Operator alerts, delivered to one webhook. Set ALERT_WEBHOOK_URL as a Worker
 * secret; it receives `{"text": "..."}`. Replace this file to use another
 * channel. Content is redacted by the caller (alert-redaction.ts).
 */
import type { RedactedAlert } from './alert-redaction'

export interface AlertEnv {
  ALERT_WEBHOOK_URL?: string
}

const ALERT_TIMEOUT_MS = 5_000

export function alertSinkConfigured(env: AlertEnv): boolean {
  return !!env.ALERT_WEBHOOK_URL
}

/** Resolves true only when the webhook answered 2xx. Never rejects. */
export async function sendAlert(env: AlertEnv, content: RedactedAlert): Promise<boolean> {
  if (!env.ALERT_WEBHOOK_URL) return false
  try {
    const response = await fetch(env.ALERT_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: String(content) }),
      signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
    })
    return response.ok
  } catch {
    // The error may quote the webhook URL, which is a secret.
    console.warn('[alert] delivery failed')
    return false
  }
}

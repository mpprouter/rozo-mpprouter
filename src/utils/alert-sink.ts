/**
 * Where the generic router sends operator alerts. The entry point supplies an
 * implementation; the generic modules only know this interface.
 */
import type { RouterEnv } from '../router-env'
import type { RedactedAlert } from './alert-redaction'

export interface AlertSink {
  /** False when an alert would go nowhere; callers then skip building one. */
  configured(env: RouterEnv): boolean
  /** Resolves true only on confirmed delivery. Never rejects. */
  send(env: RouterEnv, content: RedactedAlert): Promise<boolean>
}

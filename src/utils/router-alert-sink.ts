/** AlertSink backed by this deployment's alert channel (utils/alert.ts). */
import { alertSinkConfigured, sendAlert, type AlertEnv } from './alert'
import type { AlertSink } from './alert-sink'

export const routerAlertSink: AlertSink = {
  configured: (env) => alertSinkConfigured(env as AlertEnv),
  send: (env, content) => sendAlert(env as AlertEnv, content),
}

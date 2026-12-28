/**
 * The paid proxy of this deployment: the generic handler (proxy-core.ts) with
 * this deployment's alert channel, behind address screening.
 *
 * `bridge` lets an operator settle a route with its own backend instead of a
 * Tempo payment (see OperatorBridge in proxy-extension.ts). None is installed.
 */
import { screenPayment } from '../screening/screen-request'
import { routerAlertSink } from '../utils/router-alert-sink'
import { createProxyHandler } from './proxy-core'
import type { ProxyHandler } from './proxy-extension'

export * from './proxy-core'

const proxy = createProxyHandler({ alerts: routerAlertSink, bridge: null })

export const handleProxy: ProxyHandler = async (request, env, ctx) => (await screenPayment(request, env)) ?? proxy(request, env, ctx)

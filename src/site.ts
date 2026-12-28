/**
 * Public identity of this deployment: hostnames, contact and credits.
 * Replace every value with your own before deploying. API_HOST is the realm of
 * every 402 challenge and of provider registration signatures, so changing it
 * later invalidates credentials that were issued for the old name.
 */
export const API_HOST: string = 'router.example.com'
export const API_ORIGIN = `https://${API_HOST}`
export const WEB_HOST: string = 'www.example.com'
export const WEB_ORIGIN = `https://${WEB_HOST}`
export const HOME_URL: string = 'https://www.example.com'
export const SUPPORT_EMAIL: string = 'support@example.com'
export const OPERATOR_NAME: string = 'the operator'

/** Hosted provider paywalls are served on `<id><HOSTED_SUFFIX>`. */
export const HOSTED_SUFFIX: string = '-pay.example.com'
/** Hostnames of this Worker and its site; never accepted as a provider origin. */
export const OWN_HOSTS: readonly string[] = [API_HOST, 'example.com', WEB_HOST]

/** Last section of /llms.txt. */
export const CREDITS: string = 'Based on MPP Router (https://github.com/mpprouter/rozo-mpprouter).'

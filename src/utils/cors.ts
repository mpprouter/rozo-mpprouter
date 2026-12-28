/** CORS of this deployment. Add your own request or response headers here. */
import { createCors } from './cors-core'

const cors = createCors({ requestHeaders: [], responseHeaders: [] })

export const handlePreflight = cors.handlePreflight
export const withCors = cors.withCors

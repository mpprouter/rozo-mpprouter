/** GET /openapi.json of this deployment. */
import { buildOpenApiSpec, openApiResponse } from './openapi-core'

export const spec = buildOpenApiSpec({ paths: {}, securitySchemes: {}, schemas: {} })

export function handleOpenApi(): Response {
  return openApiResponse(spec)
}

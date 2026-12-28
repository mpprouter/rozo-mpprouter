/** GET /llms.txt of this deployment. Put your own sections in extraSections. */
import type { Env } from '../index'
import { renderLlmsTxt } from './llms-txt-core'

export function handleLlmsTxt(env?: Env): Promise<Response> {
  return renderLlmsTxt(env, { extraSections: '' })
}

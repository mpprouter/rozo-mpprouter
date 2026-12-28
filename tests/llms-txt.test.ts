/**
 * /llms.txt must never drift from the live catalog again — this file
 * used to hardcode "489 paid API endpoints across 88 services" and a
 * hand-typed services prose list that went stale the moment the
 * catalog snapshot changed (catalog-price-labels.test.ts guards
 * the same class of bug in price labels).
 */
import { describe, expect, it } from 'vitest'
import { handleLlmsTxt } from '../src/routes/llms-txt'
import { listPublicCatalog } from '../src/services/merchants'

async function bodyOf(res: Response): Promise<string> {
  return res.text()
}

describe('GET /llms.txt', () => {
  it('reports the live payable endpoint count, not a hardcoded number', async () => {
    const catalog = listPublicCatalog()
    const payableCount = catalog.filter(e => e.payment_status !== 'unavailable').length

    const body = await bodyOf(await handleLlmsTxt())

    expect(payableCount).toBeGreaterThan(0)
    expect(body).toContain(`> ${payableCount} paid API endpoints`)
    expect(body).toContain(`Full catalog (${catalog.length} entries)`)
    // The stale hardcoded number must be gone.
    expect(body).not.toContain('489 paid API endpoints')
    expect(body).not.toContain('(489 entries)')
  })

})

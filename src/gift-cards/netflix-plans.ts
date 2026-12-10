// The card supplier does not set the monthly subscription price. Read the
// country-specific official page per inquiry; omit the figure on any drift.
import { readBoundedText } from '../services/provider-check'

const SOURCE = 'https://help.netflix.com/en/node/24926/us'

export async function netflixUsPlans(fetcher: typeof fetch) {
  try {
    const response = await fetcher(SOURCE, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(4000) })
    if (!response.ok) { await response.body?.cancel(); return null }
    const html = await readBoundedText(response, 256 * 1024)
    const text = html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ').replace(/\s+/g, ' ')
    const start = text.indexOf('Pricing (US Dollar)')
    if (start < 0) return null
    const section = text.slice(start, start + 700)
    const price = (label: string) => {
      const matches = [...section.matchAll(new RegExp('\\b'+label+'\\s*:\\s*\\$(\\d{1,3}\\.\\d{2})\\s*/\\s*month\\b','g'))]
      return matches.length === 1 && Number(matches[0][1]) > 0 ? matches[0][1] : null
    }
    const ads = price('Standard with ads'), standard = price('Standard'), premium = price('Premium')
    return ads && standard && premium ? { ads, standard, premium, checked_at: new Date().toISOString(), source: SOURCE } : null
  } catch { return null }
}

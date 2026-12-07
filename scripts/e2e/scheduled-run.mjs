/**
 * Scheduled wrapper around charge-e2e.mjs, for a local scheduler (macOS
 * launchd) or any cron. It does not notify anyone: it writes one JSON result
 * file and exits with a code; the caller decides whom to tell.
 *
 *   1. balance guard: skip the paid run if the test wallet holds less Circle
 *      USDC than MIN_USDC (default 2.0)
 *   2. run charge-e2e.mjs (real money, <= MAX_AUTO_USD per call, <= MAX_RUN_USD
 *      per run; both may only be lowered from 0.10 / 1.00)
 *   3. persist one row per check to Supabase table
 *      analytics_app_mpprouter_charge_evals through the restricted RPC
 *      mpprouter_charge_eval_insert, when SUPABASE_URL + SUPABASE_ANON_KEY +
 *      CHARGE_EVAL_RPC_SECRET are set (never in --dry-run or --no-persist)
 *   4. write the result JSON (--json-out <path>, also printed to stdout)
 *
 * Usage:
 *   node scripts/e2e/scheduled-run.mjs --json-out <path> [--dry-run] [--no-persist]
 *        [--x402-only | --no-x402] [check ids...]
 *
 * Env: E2E_STELLAR_SECRET (required unless --dry-run; environment only),
 * E2E_STELLAR_ADDRESS (optional; must match the seed), MIN_USDC, MAX_AUTO_USD,
 * MAX_RUN_USD, SUPABASE_URL, SUPABASE_ANON_KEY, CHARGE_EVAL_RPC_SECRET,
 * PAY_PER_CALL_DIR (MPP checks only), STELLAR_RPC_URL.
 *
 * Exit codes (the result JSON's `outcome` says the same thing):
 *   0 PASS            every tested check passed (dry run: every quote valid)
 *   1 FAIL            ran; at least one check failed, is OUTCOME_UNKNOWN, or
 *                     nothing was testable (NOTHING_TESTED)
 *   2 NOT_RUN         config error, refused wallet, or router unhealthy;
 *                     nothing was paid
 *   3 LOW_BALANCE     skipped by the balance guard; nothing was paid
 *   4 CRASH           the eval died without a report; payments may have
 *                     happened, check the wallet on Horizon
 *   5 PERSIST_FAILED  the eval passed but writing to Supabase failed
 * A scheduler must not restart the job on a non-zero exit: every rerun pays.
 * Never prints secrets; charge-e2e redacts child output.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Keypair } from '@stellar/stellar-sdk'

import { BLOCKED_STELLAR_ADDRESSES, CURRENT_E2E_WALLET, mask } from './x402-stellar-payer.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const MIN_USDC = Number(process.env.MIN_USDC || '2')
const CIRCLE_USDC_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'

const EXIT = { PASS: 0, FAIL: 1, NOTHING_TESTED: 1, NOT_RUN: 2, LOW_BALANCE: 3, CRASH: 4, PERSIST_FAILED: 5 }

function parseArgs(argv) {
  const o = { jsonOut: null, dryRun: false, persist: true, pass: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json-out') o.jsonOut = argv[++i]
    else if (a.startsWith('--json-out=')) o.jsonOut = a.slice('--json-out='.length)
    else if (a === '--no-persist') o.persist = false
    else if (a === '--dry-run') { o.dryRun = true; o.pass.push(a) }
    else o.pass.push(a)
  }
  if (o.jsonOut === undefined || o.jsonOut === '') throw new Error('--json-out needs a path')
  return o
}

/** The wallet the run uses. With a seed, it is derived from it and must match. */
function resolveWallet(dryRun) {
  const expected = process.env.E2E_STELLAR_ADDRESS || CURRENT_E2E_WALLET
  if (BLOCKED_STELLAR_ADDRESSES.has(expected)) throw new Error(`E2E_STELLAR_ADDRESS ${mask(expected)} is a blocked wallet`)
  const seed = (process.env.E2E_STELLAR_SECRET || '').trim()
  if (!seed) {
    if (dryRun) return expected
    throw new Error('E2E_STELLAR_SECRET is not set')
  }
  let derived
  try { derived = Keypair.fromSecret(seed).publicKey() } catch { throw new Error('E2E_STELLAR_SECRET is not a valid Stellar secret seed') }
  if (derived !== expected || BLOCKED_STELLAR_ADDRESSES.has(derived)) {
    throw new Error(`E2E_STELLAR_SECRET derives to ${mask(derived)}, expected ${mask(expected)}`)
  }
  return derived
}

async function usdcBalance(addr) {
  const r = await fetch(`https://horizon.stellar.org/accounts/${addr}`, { signal: AbortSignal.timeout(20_000) })
  if (!r.ok) throw new Error(`horizon ${r.status}`)
  const j = await r.json()
  const b = (j.balances || []).find((x) => x.asset_code === 'USDC' && x.asset_issuer === CIRCLE_USDC_ISSUER)
  return b ? Number(b.balance) : 0
}

// Persist via the restricted RPC (anon key + Vault-checked secret); the job
// never holds a service-role key. Table: analytics_app_mpprouter_charge_evals.
async function persist(report, usdSpent) {
  const { SUPABASE_URL: url, SUPABASE_ANON_KEY: key, CHARGE_EVAL_RPC_SECRET: secret } = process.env
  if (!url || !key || !secret) return { ok: null, detail: 'not configured' }
  const rows = report.results.map((r) => ({
    run_ts: report.ts, router_base: report.base, provider: r.id, family: r.family,
    mode: r.mode, verdict: r.verdict, blame: r.blame,
    detail: r.http_status != null ? `${r.detail} | http=${r.http_status}` : r.detail,
    usd_spent: usdSpent == null ? null : usdSpent.toFixed(6),
  }))
  const res = await fetch(`${url}/rest/v1/rpc/mpprouter_charge_eval_insert`, {
    method: 'POST',
    headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ p_secret: secret, p_rows: rows }),
    signal: AbortSignal.timeout(20_000),
  })
  const text = (await res.text()).slice(0, 160)
  if (!res.ok) return { ok: false, detail: `HTTP ${res.status} ${text}` }
  return { ok: true, detail: `${text} rows` }
}

function finish(result, jsonOut) {
  result.exit_code = EXIT[result.outcome]
  const text = JSON.stringify(result, null, 2)
  console.log(text)
  if (jsonOut) writeFileSync(jsonOut, text)
  console.error(`outcome: ${result.outcome} (exit ${result.exit_code})`)
  process.exit(result.exit_code)
}

async function main() {
  const started = new Date().toISOString()
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (e) {
    console.error(`config error: ${e.message}`)
    process.exit(EXIT.NOT_RUN)
  }
  const base = { schema: 'mpprouter-charge-eval-run/1', started, dry_run: opts.dryRun, min_usdc: MIN_USDC }

  let wallet
  try {
    wallet = resolveWallet(opts.dryRun)
  } catch (e) {
    return finish({ ...base, outcome: 'NOT_RUN', reason: e.message }, opts.jsonOut)
  }
  base.wallet = mask(wallet)

  const bal = await usdcBalance(wallet).catch((e) => { console.error('balance check failed:', e.message); return null })
  base.usdc_before = bal
  if (!opts.dryRun && bal !== null && bal < MIN_USDC) {
    // No full address in the output: a funding request must take the address
    // from a pinned source (CURRENT_E2E_WALLET), never from a log.
    return finish({ ...base, outcome: 'LOW_BALANCE', reason: `wallet USDC ${bal} < MIN_USDC ${MIN_USDC}` }, opts.jsonOut)
  }

  const tmp = mkdtempSync(join(tmpdir(), 'charge-eval-'))
  const out = join(tmp, 'report.json')
  const t0 = Date.now()
  // The seed reaches the child through the environment only, never argv.
  const run = spawnSync(process.execPath, [join(HERE, 'charge-e2e.mjs'), ...opts.pass], {
    env: { ...process.env, JSON_OUT: out }, stdio: ['ignore', 'ignore', 'inherit'], timeout: 20 * 60 * 1000,
  })
  const secs = Math.round((Date.now() - t0) / 1000)
  base.duration_s = secs
  base.eval_exit = run.status

  if (!existsSync(out)) {
    rmSync(tmp, { recursive: true, force: true })
    const outcome = run.status === 2 ? 'NOT_RUN' : 'CRASH'
    return finish({ ...base, outcome, reason: `charge-e2e exited ${run.status}${run.signal ? ` (${run.signal})` : ''} without a report` }, opts.jsonOut)
  }
  const report = JSON.parse(readFileSync(out, 'utf8'))
  rmSync(tmp, { recursive: true, force: true })

  const after = opts.dryRun ? bal : await usdcBalance(wallet).catch(() => null)
  const usdSpent = !opts.dryRun && bal !== null && after !== null ? bal - after : null
  let persisted = { ok: null, detail: opts.dryRun ? 'dry run, not persisted' : 'disabled (--no-persist)' }
  if (!opts.dryRun && opts.persist) {
    persisted = await persist(report, usdSpent).catch((e) => ({ ok: false, detail: `error ${e.message}` }))
  }

  const green = opts.dryRun ? 'DRY_RUN_OK' : 'PASS'
  const skipped = report.results.filter((r) => r.verdict === 'SKIP')
  const fails = report.results.filter((r) => r.verdict !== green && r.verdict !== 'SKIP')
  const tested = report.results.length - skipped.length
  let outcome = tested === 0 ? 'NOTHING_TESTED' : fails.length ? 'FAIL' : 'PASS'
  if (outcome === 'PASS' && persisted.ok === false) outcome = 'PERSIST_FAILED'

  return finish({
    ...base,
    outcome,
    usdc_after: after,
    usd_spent: usdSpent,
    budget_reserved_usd: report.budget_reserved_usd,
    caps: report.caps,
    tested,
    passed: tested - fails.length,
    failures: fails.map((r) => ({ id: r.id, verdict: r.verdict, blame: r.blame, detail: r.detail })),
    skipped: skipped.map((r) => ({ id: r.id, detail: r.detail })),
    persisted,
    report,
  }, opts.jsonOut)
}

main().catch((e) => {
  console.error(e?.message || String(e))
  process.exit(EXIT.CRASH)
})

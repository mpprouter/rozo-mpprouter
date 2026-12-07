/**
 * Real-money charge E2E for the MPP Router provider suite.
 *
 * Two payment paths, each proving the whole chain with a 200 and a sane body:
 *   - MPP charge/session (PROVIDERS): client pays Stellar USDC -> Router pool
 *     -> Router pays merchant via Tempo -> merchant returns result. Paid by
 *     shelling out to the stellar-agent-wallet `pay-per-call` skill.
 *   - x402 exact on Stellar (X402_CHECKS): paid in-process by
 *     ./x402-stellar-payer.mjs (built on @x402/stellar from the lockfile).
 * Failures are classified per the SOP responsibility table (us / merchant /
 * unknown).
 *
 * This SPENDS REAL USDC. Caps: MAX_AUTO_USD per call (default and ceiling
 * 0.10) and MAX_RUN_USD per run (default and ceiling 1.00). The run budget
 * is reserved before every payment and never released: x402 reserves the
 * exact quote, an MPP call reserves the full per-call cap because the
 * wallet tool does not report the amount it signed.
 *
 * Usage:
 *   node scripts/e2e/charge-e2e.mjs                       # all checks
 *   node scripts/e2e/charge-e2e.mjs openai deepseek       # subset by id
 *   node scripts/e2e/charge-e2e.mjs --x402-only           # only the x402 checks
 *   node scripts/e2e/charge-e2e.mjs --no-x402             # only the MPP checks
 *   node scripts/e2e/charge-e2e.mjs --dry-run             # unpaid quotes only, no key needed
 *   node scripts/e2e/charge-e2e.mjs --json-out <path>     # also write the report there
 *
 * Env:
 *   E2E_STELLAR_SECRET    Stellar seed of the E2E test wallet. Environment
 *                         only; there is no file fallback and no argv form.
 *                         Must derive to E2E_STELLAR_ADDRESS (default: the
 *                         current E2E wallet GATR4H...3TQL).
 *   E2E_STELLAR_ADDRESS   optional, expected public address of that seed
 *   JSON_OUT              same as --json-out
 *   PAY_PER_CALL_DIR      pay-per-call skill dir, MPP path only
 *                         (default: latest mpprouter plugin cache)
 *   MAX_AUTO_USD          per-call cap (default 0.10, may only be lowered)
 *   MAX_RUN_USD           per-run cap (default 1.00, may only be lowered)
 *   STELLAR_RPC_URL       Soroban RPC used to build x402 payloads
 *   ROUTER_BASE_OVERRIDE  test against a non-prod router
 *
 * Exit codes: 0 every tested check PASS (or DRY_RUN_OK in --dry-run),
 *             1 at least one tested check is not PASS,
 *             2 not run (bad config, refused wallet, router unhealthy),
 *             4 crashed mid-run (payments may have happened, no report).
 */

import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync, chmodSync, globSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Keypair } from '@stellar/stellar-sdk'

import { ROUTER_BASE, PROVIDERS, X402_CHECKS } from './providers.mjs'
import {
  BLOCKED_STELLAR_ADDRESSES,
  CURRENT_E2E_WALLET,
  createRunBudget,
  loadSignerFromEnv,
  lookupLedgerByTx,
  mask,
  payX402Once,
  redactSecrets,
  resolveCaps,
  units7ToUsd,
} from './x402-stellar-payer.mjs'

const BASE = process.env.ROUTER_BASE_OVERRIDE || ROUTER_BASE
const MAX_AUTO_USD = process.env.MAX_AUTO_USD || '0.10'
const MAX_RUN_USD = process.env.MAX_RUN_USD || '1.00'
const SECRET_VAR = 'E2E_STELLAR_SECRET'

function parseArgs(argv) {
  const opts = { dryRun: false, x402: true, mpp: true, jsonOut: process.env.JSON_OUT || null, only: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run') opts.dryRun = true
    else if (a === '--x402-only') opts.mpp = false
    else if (a === '--no-x402') opts.x402 = false
    else if (a === '--json-out') opts.jsonOut = argv[++i]
    else if (a.startsWith('--json-out=')) opts.jsonOut = a.slice('--json-out='.length)
    else if (a.startsWith('--')) throw new Error(`unknown flag ${a}`)
    else opts.only.push(a)
  }
  if (!opts.x402 && !opts.mpp) throw new Error('--x402-only and --no-x402 together select nothing')
  if (opts.jsonOut === undefined || opts.jsonOut === '') throw new Error('--json-out needs a path')
  return opts
}

function resolvePayPerCallDir() {
  if (process.env.PAY_PER_CALL_DIR) return process.env.PAY_PER_CALL_DIR
  const home = process.env.HOME
  const candidates = globSync(
    `${home}/.claude/plugins/cache/mpprouter/stellar-agent-wallet/*/skills/pay-per-call`,
  )
  if (!candidates.length) {
    throw new Error(
      'pay-per-call skill not found. Set PAY_PER_CALL_DIR or install the mpprouter plugin.',
    )
  }
  // Highest version last after sort.
  candidates.sort()
  return candidates[candidates.length - 1]
}

/**
 * MPP path only: the wallet tool reads the seed from a file, so write it to a
 * 0600 temp file that the caller deletes in a finally. The seed comes from the
 * environment only and must derive to the expected E2E wallet.
 */
function checkedSeed() {
  const secret = (process.env[SECRET_VAR] || '').trim()
  if (!secret) throw new Error(`${SECRET_VAR} is not set`)
  let address
  try { address = Keypair.fromSecret(secret).publicKey() } catch { throw new Error(`${SECRET_VAR} is not a valid Stellar secret seed`) }
  const expected = process.env.E2E_STELLAR_ADDRESS || CURRENT_E2E_WALLET
  if (BLOCKED_STELLAR_ADDRESSES.has(address) || address !== expected) {
    throw new Error(`${SECRET_VAR} derives to ${mask(address)}, expected ${mask(expected)}; refusing`)
  }
  return { secret, address }
}

function extractSecretFile() {
  const { secret } = checkedSeed()
  const dir = mkdtempSync(join(tmpdir(), 'mpp-e2e-'))
  // Self-clean: if ANY step after the dir exists throws (writeFile, chmod),
  // delete the dir before re-throwing so a partially-written key file can
  // never be left on disk outside the caller's try/finally.
  try {
    const file = join(dir, 'stkey')
    writeFileSync(file, secret, { mode: 0o600 })
    chmodSync(file, 0o600)
    return { file, dir }
  } catch (e) {
    rmSync(dir, { recursive: true, force: true })
    throw e
  }
}

/**
 * Classify a pay-per-call result into the SOP responsibility verdict.
 * Returns { verdict, blame, detail }.
 */
function classify(p, { ok, stdout, stderr, json }) {
  // The router wraps merchant responses as { success: true, data: <body> }.
  // Unwrap so per-provider okCheck sees the real upstream body.
  const unwrap = (j) => (j && j.success === true && j.data ? j.data : j)
  if (ok && json && p.okCheck(unwrap(json))) {
    return { verdict: 'PASS', blame: 'none', detail: 'full chain OK, valid upstream body' }
  }
  if (ok && json) {
    return { verdict: 'PASS_WEAK', blame: 'none', detail: 'HTTP 200 but body shape unexpected (manual check)' }
  }
  // Drop the wallet tool's plaintext-key advisory so it cannot mask the real error.
  const err = ((stderr || '') + (stdout || '')).split('\n').filter((l) => !/Signing key loaded|--identity <name>/.test(l)).join('\n')
  if (/Pay \$[\d.]+ USDC on mainnet\? \(yes\/no\)/.test(err)) {
    return { verdict: 'FAIL', blame: 'us', detail: `quote exceeds MAX_AUTO_USD=$${MAX_AUTO_USD}; not paid (raise the cap deliberately or drop the route)` }
  }
  if (/model_not_found|does not exist or you do not have access|invalid model|unknown model/i.test(err)) {
    return { verdict: 'FAIL', blame: 'merchant', detail: `merchant no longer serves model ${p.body?.model ?? '?'} (model_not_found; router auto-refunds)` }
  }
  if (/Route not enabled for payment/i.test(err)) {
    return { verdict: 'FAIL', blame: 'us', detail: 'router catalog has payment disabled for this route (403)' }
  }
  if (/descriptor required for TIP-1034/i.test(err)) {
    return { verdict: 'FAIL', blame: 'us', detail: 'voucher missing TIP-1034 descriptor (mppx too old)' }
  }
  if (/session channel not installed/i.test(err)) {
    return { verdict: 'FAIL', blame: 'us', detail: 'session channel not opened for this merchant (503)' }
  }
  if (/pool balance insufficient/i.test(err)) {
    return { verdict: 'FAIL', blame: 'us', detail: 'router pool underfunded (503)' }
  }
  if (/cumulative.*deposit|channel underfunded|exceeds.*deposit/i.test(err)) {
    return { verdict: 'FAIL', blame: 'us', detail: 'channel deposit exhausted — needs topup / new channel' }
  }
  if (/502|merchant payment failed/i.test(err) && /5\d\d|internal error/i.test(err)) {
    return { verdict: 'FAIL', blame: 'merchant', detail: 'we paid OK, merchant returned 5xx (502)' }
  }
  if (/402/.test(err)) {
    return { verdict: 'FAIL', blame: 'us', detail: 'challenge could not be satisfied (402 loop)' }
  }
  return { verdict: 'FAIL', blame: 'unknown', detail: err.replace(/\s+/g, ' ').slice(0, 200) }
}

function payOne(p, secretFile, payDir) {
  const url = `${BASE}${p.publicPath}`
  const args = [
    'tsx',
    join(payDir, 'run.ts'),
    url,
    '--method',
    p.method,
    '--body',
    JSON.stringify(p.body),
    '--secret-file',
    secretFile,
    '--network',
    'pubnet',
    '--max-auto',
    MAX_AUTO_USD,
    // No --yes: the wallet's mainnet gate returns early on --yes and never
    // checks --max-auto, so an over-cap quote would be auto-signed. Without
    // it, amount <= MAX_AUTO_USD pays unattended and anything above hits the
    // confirm prompt, which reads EOF (stdin ignored) and aborts unpaid.
    '--json',
  ]
  try {
    const stdout = execFileSync('npx', args, {
      cwd: join(payDir, '../..'),
      encoding: 'utf8',
      timeout: 90000,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let json = null
    try {
      json = JSON.parse(stdout.trim().split('\n').filter(Boolean).pop())
    } catch {}
    // Redact before anything from the child can be stored/logged.
    return { ok: true, stdout: redactSecrets(stdout), stderr: '', json }
  } catch (e) {
    return {
      ok: false,
      stdout: redactSecrets(e.stdout?.toString() || ''),
      stderr: redactSecrets(e.stderr?.toString() || String(e.message || e)),
      json: null,
    }
  }
}

/** Dry run for an MPP route: one unpaid request, expect a 402 with a quote. */
async function probeMppUnpaid(p) {
  try {
    const r = await fetch(`${BASE}${p.publicPath}`, {
      method: p.method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(p.body),
      signal: AbortSignal.timeout(30_000),
    })
    await r.text().catch(() => '')
    const www = r.headers.get('www-authenticate') || ''
    if (r.status === 402 && /^Payment\s/i.test(www)) {
      return { verdict: 'DRY_RUN_OK', blame: 'none', detail: 'dry run: MPP 402 challenge received, not paid' }
    }
    return { verdict: 'FAIL', blame: 'us', detail: `dry run: expected MPP 402, got ${r.status}` }
  } catch (e) {
    return { verdict: 'FAIL', blame: 'unknown', detail: `dry run: request failed: ${redactSecrets(e?.message || e)}` }
  }
}

function emit(report, jsonOut) {
  const text = JSON.stringify(report, null, 2)
  console.log(text)
  if (jsonOut) writeFileSync(jsonOut, text)
}

async function main() {
  let opts, caps
  try {
    opts = parseArgs(process.argv.slice(2))
    caps = resolveCaps({ maxAutoUsd: MAX_AUTO_USD, maxRunUsd: MAX_RUN_USD })
  } catch (e) {
    console.error(`config error: ${e.message}`)
    process.exit(2)
  }
  const pick = (list) => (opts.only.length ? list.filter((p) => opts.only.includes(p.id)) : list)
  const x402Targets = opts.x402 ? pick(X402_CHECKS) : []
  const mppTargets = opts.mpp ? pick(PROVIDERS) : []
  if (!x402Targets.length && !mppTargets.length) {
    console.error('config error: no checks selected')
    process.exit(2)
  }

  // Health gate.
  const h = await fetch(`${BASE}/health`).then((r) => r.json()).catch((e) => ({ error: String(e) }))
  if (h?.status !== 'ok') {
    console.error('ROUTER UNHEALTHY, aborting real-money run:', JSON.stringify(h).slice(0, 300))
    process.exit(2)
  }
  // The x402 quotes on snapshot routes pay the router pool; pin payTo to the
  // pool the router itself reports.
  const routerPool = h?.stellar?.router_pool
  if (x402Targets.length && !/^G[A-Z2-7]{55}$/.test(String(routerPool || ''))) {
    console.error('config error: /health did not report stellar.router_pool')
    process.exit(2)
  }
  console.error(`router OK  base=${BASE}  max-auto=$${units7ToUsd(caps.perCallUnits)}/call  max-run=$${units7ToUsd(caps.perRunUnits)}${opts.dryRun ? '  DRY RUN (no signing, no payment)' : ''}\n`)

  // Catalog gate: a route the router itself lists as not payable is a
  // catalog decision, not a payment-chain failure. Report it as SKIP so the
  // scheduled run does not page anyone for it (403 would otherwise).
  const catalog = await fetch(`${BASE}/v1/services/catalog`).then((r) => r.json()).catch(() => null)
  const payable = new Map()
  const skipNote = new Map()
  const list = Array.isArray(catalog) ? catalog : (catalog?.services ?? catalog?.items ?? catalog?.routes ?? [])
  for (const x of list) if (x?.public_path && typeof x.payment_enabled === 'boolean') { payable.set(x.public_path, x.payment_enabled); if (x.payment_status_note) skipNote.set(x.public_path, String(x.payment_status_note)) }
  const catalogSkip = (p) => (payable.size && payable.get(p.publicPath) === false)
    ? { verdict: 'SKIP', blame: 'none', detail: `catalog: payment_enabled=false — ${(skipNote.get(p.publicPath) || 'no reason recorded').slice(0, 160)}` }
    : null

  const budget = createRunBudget(caps.perRunUnits)
  const results = []
  let wallet = null

  // Preflight everything that can refuse the run BEFORE the first payment,
  // so a config error can never strand a half-paid run without a report.
  let signer = null
  let payDir = null
  if (!opts.dryRun) {
    try {
      if (x402Targets.length) {
        signer = await loadSignerFromEnv()
        wallet = signer.address
      }
      if (mppTargets.length) {
        payDir = resolvePayPerCallDir()
        wallet = checkedSeed().address
      }
    } catch (e) {
      console.error(`config error: ${redactSecrets(e.message)}`)
      process.exit(2)
    }
  }

  // ---- x402 checks first: exact reservations, cheapest ----
  if (x402Targets.length) {
    for (const p of x402Targets) {
      process.stderr.write(`→ ${p.id} (${p.family}/${p.mode}) ${p.publicPath} ... `)
      const skip = catalogSkip(p)
      if (skip) {
        results.push({ id: p.id, family: p.family, mode: p.mode, path: p.publicPath, ...skip })
        process.stderr.write(`${skip.verdict} ${skip.detail}\n`)
        continue
      }
      const r = await payX402Once({
        url: `${BASE}${p.publicPath}`,
        method: p.method,
        body: p.body,
        okCheck: p.okCheck,
        signer,
        budget,
        perCallUnits: caps.perCallUnits,
        expectedPayTo: routerPool,
        dryRun: opts.dryRun,
      })
      let ledger = null
      if (r.settlement_tx) {
        ledger = await lookupLedgerByTx(BASE, r.settlement_tx)
      }
      const extra = [
        r.amount_usd ? `amount=${r.amount_usd}` : null,
        r.settlement_tx ? `tx=${r.settlement_tx}` : null,
        r.latency_ms != null ? `latency=${r.latency_ms}ms` : null,
        ledger?.order_id ? `order=${ledger.order_id}` : null,
        ledger?.protocol ? `protocol=${ledger.protocol}` : (r.settlement_tx ? 'protocol=n/a' : null),
      ].filter(Boolean).join(' ')
      const detail = extra ? `${r.detail} | ${extra}` : r.detail
      results.push({ id: p.id, family: p.family, mode: p.mode, path: p.publicPath, ...r, detail, payer: r.payer ? mask(r.payer) : null, ledger })
      process.stderr.write(`${r.verdict} [${r.blame}] ${detail}\n`)
    }
  }

  // ---- MPP checks (pay-per-call wallet tool) ----
  if (mppTargets.length && opts.dryRun) {
    for (const p of mppTargets) {
      process.stderr.write(`→ ${p.id} (${p.family}/${p.mode}) ${p.publicPath} ... `)
      const c = catalogSkip(p) || await probeMppUnpaid(p)
      results.push({ id: p.id, family: p.family, mode: p.mode, path: p.publicPath, ...c })
      process.stderr.write(`${c.verdict} [${c.blame}] ${c.detail}\n`)
    }
  } else if (mppTargets.length) {
    // payDir and the seed were checked in preflight. The 0600 temp key file is
    // created only inside the try/finally that deletes it.
    let secretFile = null
    let secretDir = null
    try {
      ;({ file: secretFile, dir: secretDir } = extractSecretFile())
    } catch (e) {
      for (const p of mppTargets) {
        results.push({ id: p.id, family: p.family, mode: p.mode, path: p.publicPath, verdict: 'FAIL', blame: 'us', detail: `not run: key file setup failed: ${redactSecrets(e.message)}` })
      }
    }
    if (secretDir) try {
      for (const p of mppTargets) {
        process.stderr.write(`→ ${p.id} (${p.family}/${p.mode}) ${p.publicPath} ... `)
        const skip = catalogSkip(p)
        if (skip) {
          results.push({ id: p.id, family: p.family, mode: p.mode, path: p.publicPath, ...skip })
          process.stderr.write(`${skip.verdict} ${skip.detail}\n`)
          continue
        }
        // The wallet tool does not report what it signed: reserve the full cap.
        const budgetSkip = { verdict: 'SKIP', blame: 'none', detail: `run budget exhausted (${units7ToUsd(budget.reservedUnits)} of ${units7ToUsd(budget.capUnits)} reserved)` }
        if (!budget.reserve(caps.perCallUnits)) {
          results.push({ id: p.id, family: p.family, mode: p.mode, path: p.publicPath, ...budgetSkip })
          process.stderr.write(`${budgetSkip.verdict} ${budgetSkip.detail}\n`)
          continue
        }
        let raw = payOne(p, secretFile, payDir)
        let c = classify(p, raw)
        // Self-heal: a retired model is a config drift, not a broken payment
        // chain. Walk the provider's fallbackModels; the first one that
        // completes counts as PASS and the switch is reported so the default
        // (and the public catalog facade) can be updated.
        let switched = null
        if (c.verdict === 'FAIL' && /model_not_found/.test(c.detail) && Array.isArray(p.fallbackModels)) {
          const original = p.body?.model
          for (const m of p.fallbackModels.filter((x) => x !== original)) {
            if (!budget.reserve(caps.perCallUnits)) break
            process.stderr.write(`\n   ↻ ${p.id}: ${original} retired, retrying with ${m} ... `)
            const q = { ...p, body: { ...p.body, model: m } }
            raw = payOne(q, secretFile, payDir)
            c = classify(q, raw)
            if (c.verdict === 'PASS') { switched = { from: original, to: m }; break }
            if (!/model_not_found/.test(c.detail)) break
          }
        }
        if (switched) c = { ...c, detail: `PASS after model switch ${switched.from} → ${switched.to} (${switched.from} retired by merchant; update default + catalog facade)` }
        results.push({ id: p.id, family: p.family, mode: p.mode, path: p.publicPath, ...c, ...(switched ? { modelSwitched: switched } : {}) })
        process.stderr.write(`${c.verdict} [${c.blame}] ${c.detail}\n`)
      }
    } finally {
      rmSync(secretDir, { recursive: true, force: true })
    }
  }

  console.error('\n=== E2E SUMMARY ===')
  // Only a strict PASS (200 + okCheck passed) is green; in a dry run only
  // DRY_RUN_OK. PASS_WEAK and OUTCOME_UNKNOWN need a human look.
  const green = opts.dryRun ? 'DRY_RUN_OK' : 'PASS'
  const skipped = results.filter((r) => r.verdict === 'SKIP')
  const pass = results.filter((r) => r.verdict === green)
  const tested = results.length - skipped.length
  const notGreen = results.filter((r) => r.verdict !== green && r.verdict !== 'SKIP')
  if (skipped.length) console.error(`SKIP: ${skipped.map((r) => r.id).join(', ')}`)
  console.error(`${green}: ${pass.length}/${tested}  (${pass.map((r) => r.id).join(', ') || 'none'})`)
  for (const r of notGreen) console.error(`${r.verdict} [${r.blame}] ${r.id}: ${r.detail}`)
  console.error(`budget reserved: $${units7ToUsd(budget.reservedUnits)} of $${units7ToUsd(budget.capUnits)}`)

  emit({
    schema: 'mpprouter-charge-eval/2',
    base: BASE,
    ts: new Date().toISOString(),
    dry_run: opts.dryRun,
    wallet: wallet ? mask(wallet) : null,
    caps: { per_call_usd: units7ToUsd(caps.perCallUnits), per_run_usd: units7ToUsd(caps.perRunUnits) },
    budget_reserved_usd: units7ToUsd(budget.reservedUnits),
    results,
  }, opts.jsonOut)
  process.exit(tested > 0 && notGreen.length === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(redactSecrets(e?.stack || String(e)))
  // 4 = crashed mid-run: payments may have happened, there is no report.
  process.exit(4)
})

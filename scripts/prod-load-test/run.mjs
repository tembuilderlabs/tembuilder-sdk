#!/usr/bin/env node
// Manual, billable load test of PRODUCTION PDF rendering through the public
// /v1 API. It is an explicit one-off exception to the "never test production"
// rule: it never runs from CI or hooks, refuses to start without
// --i-understand-production, and stops at a hard render budget.
//
//   node scripts/prod-load-test/run.mjs --check                     # validate env, no renders
//   node scripts/prod-load-test/run.mjs --i-understand-production   # full run
//
// Options: --env <file> (default scripts/prod-load-test/.env, gitignored)
//          --steps smoke,ramp,burst,contention,mixed,soak
//          --out <dir> (default ~/tembuilder-loadtest-reports/<timestamp>)
//          --max-renders <n> (overrides MAX_RENDERS)
//
// Output: report.md (human summary with pass/fail ticks), audit.json (every
// request, sample, event and check; the source of truth for later analysis)
// and samples.csv. API keys are never written anywhere.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

const SCRIPT_VERSION = 1
const BROWSER_HOUR_USD = 0.09

// Pass thresholds. End-to-end (e2e) time is measured by this client: submit
// until a terminal status is observed, so it includes network, Temporal
// dispatch, queueing and polling granularity (about 1 s).
const T = {
  invoiceP95LowMs: 12_000, // smoke and ramp up to 5 concurrent
  invoiceP95FullMs: 15_000, // ramp at 10 concurrent, mixed traffic
  doc40P95Ms: 15_000,
  doc200P95Ms: 25_000,
  burst60DrainMs: 90_000,
  mixedSuccessRate: 0.99,
  soakDriftRatio: 1.3,
  abortFailureRate: 0.05,
}
const SLOW_POLL_AFTER_MS = 30_000
const CLIENT_DEADLINE_MS = 240_000
const MIXED_RATE_PER_SECOND = 0.5
const SOAK_CONCURRENCY = 2
const ALL_STEPS = ['smoke', 'ramp', 'burst', 'contention', 'mixed', 'soak']

// ---------- arguments and configuration ----------
const args = process.argv.slice(2)
const flag = (name) => args.includes(`--${name}`)
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}
const checkOnly = flag('check')
if (!checkOnly && !flag('i-understand-production')) {
  console.error('Refusing to run: this sends real, billable renders to PRODUCTION.')
  console.error('Validate first with --check, then pass --i-understand-production.')
  process.exit(2)
}

// Default: scripts/prod-load-test/.env (gitignored) next to this script.
const envPath = resolve(option('env', fileURLToPath(new URL('.env', import.meta.url))))
let envText
try {
  envText = readFileSync(envPath, 'utf8')
} catch {
  console.error(`Env file not found: ${envPath} (copy scripts/prod-load-test/env.example to scripts/prod-load-test/.env)`)
  process.exit(2)
}
const env = Object.fromEntries(
  envText.split(/\r?\n/).flatMap((line) => {
    const match = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*)\s*$/.exec(line)
    return match ? [[match[1], match[2].replace(/^(['"])(.*)\1$/, '$2')]] : []
  }),
)

function parameters(name) {
  const raw = (env[name] ?? '').trim()
  if (!raw) return undefined
  const text = raw.startsWith('@') ? readFileSync(resolve(raw.slice(1).replace(/^~/, homedir())), 'utf8') : raw
  try {
    return JSON.parse(text)
  } catch (err) {
    console.error(`${name} is not valid JSON: ${err.message}`)
    process.exit(2)
  }
}
function template(prefix) {
  const id = (env[`${prefix}_TEMPLATE_ID`] ?? (prefix === 'INVOICE' ? env.TEMPLATE_ID : '') ?? '').trim()
  if (!id) return undefined
  const version = Number(env[`${prefix}_VERSION`] ?? '') || undefined
  return { id, version, parameters: parameters(`${prefix}_PARAMS`) }
}

const cfg = {
  apiUrl: (env.TEMBUILDER_API_URL || 'https://api.tembuilder.com').replace(/\/+$/, ''),
  proKey: (env.API_KEY || env.PRO_API_KEY || '').trim(),
  freeKey: (env.FREE_API_KEY ?? '').trim(),
  workloads: { invoice: template('INVOICE'), doc40: template('DOC40'), doc200: template('DOC200') },
  freeTemplate: template('FREE_INVOICE'),
  maxRenders: Number(option('max-renders', env.MAX_RENDERS || '650')),
  steps: option('steps', ALL_STEPS.join(',')).split(',').map((s) => s.trim()).filter(Boolean),
}
// Durations can be shortened (for a dry run against a fake API); defaults are the plan.
const MIXED_SECONDS = Number(env.MIXED_SECONDS || 480)
const SOAK_SECONDS = Number(env.SOAK_SECONDS || 480)
const POST_CHECK_WAIT_MS = Number(env.POST_CHECK_WAIT_SECONDS || 60) * 1000
const unknownSteps = cfg.steps.filter((s) => !ALL_STEPS.includes(s))
if (unknownSteps.length) {
  console.error(`Unknown steps: ${unknownSteps.join(', ')}`)
  process.exit(2)
}
if (!cfg.proKey || !cfg.workloads.invoice) {
  console.error('API_KEY and TEMPLATE_ID are required in the env file.')
  process.exit(2)
}
if (!Number.isFinite(cfg.maxRenders) || cfg.maxRenders < 1 || cfg.maxRenders > 2000) {
  console.error('MAX_RENDERS must be between 1 and 2000.')
  process.exit(2)
}

// ---------- state ----------
const runStart = new Date()
const t0 = performance.now()
const now = () => Math.round(performance.now() - t0)
const state = { submitted: 0, stopping: false, stopReason: '' }
const samples = []
const events = []
const steps = []
const checks = []
let currentStep = ''
const pdfChecked = new Set()

function log(type, message, data) {
  events.push({ t: now(), at: new Date().toISOString(), step: currentStep, type, message, ...(data ? { data } : {}) })
  console.log(`[${(now() / 1000).toFixed(1).padStart(7)}s] ${type === 'info' ? '' : type.toUpperCase() + ' '}${message}`)
}

function stop(reason) {
  if (state.stopping) return
  state.stopping = true
  state.stopReason = reason
  log('abort', reason)
}

// ---------- HTTP ----------
async function api(key, method, path, body) {
  const started = performance.now()
  try {
    const response = await fetch(cfg.apiUrl + path, {
      method,
      headers: { ApiKey: key, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    })
    const text = await response.text()
    let json
    try {
      json = JSON.parse(text)
    } catch {}
    return { status: response.status, json, retryAfter: response.headers.get('retry-after'), ms: Math.round(performance.now() - started) }
  } catch (err) {
    return { status: 0, networkError: String(err?.message ?? err), ms: Math.round(performance.now() - started) }
  }
}

// ---------- one render ----------
const CAPACITY_MESSAGE = /capacity is full/i

async function renderOne({ workload, phase, account = 'pro' }) {
  if (state.stopping || state.submitted >= cfg.maxRenders) {
    if (!state.stopping && state.submitted >= cfg.maxRenders) stop(`Render budget reached (${cfg.maxRenders})`)
    return undefined
  }
  state.submitted++
  const key = account === 'free' ? cfg.freeKey : cfg.proKey
  const tpl = account === 'free' ? cfg.freeTemplate : cfg.workloads[workload]
  const sample = {
    seq: samples.length + 1, step: currentStep, phase, workload, account,
    submitAt: new Date().toISOString(), submitT: now(),
    enqueueStatus: 0, enqueueMs: 0, enqueueAttempts: 0, throttled: 0,
    renderId: null, status: 'submitting', errorCode: null, errorMessage: null,
    serverDurationMs: null, e2eMs: null, polls: 0, pdfBytes: null, pdfValid: null,
  }
  samples.push(sample)
  const submitted = performance.now()
  const body = { template_id: tpl.id, ...(tpl.version ? { version: tpl.version } : {}), ...(tpl.parameters ? { parameters: tpl.parameters } : {}) }

  // Enqueue. A 429/503 is the admission budget: honour Retry-After, at most 3 retries.
  let queued
  for (let attempt = 1; attempt <= 4; attempt++) {
    sample.enqueueAttempts = attempt
    const response = await api(key, 'POST', '/v1/pdf/render', body)
    sample.enqueueStatus = response.status
    sample.enqueueMs += response.ms
    if (response.status === 202 && response.json?.render_id) {
      queued = response.json
      break
    }
    if ((response.status === 429 || response.status === 503) && attempt < 4) {
      sample.throttled++
      await sleep(Math.min(Number(response.retryAfter) || 2, 30) * 1000)
      continue
    }
    sample.status = 'rejected'
    sample.errorCode = response.json?.code ?? (response.networkError ? 'NETWORK' : `HTTP_${response.status}`)
    sample.errorMessage = response.json?.description ?? response.networkError ?? null
    sample.e2eMs = Math.round(performance.now() - submitted)
    return sample
  }
  sample.renderId = queued.render_id
  sample.status = 'pending'

  // Poll: 1 s, then 2 s after 30 s. A 404 right after 202 is transitional.
  while (true) {
    const elapsed = performance.now() - submitted
    if (elapsed > CLIENT_DEADLINE_MS) {
      sample.status = 'client_timeout'
      sample.e2eMs = Math.round(elapsed)
      return sample
    }
    await sleep(elapsed > SLOW_POLL_AFTER_MS ? 2000 : 1000)
    sample.polls++
    const response = await api(key, 'GET', `/v1/renders/${queued.render_id}`)
    if (response.status !== 200 || !response.json) continue
    const status = response.json.status
    if (status === 'pending' || status === 'queued') continue
    sample.e2eMs = Math.round(performance.now() - submitted)
    sample.status = status
    sample.serverDurationMs = response.json.duration_ms ?? null
    sample.errorMessage = response.json.error_message || null
    if (status !== 'success' && sample.errorMessage && CAPACITY_MESSAGE.test(sample.errorMessage)) sample.errorCode = 'CAPACITY_FULL'
    if (status === 'success' && response.json.file_url) {
      // Verify a couple of PDFs per workload and phase; downloads are not timed.
      const sampleKey = `${currentStep}:${phase}:${workload}:${account}`
      const seen = [...pdfChecked].filter((k) => k.startsWith(sampleKey)).length
      if (seen < 2) {
        pdfChecked.add(`${sampleKey}:${sample.seq}`)
        try {
          const pdf = Buffer.from(await (await fetch(response.json.file_url, { signal: AbortSignal.timeout(30_000) })).arrayBuffer())
          sample.pdfBytes = pdf.length
          sample.pdfValid = pdf.subarray(0, 5).toString() === '%PDF-'
        } catch {
          sample.pdfValid = false
        }
      }
    }
    return sample
  }
}

// ---------- traffic shapes ----------
async function fixedConcurrency(concurrency, total, phase, pick, untilT) {
  let started = 0
  const worker = async () => {
    while (!state.stopping && (total == null || started < total) && (untilT == null || now() < untilT)) {
      started++
      const sample = await renderOne({ workload: pick(), phase })
      if (!sample) return
      guard()
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker))
}

function weightedPick(weights) {
  const available = Object.entries(weights).filter(([w]) => cfg.workloads[w])
  const sum = available.reduce((acc, [, v]) => acc + v, 0)
  return () => {
    let roll = Math.random() * sum
    for (const [workload, weight] of available) if ((roll -= weight) <= 0) return workload
    return available[0][0]
  }
}

// Abort when unexpected failures exceed 5% of the current step (min 10 samples).
let guardExempt = false
function guard() {
  const mine = samples.filter((s) => s.step === currentStep && s.e2eMs != null && s.account === 'pro')
  if (mine.length < 10) return
  const bad = mine.filter((s) => (guardExempt ? s.status === 'rejected' && s.enqueueStatus >= 500 : s.status !== 'success'))
  if (bad.length / mine.length > T.abortFailureRate) stop(`Failure rate ${pct(bad.length / mine.length)} in step "${currentStep}" exceeded ${pct(T.abortFailureRate)}`)
}

// ---------- statistics ----------
function quantile(values, q) {
  const sorted = values.filter((v) => v != null).sort((a, b) => a - b)
  if (!sorted.length) return null
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]
}
const pct = (ratio) => `${(ratio * 100).toFixed(1)}%`
const sec = (ms) => (ms == null ? '—' : `${(ms / 1000).toFixed(1)}s`)

function summarize(list) {
  const done = list.filter((s) => s.e2eMs != null)
  const ok = done.filter((s) => s.status === 'success')
  const statusCounts = {}
  for (const s of done) {
    const key = s.errorCode && s.status !== 'success' ? `${s.status}:${s.errorCode}` : s.status
    statusCounts[key] = (statusCounts[key] ?? 0) + 1
  }
  return {
    n: done.length, success: ok.length, successRate: done.length ? ok.length / done.length : null,
    e2eP50: quantile(ok.map((s) => s.e2eMs), 0.5), e2eP95: quantile(ok.map((s) => s.e2eMs), 0.95), e2eMax: quantile(ok.map((s) => s.e2eMs), 1),
    serverP50: quantile(ok.map((s) => s.serverDurationMs), 0.5), serverP95: quantile(ok.map((s) => s.serverDurationMs), 0.95),
    waitP95: quantile(ok.filter((s) => s.serverDurationMs != null).map((s) => s.e2eMs - s.serverDurationMs), 0.95),
    throttled: done.reduce((acc, s) => acc + s.throttled, 0), statusCounts,
  }
}

function check(id, name, status, value, threshold, note) {
  checks.push({ id, step: currentStep, name, status, value, threshold, note })
}
const verdict = (ok) => (ok ? 'pass' : 'fail')

function recordStep(name, extra = {}) {
  const mine = samples.filter((s) => s.step === name)
  const groups = {}
  for (const s of mine) (groups[`${s.phase} · ${s.workload}${s.account === 'free' ? ' (free)' : ''}`] ??= []).push(s)
  const entry = { name, startedT: extra.startedT, endedT: now(), total: summarize(mine), groups: Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, summarize(v)])), ...extra }
  steps.push(entry)
  return entry
}

// ---------- steps ----------
async function stepSmoke() {
  for (const workload of ['invoice', 'doc40', 'doc200']) {
    // Optional extra document types; with only TEMPLATE_ID every step uses it.
    if (!cfg.workloads[workload]) continue
    for (let i = 0; i < 5 && !state.stopping; i++) {
      await renderOne({ workload, phase: 'sequential' })
      guard()
    }
  }
  const s = (w) => summarize(samples.filter((x) => x.step === 'smoke' && x.workload === w))
  const invoice = s('invoice')
  check('smoke.success', 'Smoke: mọi render tuần tự đều thành công', verdict(summarize(samples.filter((x) => x.step === 'smoke')).successRate === 1), pct(summarize(samples.filter((x) => x.step === 'smoke')).successRate ?? 0), '100%')
  check('smoke.invoice', 'Smoke: template p95', verdict(invoice.e2eP95 != null && invoice.e2eP95 <= T.invoiceP95LowMs), sec(invoice.e2eP95), `≤ ${sec(T.invoiceP95LowMs)}`)
  if (cfg.workloads.doc40) {
    const d = s('doc40')
    check('smoke.doc40', 'Smoke: tài liệu 40 trang p95', verdict(d.e2eP95 != null && d.e2eP95 <= T.doc40P95Ms), sec(d.e2eP95), `≤ ${sec(T.doc40P95Ms)}`)
  }
  if (cfg.workloads.doc200) {
    const d = s('doc200')
    check('smoke.doc200', 'Smoke: tài liệu 200 trang p95', verdict(d.e2eP95 != null && d.e2eP95 <= T.doc200P95Ms), sec(d.e2eP95), `≤ ${sec(T.doc200P95Ms)}`)
  }
}

async function stepRamp() {
  for (const c of [1, 2, 5, 10]) {
    if (state.stopping) break
    log('info', `ramp: ${c} concurrent × 20 invoices`)
    await fixedConcurrency(c, 20, `c=${c}`, () => 'invoice')
    await sleep(5000)
  }
  const at = (c) => summarize(samples.filter((x) => x.step === 'ramp' && x.phase === `c=${c}`))
  const all = summarize(samples.filter((x) => x.step === 'ramp'))
  check('ramp.success', 'Tăng tải: tỉ lệ thành công 1→10 song song', verdict(all.successRate === 1), pct(all.successRate ?? 0), '100%')
  check('ramp.c5', 'Tăng tải: template p95 ở 5 song song', verdict(at(5).e2eP95 != null && at(5).e2eP95 <= T.invoiceP95LowMs), sec(at(5).e2eP95), `≤ ${sec(T.invoiceP95LowMs)}`)
  check('ramp.c10', 'Tăng tải: template p95 ở 10 song song (đầy pool)', verdict(at(10).e2eP95 != null && at(10).e2eP95 <= T.invoiceP95FullMs), sec(at(10).e2eP95), `≤ ${sec(T.invoiceP95FullMs)}`)
}

async function stepBurst() {
  guardExempt = true
  const drains = {}
  for (const size of [30, 60]) {
    if (state.stopping) break
    log('info', `burst: ${size} invoices submitted at once`)
    const start = now()
    const results = (await Promise.all(Array.from({ length: size }, () => renderOne({ workload: 'invoice', phase: `burst-${size}` })))).filter(Boolean)
    drains[size] = Math.max(0, ...results.map((s) => s.submitT + (s.e2eMs ?? 0))) - start
    log('info', `burst-${size}: drained in ${sec(drains[size])}, ${(results.length / (drains[size] / 60000)).toFixed(0)} renders/min`)
    guard()
    await sleep(20_000)
  }
  guardExempt = false
  const all = summarize(samples.filter((x) => x.step === 'burst'))
  const errors5xx = samples.filter((x) => x.step === 'burst' && (x.status === 'rejected' || x.status === 'client_timeout'))
  check('burst.success', 'Burst: mọi render dồn cùng lúc đều xong (xếp hàng, không rớt)', verdict(all.successRate === 1), pct(all.successRate ?? 0), '100%', all.successRate === 1 ? '' : JSON.stringify(all.statusCounts))
  check('burst.no5xx', 'Burst: không lỗi 5xx / timeout phía client', verdict(errors5xx.length === 0), String(errors5xx.length), '0')
  if (drains[60] != null) check('burst.drain60', 'Burst: 60 render xả hết trong', verdict(drains[60] <= T.burst60DrainMs), sec(drains[60]), `≤ ${sec(T.burst60DrainMs)}`, `thông lượng ≈ ${(60 / (drains[60] / 60000)).toFixed(0)} render/phút`)
  return { drainsMs: drains }
}

async function stepContention() {
  if (!cfg.freeKey || !cfg.freeTemplate) {
    log('info', 'contention: FREE_API_KEY / FREE_INVOICE_TEMPLATE_ID not configured, skipped')
    check('contention.skip', 'Tranh chấp: Pro đầy pool + user khác', 'skip', '—', '—', 'Workspace Free chưa cấu hình')
    return
  }
  guardExempt = true
  // 15 in flight keeps a backlog in the Pro workspace queue (limit 10), so the
  // shared pool stays full between client polls.
  log('info', 'contention: Pro keeps 15 in flight (pool full) while the Free workspace submits 10 renders one by one')
  const pro = fixedConcurrency(15, 45, 'pro-saturating', () => (cfg.workloads.doc40 ? 'doc40' : 'invoice'))
  const free = (async () => {
    await sleep(4000)
    for (let i = 0; i < 10 && !state.stopping; i++) await renderOne({ workload: 'invoice', phase: 'free-during-saturation', account: 'free' })
  })()
  await Promise.all([pro, free])
  guardExempt = false
  // Capacity refusals are the behaviour under test (a finding, not a crash):
  // any render beyond the shared pool fails instead of queueing, whichever
  // workspace sent it. Anything else (5xx, timeouts, other errors) fails.
  const list = samples.filter((x) => x.step === 'contention' && x.e2eMs != null)
  const capacity = (account) => list.filter((x) => x.account === account && x.errorCode === 'CAPACITY_FULL').length
  const total = (account) => list.filter((x) => x.account === account).length
  const other = list.filter((x) => x.status !== 'success' && x.errorCode !== 'CAPACITY_FULL')
  check('contention.clean', 'Tranh chấp: không có lỗi nào khác ngoài "capacity full" (5xx, timeout…)', verdict(other.length === 0), String(other.length), '0',
    other.length ? JSON.stringify([...new Set(other.map((x) => `${x.status}:${x.errorCode ?? ''}:${x.errorMessage ?? ''}`))]) : '')
  const refused = capacity('pro') + capacity('free')
  check('contention.capacity', 'Tranh chấp: render vượt pool chung (10) có bị từ chối không', refused ? 'warn' : 'pass',
    `Pro ${capacity('pro')}/${total('pro')} · Free ${capacity('free')}/${total('free')} bị "capacity full"`, '0',
    refused ? 'khi pool đầy, render dư bị FAILED ngay (không xếp hàng) — ai gửi sau thì người đó rớt' : '')
}

async function stepMixed() {
  const pick = weightedPick({ invoice: 0.7, doc40: 0.25, doc200: 0.05 })
  const end = now() + MIXED_SECONDS * 1000
  log('info', `mixed: ${MIXED_SECONDS}s Poisson arrivals at ${MIXED_RATE_PER_SECOND}/s (70% invoice, 25% 40p, 5% 200p)`)
  const inflight = []
  while (!state.stopping && now() < end) {
    inflight.push(renderOne({ workload: pick(), phase: 'poisson' }).then(() => guard()))
    await sleep(Math.min(10_000, (-Math.log(1 - Math.random()) / MIXED_RATE_PER_SECOND) * 1000))
  }
  await Promise.all(inflight)
  const all = summarize(samples.filter((x) => x.step === 'mixed'))
  const invoice = summarize(samples.filter((x) => x.step === 'mixed' && x.workload === 'invoice'))
  check('mixed.success', 'Tải hỗn hợp: tỉ lệ thành công', verdict((all.successRate ?? 0) >= T.mixedSuccessRate), pct(all.successRate ?? 0), `≥ ${pct(T.mixedSuccessRate)}`)
  check('mixed.invoice', 'Tải hỗn hợp: template p95 khi có tài liệu dài chạy chung', verdict(invoice.e2eP95 != null && invoice.e2eP95 <= T.invoiceP95FullMs), sec(invoice.e2eP95), `≤ ${sec(T.invoiceP95FullMs)}`)
}

async function stepSoak() {
  const start = now()
  const end = start + SOAK_SECONDS * 1000
  log('info', `soak: ${SOAK_SECONDS}s at ${SOAK_CONCURRENCY} concurrent invoices`)
  await fixedConcurrency(SOAK_CONCURRENCY, null, 'steady', () => 'invoice', end)
  const list = samples.filter((x) => x.step === 'soak')
  const span = Math.max(1, end - start)
  const third = (k) => summarize(list.filter((x) => x.submitT >= start + (span * k) / 3 && x.submitT < start + (span * (k + 1)) / 3))
  const first = third(0)
  const last = third(2)
  const all = summarize(list)
  const ratio = first.e2eP95 && last.e2eP95 ? last.e2eP95 / first.e2eP95 : null
  check('soak.success', 'Chạy đều: tỉ lệ thành công', verdict(all.successRate === 1), pct(all.successRate ?? 0), '100%')
  check('soak.drift', 'Chạy đều: p95 không tăng dần (dấu hiệu rò rỉ)', verdict(ratio != null && ratio <= T.soakDriftRatio), ratio == null ? '—' : `${sec(first.e2eP95)} → ${sec(last.e2eP95)} (×${ratio.toFixed(2)})`, `≤ ×${T.soakDriftRatio}`)
  return { firstThird: first, lastThird: last }
}

async function postCheck() {
  currentStep = 'post'
  log('info', `post-check: waiting ${POST_CHECK_WAIT_MS / 1000}s, then looking for renders still pending`)
  await sleep(POST_CHECK_WAIT_MS)
  const result = {}
  for (const [account, key] of [['pro', cfg.proKey], ['free', cfg.freeKey]]) {
    if (!key) continue
    const response = await api(key, 'GET', `/v1/renders?status=pending&per_page=100&started_after=${encodeURIComponent(runStart.toISOString())}`)
    result[account] = { httpStatus: response.status, pending: response.json?.data?.map((r) => ({ id: r.id, started_at: r.started_at })) ?? null }
  }
  // Re-read renders the client gave up on, to learn their final state.
  const timedOut = samples.filter((s) => s.status === 'client_timeout' && s.renderId)
  result.clientTimeoutsFinal = []
  for (const s of timedOut) {
    const response = await api(s.account === 'free' ? cfg.freeKey : cfg.proKey, 'GET', `/v1/renders/${s.renderId}`)
    result.clientTimeoutsFinal.push({ renderId: s.renderId, status: response.json?.status, duration_ms: response.json?.duration_ms })
  }
  const pendingCount = Object.values(result).reduce((acc, r) => acc + (Array.isArray(r?.pending) ? r.pending.length : 0), 0)
  const listOk = Object.entries(result).filter(([k]) => k !== 'clientTimeoutsFinal').every(([, r]) => r.httpStatus === 200)
  check('post.pending', 'Sau test 60s: không còn render treo (pending)', listOk ? verdict(pendingCount === 0) : 'warn', listOk ? String(pendingCount) : 'không đọc được', '0')
  const invalidPdf = samples.filter((s) => s.pdfValid === false).length
  const checkedPdf = samples.filter((s) => s.pdfValid != null).length
  check('post.pdf', 'PDF tải về hợp lệ (mẫu kiểm tra)', verdict(invalidPdf === 0 && checkedPdf > 0), `${checkedPdf - invalidPdf}/${checkedPdf}`, 'tất cả')
  return result
}

// ---------- reports ----------
const outDir = resolve(option('out', join(homedir(), 'tembuilder-loadtest-reports', runStart.toISOString().replace(/[:.]/g, '-'))))
let accounts = {}
let post = null

function writeReports(final) {
  mkdirSync(outDir, { recursive: true, mode: 0o700 })
  const ended = new Date()
  const total = summarize(samples)
  const browserMs = samples.reduce((acc, s) => acc + (s.serverDurationMs ?? 0), 0)
  const counted = checks.filter((c) => c.status !== 'skip')
  const failed = counted.filter((c) => c.status === 'fail')
  const warned = counted.filter((c) => c.status === 'warn')
  const overall = !final ? 'CHƯA XONG' : state.stopping && state.stopReason && !state.stopReason.startsWith('Render budget') ? 'DỪNG GIỮA CHỪNG' : failed.length ? 'KHÔNG ĐẠT' : warned.length ? 'ĐẠT (có cảnh báo)' : 'ĐẠT'
  const icon = { pass: '✅', fail: '❌', warn: '⚠️ ', skip: '⏭️ ' }

  const audit = {
    scriptVersion: SCRIPT_VERSION, final, overall,
    run: { startedAt: runStart.toISOString(), endedAt: ended.toISOString(), durationMs: now(), node: process.version, host: hostname(), apiUrl: cfg.apiUrl, envFile: envPath, args, steps: cfg.steps, maxRenders: cfg.maxRenders, submitted: state.submitted, stopReason: state.stopReason || null },
    accounts,
    templates: { ...cfg.workloads, freeInvoice: cfg.freeTemplate },
    thresholds: T,
    traffic: { MIXED_SECONDS, MIXED_RATE_PER_SECOND, SOAK_SECONDS, SOAK_CONCURRENCY, CLIENT_DEADLINE_MS, POST_CHECK_WAIT_MS },
    cost: { serverDurationSumMs: browserMs, approxBrowserHours: browserMs / 3_600_000, approxUsdBeforeFreeAllowance: (browserMs / 3_600_000) * BROWSER_HOUR_USD, note: 'Approximation from duration_ms; billed Browser Run session time can be longer (launch/close).' },
    summary: total, checks, steps, postCheck: post, events, samples,
  }
  writeFileSync(join(outDir, 'audit.json'), JSON.stringify(audit, null, 2), { mode: 0o600 })

  const columns = ['seq', 'step', 'phase', 'workload', 'account', 'submitAt', 'enqueueStatus', 'enqueueMs', 'throttled', 'renderId', 'status', 'errorCode', 'serverDurationMs', 'e2eMs', 'polls', 'pdfBytes', 'pdfValid', 'errorMessage']
  const csv = [columns.join(','), ...samples.map((s) => columns.map((c) => JSON.stringify(s[c] ?? '')).join(','))].join('\n')
  writeFileSync(join(outDir, 'samples.csv'), csv, { mode: 0o600 })

  const lines = []
  lines.push(`# Tembuilder — test tải production`, '')
  lines.push(`**Kết luận: ${overall}** — ${counted.length - failed.length - warned.length}/${counted.length} tiêu chí đạt${warned.length ? `, ${warned.length} cảnh báo` : ''}${failed.length ? `, ${failed.length} không đạt` : ''}`, '')
  lines.push(`- Thời gian: ${runStart.toLocaleString('vi-VN')} → ${ended.toLocaleString('vi-VN')} (${Math.round(now() / 60000)} phút)`)
  lines.push(`- Render: ${total.n} xong / ${state.submitted} đã gửi · thành công ${total.success} (${pct(total.successRate ?? 0)}) · bị giới hạn tốc độ (retry) ${total.throttled}`)
  lines.push(`- Thời gian browser ước tính: ${(browserMs / 3_600_000).toFixed(2)} giờ ≈ $${((browserMs / 3_600_000) * BROWSER_HOUR_USD).toFixed(2)} (trước 10 giờ miễn phí/tháng)`)
  if (state.stopReason) lines.push(`- Dừng: ${state.stopReason}`)
  lines.push('', '## Tiêu chí', '')
  for (const c of checks) lines.push(`- ${icon[c.status]} **${c.name}** — ${c.value} (yêu cầu ${c.threshold})${c.note ? ` · ${c.note}` : ''}`)
  lines.push('', '## Số liệu từng bước', '', 'e2e = từ lúc gửi tới lúc thấy kết quả (gồm xếp hàng + mạng + poll ~1s). server = `duration_ms` của render. chờ = e2e − server.', '')
  lines.push('| Bước | Nhóm | Số | Thành công | e2e p50 | e2e p95 | server p50 | server p95 | chờ p95 |', '|---|---|---|---|---|---|---|---|---|')
  for (const step of steps) {
    for (const [group, s] of Object.entries(step.groups)) {
      lines.push(`| ${step.name} | ${group} | ${s.n} | ${pct(s.successRate ?? 0)} | ${sec(s.e2eP50)} | ${sec(s.e2eP95)} | ${sec(s.serverP50)} | ${sec(s.serverP95)} | ${sec(s.waitP95)} |`)
    }
  }
  const failures = samples.filter((s) => s.e2eMs != null && s.status !== 'success')
  if (failures.length) {
    lines.push('', '## Lỗi', '')
    const byReason = {}
    for (const s of failures) {
      const reason = `${s.status}${s.errorCode ? ` ${s.errorCode}` : ''}: ${s.errorMessage ?? ''}`.trim()
      byReason[reason] = (byReason[reason] ?? 0) + 1
    }
    for (const [reason, count] of Object.entries(byReason)) lines.push(`- ${count} × ${reason}`)
  }
  lines.push('', `Dữ liệu đầy đủ: \`audit.json\` (mọi render, sự kiện, tiêu chí) và \`samples.csv\`.`)
  writeFileSync(join(outDir, 'report.md'), lines.join('\n') + '\n', { mode: 0o600 })

  if (!final) return
  console.log('\n' + '='.repeat(72))
  console.log(lines.join('\n'))
  console.log('='.repeat(72))
  console.log(`Report: ${join(outDir, 'report.md')}\nAudit:  ${join(outDir, 'audit.json')}`)
}

// ---------- main ----------
async function validate() {
  let ok = true
  const line = (good, text) => {
    console.log(`${good ? '✅' : '❌'} ${text}`)
    if (!good) ok = false
  }
  for (const [account, key, tpls] of [['pro', cfg.proKey, Object.entries(cfg.workloads)], ['free', cfg.freeKey, [['freeInvoice', cfg.freeTemplate]]]]) {
    if (!key) {
      console.log(`⏭️  ${account}: no API key configured${account === 'free' ? ' (contention step will be skipped)' : ''}`)
      continue
    }
    const me = await api(key, 'GET', '/v1/me')
    line(me.status === 200, `${account}: GET /v1/me → ${me.status}${me.json?.workspace_id ? ` workspace ${me.json.workspace_id}, project ${me.json.project?.name}, scopes ${me.json.scopes?.join(' ')}` : ''}`)
    if (me.status === 200) {
      accounts[account] = { workspace_id: me.json.workspace_id, project: me.json.project, scopes: me.json.scopes, api_key_id: me.json.api_key_id }
      line(me.json.scopes?.includes('template:render'), `${account}: key has template:render scope`)
    }
    for (const [name, tpl] of tpls) {
      if (!tpl) continue
      // Accepts a UUID or slug; renders need the UUID. Without configured
      // parameters, use the version's example_parameters (built from defaults).
      const response = await api(key, 'GET', `/v1/templates/${encodeURIComponent(tpl.id)}${tpl.version ? `?version=${tpl.version}` : ''}`)
      const given = tpl.id
      if (response.status === 200 && response.json?.id) tpl.id = response.json.id
      line(response.status === 200, `${account}: template ${name} ${given}${given !== tpl.id ? ` → ${tpl.id}` : ''}${tpl.version ? ` v${tpl.version}` : ''} → ${response.status}${response.json?.name ? ` "${response.json.name}"` : ''}`)
      if (response.status === 200 && tpl.parameters === undefined && response.json?.input?.example_parameters) {
        tpl.parameters = response.json.input.example_parameters
        console.log(`   using example_parameters: ${JSON.stringify(tpl.parameters).slice(0, 160)}`)
      }
    }
  }
  if (accounts.pro && accounts.free && accounts.pro.workspace_id === accounts.free.workspace_id) line(false, 'FREE_API_KEY must belong to a different (Free) workspace than PRO_API_KEY')
  console.log(`Plan: steps ${cfg.steps.join(', ')} · max ${cfg.maxRenders} renders · reports in ${outDir}`)
  return ok
}

const valid = await validate()
if (!valid) {
  console.error('\nConfiguration check failed; nothing was rendered.')
  process.exit(1)
}
if (checkOnly) {
  console.log('\nConfiguration OK. No renders were sent. Run again with --i-understand-production.')
  process.exit(0)
}

let interrupted = false
process.on('SIGINT', () => {
  if (interrupted) process.exit(130)
  interrupted = true
  stop('Interrupted by operator (Ctrl+C); waiting for in-flight renders. Press again to quit immediately.')
})

log('info', `PRODUCTION load test started against ${cfg.apiUrl}; max ${cfg.maxRenders} renders`)
const runners = { smoke: stepSmoke, ramp: stepRamp, burst: stepBurst, contention: stepContention, mixed: stepMixed, soak: stepSoak }
for (const name of cfg.steps) {
  if (state.stopping) break
  currentStep = name
  const startedT = now()
  log('info', `=== step ${name} ===`)
  const extra = await runners[name]()
  recordStep(name, { startedT, ...(extra ?? {}) })
  writeReports(false)
  if (!state.stopping) await sleep(10_000)
}
post = await postCheck()
writeReports(true)
process.exit(checks.some((c) => c.status === 'fail') ? 1 : 0)

# Production render load test (manual, billable)

A one-off exception to "never test production": measures whether production
rendering keeps up with many users, through the public `/v1` API only. It is
never run from CI or git hooks.

```bash
cp scripts/prod-load-test/env.example scripts/prod-load-test/.env   # gitignored
# fill in API_KEY (Pro workspace, template:render scope) and TEMPLATE_ID, then:
node scripts/prod-load-test/run.mjs --check                     # validates keys/templates, sends no renders
node scripts/prod-load-test/run.mjs --i-understand-production   # full run, ~45 min, ≤ MAX_RENDERS renders
```

Steps (`--steps` selects a subset): `smoke` (5 sequential per document),
`ramp` (invoice at 1/2/5/10 concurrent), `burst` (30 then 60 at once),
`contention` (Pro keeps the shared pool full while a Free workspace renders),
`mixed` (8 min Poisson traffic: 70% invoice, 25% 40 pages, 5% 200 pages),
`soak` (8 min at 2 concurrent), then a post-check for renders left pending.

The run stops when a step's unexpected failure rate exceeds 5%, at the render
budget, or on Ctrl+C (in-flight renders are awaited and reported).

Output (default `~/tembuilder-loadtest-reports/<timestamp>/`):

- `report.md` — verdict and ✅/⚠️/❌ per criterion, latency table per step.
- `audit.json` — run metadata, accounts, templates, thresholds, every render
  sample, events, checks and post-check results. API keys are never written.
- `samples.csv` — one row per render.

Run it off-peak: the shared production browser pool is 10, so while the test
fills it, other customers' renders beyond the pool fail with "Render capacity
is full". Revoke the test API keys afterwards.

Optional extra env (not needed): `INVOICE_PARAMS` (JSON parameters for TEMPLATE_ID),
`DOC40_TEMPLATE_ID` / `DOC200_TEMPLATE_ID` for long-document latency,
`FREE_API_KEY` + `FREE_INVOICE_TEMPLATE_ID` (another workspace) for the
contention step, `MAX_RENDERS` (default 650).

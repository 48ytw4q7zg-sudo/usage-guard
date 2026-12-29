# Usage Guard (`magpie-usage-guard`)

[![CI](https://github.com/48ytw4q7zg-sudo/magpie-usage-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/48ytw4q7zg-sudo/magpie-usage-guard/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**[中文 README](README.md)** · [Installation details](INSTALLATION.md) · [108-item Roadmap Mapping](ROADMAP.md) · [Architecture](docs/ARCHITECTURE.md) · [Test & Benchmark Report](docs/TEST_REPORT.md) · [Changelog](CHANGELOG.md)

An independent, durable usage ledger guard plugin for [Magpie](https://github.com/topics/magpie-plugin). It continuously mirrors your usage rows into an **external directory outside Magpie, your agents, and the plugin folder**, protected by a SHA-256 write-ahead log. JSON state snapshots are flushed before atomic replacement, with temp-file cleanup on failure. If you uninstall an agent (e.g. Claude Code, Claude Desktop, Codex) or delete its session JSONL files, your historical usage **stays preserved** — and can optionally be restored back into Magpie through a safety-first, audited workflow.

- **Zero external npm runtime dependencies** (Node built-ins only; runs on Magpie's **Bun 1.5** runtime and **Node 20/22**; no separate runtime download is needed for market installation).
- **Market-ready first-run setup**: GitHub `magpie-plugin` discovery, package integrity/dependency validation and automatic local-service startup on first page open.
- **`magpie.permissions: []`** and loopback-only HTTP server (`127.0.0.1` only).
- **`autoRestore` is `false` by default**: it archives automatically, and **never** writes back to Magpie without your explicit confirmation (or explicitly opting into auto-restore).

---

## Why do session usage rows disappear when you uninstall an agent?

From real inspection of Magpie's ledger behavior (`/v1/magpie/usage/requests`):

| `origin` | How Magpie stores it | After uninstalling an agent / deleting session files directly |
| --- | --- | --- |
| `gateway` (proxied through Magpie) | Persisted in Magpie's own gateway logs | **Kept** in Magpie |
| `reported` (submitted via report API) | Persisted in `~/.config/magpie/usage.jsonl` | **Kept** in `usage.jsonl` |
| `session` (read live from local agent session files such as `~/.claude/projects/*.jsonl`) | **Not persisted** to `usage.jsonl`; read on demand from session files | **Disappears**: once the source JSONL files are gone, Magpie can no longer read them. Auto-backup bundles and WebDAV/GitHub sync do not include these live session rows either |

Magpie's `kept-calls` protection triggers only when a session is deleted *through Magpie's own trash flow*. Uninstalling an agent or deleting session files at the OS level bypasses it. Usage Guard solves this by copying rows into an **external SHA-256-verified archive first** and never physically deleting archived entries.

> Note on accounting: restored rows are written via Magpie's official `POST /v1/magpie/usage/requests` endpoint with `origin: "reported"`. They carry the archived ledger `cost` in USD — Usage Guard does **not** apply promotional multipliers (such as subscription-side Holiday 2x quota multipliers) to `cost`.

---

## Screenshots (real Chromium render, synthetic data)

| Light theme | Dark theme |
| --- | --- |
| ![Light UI](docs/screenshots/dashboard-light.png) | ![Dark UI](docs/screenshots/dashboard-dark.png) |

---

## Install, Upgrade, Uninstall

> Current main version: `0.2.9`. The public repository carries the GitHub topic `magpie-plugin` for Magpie's Unofficial discovery list.

### One-click install from Magpie Plugins (recommended)

1. Open Magpie → **Plugins → Discover → Unofficial**.
2. Search for `Usage Guard`, `用量守护`, or `magpie-usage-guard`.
3. Open the listing published from this GitHub repository and click **Install**.
4. After installation, open the **Usage Guard / 用量守护** page. The Magpie host starts the local service and initializes the external archive automatically.

Unofficial means the public repository is discovered by its GitHub topic; it does not mean Magpie has reviewed or endorsed the plugin. Refresh Discover later if the topic or market cache has only just changed.

### Install directly from GitHub

```powershell
magpie plugin add github:48ytw4q7zg-sudo/magpie-usage-guard
```

Magpie supports the `github:owner/repo` plugin spec. No pre-download, extraction or local folder path is required. The older `v0.2.0` ZIP remains available on [Releases](https://github.com/48ytw4q7zg-sudo/magpie-usage-guard/releases) as a local-directory fallback; installing from the market/GitHub is the recommended way to get current `main`.

### Automatic dependencies and first startup

- **Package installation:** Magpie's bundled Bun resolves dependencies declared in `package.json`. Magpie deliberately installs packages with lifecycle scripts disabled, so this project does not rely on `postinstall`.
- **Runtime dependencies:** Usage Guard currently declares **zero external npm runtime dependencies** and uses Node/Bun built-in modules only. A normal market installation does not need to download Node.js, Python, npm packages or model weights.
- **Automatic check:** On the first page open, Magpie loads `index.mjs`. The plugin checks its version, entry point, page assets, service port, runtime version and whether any declared dependency is resolvable. An incomplete package fails with an actionable reinstall message instead of silently running partially.
- **Automatic initialization:** After the check passes, the host starts the local service (default `127.0.0.1:3498`), initializes the service token and external archive. The default archive is `~/MagpieUsageArchive` (on Windows, under the user's home directory).
- **Page connection:** The page uses Magpie's `magpie.service` bridge to reach the local server; no manual token URL is needed.

You do **not** need to run `npm install`, `pip install`, download Bun/Node, or execute a setup script. Usage Guard is a ledger archive plugin, not a model plugin: it does not download LLM weights or use `magpie-privacy-ensemble`'s Python/CUDA installer.

### Requirements

- Magpie desktop `>= 0.1.7926`, matching `package.json`'s minimum version.
- End users do not need to install Node.js; Magpie provides the Bun host runtime. Node.js 20+ or Bun is only needed for development, tests and the offline CLI.
- The plugin declares `magpie.permissions: []`; its HTTP service binds to `127.0.0.1` only.

### Legacy local ZIP / directory installation

```powershell
# Extract the v0.2.0 ZIP to a permanent directory with package.json and index.mjs inside it
magpie plugin add --yes "C:\\Tools\\magpie-usage-guard\\magpie-usage-guard"
magpie plugin on "C:\\Tools\\magpie-usage-guard\\magpie-usage-guard"
```

### Upgrading and uninstalling

Upgrading from `0.1.x` to `0.2.x` does not require archive migration; v0.2 reads the older flat snapshots and un-hashed journal lines. For a market-installed plugin, use Magpie's installed-plugin update action. For a local-directory installation, re-add the same directory:

```powershell
magpie plugin off "<your-plugin-dir>"
magpie plugin add --yes "<your-plugin-dir>"
magpie plugin on "<your-plugin-dir>"
```

The read-only lifecycle regression script (PowerShell 7+, never posts test usage to Magpie) is:

```powershell
pwsh -NoProfile -File scripts/lifecycle-test.ps1 -PluginDir "<your-plugin-dir>"
```

Uninstall:

```powershell
magpie plugin rm "<your-plugin-dir-or-name>"
```

Turning off or removing Usage Guard **does not delete** `~/MagpieUsageArchive`. Before uninstalling an agent such as Claude Code, generate the UI's pre-uninstall protection bundle and verify `SHA256SUMS.txt`.

## Configuration Highlights

| Option | Default | Purpose |
| --- | --- | --- |
| `port` | `3498` | Loopback-only HTTP port |
| `archiveDir` | `~/MagpieUsageArchive` | External archive directory. Must NOT live inside Magpie config, agent dirs or plugin source (self-check auto-freezes otherwise). |
| `autoSave` | `true` | Continuous ledger capture |
| `autoRestore` | `false` | Automatic restore (off by default — recommended) |
| `restoreScope` | `"session"` | Scope for auto-restore (manual preview supports `session`, `session+reported`, `all`) |
| `pollSeconds` | `10` | Cursor poll interval (seconds); SSE wakes trigger immediate delta pulls |
| `useSSE` | `true` | Subscribe to cursor SSE; degrades to `degraded` polling for 5 min after 6 consecutive failures |
| `restoreDelaySeconds` | `120` | Settle delay for `session` rows |
| `settleGatewaySeconds` | `300` | Settle delay for `gateway` rows |
| `settleReportedSeconds` | `300` | Settle delay for `reported` rows |
| `fingerprintPolicy` | `"strict"` | `strict` (skip ≥80% fingerprint match) · `review` (hold in review pool, never auto-restored) · `off` |
| `amountBreakerUSD` | `50` | Require `confirmCode` when estimated restore total exceeds this USD amount |
| `maxSingleCostUSD` | `200` | Flag single rows above this cost as outliers (hard skip at `cost > 5000`) |
| `reconcileHours` | `12` | Periodic full reconciliation interval (hours) |
| `mirrorDirs` | `[]` | Up to 4 secondary mirror directories (synced with SHA-256 verification after full reconcile and on demand) |
| `maxRemovalSpikeAbs` | `2000` | Removal spike threshold base: `max(value, prevLive*0.3)` triggers auto-freeze of automatic actions |

---

## Safety Model (Why It Won't Double-Restore)

1. **Five-layer dedup funnel (+ baseline)**: scope → still-active-in-Magpie filter → validity/status/date/model filters → settle cooldown & abnormal price checks → `request_id` / `message_id` / in-queue dedup → fingerprint / token-near-match confidence layer. Every layer's filtered count and USD cost is shown in the UI.
2. **Circuit breakers & TOCTOU locks**: `amountBreakerUSD` confirmation code, `planHash` mismatch returns HTTP `409 plan_changed`, Dry-Run field validation, anomaly spike auto-freeze, archive-location safety check, Magpie API contract drift detection.
3. **Idempotency & poison-row isolation**: `batchId` idempotency keys persisted on disk (replaying a completed `batchId` sends **zero** HTTP POSTs), ≥50ms pacing, exponential backoff with `Retry-After`, binary-split isolation for HTTP 400 rows so one malformed row never blocks healthy batches, persistent receipts in `restore-batches/`.
4. **Logical revert & dual accounting**: because Magpie has no public API to delete `reported` rows, you can flag rows as `revertedInArchive` locally and export/report both "pure native" and "with restores" views.
5. **Network & local security**: binds `127.0.0.1` only, validates `Host`, requires `x-usage-guard-token` on all APIs/metrics (403 otherwise), checks `Origin` and `Sec-Fetch-Site` on POSTs, per-route rate limits, strict CSP (`script-src 'self'`), zero `innerHTML` usage in UI, redaction of keys/tokens/prompts/headers before archival, token rotation API.

---

## Offline Read-Only CLI (Decoupled Engine)

Inspect an external archive without Magpie or the plugin running (strictly offline and read-only with respect to Magpie):
```bash
node bin/cli.mjs summary --archive ~/MagpieUsageArchive
node bin/cli.mjs verify  --archive ~/MagpieUsageArchive
node bin/cli.mjs show    --archive ~/MagpieUsageArchive --id "<rowId>"
node bin/cli.mjs export  --archive ~/MagpieUsageArchive --out ./out --redact
```

---

## Verification Summary (Actually Executed)

- **Node 22 & Bun 1.5**: all **16/16 tests pass** (4 core + 11 v2 fault-injection/startup-resume suites + 1 property-based randomized state-machine suite of 24 seeds × 120 ops = 2,880 steps).
- **Fast startup resume**: restarts with a saved snapshot and cursor resume incrementally from `nextCursor` in seconds instead of re-walking the full ledger from `cursor=start`, with automatic full-baseline fallback on HTTP 400/410 cursor refusal.
- **Real Chromium E2E** (`node scripts/ui-e2e-smoke.mjs`): 14/14 assertions via Chrome DevTools Protocol over Node's native WebSocket, zero uncaught JS exceptions.
- **200k-row benchmark** (Windows, Node 22): WAL+SHA-256+fsync **6,426.55 ms (~31,121 rows/s)**, 16k-candidate restore preview **222.99 ms**, snapshot cold load **1,516.24 ms** (hash verified), streaming monthly CSV/JSONL export **1,862.28 ms** (peak sampled RSS ~445 MiB). Raw numbers in `docs/benchmark-200k-results.json`.
- **ZIP cross-compatibility** verified with .NET `System.IO.Compression.ZipFile`; **secret scanner** with self-test and live local token canary check passing.

---

## Honest Roadmap Status (108 Suggestions)

See [`ROADMAP.md`](ROADMAP.md) for the complete item-by-item mapping (#1–#108). In short: v0.2.0 implements P1 in full and most of P2 plus several P3 items, but **does not claim all 108 are complete** — notable unimplemented/partial items include OS-level read-only monthly shard sealing, a separate persistent hash-index checkpoint file (cold reload currently rebuilds in-memory Maps from snapshot+journal in ~1.5s), SQLite/DuckDB, Parquet, tax/FX columns, annual auto-closeout, Webhook shell hooks, encrypted containers, full multi-instance Profile governance, and an upstream community registry PR (draft materials are prepared under `community/`).

## License

[MIT](LICENSE) © 2026 qxw. Community plugin; not affiliated with the Magpie core team.

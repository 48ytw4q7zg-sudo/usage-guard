# Changelog

## [Unreleased]

### Security
- Normalize archive field names before secret filtering so camelCase, hyphenated and provider-prefixed credentials are excluded recursively.


### Reliability
- Commit archive feed, restore and revert state in memory only after their WAL records have been appended and fsynced.
- Quarantine and terminate an unterminated journal tail during startup so later valid records cannot be concatenated onto a torn write.
- Keep failed state-snapshot writes retryable by advancing the successful-write clock only after atomic replacement succeeds.

### Tests
- Inject partial WAL writes and ENOSPC during feed persistence and restore-marker commits, then verify quarantine, restart recovery and retry behavior.

## [0.2.9] - 2026-12-29

### Fixed
- Derive the bootstrap version assertion from the package manifest instead of pinning the previous version in a test.
- Keep the current version visible in both Chinese and English market-install guides so the package discovery check remains aligned.

## [0.2.8] - 2026-12-29

### Fixed
- Flush JSON snapshots to the temp file before atomic replacement, then sync the parent directory where supported.
- Remove incomplete temp files on serialization/write/replace failures so the prior state file remains intact.

### Tests
- Cover secure file mode, replacement semantics, temp-file cleanup and invalid JSON values.

All notable changes to `magpie-usage-guard` are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.2.7] - 2026-12-29

### Fixed
- Close the local Usage Guard HTTP service and its mock gateway before removing the temporary archive/config tree in the primary integration test.
- Serialize the Node test files in CI and the package test scripts to prevent cross-file resource contention during filesystem-heavy tests.

### Preserved
- No changes to production archive, WAL, restore or accounting behavior.
- No changes to user archives or the v0.2.0 Release artifact.

## [0.2.6] - 2026-12-29

- Added precise Git conflict marker syntax to the repository hygiene check.

## [0.2.5] - 2026-12-29

- Added Code Owners and repository governance checks.

## [0.2.4] - 2026-12-29

### Fixed
- Install a known Chrome binary in the Ubuntu CI job and pass its explicit path to the real Chromium CDP E2E test, avoiding runner-dependent browser shims.
- Keep package, versioning policy, Chinese/English READMEs, installation guide and bootstrap tests synchronized at 0.2.4.

All notable changes to `magpie-usage-guard` are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.2.3] - 2026-12-29

### Fixed
- Derive README version assertions from `package.json` instead of hard-coding the previous project version.
- Keep package, versioning policy, Chinese/English READMEs, installation guide and bootstrap tests synchronized at 0.2.3.

All notable changes to `magpie-usage-guard` are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.2.2] - 2026-12-29

### Fixed
- Match the first-page startup assertion to the actual installation-guide wording ("first time").
- Keep package, Chinese/English READMEs, installation guide, version policy and bootstrap tests aligned at project version 0.2.2.

All notable changes to `magpie-usage-guard` are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.2.1] - 2026-12-29

### Added
- GitHub `magpie-plugin` topic-based discovery and direct Magpie GitHub-install instructions in Chinese and English.
- A first-run package bootstrap check for package metadata, required runtime/UI files, service-port consistency, supported runtime and declared dependency resolution.
- A dedicated installation guide explaining Magpie's built-in Bun dependency installation and why this zero-dependency plugin does not need a `postinstall` installer.

### Fixed
- Align the documented minimum Magpie version with `engines.magpie >=0.1.7926`.
- Replace obsolete documentation that described GitHub installation as unsupported; Magpie's plugin manager accepts `github:owner/repo` specs.
- Expand CI's Node test command to include market-manifest and bootstrap regressions.

### Preserved
- The v0.2.0 external archive format, SHA-256 WAL, restore guardrails and existing data compatibility.
- The historical v0.2.0 tag and release asset.
- Zero external npm runtime dependencies and `magpie.permissions: []`.

## [0.2.0] - 2026-12-29

### Added — Durability & Integrity (P1)
- Per-line SHA-256 write-ahead log (`journal.ndjson`) with **fsync before cursor advance**; legacy un-hashed v0.1 journal lines load cleanly.
- Snapshot `manifest.json` with SHA-256 verification; atomic JSON writes (`writeJSONAtomic`).
- Startup **quarantine (`quarantine/`)** for torn-write, JSON-parse-error, or hash-mismatched lines — never silently dropped. Compatible with legacy flat v0.1 snapshot format (`{id, row, ...}`).
- Schema versioning (`schemaVersion: 2`, `magpieApiVersion`), dual timestamp + local timezone offset (`tEpochMs`, `tzOffsetMinutes`), and per-entry `_rev` revision counter.
- Cursor page metadata archive (`meta/cursor-fetches.ndjson`): cursor SHA-256 digest (not raw cursor), limit, HTTP status, latency, rows/deleted counts, `hasMore`, ETag, server Date and first/last seq (auto-rotates past 24 MiB).
- Recursive sensitive-field stripping (`authorization`, `cookie`, `headers`, `apiKey`, `password`, `secret`, `prompt`, `messages`, `body`…) before archiving, plus separate `sanitizeForAudit` that redacts secrets while keeping SHA-256 audit hashes intact.

### Added — Dedup, Reconcile & Safe Restore (P1)
- **Five-layer dedup funnel** (+ `inScope` baseline = 6 funnel rows) with per-layer filtered row counts, USD amounts and remaining totals, rendered visually in the UI.
- **Confidence-scored near-match fallback** (`token_near_match` with coarse bucket index, coverage score) instead of binary-only fingerprinting.
- **Three fingerprint policies**: `strict` (default), `review` (ambiguous matches ≥80% placed in a separate review pool and **never** auto-restored or silently dropped), `off`.
- **Graded settle delays**: `restoreDelaySeconds` (session, default 120s), `settleGatewaySeconds` (default 300s), `settleReportedSeconds` (default 300s), with live cooldown countdowns.
- **Dry-run sandbox validation**: invalid timestamps, missing model, negative tokens/cost, `cost > 5000` hard skip (`abnormalPrice`), `priceOutlier` flag above `maxSingleCostUSD`.
- **Amount circuit breaker**: single-run estimated cost above `amountBreakerUSD` (default **$50**) requires typing `confirmCode` (`Math.round(candidateCostUSD)`); UI shows dedicated high-visibility input.
- **TOCTOU plan hash lock** (`planHash`): server returns `409 plan_changed` if the ledger changes between preview and execution; UI auto-refreshes preview.
- **Idempotent batches** (`batchId` / Idempotency-Key): completed batch receipts persisted in `restore-batches/<batchId>.json`; replaying a completed `batchId` performs **zero network POSTs** (`idempotentReplay: true`).
- **Resilient outbound POST pipeline**: ≥50ms pacing between batches, exponential backoff honoring `Retry-After` on 429/5xx, binary-split isolation of HTTP 400 poison rows (bad record skipped, healthy batchmates still delivered), grouped error categories (`client_4xx`, `rate_limit_429`, `server_5xx`, `network`) with actionable advice, `httpStatusCounts`, full receipt persistence.
- **Logical revert in archive** (`revertedInArchive` via `POST /api/revert-mark`) and **dual-accounting reporting** ("pure native" vs "with active restores") without touching Magpie rows.
- Separate accounting for rejected/failed requests and negative-cost adjustment rows; `rejected.ndjson` exported alongside usage exports.

### Added — Guardrails, Mirrors, Bundles & Audit (P1/P2)
- **External archive location safety check**: blocks/freeze auto-restore if archive is inside `~/.config/magpie`, Agent directories, or the plugin source directory.
- **Invariant spike auto-freeze**: if removed-row count jumps above `max(2000, prevLiveCount * 0.3)` (configurable `maxRemovalSpikeAbs`), sets `autoFrozen=true` and suspends automatic actions until manual `POST /api/unfreeze`. Archive capture itself never stops.
- **API contract drift detection**: unexpected cursor payload shape pauses auto-restore (`contractDrift`, `activeIndexReady=false`).
- **Secondary mirror directories** (`mirrorDirs`, up to 4): snapshot + summary + `_mirror-meta.json` mirrored automatically after full reconcile and on demand (`POST /api/mirror-sync`), with SHA-256 verification and containment checks preventing mirroring inside the primary archive.
- **Three one-click ZIP bundles** (streamed, built-in ZIP writer verified against .NET `System.IO.Compression.ZipFile`), each containing `SHA256SUMS.txt`:
  - `audit` — monthly audit bundle (monthly JSONL slice, manifest, summary, invariants, restore receipts, README).
  - `pre-uninstall` — pre-uninstall protection bundle (full snapshot, manifest, state, summary, recovery guide, hashes).
  - `diagnostic` — redacted diagnostic bundle for GitHub Issues (tokens/keys/user paths stripped).
- **Cross-source alignment matrix**, **per-agent quadruple** (active / removed / restored / pending), **14-day session gap detection** and Prometheus `/metrics` endpoint.

### Added — Export & Offline CLI
- Streaming monthly, daily, custom-range, `nativeOnly`, and `redact` CSV/JSONL exports with UTF-8 BOM CSV, `summary.csv` dual-accounting summary, `export-manifest.json` SHA-256 checksums, delta-since-last-export summary, and `listExportFiles()` verification badges.
- Cold export gzip compression (`POST /api/compress-cold` for exports older than 90 days).
- Headless, strictly offline **read-only CLI** (`bin/cli.mjs`): `summary`, `verify`, `show --id`, `export` — decoupled from Magpie and UI (#37).

### Added — Self-Healing, Security & Observability
- Connection state machine: `live` / `polling` / `degraded` / `rebuilding` / `offline`; SSE auto-degrades to `degraded` polling for 5 minutes after 6 consecutive failures and runs overlap-window catch-up on reconnect.
- Clock-jump detection (`clockJumps`) comparing wall clock `Date.now()` with monotonic `performance.now()`, disk free-space checks (`statfsSync`, `lowDiskMB` default 500), heartbeat file (`heartbeat.json`, every 15s), WAL fsync SLA P50/P95/P99 samples, structured daily-rotating logs (`logs/guard-YYYY-MM-DD.ndjson`, keeps 7, redacted, 300-entry ring).
- **Security hardening**: loopback-only binding (`127.0.0.1`), `Host` header validation, token required on all `/api/*` and `/metrics` (403 on missing/wrong token), CSRF protection (`Sec-Fetch-Site: cross-site` rejected, `Origin` must match `Host`), rate limiting on heavy routes, strict CSP (`script-src 'self'`), path-traversal-proof basename downloads, local token rotation (`POST /api/token/rotate`), single-instance archive lock with dead-PID reclamation, deterministic `close()` cleanup.

### Changed — UI & Compatibility
- Complete UI rewrite (`ui/index.html`, `ui/style.css`, `ui/app.js`): top safety guardrail bar, risk banners, 7/30-day trend charts, dual-accounting panel, funnel visualization, review-pool & cooldown lists, 7 filter tabs + search, accessible detail drawer & confirmation modal (Esc to close, focus management, ARIA roles), bilingual 中文/English switch, Magpie light/dark theme and host token integration.
- All DOM updates use `textContent` / `createElement` (zero `innerHTML` assignments).
- Preserved backward compatibility with v0.1 archive formats, v0.1 API routes and v0.1 response shapes (`{ok, items}`, `{ok, plan, job, lastReport}`, `fullSyncQueued`).

### Added — Startup Fast Resume & Scheduled Maintenance
- **Fast startup cursor resume** (`lastStartupMode: "fast-resume"`): when a verified snapshot and persisted cursor exist, restart rebuilds the live map from non-removed archive entries and catches up only from `nextCursor` (seconds even on 185k+ rows) instead of blocking `activeIndexReady` on a full `cursor=start` re-scan. Unresumable cursors (HTTP 400/410) automatically fall back to a full baseline walk — Magpie never silently gaps an unresumable cursor.
- **Transient network blips preserve `activeIndexReady`**: a socket drop or connection error increments `consecutivePollErrors` (surfaced as `degraded`/`offline` `connState`) and re-resolves the gateway URL without invalidating an already-built live index, so incremental updates continue immediately on recovery.
- **Scheduled periodic maintenance timer**: `reconcileHours` (default 12h) now drives real scheduled `fullSync({ reason: "periodic-reconcile" })` runs (resuming schedule from persisted `lastFullSyncAt`, not resetting on every plugin restart), plus a 24-hour export SHA-256 freshness self-check logged to the audit trail (`periodic_self_check`).
- **Clock-jump detection fix**: `_detectClockJump()` now compares `Date.now()` (wall) against `performance.now()` (monotonic from `node:perf_hooks`) instead of comparing `Date.now()` to itself.

### Testing & CI
- **16 tests (4 core regression + 11 v2 feature/fault-injection + 1 property-based)** passing on **both Node 22 and Bun 1.5**: property-based randomized stress tests (24 seeds × 120 ops = 2,880 steps); fault-injection tests (401/403/429/503, socket drops, 400 poison pills, cursor 410 resets, startup fast-resume 410 fallback, network-blip index preservation, clock-jump detection); Golden contract fixtures.
- 200,000-row benchmark (`scripts/bench-200k.mjs`): WAL+SHA-256+fsync at ~31k rows/s, snapshot cold reload ~1.52s, streaming export ~1.86s.
- **Real Chromium E2E test** (`scripts/ui-e2e-smoke.mjs`, zero npm deps, CDP over native WebSocket): 14 assertions including computed `display:none` visibility checks, funnel preview, modal/drawer Esc handling, reconcile matrix and i18n switch.
- Secret scanner (`scripts/secret-scan.mjs`) with self-test and live local service-token canary checks; GitHub Actions CI (Node 22 + Bun matrix on Ubuntu & Windows, secret scan, benchmark smoke, UI E2E on Ubuntu).

## [0.1.0] - 2026-12-29

- Initial prototype (`magpie-usage-guard` page plugin + local Bun service on `127.0.0.1:3498`).
- Full baseline + cursor pagination + SSE wakeup capture from Magpie `/v1/magpie/usage/requests` feed into external `~/MagpieUsageArchive` snapshot and journal.
- Manual preview & confirmed restore via Magpie official `POST /v1/magpie/usage/requests` with basic rid/message-id/fingerprint dedup.
- Basic monthly CSV/JSONL export and bilingual-lite UI.

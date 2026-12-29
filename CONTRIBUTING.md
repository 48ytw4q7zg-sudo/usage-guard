# Contributing to magpie-usage-guard

Thank you for considering a contribution! This project intentionally stays **zero-external-npm-dependency** so it runs identically inside Magpie's bundled Bun runtime and in Node 20/22 without `npm install`.

## Ground Rules

1. **No external runtime dependencies**: Only `node:*` built-in modules. Do not add `dependencies` or runtime `import` from npm packages.
2. **Protect user ledgers**: Never commit real usage data, `journal.ndjson`, snapshots, `.usage-guard.lock`, `service-token.json`, or files from `~/MagpieUsageArchive`. Test fixtures under `test/fixtures/` must be 100% synthetic.
3. **Never write test data to a real Magpie instance**: All automated tests must run against `createMockMagpie` in `test/helpers/harness.mjs` with temporary directories under `os.tmpdir()`.
4. **Preserve compatibility**: Existing v0.1 flat snapshots (`{id, row, ...}`) and un-hashed legacy journal lines must continue loading without loss.
5. **Frontend safety**: No `innerHTML` assignments with dynamic content; use `textContent` and `createElement`. Keep modal/drawer overlays hidden via both the `hidden` attribute and the global `[hidden] { display: none !important; }` CSS rule.

## Development & Verification

Requires PowerShell 7+ (`pwsh`) on Windows (do **not** use Windows PowerShell 5.1 for release scripts) or bash on Linux/macOS.

```powershell
# 1. Unit, integration, fault-injection, golden and property tests (Node 22)
node --test --test-timeout=120000 test/*.test.mjs

# 2. Same suites on Bun (Magpie's runtime)
bun test --timeout 120000 test/

# 3. Real Chromium E2E smoke test (CDP over native WebSocket; set CHROME_BIN if Chrome/Edge is elsewhere)
node scripts/ui-e2e-smoke.mjs

# 4. Benchmark (full 200k locally; BENCH_ROWS=20000 for smoke)
node scripts/bench-200k.mjs

# 5. Secret & runtime-artifact scanner (must pass with exit code 0)
node scripts/secret-scan.mjs --self-test
node scripts/secret-scan.mjs
```

## Testing Changes on a Local Magpie

To test on your real Magpie installation, first back up your external archive (or click **Generate pre-uninstall ZIP** in the UI), then run:
```powershell
magpie plugin off "<plugin-dir>"
magpie plugin add --yes "<plugin-dir>"
magpie plugin on "<plugin-dir>"
pwsh -NoProfile -File scripts/lifecycle-test.ps1 -PluginDir "<plugin-dir>"
```
`lifecycle-test.ps1` only restarts the plugin and checks status/preview read-only — it never posts restore rows into Magpie.

## Project versioning\n\nFollow `PROJECT_VERSIONING.md`: increment the final version field once for every new main submission, and update `package.json`, `CHANGELOG.md` and the user-facing installation docs together.\n\n## Pull Request Checklist

- [ ] Tests pass on **both** Node 20/22 and Bun, including the market-manifest and first-run bootstrap tests.
- [ ] `node scripts/secret-scan.mjs` exits with `0` and `git status` shows no `.ndjson`, `*.zip`, lock or token files.
- [ ] `CHANGELOG.md` updated under `Unreleased` or the target version.
- [ ] If behavior or roadmap status changes, update `README.md`, `README.en.md` and the exact status column in `ROADMAP.md` (do not overclaim).

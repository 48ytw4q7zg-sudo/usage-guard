# Security Policy · 安全策略

## Supported Versions

| Version | Supported |
| --- | --- |
| 0.2.x | ✅ Current |
| 0.1.x | ⚠️ Legacy (upgrade recommended) |

## Security Model & Boundaries

1. **Loopback only (`127.0.0.1`)**: The embedded service never binds to `0.0.0.0`. Requests with non-loopback `Host` headers are rejected with HTTP 403.
2. **Zero sandbox permissions**: `package.json` declares `"magpie": { "permissions": [] }`. Runtime network access is restricted to Magpie's own local gateway (`127.0.0.1`) and its own loopback HTTP listener. No telemetry, analytics or external API calls are made.
3. **Authentication**: Every `/api/*` endpoint and `/metrics` requires the `x-usage-guard-token` (or `Authorization: Bearer`) header matching the 256-bit token stored in `~/.config/magpie/service-token.json`. Missing or invalid tokens return HTTP 403. Static HTML injection of the token happens only on the loopback-served `index.html`.
4. **CSRF & Origin checks**: All `POST` handlers reject `Sec-Fetch-Site: cross-site` and enforce that `Origin`'s host equals the request `Host` (when `Origin` is present). Heavy endpoints (restore, export, bundles, full-sync) are rate-limited with in-memory sliding windows.
5. **XSS & injection defenses**:
   - CSP: `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'self' http://127.0.0.1:* http://localhost:*`.
   - The UI performs **zero `innerHTML` assignments**; all dynamic text uses `textContent` and `createElement`.
   - Host CSS custom-property overrides (`?tokens=`) are restricted to `--*` keys with printable ASCII values and reject `url(...)`, `;`, `{`, `}`.
   - File downloads (`/api/export-download`, `/api/bundle-download`) accept **basename-only ASCII names**, enforce strict extension allowlists and resolve only inside `exports/` or `exports/bundles/`.
6. **Data minimization**: Rows are recursively stripped of `authorization`, `cookie`, `headers`, `apiKey`, `password`, `secret`, `prompt`, `messages`, `request_body`, `body` before being written to `journal.ndjson` or snapshots. Logs and diagnostic bundles pass through redaction filters.
7. **Restore safety**: `autoRestore` defaults to `false`. Restores never auto-run without explicit confirmation or explicit opt-in, and even then are blocked when:
   - `autoFrozen` is active (removal spike or archive safety violation),
   - `archiveDir` is inside Magpie config / agent / plugin directories,
   - Magpie API contract drift is detected (`activeIndexReady=false`),
   - `planHash` changed since preview (TOCTOU 409),
   - estimated cost exceeds `amountBreakerUSD` without matching `confirmCode`,
   - ambiguous rows sit in `review` fingerprint pool (never auto-restored).

## Reporting a Vulnerability

Please open a GitHub Security Advisory or a private issue on:
**https://github.com/48ytw4q7zg-sudo/magpie-usage-guard/security/advisories/new**

Before attaching logs, generate a **Diagnostic Bundle** from the plugin UI (`diagnostic` kind): tokens, keys and user profile paths are automatically redacted, and every file's SHA-256 is listed in `SHA256SUMS.txt`. **Never paste your `service-token.json` or gateway keys into a public issue.**

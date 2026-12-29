# Permissions & Security Rationale

## Why is `magpie.permissions` an empty array `[]`?

Usage Guard does **not** intercept prompts, modify provider requests/responses, inject tools, or read chat message contents from other plugins. It uses only:

1. **Magpie's own loopback HTTP usage endpoints** (the same cursor feed and report API available on the local Magpie gateway at `127.0.0.1`):
   - `GET /v1/magpie/usage/requests?cursor=...&limit=...` (read-only usage feed + SSE).
   - `POST /v1/magpie/usage/requests` (official usage report API — invoked **only** when the user confirms a restore or explicitly enables `autoRestore`, which defaults to `false`).
2. **Its own loopback HTTP service** on `127.0.0.1` (default port `3498`) for serving its UI page and local API.
3. **Filesystem access limited to**:
   - the external archive directory (default `~/MagpieUsageArchive`); and
   - reading/creating `service-token.json` in the plugin's host-provided configuration directory so API callers can authenticate.

Because none of these operations require Magpie's privileged host capability grants (no provider proxy mutation, no cross-plugin storage, no system command execution), the manifest declares `"permissions": []` honestly rather than requesting broad permissions.

## Safety guarantees for end users

- **Opt-in writes**: `autoRestore` is `false` by default. Archiving is pure read-and-mirror from Magpie's perspective.
- **Origin of restored rows**: Rows restored via Magpie's official report API are labeled `origin: "reported"` by Magpie itself, keeping native ledger semantics transparent.
- **No secret leakage**: Authorization headers, cookies, API keys, prompts and message bodies are recursively stripped before any row is persisted. Diagnostic ZIP bundles redact tokens and user home directory paths.

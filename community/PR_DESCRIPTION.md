# Draft PR — Add `magpie-usage-guard` to community plugins

> **使用前请核对**：请先阅读社区目标仓库当前的插件条目格式与贡献要求，把下方占位段落按其实际模板调整后再提交。本插件为**社区独立作品，非 Magpie 官方出品**。

## 插件简介 / Summary

- **Name**: `magpie-usage-guard`（用量守护 · Usage Guard）
- **Repository**: https://github.com/48ytw4q7zg-sudo/magpie-usage-guard
- **License**: MIT
- **Version**: 0.2.0
- **Suggested topic**: `magpie-plugin`

**English**: An independent durable usage ledger guard for Magpie. It mirrors usage rows from Magpie's cursor feed (`session`, `gateway`, `reported`) into an external archive directory outside Magpie, agents and the plugin folder, protected by a SHA-256 write-ahead log (fsync before cursor advance). When users uninstall an agent such as Claude Code or delete local session JSONL files directly, `origin:"session"` rows vanish from Magpie's live view because they are read from source files on demand and not stored in `usage.jsonl`. Usage Guard preserves them permanently and offers an opt-in, heavily guarded restore via Magpie's official report API (`POST /v1/magpie/usage/requests`).

**中文**：把 Magpie 的直连 `session`、网关 `gateway` 与上报 `reported` 用量实时抄录到 Magpie 外部的独立目录永久保全（带 SHA-256 WAL 与隔离区）。解决「卸载 Claude Code 或直接删会话文件后，Magpie 里直连 session 用量随之消失」的问题；补回默认关闭，需人工预览漏斗并二次确认。

## Why is this needed?

- Magpie's live `origin:"session"` rows are read on demand from agent session files and are **not** persisted to `usage.jsonl`.
- Magpie's `kept-calls` protection applies when deleting a session via Magpie's own UI flow, **not** when an agent is uninstalled or session files are deleted at the OS level.
- Usage Guard acts as an external, verifiable ledger mirror that never physically deletes archived rows.

## Permissions & Network footprint / 权限与网络边界

- **`magpie.permissions`**: `[]` (empty array — no special host permissions requested).
- **HTTP listener**: binds strictly to `127.0.0.1` (default port `3498`, configurable), requires `x-usage-guard-token` on all API and metrics routes, enforces `Origin`/`Sec-Fetch-Site` checks on POST, applies rate limits and strict CSP (`script-src 'self'`).
- **Outbound network**: only connects to the **local Magpie gateway on loopback** (`GET /v1/magpie/usage/requests` cursor/SSE; `POST /v1/magpie/usage/requests` only after explicit user restore confirmation or explicit opt-in to `autoRestore`).
- **Filesystem**: writes only to its configured **external archive directory** (default `~/MagpieUsageArchive`) plus reading `service-token.json` in Magpie's config dir for service auth. Includes a safety self-check that refuses/freeze auto-actions if `archiveDir` points inside Magpie config, agent folders, or the plugin source directory.
- **Dependencies**: **zero external npm dependencies** (`node:*` built-ins only).

## Verification / 测试与验证

- Node 22 and Bun 1.5: **16/16 tests pass** across unit, integration, startup fast-resume, fault-injection (429/503/401/socket drops/400 poison-pill bisection/cursor 410), Golden contract fixtures and property-based random state-machine tests (2,880 randomized steps).
- Real Chromium CDP E2E smoke test: **14/14 assertions pass**, zero uncaught JS exceptions.
- 200,000-row benchmark included (`docs/benchmark-200k-results.json`).
- Secret scanner with self-test and live local token canary check runs first in CI.

## Install verification / 安装方式

Verified on Magpie CLI with local directory installation:
```powershell
magpie plugin add --yes "<path-to-extracted-magpie-usage-guard>"
```

## Checklist before submitting this PR (maintainer/author use)

- [ ] Checked the current schema of existing entries in the community repository.
- [ ] Updated `registry-entry.draft.json` to match exact field names and icon/license file requirements.
- [ ] CI badge on `48ytw4q7zg-sudo/magpie-usage-guard` is green.

# Architecture · 架构与不变量设计

## 1. 模块分层与职责

| 层 | 文件 | 职责 | 是否依赖 HTTP/DOM |
| --- | --- | --- | --- |
| 宿主入口 | `index.mjs` | Magpie 插件导出（`default { page/service 启动函数 }`）；处理 `ELOCKED` / `EADDRINUSE` 等待旧宿主退出（每 5s 重试，最长 11 分钟） | 否（宿主接口） |
| 页面入口 | `page/index.html` `page/boot.js` `page/boot.css` | Magpie 内嵌页面壳：`magpie.ready` 读取宿主主题与语言，读取 `magpie.options.get().port`，跳转 `magpie.service`（`http://127.0.0.1:<port>/?theme=...&lang=...&tokens=...`） | 浏览器 DOM |
| 加密与原子 I/O | `lib/crypto.mjs` | `sha256Hex` / `sha256File`、`opHash` 行哈希、`writeJSONAtomic`（临时文件+rename）、`sanitizeRow`（递归剥敏感字段）、`sanitizeForAudit`（精确键脱敏保哈希）、自研流式 ZIP 编解码（`buildZip`/`readZipDirectory`/`writeZipFromFiles`） | 否 |
| 存储与 WAL | `lib/store.mjs` | 内存 `entries` Map（按 `id` 索引）、`_rev` 单调修订、`_seq` 游标序列、`journal.ndjson` 串行写队列 + `fh.sync()` fsync、快照原子压缩写出（流式 `createWriteStream`）、启动恢复与损坏行隔离 `quarantine/`、流式 CSV/JSONL 导出、双口径汇总 `computeSummary` | 否 |
| 对账与判重 | `lib/reconcile.mjs` | `rowOrigin`、`fpKey`、`bestCoverageMatch`（精确 ID / 时间窗 / token 近似置信度 `coverageScore`）、`computePlanHash`、`buildFunnel`（6 层漏斗）、`crossSourceAlignment`、`perAgentReport`、`detectSessionGaps`、`computeInvariants` | 否 |
| 护栏控制 | `lib/guard.mjs` | `UsageGuard`：游标分页（`cursor`+`limit`，绝不混传 `via`/`period`）、**重启快速续传**（快照+已存 `nextCursor` 秒级追平，游标 400/410 自动回退全量）、SSE 订阅与降级状态机、分级宽限期、指纹策略、Dry-Run 校验、金额熔断、`planHash` TOCTOU、`batchId` 幂等、重试退避与 400 二分隔离、异常跳变自动冻结、定时全量核对与 24h 导出哈希自检、镜像自动同步、单调时钟跳变与磁盘检查、心跳、Prometheus 指标 | 否 |
| 审计包与镜像 | `lib/audit-bundle.mjs` | 月度 `audit` 包、`pre-uninstall` 包、脱敏 `diagnostic` 包（全部经流式 ZIP + `SHA256SUMS.txt`）；`syncMirrors` 多镜像目录快照同步与哈希校验 | 否 |
| 日志 | `lib/log.mjs` | `Logger`：按天 `ndjson` 文件轮转（保留 7 份），写入前 `redactText` 脱敏，300 条内存环形缓冲 | 否 |
| 传输 | `lib/transport.mjs` | 基于 `node:http`/`node:https` 的 `httpJSON`（提取 `etag`、`date`、`requestId`、`retryAfter` 响应头）与 `openSSE` 流式解析器 | 否（仅连本机回环网关） |
| HTTP 服务 | `lib/server.mjs` | `startServer`：归档目录锁 `.usage-guard.lock`（死锁 PID 回收）、`service-token.json` 读写与轮换、Token 鉴权、CSRF/Origin/Host 校验、滑动窗口限流、路由分发、静态 UI 与 CSP、白名单文件流下载、确定性 `close()` | Node `http` |
| 前端 UI | `ui/index.html` `ui/style.css` `ui/app.js` | 纯静态 HTML/CSS/JS（外链 JS 支持严格 CSP `script-src 'self'`）；`fetch` 携带 `x-usage-guard-token`；零 `innerHTML`；中英双语、主题联动、无障碍键盘交互 | 浏览器 DOM |
| 离线 CLI | `bin/cli.mjs` | 直接实例化 `ArchiveStore` 离线执行只读 `summary`/`verify`/`show`/`export` | 否 |

## 2. 核心写路径时序（防崩溃丢数不变量）

```
SSE 事件 / 定时轮询触发
   │
   ▼
GET /v1/magpie/usage/requests?cursor=<cursor>&limit=500   （不附带 via/period 过滤参数）
   │
   ├─ 200 正常 ──► sanitizeRow 逐行脱敏 ──► applyFeed:
   │                   1. 按 seq/_rev 去重（同 seq 且未标记删除则跳过）
   │                   2. 新行/状态变更写入内存 entries 并生成 WAL 操作（含 opHash SHA-256）
   │                   3. 追加 journal.ndjson 并执行 fh.sync() fsync 落盘  ◄── 关键屏障
   │                   4. fsync 成功返回后，才原子更新 state.json 中的 nextCursor 并推进游标
   │                   5. 异步记录页元数据到 meta/cursor-fetches.ndjson（游标存哈希摘要）
   │
   ├─ 410 / 游标失效 ──► 记审计 + cursorResets++ ──► 游标重建（互锁禁止在重建未完成时补回）
   └─ 字段缺失/结构突变 ─► contractDrift ─► activeIndexReady=false，自动补回强制暂停

崩溃发生在第 3 步前：游标未推进，重启后从旧游标重新拉取该批行（幂等合并）。
崩溃发生在第 3 步后、第 4 步前：WAL 已 fsync，启动时重放 journal 尾部恢复内存；游标仍指向旧位置，重拉时因 seq/_rev 相同被去重跳过——既不丢也不重。
```

### 重启恢复与定时维护（`lib/guard.mjs` `start()`）
- **快速续传优先**：若快照/journal 已载入非空归档且存在持久化 `nextCursor`（`baselineComplete=true`），先用归档中非移除项（`!removedAt`）构建 `stagingLive`，再沿 `nextCursor` 拉取增量（每页先 `applyFeed` WAL+fsync 落盘并写审计，全部追到 `has_more=false` 后原子替换 `this.live`、重建索引 Map 并置 `activeIndexReady=true`）。18.58 万行实机重启由全量 372 页（约 7.5 分钟）缩短为仅补停机增量（秒级）。
- **安全回退**：Magpie 官方协议保证不可恢复的游标绝不静默丢洞（返回 400 `cursor_invalid` / 410 `cursor_expired` / 410 `cursor_reset`）；捕获 400/410 后将 `nextCursor` 置空并回退 `fullSync` 全量基线，网络瞬断等临时异常亦回退全量或由轮询重试兜底。
- **网络瞬断不作废索引**：增量轮询遇到网络错误仅递增 `consecutivePollErrors` 并重新解析网关地址（界面显示 `degraded`/`offline`），保留 `activeIndexReady=true`，网络恢复后 `live` 无缝继续更新。`activeIndexReady=false` 仅由游标重置或接口契约漂移触发。
- **后台定时维护**：`maintTimer` 每分钟检查一次——按 `reconcileHours`（默认 12h，以 `state.lastFullSyncAt` 为基准顺延）触发周期全量对账与镜像同步；每 24h 执行导出文件 SHA-256 新鲜度自检并写入 `periodic_self_check` 审计事件。

## 3. 删除与恢复语义（永不物理删除）

- **游标 `deleted` 事件或全量对账确认消失**：将 entry 的 `removedAt` 置为当前时间，`lastSeenAt` 保留，**entry 与原始行永远留在 `entries` 与快照中**。
- **删除后又出现（找回会话文件 / 重推相同行）**：若后续 upsert 的 `rowSeq` 大于当前 `seq`（或发生新 seq 推进），清除 `removedAt` 并写 WAL，视为重新在账本活跃。
- **补回（Restore）**：仅对「`removedAt` 或不在 `live` 中」且超过对应来源冷却期、通过全部 5 层判重的候选生成上报载荷：
  - `POST /v1/magpie/usage/requests`，`origin` 自动成为 `reported`；
  - 目标 `rid` 使用稳定派生值并登记进 `recentlyPostedRids` 与 `liveRids` 防重；
  - 上报返回 `accepted` 后写回 entry 的 `restoredAt`、`restoredRid`、`restoredBy:"usage-guard"`、`restoredBatchId`；
  - 上报返回 `skipped`（服务端已有该 `rid`）同样视为幂等确认，计入 `skippedByMagpieIdempotency`；
  - HTTP 400 批次二分递归拆分，把单独失败行记入 `errors`，绝不拖垮整批。

## 4. 内存数据不变量（属性测试强制验证）

在 `test/property.test.mjs` 中，每一步随机操作后均验证：
1. **ID 永不消失**：一旦出现过的归档 `id`，后续任何乱序、删除、压缩（`compact()`）、重开操作都不会把它从 `entries` 物理移除。
2. **seq 单调**：entry 的 `seq` 不会因更旧或同序的重复 upsert 回退（相同 `seq` 且未标记删除的重复行不写冗余 journal）。
3. **WAL 可验证**：新写入的 journal 行 `opHash` 哈希全部通过重算；人为篡改的行会被启动隔离进 `quarantine/`。
4. **重启幂等**：`close()` 后重新 `init()`，内存 entries 与持久化前状态深度相等。

## 5. 安全边界与信任模型

- **信任域**：运行 Magpie 的本机用户。任何能读取 `%USERPROFILE%\.config\magpie\service-token.json` 的本地进程被视为受信本机调用者。
- **防御对象**：远程局域网主机（回环绑定阻断）、浏览器内恶意网页跨站请求（自定义 Token 头 + Origin/Sec-Fetch-Site 校验阻断）、路径穿越下载（basename 白名单）、Prompt/Header 隐私泄露（递归字段剥离）、误操作双计（多层判重+金额熔断+TOCTOU+幂等回执）。

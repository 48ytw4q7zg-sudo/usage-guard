# Roadmap · 108 条改进建议逐项落地映射（v0.2.0）

> **诚实声明**：本文件严格按你提供的 **1–108 原始编号与标题**逐条对应（源码中个别早期测试用例名称里的临时数字编号只是内部标签，一律以本表为准）。**v0.2.0 并未声称 108 条全部完成**。
>
> 图例：
> - ✅ **已实现**：已在当前版本代码中实现并通过对应测试/实测验证。
> - 🟡 **部分实现 / 轻量替代**：核心目标已覆盖或提供了轻量替代方案，但与原建议的完整形态有差距（“实际边界”列写明差距，不夸大）。
> - ⬜ **未实现（列入后续阶段）**：当前版本未做，明确排入后续路线。
>
> 统计概览（脚本对下方 108 行表格逐行实数核对，总数 108/108）：**✅ 80 项 · 🟡 18 项 · ⬜ 10 项**。

## 一、数据完整性与防丢强化（1–12）

| # | 标题 | 状态 | 阶段 | 实现位置与实际边界 |
| --- | --- | --- | --- | --- |
| 1 | 双写校验和（SHA-256） | ✅ | P1 | `lib/store.mjs` / `lib/crypto.mjs`：`journal.ndjson` 每行带 `opHash`/`h` SHA-256 校验；快照带 `manifest.json` SHA-256；启动恢复时坏行/篡改行进 `quarantine/`，v0.1 无 `h` 旧行正常兼容加载。 |
| 2 | 归档目录多副本镜像 | 🟡 | P2 | `lib/audit-bundle.mjs` `syncMirrors` + `mirrorDirs`（最多 4 个）：全量对账后自动镜像、UI/`POST /api/mirror-sync` 手动同步快照+`summary`+`_mirror-meta.json` 并做 SHA-256 校验，禁止配置为主归档子目录。**差距**：镜像的是全量快照而非秒级实时 WAL 尾部流式复制。 |
| 3 | 冷归档分片与只读锁定 | 🟡 | P3 | 支持对超过 90 天的导出文件做 gzip 压缩（`POST /api/compress-cold`，`removeOriginal` 可选）。**未做**：按月只读 `journal` 分片封存制度与 OS 级只读属性锁定。 |
| 4 | 字段 Schema 版本化 | ✅ | P1 | 每条归档 entry、journal 操作、快照、游标元数据与审计行显式携带 `schemaVersion`（当前为 2），entry 另存 `magpieApiVersion`（自动同步宿主 Magpie 版本）。 |
| 5 | 原始响应头与游标元数据留存 | ✅ | P2 | `lib/store.mjs` `recordCursorFetch` → `meta/cursor-fetches.ndjson`：保存游标 SHA-256 摘要（非原文游标，防泄露）、`limit`、HTTP 状态码、耗时、`rows/deleted` 数、`hasMore`、ETag、响应 Date、首尾 seq；超 24 MiB 自动轮转为 `.1`。 |
| 6 | 静默消失“宽限期分级” | ✅ | P1 | `restoreDelaySeconds`（session，默认 120s）、`settleGatewaySeconds`（300s）、`settleReportedSeconds`（300s）分级观察窗口；预览返回 `coolingSamples`（剩余秒数与解锁时间）。 |
| 7 | 断电/崩溃演练恢复队列 | ✅ | P1 | 采用**先 WAL 追加并 `fh.sync()`（fsync）落盘、后推进游标**（`lib/store.mjs`/`lib/guard.mjs`），启动时从快照点重放未折叠 journal；尚未 fsync 的批次游标不前进，崩溃重启后由游标重新拉取。属性测试覆盖随机 `close()+init()` 重开一致性（20 万压测 WAL 写入含 fsync 实测通过）。 |
| 8 | 归档总量与金额不变量校验 | ✅ | P1 | `computeInvariants` 记录 `archivedCount/liveCount/removedCount` 与金额口径；全量对账后单轮 `removedCount` 增量超 `max(maxRemovalSpikeAbs, 0.3*上次liveCount)` 时触发 `autoFrozen=true` 冻结自动动作并写审计，手动 `POST /api/unfreeze` 解冻（位置不安全时拒绝解冻）。 |
| 9 | 卸载 Agent 前“预快照闸门” | ✅ | P1 | `createPreUninstallBundle`（UI 一键按钮 + `POST /api/bundle` `kind:"pre-uninstall"`）先强制刷快照，再打包快照 + `journal.ndjson` + `manifest.json` + `state.json` + `summary.json` + 恢复说明 + `SHA256SUMS.txt` 为时间戳 ZIP。 |
| 10 | 时区与时间戳双存 | ✅ | P1 | entry 同时保留原始 `row.t`（ISO 字符串）、解析后的 `tEpochMs` 与本机偏移 `tzOffsetMinutes`，跨时区与夏令时可回溯。 |
| 11 | 空洞检测（Gap Detection） | ✅ | P2 | `detectSessionGaps`（`lib/reconcile.mjs`）按小时桶统计近 14 天 session 行密度，连续 ≥3 小时为 0 的区间标为疑似漏采窗口（上限 30 条样本）并在 `/api/reconcile` 与 UI 展示。**边界**：密度统计基于账本行，不直接读取 Agent 原始日志文件内容。 |
| 12 | 归档损坏隔离区（Quarantine） | ✅ | P1 | `quarantine/quarantine-YYYY-MM-DD.ndjson` 保留原始行文本、`rawSha256`、失败原因与来源（journal/snapshot），并写审计；UI 顶部黄条提示隔离行数，绝不静默丢弃。 |

## 二、去重、对账与口径校准（13–24）

| # | 标题 | 状态 | 阶段 | 实现位置与实际边界 |
| --- | --- | --- | --- | --- |
| 13 | 多级指纹配置化 | ✅ | P1 | `fingerprintPolicy` 三档：`strict`（默认，置信度 ≥80 跳过 `dupFingerprint`）、`review`（放入 `reviewPending` 待审池与 `reviewSamples`，**绝不自动补回也不静默丢弃**，UI 单列展示）、`off`（关闭纯指纹跳过）；`maxSingleCostUSD` 与判重阈值由统一配置管理。 |
| 14 | 跨源对齐矩阵 | ✅ | P2 | `crossSourceAlignment` 统计 `session_live_only` / `session_covered_by_gateway` / `session_covered_by_reported` / `session_missing_unresolved` / `gateway_only` / `reported_only` / `multi_origin_live_groups` 及样本，UI 对账面板可视化。 |
| 15 | Token 近似匹配兜底 | ✅ | P1 | `bestCoverageMatch`（`lib/reconcile.mjs`）在缺精确 `request_id` 时按 `(model, input, output, ±Δt)` 粗桶索引计算 0–100 `coverageScore` 置信度与 `coverageKind`（精确、近似或唯一候选），用于第 5 层判重和详情抽屉展示。 |
| 16 | 退款/修正/负数行识别 | 🟡 | P2 | 负数 `cost` 调整行保留归档并计入 `negativeAdjustmentRows`；每条 entry 带 `_rev` 单调修订号，防止乱序旧快照/旧行覆盖新状态。**差距**：未建显式 `supersedes` 父子链表字段。 |
| 17 | 拒绝/失败请求独立账本 | 🟡 | P1 | 补回候选第 2 层全程排除 `rejected:true` / `status>=400`（`rejectedOrError`）；`computeSummary` 单独统计 `rejectedSummary`；导出时流式生成独立 `exports/rejected.ndjson`。**差距**：不是每次实时到达即追加写 `rejected.ndjson`，而是在导出时汇总生成。 |
| 18 | “补回记录”二次标记 | ✅ | P1 | entry 显式记录 `restoredAt`、`restoredRid`、`restoredBy: "usage-guard"`、`restoredBatchId`；`summary`、CSV/JSONL 导出与 ZIP `slice-*.jsonl` 的 `_guard` 字段均明确区分。 |
| 19 | 游标重置（400/410）专项审计 | ✅ | P2 | 游标返回 400/410 自动触发游标重建（从 `cursor=start` 或最新位置核对），记 `cursorResetCount` 指标与审计日志；`test/usage-guard.test.mjs` 有专门的「cursor 410 reset auto-recovery and restore interlock」测试。基线 Diff 通过不变量与对账接口呈现。 |
| 20 | SSE 断线重连补偿窗 | ✅ | P2 | SSE 重连成功后记录重叠窗口审计并立即执行游标追赶拉取；SSE 连续失败自动降级（见 #71）。 |
| 21 | 重复 rid 冲突告警 | 🟡 | P3 | 相同 `rid` / `request_id` 幂等去重（同一行不重复补、同 rid 不重复归档成行）已实现并有属性测试覆盖；**未做**：同 `rid` 对应不同内容载荷时的专门冲突告警审计样本记录。 |
| 22 | 按 Agent 维度对账报告 | ✅ | P2 | `perAgentReport` 输出每个 Agent 的 `active`（活跃）、`removed`（已消失）、`restored`（已补回）、`pending`（待确认）四元组以及 `archived`/`costUSD`/`removedCostUSD`，UI 表格展示。 |
| 23 | 历史补录导入器 | ⬜ | P3 | 未做外部手工 JSONL/CSV 导入器及 `legacyImport` 索引。（注：此前通过 Magpie 官方上报接口写入的恢复记录会作为普通 `reported` 行被游标正常抄入归档。） |
| 24 | 对账差异导出 | 🟡 | P2 | `GET /api/reconcile` 返回完整 JSON 对账数据；`audit` 凭证包内含 `summary.json` + `invariants.json` + `reconcile-receipts.json`；`diagnostic` 包含状态与完整性摘要。**差距**：未单独生成名为 `diff-report.json` 的独立一键导出文件。 |

## 三、补回安全、事务与回滚治理（25–36）

| # | 标题 | 状态 | 阶段 | 实现位置与实际边界 |
| --- | --- | --- | --- | --- |
| 25 | 补回批次幂等键（Idempotency-Key） | ✅ | P1 | `batchId` 持久化在 `restore-batches/<batchId>.json`；若已有 `status:"completed"` 记录，重放直接返回 `{...prev, idempotentReplay:true}` 且**零网络 POST**（专项测试通过）。中断批次重发由上游 Magpie 按 `rid` 幂等兜底。 |
| 26 | Dry-Run 沙箱校验 | ✅ | P1 | 补回前校验时间合法范围（≥2000 年且不超过当前+50 分钟）、模型非空、token 与 `cost` 非负有限；`cost>5000` 硬跳过 `abnormalPrice`，超过 `maxSingleCostUSD` 标 `priceOutlier`。 |
| 27 | 分批限流与退避 | ✅ | P1 | 批大小默认 200（10–500 可调），每批 POST 间隔 ≥50ms；429/5xx 指数退避并尊重 `Retry-After`；HTTP 400 二分隔离毒丸行（专项测试：24 条成功隔离 1 条毒丸行）。 |
| 28 | 金额熔断阀 | ✅ | P1 | `amountBreakerUSD` 默认 $50，超过时要求 `confirmCode = String(Math.round(candidateCostUSD))`；服务端预检（400 `amount_breaker`）与 `runRestore` 内部双重把关，UI 提供独立确认码输入框。 |
| 29 | 按日期范围/模型白名单补回 | ✅ | P1 | `dateFrom`/`dateTo`（或查询参数 `from`/`to`）与 `models` 白名单参数已贯通 API、预览、执行、回执与 UI 输入框。 |
| 30 | “已找回原会话”冲突提示 | ✅ | P1 | 若用户找回/恢复了原会话文件使行重新出现在 Magpie，游标与全量对账会把它标回 `live`，第 1 层判重自动将其归入 `stillInMagpie` 拦截（在漏斗中明确显示剔除数量与金额），不再补回，从根本上防双计。 |
| 31 | 补回回执持久化 | ✅ | P1 | 每次补回完整回执（`batchId`、起止时间、`durationMs`、HTTP 状态分布 `httpStatusCounts`、错误分类、样本 `recordsSample`/`errorSamples`）写入 `restore-batches/<batchId>.json`、`last-restore-report.json` 并写审计。 |
| 32 | 本地撤销账本（逻辑回滚） | ✅ | P1 | `markReverted`（`POST /api/revert-mark`）仅更新归档 `revertedInArchive` 标记并写 WAL，不动 Magpie；支持双口径汇总和 `nativeOnly` 导出（专项测试通过）。 |
| 33 | 失败原因分类聚合 | ✅ | P1 | `buildErrorCategories` 聚合 `client_4xx`（含 422）、`rate_limit_429`、`server_5xx`、`network` 四组计数并附中文修复建议，同时提供逐 HTTP 状态码的 `httpStatusCounts` 细分与 `errorSamples`。 |
| 34 | 补回冷却期可视化倒计时 | ✅ | P1 | UI 预览面板列出冷却中样本的剩余秒数（`remainingSeconds`）与预计解锁时间，记录列表展示 `冷却 Ns` 标签（随轮询刷新更新）。 |
| 35 | 多账本/多端口 Profile 隔离 | ⬜ | P3 | 未做完整多实例 Profile 管理界面。已有基础隔离：每个归档目录 `.usage-guard.lock` 排他锁防止两个实例写同一归档、各自独立的 `service-token.json` 鉴权。 |
| 36 | 恢复计划哈希锁定 | ✅ | P1 | `computePlanHash` 对候选集合与 scope/日期/模型/策略计算 SHA-256；预览与确认之间账本变更则返回 `409 plan_changed`，UI 捕获后自动重新预览并提示。 |

## 四、存储架构、性能与独立性解耦（37–48）

| # | 标题 | 状态 | 阶段 | 实现位置与实际边界 |
| --- | --- | --- | --- | --- |
| 37 | 核心引擎与 UI/宿主解耦 | ✅ | P2 | `lib/store.mjs`（存储）、`lib/reconcile.mjs`（判重对账）、`lib/transport.mjs`（拉取传输）均不依赖 HTTP server 或 DOM；新增 `bin/cli.mjs` 无头离线只读 CLI（`summary`/`verify`/`show`/`export`）实测通过。 |
| 38 | 索引增量持久化 | 🟡 | P2 | 重启仍为「快照 + journal 尾部」恢复内存 Map（20 万行实测 1.52 秒），并对 `status`/`records`/`reconcile` 设秒级结果缓存、粗桶索引共享 30 秒缓存；**未做**独立持久化哈希索引文件。 |
| 39 | 列式/压缩归档归并 | 🟡 | P3 | `compressColdExports` 支持将超过 90 天的历史导出分片以 `gzip`（level 6，`pipeline` 流式压缩）归档为 `.gz`（可选移除原始未压缩文件）；未做列式格式与按月 journal 分片封存压缩。 |
| 40 | 流式导出管道 | ✅ | P2 | `lib/store.mjs` `exportReadable` 与 `lib/audit-bundle.mjs` 均使用 `createWriteStream` 背压流式写入（分批缓冲 2,000 行写出），不在内存拼接整月大字符串；20 万行流式导出实测通过。 |
| 41 | SQLite/DuckDB 只读查询层 | ⬜ | P3 | 未实现（为坚持“零外部原生依赖”设计原则刻意暂不引入；后续如做将作为可选插件外挂模块）。 |
| 42 | 读写锁与写入批合并 | ✅ | P2 | `_enqueue` 串行化写队列保证 WAL/状态一致，同一游标批次的多行合入一次 WAL fsync；SSE 高频唤醒通过防抖合并定时器（`_sseKickTimer`）合并拉取，减少磁盘随机 I/O。 |
| 43 | 跨平台路径抽象 | ✅ | P2 | 全部路径使用 `node:path` 的 `join`/`resolve`/`basename`，自动处理 Windows 反斜杠与 POSIX 正斜杠；CI 在 `windows-latest` 与 `ubuntu-latest` 双平台矩阵验证。 |
| 44 | 外部归档健康自检 | ✅ | P1 | `checkArchiveLocationSafety` 检测归档目录是否位于 `~/.config/magpie`、各 Agent 配置目录或插件源码目录内；不安全时 UI 顶部强红警告并自动冻结补回，禁止手动解冻。 |
| 45 | 内存水位保护 | 🟡 | P3 | 限制单次分页缓存与批量写盘大小，`_recordsCache` 超 60 个键自动清空，列表接口 `limit` 强制上限（≤200）；**未做**基于进程 RSS 全局水位的自动熔断降级（20 万行压测峰值 RSS 实测记录于报告）。 |
| 46 | 宿主进程看门狗 | 🟡 | P3 | 每 15 秒原子写入 `heartbeat.json` 供外部监控判断存活；UI「复制排障命令」一键复制 `plugin off/on` 与端口+Token 探测命令；**未做**独立常驻监控守护进程（插件进程退出后由 Magpie 自身托管拉起）。 |
| 47 | 冷启动分层加载 | 🟡 | P3 | 启动实现「快照 + 保存游标增量快速续传」（`lastStartupMode: "fast-resume"`），18.58 万行实机重启仅补拉游标增量而非重扫全量，秒级就绪并解锁补回；游标被 400/410 拒绝时自动回退全量基线。未按“最近 30 天/全量历史”拆成两个独立 Map 分层。 |
| 48 | 独立配置校验器 | ✅ | P2 | `guard.mjs` 中统一数值夹取 `clampInt` 与枚举白名单校验（`fingerprintPolicy`、`port`、`restoreDelaySeconds`、`amountBreakerUSD`、轮询间隔等），非法值自动回退安全默认并持久化。 |

## 五、导出、审计、财务与 BI 对接（49–60）

| # | 标题 | 状态 | 阶段 | 实现位置与实际边界 |
| --- | --- | --- | --- | --- |
| 49 | 按日/按周/按月多粒度 CSV | 🟡 | P2 | 支持 `granularity: "day"` 按日、`"month"` 按月、`month:"YYYY-MM"` 单月与自定义起止日期 `from`/`to` 区间导出（文件名带 `usage-daily-*`/`usage-range-*` 前缀避免覆盖全量月度导出）；**未单独枚举 `week` 周报粒度**（可用起止日期选一周实现）。 |
| 50 | Excel 公式友好列 | 🟡 | P2 | CSV 带 UTF-8 BOM 防 Excel 中文乱码，并附带独立 `summary.csv` 汇总表（`native_only`、`guard_restored_active`、`with_restored_total` 等双口径汇总行）。**未做**专门的税额/折扣占位列。 |
| 51 | Parquet 导出支持 | ⬜ | P3 | 未实现（Parquet 编码需引入第三方库或实现复杂列式编码，当前以 CSV/JSONL/gzip 零依赖方案覆盖）。 |
| 52 | 对账凭证包（Audit Bundle） | ✅ | P2 | `createAuditBundle`（UI「生成本月凭证包」+ `POST /api/bundle` `kind:"audit"`）一键打包当月切片 JSONL、`manifest.json`、`summary.json`、`invariants.json`、近 50 次补回回执、说明与 `SHA256SUMS.txt` 为 ZIP。 |
| 53 | 按模型定价快照 | ⬜ | P3 | 归档保留了账本行的原始 `cost` 与 `in/out/cache_read/cache_write` 各分项 token 数（可事后按当时单价重算），但**未额外抓取/存储各模型单价表快照**。 |
| 54 | 多币种展示换算 | ⬜ | P3 | 未做汇率折算列。保留 Magpie 账本原始 `cost`（USD）与行内原始字段，不做实时汇率请求（避免外网依赖）。 |
| 55 | 增量 Webhook/本地回调 | ⬜ | P3 | 未做触发本机外部脚本的 Webhook 回调钩子（已有审计事件流 `audit/`、结构化日志与 `/metrics` 可供外部系统轮询接入）。 |
| 56 | 年度结转归档 | ⬜ | P3 | 未做每年初自动生成上一年度结转报告与封存摘要的独立定时器（按月导出与月度凭证包已可手工完成年度归档）。 |
| 57 | 异常高额单条告警 | 🟡 | P2 | 补回 Dry-Run 预览中对单条超过 `maxSingleCostUSD` 标记 `priceOutlier`、超过 5000 美元硬拦截 `abnormalPrice`；**未做**实时归档写入时按历史分位数阈值自动写审计打标的逻辑。 |
| 58 | “含补回 vs 纯原生”双口径报表 | ✅ | P1 | `computeSummary` 的 `dual` 字段（`nativeOnlyRows/Cost`、`guardRestoredActiveRows/Cost`、`withRestoredRows/TotalCost`）+ UI 双口径卡片 + `summary.csv` 汇总 + `nativeOnly` 导出全面支持。 |
| 59 | 字段脱敏导出模式 | ✅ | P2 | `exportReadable({redact:true})`（UI「脱敏导出」按钮）抹除会话/rid 标识并输出 `usage-redacted-*` 文件；`createDiagnosticBundle` 亦深度脱敏 Token、密钥与用户目录路径。 |
| 60 | 变更日志摘要 | ✅ | P2 | `exportReadable` 读取上次 `export-manifest.json` 的 `totals` 并输出 `changesSinceLastExport`（`deltaArchivedTotal`、`deltaRemovedTotal`、`deltaRestoredTotal` 与上次导出时间）写入新 manifest 和返回值。 |

## 六、可观测性、告警与自愈机制（61–72）

| # | 标题 | 状态 | 阶段 | 实现位置与实际边界 |
| --- | --- | --- | --- | --- |
| 61 | 结构化运行日志轮转 | ✅ | P2 | `lib/log.mjs` `Logger` 按天写 `logs/guard-YYYY-MM-DD.ndjson`（JSON Lines），仅保留最近 7 份文件，内存保留 300 条环形缓冲供 `/api/logs` 查询。 |
| 62 | Prometheus/OpenMetrics 指标端点 | ✅ | P2 | `GET /metrics`（仅 `127.0.0.1`、需 Token 鉴权）暴露归档行数、活跃行数、消失保全行数、隔离行数、SSE 重连次数/连续失败、游标重置次数、时钟跳变、补回成功/失败计数等 Prometheus 文本格式指标；UI 可一键复制。 |
| 63 | 连接状态机可视化 | ✅ | P2 | `connState` 覆盖 `live` / `polling` / `degraded` / `rebuilding` / `offline` 五态并在顶部护栏条实时展示（连同 `sseState`）。 |
| 64 | 磁盘空间预警 | ✅ | P2 | 使用 `fs.statfsSync` 检查归档卷可用空间，低于 `lowDiskMB`（默认 500 MB）设置 `lowDisk=true`，UI 显示醒目红色横幅与剩余容量。 |
| 65 | API 契约漂移探测 | ✅ | P2 | 检查游标响应是否含 `rows`/`has_more` 及 `next_cursor` 类型合法性；检测到结构漂移时记 `contractDrift`、置 `activeIndexReady=false`、暂停自动补回并写审计与 UI 警告（同时有 Golden 契约测试防止回归）。 |
| 66 | 时钟回拨/跳变检测 | ✅ | P2 | 对比单调递增时钟与墙上时钟差值检测系统时间跳变，累计 `clockJumps` 计数与审计/指标，防止冷却期计算错乱。 |
| 67 | 周期性自检任务 | ✅ | P2 | 内置 `maintTimer` 落实 `reconcileHours`（默认 12 小时）周期全量游标对账（按 `state.lastFullSyncAt` 顺延排期，重启不提前触发），完成后保存带 SHA-256 的快照并计算不变量；并内置每 24 小时导出新鲜度自检（遍历 `listExportFiles()` 校验哈希，写 `periodic_self_check` 审计事件）；启动时自动校验快照与 WAL 完整性，`GET /api/exports` 亦实时校验哈希。 |
| 68 | 一键诊断包导出 | ✅ | P2 | `createDiagnosticBundle`（`kind:"diagnostic"`，UI「生成诊断包」）自动脱敏收集配置、状态、完整性、不变量、近期日志与环境信息生成带 `SHA256SUMS.txt` 的 ZIP，专用于 GitHub Issue。 |
| 69 | 延迟 SLA 统计 | ✅ | P3 | 记录从 SSE 唤醒通知到 WAL fsync 落盘的耗时样本（`_slaSamples`），计算 P50 / P95 / P99 并纳入指标快照。 |
| 70 | 静默期提醒 | ⬜ | P3 | 已提供 `lastIncrementalAt`、`heartbeat.json`、SSE 与轮询状态供外部判断，但**未实现**“连续多日无新行且 Agent 仍活跃”的自动判定与主动提醒逻辑。 |
| 71 | 自动降级策略 | ✅ | P2 | SSE 连续 6 次连接失败自动进入 `degraded` 状态，切换为稳定拉长间隔轮询 5 分钟，恢复后再切回 SSE，避免高频重连打爆本机 CPU。 |
| 72 | 修复建议映射表 | ✅ | P2 | `mapErrorAdvice` 把 400/401/403/409/410/422/429/5xx/网络错误映射为具体中文操作指引，展示在补回回执错误分类与 API 错误响应 `advice` 字段中。 |

## 七、前端 UI / UX 与交互体验（73–84）

| # | 标题 | 状态 | 阶段 | 实现位置与实际边界 |
| --- | --- | --- | --- | --- |
| 73 | 顶部“安全护栏条” | ✅ | P1 | 常驻 `guardrailBar`：自动补回开关状态、外部归档隔离状态、最近全量核对时间与耗时、连接状态机与 SSE 状态、手动「解除冻结」按钮。 |
| 74 | 5 层判重漏斗图 | ✅ | P1 | `buildFunnel` 生成 6 个数据条（1 个范围基准层 + 5 个判重层），UI 以横向收缩条形图展示每层剩余量与「本层剔除条数及金额」，最后候选层绿色高亮。 |
| 75 | 按消失原因筛选 | ✅ | P2 | 筛选标签：`全部`、`已从 Magpie 消失`、`直连 session`、`已补回`、`冷却中`、`已本地撤销标记`、`仍在 Magpie`，均走服务端真实过滤（`sampleRecords`）。 |
| 76 | 单条记录详情抽屉 | ✅ | P2 | 点击任意行打开右侧详情抽屉（`/api/records/detail?id=`），展示原始脱敏 JSON、归档/消失时间、指纹哈希、与现存行匹配置信度以及仅归档侧的逻辑撤销切换按钮。 |
| 77 | 趋势对比卡片 | ✅ | P2 | `GET /api/trends?days=7\|30` 按天聚合新增归档与消失条数，UI 双柱迷你趋势图可一键切换近 7 天 / 近 30 天并显示窗口合计。 |
| 78 | 一键复制命令行排障 | ✅ | P2 | 双口径卡片内「复制排障命令」按钮一键复制 `magpie plugin list --json`、`off/on` 生命周期命令与带 Token 的本机状态探测 PowerShell 命令（含剪贴板 API 降级兼容）。 |
| 79 | 导出文件直达与校验状态 | ✅ | P2 | `GET /api/exports` 列出所有导出文件的文件名、大小、修改时间与 SHA-256 校验状态（`✓ 哈希一致`/`✗ 哈希不符`/`未在清单`），点击「下载」通过携带 Token 请求头 fetch 转 Blob 本地下载（Token 不出现在 URL 中）。 |
| 80 | 高对比度风险提示 | ✅ | P1 | 补回确认采用红框高对比模态框与不可逆警告文案；金额熔断确认码框琥珀色强提示；归档位置危险/冻结/低磁盘用红色横幅置顶。 |
| 81 | 搜索与快速定位 | ✅ | P2 | 搜索框支持按 `request_id`、`rid`、模型名、`agent`、日期子串或记录 ID 搜索归档记录（`q` 参数）。 |
| 82 | 无障碍与键盘支持 | ✅ | P2 | 详情抽屉与确认模态框均设 `role="dialog"`、`aria-modal="true"`、`aria-labelledby`/`aria-describedby`；支持 `Esc` 关闭并归还焦点、确认模态框 `Tab` 焦点循环、行 `tabindex="0"` + Enter/Space 打开、`:focus-visible` 焦点环与状态 `aria-live` 播报。经 Chrome E2E 实测通过。 |
| 83 | 多语言文案切换 | ✅ | P2 | 右上角 `中文 / EN` 一键切换完整中英文文案并记忆在 `localStorage`；同时自动响应 Magpie 宿主传来的 `?lang=zh\|en` 与 `?theme=dark\|light` 及主题 tokens。 |
| 84 | 空状态与首启引导 | ✅ | P2 | 首次基线拉取期间显示顶部进度条说明「基线就绪前补回自动锁定」并实时展示页数/行数；无匹配记录、无导出文件、无日志时均显示友好中文/英文引导说明。 |

## 八、安全、隐私、鉴权与本机网络隔离（85–96）

| # | 标题 | 状态 | 阶段 | 实现位置与实际边界 |
| --- | --- | --- | --- | --- |
| 85 | 严格绑定 127.0.0.1 | ✅ | P1 | `server.listen(port, "127.0.0.1")` 硬编码回环绑定，且校验请求 `Host` 必须是 `127.0.0.1` 或 `localhost`（否则 403），禁止 `0.0.0.0` 局域网暴露。 |
| 86 | Token 轮换与短生命周期 | 🟡 | P2 | 首次启动生成 256 位随机 Token 写入 `service-token.json`；`POST /api/token/rotate`（UI「轮换本机访问令牌」按钮）支持即时轮换，旧 Token **立即失效**（403），前端内存自动切换。**差距**：静态 Token 默认长期有效，未设自动过期 TTL。 |
| 87 | CSRF / Origin 校验 | ✅ | P1 | 所有 POST 拒绝 `Sec-Fetch-Site: cross-site`（`csrf_blocked`）并要求 `Origin` 的 host 与请求 `Host` 完全一致（`origin_rejected`），配合自定义头 Token 鉴权防本机网页跨站触发。 |
| 88 | 端口冲突自动处理与提示 | 🟡 | P2 | 插件宿主 `index.mjs` 遇到 `EADDRINUSE` 或归档锁 `ELOCKED`（旧宿主退出排空期间常见）每 5 秒自动重试、最长 11 分钟直至旧实例释放端口；若外部无关进程长期占用端口，通过错误日志与页面提示报告，**不会静默换到随机端口**（否则 Magpie `service.port` 映射会失联），用户可在选项中改 `port`。 |
| 89 | 敏感字段最小化落盘 | ✅ | P1 | `sanitizeRow` 递归（深度 ≤6）剥离 `authorization`、`cookie`、`headers`、`apiKey`、`password`、`secret`、`prompt`、`messages`、`request_body`、`body` 等键后才写入归档（专项测试验证）；审计记录使用独立 `sanitizeForAudit` 精确匹配敏感键打 `<redacted>` 同时保留哈希明文。 |
| 90 | 文件权限收紧 | ✅ | P2 | 在支持的平台上创建归档目录用 `mode: 0o700`、敏感文件（快照、WAL、token、日志、导出）用 `mode: 0o600`（POSIX 下生效，Windows 下由 NTFS 用户目录 ACL 继承保护）。 |
| 91 | 防重放与速率限制 | 🟡 | P2 | 重接口（full-sync/export/bundle/restore）均有内存滑动窗口速率限制（超限 429），补回有 `batchId` 幂等键防重复执行（重放已完成批次零副作用）。**差距**：管理接口未引入基于时间戳+nonce 的通用密码学防重放机制（回环+Token 场景下风险极低）。 |
| 92 | 供应链依赖锁定 | ✅ | P1 | 插件运行时 **0 个 npm 依赖**（`package.json` 无 `dependencies`/`devDependencies`），全部只用 Node/Bun 内置模块，彻底杜绝 `npm install` 拉取漂移包风险；CI Action 引用官方 `actions/checkout@v4`、`actions/setup-node@v4`、`oven-sh/setup-bun@v2` 固定主版本。 |
| 93 | 外部归档加密选项（可选） | ⬜ | P3 | 未做加密容器或透明加密落盘（当前依靠文件权限、目录外置隔离与敏感字段最小化剥离保护）。 |
| 94 | 沙箱边界声明 | ✅ | P1 | `package.json` 显式声明 `"magpie": { "permissions": [] }`，源码不访问外网（只连 Magpie 本机回环网关与 `127.0.0.1` 自身服务），`README` 明确声明网络与目录边界。 |
| 95 | 日志脱敏过滤器 | ✅ | P2 | `lib/log.mjs` 所有字符串字段写入前经 `redactText` 过滤常见 Token/密钥形态并截断长度；诊断包导出再做用户路径与敏感键二次脱敏。 |
| 96 | 安全发布检查清单 | ✅ | P2 | `scripts/secret-scan.mjs` 扫描硬编码 Token（`ghp_`、`sk-ant`、`sk-` 长密钥、`AKIA` 等）、PEM 私钥、本机真实 `service-token.json` 金丝雀原值、运行时 `.ndjson`/锁/隔离区文件与硬编码用户目录路径，支持 `--self-test` 自检并在 GitHub Actions 首个 job 强制运行（配合 CSP `script-src 'self'`、零 `innerHTML` 赋值）。 |

## 九、工程化、测试、CI/CD 与插件生态发布（97–108）

| # | 标题 | 状态 | 阶段 | 实现位置与实际边界 |
| --- | --- | --- | --- | --- |
| 97 | 真实账本规模压测 | ✅ | P2 | `scripts/bench-200k.mjs` 实测 200,000 行（16,000 行模拟消失）全链路：WAL+SHA-256+fsync、汇总、判重预览、跨源矩阵、按 Agent、空洞检测、快照压缩与哈希冷加载、流式导出、内存 RSS 采样，结果固化于 `docs/benchmark-200k-results.json`（见 `docs/TEST_REPORT.md` 精确数字）。 |
| 98 | 属性测试（Property-Based Testing） | ✅ | P2 | `test/property.test.mjs`：24 个固定种子 × 120 次随机操作（共 2,880 步）生成乱序 `seq`、跨 ID 重复 `rid`、延迟/重复 `deleted`、负金额调整、随机 `compact` 与随机 `close+reopen`，每步断言 seq 单调、已见 ID 永不物理消失、重开状态深相等、全部 journal 行哈希合法。Node 22 与 Bun 均通过。 |
| 99 | 故障注入测试套件 | ✅ | P2 | `test/guard-v2.test.mjs` 覆盖 401/403/400 毒丸二分隔离、429 `Retry-After` 退避、503 重试、TCP socket 中断、游标 410 失效重建、半截 JSONL 损坏隔离与断网重连；已纳入 CI 必跑项。 |
| 100 | Bun + Node 双运行时矩阵 | ✅ | P2 | 本地已实测 Node 22 与 Magpie 自带 Bun 1.5.0 下 **16 项测试全部通过（0 fail）**；`.github/workflows/ci.yml` 在 `ubuntu-latest` 和 `windows-latest` 矩阵上同时跑 `node --test` 与 `bun test`。 |
| 101 | 契约回归夹具 | ✅ | P2 | 合成 Golden 夹具 `test/fixtures/magpie-cursor-page.golden.json`（含 `original_ids.message_id`、`cache_write_1h` 等真实字段形态）与 `magpie-post-response.golden.json` 用于 Golden Test，上游字段变化时测试即刻报错。 |
| 102 | 语义化版本与升级指南 | ✅ | P2 | `package.json` 严格 `0.2.0` 语义化版本，`CHANGELOG.md` 按 Keep a Changelog 记录 `0.2.0` 与 `0.1.0` 变更与兼容说明，`README` 提供 v0.1→v0.2 平滑升级命令与卸载指南（v0.1 归档无需手动迁移直接读取）。 |
| 103 | 最小可复现 Demo 与截图 | ✅ | P3 | `docs/screenshots/dashboard-light.png` 与 `dashboard-dark.png` 为真实 Chromium 渲染截图（纯合成数据、路径已脱敏），已嵌入 README；Mock 脚本 `test/helpers/harness.mjs` 与 `scripts/ui-e2e-smoke.mjs` 提供一键复现「删除会话 → 归档仍在 → 预览判重」流程。 |
| 104 | GitHub magpie-plugin 话题与元数据 | ✅ | P3 | `package.json` `keywords` 已包含 `magpie-plugin` 等 9 个关键词、`license: MIT`、`repository`/`homepage`/`bugs` 完整指向 GitHub；GitHub 远端仓库在创建后同步设置 Topics `magpie-plugin`、`magpie`、`usage-tracking`、`backup`、`claude-code`、`claude-desktop`（以远端 Topics API 核验为准）。 |
| 105 | 社区 PR 准备包 | ✅ | P3 | 仓库内 `community/` 已提供 PR 说明草稿、权限为 `[]` 的安全说明、仅回环声明与 registry 条目草稿（并注明具体字段需按社区仓库当前 schema 核对）。**注意：准备材料已就绪 ≠ 已向上游提 PR**，本仓库当前未自动提交社区 PR。 |
| 106 | 插件卸载/重装回归脚本 | ✅ | P3 | `scripts/lifecycle-test.ps1`（PowerShell 7+）自动执行 `plugin add --yes` → 服务就绪 → `plugin off`（断言端口停止监听）→ `plugin on`（断言恢复就绪且 `archivedTotal` 不回退）并做只读补回预览校验，全程不写入测试用量到 Magpie；且已在正式 Magpie 上做 off/on 实测（见交付报告）。 |
| 107 | 性能基线看板 | 🟡 | P3 | 压测结果结构化保存为 `docs/benchmark-200k-results.json`（含各阶段毫秒数、吞吐率与 RSS），CI 每次跑 20,000 行冒烟压测确保管道可用；**未做**自动在 PR 评论中对比历史基线增量的机器人脚本。 |
| 108 | 路线图分阶段落地（P1/P2/P3） | ✅ | P3 | 本文件与 `CHANGELOG.md` 按 P1（双写校验/幂等/熔断/漏斗）→ P2（判重深化/审计包/导出/压测/可观测性）→ P3（多实例治理/BI 格式/社区生态）分层落地，并公开未做项清单。 |

---

## 阶段路线汇总

### 已完成于 v0.2.0（核心已闭环）
- **P1 核心护栏**：WAL SHA-256 + fsync 先于游标推进、隔离区、快照哈希、金额熔断、TOCTOU 计划哈希、批次幂等与回执、分级冷却、三档指纹策略、6 层漏斗 UI、位置自检与异常跳变自动冻结。
- **P2 主体能力**：跨源矩阵、Agent 四元组、空洞检测、对账凭证包/卸载前包/诊断包三类 ZIP、次级镜像、流式导出与双口径/脱敏、Prometheus 指标、状态机与降级自愈、中英文无障碍 UI、双运行时测试 + 属性测试 + 故障注入 + Golden 夹具 + 20 万压测 + 真实 Chrome E2E。
- **P3 部分前瞻项**：解耦只读 CLI、PowerShell 生命周期回归脚本、UI 真实截图、安全发布扫描器、社区 PR 材料草稿。

### 后续路线（尚未完成，欢迎 PR）
- **v0.3 候选（存储与索引深化）**：独立持久化增量哈希索引文件（#38）、按 30 天分层冷启动 Map（#47）、冷 journal 按月分片封存与只读锁定（#3/#39）、实时 WAL 尾部镜像（#2 完整形态）、同 rid 载荷冲突审计（#21）、历史 JSONL/CSV 导入器与 `legacyImport` 索引（#23）。
- **v0.4 候选（生态与 BI）**：可选 SQLite 只读查询外挂层（#41）、Parquet 导出（#51）、周报专用粒度与税额列（#49/#50）、模型单价快照与多币种折算（#53/#54）、Webhooks 与年度自动结转（#55/#56）、动态分位数高额实时告警（#57）。
- **多实例与合规加固（P3）**：多账本/多端口 Profile 隔离管理（#35）、Token 自动过期 TTL（#86）、基于时间戳+nonce 的管理接口防重放（#91）、可选外部加密容器（#93）、RSS 全局水位降级（#45）、自动静默期提醒（#70）、按社区最新 schema 正式提交社区插件注册表 PR（#105 后续动作）。

# Test & Benchmark Report · 测试、压测与真实验证报告

本文件记录 `magpie-usage-guard` v0.2.0 的真实执行结果，不含任何估算或伪造数字。

## 1. 测试环境

| 项目 | 实测值 |
| --- | --- |
| 操作系统 | Windows（win32 x64），PowerShell 7.6.4（`pwsh`） |
| Node.js | `v22.23.2` |
| Bun（Magpie 自带运行时） | Magpie Bun `1.5.0`（`magpie-bun.exe`，运行测试均带 `--timeout 120000`） |
| 浏览器 E2E | Google Chrome 本机安装版，`--headless=new`（通过 CDP WebSocket 驱动） |
| 隔离承诺 | 所有单元/集成/属性/E2E 测试均使用 `os.tmpdir()` 下的临时目录与随机端口的 Mock Magpie（`test/helpers/harness.mjs`），**绝不向正式 Magpie 上报测试数据** |

## 2. 单元、集成、故障注入、Golden 与属性测试

运行命令：
```powershell
node --test --test-timeout=120000 test/usage-guard.test.mjs test/guard-v2.test.mjs test/property.test.mjs
bun test --timeout 120000 test/
```

最新一次三文件合并全量回归实测输出：

| 运行时 | 文件数 | 通过 | 失败 | 总耗时 | 退出码 |
| --- | --- | --- | --- | --- | --- |
| Node v22.23.2 | 3 | **16** | **0** | **8,512.33 ms** | 0 |
| Magpie Bun 1.5.0 | 3 | **16** | **0** | **17.35 s** | 0 |

16 项测试覆盖明细：

**`test/usage-guard.test.mjs`（4 项原有核心回归，保持原断言不变）**
1. 归档、删除保护、判重、补回幂等、重启持久化与导出。
2. 游标 410 失效自动恢复与补回互锁。
3. 1,200 行多页基线 + 700 行分批补回 + SSE 唤醒。
4. `ArchiveStore` 相同 seq 不重复追加 journal、seq 增长才写入。

**`test/guard-v2.test.mjs`（11 项 v0.2 新功能、启动恢复与故障注入测试）**
1. **WAL 防篡改与损坏隔离**：SHA-256 哈希校验检出篡改行与半截写入行进入 `quarantine/`，v0.1 无 `h` 旧行兼容加载。
2. **快照 SHA-256 与旧快照兼容**：`manifest.json` 快照哈希核验、v0.1 扁平 `{id,row}` 快照直接读入。
3. **敏感字段剥离与审计脱敏**：递归剥离 `authorization/cookie/prompt/messages` 等键；审计事件敏感键打 `<redacted>` 且保留 SHA-256 哈希值明文。
4. **金额熔断、TOCTOU、幂等批次与逻辑撤销**：超过 $50 阈值要求确认码、`planHash` 变化返回 409 `plan_changed`、相同 `batchId` 幂等重放**零新增 POST**、本地 `revertedInArchive` 双口径与 `nativeOnly` 导出、详情接口。
5. **指纹策略三档**：`review` 把置信度 ≥80 的疑似重复放入待审池（`candidates=0`、绝不自动补回）、`strict` 跳过、`off` 关闭纯指纹拦截。
6. **ZIP roundtrip 与三类凭证包 + 镜像安全**：自研 ZIP 写入→`readZipDirectory`（CRC32 校验）还原一致，`audit`/`pre-uninstall`/`diagnostic` 三类包内容与 `SHA256SUMS.txt` 完整，镜像目录等于或位于主归档内部时拒绝写入。
7. **Web 安全**：无 Token/错 Token 403、非回环 Host 403、`Sec-Fetch-Site: cross-site` 拦截、`Origin` 不匹配拦截、`token/rotate` 后旧 Token 立即 403 新 Token 可用、`/metrics` Prometheus 文本、ZIP 下载字节哈希一致、`../` 路径穿越拦截。
8. **故障注入**：429 `Retry-After` 指数退避、503 重试、TCP socket 连接中断重连恢复，HTTP 400 二分隔离把 25 条中的 1 条毒丸行单独隔离（**24 成功、1 失败**），GET 401 不推进游标。
9. **Golden 契约夹具**：解析带 `original_ids.message_id`、`cache_write_1h`、`effort` 的真实形态游标页与 POST 响应样例。
10. **归档位置安全自检与建议映射**：归档放入模拟 `.config/magpie` 目录内时 `safe=false` 并触发冻结，`mapErrorAdvice` 返回对应操作指引；以及游标页元数据（ETag/Date）落盘校验。
11. **启动快速续传与恢复韧性（实机 7.5 分钟全量重扫问题驱动新增）**：① 停机期间新增行、修改 cost 行、删除行后重启，验证走 `lastStartupMode === "fast-resume"` 秒级续传（不重跑全量游标），`live` 集合与 `removedAt` 标记精确一致；② 注入 `410 cursor_reset` 使游标被拒绝，验证自动回退 `fallback-full-cursor-reset` 全量基线并完整重建；③ 注入 TCP socket 断开瞬断，验证 `activeIndexReady` 不被误作废、网络恢复后 `live` 继续增量更新；④ 验证 `performance.now()` 单调时钟跳变检测（正常心跳不误报、人为回拨 60 秒墙上时钟准确检出）。

**`test/property.test.mjs`（1 项属性测试）**
- 24 个固定种子 × 120 个随机操作（共 **2,880 步**），操作包括乱序 `seq`、跨 ID 重复 `rid`、延迟与重复 `deleted`、负数调整 `cost`、随机 `compact()`、随机 `close()` 后重新 `init()`。每一步断言：
  - 所有已见 `id` 永不从 `entries` 物理消失；
  - entry `seq` 单调不回退；
  - 重开后状态与关闭前深度相等；
  - journal 全部新行 `opHash` 重算一致。
- Node 22 单独跑实测约 6.17 s 通过；Bun 1.5.0 单独跑实测约 4.88 s 通过；合并跑均通过。

## 3. 真实 Chromium UI E2E（`scripts/ui-e2e-smoke.mjs`）

零 npm 依赖：使用 Node 22 原生 `WebSocket` 连接 Chrome `--remote-debugging-port` 的 DevTools Protocol（`Runtime.evaluate` / `Page.navigate` / `Page.captureScreenshot`），连接临时 Mock Magpie 启动真实 `startServer`（6 行合成 session，2 行模拟消失产生 2 个真实补回候选）。

**最近一次实测：14 / 14 断言通过，`Runtime.exceptionThrown` 未捕获异常数 = 0，退出码 0。**

断言清单：
1. 初始状态模态框、抽屉、遮罩在视觉上 `getComputedStyle(...).display === 'none'`（不仅检查 `.hidden` JS 属性）。
2. KPI 归档总调用渲染真实数值（`kpiArchived=6`）。
3. 顶部安全护栏条显示外部归档隔离正常。
4. 来源分类表格非空。
5. 点击预览后判重漏斗展开并渲染 6 层。
6. 存在候选时「确认补回」按钮可用（`disabled=false`）。
7. 点击确认弹出高对比风险模态框（computed display 非 none）。
8. `Esc` 关闭模态框（computed display 恢复 `none`）。
9. 点击记录行打开详情抽屉并加载真实字段。
10. `Esc` 关闭详情抽屉且遮罩同步隐藏（computed display 检查）。
11. 点击 `EN` 切换英文（`html[lang]="en"`、KPI 标签变为 `"Total archived calls"`）。
12. 导出文件列表区域正常展示。
13. 点击计算对账矩阵后渲染不变量、四元组与空洞检测数据。
14. 全程 `Runtime.exceptionThrown` 监听数组为空。

**E2E 实际抓出并已修复的真实缺陷**（证明真实浏览器测试不可替代）：
- `style.css` 中 `.drawer { display:flex }` 与 `.modal-backdrop { display:flex }` 覆盖了 `[hidden]` 的 UA 默认样式，导致 JS `.hidden === true` 但视觉上抽屉与模态框一直显示。已通过新增全局 `[hidden] { display: none !important; }` 修复，并把测试断言升级为 computed `display` 检查。
- `trends()` 中 Map 键用完整日期 `YYYY-MM-DD` 写入却用 `MM-DD` 查询，导致趋势卡显示 0；修复键一致性后截图确认趋势柱正常显示（6 新增 / 2 消失）。
- `?theme=light` 误加 `auto-theme` 类导致跟随系统暗色模式；已修复为 Magpie 传 `light` 时强制浅色。
- 截图肉眼复核还发现切换语言后已打开的抽屉/模态框文案未重绘、设置面板轮询间隔字段名与后端 `pollSeconds` 不一致——均已修复并复测通过。

## 4. 20 万行规模压测（`scripts/bench-200k.mjs`）

最新一次完整实测结果文件：[`docs/benchmark-200k-results.json`](benchmark-200k-results.json)
（生成时间 `2026-12-29T11:41:13.044Z`，环境 Node `v22.23.2`、Windows `win32 x64`；总记录 **200,000** 条，模拟消失 **16,000** 条）。

| 阶段 | 实测耗时 | 规模 / 吞吐 / 附加信息 |
| --- | --- | --- |
| WAL 写入（每批 SHA-256 + fsync） | **6,426.55 ms** | **31,121 rows/s**；RSS 增量 203.4 MiB |
| 标记删除（16,000 行） | 102.85 ms | 16,000 行标记，永不物理删除 |
| `computeSummary` 汇总计算 | 55.56 ms | 全量内存汇总 + 双口径计算 |
| 补回预览（8% 缺失 = 16,000 候选） | **222.99 ms** | 6 层漏斗构建，16,000 候选，候选金额与哈希完成计算 |
| 跨源对齐矩阵 `crossSourceAlignment` | 135.87 ms | 全量 cross-origin 分组统计 |
| 按 Agent 对账四元组 `perAgentReport` | 47.06 ms | 3 个 Agent |
| 空洞检测 `gapDetection` | 108.25 ms | 检查 195 个小时桶 |
| 压缩全量快照 `compact` | 1,002.75 ms | 快照体积 **161.6 MiB**，`sha256Recorded=true` |
| 快照冷加载（新实例重新 init） | **1,516.24 ms** | 加载 **200,000** 条，`snapshotHashOk=true` |
| 按月流式导出 CSV/JSONL | **1,862.28 ms** | 导出 200,000 行；CSV **36.7 MiB**、JSONL **130.1 MiB** |

内存（`process.memoryUsage()` 采样，非外部精确峰值工具）：
- 写入后当前 RSS：**251.9 MiB**（采样窗口内峰值 251.9 MiB）；
- 冷加载后当前 RSS：**406.3 MiB**（采样峰值 406.3 MiB）；
- 导出后当前 RSS：**445.4 MiB**（采样峰值 **445.4 MiB**）。

复现命令：
```powershell
node scripts/bench-200k.mjs
# CI 快速冒烟（2 万行）：
$env:BENCH_ROWS="20000"; node scripts/bench-200k.mjs
```

## 5. ZIP 互操作性与密钥安全验证

### ZIP .NET 交叉验证
自研流式 ZIP 生成器产出的 `.zip` 经 PowerShell 7 调用 Windows .NET `System.IO.Compression.ZipFile` 打开并逐项读取：
- 2 个测试条目全部可读取；
- 中文文件名 `docs/说明.txt` 与中文内容 `中文测试内容` 完整还原（UTF-8 文件名标志位正确）。

### 密钥与运行时数据泄漏扫描（`scripts/secret-scan.mjs`）
- 扫描规则：`ghp_`/`github_pat_`、PEM 私钥块、`sk-ant-` 长密钥、`sk-` 长密钥、`xox` Slack token、`AKIA` AWS Key；禁止提交运行时 `journal.ndjson`（`test/fixtures/` 除外）、`service-token.json`、`.usage-guard.lock`、quarantine 目录文件与 ZIP；运行时源码中禁止硬编码 `C:\Users\<具体用户名>\` 与用户私有项目目录名。
- **本机真实 Token 金丝雀检查**：读取 `%USERPROFILE%\.config\magpie\service-token.json` 的真实 64 位 token 原值（不打印），扫描仓库所有文本文件确认 0 次出现。
- 实测结果：
  - `--self-test`：临时目录植入 4 类违规样本全部检出 → 退出码 `0`；
  - 正式扫描：`Secret scan PASSED (canary checks: 1 live local token(s) checked for absence; 0 leaks found).` → 退出码 `0`。

## 6. 正式 Magpie 实机验证（真实 18.58 万行归档，非 Mock）

以下全部在开发者真实 Magpie 实例（`127.0.0.1:3425` 网关，插件服务 `127.0.0.1:3498`，PowerShell 7 `pwsh`）上实测通过。**严格遵守只读账本纪律**：全程**未**在正式 Magpie 上触发任何测试补回 POST，卸载/重载与导出只写本地外部归档目录。

### 6.1 升级与生命周期 off/on 实测

执行流程：`magpie plugin off` → 确认 3498 停止监听 → `magpie plugin add --yes <源码目录>` → `magpie plugin on` → 轮询就绪；随后运行 `pwsh -NoProfile -File scripts/lifecycle-test.ps1` 完整回归（脚本含 `plugin add`、初始就绪、`plugin off` 端口关闭断言、`plugin on` 冷恢复零丢失断言、只读补回预览）：

| 指标 | 实测结果 |
| --- | --- |
| 脚本退出码 | **0（`LIFECYCLE TEST PASSED`）** |
| 生命周期脚本全流程耗时 | **40.86 s**（含 add、off 端口关闭轮询、on 就绪等待、预览；pwsh 7.6.11） |
| `off` 后端口 3498 | 在超时窗口内停止监听（断言通过） |
| `off → on` 前后归档总数 `archivedTotal` | **185,820 → 185,820（delta = 0，零丢失）** |
| 重启后只读补回预览候选数 | **0**（漏斗第 1 层 `afterLive` 拦截全部 23,248 条活跃 session 行，`stillInMagpie=23,248`，防双计生效） |

### 6.2 首次全量 vs 快速续传启动耗时对照（真实日志记录）

| 启动方式 | 日志证据与实测耗时 | 说明 |
| --- | --- | --- |
| v0.2.0 早期版本从 `cursor=start` 全量扫基线 | `syncProgress`：`pages=372, rowsSeen=185820`，起止 `11:58:27Z` → `12:05:59Z`（约 **7.5 分钟**） | `cursor-fetches.ndjson` 统计该轮 372 页 HTTP 请求全部 200，`ms` 合计 **449.7 s**（p50=146ms，p90=5,749ms，Magpie 端周期性慢响应所致），客户端处理仅占极小头 |
| **v0.2.0 最终版「快照+游标」快速续传** | `logs/guard-2026-12-29.ndjson` 四次真实重启事件 `fast_startup_resume_ok`：**durationMs = 1,327 / 939 / 1,549 / 1,508 ms**（均 **pages = 1**，`liveCount = 185,820`） | `lastStartupMode = "fast-resume"`，重启就绪提速 **约 300–480 倍**；停机增量与离线删除实时并入 `live` 索引 |

### 6.3 正式归档与接口核验快照

- `status`：`version = "0.2.0"`，`activeIndexReady = true`，`syncingFull = false`，`connState = "live"`，`sseState = "live"`，`autoRestore = false`（默认关闭），`autoFrozen = false`，`archiveSafety.safe = true`，`lowDisk = false`，`quarantinedLines = 0`，`legacyJournalLines = 0`。
- 归档来源分布 `byOrigin`（与 Magpie 当前游标账本完全一致）：
  - `gateway`：**112,694** 行（cost $1,801.68，token 114.90 亿）；
  - `session`：**23,248** 行（cost $2,466.93，token 73.33 亿）；
  - `reported`：**49,872** 行（cost $16,561.73，token 296.72 亿，含此前经官方接口补录的 `recovered-estimate-*` 记录）；
  - `other`：**6** 行。
  - 合计 **185,820** 行，归档总 cost **$20,830.34**；因当前没有任何归档后新发生的行被删除，`removedFromMagpieKeptSafe = 0`。插件在归档后发生删除时会保留这些行并计入 `removed`。
- 搜索与详情：`GET /api/records?q=recovered-estimate` 返回此前补录记录（样本 `origin="reported"`、`model="claude-opus-5-6"`），`GET /api/records/detail?id=u_...` 正常返回完整详情且不含 `prompt` 敏感字段。
- 对账矩阵 `GET /api/reconcile`：`invariants` 正常、`byAgent` 输出 **12 个 Agent**、空洞检测扫描 **24 个小时桶**并标出 11 个历史低活跃疑似空洞区间（仅按账本行密度统计）。
- 安全负向测试（打正式插件端口）：**无 Token 请求 `GET /api/status` 返回 HTTP 403**；**携带 `Sec-Fetch-Site: cross-site` 的 POST 返回 HTTP 403**。

### 6.4 正式数据三类凭证包与导出实测（均经 .NET `ZipFile` 解压复核）

| 产物 | 实测体积 | 生成耗时 | 包内条目数 | `SHA256SUMS.txt` 逐文件哈希校验 | ZIP 自身哈希 | 额外验证 |
| --- | --- | --- | --- | --- | --- | --- |
| `diagnostic` 诊断包 | 3,763 B | **0.18 s** | 8 | **7/7 匹配，0 不符** | 与接口返回 SHA-256 一致 | 解压全文检索：**不含本机真实 Token，不含完整 `C:\Users\Administrator` 用户路径** |
| `audit` 月度凭证包（2026-12） | **9.81 MB** | **4.45 s** | 7 | **6/6 匹配，0 不符** | 一致 | 含 `slice-2026-12.jsonl`、manifest、summary、invariants、补回回执与说明 |
| `pre-uninstall` 预卸载包 | **15.49 MB**（约 212 MB 快照高压缩） | **4.42 s** | 6 | **5/5 匹配，0 不符** | 一致 | 含最新全量快照、manifest、state、summary 与恢复说明 |

- 带 Token 下载测试：`GET /api/bundle-download?name=...` 返回 **HTTP 200**、`Content-Disposition: attachment; filename="..."`，下载字节 SHA-256 与磁盘文件 **逐字节一致**。
- 正式月度流式导出：`POST /api/export`（`month="2026-12"`）导出 **185,820 行**用时 **8.49 s**，生成 `usage-2026-12.csv`（**25.21 MB**）、`usage-2026-12.jsonl`（**149.21 MB**）与 `summary.csv`。`GET /api/exports` 列出全部 17 个导出文件，`hashMismatchCount = 0`（全部 `verified = true`）。
- `changesSinceLastExport`：因 v0.1 旧 `export-manifest.json` 不含 `totals` 字段，升级后首次导出返回 `null` 并写入新 `totals`；随后连续执行区间导出时第二次正常返回差值（`deltaArchivedTotal`/`deltaRemovedTotal`/`deltaRestoredTotal` 为 0，因两次导出之间账本未变）。

> 注：上述生成的快照、导出文件与 ZIP 凭证包均保存在开发者本机外部归档目录 `~/MagpieUsageArchive/` 下，**全部列入 `.gitignore` 与密钥扫描黑名单，绝不进入 Git 仓库或 GitHub Release 附件**。

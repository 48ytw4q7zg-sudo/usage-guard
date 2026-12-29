(() => {
  "use strict";

  let serviceToken = document.querySelector('meta[name="service-token"]')?.content || "";
  const qs = new URLSearchParams(location.search);

  // Apply host theme hint safely (CSS custom props sanitized; no url()/semicolons).
  const themeParam = qs.get("theme");
  if (themeParam === "dark") document.body.classList.add("dark");
  else if (themeParam !== "light") document.body.classList.add("auto-theme");
  try {
    if (qs.get("tokens")) {
      const obj = JSON.parse(atob(qs.get("tokens")));
      for (const [k, v] of Object.entries(obj || {})) {
        const val = String(v);
        if (k.startsWith("--") && /^[\x20-\x7e]{1,160}$/.test(val) && !/url\s*\(|;|\{|\}/i.test(val)) {
          document.documentElement.style.setProperty(k, val);
        }
      }
    }
  } catch {}

  const I18N = {
    zh: {
      title: "用量守护",
      refresh: "刷新状态",
      grAutoRestore: "自动补回",
      grArchiveIndependent: "外部归档隔离正常",
      unfreeze: "解除冻结",
      kArchived: "归档保全总调用",
      kInMagpie: "当前 Magpie 账本活跃",
      kSavedSafe: "已从 Magpie 消失 · 归档保全",
      kRestored: "已补回进 Magpie",
      trendTitle: "近 7 / 30 天归档与消失趋势",
      last7: "近 7 天",
      last30: "近 30 天",
      dualTitle: "双口径对账视图（纯原生 vs 含补回）",
      archiveDirLabel: "本地外部归档目录",
      copyCmd: "复制排障命令",
      viewJson: "查看完整状态 JSON",
      originTitle: "按来源分类的归档健康",
      colOrigin: "来源",
      colCount: "归档条数",
      colCost: "费用 (USD)",
      colTokens: "Token 总量",
      colRemoved: "已消失保全",
      colRestored: "已补回",
      restoreTitle: "安全补回工作台（先预览 → 漏斗核对 → 确认执行）",
      restoreWarning: "补回记录通过 Magpie 官方上报接口写入，来源归为 reported，按 rid 永久幂等；Magpie 无公开删除 API（插件提供本地逻辑回滚标记）。",
      scopeLabel: "补回范围",
      dateFromLabel: "起始日期（可选）",
      dateToLabel: "截止日期（可选）",
      modelFilterLabel: "模型白名单（逗号分隔，可选）",
      limitLabel: "单次补回上限",
      btnPreview: "预览可补回记录与漏斗",
      btnConfirmRestore: "确认补回…",
      jobRunning: "正在分批上报补回…",
      funnelTitle: "五层判重漏斗（每层被剔除条数与金额）",
      settingsTitle: "护栏与同步设置",
      saveSettings: "保存设置",
      setAutoRestore: "开启自动补回（默认关；冻结或位置不安全时强制禁用）",
      setUseSSE: "使用 SSE 实时唤醒（连续失败自动降级稳定轮询）",
      setFingerprint: "指纹判重策略（review = 疑似重复单独待审）",
      setBreaker: "金额熔断阈值 (USD)",
      setPollSec: "轮询间隔 (秒)",
      setMirrors: "次级归档镜像目录（每行一个绝对路径，如另一块盘 / NAS）",
      btnMirrorNow: "立即同步到镜像目录",
      secObsTitle: "可观测性、安全与自修复",
      btnFullSync: "立即全量对账",
      btnSyncNow: "增量拉取一次",
      btnRotateToken: "轮换本机访问令牌",
      btnCopyMetrics: "复制 /metrics 指标",
      recentLogsTitle: "最近结构化运行日志（已脱敏）",
      recordsTitle: "归档记录检索与审计",
      fAll: "全部",
      fRemoved: "已从 Magpie 消失",
      fSession: "直连 session",
      fRestored: "已补回",
      fCooling: "冷却中",
      fReverted: "已本地撤销标记",
      fActive: "仍在 Magpie",
      searchPh: "搜索 request_id / rid / 模型 / 日期",
      searchBtn: "搜索",
      rTime: "时间",
      rModel: "模型 / 来源",
      rState: "状态",
      rAction: "操作",
      auditTitle: "导出、对账凭证包与卸载保护",
      auditSub: "ZIP 内均附 SHA256SUMS.txt 校验清单",
      expMonthly: "导出全量按月 CSV/JSONL",
      expDaily: "按日粒度导出",
      expRedact: "脱敏导出（隐藏会话ID）",
      expNative: "纯原生口径导出",
      expCold: "压缩 90 天前冷导出 (.gz)",
      expRefreshList: "刷新导出文件与校验",
      eFile: "文件名",
      eSize: "大小",
      eMtime: "更新时间",
      eVerified: "哈希校验",
      eDl: "下载",
      bAuditTitle: "对账凭证包（本月）",
      bAuditDesc: "含当月归档切片 JSONL、manifest、summary、不变量快照、补回回执与 SHA256SUMS。",
      bGenAudit: "生成本月凭证包",
      bPreTitle: "卸载 Agent 前预快照闸门",
      bPreDesc: "卸载 Claude / Codex 等 Agent 前先下载：完整快照 + WAL + manifest + 状态 + 恢复说明打包为 ZIP。",
      bGenPre: "生成卸载前保护包",
      bDiagTitle: "一键脱敏诊断包（提 Issue）",
      bDiagDesc: "自动抹除 Token、密钥与用户路径，仅含配置、状态、完整性与近期日志。",
      bGenDiag: "生成诊断包",
      reconcileTitle: "跨源对齐矩阵 / Agent 四元组 / 空洞检测",
      btnReconcile: "计算对账矩阵",
      footerText: "Usage Guard · 仅监听 127.0.0.1 · 零外部依赖 · 权限申请 magpie.permissions: []",
      cModalTitle: "确认执行补回（写入 Magpie）",
      cModalWarn: "不可逆提醒：上报进 Magpie 的 reported 行没有公开删除接口。请确认漏斗判重结果与金额无误。",
      cBreakerLabel: "触发金额熔断！请输入确认码（下方数字）：",
      cancel: "取消",
      executeNow: "我已核对，执行补回",
      detailTitle: "记录详情",
      on: "开启",
      off: "关闭",
      yes: "是",
      no: "否",
      details: "详情",
      download: "下载",
      okVerified: "✓ 哈希一致",
      mismatch: "✗ 哈希不符",
      unlisted: "未在清单",
    },
    en: {
      title: "Usage Guard",
      refresh: "Refresh status",
      grAutoRestore: "Auto-restore",
      grArchiveIndependent: "External archive isolated",
      unfreeze: "Unfreeze",
      kArchived: "Total archived calls",
      kInMagpie: "Currently active in Magpie",
      kSavedSafe: "Gone from Magpie · kept safe",
      kRestored: "Restored into Magpie",
      trendTitle: "7 / 30-day archive & disappearance trend",
      last7: "Last 7 days",
      last30: "Last 30 days",
      dualTitle: "Dual accounting (pure native vs with restored)",
      archiveDirLabel: "Local external archive directory",
      copyCmd: "Copy diagnostic commands",
      viewJson: "View raw status JSON",
      originTitle: "Archive health by origin",
      colOrigin: "Origin",
      colCount: "Archived",
      colCost: "Cost (USD)",
      colTokens: "Total tokens",
      colRemoved: "Gone (kept)",
      colRestored: "Restored",
      restoreTitle: "Safe Restore Workbench (Preview → Funnel → Confirm)",
      restoreWarning: "Restored rows are written via Magpie's official report API as origin=reported and deduplicated by rid. Magpie has no public delete API (logical revert supported locally).",
      scopeLabel: "Scope",
      dateFromLabel: "From date (optional)",
      dateToLabel: "To date (optional)",
      modelFilterLabel: "Model whitelist (comma separated)",
      limitLabel: "Max rows per run",
      btnPreview: "Preview & compute funnel",
      btnConfirmRestore: "Restore…",
      jobRunning: "Uploading batches…",
      funnelTitle: "5-layer dedup funnel (rows & USD filtered at each layer)",
      settingsTitle: "Guardrails & sync settings",
      saveSettings: "Save settings",
      setAutoRestore: "Enable auto-restore (off by default; disabled when frozen or unsafe)",
      setUseSSE: "Use SSE wakeups (auto-degrades to polling on failures)",
      setFingerprint: "Fingerprint policy (review = hold suspected duplicates)",
      setBreaker: "Amount circuit breaker (USD)",
      setPollSec: "Poll interval (sec)",
      setMirrors: "Secondary mirror directories (one absolute path per line)",
      btnMirrorNow: "Sync mirrors now",
      secObsTitle: "Observability, security & self-healing",
      btnFullSync: "Full reconcile now",
      btnSyncNow: "Poll cursor once",
      btnRotateToken: "Rotate local service token",
      btnCopyMetrics: "Copy /metrics",
      recentLogsTitle: "Recent structured logs (redacted)",
      recordsTitle: "Archive records search & audit",
      fAll: "All",
      fRemoved: "Gone from Magpie",
      fSession: "Session origin",
      fRestored: "Restored",
      fCooling: "Cooling down",
      fReverted: "Locally reverted",
      fActive: "Still in Magpie",
      searchPh: "Search request_id / rid / model / date",
      searchBtn: "Search",
      rTime: "Time",
      rModel: "Model / Origin",
      rState: "State",
      rAction: "Action",
      auditTitle: "Exports, audit bundles & pre-uninstall protection",
      auditSub: "Every ZIP ships SHA256SUMS.txt",
      expMonthly: "Export monthly CSV/JSONL",
      expDaily: "Daily granularity export",
      expRedact: "Redacted export",
      expNative: "Pure native export",
      expCold: "Compress >90d exports (.gz)",
      expRefreshList: "Refresh files & checksums",
      eFile: "File",
      eSize: "Size",
      eMtime: "Modified",
      eVerified: "Checksum",
      eDl: "Download",
      bAuditTitle: "Monthly audit bundle",
      bAuditDesc: "Monthly JSONL slice, manifest, summary, invariants, restore receipts and SHA256SUMS.",
      bGenAudit: "Build monthly bundle",
      bPreTitle: "Pre-uninstall gate bundle",
      bPreDesc: "Download before uninstalling any agent: snapshot + WAL + manifest + state + recovery guide as a ZIP.",
      bGenPre: "Build pre-uninstall ZIP",
      bDiagTitle: "Redacted diagnostic bundle",
      bDiagDesc: "Strips tokens, keys and user paths. Contains settings, status, integrity and recent logs for Issues.",
      bGenDiag: "Build diagnostic ZIP",
      reconcileTitle: "Cross-source alignment / Per-agent quadruple / Gap detection",
      btnReconcile: "Compute matrix",
      footerText: "Usage Guard · Binds 127.0.0.1 only · Zero external deps · magpie.permissions: []",
      cModalTitle: "Confirm Restore into Magpie",
      cModalWarn: "IRREVERSIBLE WARNING: reported rows written into Magpie cannot be deleted via any public API. Verify the funnel and cost before continuing.",
      cBreakerLabel: "Amount circuit breaker triggered! Enter the confirmation code:",
      cancel: "Cancel",
      executeNow: "Verified, execute restore",
      detailTitle: "Record details",
      on: "ON",
      off: "OFF",
      yes: "Yes",
      no: "No",
      details: "Details",
      download: "Download",
      okVerified: "✓ SHA-256 match",
      mismatch: "✗ Mismatch",
      unlisted: "Not in manifest",
    },
  };

  const initialLang = String(qs.get("lang") || localStorageSafeGet("ug-lang") || navigator.language || "zh").toLowerCase();
  let lang = initialLang.startsWith("zh") ? "zh" : "en";
  const t = (k) => (I18N[lang] && I18N[lang][k]) || I18N.zh[k] || k;

  const $ = (id) => document.getElementById(id);
  const el = (tag, text, attrs = {}) => {
    const n = document.createElement(tag);
    if (text !== undefined && text !== null) n.textContent = String(text);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "className") n.className = String(v);
      else n.setAttribute(k, v === true ? "" : String(v));
    }
    return n;
  };
  const clear = (node) => {
    while (node && node.firstChild) node.removeChild(node.firstChild);
  };
  const fmtInt = (n) => (n === null || n === undefined ? "—" : Number(n).toLocaleString("en-US"));
  const fmtUSD = (n) => (n === null || n === undefined ? "—" : `$${Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`);
  const fmtBytes = (b) => {
    if (b === null || b === undefined) return "—";
    const u = ["B", "KB", "MB", "GB", "TB"];
    let v = Number(b);
    let i = 0;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return `${v.toFixed(i === 0 ? 0 : 1)} ${u[i]}`;
  };
  const fmtTime = (s) => {
    if (!s) return "—";
    const d = new Date(s);
    return Number.isFinite(d.getTime()) ? d.toLocaleString(lang === "zh" ? "zh-CN" : "en-US", { hour12: false }) : String(s);
  };

  function localStorageSafeGet(k) {
    try { return localStorage.getItem(k); } catch { return null; }
  }
  function localStorageSafeSet(k, v) {
    try { localStorage.setItem(k, v); } catch {}
  }

  // API wrapper with token header (token never placed in URLs)
  async function api(path, opts = {}) {
    const headers = { "x-usage-guard-token": serviceToken, ...(opts.headers || {}) };
    if (opts.body !== undefined && !(opts.body instanceof FormData)) {
      headers["Content-Type"] = "application/json";
      opts = { ...opts, body: typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body) };
    }
    const r = await fetch(path, { ...opts, headers, cache: "no-store" });
    let data = null;
    try { data = await r.json(); } catch { data = { ok: false, error: `HTTP ${r.status}` }; }
    return { status: r.status, ok: r.ok, data };
  }

  async function downloadAuth(urlPath, fallbackName) {
    toast(lang === "zh" ? "正在下载文件…" : "Downloading…");
    const r = await fetch(urlPath, { headers: { "x-usage-guard-token": serviceToken } });
    if (!r.ok) {
      const txt = await r.text().catch(() => "");
      throw new Error(`HTTP ${r.status}: ${txt.slice(0, 160)}`);
    }
    const blob = await r.blob();
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = fallbackName || "download.bin";
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(blobUrl); a.remove(); }, 4000);
    toast(lang === "zh" ? `已下载 ${a.download}` : `Downloaded ${a.download}`);
  }

  async function copyText(text, label) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    toast(label || (lang === "zh" ? "已复制到剪贴板" : "Copied to clipboard"));
  }

  let toastTimer = null;
  function toast(msg, isErr = false) {
    const node = $("toast");
    node.textContent = String(msg);
    node.className = isErr ? "toast err" : "toast";
    node.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { node.hidden = true; }, isErr ? 6500 : 3500);
  }

  function kvRow(k, v) {
    const row = el("div", null, { className: "kv-row" });
    row.appendChild(el("span", k));
    row.appendChild(el("span", v));
    return row;
  }

  function applyI18n() {
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
    $("btnLang").textContent = lang === "zh" ? "EN" : "中文";
    $("txtTitle").textContent = t("title");
    $("txtSub").textContent =
      lang === "zh"
        ? "独立外部账本抄录 · SHA-256 防篡改 WAL · 五层判重与金额熔断 · 卸载/删除 Agent 不丢用量"
        : "Independent external archive · SHA-256 WAL · 5-layer dedup & circuit breaker · survives Agent deletion";
    document.querySelectorAll("[data-i18n]").forEach((n) => {
      const k = n.getAttribute("data-i18n");
      if (k === "last7" || k === "cBreakerLabel") return; // dynamic labels handled in render
      n.textContent = t(k);
    });
    document.querySelectorAll("[data-i18n-ph]").forEach((n) => {
      n.setAttribute("placeholder", t(n.getAttribute("data-i18n-ph")));
    });
    renderTrendButtonText();
  }

  let lastStatus = null;
  let trendDays = 7;
  let lastTrend = null;
  let currentFilter = "all";
  let currentPlan = null;
  let currentPlanQuery = null;
  let currentBatchId = null;
  let lastFinishedAt = null;
  let lastFocusBeforeOverlay = null;

  function renderTrendButtonText() {
    $("btnTrendToggle").textContent = trendDays === 7 ? t("last7") : t("last30");
  }

  function renderRiskBanners(st) {
    const box = $("riskBanners");
    clear(box);
    const banners = [];
    const zh = lang === "zh";
    if (!st.archiveSafety?.safe) {
      banners.push({
        level: "crit",
        text: zh
          ? `危险：外部归档目录位于 Magpie 配置目录或插件目录内（${st.archiveDir}），存在随卸载/清理一并删除的风险！自动动作已强制冻结。`
          : `DANGER: archiveDir is inside Magpie/plugin directory (${st.archiveDir}). Relocate immediately. Auto actions frozen.`,
      });
    }
    if (st.autoFrozen) {
      banners.push({
        level: "crit",
        text: zh
          ? `自动动作已冻结：${st.autoFrozenReason || "检测到异常消失突增或归档风险"}。归档数据完好保留。点击右侧按钮核对后可手动解冻。`
          : `Auto actions frozen: ${st.autoFrozenReason || "removal spike detected"}. Archive data is safe. Unfreeze after review.`,
        action: "unfreeze",
      });
    }
    if (st.contractDrift?.drift || st.contractDrift === true) {
      banners.push({
        level: "warn",
        text: zh
          ? "检测到 Magpie API 契约漂移：已暂停自动补回并保留游标，避免错误解析。请查看诊断包。"
          : "Magpie API contract drift detected. Auto-restore paused to prevent corruption.",
      });
    }
    if (st.lowDisk) {
      banners.push({
        level: "crit",
        text: zh
          ? `归档磁盘剩余空间不足（剩余 ${fmtBytes(st.diskFreeBytes)}），请清理磁盘或配置镜像目录到其他磁盘。`
          : `Low disk space on archive volume (${fmtBytes(st.diskFreeBytes)} free).`,
      });
    }
    if ((st.integrity?.quarantinedLines || 0) > 0) {
      banners.push({
        level: "warn",
        text: zh
          ? `隔离区提示：启动恢复时有 ${st.integrity.quarantinedLines} 行哈希不匹配或半截写入，已移入 quarantine/ 未丢失。`
          : `${st.integrity.quarantinedLines} journal lines quarantined (hash mismatch or partial write); isolated in quarantine/.`,
      });
    }
    if (st.connState === "degraded") {
      banners.push({
        level: "warn",
        text: zh
          ? "SSE 实时推送连续失败，已自动降级为稳定轮询模式，账本采集继续运行。"
          : "SSE connection failing repeatedly; degraded to stable polling mode.",
      });
    }
    if (st.lastError && !st.activeIndexReady) {
      banners.push({ level: "warn", text: (zh ? "网关错误：" : "Gateway error: ") + String(st.lastError).slice(0, 180) });
    }
    for (const b of banners) {
      const d = el("div", null, { className: `risk-banner ${b.level}` });
      d.appendChild(el("span", b.text));
      if (b.action === "unfreeze") {
        const btn = el("button", t("unfreeze"), { className: "btn btn-warn btn-xs", type: "button" });
        btn.addEventListener("click", doUnfreeze);
        d.appendChild(btn);
      }
      box.appendChild(d);
    }
  }

  function renderGuardrail(st) {
    const bar = $("guardrailBar");
    bar.classList.remove("danger", "warn");
    const arDot = $("grDotAutoRestore");
    arDot.className = "gr-dot " + (st.autoRestore && !st.autoFrozen && st.archiveSafety?.safe ? "ok" : "off");
    $("grLabelAutoRestore").textContent = `${t("grAutoRestore")}：${st.autoRestore ? t("on") : t("off")}`;

    const archDot = bar.querySelectorAll(".gr-dot")[1];
    const unsafe = !st.archiveSafety?.safe || st.autoFrozen;
    if (!st.archiveSafety?.safe) {
      archDot.className = "gr-dot bad";
      $("grLabelArchive").textContent = lang === "zh" ? "外部归档位置危险！" : "Archive location UNSAFE!";
    } else {
      archDot.className = "gr-dot ok";
      $("grLabelArchive").textContent = t("grArchiveIndependent");
    }
    bar.classList.toggle("danger", !st.archiveSafety?.safe || st.autoFrozen);
    bar.classList.toggle("warn", st.lowDisk || st.connState === "degraded");
    $("grLabelLastSync").textContent =
      (lang === "zh" ? "最近全量核对：" : "Last full reconcile: ") +
      (st.lastFullSyncAt ? `${fmtTime(st.lastFullSyncAt)}${st.lastFullSyncDurationSec != null ? ` (${st.lastFullSyncDurationSec}s)` : ""}` : (lang === "zh" ? "尚未完成" : "not yet"));
    const connMap = { live: "● live", polling: "◌ polling", degraded: "⚠ degraded", rebuilding: "↻ rebuilding", offline: "✕ offline" };
    $("grLabelConn").textContent = (lang === "zh" ? "连接状态机：" : "Conn state: ") + (connMap[st.connState] || st.connState || "—") + ` / SSE: ${st.sseState || "—"}`;
    $("btnUnfreeze").hidden = !st.autoFrozen;
    return unsafe;
  }

  function renderStatus(st) {
    lastStatus = st;
    const s = st.summary || {};
    $("kpiArchived").textContent = fmtInt(s.archivedTotal);
    $("kpiArchivedFoot").textContent = (lang === "zh" ? "隔离区坏行：" : "Quarantined lines: ") + (st.integrity?.quarantinedLines || 0);
    $("kpiInMagpie").textContent = st.activeIndexReady ? fmtInt(st.liveActiveRows) : (lang === "zh" ? "基线同步中…" : "Syncing…");
    $("kpiInMagpieFoot").textContent = st.activeIndexReady
      ? (lang === "zh" ? `归档中仍在账本：${fmtInt(st.archivedActiveInMagpie)}` : `Archived still live: ${fmtInt(st.archivedActiveInMagpie)}`)
      : (lang === "zh" ? "全量核对完成后精确显示" : "Shown after full reconcile");
    $("kpiRemoved").textContent = st.activeIndexReady ? fmtInt(s.removedFromMagpieKeptSafe) : "—";
    $("kpiRemovedFoot").textContent = `${fmtUSD(s.removedCostUSD)} · ${lang === "zh" ? "永不物理删除" : "never purged"}`;
    $("kpiRestored").textContent = fmtInt(s.restoredByGuard);
    $("kpiRestoredFoot").textContent = (lang === "zh" ? "本地已标记撤销：" : "Locally marked reverted: ") + fmtInt(s.revertedInArchiveCount);

    // Baseline progress banner
    if (!st.activeIndexReady) {
      $("baselineBanner").hidden = false;
      $("bannerTitle").textContent = lang === "zh" ? "正在全量抄录 Magpie 账本基线…" : "Establishing full baseline from Magpie…";
      $("bannerMeta").textContent = `connState=${st.connState} · SSE=${st.sseState}`;
      const sp = st.syncProgress || {};
      const pages = Number(sp.pages || 0);
      $("bannerBar").value = Math.min(95, pages > 0 ? Math.min(95, 10 + pages * 0.5) : 20);
      $("bannerDesc").textContent = lang === "zh"
        ? `游标分页拉取中（已完成 ${pages} 页，累计读取 ${fmtInt(sp.rows)} 行）。基线就绪前补回功能自动锁定，防止未判重误补。`
        : `Cursor pagination in progress (${pages} pages, ${fmtInt(sp.rows)} rows read). Restore is locked until baseline completes.`;
    } else {
      $("baselineBanner").hidden = true;
    }

    // Origin table
    const tb = $("originTbody");
    clear(tb);
    const order = ["gateway", "session", "reported", "other"];
    const keys = [...order.filter((k) => s.byOrigin && s.byOrigin[k]), ...Object.keys(s.byOrigin || {}).filter((k) => !order.includes(k))];
    for (const k of keys) {
      const b = s.byOrigin[k];
      const tr = el("tr");
      tr.appendChild(el("td", k));
      tr.appendChild(el("td", fmtInt(b.count), { className: "num" }));
      tr.appendChild(el("td", fmtUSD(b.cost), { className: "num" }));
      tr.appendChild(el("td", fmtInt(b.tokens), { className: "num" }));
      tr.appendChild(el("td", st.activeIndexReady ? `${fmtInt(b.removed)} (${fmtUSD(b.removedCost)})` : "—", { className: "num" }));
      tr.appendChild(el("td", fmtInt(b.restored), { className: "num" }));
      tb.appendChild(tr);
    }

    // Dual summary card
    const dbox = $("dualSummary");
    clear(dbox);
    const dual = s.dual || {};
    dbox.appendChild(kvRow(lang === "zh" ? "纯原生口径（不含插件补回）" : "Pure native (no plugin restores)", `${fmtInt(dual.nativeOnlyRows)} 行 · ${fmtUSD(dual.nativeOnlyCostUSD)}`));
    dbox.appendChild(kvRow(lang === "zh" ? "含有效补回口径（推荐对账）" : "With active restores (recommended)", `${fmtInt(dual.withRestoredRows)} 行 · ${fmtUSD(dual.withRestoredTotalCostUSD)}`));
    dbox.appendChild(kvRow(lang === "zh" ? "已本地逻辑撤销" : "Locally reverted in archive", `${fmtInt(s.revertedInArchiveCount)} 行 · ${fmtUSD(s.revertedInArchiveCostUSD)}`));
    dbox.appendChild(kvRow(lang === "zh" ? "拒绝/失败账本独立统计" : "Rejected / failed rows tracked", `${fmtInt(s.rejectedSummary?.rows)} 行 · ${fmtUSD(s.rejectedSummary?.costUSD)}`));
    $("archiveDirText").textContent = st.archiveDir || "—";
    $("lastFullText").textContent = st.cursorResetCount ? (lang === "zh" ? `游标重建 ${st.cursorResetCount} 次` : `${st.cursorResetCount} cursor resets`) : "";
    $("integrityText").textContent = `schema v${st.integrity?.schemaVersion || 2} · WAL applied ${fmtInt(st.integrity?.journalLinesApplied)} · clockJumps ${st.clockJumps || 0}`;

    $("indexReadyPill").textContent = st.activeIndexReady ? (lang === "zh" ? "判重索引已就绪" : "Dedup index ready") : (lang === "zh" ? "基线未完成 · 禁止补回" : "Baseline not ready");
    $("indexReadyPill").className = st.activeIndexReady ? "pill ok" : "pill warn";

    // Settings controls — only write values when not focused so typing is never clobbered
    const setValIfIdle = (id, val) => {
      const node = $(id);
      if (document.activeElement !== node) node.value = val ?? "";
    };
    const setChkIfIdle = (id, val) => {
      const node = $(id);
      if (document.activeElement !== node) node.checked = Boolean(val);
    };
    const cfg = st.settings || {};
    setChkIfIdle("chkAutoRestore", st.autoRestore);
    setChkIfIdle("chkUseSSE", cfg.useSSE !== false);
    setValIfIdle("selFpPolicy", cfg.fingerprintPolicy || (cfg.strictFingerprint === false ? "off" : "strict"));
    setValIfIdle("inpDelaySession", cfg.restoreDelaySeconds ?? 120);
    setValIfIdle("inpDelayGateway", cfg.settleGatewaySeconds ?? 300);
    setValIfIdle("inpDelayReported", cfg.settleReportedSeconds ?? 300);
    setValIfIdle("inpBreaker", cfg.amountBreakerUSD ?? 50);
    setValIfIdle("inpPollSec", cfg.pollSeconds ?? 10);
    setValIfIdle("inpMirrors", Array.isArray(cfg.mirrorDirs) ? cfg.mirrorDirs.join("\n") : "");

    renderGuardrail(st);
    renderRiskBanners(st);

    // Restore job progress + last report
    renderRestoreJob(st);

    // Metrics mini-KV (refreshed from status + metrics endpoint)
    renderMetricsKv(st);
  }

  function renderMetricsKv(st) {
    const box = $("metricsKv");
    clear(box);
    const m = st.metrics || null;
    const rows = [
      [lang === "zh" ? "归档总量 / 已消失保全" : "Archived / removed-kept", `${fmtInt(st.summary?.archivedTotal)} / ${st.activeIndexReady ? fmtInt(st.summary?.removedFromMagpieKeptSafe) : "—"}`],
      [lang === "zh" ? "待补回候选（上次预览）" : "Candidates (last preview)", st.lastPreviewCandidates != null ? fmtInt(st.lastPreviewCandidates) : "—"],
      ["游标健康 cursorHealthy", st.cursorHealthy ? "OK" : (lang === "zh" ? "异常/未就绪" : "not ready")],
      ["SSE reconnects / poll errors", `${m ? m.sseReconnects : "—"} / ${st.consecutivePollErrors || 0}`],
      ["quarantine / disk free", `${st.integrity?.quarantinedLines || 0} 行 / ${fmtBytes(st.diskFreeBytes)}`],
      ["archive safety / frozen", `${st.archiveSafety?.safe ? "safe" : "UNSAFE"} / ${st.autoFrozen ? "FROZEN" : "normal"}`],
    ];
    for (const [k, v] of rows) box.appendChild(kvRow(k, v));
  }

  let lastReportRenderedKey = null;
  function renderRestoreJob(st) {
    const job = st.restoreJob || {};
    const running = Boolean(job.running);
    $("jobProgressWrap").hidden = !running;
    if (running) {
      const pct = job.total ? Math.min(100, Math.round((job.done || 0) * 100 / job.total)) : 0;
      $("jobProgressBar").value = pct;
      $("jobProgressText").textContent = `${fmtInt(job.done || 0)} / ${fmtInt(job.total || 0)} (${pct}%) · 接受 ${job.accepted || 0} · 幂等跳过 ${job.skipped || 0} · 失败 ${job.failed || 0}`;
      $("btnOpenConfirm").disabled = true;
    } else {
      $("btnOpenConfirm").disabled = !currentPlan || currentPlan.candidates === 0 || !st.activeIndexReady;
    }

    const rep = st.lastRestoreReport;
    if (!rep) return;
    const key = `${rep.batchId || ""}|${rep.finishedAt || rep.startedAt || ""}`;
    if (key === lastReportRenderedKey && !job.running) return;
    lastReportRenderedKey = key;
    const box = $("lastReportBox");
    clear(box);
    box.hidden = false;
    const head = el("div", lang === "zh"
      ? `上次补回回执 · batchId=${rep.batchId || "—"} · ${fmtTime(rep.finishedAt || rep.startedAt)}${rep.idempotentReplay ? "（幂等重放，零重复发送）" : ""}`
      : `Last restore receipt · batchId=${rep.batchId || "—"} · ${fmtTime(rep.finishedAt || rep.startedAt)}`);
    head.style.fontWeight = "600";
    head.style.marginBottom = "6px";
    box.appendChild(head);
    box.appendChild(kvRow(lang === "zh" ? "成功写入 / 失败 / Magpie 幂等跳过" : "Accepted / failed / skipped by Magpie", `${fmtInt(rep.accepted ?? 0)} / ${fmtInt(rep.failed ?? 0)} / ${fmtInt(rep.skippedByMagpieIdempotency ?? rep.skipped ?? 0)}`));
    box.appendChild(kvRow(lang === "zh" ? "成功补回金额" : "Restored cost", fmtUSD(rep.restoredCostUSD ?? 0)));
    if (rep.durationMs !== undefined) box.appendChild(kvRow(lang === "zh" ? "耗时" : "Duration", `${(Number(rep.durationMs) / 1000).toFixed(2)} s`));
    if (rep.httpStatusCounts) box.appendChild(kvRow("HTTP 状态分布", JSON.stringify(rep.httpStatusCounts)));
    if (rep.errorCategories) {
      for (const [cat, info] of Object.entries(rep.errorCategories)) {
        if (!info || !info.count) continue;
        const detail = typeof info === "object" ? `${info.count} 次 → ${info.advice || ""}` : String(info);
        box.appendChild(kvRow(lang === "zh" ? `错误类别：${cat}` : `Error ${cat}`, detail));
      }
    }
    if (st.lastRestoreReport) $("kpiRestored").title = JSON.stringify(rep).slice(0, 2000);
  }

  async function loadTrends() {
    const r = await api(`/api/trends?days=${trendDays}`);
    if (!r.ok) return;
    lastTrend = r.data;
    const bar = $("trendBars");
    const sum = $("trendSummary");
    clear(bar);
    clear(sum);
    const tot = r.data.totals || { added: 0, removed: 0 };
    sum.appendChild(el("span", `${lang === "zh" ? "窗口内新增归档" : "Newly archived"}: ${fmtInt(tot.added)}`, { className: "pill ok" }));
    sum.appendChild(el("span", `${lang === "zh" ? "窗口内消失" : "Gone from Magpie"}: ${fmtInt(tot.removed)}`, { className: "pill bad" }));
    const maxVal = Math.max(1, ...r.data.points.map((p) => Math.max(p.added, p.removed)));
    for (const p of r.data.points) {
      const col = el("div", null, { className: "spark-col", title: `${p.date}\n新增 archived: ${p.added}\n消失 removed: ${p.removed}` });
      const a = el("div", null, { className: "spark-a" });
      a.style.height = `${Math.max(2, Math.round((p.added / maxVal) * 86))}px`;
      const rv = el("div", null, { className: "spark-r" });
      rv.style.height = p.removed > 0 ? `${Math.max(2, Math.round((p.removed / maxVal) * 86))}px` : "0px";
      col.appendChild(a);
      col.appendChild(rv);
      bar.appendChild(col);
    }
    $("trendNote").textContent = lang === "zh"
      ? "蓝柱 = 首次归档写入量（左） · 红柱 = 从 Magpie 消失量（右）。出现尖峰红柱代表某批 Agent 会话被删除/卸载。"
      : "Blue = first archived per day · Red = disappeared from Magpie per day.";
  }

  function renderFunnel(plan) {
    currentPlan = plan;
    currentPlanQuery = readScopeQuery();
    const wrap = $("funnelWrap");
    wrap.hidden = false;
    const bars = $("funnelBars");
    clear(bars);
    const funnel = plan.funnel || [];
    const maxCount = Math.max(1, plan.checked || 0, ...funnel.map((f) => f.count || 0));
    for (const f of funnel) {
      const row = el("div", null, { className: "funnel-row" });
      const label = el("div", null, {});
      label.appendChild(el("div", lang === "zh" ? f.zh || f.key : (f.en || f.key), { style: "font-weight:600" }));
      label.appendChild(el("div", `${lang === "zh" ? "本层剔除" : "Filtered out"} ${fmtInt(f.filteredCount)} 行 (${fmtUSD(f.filteredCostUSD || 0)})`, { className: "muted small" }));
      const track = el("div", null, { className: "funnel-track" });
      const fill = el("div", null, { className: "funnel-fill" });
      const isLast = f.key === "candidates";
      fill.style.width = `${Math.max(f.count > 0 ? 1.5 : 0, Math.round(((f.count || 0) / maxCount) * 100))}%`;
      track.appendChild(fill);
      const stats = el("div", `${lang === "zh" ? "剩余" : "Remaining"} ${fmtInt(f.count)} · ${fmtUSD(f.remainingCostUSD || 0)}`, { className: "funnel-stats" });
      row.appendChild(label);
      row.appendChild(track);
      row.appendChild(stats);
      bars.appendChild(row);
    }

    const extra = $("funnelExtra");
    clear(extra);
    extra.appendChild(el("span", `${lang === "zh" ? "预估可补回" : "Candidates"}: ${fmtInt(plan.candidates)} 条`, { className: "pill ok" }));
    extra.appendChild(el("span", `${lang === "zh" ? "预估金额" : "Estimated cost"}: ${fmtUSD(plan.candidateCostUSD)}`, { className: "pill ok" }));
    extra.appendChild(el("span", `planHash: ${String(plan.planHash || "").slice(0, 14)}…`, { className: "pill" }));
    extra.appendChild(el("span", `${lang === "zh" ? "待审疑似重复(review)" : "Review pending"}: ${fmtInt(plan.skipped?.reviewPending || 0)}`, { className: "pill warn" }));
    extra.appendChild(el("span", `${lang === "zh" ? "冷却中跳过" : "Cooling skipped"}: ${fmtInt(plan.skipped?.settleDelay || 0)}`, { className: "pill" }));
    if (plan.amountBreaker?.triggered) {
      extra.appendChild(el("span", `${lang === "zh" ? "触发金额熔断阈值" : "Breaker triggered"} ($${plan.amountBreaker.thresholdUSD})`, { className: "pill bad" }));
    }

    // Skipped breakdown table text + review samples + cooling samples
    const extraBox = el("div", null, { className: "report-box" });
    extraBox.style.marginTop = "10px";
    const nonZero = Object.entries(plan.skipped || {}).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
    extraBox.appendChild(el("div", (lang === "zh" ? "非零剔除明细：" : "Non-zero skip breakdown: ") + nonZero.map(([k, v]) => `${k}=${fmtInt(v)}`).join(" · "), { className: "small" }));
    if (Array.isArray(plan.reviewSamples) && plan.reviewSamples.length) {
      extraBox.appendChild(el("h3", lang === "zh" ? `待审疑似重复样本（前 ${plan.reviewSamples.length} 条，绝不自动补回）` : `Review samples (${plan.reviewSamples.length})`));
      for (const s of plan.reviewSamples.slice(0, 15)) {
        extraBox.appendChild(el("div", `${fmtTime(s.t)} · ${s.model} · ${fmtUSD(s.cost)} · 置信度=${s.coverageScore}% (${s.coverageKind}) · ${s.id}`, { className: "small" }));
      }
    }
    if (Array.isArray(plan.coolingSamples) && plan.coolingSamples.length) {
      extraBox.appendChild(el("h3", lang === "zh" ? `冷却期倒计时样本（前 ${plan.coolingSamples.length} 条）` : `Cooling samples (${plan.coolingSamples.length})`));
      for (const s of plan.coolingSamples.slice(0, 10)) {
        extraBox.appendChild(el("div", `${fmtTime(s.t)} · ${s.model} · 剩余 ${s.remainingSeconds}s · 解锁于 ${fmtTime(s.unlockAt)}`, { className: "small" }));
      }
    }
    extra.appendChild(extraBox);

    $("previewMeta").textContent = `${lang === "zh" ? "预览生成于" : "Previewed at"} ${fmtTime(plan.computedAt || new Date().toISOString())}`;
    $("btnOpenConfirm").disabled = !plan.candidates || plan.candidates <= 0;
    $("btnOpenConfirm").textContent = `${t("btnConfirmRestore")} (${fmtInt(plan.candidates)} 条 / ${fmtUSD(plan.candidateCostUSD)})`;
  }

  function readScopeQuery() {
    const scope = $("selScope").value || "session";
    const from = $("inpDateFrom").value || "";
    const to = $("inpDateTo").value || "";
    const models = $("inpModels").value.split(",").map((s) => s.trim()).filter(Boolean);
    const limit = Number($("selLimit").value) || 50000;
    const params = new URLSearchParams({ scope, limit: String(limit) });
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    if (models.length) params.set("models", models.join(","));
    return { scope, dateFrom: from || null, dateTo: to || null, models: models.length ? models : null, limit, params: params.toString() };
  }

  async function runPreview() {
    $("btnPreview").disabled = true;
    $("btnPreview").textContent = lang === "zh" ? "正在计算判重漏斗…" : "Computing…";
    try {
      const q = readScopeQuery();
      const r = await api(`/api/restore-preview?${q.params}`);
      if (!r.ok) throw new Error(r.data?.error || `HTTP ${r.status}`);
      renderFunnel(r.data.plan);
      $("lastReportBox").hidden = false;
      if (!currentPlan.candidates) {
        toast(lang === "zh" ? "漏斗过滤后当前无可补回候选（已防重复补回）" : "No candidates after dedup filters.", false);
      }
    } catch (e) {
      toast(String(e.message || e), true);
    } finally {
      $("btnPreview").disabled = false;
      $("btnPreview").textContent = t("btnPreview");
    }
  }

  function openOverlay(backdropEl, initialFocusEl) {
    lastFocusBeforeOverlay = document.activeElement;
    backdropEl.hidden = false;
    setTimeout(() => initialFocusEl?.focus(), 20);
  }
  function closeOverlays() {
    $("confirmBackdrop").hidden = true;
    $("detailDrawer").hidden = true;
    $("drawerBackdrop").hidden = true;
    if (lastFocusBeforeOverlay && typeof lastFocusBeforeOverlay.focus === "function") {
      try { lastFocusBeforeOverlay.focus(); } catch {}
    }
  }

  function openConfirmModal() {
    if (!currentPlan || !currentPlan.candidates) return;
    currentBatchId = (crypto.randomUUID ? crypto.randomUUID() : `b_${Date.now()}_${Math.random().toString(16).slice(2)}`);
    const needCode = renderConfirmSummary();
    $("inpConfirmCode").value = "";
    openOverlay($("confirmBackdrop"), needCode ? $("inpConfirmCode") : $("btnDoRestore"));
  }

  function renderConfirmSummary() {
    if (!currentPlan) return;
    const box = $("confirmSummary");
    clear(box);
    const q = currentPlanQuery || readScopeQuery();
    box.appendChild(kvRow(lang === "zh" ? "补回范围 / 上限" : "Scope / limit", `${q.scope} / ${q.limit}`));
    if (q.dateFrom || q.dateTo) box.appendChild(kvRow(lang === "zh" ? "日期区间" : "Date range", `${q.dateFrom || "…"} ~ ${q.dateTo || "…"}`));
    if (q.models) box.appendChild(kvRow(lang === "zh" ? "模型白名单" : "Models", q.models.join(", ")));
    box.appendChild(kvRow(lang === "zh" ? "本次候选条数" : "Candidates", `${fmtInt(currentPlan.candidates)} 条`));
    box.appendChild(kvRow(lang === "zh" ? "预估补回金额" : "Estimated cost", fmtUSD(currentPlan.candidateCostUSD)));
    box.appendChild(kvRow(lang === "zh" ? "金额熔断阈值" : "Circuit breaker threshold", `$${lastStatus?.settings?.amountBreakerUSD ?? 50}`));
    box.appendChild(kvRow("Idempotency-Key (batchId)", currentBatchId.slice(0, 18) + "…"));

    const needCode = Boolean(currentPlan.amountBreaker?.triggered) || Number(currentPlan.candidateCostUSD || 0) > Number(lastStatus?.settings?.amountBreakerUSD ?? 50);
    $("confirmCodeRow").hidden = !needCode;
    if (needCode) {
      const code = String(currentPlan.amountBreaker?.confirmCode || Math.round(currentPlan.candidateCostUSD));
      $("confirmCodeRow").querySelector("label").textContent = `${t("cBreakerLabel")} ${code}`;
    }
    return needCode;
  }

  async function executeRestore() {
    if (!currentPlan) return;
    const q = currentPlanQuery || readScopeQuery();
    $("btnDoRestore").disabled = true;
    try {
      const payload = {
        confirm: true,
        scope: q.scope,
        dateFrom: q.dateFrom,
        dateTo: q.dateTo,
        models: q.models,
        limit: q.limit,
        planHash: currentPlan.planHash,
        batchId: currentBatchId,
        confirmCode: $("confirmCodeRow").hidden ? undefined : $("inpConfirmCode").value.trim(),
      };
      const r = await api("/api/restore", { method: "POST", body: payload });
      if (!r.ok) {
        if (r.data?.code === "plan_changed") {
          closeOverlays();
          toast(lang === "zh" ? "账本在预览后发生了变更（TOCTOU 保护），已自动重新生成预览，请再次核对。" : "Ledger changed since preview (TOCTOU protection). Refreshed preview — please review.", true);
          await runPreview();
          return;
        }
        if (r.data?.code === "amount_breaker") {
          $("confirmCodeRow").hidden = false;
          const code = r.data.confirmCode || Math.round(r.data.hintUSD || currentPlan.candidateCostUSD || 0);
          $("confirmCodeRow").querySelector("label").textContent = `${t("cBreakerLabel")} ${code}`;
          $("inpConfirmCode").value = "";
          $("inpConfirmCode").focus();
          toast(r.data.error || "金额超过熔断阈值，请输入确认码。", true);
          return;
        }
        throw new Error(r.data?.error || `HTTP ${r.status}`);
      }
      closeOverlays();
      lastFinishedAt = lastStatus?.lastRestoreReport?.finishedAt || null;
      toast(lang === "zh" ? `补回任务已启动（202 Accepted），batchId=${r.data.batchId || currentBatchId}` : "Restore job started in background (202 Accepted).");
      await refreshStatus();
      startJobPolling();
    } catch (e) {
      toast(String(e.message || e), true);
    } finally {
      $("btnDoRestore").disabled = false;
    }
  }

  let jobPollTimer = null;
  function startJobPolling() {
    if (jobPollTimer) return;
    jobPollTimer = setInterval(async () => {
      const r = await api("/api/status").catch(() => null);
      if (!r || !r.ok) return;
      renderStatus(r.data);
      const running = Boolean(r.data.restoreJob?.running);
      const finishedAt = r.data.lastRestoreReport?.finishedAt || null;
      if (!running && (finishedAt !== lastFinishedAt || lastFinishedAt !== null)) {
        clearInterval(jobPollTimer);
        jobPollTimer = null;
        const rep = r.data.lastRestoreReport || {};
        toast(lang === "zh" ? `补回完成：成功写入 ${fmtInt(rep.accepted || 0)} 条，失败 ${fmtInt(rep.failed || 0)} 条。` : `Restore finished: ${rep.accepted || 0} accepted.`);
        await Promise.all([loadRecords(), loadTrends()]);
      }
    }, 1500);
  }

  async function loadRecords() {
    const q = $("inpSearch").value.trim();
    const params = new URLSearchParams({ filter: currentFilter, limit: "50" });
    if (q) params.set("q", q);
    const r = await api(`/api/records?${params.toString()}`);
    const tb = $("recordsTbody");
    clear(tb);
    if (!r.ok) {
      $("recordsCountText").textContent = r.data?.error || `HTTP ${r.status}`;
      return;
    }
    const items = r.data.items || [];
    $("recordsCountText").textContent = `${lang === "zh" ? "显示前" : "Showing"} ${items.length} ${lang === "zh" ? "条（按时间倒序，点击行查看详情）" : "rows (newest first)"}`;
    for (const it of items) {
      const tr = el("tr", null, { tabindex: "0", role: "button", style: "cursor:pointer" });
      tr.appendChild(el("td", fmtTime(it.t)));
      const md = el("td");
      md.appendChild(el("div", it.model || "(unknown)"));
      md.appendChild(el("div", `${it.origin} · ${it.agent || ""}`, { className: "muted small" }));
      tr.appendChild(md);
      tr.appendChild(el("td", `${fmtInt(it.in)} / ${fmtInt(it.out)}`, { className: "num" }));
      tr.appendChild(el("td", Number(it.cost || 0).toFixed(6), { className: "num" }));

      const stateTd = el("td");
      const badges = [];
      if (it.inMagpieNow === false || (it.removed && it.inMagpieNow !== true)) badges.push(["removed", lang === "zh" ? "已消失" : "Gone"]);
      else if (it.inMagpieNow === true) badges.push(["ok", lang === "zh" ? "在账本" : "Live"]);
      if (it.restoredAt) badges.push([it.revertedInArchive ? "warn" : "ok", it.revertedInArchive ? "已补·本地撤销" : "已补回"]);
      if (it.cooling) badges.push(["warn", `冷却 ${it.cooldownRemainingSeconds}s`]);
      if (!badges.length) badges.push(["", "已归档"]);
      for (const [cls, txt] of badges) {
        const p = el("span", txt, { className: `pill ${cls}`, style: "margin-right:4px" });
        stateTd.appendChild(p);
      }
      tr.appendChild(stateTd);

      const actTd = el("td");
      const btn = el("button", t("details"), { type: "button", className: "btn btn-ghost btn-xs" });
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        openDetail(it.id);
      });
      actTd.appendChild(btn);
      tr.appendChild(actTd);

      tr.addEventListener("click", () => openDetail(it.id));
      tr.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          openDetail(it.id);
        }
      });
      tb.appendChild(tr);
    }
    if (!items.length) {
      const tr = el("tr");
      const td = el("td", lang === "zh" ? "当前筛选条件下暂无记录。" : "No records for this filter.");
      td.colSpan = 6;
      td.style.textAlign = "center";
      td.style.color = "var(--muted)";
      tr.appendChild(td);
      tb.appendChild(tr);
    }
  }

  let currentDetailId = null;
  async function openDetail(id) {
    currentDetailId = id;
    $("drawerTitle").textContent = `${t("detailTitle")} · ${id}`;
    const body = $("drawerBody");
    clear(body);
    body.appendChild(el("p", lang === "zh" ? "加载中…" : "Loading…", { className: "muted" }));
    openOverlay($("detailDrawer"), $("btnCloseDrawer"));
    // Also show backdrop behind drawer (z-index ordering: drawer 130 > backdrop 120)
    $("drawerBackdrop").hidden = false;

    const r = await api(`/api/records/detail?id=${encodeURIComponent(id)}`);
    clear(body);
    if (!r.ok || !r.data.entry) {
      body.appendChild(el("p", r.data?.error || "Record not found", { className: "warn-text" }));
      return;
    }
    const e = r.data.entry;
    const kv = el("div", null, { className: "kv-table" });
    kv.appendChild(kvRow(lang === "zh" ? "首次归档时间" : "First archived at", fmtTime(e.firstSeenAt)));
    kv.appendChild(kvRow(lang === "zh" ? "最近见到时间" : "Last seen at", fmtTime(e.lastSeenAt)));
    kv.appendChild(kvRow("removedAt", e.removedAt ? fmtTime(e.removedAt) : "—"));
    kv.appendChild(kvRow(lang === "zh" ? "当前仍在 Magpie" : "Currently in Magpie", r.data.inMagpieNow === null ? "—" : r.data.inMagpieNow ? t("yes") : t("no")));
    kv.appendChild(kvRow("seq / schemaVersion", `${e.seq ?? "—"} / v${e.schemaVersion || 1}`));
    kv.appendChild(kvRow(lang === "zh" ? "指纹哈希 (SHA-256)" : "Fingerprint hash", (r.data.fingerprintHash || "—").slice(0, 32) + "…"));
    kv.appendChild(kvRow(lang === "zh" ? "与现存行匹配置信度" : "Best coverage match", `${r.data.coverage?.score ?? "—"}% (${r.data.coverage?.kind || "—"})`));
    if (e.restoredAt) {
      kv.appendChild(kvRow(lang === "zh" ? "补回时间与目标 rid" : "Restored at / target rid", `${fmtTime(e.restoredAt)} · ${e.restoredRid || "—"}`));
      kv.appendChild(kvRow(lang === "zh" ? "归档逻辑撤销状态" : "Reverted in archive flag", e.revertedInArchive ? "true（不计入含补回口径）" : "false"));
    }
    body.appendChild(kv);

    const btnRow = el("div", null, { className: "row-btns" });
    btnRow.appendChild(el("span", lang === "zh" ? "仅在本地归档视图标记撤销（不触碰 Magpie 数据）：" : "Logical revert (archive view only; Magpie rows untouched):"));
    const revBtn = el("button", e.revertedInArchive ? (lang === "zh" ? "取消撤销标记" : "Unmark reverted") : (lang === "zh" ? "标记为逻辑撤销" : "Mark reverted in archive"), { type: "button", className: e.revertedInArchive ? "btn btn-ghost btn-sm" : "btn btn-warn btn-sm" });
    revBtn.addEventListener("click", async () => {
      const next = !e.revertedInArchive;
      if (!window.confirm(lang === "zh"
        ? `确认${next ? "标记" : "取消标记"}该条为「本地逻辑撤销」？此操作只改变本地统计口径，不会删除或修改 Magpie 中的记录。`
        : "Confirm toggling logical revert flag in archive view only (Magpie untouched)?")) return;
      const res = await api("/api/revert-mark", { method: "POST", body: { confirm: true, ids: [currentDetailId], reverted: next } });
      if (res.ok) {
        toast(next ? (lang === "zh" ? "已标记逻辑撤销" : "Marked reverted") : (lang === "zh" ? "已取消撤销标记" : "Reverted flag cleared"));
        await openDetail(currentDetailId);
        await refreshStatus();
        await loadRecords();
      } else {
        toast(res.data?.error || "Failed", true);
      }
    });
    btnRow.appendChild(revBtn);
    body.appendChild(btnRow);

    body.appendChild(el("h3", lang === "zh" ? "原始账本字段（已剥离敏感鉴权与 Prompt）" : "Sanitized archived row JSON"));
    body.appendChild(el("pre", JSON.stringify(e.row, null, 2), { className: "json-view" }));
    body.appendChild(el("h3", "Entry metadata JSON"));
    const metaCopy = { ...e, row: "(omitted, see above)" };
    body.appendChild(el("pre", JSON.stringify(metaCopy, null, 2), { className: "json-view" }));
  }

  async function doUnfreeze() {
    const r = await api("/api/unfreeze", { method: "POST", body: { confirm: true } });
    if (r.ok) {
      toast(lang === "zh" ? "已解除自动动作冻结（归档安全仍会持续监控）。" : "Auto-freeze cleared.");
      await refreshStatus();
    } else {
      toast(r.data?.error || "Unfreeze failed", true);
    }
  }

  async function refreshStatus() {
    try {
      const r = await api("/api/status");
      if (!r.ok) {
        toast((lang === "zh" ? "状态拉取失败（HTTP " : "Status fetch failed (HTTP ") + r.status + ")", true);
        return null;
      }
      const data = r.data;
      const mr = await api("/api/metrics").catch(() => null);
      if (mr && mr.ok && mr.data.metrics) data.metrics = mr.data.metrics;
      renderStatus(data);
      return data;
    } catch (e) {
      $("grLabelConn").textContent = lang === "zh" ? "状态机：offline（本机服务未响应）" : "Conn state: offline";
      return null;
    }
  }

  async function saveSettings() {
    const policy = $("selFpPolicy").value;
    const mirrorDirs = $("inpMirrors").value.split("\n").map((s) => s.trim()).filter(Boolean);
    const payload = {
      autoRestore: $("chkAutoRestore").checked,
      useSSE: $("chkUseSSE").checked,
      fingerprintPolicy: policy,
      strictFingerprint: policy === "strict",
      restoreDelaySeconds: Number($("inpDelaySession").value),
      settleGatewaySeconds: Number($("inpDelayGateway").value),
      settleReportedSeconds: Number($("inpDelayReported").value),
      amountBreakerUSD: Number($("inpBreaker").value),
      pollSeconds: Number($("inpPollSec").value),
      mirrorDirs,
    };
    const r = await api("/api/settings", { method: "POST", body: payload });
    if (r.ok) {
      toast(lang === "zh" ? "设置已保存并持久化到外部归档目录。" : "Settings saved.");
      await refreshStatus();
    } else {
      toast(r.data?.error || "Save settings failed", true);
    }
  }

  async function doExport(options, label) {
    toast(`${label} · ${lang === "zh" ? "流式导出中，请稍候…" : "Streaming export in progress…"}`);
    const r = await api("/api/export", { method: "POST", body: { options } });
    if (r.ok) {
      const files = r.data.files || [];
      toast(`${lang === "zh" ? "导出完成：" : "Export complete: "} ${files.length} 个分组，共 ${fmtInt(r.data.count)} 条归档。`);
      await refreshExports();
      $("exportsWrap").hidden = false;
    } else {
      toast(r.data?.error || "Export failed", true);
    }
  }

  async function refreshExports() {
    const r = await api("/api/exports");
    const tb = $("exportsTbody");
    clear(tb);
    if (!r.ok) return;
    const files = r.data.files || [];
    $("exportsWrap").hidden = false;
    if (!files.length) {
      const tr = el("tr");
      const td = el("td", lang === "zh" ? "尚未生成导出文件，点击上方导出按钮生成。" : "No exports generated yet.");
      td.colSpan = 5;
      tr.appendChild(td);
      tb.appendChild(tr);
      return;
    }
    for (const f of files) {
      const tr = el("tr");
      tr.appendChild(el("td", f.name));
      tr.appendChild(el("td", fmtBytes(f.bytes), { className: "num" }));
      tr.appendChild(el("td", fmtTime(f.mtime)));
      const v = el("td");
      v.appendChild(el("span", f.verified === true ? t("okVerified") : f.verified === false ? t("mismatch") : t("unlisted"), { className: `pill ${f.verified === true ? "ok" : f.verified === false ? "bad" : ""}`, title: f.sha256 || "" }));
      tr.appendChild(v);
      const act = el("td");
      const b = el("button", t("download"), { type: "button", className: "btn btn-ghost btn-xs" });
      b.addEventListener("click", () => downloadAuth(`/api/export-download?name=${encodeURIComponent(f.name)}`, f.name).catch((e) => toast(e.message, true)));
      act.appendChild(b);
      tr.appendChild(act);
      tb.appendChild(tr);
    }
  }

  async function buildBundle(kind, btn) {
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = lang === "zh" ? "正在打包并计算哈希…" : "Packaging…";
    try {
      const body = kind === "audit" ? { kind, month: new Date().toISOString().slice(0, 7) } : { kind };
      const r = await api("/api/bundle", { method: "POST", body });
      if (!r.ok) throw new Error(r.data?.error || `HTTP ${r.status}`);
      const box = $("bundleResult");
      clear(box);
      box.hidden = false;
      const name = r.data.basename || String(r.data.file || "").split(/[\\/]/).pop();
      box.appendChild(el("div", `${lang === "zh" ? "已生成" : "Created"}: ${name} (${fmtBytes(r.data.bytes)})`, { style: "font-weight:600" }));
      box.appendChild(el("div", `SHA-256: ${r.data.sha256}`, { className: "small", style: "font-family:monospace;margin:6px 0" }));
      const row = el("div", null, { className: "row-btns" });
      const dl = el("button", `${t("download")} ${name}`, { type: "button", className: "btn btn-primary btn-xs" });
      dl.addEventListener("click", () => downloadAuth(`/api/bundle-download?name=${encodeURIComponent(name)}`, name).catch((e) => toast(e.message, true)));
      const cp = el("button", lang === "zh" ? "复制 SHA-256" : "Copy SHA-256", { type: "button", className: "btn btn-ghost btn-xs" });
      cp.addEventListener("click", () => copyText(r.data.sha256, "SHA-256 copied"));
      row.appendChild(dl);
      row.appendChild(cp);
      box.appendChild(row);
      toast(lang === "zh" ? "凭证包生成成功，可点击下载到本地。" : "Bundle ready to download.");
    } catch (e) {
      toast(String(e.message || e), true);
    } finally {
      btn.disabled = false;
      btn.textContent = origText;
    }
  }

  async function loadReconcileMatrix() {
    const box = $("reconcileBox");
    clear(box);
    box.appendChild(el("p", lang === "zh" ? "正在聚合跨源矩阵（18 万行约需 0.3 秒）…" : "Aggregating cross-source matrix…", { className: "muted small" }));
    const r = await api("/api/reconcile");
    clear(box);
    if (!r.ok) {
      box.appendChild(el("p", r.data?.error || "Failed", { className: "warn-text" }));
      return;
    }
    const d = r.data;

    // Invariants & gap summary (exact fields from computeInvariants)
    const kv = el("div", null, { className: "kv-table" });
    const inv = d.invariants || {};
    kv.appendChild(kvRow("archivedCount / liveCount / removedCount", `${fmtInt(inv.archivedCount)} / ${inv.liveCount === null ? "—" : fmtInt(inv.liveCount)} / ${fmtInt(inv.removedCount)}`));
    kv.appendChild(kvRow("archivedCostUSD / liveCostUSD", `${fmtUSD(inv.archivedCostUSD)} / ${fmtUSD(inv.liveCostUSD)}`));
    kv.appendChild(kvRow(lang === "zh" ? "空洞检测（近 14 天疑似漏采窗口）" : "Gap detection (14d suspect windows)", `${(d.gaps?.suspectGaps || []).length} ${lang === "zh" ? "处（小时桶检查 " + (d.gaps?.bucketsChecked ?? 0) + " 个）" : "window(s)"}`));
    box.appendChild(kv);

    const align = d.alignment || {};
    box.appendChild(el("h3", lang === "zh" ? "跨源对齐矩阵（session / gateway / reported 覆盖组）" : "Cross-source alignment"));
    renderGenericTable(box, align.groups || {});

    box.appendChild(el("h3", lang === "zh" ? "按 Agent 对账四元组（活跃 / 已消失 / 已补回 / 待确认）" : "Per-agent quadruple (active / gone / restored / pending)"));
    renderGenericTable(box, d.byAgent || {});
  }

  function renderGenericTable(container, obj) {
    let rows = [];
    if (Array.isArray(obj)) rows = obj;
    else if (Array.isArray(obj.items)) rows = obj.items;
    else if (Array.isArray(obj.matrix)) rows = obj.matrix;
    else if (Array.isArray(obj.rows)) rows = obj.rows;
    else if (obj && typeof obj === "object") {
      rows = Object.entries(obj)
        .filter(([, v]) => v && typeof v === "object" && !Array.isArray(v))
        .map(([k, v]) => ({ key: k, ...v }));
      if (!rows.length) {
        // flat scalar summary object
        const kv = el("div", null, { className: "kv-table" });
        for (const [k, v] of Object.entries(obj)) {
          if (typeof v !== "object") kv.appendChild(kvRow(k, String(v)));
        }
        container.appendChild(kv);
        return;
      }
    }
    if (!rows.length) {
      container.appendChild(el("p", lang === "zh" ? "暂无样本。" : "No samples.", { className: "muted small" }));
      return;
    }
    const cols = [];
    for (const r of rows.slice(0, 30)) {
      for (const [k, v] of Object.entries(r)) {
        if (typeof v !== "object" && !cols.includes(k) && cols.length < 9) cols.push(k);
      }
    }
    if (!cols.length) return;
    const wrap = el("div", null, { className: "table-wrap" });
    const table = el("table");
    const thead = el("thead");
    const htr = el("tr");
    for (const c of cols) htr.appendChild(el("th", c));
    thead.appendChild(htr);
    table.appendChild(thead);
    const tbody = el("tbody");
    for (const r of rows.slice(0, 30)) {
      const tr = el("tr");
      for (const c of cols) {
        const v = r[c];
        tr.appendChild(el("td", typeof v === "number" ? fmtInt(v) : String(v ?? "")));
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    container.appendChild(wrap);
  }

  // Modal focus trap & global Esc (#80)
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      if (!$("confirmBackdrop").hidden || !$("detailDrawer").hidden) {
        ev.preventDefault();
        closeOverlays();
      }
      return;
    }
    if (ev.key === "Tab" && !$("confirmBackdrop").hidden) {
      const modal = $("confirmBackdrop").querySelector(".modal");
      const focusables = [...modal.querySelectorAll('button:not(:disabled), input:not([type="hidden"]):not([disabled]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])')]
        .filter((n) => n.offsetParent !== null);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (ev.shiftKey && document.activeElement === first) {
        ev.preventDefault();
        last.focus();
      } else if (!ev.shiftKey && document.activeElement === last) {
        ev.preventDefault();
        first.focus();
      }
    }
  });

  // Wire all buttons
  $("btnLang").addEventListener("click", () => {
    lang = lang === "zh" ? "en" : "zh";
    localStorageSafeSet("ug-lang", lang);
    applyI18n();
    if (lastStatus) renderStatus(lastStatus);
    if (currentPlan) renderFunnel(currentPlan);
    if (!$("confirmBackdrop").hidden) renderConfirmSummary();
    if (!$("detailDrawer").hidden && currentDetailId) openDetail(currentDetailId);
    loadRecords();
    loadTrends();
    if (lastStatus?.logs) renderLogs(lastStatus.logs);
  });
  $("btnRefresh").addEventListener("click", async () => {
    await Promise.all([refreshStatus(), loadTrends(), loadRecords(), refreshLogs()]);
  });
  $("btnUnfreeze").addEventListener("click", doUnfreeze);
  $("btnTrendToggle").addEventListener("click", () => {
    trendDays = trendDays === 7 ? 30 : 7;
    renderTrendButtonText();
    loadTrends();
  });
  $("btnCopyCmd").addEventListener("click", () => {
    const spec = "magpie-usage-guard";
    const cmd = [
      `# Magpie 插件生命周期排障（PowerShell 7+）`,
      `magpie plugin list --json`,
      `magpie plugin off ${spec}`,
      `magpie plugin on ${spec}`,
      `# 本机服务健康检查（需携带 service-token.json 中的 token）`,
      `$tok = (Get-Content "$env:USERPROFILE\\.config\\magpie\\service-token.json" | ConvertFrom-Json).token`,
      `Invoke-RestMethod -Headers @{ 'x-usage-guard-token' = $tok } http://127.0.0.1:${location.port || 3498}/api/status | ConvertTo-Json -Depth 5`,
    ].join("\n");
    copyText(cmd);
  });
  $("btnOpenStatusJson").addEventListener("click", async () => {
    const r = await api("/api/status");
    $("lastReportBox").hidden = false;
    clear($("lastReportBox"));
    $("lastReportBox").appendChild(el("pre", JSON.stringify(r.data, null, 2), { className: "json-view" }));
    $("lastReportBox").scrollIntoView({ behavior: "smooth", block: "nearest" });
  });
  $("btnPreview").addEventListener("click", runPreview);
  $("btnOpenConfirm").addEventListener("click", openConfirmModal);
  $("btnCancelModal").addEventListener("click", closeOverlays);
  $("btnDoRestore").addEventListener("click", executeRestore);
  $("confirmBackdrop").addEventListener("click", (ev) => {
    if (ev.target === $("confirmBackdrop")) closeOverlays();
  });
  $("btnCloseDrawer").addEventListener("click", closeOverlays);
  $("drawerBackdrop").addEventListener("click", closeOverlays);

  $("btnSaveSettings").addEventListener("click", saveSettings);
  $("btnMirrorNow").addEventListener("click", async () => {
    const dirs = $("inpMirrors").value.split("\n").map((s) => s.trim()).filter(Boolean);
    if (!dirs.length) {
      toast(lang === "zh" ? "请先填写次级镜像目录并保存设置。" : "Enter a mirror directory first.", true);
      return;
    }
    toast(lang === "zh" ? "正在同步镜像目录…" : "Syncing mirrors…");
    const r = await api("/api/mirror-sync", { method: "POST", body: { mirrorDirs: dirs } });
    if (r.ok) {
      const allOk = (r.data.results || []).every((x) => x.ok !== false);
      toast(allOk ? (lang === "zh" ? "镜像同步完成并通过校验。" : "Mirror sync complete.") : JSON.stringify(r.data.results).slice(0, 200), !allOk);
    } else {
      toast(r.data?.error || "Mirror sync failed", true);
    }
  });

  $("btnFullSync").addEventListener("click", async () => {
    const r = await api("/api/full-sync", { method: "POST", body: { confirm: true } });
    toast(r.ok ? (lang === "zh" ? "已触发后台全量对账（202），基线进度见顶部进度条。" : "Full reconcile started in background (202).") : (r.data?.error || "Failed"), !r.ok);
    setTimeout(refreshStatus, 800);
  });
  $("btnSyncNow").addEventListener("click", async () => {
    const r = await api("/api/sync-now", { method: "POST", body: {} });
    toast(r.ok ? (lang === "zh" ? "增量拉取完成。" : "Incremental sync done.") : (r.data?.error || "Sync failed"), !r.ok);
    await refreshStatus();
  });
  $("btnRotateToken").addEventListener("click", async () => {
    if (!window.confirm(lang === "zh" ? "确认轮换本机访问令牌？旧令牌立即失效，当前页面会自动切换到新令牌。" : "Rotate local service token? Old token becomes invalid immediately.")) return;
    const r = await api("/api/token/rotate", { method: "POST", body: { confirm: true } });
    if (r.ok && r.data.token) {
      serviceToken = r.data.token;
      toast(lang === "zh" ? "令牌已轮换并生效（已同步到当前页面）。" : "Token rotated and applied to this page.");
    } else {
      toast(r.data?.error || "Rotate failed", true);
    }
  });
  $("btnCopyMetrics").addEventListener("click", async () => {
    const r = await fetch("/metrics", { headers: { "x-usage-guard-token": serviceToken } });
    const txt = r.ok ? await r.text() : `HTTP ${r.status}`;
    copyText(txt, lang === "zh" ? "已复制 Prometheus /metrics 文本指标" : "Prometheus /metrics copied");
  });

  $("filterPills").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-filter]");
    if (!btn) return;
    currentFilter = btn.getAttribute("data-filter");
    $("filterPills").querySelectorAll("[data-filter]").forEach((n) => n.classList.toggle("active", n === btn));
    loadRecords();
  });
  $("btnSearch").addEventListener("click", loadRecords);
  $("inpSearch").addEventListener("keydown", (ev) => { if (ev.key === "Enter") loadRecords(); });

  $("btnExportMonthly").addEventListener("click", () => doExport({ granularity: "month" }, t("expMonthly")));
  $("btnExportDaily").addEventListener("click", () => doExport({ granularity: "day" }, t("expDaily")));
  $("btnExportRedact").addEventListener("click", () => doExport({ granularity: "month", redact: true }, t("expRedact")));
  $("btnExportNative").addEventListener("click", () => doExport({ granularity: "month", nativeOnly: true }, t("expNative")));
  $("btnCompressCold").addEventListener("click", async () => {
    toast(lang === "zh" ? "正在压缩 90 天前冷导出文件…" : "Compressing cold exports…");
    const r = await api("/api/compress-cold", { method: "POST", body: { olderThanDays: 90, removeOriginal: false } });
    toast(r.ok ? (lang === "zh" ? `压缩完成：${(r.data.compressed || r.data.results || []).length || "已处理"} 个文件（原文件默认保留）。` : "Cold compression complete.") : (r.data?.error || "Failed"), !r.ok);
    refreshExports();
  });
  $("btnListExports").addEventListener("click", refreshExports);
  document.querySelectorAll("[data-bundle]").forEach((b) => {
    b.addEventListener("click", () => buildBundle(b.getAttribute("data-bundle"), b));
  });
  $("btnReconcile").addEventListener("click", loadReconcileMatrix);

  async function refreshLogs() {
    const r = await api("/api/logs");
    if (r.ok) renderLogs(r.data.logs || []);
  }
  function renderLogs(logs) {
    const box = $("logsBox");
    clear(box);
    if (!logs.length) {
      box.textContent = lang === "zh" ? "暂无运行日志。" : "No logs yet.";
      return;
    }
    for (const l of logs.slice(-25).reverse()) {
      const { ts, level, event, ...rest } = l;
      const extra = Object.keys(rest).length ? " " + JSON.stringify(rest) : "";
      const line = el("div", `${String(ts || "").replace("T", " ").slice(0, 19)} [${String(level || "info").toUpperCase()}] ${event}${extra}`);
      if (level === "error") line.style.color = "var(--red)";
      else if (level === "warn") line.style.color = "var(--amber)";
      box.appendChild(line);
    }
  }

  // Boot sequence
  applyI18n();
  (async () => {
    await refreshStatus();
    await Promise.allSettled([loadTrends(), loadRecords(), refreshLogs(), refreshExports()]);
  })();

  // Polling loops: status every 5s, records every 15s, logs every 10s
  setInterval(() => { refreshStatus(); }, 5000);
  setInterval(() => { loadRecords(); loadTrends(); }, 15000);
  setInterval(() => { refreshLogs(); }, 10000);
})();

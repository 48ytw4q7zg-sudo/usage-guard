import { readFile, stat } from "node:fs/promises";
import fs from "node:fs";
import { join, resolve } from "node:path";
import os from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { httpJSON, openSSE } from "./transport.mjs";
import { writeJSONAtomic, readJSONSafe, SCHEMA_VERSION } from "./store.mjs";
import {
  rowOrigin,
  fpKey,
  origRequestId,
  buildLiveCoarseIndex,
  bestCoverageMatch,
  computePlanHash,
  buildFunnel,
  crossSourceAlignment,
  perAgentReport,
  detectSessionGaps,
  computeInvariants,
} from "./reconcile.mjs";
import { sha256Hex, sha256Short, localTzInfo } from "./crypto.mjs";
import { syncMirrors } from "./audit-bundle.mjs";

export { rowOrigin };

const nowISO = () => new Date().toISOString();
const clampInt = (v, min, max, fallback) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const VERSION = "0.2.0";

class CountMap {
  constructor() {
    this.m = new Map();
  }
  add(k) {
    if (!k) return;
    this.m.set(k, (this.m.get(k) || 0) + 1);
  }
  del(k) {
    if (!k) return;
    const n = this.m.get(k) || 0;
    if (n <= 1) this.m.delete(k);
    else this.m.set(k, n - 1);
  }
  has(k) {
    return this.m.has(k);
  }
  get size() {
    return this.m.size;
  }
}

/** Check archiveDir is outside agent dirs, Magpie config dir, and plugin source/install dirs (#38). */
export function checkArchiveLocationSafety(archiveDir, { pluginRoot = null } = {}) {
  const home = os.homedir();
  const abs = resolve(archiveDir).toLowerCase();
  const dangerous = [];
  const cfgHome = process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, "magpie") : join(home, ".config", "magpie");
  const candidates = [
    { path: cfgHome, label: "Magpie config directory (~/.config/magpie)" },
    { path: join(home, ".claude"), label: "Claude Code data directory (~/.claude)" },
    { path: join(home, ".codex"), label: "Codex data directory (~/.codex)" },
    { path: join(home, ".gemini"), label: "Gemini data directory (~/.gemini)" },
    { path: process.env.APPDATA ? join(process.env.APPDATA, "Claude") : "", label: "Claude Desktop data (%APPDATA%/Claude)" },
    { path: process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Claude") : "", label: "Claude Desktop local data (%LOCALAPPDATA%/Claude)" },
  ];
  if (pluginRoot) candidates.push({ path: pluginRoot, label: "Plugin source/install directory" });
  const reasons = [];
  for (const c of candidates) {
    if (!c.path) continue;
    const cp = resolve(c.path).toLowerCase();
    if (abs === cp || abs.startsWith(cp.endsWith("\\") || cp.endsWith("/") ? cp : cp + "\\") || abs.startsWith(cp + "/")) {
      reasons.push(`${archiveDir} is inside ${c.label}`);
    }
  }
  return { safe: reasons.length === 0, archiveDir, reasons };
}

export function mapErrorAdvice(status, code = "", msg = "") {
  if (code === "confirm_required") return { zh: "补回请求缺少 confirm:true。请在预览后点击页面上的确认按钮。", en: "Missing confirm:true." };
  if (code === "confirmCode" || code === "amount_breaker")
    return { zh: `预估补回金额超过熔断阈值。请在弹窗中输入确认码（本页显示的四位数字或四舍五入美元金额）后再提交。`, en: "Amount circuit breaker triggered; enter confirmation code." };
  if (code === "plan_changed") return { zh: "预览后账本发生了新变化（TOCTOU 保护）。请重新点击「预览可补回记录」再确认。", en: "Plan changed since preview; re-run preview." };
  if (code === "index_not_ready") return { zh: "当前账本索引未就绪（首次全量核对或游标重建中）。请等待顶部「基线就绪」后再补回。", en: "Index not ready; wait for baseline." };
  if (status === 401 || status === 403) return { zh: "网关拒绝了请求（401/403）。请检查 Magpie 是否开启了网关 API Key 鉴权，或通过插件选项 gatewayKey 配置。", en: "Gateway auth failed; configure gatewayKey." };
  if (status === 409) return { zh: "状态冲突（可能已有补回任务在运行）。请查看补回进度，等当前任务结束后再试。", en: "Conflict: another restore job may be running." };
  if (status === 410 || code?.includes?.("cursor")) return { zh: "游标已重置或过期（400/410），插件会自动执行全量基线重建，请稍候刷新页面。", en: "Cursor expired/reset; automatic baseline rebuild runs." };
  if (status === 422 || status === 400) return { zh: "上报记录被字段校验拒绝（400/422），插件会自动二分隔离异常记录。可在回执中查看 param 字段。", en: "Validation failed; check receipt errorSamples.param." };
  if (status === 429) return { zh: "触发限流（429），插件已自动指数退避。请勿连续点击补回按钮。", en: "Rate limited; exponential backoff engaged." };
  if (status >= 500) return { zh: "Magpie 服务暂时异常（5xx）。插件会自动退避重试；若持续失败请重启 Magpie 或导出诊断包。", en: "Server error; automatic backoff retry." };
  if (msg && /ECONNREFUSED|timed out|network/i.test(msg))
    return { zh: "无法连接本机 Magpie 网关。请确认 Magpie 桌面软件正在运行（插件会自动重新探测 gateway.json 端口）。", en: "Cannot reach local Magpie gateway; ensure Magpie is running." };
  return { zh: "请查看运行日志与诊断包中的错误详情。", en: "See logs or diagnostic bundle for details." };
}

export class UsageGuard {
  constructor({ store, options = {}, configDir, logger = null }) {
    this.store = store;
    this.options = options || {};
    this.configDir = configDir || "";
    this.logger = logger;
    const pluginRoot = options.pluginRoot || null;

    const us = store.userSettings || {};
    this.settings = {
      autoRestore: us.autoRestore ?? Boolean(this.options.autoRestore),
      restoreScope: us.restoreScope || this.options.restoreScope || "session",
      pollSeconds: clampInt(us.pollSeconds ?? this.options.pollSeconds, 3, 3600, 10),
      restoreDelaySeconds: clampInt(us.restoreDelaySeconds ?? this.options.restoreDelaySeconds, 0, 86400, 120),
      settleGatewaySeconds: clampInt(us.settleGatewaySeconds ?? this.options.settleGatewaySeconds, 0, 86400, 300),
      settleReportedSeconds: clampInt(us.settleReportedSeconds ?? this.options.settleReportedSeconds, 0, 86400, 300),
      strictFingerprint: us.strictFingerprint ?? (this.options.strictFingerprint !== false),
      fingerprintPolicy:
        us.fingerprintPolicy || this.options.fingerprintPolicy || (this.options.strictFingerprint === false ? "off" : "strict"),
      reconcileHours: clampInt(this.options.reconcileHours, 0, 168, 12),
      useSSE: us.useSSE ?? (this.options.useSSE !== false),
      amountBreakerUSD: Number(us.amountBreakerUSD ?? this.options.amountBreakerUSD ?? 50),
      maxSingleCostUSD: Number(us.maxSingleCostUSD ?? this.options.maxSingleCostUSD ?? 200),
      maxRemovalSpikeAbs: clampInt(us.maxRemovalSpikeAbs ?? this.options.maxRemovalSpikeAbs, 50, 1_000_000, 2000),
      mirrorDirs: Array.isArray(us.mirrorDirs) ? us.mirrorDirs : Array.isArray(this.options.mirrorDirs) ? this.options.mirrorDirs : [],
      lowDiskMB: clampInt(us.lowDiskMB ?? this.options.lowDiskMB, 50, 100_000, 500),
    };
    if (!["strict", "review", "off"].includes(this.settings.fingerprintPolicy)) this.settings.fingerprintPolicy = "strict";

    this.gatewayURL = "";
    this.magpieVersion = "";
    this.resolvedGatewaySource = "";
    this.nextCursor = store.state?.nextCursor || null;
    this.baselineComplete = Boolean(store.state?.baselineComplete);

    this.live = new Map();
    this.liveRids = new CountMap();
    this.liveReqIds = new CountMap();
    this.liveMsgIds = new CountMap();
    this.liveFp = new Map();
    this.activeIndexReady = false;

    this.syncingFull = false;
    this.syncProgress = { pages: 0, rowsSeen: 0, startedAt: null, phase: "idle" };
    this.lastIncrementalAt = null;
    this.lastFullSyncAt = this.store.state?.lastFullSyncAt || null;
    this.lastFullSyncMs = this.store.state?.lastFullSyncMs || null;
    this.lastError = null;
    this.consecutivePollErrors = 0;
    this.totalUpsertedFeed = 0;
    this.totalDeletedMarked = 0;

    // Guardrail & audit state
    this.contractDrift = null;
    this.autoFrozen = false;
    this.autoFrozenReason = null;
    this.archiveSafety = checkArchiveLocationSafety(this.store.dir, { pluginRoot });
    if (!this.archiveSafety.safe) {
      this.autoFrozen = true;
      this.autoFrozenReason = "外部归档目录位于受保护目录内（" + this.archiveSafety.reasons.join("; ") + "），已冻结自动动作。";
    }
    this.cursorResetCount = 0;
    this.lastCursorResetAt = null;
    this.clockJumps = 0;
    this.sseReconnects = 0;
    this.sseConsecutiveFailures = 0;
    this.sseDegradedUntil = 0;
    this.sseOverlapWindows = 0;
    this.sseState = this.settings.useSSE ? "connecting" : "off";
    this._sseLastEventAt = 0;
    this._lastSseOpenAt = 0;
    this._wakeStartedAt = null;

    this._slaSamples = [];
    this.metricsCounters = {
      restoreRuns: 0,
      restoreAccepted: 0,
      restoreSkipped: 0,
      restoreFailed: 0,
      http429: 0,
      http5xx: 0,
      dedupHitsTotal: 0,
      lastPlanCandidates: 0,
    };
    this._lastPlan = null;
    this._reconcileCache = null;
    this._reconcileCacheAt = 0;
    this._recordsCache = new Map();
    this._recordsCacheDirtyAt = 0;

    this._syncChain = Promise.resolve();
    this._timers = [];
    this._sseHandle = null;
    this._closed = false;
    this._pollPendingTimer = null;

    this.restoreJob = {
      running: false,
      startedAt: null,
      finishedAt: null,
      batchId: null,
      done: 0,
      total: 0,
      accepted: 0,
      skipped: 0,
      failed: 0,
      acceptedCostUSD: 0,
      trigger: "",
      error: null,
    };
    this.lastRestoreReport = null;
    this.recentlyPostedRids = new Map();
    this._batchLastPostAt = 0;
    this._invariantsHistory = [];
    this._prevBaselineLiveCount = null;
    this._diskFreeBytes = null;
    this._lowDisk = false;
    this._lastTickWall = Date.now();
    this._lastTickMono = performance.now();
    this._lastExportSelfCheckAt = Date.now();
    this.lastStartupMode = "init";
  }

  get connState() {
    if (this.contractDrift) return "degraded";
    if (this.syncingFull) return "rebuilding";
    if (this.consecutivePollErrors >= 5) return "offline";
    if (this.sseConsecutiveFailures >= 6 || (this.lastError && this.consecutivePollErrors >= 2)) return "degraded";
    if (this.settings.useSSE && this.sseState === "live") return "live";
    return "polling";
  }

  get effectiveArchiveDir() {
    return this.store.dir;
  }

  _gatewayHeaders() {
    const key = String(this.options.gatewayKey || process.env.MAGPIE_GATEWAY_KEY || "").trim();
    return key ? { Authorization: `Bearer ${key}` } : {};
  }

  _isNetworkError(e) {
    const msg = String(e?.message || e || "") + String(e?.code || "");
    return /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENOTFOUND|EPIPE|ETIMEDOUT|timed out|socket hang up/i.test(msg);
  }

  async start() {
    this.gatewayURL = await this.resolveGatewayURL();
    this._invariantsHistory = (await readJSONSafe(join(this.store.metaDir, "invariants-history.json"), [])) || [];
    this._lastInvariants = this._invariantsHistory[this._invariantsHistory.length - 1] || null;

    this._diskTimer = setInterval(() => this._checkDiskSpace(), 60_000);
    this._diskTimer.unref?.();
    this._timers.push(this._diskTimer);
    this._checkDiskSpace();

    this._heartbeatTimer = setInterval(() => this._writeHeartbeat(), 15_000);
    this._heartbeatTimer.unref?.();
    this._timers.push(this._heartbeatTimer);
    this._writeHeartbeat();

    await writeJSONAtomic(
      join(this.store.dir, "summary.json"),
      { updatedAt: nowISO(), ...this.store.computeSummary(this.live, this.activeIndexReady) },
    ).catch(() => {});

    // Startup strategy (#38/#47):
    // - If a durable snapshot and saved cursor exist, resume incrementally from the saved cursor
    //   and rebuild `live` from non-removed archive entries (typically 1-5 pages, seconds instead
    //   of a full O(N) walk from cursor=start). Magpie guarantees an unresumable cursor is refused
    //   with 400/410 (never silently gapped), in which case we fall back to full baseline.
    // - Fresh install, missing cursor, or refused cursor: full baseline from cursor=start.
    const canFastResume = Boolean(this.nextCursor) && this.store.entries.size > 0 && Boolean(this.store.state?.baselineComplete);
    if (canFastResume) {
      this.lastStartupMode = "fast-resume-started";
      this._enqueueSync(() => this._resumeFromSavedCursorUnlocked())
        .then(async (outcome) => {
          if (this._closed || outcome === "resumed") return;
          this.lastStartupMode = outcome === "cursor-unusable" ? "fallback-full-cursor-reset" : "fallback-full-error";
          await this.fullSync({ reason: outcome === "cursor-unusable" ? "startup-cursor-reset" : "startup-baseline" });
        })
        .catch((e) => this.logger?.error("startup_resume_or_baseline_failed", { error: e.message }));
    } else {
      this.lastStartupMode = "cold-full-baseline";
      setTimeout(() => {
        if (!this._closed)
          this.fullSync({ reason: "startup-baseline" }).catch((e) => this.logger?.error("initial_baseline_failed", { error: e.message }));
      }, 500);
    }

    const schedulePollLoop = () => {
      if (this._closed) return;
      const t = setTimeout(async () => {
        try {
          this._detectClockJump();
          if (!this.syncingFull) {
            if (!this.gatewayURL) this.gatewayURL = await this.resolveGatewayURL();
            if (this.gatewayURL) {
              await this.pollCursor();
              if (this.settings.autoRestore && !this.autoFrozen) await this._maybeAutoRestore();
              await this._maybeAutoCompact();
            }
          }
        } catch (e) {
          this.lastError = e.message;
        }
        schedulePollLoop();
      }, this.settings.pollSeconds * 1000);
      t.unref?.();
      this._timers.push(t);
    };
    schedulePollLoop();

    const sumTimer = setInterval(() => {
      writeJSONAtomic(
        join(this.store.dir, "summary.json"),
        { updatedAt: nowISO(), ...this.store.computeSummary(this.live, this.activeIndexReady) },
      ).catch(() => {});
    }, 120_000);
    sumTimer.unref?.();
    this._timers.push(sumTimer);

    // Periodic full reconciliation (honors reconcileHours; default 12h) + 24h export hash freshness self-check (#67).
    // Last full reconcile time comes from store.state.lastFullSyncAt so a plugin restart does NOT trigger an early full walk.
    const lastFullMs0 = Date.parse(this.store.state?.lastFullSyncAt || "");
    this._lastPeriodicFullMs = Number.isFinite(lastFullMs0) ? lastFullMs0 : Date.now();
    const maintTimer = setInterval(() => {
      if (this._closed) return;
      const now = Date.now();
      if (
        this.settings.reconcileHours > 0 &&
        now - this._lastPeriodicFullMs >= this.settings.reconcileHours * 3600_000 &&
        !this.syncingFull &&
        this.activeIndexReady &&
        !this.contractDrift
      ) {
        this._lastPeriodicFullMs = now;
        this.fullSync({ reason: "periodic-reconcile" })
          .then(() => {
            this._lastPeriodicFullMs = Date.now();
            this._lastPeriodicFullOkAt = this.lastFullSyncAt;
          })
          .catch((e) => this.logger?.warn("periodic_reconcile_failed", { error: e.message }));
      }
      if (now - this._lastExportSelfCheckAt >= 24 * 3600_000) {
        this._lastExportSelfCheckAt = now;
        Promise.resolve()
          .then(() => this.store.listExportFiles())
          .then((files) => {
            const bad = (files || []).filter((f) => f && f.verified === false).map((f) => f.name);
            this.store.recordAudit("periodic_self_check", {
              exportsChecked: (files || []).length,
              exportHashMismatches: bad.length,
              mismatchFiles: bad.slice(0, 10),
              archivedTotal: this.store.entries.size,
            });
          })
          .catch(() => {});
      }
    }, 60_000);
    maintTimer.unref?.();
    this._timers.push(maintTimer);

    if (this.settings.useSSE) this._startSSELoop();
    this.logger?.info("guard_started", { archiveDir: this.store.dir, gatewayURL: this.gatewayURL, version: VERSION });
  }

  _detectClockJump() {
    const w = Date.now(), m = performance.now();
    const dw = w - this._lastTickWall, dm = m - this._lastTickMono;
    this._lastTickWall = w;
    this._lastTickMono = m;
    // Monotonic delta dm must be non-negative; a wall jump back gives dw < dm (often negative dw).
    const expected = dm;
    if (Math.abs(dw - dm) > 10_000 && expected >= 0) {
      this.clockJumps++;
      this.store.recordAudit("clock_jump", { wallDeltaMs: dw, monoDeltaMs: dm });
      this.logger?.warn("clock_jump_detected", { wallDeltaMs: dw, monoDeltaMs: dm });
    }
  }

  _checkDiskSpace() {
    try {
      const statfs = fs.statfsSync;
      if (typeof statfs === "function") {
        const st = statfs(this.store.dir);
        const free = Number(st.bavail) * Number(st.bsize);
        if (Number.isFinite(free) && free > 0) {
          this._diskFreeBytes = free;
          this._lowDisk = free < this.settings.lowDiskMB * 1024 * 1024;
          return;
        }
      }
    } catch {}
    this._diskFreeBytes = null;
  }

  _writeHeartbeat() {
    writeJSONAtomic(join(this.store.dir, "heartbeat.json"), {
      pid: process.pid,
      at: nowISO(),
      uptimeSec: Math.round(process.uptime()),
      entries: this.store.entries.size,
      connState: this.connState,
      baselineReady: this.activeIndexReady,
      version: VERSION,
    }).catch(() => {});
  }

  async resolveGatewayURL() {
    const candidates = [];
    const optURL = String(this.options.gatewayURL || "").trim();
    if (optURL) candidates.push({ url: optURL.replace(/\/+$/, ""), source: "option" });

    const cfgHome = process.env.XDG_CONFIG_HOME
      ? join(process.env.XDG_CONFIG_HOME, "magpie")
      : join(os.homedir(), ".config", "magpie");
    try {
      const gj = JSON.parse(await readFile(join(cfgHome, "gateway.json"), "utf8"));
      if (gj?.addr && typeof gj.addr === "string") {
        let hostport = gj.addr.trim();
        hostport = hostport.replace(/^0\.0\.0\.0(?=:|$)/, "127.0.0.1").replace(/^\[::\]?(?=:)/, "127.0.0.1");
        if (hostport === "0.0.0.0") hostport = "127.0.0.1";
        candidates.push({ url: `http://${hostport}`, source: "gateway.json" });
      }
    } catch {}

    candidates.push({ url: "http://127.0.0.1:3425", source: "default" });

    for (const c of candidates) {
      try {
        const r = await httpJSON(c.url, "/api/hello", { timeoutMs: 4000, headers: this._gatewayHeaders() });
        if (r.ok) {
          this.resolvedGatewaySource = c.source;
          this.magpieVersion = r.data?.version || "";
          if (this.magpieVersion) this.store.magpieApiVersion = this.magpieVersion;
          return c.url;
        }
      } catch {}
    }
    return candidates[candidates.length - 1].url;
  }

  _isCursorReset(e) {
    if (!e) return false;
    const code = e.data?.error?.code || e.data?.code || e.code;
    const msg = `${e.message || ""} ${JSON.stringify(e.data || {})}`;
    return (
      code === "cursor_invalid" ||
      code === "cursor_filter_changed" ||
      code === "cursor_expired" ||
      code === "cursor_reset" ||
      e.status === 410 ||
      msg.includes("cursor_invalid") ||
      msg.includes("cursor_expired") ||
      msg.includes("cursor_reset")
    );
  }

  async _handleCursorReset(e, context = "poll") {
    this.activeIndexReady = false;
    const prevCursor = this.nextCursor;
    this.nextCursor = null;
    this.cursorResetCount++;
    this.lastCursorResetAt = nowISO();
    await this.store.saveState({ nextCursor: null, force: true });
    await this.store.recordAudit("cursor_reset", {
      context,
      status: e.status || null,
      message: e.message,
      previousCursorSha256: prevCursor ? sha256Short(prevCursor, 24) : null,
    });
    this.logger?.warn("cursor_reset_detected", { context, message: e.message });
    setTimeout(() => {
      if (!this._closed) this.fullSync({ reason: `cursor-reset:${context}` }).catch(() => {});
    }, 200);
  }

  _enqueueSync(fn) {
    const run = this._syncChain.then(fn, fn);
    this._syncChain = run.catch(() => {});
    return run;
  }

  async pollCursor() {
    return this._enqueueSync(async () => {
      if (this._closed) return null;
      try {
        if (!this.gatewayURL) this.gatewayURL = await this.resolveGatewayURL();
        const r = await this._pollCursorUnlocked({});
        this.lastError = null;
        this.consecutivePollErrors = 0;
        return r;
      } catch (e) {
        this.consecutivePollErrors++;
        if (this._isCursorReset(e)) {
          await this._handleCursorReset(e, "poll");
        } else if (this._isNetworkError(e)) {
          // Transient network failure: reset resolved URL so next poll rediscovers gateway, and
          // surface connState offline/degraded via consecutivePollErrors — do NOT invalidate an
          // already-built live index (otherwise _pollCursorUnlocked would stop updating this.live).
          this.gatewayURL = null;
        }
        this.lastError = e.message;
        this.logger?.warn("poll_failed", { message: e.message, status: e.status || null });
        throw e;
      }
    });
  }

  _recordFetchMeta(meta) {
    if (!this._metaBuf) this._metaBuf = [];
    this._metaBuf.push(meta);
    if (this._metaBuf.length >= 40) {
      const batch = this._metaBuf.splice(0, this._metaBuf.length);
      Promise.resolve().then(async () => {
        for (const m of batch) await this.store.recordCursorFetch(m);
      });
    }
  }

  async _flushMetaBuf() {
    if (!this._metaBuf || !this._metaBuf.length) return;
    const batch = this._metaBuf.splice(0, this._metaBuf.length);
    for (const m of batch) await this.store.recordCursorFetch(m);
  }

  async _fetchCursorPage(cursor, { limit = 500, timeoutMs = 120_000, mode = "incremental" } = {}) {
    const q = `/v1/magpie/usage/requests?cursor=${encodeURIComponent(cursor)}&limit=${limit}`;
    const t0 = Date.now();
    const r = await httpJSON(this.gatewayURL, q, { timeoutMs, headers: this._gatewayHeaders() });
    const ms = Date.now() - t0;
    if (!r.ok) {
      const err = new Error(
        r.data?.error?.message || r.data?.error || `HTTP ${r.status} from Magpie cursor API`,
      );
      err.status = r.status;
      err.data = r.data;
      this._recordFetchMeta({
        mode, cursorSha: sha256Short(String(cursor), 16), limit, status: r.status, ms, ok: false,
        errorCode: r.data?.error?.code || null,
      });
      throw err;
    }
    const d = r.data;
    const rows = Array.isArray(d?.rows) ? d.rows : [];
    const deleted = Array.isArray(d?.deleted) ? d.deleted : [];
    // API contract drift detection (#62): unexpected response shape pauses auto restore
    if (!d || typeof d !== "object" || !Array.isArray(d.rows) || typeof d.has_more !== "boolean" || (d.next_cursor !== undefined && typeof d.next_cursor !== "string")) {
      this.contractDrift = { at: nowISO(), detail: "cursor response shape drifted (missing rows/has_more/next_cursor contract)" };
      this.activeIndexReady = false;
      this.store.recordAudit("contract_drift", this.contractDrift);
      this.logger?.error("contract_drift_detected", this.contractDrift);
      throw new Error("Magpie cursor response contract drift detected; auto actions paused pending full baseline.");
    }
    if (this.contractDrift) this.contractDrift = null;

    const firstSeq = rows.length ? rows[0]?.seq ?? null : null;
    const lastSeq = rows.length ? rows[rows.length - 1]?.seq ?? null : null;
    this._recordFetchMeta({
      mode,
      cursorSha: sha256Short(String(cursor), 16),
      nextCursorSha: d.next_cursor ? sha256Short(d.next_cursor, 16) : null,
      limit,
      status: r.status,
      ms,
      ok: true,
      rows: rows.length,
      deleted: deleted.length,
      hasMore: Boolean(d.has_more),
      etag: r.headers?.etag || null,
      responseDate: r.headers?.date || null,
      firstSeq,
      lastSeq,
    });
    return d;
  }

  async _pollCursorUnlocked({ targetLive = null, maxPagesPerCycle = 200 } = {}) {
    const tStart = Date.now();
    if (!this.nextCursor) {
      const nowResp = await httpJSON(
        this.gatewayURL,
        "/v1/magpie/usage/requests?cursor=now",
        { timeoutMs: 30_000, headers: this._gatewayHeaders() },
      );
      if (!nowResp.ok || !nowResp.data?.next_cursor)
        throw new Error("Could not obtain current cursor from Magpie.");
      this.nextCursor = nowResp.data.next_cursor;
      await this.store.saveState({ nextCursor: this.nextCursor, force: true });
      return { pages: 0, rows: 0 };
    }
    let pages = 0, rowsTotal = 0, deletedTotal = 0;
    for (;;) {
      const d = await this._fetchCursorPage(this.nextCursor, { mode: "incremental" });
      const rows = Array.isArray(d.rows) ? d.rows : [];
      const deleted = Array.isArray(d.deleted) ? d.deleted : [];
      if (rows.length || deleted.length) {
        // Persist WAL + fsync FIRST, then advance cursor (#7)
        const res = await this.store.applyFeed({ rows, deleted });
        this.totalUpsertedFeed += res.upserted;
        this.totalDeletedMarked += res.removedMarked;
        if (!targetLive && this.activeIndexReady) {
          for (const row of rows) this._applyToLiveMap(this.live, row);
          for (const del of deleted) {
            if (!del?.id) continue;
            const old = this.live.get(del.id);
            if (old) this._indexDelRow(old);
            this.live.delete(del.id);
          }
        }
        this._statusCacheAt = 0;
        this._recordsCache.clear();
      }
      if (d.next_cursor) this.nextCursor = d.next_cursor;
      pages++;
      rowsTotal += rows.length;
      deletedTotal += deleted.length;
      if (!d.has_more || pages >= maxPagesPerCycle) {
        // Only save cursor after applyFeed fsync completed
        await this.store.saveState({ nextCursor: this.nextCursor, force: true });
        break;
      }
    }
    await this._flushMetaBuf();
    if (rowsTotal || deletedTotal) this._statusCacheAt = 0;
    this.lastIncrementalAt = nowISO();
    // SSE-to-flush latency SLA (#68)
    if (this._wakeStartedAt && (rowsTotal > 0 || deletedTotal > 0)) {
      const lat = Math.max(0, Date.now() - this._wakeStartedAt);
      this._slaSamples.push(lat);
      if (this._slaSamples.length > 500) this._slaSamples.shift();
      this._wakeStartedAt = null;
    }
    return { pages, rows: rowsTotal, deleted: deletedTotal, ms: Date.now() - tStart, nextCursor: this.nextCursor };
  }

  /**
   * Resume from persisted nextCursor after a snapshot/journal reload, rebuilding `live` from
   * non-removed archive entries and applying all intervening cursor upserts/deletes.
   * Runs inside guard's _syncChain when called from start(). Never silently skips gaps:
   * any 400/410 cursor refusal aborts the fast path and returns a fallback reason.
   */
  async _resumeFromSavedCursorUnlocked() {
    if (this._closed) return "deferred";
    const t0 = Date.now();
    try {
      if (!this.gatewayURL) this.gatewayURL = await this.resolveGatewayURL();
      if (!this.gatewayURL || !this.nextCursor) return "cursor-unusable";
      const stagingLive = new Map();
      for (const [id, e] of this.store.entries) {
        if (!e?.removedAt && e?.row) stagingLive.set(id, e.row);
      }
      let pages = 0, rowsTotal = 0, deletedTotal = 0;
      for (;;) {
        if (this._closed) return "deferred";
        const d = await this._fetchCursorPage(this.nextCursor, { mode: "resume" });
        const rows = Array.isArray(d.rows) ? d.rows : [];
        const deleted = Array.isArray(d.deleted) ? d.deleted : [];
        if (rows.length || deleted.length) {
          await this.store.applyFeed({ rows, deleted });
          for (const row of rows) {
            if (row?.id) stagingLive.set(row.id, row);
          }
          for (const del of deleted) {
            if (del?.id) stagingLive.delete(del.id);
          }
          this.totalUpsertedFeed += rows.length;
          this.totalDeletedMarked += deleted.length;
        }
        if (d.next_cursor) this.nextCursor = d.next_cursor;
        pages++;
        rowsTotal += rows.length;
        deletedTotal += deleted.length;
        this.syncProgress = { pages, rowsSeen: rowsTotal, startedAt: new Date(t0).toISOString(), phase: "resume", reason: "startup-fast-resume" };
        if (!d.has_more || pages >= 20000) {
          await this.store.saveState({ nextCursor: this.nextCursor, force: true });
          break;
        }
      }
      await this._flushMetaBuf();
      if (this._closed) return "deferred";
      this.live = stagingLive;
      this.liveRids = new CountMap();
      this.liveReqIds = new CountMap();
      this.liveMsgIds = new CountMap();
      this.liveFp = new Map();
      for (const row of this.live.values()) indexRowInto(row, this.liveRids, this.liveReqIds, this.liveMsgIds, this.liveFp);
      this.activeIndexReady = true;
      this.baselineComplete = true;
      this.lastIncrementalAt = nowISO();
      this.lastError = null;
      this.consecutivePollErrors = 0;
      this.lastStartupMode = "fast-resume";
      this._statusCacheAt = 0;
      this._recordsCache.clear();
      this.syncProgress = { pages, rowsSeen: rowsTotal, startedAt: new Date(t0).toISOString(), phase: "done", reason: "startup-fast-resume" };
      await this.store.saveState({ nextCursor: this.nextCursor, baselineComplete: true, force: true });
      await writeJSONAtomic(
        join(this.store.dir, "summary.json"),
        { updatedAt: nowISO(), ...this.store.computeSummary(this.live, this.activeIndexReady) },
      ).catch(() => {});
      const ms = Date.now() - t0;
      await this.store.recordAudit("fast_startup_resume", { pages, rowsTotal, deletedTotal, liveCount: this.live.size, durationMs: ms });
      this.logger?.info("fast_startup_resume_ok", { pages, liveCount: this.live.size, durationMs: ms });
      return "resumed";
    } catch (e) {
      this.activeIndexReady = false;
      this._statusCacheAt = 0;
      await this._flushMetaBuf().catch(() => {});
      if (this._isCursorReset(e) || e.status === 400 || e.status === 410) {
        await this.store.recordAudit("fast_startup_cursor_refused_fallback", { status: e.status || null, message: e.message });
        this.logger?.warn("fast_startup_cursor_refused_fallback", { status: e.status || null, message: e.message });
        this.nextCursor = null;
        await this.store.saveState({ nextCursor: null, force: true }).catch(() => {});
        return "cursor-unusable";
      }
      this.lastError = `startup resume failed: ${e.message}`;
      this.logger?.warn("fast_startup_resume_failed_fallback", { message: e.message });
      return "deferred";
    }
  }

  async fullSync({ reason = "manual" } = {}) {
    return this._enqueueSync(async () => {
      if (this._closed) return null;
      if (!this.gatewayURL) this.gatewayURL = await this.resolveGatewayURL();
      const prevLiveIds = reason.startsWith("cursor-reset") && this.live.size ? new Set(this.live.keys()) : null;
      const prevInvariant = this._lastInvariants || null;
      this.syncingFull = true;
      this.syncProgress = { pages: 0, rowsSeen: 0, startedAt: nowISO(), phase: "baseline", reason };
      const t0 = Date.now();
      try {
        let cursor = "start";
        const stagingLive = new Map();
        let pages = 0, rowsSeen = 0;
        for (;;) {
          const d = await this._fetchCursorPage(cursor, { limit: 500, mode: "baseline" });
          const rows = Array.isArray(d.rows) ? d.rows : [];
          const deleted = Array.isArray(d.deleted) ? d.deleted : [];
          if (rows.length || deleted.length) await this.store.applyFeed({ rows, deleted });
          for (const row of rows) if (row?.id) stagingLive.set(row.id, row);
          for (const del of deleted) if (del?.id) stagingLive.delete(del.id);
          if (d.next_cursor) cursor = d.next_cursor;
          pages++;
          rowsSeen += rows.length;
          this.syncProgress = { pages, rowsSeen, startedAt: this.syncProgress.startedAt, phase: "baseline", reason };
          this._statusCacheAt = 0;
          if (!d.has_more) break;
          if (pages % 5 === 0) await sleep(10);
        }
        this.syncProgress = { pages, rowsSeen, startedAt: this.syncProgress.startedAt, phase: "catch-up", reason };
        this.nextCursor = cursor;
        for (;;) {
          const d = await this._fetchCursorPage(this.nextCursor, { limit: 500, mode: "catch-up" });
          const rows = Array.isArray(d.rows) ? d.rows : [];
          const deleted = Array.isArray(d.deleted) ? d.deleted : [];
          if (rows.length || deleted.length) await this.store.applyFeed({ rows, deleted });
          for (const row of rows) if (row?.id) stagingLive.set(row.id, row);
          for (const del of deleted) if (del?.id) stagingLive.delete(del.id);
          if (d.next_cursor) this.nextCursor = d.next_cursor;
          if (!d.has_more) break;
          await sleep(10);
        }
        await this._flushMetaBuf();

        this.live = stagingLive;
        this.liveRids = new CountMap();
        this.liveReqIds = new CountMap();
        this.liveMsgIds = new CountMap();
        this.liveFp = new Map();
        for (const row of this.live.values()) indexRowInto(row, this.liveRids, this.liveReqIds, this.liveMsgIds, this.liveFp);
        this.activeIndexReady = true;
        this.baselineComplete = true;
        this.lastFullSyncAt = nowISO();
        this.lastFullSyncMs = Date.now() - t0;
        this.lastError = null;
        this.consecutivePollErrors = 0;
        this._statusCacheAt = 0;
        this._recordsCache.clear();

        await this.store.forceSaveState();
        await this.store.saveState({
          nextCursor: this.nextCursor,
          baselineComplete: true,
          lastFullSyncAt: this.lastFullSyncAt,
          lastFullSyncMs: this.lastFullSyncMs,
          force: true,
        });
        await writeJSONAtomic(
          join(this.store.dir, "summary.json"),
          { updatedAt: nowISO(), ...this.store.computeSummary(this.live, this.activeIndexReady) },
        ).catch(() => {});

        // Invariants tracking & removal-spike freeze (#9)
        const inv = computeInvariants(this);
        this._invariantsHistory.push(inv);
        if (this._invariantsHistory.length > 100) this._invariantsHistory.shift();
        writeJSONAtomic(join(this.store.metaDir, "invariants-history.json"), this._invariantsHistory).catch(() => {});
        if (prevInvariant && prevInvariant.activeIndexReady && prevInvariant.removedCount !== null) {
          const removedDelta = inv.removedCount - prevInvariant.removedCount;
          const spikeThreshold = Math.max(this.settings.maxRemovalSpikeAbs, (prevInvariant.liveCount || 0) * 0.3);
          if (removedDelta > spikeThreshold) {
            this.autoFrozen = true;
            this.autoFrozenReason = `不变量异常跳变：本次全量对账发现消失记录单轮增加 ${removedDelta} 条（阈值 ${Math.round(spikeThreshold)}），已冻结自动补回，请人工核对后手动解冻。`;
            this.store.recordAudit("invariant_spike_freeze", { removedDelta, spikeThreshold, prev: prevInvariant, curr: inv });
            this.logger?.error("invariant_spike_freeze", { removedDelta, spikeThreshold });
          }
        }
        this._lastInvariants = inv;

        // Cursor reset diff audit (#17)
        if (prevLiveIds) {
          let added = 0, stillSame = 0;
          for (const id of this.live.keys()) {
            if (prevLiveIds.has(id)) stillSame++;
            else added++;
          }
          const removedVsPrev = prevLiveIds.size - stillSame;
          this.store.recordAudit("cursor_reset_diff", { reason, addedIds: added, removedIdsVsBefore: removedVsPrev, liveAfter: this.live.size });
        }

        await this.store.compact().catch((e) => this.logger?.error("compact_failed", { error: e.message }));
        // Mirror sync if configured (#2)
        if (Array.isArray(this.settings.mirrorDirs) && this.settings.mirrorDirs.length) {
          this.lastMirrorResult = await syncMirrors({ store: this.store, mirrorDirs: this.settings.mirrorDirs, logger: this.logger }).catch(() => []);
        }
        return {
          pages,
          rowsSeen,
          liveRows: this.live.size,
          durationMs: Date.now() - t0,
          baselineComplete: true,
        };
      } catch (e) {
        this.lastError = `fullSync: ${e.message}`;
        throw e;
      } finally {
        this.syncingFull = false;
        this.syncProgress = { ...this.syncProgress, phase: "done" };
      }
    });
  }

  _applyToLiveMap(map, row) {
    if (!row?.id) return;
    const old = map.get(row.id);
    const oldSeq = Number(old?.seq || 0), newSeq = Number(row.seq || 0);
    if (old && oldSeq && newSeq && oldSeq > newSeq) return;
    if (map === this.live && this.activeIndexReady && old) this._indexDelRow(old);
    map.set(row.id, row);
    if (map === this.live && this.activeIndexReady) this._indexAddRow(row);
  }

  _indexAddRow(row) {
    indexRowInto(row, this.liveRids, this.liveReqIds, this.liveMsgIds, this.liveFp, false);
  }

  _indexDelRow(row) {
    if (!row) return;
    this.liveRids.del(row.rid);
    this.liveReqIds.del(row.rid);
    this.liveReqIds.del(row.original_ids?.request_id);
    this.liveMsgIds.del(row.original_ids?.message_id);
    this.liveMsgIds.del(row.original_ids?.response_id);
    this.liveMsgIds.del(row.response_id);
    const key = fpKey(row);
    const ts = Date.parse(row.t || "");
    if (key && Number.isFinite(ts)) {
      const arr = this.liveFp.get(key);
      if (arr) {
        const i = arr.indexOf(ts);
        if (i >= 0) arr.splice(i, 1);
        if (!arr.length) this.liveFp.delete(key);
      }
    }
  }

  _effectiveSettleSeconds(origin) {
    if (origin === "gateway") return this.settings.settleGatewaySeconds;
    if (origin === "reported") return this.settings.settleReportedSeconds;
    return this.settings.restoreDelaySeconds;
  }

  // ---------- Restore logic (multi-layer dedup + guardrails) ----------

  computeRestorePlan({
    scope,
    dateFrom,
    dateTo,
    models = null,
    limit = 50_000,
    includeSamples = true,
  } = {}) {
    scope = scope || this.settings.restoreScope || "session";
    const modelFilter = Array.isArray(models) && models.length ? new Set(models.map((m) => String(m).trim()).filter(Boolean)) : null;
    const nowMs = Date.now();
    const fromMs = dateFrom ? Date.parse(`${dateFrom}T00:00:00`) : null;
    const toMs = dateTo ? Date.parse(`${dateTo}T23:59:59.999`) : null;
    const policy = this.settings.fingerprintPolicy;
    const strictFp = policy !== "off";

    const plan = {
      ready: this.activeIndexReady,
      scope,
      fingerprintPolicy: policy,
      strictFingerprint: policy === "strict",
      restoreDelaySeconds: this.settings.restoreDelaySeconds,
      settleDelays: {
        session: this.settings.restoreDelaySeconds,
        gateway: this.settings.settleGatewaySeconds,
        reported: this.settings.settleReportedSeconds,
      },
      dateFrom: dateFrom || null,
      dateTo: dateTo || null,
      models: modelFilter ? [...modelFilter] : null,
      checked: 0,
      candidates: 0,
      candidateCostUSD: 0,
      candidateTokens: 0,
      reviewPending: 0,
      coolingSamples: [],
      reviewSamples: [],
      priceOutliers: 0,
      skipped: {
        notInScope: 0,
        stillInMagpie: 0,
        rejectedOrError: 0,
        emptyUsage: 0,
        outsideDateRange: 0,
        outsideModelFilter: 0,
        settleDelay: 0,
        dupRequestId: 0,
        dupMessageId: 0,
        dupFingerprint: 0,
        reviewPending: 0,
        alreadyQueuedRestore: 0,
        invalidTime: 0,
        missingModel: 0,
        abnormalPrice: 0,
      },
      skippedCostUSD: {
        notInScope: 0,
        stillInMagpie: 0,
        rejectedOrError: 0,
        emptyUsage: 0,
        outsideDateRange: 0,
        outsideModelFilter: 0,
        settleDelay: 0,
        dupRequestId: 0,
        dupMessageId: 0,
        dupFingerprint: 0,
        reviewPending: 0,
        alreadyQueuedRestore: 0,
        invalidTime: 0,
        missingModel: 0,
        abnormalPrice: 0,
      },
      checkedCostUSD: 0,
      items: [],
      samples: [],
      planHash: null,
      funnel: [],
    };

    if (!this.activeIndexReady) {
      plan.funnel = buildFunnel(plan);
      return plan;
    }

    let coarseIndex = null;
    const matchCtx = {
      live: this.live,
      liveRids: this.liveRids,
      liveReqIds: this.liveReqIds,
      liveMsgIds: this.liveMsgIds,
      liveFp: this.liveFp,
      get coarseIndex() {
        if (!coarseIndex) coarseIndex = buildLiveCoarseIndex(this.live);
        return coarseIndex;
      },
      nowMs,
    };

    const skip = (key, cost) => {
      plan.skipped[key] = (plan.skipped[key] || 0) + 1;
      plan.skippedCostUSD[key] = Math.round(((plan.skippedCostUSD[key] || 0) + (Number(cost) || 0)) * 1e6) / 1e6;
    };

    const nowPlusHour = nowMs + 50 * 60 * 1000;
    const minTime = Date.parse("2000-01-01T00:00:00Z");
    const allRidsForHash = [];

    for (const e of this.store.entries.values()) {
      const r = e.row || {};
      const origin = rowOrigin(r);
      const rowCost = Number(r.cost) || 0;
      const inScope =
        scope === "all" ? true : scope === "session+reported" ? origin === "session" || origin === "reported" : origin === "session";
      if (!inScope) {
        skip("notInScope", rowCost);
        continue;
      }
      plan.checked++;
      plan.checkedCostUSD = Math.round((plan.checkedCostUSD + rowCost) * 1e6) / 1e6;

      if (this.live.has(e.id)) {
        skip("stillInMagpie", rowCost);
        continue;
      }
      if (r.rejected === true || (r.err && String(r.err).length > 0) || Number(r.status) >= 400) {
        skip("rejectedOrError", rowCost);
        continue;
      }
      const tokSum = (Number(r.in) || 0) + (Number(r.out) || 0) + (Number(r.cache_read) || 0) + (Number(r.cache_write) || 0);
      if (tokSum === 0 && !(Number(r.cost) > 0)) {
        skip("emptyUsage", rowCost);
        continue;
      }
      const ts = Date.parse(r.t || "");
      if (!Number.isFinite(ts) || ts < minTime || ts > nowPlusHour) {
        skip("invalidTime", rowCost);
        continue;
      }
      if ((fromMs && ts < fromMs) || (toMs && ts > toMs)) {
        skip("outsideDateRange", rowCost);
        continue;
      }
      const model = String(r.model || r.req || "").trim();
      if (!model) {
        skip("missingModel", rowCost);
        continue;
      }
      if (modelFilter && !modelFilter.has(model)) {
        skip("outsideModelFilter", rowCost);
        continue;
      }

      // Tiered settle window per origin (#6)
      const settleSec = this._effectiveSettleSeconds(origin);
      const settleMs = settleSec * 1000;
      const refTimeStr = e.removedAt || e.lastSeenAt || e.firstSeenAt || r.t;
      const refMs = Date.parse(refTimeStr || "");
      const elapsed = Number.isFinite(refMs) ? nowMs - refMs : Infinity;
      if (elapsed < settleMs) {
        skip("settleDelay", rowCost);
        if (plan.coolingSamples.length < 30) {
          plan.coolingSamples.push({
            id: e.id,
            t: r.t,
            model,
            origin,
            remainingSeconds: Math.max(0, Math.ceil((settleMs - elapsed) / 1000)),
            unlockAt: new Date((Number.isFinite(refMs) ? refMs : nowMs) + settleMs).toISOString(),
          });
        }
        continue;
      }

      // Dry-run price sanity check (#26, #58)
      const rawCost = Number(r.cost ?? 0);
      const cost = Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : 0;
      if (cost > 5000) {
        skip("abnormalPrice", rowCost);
        continue;
      }
      const isPriceOutlier = cost > this.settings.maxSingleCostUSD;

      const origReq = origRequestId(r);
      let ugRid;
      if (origReq) {
        const raw = `ug-${origReq}`;
        ugRid = raw.length <= 180 ? raw : `ug-${sha256Hex(origReq)}`;
      } else {
        ugRid = `ug-id-${sha256Hex(e.id).slice(0, 32)}`;
      }
      if (this.liveRids.has(ugRid) || this.recentlyPostedRids.has(ugRid)) {
        skip("alreadyQueuedRestore", cost);
        continue;
      }
      if ((origReq && this.liveReqIds.has(origReq)) || (r.rid && this.liveRids.has(r.rid))) {
        skip("dupRequestId", cost);
        continue;
      }
      const mid = r.original_ids?.message_id || null;
      const resid = r.original_ids?.response_id || r.response_id || null;
      if ((mid && this.liveMsgIds.has(mid)) || (resid && this.liveMsgIds.has(resid))) {
        skip("dupMessageId", cost);
        continue;
      }

      // Fingerprint / confidence layer: strict skip, review quarantine, or off (#13, #74)
      let coverage = { score: 0, kind: "none", detail: "no overlap" };
      if (strictFp) {
        coverage = bestCoverageMatch(e, matchCtx);
        if (coverage.score >= 80) {
          if (policy === "review") {
            plan.reviewPending++;
            skip("reviewPending", cost);
            if (plan.reviewSamples.length < 50) {
              plan.reviewSamples.push({
                id: e.id,
                t: r.t,
                model,
                cost,
                coverageScore: coverage.score,
                coverageKind: coverage.kind,
                coverageDetail: coverage.detail,
              });
            }
            continue;
          }
          skip("dupFingerprint", cost);
          continue;
        }
      }

      allRidsForHash.push({ archiveId: e.id, rid: ugRid });
      if (isPriceOutlier) plan.priceOutliers++;
      plan.candidates++;
      plan.candidateCostUSD += cost;
      plan.candidateTokens += tokSum;

      const body = buildPostBody(r, ugRid, model);
      if (plan.items.length < limit) {
        plan.items.push({
          archiveId: e.id,
          rid: ugRid,
          body,
          cost,
          origReq,
          priceOutlier: isPriceOutlier,
          matchConfidence: coverage.score,
        });
      }
      if (includeSamples && plan.samples.length < 50) {
        plan.samples.push({
          id: e.id,
          t: r.t,
          origin,
          agent: r.agent,
          model: r.model,
          in: r.in || 0,
          out: r.out || 0,
          cache_read: r.cache_read || 0,
          cache_write: r.cache_write || 0,
          cost,
          removedAt: e.removedAt,
          restoreRid: ugRid,
        });
      }
    }
    plan.candidateCostUSD = Math.round(plan.candidateCostUSD * 1e6) / 1e6;
    plan.funnel = buildFunnel(plan);
    plan.planHash = computePlanHash(allRidsForHash, {
      scope: plan.scope,
      dateFrom: plan.dateFrom,
      dateTo: plan.dateTo,
      models: plan.models,
      policy,
    });
    const needsBreaker = plan.candidates > 0 && plan.candidateCostUSD > this.settings.amountBreakerUSD;
    plan.amountBreaker = {
      thresholdUSD: this.settings.amountBreakerUSD,
      triggered: needsBreaker,
      confirmCode: needsBreaker ? String(Math.round(plan.candidateCostUSD)) : null,
    };
    this._lastPlan = { at: nowMs, candidates: plan.candidates, skipped: { ...plan.skipped }, planHash: plan.planHash };
    this.metricsCounters.dedupHitsTotal =
      plan.skipped.stillInMagpie +
      plan.skipped.dupRequestId +
      plan.skipped.dupMessageId +
      plan.skipped.dupFingerprint +
      plan.skipped.alreadyQueuedRestore;
    return plan;
  }

  expectedConfirmCode(plan) {
    return plan.amountBreaker?.confirmCode || null;
  }

  async runRestore({
    scope,
    dateFrom,
    dateTo,
    models = null,
    limit = 100_000,
    trigger = "manual",
    batchId: requestedBatchId = null,
    planHash = null,
    confirmCode = null,
    requirePlanHash = false,
  } = {}) {
    if (this.restoreJob.running) return { code: "already_running", error: "Restore already running." };

    // Idempotency-Key replay: if caller passes an existing completed batchId, return its receipt.
    if (requestedBatchId && /^[A-Za-z0-9_-]{6,80}$/.test(requestedBatchId)) {
      const prev = await readJSONSafe(join(this.store.receiptsDir, `${requestedBatchId}.json`), null);
      if (prev && prev.status === "completed") {
        return { ...prev, idempotentReplay: true, note: "Returned cached receipt for existing batchId (no duplicate POST)." };
      }
    }

    if (!this.activeIndexReady) {
      return { code: "index_not_ready", ready: false, reason: "activeIndexReady=false (initial full sync still running or rebuilding)" };
    }
    const batchId =
      requestedBatchId && /^[A-Za-z0-9_-]{6,80}$/.test(requestedBatchId)
        ? requestedBatchId
        : `batch-${Date.now()}-${randomBytes(4).toString("hex")}`;

    const plan = this.computeRestorePlan({ scope, dateFrom, dateTo, models, limit, includeSamples: false });

    // TOCTOU plan hash lock (#32)
    if (requirePlanHash || planHash) {
      if (!planHash) return { code: "plan_hash_required", error: "planHash required for manual restore; run preview first." };
      if (plan.planHash !== planHash) {
        return {
          code: "plan_changed",
          error: "Ledger changed since preview (planHash mismatch). Please re-run preview.",
          expectedPlanHash: planHash,
          currentPlanHash: plan.planHash,
        };
      }
    }

    // Amount circuit breaker (#29)
    if (plan.amountBreaker?.triggered) {
      const expected = this.expectedConfirmCode(plan);
      if (String(confirmCode || "") !== String(expected)) {
        return {
          code: "amount_breaker",
          error: `Estimated restore cost $${plan.candidateCostUSD} exceeds circuit breaker $${this.settings.amountBreakerUSD}. Enter confirmation code.`,
          confirmCodeRequired: true,
          hintUSD: plan.candidateCostUSD,
          thresholdUSD: this.settings.amountBreakerUSD,
        };
      }
    }

    this.restoreJob = {
      running: true,
      startedAt: nowISO(),
      finishedAt: null,
      batchId,
      done: 0,
      total: plan.items.length,
      accepted: 0,
      skipped: 0,
      failed: 0,
      acceptedCostUSD: 0,
      trigger,
      error: null,
    };
    const httpStatusCounts = {};
    const recordsAudit = [];
    const batchSize = clampInt(this.options.restoreBatchSize, 10, 500, 200);
    const tStart = Date.now();

    try {
      const items = plan.items;
      const confirmed = [];
      const errors = [];

      for (let i = 0; i < items.length; i += batchSize) {
        if (this._closed) break;
        const batch = items.slice(i, i + batchSize);
        // Outgoing POST pacing (#27): at least 50ms between POST batches
        const sinceLast = Date.now() - this._batchLastPostAt;
        if (sinceLast < 50) await sleep(50 - sinceLast);
        const postInfo = await this._postBatchResilient(batch.map((b) => b.body), errors, httpStatusCounts, recordsAudit);
        this._batchLastPostAt = Date.now();
        const results = postInfo.results;

        for (let j = 0; j < batch.length; j++) {
          const st = results[j];
          if (st === "accepted" || st === "skipped") {
            confirmed.push({ id: batch[j].archiveId, rid: batch[j].rid });
            this.recentlyPostedRids.set(batch[j].rid, Date.now());
            if (st === "accepted") {
              this.restoreJob.accepted++;
              this.restoreJob.acceptedCostUSD += batch[j].cost || 0;
              this.metricsCounters.restoreAccepted++;
            } else {
              this.restoreJob.skipped++;
              this.metricsCounters.restoreSkipped++;
            }
          } else {
            this.restoreJob.failed++;
            this.metricsCounters.restoreFailed++;
          }
        }
        this.restoreJob.done = Math.min(items.length, i + batch.length);
        this.restoreJob.acceptedCostUSD = Math.round(this.restoreJob.acceptedCostUSD * 1e6) / 1e6;
        if (confirmed.length) {
          await this.store.markRestored(confirmed.splice(0, confirmed.length), { batchId });
        }
        this._statusCacheAt = 0;
      }

      const cutoff = Date.now() - 10 * 60_000;
      for (const [k, t] of this.recentlyPostedRids) if (t < cutoff) this.recentlyPostedRids.delete(k);

      try {
        await this.pollCursor();
      } catch (e) {
        errors.push({ note: `post-restore poll: ${e.message}` });
      }

      const errorCategories = buildErrorCategories(errors, httpStatusCounts);
      const report = {
        schemaVersion: SCHEMA_VERSION,
        batchId,
        status: "completed",
        startedAt: this.restoreJob.startedAt,
        finishedAt: nowISO(),
        durationMs: Date.now() - tStart,
        scope: plan.scope,
        dateFrom: plan.dateFrom,
        dateTo: plan.dateTo,
        models: plan.models,
        planHash: plan.planHash,
        trigger,
        candidates: items.length,
        accepted: this.restoreJob.accepted,
        skippedByMagpieIdempotency: this.restoreJob.skipped,
        failed: this.restoreJob.failed,
        restoredCostUSD: this.restoreJob.acceptedCostUSD,
        httpStatusCounts,
        errorCategories,
        skippedGuardBreakdown: plan.skipped,
        recordsSample: recordsAudit.slice(0, 200),
        errorSamples: errors.slice(0, 20),
        note: "补回记录以 reported（上报）来源计入 Magpie 用量；补回回执已持久化到 restore-batches/。",
      };
      this.metricsCounters.restoreRuns++;
      this.lastRestoreReport = report;
      this.restoreJob.finishedAt = report.finishedAt;
      this.restoreJob.error = errors.length ? `${errors.length} 条记录写入失败（已跳过，详见报告）` : null;
      await writeJSONAtomic(join(this.store.dir, "last-restore-report.json"), report).catch(() => {});
      await writeJSONAtomic(join(this.store.receiptsDir, `${batchId}.json`), report).catch(() => {});
      await this.store.recordAudit("restore_completed", {
        batchId,
        accepted: report.accepted,
        skipped: report.skippedByMagpieIdempotency,
        failed: report.failed,
        restoredCostUSD: report.restoredCostUSD,
        trigger,
      });
      return report;
    } catch (e) {
      this.restoreJob.error = e.message;
      this.logger?.error("restore_exception", { batchId, error: e.message });
      throw e;
    } finally {
      this.restoreJob.running = false;
      if (!this.restoreJob.finishedAt) this.restoreJob.finishedAt = nowISO();
    }
  }

  // POST with rate-limit backoff and bisection on 400 (#27, #34).
  async _postBatchResilient(bodies, errors, httpStatusCounts = {}, recordsAudit = [], depth = 0) {
    const results = new Array(bodies.length).fill(null);
    if (!bodies.length) return { results };
    let r = null;
    const maxAttempts = 4;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        r = await httpJSON(this.gatewayURL, "/v1/magpie/usage/requests", {
          method: "POST",
          body: bodies,
          timeoutMs: 120_000,
          headers: this._gatewayHeaders(),
        });
      } catch (e) {
        if (attempt < maxAttempts - 1) {
          await sleep(Math.min(8000, 500 * Math.pow(2, attempt)) + Math.floor(Math.random() * 150));
          continue;
        }
        errors.push({ category: "network", error: e.message, count: bodies.length });
        return { results };
      }
      const sc = String(r.status);
      httpStatusCounts[sc] = (httpStatusCounts[sc] || 0) + 1;
      if (r.status === 429 || (r.status >= 500 && r.status <= 599)) {
        if (r.status === 429) this.metricsCounters.http429++;
        else this.metricsCounters.http5xx++;
        if (attempt < maxAttempts - 1) {
          const ra = Number(r.headers?.retryAfter || 0);
          const backoffMs = Number.isFinite(ra) && ra > 0 ? Math.min(15_000, ra * 1000) : Math.min(10_000, 600 * Math.pow(2, attempt));
          await sleep(backoffMs);
          continue;
        }
      }
      break;
    }

    if (r && r.ok && r.data) {
      const recs = Array.isArray(r.data.records) ? r.data.records : [];
      for (let i = 0; i < bodies.length; i++) {
        const st = recs[i]?.status || (r.data.accepted && !recs.length && i < Number(r.data.accepted) ? "accepted" : "skipped");
        results[i] = st;
        if (i < 20) recordsAudit.push({ rid: bodies[i]?.rid, status: st, httpStatus: r.status });
      }
      return { results };
    }
    if (r && r.status === 400 && bodies.length > 1 && depth < 16) {
      const mid = Math.floor(bodies.length / 2);
      const left = await this._postBatchResilient(bodies.slice(0, mid), errors, httpStatusCounts, recordsAudit, depth + 1);
      const right = await this._postBatchResilient(bodies.slice(mid), errors, httpStatusCounts, recordsAudit, depth + 1);
      return { results: [...left.results, ...right.results] };
    }
    if (r) {
      errors.push({
        category: r.status === 429 ? "rate_limit_429" : r.status >= 500 ? "server_5xx" : "client_4xx",
        status: r.status,
        error: r.data?.error?.message || JSON.stringify(r.data?.error || r.data).slice(0, 240),
        param: r.data?.error?.param || null,
        rid: bodies[0]?.rid,
        count: bodies.length,
      });
      recordsAudit.push({ rid: bodies[0]?.rid, status: "failed", httpStatus: r.status });
    }
    return { results };
  }

  async _maybeAutoRestore() {
    if (!this.settings.autoRestore || this.autoFrozen || !this.activeIndexReady || this.restoreJob.running || this.syncingFull) return;
    if (this.settings.fingerprintPolicy === "review") {
      // In review mode, auto restore still only posts non-review candidates (review items are excluded from items).
    }
    const intervalMs = Math.max(60, this.settings.restoreDelaySeconds) * 1000;
    if (this._lastAutoRestoreAt && Date.now() - this._lastAutoRestoreAt < intervalMs) return;
    this._lastAutoRestoreAt = Date.now();
    const preview = this.computeRestorePlan({ scope: this.settings.restoreScope, limit: 1000, includeSamples: false });
    if (preview.items.length > 0) {
      // Automatic restores respect amount breaker (never auto-bypass): cap auto batches under breaker
      if (preview.candidateCostUSD > this.settings.amountBreakerUSD) {
        this.store.recordAudit("auto_restore_skipped_breaker", { costUSD: preview.candidateCostUSD, threshold: this.settings.amountBreakerUSD });
        return;
      }
      await this.runRestore({ scope: this.settings.restoreScope, limit: 1000, trigger: "auto" });
    }
  }

  async _maybeAutoCompact() {
    if (this.syncingFull || this.restoreJob.running) return;
    try {
      const st = await stat(this.store.journalPath);
      if (st.size > 32 * 1024 * 1024 || (this.store.dirtySinceCompact > 20_000 && Date.now() - this.store._lastCompactAt > 30 * 60_000)) {
        await this.store.compact();
      }
    } catch {}
  }

  // ---------- SSE wake-up stream ----------
  _startSSELoop() {
    this.sseState = "connecting";
    let backoff = 2000;
    const connect = () => {
      if (this._closed || !this.settings.useSSE) {
        this.sseState = "off";
        return;
      }
      // Auto-degradation: after 6 consecutive SSE failures, switch to stable polling and probe SSE rarely (#70, #71)
      if (this.sseConsecutiveFailures >= 6 && Date.now() < this.sseDegradedUntil) {
        this.sseState = "degraded-polling";
        const t = setTimeout(connect, 5000);
        t.unref?.();
        this._timers.push(t);
        return;
      }
      if (!this.nextCursor || !this.gatewayURL) {
        this.sseState = "waiting-cursor";
        this.resolveGatewayURL()
          .then((u) => {
            if (this._closed) return;
            if (!this.gatewayURL) this.gatewayURL = u;
            const t2 = setTimeout(connect, 2000);
            t2.unref?.();
            this._timers.push(t2);
          })
          .catch(() => {
            if (!this._closed) {
              const t2 = setTimeout(connect, 5000);
              t2.unref?.();
              this._timers.push(t2);
            }
          });
        return;
      }
      const wasLiveBefore = this._lastSseOpenAt > 0;
      this.sseState = "connecting";
      this._sseLastEventAt = Date.now();
      const handle = openSSE(
        this.gatewayURL,
        `/v1/magpie/usage/requests?cursor=${encodeURIComponent(this.nextCursor)}`,
        {
          headers: this._gatewayHeaders(),
          onEvent: (ev) => {
            this._sseLastEventAt = Date.now();
            if (ev.event === "open") {
              this.sseState = "live";
              this.sseConsecutiveFailures = 0;
              backoff = 2000;
              if (wasLiveBefore) {
                // SSE reconnect overlap compensation (#18): log overlap window and poll immediately
                this.sseOverlapWindows++;
                const overlapSec = Math.min(300, Math.max(5, Math.round((Date.now() - this._sseLastEventAt) / 1000)));
                this.store.recordAudit("sse_reconnect_overlap", { overlapWindowSeconds: overlapSec });
                this._wakeStartedAt = Date.now();
              }
            } else if (ev.event === "rows") {
              this.sseState = "live";
              if (!this._wakeStartedAt) this._wakeStartedAt = Date.now();
              this._scheduleWakePoll(150);
            } else if (ev.event === "reset") {
              this.sseState = "reset-reconnecting";
              this._scheduleWakePoll(100);
            }
          },
          onEnd: (err) => {
            if (this._closed) return;
            this.sseReconnects++;
            this.sseConsecutiveFailures++;
            this.sseState = `retrying(${err?.status || "closed"})`;
            if (this.sseConsecutiveFailures === 6) {
              this.sseDegradedUntil = Date.now() + 5 * 60_000;
              this.store.recordAudit("sse_degraded_to_polling", { failures: this.sseConsecutiveFailures });
              this.logger?.warn("sse_degraded_to_polling", { failures: this.sseConsecutiveFailures });
            }
            const delay = err?.status === 400 || err?.status === 410 ? 60_000 : backoff;
            backoff = Math.min(30_000, Math.round(backoff * 1.6));
            const t = setTimeout(connect, delay);
            t.unref?.();
            this._timers.push(t);
          },
        },
      );
      this._sseHandle = handle;

      // Watchdog on a single unref'd interval (cleaned up in close)
      if (!this._sseWdInterval) {
        this._sseWdInterval = setInterval(() => {
          if (this._closed || !this.settings.useSSE) return;
          if ((this.sseState === "live" || this.sseState === "connecting") && Date.now() - this._sseLastEventAt > 120_000) {
            try {
              this._sseHandle?.restart();
            } catch {}
          }
        }, 30_000);
        this._sseWdInterval.unref?.();
        this._timers.push(this._sseWdInterval);
      }
    };

    this._sseKickTimer = setTimeout(connect, 3000);
    this._sseKickTimer.unref?.();
  }

  _scheduleWakePoll(delayMs = 200) {
    if (this._pollPendingTimer || this._closed) return;
    this._pollPendingTimer = setTimeout(async () => {
      this._pollPendingTimer = null;
      if (this._closed) return;
      try {
        await this.pollCursor();
      } catch {}
    }, delayMs);
    this._pollPendingTimer.unref?.();
  }

  async updateSettings(patch = {}) {
    const allowed = {};
    if (typeof patch.autoRestore === "boolean") {
      // Never allow enabling autoRestore while autoFrozen or archiveDir unsafe
      if (patch.autoRestore && this.archiveSafety.safe && !this.autoFrozen) allowed.autoRestore = true;
      else if (patch.autoRestore === false) allowed.autoRestore = false;
    }
    if (typeof patch.strictFingerprint === "boolean") {
      allowed.strictFingerprint = patch.strictFingerprint;
      allowed.fingerprintPolicy = patch.strictFingerprint ? "strict" : "off";
    }
    if (patch.fingerprintPolicy && ["strict", "review", "off"].includes(patch.fingerprintPolicy)) {
      allowed.fingerprintPolicy = patch.fingerprintPolicy;
      allowed.strictFingerprint = patch.fingerprintPolicy === "strict";
    }
    if (typeof patch.useSSE === "boolean") allowed.useSSE = patch.useSSE;
    if (patch.restoreScope && ["session", "session+reported", "all"].includes(patch.restoreScope)) allowed.restoreScope = patch.restoreScope;
    if (patch.restoreDelaySeconds !== undefined)
      allowed.restoreDelaySeconds = clampInt(patch.restoreDelaySeconds, 0, 86400, this.settings.restoreDelaySeconds);
    if (patch.settleGatewaySeconds !== undefined)
      allowed.settleGatewaySeconds = clampInt(patch.settleGatewaySeconds, 0, 86400, this.settings.settleGatewaySeconds);
    if (patch.settleReportedSeconds !== undefined)
      allowed.settleReportedSeconds = clampInt(patch.settleReportedSeconds, 0, 86400, this.settings.settleReportedSeconds);
    if (patch.pollSeconds !== undefined || patch.pollIntervalMs !== undefined)
      allowed.pollSeconds = clampInt(patch.pollSeconds ?? Math.round(Number(patch.pollIntervalMs) / 1000), 3, 3600, this.settings.pollSeconds);
    if (patch.amountBreakerUSD !== undefined) {
      const n = Number(patch.amountBreakerUSD);
      allowed.amountBreakerUSD = Math.max(0, Math.min(100_000, Number.isFinite(n) ? n : 50));
    }
    if (Array.isArray(patch.mirrorDirs)) {
      allowed.mirrorDirs = patch.mirrorDirs.map((s) => String(s || "").trim()).filter(Boolean).slice(0, 4);
    }
    await this.store.saveUserSettings(allowed);
    this.settings = { ...this.settings, ...allowed };
    this._statusCacheAt = 0;
    if (allowed.useSSE !== undefined) {
      if (allowed.useSSE && this.sseState === "off") {
        this.sseConsecutiveFailures = 0;
        this.sseDegradedUntil = 0;
        this._startSSELoop();
      } else if (!allowed.useSSE) {
        this.sseState = "off";
        try {
          this._sseHandle?.close();
        } catch {}
      }
    }
    return this.settings;
  }

  clearAutoFreeze() {
    if (!this.archiveSafety.safe) {
      return { cleared: false, reason: "Archive location is still unsafe." };
    }
    const was = this.autoFrozen;
    this.autoFrozen = false;
    this.autoFrozenReason = null;
    this.store.recordAudit("auto_freeze_cleared", { wasFrozen: was });
    this._statusCacheAt = 0;
    return { cleared: true, wasFrozen: was };
  }

  async markReverted(ids, reverted = true) {
    const res = await this.store.markReverted(ids, reverted);
    await this.store.recordAudit("revert_mark_changed", { ids: ids.slice(0, 50), reverted, changed: res.changed });
    this._statusCacheAt = 0;
    this._recordsCache.clear();
    return res;
  }

  async rotateToken() {
    // Delegated to server layer (which owns token path); this hook lets guard audit it.
    await this.store.recordAudit("service_token_rotated", {});
    return true;
  }

  _isCooling(e) {
    if (e.removedAt) {
      const dt = Date.parse(e.removedAt);
      const settleMs = this._effectiveSettleSeconds(rowOrigin(e.row || {})) * 1000;
      return Number.isFinite(dt) && Date.now() - dt < settleMs;
    }
    return false;
  }

  async sampleRecords(filter = "all", limit = 50, { q = "", offset = 0 } = {}) {
    const maxLimit = Math.min(200, Math.max(1, Number(limit) || 50));
    const off = Math.max(0, Number(offset) || 0);
    const query = String(q || "").trim().toLowerCase();
    const cacheKey = `${filter}|${query}|${off}|${maxLimit}`;
    const ck = this._recordsCache.get(cacheKey);
    if (ck && Date.now() - ck.at < 2000) return ck.items;

    const arr = [];
    let skippedCount = 0;
    const candidatesArr = [];
    for (const e of this.store.entries.values()) {
      const r = e.row || {};
      const origin = rowOrigin(r);
      const inLive = this.activeIndexReady ? this.live.has(e.id) : undefined;
      const isCooling = this._isCooling(e);
      const removed = Boolean(e.removedAt) || inLive === false;
      if (filter === "removed" && !removed) continue;
      if (filter === "session" && origin !== "session") continue;
      if (filter === "restored" && !e.restoredAt) continue;
      if (filter === "active" && inLive !== true) continue;
      if (filter === "cooling" && !isCooling) continue;
      if (filter === "reverted" && !e.revertedInArchive) continue;
      if (filter === "review" && !(e.removedAt || inLive === false)) continue;
      if (query) {
        const hay = `${r.rid || ""} ${r.original_ids?.request_id || ""} ${r.model || ""} ${r.agent || ""} ${r.t || ""} ${e.id}`.toLowerCase();
        if (!hay.includes(query)) continue;
      }
      candidatesArr.push(e);
    }
    candidatesArr.sort((a, b) => String(b.row?.t || "").localeCompare(String(a.row?.t || "")));
    for (let i = off; i < Math.min(candidatesArr.length, off + maxLimit); i++) {
      const e = candidatesArr[i];
      const r = e.row || {};
      const origin = rowOrigin(r);
      const inLive = this.activeIndexReady ? this.live.has(e.id) : undefined;
      const removed = Boolean(e.removedAt) || inLive === false;
      const settleMs = this._effectiveSettleSeconds(origin) * 1000;
      const lastRef = Date.parse(e.removedAt || e.lastSeenAt || r.t || "");
      const remainingSeconds = Math.max(0, Math.ceil((settleMs - (Date.now() - (Number.isFinite(lastRef) ? lastRef : 0))) / 1000));
      arr.push({
        id: e.id,
        t: r.t,
        origin,
        agent: r.agent,
        agentName: r.agentName,
        model: r.model,
        in: r.in || 0,
        out: r.out || 0,
        cache_read: r.cache_read || 0,
        cache_write: r.cache_write || 0,
        cost: Number(r.cost || 0) || 0,
        removedAt: e.removedAt,
        removed: removed,
        restoredAt: e.restoredAt,
        restoredRid: e.restoredRid,
        restoredBatchId: e.restoredBatchId || null,
        revertedInArchive: Boolean(e.revertedInArchive),
        inMagpieNow: inLive,
        cooling: removed && !e.restoredAt ? remainingSeconds > 0 : false,
        cooldownRemainingSeconds: remainingSeconds,
        session: r.session || r.original_ids?.session_id || "",
      });
    }
    this._recordsCache.set(cacheKey, { at: Date.now(), items: arr });
    if (this._recordsCache.size > 60) this._recordsCache.clear();
    return arr;
  }

  getRecordDetail(id) {
    const e = this.store.getEntry(id);
    if (!e) return null;
    const r = e.row || {};
    const fp = fpKey(r);
    const ctx = {
      live: this.live,
      liveRids: this.liveRids,
      liveReqIds: this.liveReqIds,
      liveMsgIds: this.liveMsgIds,
      liveFp: this.liveFp,
      coarseIndex: this.activeIndexReady ? this._getSharedCoarseIndex() : new Map(),
      nowMs: Date.now(),
    };
    // Avoid scanning 185k live rows if index not ready
    const coverage = this.activeIndexReady ? bestCoverageMatch(e, ctx) : { score: null, kind: "index_not_ready" };
    return {
      ok: true,
      entry: e,
      fingerprint: fp,
      fingerprintHash: fp ? sha256Hex(fp) : null,
      inMagpieNow: this.activeIndexReady ? this.live.has(e.id) : null,
      coverage,
    };
  }

  _getSharedCoarseIndex(maxAgeMs = 30_000) {
    if (this._coarseIdxCache && Date.now() - this._coarseIdxAt < maxAgeMs) return this._coarseIdxCache;
    this._coarseIdxCache = buildLiveCoarseIndex(this.live);
    this._coarseIdxAt = Date.now();
    return this._coarseIdxCache;
  }

  trends(days = 30) {
    const d = Math.min(90, Math.max(7, Number(days) || 30));
    if (this._trendsCache && this._trendsCache.days === d && Date.now() - this._trendsAt < 4_000) return this._trendsCache.data;
    const out = [];
    const keyIdx = new Map();
    for (let i = d - 1; i >= 0; i--) {
      const dt = new Date(Date.now() - i * 86400_000);
      const k = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
      keyIdx.set(k.slice(5), out.length);
      out.push({ date: k.slice(5), added: 0, removed: 0, restored: 0 });
    }
    const todayCut = Date.now() - (d + 1) * 86400_000;
    const dayKeyLocal = (iso) => {
      const dt = new Date(iso);
      if (!Number.isFinite(dt.getTime())) return null;
      return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
    };
    for (const e of this.store.entries.values()) {
      if (e.firstSeenAt && Date.parse(e.firstSeenAt) >= todayCut) {
        const k = dayKeyLocal(e.firstSeenAt);
        const idx = k ? keyIdx.get(k.slice(5)) : undefined;
        if (idx !== undefined) out[idx].added++;
      }
      if (e.removedAt && Date.parse(e.removedAt) >= todayCut) {
        const k = dayKeyLocal(e.removedAt);
        const idx = k ? keyIdx.get(k.slice(5)) : undefined;
        if (idx !== undefined) out[idx].removed++;
      }
      if (e.restoredAt && Date.parse(e.restoredAt) >= todayCut) {
        const k = dayKeyLocal(e.restoredAt);
        const idx = k ? keyIdx.get(k.slice(5)) : undefined;
        if (idx !== undefined) out[idx].restored++;
      }
    }
    const sum = out.reduce((a, b) => ({ added: a.added + b.added, removed: a.removed + b.removed, restored: a.restored + b.restored }), { added: 0, removed: 0, restored: 0 });
    const data = { days: d, totals: sum, points: out };
    this._trendsCache = { days: d, data };
    this._trendsAt = Date.now();
    return data;
  }

  reconcileReport() {
    if (this._reconcileCache && Date.now() - this._reconcileCacheAt < 5000) return this._reconcileCache;
    const rep = {
      computedAt: nowISO(),
      invariants: computeInvariants(this),
      alignment: crossSourceAlignment(this),
      byAgent: perAgentReport(this),
      gaps: detectSessionGaps(this.store, { days: 14 }),
      integrity: this.store.integrity,
      autoFrozen: this.autoFrozen,
      autoFrozenReason: this.autoFrozenReason,
      archiveSafety: this.archiveSafety,
      metrics: this.metricsSnapshot(),
    };
    this._reconcileCache = rep;
    this._reconcileCacheAt = Date.now();
    return rep;
  }

  _percentiles(arr) {
    if (!arr.length) return { p50: null, p95: null, p99: null };
    const s = [...arr].sort((a, b) => a - b);
    const pick = (q) => s[Math.min(s.length - 1, Math.floor(q * s.length))];
    return { p50: pick(0.5), p95: pick(0.95), p99: pick(0.99) };
  }

  metricsSnapshot() {
    const lat = this._percentiles(this._slaSamples);
    return {
      version: VERSION,
      archivedRows: this.store.entries.size,
      liveRows: this.activeIndexReady ? this.live.size : null,
      sseReconnects: this.sseReconnects,
      sseConsecutiveFailures: this.sseConsecutiveFailures,
      sseOverlapWindows: this.sseOverlapWindows,
      cursorResets: this.cursorResetCount,
      quarantinedLines: this.store.integrity.quarantinedLines,
      clockJumps: this.clockJumps,
      lastPlanCandidates: this.metricsCounters.lastPlanCandidates || (this._lastPlan?.candidates ?? 0),
      dedupHitsTotal: this.metricsCounters.dedupHitsTotal,
      restore: { ...this.metricsCounters },
      slaFlushLatencyMs: { count: this._slaSamples.length, ...lat },
      diskFreeBytes: this._diskFreeBytes,
      lowDisk: this._lowDisk,
      connState: this.connState,
    };
  }

  metricsPrometheus() {
    const m = this.metricsSnapshot();
    const L = [];
    const push = (name, help, val, labels = "") => {
      if (val === null || val === undefined || !Number.isFinite(Number(val))) return;
      L.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name}${labels} ${val}`);
    };
    push("usage_guard_archived_rows", "Total rows preserved in external archive", m.archivedRows);
    push("usage_guard_live_rows", "Rows currently active in Magpie ledger (-1 if index not ready)", m.liveRows ?? -1);
    push("usage_guard_removed_kept_rows", "Archived rows currently absent from Magpie", this.store.computeSummary(this.live, this.activeIndexReady).removedFromMagpieKeptSafe);
    push("usage_guard_quarantined_lines_total", "Corrupt or hash-mismatched lines isolated to quarantine", m.quarantinedLines);
    L.push("# TYPE usage_guard_sse_reconnects_total counter", `usage_guard_sse_reconnects_total ${m.sseReconnects}`);
    push("usage_guard_sse_consecutive_failures", "Consecutive SSE connection failures", m.sseConsecutiveFailures);
    push("usage_guard_cursor_resets_total", "Cursor reset (400/410) events", m.cursorResets);
    push("usage_guard_clock_jumps_total", "Detected system clock jumps", m.clockJumps);
    push("usage_guard_dedup_hits", "Rows skipped by dedup layers in last preview", m.dedupHitsTotal);
    push("usage_guard_restore_accepted_total", "Total accepted restore records", m.restore.restoreAccepted);
    push("usage_guard_restore_failed_total", "Total failed restore records", m.restore.restoreFailed);
    push("usage_guard_sla_flush_latency_ms", "SSE wake to WAL fsync latency quantiles (ms)", m.slaFlushLatencyMs.p50, '{quantile="0.5"}');
    push("usage_guard_sla_flush_latency_ms", "SSE wake to WAL fsync latency quantiles (ms)", m.slaFlushLatencyMs.p95, '{quantile="0.95"}');
    push("usage_guard_sla_flush_latency_ms", "SSE wake to WAL fsync latency quantiles (ms)", m.slaFlushLatencyMs.p99, '{quantile="0.99"}');
    if (m.diskFreeBytes !== null) push("usage_guard_disk_free_bytes", "Free bytes on archive filesystem", m.diskFreeBytes);
    return L.join("\n") + "\n";
  }

  status() {
    const now = Date.now();
    if (this._statusCache && now - this._statusCacheAt < 1500) return this._statusCache;
    const summary = this.store.computeSummary(this.live, this.activeIndexReady);
    let archivedActiveInMagpie = null;
    if (this.activeIndexReady) {
      let c = 0;
      for (const id of this.store.entries.keys()) if (this.live.has(id)) c++;
      archivedActiveInMagpie = c;
    }
    const st = {
      ok: true,
      version: VERSION,
      gatewayURL: this.gatewayURL,
      magpieVersion: this.magpieVersion,
      gatewaySource: this.resolvedGatewaySource,
      archiveDir: this.store.dir,
      autoRestore: this.settings.autoRestore,
      settings: { ...this.settings },
      baselineComplete: this.baselineComplete,
      activeIndexReady: this.activeIndexReady,
      lastStartupMode: this.lastStartupMode,
      syncingFull: this.syncingFull,
      fullSyncQueued: false,
      syncProgress: this.syncProgress,
      hasCursor: Boolean(this.nextCursor),
      cursorHealthy: Boolean(this.nextCursor) && this.consecutivePollErrors === 0,
      sseState: this.sseState,
      connState: this.connState,
      lastIncrementalAt: this.lastIncrementalAt,
      lastFullSyncAt: this.lastFullSyncAt,
      lastFullSyncDurationSec: this.lastFullSyncMs ? Math.round(this.lastFullSyncMs / 1000) : null,
      lastError: this.lastError,
      consecutivePollErrors: this.consecutivePollErrors,
      liveActiveRows: this.activeIndexReady ? this.live.size : null,
      archivedActiveInMagpie,
      autoFrozen: this.autoFrozen,
      autoFrozenReason: this.autoFrozenReason,
      archiveSafety: this.archiveSafety,
      contractDrift: this.contractDrift,
      cursorResetCount: this.cursorResetCount,
      clockJumps: this.clockJumps,
      diskFreeBytes: this._diskFreeBytes,
      lowDisk: this._lowDisk,
      integrity: this.store.integrity,
      summary,
      restoreJob: { ...this.restoreJob },
      lastRestoreReport: this.lastRestoreReport,
    };
    this._statusCache = st;
    this._statusCacheAt = now;
    return st;
  }

  async close() {
    this._closed = true;
    for (const t of this._timers) {
      clearTimeout(t);
      clearInterval(t);
    }
    if (this._pollPendingTimer) clearTimeout(this._pollPendingTimer);
    if (this._sseKickTimer) clearTimeout(this._sseKickTimer);
    try {
      this._sseHandle?.close();
    } catch {}
    // Drain any in-flight serialized syncs and restores before touching store queue
    await this._syncChain.catch(() => {});
    const deadline = Date.now() + 10_000;
    while (this.restoreJob.running && Date.now() < deadline) {
      await sleep(50);
    }
    await this._flushMetaBuf().catch(() => {});
    await this.store.close();
    await this.logger?.close?.().catch(() => {});
  }
}

function indexRowInto(row, rids, reqIds, msgIds, fpMap) {
  if (row.rid) {
    rids.add(row.rid);
    reqIds.add(row.rid);
  }
  if (row.original_ids?.request_id) reqIds.add(row.original_ids.request_id);
  if (row.original_ids?.message_id) msgIds.add(row.original_ids.message_id);
  if (row.original_ids?.response_id) msgIds.add(row.original_ids.response_id);
  if (row.response_id) msgIds.add(row.response_id);
  const key = fpKey(row);
  const ts = Date.parse(row.t || "");
  if (key && Number.isFinite(ts)) {
    let arr = fpMap.get(key);
    if (!arr) fpMap.set(key, (arr = []));
    arr.push(ts);
  }
}

function buildPostBody(r, ugRid, model) {
  const body = {
    t: r.t,
    agent: String(r.agent || "magpie-guard").slice(0, 120),
    provider: String(r.provider || "session-unknown").slice(0, 120),
    model: String(model).slice(0, 200),
    status: 200,
    rid: ugRid,
  };
  if (r.req) body.req = String(r.req).slice(0, 200);
  if (r.served) body.served = String(r.served).slice(0, 200);
  body.in = Math.max(0, Math.round(Number(r.in) || 0));
  body.out = Math.max(0, Math.round(Number(r.out) || 0));
  for (const k of ["cache_read", "cache_write", "cache_write_1h"]) {
    const v = Math.round(Number(r[k]) || 0);
    if (v > 0) body[k] = v;
  }
  if (Number(r.ms) > 0) body.ms = Math.round(Number(r.ms));
  if (typeof r.cost === "number" && Number.isFinite(r.cost) && r.cost >= 0) body.cost = r.cost;
  if (r.session && typeof r.session === "string") body.session = r.session.slice(0, 200);
  if (r.effort && typeof r.effort === "string" && /^[a-z0-9_-]{1,32}$/i.test(r.effort)) body.effort = r.effort;
  return body;
}

function buildErrorCategories(errors, httpStatusCounts) {
  const groups = {
    client_4xx: { count: 0, advice: mapErrorAdvice(422).zh },
    rate_limit_429: { count: 0, advice: mapErrorAdvice(429).zh },
    server_5xx: { count: 0, advice: mapErrorAdvice(503).zh },
    network: { count: 0, advice: mapErrorAdvice(0, "", "network").zh },
  };
  for (const e of errors || []) {
    const cat = e.category || (e.status === 429 ? "rate_limit_429" : e.status >= 500 ? "server_5xx" : e.status >= 400 ? "client_4xx" : "network");
    groups[cat].count += Number(e.count || 1);
  }
  return groups;
}

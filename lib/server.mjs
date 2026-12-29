import http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, writeFile, stat, unlink, open } from "node:fs/promises";
import { join, dirname, basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ArchiveStore, writeJSONAtomic, readJSONSafe } from "./store.mjs";
import { UsageGuard, mapErrorAdvice } from "./guard.mjs";
import { Logger } from "./log.mjs";
import { createAuditBundle, createPreUninstallBundle, createDiagnosticBundle, syncMirrors } from "./audit-bundle.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, "..");
const UI_DIR = join(ROOT_DIR, "ui");

function safeTokenEq(a, b) {
  const ab = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  if (ab.length !== bb.length || ab.length === 0) return false;
  return timingSafeEqual(ab, bb);
}

async function readBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const e = new Error("Request body too large.");
      e.status = 413;
      throw e;
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(text);
  } catch {
    const e = new Error("Invalid JSON body.");
    e.status = 400;
    throw e;
  }
}

function isLoopbackAddress(addr) {
  if (!addr) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1" || addr.startsWith("127.");
}

async function acquireArchiveLock(storeDir) {
  const { mkdir } = await import("node:fs/promises");
  await mkdir(storeDir, { recursive: true });
  const lockPath = join(storeDir, ".usage-guard.lock");
  const me = { pid: process.pid, startedAt: new Date().toISOString() };

  const tryCreate = async () => {
    const fh = await open(lockPath, "wx");
    await fh.writeFile(JSON.stringify(me), "utf8");
    await fh.close();
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await tryCreate();
      let released = false;
      const releaseSync = () => {
        if (released) return;
        released = true;
        try {
          const fs = requireFs();
          const cur = JSON.parse(fs.readFileSync(lockPath, "utf8"));
          if (cur?.pid === process.pid) fs.unlinkSync(lockPath);
        } catch {}
      };
      process.once("exit", releaseSync);
      return async () => {
        if (released) return;
        released = true;
        process.removeListener("exit", releaseSync);
        try {
          const cur = JSON.parse(await readFile(lockPath, "utf8"));
          if (cur?.pid === process.pid) await unlink(lockPath).catch(() => {});
        } catch {}
      };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const cur = await readJSONSafe(lockPath, null);
      const oldPid = Number(cur?.pid || 0);
      let alive = false;
      if (oldPid > 0) {
        try {
          process.kill(oldPid, 0);
          alive = true;
        } catch (err) {
          alive = err && err.code !== "ESRCH";
        }
      }
      if (alive) {
        const err = new Error(`Another Usage Guard instance (pid ${oldPid}) owns archive lock.`);
        err.code = "ELOCKED";
        err.lockPid = oldPid;
        throw err;
      }
      await unlink(lockPath).catch(() => {});
    }
  }
  const err = new Error("Could not acquire archive lock.");
  err.code = "ELOCKED";
  throw err;
}

function requireFs() {
  // Lazily load node:fs synchronously only inside exit hook (ESM createRequire)
  return fsModule;
}
import fsModule from "node:fs";

export async function startServer({ port = 3498, configDir, options = {}, store = null, guard = null } = {}) {
  let ownStore = store;
  let ownGuard = guard;
  let ownLogger = null;
  let releaseLock = null;
  const configPath = configDir || join(process.env.USERPROFILE || process.env.HOME || ".", ".config", "magpie");

  if (!ownStore || !ownGuard) {
    const storeDir = options.archiveDir || join(process.env.USERPROFILE || process.env.HOME || ".", "MagpieUsageArchive");
    releaseLock = await acquireArchiveLock(storeDir);
    ownLogger = new Logger({ dir: storeDir });
    await ownLogger.init();
    ownStore = new ArchiveStore(storeDir, { logger: ownLogger, magpieApiVersion: options.magpieApiVersion || "" });
    await ownStore.init();
    ownGuard = new UsageGuard({
      store: ownStore,
      options: { ...options, pluginRoot: ROOT_DIR },
      configDir: configPath,
      logger: ownLogger,
    });
    try {
      await ownGuard.start();
    } catch (e) {
      await ownStore.close().catch(() => {});
      await ownLogger.close().catch(() => {});
      await releaseLock().catch(() => {});
      throw e;
    }
  }

  const tokenPath = join(configPath, "service-token.json");
  let token = null;
  const preexisting = await readJSONSafe(tokenPath, null);
  if (preexisting && typeof preexisting.token === "string" && preexisting.token.length >= 32) token = preexisting.token;
  if (!token) {
    token = randomBytes(32).toString("hex");
    await writeJSONAtomic(tokenPath, { token, createdAt: new Date().toISOString(), service: "magpie-usage-guard" });
  }

  const [indexTemplate, appJs, styleCss] = await Promise.all([
    readFile(join(UI_DIR, "index.html"), "utf8"),
    readFile(join(UI_DIR, "app.js"), "utf8"),
    readFile(join(UI_DIR, "style.css"), "utf8"),
  ]);

  // Lightweight rate limiter per route group (#87, #30)
  const rlBuckets = new Map();
  const allowRate = (key, maxCount, windowMs) => {
    const now = Date.now();
    let arr = rlBuckets.get(key) || [];
    arr = arr.filter((t) => now - t < windowMs);
    if (arr.length >= maxCount) {
      rlBuckets.set(key, arr);
      return false;
    }
    arr.push(now);
    rlBuckets.set(key, arr);
    if (rlBuckets.size > 500) rlBuckets.clear();
    return true;
  };

  const server = http.createServer(async (req, res) => {
    const send = (status, data, extraHeaders = {}) => {
      const isObj = typeof data === "object" && data !== null && !Buffer.isBuffer(data);
      const payload = typeof data === "string" || Buffer.isBuffer(data) ? data : JSON.stringify(data);
      const baseHeaders = {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        ...extraHeaders,
      };
      res.writeHead(status, {
        ...baseHeaders,
        "Content-Type": isObj ? "application/json; charset=utf-8" : extraHeaders["Content-Type"] || "text/plain; charset=utf-8",
      });
      res.end(payload);
    };

    try {
      if (!isLoopbackAddress(req.socket.remoteAddress)) {
        return send(403, { ok: false, error: "Loopback only." });
      }
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const p = u.pathname;
      const method = req.method || "GET";
      const hostHeader = String(req.headers.host || "").toLowerCase();
      const expectedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
      if (hostHeader && !expectedHosts.has(hostHeader) && !hostHeader.startsWith(`127.0.0.1:`) && !hostHeader.startsWith(`localhost:`)) {
        return send(403, { ok: false, error: "Invalid Host header." });
      }

      // Security headers + CSP for UI
      const cspHeaders = {
        "Content-Security-Policy":
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self' http://127.0.0.1:* http://localhost:*",
      };

      // Static UI (also usable inside Magpie sandboxed iframe via service token meta tag)
      if (method === "GET" && (p === "/" || p === "/index.html")) {
        const html = indexTemplate.replace("__SERVICE_TOKEN__", token);
        return send(200, Buffer.from(html, "utf8"), { "Content-Type": "text/html; charset=utf-8", ...cspHeaders });
      }
      if (method === "GET" && p === "/app.js") {
        return send(200, Buffer.from(appJs, "utf8"), { "Content-Type": "application/javascript; charset=utf-8", ...cspHeaders });
      }
      if (method === "GET" && p === "/style.css") {
        return send(200, Buffer.from(styleCss, "utf8"), { "Content-Type": "text/css; charset=utf-8", ...cspHeaders });
      }
      if (method === "GET" && p === "/favicon.ico") {
        res.writeHead(204);
        return res.end();
      }

      // Authentication for all APIs & metrics
      const authHeader = String(req.headers["authorization"] || "").replace(/^Bearer\s+/i, "");
      const provided = String(req.headers["x-usage-guard-token"] || authHeader || u.searchParams.get("token") || "");
      if (!safeTokenEq(provided, token)) {
        return send(403, { ok: false, error: "Invalid or missing x-usage-guard-token." });
      }

      if (method === "GET" && p === "/metrics") {
        return send(200, ownGuard.metricsPrometheus(), { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" });
      }

      // CSRF / Origin checks for write operations (#86)
      if (method === "POST") {
        const sfs = String(req.headers["sec-fetch-site"] || "").toLowerCase();
        if (sfs === "cross-site") return send(403, { ok: false, code: "csrf_blocked", error: "Cross-site POST blocked." });
        const origin = req.headers.origin;
        if (origin) {
          let originHost = "";
          try {
            originHost = new URL(String(origin)).host.toLowerCase();
          } catch {}
          if (originHost !== hostHeader) return send(403, { ok: false, code: "origin_rejected", error: "Origin host mismatch." });
        }
      }

      if (method === "GET" && p === "/api/status") return send(200, ownGuard.status());
      if (method === "GET" && p === "/api/logs") return send(200, { ok: true, logs: (ownLogger || ownStore.logger)?.recent?.(60) || [] });
      if (method === "GET" && p === "/api/reconcile") return send(200, ownGuard.reconcileReport());
      if (method === "GET" && p === "/api/trends") return send(200, ownGuard.trends(Number(u.searchParams.get("days")) || 30));
      if (method === "GET" && p === "/api/metrics") return send(200, { ok: true, metrics: ownGuard.metricsSnapshot() });
      if (method === "GET" && p === "/api/records") {
        const filter = u.searchParams.get("filter") || "all";
        const limit = Math.min(200, Math.max(1, Number(u.searchParams.get("limit")) || 50));
        const q = u.searchParams.get("q") || "";
        const offset = Math.max(0, Number(u.searchParams.get("offset")) || 0);
        return send(200, { ok: true, items: await ownGuard.sampleRecords(filter, limit, { q, offset }) });
      }
      if (method === "GET" && p === "/api/records/detail") {
        const id = u.searchParams.get("id") || "";
        if (!id) return send(400, { ok: false, error: "id required." });
        const detail = ownGuard.getRecordDetail(id);
        if (!detail) return send(404, { ok: false, error: "Record not found." });
        return send(200, detail);
      }
      if (method === "GET" && p === "/api/restore-preview") {
        const scope = u.searchParams.get("scope") || undefined;
        const dateFrom = u.searchParams.get("from") || undefined;
        const dateTo = u.searchParams.get("to") || undefined;
        const modelsRaw = u.searchParams.get("models") || "";
        const models = modelsRaw ? modelsRaw.split(",").map((s) => s.trim()).filter(Boolean) : null;
        const limit = Math.min(100_000, Math.max(1, Number(u.searchParams.get("limit")) || 50_000));
        const plan = ownGuard.computeRestorePlan({ scope, dateFrom, dateTo, models, limit });
        return send(200, { ok: true, plan, job: ownGuard.restoreJob, lastReport: ownGuard.lastRestoreReport });
      }
      if (method === "GET" && p === "/api/exports") {
        return send(200, { ok: true, files: await ownStore.listExportFiles() });
      }

      if (method === "POST") {
        const body = await readBody(req);
        if (p === "/api/sync-now") {
          const r = await ownGuard.pollCursor();
          return send(200, { ok: true, result: r });
        }
        if (p === "/api/full-sync") {
          if (!allowRate("full-sync", 4, 60_000))
            return send(429, { ok: false, code: "rate_limited", error: "全量核对请求过于频繁，请 1 分钟后再试。", advice: mapErrorAdvice(429).zh });
          // Trigger in background (can take a minute for 180k rows)
          if (!ownGuard.syncingFull) {
            ownGuard.fullSync({ reason: body.reason || "manual" }).catch(() => {});
          }
          return send(202, { ok: true, started: true, syncingFull: ownGuard.syncingFull });
        }
        if (p === "/api/restore") {
          if (body.confirm !== true) {
            return send(400, { ok: false, code: "confirm_required", error: "Explicit confirm:true is required.", advice: mapErrorAdvice(400, "confirm_required").zh });
          }
          if (ownGuard.restoreJob.running) {
            return send(409, { ok: false, code: "already_running", error: "Restore job is already running." });
          }
          if (!allowRate("restore", 20, 60_000)) {
            return send(429, { ok: false, code: "rate_limited", error: "补回请求过于频繁，请稍后重试。", advice: mapErrorAdvice(429).zh });
          }
          if (!ownGuard.activeIndexReady) {
            return send(503, { ok: false, code: "index_not_ready", error: "账本索引尚未就绪，请等待全量基线完成。", advice: mapErrorAdvice(503, "index_not_ready").zh });
          }
          const scope = body.scope || undefined;
          const dateFrom = body.dateFrom || body.from || undefined;
          const dateTo = body.dateTo || body.to || undefined;
          const models = Array.isArray(body.models) && body.models.length ? body.models.map(String) : null;
          const limit = Math.min(200_000, Math.max(1, Number(body.limit) || 200_000));
          const planHash = body.planHash || null;

          // Synchronous pre-flight guardrails so UI gets immediate 409/400 instead of silent async failure
          const prePlan = ownGuard.computeRestorePlan({ scope, dateFrom, dateTo, models, limit: 1, includeSamples: false });
          if (planHash && planHash !== prePlan.planHash) {
            return send(409, {
              ok: false,
              code: "plan_changed",
              error: "预览后账本发生新变化（planHash 不一致），已拒绝本次补回（TOCTOU 保护）。",
              advice: mapErrorAdvice(0, "plan_changed").zh,
              expectedPlanHash: planHash,
              currentPlanHash: prePlan.planHash,
            });
          }
          if (prePlan.amountBreaker?.triggered) {
            if (String(body.confirmCode ?? "") !== String(prePlan.amountBreaker.confirmCode)) {
              return send(400, {
                ok: false,
                code: "amount_breaker",
                error: `预估补回金额 $${prePlan.candidateCostUSD} 超过熔断阈值 $${ownGuard.settings.amountBreakerUSD}。`,
                confirmCodeRequired: true,
                hintUSD: prePlan.candidateCostUSD,
                thresholdUSD: ownGuard.settings.amountBreakerUSD,
                confirmCode: prePlan.amountBreaker.confirmCode,
                advice: mapErrorAdvice(400, "amount_breaker").zh,
              });
            }
          }

          const idemBatchId = body.batchId && /^[A-Za-z0-9_-]{6,80}$/.test(body.batchId) ? body.batchId : null;
          ownGuard.runRestore({
            scope,
            dateFrom,
            dateTo,
            models,
            limit,
            trigger: body.trigger || "manual-ui",
            batchId: idemBatchId,
            planHash,
            confirmCode: body.confirmCode !== undefined ? String(body.confirmCode) : null,
            requirePlanHash: Boolean(planHash),
          }).catch((e) => {
            ownGuard.restoreJob.error = e.message;
            ownLogger?.error("restore_background_error", { error: e.message });
          });
          return send(202, { ok: true, started: true, job: ownGuard.restoreJob });
        }
        if (p === "/api/settings") {
          const updated = await ownGuard.updateSettings(body.settings || body);
          return send(200, { ok: true, settings: updated, autoRestore: updated.autoRestore });
        }
        if (p === "/api/revert-mark") {
          if (body.confirm !== true || !Array.isArray(body.ids) || !body.ids.length) {
            return send(400, { ok: false, code: "confirm_required", error: "Provide { confirm: true, ids: [...], reverted: true|false }." });
          }
          const ids = body.ids.map(String).slice(0, 500);
          const res = await ownGuard.markReverted(ids, body.reverted !== false);
          return send(200, { ok: true, ...res, note: "仅在归档侧做逻辑回滚标记，不影响 Magpie 账本；双口径汇总已更新。" });
        }
        if (p === "/api/unfreeze") {
          const r = ownGuard.clearAutoFreeze();
          return send(r.cleared ? 200 : 409, { ok: r.cleared, ...r });
        }
        if (p === "/api/export") {
          if (!allowRate("export", 10, 60_000)) {
            return send(429, { ok: false, code: "rate_limited", error: "导出请求过于频繁，请稍候。", advice: mapErrorAdvice(429).zh });
          }
          const opts = body.options || body || {};
          const r = await ownStore.exportReadable({
            month: opts.month || null,
            granularity: opts.granularity || (opts.day ? "day" : "month"),
            from: opts.from || opts.dateFrom || null,
            to: opts.to || opts.dateTo || null,
            redact: Boolean(opts.redact),
            nativeOnly: Boolean(opts.nativeOnly),
          });
          return send(200, { ok: true, ...r });
        }
        if (p === "/api/bundle") {
          if (!allowRate("bundle", 6, 60_000)) {
            return send(429, { ok: false, code: "rate_limited", error: "凭证包生成请求过于频繁，请 1 分钟后再试。", advice: mapErrorAdvice(429).zh });
          }
          const kind = body.kind || "audit";
          let info = null;
          if (kind === "audit") info = await createAuditBundle({ store: ownStore, guard: ownGuard, month: body.month || undefined });
          else if (kind === "pre-uninstall") info = await createPreUninstallBundle({ store: ownStore, guard: ownGuard });
          else if (kind === "diagnostic") info = await createDiagnosticBundle({ store: ownStore, guard: ownGuard, logger: ownLogger || ownStore.logger, port });
          else return send(400, { ok: false, error: "kind must be audit | pre-uninstall | diagnostic." });
          await ownStore.recordAudit("bundle_created", { kind, file: info.file, bytes: info.bytes, sha256: info.sha256 });
          return send(200, { ok: true, kind, ...info });
        }
        if (p === "/api/compress-cold") {
          const r = await ownStore.compressColdExports({ olderThanDays: Number(body.olderThanDays) || 90, removeOriginal: body.removeOriginal === true });
          return send(200, { ok: true, ...r });
        }
        if (p === "/api/mirror-sync") {
          const dirs = Array.isArray(body.mirrorDirs) && body.mirrorDirs.length ? body.mirrorDirs : ownGuard.settings.mirrorDirs;
          const r = await syncMirrors({ store: ownStore, mirrorDirs: dirs, logger: ownLogger || ownStore.logger });
          return send(200, { ok: true, results: r });
        }
        if (p === "/api/token/rotate") {
          if (body.confirm !== true) return send(400, { ok: false, code: "confirm_required", error: "confirm:true required to rotate token." });
          token = randomBytes(32).toString("hex");
          await writeJSONAtomic(tokenPath, { token, rotatedAt: new Date().toISOString(), service: "magpie-usage-guard" });
          await ownStore.recordAudit("token_rotated", {});
          return send(200, { ok: true, token, note: "令牌已轮换并写入 service-token.json；旧令牌立即失效。" });
        }
      }

      // Whitelisted file download (must be inside exports/ or exports/bundles/, basename only, strict extension)
      if (method === "GET" && (p === "/api/export-download" || p === "/api/bundle-download")) {
        const name = String(u.searchParams.get("name") || "");
        if (!name || basename(name) !== name || !/^[A-Za-z0-9._-]+$/.test(name)) {
          return send(400, { ok: false, error: "Invalid file name." });
        }
        const baseDir = p === "/api/bundle-download" ? join(ownStore.exportDir, "bundles") : ownStore.exportDir;
        if (p === "/api/bundle-download" && !name.toLowerCase().endsWith(".zip")) return send(400, { ok: false, error: "Only .zip allowed." });
        if (p === "/api/export-download" && !/\.(csv|jsonl|csv\.gz|jsonl\.gz|json)$/i.test(name)) return send(400, { ok: false, error: "Only CSV/JSONL/GZ allowed." });
        const filePath = join(baseDir, name);
        const s = await stat(filePath).catch(() => null);
        if (!s || !s.isFile()) return send(404, { ok: false, error: "File not found." });
        return await new Promise((resolve) => {
          const stream = fsModule.createReadStream(filePath);
          res.writeHead(200, {
            "Content-Type": name.endsWith(".zip") ? "application/zip" : "application/octet-stream",
            "Content-Length": s.size,
            "Content-Disposition": `attachment; filename="${name}"`,
            "X-Content-Type-Options": "nosniff",
          });
          stream.on("error", () => {
            try { res.end(); } catch {}
            resolve();
          });
          stream.on("end", resolve);
          stream.pipe(res);
        });
      }

      return send(404, { ok: false, error: "Not found." });
    } catch (e) {
      ownLogger?.error("http_request_error", { message: e.message, url: String(req.url || "").slice(0, 120) });
      if (!res.headersSent) {
        try {
          res.writeHead(e.status || 500, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: e.message }));
        } catch {}
      }
    }
  });

  const boundPort = await new Promise((resolve, reject) => {
    const onErr = (e) => reject(e);
    server.once("error", onErr);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", onErr);
      resolve(server.address().port);
    });
  });

  // Patch port into expectedHosts via closure on `port` variable
  // (server.listen resolved boundPort; rebind `port` used in checks)
  // Note: `port` parameter is rebound below for dynamic port (port:0 in tests).
  // eslint-disable-next-line no-param-reassign
  port = boundPort;

  return {
    port: boundPort,
    guard: ownGuard,
    store: ownStore,
    server,
    token,
    get tokenValue() {
      return token;
    },
    async close() {
      const closedP = new Promise((r) => server.close(() => r()));
      try {
        server.closeAllConnections?.();
      } catch {}
      await ownGuard.close().catch(() => {});
      await closedP.catch(() => {});
      if (ownLogger) await ownLogger.close().catch(() => {});
      if (releaseLock) await releaseLock().catch(() => {});
    },
  };
}

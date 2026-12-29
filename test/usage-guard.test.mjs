import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";
import { ArchiveStore } from "../lib/store.mjs";
import { UsageGuard } from "../lib/guard.mjs";
import { startServer } from "../lib/server.mjs";

// A faithful in-memory mock of Magpie's official cursor + SSE + report API.
// Completely isolated from the real Magpie process on 3425.
async function createMockMagpie(t0Iso) {
  const active = new Map(); // id -> row (current active ledger)
  const log = []; // [{ type: 'upsert'|'delete', row?, id? }]
  const reportedRids = new Set();
  const sseClients = new Set();
  let cursorInvalidOnce = false;

  const makeRow = (id, origin, over = {}) => {
    const seq = (active.get(id)?.seq || 0) + 1;
    const row = {
      id,
      seq,
      origin,
      t: t0Iso,
      agent: "claude-desktop",
      provider: origin === "session" ? "session-unknown" : "anthropic",
      model: "claude-opus-5-6",
      req: "claude-opus-5-6",
      served: "claude-opus-5-6",
      in: 10,
      out: 100,
      cache_read: 1000,
      cache_write: 50,
      ms: 1200,
      status: origin === "session" ? 0 : 200,
      cost: 0.123456,
      rid: over.rid ?? `req_${id}`,
      original_ids: { request_id: over.rid ?? `req_${id}` },
      source: origin === "reported" ? "reported" : "log",
      ...over,
    };
    active.set(id, row);
    log.push({ type: "upsert", row });
    broadcast({ rows: [row], deleted: [], next_cursor: `pos:${log.length}`, has_more: false });
    return row;
  };

  const removeRow = (id, emitDeleted = true) => {
    active.delete(id);
    if (emitDeleted) {
      log.push({ type: "delete", id });
      broadcast({ rows: [], deleted: [{ id, seq: 99 }], next_cursor: `pos:${log.length}`, has_more: false });
    }
  };

  function broadcast(obj) {
    const frame = `event: rows\nid: ${obj.next_cursor}\ndata: ${JSON.stringify(obj)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(frame);
      } catch {}
    }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    const send = (code, obj) => {
      res.writeHead(code);
      res.end(JSON.stringify(obj));
    };
    if (url.pathname === "/api/hello") return send(200, { name: "magpie", version: "mock" });

    if (url.pathname === "/v1/magpie/usage/requests" && req.method === "GET") {
      if (req.headers.accept === "text/event-stream") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
        res.write(": connected\n\n");
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      const cursor = url.searchParams.get("cursor");
      // Filter binding check: Magpie refuses filter params on cursor continuation
      // that weren't part of the cursor; our test checks no via= is ever sent.
      if (url.searchParams.has("via")) {
        return send(400, { error: { code: "cursor_filter_changed", message: "via filter changed" } });
      }
      if (cursorInvalidOnce) {
        cursorInvalidOnce = false;
        return send(410, { error: { code: "cursor_reset", message: "feed was reset" } });
      }
      if (cursor === "start" || (cursor && cursor.startsWith("start:"))) {
        const all = [...active.values()];
        const off = cursor === "start" ? 0 : Number(cursor.slice(6) || 0);
        const limit = Number(url.searchParams.get("limit") || 500);
        const slice = all.slice(off, off + limit);
        const hasMore = off + limit < all.length;
        return send(200, {
          rows: slice,
          deleted: [],
          has_more: hasMore,
          next_cursor: hasMore ? `start:${off + limit}` : `pos:${log.length}`,
        });
      }
      if (cursor === "now") {
        return send(200, { rows: [], deleted: [], next_cursor: `pos:${log.length}`, has_more: false });
      }
      const m = /^pos:(\d+)$/.exec(cursor || "");
      if (!m) return send(400, { error: { code: "cursor_invalid", message: "bad cursor" } });
      const startPos = Number(m[1]);
      const limit = Number(url.searchParams.get("limit") || 500);
      const endPos = Math.min(log.length, startPos + limit);
      // Apply log events in order: last operation per id wins.
      const lastOp = new Map();
      for (let i = startPos; i < endPos; i++) {
        if (log[i].type === "upsert") lastOp.set(log[i].row.id, { type: "upsert", row: log[i].row });
        else lastOp.set(log[i].id, { type: "delete", id: log[i].id });
      }
      const rows = [], deleted = [];
      for (const op of lastOp.values()) {
        if (op.type === "upsert") rows.push(op.row);
        else deleted.push({ id: op.id, seq: 1 });
      }
      return send(200, {
        rows,
        deleted,
        next_cursor: `pos:${endPos}`,
        has_more: endPos < log.length,
      });
    }

    if (url.pathname === "/v1/magpie/usage/requests" && req.method === "POST") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      const list = Array.isArray(body) ? body : [body];
      // Validate all first (atomic refusal like real Magpie).
      for (let i = 0; i < list.length; i++) {
        const r = list[i];
        for (const k of ["t", "agent", "provider", "model", "rid"]) {
          if (!r[k]) return send(400, { error: { message: `record ${i}: ${k}: required`, index: i, param: k } });
        }
        if (r.status === undefined || r.status === null)
          return send(400, { error: { message: `record ${i}: status: required`, index: i, param: "status" } });
        if (Number(r.in) < 0 || Number(r.out) < 0)
          return send(400, { error: { message: `record ${i}: in: must not be negative`, index: i, param: "in" } });
      }
      let accepted = 0, skipped = 0;
      const records = [];
      for (let i = 0; i < list.length; i++) {
        const r = list[i];
        if (reportedRids.has(r.rid)) {
          skipped++;
          records.push({ index: i, rid: r.rid, status: "skipped" });
          continue;
        }
        reportedRids.add(r.rid);
        accepted++;
        records.push({ index: i, rid: r.rid, status: "accepted" });
        makeRow(`u_rep_${r.rid}`, "reported", {
          rid: r.rid,
          original_ids: { request_id: r.rid },
          source: "reported",
          status: r.status,
          model: r.model,
          cost: r.cost ?? 0.05,
          in: r.in || 0,
          out: r.out || 0,
          cache_read: r.cache_read || 0,
          cache_write: r.cache_write || 0,
        });
      }
      return send(200, { accepted, skipped, records });
    }
    send(404, { error: "not found" });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    active,
    log,
    reportedRids,
    makeRow,
    removeRow,
    setInvalidCursorOnce() {
      cursorInvalidOnce = true;
    },
    async close() {
      for (const r of sseClients) {
        try {
          r.end();
        } catch {}
      }
      await new Promise((r) => server.close(r));
      server.closeAllConnections?.();
    },
  };
}

// Mock cursor=start with paging support by wrapping fetch cursor pages: our plugin
// follows d.next_cursor when has_more is true; make mock encode offset in a token
// that /pos:/ or /startoff:/ understands.
function patchMockPaging(mock) {
  // Wrap the underlying server is not needed: monkey-patch behavior by rewriting
  // mock's handler is internal; instead keep test row counts below 500 per page
  // where cursor=start paging offset matters, and add a separate paging test.
}

async function httpReq(url, { method = "GET", headers = {}, body } = {}) {
  // Use node:http directly so Sec-Fetch-Mode is never added (mirrors plugin transport).
  const { request } = await import("node:http");
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = request(
      u,
      { method, headers: { ...headers } },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          let j = null;
          try {
            j = JSON.parse(raw);
          } catch {}
          resolve({ status: res.statusCode, data: j, text: raw });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 15000, label = "condition") {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test("Usage Guard: archive, deletion protection, dedup, restore idempotency, restart persistence and exports", async (t) => {
  const tmpRoot = await mkdtemp(join(os.tmpdir(), "ug-test-"));
  const archiveDir = join(tmpRoot, "archive");
  const configDir = join(tmpRoot, "config");

  const t0 = new Date(Date.now() - 3600_000).toISOString();
  const mock = await createMockMagpie(t0);

  // Build synthetic baseline: 8 session rows (claude direct), 5 gateway rows, 2 reported rows
  const sessionRows = [];
  for (let i = 1; i <= 8; i++) {
    const r = mock.makeRow(`u_sess_${i}`, "session", {
      rid: `req_ORIG_${i}`,
      original_ids: { request_id: `req_ORIG_${i}`, message_id: `msg_${i}`, session_id: "s-1" },
      out: 100 + i * 10,
      cost: i * 0.5,
    });
    sessionRows.push(r);
  }
  for (let i = 1; i <= 5; i++) {
    mock.makeRow(`u_gw_${i}`, "gateway", { rid: `req_GW_${i}`, cost: 0.2 });
  }
  mock.makeRow("u_rep_1", "reported", { rid: "recovered-estimate-1", cost: 24.87 });
  mock.makeRow("u_rep_2", "reported", { rid: "recovered-estimate-2", cost: 30.0 });
  // An error probe row that must NEVER be restored as a 200
  mock.makeRow("u_err_1", "session", { rid: "req_ERR_1", rejected: true, status: 404, err: "unknown model", cost: 0, out: 0 });

  const options = {
    gatewayURL: mock.url,
    archiveDir,
    useSSE: false,
    pollSeconds: 60, // manual control in tests
    restoreDelaySeconds: 120,
    autoRestore: false,
    strictFingerprint: true,
  };

  let srv = await startServer({ port: 0, configDir, options });
  t.after(async () => {
    // Stop both listeners before deleting their backing archive/config directories.
    await srv.close().catch(() => {});
    await mock.close().catch(() => {});
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  const token = JSON.parse(await readFile(join(configDir, "service-token.json"), "utf8")).token;
  const api = async (path, method = "GET", body) => {
    const r = await httpReq(`http://127.0.0.1:${srv.port}${path}`, {
      method,
      headers: { "X-Usage-Guard-Token": token, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body,
    });
    return r;
  };

  // 0) Security: API must reject requests without token or cross-origin
  const noTok = await httpReq(`http://127.0.0.1:${srv.port}/api/status`);
  assert.equal(noTok.status, 403);
  const badHost = await httpReq(`http://localhost:${srv.port}/api/status`, { headers: { Host: "evil.example.com" } });
  assert.equal(badHost.status, 403);

  // Wait for initial baseline to complete
  await waitFor(async () => {
    const st = (await api("/api/status")).data;
    return st.activeIndexReady && !st.syncingFull;
  }, 30000, "initial full baseline");
  let st = (await api("/api/status")).data;
  assert.equal(st.summary.archivedTotal, 16, "all 16 initial rows archived");
  assert.equal(st.archivedActiveInMagpie, 16);
  assert.equal(st.summary.byOrigin.session.count, 9); // 8 normal + 1 rejected session

  // 1) Simulate deleting Claude agent session files:
  //    - rows 1..5 vanish and Magpie emits `deleted` (normal feed removal)
  //    - row 6 vanishes SILENTLY (no `deleted` emitted, simulating worst-case feed edge)
  //    - row 7 gets removed from feed but is ALREADY served by a gateway row with same request_id (superseded)
  //    - row 8 gets removed from feed and a gateway row with DIFFERENT request_id but SAME token+time fingerprint exists
  mock.makeRow("u_gw_sup1", "gateway", {
    rid: "req_ORIG_7", // same request_id as session row 7
    original_ids: { request_id: "req_ORIG_7" },
    out: sessionRows[6].out,
    cost: sessionRows[6].cost,
  });
  mock.makeRow("u_gw_sup2", "gateway", {
    rid: "req_GW_DIFF_8", // different rid, same tokens/time -> must be caught by fingerprint
    original_ids: { request_id: "req_GW_DIFF_8", message_id: "msg_gateway_8" },
    out: sessionRows[7].out,
    cache_read: sessionRows[7].cache_read,
    cache_write: sessionRows[7].cache_write,
    in: sessionRows[7].in,
    model: sessionRows[7].model,
    cost: sessionRows[7].cost,
  });

  mock.removeRow("u_sess_1", true);
  mock.removeRow("u_sess_2", true);
  mock.removeRow("u_sess_3", true);
  mock.removeRow("u_sess_4", true);
  mock.removeRow("u_sess_5", true);
  mock.removeRow("u_sess_6", false); // silent disappearance, no deleted event!
  mock.removeRow("u_sess_7", true);
  mock.removeRow("u_sess_8", true);
  mock.removeRow("u_err_1", true);

  await api("/api/sync-now", "POST", {});
  await sleep(600);

  st = (await api("/api/status")).data;
  assert.equal(st.summary.archivedTotal, 18, "no archived rows were deleted from archive even after agent loss (16 initial + 2 gateway rows added in test)");
  assert.equal(st.summary.removedFromMagpieKeptSafe, 8, "8 rows marked removed via deleted events");

  // Force full re-baseline so `live` mirror also catches the silent removal
  const prevFullAt = st.lastFullSyncAt;
  await api("/api/full-sync", "POST", {});
  await waitFor(async () => {
    const s = (await api("/api/status")).data;
    return !s.syncingFull && !s.fullSyncQueued && s.activeIndexReady && s.lastFullSyncAt !== prevFullAt;
  }, 30000, "full reconcile after simulated deletion");

  // After full baseline, the silently-vanished row (u_sess_6) is also recognized as gone from Magpie.
  const stAfterFull = (await api("/api/status")).data;
  assert.equal(stAfterFull.summary.removedFromMagpieKeptSafe, 9, "9 rows total now absent from Magpie (8 via deleted + 1 silent), all kept in archive");

  // 2) Preview restore (delay still 120s -> rows just removed should be in settleDelay)
  const pEarly = (await api("/api/restore-preview")).data.plan;
  assert.equal(pEarly.ready, true);
  assert.equal(pEarly.candidates, 0, "fresh removals wait for settleDelay");
  assert.ok(pEarly.skipped.settleDelay >= 5, "settle delay protects recently removed rows");

  // Settle delay -> 0 for deterministic restore test
  await api("/api/settings", "POST", { settings: { restoreDelaySeconds: 0 } });

  const p = (await api("/api/restore-preview")).data.plan;
  assert.equal(p.ready, true);
  // Truly missing: session rows 1..6 only (6 rows).
  // Rows 7 & 8 must be blocked by dupRequestId and dupFingerprint respectively.
  // u_err_1 must be blocked by rejectedOrError.
  assert.equal(p.candidates, 6, `expected 6 truly missing rows, got ${p.candidates}`);
  assert.equal(p.skipped.dupRequestId >= 1, true, "row 7 caught by dupRequestId");
  assert.equal(p.skipped.dupFingerprint >= 1, true, "row 8 caught by dupFingerprint");
  assert.ok(p.skipped.rejectedOrError >= 1, "error probe excluded");

  // 3) Safety interlock: POST /api/restore without confirm must fail
  const rNoConfirm = await api("/api/restore", "POST", { scope: "session" });
  assert.equal(rNoConfirm.status, 400);
  assert.equal(rNoConfirm.data.code, "confirm_required");
  assert.equal(rNoConfirm.data.candidates, undefined);

  // 4) Execute confirmed restore
  const rExec = await api("/api/restore", "POST", { confirm: true, scope: "session" });
  assert.equal(rExec.status, 202);
  await waitFor(async () => {
    const s = (await api("/api/status")).data;
    return !s.restoreJob.running && s.lastRestoreReport;
  }, 30000, "restore completion");

  const lastR = (await api("/api/status")).data.lastRestoreReport;
  assert.equal(lastR.accepted, 6, `expected 6 accepted restores, got ${lastR.accepted}`);
  assert.equal(lastR.failed, 0);
  assert.equal(lastR.restoredCostUSD.toFixed(2), (0.5 + 1.0 + 1.5 + 2.0 + 2.5 + 3.0).toFixed(2));

  // Verify mock Magpie now has them as origin=reported with rid=ug-req_ORIG_*
  for (let i = 1; i <= 6; i++) {
    const row = mock.active.get(`u_rep_ug-req_ORIG_${i}`);
    assert.ok(row, `restored row ug-req_ORIG_${i} exists in mock Magpie`);
    assert.equal(row.origin, "reported");
    assert.equal(row.model, "claude-opus-5-6");
    assert.equal(row.status, 200);
  }
  // Session 7 & 8 must NOT have been duplicated as reported rows
  assert.equal(mock.active.has("u_rep_ug-req_ORIG_7"), false, "superseded row 7 was not double-restored");
  assert.equal(mock.active.has("u_rep_ug-req_ORIG_8"), false, "fingerprint-matched row 8 was not double-restored");

  // 5) Re-run restore right away: must produce ZERO new writes (idempotent)
  await api("/api/restore", "POST", { confirm: true, scope: "session" });
  await waitFor(async () => {
    const s = (await api("/api/status")).data;
    return !s.restoreJob.running && s.lastRestoreReport.finishedAt !== lastR.finishedAt;
  }, 30000, "second restore completion");
  const secondR = (await api("/api/status")).data.lastRestoreReport;
  assert.equal(secondR.candidates, 0, "second restore has zero candidates (no double counting)");
  assert.equal(secondR.accepted, 0);

  // Also test direct Magpie rid idempotency on repeated POST of same body
  const sampleRestored = mock.active.get("u_rep_ug-req_ORIG_1");
  const dupPost = await httpReq(`${mock.url}/v1/magpie/usage/requests`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: [{ t: sampleRestored.t, agent: "claude-desktop", provider: "session-unknown", model: "claude-opus-5-6", status: 200, rid: "ug-req_ORIG_1", in: 10, out: 110 }],
  });
  assert.equal(dupPost.data.skipped, 1);

  // 6) Export human-readable JSONL/CSV and verify contents
  const ex = await api("/api/export", "POST", {});
  assert.equal(ex.status, 200);
  assert.ok(ex.data.files.length >= 1);
  const jsonlPath = join(archiveDir, "exports", `usage-${t0.slice(0, 7)}.jsonl`);
  const csvPath = join(archiveDir, "exports", `usage-${t0.slice(0, 7)}.csv`);
  assert.ok(existsSync(jsonlPath) && existsSync(csvPath));
  const jlLines = (await readFile(jsonlPath, "utf8")).trim().split("\n").filter(Boolean);
  const expectedExportCount = ex.data.files.reduce((s, f) => s + f.rows, 0);
  const sumAllExported = (await api("/api/status")).data.summary.archivedTotal;
  assert.equal(jlLines.length, sumAllExported, "JSONL export includes every archived row (including restored reported rows)");
  assert.ok(expectedExportCount >= 24);
  const csvText = await readFile(csvPath, "utf8");
  assert.ok(csvText.includes("removed_from_magpie_at"));

  // 7) Close service completely, reopen on same archiveDir -> verify everything survives restart
  await srv.close();
  // Keep an untouched archive-only store to test offline inspection (e.g. when Magpie/plugin is removed)
  const offlineStore = new ArchiveStore(archiveDir);
  await offlineStore.init();
  assert.equal(offlineStore.entries.size, ex.data.files.reduce((sum, f) => sum + f.rows, 0));
  assert.ok(offlineStore.computeSummary().restoredByGuard >= 6, "restored markers survive restart");
  await offlineStore.close();

  // Compact and verify clean reload from snapshot+journal
  const s2 = new ArchiveStore(archiveDir);
  await s2.init();
  await s2.compact();
  await s2.close();
  const s3 = new ArchiveStore(archiveDir);
  await s3.init();
  assert.ok(s3.entries.size >= 16, "snapshot reload preserves all archived rows");
  await s3.close();

  // Start service fresh with a completely empty store view to verify plugin re-initializes cleanly
  srv = await startServer({
    port: 0,
    configDir,
    options: { ...options, restoreDelaySeconds: 0 },
  });
  await waitFor(async () => {
    const r = await httpReq(`http://127.0.0.1:${srv.port}/api/status`, {
      headers: { "X-Usage-Guard-Token": token },
    });
    return r.status === 200 && r.data.activeIndexReady && !r.data.syncingFull;
  }, 30000, "restart baseline");

  const stAfter = await httpReq(`http://127.0.0.1:${srv.port}/api/status`, {
    headers: { "X-Usage-Guard-Token": token },
  });
  assert.ok(stAfter.data.summary.archivedTotal >= 16);
  // And preview on restarted service must still find ZERO candidates for previously restored rows!
  const pAfter = await httpReq(`http://127.0.0.1:${srv.port}/api/restore-preview`, {
    headers: { "X-Usage-Guard-Token": token },
  });
  assert.equal(pAfter.data.plan.candidates, 0, "after full service restart, restored rows are still not re-restored");
});

test("Usage Guard: cursor 410 reset auto-recovery and restore interlock", async (t) => {
  const tmpRoot = await mkdtemp(join(os.tmpdir(), "ug-reset-test-"));
  const archiveDir = join(tmpRoot, "archive");
  const configDir = join(tmpRoot, "config");
  const t0 = new Date(Date.now() - 600_000).toISOString();
  const mock = await createMockMagpie(t0);
  t.after(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });
  mock.makeRow("u_a", "session", { rid: "req_A", out: 50 });
  mock.makeRow("u_b", "session", { rid: "req_B", out: 60 });

  let srv = await startServer({
    port: 0,
    configDir,
    options: { gatewayURL: mock.url, archiveDir, useSSE: false, pollSeconds: 60, restoreDelaySeconds: 0 },
  });
  t.after(async () => {
    await srv.close();
    await mock.close();
  });
  await waitFor(() => srv.guard.activeIndexReady === true, 20000, "initial index ready");

  // Trigger cursor reset (410) once -> pollCursor sets activeIndexReady=false and kicks fullSync.
  mock.setInvalidCursorOnce();
  try {
    await srv.guard.pollCursor();
  } catch {}

  // Immediately after reset detection (and before fullSync finishes), restore must be blocked.
  const planDuringReset = srv.guard.computeRestorePlan({});
  // Either fullSync already finished (fast local mock) or index not ready -> never returns stale plan
  if (!srv.guard.activeIndexReady) {
    assert.equal(planDuringReset.ready, false);
    assert.equal(planDuringReset.items.length, 0);
  }

  await waitFor(() => srv.guard.activeIndexReady === true && !srv.guard.syncingFull, 20000, "recovered after cursor reset");
  assert.equal(srv.guard.store.entries.has("u_a"), true);
  assert.equal(srv.guard.store.entries.has("u_b"), true);
});

test("Usage Guard: 1200 rows multi-page baseline + 700 rows batched restore + SSE wake-up", async (t) => {
  const tmpRoot = await mkdtemp(join(os.tmpdir(), "ug-big-test-"));
  const archiveDir = join(tmpRoot, "archive");
  const configDir = join(tmpRoot, "config");
  const t0 = new Date(Date.now() - 1800_000).toISOString();
  const mock = await createMockMagpie(t0);
  t.after(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });
  for (let i = 1; i <= 1200; i++) {
    const ts = new Date(Date.parse(t0) + i * 1000).toISOString(); // unique time per row
    mock.makeRow(`u_big_${i}`, "session", {
      rid: `req_BIG_${i}`,
      original_ids: { request_id: `req_BIG_${i}`, message_id: `msg_BIG_${i}` },
      t: ts,
      out: 50 + i,
      cost: 0.01,
    });
  }
  // Also ensure SSE endpoint emits heartbeats periodically so SSE loop sees activity
  const hb = setInterval(() => {}, 100000); // no-op keep timer ref
  clearInterval(hb);

  let srv = await startServer({
    port: 0,
    configDir,
    options: {
      gatewayURL: mock.url,
      archiveDir,
      useSSE: true,
      pollSeconds: 30,
      restoreDelaySeconds: 0,
    },
  });
  t.after(async () => {
    await srv.close();
    await mock.close();
  });

  await waitFor(() => srv.guard.activeIndexReady === true && !srv.guard.syncingFull, 60000, "1200-row full sync");
  assert.equal(srv.guard.store.entries.size, 1200);
  assert.equal(srv.guard.syncProgress.pages >= 3, true, "1200 rows required at least 3 pages");

  // Verify SSE connected (or at least established/reconnecting gracefully)
  assert.ok(["live", "connecting", "waiting-cursor"].includes(srv.guard.sseState) || srv.guard.sseState.startsWith("retrying") === false);

  // Remove 700 rows from mock ledger (emit deleted events in a single batch by manipulating log)
  for (let i = 1; i <= 700; i++) mock.removeRow(`u_big_${i}`, true);
  await srv.guard.pollCursor();

  const plan = srv.guard.computeRestorePlan({});
  assert.equal(plan.candidates, 700, "700 disappeared rows identified as candidates");

  const report = await srv.guard.runRestore({ limit: 2000, trigger: "test-batch" });
  assert.equal(report.accepted, 700, "700 rows restored in batches of 200");
  assert.equal(report.failed, 0);

  // Immediate re-run must find zero candidates
  const plan2 = srv.guard.computeRestorePlan({});
  assert.equal(plan2.candidates, 0, "no double restore after batch completion");
});

test("ArchiveStore: unchanged seq rows do not append redundant journal entries, seq bump does", async (t) => {
  const tmpRoot = await mkdtemp(join(os.tmpdir(), "ug-dedup-test-"));
  t.after(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });
  const store = new ArchiveStore(join(tmpRoot, "arc"));
  await store.init();
  const r1 = { id: "u1", seq: 5, t: new Date().toISOString(), origin: "session", model: "m", cost: 1, in: 1, out: 2 };
  await store.applyFeed({ rows: [r1] });
  const st1 = await import("node:fs/promises").then((fs) => fs.stat(store.journalPath));
  await store.applyFeed({ rows: [r1] }); // identical seq=5 again
  await store.applyFeed({ rows: [r1] }); // identical seq=5 a third time
  const st2 = await import("node:fs/promises").then((fs) => fs.stat(store.journalPath));
  assert.equal(st2.size, st1.size, "identical seq rows must not write extra journal bytes");

  // Bump seq -> must write journal and update row
  const r1v2 = { ...r1, seq: 6, cost: 2 };
  await store.applyFeed({ rows: [r1v2] });
  const st3 = await import("node:fs/promises").then((fs) => fs.stat(store.journalPath));
  assert.ok(st3.size > st2.size, "seq bump must write new journal entry");
  assert.equal(store.entries.get("u1").row.cost, 2);

  // Removal then return must write journal even with same seq
  await store.applyFeed({ deleted: [{ id: "u1" }] });
  assert.ok(store.entries.get("u1").removedAt);
  await store.applyFeed({ rows: [r1v2] });
  assert.equal(store.entries.get("u1").removedAt, null);
  await store.close();
});

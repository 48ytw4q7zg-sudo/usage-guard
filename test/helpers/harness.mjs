import { createServer, request } from "node:http";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, timeoutMs = 20000, label = "condition", intervalMs = 80) {
  const t0 = Date.now();
  let lastErr = null;
  while (Date.now() - t0 < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? ": " + lastErr.message : ""}`);
}

/** Deterministic PRNG (mulberry32) for reproducible property-based tests. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export async function httpReq(url, { method = "GET", headers = {}, body, raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = body === undefined ? null : Buffer.isBuffer(body) || typeof body === "string" ? Buffer.from(body) : Buffer.from(JSON.stringify(body));
    const req = request(
      u,
      {
        method,
        headers: {
          ...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          const text = buf.toString("utf8");
          let j = null;
          try {
            j = text ? JSON.parse(text) : null;
          } catch {}
          resolve({ status: res.statusCode, data: j, text, buffer: raw ? buf : undefined, headers: res.headers });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * In-memory mock of Magpie's official cursor + SSE + report API, with fault injection.
 * Never touches the real Magpie on port 3425.
 */
export async function createMockMagpie(t0Iso, { goldenPage = null, goldenPost = null } = {}) {
  const active = new Map();
  const log = [];
  const reportedRids = new Set();
  const sseClients = new Set();
  const stats = { getRequests: 0, postRequests: 0, postItemsReceived: 0, faultsInjected: 0, sseConnections: 0 };
  const postHistory = [];
  let cursorInvalidOnce = false;
  // Queue of one-shot or counted faults: { id?, matchPath?, method?, status, count, errorBody?, dropSocket?, poisonMatch? }
  const faultRules = [];

  const addFault = (rule) => {
    faultRules.push({ count: 1, ...rule });
  };

  const makeRow = (id, origin, over = {}) => {
    const prev = active.get(id);
    const seq = (prev?.seq || 0) + 1;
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

  const checkFaults = (req, url) => {
    for (let i = 0; i < faultRules.length; i++) {
      const f = faultRules[i];
      if (f.count <= 0) continue;
      if (f.method && f.method !== req.method) continue;
      if (f.matchPath && !url.pathname.includes(f.matchPath)) continue;
      if (f.cursorPrefix && !String(url.searchParams.get("cursor") || "").startsWith(f.cursorPrefix)) continue;
      if (f.acceptSSE && req.headers.accept !== "text/event-stream") continue;
      f.count--;
      stats.faultsInjected++;
      if (f.count <= 0) faultRules.splice(i, 1);
      return f;
    }
    return null;
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("ETag", '"mock-etag-v1"');
    const send = (code, obj) => {
      res.writeHead(code);
      res.end(JSON.stringify(obj));
    };
    if (url.pathname === "/api/hello") return send(200, { name: "magpie", version: "0.1.mock" });

    if (url.pathname === "/v1/magpie/usage/requests" && req.method === "GET") {
      stats.getRequests++;
      const fault = checkFaults(req, url);
      if (fault) {
        if (fault.dropSocket) {
          req.socket.destroy();
          return;
        }
        return send(fault.status || 500, fault.errorBody || { error: { code: `mock_${fault.status}`, message: `injected fault ${fault.status}` } });
      }

      if (req.headers.accept === "text/event-stream") {
        stats.sseConnections++;
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
        res.write(": connected\n\n");
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      const cursor = url.searchParams.get("cursor");
      if (url.searchParams.has("via") || url.searchParams.has("period")) {
        return send(400, { error: { code: "cursor_filter_changed", message: "filter params cannot be mixed with cursor" } });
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
        if (goldenPage && off === 0 && url.searchParams.get("limit") === "500" && slice.length === goldenPage.rows.length) {
          return send(200, {
            ...goldenPage,
            rows: slice.map((r, i) => ({ ...goldenPage.rows[i], ...r })),
            has_more: hasMore,
            next_cursor: hasMore ? `start:${off + limit}` : `pos:${log.length}`,
          });
        }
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
      return send(200, { rows, deleted, next_cursor: `pos:${endPos}`, has_more: endPos < log.length });
    }

    if (url.pathname === "/v1/magpie/usage/requests" && req.method === "POST") {
      stats.postRequests++;
      let raw = "";
      for await (const chunk of req) raw += chunk;
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {
        return send(400, { error: { message: "invalid JSON" } });
      }
      const list = Array.isArray(body) ? body : [body];
      postHistory.push(list.map((r) => ({ rid: r.rid, model: r.model, cost: r.cost })));
      stats.postItemsReceived += list.length;

      const fault = checkFaults(req, url);
      if (fault) {
        if (fault.dropSocket) {
          req.socket.destroy();
          return;
        }
        return send(fault.status || 503, fault.errorBody || { error: { message: `injected POST fault ${fault.status}`, type: `mock_${fault.status}` } });
      }
      // Simulate row-level poison rule (e.g. a provider rejects specific model in batch)
      if (activePoisonModel && list.some((r) => r.model === activePoisonModel)) {
        const badIdx = list.findIndex((r) => r.model === activePoisonModel);
        return send(400, { error: { message: `record ${badIdx}: model '${activePoisonModel}' is not allowed`, index: badIdx, param: "model" } });
      }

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
      if (goldenPost) {
        // Return fixture-shaped response to verify client parses it cleanly
        return send(200, goldenPost);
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
          t: r.t,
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

  let activePoisonModel = null;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    active,
    log,
    reportedRids,
    stats,
    postHistory,
    makeRow,
    removeRow,
    addFault,
    setPoisonModel(m) {
      activePoisonModel = m;
    },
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

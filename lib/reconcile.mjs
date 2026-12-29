import { sha256Hex, stableStringify } from "./crypto.mjs";

export function rowOrigin(r) {
  if (!r) return "other";
  if (typeof r.origin === "string" && r.origin) return r.origin;
  if (r.source === "reported") return "reported";
  if (r.source === "log") return "session";
  return r.origin ?? "other";
}

export function fpKey(r) {
  const model = r.model || r.req || "";
  const i = Number(r.in) || 0, o = Number(r.out) || 0, cr = Number(r.cache_read) || 0, cw = Number(r.cache_write) || 0;
  if (!model && i + o + cr + cw === 0) return null;
  return `${model}|${i}|${o}|${cr}|${cw}`;
}

export function origRequestId(r) {
  return (r?.original_ids && r.original_ids.request_id) || (r?.rid && !String(r.rid).startsWith("ug-") ? r.rid : null);
}

/**
 * Build a coarse token-bucket index over live rows so near-token matches are O(1)
 * instead of scanning 185k rows per candidate (#15 token approximate matching).
 */
export function buildLiveCoarseIndex(liveMap) {
  const m = new Map(); // model -> Map(bucketKey -> [{ t, in, out, cr, cw, origin, rid }])
  for (const row of liveMap.values()) {
    const model = row?.model || row?.req;
    if (!model) continue;
    const t = Date.parse(row.t || "");
    if (!Number.isFinite(t)) continue;
    const i = Number(row.in) || 0, o = Number(row.out) || 0, cr = Number(row.cache_read) || 0, cw = Number(row.cache_write) || 0;
    const key = `${Math.round(i / 200)}|${Math.round(o / 50)}`;
    let byB = m.get(model);
    if (!byB) m.set(model, (byB = new Map()));
    let arr = byB.get(key);
    if (!arr) byB.set(key, (arr = []));
    if (arr.length < 64) arr.push({ t, i, o, cr, cw, origin: rowOrigin(row), rid: row.rid });
  }
  return m;
}

/**
 * Compute a confidence score (0..100) that a missing archived row is already covered
 * by an active row in Magpie. Used for policy modes and audit review (#13, #14, #15).
 */
export function bestCoverageMatch(entry, ctx) {
  const { live, liveRids, liveReqIds, liveMsgIds, liveFp, coarseIndex, nowMs } = ctx;
  const r = entry.row || {};
  const origReq = origRequestId(r);
  if (live.has(entry.id)) return { score: 100, kind: "exact_live_id", detail: "id in live Magpie" };
  if (origReq && liveReqIds.has(origReq)) return { score: 100, kind: "request_id", detail: `request_id ${origReq}` };
  if (r.rid && liveRids.has(r.rid)) return { score: 100, kind: "rid", detail: `rid ${r.rid}` };
  const mid = r.original_ids?.message_id, resid = r.original_ids?.response_id || r.response_id;
  if ((mid && liveMsgIds.has(mid)) || (resid && liveMsgIds.has(resid))) {
    return { score: 95, kind: "message_id", detail: "message_id/response_id match" };
  }
  const ts = Date.parse(r.t || "");
  if (Number.isFinite(ts)) {
    const key = fpKey(r);
    const arr = key ? liveFp.get(key) : null;
    if (arr && arr.length) {
      let bestDt = Infinity;
      for (const t of arr) {
        const dt = Math.abs(t - ts);
        if (dt < bestDt) bestDt = dt;
      }
      if (bestDt <= 30_000) return { score: 88, kind: "fingerprint_30s", detail: `model+tokens exact, |Δt|=${Math.round(bestDt / 1000)}s` };
      if (bestDt <= 120_000) return { score: 80, kind: "fingerprint_120s", detail: `model+tokens exact, |Δt|=${Math.round(bestDt / 1000)}s` };
    }
    // Token near-match: same model, tokens within ±5%, Δt within 120s
    const model = r.model || r.req || "";
    const byB = model ? coarseIndex.get(model) : null;
    if (byB) {
      const i = Number(r.in) || 0, o = Number(r.out) || 0, cr = Number(r.cache_read) || 0, cw = Number(r.cache_write) || 0;
      const bi = Math.round(i / 200), bo = Math.round(o / 50);
      let best = null, bestScore = 0;
      for (let di = -1; di <= 1; di++) {
        for (let djo = -1; djo <= 1; djo++) {
          const cand = byB.get(`${bi + di}|${bo + djo}`);
          if (!cand) continue;
          for (const c of cand) {
            const dt = Math.abs(c.t - ts);
            if (dt > 120_000) continue;
            const denomI = Math.max(i, c.i, 1), denomO = Math.max(o, c.o, 1);
            const relI = Math.abs(c.i - i) / denomI, relO = Math.abs(c.o - o) / denomO;
            if (relI > 0.08 || relO > 0.08) continue;
            // Weight exactness of cache tokens lightly
            const relCr = Math.abs(c.cr - cr) / Math.max(cr, c.cr, 1);
            const score = Math.round(72 - (relI * 200 + relO * 200 + relCr * 60 + dt / 4000));
            if (score > bestScore) {
              bestScore = score;
              best = { score: Math.max(35, Math.min(75, score)), kind: "token_near_match", detail: `~tokens within ${Math.max(relI, relO).toFixed(3)}, |Δt|=${Math.round(dt / 1000)}s (${c.origin})` };
            }
          }
        }
      }
      if (best) return best;
    }
  }
  return { score: 0, kind: "none", detail: "no overlapping live row" };
}

export function computePlanHash(items, context = {}) {
  return sha256Hex(
    stableStringify({
      rids: items.map((i) => i.rid).sort(),
      archiveIds: items.map((i) => i.archiveId).sort(),
      context,
    }),
  );
}

/**
 * Build a 5+1 layer dedup funnel (counts + USD at each stage) (#74).
 */
export function buildFunnel(plan) {
  const s = plan.skipped;
  const sc = plan.skippedCostUSD || {};
  const costOf = (keys) => Math.round(keys.reduce((acc, k) => acc + (Number(sc[k]) || 0), 0) * 1e6) / 1e6;
  const keysAfterLive = ["stillInMagpie"];
  const keysValid = ["rejectedOrError", "emptyUsage", "invalidTime", "outsideDateRange", "outsideModelFilter", "missingModel"];
  const keysSettle = ["settleDelay", "abnormalPrice"];
  const keysIds = ["alreadyQueuedRestore", "dupRequestId", "dupMessageId"];
  const keysFp = ["dupFingerprint", "reviewPending"];
  const cLive = costOf(keysAfterLive);
  const cValid = costOf(keysValid);
  const cSettle = costOf(keysSettle);
  const cIds = costOf(keysIds);
  const cFp = costOf(keysFp);
  const totalInCost = Number(plan.checkedCostUSD ?? 0);
  const rem = (cost) => Math.max(0, Math.round((totalInCost - cost) * 1e6) / 1e6);
  return [
    {
      key: "inScope",
      zh: `范围内待核对记录（scope=${plan.scope}）`,
      en: "In-scope archived rows",
      count: plan.checked,
      filteredCount: 0,
      filteredCostUSD: 0,
      remainingCostUSD: rem(0),
    },
    {
      key: "afterLive",
      zh: `① 仍在 Magpie 活跃（剔除 ${s.stillInMagpie} 条）`,
      en: "1. Filter out rows still active in Magpie",
      count: Math.max(0, plan.checked - s.stillInMagpie),
      filteredCount: s.stillInMagpie,
      filteredCostUSD: cLive,
      remainingCostUSD: rem(cLive),
    },
    {
      key: "afterValid",
      zh: `② 排除失败/空用量/日期或模型过滤（剔除 ${keysValid.reduce((a, k) => a + s[k], 0)} 条）`,
      en: "2. Filter out errors, empty usage, out-of-range",
      count: Math.max(0, plan.checked - s.stillInMagpie - keysValid.reduce((a, k) => a + s[k], 0)),
      filteredCount: keysValid.reduce((a, k) => a + s[k], 0),
      filteredCostUSD: cValid,
      remainingCostUSD: rem(cLive + cValid),
    },
    {
      key: "afterSettle",
      zh: `③ 冷却观察期与异常价格检查（剔除 ${keysSettle.reduce((a, k) => a + s[k], 0)} 条）`,
      en: "3. Filter settle cooldown & abnormal price",
      count: Math.max(0, plan.checked - s.stillInMagpie - keysValid.reduce((a, k) => a + s[k], 0) - keysSettle.reduce((a, k) => a + s[k], 0)),
      filteredCount: keysSettle.reduce((a, k) => a + s[k], 0),
      filteredCostUSD: cSettle,
      remainingCostUSD: rem(cLive + cValid + cSettle),
    },
    {
      key: "afterIds",
      zh: `④ request_id / message_id / 队列去重（剔除 ${keysIds.reduce((a, k) => a + s[k], 0)} 条）`,
      en: "4. Filter request_id / message_id / queued duplicates",
      count: Math.max(
        0,
        plan.checked - s.stillInMagpie - keysValid.reduce((a, k) => a + s[k], 0) - keysSettle.reduce((a, k) => a + s[k], 0) - keysIds.reduce((a, k) => a + s[k], 0),
      ),
      filteredCount: keysIds.reduce((a, k) => a + s[k], 0),
      filteredCostUSD: cIds,
      remainingCostUSD: rem(cLive + cValid + cSettle + cIds),
    },
    {
      key: "candidates",
      zh: `⑤ 指纹/置信度判重后安全候选（剔除 ${s.dupFingerprint} 条，待审 ${s.reviewPending || 0} 条）`,
      en: "5. After fingerprint/confidence policy → safe candidates",
      count: plan.candidates,
      filteredCount: keysFp.reduce((a, k) => a + (s[k] || 0), 0),
      filteredCostUSD: cFp,
      remainingCostUSD: Number(plan.candidateCostUSD || 0),
    },
  ];
}

/** Cross-source alignment matrix: session/gateway/reported coverage groups (#13). */
export function crossSourceAlignment(guard) {
  const { live, activeIndexReady } = guard;
  const summary = {
    ready: activeIndexReady,
    groups: {
      session_live_only: 0,
      session_covered_by_gateway: 0,
      session_covered_by_reported: 0,
      session_missing_unresolved: 0,
      gateway_only: 0,
      reported_only: 0,
      rejected_archived: 0,
      multi_origin_live_groups: 0,
    },
    samples: {
      session_covered_by_gateway: [],
      session_covered_by_reported: [],
      session_missing_unresolved: [],
    },
  };
  // Index live gateway & reported rows by request_id for cross-source check
  const gwReq = new Set(), repReq = new Set();
  const reqOrigins = new Map(); // reqId -> Set(origin)
  if (activeIndexReady) {
    for (const r of live.values()) {
      const o = rowOrigin(r);
      if (o === "gateway") gwReq.add(r.rid || r.original_ids?.request_id);
      if (o === "reported") repReq.add(r.rid || r.original_ids?.request_id);
      const q = r.original_ids?.request_id || r.rid;
      if (q) {
        let st = reqOrigins.get(q);
        if (!st) reqOrigins.set(q, (st = new Set()));
        st.add(o);
      }
    }
    for (const st of reqOrigins.values()) {
      if (st.size > 1) summary.groups.multi_origin_live_groups++;
    }
  }
  for (const e of guard.store.entries.values()) {
    const r = e.row || {};
    if (r.rejected || Number(r.status) >= 400) {
      summary.groups.rejected_archived++;
      continue;
    }
    const o = rowOrigin(r);
    const req = origRequestId(r) || r.rid;
    if (o === "session") {
      if (activeIndexReady && live.has(e.id)) summary.groups.session_live_only++;
      else if (req && gwReq.has(req)) {
        summary.groups.session_covered_by_gateway++;
        if (summary.samples.session_covered_by_gateway.length < 20)
          summary.samples.session_covered_by_gateway.push({ id: e.id, t: r.t, model: r.model, rid: req });
      } else if (req && repReq.has(req)) {
        summary.groups.session_covered_by_reported++;
        if (summary.samples.session_covered_by_reported.length < 20)
          summary.samples.session_covered_by_reported.push({ id: e.id, t: r.t, model: r.model, rid: req });
      } else {
        // Only count as missing if not active (when index ready)
        if (!activeIndexReady || !live.has(e.id)) {
          summary.groups.session_missing_unresolved++;
          if (summary.samples.session_missing_unresolved.length < 20)
            summary.samples.session_missing_unresolved.push({ id: e.id, t: r.t, model: r.model, rid: req, removedAt: e.removedAt });
        }
      }
    } else if (o === "gateway") {
      summary.groups.gateway_only++;
    } else if (o === "reported") {
      summary.groups.reported_only++;
    }
  }
  return summary;
}

/** Per-Agent quadruple report: active / removed / restored / pending (#20). */
export function perAgentReport(guard) {
  const out = new Map();
  const now = Date.now();
  const settleMs = (guard.settings.restoreDelaySeconds || 0) * 1000;
  for (const e of guard.store.entries.values()) {
    const r = e.row || {};
    const agent = String(r.agentName || r.agent || "unknown");
    let a = out.get(agent);
    if (!a) out.set(agent, (a = { agent, archived: 0, active: 0, removed: 0, restored: 0, pending: 0, costUSD: 0, removedCostUSD: 0 }));
    const cost = Number(r.cost || 0) || 0;
    a.archived++;
    a.costUSD += cost;
    const inLive = guard.activeIndexReady ? guard.live.has(e.id) : null;
    const isRemoved = Boolean(e.removedAt) || inLive === false;
    if (inLive !== false) a.active++;
    if (isRemoved) {
      a.removed++;
      a.removedCostUSD += cost;
      const lastSeen = Date.parse(e.removedAt || e.lastSeenAt || r.t || "");
      const settled = Number.isFinite(lastSeen) ? now - lastSeen >= settleMs : true;
      if (!e.restoredAt && settled && !r.rejected && Number(r.status || 0) < 400) a.pending++;
    }
    if (e.restoredAt) a.restored++;
  }
  return [...out.values()]
    .map((a) => ({
      ...a,
      costUSD: Math.round(a.costUSD * 1e6) / 1e6,
      removedCostUSD: Math.round(a.removedCostUSD * 1e6) / 1e6,
    }))
    .sort((a, b) => b.costUSD - a.costUSD)
    .slice(0, 50);
}

/** Time-bucket gap detection for session rows (#11 空洞检测). */
export function detectSessionGaps(store, { days = 14 } = {}) {
  const cutoff = Date.now() - days * 86400_000;
  const buckets = new Map(); // 'YYYY-MM-DDTHH' -> count
  for (const e of store.entries.values()) {
    const r = e.row || {};
    if (rowOrigin(r) !== "session") continue;
    const t = Date.parse(r.t || "");
    if (!Number.isFinite(t) || t < cutoff) continue;
    const d = new Date(t);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}T${String(d.getHours()).padStart(2, "0")}`;
    buckets.set(key, (buckets.get(key) || 0) + 1);
  }
  const keys = [...buckets.keys()].sort();
  if (keys.length < 3) return { bucketsChecked: buckets.size, suspectGaps: [], note: "Insufficient session density data" };
  // Walk hour-by-hour between first and last active hour
  const toHourTs = (k) => {
    const [d, h] = k.split("T");
    const [y, m, dd] = d.split("-").map(Number);
    return new Date(y, m - 1, dd, Number(h), 0, 0).getTime();
  };
  const fmtHour = (ts) => {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}T${String(d.getHours()).padStart(2, "0")}`;
  };
  const first = toHourTs(keys[0]), last = toHourTs(keys[keys.length - 1]);
  const suspectGaps = [];
  let zeroRunStart = null;
  for (let ts = first; ts <= last; ts += 3600_000) {
    const c = buckets.get(fmtHour(ts)) || 0;
    if (c === 0) {
      if (zeroRunStart === null) zeroRunStart = ts;
    } else {
      if (zeroRunStart !== null && ts - zeroRunStart >= 3 * 3600_000 && suspectGaps.length < 30) {
        const prevActive = buckets.get(fmtHour(zeroRunStart - 3600_000)) || 0;
        suspectGaps.push({
          fromHour: fmtHour(zeroRunStart),
          toHour: fmtHour(ts - 3600_000),
          emptyHours: Math.round((ts - zeroRunStart) / 3600_000),
          adjacentHourRows: prevActive,
        });
      }
      zeroRunStart = null;
    }
  }
  return {
    bucketsChecked: buckets.size,
    suspectGaps,
    note: "零行时段也可能只是真实未使用；建议与 IDE/CLI 使用时段交叉核对后再判读。",
  };
}

/** Invariant snapshot for jump/spike detection (#9, #17). */
export function computeInvariants(guard) {
  const s = guard.store.computeSummary(guard.live, guard.activeIndexReady);
  let liveCost = 0;
  if (guard.activeIndexReady) {
    for (const r of guard.live.values()) liveCost += Number(r?.cost || 0) || 0;
  }
  return {
    computedAt: new Date().toISOString(),
    activeIndexReady: guard.activeIndexReady,
    archivedCount: s.archivedTotal,
    liveCount: guard.activeIndexReady ? guard.live.size : null,
    removedCount: s.removedFromMagpieKeptSafe,
    removedCostUSD: s.removedCostUSD,
    archivedCostUSD: Number(
      (
        (s.dual.nativeOnlyCostUSD || 0) +
        (s.dual.guardRestoredActiveCostUSD || 0) +
        (s.revertedInArchiveCostUSD || 0)
      ).toFixed(2),
    ),
    liveCostUSD: Number(liveCost.toFixed(2)),
  };
}

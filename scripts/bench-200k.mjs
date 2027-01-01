/**
 * Scale-configurable synthetic benchmark for Usage Guard archive, dedup & streaming export.
 * Zero external network and zero writes to Magpie. Uses a temp directory and cleans up.
 *
 * Usage:
 *   node scripts/bench-200k.mjs
 *   BENCH_ROWS=20000 node scripts/bench-200k.mjs    # smaller smoke run
 *   BENCH_ROWS=1000000 node scripts/bench-200k.mjs # one-million-row stress run
 */
import { mkdtemp, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";

import { ArchiveStore } from "../lib/store.mjs";
import { UsageGuard } from "../lib/guard.mjs";
import { crossSourceAlignment, perAgentReport, detectSessionGaps, computeInvariants } from "../lib/reconcile.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const TOTAL_ROWS = Number(process.env.BENCH_ROWS || 200_000);
if (!Number.isSafeInteger(TOTAL_ROWS) || TOTAL_ROWS < 1 || TOTAL_ROWS > 1_000_000) {
  throw new Error("BENCH_ROWS must be an integer from 1 to 1,000,000.");
}
const REMOVED_COUNT = Math.round(TOTAL_ROWS * 0.08); // 8% missing from Magpie
const BENCH_LABEL = TOTAL_ROWS === 200_000
  ? "200k"
  : TOTAL_ROWS >= 1_000_000 && TOTAL_ROWS % 1_000_000 === 0
    ? `${TOTAL_ROWS / 1_000_000}m`
    : String(TOTAL_ROWS);

const rbytes = (n) => (n / (1024 * 1024)).toFixed(1) + " MiB";

let sampledPeakRssMiB = 0;
function samplePeak() {
  const cur = process.memoryUsage().rss / 1048576;
  if (cur > sampledPeakRssMiB) sampledPeakRssMiB = cur;
}
function peakRssMiB() {
  samplePeak();
  return {
    currentMiB: Number((process.memoryUsage().rss / 1048576).toFixed(1)),
    sampledPeakProcessMiB: Number(sampledPeakRssMiB.toFixed(1)),
  };
}

async function timeIt(fn) {
  const m0 = process.memoryUsage().rss;
  const t0 = performance.now();
  const out = await fn();
  const ms = Math.round((performance.now() - t0) * 100) / 100;
  const m1 = process.memoryUsage().rss;
  return { ms, rssDeltaMiB: Number(((m1 - m0) / 1048576).toFixed(1)), out };
}

async function main() {
  const tmp = await mkdtemp(join(os.tmpdir(), "ug-bench-"));
  const archiveDir = join(tmp, "archive");
  const results = {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${process.platform} ${process.arch}`,
    totalRows: TOTAL_ROWS,
    removedRowsSimulated: REMOVED_COUNT,
    stages: {},
    rss: {},
  };

  console.log(`Usage Guard benchmark: ${TOTAL_ROWS.toLocaleString()} synthetic rows (${REMOVED_COUNT.toLocaleString()} simulated missing)...`);
  try {
    const store = new ArchiveStore(archiveDir);
    await store.init();

    // 1. WAL ingest with SHA-256 + fsync per 500-row batch
    const batchSize = 500;
    const baseTs = Date.UTC(2026, 9, 1, 0, 0, 0);
    const ingest = await timeIt(async () => {
      let seq = 1;
      for (let off = 0; off < TOTAL_ROWS; off += batchSize) {
        const n = Math.min(batchSize, TOTAL_ROWS - off);
        const rows = new Array(n);
        for (let k = 0; k < n; k++) {
          const idNum = off + k;
          const origin = idNum % 20 < 12 ? "session" : idNum % 20 < 17 ? "gateway" : "reported";
          const ts = new Date(baseTs + idNum * 3500).toISOString();
          rows[k] = {
            id: `bench-row-${idNum}`,
            seq: seq++,
            t: ts,
            origin,
            source: origin === "reported" ? "reported" : "log",
            agent: origin === "session" ? "claude-desktop" : origin === "gateway" ? "magpie" : "claude-code",
            provider: origin === "session" ? "session-unknown" : "anthropic",
            model: idNum % 5 === 0 ? "claude-sonnet-5" : "claude-opus-5-6",
            rid: `req_bench_${idNum}`,
            original_ids: { request_id: `req_bench_${idNum}`, message_id: `msg_bench_${idNum}` },
            session: `sess-bench-${idNum % 800}`,
            in: 100 + (idNum % 500),
            out: 200 + (idNum % 3000),
            cache_read: 5000 + (idNum % 50000),
            cache_write: idNum % 1000,
            cost: Number(((idNum % 700) * 0.00123).toFixed(6)),
            status: origin === "session" ? 0 : 200,
          };
        }
        await store.applyFeed({ rows });
        if (off % 10000 === 0) samplePeak();
      }
      return store.entries.size;
    });
    results.stages.walIngest = {
      ms: ingest.ms,
      rowsPerSec: Math.round(TOTAL_ROWS / (ingest.ms / 1000)),
      rssDeltaMiB: ingest.rssDeltaMiB,
    };
    results.rss.afterIngest = peakRssMiB();
    console.log(`  1. WAL ingest: ${ingest.ms} ms (${results.stages.walIngest.rowsPerSec.toLocaleString()} rows/s)`);

    // Simulate 8% deletion events (Magpie deleted feed)
    const delIds = [];
    for (let i = 0; i < REMOVED_COUNT; i++) delIds.push({ id: `bench-row-${Math.floor((i * TOTAL_ROWS) / REMOVED_COUNT)}` });
    const delStage = await timeIt(async () => {
      for (let off = 0; off < delIds.length; off += 1000) {
        await store.applyFeed({ deleted: delIds.slice(off, off + 1000) });
      }
    });
    results.stages.deleteMarkers = { ms: delStage.ms, count: delIds.length };

    // 2. Build live mirror (remaining 92% in live)
    const live = new Map();
    for (const [id, e] of store.entries) if (!e.removedAt) live.set(id, e.row);
    const guardLike = {
      store,
      live,
      activeIndexReady: true,
      settings: { restoreDelaySeconds: 0, restoreScope: "session", fingerprintPolicy: "strict", settleGatewaySeconds: 0, settleReportedSeconds: 0, amountBreakerUSD: 50, maxSingleCostUSD: 200 },
    };
    const ridsSet = new Set();
    for (const r of live.values()) if (r.rid) ridsSet.add(r.rid);
    const guard = Object.create(UsageGuard.prototype);
    Object.assign(guard, guardLike, {
      recentlyPostedRids: new Map(),
      metricsCounters: { dedupHitsTotal: 0, lastPlanCandidates: 0 },
      _lastPlan: null,
      liveReqIds: { has: () => false },
      liveMsgIds: { has: () => false },
      liveFp: new Map(),
      liveRids: { has: (k) => ridsSet.has(k) },
    });

    const sumT = await timeIt(() => store.computeSummary(live, true));
    results.stages.computeSummary = { ms: sumT.ms };

    const planMissingT = await timeIt(() => guard.computeRestorePlan({ scope: "all", includeSamples: false }));
    results.stages.restorePreview8PercentMissing = {
      ms: planMissingT.ms,
      candidates: planMissingT.out.candidates,
      funnelLayers: planMissingT.out.funnel.length,
    };

    const crossT = await timeIt(() => crossSourceAlignment(guard));
    results.stages.crossSourceAlignment = { ms: crossT.ms };

    const agentT = await timeIt(() => perAgentReport(guard));
    results.stages.perAgentReport = { ms: agentT.ms, agents: agentT.out.length };

    const gapT = await timeIt(() => detectSessionGaps(store, { days: 90 }));
    results.stages.gapDetection = { ms: gapT.ms, buckets: gapT.out.bucketsChecked };

    console.log(`  2. Dedup preview on 8% missing: ${planMissingT.ms} ms (candidates=${planMissingT.out.candidates})`);

    // 3. Compaction (snapshot + manifest sha256)
    const compactT = await timeIt(() => store.compact());
    const manifest = JSON.parse(await (await import("node:fs/promises")).readFile(join(archiveDir, "manifest.json"), "utf8"));
    const snapStat = await stat(join(archiveDir, manifest.snapshotFile));
    results.stages.compactSnapshot = {
      ms: compactT.ms,
      snapshotMiB: Number((snapStat.size / 1048576).toFixed(1)),
      sha256Recorded: Boolean(manifest.sha256),
    };
    await store.close();

    // 4. Cold reload from snapshot with SHA-256 verification
    const reloadStore = new ArchiveStore(archiveDir);
    const reloadT = await timeIt(() => reloadStore.init());
    results.stages.coldReloadSnapshot = {
      ms: reloadT.ms,
      entriesLoaded: reloadStore.entries.size,
      snapshotHashOk: reloadStore.integrity.snapshotHashOk,
      reloadPeakRssMiB: Math.round(reloadT.rssDeltaMiB),
    };
    results.rss.afterReload = peakRssMiB();
    console.log(`  3. Cold reload: ${reloadT.ms} ms (snapshotHashOk=${reloadStore.integrity.snapshotHashOk})`);

    // 5. Streaming export (JSONL + CSV + SHA-256 hashing of output files)
    const expT = await timeIt(() => reloadStore.exportReadable({ granularity: "month" }));
    let csvBytes = 0, jsonlBytes = 0;
    for (const f of expT.out.files) {
      csvBytes += (await stat(f.csv)).size;
      jsonlBytes += (await stat(f.jsonl)).size;
    }
    results.stages.streamingExportMonthly = {
      ms: expT.ms,
      monthFiles: expT.out.files.length,
      exportedRowsSum: expT.out.files.reduce((a, f) => a + f.rows, 0),
      csvMiB: Number((csvBytes / 1048576).toFixed(1)),
      jsonlMiB: Number((jsonlBytes / 1048576).toFixed(1)),
    };
    results.rss.afterExport = peakRssMiB();
    console.log(`  4. Streaming export: ${expT.ms} ms (JSONL ${results.stages.streamingExportMonthly.jsonlMiB} MiB, CSV ${results.stages.streamingExportMonthly.csvMiB} MiB)`);

    await reloadStore.close();
    await writeFile(join(tmp, "_done"), "1");
    // Persist benchmark report into docs/ (contains zero secrets or local paths)
    const docsDir = join(ROOT, "docs");
    await mkdir(docsDir, { recursive: true });
    const outPath = join(docsDir, `benchmark-${BENCH_LABEL}-results.json`);
    await writeFile(outPath, JSON.stringify(results, null, 2) + "\n");
    console.log(`Benchmark report written: ${outPath}`);
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((e) => {
  console.error("Benchmark failed:", e);
  process.exit(1);
});

import { mkdir, readdir, readFile, writeFile, copyFile, stat, rm } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { basename, join, resolve } from "node:path";
import { writeZipFromFiles, redactText, sha256Hex, localTzInfo } from "./crypto.mjs";
import { writeJSONAtomic, readJSONSafe, readLines } from "./store.mjs";
import { computeInvariants } from "./reconcile.mjs";

const nowISO = () => new Date().toISOString();

async function sha256File(path) {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    const s = createReadStream(path);
    s.on("data", (d) => h.update(d));
    s.on("error", reject);
    s.on("end", () => resolve(h.digest("hex")));
  });
}

async function writeJsonlSubset(entries, outPath) {
  return new Promise((resolve, reject) => {
    const ws = createWriteStream(outPath, { mode: 0o600 });
    ws.on("error", reject);
    ws.on("finish", resolve);
    let batch = [];
    for (const obj of entries) {
      batch.push(JSON.stringify(obj));
      if (batch.length >= 2000) {
        ws.write(batch.join("\n") + "\n");
        batch = [];
      }
    }
    if (batch.length) ws.write(batch.join("\n") + "\n");
    ws.end();
  });
}

async function finalizeBundle(outPath, innerSpecs) {
  // Compute inner SHA-256 manifest (for in-memory text specs and file specs)
  const sums = [];
  for (const s of innerSpecs) {
    if (s.text !== undefined) {
      sums.push(`${sha256Hex(Buffer.from(s.text, "utf8"))}  ${s.name}`);
    } else {
      sums.push(`${await sha256File(s.path)}  ${s.name}`);
    }
  }
  const fullSpecs = [...innerSpecs, { name: "SHA256SUMS.txt", text: sums.join("\n") + "\n" }];
  const res = await writeZipFromFiles(outPath, fullSpecs);
  const zipSha = await sha256File(outPath);
  return { path: outPath, file: basename(outPath), bytes: res.bytes, sha256: zipSha, entries: res.entries };
}

/** Audit Bundle for a given month (#53): slice, summary, receipts, invariants, SHA256 manifest. */
export async function createAuditBundle({ store, guard, month }) {
  const m = String(month || nowISO().slice(0, 7)).slice(0, 7);
  const bundlesDir = join(store.dir, "exports", "bundles");
  await mkdir(bundlesDir, { recursive: true, mode: 0o700 });
  const stamp = nowISO().replace(/[:.]/g, "-");
  const outPath = join(bundlesDir, `audit-${m}-${stamp}.zip`);
  const tmpDir = join(store.dir, "exports", `.tmp-audit-${randomUUID()}`);
  await mkdir(tmpDir, { recursive: true });

  try {
    const rows = [];
    for (const e of store.entries.values()) {
      if (String(e.row?.t || "").slice(0, 7) === m) rows.push(e);
    }
    rows.sort((a, b) => String(a.row?.t || "").localeCompare(String(b.row?.t || "")));
    const slicePath = join(tmpDir, `slice-${m}.jsonl`);
    const ws = createWriteStream(slicePath, { mode: 0o600 });
    await new Promise((resolve, reject) => {
      ws.on("error", reject);
      ws.on("finish", resolve);
      let buf = [];
      for (const e of rows) {
        buf.push(JSON.stringify({ ...e.row, _guard: { archivedAt: e.firstSeenAt, removedAt: e.removedAt, restoredAt: e.restoredAt, restoredRid: e.restoredRid, batchId: e.restoredBatchId || null } }));
        if (buf.length >= 2000) { ws.write(buf.join("\n") + "\n"); buf = []; }
      }
      if (buf.length) ws.write(buf.join("\n") + "\n");
      ws.end();
    });

    const manifest = (await readJSONSafe(store.manifestPath, null)) || {};
    const invariants = computeInvariants(guard);
    const restoreReceipts = [];
    try {
      const rFiles = (await readdir(store.receiptsDir)).filter((f) => f.endsWith(".json")).sort().slice(-50);
      for (const f of rFiles) {
        const j = await readJSONSafe(join(store.receiptsDir, f), null);
        if (j) restoreReceipts.push(j);
      }
    } catch {}

    const innerSpecs = [
      { name: `slice-${m}.jsonl`, path: slicePath },
      { name: "manifest.json", text: JSON.stringify(manifest, null, 2) },
      { name: "summary.json", text: JSON.stringify(store.computeSummary(guard.live, guard.activeIndexReady), null, 2) },
      { name: "invariants.json", text: JSON.stringify(invariants, null, 2) },
      { name: "reconcile-receipts.json", text: JSON.stringify(restoreReceipts, null, 2) },
      {
        name: "AUDIT-NOTE.txt",
        text:
          `Usage Guard Audit Bundle\nMonth: ${m}\nGenerated: ${nowISO()}\n` +
          `Rows in slice: ${rows.length}\nVerify contents against SHA256SUMS.txt.\n` +
          `Origin=reported rows with rid starting 'ug-' were restored by usage-guard.\n`,
      },
    ];
    return await finalizeBundle(outPath, innerSpecs);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Pre-uninstall bundle (#9): snapshot + tail journal + manifest + summary so an agent can be uninstalled safely. */
export async function createPreUninstallBundle({ store, guard }) {
  await store.forceSaveState().catch(() => {});
  const bundlesDir = join(store.dir, "exports", "bundles");
  await mkdir(bundlesDir, { recursive: true, mode: 0o700 });
  const stamp = nowISO().replace(/[:.]/g, "-");
  const outPath = join(bundlesDir, `pre-uninstall-${stamp}.zip`);

  const manifest = (await readJSONSafe(store.manifestPath, null)) || {};
  const innerSpecs = [];
  if (manifest.snapshotFile) {
    const snapPath = join(store.dir, manifest.snapshotFile);
    innerSpecs.push({ name: manifest.snapshotFile, path: snapPath });
  }
  // Include current journal tail if present
  try {
    const st = await stat(store.journalPath);
    if (st.size > 0) innerSpecs.push({ name: "journal.ndjson", path: store.journalPath });
  } catch {}
  innerSpecs.push(
    { name: "manifest.json", text: JSON.stringify(manifest, null, 2) },
    { name: "state.json", text: JSON.stringify(store.state || {}, null, 2) },
    { name: "summary.json", text: JSON.stringify(store.computeSummary(guard.live, guard.activeIndexReady), null, 2) },
    {
      name: "PRE-UNINSTALL-README.txt",
      text:
        "Usage Guard Pre-Uninstall Bundle\n" +
        `Created: ${nowISO()}\n` +
        `Archived rows at snapshot time: ${store.entries.size}\n` +
        "Contents:\n" +
        "  - snapshot-*.ndjson : one JSON object per archived usage row ({schemaVersion, entry})\n" +
        "  - journal.ndjson    : append-only tail journal after snapshot (each line has SHA-256 'h')\n" +
        "  - manifest.json     : snapshot filename, sha256 and nextRev\n" +
        "  - state.json        : last committed Magpie cursor\n" +
        "  - summary.json      : aggregated counts & costs\n" +
        "  - SHA256SUMS.txt    : sha256 of every file above\n\n" +
        "Keep this ZIP outside your agent directory. Restore individual rows into Magpie via\n" +
        "POST /v1/magpie/usage/requests if ever needed (see README for field mapping).\n",
    },
  );
  return await finalizeBundle(outPath, innerSpecs);
}

/** Sanitized diagnostic bundle for issues (#61, #72). */
export async function createDiagnosticBundle({ store, guard, logger, port }) {
  const bundlesDir = join(store.dir, "exports", "bundles");
  await mkdir(bundlesDir, { recursive: true, mode: 0o700 });
  const stamp = nowISO().replace(/[:.]/g, "-");
  const outPath = join(bundlesDir, `diagnostic-${stamp}.zip`);

  const sanitize = (v) => {
    try {
      return JSON.parse(redactText(JSON.stringify(v)));
    } catch {
      return { error: "serialization failed" };
    }
  };
  const status = guard.status();
  const recentLogs = logger ? await logger.readToday(150) : [];
  const innerSpecs = [
    { name: "status.json", text: JSON.stringify(sanitize(status), null, 2) },
    { name: "settings.json", text: JSON.stringify(sanitize(guard.settings), null, 2) },
    { name: "store-integrity.json", text: JSON.stringify(store.integrity, null, 2) },
    { name: "invariants.json", text: JSON.stringify(computeInvariants(guard), null, 2) },
    { name: "recent-logs.json", text: JSON.stringify(recentLogs, null, 2) },
    {
      name: "environment.json",
      text: JSON.stringify(
        {
          node: process.version,
          platform: process.platform,
          arch: process.arch,
          pid: process.pid,
          port,
          generatedAt: nowISO(),
          archiveSizeSummary: { entries: store.entries.size, memoryRssMiB: Math.round(process.memoryUsage().rss / 1048576) },
        },
        null,
        2,
      ),
    },
    {
      name: "README.txt",
      text: "Sanitized Usage Guard diagnostic bundle. Tokens, keys and user profile paths are redacted. Review before posting to a public GitHub issue.\n",
    },
  ];
  return await finalizeBundle(outPath, innerSpecs);
}

/**
 * Mirror snapshots & key metadata to secondary directories (other disk / NAS / sync folder) (#2).
 * Only copies snapshot when a new snapshot filename appears (dedup by manifest sha256).
 */
export async function syncMirrors({ store, mirrorDirs = [], logger = null }) {
  const results = [];
  if (!Array.isArray(mirrorDirs) || !mirrorDirs.length) return results;
  const manifest = (await readJSONSafe(store.manifestPath, null)) || null;
  const summary = store.computeSummary();
  const primaryDir = resolve(store.dir).toLowerCase();

  for (const rawDir of mirrorDirs.slice(0, 4)) {
    const dirStr = String(rawDir || "").trim();
    if (!dirStr) continue;
    const targetDir = resolve(dirStr);
    if (resolve(targetDir).toLowerCase() === primaryDir || targetDir.toLowerCase().startsWith(primaryDir + "\\")) {
      results.push({ dir: targetDir, ok: false, skipped: true, error: "Mirror directory must be outside and different from primary archiveDir" });
      continue;
    }
    try {
      await mkdir(targetDir, { recursive: true });
      let copiedSnapshot = false;
      let sha256Verified = null;
      if (manifest?.snapshotFile && manifest?.sha256) {
        const dstSnap = join(targetDir, manifest.snapshotFile);
        const existing = await stat(dstSnap).catch(() => null);
        if (!existing) {
          await copyFile(join(store.dir, manifest.snapshotFile), dstSnap);
          copiedSnapshot = true;
        }
        const digest = await sha256File(dstSnap);
        sha256Verified = digest === manifest.sha256;
      }
      await writeJSONAtomic(join(targetDir, "summary.json"), summary);
      await writeJSONAtomic(join(targetDir, "_mirror-meta.json"), {
        mirroredAt: nowISO(),
        primaryArchiveDir: redactText(store.dir),
        snapshotFile: manifest?.snapshotFile || null,
        snapshotSha256: manifest?.sha256 || null,
        copiedSnapshotThisRun: copiedSnapshot,
        sha256Verified,
      });
      logger?.info("mirror_sync_ok", { dir: targetDir, copiedSnapshot, sha256Verified });
      results.push({ dir: targetDir, ok: true, copiedSnapshot, sha256Verified });
    } catch (e) {
      logger?.error("mirror_sync_failed", { dir: targetDir, error: e.message });
      results.push({ dir: targetDir, ok: false, error: e.message });
    }
  }
  return results;
}

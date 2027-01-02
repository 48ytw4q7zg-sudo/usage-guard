import { createReadStream, createWriteStream } from "node:fs";
import {
  appendFile,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createInterface } from "node:readline";
import { createGzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import { dirname, join, basename } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { opHash, withOpHash, sha256Hex, sha256Short, localTzInfo, sanitizeRow, sanitizeForAudit, SCHEMA_VERSION } from "./crypto.mjs";

export { SCHEMA_VERSION };

export async function readJSONSafe(path, fallback = null) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return fallback;
  }
}

export async function readJSONStrictIfExists(path, fallback = null) {
  let raw;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return fallback;
    throw error;
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    const wrapped = new Error(`Invalid JSON in ${basename(path)}; refusing unsafe recovery.`);
    wrapped.cause = error;
    throw wrapped;
  }
}

const MISSING_ARCHIVE_MANIFEST = Symbol("missing archive manifest");

async function readArchiveManifest(path, archiveDir) {
  const manifest = await readJSONStrictIfExists(path, MISSING_ARCHIVE_MANIFEST);
  if (manifest === MISSING_ARCHIVE_MANIFEST) {
    const files = await readdir(archiveDir);
    if (files.some((file) => /^snapshot-[0-9]+-[0-9]+[.]ndjson$/.test(file))) {
      throw new Error("Archive snapshots exist but archive manifest is missing; refusing to start with an empty archive.");
    }
    return null;
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("Archive manifest must be a JSON object.");
  }
  if (typeof manifest.snapshotFile !== "string"
      || !/^snapshot-[0-9]+-[0-9]+[.]ndjson$/.test(manifest.snapshotFile)) {
    throw new Error("Archive manifest contains an invalid snapshot filename.");
  }
  if (manifest.sha256 != null
      && (typeof manifest.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(manifest.sha256))) {
    throw new Error("Archive manifest contains an invalid snapshot SHA-256 digest.");
  }
  if (manifest.nextRev !== undefined
      && (!Number.isSafeInteger(manifest.nextRev) || manifest.nextRev < 0)) {
    throw new Error("Archive manifest contains an invalid nextRev value.");
  }
  return manifest;
}

export async function writeJSONAtomic(path, value, mode = 0o600) {
  const serialized = JSON.stringify(value, null, 2);
  if (serialized === undefined) {
    throw new TypeError("Value is not JSON serializable.");
  }

  const parent = dirname(path);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomUUID()}.tmp`;
  let handle = null;

  try {
    // Exclusive creation prevents following/reusing a pre-existing temp path.
    handle = await open(tmp, "wx", mode);
    await handle.writeFile(serialized, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;

    // The target is replaced only after the complete temp file is flushed.
    await rename(tmp, path);

    // Persist the directory entry where the platform supports directory fsync.
    let directoryHandle = null;
    try {
      directoryHandle = await open(parent, "r");
      await directoryHandle.sync();
    } catch (error) {
      if (!["EINVAL", "EISDIR", "ENOTSUP", "EPERM", "EACCES", "EBADF"].includes(error?.code)) {
        throw error;
      }
    } finally {
      await directoryHandle?.close().catch(() => {});
    }
  } catch (error) {
    await handle?.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

export async function readLines(path, onLine) {
  try {
    await stat(path);
  } catch {
    return;
  }
  const rl = createInterface({
    input: createReadStream(path, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    if (!line) continue;
    onLine(line);
  }
}

async function sha256File(path) {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    const s = createReadStream(path);
    s.on("data", (d) => h.update(d));
    s.on("error", reject);
    s.on("end", () => resolve(h.digest("hex")));
  });
}

export async function writeStreamChunk(ws, chunk) {
  if (ws.write(chunk, typeof chunk === "string" ? "utf8" : undefined)) return;
  await new Promise((resolve, reject) => {
    const cleanup = () => {
      ws.removeListener("drain", onDrain);
      ws.removeListener("error", onError);
      ws.removeListener("close", onClose);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Writable stream closed before its buffered data drained"));
    };
    ws.once("drain", onDrain);
    ws.once("error", onError);
    ws.once("close", onClose);
  });
}

async function finishStream(ws) {
  await new Promise((resolve, reject) => {
    const cleanup = () => {
      ws.removeListener("finish", onFinish);
      ws.removeListener("error", onError);
      ws.removeListener("close", onClose);
    };
    const onFinish = () => {
      cleanup();
      resolve();
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Writable stream closed before finishing"));
    };
    ws.once("finish", onFinish);
    ws.once("error", onError);
    ws.once("close", onClose);
    ws.end();
  });
}

const nowISO = () => new Date().toISOString();

function csvEsc(v) {
  let s = v === null || v === undefined ? "" : String(v);
  // Neutralize spreadsheet formulas in untrusted text cells. Keep actual numeric
  // values numeric so negative costs/adjustments remain usable in spreadsheets.
  if (typeof v !== "number") {
    const first = s.replace(/^[\s\u0000]+/u, "");
    if (/^[=+@-]/.test(first)) s = "'" + s;
  }
  return /[",\r\n]/.test(s) ? "\"" + s.replace(/"/g, '""') + "\"" : s;
}

const CSV_HEADER =
  "t,origin,agent,provider,model,req,served,in,out,cache_read,cache_write,cache_write_1h,cost_usd,status,session,rid,magpie_id,archived_at,removed_from_magpie_at,restored_at,restored_rid,reverted_in_archive,schema_version,adjustment";

function originOf(r) {
  return r.origin || (r.source === "reported" ? "reported" : r.source === "log" ? "session" : "other");
}

function isRejectedRow(r) {
  const st = Number(r.status || 0);
  return Boolean(r.rejected) || (st >= 400 && st <= 599);
}

function exportRowJson(e) {
  const tz = localTzInfo(new Date(e.row?.t || Date.now()));
  return {
    ...e.row,
    _guard: {
      schemaVersion: e.schemaVersion || 1,
      archivedAt: e.firstSeenAt,
      removedFromMagpieAt: e.removedAt,
      restoredAt: e.restoredAt,
      restoredRid: e.restoredRid,
      restoredBatchId: e.restoredBatchId || null,
      restoredBy: e.restoredAt ? "usage-guard" : null,
      revertedInArchive: Boolean(e.revertedInArchive),
      revertedAt: e.revertedAt || null,
      tzOffsetMinutes: tz.offsetMinutes,
      tEpochMs: Date.parse(e.row?.t || "") || null,
      revisionOfSeq: e.revisionOfSeq ?? null,
    },
  };
}

function exportCsvRow(e, redact = false) {
  const r = e.row || {};
  const sid = r.session || r.original_ids?.session_id || "";
  return [
    r.t,
    originOf(r),
    r.agent,
    r.provider,
    r.model,
    r.req,
    r.served,
    r.in ?? 0,
    r.out ?? 0,
    r.cache_read ?? 0,
    r.cache_write ?? 0,
    r.cache_write_1h ?? 0,
    r.cost ?? 0,
    r.status ?? "",
    redact ? (sid ? "s_" + sha256Short(sid, 12) : "") : sid,
    redact ? (r.rid ? "r_" + sha256Short(r.rid, 12) : "") : r.rid || "",
    r.id || e.id,
    e.firstSeenAt,
    e.removedAt || "",
    e.restoredAt || "",
    e.restoredRid || "",
    e.revertedInArchive ? 1 : 0,
    e.schemaVersion || 1,
    Number(r.cost || 0) < 0 || e.adjustment ? 1 : 0,
  ]
    .map(csvEsc)
    .join(",");
}

/**
 * Durable append-only archive of Magpie ledger rows.
 * - WAL with per-line SHA-256 and fsync BEFORE cursor advance.
 * - Corrupt or hash-mismatched lines are never silently dropped: they go to quarantine/.
 * - Snapshots carry manifest sha256 and are verified on startup.
 * - `deleted` from Magpie only sets `removedAt`; rows are never physically deleted.
 */
export class ArchiveStore {
  constructor(archiveDir, { logger = null, magpieApiVersion = null } = {}) {
    this.dir = archiveDir;
    this.logger = logger;
    this.magpieApiVersion = magpieApiVersion;
    this.entries = new Map(); // id -> entry
    this.revCounter = 1;
    this.journalPath = join(archiveDir, "journal.ndjson");
    this.statePath = join(archiveDir, "state.json");
    this.manifestPath = join(archiveDir, "manifest.json");
    this.settingsPath = join(archiveDir, "guard-settings.json");
    this.exportDir = join(archiveDir, "exports");
    this.quarantineDir = join(archiveDir, "quarantine");
    this.metaDir = join(archiveDir, "meta");
    this.auditDir = join(archiveDir, "audit");
    this.receiptsDir = join(archiveDir, "restore-batches");
    this._io = Promise.resolve();
    this._lastStateWrite = 0;
    this._lastCompactAt = Date.now();
    this.dirtySinceCompact = 0;
    this.integrity = {
      snapshotHashOk: null,
      snapshotLines: 0,
      journalLinesApplied: 0,
      legacyJournalLines: 0,
      quarantinedLines: 0,
      warnings: [],
    };
    this._exportHashCache = new Map(); // path -> { size, mtimeMs, sha256 }
    // Month buckets avoid sorting/scanning the entire archive for the first page.
    this._queryMonthIds = new Map(); // YYYY-MM -> Set<id>
    this._queryEntryMonth = new Map(); // id -> YYYY-MM
    this._queryMonthSorted = new Map(); // YYYY-MM -> sorted id[]
    this._queryMonthDirty = new Set();
  }

  _enqueue(fn) {
    const next = this._io.then(fn, fn);
    this._io = next.catch(() => {});
    return next;
  }

  _monthForEntry(entry) {
    const value = String(entry?.row?.t || "");
    const match = /^(\d{4}-\d{2})/.exec(value);
    return match?.[1] || "unknown";
  }

  _indexEntry(entry) {
    if (!entry || typeof entry.id !== "string") return;
    const month = this._monthForEntry(entry);
    const previous = this._queryEntryMonth.get(entry.id);
    if (previous && previous !== month) {
      const oldBucket = this._queryMonthIds.get(previous);
      oldBucket?.delete(entry.id);
      if (oldBucket?.size === 0) {
        this._queryMonthIds.delete(previous);
        this._queryMonthSorted.delete(previous);
        this._queryMonthDirty.delete(previous);
      } else {
        this._queryMonthDirty.add(previous);
      }
    }
    let bucket = this._queryMonthIds.get(month);
    if (!bucket) {
      bucket = new Set();
      this._queryMonthIds.set(month, bucket);
    }
    bucket.add(entry.id);
    this._queryEntryMonth.set(entry.id, month);
    this._queryMonthDirty.add(month);
  }

  _rebuildQueryIndex() {
    this._queryMonthIds.clear();
    this._queryEntryMonth.clear();
    this._queryMonthSorted.clear();
    this._queryMonthDirty.clear();
    for (const entry of this.entries.values()) this._indexEntry(entry);
  }

  *iterateEntriesRecent() {
    const months = [...this._queryMonthIds.keys()].sort((a, b) => {
      if (a === "unknown") return 1;
      if (b === "unknown") return -1;
      return b.localeCompare(a);
    });
    for (const month of months) {
      const bucket = this._queryMonthIds.get(month);
      if (!bucket?.size) continue;
      let ids = this._queryMonthSorted.get(month);
      if (!ids || this._queryMonthDirty.has(month)) {
        ids = [...bucket].sort((a, b) =>
          String(this.entries.get(b)?.row?.t || "").localeCompare(
            String(this.entries.get(a)?.row?.t || ""),
          ),
        );
        this._queryMonthSorted.set(month, ids);
        this._queryMonthDirty.delete(month);
      }
      for (const id of ids) {
        const entry = this.entries.get(id);
        if (entry) yield entry;
      }
    }
  }

  async _quarantine(rawLine, reason, source = "journal") {
    await mkdir(this.quarantineDir, { recursive: true, mode: 0o700 });
    const at = nowISO();
    const day = at.slice(0, 10);
    const raw = String(rawLine);
    // Quarantine is a diagnostic record, not a second copy of potentially
    // sensitive WAL/snapshot content. Keep integrity metadata only.
    const rec = {
      schemaVersion: SCHEMA_VERSION,
      at,
      source,
      reason,
      rawLength: raw.length,
      rawSha256: sha256Hex(raw),
    };
    await appendFile(join(this.quarantineDir, `quarantine-${day}.ndjson`), JSON.stringify(rec) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    this.integrity.quarantinedLines++;
    this.logger?.warn("quarantine_line", { source, reason, rawSha256: rec.rawSha256 });
  }

  _applyOp(op, rev) {
    if (op.op === "upsert" && op.entry?.id) {
      const e = op.entry;
      const cur = this.entries.get(e.id);
      if (!cur || (cur._rev || 0) < rev) {
        this.entries.set(e.id, e);
      }
    } else if (op.op === "remove" && op.id) {
      const cur = this.entries.get(op.id);
      if (cur && (cur._rev || 0) < rev) {
        cur.removedAt = op.at || nowISO();
        cur.removedCount = op.removedCount ?? (cur.removedCount || 0) + 1;
        cur._rev = rev;
      }
    } else if (op.op === "restore" && op.id) {
      const cur = this.entries.get(op.id);
      if (cur && (cur._rev || 0) < rev) {
        cur.restoredRid = op.rid || cur.restoredRid || null;
        cur.restoredAt = op.at || nowISO();
        if (op.batchId) cur.restoredBatchId = op.batchId;
        cur._rev = rev;
      }
    } else if (op.op === "revert" && op.id) {
      const cur = this.entries.get(op.id);
      if (cur && (cur._rev || 0) < rev) {
        cur.revertedInArchive = Boolean(op.reverted);
        cur.revertedAt = op.reverted ? op.at || nowISO() : null;
        cur._rev = rev;
      }
    }
  }

  async init() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await mkdir(join(this.dir, "exports"), { recursive: true });
    await mkdir(this.quarantineDir, { recursive: true, mode: 0o700 });
    await mkdir(this.metaDir, { recursive: true, mode: 0o700 });
    await mkdir(this.auditDir, { recursive: true, mode: 0o700 });
    await mkdir(this.receiptsDir, { recursive: true, mode: 0o700 });

    const manifest = await readArchiveManifest(this.manifestPath, this.dir);
    let maxRev = 0;
    if (manifest?.snapshotFile) {
      const snapPath = join(this.dir, manifest.snapshotFile);
      let digest;
      try {
        // A manifest-referenced snapshot is authoritative. Never turn a missing,
        // unreadable, or hash-mismatched snapshot into an empty/partial archive.
        digest = await sha256File(snapPath);
      } catch (error) {
        this.integrity.snapshotHashOk = false;
        this.integrity.warnings.push(`Snapshot unreadable: ${error.message}`);
        throw new Error(`Snapshot unreadable (${manifest.snapshotFile}); refusing unsafe recovery.`, { cause: error });
      }
      if (manifest.sha256) {
        this.integrity.snapshotHashOk = digest === manifest.sha256.toLowerCase();
        if (!this.integrity.snapshotHashOk) {
          const warning = `Snapshot SHA-256 mismatch on ${manifest.snapshotFile}; refusing unsafe recovery.`;
          this.integrity.warnings.push(warning);
          this.logger?.error("snapshot_hash_mismatch", { file: manifest.snapshotFile });
          throw new Error(warning);
        }
      }
      const snapshotBad = [];
      await readLines(snapPath, (line) => {
        try {
          const obj = JSON.parse(line);
          const e = obj?.entry || obj;
          if (!e || typeof e.id !== "string" || !e.row || typeof e.row !== "object" || Array.isArray(e.row)) {
            snapshotBad.push({ line, reason: "snapshot_invalid_record" });
            return;
          }
          if (!this.entries.has(e.id) || (e._rev || 0) >= (this.entries.get(e.id)._rev || 0)) {
            this.entries.set(e.id, e);
            if ((e._rev || 0) > maxRev) maxRev = e._rev || 0;
            this.integrity.snapshotLines++;
          }
        } catch {
          snapshotBad.push({ line, reason: "snapshot_parse_error" });
        }
      });
      if (snapshotBad.length) {
        for (const bad of snapshotBad) {
          await this._quarantine(bad.line, bad.reason, "snapshot");
        }
        this.entries.clear();
        this.integrity.snapshotLines = 0;
        const warning = `Snapshot contains ${snapshotBad.length} malformed or invalid record(s); refusing unsafe recovery.`;
        this.integrity.warnings.push(warning);
        throw new Error(warning);
      }
    }

    const journalBad = [];
    await readLines(this.journalPath, (line) => {
      let op;
      try {
        op = JSON.parse(line);
      } catch {
        journalBad.push({ line, reason: "journal_torn_or_invalid_json" });
        return;
      }
      if (op && typeof op.h === "string") {
        const { h, ...rest } = op;
        const expected = opHash(rest);
        if (h !== expected) {
          journalBad.push({ line, reason: "journal_hash_mismatch" });
          return;
        }
      } else {
        this.integrity.legacyJournalLines++;
      }
      const rev = Number(op.rev || 0);
      if (rev > maxRev) maxRev = rev;
      this._applyOp(op, rev);
      this.integrity.journalLinesApplied++;
    });
    for (const b of journalBad) {
      await this._quarantine(b.line, b.reason, "journal");
    }
    await this._repairJournalTailBoundary();
    this._rebuildQueryIndex();

    this.revCounter = Math.max(maxRev, manifest?.nextRev || 0) + 1;
    this.state = (await readJSONSafe(this.statePath, {})) || {};
    this.userSettings = (await readJSONSafe(this.settingsPath, {})) || {};
    await this._enqueue(() => Promise.resolve());
    if (this.integrity.quarantinedLines > 0) {
      await this.recordAudit("quarantine_on_startup", {
        quarantinedLines: this.integrity.quarantinedLines,
        snapshotHashOk: this.integrity.snapshotHashOk,
      });
    }
  }

  async saveUserSettings(patch) {
    this.userSettings = { ...(this.userSettings || {}), ...patch, updatedAt: nowISO() };
    await writeJSONAtomic(this.settingsPath, this.userSettings);
    return this.userSettings;
  }

  // A crash or ENOSPC can leave a valid or invalid final WAL fragment without a
  // newline. Quarantine is recorded during init; terminate that fragment before
  // allowing any new append so later records cannot be concatenated onto it.
  async _repairJournalTailBoundary() {
    let handle;
    try {
      handle = await open(this.journalPath, "a+");
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    try {
      const info = await handle.stat();
      if (info.size === 0) return;
      const lastByte = Buffer.alloc(1);
      const readResult = await handle.read(lastByte, 0, 1, info.size - 1);
      if (readResult.bytesRead === 1 && lastByte[0] !== 0x0a) {
        await handle.write("\n");
        await handle.sync();
      }
    } finally {
      await handle.close();
    }
  }

  // Serialize WAL appends with fsync so cursor never advances past unflushed data.
  _writeJournalOps(ops) {
    if (!ops.length) return Promise.resolve();
    const lines = ops.map((o) => JSON.stringify(withOpHash(o))).join("\n") + "\n";
    return this._enqueue(async () => {
      await mkdir(this.dir, { recursive: true });
      const fh = await open(this.journalPath, "a", 0o600);
      try {
        await fh.writeFile(lines, "utf8");
        await fh.sync(); // fsync durable before returning
      } finally {
        await fh.close();
      }
      this.dirtySinceCompact += ops.length;
    });
  }

  async applyFeed({ rows = [], deleted = [] } = {}) {
    // Stage only touched ids. Cloning the million-row Map on every feed batch
    // made steady-state sync O(total archive size) even for a small delta.
    const stagedEntries = new Map();
    const getStagedEntry = (id) => stagedEntries.has(id) ? stagedEntries.get(id) : this.entries.get(id);
    const at = nowISO();
    const ops = [];
    let upserted = 0, removedMarked = 0, returned = 0, unchanged = 0;

    for (const rawRow of rows) {
      if (!rawRow || typeof rawRow.id !== "string") continue;
      const row = sanitizeRow(rawRow);
      const cur = getStagedEntry(row.id);
      const hasExplicitSequence = row.seq !== undefined
        && row.seq !== null
        && String(row.seq).trim() !== "";
      const rowSeq = Number(row.seq ?? 0);
      if (hasExplicitSequence && (!Number.isSafeInteger(rowSeq) || rowSeq < 0)) {
        // A malformed sequence cannot be allowed to replace a known-good archive version.
        unchanged++;
        continue;
      }
      if (cur && hasExplicitSequence && Number(cur.seq || 0) > rowSeq) {
        // Stale out-of-order lower-seq copy (including explicit seq=0): never roll back newer state.
        unchanged++;
        continue;
      }
      // Unchanged version already persisted: only refresh in-memory lastSeenAt.
      if (cur && !cur.removedAt && rowSeq > 0 && Number(cur.seq || 0) === rowSeq) {
        stagedEntries.set(row.id, { ...cur, lastSeenAt: at });
        unchanged++;
        continue;
      }
      const rev = this.revCounter++;
      const cost = Number(row.cost || 0);
      const prevHistory = Array.isArray(cur?.history) ? cur.history.slice(-4) : [];
      let revisionOfSeq = cur?.revisionOfSeq ?? null;
      if (cur && cur.seq !== undefined && Number(cur.seq) !== rowSeq) {
        const prevSummary = {
          seq: cur.seq,
          t: cur.row?.t,
          cost: cur.row?.cost,
          in: cur.row?.in,
          out: cur.row?.out,
          status: cur.row?.status,
          replacedAt: at,
        };
        prevHistory.push(prevSummary);
        revisionOfSeq = cur.seq;
      }
      const tz = localTzInfo(new Date(row.t || at));
      const next = {
        schemaVersion: SCHEMA_VERSION,
        magpieApiVersion: this.magpieApiVersion || cur?.magpieApiVersion || null,
        id: row.id,
        seq: row.seq ?? cur?.seq ?? 0,
        row,
        _rev: rev,
        tzOffsetMinutes: tz.offsetMinutes,
        tEpochMs: Date.parse(row.t || "") || null,
        firstSeenAt: cur?.firstSeenAt || at,
        lastSeenAt: at,
        removedAt: cur?.removedAt || null,
        removedCount: cur?.removedCount || 0,
        returnedAt: cur?.returnedAt || null,
        restoredRid: cur?.restoredRid || null,
        restoredAt: cur?.restoredAt || null,
        restoredBatchId: cur?.restoredBatchId || null,
        revertedInArchive: Boolean(cur?.revertedInArchive),
        revertedAt: cur?.revertedAt || null,
        revisionOfSeq,
        history: prevHistory.length ? prevHistory : undefined,
        adjustment: cost < 0 ? true : Boolean(cur?.adjustment && cost >= 0 ? false : cur?.adjustment),
      };
      if (cur?.removedAt) {
        next.removedAt = null;
        next.returnedAt = at;
        returned++;
      }
      stagedEntries.set(row.id, next);
      ops.push({ rev, op: "upsert", entry: next });
      upserted++;
    }

    for (const d of deleted || []) {
      if (!d || typeof d.id !== "string") continue;
      const cur = getStagedEntry(d.id);
      if (!cur) continue;
      if (cur.removedAt) continue;
      const rev = this.revCounter++;
      const next = {
        ...cur,
        removedAt: at,
        removedCount: (cur.removedCount || 0) + 1,
        _rev: rev,
      };
      stagedEntries.set(d.id, next);
      ops.push({ rev, op: "remove", id: d.id, at, removedCount: next.removedCount });
      removedMarked++;
    }

    // Commit the in-memory view only after every WAL byte is written and fsynced.
    await this._writeJournalOps(ops);
    for (const [id, entry] of stagedEntries) {
      this.entries.set(id, entry);
      this._indexEntry(entry);
    }
    return { upserted, removedMarked, returned, unchanged };
  }

  async markRestored(list, { batchId = null } = {}) {
    if (!list.length) return;
    // Stage only touched entries. Replacing Map(this.entries) made a single
    // restore marker O(total archive size) even though the WAL operation is O(1).
    const stagedEntries = new Map();
    const getStagedEntry = (id) => stagedEntries.has(id) ? stagedEntries.get(id) : this.entries.get(id);
    const at = nowISO();
    const ops = [];
    for (const item of list) {
      const cur = getStagedEntry(item.id);
      if (!cur) continue;
      const rev = this.revCounter++;
      const next = {
        ...cur,
        restoredRid: item.rid,
        restoredAt: at,
        restoredBatchId: batchId || item.batchId || cur.restoredBatchId || null,
        _rev: rev,
      };
      stagedEntries.set(item.id, next);
      ops.push({
        rev,
        op: "restore",
        id: next.id,
        rid: item.rid,
        at,
        batchId: next.restoredBatchId || undefined,
      });
    }
    await this._writeJournalOps(ops);
    for (const [id, entry] of stagedEntries) this.entries.set(id, entry);
  }

  /** Local logical revert ONLY (never touches Magpie's reported rows) (#33). */
  async markReverted(ids = [], reverted = true) {
    // Stage only changed ids; preserving the Map avoids a full million-row copy.
    const stagedEntries = new Map();
    const getStagedEntry = (id) => stagedEntries.has(id) ? stagedEntries.get(id) : this.entries.get(id);
    const at = nowISO();
    const ops = [];
    let changed = 0;
    for (const id of ids) {
      const cur = getStagedEntry(id);
      if (!cur) continue;
      if (Boolean(cur.revertedInArchive) === Boolean(reverted)) continue;
      const rev = this.revCounter++;
      const next = {
        ...cur,
        revertedInArchive: Boolean(reverted),
        revertedAt: reverted ? at : null,
        _rev: rev,
      };
      stagedEntries.set(id, next);
      ops.push({ rev, op: "revert", id, reverted: Boolean(reverted), at });
      changed++;
    }
    await this._writeJournalOps(ops);
    for (const [id, entry] of stagedEntries) this.entries.set(id, entry);
    return { requested: ids.length, changed, reverted };
  }

  async saveState(patch) {
    const nextState = {
      ...(this.state || {}),
      ...patch,
      savedAt: nowISO(),
    };
    const force = Boolean(patch.force);
    delete nextState.force;
    if (!force && Date.now() - this._lastStateWrite < 1500) {
      this.state = nextState;
      return;
    }
    // Do not advance the successful-write clock until the atomic replace lands.
    // On ENOSPC or an interrupted write, the next call must be able to retry.
    await writeJSONAtomic(this.statePath, nextState);
    this.state = nextState;
    this._lastStateWrite = Date.now();
  }

  async forceSaveState() {
    this._lastStateWrite = 0;
    await this.saveState({ force: true });
  }

  async recordAudit(eventType, details = {}) {
    if (this._closed) return;
    try {
      const month = nowISO().slice(0, 7);
      const line = {
        schemaVersion: SCHEMA_VERSION,
        at: nowISO(),
        event: eventType,
        ...details,
      };
      const clean = sanitizeForAudit(line);
      await this._enqueue(() =>
        appendFile(join(this.auditDir, `events-${month}.ndjson`), JSON.stringify(clean) + "\n", {
          encoding: "utf8",
          mode: 0o600,
        }),
      );
    } catch (e) {
      this.logger?.warn("audit_write_failed", { error: e.message });
    }
  }

  async recordCursorFetch(meta) {
    if (this._closed) return;
    try {
      const line = JSON.stringify({ schemaVersion: SCHEMA_VERSION, at: nowISO(), ...meta }) + "\n";
      await this._enqueue(async () => {
        const file = join(this.metaDir, "cursor-fetches.ndjson");
        const s = await stat(file).catch(() => null);
        // Rotate if > 24 MiB so metadata never grows unbounded
        if (s && s.size > 24 * 1024 * 1024) {
          const old1 = join(this.metaDir, "cursor-fetches.1.ndjson");
          await rename(file, old1).catch(() => {});
        }
        await appendFile(file, line, { encoding: "utf8", mode: 0o600 });
      });
    } catch {}
  }

  // Atomic compaction: write fresh snapshot + sha256, swap manifest, rotate journal.
  async compact() {
    return this._enqueue(async () => {
      const manifest = (await readArchiveManifest(this.manifestPath, this.dir)) || {};
      const oldSnap = manifest.snapshotFile || null;
      const newSnap = `snapshot-${this.revCounter}-${Date.now()}.ndjson`;
      const tmpPath = join(this.dir, `${newSnap}.tmp`);
      const h = createHash("sha256");

      const ws = createWriteStream(tmpPath, { mode: 0o600 });
      try {
        let batch = [];
        const flushBatch = async () => {
          if (!batch.length) return;
          const buf = Buffer.from(batch.join("\n") + "\n", "utf8");
          batch = [];
          h.update(buf);
          // Await drain when the filesystem cannot keep up. Without this,
          // every subsequent batch is queued in Writable's internal buffer and
          // compaction can retain the entire million-row snapshot in memory.
          await writeStreamChunk(ws, buf);
        };
        for (const e of this.entries.values()) {
          batch.push(JSON.stringify({ schemaVersion: SCHEMA_VERSION, entry: e }));
          if (batch.length >= 2000) await flushBatch();
        }
        await flushBatch();
        await finishStream(ws);
      } catch (error) {
        ws.destroy();
        if (!ws.closed) {
          await new Promise((resolve) => ws.once("close", resolve));
        }
        await unlink(tmpPath).catch(() => {});
        throw error;
      }

      const st = await stat(tmpPath);
      if (this.entries.size > 0 && st.size === 0) {
        throw new Error("Compaction produced an empty snapshot; aborted.");
      }
      await rename(tmpPath, join(this.dir, newSnap));
      await writeJSONAtomic(this.manifestPath, {
        version: 2,
        schemaVersion: SCHEMA_VERSION,
        snapshotFile: newSnap,
        sha256: h.digest("hex"),
        sha256Algorithm: "sha256",
        nextRev: this.revCounter,
        compactedAt: nowISO(),
        entries: this.entries.size,
      });
      // Rotate journal; replay is rev-guarded so overlapping ops are idempotent.
      const oldJournal = `${this.journalPath}.${randomUUID()}.old`;
      try {
        await rename(this.journalPath, oldJournal);
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
      try {
        await unlink(oldJournal);
      } catch {}
      if (oldSnap && oldSnap !== newSnap) {
        try {
          await unlink(join(this.dir, oldSnap));
        } catch {}
      }
      try {
        const files = await readdir(this.dir);
        for (const f of files) {
          if (f.endsWith(".old") && f.startsWith("journal.ndjson.")) {
            await unlink(join(this.dir, f)).catch(() => {});
          }
        }
      } catch {}
      this._lastCompactAt = Date.now();
      this.dirtySinceCompact = 0;
    });
  }

  async close() {
    this._closed = true;
    try {
      await this._io;
    } catch {}
    try {
      await this.logger?.close?.();
    } catch {}
  }

  _exportKeyFor(e, granularity) {
    const t = String(e.row?.t || "");
    if (granularity === "day") return /^\d{4}-\d{2}-\d{2}/.exec(t)?.[0] || "unknown";
    return /^\d{4}-\d{2}/.exec(t)?.[0] || "unknown";
  }

  /**
   * Streaming human-readable exports with backpressure (#44).
   * Supports granularity: 'month' (default), 'day', or 'range' (uses from/to).
   * Also writes summary.csv (dual accounting views) and rejected.ndjson.
   */
  async exportReadable(options = {}) {
    const granularity = ["month", "day", "range"].includes(options.granularity) ? options.granularity : "month";
    const from = options.from || options.dateFrom || null;
    const to = options.to || options.dateTo || null;
    const redact = Boolean(options.redact);
    const nativeOnly = Boolean(options.nativeOnly);
    const outDir = join(this.dir, "exports");
    await mkdir(outDir, { recursive: true });

    // Load previous export manifest for change summary (#61)
    const prevManifest = await readJSONSafe(join(outDir, "export-manifest.json"), null);

    const buckets = new Map();
    let rejectedTotal = 0;
    const rejPath = join(outDir, "rejected.ndjson");
    await writeFile(rejPath, "", { encoding: "utf8", mode: 0o600 });

    // Pre-bucket entry references (memory: pointers only, not strings)
    for (const e of this.entries.values()) {
      if (nativeOnly && e.restoredAt && !e.revertedInArchive) continue;
      const t = String(e.row?.t || "");
      if (from && t.slice(0, 10) < from.slice(0, 10)) continue;
      if (to && t.slice(0, 10) > to.slice(0, 10)) continue;
      const key = granularity === "range" ? `${from || "all"}_to_${to || "now"}` : this._exportKeyFor(e, granularity);
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(e);
      if (isRejectedRow(e.row || {})) rejectedTotal++;
    }

    // Stream rejected.ndjson (bounded batches)
    const rejWs = createWriteStream(rejPath, { mode: 0o600 });
    let rejBuf = [];
    const flushRej = async () => {
      if (!rejBuf.length) return;
      const s = rejBuf.join("");
      rejBuf = [];
      await writeStreamChunk(rejWs, s);
    };
    for (const e of this.entries.values()) {
      if (!isRejectedRow(e.row || {})) continue;
      if (from && String(e.row?.t || "").slice(0, 10) < from.slice(0, 10)) continue;
      if (to && String(e.row?.t || "").slice(0, 10) > to.slice(0, 10)) continue;
      rejBuf.push(JSON.stringify(exportRowJson(e)) + "\n");
      if (rejBuf.length >= 1000) await flushRej();
    }
    await flushRej();
    await finishStream(rejWs);

    const prefix =
      nativeOnly || redact || granularity !== "month" || from || to
        ? nativeOnly
          ? "usage-native-"
          : redact
            ? "usage-redacted-"
            : granularity === "range"
              ? "usage-range-"
              : "usage-daily-"
        : "usage-";
    const files = [];
    for (const [month, list] of [...buckets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      list.sort((a, b) => String(a.row?.t || "").localeCompare(String(b.row?.t || "")));
      const jsonlPath = join(outDir, `${prefix}${month}.jsonl`);
      const jsonlWs = createWriteStream(jsonlPath, { mode: 0o600 });
      let jlBatch = [];
      for (let i = 0; i < list.length; i++) {
        const e = list[i];
        if (redact) {
          jlBatch.push(
            JSON.stringify({
              t: e.row?.t,
              origin: originOf(e.row || {}),
              model: e.row?.model,
              in: e.row?.in || 0,
              out: e.row?.out || 0,
              cache_read: e.row?.cache_read || 0,
              cache_write: e.row?.cache_write || 0,
              cost: e.row?.cost || 0,
              status: e.row?.status ?? 0,
              _guard: exportRowJson(e)._guard,
            }) + "\n",
          );
        } else {
          jlBatch.push(JSON.stringify(exportRowJson(e)) + "\n");
        }
        if (jlBatch.length >= 1000) {
          await writeStreamChunk(jsonlWs, jlBatch.join(""));
          jlBatch = [];
        }
      }
      if (jlBatch.length) await writeStreamChunk(jsonlWs, jlBatch.join(""));
      await finishStream(jsonlWs);

      const csvPath = join(outDir, `${prefix}${month}.csv`);
      const csvWs = createWriteStream(csvPath, { mode: 0o600 });
      await writeStreamChunk(csvWs, "﻿" + CSV_HEADER + "\n");
      let csvBatch = [];
      for (let i = 0; i < list.length; i++) {
        csvBatch.push(exportCsvRow(list[i], redact));
        if (csvBatch.length >= 1000) {
          await writeStreamChunk(csvWs, csvBatch.join("\n") + "\n");
          csvBatch = [];
        }
      }
      if (csvBatch.length) await writeStreamChunk(csvWs, csvBatch.join("\n") + "\n");
      await finishStream(csvWs);

      const sha256Jsonl = await sha256File(jsonlPath);
      const sha256Csv = await sha256File(csvPath);
      files.push({
        month,
        key: month,
        granularity,
        rows: list.length,
        jsonl: jsonlPath,
        csv: csvPath,
        sha256Jsonl,
        sha256Csv,
      });
    }

    // summary.csv: dual accounting views (#50, #60)
    const s = this.computeSummary();
    const summaryCsvLines = ["view,rows,cost_usd,notes"];
    const sumRow = (view, rows, cost, notes) =>
      summaryCsvLines.push([view, rows, Number(cost).toFixed(6), csvEsc(notes)].join(","));
    sumRow("native_only", s.dual.nativeOnlyRows, s.dual.nativeOnlyCostUSD, "Archived rows NOT restored by usage-guard (pure native)");
    sumRow("guard_restored_active", s.dual.guardRestoredActiveRows, s.dual.guardRestoredActiveCostUSD, "Rows restored by usage-guard and not reverted in archive");
    sumRow("with_restored_total", s.dual.withRestoredRows, s.dual.withRestoredTotalCostUSD, "native_only + active guard-restored (recommended reconciliation view)");
    sumRow("reverted_in_archive", s.revertedInArchiveCount, s.revertedInArchiveCostUSD, "Locally marked as reverted in archive only (Magpie rows untouched)");
    for (const [o, b] of Object.entries(s.byOrigin)) {
      sumRow("origin:" + o, b.count, b.cost, `removed=${b.removed}; restored=${b.restored}`);
    }
    await writeFile(join(outDir, "summary.csv"), "﻿" + summaryCsvLines.join("\n") + "\n", { encoding: "utf8", mode: 0o600 });

    const curTotals = {
      archivedTotal: this.entries.size,
      removedTotal: s.removedFromMagpieKeptSafe,
      restoredTotal: s.restoredByGuard,
      exportedRows: files.reduce((a, f) => a + f.rows, 0),
    };
    let changesSinceLastExport = null;
    if (prevManifest?.totals) {
      changesSinceLastExport = {
        deltaArchivedTotal: curTotals.archivedTotal - prevManifest.totals.archivedTotal,
        deltaRemovedTotal: curTotals.removedTotal - prevManifest.totals.removedTotal,
        deltaRestoredTotal: curTotals.restoredTotal - prevManifest.totals.restoredTotal,
        previousExportedAt: prevManifest.exportedAt || null,
      };
    }
    const summary = this.computeSummary();
    await writeJSONAtomic(join(this.dir, "summary.json"), {
      exportedAt: nowISO(),
      ...summary,
      exportFiles: files.map(({ month, rows, jsonl, csv }) => ({ month, rows, jsonl, csv })),
    });
    await writeJSONAtomic(join(outDir, "export-manifest.json"), {
      schemaVersion: SCHEMA_VERSION,
      exportedAt: nowISO(),
      granularity,
      redacted: redact,
      nativeOnly,
      totals: curTotals,
      rejectedRows: rejectedTotal,
      changesSinceLastExport,
      files: files.map((f) => ({
        jsonl: basename(f.jsonl),
        csv: basename(f.csv),
        rows: f.rows,
        sha256Jsonl: f.sha256Jsonl,
        sha256Csv: f.sha256Csv,
      })),
      summaryCsvSha256: await sha256File(join(outDir, "summary.csv")),
      rejectedSha256: await sha256File(rejPath),
    });
    return { files, count: this.entries.size, outDir, summaryCsv: join(outDir, "summary.csv"), rejectedFile: rejPath, changesSinceLastExport };
  }

  /** List export files with sizes, mtimes and cached SHA-256 + manifest verification (#79). */
  async listExportFiles() {
    const outDir = join(this.dir, "exports");
    const manifest = await readJSONSafe(join(outDir, "export-manifest.json"), null);
    const expected = new Map();
    for (const f of manifest?.files || []) {
      expected.set(f.jsonl, f.sha256Jsonl);
      expected.set(f.csv, f.sha256Csv);
    }
    if (manifest?.summaryCsvSha256) expected.set("summary.csv", manifest.summaryCsvSha256);
    let names = [];
    try {
      names = (await readdir(outDir)).filter((n) => /\.(csv|jsonl|gz)$/.test(n));
    } catch {
      return [];
    }
    const out = [];
    for (const name of names.sort()) {
      const p = join(outDir, name);
      try {
        const s = await stat(p);
        let sha = null;
        const cached = this._exportHashCache.get(p);
        if (cached && cached.size === s.size && cached.mtimeMs === s.mtimeMs) {
          sha = cached.sha256;
        } else {
          sha = await sha256File(p);
          this._exportHashCache.set(p, { size: s.size, mtimeMs: s.mtimeMs, sha256: sha });
        }
        const expSha = expected.get(name);
        out.push({
          name,
          bytes: s.size,
          mtime: s.mtime.toISOString(),
          sha256: sha,
          sha256Short: sha.slice(0, 16),
          verified: expSha ? sha === expSha : null,
        });
      } catch {}
    }
    return out;
  }

  /** Compress old monthly exports (> olderThanDays days old) using gzip (#39). */
  async compressColdExports({ olderThanDays = 90, removeOriginal = false } = {}) {
    const outDir = join(this.dir, "exports");
    const cutoff = new Date(Date.now() - olderThanDays * 86400_000).toISOString().slice(0, 7);
    const files = await readdir(outDir).catch(() => []);
    const results = [];
    for (const name of files) {
      const m = /^usage-(\d{4}-\d{2})(?:-(?:\d{2}))?\.(jsonl|csv)$/.exec(name);
      if (!m) continue;
      if (m[1] >= cutoff) continue; // only months strictly older than cutoff
      const src = join(outDir, name);
      const dst = `${src}.gz`;
      await pipeline(createReadStream(src), createGzip({ level: 6 }), createWriteStream(dst, { mode: 0o600 }));
      const s = await stat(dst);
      if (s.size > 0) {
        if (removeOriginal) await unlink(src).catch(() => {});
        results.push({ source: name, gzip: name + ".gz", gzipBytes: s.size, sha256: await sha256File(dst) });
      }
    }
    if (results.length) await writeJSONAtomic(join(outDir, "cold-archive.json"), { at: nowISO(), olderThanDays, files: results });
    return results;
  }

  computeSummary(liveMap = null, activeIndexReady = false) {
    const byOrigin = {};
    let removedCount = 0, removedCost = 0, restoredCount = 0;
    let nativeOnlyRows = 0, nativeOnlyCost = 0;
    let restoredActiveRows = 0, restoredActiveCost = 0, revertedRows = 0, revertedCost = 0;
    let rejectedRows = 0, rejectedCost = 0, negativeAdjustments = 0;
    const ensure = (o) => {
      if (!byOrigin[o]) byOrigin[o] = { count: 0, removed: 0, restored: 0, cost: 0, removedCost: 0, tokens: 0 };
      return byOrigin[o];
    };
    for (const e of this.entries.values()) {
      const r = e.row || {};
      const origin = originOf(r);
      const b = ensure(origin);
      b.count++;
      const cost = Number(r.cost || 0) || 0;
      const tokens = (Number(r.in) || 0) + (Number(r.out) || 0) + (Number(r.cache_read) || 0) + (Number(r.cache_write) || 0);
      b.cost += cost;
      b.tokens += tokens;
      if (isRejectedRow(r)) {
        rejectedRows++;
        rejectedCost += cost;
      }
      if (cost < 0) negativeAdjustments++;
      const gone = Boolean(e.removedAt) || (activeIndexReady && liveMap ? !liveMap.has(e.id) : false);
      if (gone) {
        b.removed++;
        b.removedCost += cost;
        removedCount++;
        removedCost += cost;
      }
      if (e.restoredAt) {
        b.restored++;
        restoredCount++;
      }
      // Dual accounting buckets (#60)
      if (!e.restoredAt) {
        nativeOnlyRows++;
        nativeOnlyCost += cost;
      } else if (e.revertedInArchive) {
        revertedRows++;
        revertedCost += cost;
      } else {
        restoredActiveRows++;
        restoredActiveCost += cost;
      }
    }
    for (const b of Object.values(byOrigin)) {
      b.cost = Math.round(b.cost * 1e6) / 1e6;
      b.removedCost = Math.round(b.removedCost * 1e6) / 1e6;
    }
    return {
      archivedTotal: this.entries.size,
      removedFromMagpieKeptSafe: removedCount,
      removedCostUSD: Math.round(removedCost * 1e6) / 1e6,
      restoredByGuard: restoredCount,
      revertedInArchiveCount: revertedRows,
      revertedInArchiveCostUSD: Math.round(revertedCost * 1e6) / 1e6,
      rejectedSummary: { rows: rejectedRows, costUSD: Math.round(rejectedCost * 1e6) / 1e6 },
      negativeAdjustmentRows: negativeAdjustments,
      dual: {
        nativeOnlyRows,
        nativeOnlyCostUSD: Math.round(nativeOnlyCost * 1e6) / 1e6,
        guardRestoredActiveRows: restoredActiveRows,
        guardRestoredActiveCostUSD: Math.round(restoredActiveCost * 1e6) / 1e6,
        withRestoredRows: nativeOnlyRows + restoredActiveRows,
        withRestoredTotalCostUSD: Math.round((nativeOnlyCost + restoredActiveCost) * 1e6) / 1e6,
      },
      byOrigin,
      archiveDir: this.dir,
    };
  }

  getEntry(id) {
    return this.entries.get(id) || null;
  }
}

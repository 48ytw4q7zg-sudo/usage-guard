import test from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { ArchiveStore, writeJSONAtomic, writeStreamChunk } from "../lib/store.mjs";

test("writeStreamChunk waits for drain and rejects failed/closed streams", async () => {
  let completeWrite;
  const slow = new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, callback) {
      completeWrite = callback;
    },
  });

  const pending = writeStreamChunk(slow, Buffer.from("snapshot-batch"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(slow.writableNeedDrain, true,
    "compaction must wait once the sink reaches its high-water mark");
  completeWrite();
  await pending;
  const finished = new Promise((resolve, reject) => {
    slow.once("finish", resolve);
    slow.once("error", reject);
  });
  slow.end();
  await finished;

  const failed = new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, callback) {
      process.nextTick(() => {
        const error = new Error("synthetic ENOSPC");
        error.code = "ENOSPC";
        callback(error);
      });
    },
  });
  await assert.rejects(() => writeStreamChunk(failed, Buffer.from("disk-full")),
    (error) => error.code === "ENOSPC");
});

async function withTempDir(fn) {
  const root = await mkdtemp(join(os.tmpdir(), "usage-guard-atomic-"));
  try {
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
}

test("writeJSONAtomic creates UTF-8 JSON and leaves no temp files", async () => {
  await withTempDir(async (root) => {
    const target = join(root, "nested", "state.json");
    await writeJSONAtomic(target, { label: "中文", count: 3 });
    assert.deepEqual(JSON.parse(await readFile(target, "utf8")), { label: "中文", count: 3 });
    assert.deepEqual((await readdir(join(root, "nested"))).sort(), ["state.json"]);
    if (process.platform !== "win32") {
      assert.equal((await stat(target)).mode & 0o777, 0o600);
    }
  });
});

test("writeJSONAtomic replaces an existing snapshot only with the complete new value", async () => {
  await withTempDir(async (root) => {
    const target = join(root, "state.json");
    await writeJSONAtomic(target, { generation: 1, nested: { value: "old" } });
    await writeJSONAtomic(target, { generation: 2, nested: { value: "new" } });
    assert.deepEqual(JSON.parse(await readFile(target, "utf8")), {
      generation: 2,
      nested: { value: "new" },
    });
    assert.deepEqual((await readdir(root)).sort(), ["state.json"]);
  });
});

test("writeJSONAtomic rejects values JSON cannot serialize without changing the prior file", async () => {
  await withTempDir(async (root) => {
    const target = join(root, "state.json");
    await writeJSONAtomic(target, { safe: true });
    await assert.rejects(() => writeJSONAtomic(target, { value: 1n }), TypeError);
    assert.deepEqual(JSON.parse(await readFile(target, "utf8")), { safe: true });
    assert.deepEqual((await readdir(root)).sort(), ["state.json"]);
  });
});

test("writeJSONAtomic rejects undefined and creates no partial snapshot", async () => {
  await withTempDir(async (root) => {
    const target = join(root, "state.json");
    await assert.rejects(() => writeJSONAtomic(target, undefined), /not JSON serializable/);
    assert.deepEqual(await readdir(root), []);
  });
});

test("partial WAL writes and ENOSPC do not publish uncommitted feed or restore state", async () => {
  await withTempDir(async (root) => {
    class FaultInjectingArchiveStore extends ArchiveStore {
      failOperation = null;

      async _writeJournalOps(ops) {
        if (this.failOperation && ops.some((op) => op.op === this.failOperation)) {
          this.failOperation = null;
          // Simulate power loss / a full disk after only a torn WAL prefix reached disk.
          await appendFile(this.journalPath, '{"rev":999,"op":"upsert","entry":', "utf8");
          const error = new Error("No space left on device");
          error.code = "ENOSPC";
          throw error;
        }
        return super._writeJournalOps(ops);
      }
    }

    const dir = join(root, "archive");
    const row = {
      id: "fault-row",
      seq: 1,
      t: "2026-12-29T10:00:00Z",
      origin: "session",
      model: "fixture-model",
      cost: 0.25,
      in: 10,
      out: 20,
    };

    const first = new FaultInjectingArchiveStore(dir);
    await first.init();
    first.failOperation = "upsert";
    await assert.rejects(
      first.applyFeed({ rows: [row] }),
      (error) => error.code === "ENOSPC",
    );
    assert.equal(first.getEntry(row.id), null, "failed WAL append must not publish staged rows");
    await first.close();

    const afterCrash = new FaultInjectingArchiveStore(dir);
    await afterCrash.init();
    assert.equal(afterCrash.integrity.quarantinedLines, 1, "torn journal tail is quarantined after restart");
    assert.equal(afterCrash.getEntry(row.id), null);
    await afterCrash.applyFeed({ rows: [row] });
    assert.ok(afterCrash.getEntry(row.id), "replaying the same feed after recovery must persist it");

    afterCrash.failOperation = "restore";
    await assert.rejects(
      afterCrash.markRestored([{ id: row.id, rid: "ug-fault-row" }], { batchId: "fault-batch-1" }),
      (error) => error.code === "ENOSPC",
    );
    assert.equal(afterCrash.getEntry(row.id).restoredAt, null,
      "a failed restore marker must not appear committed in memory");
    await afterCrash.close();

    const afterRestoreCrash = new FaultInjectingArchiveStore(dir);
    await afterRestoreCrash.init();
    assert.equal(afterRestoreCrash.getEntry(row.id).restoredAt, null,
      "interrupted restore marker must remain uncommitted after restart");
    await afterRestoreCrash.markRestored(
      [{ id: row.id, rid: "ug-fault-row" }],
      { batchId: "fault-batch-1" },
    );
    await afterRestoreCrash.close();

    const finalStore = new ArchiveStore(dir);
    await finalStore.init();
    assert.equal(finalStore.getEntry(row.id).restoredRid, "ug-fault-row");
    assert.equal(finalStore.getEntry(row.id).restoredBatchId, "fault-batch-1");
    assert.equal(finalStore.integrity.quarantinedLines, 2,
      "both interrupted WAL tails are quarantined without losing the valid record");
    await finalStore.close();
  });
});


test("archive refuses missing, malformed, and path-escaping manifests during recovery", async () => {
  await withTempDir(async (root) => {
    const archiveDir = join(root, "archive");
    const original = new ArchiveStore(archiveDir);
    await original.init();
    await original.applyFeed({ rows: [
      { id: "recover-me", seq: 1, t: "2027-01-01T00:00:00.000Z", model: "fixture" },
    ] });
    await original.compact();
    await original.close();

    const manifestPath = join(archiveDir, "manifest.json");
    const validManifest = await readFile(manifestPath, "utf8");
    await writeFile(manifestPath, "{malformed", "utf8");
    await assert.rejects(
      () => new ArchiveStore(archiveDir).init(),
      /Invalid JSON in manifest[.]json/,
    );

    await writeFile(manifestPath, "null", "utf8");
    await assert.rejects(
      () => new ArchiveStore(archiveDir).init(),
      /manifest must be a JSON object/,
    );

    const parsedManifest = JSON.parse(validManifest);
    parsedManifest.snapshotFile = "../../outside.ndjson";
    await writeFile(manifestPath, JSON.stringify(parsedManifest), "utf8");
    await assert.rejects(
      () => new ArchiveStore(archiveDir).init(),
      /invalid snapshot filename/,
    );

    await unlink(manifestPath);
    await assert.rejects(
      () => new ArchiveStore(archiveDir).init(),
      /snapshots exist but archive manifest is missing/,
    );
  });
});

test("archive refuses unreadable and hash-mismatched snapshots", async () => {
  await withTempDir(async (root) => {
    const archiveDir = join(root, "archive");
    const original = new ArchiveStore(archiveDir);
    await original.init();
    await original.applyFeed({ rows: [
      { id: "snapshot-integrity", seq: 1, t: "2027-01-01T00:00:00.000Z", model: "fixture" },
    ] });
    await original.compact();
    await original.close();

    const manifest = JSON.parse(await readFile(join(archiveDir, "manifest.json"), "utf8"));
    const snapshotPath = join(archiveDir, manifest.snapshotFile);
    const snapshot = await readFile(snapshotPath);

    await unlink(snapshotPath);
    await assert.rejects(
      () => new ArchiveStore(archiveDir).init(),
      /Snapshot unreadable.*refusing unsafe recovery/,
    );

    await writeFile(snapshotPath, Buffer.concat([snapshot, Buffer.from("tampered\\n")]));
    await assert.rejects(
      () => new ArchiveStore(archiveDir).init(),
      /Snapshot SHA-256 mismatch.*refusing unsafe recovery/,
    );
  });
});

test("archive refuses structurally invalid snapshot records even when the manifest hash matches", async () => {
  await withTempDir(async (root) => {
    const archiveDir = join(root, "archive");
    const initial = new ArchiveStore(archiveDir);
    await initial.init();
    await initial.applyFeed({ rows: [
      { id: "valid-before-corruption", seq: 1, t: "2027-01-01T00:00:00.000Z", model: "fixture" },
    ] });
    await initial.compact();
    await initial.close();

    const manifestPath = join(archiveDir, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const snapshotPath = join(archiveDir, manifest.snapshotFile);
    const validLine = JSON.parse((await readFile(snapshotPath, "utf8")).trim());
    const damagedSnapshot = [
      JSON.stringify(validLine),
      JSON.stringify({ id: "missing-row", seq: 2 }),
    ].join("\n") + "\n";
    await writeFile(snapshotPath, damagedSnapshot, "utf8");
    manifest.sha256 = createHash("sha256").update(damagedSnapshot, "utf8").digest("hex");
    await writeFile(manifestPath, JSON.stringify(manifest), "utf8");

    const recovered = new ArchiveStore(archiveDir);
    await assert.rejects(
      () => recovered.init(),
      /Snapshot contains 1 malformed or invalid record.*refusing unsafe recovery/,
    );
    assert.equal(recovered.entries.size, 0, "partial rows must not be exposed after failed recovery");

    const files = await readdir(recovered.quarantineDir);
    assert.equal(files.length, 1);
    const entries = (await readFile(join(recovered.quarantineDir, files[0]), "utf8"))
      .trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(entries[0].reason, "snapshot_invalid_record");
    assert.equal(entries[0].rawLength, JSON.stringify({ id: "missing-row", seq: 2 }).length);
    assert.match(entries[0].rawSha256, /^[a-f0-9]{64}$/);
    await recovered.close();
  });
});

test("quarantine records retain integrity metadata without copying raw archive content", async () => {
  await withTempDir(async (root) => {
    const archiveDir = join(root, "archive");
    const initial = new ArchiveStore(archiveDir);
    await initial.init();
    await initial.close();

    const privateToken = "ghp_SYNTHETIC_PRIVATE_TOKEN_1234567890";
    const privateEmail = "private.person@example.test";
    const rawLine = "not-json " + JSON.stringify({ token: privateToken, email: privateEmail });
    await appendFile(join(archiveDir, "journal.ndjson"), rawLine + "\n", "utf8");

    const recovered = new ArchiveStore(archiveDir);
    await recovered.init();
    const files = await readdir(recovered.quarantineDir);
    assert.equal(files.length, 1);
    const records = (await readFile(join(recovered.quarantineDir, files[0]), "utf8"))
      .trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(records.length, 1);
    assert.equal(records[0].rawLength, rawLine.length);
    assert.match(records[0].rawSha256, /^[a-f0-9]{64}$/);
    assert.equal(Object.hasOwn(records[0], "rawPreview"), false);

    const quarantineText = JSON.stringify(records);
    assert.equal(quarantineText.includes(privateToken), false);
    assert.equal(quarantineText.includes(privateEmail), false);
    await recovered.close();
  });
});

test("archive query index streams recent entries and updates only touched ids", async () => {
  await withTempDir(async (root) => {
    const archiveDir = join(root, "archive");
    const store = new ArchiveStore(archiveDir);
    await store.init();
    const mapIdentity = store.entries;

    await store.applyFeed({ rows: [
      { id: "older", seq: 1, t: "2026-10-02T12:00:00.000Z", model: "fixture" },
      { id: "newer", seq: 1, t: "2026-12-02T12:00:00.000Z", model: "fixture" },
      { id: "middle", seq: 1, t: "2026-11-02T12:00:00.000Z", model: "fixture" },
    ] });
    assert.strictEqual(store.entries, mapIdentity, "a delta feed must not clone the full archive Map");
    assert.deepEqual(
      [...store.iterateEntriesRecent()].map((entry) => entry.id),
      ["newer", "middle", "older"],
    );

    await store.applyFeed({ rows: [
      { id: "older", seq: 2, t: "2027-01-02T12:00:00.000Z", model: "fixture" },
    ] });
    assert.deepEqual(
      [...store.iterateEntriesRecent()].map((entry) => entry.id),
      ["older", "newer", "middle"],
    );
    await store.close();

    const reopened = new ArchiveStore(archiveDir);
    await reopened.init();
    assert.deepEqual(
      [...reopened.iterateEntriesRecent()].map((entry) => entry.id),
      ["older", "newer", "middle"],
      "the month index is reconstructed from the durable snapshot and journal",
    );
    await reopened.close();
  });
});


test("restore and revert markers stage only touched entries and preserve the backing Map", async () => {
  await withTempDir(async (root) => {
    const archiveDir = join(root, "archive");
    const store = new ArchiveStore(archiveDir);
    await store.init();
    await store.applyFeed({ rows: [
      { id: "marker-touched", seq: 1, t: "2027-01-01T00:00:00.000Z", model: "fixture" },
      { id: "marker-untouched", seq: 2, t: "2027-01-01T00:01:00.000Z", model: "fixture" },
    ] });

    const backingMap = store.entries;
    const untouched = store.getEntry("marker-untouched");
    await store.markRestored([{ id: "marker-touched", rid: "restored-1" }], { batchId: "batch-1" });
    assert.strictEqual(store.entries, backingMap, "restore markers must not replace the archive Map");
    assert.strictEqual(store.getEntry("marker-untouched"), untouched,
      "untouched entries must retain object identity");
    assert.equal(store.getEntry("marker-touched").restoredRid, "restored-1");

    await store.markReverted(["marker-touched"], true);
    assert.strictEqual(store.entries, backingMap, "revert markers must not replace the archive Map");
    assert.strictEqual(store.getEntry("marker-untouched"), untouched);
    assert.equal(store.getEntry("marker-touched").revertedInArchive, true);
    await store.close();
  });
});

test("recovery ignores an orphan snapshot created before the manifest switch", async () => {
  await withTempDir(async (root) => {
    const archiveDir = join(root, "archive");
    const original = new ArchiveStore(archiveDir);
    await original.init();
    await original.applyFeed({ rows: [
      { id: "manifest-authoritative", seq: 1, t: "2027-01-01T00:00:00.000Z", model: "fixture" },
    ] });
    await original.compact();
    await original.close();

    const manifest = JSON.parse(await readFile(join(archiveDir, "manifest.json"), "utf8"));
    const orphan = join(archiveDir, "snapshot-999-9999999999999.ndjson");
    await writeFile(orphan, JSON.stringify({
      schemaVersion: 2,
      entry: { id: "orphan-uncommitted", row: { id: "orphan-uncommitted", t: "2027-01-02T00:00:00.000Z" } },
    }) + "\n", "utf8");

    const recovered = new ArchiveStore(archiveDir);
    await recovered.init();
    assert.equal(recovered.integrity.snapshotHashOk, true);
    assert.equal(recovered.entries.size, manifest.entries);
    assert.ok(recovered.getEntry("manifest-authoritative"));
    assert.equal(recovered.getEntry("orphan-uncommitted"), null,
      "a renamed snapshot not referenced by the manifest must never become authoritative");
    await recovered.close();
  });
});

test("recovery is idempotent when the old WAL remains after the manifest has switched", async () => {
  await withTempDir(async (root) => {
    const archiveDir = join(root, "archive");
    const original = new ArchiveStore(archiveDir);
    await original.init();
    await original.applyFeed({ rows: [
      { id: "boundary-row", seq: 7, t: "2027-01-01T00:00:00.000Z", model: "fixture", cost: 2 },
    ] });
    await original.markRestored([{ id: "boundary-row", rid: "ug-boundary" }], { batchId: "boundary-batch" });
    await original.markReverted(["boundary-row"], true);
    const preCompactionJournal = await readFile(join(archiveDir, "journal.ndjson"), "utf8");

    await original.compact();
    await original.close();

    // Simulate power loss after the new manifest is durable but before WAL rotation.
    await writeFile(join(archiveDir, "journal.ndjson"), preCompactionJournal, "utf8");
    const recovered = new ArchiveStore(archiveDir);
    await recovered.init();
    assert.equal(recovered.entries.size, 1);
    const entry = recovered.getEntry("boundary-row");
    assert.equal(entry.restoredRid, "ug-boundary");
    assert.equal(entry.restoredBatchId, "boundary-batch");
    assert.equal(entry.revertedInArchive, true);
    assert.equal(entry.row.cost, 2);
    await recovered.close();
  });
});

test("large snapshot recovery streams past multiple compaction batches without losing rows", async () => {
  await withTempDir(async (root) => {
    const archiveDir = join(root, "archive");
    const rows = Array.from({ length: 100_000 }, (_, index) => ({
      id: `large-recovery-${index}`,
      seq: index + 1,
      t: `2027-01-${String((index % 28) + 1).padStart(2, "0")}T12:00:00.000Z`,
      origin: "session",
      model: "fixture-large",
      cost: index / 100,
      in: index,
      out: index * 2,
    }));
    const store = new ArchiveStore(archiveDir);
    await store.init();
    await store.applyFeed({ rows });
    // Replaying the same feed version must not create duplicate archive entries.
    const replay = await store.applyFeed({ rows });
    assert.equal(replay.upserted, 0);
    assert.equal(store.entries.size, rows.length);
    await store.markReverted(["large-recovery-1", "large-recovery-1"], true);
    await store.compact();
    await store.close();

    const recovered = new ArchiveStore(archiveDir);
    await recovered.init();
    assert.equal(recovered.entries.size, rows.length);
    assert.equal(recovered.getEntry("large-recovery-0").row.seq, 1);
    assert.equal(recovered.getEntry("large-recovery-99999").row.seq, 100_000);
    assert.equal(recovered.getEntry("large-recovery-1").revertedInArchive, true);
    assert.equal(recovered.integrity.snapshotHashOk, true);
    await recovered.close();
  });
});



test("feed replay cannot replace a newer archive row with explicit seq=0 or an invalid sequence", async () => {
  await withTempDir(async (root) => {
    const archiveDir = join(root, "archive");
    const store = new ArchiveStore(archiveDir);
    await store.init();
    await store.applyFeed({ rows: [{
      id: "sequence-regression-guard",
      seq: 9,
      t: "2027-01-01T09:00:00.000Z",
      model: "newer-model",
      cost: 9,
    }] });

    const zeroSequence = await store.applyFeed({ rows: [{
      id: "sequence-regression-guard",
      seq: 0,
      t: "2026-12-01T09:00:00.000Z",
      model: "stale-zero-sequence",
      cost: 0,
    }] });
    assert.equal(zeroSequence.upserted, 0);
    assert.equal(zeroSequence.unchanged, 1);
    assert.equal(store.getEntry("sequence-regression-guard").seq, 9);
    assert.equal(store.getEntry("sequence-regression-guard").row.model, "newer-model");

    const invalidSequence = await store.applyFeed({ rows: [{
      id: "sequence-regression-guard",
      seq: "not-a-sequence",
      t: "2026-11-01T09:00:00.000Z",
      model: "invalid-sequence",
      cost: 1,
    }] });
    assert.equal(invalidSequence.upserted, 0);
    assert.equal(invalidSequence.unchanged, 1);
    assert.equal(store.getEntry("sequence-regression-guard").seq, 9);
    await store.close();

    const recovered = new ArchiveStore(archiveDir);
    await recovered.init();
    assert.equal(recovered.getEntry("sequence-regression-guard").seq, 9);
    assert.equal(recovered.getEntry("sequence-regression-guard").row.model, "newer-model");
    await recovered.close();
  });
});


test("first startup accepts a genuinely empty archive with no manifest or snapshot", async () => {
  await withTempDir(async (root) => {
    const archiveDir = join(root, "archive");
    await (await import("node:fs/promises")).mkdir(archiveDir, { recursive: true });
    await writeFile(join(archiveDir, "operator-note.txt"), "non-authoritative file", "utf8");

    const store = new ArchiveStore(archiveDir);
    await store.init();
    assert.equal(store.entries.size, 0);
    assert.equal(store.integrity.snapshotHashOk, null);
    await store.applyFeed({ rows: [{
      id: "first-run-row",
      seq: 1,
      t: "2027-01-01T00:00:00.000Z",
      model: "fresh-archive",
    }] });
    assert.ok(store.getEntry("first-run-row"));
    await store.close();
  });
});

test("manifest SHA-256 accepts uppercase hexadecimal digests", async () => {
  await withTempDir(async (root) => {
    const archiveDir = join(root, "archive");
    const original = new ArchiveStore(archiveDir);
    await original.init();
    await original.applyFeed({ rows: [{
      id: "uppercase-manifest-digest",
      seq: 1,
      t: "2027-01-01T00:00:00.000Z",
      model: "fixture",
    }] });
    await original.compact();
    await original.close();

    const manifestPath = join(archiveDir, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const expectedDigest = manifest.sha256;
    manifest.sha256 = manifest.sha256.toUpperCase();
    await writeFile(manifestPath, JSON.stringify(manifest), "utf8");

    const recovered = new ArchiveStore(archiveDir);
    await recovered.init();
    assert.equal(recovered.integrity.snapshotHashOk, true);
    assert.equal(recovered.getEntry("uppercase-manifest-digest").row.model, "fixture");
    assert.equal((await readFile(manifestPath, "utf8")).includes(expectedDigest.toUpperCase()), true);
    await recovered.close();
  });
});

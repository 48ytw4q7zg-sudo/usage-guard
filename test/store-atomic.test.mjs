import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { ArchiveStore, readJSONSafe, readLines, writeJSONAtomic } from "../lib/store.mjs";

async function withTempDir(fn) {
  const root = await mkdtemp(join(os.tmpdir(), "usage-guard-atomic-"));
  try {
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
}

test("readJSONSafe falls back only for a missing optional file", async () => {
  await withTempDir(async (root) => {
    const missing = join(root, "missing.json");
    assert.deepEqual(await readJSONSafe(missing, { firstRun: true }), { firstRun: true });

    const corrupt = join(root, "corrupt.json");
    await writeFile(corrupt, "{broken", "utf8");
    await assert.rejects(
      () => readJSONSafe(corrupt, { shouldNotBeUsed: true }),
      (error) => error.code === "ERR_INVALID_JSON" && error.path === corrupt,
    );
  });
});

test("readJSONSafe propagates unexpected filesystem errors instead of returning fallback", async () => {
  await withTempDir(async (root) => {
    const directory = join(root, "not-a-json-file");
    await mkdir(directory);
    await assert.rejects(() => readJSONSafe(directory, { silentlyReset: true }));
  });
});

test("readLines treats only ENOENT as an empty optional log", async () => {
  await withTempDir(async (root) => {
    const missing = join(root, "missing.ndjson");
    const seen = [];
    await readLines(missing, (line) => seen.push(line));
    assert.deepEqual(seen, []);

    const directory = join(root, "not-a-log-file");
    await mkdir(directory);
    await assert.rejects(() => readLines(directory, (line) => seen.push(line)));
  });
});

test("readLines can require a file when an absent snapshot is an integrity failure", async () => {
  await withTempDir(async (root) => {
    const missing = join(root, "required-snapshot.ndjson");
    await assert.rejects(
      () => readLines(missing, () => {}, { missingOk: false }),
      (error) => error.code === "ENOENT",
    );
  });
});

test("compacted archive refuses a missing snapshot instead of recovering as empty", async () => {
  await withTempDir(async (root) => {
    const dir = join(root, "archive");
    const store = new ArchiveStore(dir);
    await store.init();
    await store.applyFeed({ rows: [{
      id: "recovery-required",
      seq: 1,
      t: "2026-12-31T10:00:00Z",
      origin: "session",
      model: "fixture-model",
      cost: 0.5,
      in: 10,
      out: 20,
    }] });
    await store.compact();
    const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
    await store.close();
    await rm(join(dir, manifest.snapshotFile));

    const recovered = new ArchiveStore(dir);
    await assert.rejects(
      () => recovered.init(),
      (error) => error.code === "ENOENT",
    );
  });
});

test("orphaned compacted snapshot without manifest blocks startup", async () => {
  await withTempDir(async (root) => {
    const dir = join(root, "archive");
    const store = new ArchiveStore(dir);
    await store.init();
    await store.applyFeed({ rows: [{
      id: "orphaned-snapshot",
      seq: 1,
      t: "2026-12-31T10:00:00Z",
      origin: "session",
      model: "fixture-model",
      cost: 0.5,
      in: 10,
      out: 20,
    }] });
    await store.compact();
    await store.close();
    await rm(join(dir, "manifest.json"));

    const recovered = new ArchiveStore(dir);
    await assert.rejects(
      () => recovered.init(),
      /snapshot files exist without a valid manifest/,
    );
  });
});

test("manifest snapshot path traversal is rejected before file access", async () => {
  await withTempDir(async (root) => {
    const dir = join(root, "archive");
    await mkdir(dir);
    await writeFile(join(dir, "manifest.json"), JSON.stringify({
      version: 2,
      snapshotFile: "../outside.ndjson",
      sha256: "0".repeat(64),
    }));
    const recovered = new ArchiveStore(dir);
    await assert.rejects(
      () => recovered.init(),
      /invalid snapshot filename/,
    );
  });
});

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

test("CSV export neutralizes formula-like text cells without changing numeric values", async () => {
  await withTempDir(async (root) => {
    const store = new ArchiveStore(join(root, "archive"));
    await store.init();
    await store.applyFeed({ rows: [{
      id: "csv-formula-fixture",
      seq: 1,
      t: "2026-12-31T10:00:00Z",
      origin: "session",
      agent: "=1+1",
      provider: " +SUM(1,1)",
      model: "\t=HYPERLINK(\"https://example.invalid\")",
      req: "@SUM(1,1)",
      served: "normal",
      cost: -0.25,
      in: 10,
      out: 20,
    }] });

    const exported = await store.exportReadable();
    const csv = await readFile(exported.files[0].csv, "utf8");
    assert.ok(csv.includes("'=1+1"), "formula-like text should be prefixed as literal text");
    assert.ok(csv.includes("\"'+SUM(1,1)\""), "quoted formula-like text should be neutralized and remain quoted");
    assert.ok(csv.includes("'=HYPERLINK("), "a leading tab must be removed before a formula prefix is exported");
    assert.ok(csv.includes("'@SUM(1,1)"), "at-sign formula prefixes should be neutralized");
    assert.ok(csv.includes(",-0.25,"), "numeric negative values must remain numeric");

    await store.close();
  });
});

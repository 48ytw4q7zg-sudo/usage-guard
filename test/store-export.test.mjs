import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { ArchiveStore } from "../lib/store.mjs";

test("CSV export neutralizes formula-like text while preserving numeric amounts", async () => {
  const root = await mkdtemp(join(os.tmpdir(), "usage-guard-csv-"));
  const archiveDir = join(root, "archive");
  const store = new ArchiveStore(archiveDir);

  try {
    await store.init();
    const tab = String.fromCharCode(9);
    await store.applyFeed({
      rows: [{
        id: "csv-formula-fixture",
        seq: 1,
        t: "2027-01-01T12:00:00.000Z",
        origin: "session",
        agent: "  =HYPERLINK(1)",
        provider: "\t+CMD()",
        model: "@SUM(1,2)",
        req: "safe-request",
        served: "safe-served",
        in: 10,
        out: 5,
        cost: -0.5,
      }],
    });

    await store.exportReadable();
    const csv = await readFile(join(archiveDir, "exports", "usage-2027-01.csv"), "utf8");

    assert.ok(csv.includes("'  =HYPERLINK(1)"));
    assert.ok(csv.includes("'" + tab + "+CMD()"));
    assert.ok(csv.includes("\"'@SUM(1,2)\""));
    assert.ok(csv.includes(",-0.5,"));
    assert.ok(csv.includes("safe-request"));
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

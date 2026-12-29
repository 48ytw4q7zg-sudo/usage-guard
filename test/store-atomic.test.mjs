import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { writeJSONAtomic } from "../lib/store.mjs";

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

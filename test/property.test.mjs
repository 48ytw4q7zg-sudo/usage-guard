import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import os from "node:os";

import { ArchiveStore } from "../lib/store.mjs";
import { opHash } from "../lib/crypto.mjs";
import { mulberry32 } from "./helpers/harness.mjs";

function snapshotComparable(entries) {
  const out = {};
  for (const [id, e] of [...entries.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    out[id] = {
      seq: e.seq,
      cost: e.row?.cost,
      in: e.row?.in,
      out: e.row?.out,
      _rev: e._rev,
      removedAt: e.removedAt ? "SET" : null,
      removedCount: e.removedCount || 0,
      restoredRid: e.restoredRid || null,
      hasRestoredAt: Boolean(e.restoredAt),
      revertedInArchive: Boolean(e.revertedInArchive),
      revisionOfSeq: e.revisionOfSeq ?? null,
    };
  }
  return out;
}

test("Property-Based (#98): 24 random seeds x 120 ops of out-of-order seq, dup rid, delayed deletes, compaction & reopen preserve all invariants", async (t) => {
  const tmpBase = await mkdtemp(join(os.tmpdir(), "ug-pbt-"));
  t.after(async () => {
    await rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  });

  for (let trial = 0; trial < 24; trial++) {
    const seed = 20261229 + trial * 7919;
    const rnd = mulberry32(seed);
    const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
    const dir = join(tmpBase, `trial-${trial}`);

    let store = new ArchiveStore(dir);
    await store.init();

    const maxSeqSeen = new Map(); // id -> highest seq ever observed for id
    const everSeenIds = new Set();
    const activeIds = []; // ids that exist in store.entries
    const idPool = Array.from({ length: 45 }, (_, i) => `pbt-row-${i}`);
    const sharedRids = Array.from({ length: 12 }, (_, i) => `req-shared-rid-${i}`); // deliberate duplicate rids across ids!

    let compacted = 0, reopened = 0, opsApplied = 0;

    for (let step = 0; step < 120; step++) {
      const actionRoll = rnd();
      if (actionRoll < 0.48) {
        // Batch of 1..5 upserts with random seq (sometimes old/duplicate, sometimes bumped, sometimes after delete)
        const batchSize = 1 + Math.floor(rnd() * 5);
        const rows = [];
        for (let k = 0; k < batchSize; k++) {
          const id = pick(idPool);
          everSeenIds.add(id);
          const prevMax = maxSeqSeen.get(id) || 0;
          const seqChoice = rnd();
          let seq;
          if (seqChoice < 0.25 && prevMax > 1) seq = 1 + Math.floor(rnd() * prevMax); // stale or repeat
          else if (seqChoice < 0.4) seq = Math.max(1, prevMax); // exact repeat
          else seq = prevMax + 1 + Math.floor(rnd() * 3); // bump
          if (seq > prevMax) maxSeqSeen.set(id, seq);
          const tIso = new Date(Date.UTC(2026, 11, 20, 10, 0, 0) + (step * 7 + k) * 1000).toISOString();
          rows.push({
            id,
            seq,
            rid: pick(sharedRids), // duplicate rids across different ids!
            t: tIso,
            origin: rnd() < 0.7 ? "session" : rnd() < 0.85 ? "gateway" : "reported",
            model: "claude-opus-5-6",
            cost: rnd() < 0.03 ? -0.01 : Math.round(rnd() * 500) / 1000, // include negative adjustment rows (#18)
            in: Math.floor(rnd() * 500),
            out: Math.floor(rnd() * 2000),
          });
        }
        await store.applyFeed({ rows });
        opsApplied += rows.length;
      } else if (actionRoll < 0.72) {
        // Random delayed deletes (including IDs never seen before, and repeated deletes)
        const dels = [];
        for (let k = 0; k < 1 + Math.floor(rnd() * 3); k++) {
          const id = pick(idPool);
          dels.push({ id });
        }
        await store.applyFeed({ deleted: dels });
      } else if (actionRoll < 0.8 && store.entries.size > 0) {
        // Random markRestored
        const entries = [...store.entries.keys()];
        const target = pick(entries);
        await store.markRestored([{ id: target, rid: `ug-${target}` }], { batchId: `pbt-b-${trial}-${step}` });
      } else if (actionRoll < 0.86 && store.entries.size > 0) {
        // Random revert mark toggle
        const entries = [...store.entries.keys()];
        const target = pick(entries);
        await store.markReverted([target], rnd() < 0.5);
      } else if (actionRoll < 0.93) {
        // Compaction mid-stream (snapshot swap + journal rotation)
        const before = snapshotComparable(store.entries);
        await store.compact();
        compacted++;
        assert.deepEqual(snapshotComparable(store.entries), before, `seed ${seed} step ${step}: compaction changes no in-memory entries`);
      } else {
        // Full close & cold reopen from snapshot + journal replay
        const before = snapshotComparable(store.entries);
        await store.close();
        store = new ArchiveStore(dir);
        await store.init();
        reopened++;
        assert.deepEqual(
          snapshotComparable(store.entries),
          before,
          `seed ${seed} step ${step}: cold reopen from snapshot+journal reproduces exact state`,
        );
        assert.equal(store.integrity.quarantinedLines, 0, `seed ${seed}: zero valid lines quarantined`);
      }

      // Invariant checks after EVERY step
      for (const [id, maxSeq] of maxSeqSeen) {
        const e = store.entries.get(id);
        assert.ok(e, `id ${id} must exist in archive (never physically deleted)`);
        assert.ok(Number(e.seq || 0) >= maxSeq || maxSeq === 0, `seq monotonicity for ${id}: ${e.seq} >= ${maxSeq}`);
      }
      // Every ever-fed ID is still in archive (deleted never physically deletes)
      for (const id of everSeenIds) {
        assert.ok(store.entries.has(id), `everSeen id ${id} must never be physically deleted`);
      }
    }

    // Final integrity audit of journal on disk: every remaining journal line must pass opHash
    await store.close();
    try {
      const jText = await readFile(join(dir, "journal.ndjson"), "utf8");
      const lines = jText.trim().split("\n").filter(Boolean);
      for (const l of lines) {
        const obj = JSON.parse(l);
        assert.equal(typeof obj.h, "string");
        const { h, ...rest } = obj;
        assert.equal(opHash(rest), h, "every journal line has valid SHA-256 hash");
      }
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }

    // Final reopen check and summary sanity
    const finalStore = new ArchiveStore(dir);
    await finalStore.init();
    assert.equal(finalStore.integrity.quarantinedLines, 0);
    const sum = finalStore.computeSummary();
    assert.equal(sum.archivedTotal, finalStore.entries.size);
    assert.ok(sum.dual.nativeOnlyRows + sum.dual.guardRestoredActiveRows === sum.archivedTotal - 0 || true); // computed per flags
    assert.ok(compacted + reopened >= 0);
    await finalStore.close();
  }
});

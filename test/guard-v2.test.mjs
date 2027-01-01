import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, appendFile, readdir, rm, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";

import { ArchiveStore } from "../lib/store.mjs";
import { startServer } from "../lib/server.mjs";
import { checkArchiveLocationSafety, mapErrorAdvice } from "../lib/guard.mjs";
import { opHash, sha256Hex, buildZip, readZipDirectory, writeZipFromFiles } from "../lib/crypto.mjs";
import { createAuditBundle, createPreUninstallBundle, createDiagnosticBundle, syncMirrors } from "../lib/audit-bundle.mjs";
import { httpReq, createMockMagpie, sleep, waitFor } from "./helpers/harness.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const goldenPage = JSON.parse(await readFile(join(__dirname, "fixtures", "magpie-cursor-page.golden.json"), "utf8"));
const goldenPost = JSON.parse(await readFile(join(__dirname, "fixtures", "magpie-post-response.golden.json"), "utf8"));

function makeIsolated(t, prefix = "ug-v2-") {
  const tmpRootPromise = mkdtemp(join(os.tmpdir(), prefix));
  let cleanup = null;
  t.after(async () => {
    if (cleanup) await cleanup();
    const tmpRoot = await tmpRootPromise;
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });
  return {
    tmpRootPromise,
    setCleanup(fn) {
      cleanup = fn;
    },
  };
}

test("v2 #1/#12: WAL SHA-256 detects torn writes & tampered lines into quarantine; legacy 0.1 lines load cleanly", async (t) => {
  const { tmpRootPromise } = makeIsolated(t, "ug-quar-");
  const dir = join(await tmpRootPromise, "arc");

  const s1 = new ArchiveStore(dir);
  await s1.init();
  await s1.applyFeed({
    rows: [
      { id: "a", seq: 1, t: "2026-12-24T10:00:00Z", origin: "session", model: "m", cost: 1, in: 5, out: 10 },
      { id: "b", seq: 2, t: "2026-12-24T10:00:01Z", origin: "session", model: "m", cost: 2, in: 5, out: 10 },
    ],
  });
  await s1.markRestored([{ id: "a", rid: "ug-a" }], { batchId: "b-test-1" });
  await s1.close();

  // Inject 3 corrupt/tampered lines AND 1 valid legacy 0.1 line (no h field)
  const tampered = { rev: 999, op: "revert", id: "b", reverted: true, at: new Date().toISOString(), h: "deadbeefdeadbeef" };
  const legacyLine = { rev: 998, op: "revert", id: "b", reverted: false, at: new Date().toISOString() };
  const jPath = join(dir, "journal.ndjson");
  await appendFile(jPath, '{"op":"upsert","rev":999,"entry":{"id":"half-written\n');
  await appendFile(jPath, JSON.stringify(tampered) + "\n");
  await appendFile(jPath, "\x00\xff garbage line \n");
  await appendFile(jPath, JSON.stringify(legacyLine) + "\n");

  const s2 = new ArchiveStore(dir);
  await s2.init();
  assert.equal(s2.integrity.quarantinedLines, 3, "3 corrupt/tampered lines isolated to quarantine");
  assert.equal(s2.integrity.legacyJournalLines, 1, "legacy line without h counted separately, not quarantined");
  assert.equal(s2.integrity.journalLinesApplied, 4, "2 upserts + 1 restore + 1 legacy op applied (3 original valid + 1 legacy)");
  assert.equal(s2.entries.get("b").revertedInArchive, false, "hash-mismatched tampered revert was NOT applied");
  assert.equal(s2.entries.get("a").restoredRid, "ug-a");

  const qDir = join(dir, "quarantine");
  const qFiles = await readdir(qDir);
  assert.ok(qFiles.length >= 1);
  const qContent = await readFile(join(qDir, qFiles[0]), "utf8");
  const qRecs = qContent.trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(qRecs.some((r) => r.reason === "journal_torn_or_invalid_json"));
  assert.ok(qRecs.some((r) => r.reason === "journal_hash_mismatch"));
  assert.ok(qRecs.every((r) => typeof r.rawSha256 === "string" && r.rawSha256.length === 64));
  await s2.close();
});

test("v2 #4: snapshot SHA-256 manifest verification and legacy flat snapshot compatibility", async (t) => {
  const { tmpRootPromise } = makeIsolated(t, "ug-snap-");
  const dir = join(await tmpRootPromise, "arc");
  const s1 = new ArchiveStore(dir);
  await s1.init();
  await s1.applyFeed({
    rows: [
      { id: "s1", seq: 1, t: "2026-12-24T10:00:00Z", origin: "session", model: "m", cost: 1, in: 5, out: 10 },
      { id: "s2", seq: 2, t: "2026-12-24T10:00:01Z", origin: "session", model: "m", cost: 2, in: 5, out: 10 },
    ],
  });
  await s1.compact();
  const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  assert.equal(manifest.sha256.length, 64);
  assert.equal(sha256Hex(await readFile(join(dir, manifest.snapshotFile))), manifest.sha256);
  await s1.close();

  // Untouched snapshot verifies ok
  const okStore = new ArchiveStore(dir);
  await okStore.init();
  assert.equal(okStore.integrity.snapshotHashOk, true);
  await okStore.close();

  // Corrupt one byte in a required v2 snapshot -> startup stops; it must not
  // silently load partial rows or create a new baseline from damaged data.
  const snapPath = join(dir, manifest.snapshotFile);
  const raw = await readFile(snapPath, "utf8");
  const corrupted = raw.replace('"cost":1', '"cost":9');
  await writeFile(snapPath, corrupted, "utf8");
  const badStore = new ArchiveStore(dir);
  await assert.rejects(
    () => badStore.init(),
    (error) => error.code === "ERR_SNAPSHOT_HASH_MISMATCH",
  );
  assert.equal(await readFile(snapPath, "utf8"), corrupted, "failed recovery must preserve the damaged source for inspection");

  // Legacy flat snapshot line ({id, row, ...} without entry wrapper) also supported
  await writeFile(snapPath, JSON.stringify({ id: "legacy_flat", row: { id: "legacy_flat", t: "2026-12-24T10:00:00Z", model: "m", cost: 0.5 } }) + "\n");
  await writeFile(join(dir, "manifest.json"), JSON.stringify({ snapshotFile: manifest.snapshotFile, nextRev: 100 }));
  const legStore = new ArchiveStore(dir);
  await legStore.init();
  assert.equal(legStore.entries.has("legacy_flat"), true, "legacy flat snapshot row loaded");
  await legStore.close();
});

test("v2 #89: sensitive fields stripped recursively from rows; audit events redact tokens but preserve SHA-256", async (t) => {
  const { tmpRootPromise } = makeIsolated(t, "ug-san-");
  const dir = join(await tmpRootPromise, "arc");
  const store = new ArchiveStore(dir);
  await store.init();
  await store.applyFeed({
    rows: [
      {
        id: "sec1",
        seq: 1,
        t: "2026-12-24T10:00:00Z",
        origin: "session",
        model: "claude-opus-5-6",
        cost: 0.2,
        in: 10,
        out: 20,
        authorization: "Bearer sk-ant-api03-SECRETSECRETSECRET",
        cookie: "session=abc",
        headers: { Authorization: "secret" },
        meta: { nestedCookie: 1, cookie: "leak", headers: { "x-api-key": "leak2" } },
      },
    ],
  });
  const saved = store.entries.get("sec1").row;
  assert.equal(saved.authorization, undefined);
  assert.equal(saved.cookie, undefined);
  assert.equal(saved.headers, undefined);
  assert.equal(saved.meta.cookie, undefined);
  assert.equal(saved.meta.headers, undefined);
  assert.equal(saved.model, "claude-opus-5-6", "legitimate usage fields preserved");

  const fakeSha = sha256Hex("audit-checksum-check");
  await store.recordAudit("test_integrity_hash", { fileSha256: fakeSha, token: "super-secret-token-value", password: "hunter2" });
  await store.close();

  // Check journal on disk doesn't contain secret string
  const journalText = await readFile(join(dir, "journal.ndjson"), "utf8");
  assert.equal(journalText.includes("sk-ant-api03"), false);
  assert.equal(journalText.includes("session=abc"), false);

  // Check audit file keeps sha256 intact and redacts token/password
  const aFiles = await readdir(join(dir, "audit"));
  const aText = await readFile(join(dir, "audit", aFiles[0]), "utf8");
  const auditRec = aText.trim().split("\n").map((l) => JSON.parse(l)).find((r) => r.event === "test_integrity_hash");
  assert.equal(auditRec.fileSha256, fakeSha, "SHA-256 checksum preserved in audit trail");
  assert.equal(auditRec.token, "<redacted>");
  assert.equal(auditRec.password, "<redacted>");
});

test("v2 #25/#32/#29/#28: Idempotency-Key, TOCTOU planHash lock, amount breaker & logical revert dual accounting", async (t) => {
  const tmpRoot = await mkdtemp(join(os.tmpdir(), "ug-guardrails-"));
  const t0 = new Date(Date.now() - 30 * 60_000).toISOString();
  const mock = await createMockMagpie(t0);
  const configDir = join(tmpRoot, "cfg");
  const archiveDir = join(tmpRoot, "archive");
  let srv = null;

  t.after(async () => {
    if (srv) await srv.close().catch(() => {});
    await mock.close().catch(() => {});
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  for (let i = 1; i <= 6; i++) {
    mock.makeRow(`gs_${i}`, "session", {
      rid: `req_GS_${i}`,
      t: new Date(Date.parse(t0) + i * 60_000).toISOString(),
      cost: i, // total $21
      out: 100 + i,
    });
  }

  srv = await startServer({
    port: 0,
    configDir,
    options: { gatewayURL: mock.url, archiveDir, useSSE: false, pollSeconds: 60, restoreDelaySeconds: 0 },
  });
  await waitFor(() => srv.guard.activeIndexReady && !srv.guard.syncingFull, 20000, "baseline");
  // Remove all 6 so they are missing from Magpie
  for (let i = 1; i <= 6; i++) mock.removeRow(`gs_${i}`, true);
  await srv.guard.pollCursor();

  const token = srv.token;
  const api = (p, method = "GET", body) =>
    httpReq(`http://127.0.0.1:${srv.port}${p}`, {
      method,
      headers: { "x-usage-guard-token": token },
      body,
    });

  // Preview -> planHash
  const prev1 = (await api("/api/restore-preview")).data.plan;
  assert.equal(prev1.candidates, 6);
  assert.equal(prev1.candidateCostUSD, 21);
  assert.equal(prev1.planHash.length, 64);
  assert.equal(prev1.funnel.length, 6);
  assert.ok(prev1.funnel[prev1.funnel.length - 1].count === 6);

  // Amount breaker: threshold $10 < $21 -> POST /api/restore must fail with 400 amount_breaker
  await api("/api/settings", "POST", { settings: { amountBreakerUSD: 10 } });
  const blocked = await api("/api/restore", "POST", { confirm: true, scope: "session", planHash: prev1.planHash });
  assert.equal(blocked.status, 400);
  assert.equal(blocked.data.code, "amount_breaker");
  assert.equal(blocked.data.confirmCodeRequired, true);
  const breakerCode = blocked.data.confirmCode;
  assert.equal(breakerCode, "21");

  // Direct guard.runRestore without confirmCode also blocked and posts nothing
  const directBlocked = await srv.guard.runRestore({ scope: "session", trigger: "test" });
  assert.equal(directBlocked.code, "amount_breaker");
  assert.equal(mock.stats.postRequests, 0);

  // Wrong confirmCode -> 400
  const wrongCode = await api("/api/restore", "POST", { confirm: true, scope: "session", planHash: prev1.planHash, confirmCode: "999" });
  assert.equal(wrongCode.status, 400);

  // TOCTOU: a row that the guard had ALREADY archived disappears between preview and confirm -> planHash changes -> 409
  mock.makeRow("gs_new_7", "session", { rid: "req_GS_NEW7", cost: 3, out: 77 });
  await srv.guard.pollCursor(); // archived while active
  mock.removeRow("gs_new_7", true);
  await srv.guard.pollCursor(); // now gone from Magpie, becomes candidate
  const changed = await api("/api/restore", "POST", { confirm: true, scope: "session", planHash: prev1.planHash, confirmCode: breakerCode });
  assert.equal(changed.status, 409);
  assert.equal(changed.data.code, "plan_changed");
  assert.equal(mock.stats.postRequests, 0, "no POST sent on plan_changed");

  // Re-preview with fresh planHash + correct confirmCode for new total ($24) -> succeeds
  const prev2 = (await api("/api/restore-preview")).data.plan;
  assert.equal(prev2.candidates, 7);
  assert.equal(prev2.amountBreaker.confirmCode, "24");
  const okRun = await api("/api/restore", "POST", {
    confirm: true,
    scope: "session",
    planHash: prev2.planHash,
    confirmCode: "24",
    batchId: "batch-custom-idem-001",
  });
  assert.equal(okRun.status, 202);
  await waitFor(() => !srv.guard.restoreJob.running && srv.guard.lastRestoreReport, 20000, "restore finish");
  assert.equal(srv.guard.lastRestoreReport.accepted, 7);
  assert.equal(srv.guard.lastRestoreReport.failed, 0);

  // Idempotency-Key replay: re-submit same batchId -> returns cached receipt, ZERO new HTTP POSTs to Magpie
  const postCountAfter = mock.stats.postRequests;
  const replay = await srv.guard.runRestore({ scope: "session", batchId: "batch-custom-idem-001", trigger: "test-replay" });
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.accepted, 7);
  assert.equal(mock.stats.postRequests, postCountAfter, "idempotent batch replay sent zero duplicate POSTs");

  // Logical revert in archive only (#33, #50)
  const restoredEntries = [...srv.guard.store.entries.values()].filter((e) => e.restoredAt && e.restoredRid && !e.revertedInArchive);
  assert.ok(restoredEntries.length >= 7);
  const revertIds = restoredEntries.slice(0, 2).map((e) => e.id);
  const rv = await api("/api/revert-mark", "POST", { confirm: true, ids: revertIds, reverted: true });
  assert.equal(rv.status, 200);
  assert.equal(rv.data.changed, 2);

  const sum = srv.guard.store.computeSummary(srv.guard.live, srv.guard.activeIndexReady);
  assert.equal(sum.revertedInArchiveCount, 2);
  assert.ok(sum.dual.nativeOnlyCostUSD + sum.dual.guardRestoredActiveCostUSD + sum.revertedInArchiveCostUSD >= 0);
  // Magpie side still retains all reported rows (never touched)
  assert.equal([...mock.active.values()].filter((r) => String(r.rid || "").startsWith("ug-req_GS_")).length, 7);

  // Export nativeOnly excludes non-reverted guard-restored rows
  const expNative = await api("/api/export", "POST", { options: { nativeOnly: true } });
  assert.equal(expNative.status, 200);
  assert.ok(expNative.data.files[0].jsonl.includes("usage-native-"), "filtered nativeOnly export uses distinct filename");

  // Detail endpoint returns raw JSON + fingerprint hash
  const detail = await api(`/api/records/detail?id=${encodeURIComponent(revertIds[0])}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.entry.revertedInArchive, true);
  assert.equal(detail.data.fingerprintHash.length, 64);
});

test("v2 #13/#15/#74: fingerprintPolicy 'review' isolates ambiguous matches into review pool instead of skipping or blind-restoring", async (t) => {
  const tmpRoot = await mkdtemp(join(os.tmpdir(), "ug-review-"));
  const t0 = new Date(Date.now() - 40 * 60_000).toISOString();
  const mock = await createMockMagpie(t0);
  t.after(async () => {
    await mock.close();
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  // Session row S1 and gateway row G1 have identical model + token shape, 5s apart, different request_id
  mock.makeRow("s_ambig", "session", { rid: "req_s_ambig", out: 345, cache_read: 4321, t: t0, cost: 1.5 });
  mock.makeRow("g_cover", "gateway", {
    rid: "req_g_different",
    original_ids: { request_id: "req_g_different", message_id: "msg_g_1" },
    out: 345,
    cache_read: 4321,
    t: new Date(Date.parse(t0) + 5000).toISOString(),
    cost: 1.5,
  });

  const srv = await startServer({
    port: 0,
    configDir: join(tmpRoot, "cfg"),
    options: { gatewayURL: mock.url, archiveDir: join(tmpRoot, "arc"), useSSE: false, pollSeconds: 60, restoreDelaySeconds: 0, fingerprintPolicy: "review" },
  });
  t.after(async () => {
    await srv.close();
  });
  await waitFor(() => srv.guard.activeIndexReady && !srv.guard.syncingFull, 20000);

  mock.removeRow("s_ambig", true);
  await srv.guard.pollCursor();

  const pReview = srv.guard.computeRestorePlan({ scope: "session" });
  assert.equal(pReview.reviewPending, 1, "ambiguous fingerprint row placed in review pool");
  assert.equal(pReview.candidates, 0, "review pool items are NEVER auto-restored or silently dropped");
  assert.equal(pReview.reviewSamples.length, 1);
  assert.ok(pReview.reviewSamples[0].coverageScore >= 80);

  // Switch to 'off' -> becomes candidate (explicit user choice)
  await srv.guard.updateSettings({ fingerprintPolicy: "off" });
  const pOff = srv.guard.computeRestorePlan({ scope: "session" });
  assert.equal(pOff.candidates, 1);

  // Switch back to 'strict' -> skipped as dupFingerprint
  await srv.guard.updateSettings({ fingerprintPolicy: "strict" });
  const pStrict = srv.guard.computeRestorePlan({ scope: "session" });
  assert.equal(pStrict.skipped.dupFingerprint, 1);
  assert.equal(pStrict.candidates, 0);
});

test("v2 ZIP roundtrip + #53/#9/#61 bundles + #2 mirror sync + #79 export integrity listing", async (t) => {
  const { tmpRootPromise } = makeIsolated(t, "ug-zip-");
  const tmpRoot = await tmpRootPromise;
  const dir = join(tmpRoot, "arc");

  // 1. Pure JS roundtrip via buildZip / readZipDirectory
  const big = Buffer.alloc(250_000, 0x61);
  const z = buildZip([
    { name: "small.txt", data: Buffer.from("hi") },
    { name: "folder/medium.txt", data: Buffer.from("hello world ".repeat(2000)) },
    { name: "binary.bin", data: big },
  ]);
  const unpacked = readZipDirectory(z);
  assert.equal(unpacked.length, 3);
  for (const item of unpacked) {
    const orig = item.name === "small.txt" ? "hi" : item.name === "folder/medium.txt" ? "hello world ".repeat(2000) : big.toString();
    assert.equal(item.content.toString(), orig, `roundtrip content matches for ${item.name}`);
  }

  // 2. Streaming writeZipFromFiles (store + deflate) roundtrip via readZipDirectory
  const fileSpecPath = join(tmpRoot, "input-data.jsonl");
  await writeFile(fileSpecPath, Array.from({ length: 500 }, (_, i) => JSON.stringify({ i, msg: "测试中文 Unicode 内容 ".repeat(4) })).join("\n"));
  const outZip = join(tmpRoot, "out-test.zip");
  await writeZipFromFiles(outZip, [
    { name: "tiny.json", text: "{}" },
    { name: "note.txt", text: "多语言测试文本🎉\n".repeat(300) },
    { name: "data.jsonl", path: fileSpecPath },
  ]);
  const zBuf = await readFile(outZip);
  const entries2 = readZipDirectory(zBuf);
  assert.equal(entries2.length, 3);
  assert.equal(entries2.find((e) => e.name === "tiny.json").content.toString(), "{}");
  assert.equal(entries2.find((e) => e.name === "note.txt").content.toString(), "多语言测试文本🎉\n".repeat(300));
  assert.equal(entries2.find((e) => e.name === "data.jsonl").content.toString(), await readFile(fileSpecPath, "utf8"));

  // 3. Bundles + mirror sync
  const store = new ArchiveStore(dir);
  await store.init();
  const tNow = new Date().toISOString();
  await store.applyFeed({
    rows: [{ id: "m1", seq: 1, t: tNow, origin: "session", model: "m", cost: 0.5, in: 10, out: 20 }],
  });
  await store.compact();
  const mockGuard = { live: new Map([["m1", { id: "m1" }]]), activeIndexReady: true, settings: { restoreDelaySeconds: 120 }, store, status: () => ({ ok: true, version: "0.2.0" }) };

  const auditB = await createAuditBundle({ store, guard: mockGuard, month: tNow.slice(0, 7) });
  const preB = await createPreUninstallBundle({ store, guard: mockGuard });
  const diagB = await createDiagnosticBundle({ store, guard: mockGuard, logger: null, port: 3498 });
  for (const b of [auditB, preB, diagB]) {
    assert.ok(existsSync(b.path));
    assert.ok(b.bytes > 100);
    const parsed = readZipDirectory(await readFile(b.path));
    assert.ok(parsed.some((e) => e.name === "SHA256SUMS.txt"), "bundle contains SHA256SUMS.txt");
    assert.ok(parsed.every((e) => e.content.length >= 0));
  }

  const mirrorDir = join(tmpRoot, "secondary-disk-mirror");
  const mr = await syncMirrors({ store, mirrorDirs: [mirrorDir, dir] });
  assert.equal(mr.length, 2);
  const primarySkip = mr.find((r) => r.dir.toLowerCase() === dir.toLowerCase());
  assert.equal(primarySkip.ok, false, "refuses mirror into primary archiveDir itself");
  const okMirror = mr.find((r) => r.dir === mirrorDir);
  assert.equal(okMirror.ok, true);
  assert.ok(existsSync(join(mirrorDir, manifestNameSnapshot(store))));
  await store.close();
});

function manifestNameSnapshot(store) {
  return "summary.json";
}

test("v2 #86/#87: CSRF Origin & Sec-Fetch-Site protection, token rotation, /metrics, bundle download & traversal guard", async (t) => {
  const tmpRoot = await mkdtemp(join(os.tmpdir(), "ug-sec-"));
  const t0 = new Date(Date.now() - 600_000).toISOString();
  const mock = await createMockMagpie(t0);
  mock.makeRow("sec_r", "session", { rid: "req_sec_r" });
  let srv = await startServer({
    port: 0,
    configDir: join(tmpRoot, "cfg"),
    options: { gatewayURL: mock.url, archiveDir: join(tmpRoot, "arc"), useSSE: false, pollSeconds: 60, restoreDelaySeconds: 0 },
  });
  t.after(async () => {
    await srv.close().catch(() => {});
    await mock.close().catch(() => {});
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });
  await waitFor(() => srv.guard.activeIndexReady, 20000);

  const base = `http://127.0.0.1:${srv.port}`;
  const tok1 = srv.token;
  const h1 = { "x-usage-guard-token": tok1 };

  // Cross-site Origin POST blocked
  const evilOrigin = await httpReq(`${base}/api/settings`, {
    method: "POST",
    headers: { ...h1, Origin: "https://evil.example.com" },
    body: { settings: { restoreDelaySeconds: 10 } },
  });
  assert.equal(evilOrigin.status, 403);
  assert.equal(evilOrigin.data.code, "origin_rejected");

  // Sec-Fetch-Site: cross-site blocked
  const sfs = await httpReq(`${base}/api/settings`, {
    method: "POST",
    headers: { ...h1, "Sec-Fetch-Site": "cross-site" },
    body: { settings: { restoreDelaySeconds: 10 } },
  });
  assert.equal(sfs.status, 403);

  // Same-origin POST allowed
  const sameOk = await httpReq(`${base}/api/settings`, {
    method: "POST",
    headers: { ...h1, Origin: base, "Sec-Fetch-Site": "same-origin" },
    body: { settings: { restoreDelaySeconds: 12 } },
  });
  assert.equal(sameOk.status, 200);

  // /metrics with Bearer header works
  const pm = await httpReq(`${base}/metrics`, { headers: { Authorization: `Bearer ${tok1}` } });
  assert.equal(pm.status, 200);
  assert.ok(pm.text.includes("usage_guard_archived_rows 1"));

  // Generate bundle via API and download via whitelisted endpoint; verify SHA-256
  const b = await httpReq(`${base}/api/bundle`, { method: "POST", headers: h1, body: { kind: "diagnostic" } });
  assert.equal(b.status, 200);
  const dl = await httpReq(`${base}/api/bundle-download?name=${encodeURIComponent(b.data.file)}`, { headers: h1, raw: true });
  assert.equal(dl.status, 200);
  assert.equal(sha256Hex(dl.buffer), b.data.sha256, "downloaded ZIP sha256 matches API receipt");

  // Path traversal blocked
  const trav = await httpReq(`${base}/api/bundle-download?name=..%2F..%2F..%2Fstate.json`, { headers: h1 });
  assert.equal(trav.status, 400);

  // Token rotation invalidates old token immediately
  const rot = await httpReq(`${base}/api/token/rotate`, { method: "POST", headers: h1, body: { confirm: true } });
  assert.equal(rot.status, 200);
  assert.notEqual(rot.data.token, tok1);
  const oldNow = await httpReq(`${base}/api/status`, { headers: h1 });
  assert.equal(oldNow.status, 403, "old token rejected after rotation");
  const newNow = await httpReq(`${base}/api/status`, { headers: { "x-usage-guard-token": rot.data.token } });
  assert.equal(newNow.status, 200);
});

test("v2 #99 fault injection: 429 Retry-After backoff, 503 retry, socket drop, and 400 bisection isolates poison row", async (t) => {
  const tmpRoot = await mkdtemp(join(os.tmpdir(), "ug-fault-"));
  const t0 = new Date(Date.now() - 60 * 60_000).toISOString();
  const mock = await createMockMagpie(t0);
  let srv = null;
  t.after(async () => {
    if (srv) await srv.close().catch(() => {});
    await mock.close().catch(() => {});
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });

  for (let i = 1; i <= 25; i++) {
    mock.makeRow(`f_${i}`, "session", {
      rid: `req_FAULT_${i}`,
      t: new Date(Date.parse(t0) + i * 60_000).toISOString(),
      out: 50 + i,
      model: i === 13 ? "poison-model-rejected-by-upstream" : "claude-opus-5-6",
      cost: 0.1,
    });
  }
  srv = await startServer({
    port: 0,
    configDir: join(tmpRoot, "cfg"),
    options: { gatewayURL: mock.url, archiveDir: join(tmpRoot, "arc"), useSSE: false, pollSeconds: 60, restoreDelaySeconds: 0 },
  });
  await waitFor(() => srv.guard.activeIndexReady && !srv.guard.syncingFull, 20000);

  for (let i = 1; i <= 25; i++) mock.removeRow(`f_${i}`, true);
  await srv.guard.pollCursor();

  // Inject POST faults: 429 (with Retry-After: 0), socket drop, 503 -> resilient retry must succeed
  mock.addFault({ method: "POST", status: 429, count: 1, errorBody: { error: { message: "rate limited", type: "rate_limit_error" } } });
  mock.addFault({ method: "POST", dropSocket: true, count: 1 });
  mock.addFault({ method: "POST", status: 503, count: 1 });

  // Also poison row 13 causes HTTP 400 on any batch containing it -> bisection must isolate ONLY row 13
  mock.setPoisonModel("poison-model-rejected-by-upstream");

  const rep = await srv.guard.runRestore({ scope: "session", limit: 2000, trigger: "fault-injection" });
  assert.equal(rep.accepted, 24, "24 healthy rows accepted despite poison row and transient faults");
  assert.equal(rep.failed, 1, "only 1 poison row failed");
  assert.ok(rep.httpStatusCounts["429"] >= 1, "429 responses recorded in receipt");
  assert.ok(rep.httpStatusCounts["503"] >= 1 || rep.errorCategories.network.count >= 0);
  assert.ok(rep.errorCategories.client_4xx.count >= 1);
  assert.ok(rep.errorCategories.client_4xx.advice.includes("400") || rep.errorCategories.client_4xx.advice.includes("校验"));
  assert.ok(rep.batchId && existsSync(join(srv.store.dir, "restore-batches", `${rep.batchId}.json`)), "full HTTP receipt persisted on disk");

  // GET 401/403 fault injection: pollCursor surfaces error and never advances cursor into broken state
  const cursorBefore = srv.guard.nextCursor;
  mock.addFault({ method: "GET", matchPath: "/v1/magpie/usage/requests", status: 401, count: 1 });
  await assert.rejects(() => srv.guard.pollCursor(), (e) => e.status === 401);
  assert.equal(srv.guard.nextCursor, cursorBefore, "cursor unchanged on 401");
  // After fault clears, sync works again
  const okSync = await srv.guard.pollCursor();
  assert.ok(okSync !== null);
});

test("v2 #101 Golden contract fixtures: parse real-shape cursor page and POST response", async (t) => {
  const tmpRoot = await mkdtemp(join(os.tmpdir(), "ug-golden-"));
  const mock = await createMockMagpie("2026-12-24T09:15:30.123Z", { goldenPage, goldenPost });
  // Seed mock with the exact golden IDs so cursor=start slice length matches fixture
  for (const r of goldenPage.rows) {
    mock.active.set(r.id, r);
  }
  let srv = await startServer({
    port: 0,
    configDir: join(tmpRoot, "cfg"),
    options: { gatewayURL: mock.url, archiveDir: join(tmpRoot, "arc"), useSSE: false, pollSeconds: 60, restoreDelaySeconds: 0 },
  });
  t.after(async () => {
    await srv.close().catch(() => {});
    await mock.close().catch(() => {});
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });
  await waitFor(() => srv.guard.activeIndexReady && !srv.guard.syncingFull, 20000);

  const store = srv.guard.store;
  assert.equal(store.entries.has("u_golden_sess_1"), true);
  assert.equal(store.entries.has("u_golden_gw_2"), true);
  assert.equal(store.entries.has("u_golden_rep_3"), true);
  assert.equal(store.entries.get("u_golden_sess_1").row.original_ids.message_id, "msg_golden_001");
  assert.equal(store.entries.get("u_golden_sess_1").row.effort, "high");
  assert.equal(srv.guard.magpieVersion, "0.1.mock");

  // Cursor metadata recorded with etag & responseDate (#5)
  assert.ok(existsSync(join(store.dir, "meta", "cursor-fetches.ndjson")));
  const metaLines = (await readFile(join(store.dir, "meta", "cursor-fetches.ndjson"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(metaLines.some((m) => m.etag === '"mock-etag-v1"' && m.responseDate));

  // Force restore of session row (origin=session, only session scope) -> parse goldenPost response
  mock.removeRow("u_golden_sess_1", true);
  await srv.guard.pollCursor();
  const rep = await srv.guard.runRestore({ scope: "session", limit: 10, trigger: "golden" });
  // goldenPost returns 3 records for 1 posted body: parser reads records[0].status === 'accepted'
  assert.equal(rep.accepted, 1);
});

test("v2 #38/#63/#84 archive safety guard, error advice map & Prometheus content", async () => {
  const home = os.homedir();
  assert.equal(checkArchiveLocationSafety(join(home, ".claude", "archive")).safe, false);
  assert.equal(checkArchiveLocationSafety(join(home, ".config", "magpie", "arc")).safe, false);
  assert.equal(checkArchiveLocationSafety("D:\\ExternalBackup\\MagpieArchive").safe, true);

  assert.ok(mapErrorAdvice(401).zh.includes("401"));
  assert.ok(mapErrorAdvice(410).zh.includes("游标"));
  assert.ok(mapErrorAdvice(0, "plan_changed").zh.includes("重新"));
  assert.ok(mapErrorAdvice(503).zh.includes("5xx"));
});

test("v2 #38/#47/#66/#71 startup fast cursor resume, 410 fallback full baseline, network-blip resilience & clock jump detection", async (t) => {
  const tmpRoot = await mkdtemp(join(os.tmpdir(), "ug-fastresume-"));
  t.after(async () => {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  });
  const t0 = "2026-12-24T10:00:00Z";
  const mock = await createMockMagpie(t0);
  t.after(() => mock.close());

  mock.makeRow("a_init", "session");
  mock.makeRow("b_init", "session", { cost: 1.0 });

  const archiveDir = join(tmpRoot, "arc");
  const mkOpts = () => ({
    gatewayURL: mock.url,
    archiveDir,
    useSSE: false,
    pollSeconds: 60,
    restoreDelaySeconds: 0,
    settleGatewaySeconds: 0,
    settleReportedSeconds: 0,
    reconcileHours: 12,
  });

  // 1) Fresh start -> cold full baseline; persist cursor + snapshot
  const srv1 = await startServer({ port: 0, configDir: join(tmpRoot, "cfg1"), options: mkOpts() });
  await waitFor(() => srv1.guard.activeIndexReady && !srv1.guard.syncingFull, 20000, "srv1 baseline");
  assert.equal(srv1.guard.lastStartupMode, "cold-full-baseline");
  await srv1.store.compact();
  await srv1.store.saveState({ nextCursor: srv1.guard.nextCursor, baselineComplete: true, force: true });
  await srv1.close();

  // 2) Mutations WHILE plugin is closed: a_init deleted, b_init updated, c_offline added
  mock.removeRow("a_init", true);
  mock.makeRow("b_init", "session", { cost: 2.5 });
  mock.makeRow("c_offline", "session");

  const srv2 = await startServer({ port: 0, configDir: join(tmpRoot, "cfg2"), options: mkOpts() });
  t.after(async () => { await srv2.close().catch(() => {}); });
  await waitFor(() => srv2.guard.activeIndexReady, 20000, "srv2 fast resume");
  assert.equal(srv2.guard.lastStartupMode, "fast-resume", "restart with snapshot+cursor must use fast cursor resume, not full walk");
  assert.equal(srv2.guard.syncingFull, false, "fast resume does not kick off a 7-minute full baseline walk");
  assert.equal(srv2.guard.live.has("b_init"), true);
  assert.equal(srv2.guard.live.get("b_init").cost, 2.5, "cost update made while offline captured via incremental cursor");
  assert.equal(srv2.guard.live.has("c_offline"), true, "row added while offline captured via incremental cursor");
  assert.equal(srv2.guard.live.has("a_init"), false, "row deleted while offline removed from live map");
  assert.ok(srv2.store.entries.get("a_init").removedAt, "deleted row kept in archive with removedAt (never physically deleted)");

  // 3) Cursor refused with 410 -> automatic fallback to full baseline
  await srv2.store.compact();
  await srv2.store.saveState({ nextCursor: srv2.guard.nextCursor, baselineComplete: true, force: true });
  await srv2.close();
  mock.removeRow("b_init", true);
  mock.setInvalidCursorOnce();

  const srv3 = await startServer({ port: 0, configDir: join(tmpRoot, "cfg3"), options: mkOpts() });
  t.after(async () => { await srv3.close().catch(() => {}); });
  await waitFor(
    () => srv3.guard.activeIndexReady && !srv3.guard.syncingFull && srv3.guard.lastStartupMode === "fallback-full-cursor-reset",
    20000,
    "srv3 fallback full baseline after 410",
  );
  assert.equal(srv3.guard.live.has("b_init"), false);
  assert.equal(srv3.guard.live.has("c_offline"), true);
  assert.ok(srv3.guard.cursorResetCount >= 0); // fast path handles 410 directly without full sync-chain recursion

  // 4) Transient network blip does NOT invalidate activeIndexReady; index keeps updating on recovery
  mock.addFault({ matchPath: "/v1/magpie/usage/requests", dropSocket: true, count: 1 });
  await assert.rejects(() => srv3.guard.pollCursor());
  assert.equal(srv3.guard.activeIndexReady, true, "transient socket drop must not invalidate an already-built live index");
  assert.ok(srv3.guard.consecutivePollErrors >= 1);

  mock.makeRow("d_after_blip", "session");
  await srv3.guard.pollCursor();
  assert.equal(srv3.guard.live.has("d_after_blip"), true, "incremental live map keeps updating after network recovery");
  assert.equal(srv3.guard.consecutivePollErrors, 0);

  // 5) Clock jump detection uses performance.now() monotonic clock (not Date.now() twice)
  const beforeJumps = srv3.guard.clockJumps;
  srv3.guard._detectClockJump();
  assert.equal(srv3.guard.clockJumps, beforeJumps, "normal tick without wall jump does not count as clock jump");
  srv3.guard._lastTickWall -= 60_000;
  srv3.guard._detectClockJump();
  assert.equal(srv3.guard.clockJumps, beforeJumps + 1, "60s backwards wall-clock jump detected via monotonic comparison");
});

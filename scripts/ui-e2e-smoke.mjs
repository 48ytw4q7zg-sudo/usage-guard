#!/usr/bin/env node
/**
 * Real Chromium E2E smoke test for ui/ (zero external npm deps).
 * Uses Chrome headless + native Node WebSocket (CDP) against a Mock Magpie
 * and a temporary archive directory (never touches real user data).
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer as netCreateServer } from "node:net";
import { ArchiveStore } from "../lib/store.mjs";
import { UsageGuard } from "../lib/guard.mjs";
import { Logger } from "../lib/log.mjs";
import { startServer } from "../lib/server.mjs";
import { createMockMagpie } from "../test/helpers/harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

async function freePort() {
  return new Promise((resolve) => {
    const s = netCreateServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

async function main() {
  const chromeBin = findChrome();
  if (!chromeBin) {
    console.log("SKIP: Chrome/Edge not installed (set CHROME_BIN to run real UI E2E).");
    return;
  }
  const tmp = await mkdtemp(join(tmpdir(), "ug-ui-e2e-"));
  const now = Date.now() - 3600_000;
  const mock = await createMockMagpie(new Date(now).toISOString());

  const archiveDir = join(tmp, "archive");
  const configDir = join(tmp, "cfg");
  for (let i = 0; i < 6; i++) mock.makeRow(`gs_${i + 1}`, "session", { rid: `req_${i + 1}`, t: new Date(now - i * 3600_000).toISOString(), cost: 0.12 + i * 0.01 });

  const srv = await startServer({
    port: 0,
    configDir,
    options: { gatewayURL: mock.url, archiveDir, useSSE: false, pollSeconds: 60, restoreDelaySeconds: 0 },
  });
  const t0 = Date.now();
  while ((!srv.guard.activeIndexReady || srv.guard.syncingFull) && Date.now() - t0 < 20000) await sleep(100);
  if (!srv.guard.activeIndexReady) throw new Error("Baseline did not become ready on mock gateway");
  mock.removeRow("gs_3", true);
  mock.removeRow("gs_5", true);
  await srv.guard.pollCursor();

  const dbgPort = await freePort();
  const userDataDir = join(tmp, "chrome-profile");
  const proc = spawn(
    chromeBin,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      `--remote-debugging-port=${dbgPort}`,
      `--user-data-dir=${userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );

  let ws = null;
  try {
    // Discover page target via HTTP JSON endpoint
    let targets = null;
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${dbgPort}/json/list`);
        if (r.ok) {
          const list = await r.json();
          targets = list.filter((x) => x.type === "page");
          if (targets.length) break;
        }
      } catch {}
      await sleep(150);
    }
    if (!targets?.length) throw new Error("Chrome CDP targets not found");

    const pageUrl = targets[0].webSocketDebuggerUrl;
    ws = new WebSocket(pageUrl);
    await new Promise((res, rej) => {
      ws.addEventListener("open", res, { once: true });
      ws.addEventListener("error", rej, { once: true });
    });

    let msgId = 0;
    const pending = new Map();
    const exceptions = [];
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method === "Runtime.exceptionThrown") {
        exceptions.push(msg.params?.exceptionDetails?.exception?.description || JSON.stringify(msg.params));
      }
    });
    const sendCDP = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++msgId;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    const evaluate = async (expression) => {
      const r = await sendCDP("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error("Eval threw: " + JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
      return r.result?.value;
    };

    await sendCDP("Runtime.enable");
    await sendCDP("Page.enable");
    await sendCDP("Page.navigate", { url: `http://127.0.0.1:${srv.port}/?theme=dark&lang=zh` });
    await sleep(2200);

    const checks = [];
    const assert = (name, cond, detail = "") => {
      checks.push({ name, pass: Boolean(cond), detail });
      if (!cond) console.error(`FAIL: ${name} -> ${detail}`);
      else console.log(`PASS: ${name} ${detail}`);
    };

    const disp = (id) => `getComputedStyle(document.getElementById('${id}')).display`;

    // Initial load: modal, backdrop and drawer must be VISUALLY display:none (not just .hidden=true)
    assert("初始状态模态框与抽屉视觉上隐藏 (computed display=none)",
      (await evaluate(disp("confirmBackdrop"))) === "none" &&
      (await evaluate(disp("detailDrawer"))) === "none" &&
      (await evaluate(disp("drawerBackdrop"))) === "none");

    const kpiArchived = await evaluate(`document.getElementById('kpiArchived').textContent`);
    const guardrailText = await evaluate(`document.getElementById('guardrailBar').textContent`);
    const originRows = await evaluate(`document.getElementById('originTbody').children.length`);
    assert("KPI 归档总调用已渲染非占位值", kpiArchived && kpiArchived !== "—", `kpiArchived=${kpiArchived}`);
    assert("顶部安全护栏条显示外部归档隔离", guardrailText.includes("外部归档隔离"), guardrailText.slice(0, 80));
    assert("来源分类表格非空", originRows >= 1, `rows=${originRows}`);

    // Click Preview -> funnel renders 6 layers
    await evaluate(`document.getElementById('btnPreview').click()`);
    await sleep(900);
    const funnelHidden = await evaluate(`document.getElementById('funnelWrap').hidden`);
    const funnelLayers = await evaluate(`document.getElementById('funnelBars').children.length`);
    const previewBtnDisabled = await evaluate(`document.getElementById('btnOpenConfirm').disabled`);
    assert("判重漏斗预览成功渲染 6 层", !funnelHidden && funnelLayers === 6, `hidden=${funnelHidden} layers=${funnelLayers}`);
    assert("存在候选时确认补回按钮可用", previewBtnDisabled === false, `disabled=${previewBtnDisabled}`);

    // Open confirm modal and check Esc + focus
    await evaluate(`document.getElementById('btnOpenConfirm').click()`);
    await sleep(200);
    const modalOpen = await evaluate(`getComputedStyle(document.getElementById('confirmBackdrop')).display !== 'none'`);
    assert("确认补回高对比风险模态框打开", modalOpen);
    await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(150);
    const modalClosed = await evaluate(`getComputedStyle(document.getElementById('confirmBackdrop')).display === 'none'`);
    assert("Esc 键关闭模态框 (computed display=none)", modalClosed === true);

    // Open detail drawer and Esc close
    await evaluate(`document.querySelector('#recordsTbody tr button')?.click()`);
    await sleep(500);
    const drawerOpen = await evaluate(`getComputedStyle(document.getElementById('detailDrawer')).display !== 'none'`);
    const drawerText = await evaluate(`document.getElementById('drawerBody').textContent.slice(0, 200)`);
    assert("单条记录详情抽屉打开且加载数据", drawerOpen && drawerText.length > 30, drawerText.slice(0, 60));
    await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await sleep(150);
    assert("Esc 关闭详情抽屉 (computed display=none)", (await evaluate(disp("detailDrawer"))) === "none" && (await evaluate(disp("drawerBackdrop"))) === "none");

    // Switch to English
    await evaluate(`document.getElementById('btnLang').click()`);
    await sleep(300);
    assert("中英切换生效 (lang=en, 英文标签)", (await evaluate(`document.documentElement.lang`)) === "en" && (await evaluate(`document.querySelector('[data-i18n="kArchived"]').textContent`)) === "Total archived calls");

    // Open reverts: drawer, bundle generation and download listing
    await evaluate(`document.getElementById('btnListExports').click()`);
    await sleep(300);
    assert("导出文件列表区域可见", await evaluate(`!document.getElementById('exportsWrap').hidden`));

    await evaluate(`document.getElementById('btnReconcile').click()`);
    await sleep(900);
    const recText = await evaluate(`document.getElementById('reconcileBox').textContent`);
    assert("对账矩阵/四元组/空洞检测正常渲染", recText.includes("archivedCount") && recText.includes("pending"), recText.slice(0, 90));

    assert("全程无未捕获 JS 异常 (Runtime.exceptionThrown)", exceptions.length === 0, exceptions.join(" | "));

    // Optional: capture real UI screenshots (synthetic data only, sanitized archive path label)
    const shotIdx = process.argv.indexOf("--shots");
    if (shotIdx !== -1 && process.argv[shotIdx + 1]) {
      const shotDir = resolve(process.argv[shotIdx + 1]);
      await mkdir(shotDir, { recursive: true });
      await sendCDP("Emulation.setDeviceMetricsOverride", { width: 1360, height: 1220, deviceScaleFactor: 1, mobile: false });
      for (const theme of ["light", "dark"]) {
        // Reload page cleanly so all i18n strings render in Chinese with no overlays open
        await evaluate(`localStorage.setItem('ug-lang', 'zh')`);
        await sendCDP("Page.navigate", { url: `http://127.0.0.1:${srv.port}/?theme=${theme}&lang=zh` });
        await sleep(2200);
        await evaluate(`
          document.getElementById('btnPreview').click();
          true
        `);
        await sleep(700);
        await evaluate(`
          document.getElementById('archiveDirText').textContent = '~/MagpieUsageArchive';
          document.getElementById('inpSearch').placeholder = '搜索 request_id / rid / 模型 / 日期';
          window.scrollTo(0, 0);
          true
        `);
        await sleep(200);
        const cap = await sendCDP("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: 1360, height: 1220, scale: 1 } });
        const p = join(shotDir, `dashboard-${theme}.png`);
        await writeFile(p, Buffer.from(cap.data, "base64"));
        console.log(`Screenshot saved: ${p}`);
      }
    }

    const failed = checks.filter((c) => !c.pass);
    console.log(JSON.stringify({ ok: failed.length === 0, passed: checks.length - failed.length, total: checks.length, exceptions }, null, 2));
    process.exitCode = failed.length === 0 ? 0 : 1;
  } finally {
    try { ws?.close(); } catch {}
    try { proc.kill("SIGKILL"); } catch {}
    await srv.close().catch(() => {});
    await mock.close().catch(() => {});
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

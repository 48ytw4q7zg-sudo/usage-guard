import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertInstallReady, inspectInstall, REQUIRED_INSTALL_FILES } from "../lib/bootstrap.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

test("the shipped Magpie package passes its first-run dependency and file check", () => {
  const report = assertInstallReady(ROOT);
  assert.equal(report.ok, true);
  assert.equal(report.packageName, "magpie-usage-guard");
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(report.version, manifest.version);
  assert.equal(report.dependencyCount, 0);
  assert.deepEqual(report.dependencies, []);
  assert.match(report.runtime, /^(Bun|Node) /);
});

test("bootstrap rejects missing required package files and unsupported runtimes", () => {
  const missing = inspectInstall(ROOT, { versions: { node: "18.20.0" } });
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some((message) => message.includes("Node.js 20+")));
});

test("bootstrap detects a dependency that the package manager did not install", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "usage-guard-bootstrap-"));
  try {
    const manifest = {
      name: "magpie-usage-guard",
      version: "0.2.4",
      main: "./index.mjs",
      engines: { node: ">=20", magpie: ">=0.1.7926" },
      dependencies: { "usage-guard-test-dependency-that-does-not-exist": "1.0.0" },
      magpie: {
        page: { file: "page/index.html", service: { port: 3498, option: "port" } },
        options: { port: 3498 },
        permissions: []
      }
    };
    fs.writeFileSync(path.join(temporary, "package.json"), JSON.stringify(manifest));
    for (const relative of REQUIRED_INSTALL_FILES) {
      const target = path.join(temporary, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, "");
    }
    const report = inspectInstall(temporary, { versions: { node: "22.0.0" } });
    assert.equal(report.ok, false);
    assert.ok(report.errors.some((message) => message.includes("usage-guard-test-dependency-that-does-not-exist")));
    assert.throws(() => assertInstallReady(temporary, { versions: { node: "22.0.0" } }), /dependency.*not installed/);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

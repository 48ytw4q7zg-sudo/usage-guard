import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const read = (relative) => fs.readFileSync(new URL(relative, import.meta.url), "utf8");
const pkg = JSON.parse(read("../package.json"));

test("GitHub-tagged Magpie plugin manifest is installable directly from its repository", () => {
  assert.equal(pkg.name, "magpie-usage-guard");
  assert.equal(pkg.main, "./index.mjs");
  assert.equal(pkg.repository.url, "git+https://github.com/48ytw4q7zg-sudo/magpie-usage-guard.git");
  assert.ok(pkg.keywords.includes("magpie-plugin"));
  assert.ok(pkg.files.includes("index.mjs"));
  assert.ok(pkg.files.includes("lib"));
  assert.ok(pkg.files.includes("page"));
  assert.ok(pkg.files.includes("ui"));
  assert.equal(pkg.magpie.page.file, "page/index.html");
  assert.equal(pkg.magpie.page.service.port, pkg.magpie.options.port);
  assert.deepEqual(pkg.magpie.permissions, []);
});

test("package installation has no external runtime dependency or postinstall hook", () => {
  assert.deepEqual(pkg.dependencies || {}, {});
  for (const name of ["preinstall", "install", "postinstall", "prepare"]) {
    assert.equal(pkg.scripts?.[name], undefined, name + " must not be relied on by Magpie");
  }
  const source = read("../index.mjs");
  assert.match(source, /assertInstallReady/);
  assert.match(source, /bootstrap verified/);
});

test("Chinese and English guides explain one-click market install and first-page startup", () => {
  for (const file of ["../README.md", "../README.en.md"]) {
    const text = read(file);
    assert.match(text, /magpie-plugin/);
    assert.match(text, /github:48ytw4q7zg-sudo\/magpie-usage-guard/);
    assert.match(text, new RegExp(pkg.version.replaceAll(".", "\\.")));
  }
  const install = read("../INSTALLATION.md");
  assert.match(install, /magpie plugin add github:48ytw4q7zg-sudo\/magpie-usage-guard/);
  assert.match(install, /首次打开|first time/i);
});

test("the declared minimum Magpie version and runtime contract match the package entry", () => {
  assert.equal(pkg.engines.magpie, ">=0.1.7926");
  assert.equal(pkg.engines.node, ">=20");
  const index = read("../index.mjs");
  assert.match(index, /startServer/);
  assert.match(index, /assertInstallReady/);
});

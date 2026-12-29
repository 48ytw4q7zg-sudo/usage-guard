import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const DEFAULT_PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
export const REQUIRED_INSTALL_FILES = Object.freeze([
  "index.mjs",
  "bin/cli.mjs",
  "lib/server.mjs",
  "lib/bootstrap.mjs",
  "lib/guard.mjs",
  "lib/store.mjs",
  "lib/reconcile.mjs",
  "lib/transport.mjs",
  "lib/crypto.mjs",
  "lib/log.mjs",
  "lib/audit-bundle.mjs",
  "page/index.html",
  "page/boot.js",
  "page/boot.css",
  "page/icon.svg",
  "ui/index.html",
  "ui/app.js",
  "ui/style.css",
]);

/**
 * Verify the Magpie-installed package before starting the local service.
 * Magpie's Bun installer resolves package dependencies with lifecycle scripts
 * disabled. This project currently declares zero external runtime packages.
 */
export function inspectInstall(pluginDir = DEFAULT_PLUGIN_DIR, { versions = process.versions } = {}) {
  const root = path.resolve(pluginDir);
  const errors = [];
  let manifest = null;
  const manifestPath = path.join(root, "package.json");

  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (error) {
    errors.push("package.json is missing or invalid: " + String(error.message || error));
  }

  if (manifest) {
    if (manifest.name !== "magpie-usage-guard") {
      errors.push('package name must be "magpie-usage-guard".');
    }
    if (typeof manifest.version !== "string" || !VERSION_PATTERN.test(manifest.version)) {
      errors.push("package.json version is not a valid three-part version.");
    }
    if (manifest.main !== "./index.mjs") {
      errors.push('package.json main must be "./index.mjs".');
    }

    const page = manifest.magpie?.page;
    if (!page || page.file !== "page/index.html" || !page.service) {
      errors.push("Magpie page metadata is incomplete.");
    } else {
      const port = Number(page.service.port);
      const optionName = page.service.option;
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        errors.push("Magpie page service port is invalid.");
      }
      if (typeof optionName !== "string" || Number(manifest.magpie?.options?.[optionName]) !== port) {
        errors.push("Magpie page service port does not match its plugin option.");
      }
    }
    if (!Array.isArray(manifest.magpie?.permissions)) {
      errors.push("Magpie permissions must be declared as an array.");
    }

    const nodeMinimum = String(manifest.engines?.node || "");
    if (!/^>=\s*20(?:\.0\.0)?$/.test(nodeMinimum)) {
      errors.push("package.json must declare Node.js 20+ compatibility.");
    }
  }

  for (const relative of REQUIRED_INSTALL_FILES) {
    const target = path.join(root, relative);
    try {
      if (!fs.statSync(target).isFile()) errors.push("required package file is not a file: " + relative);
    } catch {
      errors.push("required package file is missing: " + relative);
    }
  }

  const nodeMajor = Number.parseInt(String(versions?.node || "").split(".")[0], 10);
  const bunVersion = typeof versions?.bun === "string" ? versions.bun : "";
  if (!bunVersion && (!Number.isFinite(nodeMajor) || nodeMajor < 20)) {
    errors.push("runtime must be Magpie's bundled Bun or Node.js 20+.");
  }

  const dependencies = manifest?.dependencies && typeof manifest.dependencies === "object"
    && !Array.isArray(manifest.dependencies)
    ? Object.keys(manifest.dependencies)
    : [];
  if (manifest?.dependencies != null && (!manifest.dependencies || typeof manifest.dependencies !== "object" || Array.isArray(manifest.dependencies))) {
    errors.push("package.json dependencies must be an object.");
  }

  if (manifest && dependencies.length) {
    const resolve = createRequire(manifestPath).resolve;
    for (const name of dependencies) {
      try {
        resolve(name);
      } catch {
        errors.push('declared dependency "' + name + '" is not installed; reinstall Usage Guard from Magpie Plugins.');
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    packageName: manifest?.name || "",
    version: manifest?.version || "",
    runtime: bunVersion ? "Bun " + bunVersion : "Node " + (versions?.node || "unknown"),
    dependencyCount: dependencies.length,
    dependencies,
    pluginDir: root,
  };
}

export function assertInstallReady(pluginDir = DEFAULT_PLUGIN_DIR, options = {}) {
  const report = inspectInstall(pluginDir, options);
  if (!report.ok) {
    throw new Error(
      "Usage Guard automatic setup check failed. " +
      report.errors.join(" ") +
      " Reinstall the plugin from Magpie Plugins and open its page again."
    );
  }
  return report;
}

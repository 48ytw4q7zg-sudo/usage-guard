/**
 * Secret & sensitive-data scanner for repo hygiene (#91, #96).
 * - Generic credential patterns (GitHub/OpenAI/Anthropic/Slack tokens, private keys, passphrases)
 * - Canary check: reads local real Magpie service-token (never prints it) and verifies its absence in repo files
 * - Forbids hardcoded user profile paths in runtime source (lib/, ui/, index.mjs, page/)
 * - Forbids committing runtime ledger artifacts (*.ndjson, service-token.json, .usage-guard.lock, *.zip, quarantine/)
 *
 * Usage:
 *   node scripts/secret-scan.mjs            # scan repo
 *   node scripts/secret-scan.mjs --self-test # verify detector catches planted secrets
 */
import { readFile, readdir, stat, mkdir, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const ROOT = join(__dirname, "..");

const SKIP_DIRS = new Set([".git", "node_modules", "coverage", "dist", ".cache"]);
const TEXT_EXT = new Set([
  ".mjs", ".js", ".cjs", ".ts", ".json", ".md", ".txt", ".yml", ".yaml", ".html", ".css", ".svg", ".ps1", ".sh", "", ".toml", ".ini",
]);

const GENERIC_RULES = [
  { name: "github-token", re: /\b(ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|ghs_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { name: "private-key-pem", re: /-----BEGIN (RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { name: "anthropic-or-openai-live-key", re: /\bsk-(ant-api\d+-)?[A-Za-z0-9_-]{32,}\b/ },
  { name: "slack-token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: "aws-access-key", re: /\bAKIA[0-9A-Z]{16}\b/ },
];

// Files permitted to contain canary strings in tests for negative-assertion testing
const CANARY_SELF_TEST_ALLOWLIST = new Set(["scripts/secret-scan.mjs"]);

async function loadLocalCanaries() {
  const canaries = [];
  const home = process.env.USERPROFILE || process.env.HOME || "";
  try {
    const tokPath = join(home, ".config", "magpie", "service-token.json");
    if (existsSync(tokPath)) {
      const j = JSON.parse(await readFile(tokPath, "utf8"));
      if (j?.token && String(j.token).length >= 32) canaries.push({ label: "local-magpie-service-token", value: String(j.token) });
    }
  } catch {}
  return canaries;
}

async function walk(dir) {
  const out = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

export async function scanTree(targetRoot, { canaries = [], allowlist = new Set() } = {}) {
  const files = await walk(targetRoot);
  const findings = [];
  for (const p of files) {
    const rel = relative(targetRoot, p).replace(/\\/g, "/");
    if (allowlist.has(rel)) continue;

    // Forbidden runtime artifact filenames
    if (
      rel.includes("service-token.json") ||
      rel.endsWith(".usage-guard.lock") ||
      (rel.includes("/quarantine/")) ||
      (rel.endsWith(".ndjson") && !rel.startsWith("test/fixtures/")) ||
      (rel.endsWith(".zip") && !rel.includes("docs/"))
    ) {
      findings.push({ file: rel, rule: "forbidden-runtime-artifact", detail: "Runtime ledger/lock/archive files must not be committed." });
      continue;
    }

    if (/\.(png|jpg|jpeg|gif|webp|ico|pdf|parquet)$/i.test(p)) continue; // binary assets skipped (none should contain text secrets)
    const st = await stat(p);
    if (st.size > 5 * 1024 * 1024) continue;
    const content = await readFile(p, "utf8");
    const lines = content.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const r of GENERIC_RULES) {
        // Negative assertion strings in test files (e.g. 'sk-ant-api03-SECRETSECRETSECRET' below 32 length) are filtered by length
        if (r.re.test(line)) {
          findings.push({ file: rel, line: i + 1, rule: r.name, detail: "Credential-like pattern matched." });
        }
      }
      for (const c of canaries) {
        if (line.includes(c.value)) {
          findings.push({ file: rel, line: i + 1, rule: c.label, detail: "EXACT match of local live secret found in repo file!" });
        }
      }
      // Hardcoded Windows user profile path in runtime code
      if (/^(lib|ui|page)\//.test(rel) || rel === "index.mjs") {
        if (/C:\\Users\\[A-Za-z0-9_-]+\\/i.test(line)) {
          findings.push({ file: rel, line: i + 1, rule: "hardcoded-user-profile-path", detail: "Runtime code must use os.homedir()/options, not hardcoded user paths." });
        }
        if (/非遺|非遗数字展品/.test(line)) {
          findings.push({ file: rel, line: i + 1, rule: "unrelated-project-reference", detail: "Unrelated local project path referenced in runtime code." });
        }
      }
    }
  }
  return findings;
}

async function selfTest() {
  const tmp = join(os.tmpdir(), `ug-scan-selftest-${Date.now()}`);
  await mkdir(join(tmp, "lib"), { recursive: true });
  const fakeCanary = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  await writeFile(join(tmp, "lib", "bad.mjs"), `const k = "${fakeCanary}"; const t = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456"; const p = "C:\\Users\\Administrator\\x";`);
  await writeFile(join(tmp, "journal.ndjson"), '{"x":1}\n');
  const findings = await scanTree(tmp, { canaries: [{ label: "canary-test", value: fakeCanary }], allowlist: new Set() });
  await rm(tmp, { recursive: true, force: true });
  const rules = new Set(findings.map((f) => f.rule));
  const needed = ["canary-test", "github-token", "forbidden-runtime-artifact", "hardcoded-user-profile-path"];
  for (const r of needed) {
    if (!rules.has(r)) {
      console.error(`SELF-TEST FAILED: expected rule '${r}' to trigger`);
      process.exit(1);
    }
  }
  console.log(`secret-scan --self-test: OK (${findings.length} planted issues detected across ${rules.size} rule types)`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.includes("--self-test")) {
    await selfTest();
  } else {
    const canaries = await loadLocalCanaries();
    const findings = await scanTree(ROOT, { canaries, allowlist: CANARY_SELF_TEST_ALLOWLIST });
    if (findings.length) {
      console.error(`Secret scan FAILED (${findings.length} findings):`);
      for (const f of findings.slice(0, 50)) console.error(`  ${f.file}:${f.line || "-"} [${f.rule}] ${f.detail}`);
      process.exit(1);
    }
    console.log(`Secret scan PASSED (canary checks: ${canaries.length} live local token(s) checked for absence; 0 leaks found).`);
  }
}

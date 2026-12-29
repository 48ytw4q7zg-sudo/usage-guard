#!/usr/bin/env node
/**
 * Usage Guard headless offline CLI (#37 decoupled engine + #37 headless CLI).
 * STRICTLY READ-ONLY offline inspection of an external archive directory.
 * Does NOT connect to Magpie, never writes back to Magpie, and never modifies rows.
 *
 * Examples:
 *   node bin/cli.mjs summary --archive "D:\MagpieUsageArchive"
 *   node bin/cli.mjs verify  --archive "D:\MagpieUsageArchive"
 *   node bin/cli.mjs show    --archive "D:\MagpieUsageArchive" --id u_123456
 *   node bin/cli.mjs export  --archive "D:\MagpieUsageArchive" --out "D:\Exports" --redact
 */
import { ArchiveStore } from "../lib/store.mjs";
import { cp, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import os from "node:os";

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        args[k] = next;
        i++;
      } else {
        args[k] = true;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0] || "summary";
const archiveDir = resolve(args.archive || process.env.USAGE_GUARD_ARCHIVE || join(os.homedir(), "MagpieUsageArchive"));

function help() {
  console.log(`Usage Guard offline CLI (read-only, engine decoupled from Magpie & UI)
Usage: node bin/cli.mjs <command> [--archive <dir>]
Commands:
  summary   Print archived totals, dual-accounting view, origin breakdown and integrity report (JSON)
  verify    Verify snapshot SHA-256 + journal line hashes + quarantine counts (exit 1 on integrity failure)
  show      Print a single archived record with metadata (--id <rowId>)
  export    Write human-readable CSV/JSONL export and copy to --out <dir> if provided
Options:
  --archive <path>   External archive directory (default: ~/MagpieUsageArchive or USAGE_GUARD_ARCHIVE)
  --out <path>       Target directory for exported files (export command)
  --redact           Omit session/rid identifiers in exported JSONL/CSV
  --native-only      Exclude non-reverted rows restored by usage-guard
`);
}

if (args.help || cmd === "help") {
  help();
  process.exit(0);
}

const store = new ArchiveStore(archiveDir);
await store.init();

try {
  if (cmd === "summary") {
    const s = store.computeSummary();
    console.log(
      JSON.stringify(
        {
          archiveDir,
          ...s,
          integrity: store.integrity,
        },
        null,
        2,
      ),
    );
  } else if (cmd === "verify") {
    // Snapshot hash was checked in init(); journal hashes checked in init() with quarantine on mismatch.
    const ok =
      store.integrity.quarantinedLines === 0 &&
      store.integrity.snapshotHashOk !== false &&
      store.integrity.warnings.length === 0;
    console.log(
      JSON.stringify(
        {
          ok,
          snapshotHashOk: store.integrity.snapshotHashOk,
          quarantinedLines: store.integrity.quarantinedLines,
          journalLinesApplied: store.integrity.journalLinesApplied,
          legacyJournalLines: store.integrity.legacyJournalLines,
          warnings: store.integrity.warnings,
        },
        null,
        2,
      ),
    );
    process.exitCode = ok ? 0 : 2;
  } else if (cmd === "show") {
    const id = String(args.id || "");
    const e = store.getEntry(id);
    if (!e) {
      console.error(`Record '${id}' not found in archive.`);
      process.exitCode = 1;
    } else {
      console.log(JSON.stringify(e, null, 2));
    }
  } else if (cmd === "export") {
    const res = await store.exportReadable({
      granularity: args.day ? "day" : "month",
      redact: Boolean(args.redact),
      nativeOnly: Boolean(args["native-only"]),
    });
    if (args.out) {
      const outAbs = resolve(String(args.out));
      await mkdir(outAbs, { recursive: true });
      for (const f of res.files) {
        await cp(f.jsonl, join(outAbs, f.jsonl.split(/[\\/]/).pop()));
        await cp(f.csv, join(outAbs, f.csv.split(/[\\/]/).pop()));
      }
    }
    console.log(JSON.stringify({ exported: res.files.map((f) => ({ month: f.month, rows: f.rows, sha256Jsonl: f.sha256Jsonl })), totalArchived: res.count }, null, 2));
  } else {
    help();
    process.exitCode = 1;
  }
} finally {
  await store.close();
}

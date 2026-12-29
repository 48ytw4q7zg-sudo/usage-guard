import { appendFile, mkdir, readdir, unlink, readFile } from "node:fs/promises";
import { join } from "node:path";
import { redactText } from "./crypto.mjs";

/**
 * Structured rotating daily log (logs/guard-YYYY-MM-DD.ndjson, keeps last N files)
 * plus a bounded in-memory ring buffer for UI status and diagnostic bundles.
 */
export class Logger {
  constructor({ dir, keepFiles = 7, ringSize = 300 } = {}) {
    this.dir = dir ? join(dir, "logs") : null;
    this.keepFiles = keepFiles;
    this.ringSize = ringSize;
    this.ring = [];
    this._queue = Promise.resolve();
    this._ready = false;
    this.counters = {
      info: 0,
      warn: 0,
      error: 0,
      events: 0,
    };
  }

  async init() {
    if (!this.dir) return;
    await mkdir(this.dir, { recursive: true, mode: 0o700 }).catch(() => {});
    this._ready = true;
    await this._rotateCleanup().catch(() => {});
  }

  _localDateKey(d = new Date()) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  async _rotateCleanup() {
    if (!this.dir) return;
    try {
      const files = (await readdir(this.dir))
        .filter((f) => /^guard-\d{4}-\d{2}-\d{2}\.ndjson$/.test(f))
        .sort();
      while (files.length > this.keepFiles) {
        const victim = files.shift();
        await unlink(join(this.dir, victim)).catch(() => {});
      }
    } catch {}
  }

  log(level, event, fields = {}) {
    const now = new Date();
    const safeFields = {};
    for (const [k, v] of Object.entries(fields || {})) {
      if (v === undefined) continue;
      if (typeof v === "string") safeFields[k] = redactText(v).slice(0, 500);
      else if (typeof v === "number" || typeof v === "boolean" || v === null) safeFields[k] = v;
      else safeFields[k] = redactText(JSON.stringify(v)).slice(0, 500);
    }
    const entry = {
      ts: now.toISOString(),
      level,
      event,
      ...safeFields,
    };
    this.ring.push(entry);
    if (this.ring.length > this.ringSize) this.ring.splice(0, this.ring.length - this.ringSize);
    this.counters[level] = (this.counters[level] || 0) + 1;
    this.counters.events++;

    if (this._ready && this.dir) {
      const file = join(this.dir, `guard-${this._localDateKey(now)}.ndjson`);
      const line = JSON.stringify(entry) + "\n";
      this._queue = this._queue.then(() => appendFile(file, line, { encoding: "utf8", mode: 0o600 })).catch(() => {});
    }
    return entry;
  }

  info(event, fields) {
    return this.log("info", event, fields);
  }
  warn(event, fields) {
    return this.log("warn", event, fields);
  }
  error(event, fields) {
    return this.log("error", event, fields);
  }

  recent(limit = 60) {
    return this.ring.slice(-Math.max(1, Math.min(limit, this.ringSize)));
  }

  async readToday(limit = 100) {
    if (!this.dir) return this.recent(limit);
    try {
      const file = join(this.dir, `guard-${this._localDateKey()}.ndjson`);
      const text = await readFile(file, "utf8");
      const lines = text.trim().split("\n").filter(Boolean).slice(-limit);
      return lines.map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return { raw: l.slice(0, 200) };
        }
      });
    } catch {
      return this.recent(limit);
    }
  }

  async close() {
    this._ready = false;
    await this._queue.catch(() => {});
  }
}

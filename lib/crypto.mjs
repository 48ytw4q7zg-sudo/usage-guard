import { createHash } from "node:crypto";
import { deflateRawSync, inflateRawSync, createDeflateRaw } from "node:zlib";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

export const SCHEMA_VERSION = 2;

export function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

export function sha256Short(input, len = 16) {
  return sha256Hex(typeof input === "string" ? input : String(input)).slice(0, len);
}

/** Deterministic JSON stringification (sorted keys, recursive) for content hashing. */
export function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableStringify(value[k])).join(",") + "}";
}

/** Compute hash for a WAL journal op (excluding its own `h` field). */
export function opHash(opWithoutH) {
  return sha256Hex(stableStringify(opWithoutH));
}

export function withOpHash(op) {
  return { ...op, h: opHash(op) };
}

/** Local timezone offset string (+08:00 / -08:00) and minute offset. */
export function localTzInfo(date = new Date()) {
  const offsetMin = -date.getTimezoneOffset(); // minutes east of UTC
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const H = String(date.getHours()).padStart(2, "0");
  const M = String(date.getMinutes()).padStart(2, "0");
  const S = String(date.getSeconds()).padStart(2, "0");
  return {
    offsetMinutes: offsetMin,
    isoWithOffset: `${y}-${m}-${d}T${H}:${M}:${S}${sign}${hh}:${mm}`,
  };
}

/**
 * Minimal field whitelist / deny-list so secrets, cookies, auth headers or prompt bodies
 * can never be persisted into the external archive (#89 sensitive field minimization).
 */
const STRIP_KEYS = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "cookies",
  "headers",
  "api_key",
  "apikey",
  "token",
  "access_token",
  "refresh_token",
  "password",
  "secret",
  "prompt",
  "messages",
  "request_body",
  "raw_request",
  "body",
]);

const SENSITIVE_ARCHIVE_KEY_PART = /(^|_)(authorization|cookie|cookies|set_cookie|api_key|apikey|access_token|refresh_token|auth_token|service_token|gateway_token|session_token|usage_guard_token|client_secret|password|passphrase|secret|private_key|gateway_key)(_|$)/;

/** Normalize key spelling before secret checks so camelCase, kebab-case and provider-prefixed keys are covered. */
function isSensitiveArchiveKey(key) {
  const normalized = String(key)
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[\s-]+/g, "_")
    .toLowerCase();
  return STRIP_KEYS.has(normalized) || SENSITIVE_ARCHIVE_KEY_PART.test(normalized);
}

export function sanitizeRow(row, depth = 0) {
  if (row === null || typeof row !== "object") return row;
  if (depth > 6) return undefined;
  if (Array.isArray(row)) {
    return row.map((v) => sanitizeRow(v, depth + 1)).filter((v) => v !== undefined);
  }
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (isSensitiveArchiveKey(k)) continue;
    if (v && typeof v === "object") {
      const sv = sanitizeRow(v, depth + 1);
      if (sv !== undefined) out[k] = sv;
    } else {
      out[k] = v;
    }
  }
  return out;
}

const SENSITIVE_EXACT_KEY = /^(token|service_?token|access_?token|refresh_?token|auth_?token|api_?key|apikey|secret|password|passphrase|authorization|cookie|cookies|set-cookie|gateway_?key|private_?key|x-usage-guard-token)$/i;

/** Deep-sanitize an object for audit trails: strips secret keys by exact name, keeps SHA-256 checksums intact. */
export function sanitizeForAudit(value, depth = 0) {
  if (depth > 8 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => sanitizeForAudit(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_EXACT_KEY.test(k)) {
      out[k] = "<redacted>";
    } else if (v && typeof v === "object") {
      out[k] = sanitizeForAudit(v, depth + 1);
    } else if (typeof v === "string") {
      out[k] = v
        .replace(/Bearer\s+[A-Za-z0-9._\-~+/=]{8,}/gi, "Bearer <redacted>")
        .replace(/\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g, "<redacted-key>")
        .replace(/[A-Za-z]:\\Users\\[^\\/\s"']+/gi, "<USER_HOME>")
        .replace(/\/(Users|home)\/[^/\s"']+/g, "<USER_HOME>");
    } else {
      out[k] = v;
    }
  }
  return out;
}

/** Redact secrets, tokens and Windows user paths from log/diagnostic text (#61, #92). */
export function redactText(text) {
  if (!text) return "";
  return String(text)
    .replace(/Bearer\s+[A-Za-z0-9._\-~+/=]{8,}/gi, "Bearer <redacted>")
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, "<redacted-key>")
    .replace(/\b[a-f0-9]{48,64}\b/gi, "<redacted-hex>")
    .replace(/(passphrase|password|token|secret)(["'\s:=]+)[^\s"',}]{4,}/gi, "$1$2<redacted>")
    .replace(/[A-Za-z]:\\Users\\[^\\/\s"']+/gi, "<USER_HOME>")
    .replace(/\/(Users|home)\/[^/\s"']+/g, "<USER_HOME>");
}

// ---------------- Minimal pure-JS ZIP builder (store + deflate) ----------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Build a valid ZIP archive (Buffer) from an array of { name, data: Buffer|string } entries.
 * Uses DEFLATE (method 8) or STORE (method 0 for tiny/empty files). UTF-8 filename flag (0x800).
 */
export function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const now = new Date();
  // DOS date/time
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
  const dosDate = (((now.getFullYear() - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0xf) << 5) | (now.getDate() & 0x1f);

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, "/"), "utf8");
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), "utf8");
    const crc = crc32(raw);
    const compressed = raw.length > 64 ? deflateRawSync(raw, { level: 6 }) : raw;
    const method = raw.length > 64 ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header sig
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra len

    localParts.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // central dir sig
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8); // flags
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk number start
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42); // local header offset
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

/** Read central directory of a ZIP buffer (for self-verification & tests). */
export function readZipDirectory(buf) {
  let eocdPos = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) throw new Error("Invalid ZIP: EOCD not found");
  const count = buf.readUInt16LE(eocdPos + 10);
  let pos = buf.readUInt32LE(eocdPos + 16);
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) throw new Error("Invalid ZIP: bad central dir entry");
    const method = buf.readUInt16LE(pos + 10);
    const crc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const rawSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    // Extract local data to verify CRC
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const compBuf = buf.subarray(dataStart, dataStart + compSize);
    const rawBuf = method === 8 ? inflateRawSync(compBuf) : compBuf;
    if (rawBuf.length !== rawSize || crc32(rawBuf) !== crc) {
      throw new Error(`Invalid ZIP entry CRC/size mismatch: ${name}`);
    }
    entries.push({ name, size: rawSize, crc32: crc, content: rawBuf.toString("utf8") });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}


class Crc32Stream {
  constructor() {
    this.c = 0xffffffff;
  }
  update(buf) {
    let c = this.c;
    for (let i = 0; i < buf.length; i++) {
      c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    this.c = c;
    return this;
  }
  digest() {
    return (this.c ^ 0xffffffff) >>> 0;
  }
}

async function writeBufAsync(ws, buf) {
  if (!ws.write(buf)) {
    await new Promise((resolve) => ws.once("drain", resolve));
  }
}

/**
 * Streaming ZIP writer from on-disk files (constant bounded memory; safe for 200MB+ files).
 * Each entry: { name: string (zip entry name), path?: string (on disk), text?: string }
 */
export async function writeZipFromFiles(outPath, specs) {
  await mkdir(dirname(outPath), { recursive: true });
  const ws = createWriteStream(outPath, { mode: 0o600 });
  const centralParts = [];
  let offset = 0;
  const now = new Date();
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
  const dosDate = (((now.getFullYear() - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0xf) << 5) | (now.getDate() & 0x1f);

  for (const spec of specs) {
    const nameBuf = Buffer.from(spec.name.replace(/\\/g, "/"), "utf8");
    const crcStream = new Crc32Stream();
    let rawSize = 0;
    const compressedChunks = [];

    if (spec.text !== undefined) {
      const raw = Buffer.from(String(spec.text), "utf8");
      rawSize = raw.length;
      crcStream.update(raw);
      const comp = raw.length > 64 ? deflateRawSync(raw) : raw;
      compressedChunks.push(comp);
    } else {
      await new Promise((resolve, reject) => {
        const rs = createReadStream(spec.path, { highWaterMark: 1024 * 1024 });
        const def = createDeflateRaw({ level: 6 });
        def.on("data", (c) => compressedChunks.push(Buffer.from(c)));
        def.on("error", reject);
        rs.on("error", reject);
        def.on("end", resolve);
        rs.on("data", (chunk) => {
          rawSize += chunk.length;
          crcStream.update(chunk);
          def.write(chunk);
        });
        rs.on("end", () => def.end());
      });
    }
    const compressed = Buffer.concat(compressedChunks);
    const method = compressed.length < rawSize || spec.text !== undefined ? (spec.text !== undefined && rawSize <= 64 ? 0 : 8) : 8;
    const finalData = method === 0 ? (spec.text !== undefined ? Buffer.from(String(spec.text), "utf8") : Buffer.alloc(0)) : compressed;
    const crc = crcStream.digest();

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(finalData.length, 18);
    local.writeUInt32LE(rawSize, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    await writeBufAsync(ws, local);
    await writeBufAsync(ws, nameBuf);
    await writeBufAsync(ws, finalData);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(finalData.length, 20);
    central.writeUInt32LE(rawSize, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += 30 + nameBuf.length + finalData.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(specs.length, 8);
  eocd.writeUInt16LE(specs.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  await writeBufAsync(ws, centralBuf);
  await writeBufAsync(ws, eocd);
  await new Promise((resolve, reject) => {
    ws.once("finish", resolve);
    ws.once("error", reject);
    ws.end();
  });
  return { outPath, entries: specs.length, bytes: offset + centralBuf.length + 22 };
}

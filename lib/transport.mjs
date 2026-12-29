import { request } from "node:http";
import { URL } from "node:url";

export const UA = "magpie-usage-guard/0.2";

// Host-side loopback HTTP via node:http. Node's global fetch adds Sec-Fetch-Mode,
// which Magpie treats as a browser request and refuses without a gateway key.
export function httpJSON(baseURL, pathAndQuery, { method = "GET", body, timeoutMs = 120_000, headers = {} } = {}) {
  const url = new URL(pathAndQuery, baseURL.endsWith("/") ? baseURL : baseURL + "/");
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method,
        headers: {
          "User-Agent": UA,
          Accept: "application/json",
          ...(payload
            ? { "Content-Type": "application/json", "Content-Length": payload.length }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > 64 * 1024 * 1024) {
            req.destroy(new Error("Magpie response exceeds 64 MiB limit"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", reject);
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data = null;
          try {
            data = text ? JSON.parse(text) : null;
          } catch {
            data = { rawText: text.slice(0, 500) };
          }
          const metaHeaders = {
            etag: res.headers.etag || null,
            date: res.headers.date || null,
            requestId: res.headers["x-request-id"] || res.headers["x-magpie-request-id"] || null,
            retryAfter: res.headers["retry-after"] || null,
          };
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data, headers: metaHeaders });
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Magpie request timed out after ${timeoutMs} ms`));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// Minimal SSE stream client using node:http (no Sec-Fetch headers).
// Calls onEvent({ event, id, data }) for each complete SSE event, onEnd(err) on close.
export function openSSE(baseURL, pathAndQuery, { onEvent, onEnd, signal, headers = {} } = {}) {
  const url = new URL(pathAndQuery, baseURL.endsWith("/") ? baseURL : baseURL + "/");
  let closed = false;
  let req;
  const finish = (err) => {
    if (closed) return;
    closed = true;
    try {
      onEnd && onEnd(err || null);
    } catch {}
  };
  req = request(
    url,
    {
      method: "GET",
      headers: { "User-Agent": UA, Accept: "text/event-stream", ...headers },
    },
    (res) => {
      if (res.statusCode !== 200) {
        const chunks = [];
        res.on("data", (c) => {
          if (Buffer.concat(chunks).length < 4096) chunks.push(c);
        });
        res.on("end", () => {
          const err = new Error(`SSE HTTP ${res.statusCode}`);
          err.status = res.statusCode;
          try {
            err.data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {}
          finish(err);
        });
        return;
      }
      try {
        onEvent && onEvent({ event: "open", id: "", data: "" });
      } catch {}
      res.setEncoding("utf8");
      let buffer = "";
      let cur = { event: "message", id: "", data: [] };
      const dispatch = () => {
        if (!cur.data.length && !cur.id) {
          cur = { event: "message", id: "", data: [] };
          return;
        }
        const ev = { event: cur.event || "message", id: cur.id, data: cur.data.join("\n") };
        cur = { event: "message", id: "", data: [] };
        try {
          onEvent && onEvent(ev);
        } catch {}
      };
      const handleLine = (line) => {
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (line === "") {
          dispatch();
          return;
        }
        if (line.startsWith(":")) return; // comment / heartbeat padding
        const idx = line.indexOf(":");
        const field = idx === -1 ? line : line.slice(0, idx);
        let value = idx === -1 ? "" : line.slice(idx + 1);
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "event") cur.event = value;
        else if (field === "data") cur.data.push(value);
        else if (field === "id" && !value.includes("\0")) cur.id = value;
      };
      res.on("data", (chunk) => {
        buffer += chunk;
        if (buffer.length > 32 * 1024 * 1024) {
          req.destroy(new Error("SSE frame buffer overflow"));
          return;
        }
        let pos;
        while ((pos = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, pos);
          buffer = buffer.slice(pos + 1);
          handleLine(line);
        }
      });
      res.on("end", () => {
        if (buffer.length) handleLine(buffer);
        dispatch();
        finish(null);
      });
      res.on("error", (e) => finish(e));
    },
  );
  req.on("error", (e) => finish(e));
  if (signal) {
    if (signal.aborted) req.destroy();
    else signal.addEventListener("abort", () => req.destroy(), { once: true });
  }
  req.end();
  return {
    close() {
      closed = true;
      try {
        req.destroy();
      } catch {}
    },
    restart() {
      // Destroy with an error so onEnd fires and the caller's reconnect logic runs.
      try {
        req.destroy(new Error("watchdog reconnect"));
      } catch (e) {
        finish(e);
      }
    },
  };
}

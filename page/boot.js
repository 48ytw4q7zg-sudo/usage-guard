(async () => {
  const zh = (lang) => String(lang || navigator.language || "").toLowerCase().startsWith("zh");
  const words = (lang) =>
    zh(lang)
      ? {
          title: "用量守护",
          connecting: "正在连接本地归档与同步服务…",
          stopped: "本地服务尚未启动。请检查插件日志，并确认插件选项中的端口（默认 3498）未被占用。",
          port: "插件选项中的服务端口无效。",
          remote: "请在本机 Magpie 窗口中打开用量守护。",
          retry: "重新连接",
        }
      : {
          title: "Usage Guard",
          connecting: "Connecting to the local archive and sync service…",
          stopped: "Local service did not start. Check plugin logs and that the configured port (default 3498) is free.",
          port: "Invalid service port in plugin options.",
          remote: "Open Usage Guard from this computer's Magpie window.",
          retry: "Reconnect",
        };
  const message = document.getElementById("message");
  const retry = document.getElementById("retry");
  retry.addEventListener("click", () => location.reload());
  let text = words();
  const say = (key) => {
    document.title = text.title;
    document.getElementById("title").textContent = text.title;
    retry.textContent = text.retry;
    message.textContent = text[key];
  };
  say("connecting");
  try {
    const theme = await magpie.ready;
    text = words(theme.lang);
    say("connecting");
    const options = await magpie.options.get();
    const port = Number(options?.port ?? 3498);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("port");
    const host = location.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const local =
      host === "" || host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host);
    const target = magpie.service || (local ? `http://127.0.0.1:${port}/` : "");
    if (!target) throw new Error("remote");
    const url = new URL(target);
    url.searchParams.set("theme", theme.dark ? "dark" : "light");
    url.searchParams.set("lang", zh(theme.lang) ? "zh" : "en");
    if (theme.wall) url.searchParams.set("wall", "1");
    const tokens = {};
    for (const [k, v] of Object.entries(theme.tokens || {}))
      if (/^[\x20-\x7e]{1,160}$/.test(String(v))) tokens[k] = String(v);
    if (Object.keys(tokens).length) url.searchParams.set("tokens", btoa(JSON.stringify(tokens)));
    setTimeout(() => {
      say("stopped");
      retry.hidden = false;
    }, 6000);
    location.replace(url.href);
  } catch (e) {
    say(text[e.message] ? e.message : "stopped");
    retry.hidden = false;
  }
})();

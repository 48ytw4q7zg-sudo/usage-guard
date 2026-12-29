import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { startServer } from "./lib/server.mjs";
import { assertInstallReady } from "./lib/bootstrap.mjs";

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));

// Magpie starts a new plugin host immediately on update while letting the old
// host drain for up to 10 minutes. Wait for the old port/lock instead of failing.
const retryEvery = 5_000;
const retryFor = 11 * 60_000;
const held = (e) => e?.code === "ELOCKED" || e?.code === "EADDRINUSE";

let running, current, ready;
export default {
  id: "usage-guard",
  async server(input, options) {
    if (!input?.directory)
      throw new Error("Usage Guard requires Magpie's plugin host.");
    options ||= {};
    const readiness = assertInstallReady(PLUGIN_DIR);
    console.info(`[usage-guard] bootstrap verified: v${readiness.version}; runtime=${readiness.runtime}; externalDependencies=${readiness.dependencyCount}`);
    const wanted = JSON.stringify([input.directory, options]);
    if (wanted !== current) {
      const previous = running;
      current = wanted;
      let waiting;
      const waited = new Promise((resolve) => (waiting = resolve));
      running = (async () => {
        await (await previous?.catch(() => null))?.close().catch(() => {});
        const until = Date.now() + retryFor;
        for (;;) {
          try {
            return await startServer({
              port: Number(options.port ?? 3498),
              configDir: input.directory,
              options,
            });
          } catch (e) {
            if (!held(e) || current !== wanted) throw e;
            if (Date.now() >= until) {
              console.error(`usage-guard: gave up waiting: ${e.message}`);
              throw e;
            }
            if (waiting) {
              console.warn(`usage-guard: ${e.message} Retrying.`);
              waiting();
              waiting = null;
            }
            await new Promise((resolve) => setTimeout(resolve, retryEvery));
          }
        }
      })();
      running.catch(() => {
        if (current === wanted) current = undefined;
      });
      ready = Promise.race([running, waited]);
    }
    await ready;
    return {};
  },
};

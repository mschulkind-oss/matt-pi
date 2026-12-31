#!/usr/bin/env node
// Zero-dependency live-reload dev server for the storybook hub (`just dev`).
//
// Serves docs/storybook/index.html on http://127.0.0.1:$PORT (default 8919) with a small
// live-reload client injected into the served HTML only. The file on disk stays pure static
// HTML. File-watch rebuilds are debounced and never overlap; success pushes a `reload` SSE
// event, failure pushes a `build-error` event that the browser shows as a banner.
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, watch } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, "../..");
export const DEFAULT_PORT = 8919;
export const DEFAULT_HOST = "127.0.0.1";
export const DEBOUNCE_MS = 250;
const PAGE_PATH = join(REPO_ROOT, "docs/storybook/index.html");
const HEARTBEAT_MS = 15000;

export const LIVE_RELOAD_CLIENT = `<script>
(() => {
  const es = new EventSource("/events");
  const show = (message) => {
    let banner = document.querySelector("[data-livereload-error]");
    if (!banner) {
      banner = document.createElement("pre");
      banner.setAttribute("data-livereload-error", "");
      banner.style.cssText = "position:fixed;top:0;left:0;right:0;margin:0;padding:12px;background:#7f1d1d;color:#fff;z-index:2147483647;white-space:pre-wrap;font:12px monospace;max-height:50vh;overflow:auto";
      document.body.appendChild(banner);
    }
    banner.textContent = "storybook build failed\\n" + message;
  };
  es.addEventListener("reload", () => location.reload());
  es.addEventListener("build-error", (event) => show(JSON.parse(event.data)));
})();
</script>`;

/** Returns the HTML with the live-reload client placed before </body> (or appended). */
export function injectLiveReload(html) {
  const index = html.lastIndexOf("</body>");
  if (index === -1) return html + LIVE_RELOAD_CLIENT;
  return html.slice(0, index) + LIVE_RELOAD_CLIENT + html.slice(index);
}

/** PORT from the environment, falling back to the jail-forwarded 8919. */
export function resolvePort(env = process.env) {
  const raw = env.PORT;
  if (raw === undefined || raw === "") return DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid PORT: ${raw}`);
  }
  return port;
}

/** Matches forks/pi activity-*.ts components, the only files watched in that directory. */
export function isActivityFile(name) {
  return /^activity-.*\.ts$/.test(name);
}

const IGNORED_SEGMENT = /(^|\/)(vendor|node_modules|\.git)(\/|$)/;

/** Directories to watch, each with an optional recursion flag and basename filter. */
export function resolveWatchTargets(repoRoot = REPO_ROOT) {
  const targets = [
    { dir: join(repoRoot, "yolo-packs/pi-native-tui/src"), recursive: true },
    {
      dir: join(repoRoot, "tools/storybook"),
      recursive: true,
      filter: (base) => base !== "pty-frames.json" && base !== "pi-pty-frames.json",
    },
    { dir: join(repoRoot, "extensions"), recursive: true },
    {
      dir: join(repoRoot, "forks/pi/packages/coding-agent/src/modes/interactive/components"),
      recursive: false,
      filter: isActivityFile,
    },
  ];
  const toolsDir = join(repoRoot, "tools");
  if (existsSync(toolsDir)) {
    for (const name of readdirSync(toolsDir)) {
      if (name.startsWith("native-tui-")) {
        targets.push({ dir: toolsDir, recursive: false, filter: (base) => base.startsWith("native-tui-") });
        break;
      }
    }
  }
  return targets.filter((t) => existsSync(t.dir) && statSync(t.dir).isDirectory());
}

/**
 * Debounced, non-overlapping runner. Triggers inside the debounce window collapse into one run;
 * a trigger that arrives while a run is in flight queues exactly one follow-up run.
 */
export function createRebuilder({ run, debounceMs = DEBOUNCE_MS, onResult = () => {} }) {
  let timer = null;
  let running = false;
  let pending = false;
  let closed = false;

  const schedule = () => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(fire, debounceMs);
  };

  async function fire() {
    timer = null;
    if (closed) return;
    if (running) {
      pending = true;
      return;
    }
    running = true;
    try {
      const result = await run();
      if (!closed) onResult(result);
    } catch (err) {
      if (!closed) onResult({ ok: false, output: String(err?.message || err) });
    } finally {
      running = false;
    }
    if (pending && !closed) {
      pending = false;
      schedule();
    }
  }

  return {
    trigger: schedule,
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

function execNode(args, cwd) {
  return new Promise((resolveRun) => {
    execFile(process.execPath, args, { cwd, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        resolveRun({ ok: false, output: `${stdout}${stderr}`.trim() || String(error.message) });
      } else {
        resolveRun({ ok: true, output: `${stdout}${stderr}`.trim() });
      }
    });
  });
}

/** Default rebuild: Tier A `storybook:build`; with `full`, regenerate PTY frames first. */
export function makeBuild({ full = false, repoRoot = REPO_ROOT } = {}) {
  return async () => {
    if (full) {
      const pty = await execNode(
        ["tools/native-tui-qa.mjs", "--emit-json", "tools/storybook/pty-frames.json"],
        repoRoot,
      );
      if (!pty.ok) return pty;
    }
    return execNode(["tools/storybook/build.mjs"], repoRoot);
  };
}

export function createDevServer({
  pagePath = PAGE_PATH,
  repoRoot = REPO_ROOT,
  port = DEFAULT_PORT,
  host = DEFAULT_HOST,
  watchPaths = resolveWatchTargets(repoRoot),
  build = makeBuild({ repoRoot }),
  debounceMs = DEBOUNCE_MS,
  log = () => {},
} = {}) {
  const clients = new Set();
  const watchers = [];
  let heartbeat = null;

  const writeClient = (res, chunk) => {
    if (res.writableEnded || res.destroyed) {
      clients.delete(res);
      return;
    }
    try {
      res.write(chunk);
    } catch {
      clients.delete(res);
    }
  };

  const broadcast = (event, data) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data ?? {})}\n\n`;
    for (const res of [...clients]) writeClient(res, payload);
  };

  const rebuilder = createRebuilder({
    debounceMs,
    run: build,
    onResult: (result) => {
      if (result.ok) {
        log("storybook rebuilt; reloading browsers");
        broadcast("reload", {});
      } else {
        log("storybook build failed");
        broadcast("build-error", result.output);
      }
    },
  });

  function handleEvents(req, res) {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    clients.add(res);
    res.on("error", () => clients.delete(res));
    req.on("close", () => clients.delete(res));
    writeClient(res, ": connected\n\n");
  }

  function handlePage(req, res) {
    if (!existsSync(pagePath)) {
      res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
      res.end("docs/storybook/index.html is missing; run just storybook first\n");
      return;
    }
    const html = injectLiveReload(readFileSync(pagePath, "utf8"));
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(req.method === "HEAD" ? undefined : html);
  }

  const server = createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { allow: "GET, HEAD" });
      res.end();
      return;
    }
    const { pathname } = new URL(req.url || "/", "http://localhost");
    if (pathname === "/events") return handleEvents(req, res);
    if (pathname === "/" || pathname === "/index.html") return handlePage(req, res);
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found\n");
  });

  function startWatchers() {
    for (const target of watchPaths) {
      try {
        const watcher = watch(target.dir, { recursive: target.recursive }, (_event, filename) => {
          const name = filename ? String(filename) : "";
          if (name && IGNORED_SEGMENT.test(name)) return;
          if (target.filter && !target.filter(name.split("/").pop())) return;
          rebuilder.trigger();
        });
        watcher.on("error", (err) => log(`watch error on ${target.dir}: ${err.message}`));
        watchers.push(watcher);
      } catch (err) {
        log(`cannot watch ${target.dir}: ${err.message}`);
      }
    }
  }

  return {
    server,
    broadcast,
    trigger: () => rebuilder.trigger(),
    start() {
      return new Promise((resolveStart, rejectStart) => {
        server.once("error", rejectStart);
        server.listen(port, host, () => {
          server.off("error", rejectStart);
          heartbeat = setInterval(() => {
            for (const res of [...clients]) writeClient(res, ": ping\n\n");
          }, HEARTBEAT_MS);
          heartbeat.unref();
          startWatchers();
          resolveStart(server.address());
        });
      });
    },
    stop() {
      rebuilder.close();
      for (const watcher of watchers) watcher.close();
      watchers.length = 0;
      if (heartbeat) clearInterval(heartbeat);
      for (const res of clients) res.end();
      clients.clear();
      return new Promise((resolveStop) => {
        server.close(() => resolveStop());
        server.closeAllConnections();
      });
    },
  };
}

const isCli = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isCli) {
  const args = process.argv.slice(2);
  const full = args.includes("--full");
  const port = resolvePort();
  const dev = createDevServer({
    port,
    build: makeBuild({ full }),
    log: (message) => console.log(`[dev] ${message}`),
  });
  await dev.start();
  console.log(`[dev] storybook live reload on http://${DEFAULT_HOST}:${port} (${full ? "full" : "fast"} rebuilds)`);
  const shutdown = () => {
    dev.stop().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

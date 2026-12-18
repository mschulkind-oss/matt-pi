import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createDevServer,
  createRebuilder,
  DEFAULT_PORT,
  injectLiveReload,
  isActivityFile,
  REPO_ROOT,
  resolvePort,
  resolveWatchTargets,
} from "../../tools/storybook/dev-server.mjs";

const PAGE = "<!DOCTYPE html>\n<html><head><title>t</title></head><body><p>hello</p></body></html>\n";

function fixtureRepo() {
  const dir = mkdtempSync(join(tmpdir(), "storybook-dev-"));
  mkdirSync(join(dir, "docs/storybook"), { recursive: true });
  const pagePath = join(dir, "docs/storybook/index.html");
  writeFileSync(pagePath, PAGE, "utf8");
  return { dir, pagePath };
}

async function startFixture(extra = {}) {
  const fixture = fixtureRepo();
  const server = createDevServer({
    pagePath: fixture.pagePath,
    port: 0,
    host: "127.0.0.1",
    watchPaths: [],
    ...extra,
  });
  const address = await server.start();
  const base = `http://127.0.0.1:${address.port}`;
  return {
    ...fixture,
    server,
    base,
    cleanup: async () => {
      await server.stop();
      rmSync(fixture.dir, { recursive: true, force: true });
    },
  };
}

/** Reads an SSE stream until `needle` appears or the timeout elapses. */
async function readUntil(response, needle, timeoutMs = 3000) {
  const decoder = new TextDecoder();
  let text = "";
  const reader = response.body.getReader();
  const deadline = Date.now() + timeoutMs;
  try {
    while (!text.includes(needle)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const timer = new Promise((resolve) => setTimeout(() => resolve({ done: true, timedOut: true }), remaining));
      const chunk = await Promise.race([reader.read(), timer]);
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return text;
}

test("c1: default port is 8919 and PORT overrides it", () => {
  assert.equal(DEFAULT_PORT, 8919);
  assert.equal(resolvePort({}), 8919);
  assert.equal(resolvePort({ PORT: "9001" }), 9001);
  assert.equal(resolvePort({ PORT: "" }), 8919);
});

test("c2: served page carries the injected SSE client while the file on disk stays pure", async () => {
  const fx = await startFixture();
  try {
    const response = await fetch(`${fx.base}/`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") || "", /^text\/html/);
    const served = await response.text();
    assert.match(served, /new EventSource\("\/events"\)/);
    assert.ok(served.includes("<p>hello</p>"));
    assert.ok(served.indexOf("EventSource") < served.indexOf("</body>"), "client script goes before </body>");

    assert.equal(readFileSync(fx.pagePath, "utf8"), PAGE, "static file on disk is untouched");
  } finally {
    await fx.cleanup();
  }
});

test("c2: injectLiveReload only touches the served copy", () => {
  const injected = injectLiveReload(PAGE);
  assert.notEqual(injected, PAGE);
  assert.match(injected, /EventSource/);
  assert.equal(injectLiveReload("<p>no body</p>").includes("EventSource"), true);
});

test("c2: the checked-in static storybook has no dev-server script tags", () => {
  const onDisk = readFileSync(join(REPO_ROOT, "docs/storybook/index.html"), "utf8");
  assert.equal(onDisk.includes("EventSource"), false);
  assert.equal(onDisk.includes("/events"), false);
});

test("c2: /events performs an SSE handshake and relays reload and build-error events", async () => {
  const fx = await startFixture();
  try {
    const response = await fetch(`${fx.base}/events`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") || "", /^text\/event-stream/);
    const pending = readUntil(response, "event: build-error", 3000);
    // Wait for the handshake to register before broadcasting.
    await new Promise((resolve) => setTimeout(resolve, 50));
    fx.server.broadcast("reload", {});
    fx.server.broadcast("build-error", "boom\nline2");
    const text = await pending;
    assert.ok(text.includes(": connected"), "handshake comment");
    assert.ok(text.includes("event: reload"), "reload event");
    assert.ok(text.includes('event: build-error\ndata: "boom\\nline2"'), "build-error payload is one JSON data line");
  } finally {
    await fx.cleanup();
  }
});

test("c2: missing page answers 503 with a hint instead of crashing", async () => {
  const fx = await startFixture({ pagePath: join(tmpdir(), "does-not-exist-storybook.html") });
  try {
    const response = await fetch(`${fx.base}/`);
    assert.equal(response.status, 503);
    assert.match(await response.text(), /just storybook/);
  } finally {
    await fx.cleanup();
  }
});

test("c2: unknown paths return 404", async () => {
  const fx = await startFixture();
  try {
    const response = await fetch(`${fx.base}/nope`);
    assert.equal(response.status, 404);
  } finally {
    await fx.cleanup();
  }
});

test("c2: file-watch rebuilds are debounced and never overlap", async () => {
  let running = 0;
  let maxRunning = 0;
  let runs = 0;
  const results = [];
  const rebuilder = createRebuilder({
    debounceMs: 40,
    run: async () => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      runs += 1;
      await new Promise((resolve) => setTimeout(resolve, 60));
      running -= 1;
      return { ok: true };
    },
    onResult: (result) => results.push(result),
  });

  for (let i = 0; i < 5; i += 1) rebuilder.trigger();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(runs, 0, "burst waits for the debounce window");
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(runs, 1, "a burst coalesces into one rebuild");

  // A change arriving mid-build queues exactly one follow-up build.
  rebuilder.trigger();
  await new Promise((resolve) => setTimeout(resolve, 45));
  rebuilder.trigger();
  rebuilder.trigger();
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(maxRunning, 1, "builds never overlap");
  assert.equal(runs, 3);
  assert.equal(results.length, 3);

  rebuilder.close();
  rebuilder.trigger();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(runs, 3, "closed rebuilder stays quiet");
});

test("c2: a failing build is reported to onResult rather than thrown", async () => {
  const results = [];
  const rebuilder = createRebuilder({
    debounceMs: 5,
    run: async () => {
      throw new Error("bad storybook");
    },
    onResult: (result) => results.push(result),
  });
  rebuilder.trigger();
  await new Promise((resolve) => setTimeout(resolve, 60));
  rebuilder.close();
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, false);
  assert.match(results[0].output, /bad storybook/);
});

test("c2: watch targets cover the TUI sources, storybook tools, extensions, and activity components", () => {
  const targets = resolveWatchTargets(REPO_ROOT);
  const dirs = targets.map((t) => t.dir);
  assert.ok(dirs.includes(join(REPO_ROOT, "yolo-packs/pi-native-tui/src")));
  assert.ok(dirs.includes(join(REPO_ROOT, "tools/storybook")));
  assert.ok(dirs.includes(join(REPO_ROOT, "extensions")));
  assert.ok(dirs.includes(join(REPO_ROOT, "tools")), "tools/native-tui-* is watched via a name filter");
  assert.ok(dirs.includes(join(REPO_ROOT, "forks/pi/packages/coding-agent/src/modes/interactive/components")));
  assert.equal(isActivityFile("activity-row.ts"), true);
  assert.equal(isActivityFile("activity-row.tsx"), false);
  assert.equal(isActivityFile("footer.ts"), false);
});

test("c1: justfile exposes dev, storybook, test, and done recipes", () => {
  const justfile = readFileSync(join(REPO_ROOT, "justfile"), "utf8");
  for (const recipe of ["dev", "storybook", "test", "done"]) {
    assert.match(justfile, new RegExp(`^${recipe}\\b[^\\n]*:`, "m"), `recipe ${recipe}`);
  }
  assert.match(justfile, /tools\/storybook\/dev-server\.mjs/);
  assert.match(justfile, /8919/);
});

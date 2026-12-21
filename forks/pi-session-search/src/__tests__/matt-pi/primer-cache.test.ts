/**
 * The session primer is read from its cache, never from the index.
 *
 * session_start used to await the index (raced against a one-second cap) so the
 * primer preceded the first prompt. That wait was the extension's whole startup
 * cost, and on a cold index it was the cap. The primer is now a small cached
 * read at session_start; the index load behind it refreshes the cache for the
 * next session and is never awaited.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension, { _setIndexWorkerEnabled } from "../../index";
import { createFakeHost, SYNC_COMPLETE_BUDGET_MS, untilWarm, writeSession } from "../helpers/fake-pi";

_setIndexWorkerEnabled(false);

/** Per-process tree under the OS temp dir, never the checkout (see startup-warming). */
const ROOT = mkdtempSync(join(tmpdir(), "pi-session-search-primer-cache-"));

const PRIMER_TYPE = "pi-session-search-primer";

/** The project slug the extension derives from the host's cwd. */
function slugOf(host: ReturnType<typeof createFakeHost>): string {
  return host.root.replace(/^\/home\/[^/]+/, "~").replace(/\//g, "-");
}

/** A session in this project's own folder, which is what the project filter matches. */
function writeProjectSession(
  host: ReturnType<typeof createFakeHost>,
  id: string,
  userMsg: string,
): void {
  writeSession(join(host.root, "sessions", `--${slugOf(host)}--`), id, userMsg);
}

function primerOf(host: ReturnType<typeof createFakeHost>): any | undefined {
  return host.sent.find((entry) => entry.message.customType === PRIMER_TYPE)?.message;
}

function seedCache(
  host: ReturnType<typeof createFakeHost>,
  projectSlug: string,
  startedAt: string,
): void {
  const record = {
    startedAt,
    name: "cached session",
    firstUserMessage: "cached question",
    cwd: "/tmp/proj",
    userMessageCount: 2,
    assistantMessageCount: 1,
    models: ["anthropic/claude-sonnet-5"],
    agent: "pi",
    projectSlug,
  };
  mkdirSync(host.indexDir, { recursive: true });
  writeFileSync(
    join(host.indexDir, "primer.json"),
    `${JSON.stringify({ projectSlug, sessions: [record] })}\n`,
    "utf8",
  );
}

describe("session primer cache", () => {
  it("sends the cached primer while the index is still loading", async () => {
    const host = createFakeHost(ROOT, extension, { sync: { interval: -1, initialDelay: 600_000 } });
    try {
      writeProjectSession(host, "cache-a", "alpha refactor of the parser");
      seedCache(host, slugOf(host), new Date(Date.now() - 5 * 60_000).toISOString());

      await host.start();

      const primer = primerOf(host);
      assert.ok(primer, "the cached primer was sent at session_start");
      assert.equal(primer.details.sessionCount, 1);
      // Relative dates are formatted when the primer is read, not when cached.
      assert.match(primer.content, /5m ago/);
      assert.match(primer.content, /cached session/);
      // The load had not finished: session_start did not wait for it.
      assert.match(await host.tool("session_list", {}), /index warming/);
    } finally {
      await host.shutdown();
      host.cleanup();
    }
  });

  it("sends no primer from an empty cache, then caches one for the next session", async () => {
    const host = createFakeHost(ROOT, extension, {});
    try {
      writeProjectSession(host, "cache-b", "beta lambda timeout");
      await host.start();
      assert.equal(primerOf(host), undefined, "no cache means no primer this session");

      await untilWarm(host, SYNC_COMPLETE_BUDGET_MS);
      const cached = JSON.parse(readFileSync(join(host.indexDir, "primer.json"), "utf8"));
      assert.equal(cached.sessions.length, 1);
      assert.equal(cached.sessions[0].firstUserMessage, "beta lambda timeout");

      // The next session start reads what this one cached.
      await host.start();
      const primer = primerOf(host);
      assert.ok(primer, "the second start sends the primer from the cache");
      assert.match(primer.content, /beta lambda timeout/);
    } finally {
      await host.shutdown();
      host.cleanup();
    }
  });

  it("starts the index load after the handler returns, not inside it", async () => {
    // Opening the index spawns the worker synchronously; doing that inside session_start
    // put the spawn on the bind path. The handler schedules the load for the next turn.
    const host = createFakeHost(ROOT, extension, { sync: { interval: -1, initialDelay: 600_000 } });
    // After the host, which recreates its tree.
    const marker = join(host.root, "index-load-started");
    const workerFile = join(host.root, "marking-worker.mjs");
    writeFileSync(
      workerFile,
      `
      import { parentPort } from "node:worker_threads";
      import { writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(marker)}, "");
      parentPort.on("message", (req) => parentPort.postMessage({ id: req.id, type: "result", value:
        req.op === "read" ? "" : req.op === "list" ? [] : req.op === "sync" ? { added: 0, updated: 0, removed: 0, moved: 0 } : 0 }));
      `,
    );
    _setIndexWorkerEnabled(true, workerFile);
    try {
      await host.start();
      assert.equal(existsSync(marker), false, "the handler did not spawn the index worker");
      for (const deadline = Date.now() + 10_000; !existsSync(marker) && Date.now() < deadline; ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.ok(existsSync(marker), "the scheduled load spawned it on a later turn");
    } finally {
      _setIndexWorkerEnabled(false);
      await host.shutdown();
      host.cleanup();
    }
  });

  it("ignores a cache written for a different project", async () => {
    const host = createFakeHost(ROOT, extension, { sync: { interval: -1, initialDelay: 600_000 } });
    try {
      seedCache(host, "some-other-project", new Date().toISOString());
      await host.start();
      assert.equal(primerOf(host), undefined, "another project's sessions are not this project's primer");
    } finally {
      await host.shutdown();
      host.cleanup();
    }
  });

  it("honors primer.enabled = false without reading the cache", async () => {
    const host = createFakeHost(
      ROOT,
      extension,
      { primer: { enabled: false }, sync: { interval: -1, initialDelay: 600_000 } },
    );
    try {
      seedCache(host, slugOf(host), new Date().toISOString());
      await host.start();
      assert.equal(primerOf(host), undefined);
    } finally {
      await host.shutdown();
      host.cleanup();
    }
  });
});

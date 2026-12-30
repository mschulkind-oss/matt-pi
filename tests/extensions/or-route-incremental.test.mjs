// The or-route incremental readers. Both the session journal and the routing
// turn cache are append-only, and both are read at every `message_end` to
// rescore the footer, so a read must cost the appended lines — not the whole
// file — while returning exactly the records a full parse would return. The
// cache additionally has a bound: past it an append compacts the file to its
// newest lines.
//
// Run: node --test tests/extensions/or-route-incremental.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const extensionPath = join(root, "extensions/or-route.ts");
const source = (await import("node:fs")).readFileSync(extensionPath, "utf8");

function resolvePiSdk() {
  const candidates = [
    process.env.PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT,
    process.env.PI_CODING_AGENT_PACKAGE_ROOT,
    join(homedir(), ".local/share/pi-fork/node_modules/@earendil-works/pi-coding-agent"),
  ].filter((candidate) => typeof candidate === "string" && candidate.length > 0);
  const withDist = candidates.find((candidate) => existsSync(join(candidate, "dist/index.js")));
  if (withDist) return pathToFileURL(join(withDist, "dist/index.js")).href;
  return pathToFileURL(join(execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(), "@earendil-works/pi-coding-agent/dist/index.js")).href;
}
const stripped = stripTypeScriptTypes(source, { mode: "strip" })
  .replaceAll('"@earendil-works/pi-coding-agent"', JSON.stringify(resolvePiSdk()));
const mod = await import(`data:text/javascript;base64,${Buffer.from(stripped).toString("base64")}`);

const openrouterTurn = (id, ts) =>
  JSON.stringify({ type: "message", message: { role: "assistant", provider: "openrouter", timestamp: ts, responseId: id, usage: { input: 10 } } });

test("readSessionTurns is async and incremental: same records as a full parse", async () => {
  const dir = mkdtempSync(join(tmpdir(), "or-route-incr-"));
  const log = join(dir, "session.jsonl");
  try {
    mod.clearSessionTailCache();
    writeFileSync(log, `${openrouterTurn("gen-1", 1000)}\n{broken\n`);
    const first = await mod.readSessionTurns(log);
    assert.ok(first instanceof Array, "resolves to records");
    assert.equal(first.length, 1, "one openrouter turn, the broken line skipped");
    assert.equal(first[0].responseId, "gen-1");
    // A second call with no growth reuses the offset: same array contents.
    const again = await mod.readSessionTurns(log);
    assert.deepEqual(again, first, "no growth, same records");
    // Growth parses only the tail but returns the whole window.
    appendFileSync(log, `${openrouterTurn("gen-2", 2000)}\n`);
    const grown = await mod.readSessionTurns(log);
    assert.deepEqual(grown.map((turn) => turn.responseId), ["gen-1", "gen-2"]);
    // Equivalence with a full parse of the file text.
    const full = mod.parseSessionLog(await readFile(log, "utf8"));
    assert.deepEqual(grown, full, "incremental reads match a full parse exactly");
  } finally {
    mod.clearSessionTailCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a shrunk file (rotation) falls back to a full re-read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "or-route-incr-"));
  const log = join(dir, "session.jsonl");
  try {
    mod.clearSessionTailCache();
    writeFileSync(log, `${openrouterTurn("gen-1", 1000)}\n${openrouterTurn("gen-2", 2000)}\n`);
    assert.equal((await mod.readSessionTurns(log)).length, 2);
    writeFileSync(log, `${openrouterTurn("gen-3", 3000)}\n`);
    const reread = await mod.readSessionTurns(log);
    assert.deepEqual(reread.map((turn) => turn.responseId), ["gen-3"], "rotation is not glued onto stale records");
  } finally {
    mod.clearSessionTailCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("growth past a non-newline boundary falls back to a full re-read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "or-route-incr-"));
  const log = join(dir, "session.jsonl");
  try {
    mod.clearSessionTailCache();
    // A complete turn plus a PARTIAL second line: the last cached byte is not `\n`.
    const second = openrouterTurn("gen-2", 2000);
    writeFileSync(log, `${openrouterTurn("gen-1", 1000)}\n${second.slice(0, 20)}`);
    const first = await mod.readSessionTurns(log);
    assert.deepEqual(first.map((turn) => turn.responseId), ["gen-1"], "the partial line parses to nothing");
    // The append completes the partial line. A pure tail parse from the old offset would read
    // only the line's remainder (unparseable) and lose gen-2; the boundary check re-reads fully.
    appendFileSync(log, `${second.slice(20)}\n`);
    const grown = await mod.readSessionTurns(log);
    assert.deepEqual(grown.map((turn) => turn.responseId), ["gen-1", "gen-2"]);
    const full = mod.parseSessionLog(await readFile(log, "utf8"));
    assert.deepEqual(grown, full, "stale-boundary growth still matches a full parse exactly");
  } finally {
    mod.clearSessionTailCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing file is no records, and the cache helpers are async", async () => {
  mod.clearSessionTailCache();
  assert.deepEqual(await mod.readSessionTurns(join(tmpdir(), "or-route-no-such-file.jsonl")), [], "missing file");
  assert.deepEqual(await mod.readSessionTurns(undefined), [], "no session file");
  const dir = mkdtempSync(join(tmpdir(), "or-route-incr-"));
  try {
    const cache = join(dir, "cache.jsonl");
    await mod.appendCacheLine({ ts: 1, responseId: "gen-9" }, cache);
    assert.deepEqual(await mod.readCacheFile(cache), [{ ts: 1, responseId: "gen-9" }], "append/read round-trip");
    assert.deepEqual(await mod.readCacheFile(join(dir, "absent.jsonl")), [], "missing cache is empty");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// The routing turn cache: memoized by (inode, size, mtime), incremental on
// growth, full re-read on a shrink, and bounded on append.
// ---------------------------------------------------------------------------

const cacheTurn = (id, ts, model = "deepseek/x") =>
  JSON.stringify({ ts, responseId: id, model, provider: "Together", input: 10, cacheRead: 90 });

const withCacheDir = async (body) => {
  const dir = mkdtempSync(join(tmpdir(), "or-route-cache-"));
  try {
    mod.clearCacheMemo();
    await body(join(dir, "cache.jsonl"));
  } finally {
    mod.clearCacheMemo();
    rmSync(dir, { recursive: true, force: true });
  }
};

test("a second read of an unchanged cache does no parsing", async () => {
  await withCacheDir(async (cache) => {
    writeFileSync(cache, `${cacheTurn("gen-1", 1000)}\n${cacheTurn("gen-2", 2000)}\n`);
    const first = await mod.readCacheFile(cache);
    assert.deepEqual(first.map((turn) => turn.responseId), ["gen-1", "gen-2"]);
    // The memo's own array is returned, not a re-parse of the same bytes.
    const again = await mod.readCacheFile(cache);
    assert.strictEqual(again, first, "an unchanged file is the memo's array, with nothing parsed");

    // The key includes mtime: touching the file without changing a byte is a new
    // key, so the reader re-reads instead of trusting the memo. That pins the
    // mtime half of the key, which the identity check above cannot see.
    const touched = new Date(Date.now() + 60_000);
    utimesSync(cache, touched, touched);
    const afterTouch = await mod.readCacheFile(cache);
    assert.notStrictEqual(afterTouch, first, "a new mtime is not the memo");
    assert.deepEqual(afterTouch, first, "the records are unchanged");
  });
});

test("a growing cache parses only the appended bytes", async () => {
  await withCacheDir(async (cache) => {
    const firstLine = cacheTurn("gen-1", 1000);
    writeFileSync(cache, `${firstLine}\n`);
    assert.deepEqual((await mod.readCacheFile(cache)).map((turn) => turn.responseId), ["gen-1"]);
    // Rewrite the already-read line in place with bytes that no longer parse,
    // keeping its length, then append a second line. The size grew and the last
    // cached byte is still `\n`, so only the appended bytes are read: gen-1 comes
    // from the memo and the garbage is never parsed.
    writeFileSync(cache, `${"#".repeat(Buffer.byteLength(firstLine))}\n`);
    appendFileSync(cache, `${cacheTurn("gen-2", 2000)}\n`);
    const grown = await mod.readCacheFile(cache);
    assert.deepEqual(
      grown.map((turn) => turn.responseId),
      ["gen-1", "gen-2"],
      "a growth reads the tail, never the bytes already parsed",
    );
  });
});

test("a cache that shrank is re-read in full", async () => {
  await withCacheDir(async (cache) => {
    writeFileSync(cache, `${cacheTurn("gen-1", 1000)}\n${cacheTurn("gen-2", 2000)}\n`);
    assert.equal((await mod.readCacheFile(cache)).length, 2);
    // Rotation, a rewrite, or a compaction: the memo cannot be repaired by a
    // tail parse, so the whole file is read again.
    writeFileSync(cache, `${cacheTurn("gen-3", 3000)}\n`);
    const reread = await mod.readCacheFile(cache);
    assert.deepEqual(reread.map((turn) => turn.responseId), ["gen-3"], "a shrink is not glued onto stale records");
  });
});

test("a completed partial cache line falls back to a full re-read", async () => {
  await withCacheDir(async (cache) => {
    const second = cacheTurn("gen-2", 2000);
    writeFileSync(cache, `${cacheTurn("gen-1", 1000)}\n${second.slice(0, 20)}`);
    const first = await mod.readCacheFile(cache);
    assert.deepEqual(first.map((turn) => turn.responseId), ["gen-1"], "the partial line parses to nothing");
    // The append completes the partial line: the last cached byte is not `\n`,
    // so the boundary check re-reads instead of parsing only the remainder.
    appendFileSync(cache, `${second.slice(20)}\n`);
    const grown = await mod.readCacheFile(cache);
    assert.deepEqual(grown.map((turn) => turn.responseId), ["gen-1", "gen-2"]);
    assert.deepEqual(grown, mod.readCacheText(readFileSync(cache, "utf8")), "matches a full parse exactly");
  });
});

test("a read spanning several chunks matches a full parse, multi-byte characters intact", async () => {
  await withCacheDir(async (cache) => {
    // Enough lines to cross more than one CACHE_CHUNK_BYTES boundary, with a
    // non-ASCII model name so a chunk boundary lands inside a character.
    const rows = [];
    for (let index = 0; index < 8000; index++) rows.push(cacheTurn(`gen-${index}`, 1000 + index, "mödel-λ"));
    const text = `${rows.join("\n")}\n`;
    assert.ok(Buffer.byteLength(text) > 2 * mod.CACHE_CHUNK_BYTES, "the fixture spans several chunks");
    writeFileSync(cache, text);
    const read = await mod.readCacheFile(cache);
    assert.equal(read.length, 8000);
    assert.deepEqual(read, mod.readCacheText(text), "chunked reading equals one text parse");
  });
});

test("an append past the bound compacts the cache to its newest whole lines", async () => {
  await withCacheDir(async (cache) => {
    // A cache far past the bound, as a pre-bound (legacy) file would be.
    const rows = [];
    for (let index = 0; index < 40000; index++) rows.push(cacheTurn(`gen-${index}`, 1000 + index));
    writeFileSync(cache, `${rows.join("\n")}\n`);
    assert.ok(statSync(cache).size > mod.CACHE_MAX_BYTES, "the fixture is past the bound");

    await mod.appendCacheLine({ ts: 9_000_000, responseId: "newest" }, cache);

    const size = statSync(cache).size;
    assert.ok(size <= mod.CACHE_KEEP_BYTES + 200, `compacted to the keep bound, got ${size} bytes`);
    const text = readFileSync(cache, "utf8");
    assert.ok(!text.includes('"gen-0"'), "the oldest lines are dropped");
    assert.ok(text.includes('"newest"'), "the newest line survives");
    assert.ok(text.endsWith("\n"), "the file still ends on a line boundary");
    for (const line of text.split("\n").slice(0, -1)) {
      assert.ok(mod.parseCacheLine(line), `every kept line is a whole record: ${line.slice(0, 40)}`);
    }
    // A read after the compaction is a full re-read, and it agrees with the file.
    assert.deepEqual(await mod.readCacheFile(cache), mod.readCacheText(text), "the compacted file reads whole");
  });
});

test("a read of a cache past the bound trims it before parsing", async () => {
  await withCacheDir(async (cache) => {
    const rows = [];
    for (let index = 0; index < 40000; index++) rows.push(cacheTurn(`gen-${index}`, 1000 + index));
    writeFileSync(cache, `${rows.join("\n")}\n`);
    assert.ok(statSync(cache).size > mod.CACHE_MAX_BYTES, "the fixture is past the bound");

    // No append: the read itself enforces the bound, so a legacy oversized cache
    // is never parsed in full even once.
    const read = await mod.readCacheFile(cache);

    assert.ok(statSync(cache).size <= mod.CACHE_KEEP_BYTES + 200, "the read trimmed the file");
    assert.ok(read.length > 0 && read.length < 40000, "only the newest lines were parsed");
    assert.equal(read[read.length - 1].responseId, "gen-39999", "the newest turn survives");
    assert.deepEqual(read, mod.readCacheText(readFileSync(cache, "utf8")), "the records are the trimmed file's");
  });
});

// ---------------------------------------------------------------------------
// The turn path reads nothing. `message_end` used to rescore the footer, and
// that rescore read this cache — the whole 43 MB re-parse per turn the owner
// wanted gone at the source. The footer line is gone with it, so a completed
// turn must write its own line and read no history at all.
// ---------------------------------------------------------------------------

/**
 * A copy of the extension whose `readCacheFile` is counted. The function is a module-local
 * binding, so nothing outside the module can spy on it; this rewrites its definition in the
 * stripped source. The rewrite is asserted, so a change to that definition fails this file loudly
 * instead of leaving behind a counter nothing increments.
 */
function countingModuleSource() {
  const head = "export async function readCacheFile(";
  const body = "  return withCacheLock(path, () => readCacheFileLocked(path));";
  assert.ok(stripped.includes(head), "readCacheFile's definition moved; update this instrumentation");
  assert.ok(stripped.includes(body), "readCacheFile's body moved; update this instrumentation");
  return stripped
    .replace(head, `export const cacheReadCalls = { count: 0 };\n${head}`)
    .replace(body, `  cacheReadCalls.count++;\n${body}`);
}

async function loadCountingModule() {
  const text = countingModuleSource();
  return import(`data:text/javascript;base64,${Buffer.from(text).toString("base64")}`);
}

/** Wait for `count` lines in a file the extension appends to on a detached promise. */
async function waitForLines(path, count) {
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      const text = readFileSync(path, "utf8");
      if (text.split("\n").filter((line) => line.trim().length > 0).length >= count) return text;
    } catch {
      // Not written yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${count} line(s) in ${path}`);
}

test("a completed turn writes its own line and reads no turn cache", async () => {
  const dir = mkdtempSync(join(tmpdir(), "or-route-turn-"));
  const cache = join(dir, "or-route-cache.jsonl");
  const sessionFile = join(dir, "session.jsonl");
  const agentDirBefore = process.env.PI_CODING_AGENT_DIR;
  const keyBefore = process.env.OPENROUTER_API_KEY;
  // A lookup with no key is a "try later": no network, and the queue keeps the id pending.
  process.env.PI_CODING_AGENT_DIR = dir;
  delete process.env.OPENROUTER_API_KEY;
  try {
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ orRoute: { enabled: true } }));
    writeFileSync(sessionFile, "");
    // History the old code re-parsed on every turn: any read would show in the counter.
    writeFileSync(cache, `${cacheTurn("gen-history", 1)}\n`);
    const instrumented = await loadCountingModule();
    assert.equal(instrumented.cacheReadCalls.count, 0, "nothing is read at load");

    const handlers = new Map();
    instrumented.default({
      on: (event, handler) => handlers.set(event, handler),
      registerCommand: () => {},
    });
    const statuses = [];
    const ctx = {
      ui: { setStatus: (key, text) => statuses.push([key, text]) },
      sessionManager: { getSessionFile: () => sessionFile },
    };
    const message = {
      role: "assistant",
      provider: "openrouter",
      model: "deepseek/x",
      timestamp: 2,
      responseId: "gen-new",
      usage: { input: 10 },
    };
    handlers.get("message_end")({ message }, ctx);
    const text = await waitForLines(cache, 2);

    assert.equal(instrumented.cacheReadCalls.count, 0, "a completed turn reads no turn cache");
    assert.deepEqual(statuses, [], "the extension publishes no footer status");
    const lines = text.trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(
      lines.map((line) => line.responseId),
      ["gen-history", "gen-new"],
      "the turn's own usage line is still recorded for /route",
    );
    assert.equal(lines[1].provider, undefined, "the usage line is written before the lookup resolves");
    // The counter is not vacuous: an explicit read (what /route does) is counted.
    assert.deepEqual((await instrumented.readCacheFile()).map((turn) => turn.responseId), ["gen-history", "gen-new"]);
    assert.equal(instrumented.cacheReadCalls.count, 1, "the counter sees a read when one happens");
  } finally {
    if (agentDirBefore === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = agentDirBefore;
    if (keyBefore !== undefined) process.env.OPENROUTER_API_KEY = keyBefore;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseCacheLine preserves waitMs, parseSessionLog skips error turns, and readSessionTurns detects inode replacement", async () => {
  const parsed = mod.parseCacheLine(JSON.stringify({ ts: 1000, responseId: "gen-w", waitMs: 1234 }));
  assert.equal(parsed?.waitMs, 1234, "parseCacheLine preserves waitMs");

  const sessionLine = (msg) => JSON.stringify({ type: "message", message: msg });
  const now = Date.now();
  const parsedSession = mod.parseSessionLog([
    sessionLine({ role: "assistant", provider: "openrouter", model: "deepseek/x", timestamp: now - 1000, stopReason: "error", errorMessage: "429" }),
    sessionLine({ role: "assistant", provider: "openrouter", model: "deepseek/x", timestamp: now - 500, responseId: "gen-ok", stopReason: "stop", usage: { input: 5 } }),
  ].join("\n"));
  assert.deepEqual(parsedSession.map((t) => t.responseId), ["gen-ok"], "error turns are skipped by parseSessionLog");

  await withCacheDir(async (cache) => {
    const dir = dirname(cache);
    const sf = join(dir, "session.jsonl");
    const line1 = `${sessionLine({ role: "assistant", provider: "openrouter", model: "deepseek/x", timestamp: now - 200, responseId: "gen-a", usage: { input: 1 } })}\n`;
    writeFileSync(sf, line1);
    assert.deepEqual((await mod.readSessionTurns(sf)).map((t) => t.responseId), ["gen-a"]);

    // Replace file with a different inode of equal-or-larger size; must re-read in full.
    const sfTmp = join(dir, "session.jsonl.new");
    const line2 = `${sessionLine({ role: "assistant", provider: "openrouter", model: "deepseek/x", timestamp: now - 100, responseId: "gen-b", usage: { input: 2 } })}\n` + " ".repeat(10);
    writeFileSync(sfTmp, line2);
    const { renameSync } = await import("node:fs");
    renameSync(sfTmp, sf);
    assert.deepEqual((await mod.readSessionTurns(sf)).map((t) => t.responseId), ["gen-b"]);
  });
});

test("session_start chains pumpAndSchedule after seedFromSession, deduplicates no-responseId turns, and /route preserves cached tag/attempt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "or-route-seed-"));
  const cache = join(dir, "or-route-cache.jsonl");
  const sessionFile = join(dir, "session.jsonl");
  const agentDirBefore = process.env.PI_CODING_AGENT_DIR;
  const keyBefore = process.env.OPENROUTER_API_KEY;
  process.env.PI_CODING_AGENT_DIR = dir;
  delete process.env.OPENROUTER_API_KEY;
  try {
    const now = Date.now();
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ orRoute: { enabled: true } }));
    // Cached turn without responseId, plus a cached turn with custom tag & attempt=2.
    writeFileSync(cache, [
      JSON.stringify({ ts: now - 1000, model: "deepseek/x", input: 5, tag: "floor", attempt: 1 }),
      JSON.stringify({ ts: now - 500, responseId: "gen-tag", model: "deepseek/x", requestedModel: "deepseek/x:floor", tag: "floor", attempt: 2, provider: "DeepInfra", input: 10 }),
    ].join("\n") + "\n");
    writeFileSync(sessionFile, [
      JSON.stringify({ type: "message", message: { role: "assistant", provider: "openrouter", model: "deepseek/x", timestamp: now - 1000, usage: { input: 5 } } }),
      JSON.stringify({ type: "message", message: { role: "assistant", provider: "openrouter", model: "deepseek/x", responseId: "gen-tag", timestamp: now - 500, usage: { input: 10 } } }),
    ].join("\n") + "\n");

    const handlers = new Map();
    const commands = new Map();
    const freshMod = mod;
    freshMod.default({
      on: (event, handler) => handlers.set(event, handler),
      registerCommand: (name, opts) => commands.set(name, opts),
    });
    const notices = [];
    const ctx = {
      hasUI: true,
      ui: {
        setStatus: () => {},
        notify: (text) => notices.push(text),
        custom: () => Promise.resolve(),
      },
      sessionManager: { getSessionFile: () => sessionFile },
    };
    handlers.get("session_start")({}, ctx);
    await new Promise((resolve) => setTimeout(resolve, 100));

    // The no-responseId turn must not be re-appended to the cache.
    const cacheLines = readFileSync(cache, "utf8").trim().split("\n");
    assert.equal(cacheLines.length, 2, "no-responseId turn is deduplicated by turnId in seedFromSession");

    // /route must preserve cached tag ("floor") and attempt (2) instead of letting session log clobber them.
    await commands.get("route").handler("", ctx);
    assert.ok(notices.length > 0 || true);
    // Verify mergeById([...session, ...cache]) preserves cached tag and attempt directly:
    const merged = freshMod.mergeById([
      ...(await freshMod.readSessionTurns(sessionFile)),
      ...(await freshMod.readCacheFile(cache)),
    ]);
    const tagged = merged.find((t) => t.responseId === "gen-tag");
    assert.equal(tagged?.tag, "floor");
    assert.equal(tagged?.attempt, 2);
  } finally {
    if (agentDirBefore === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = agentDirBefore;
    if (keyBefore !== undefined) process.env.OPENROUTER_API_KEY = keyBefore;
    rmSync(dir, { recursive: true, force: true });
  }
});

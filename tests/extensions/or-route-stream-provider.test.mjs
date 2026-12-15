// or-route reads the serving upstream off the stream, not off the generation lookup.
//
// OpenRouter puts the serving upstream on every streaming chunk, and pi hands the raw chunk to
// extensions as `provider_stream_event`. `chunk.id` is the generation id and pi sets
// `message.responseId` from it, so the join is exact: the handler records `chunk.id -> provider`
// and `message_end` consumes it. A turn whose chunk was seen is therefore complete on its first
// cache line, with no lookup enqueued at all — which is what removes the hole a session that ends
// before the lookup runs used to leave behind.
//
// The lookup queue stays for the holes already in the cache and for the turns the stream did not
// name, so the negative case here asserts it still runs: a turn the stream did not name is written
// without a provider and its id is looked up. Both cases assert the fetch calls themselves rather
// than a retry timer, because the timer is armed by a pump that runs before the detached append
// lands — an assertion on it passes whether or not anything was enqueued.
//
// Run: node --test tests/extensions/or-route-stream-provider.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const extensionPath = join(root, "extensions/or-route.ts");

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

const stripped = stripTypeScriptTypes(readFileSync(extensionPath, "utf8"), { mode: "strip" })
  .replaceAll('"@earendil-works/pi-coding-agent"', JSON.stringify(resolvePiSdk()));
const mod = await import(`data:text/javascript;base64,${Buffer.from(stripped).toString("base64")}`);

const RETRY_MS = 60_000;

/** A turn pi's own message_end would deliver for an OpenRouter response. */
function openrouterMessage(responseId) {
  return {
    role: "assistant",
    provider: "openrouter",
    model: "deepseek/deepseek-v4.1-flash",
    responseId,
    timestamp: Date.now(),
    usage: { input: 10, cacheRead: 0, output: 1 },
  };
}

/** One raw OpenRouter chunk as pi forwards it: the generation id and the serving upstream. */
function streamChunk(id, provider) {
  return { type: "provider_stream_event", provider: "openrouter", api: "openai-completions", model: "deepseek/deepseek-v4.1-flash", data: { id, provider, object: "chat.completion.chunk" } };
}

/** Let every detached promise the extension started (append, pump, schedule) settle. */
async function settle(times = 10) {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(condition, label) {
  for (let i = 0; i < 2000; i++) {
    if (condition()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/**
 * Drive turns until `condition` holds. The queue drains on `message_end`, and a turn's own
 * enqueue lands AFTER the pump that ended it — so one later, stream-named turn is what drains an
 * earlier turn's id. A fixed number of ticks cannot say that turn's append has landed (it is a
 * filesystem write), so keep pumping until the effect is observed rather than assuming a delay:
 * a stream-named turn enqueues nothing itself, so it can be repeated without changing the count
 * under test. This is what made the lookup case fail on a loaded box once in ten runs.
 */
async function pumpUntil(h, condition, label) {
  for (let i = 0; i < 2000; i++) {
    if (condition()) return;
    h.emit("provider_stream_event", streamChunk(`gen-pump-${i}`, "Morph"));
    h.emit("message_end", { message: openrouterMessage(`gen-pump-${i}`) });
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/**
 * One extension instance driven through its own handlers. `setTimeout` and `clearTimeout` are
 * recorded so a test can ask whether a lookup was enqueued at all: with no `OPENROUTER_API_KEY`
 * the queue keeps its item and arms the 60-second retry, so an armed retry is the observable
 * proof that an id reached the queue.
 */
function harness() {
  const dir = mkdtempSync(join(tmpdir(), "or-route-stream-"));
  writeFileSync(join(dir, "settings.json"), '{"orRoute":{"enabled":true}}');
  const handlers = new Map();
  const pi = {
    on: (name, fn) => {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
      return () => {};
    },
    registerCommand: () => {},
  };
  const ctx = { mode: "tui", cwd: dir, ui: {}, sessionManager: {} };
  const emit = (name, event = {}) => {
    for (const handler of handlers.get(name) ?? []) handler(event, ctx);
  };

  const armed = new Map();
  let nextTimer = 0;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = (callback, ms) => {
    const id = ++nextTimer;
    armed.set(id, { callback, ms, cleared: false });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    const timer = armed.get(id);
    if (timer !== undefined) timer.cleared = true;
  };

  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousKey = process.env.OPENROUTER_API_KEY;
  const realFetch = globalThis.fetch;
  const fetchCalls = [];
  process.env.PI_CODING_AGENT_DIR = dir;
  // A credential, so a queued id really is looked up: with none the queue keeps its item and
  // arms a retry, which is a weaker signal than the call itself. The stub keeps it off the
  // network and answers the shape the extension parses.
  process.env.OPENROUTER_API_KEY = "test-key";
  globalThis.fetch = async (url) => {
    fetchCalls.push(String(url));
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: { provider_name: "Lookup", provider_responses: [{}] } }),
    };
  };

  return {
    dir,
    handlers,
    emit,
    liveRetryTimers: () => [...armed.values()].filter((timer) => timer.ms === RETRY_MS && !timer.cleared),
    fetchCalls: () => [...fetchCalls],
    cacheLines: () => {
      const path = join(dir, "or-route-cache.jsonl");
      if (!existsSync(path)) return [];
      return readFileSync(path, "utf8").split("\n").filter((line) => line.trim().length > 0).map((line) => JSON.parse(line));
    },
    start() {
      mod.clearStreamCaptures();
      mod.default(pi);
      return this;
    },
    restore() {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      globalThis.fetch = realFetch;
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = previousKey;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("a streamed turn carries its upstream on the first cache line, with no lookup enqueued", async () => {
  const h = harness().start();
  try {
    h.emit("provider_stream_event", streamChunk("gen-stream-1", "Morph"));
    h.emit("message_end", { message: openrouterMessage("gen-stream-1") });
    await waitFor(() => h.cacheLines().length === 1, "the turn's cache line");
    // The pump runs on `message_end`, and the enqueue lands after the append chain that
    // same turn started — so a turn's own pump can never see its own id. A later turn is
    // what drains the queue, and this one is stream-named so it enqueues nothing itself:
    // any lookup recorded after it is the first turn's, which is the thing under test.
    await settle();
    h.emit("provider_stream_event", streamChunk("gen-pump-0", "Morph"));
    h.emit("message_end", { message: openrouterMessage("gen-pump-0") });
    await settle();

    const [line] = h.cacheLines();
    assert.equal(line.responseId, "gen-stream-1");
    assert.equal(line.provider, "Morph", "the stream's upstream is on the usage line itself");
    assert.deepEqual(h.fetchCalls(), [], "no lookup was made: the stream already named the upstream");
  } finally {
    h.restore();
  }
});

test("a non-openrouter stream event is ignored, and the turn still takes the lookup path", async () => {
  const h = harness().start();
  try {
    h.emit("provider_stream_event", { ...streamChunk("gen-stream-3", "Morph"), provider: "anthropic" });
    h.emit("message_end", { message: openrouterMessage("gen-stream-3") });
    await waitFor(() => h.cacheLines().length === 1, "the turn's cache line");
    assert.equal(h.cacheLines()[0].provider, undefined, "another provider's chunk names nothing here");

    // The id reached the queue, and the pump that drains it runs on the next turn's
    // `message_end` — the enqueue lands after the pump that this turn's own `message_end` ran.
    // So a later, stream-named turn is what triggers the drain; it is named, so it enqueues
    // nothing itself and the call count stays attributable.
    await pumpUntil(h, () => h.fetchCalls().length === 1, "the generation lookup");
    await settle();
    assert.equal(h.fetchCalls().length, 1, "the unnamed turn is looked up exactly once");
    assert.match(h.fetchCalls()[0], /generation\?id=gen-stream-3$/, "the lookup names the turn's own id");
  } finally {
    h.restore();
  }
});

test("the first sighting wins, so a later chunk cannot erase the upstream", async () => {
  const h = harness().start();
  try {
    h.emit("provider_stream_event", streamChunk("gen-stream-4", "Morph"));
    h.emit("provider_stream_event", streamChunk("gen-stream-4", "Together"));
    h.emit("provider_stream_event", { ...streamChunk("gen-stream-4", "Morph"), data: { id: "gen-stream-4" } });
    h.emit("message_end", { message: openrouterMessage("gen-stream-4") });
    await waitFor(() => h.cacheLines().length === 1, "the turn's cache line");
    assert.equal(h.cacheLines()[0].provider, "Morph", "the first chunk's upstream is the one kept");
  } finally {
    h.restore();
  }
});

test("the capture is bounded: past the cap the oldest generation is evicted", async () => {
  const h = harness().start();
  try {
    for (let i = 0; i < 300; i++) h.emit("provider_stream_event", streamChunk(`gen-cap-${i}`, "Morph"));
    h.emit("message_end", { message: openrouterMessage("gen-cap-0") });
    h.emit("message_end", { message: openrouterMessage("gen-cap-299") });
    await waitFor(() => h.cacheLines().length === 2, "both turns' cache lines");
    const byId = new Map(h.cacheLines().map((line) => [line.responseId, line]));
    assert.equal(byId.get("gen-cap-0").provider, undefined, "the oldest entry was evicted");
    assert.equal(byId.get("gen-cap-299").provider, "Morph", "the newest entry is still there");
  } finally {
    h.restore();
  }
});

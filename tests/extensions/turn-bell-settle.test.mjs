// The settle bell coalesces its rings and honours `alerts.bell.settle`.
//
// Two halves, proven by two independent cases on purpose. One asserts the window: a second
// settle inside it is the same news, not a second alert. The other asserts the off switch: with
// the setting off the settle ring never lands, however long the session runs. Dropping either
// behaviour reddens its own case, so the off switch cannot be lost while the cooldown still
// passes -- and it cannot be "fixed" by silencing the bell, because the first case requires a
// ring to land.
//
// Everything is driven through the registered `agent_settled` / `ui_prompt_start` handlers with
// an injected clock and settings, so no case waits on wall-clock time and none reads the real
// settings.json. One case does drive the real reader, against a temporary agent directory, so a
// reader wired to the wrong path cannot pass by injection alone.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const extensionPath = join(root, "extensions/turn-bell.ts");

/** The Pi SDK the extension imports `getAgentDir` from, resolved the way its siblings do. */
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

const { registerTurnBell, DEFAULT_SETTLE_WINDOW_MS, SETTLE_SETTING } = mod;

/** One extension instance behind a captured stdout and a clock the case moves by hand. */
function harness({ settings = {}, session = "session-1", sessionless = false, now = 0, mode = "tui", hasUI, withRingBell = false } = {}) {
  const handlers = new Map();
  const bells = [];
  let clock = now;
  let current = settings;
  let currentSession = sessionless ? undefined : session;
  const original = process.stdout.write;
  process.stdout.write = (text) => { bells.push(text); return true; };
  const ctx = {
    mode,
    ...(hasUI !== undefined ? { hasUI } : {}),
    ...(withRingBell ? { ui: { ringBell: () => bells.push("ringBell") } } : {}),
    get sessionManager() {
      return currentSession === undefined ? undefined : { getSessionId: () => currentSession };
    },
  };
  registerTurnBell(
    { on: (name, handler) => handlers.set(name, handler) },
    { now: () => clock, readSettings: () => current },
  );
  const at = (time) => { clock = time; };
  return {
    bells,
    at,
    handlers,
    ctx,
    setSettings: (next) => { current = next; },
    setSession: (next) => { currentSession = next; },
    /** One settle, read as the owner's own turn, at `time`. Returns the running bell count. */
    settle(time = clock) {
      clock = time;
      handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, ctx);
      return bells.length;
    },
    /** One blocking prompt, which is always the owner's move. */
    prompt(time = clock) {
      clock = time;
      handlers.get("ui_prompt_start")({ reason: "ui_prompt", kind: "confirm" }, ctx);
      return bells.length;
    },
    restore() { process.stdout.write = original; },
  };
}

/** Run `body` with the bell's stdout captured, restoring it whatever `body` does. */
function withBell(options, body) {
  const bell = harness(options);
  try {
    body(bell);
  } finally {
    bell.restore();
  }
}

// ---------------------------------------------------------------------------------------------
// The window: a second settle inside it is the same news.
// ---------------------------------------------------------------------------------------------

test("a settle inside the window is coalesced and the first ring after it lands", () => {
  withBell({ settings: {} }, (bell) => {
    assert.equal(bell.settle(0), 1, "the first settle of a burst rings");
    assert.equal(bell.settle(1_000), 1, "a second settle a second later is the same news");
    assert.equal(bell.settle(DEFAULT_SETTLE_WINDOW_MS - 1), 1, "still inside the default window");
    assert.equal(bell.settle(DEFAULT_SETTLE_WINDOW_MS), 2, "the window has passed, so it rings again");
    assert.deepEqual(bell.bells, ["\x07", "\x07"]);
  });
});

test("the window follows the last ring, not the last settle", () => {
  withBell({ settings: {} }, (bell) => {
    assert.equal(bell.settle(0), 1);
    assert.equal(bell.settle(DEFAULT_SETTLE_WINDOW_MS - 1), 1);
    // A ring at the far edge restarts the window: the settle one millisecond later is close to
    // the ring, so it coalesces even though it is far from the burst's first settle.
    assert.equal(bell.settle(DEFAULT_SETTLE_WINDOW_MS), 2);
    assert.equal(bell.settle(DEFAULT_SETTLE_WINDOW_MS + 1), 2);
    assert.equal(bell.settle(DEFAULT_SETTLE_WINDOW_MS * 2), 3);
  });
});

test("a new session opens a new window", () => {
  withBell({ settings: {} }, (bell) => {
    assert.equal(bell.settle(0), 1);
    assert.equal(bell.settle(1_000), 1, "the window is per session, so this is still the same one");
    bell.setSession("session-2");
    assert.equal(bell.settle(1_500), 2, "a resumed or forked session is not the one already rung for");
  });
});

test("a context that names no session rings every time", () => {
  // The bell must not go missing for a case the file cannot see: with no session there is no
  // window to coalesce against, so the old behaviour stands.
  withBell({ settings: {}, sessionless: true }, (bell) => {
    assert.equal(bell.settle(0), 1);
    assert.equal(bell.settle(1), 2);
  });
});

test("a window of zero disables coalescing", () => {
  withBell({ settings: { [SETTLE_SETTING]: 0 } }, (bell) => {
    assert.equal(bell.settle(0), 1);
    assert.equal(bell.settle(0), 2);
  });
});

test("a setting that is neither a number nor false falls back to the default window", () => {
  withBell({ settings: { [SETTLE_SETTING]: "off" } }, (bell) => {
    assert.equal(bell.settle(0), 1, "a typo in a hand-edited settings.json must not silence the bell");
    assert.equal(bell.settle(1_000), 1);
  });
});

// ---------------------------------------------------------------------------------------------
// The off switch: `alerts.bell.settle: false` silences the settle ring entirely.
// ---------------------------------------------------------------------------------------------

test("the setting turns the settle bell off", () => {
  withBell({ settings: { [SETTLE_SETTING]: false } }, (bell) => {
    assert.equal(bell.settle(0), 0, "the off switch silences a settle that would otherwise ring");
    assert.equal(bell.settle(DEFAULT_SETTLE_WINDOW_MS * 10), 0, "and keeps it silent well past every window");
    assert.equal(bell.settle(DEFAULT_SETTLE_WINDOW_MS * 20), 0, "with one session or many");
    bell.setSession("session-2");
    assert.equal(bell.settle(DEFAULT_SETTLE_WINDOW_MS * 30), 0);
    assert.deepEqual(bell.bells, []);
  });
});

test("the off switch does not silence a blocking prompt", () => {
  // A confirmation, selection or input is always the owner's move, and the setting names the
  // settle ring only.
  withBell({ settings: { [SETTLE_SETTING]: false } }, (bell) => {
    assert.equal(bell.prompt(0), 1);
    assert.equal(bell.prompt(1), 2, "prompts are not coalesced either");
  });
});

test("a blocking prompt is never coalesced and never starts a window", () => {
  withBell({ settings: {} }, (bell) => {
    assert.equal(bell.prompt(0), 1);
    assert.equal(bell.prompt(1), 2);
    // The prompt rang, but a settle in the same millisecond is still the first settle of its own
    // burst: the window is the settle ring's, not the bell's.
    assert.equal(bell.settle(2), 3);
    assert.equal(bell.settle(3), 3, "and the settle that follows it is coalesced");
  });
});

// ---------------------------------------------------------------------------------------------
// The real reader: a wiring that read the wrong path must not pass on injection alone.
// ---------------------------------------------------------------------------------------------

test("the default reader honours settings.json in the agent directory", () => {
  const directory = mkdtempSync(join(tmpdir(), "turn-bell-settings-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  const original = process.stdout.write;
  const handlers = new Map();
  const bells = [];
  process.env.PI_CODING_AGENT_DIR = directory;
  process.stdout.write = (text) => { bells.push(text); return true; };
  try {
    const ctx = { mode: "tui", sessionManager: { getSessionId: () => "session-1" } };
    const install = () => {
      handlers.clear();
      registerTurnBell({ on: (name, handler) => handlers.set(name, handler) });
    };
    const settle = () => handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, ctx);

    // No settings file at all: the window is on by default, so two settles in a row ring once.
    install();
    settle();
    settle();
    assert.equal(bells.length, 1, "the default window rings the first settle and coalesces the next");

    // The off switch, as the owner would actually write it. A fresh instance, so the window the
    // pair above opened cannot answer for this one.
    writeFileSync(join(directory, "settings.json"), JSON.stringify({ [SETTLE_SETTING]: false }));
    install();
    settle();
    settle();
    assert.equal(bells.length, 1, "the setting is read from the agent's own settings.json");
    assert.deepEqual(bells, ["\x07"]);
  } finally {
    process.stdout.write = original;
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// RPC mode with UI (pi-native-tui) vs headless RPC / print mode.
// ---------------------------------------------------------------------------------------------

test("rings on settle and blocking prompts in RPC mode when hasUI is true and ui.ringBell exists, never writing raw BEL to stdout", () => {
  withBell({ settings: {}, mode: "rpc", hasUI: true, withRingBell: true }, (bell) => {
    assert.equal(bell.settle(0), 1, "RPC with UI rings on settle");
    assert.equal(bell.settle(1_000), 1, "RPC settle ring still coalesces within the window");
    assert.equal(bell.settle(DEFAULT_SETTLE_WINDOW_MS), 2, "RPC settle rings again after the window");
    assert.equal(bell.prompt(DEFAULT_SETTLE_WINDOW_MS + 1), 3, "RPC with UI rings on blocking prompts");
    assert.deepEqual(bell.bells, ["ringBell", "ringBell", "ringBell"]);
  });
  withBell({ settings: {}, mode: "rpc", hasUI: true, withRingBell: false }, (bell) => {
    assert.equal(bell.settle(0), 0, "RPC without ui.ringBell does not leak raw BEL to stdout");
    assert.equal(bell.prompt(1), 0);
    assert.deepEqual(bell.bells, []);
  });
});

test("owner input during custom wake and session_start/session_shutdown reset ownerStarted", () => {
  withBell({ settings: {} }, (bell) => {
    bell.handlers.get("before_agent_start")({ messageType: "custom" }, bell.ctx);
    bell.handlers.get("input")({ source: "interactive" }, bell.ctx);
    assert.equal(bell.settle(0), 1, "owner input during custom-wake run restores bell");

    bell.handlers.get("before_agent_start")({ messageType: "custom" }, bell.ctx);
    bell.handlers.get("session_start")({}, bell.ctx);
    assert.equal(bell.settle(DEFAULT_SETTLE_WINDOW_MS), 2, "session_start resets ownerStarted after aborted custom wake");
  });
});

test("stays silent in headless RPC and print modes without UI", () => {
  for (const mode of ["rpc", "print"]) {
    withBell({ settings: {}, mode, hasUI: false }, (bell) => {
      assert.equal(bell.settle(0), 0, `${mode} without UI must not ring on settle`);
      assert.equal(bell.prompt(1), 0, `${mode} without UI must not ring on blocking prompts`);
      assert.deepEqual(bell.bells, []);
    });
  }
});

// Verify turn-bell routes terminal bells through `ctx.ui.ringBell()` when available
// (so RPC mode / pi-native-tui delivers BEL cleanly without output-guard swallowing it)
// and falls back to `process.stdout.write("\x07")` for hosts without `ringBell`.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const extensionPath = join(root, "extensions/turn-bell.ts");

function resolvePiSdk() {
  const candidates = [
    join(root, "forks/pi/packages/coding-agent"),
    process.env.PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT,
    process.env.PI_CODING_AGENT_PACKAGE_ROOT,
    join(homedir(), ".local/share/pi-fork/node_modules/@earendil-works/pi-coding-agent"),
  ].filter((candidate) => typeof candidate === "string" && candidate.length > 0);
  const withDist = candidates.find((candidate) => existsSync(join(candidate, "dist/index.js")));
  if (withDist) return pathToFileURL(join(withDist, "dist/index.js")).href;
  return pathToFileURL(
    join(execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(), "@earendil-works/pi-coding-agent/dist/index.js"),
  ).href;
}

const stripped = stripTypeScriptTypes(readFileSync(extensionPath, "utf8"), { mode: "strip" }).replaceAll(
  '"@earendil-works/pi-coding-agent"',
  JSON.stringify(resolvePiSdk()),
);
const mod = await import(`data:text/javascript;base64,${Buffer.from(stripped).toString("base64")}`);
const { registerTurnBell, DEFAULT_SETTLE_WINDOW_MS } = mod;

function withTurnBell({ mode = "rpc", hasUI = true, ui, settings = {} } = {}, body) {
  const handlers = new Map();
  const stdoutWrites = [];
  let clock = 0;
  const originalWrite = process.stdout.write;
  process.stdout.write = (chunk) => {
    stdoutWrites.push(String(chunk));
    return true;
  };
  const ctx = {
    mode,
    hasUI,
    ...(ui !== undefined ? { ui } : {}),
    sessionManager: { getSessionId: () => "session-bell" },
  };
  registerTurnBell(
    { on: (name, handler) => handlers.set(name, handler) },
    { now: () => clock, readSettings: () => settings },
  );
  try {
    body({
      stdoutWrites,
      settle(time = clock) {
        clock = time;
        handlers.get("agent_settled")({ type: "agent_settled", aborted: false }, ctx);
      },
      prompt(time = clock) {
        clock = time;
        handlers.get("ui_prompt_start")({ reason: "ui_prompt", kind: "confirm" }, ctx);
      },
    });
  } finally {
    process.stdout.write = originalWrite;
  }
}

test("calls ctx.ui.ringBell() instead of process.stdout.write when available in RPC mode", () => {
  let uiBellCalls = 0;
  withTurnBell(
    {
      mode: "rpc",
      hasUI: true,
      ui: {
        ringBell: () => {
          uiBellCalls += 1;
        },
      },
    },
    ({ stdoutWrites, settle, prompt }) => {
      settle(0);
      assert.equal(uiBellCalls, 1, "agent_settled uses ctx.ui.ringBell()");
      assert.deepEqual(stdoutWrites, [], "must not write raw BEL to guarded stdout when ringBell exists");

      // Still coalesces within the settle window.
      settle(1_000);
      assert.equal(uiBellCalls, 1, "settle window coalesces ringBell() calls");

      // Rings again after window expires.
      settle(DEFAULT_SETTLE_WINDOW_MS);
      assert.equal(uiBellCalls, 2);

      // Blocking prompts also use ctx.ui.ringBell().
      prompt(DEFAULT_SETTLE_WINDOW_MS + 1);
      assert.equal(uiBellCalls, 3);
      assert.deepEqual(stdoutWrites, []);
    },
  );
});

test("calls ctx.ui.ringBell() in interactive TUI mode when available", () => {
  let uiBellCalls = 0;
  withTurnBell(
    {
      mode: "tui",
      hasUI: true,
      ui: {
        ringBell: () => {
          uiBellCalls += 1;
        },
      },
    },
    ({ stdoutWrites, settle, prompt }) => {
      settle(0);
      prompt(1);
      assert.equal(uiBellCalls, 2);
      assert.deepEqual(stdoutWrites, []);
    },
  );
});

test("falls back to process.stdout.write('\\x07') in interactive mode when ctx.ui or ctx.ui.ringBell is absent", () => {
  for (const ui of [undefined, {}]) {
    withTurnBell({ mode: "interactive", hasUI: true, ui }, ({ stdoutWrites, settle, prompt }) => {
      settle(0);
      prompt(1);
      assert.deepEqual(stdoutWrites, ["\x07", "\x07"]);
    });
  }
});

test("stays silent in headless RPC and print modes even if ctx.ui.ringBell is present", () => {
  for (const mode of ["rpc", "print"]) {
    let uiBellCalls = 0;
    withTurnBell(
      {
        mode,
        hasUI: false,
        ui: {
          ringBell: () => {
            uiBellCalls += 1;
          },
        },
      },
      ({ stdoutWrites, settle, prompt }) => {
        settle(0);
        prompt(1);
        assert.equal(uiBellCalls, 0, `${mode} without UI must not call ringBell()`);
        assert.deepEqual(stdoutWrites, [], `${mode} without UI must not write to stdout`);
      },
    );
  }
});

test("a throwing ctx.ui.ringBell() is swallowed and does not start the settle window", () => {
  let attempts = 0;
  withTurnBell(
    {
      mode: "rpc",
      hasUI: true,
      ui: {
        ringBell: () => {
          attempts += 1;
          if (attempts === 1) throw new Error("transient failure");
        },
      },
    },
    ({ stdoutWrites, settle }) => {
      settle(0);
      assert.equal(attempts, 1);
      // Because the first ring threw (failed), the settle window did not start; the next settle retries.
      settle(100);
      assert.equal(attempts, 2);
      assert.deepEqual(stdoutWrites, []);
    },
  );
});

test("real rpc-mode with real extensions/turn-bell.ts emits ring_bell over stdout and never leaks BEL to stderr", async () => {
  const distCliPath = join(root, "forks/pi/packages/coding-agent/dist/cli.js");
  const srcCliPath = join(root, "forks/pi/packages/coding-agent/src/cli.ts");
  const cliPath = existsSync(distCliPath) ? distCliPath : srcCliPath;
  assert.ok(existsSync(cliPath), `expected Pi CLI at ${distCliPath} or ${srcCliPath}`);

  const tempDir = mkdtempSync(join(tmpdir(), "turn-bell-rpc-e2e-"));
  const agentDir = join(tempDir, "agent");
  const triggerExtPath = join(tempDir, "trigger-prompt.mjs");
  writeFileSync(
    triggerExtPath,
    `export default function triggerPrompt(pi) {
  pi.registerCommand("trigger-bell-prompt", {
    description: "Trigger a blocking UI confirm to exercise turn-bell ui_prompt_start",
    handler: async (_args, ctx) => {
      await ctx.ui.confirm("Bell Check", "Confirm?");
    },
  });
}
`,
  );

  const sdkResolverUrl = pathToFileURL(join(root, "tests/helpers/pi-sdk-resolver.mjs")).href;
  const child = spawn(
    process.execPath,
    [
      cliPath,
      "--mode",
      "rpc",
      "--no-session",
      "--no-extensions",
      "-e",
      extensionPath,
      "-e",
      triggerExtPath,
    ],
    {
      cwd: tempDir,
      env: {
        ...process.env,
        NODE_OPTIONS: `--import ${sdkResolverUrl}`,
        PI_CODING_AGENT_DIR: agentDir,
        PI_OFFLINE: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );

  let stdoutBuf = "";
  let stderrText = "";
  const frames = [];
  const waiters = [];
  const wake = () => {
    for (const fn of waiters.splice(0)) fn();
  };

  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk.toString("utf8");
    const lines = stdoutBuf.split("\n");
    stdoutBuf = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      frames.push(JSON.parse(trimmed));
    }
    wake();
  });
  child.stderr.on("data", (chunk) => {
    stderrText += chunk.toString("utf8");
  });

  const waitForFrame = (predicate, timeoutMs = 120_000) =>
    new Promise((resolve, reject) => {
      const existing = frames.find(predicate);
      if (existing) return resolve(existing);
      const timer = setTimeout(() => {
        reject(new Error(`timed out waiting for RPC frame; frames=${JSON.stringify(frames)} stderr=${JSON.stringify(stderrText)}`));
      }, timeoutMs);
      const check = () => {
        const match = frames.find(predicate);
        if (match) {
          clearTimeout(timer);
          resolve(match);
        } else {
          waiters.push(check);
        }
      };
      waiters.push(check);
    });

  try {
    // Trigger /trigger-bell-prompt which opens ctx.ui.confirm() -> ui_prompt_start -> turn-bell -> ctx.ui.ringBell().
    child.stdin.write(JSON.stringify({ id: "p1", type: "prompt", message: "/trigger-bell-prompt" }) + "\n");

    const bellFrame = await waitForFrame(
      (f) => f.type === "extension_ui_request" && f.method === "ring_bell",
    );
    assert.equal(bellFrame.type, "extension_ui_request");
    assert.equal(bellFrame.method, "ring_bell");
    assert.equal(typeof bellFrame.id, "string");

    const confirmFrame = await waitForFrame(
      (f) => f.type === "extension_ui_request" && f.method === "confirm" && f.title === "Bell Check",
    );
    // Cancel the confirm so the RPC child can shut down cleanly.
    child.stdin.write(JSON.stringify({ type: "extension_ui_response", id: confirmFrame.id, cancelled: true }) + "\n");
    await waitForFrame((f) => f.type === "response" && f.id === "p1" && f.success === true);

    assert.equal(
      stderrText.includes("\x07"),
      false,
      `expected zero BEL bytes redirected to stderr by output-guard, got stderr=${JSON.stringify(stderrText)}`,
    );
  } finally {
    child.stdin.end();
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
    rmSync(tempDir, { recursive: true, force: true });
  }
});

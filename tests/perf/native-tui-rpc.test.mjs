// Architecture and invariants: docs/reference/interactive-frame-budget.md
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { evaluateFrameBudget } from "./budgets.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const NATIVE_TUI_SRC_DIR = join(REPO_ROOT, "yolo-packs", "pi-native-tui", "src");
const NATIVE_TUI_BIN = join(NATIVE_TUI_SRC_DIR, "pi-native-tui-go");

function ensureNativeTuiBinary() {
  if (existsSync(NATIVE_TUI_BIN)) return NATIVE_TUI_BIN;
  execFileSync("go", ["build", "-trimpath", "-o", "./pi-native-tui-go", "./cmd/pi-native-tui"], {
    cwd: NATIVE_TUI_SRC_DIR,
    env: { ...process.env, CGO_ENABLED: "0" },
    stdio: "pipe",
  });
  return NATIVE_TUI_BIN;
}

function createScratchDir() {
  const durableDir = process.env.YOLO_DURABLE_DIR?.trim();
  const base = durableDir ? join(durableDir, "perf-native-tui") : tmpdir();
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, "native-tui-rpc-"));
}

function buildFakeRpcPeerSource() {
  return `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const summaryPath = process.env.PI_RPC_PEER_SUMMARY;
const sab = new SharedArrayBuffer(4);
const view = new Int32Array(sab);

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function uiReq(method, extra = {}) {
  send({ type: "extension_ui_request", id: method + "-" + Math.random().toString(36).slice(2, 8), method, ...extra });
}

const summary = {
  viewportCapabilities: null,
  freezes: [],
  completed: false,
};

let resolveHandshake;
const handshakeReady = new Promise((resolve) => {
  resolveHandshake = resolve;
});

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  try {
    const msg = JSON.parse(line);
    if (msg.type === "ui_attach") {
      // Reply as a legacy pre-ui_attach server so pi-native-tui falls back to
      // viewport_resize immediately instead of waiting for the 5s ui_attach timeout.
      send({
        type: "response",
        id: msg.id,
        command: "ui_attach",
        success: false,
        error: "unknown command: ui_attach",
      });
    } else if (msg.type === "viewport_resize" && msg.capabilities) {
      summary.viewportCapabilities = msg.capabilities;
      resolveHandshake();
    }
  } catch {
    // ignore malformed lines
  }
});

async function runScenario() {
  // Wait for the startup viewport_resize handshake before emitting the workload
  // so slower runners never finish and write the summary before capabilities arrive.
  await Promise.race([
    handshakeReady,
    new Promise((r) => setTimeout(r, 5000)),
  ]);

  // Emit a 60-line transcript so scrollback > viewport height for !followEnd testing.
  send({ type: "agent_start" });
  for (let i = 0; i < 60; i++) {
    send({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: \`Transcript line \${i + 1}: deterministic streaming payload.\\n\` },
    });
  }
  send({ type: "agent_end" });

  uiReq("setFooter", { lines: ["branch main | 0 tokens | native-tui-rpc"] });

  // Inject 4x250ms synchronous Atomics.wait freezes on the Node thread while driving widget updates and overlays.
  for (let freezeIdx = 0; freezeIdx < 4; freezeIdx++) {
    for (let w = 0; w < 5; w++) {
      const idx = freezeIdx * 5 + w + 1;
      uiReq("setWidget", {
        widgetId: \`subagent-\${idx}\`,
        lines: [\`agent-\${idx}: running step \${freezeIdx + 1}\`],
        placement: "aboveEditor",
      });
    }
    if (freezeIdx === 1) {
      uiReq("custom_overlay_open", {
        overlayId: "ov-1",
        lines: ["Remote Overlay", "Press Escape or wait"],
      });
      await new Promise((r) => setTimeout(r, 40));
      uiReq("custom_overlay_close", { overlayId: "ov-1" });
    }

    const startMs = Date.now();
    Atomics.wait(view, 0, 0, 250);
    const endMs = Date.now();
    summary.freezes.push({ startMs, endMs });
    await new Promise((r) => setTimeout(r, 40));
  }

  summary.completed = true;
  if (summaryPath) {
    writeFileSync(summaryPath, JSON.stringify(summary), "utf8");
  }
}

runScenario().catch((err) => {
  console.error(err);
  process.exit(1);
});
`;
}

test("native TUI over Pi RPC sustains 60 FPS and zero scroll drift under 4x250ms Node freezes", async () => {
  const binPath = ensureNativeTuiBinary();
  const scratchDir = createScratchDir();
  const perfLogPath = join(scratchDir, "native-tui-perf.jsonl");
  const peerScriptPath = join(scratchDir, "fake-pi-rpc.mjs");
  const peerSummaryPath = join(scratchDir, "peer-summary.json");

  writeFileSync(peerScriptPath, buildFakeRpcPeerSource(), "utf8");
  chmodSync(peerScriptPath, 0o755);

  try {
    const child = spawn(binPath, [], {
      env: {
        ...process.env,
        PI_BIN: peerScriptPath,
        PI_NATIVE_TUI_PERF_LOG: perfLogPath,
        PI_RPC_PEER_SUMMARY: peerSummaryPath,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks = [];
    let stderrText = "";
    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => {
      stderrText += chunk.toString("utf8");
    });

    // Wait briefly for initial transcript render, then scroll up (!followEnd) via PageUp.
    await new Promise((r) => setTimeout(r, 150));
    child.stdin.write("\x1b[5~");

    // Drive 60 Hz keystrokes (~16ms) until the Node peer finishes all 4x250ms freezes (or timeout).
    const keyTimer = setInterval(() => {
      if (!child.stdin.destroyed) {
        child.stdin.write("x");
      }
    }, 16);

    const deadline = Date.now() + 15_000;
    while (!existsSync(peerSummaryPath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    // Let one final 60 Hz tick flush after the peer finishes.
    await new Promise((r) => setTimeout(r, 60));
    clearInterval(keyTimer);

    const exitPromise = new Promise((resolveExit, rejectExit) => {
      const killTimer = setTimeout(() => {
        child.kill("SIGTERM");
        rejectExit(new Error(`pi-native-tui-go did not exit on stdin EOF; stderr=${stderrText}`));
      }, 5_000);
      child.once("exit", (code, signal) => {
        clearTimeout(killTimer);
        resolveExit({ code, signal });
      });
    });

    child.stdin.end();
    const { code, signal } = await exitPromise;
    assert.equal(code, 0, `expected exit 0, got code=${code} signal=${signal} stderr=${stderrText}`);

    assert.equal(existsSync(peerSummaryPath), true, "fake Pi RPC peer did not complete");
    const peerSummary = JSON.parse(readFileSync(peerSummaryPath, "utf8"));
    assert.equal(peerSummary.completed, true);
    assert.deepEqual(peerSummary.viewportCapabilities, { components: true, overlays: true, semantic: true });
    assert.equal(peerSummary.freezes.length, 4);

    assert.equal(existsSync(perfLogPath), true, "PI_NATIVE_TUI_PERF_LOG was not written");
    const perfLines = readFileSync(perfLogPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));

    const frameTimings = perfLines.map((entry) => entry.frameMs);
    assert.ok(frameTimings.length >= 10, `expected >= 10 UI frames, got ${frameTimings.length}`);

    const verdict = evaluateFrameBudget(frameTimings);
    console.log(`native-tui-rpc verdict: frames=${frameTimings.length} ${JSON.stringify(verdict)}`);
    assert.equal(
      verdict.status,
      "60fps-pass",
      `expected 60fps-pass, got ${JSON.stringify(verdict)}`,
    );
    assert.equal(verdict.jankCount, 0);
    assert.equal(verdict.stallCount, 0);

    // Prove UI frames continued rendering *during* the 4x250ms Node freezes.
    let framesDuringFreezes = 0;
    for (const freeze of peerSummary.freezes) {
      for (const entry of perfLines) {
        if (entry.ts >= freeze.startMs && entry.ts <= freeze.endMs) {
          framesDuringFreezes++;
        }
      }
    }
    assert.ok(
      framesDuringFreezes >= 5,
      `expected >= 5 UI frames rendered inside Node freeze windows, got ${framesDuringFreezes}`,
    );

    const stdoutText = Buffer.concat(stdoutChunks).toString("utf8");
    assert.equal(stdoutText.includes("\x1b[3J"), false, "native TUI must never emit \\x1b[3J");
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
});

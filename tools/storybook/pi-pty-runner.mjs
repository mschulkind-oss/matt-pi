#!/usr/bin/env node
/**
 * Original Pi (TS) full-screen PTY capture for side-by-side before/after.
 *
 * Launches the Original Pi interactive CLI in a real pseudo-terminal against
 * deterministic session fixtures, drives the core full-screen scenarios, and
 * writes one `Frame` per capture point to tools/storybook/pi-pty-frames.json.
 * Frame ids match the pi-native-tui PTY scenario ids (tools/storybook/pty-frames.json)
 * where a scenario is the same, so the hub can pair the two cell by cell.
 *
 * Scenarios:
 *   01-startup-empty            fresh empty session
 *   05-rich-transcript-all      resumed rich transcript (tool call + results)
 *   06-expanded-tools-and-diff  Ctrl+O expands tool output
 *   06b-ctrl-o-repressed        Ctrl+O pressed again (this build keeps the expansion)
 *   03-model-picker-search      /model picker with the same search text as native
 *   04-resume-picker            /resume picker over the fixture sessions
 *
 * Usage:
 *   node tools/storybook/pi-pty-runner.mjs [--out <file>] [--bin <cli.js>] [--cols 120] [--rows 36]
 *
 * The Original Pi CLI is resolved from, in order: --bin, $PI_FORK_CLI, the built
 * forks/pi coding-agent (dist/bundle/cli.js), then the local Pi fork install
 * ($HOME/.local/share/pi-fork/node_modules/@earendil-works/pi-coding-agent).
 * Requires python3 (PTY driver), the same as tools/native-tui-qa.mjs.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { VTScreen } from "./vt-screen.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
export const DEFAULT_OUT = path.join(__dirname, "pi-pty-frames.json");

const FORK_CLI_CANDIDATES = [
	path.join(REPO_ROOT, "forks/pi/packages/coding-agent/dist/bundle/cli.js"),
	path.join(os.homedir(), ".local/share/pi-fork/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"),
];

export function resolveOriginalPiCli({ bin = "", env = process.env, candidates = FORK_CLI_CANDIDATES } = {}) {
	const found = [bin, env.PI_FORK_CLI, ...candidates].filter(Boolean).find((p) => fs.existsSync(p));
	if (!found) throw new Error("Original Pi CLI not found; pass --bin or set PI_FORK_CLI");
	return path.resolve(found);
}

/** Session header + entries in the Original Pi session format (v3). */
export function richSessionLines(cwd) {
	const ts = (n) => new Date(Date.UTC(2026, 11, 17, 10, 0, n)).toISOString();
	const user = (id, parentId, n, text) => ({
		type: "message", id, parentId, timestamp: ts(n),
		message: { role: "user", content: text, timestamp: Date.UTC(2026, 11, 17, 10, 0, n) },
	});
	const usage = { input: 1200, output: 180, cacheRead: 0, cacheWrite: 0, totalTokens: 1380, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	const assistant = (id, parentId, n, content, stopReason = "stop") => ({
		type: "message", id, parentId, timestamp: ts(n),
		message: {
			role: "assistant", content, api: "anthropic-messages", provider: "anthropic",
			model: "claude-sonnet-4-6", usage, stopReason, timestamp: Date.UTC(2026, 11, 17, 10, 0, n),
		},
	});
	const toolResult = (id, parentId, n, toolCallId, text) => ({
		type: "message", id, parentId, timestamp: ts(n),
		message: {
			role: "toolResult", toolCallId, toolName: "read",
			content: [{ type: "text", text }], isError: false, timestamp: Date.UTC(2026, 11, 17, 10, 0, n),
		},
	});
	return [
		JSON.stringify({ type: "session", version: 3, id: "pi-pty-rich", timestamp: ts(0), cwd }),
		JSON.stringify({ type: "session_info", id: "pi-pty-info", parentId: null, timestamp: ts(0), name: "Visual Parity Storybook Session" }),
		JSON.stringify(user("u1", null, 1, "Summarize src/index.ts for the storybook")),
		JSON.stringify(assistant("a1", "u1", 2, [
			{ type: "text", text: "I'll read the entry point first." },
			{ type: "toolCall", id: "call-read-1", name: "read", arguments: { path: "src/index.ts" } },
		], "toolUse")),
		JSON.stringify(toolResult("t1", "a1", 3, "call-read-1", "export function main(argv) {\n  return run(argv);\n}")),
		JSON.stringify(assistant("a2", "t1", 4, [
			{ type: "text", text: "`main` forwards argv to `run`; the storybook reads it as the rich transcript fixture." },
		])),
		JSON.stringify(user("u2", "a2", 5, "typing check ok")),
	].join("\n") + "\n";
}

/** The `--session` fixture path and the sessions dir slug the /resume picker scans. */
function writeFixtures(root, cwd) {
	const agentDir = path.join(root, "agent");
	const sessDir = path.join(agentDir, "sessions", `--${cwd.replace(/^\/+|\/+$/g, "").replace(/[\\/]/g, "-")}--`);
	fs.mkdirSync(sessDir, { recursive: true });
	const richPath = path.join(sessDir, "2026-12-17T10-00-00Z_pi-pty-rich.jsonl");
	fs.writeFileSync(richPath, richSessionLines(cwd));
	fs.writeFileSync(
		path.join(sessDir, "2026-12-16T09-00-00Z_pi-pty-older.jsonl"),
		[
			JSON.stringify({ type: "session", version: 3, id: "pi-pty-older", timestamp: "2026-12-16T09:00:00Z", cwd }),
			JSON.stringify({ type: "session_info", id: "pi-pty-older-info", parentId: null, timestamp: "2026-12-16T09:00:00Z", name: "Scroll Stability Investigation" }),
		].join("\n") + "\n",
	);
	return { agentDir, richPath };
}

/** Scenario groups: each runs one Original Pi process, so launch args differ per group. */
export function scenarioGroups({ richPath }) {
	return [
		{
			args: ["--no-session"],
			steps: [
				{ name: "01-startup-empty", send: "", wait: 3.0 },
			],
		},
		{
			args: ["--session", richPath],
			steps: [
				{ name: "05-rich-transcript-all", send: "", wait: 3.0 },
				{ name: "06-expanded-tools-and-diff", send: "\x0f", wait: 1.0 },
				{ name: null, send: "", wait: 1.5, capture: false },
				{ name: "06b-ctrl-o-repressed", send: "\x0f", wait: 2.0 },
			],
		},
		{
			args: ["--no-session"],
			steps: [
				{ name: null, send: "", wait: 2.5, capture: false },
				{ name: "03-model-picker-search", send: "/model\r", wait: 1.5 },
				{ name: null, send: "cop son", wait: 1.0, capture: false },
				{ name: null, send: "\x1b", wait: 0.6, capture: false },
				{ name: null, send: "\x1b", wait: 0.6, capture: false },
				{ name: "04-resume-picker", send: "/resume\r", wait: 1.5 },
			],
		},
	];
}

const PY_DRIVER = `
import fcntl, json, os, pty, select, struct, subprocess, sys, termios, time

bin_path, agent_dir, work_dir, cols, rows, spec_json, args_json = sys.argv[1:]
cols, rows = int(cols), int(rows)
spec = json.loads(spec_json)
extra_args = json.loads(args_json)

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

env = os.environ.copy()
env.update({
    "PI_CODING_AGENT_DIR": agent_dir,
    "TERM": "xterm-256color",
    "COLORTERM": "truecolor",
})

proc = subprocess.Popen(
    ["node", bin_path, "--agent-dir", agent_dir, "--no-extensions", "--no-mcp", "--no-context-files",
     "--no-skills", "--no-prompt-templates", "--no-themes", "--approve"] + extra_args,
    stdin=slave, stdout=slave, stderr=slave, cwd=work_dir, env=env, close_fds=True,
)
os.close(slave)

def drain(wait_s):
    end = time.monotonic() + wait_s
    chunks = []
    while time.monotonic() < end:
        rem = max(0.01, end - time.monotonic())
        r, _, _ = select.select([master], [], [], min(0.04, rem))
        if r:
            try:
                data = os.read(master, 65536)
                if not data:
                    break
                chunks.append(data)
            except OSError:
                break
    return b"".join(chunks).decode("utf-8", errors="replace")

results = []
for item in spec:
    if item.get("send"):
        os.write(master, item["send"].encode("utf-8"))
    out = drain(item.get("wait", 0.5))
    results.append({"name": item.get("name") if item.get("capture", True) else None, "output": out})

try:
    os.write(master, b"\\x03\\x03")
except OSError:
    pass
time.sleep(0.12)
proc.terminate()
try:
    proc.wait(timeout=2)
except subprocess.TimeoutExpired:
    proc.kill()
os.close(master)
print(json.dumps(results))
`;

function runGroup({ bin, agentDir, workDir, cols, rows, group }) {
	const res = spawnSync(
		"python3",
		["-c", PY_DRIVER, bin, agentDir, workDir, String(cols), String(rows), JSON.stringify(group.steps), JSON.stringify(group.args)],
		{ encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 120_000 },
	);
	if (res.status !== 0) throw new Error(`PTY driver failed (exit ${res.status}): ${res.stderr}`);
	return JSON.parse(res.stdout);
}

/** Serializable Frame with trailing blank cells trimmed, matching native-tui-qa's emitted shape. */
export function compactFrame(frame, extra) {
	const isBlank = (c) => c.ch === " " && !c.bg && !c.underline;
	return {
		id: frame.id,
		title: frame.title,
		surface: "original-pi",
		width: frame.width,
		height: frame.height,
		...extra,
		rows: frame.rows.map((row) => {
			const cells = [...row.cells];
			while (cells.length > 0 && isBlank(cells[cells.length - 1])) cells.pop();
			return { cells };
		}),
	};
}

/** Runs every scenario group and returns Frame objects in capture order. */
export function capturePiFrames({ bin, cols = 120, rows = 36 } = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pty-"));
	try {
		const workDir = path.join(root, "workspace");
		fs.mkdirSync(workDir, { recursive: true });
		const { agentDir, richPath } = writeFixtures(root, workDir);
		const frames = [];
		for (const group of scenarioGroups({ richPath })) {
			const raw = runGroup({ bin, agentDir, workDir, cols, rows, group });
			const vt = new VTScreen(cols, rows);
			for (const step of raw) {
				vt.feed(step.output);
				if (!step.name) continue;
				const frame = vt.toFrame(step.name, `${step.name} (${cols}x${rows} Original Pi)`);
				frames.push(compactFrame(frame, { theme: "dark" }));
			}
		}
		return frames;
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

function parseArgs(argv) {
	const opts = { out: DEFAULT_OUT, bin: "", cols: 120, rows: 36 };
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--out" && argv[i + 1]) opts.out = path.resolve(argv[++i]);
		else if (argv[i] === "--bin" && argv[i + 1]) opts.bin = path.resolve(argv[++i]);
		else if (argv[i] === "--cols" && argv[i + 1]) opts.cols = Number(argv[++i]);
		else if (argv[i] === "--rows" && argv[i + 1]) opts.rows = Number(argv[++i]);
	}
	return opts;
}

const isCli = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isCli) {
	const opts = parseArgs(process.argv.slice(2));
	const bin = resolveOriginalPiCli({ bin: opts.bin });
	const frames = capturePiFrames({ bin, cols: opts.cols, rows: opts.rows });
	fs.mkdirSync(path.dirname(opts.out), { recursive: true });
	fs.writeFileSync(opts.out, JSON.stringify(frames) + "\n");
	console.log(`pi-pty-runner wrote ${frames.length} Original Pi frames to ${opts.out}`);
}

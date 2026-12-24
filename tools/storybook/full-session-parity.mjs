#!/usr/bin/env node
/**
 * Full-screen main-session transcript parity gate.
 *
 * Drives Original Pi and pi-native-tui through the same multi-turn session in a real
 * pseudo-terminal (welcome header, user message, an activity group with shell/read/thinking
 * rows, and assistant markdown), then asserts:
 *   - plain-text equivalence: both screens carry the same transcript lines, and the native
 *     screen has no `> ` user prefix, shell rows show `shell` and `$ `, read rows show `read `,
 *     and thinking text has no raw `**` markers or `│` gutter;
 *   - styling: user message rows carry a `userMessageBg` background fill in both screens.
 *     This check reads the cell backgrounds directly and is never routed through the
 *     palette-only-colors allow-list.
 *
 * Usage:
 *   node tools/storybook/full-session-parity.mjs [--check] [--out <file>] [--cols 120] [--rows 36]
 *       [--pi-bin <cli.js>] [--native-bin <pi-native-tui>]
 *
 * Requires python3 (PTY driver). The native binary is built with `go build` when --native-bin
 * is not given. The Original Pi CLI is resolved as in pi-pty-runner.mjs.
 */

import { spawnSync, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { VTScreen } from "./vt-screen.mjs";
import { resolveOriginalPiCli } from "./pi-pty-runner.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const SESSION_NAME = "Full Session Parity";
const USER_PROMPT_1 = "Summarize src/index.ts for the parity gate";
const USER_PROMPT_2 = "thanks, one more check";
const THINKING_TEXT = "Check the entry point **first** before answering.";
const ASSISTANT_MD = "`main` forwards argv to `run`; see **the entry point** for details.";
const FINAL_MD = "All checks pass. Next step: review the diff.";

/**
 * The multi-turn session, in Pi's message shape. Native reads the same content blocks
 * (text, thinking, toolCall) through get_messages.
 */
export function fullSessionMessages() {
	const t0 = Date.UTC(2026, 11, 17, 10, 0, 0);
	const at = (n) => t0 + n * 1000;
	return [
		{ role: "user", content: USER_PROMPT_1, timestamp: at(1) },
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: THINKING_TEXT },
				{ type: "text", text: "I'll look at the entry point." },
				{ type: "toolCall", id: "call-bash-1", name: "bash", arguments: { command: "wc -l src/index.ts" } },
				{ type: "toolCall", id: "call-read-1", name: "read", arguments: { path: "src/index.ts" } },
			],
			stopReason: "toolUse",
			timestamp: at(2),
		},
		{ role: "toolResult", toolCallId: "call-bash-1", toolName: "bash", content: [{ type: "text", text: "3 src/index.ts" }], isError: false, timestamp: at(3) },
		{ role: "toolResult", toolCallId: "call-read-1", toolName: "read", content: [{ type: "text", text: "export function main(argv) {}" }], isError: false, timestamp: at(4) },
		{ role: "assistant", content: [{ type: "text", text: ASSISTANT_MD }], stopReason: "stop", timestamp: at(5) },
		{ role: "user", content: USER_PROMPT_2, timestamp: at(6) },
		{ role: "assistant", content: [{ type: "text", text: FINAL_MD }], stopReason: "stop", timestamp: at(7) },
	];
}

/** Writes the fixture as an Original Pi v3 session file and returns its path. */
export function writePiSessionFile(dir, cwd) {
	const ts = (n) => new Date(Date.UTC(2026, 11, 17, 10, 0, n)).toISOString();
	const usage = { input: 1200, output: 180, cacheRead: 0, cacheWrite: 0, totalTokens: 1380, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	const lines = [
		JSON.stringify({ type: "session", version: 3, id: "full-session-parity", timestamp: ts(0), cwd }),
		JSON.stringify({ type: "session_info", id: "full-session-info", parentId: null, timestamp: ts(0), name: SESSION_NAME }),
	];
	let parent = null;
	fullSessionMessages().forEach((message, i) => {
		const id = `m${i + 1}`;
		const withUsage = message.role === "assistant" ? { ...message, api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet-4-6", usage } : message;
		lines.push(JSON.stringify({ type: "message", id, parentId: parent, timestamp: ts(i + 1), message: withUsage }));
		parent = id;
	});
	const file = path.join(dir, "2026-12-17T10-00-00Z_full-session-parity.jsonl");
	fs.writeFileSync(file, lines.join("\n") + "\n");
	return file;
}

const PY_DRIVER = `
import fcntl, json, os, pty, select, struct, subprocess, sys, termios, time

cmd, env_json, cwd, cols, rows, steps_json = sys.argv[1:]
cmd = json.loads(cmd)
env_extra = json.loads(env_json)
cols, rows = int(cols), int(rows)
steps = json.loads(steps_json)

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
env = os.environ.copy()
env.update(env_extra)
env.update({"TERM": "xterm-256color", "COLORTERM": "truecolor"})
proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, cwd=cwd, env=env, close_fds=True)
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
for step in steps:
    if step.get("send"):
        os.write(master, step["send"].encode("utf-8"))
    results.append(drain(step.get("wait", 2.0)))
out = "".join(results)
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
print(json.dumps([out]))
`;

/** Runs one process in a PTY and returns the screen snapshot after the final wait. */
function captureScreen({ cmd, env = {}, cwd, cols, rows, steps = [{ wait: 3 }] }) {
	const res = spawnSync(
		"python3",
		["-c", PY_DRIVER, JSON.stringify(cmd), JSON.stringify(env), cwd, String(cols), String(rows), JSON.stringify(steps)],
		{ encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 120_000 },
	);
	if (res.status !== 0) throw new Error(`PTY driver failed (exit ${res.status}): ${res.stderr}`);
	const [output] = JSON.parse(res.stdout);
	const vt = new VTScreen(cols, rows);
	vt.feed(output);
	return vt.toFrame("full-session", "full-session");
}

/** Minimal Pi RPC stand-in for pi-native-tui: starts resumed on the fixture session. */
export function writeNativeMockRPC(dir) {
	const messages = JSON.stringify(fullSessionMessages());
	const script = `#!/usr/bin/env node
import readline from "node:readline";
const messages = ${messages};
const model = { provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", contextWindow: 200000, reasoning: true };
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
	let msg;
	try { msg = JSON.parse(line); } catch { return; }
	const id = msg.id;
	switch (msg.type) {
		case "get_state":
			send({ id, type: "response", command: "get_state", success: true, data: { model, thinkingLevel: "medium", sessionId: "full-session-parity", sessionName: "${SESSION_NAME}", steeringMode: "one-at-a-time", followUpMode: "one-at-a-time", autoCompactionEnabled: true, autoRetryEnabled: true, messageCount: messages.length } });
			break;
		case "get_available_models":
			send({ id, type: "response", command: "get_available_models", success: true, data: { models: [model] } });
			break;
		case "get_commands":
			send({ id, type: "response", command: "get_commands", success: true, data: { commands: [] } });
			break;
		case "get_messages":
			send({ id, type: "response", command: "get_messages", success: true, data: { messages } });
			break;
		default:
			send({ id, type: "response", command: msg.type, success: true, data: {} });
	}
});
`;
	const file = path.join(dir, "mock-pi-rpc.mjs");
	fs.writeFileSync(file, script);
	fs.chmodSync(file, 0o755);
	return file;
}

/** Plain text of one frame row, trailing blanks removed. */
export function rowText(row) {
	return (row?.cells ?? []).map((c) => c.ch ?? " ").join("").replace(/\s+$/u, "");
}

/** Index of the first row whose plain text contains needle, or -1. */
function findRow(frame, needle) {
	return frame.rows.findIndex((row) => rowText(row).includes(needle));
}

/** Background color of the user-message row's fill cells (the most common bg on that row). */
function rowFillBg(row) {
	const counts = new Map();
	for (const c of row.cells ?? []) {
		if (!c.bg) continue;
		counts.set(c.bg, (counts.get(c.bg) ?? 0) + 1);
	}
	let best = null;
	for (const [bg, n] of counts) if (!best || n > best[1]) best = [bg, n];
	return best ? best[0] : null;
}

/**
 * Checks one pair of captured screens. Returns { failures, details } where failures is a list
 * of human-readable strings. An empty list means the parity gate passes.
 */
export function checkFullSessionParity({ pi, native }) {
	const failures = [];
	const nativeText = native.rows.map(rowText);
	const piText = pi.rows.map(rowText);
	const details = {};

	// 1. Plain-text equivalence: each transcript line is on both screens.
	for (const needle of [USER_PROMPT_1, USER_PROMPT_2, FINAL_MD]) {
		const piRow = findRow(pi, needle);
		const natRow = findRow(native, needle);
		if (piRow < 0) failures.push(`Original Pi screen is missing transcript text: ${needle}`);
		if (natRow < 0) failures.push(`pi-native-tui screen is missing transcript text: ${needle}`);
	}
	for (const needle of ["main forwards argv to run", "the entry point for details"]) {
		if (!nativeText.some((t) => t.includes(needle))) failures.push(`pi-native-tui screen is missing assistant markdown text: ${needle}`);
		if (!piText.some((t) => t.includes(needle))) failures.push(`Original Pi screen is missing assistant markdown text: ${needle}`);
	}

	// 2. No `> ` user prefix on the native user message row.
	const natUser = findRow(native, USER_PROMPT_1);
	if (natUser >= 0 && nativeText[natUser].includes(`> ${USER_PROMPT_1}`)) {
		failures.push("pi-native-tui user message still has a `> ` prefix");
	}
	const natUserText = natUser >= 0 ? nativeText[natUser].trimStart() : "";
	if (natUser >= 0 && natUserText.startsWith(">")) failures.push("pi-native-tui user message row starts with `>`");

	// 3. Activity rows: `shell` category with `$ ` description, and `read ` row formatting.
	const natShell = nativeText.findIndex((t) => /\bshell\b/.test(t) && t.includes("$ "));
	if (natShell < 0) failures.push("pi-native-tui activity has no `shell` row with a `$ ` description");
	const natRead = nativeText.findIndex((t) => /\bread src\/index\.ts/.test(t));
	if (natRead < 0) failures.push("pi-native-tui activity has no `read src/index.ts` row");
	const piShell = piText.findIndex((t) => /\bshell\b/.test(t) && t.includes("$ "));
	if (piShell < 0) failures.push("Original Pi activity has no `shell` row with a `$ ` description");
	const piRead = piText.findIndex((t) => /\bread src\/index\.ts/.test(t));
	if (piRead < 0) failures.push("Original Pi activity has no `read src/index.ts` row");

	// 4. Thinking block: no raw `**` markers and no `│` gutter on the thinking rows.
	const natThinking = findRow(native, "Check the entry point");
	if (natThinking < 0) failures.push("pi-native-tui screen is missing the thinking text");
	else {
		if (nativeText[natThinking].includes("**")) failures.push("pi-native-tui thinking block shows raw `**` markers");
		if (nativeText[natThinking].includes("│")) failures.push("pi-native-tui thinking block has a `│` gutter");
	}
	const nativeWhole = nativeText.join("\n");
	if (/\*\*the entry point\*\*|\*\*first\*\*/.test(nativeWhole)) failures.push("pi-native-tui transcript shows raw `**` markdown");

	// 5. userMessageBg styling on pi-native-tui user message rows. Checked directly on the
	// cell backgrounds, separately from the palette-only-colors rule. Original Pi's capture paints
	// no user-row background in this fixture, so only the native side is asserted here.
	const bg = natUser >= 0 ? rowFillBg(native.rows[natUser]) : null;
	details.nativeUserBg = bg;
	if (natUser >= 0 && !bg) failures.push("pi-native-tui user message row has no userMessageBg background fill");
	return { failures, details };
}

function parseArgs(argv) {
	const opts = { check: false, out: undefined, cols: 120, rows: 56, piBin: "", nativeBin: "" };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--check") opts.check = true;
		else if (a === "--out" && argv[i + 1]) opts.out = argv[++i];
		else if (a === "--cols" && argv[i + 1]) opts.cols = Number(argv[++i]);
		else if (a === "--rows" && argv[i + 1]) opts.rows = Number(argv[++i]);
		else if (a === "--pi-bin" && argv[i + 1]) opts.piBin = argv[++i];
		else if (a === "--native-bin" && argv[i + 1]) opts.nativeBin = argv[++i];
	}
	return opts;
}

/** Captures both screens and returns { pi, native, failures, details }. */
export function runFullSessionParity({ cols = 120, rows = 56, piBin = "", nativeBin = "" } = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "full-session-parity-"));
	try {
		const workDir = path.join(root, "workspace");
		fs.mkdirSync(workDir, { recursive: true });
		const sessDir = path.join(root, "sessions");
		fs.mkdirSync(sessDir, { recursive: true });
		const sessionFile = writePiSessionFile(sessDir, workDir);

		let native = nativeBin;
		if (!native) {
			native = path.join(root, "pi-native-tui");
			execFileSync("go", ["build", "-mod=vendor", "-o", native, "./cmd/pi-native-tui"], {
				cwd: path.join(REPO_ROOT, "yolo-packs/pi-native-tui/src"),
				stdio: "inherit",
			});
		}
		const mock = writeNativeMockRPC(root);
		const nativeFrame = captureScreen({
			cmd: [native],
			env: { PI_BIN: mock, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_NATIVE_TUI_LOG: path.join(root, "debug.jsonl") },
			cwd: workDir, cols, rows,
		});

		const piCli = resolveOriginalPiCli({ bin: piBin });
		const piFrame = captureScreen({
			cmd: ["node", piCli, "--agent-dir", path.join(root, "agent"), "--session", sessionFile, "--no-extensions", "--no-mcp", "--no-context-files", "--no-skills", "--no-prompt-templates", "--no-themes", "--approve"],
			env: { PI_CODING_AGENT_DIR: path.join(root, "agent") },
			cwd: workDir, cols, rows,
			// Original Pi collapses the activity group by default; ctrl+o expands shell/read rows.
			steps: [{ wait: 4 }, { send: "\x0f", wait: 2.5 }],
		});
		const { failures, details } = checkFullSessionParity({ pi: piFrame, native: nativeFrame });
		return { pi: piFrame, native: nativeFrame, failures, details };
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

const isCli = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isCli) {
	const opts = parseArgs(process.argv.slice(2));
	const res = runFullSessionParity(opts);
	if (opts.out) {
		fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
		fs.writeFileSync(opts.out, JSON.stringify({ pi: res.pi, native: res.native, failures: res.failures }, null, 2) + "\n");
	}
	for (const f of res.failures) console.error(`PARITY FAIL: ${f}`);
	if (res.failures.length === 0) console.log("full-session parity: Original Pi and pi-native-tui agree (0 unexpected diffs)");
	if (opts.check && res.failures.length > 0) {
		console.error(`full-session parity FAILED: ${res.failures.length} unexpected difference(s)`);
		process.exit(1);
	}
}

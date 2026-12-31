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

def until(needle, limit):
    # Wait for text on screen, up to limit seconds, so later keys reach a program that is ready.
    out = ""
    deadline = time.monotonic() + limit
    while needle not in out and time.monotonic() < deadline:
        out += drain(0.1)
    return out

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
try:
    for step in steps:
        if step.get("until"):
            results.append(until(step["until"], step.get("limit", 15)))
        if step.get("send"):
            os.write(master, step["send"].encode("utf-8"))
        results.append(drain(step.get("wait", 2.0)))
finally:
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
        proc.wait()
    os.close(master)
out = "".join(results)
print(json.dumps([out]))
`;

// Both frontends rest with each activity group collapsed to one count row; ctrl+o expands the
// thinking, shell and read rows. The key is sent once the footer and the last message are drawn.
const EXPAND_ACTIVITY_STEPS = [
	{ until: "Claude Sonnet", limit: 30, wait: 1.5 },
	{ send: "\x0f", wait: 0.5 },
	{ until: "read src/index.ts", limit: 15, wait: 0.5 },
];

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

const PARITY_THEME_NAME = "parity-dark-readable";
export const PARITY_THEME = {
	name: PARITY_THEME_NAME,
	vars: {
		accent: "#8abeb7",
		blue: "#5f87ff",
		green: "#b5bd68",
		red: "#cc6666",
		yellow: "#ffff00",
		text: "#d4d4d4",
		gray: "#a0a0a0",
		dimGray: "#8a8a8a",
		darkGray: "#6a6a6a",
		selectedBg: "#3a3a4a",
		userMsgBg: "#343541",
	},
	colors: {
		accent: "accent",
		border: "blue",
		borderAccent: "#00d7ff",
		borderMuted: "darkGray",
		success: "green",
		error: "red",
		warning: "yellow",
		muted: "gray",
		dim: "dimGray",
		text: "text",
		thinkingText: "gray",
		selectedBg: "selectedBg",
		userMessageBg: "userMsgBg",
		userMessageText: "text",
		customMessageBg: "#2d2838",
		customMessageText: "text",
		customMessageLabel: "#9575cd",
		toolPendingBg: "#282832",
		toolSuccessBg: "#283228",
		toolErrorBg: "#3c2828",
		toolTitle: "text",
		toolOutput: "gray",
		mdHeading: "#f0c674",
		mdLink: "#81a2be",
		mdLinkUrl: "dimGray",
		mdCode: "accent",
		mdCodeBlock: "green",
		mdCodeBlockBorder: "gray",
		mdQuote: "gray",
		mdQuoteBorder: "gray",
		mdHr: "gray",
		mdListBullet: "accent",
		toolDiffAdded: "green",
		toolDiffRemoved: "red",
		toolDiffContext: "gray",
		syntaxComment: "#6A9955",
		syntaxKeyword: "#569CD6",
		syntaxFunction: "#DCDCAA",
		syntaxVariable: "#9CDCFE",
		syntaxString: "#CE9178",
		syntaxNumber: "#B5CEA8",
		syntaxType: "#4EC9B0",
		syntaxOperator: "text",
		syntaxPunctuation: "text",
		thinkingOff: "darkGray",
		thinkingMinimal: "#6e6e6e",
		thinkingLow: "#5f87af",
		thinkingMedium: "#81a2be",
		thinkingHigh: "#b294bb",
		thinkingXhigh: "#d183e8",
		thinkingMax: "#ff5fff",
		bashMode: "green",
	},
};

function writeParityAgentDir(agentDir) {
	const themesDir = path.join(agentDir, "themes");
	fs.mkdirSync(themesDir, { recursive: true });
	fs.writeFileSync(path.join(themesDir, `${PARITY_THEME_NAME}.json`), JSON.stringify(PARITY_THEME, null, 2));
	fs.writeFileSync(
		path.join(agentDir, "settings.json"),
		JSON.stringify({ theme: PARITY_THEME_NAME, defaultThinkingLevel: "medium" }, null, 2),
	);
	// Give Pi a placeholder Anthropic key so the fixture model resolves without host credentials.
	// Without it Pi reports "No models available", drops the thinking level to off, and draws a gray border.
	fs.writeFileSync(
		path.join(agentDir, "auth.json"),
		JSON.stringify({ anthropic: { type: "api_key", key: "parity-fixture-placeholder" } }, null, 2),
	);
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

/** Foreground color of the first cell matching `token` in `row`, or null. */
export function tokenFg(row, token) {
	const cells = row?.cells ?? [];
	let text = "";
	const offsetToCell = [];
	for (let i = 0; i < cells.length; i++) {
		const ch = cells[i]?.ch ?? "";
		text += ch;
		for (let k = 0; k < ch.length; k++) offsetToCell.push(i);
	}
	const idx = text.indexOf(token);
	if (idx < 0) return null;
	const cellIdx = offsetToCell[idx];
	return cellIdx !== undefined ? (cells[cellIdx]?.fg ?? null) : null;
}

/** Indices of full-width horizontal rule rows (`─` or `═` spanning at least half the frame width). */
function findHorizontalRuleRows(frame) {
	const minLen = Math.max(20, Math.floor((frame.width ?? 80) * 0.5));
	const out = [];
	for (let i = 0; i < frame.rows.length; i++) {
		const t = rowText(frame.rows[i]).trim();
		if (t.length >= minLen && /^[─═]+(?: native [─═]+){0,2}$/.test(t)) out.push(i);
	}
	return out;
}

/** Foreground color of the first `─` or `═` cell on `row`, or null. */
function ruleFg(row) {
	const cell = (row?.cells ?? []).find((c) => c.ch === "─" || c.ch === "═");
	return cell?.fg ?? null;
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

	// 1. Plain-text equivalence & left-margin column parity: each transcript line is on both
	// screens at the exact same starting column (no leading-whitespace normalization).
	for (const needle of [USER_PROMPT_1, USER_PROMPT_2, FINAL_MD, "main forwards argv to run", "the entry point for details"]) {
		const piRow = findRow(pi, needle);
		const natRow = findRow(native, needle);
		const kind = needle === "main forwards argv to run" || needle === "the entry point for details" ? "assistant markdown text" : "transcript text";
		if (piRow < 0) failures.push(`Original Pi screen is missing ${kind}: ${needle}`);
		if (natRow < 0) failures.push(`pi-native-tui screen is missing ${kind}: ${needle}`);
		if (piRow >= 0 && natRow >= 0) {
			const piCol = rowText(pi.rows[piRow]).indexOf(needle);
			const natCol = rowText(native.rows[natRow]).indexOf(needle);
			if (piCol !== natCol) {
				failures.push(`left-margin column mismatch for ${JSON.stringify(needle)}: pi col ${piCol} vs native col ${natCol}`);
			}
		}
	}

	// 2. No `> ` user prefix on the native user message row.
	const natUser = findRow(native, USER_PROMPT_1);
	if (natUser >= 0 && nativeText[natUser].includes(`> ${USER_PROMPT_1}`)) {
		failures.push("pi-native-tui user message still has a `> ` prefix");
	}
	if (natUser >= 0 && /^\s*>/.test(nativeText[natUser])) {
		failures.push("pi-native-tui user message row starts with `>`");
	}

	// 3. Activity rows: `shell` category with `$ ` description, and `read ` row formatting,
	// starting flush at column 0 (no 1-column left margin).
	const natShell = nativeText.findIndex((t) => /\bshell\b/.test(t) && t.includes("$ "));
	if (natShell < 0) failures.push("pi-native-tui activity has no `shell` row with a `$ ` description");
	else if (rowText(native.rows[natShell]).search(/\S/) !== 0) {
		failures.push(`pi-native-tui shell activity row must start at column 0 (got col ${rowText(native.rows[natShell]).search(/\S/)})`);
	}
	const natRead = nativeText.findIndex((t) => /\bread src\/index\.ts/.test(t));
	if (natRead < 0) failures.push("pi-native-tui activity has no `read src/index.ts` row");
	else if (rowText(native.rows[natRead]).search(/\S/) !== 0) {
		failures.push(`pi-native-tui read activity row must start at column 0 (got col ${rowText(native.rows[natRead]).search(/\S/)})`);
	}
	const piShell = piText.findIndex((t) => /\bshell\b/.test(t) && t.includes("$ "));
	if (piShell < 0) failures.push("Original Pi activity has no `shell` row with a `$ ` description");
	const piRead = piText.findIndex((t) => /\bread src\/index\.ts/.test(t));
	if (piRead < 0) failures.push("Original Pi activity has no `read src/index.ts` row");

	// 4. Thinking block: expanded thinking body has no raw `**` markers, no `│` gutter, and column parity.
	// Note: Pi Core's one-line `thinking` activity header row previews raw text (keeping `**first**`),
	// while the expanded thinking body renders markdown with bold/italic and no `**`.
	const natThinking = findRow(native, "Check the entry point");
	if (natThinking < 0) failures.push("pi-native-tui screen is missing the thinking text");
	else {
		if (nativeText[natThinking].includes("│")) failures.push("pi-native-tui thinking block has a `│` gutter");
	}
	const piThinkingBody = piText.findIndex((t) => t.includes("Check the entry point") && !/\bthinking\b/.test(t));
	const natThinkingBody = nativeText.findIndex((t) => t.includes("Check the entry point") && !/\bthinking\b/.test(t));
	if (piThinkingBody >= 0 && natThinkingBody < 0) {
		failures.push("pi-native-tui screen is missing expanded thinking body text: Check the entry point");
	} else if (piThinkingBody >= 0 && natThinkingBody >= 0) {
		const piCol = rowText(pi.rows[piThinkingBody]).indexOf("Check the entry point");
		const natCol = rowText(native.rows[natThinkingBody]).indexOf("Check the entry point");
		if (piCol !== natCol) {
			failures.push(`left-margin column mismatch for expanded thinking "Check the entry point": pi col ${piCol} vs native col ${natCol}`);
		}
		if (nativeText[natThinkingBody].includes("**")) failures.push("pi-native-tui expanded thinking body shows raw `**` markers");
		if (nativeText[natThinkingBody].includes("│")) failures.push("pi-native-tui expanded thinking body has a `│` gutter");
	}
	const nativeMarkdownLines = nativeText.filter((t) => !/\bthinking\b/.test(t)).join("\n");
	if (/\*\*the entry point\*\*|\*\*first\*\*/.test(nativeMarkdownLines)) failures.push("pi-native-tui transcript shows raw `**` markdown");

	// 5. userMessageBg styling on pi-native-tui user message rows, matching Original Pi's theme RGB.
	const piUser = findRow(pi, USER_PROMPT_1);
	const bg = natUser >= 0 ? rowFillBg(native.rows[natUser]) : null;
	const piBg = piUser >= 0 ? rowFillBg(pi.rows[piUser]) : null;
	details.nativeUserBg = bg;
	details.piUserBg = piBg;
	if (natUser >= 0 && !bg) failures.push("pi-native-tui user message row has no userMessageBg background fill");
	if (bg && piBg && bg !== piBg) {
		failures.push(`pi-native-tui userMessageBg (${bg}) does not match Original Pi (${piBg})`);
	}

	// 6. Vertical spacing around user messages: blank line below each user prompt (matching Original Pi).
	for (const needle of [USER_PROMPT_1, USER_PROMPT_2]) {
		const nr = findRow(native, needle);
		if (nr >= 0 && nr + 1 < nativeText.length && nativeText[nr + 1].trim() !== "") {
			failures.push(`pi-native-tui is missing a blank line below user message "${needle}" (next row: "${nativeText[nr + 1].slice(0, 40)}")`);
		}
	}

	// 7. Prompt editor framing: both top and bottom full-width `─` border rules, matching Original Pi's border color.
	const piRules = findHorizontalRuleRows(pi);
	const natRules = findHorizontalRuleRows(native);
	details.piRuleRows = piRules;
	details.nativeRuleRows = natRules;
	if (natRules.length < 2) {
		failures.push(`pi-native-tui prompt editor is missing top/bottom border rules (found ${natRules.length}, expected >= 2)`);
	}
	if (piRules.length >= 2 && natRules.length >= 2) {
		const piBorderFg = ruleFg(pi.rows[piRules[piRules.length - 1]]);
		const natBorderFg = ruleFg(native.rows[natRules[natRules.length - 1]]);
		details.piBorderFg = piBorderFg;
		details.nativeBorderFg = natBorderFg;
		if (piBorderFg && natBorderFg && piBorderFg !== natBorderFg) {
			failures.push(`pi-native-tui editor border color (${natBorderFg}) does not match Original Pi (${piBorderFg})`);
		}
	}

	// 8. Activity label theme RGB parity (`shell` label fg matches Original Pi).
	if (piShell >= 0 && natShell >= 0) {
		const piShellFg = tokenFg(pi.rows[piShell], "shell");
		const natShellFg = tokenFg(native.rows[natShell], "shell");
		details.piShellFg = piShellFg;
		details.nativeShellFg = natShellFg;
		if (piShellFg && natShellFg && piShellFg !== natShellFg) {
			failures.push(`pi-native-tui shell activity label color (${natShellFg}) does not match Original Pi (${piShellFg})`);
		}
	}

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
		const agentDir = path.join(root, "agent");
		writeParityAgentDir(agentDir);
		const mock = writeNativeMockRPC(root);
		const nativeFrame = captureScreen({
			cmd: [native],
			env: { PI_BIN: mock, PI_CODING_AGENT_DIR: agentDir, PI_NATIVE_TUI_LOG: path.join(root, "debug.jsonl") },
			cwd: workDir, cols, rows,
			steps: EXPAND_ACTIVITY_STEPS,
		});

		const piCli = resolveOriginalPiCli({ bin: piBin });
		const piFrame = captureScreen({
			cmd: ["node", piCli, "--agent-dir", agentDir, "--session", sessionFile, "--no-extensions", "--no-mcp", "--no-context-files", "--no-skills", "--no-prompt-templates", "--approve"],
			// A dummy provider key keeps Original Pi's thinking level (and so its editor border color)
			// independent of whether the host has Anthropic credentials.
			env: { PI_CODING_AGENT_DIR: agentDir, ANTHROPIC_API_KEY: "storybook-parity-key" },
			cwd: workDir, cols, rows,
			steps: EXPAND_ACTIVITY_STEPS,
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

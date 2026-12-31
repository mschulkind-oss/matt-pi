#!/usr/bin/env node
/**
 * Core-vs-Native Lifecycle Parity Gate.
 *
 * Drives Original Pi and pi-native-tui in a real pseudo-terminal through the same
 * resumed session fixture and the same keystroke script, then asserts that both
 * frontends agree on:
 *   - "Resumed at ..." transcript marker on `--session` resume;
 *   - an extension `notify` warning raised from session_start, in the scrollable transcript;
 *   - blank-line spacing below each resumed user prompt;
 *   - the embedded top-border compaction indicator during a manual `/compact` (Original Pi draws
 *     `─` rules and native draws `═`; both count as the editor border);
 *   - an extension `notify` raised by a slash command after startup, in the scrollable transcript
 *     and ordered before a later prompt (so it scrolls with the transcript, not pinned above input);
 *   - Ctrl+Enter (app.message.sendNow): the typed prompt is sent as a user message
 *     and the editor is cleared;
 *   - Up prompt history: after a submitted prompt, Up recalls it into the editor.
 *
 * Both frontends get a canned Anthropic stream (see mockAnthropicStream) through models.json, so
 * submits succeed without host credentials. Both load lifecycle-notify-extension.ts with `-e` for
 * the two notify warnings. Not covered: Pi's "Could not restore model" startup warning and the
 * compaction-cancelled notice (lockstep audit Slice 4).
 *
 * Usage:
 *   node tools/storybook/lifecycle-parity.mjs [--check] [--cols 120] [--rows 36]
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
import { writeMenuParityFixture, frameLines } from "./menu-parity.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const SESSION_LIFECYCLE_EXTENSION = path.join(REPO_ROOT, "extensions/session-lifecycle.ts");

export const LIFECYCLE_PROMPTS = {
	history: "lifecycle history probe",
	ctrlEnter: "lifecycle ctrl enter probe",
};

// Extension notify strings. lifecycle-notify-extension.ts must carry the same text.
// `collapsed` is how Original Pi folds a warning notice until ctrl+o expands it; native prints the text.
// `ack` is the canned assistant reply that the notice must follow.
export const LIFECYCLE_NOTICES = {
	startup: "Lifecycle parity startup warning: fixture model restore skipped",
	text: "Lifecycle parity transcript notice",
	collapsed: "? warning notice",
	ack: "lifecycle parity ack",
};

const LIFECYCLE_NOTIFY_EXTENSION = path.join(path.dirname(fileURLToPath(import.meta.url)), "lifecycle-notify-extension.ts");

// Resumed-session user prompts from the menu-parity fixture (both prompts sit in the transcript).
export const RESUMED_PROMPTS = [
	"Summarize src/index.ts for the parity gate",
	"thanks, one more check",
];

// Terminal encodings for keys the frontends must both accept.
export const KEYS = {
	enter: "\r",
	up: "\x1b[A",
	down: "\x1b[B",
	// xterm modifyOtherKeys form of Ctrl+Enter.
	ctrlEnter: "\x1b[27;5;13~",
};

// Manual compaction: a slow mock reply keeps the compaction in flight while the screen is captured.
export const COMPACTION_STEPS = [
	{ send: "/compact", wait: 0.3 },
	// Take the snapshot as soon as the label shows: the mock reply ends the compaction after 4 s.
	{ send: KEYS.enter, wait: 0, maxWait: 0 },
	{ snap: "compacting", expect: ["Compacting"], limit: 10 },
];

// Either form of each notice: native prints the text, Original Pi may fold it.
const STARTUP_SHOWN = [LIFECYCLE_NOTICES.startup, LIFECYCLE_NOTICES.collapsed];
const NOTICE_SHOWN = [LIFECYCLE_NOTICES.text, LIFECYCLE_NOTICES.collapsed];

export const LIFECYCLE_STEPS = [
	{ snap: "resumed", expect: ["Resumed at", STARTUP_SHOWN] },
	{ send: LIFECYCLE_PROMPTS.history, wait: 0.3 },
	{ send: KEYS.enter, wait: 1.0 },
	{ snap: "after-submit", expect: [LIFECYCLE_PROMPTS.history, LIFECYCLE_NOTICES.ack, NOTICE_SHOWN] },
	{ send: KEYS.up, wait: 0.5 },
	{ snap: "history-up", expect: [LIFECYCLE_PROMPTS.history], limit: 5 },
	{ send: KEYS.down, wait: 0.3 },
	{ send: LIFECYCLE_PROMPTS.ctrlEnter, wait: 0.3 },
	{ send: KEYS.ctrlEnter, wait: 1.0 },
	{ snap: "ctrl-enter", expect: [LIFECYCLE_PROMPTS.ctrlEnter, LIFECYCLE_NOTICES.ack] },
];

/** Index of the editor's top border row among `lines`, or -1 when the frame has no editor. */
function topBorderIndex(lines) {
	const borders = [];
	for (let i = 0; i < lines.length; i++) {
		if (isBorderRow(lines[i])) borders.push(i);
	}
	return borders.length < 2 ? -1 : borders[borders.length - 2];
}

/** Scrollable-transcript lines of a frame: every row above the editor's top border. */
function transcriptLines(frame) {
	if (!frame) return [];
	const lines = frameLines(frame);
	const top = topBorderIndex(lines);
	return top < 0 ? [] : lines.slice(0, top);
}

/** Row index of the first scrollable-transcript line containing `needle`, or -1. */
function transcriptRowIndex(frame, needle) {
	return transcriptLines(frame).findIndex((line) => line.includes(needle));
}

/** True when a notice row (its text, or Original Pi's collapsed form) sits in `rows`. */
function hasNoticeRow(rows, text) {
	return rows.some((line) => line.includes(text) || line.includes(LIFECYCLE_NOTICES.collapsed));
}

/**
 * Pure lifecycle parity check between captured Original Pi and pi-native-tui frames.
 * `piFrames` / `nativeFrames` map snapshot names to frames (see LIFECYCLE_STEPS).
 * Returns human-readable failure strings; an empty array means PASS.
 */
export function checkLifecycleParity(piFrames, nativeFrames) {
	const failures = [];
	if (piFrames.compacting || nativeFrames.compacting) {
		for (const [label, frames] of [["Original Pi", piFrames], ["native", nativeFrames]]) {
			if (!frames.compacting || !/compact/i.test(editorTopBorderText(frames.compacting))) {
				failures.push(`compaction: ${label} top editor border does not show the compaction indicator`);
			}
		}
	}
	const text = (frame) => frameLines(frame).join("\n");
	const sides = [
		["Original Pi", piFrames],
		["native", nativeFrames],
	];

	for (const [label, frames] of sides) {
		const resumed = frames.resumed ? text(frames.resumed) : "";
		if (!/Resumed at \S/.test(resumed)) {
			failures.push(`resumed: ${label} missing "Resumed at ..." marker`);
		}
	}

	// Blank-line spacing: the row below each resumed user prompt stays blank.
	for (const [label, frames] of sides) {
		const lines = frames.resumed ? frameLines(frames.resumed) : [];
		for (const prompt of RESUMED_PROMPTS) {
			const idx = lines.findIndex((line) => line.includes(prompt));
			if (idx < 0) {
				failures.push(`spacing: ${label} resumed transcript missing prompt "${prompt}"`);
			} else if (lines[idx + 1] === undefined || lines[idx + 1].trim() !== "") {
				failures.push(`spacing: ${label} row below prompt "${prompt}" is not blank`);
			}
		}
	}

	for (const [label, frames] of sides) {
		if (!hasNoticeRow(transcriptLines(frames.resumed), LIFECYCLE_NOTICES.startup)) {
			failures.push(`startup: ${label} missing extension startup warning in the scrollable transcript`);
		}
	}

	for (const [label, frames] of sides) {
		const after = frames["after-submit"] ? text(frames["after-submit"]) : "";
		if (!after.includes(LIFECYCLE_PROMPTS.history)) {
			failures.push(`history: ${label} did not show submitted prompt in transcript`);
		}
		const up = frames["history-up"];
		if (!up || !editorContains(up, LIFECYCLE_PROMPTS.history)) {
			failures.push(`history: ${label} Up did not recall "${LIFECYCLE_PROMPTS.history}" into the editor`);
		}
	}

	// The notice is raised after the assistant reply and before the Ctrl+Enter probe, so it must sit
	// between those two rows in the scrollable transcript (it scrolls with the transcript).
	for (const [label, frames] of sides) {
		const rows = transcriptLines(frames["ctrl-enter"]);
		const ackRow = rows.findIndex((line) => line.includes(LIFECYCLE_NOTICES.ack));
		const probeRow = rows.findIndex((line) => line.includes(LIFECYCLE_PROMPTS.ctrlEnter));
		const between = ackRow >= 0 && probeRow > ackRow ? rows.slice(ackRow + 1, probeRow) : [];
		if (!hasNoticeRow(between, LIFECYCLE_NOTICES.text)) {
			failures.push(`notice: ${label} transcript notice missing from the scrollable transcript`);
		}
	}

	for (const [label, frames] of sides) {
		const after = frames["ctrl-enter"];
		if (!after || !text(after).includes(LIFECYCLE_PROMPTS.ctrlEnter)) {
			failures.push(`ctrl+enter: ${label} did not send "${LIFECYCLE_PROMPTS.ctrlEnter}" as a message`);
		} else if (editorContains(after, LIFECYCLE_PROMPTS.ctrlEnter)) {
			failures.push(`ctrl+enter: ${label} left the prompt in the editor after sending`);
		}
	}

	return failures;
}

/**
 * An editor border row: starts with a rule character and carries a long run of them. Original Pi
 * draws `─`; native draws `═`, so both count. The top border may hold an embedded label (for
 * example "── ⠧ Compacting context... ──────" or "══ ⠧ Compacting... ═══").
 */
function isBorderRow(line) {
	return /^\s*[─━═]/u.test(line) && (line.match(/[─━═]/gu) ?? []).length >= 8;
}

/** Text of the editor's top border row (the rule above the input), or "" when the frame has no editor. */
export function editorTopBorderText(frame) {
	const lines = frameLines(frame);
	const borders = [];
	for (let i = 0; i < lines.length; i++) {
		if (isBorderRow(lines[i])) borders.push(i);
	}
	if (borders.length < 2) return "";
	return lines[borders[borders.length - 2]];
}

/** True when the prompt appears between the editor's top and bottom borders (the input area, not the transcript). */
function editorContains(frame, needle) {
	const lines = frameLines(frame);
	const borders = [];
	for (let i = 0; i < lines.length; i++) {
		if (isBorderRow(lines[i])) borders.push(i);
	}
	if (borders.length < 2) return false;
	const bottom = borders[borders.length - 1];
	const top = borders[borders.length - 2];
	return lines.slice(top + 1, bottom).some((line) => line.includes(needle));
}

// Python PTY driver: runs argv in a pty and records the raw byte stream at each snapshot.
const PYTHON_STEP_DRIVER = String.raw`
import fcntl, json, os, pty, re, select, signal, struct, sys, termios, time

cfg = json.loads(sys.argv[1])
argv = cfg["argv"]
cols = cfg["cols"]
rows = cfg["rows"]
cwd = cfg["cwd"]

env = os.environ.copy()
env["TERM"] = "xterm-256color"
env["COLORTERM"] = "truecolor"
for k, v in cfg.get("env", {}).items():
    if v is None:
        env.pop(k, None)
    else:
        env[k] = v

mock = cfg.get("mock")
if mock:
    import http.server, threading
    reply = mock["sse"].encode("utf-8")
    delay = float(mock.get("delay", 0))

    class MockAnthropic(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            self.rfile.read(length)
            time.sleep(delay)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(reply)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(reply)

        def log_message(self, *args):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockAnthropic)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = "http://127.0.0.1:%d" % server.server_address[1]
    for agent_dir in mock["agentDirs"]:
        with open(os.path.join(agent_dir, "models.json"), "w") as fh:
            json.dump({"providers": {"anthropic": {"baseUrl": base_url, "apiKey": "lifecycle-parity-key"}}}, fh)

pid, fd = pty.fork()
if pid == 0:
    os.chdir(cwd)
    os.execvpe(argv[0], argv, env)

fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
os.set_blocking(fd, False)

all_bytes = bytearray()

def drain(min_wait, max_wait, quiet=0.22):
    start = time.monotonic()
    last_rx = start
    while True:
        now = time.monotonic()
        elapsed = now - start
        if elapsed >= max_wait:
            break
        if elapsed >= min_wait and (now - last_rx) >= quiet:
            break
        r, _, _ = select.select([fd], [], [], 0.03)
        if r:
            try:
                chunk = os.read(fd, 65536)
                if not chunk:
                    break
                all_bytes.extend(chunk)
                last_rx = time.monotonic()
            except OSError:
                break

ESCAPES = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[()].|\x1b.", re.S)

def printed_since(offset):
    # Output without escape sequences or whitespace: a renderer may jump over blanks instead of
    # printing them, so the text is compared without them.
    text = bytes(all_bytes[offset:]).decode("utf-8", "replace")
    return re.sub(r"\s+", "", ESCAPES.sub("", text))

def wait_for_text(offset, needles, limit):
    # Wait until every needle has been printed since offset, up to limit seconds. A needle that is
    # a list is met by any one of its strings.
    deadline = time.monotonic() + limit
    while True:
        seen = printed_since(offset)
        if all(any(re.sub(r"\s+", "", a) in seen for a in ([n] if isinstance(n, str) else n)) for n in needles):
            return True
        if time.monotonic() >= deadline:
            return False
        drain(0.05, 0.2, quiet=0.05)

drain(cfg.get("bootWait", 1.4), 6.0, quiet=0.35)
if cfg.get("ready"):
    # Type only once the footer shows, so the first keys reach an input handler that is up.
    wait_for_text(0, cfg["ready"], 15.0)
    drain(0.5, 1.5, quiet=0.3)
snapshots = {}
sent_from = 0
for step in cfg["steps"]:
    if "snap" in step:
        if step.get("expect"):
            # A missing text still gets a snapshot, so the parity check can say what is missing.
            wait_for_text(sent_from, step["expect"], step.get("limit", 15.0))
            drain(0.2, 0.6, quiet=0.15)
        snapshots[step["snap"]] = len(all_bytes)
    elif "send" in step:
        sent_from = len(all_bytes)
        os.write(fd, step["send"].encode("utf-8"))
        drain(step.get("wait", 0.5), step.get("maxWait", 3.0), quiet=0.25)

try:
    os.kill(pid, signal.SIGTERM)
except OSError:
    pass
for _ in range(10):
    wpid, _ = os.waitpid(pid, os.WNOHANG)
    if wpid == pid:
        break
    time.sleep(0.03)
else:
    try:
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
    except OSError:
        pass
os.close(fd)

out = {"stream": all_bytes.decode("latin1"), "offsets": snapshots}
sys.stdout.write(json.dumps(out))
`;

/**
 * Appends long user/assistant turns to a fixture session so a manual /compact has enough
 * history to summarize ("Nothing to compact" otherwise).
 */
export function padSessionForCompaction(sessionFile, turns = 40) {
	const lines = fs.readFileSync(sessionFile, "utf8").split("\n").filter(Boolean);
	let parent = null;
	for (const line of lines) {
		const entry = JSON.parse(line);
		if (entry.type === "message") parent = entry.id;
	}
	const filler = "Lifecycle parity compaction filler paragraph. ".repeat(60);
	const usage = { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	for (let i = 0; i < turns; i++) {
		const userId = `pad-u${i}`;
		const assistantId = `pad-a${i}`;
		const stamp = Date.UTC(2026, 11, 20, 11, 0, i);
		lines.push(JSON.stringify({ type: "message", id: userId, parentId: parent, timestamp: new Date(stamp).toISOString(), message: { role: "user", content: `${i} ${filler}`, timestamp: stamp } }));
		lines.push(JSON.stringify({ type: "message", id: assistantId, parentId: userId, timestamp: new Date(stamp + 1000).toISOString(), message: { role: "assistant", content: [{ type: "text", text: `ack ${i} ${filler}` }], api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet-4-6", usage, stopReason: "stop", timestamp: stamp + 1000 } }));
		parent = assistantId;
	}
	fs.writeFileSync(sessionFile, lines.join("\n") + "\n");
}

/** Canned Anthropic Messages stream that answers every submitted prompt with one text block. */
export function mockAnthropicStream(text = "lifecycle parity ack") {
	const events = [
		["message_start", { type: "message_start", message: { id: "msg_lifecycle", type: "message", role: "assistant", model: "claude-sonnet-4-6", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }],
		["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
		["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }],
		["content_block_stop", { type: "content_block_stop", index: 0 }],
		["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }],
		["message_stop", { type: "message_stop" }],
	];
	return events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");
}

/** The footer model line that shows once either frontend has drawn its first frame. */
const BOOT_READY = ["Claude Sonnet"];

/**
 * Runs argv in a PTY and returns one frame per { snap } step. Waits for the `ready` text before the
 * first step. A { snap, expect, limit } step waits up to `limit` seconds for text printed since the
 * last key was sent (an array inside `expect` lists alternatives), then takes the snapshot anyway.
 */
export function runSteps({ argv, cwd, env, cols, rows, steps, bootWait, mock, ready = BOOT_READY }) {
	const cfg = JSON.stringify({ argv, cwd, env, cols, rows, steps, bootWait, mock, ready });
	const res = spawnSync("python3", ["-I", "-c", PYTHON_STEP_DRIVER, cfg], {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		timeout: 120_000,
	});
	if (res.status !== 0) {
		throw new Error(`PTY lifecycle driver failed (exit ${res.status}): ${res.stderr}`);
	}
	const parsed = JSON.parse(res.stdout);
	const rawBuf = Buffer.from(parsed.stream, "latin1");
	const frames = {};
	const vt = new VTScreen(cols, rows);
	let cursor = 0;
	for (const step of steps) {
		if (!("snap" in step)) continue;
		const end = parsed.offsets[step.snap] ?? cursor;
		vt.feed(rawBuf.subarray(cursor, end).toString("utf8"));
		cursor = end;
		frames[step.snap] = vt.toFrame(step.snap, step.snap);
	}
	return frames;
}

function buildNativeBinary(tmpDir) {
	const binPath = path.join(tmpDir, "pi-native-tui");
	execFileSync("go", ["build", "-mod=vendor", "-o", binPath, "./cmd/pi-native-tui"], {
		cwd: path.join(REPO_ROOT, "yolo-packs/pi-native-tui/src"),
		stdio: "inherit",
	});
	return binPath;
}

export function captureLifecycleParity({ cols = 120, rows = 36, piBin, nativeBin } = {}) {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lifecycle-parity-"));
	try {
		const piCli = piBin || resolveOriginalPiCli();
		const natBin = nativeBin || buildNativeBinary(tmpDir);
		// PI_BIN makes native start the same Pi CLI in --mode rpc as the Original Pi side runs.
		const piWrapper = path.join(tmpDir, "pi-cli-wrapper.sh");
		fs.writeFileSync(piWrapper, `#!/bin/sh\nexec "${process.execPath}" "${piCli}" "$@"\n`, { mode: 0o755 });
		const baseEnv = { ANTHROPIC_API_KEY: "lifecycle-parity-key", PI_OFFLINE: "1", NO_COLOR: null, FORCE_COLOR: "1" };
		const baseArgs = ["--no-extensions", "--no-skills", "--no-prompt-templates"];

		// Each scenario gets fresh fixtures: a manual compaction rewrites the session file.
		const capture = (label, steps, mockDelay) => {
			const envFor = (agentDir) => ({ ...baseEnv, PI_CODING_AGENT_DIR: agentDir });
			const piFixture = writeMenuParityFixture(path.join(tmpDir, `pi-${label}`));
			const natFixture = writeMenuParityFixture(path.join(tmpDir, `native-${label}`));
			if (label === "compaction") {
				padSessionForCompaction(piFixture.activePath);
				padSessionForCompaction(natFixture.activePath);
			}
			const piFrames = runSteps({
				argv: [process.execPath, piCli, ...baseArgs, "-e", SESSION_LIFECYCLE_EXTENSION, "-e", LIFECYCLE_NOTIFY_EXTENSION, "--session", piFixture.activePath],
				cwd: piFixture.cwd,
				env: envFor(piFixture.agentDir),
				cols,
				rows,
				steps,
				bootWait: 1.6,
				mock: { agentDirs: [piFixture.agentDir], sse: mockAnthropicStream(), delay: mockDelay },
			});
			const nativeFrames = runSteps({
				argv: [natBin, ...baseArgs, "-e", LIFECYCLE_NOTIFY_EXTENSION, "--session", natFixture.activePath],
				cwd: natFixture.cwd,
				env: { ...envFor(natFixture.agentDir), PI_BIN: piWrapper },
				cols,
				rows,
				steps,
				bootWait: 1.6,
				mock: { agentDirs: [natFixture.agentDir], sse: mockAnthropicStream(), delay: mockDelay },
			});
			return { piFrames, nativeFrames };
		};

		const lifecycle = capture("lifecycle", LIFECYCLE_STEPS, 0);
		const compaction = capture("compaction", COMPACTION_STEPS, 4);
		return {
			piFrames: { ...lifecycle.piFrames, ...compaction.piFrames, },
			nativeFrames: { ...lifecycle.nativeFrames, ...compaction.nativeFrames, },
		};
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

function main() {
	const args = process.argv.slice(2);
	let check = false;
	let cols = 120;
	let rows = 36;
	let piBin = null;
	let nativeBin = null;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--check") check = true;
		else if (args[i] === "--cols") cols = Number(args[++i]);
		else if (args[i] === "--rows") rows = Number(args[++i]);
		else if (args[i] === "--pi-bin") piBin = args[++i];
		else if (args[i] === "--native-bin") nativeBin = args[++i];
	}

	const { piFrames, nativeFrames } = captureLifecycleParity({ cols, rows, piBin, nativeBin });
	const failures = checkLifecycleParity(piFrames, nativeFrames);
	if (failures.length > 0) {
		console.error(`lifecycle parity: ${failures.length} failure(s):`);
		for (const f of failures) console.error(`  - ${f}`);
		if (check) process.exit(1);
	} else {
		console.log("lifecycle parity: Original Pi and pi-native-tui agree on Resumed-at, compaction border, spacing, history, and Ctrl+Enter");
	}
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
	main();
}

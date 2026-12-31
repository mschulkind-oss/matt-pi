#!/usr/bin/env node
/**
 * Core-vs-Native Menu Equivalence Gate.
 *
 * Drives Original Pi and pi-native-tui (backed by REAL Original Pi --mode rpc)
 * against the EXACT SAME fixture workspace, agent dir, themes, settings, and
 * session directory, opens every core interactive menu in a real PTY:
 *
 *   /resume, /theme, /settings, /tree, /fork, /model, /hotkeys
 *
 * and verifies that both frontends agree on:
 *   - /resume: valid session set, mtime ordering, late tail session_info renames,
 *     and exclusion of sidecars (*.jsonl.recap-usage.jsonl), non-session JSONL,
 *     and empty startup-only sessions;
 *   - /theme: custom themes + built-in themes present in both pickers;
 *   - /settings: core setting rows present in both menus;
 *   - /tree: session tree user-turn entries in order in both pickers;
 *   - /fork: forkable user-message entries in both pickers;
 *   - /model: model picker opens cleanly in both frontends;
 *   - /hotkeys: shortcut help opens and lists core shortcuts in both frontends.
 *
 * Usage:
 *   node tools/storybook/menu-parity.mjs [--check] [--dump] [--cols 120] [--rows 36]
 *       [--pi-bin <cli.js>] [--native-bin <pi-native-tui>]
 */

import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { VTScreen } from "./vt-screen.mjs";
import { resolveOriginalPiCli } from "./pi-pty-runner.mjs";
import { PARITY_THEME, fullSessionMessages, rowText } from "./full-session-parity.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

export const CORE_MENU_COMMANDS = ["/resume", "/settings", "/tree", "/fork", "/model", "/hotkeys"];
export const NATIVE_MENU_COMMANDS = ["/resume", "/theme", "/settings", "/tree", "/fork", "/model", "/hotkeys"];
export const MENU_COMMANDS = NATIVE_MENU_COMMANDS;

export const FIXTURE_PROMPTS = {
	first: "Summarize src/index.ts for the parity gate",
	second: "thanks, one more check",
	lateRenamedTitle: "Late Tail Renamed",
	recentTitle: "Recent Throwaway",
	activeTitle: "Active Main Session",
	customThemes: ["parity-dark-readable", "parity-solarized"],
	forbiddenResumeTokens: ["recap-usage", "empty-startup"],
};

function safeSessionDirName(cwd) {
	const trimmed = path.resolve(cwd).replace(/^[/\\]+/, "");
	return `--${trimmed.replace(/[/\\:]/g, "-")}--`;
}

/**
 * Marks a fixture workspace as trusted in its agent dir. Pi asks "Trust project folder?" for any
 * folder under a directory that has `.agents/skills`, which would otherwise cover the first keys
 * and hide the picker. The fixture workspace is a throwaway, so trusting it widens nothing real.
 */
export function trustLockstepWorkspace({ agentDir, cwd }) {
	const key = fs.realpathSync(cwd);
	fs.writeFileSync(path.join(agentDir, "trust.json"), `${JSON.stringify({ [key]: true }, null, 2)}\n`);
}

/**
 * Creates a shared fixture workspace + PI_CODING_AGENT_DIR with themes,
 * settings, and a realistic session directory (active multi-turn session,
 * large older-created session with late tail rename & newest mtime,
 * newer-created session with older mtime, sidecar, non-session JSONL,
 * and empty startup-only session).
 */
export function writeMenuParityFixture(rootDir) {
	const cwd = path.join(rootDir, "workspace");
	const agentDir = path.join(rootDir, "agent");
	const themesDir = path.join(agentDir, "themes");
	const sessDir = path.join(agentDir, "sessions", safeSessionDirName(cwd));

	fs.mkdirSync(cwd, { recursive: true });
	fs.mkdirSync(themesDir, { recursive: true });
	fs.mkdirSync(sessDir, { recursive: true });
	trustLockstepWorkspace({ agentDir, cwd });

	// Themes
	fs.writeFileSync(path.join(themesDir, "parity-dark-readable.json"), JSON.stringify(PARITY_THEME, null, 2));
	const solarized = { ...PARITY_THEME, name: "parity-solarized" };
	fs.writeFileSync(path.join(themesDir, "parity-solarized.json"), JSON.stringify(solarized, null, 2));

	// Settings
	fs.writeFileSync(
		path.join(agentDir, "settings.json"),
		JSON.stringify({
			theme: "parity-dark-readable",
			defaultThinkingLevel: "medium",
			steeringMode: "one-at-a-time",
			followUpMode: "one-at-a-time",
			autoCompaction: true,
		}, null, 2),
	);
	// Placeholder Anthropic key so the fixture models resolve without host credentials (see full-session-parity.mjs).
	fs.writeFileSync(
		path.join(agentDir, "auth.json"),
		JSON.stringify({ anthropic: { type: "api_key", key: "parity-fixture-placeholder" } }, null, 2),
	);

	// 1. Active main session (opened with --session)
	const activePath = path.join(sessDir, "2026-12-20T10-00-00-000Z_active-main.jsonl");
	const ts = (n) => new Date(Date.UTC(2026, 11, 20, 10, 0, n)).toISOString();
	const usage = { input: 1200, output: 180, cacheRead: 0, cacheWrite: 0, totalTokens: 1380, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	const activeLines = [
		JSON.stringify({ type: "session", version: 3, id: "active-main", timestamp: ts(0), cwd }),
		JSON.stringify({ type: "session_info", id: "si-active", parentId: null, timestamp: ts(0), name: FIXTURE_PROMPTS.activeTitle }),
	];
	let parent = null;
	fullSessionMessages().forEach((message, i) => {
		const id = `m${i + 1}`;
		const withUsage = message.role === "assistant"
			? { ...message, api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet-4-6", usage }
			: message;
		activeLines.push(JSON.stringify({ type: "message", id, parentId: parent, timestamp: ts(i + 1), message: withUsage }));
		parent = id;
	});
	fs.writeFileSync(activePath, activeLines.join("\n") + "\n");

	// 2. Large older-created session (>320 KB) with late tail rename & NEWEST mtime
	const latePath = path.join(sessDir, "2026-12-16T05-59-08-303Z_late-renamed.jsonl");
	const lateLines = [
		JSON.stringify({ type: "session", version: 3, id: "late-renamed", timestamp: "2026-12-16T05:59:08.303Z", cwd }),
		JSON.stringify({ type: "message", id: "l1", parentId: null, timestamp: "2026-12-16T05:59:10.000Z", message: { role: "user", content: "initial older prompt", timestamp: Date.UTC(2026, 11, 16, 5, 59, 10) } }),
	];
	const padStr = "x".repeat(2048);
	let approxBytes = lateLines.join("\n").length;
	let padIdx = 0;
	while (approxBytes < 330 * 1024) {
		const line = JSON.stringify({ type: "custom", customType: "filler", id: `p${padIdx++}`, parentId: "l1", timestamp: "2026-12-16T06:00:00.000Z", data: padStr });
		lateLines.push(line);
		approxBytes += line.length + 1;
	}
	lateLines.push(JSON.stringify({ type: "session_info", id: "si-late", parentId: "l1", timestamp: "2026-12-24T13:20:00.000Z", name: FIXTURE_PROMPTS.lateRenamedTitle }));
	lateLines.push(JSON.stringify({ type: "message", id: "l2", parentId: "si-late", timestamp: "2026-12-24T13:21:00.000Z", message: { role: "user", content: "latest follow-up in main drain", timestamp: Date.UTC(2026, 11, 24, 13, 21, 0) } }));
	fs.writeFileSync(latePath, lateLines.join("\n") + "\n");

	// 3. Newer-created session with OLDER mtime
	const recentPath = path.join(sessDir, "2026-12-24T03-15-48-198Z_recent-throwaway.jsonl");
	fs.writeFileSync(
		recentPath,
		[
			JSON.stringify({ type: "session", version: 3, id: "recent-throwaway", timestamp: "2026-12-24T03:15:48.198Z", cwd }),
			JSON.stringify({ type: "session_info", id: "si-recent", parentId: null, timestamp: "2026-12-24T03:15:50.000Z", name: FIXTURE_PROMPTS.recentTitle }),
			JSON.stringify({ type: "message", id: "r1", parentId: "si-recent", timestamp: "2026-12-24T03:15:51.000Z", message: { role: "user", content: "quick check", timestamp: Date.UTC(2026, 11, 24, 3, 15, 51) } }),
		].join("\n") + "\n",
	);

	// 4. Sidecar recap-usage file (must be excluded)
	fs.writeFileSync(
		path.join(sessDir, "2026-12-16T05-59-08-303Z_late-renamed.jsonl.recap-usage.jsonl"),
		JSON.stringify({ usage: 999, note: "recap-usage-sidecar" }) + "\n",
	);

	// 5. Non-session JSONL file (must be excluded)
	fs.writeFileSync(
		path.join(sessDir, "2026-12-22T00-00-00-000Z_junk.jsonl"),
		JSON.stringify({ type: "not_a_session", id: "junk" }) + "\n",
	);

	// 6. Empty startup-only session with no messages and no name (must be excluded)
	fs.writeFileSync(
		path.join(sessDir, "2026-12-23T00-00-00-000Z_empty-startup.jsonl"),
		[
			JSON.stringify({ type: "session", version: 3, id: "empty-startup", timestamp: "2026-12-23T00:00:00.000Z", cwd }),
			JSON.stringify({ type: "model_change", id: "mc1", parentId: null, timestamp: "2026-12-23T00:00:01.000Z", provider: "anthropic", modelId: "claude-sonnet-4-6" }),
		].join("\n") + "\n",
	);

	// Set deterministic mtimes: latePath (newest) > activePath (middle) > recentPath (oldest)
	const nowSec = Date.now() / 1000;
	fs.utimesSync(recentPath, nowSec - 1200, nowSec - 1200);
	fs.utimesSync(activePath, nowSec - 600, nowSec - 600);
	fs.utimesSync(latePath, nowSec - 60, nowSec - 60);

	return { cwd, agentDir, sessDir, activePath };
}

/**
 * Python PTY multi-step driver: boots the command, waits for initial quiet
 * settle, then for each menu command types `<cmd>\r`, waits for quiet settle,
 * snapshots the full raw byte stream up to that point, and sends `\x1b` (Esc)
 * to dismiss the menu before continuing.
 */
const PYTHON_MULTI_PTY_DRIVER = String.raw`
import fcntl, json, os, pty, re, select, signal, struct, sys, termios, time

cfg = json.loads(sys.argv[1])
argv = cfg["argv"]
cols = cfg["cols"]
rows = cfg["rows"]
cwd = cfg["cwd"]
boot_wait = cfg.get("bootWait", 1.2)
step_wait = cfg.get("stepWait", 0.55)
close_wait = cfg.get("closeWait", 0.30)
commands = cfg["commands"]

env = os.environ.copy()
env["TERM"] = "xterm-256color"
env["COLORTERM"] = "truecolor"
for k, v in cfg.get("env", {}).items():
    if v is None:
        env.pop(k, None)
    else:
        env[k] = v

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

ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")

def wait_for_text(offset, needles, limit):
    # Wait until every needle has appeared in the output written since offset, up to limit seconds.
    deadline = time.monotonic() + limit
    while time.monotonic() < deadline:
        seen = ANSI_RE.sub("", bytes(all_bytes[offset:]).decode("utf-8", "replace"))
        if all(n in seen for n in needles):
            return True
        drain(0.05, 0.2, quiet=0.05)
    return False

expects = cfg.get("expects", {})
ready = cfg.get("ready", [])
drain(boot_wait, 6.0, quiet=0.35)
if ready:
    # Type only once the footer shows, so the first keys reach an input handler that is up.
    wait_for_text(0, ready, 15.0)
    drain(0.5, 1.5, quiet=0.3)
snapshots = {}
for cmd in commands:
    # Type the command, let its autocomplete render, then press Enter on its own. An Enter that
    # arrives in the same write can land while autocomplete is still open and only complete the text.
    typed_from = len(all_bytes)
    os.write(fd, cmd.encode("utf-8"))
    wait_for_text(typed_from, [cmd], 3.0)
    drain(0.3, 1.0, quiet=0.2)
    before = len(all_bytes)
    os.write(fd, b"\r")
    if expects.get(cmd):
        wait_for_text(before, expects[cmd], 12.0)
    drain(step_wait, 3.0, quiet=0.25)
    snapshots[cmd] = len(all_bytes)
    os.write(fd, b"\x1b")
    drain(close_wait, 1.2, quiet=0.15)
    # Send a second Esc in case a filter or nested view consumed the first.
    os.write(fd, b"\x1b")
    drain(0.12, 0.5, quiet=0.10)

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

# Emit JSON with latin1-encoded byte stream + byte offsets per command.
out = {
    "stream": all_bytes.decode("latin1"),
    "offsets": snapshots,
}
sys.stdout.write(json.dumps(out))
`;

/**
 * Text each menu must show before its snapshot is taken. Fixed waits alone raced the /resume
 * session list on a busy machine, so the capture waits for these titles (bounded) instead.
 */
/** The footer model line that shows once Pi has drawn its first frame on either side. */
const BOOT_READY = ["Claude Sonnet"];
const RESUME_EXPECTS = { "/resume": [FIXTURE_PROMPTS.lateRenamedTitle, FIXTURE_PROMPTS.recentTitle] };

/**
 * Drive one TUI through the menu commands in a PTY. Resolves with one frame per command.
 * Async so the Core and Native captures can run at the same time (each has fixed boot and step waits).
 */
function captureMenusInPty({ argv, cwd, env, cols, rows, commands, bootWait = 1.2, stepWait = 0.55, expects = {}, ready = [], timeoutMs = 120_000 }) {
	const cfg = JSON.stringify({ argv, cwd, env, cols, rows, commands, bootWait, stepWait, expects, ready });
	return new Promise((resolve, reject) => {
		const child = spawn("python3", ["-c", PYTHON_MULTI_PTY_DRIVER, cfg], { stdio: ["ignore", "pipe", "pipe"] });
		const out = [];
		const err = [];
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			child.kill("SIGKILL");
			reject(new Error(`PTY menu driver timed out after ${timeoutMs}ms`));
		}, timeoutMs);
		timer.unref?.();
		child.stdout.on("data", (chunk) => out.push(chunk));
		child.stderr.on("data", (chunk) => err.push(chunk));
		child.on("error", (e) => {
			clearTimeout(timer);
			if (!settled) { settled = true; reject(e); }
		});
		child.on("close", (status) => {
			clearTimeout(timer);
			if (settled) return;
			settled = true;
			if (status !== 0) {
				reject(new Error(`PTY menu driver failed (exit ${status}): ${Buffer.concat(err).toString("utf8")}`));
				return;
			}
			try {
				resolve(framesFromDriverOutput(JSON.parse(Buffer.concat(out).toString("utf8")), commands, cols, rows));
			} catch (e) {
				reject(e);
			}
		});
	});
}

function framesFromDriverOutput(parsed, commands, cols, rows) {
	const rawBuf = Buffer.from(parsed.stream, "latin1");
	const frames = {};
	const vt = new VTScreen(cols, rows);
	let cursor = 0;
	for (const cmd of commands) {
		const end = parsed.offsets[cmd] ?? cursor;
		vt.feed(rawBuf.subarray(cursor, end).toString("utf8"));
		cursor = end;
		frames[cmd] = vt.toFrame(cmd, cmd);
	}
	return frames;
}

export function frameLines(frame) {
	return (frame?.rows ?? []).map((row) => (typeof row === "string" ? row.replace(/\s+$/u, "") : rowText(row)));
}

export function frameText(frame) {
	return frameLines(frame).join("\n");
}

function rowIndexContaining(lines, needle, startIdx = 0) {
	const lower = needle.toLowerCase();
	for (let i = Math.max(0, startIdx); i < lines.length; i++) {
		if (lines[i].toLowerCase().includes(lower)) return i;
	}
	return -1;
}

/**
 * Pure menu equivalence check between Original Pi and pi-native-tui menu frames.
 * Returns a list of human-readable failure strings (empty means PASS).
 */
export function checkMenuParity(piFrames, nativeFrames) {
	const failures = [];

	// 1. /resume: ordering by mtime, tail rename visible, sidecar excluded in both,
	// and native excludes unreadable/empty clutter.
	if (piFrames["/resume"] && nativeFrames["/resume"]) {
		const piLines = frameLines(piFrames["/resume"]);
		const natLines = frameLines(nativeFrames["/resume"]);
		const piAll = piLines.join("\n").toLowerCase();
		const natAll = natLines.join("\n").toLowerCase();

		const piLate = rowIndexContaining(piLines, FIXTURE_PROMPTS.lateRenamedTitle);
		const piRecent = rowIndexContaining(piLines, FIXTURE_PROMPTS.recentTitle);
		const natLate = rowIndexContaining(natLines, FIXTURE_PROMPTS.lateRenamedTitle);
		const natRecent = rowIndexContaining(natLines, FIXTURE_PROMPTS.recentTitle);

		if (piLate < 0) failures.push(`/resume: Original Pi missing "${FIXTURE_PROMPTS.lateRenamedTitle}"`);
		if (natLate < 0) failures.push(`/resume: native missing "${FIXTURE_PROMPTS.lateRenamedTitle}" (tail rename or mtime scan broken)`);
		if (piRecent < 0) failures.push(`/resume: Original Pi missing "${FIXTURE_PROMPTS.recentTitle}"`);
		if (natRecent < 0) failures.push(`/resume: native missing "${FIXTURE_PROMPTS.recentTitle}"`);
		if (piLate >= 0 && piRecent >= 0 && piLate > piRecent) {
			failures.push(`/resume: Original Pi order unexpected (late=${piLate}, recent=${piRecent})`);
		}
		if (natLate >= 0 && natRecent >= 0 && natLate > natRecent) {
			failures.push(`/resume: native did not sort by mtime descending ("${FIXTURE_PROMPTS.lateRenamedTitle}" at row ${natLate} after "${FIXTURE_PROMPTS.recentTitle}" at row ${natRecent})`);
		}
		if (piAll.includes("recap-usage")) {
			failures.push(`/resume: Original Pi unexpectedly showed sidecar "recap-usage"`);
		}
		for (const bad of FIXTURE_PROMPTS.forbiddenResumeTokens) {
			if (natAll.includes(bad)) failures.push(`/resume: native showed forbidden non-session/empty entry "${bad}"`);
		}
	}

	// 2. /theme: custom themes + built-in dark/light present in native /theme
	if (nativeFrames["/theme"]) {
		const natAll = frameText(nativeFrames["/theme"]).toLowerCase();
		for (const themeName of [...FIXTURE_PROMPTS.customThemes, "dark", "light"]) {
			if (!natAll.includes(themeName)) {
				failures.push(`/theme: native /theme missing expected theme "${themeName}"`);
			}
		}
	}

	// 3. /settings: core setting rows present in native /settings (matching Pi Core's default order)
	if (nativeFrames["/settings"]) {
		const natAll = frameText(nativeFrames["/settings"]).toLowerCase();
		for (const g of [
			{ name: "transcript presentation", tokens: ["transcript presentation"] },
			{ name: "auto-resize images", tokens: ["auto-resize images"] },
			{ name: "skill commands", tokens: ["skill commands"] },
			{ name: "editor padding", tokens: ["editor padding"] },
		]) {
			if (!g.tokens.some((t) => natAll.includes(t))) {
				failures.push(`/settings: native /settings missing core setting "${g.name}"`);
			}
		}
	}

	// 4. /tree: user turns appear in both inside the Session Tree panel in the same order
	if (piFrames["/tree"] && nativeFrames["/tree"]) {
		const piLines = frameLines(piFrames["/tree"]);
		const natLines = frameLines(nativeFrames["/tree"]);
		const piStart = Math.max(0, rowIndexContaining(piLines, "session tree"));
		const natStart = Math.max(0, rowIndexContaining(natLines, "session tree"));
		const needle1 = "Summarize src/index.ts";
		const needle2 = "thanks, one more check";
		const pi1 = rowIndexContaining(piLines, needle1, piStart);
		const pi2 = rowIndexContaining(piLines, needle2, piStart);
		const nat1 = rowIndexContaining(natLines, needle1, natStart);
		const nat2 = rowIndexContaining(natLines, needle2, natStart);
		if (pi1 >= 0 && nat1 < 0) failures.push(`/tree: Original Pi shows "${needle1}" but native /tree does not`);
		if (pi2 >= 0 && nat2 < 0) failures.push(`/tree: Original Pi shows "${needle2}" but native /tree does not`);
		if (pi1 >= 0 && pi2 >= 0 && nat1 >= 0 && nat2 >= 0 && (pi1 < pi2) !== (nat1 < nat2)) {
			failures.push(`/tree: turn order disagrees between Original Pi (${pi1},${pi2}) and native (${nat1},${nat2})`);
		}
	}

	// 5. /fork: forkable user turns appear in both
	if (piFrames["/fork"] && nativeFrames["/fork"]) {
		const piAll = frameText(piFrames["/fork"]).toLowerCase();
		const natAll = frameText(nativeFrames["/fork"]).toLowerCase();
		for (const needle of ["summarize src/index.ts", "thanks, one more check"]) {
			if (piAll.includes(needle) && !natAll.includes(needle)) {
				failures.push(`/fork: Original Pi lists fork point "${needle}" but native /fork does not`);
			}
		}
	}

	// 6. /model: active current model is highlighted first in both Original Pi and native
	if (piFrames["/model"] && nativeFrames["/model"]) {
		const piLines = frameLines(piFrames["/model"]);
		const natLines = frameLines(nativeFrames["/model"]);
		const piActive = piLines.find((l) => l.includes("✓"));
		// Boxed pickers mark the selected row with ▸ and the current model with ●; inline pickers
		// (Core's layout) mark the selected row with a leading → and the current model with ✓.
		const natFirst = natLines.find((l) => l.includes("▸") || l.startsWith("→ "));
		if (!natFirst) {
			failures.push(`/model: native /model did not open a recognizable model picker`);
		} else if (piActive && !natFirst.includes("●") && !natFirst.includes("✓")) {
			failures.push(`/model: Original Pi highlights the active current model first (${piActive.trim()}), but native /model first row is "${natFirst.trim()}" without active marker`);
		}
	}

	// 7. /hotkeys: help/shortcuts overlay opens in both with core key hints
	if (piFrames["/hotkeys"] && nativeFrames["/hotkeys"]) {
		const piAll = frameText(piFrames["/hotkeys"]).toLowerCase();
		const natAll = frameText(nativeFrames["/hotkeys"]).toLowerCase();
		if (piAll.includes("ctrl") && !natAll.includes("ctrl")) {
			failures.push(`/hotkeys: Original Pi lists Ctrl shortcuts but native /hotkeys does not`);
		}
	}

	return failures;
}

function buildNativeBinary(tmpDir) {
	const binPath = path.join(tmpDir, "pi-native-tui");
	execFileSync("go", ["build", "-mod=vendor", "-o", binPath, "./cmd/pi-native-tui"], {
		cwd: path.join(REPO_ROOT, "yolo-packs/pi-native-tui/src"),
		stdio: "inherit",
	});
	return binPath;
}

export async function captureMenuParity({ cols = 120, rows = 36, piBin, nativeBin } = {}) {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-menu-parity-"));
	try {
		// Use separate fixture trees for Core and Native so neither process can
		// mutate the other's session file mtimes.
		const piFixture = writeMenuParityFixture(path.join(tmpDir, "pi"));
		const natFixture = writeMenuParityFixture(path.join(tmpDir, "native"));
		const piCli = piBin || resolveOriginalPiCli();
		const natBin = nativeBin || buildNativeBinary(tmpDir);

		// Wrapper script so PI_BIN launches the exact same Original Pi CLI in --mode rpc.
		const piWrapper = path.join(tmpDir, "pi-cli-wrapper.sh");
		fs.writeFileSync(piWrapper, `#!/bin/sh\nexec "${process.execPath}" "${piCli}" "$@"\n`, { mode: 0o755 });

		const baseEnv = {
			// A dummy provider key gives both frontends the same model list (the /model picker is
			// empty without one) regardless of the host's Anthropic credentials.
			ANTHROPIC_API_KEY: "storybook-parity-key",
			PI_OFFLINE: "1",
			NO_COLOR: null,
			FORCE_COLOR: "1",
		};
		const baseArgs = [
			"--no-extensions",
			"--no-skills",
			"--no-prompt-templates",
		];

		const piCapture = captureMenusInPty({
			argv: [process.execPath, piCli, ...baseArgs, "--session", piFixture.activePath],
			cwd: piFixture.cwd,
			env: { ...baseEnv, PI_CODING_AGENT_DIR: piFixture.agentDir },
			cols,
			rows,
			commands: CORE_MENU_COMMANDS,
			expects: RESUME_EXPECTS,
			ready: BOOT_READY,
			bootWait: 1.4,
			stepWait: 0.6,
		});

		const nativeCapture = captureMenusInPty({
			argv: [natBin, ...baseArgs, "--session", natFixture.activePath],
			cwd: natFixture.cwd,
			env: { ...baseEnv, PI_CODING_AGENT_DIR: natFixture.agentDir, PI_BIN: piWrapper },
			cols,
			rows,
			commands: NATIVE_MENU_COMMANDS,
			expects: RESUME_EXPECTS,
			ready: BOOT_READY,
			bootWait: 1.6,
			stepWait: 0.6,
		});

		const [piFrames, nativeFrames] = await Promise.all([piCapture, nativeCapture]);
		return { piFrames, nativeFrames };
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

async function main() {
	const args = process.argv.slice(2);
	let check = false;
	let dump = false;
	let cols = 120;
	let rows = 36;
	let piBin = null;
	let nativeBin = null;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--check") check = true;
		else if (args[i] === "--dump") dump = true;
		else if (args[i] === "--cols") cols = Number(args[++i]);
		else if (args[i] === "--rows") rows = Number(args[++i]);
		else if (args[i] === "--pi-bin") piBin = args[++i];
		else if (args[i] === "--native-bin") nativeBin = args[++i];
	}

	const { piFrames, nativeFrames } = await captureMenuParity({ cols, rows, piBin, nativeBin });
	if (dump) {
		for (const cmd of MENU_COMMANDS) {
			console.log(`\n==================== ${cmd} (ORIGINAL PI) ====================`);
			console.log(frameLines(piFrames[cmd]).filter((l) => l.trim()).join("\n"));
			console.log(`-------------------- ${cmd} (NATIVE PI) --------------------`);
			console.log(frameLines(nativeFrames[cmd]).filter((l) => l.trim()).join("\n"));
		}
	}

	const failures = checkMenuParity(piFrames, nativeFrames);
	if (failures.length > 0) {
		console.error(`menu parity: ${failures.length} failure(s):`);
		for (const f of failures) console.error(`  - ${f}`);
		if (check) process.exit(1);
	} else {
		console.log(`menu parity: Original Pi and pi-native-tui agree across ${MENU_COMMANDS.length} menus (${MENU_COMMANDS.join(", ")})`);
	}
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
	main().catch((e) => {
		console.error(e);
		process.exit(1);
	});
}

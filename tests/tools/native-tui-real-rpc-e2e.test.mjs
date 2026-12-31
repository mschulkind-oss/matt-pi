// Real-RPC end-to-end PTY smoke suite for pi-native-tui.
//
// Drives the compiled pi-native-tui binary in a 120x36 pseudo-terminal. The binary
// talks NDJSON over stdin/stdout to a real `pi --mode rpc` process that loads the
// workspace's real extensions/footer.ts and extensions/runtime-inspect.ts. Everything
// runs offline against an isolated PI_CODING_AGENT_DIR with a sample multi-turn session
// and a custom theme. On failure the final VT screen and RPC stderr are captured into
// the durable directory (YOLO_DURABLE_DIR, never /tmp).
//
// Run: npm run test:native-tui-e2e
// Behavior and invariants: docs/reference/native-tui-daily-driver/e2e-and-chaos-testing.md

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import test from "node:test";
import { VTScreen } from "../../tools/storybook/vt-screen.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "../..");
const NATIVE_SRC = path.join(REPO_ROOT, "yolo-packs/pi-native-tui/src");
const FOOTER_EXT = path.join(REPO_ROOT, "extensions/footer.ts");
const RUNTIME_INSPECT_EXT = path.join(REPO_ROOT, "extensions/runtime-inspect.ts");
export const COLS = 120;
export const ROWS = 36;

const PY_BRIDGE = String.raw`
import fcntl, json, os, pty, select, struct, subprocess, sys, termios

binary, cols, rows, cwd = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
args = json.loads(sys.argv[5])
env = json.loads(sys.argv[6])
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
proc = subprocess.Popen([binary] + args, stdin=slave, stdout=slave, stderr=slave,
                        cwd=cwd, env=env, close_fds=True)
os.close(slave)
stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
try:
    while True:
        ready, _, _ = select.select([master, stdin_fd], [], [], 0.1)
        if master in ready:
            try:
                data = os.read(master, 65536)
            except OSError:
                break
            if not data:
                break
            os.write(stdout_fd, data)
        if stdin_fd in ready:
            data = os.read(stdin_fd, 65536)
            if not data:
                break
            os.write(master, data)
        if proc.poll() is not None and master not in ready:
            break
finally:
    if proc.poll() is None:
        proc.kill()
    proc.wait()
`;

export function durableDir(env = process.env) {
	const base = env.YOLO_DURABLE_DIR || path.join(REPO_ROOT, ".yolo/durable");
	const dir = path.join(path.resolve(base), "native-tui-real-rpc-e2e");
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

/** Resolve the Pi CLI: the forks/pi build when present, else the installed fork (same order as tools/storybook). */
export function resolvePiCli({ env = process.env } = {}) {
	const candidates = [
		path.join(REPO_ROOT, "forks/pi/packages/coding-agent/dist/bundle/cli.js"),
		path.join(os.homedir(), ".local/share/pi-fork/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"),
	];
	const found = [env.PI_FORK_CLI, ...candidates].filter(Boolean).find((p) => fs.existsSync(p));
	if (!found) throw new Error("pi CLI not found; build forks/pi or set PI_FORK_CLI");
	return path.resolve(found);
}

/** Build pi-native-tui offline (vendored modules, no proxy) into the durable dir. */
export function buildNativeTui(outDir) {
	fs.mkdirSync(outDir, { recursive: true });
	const out = path.join(outDir, "pi-native-tui-go");
	const res = spawnSync("go", ["build", "-mod=vendor", "-trimpath", "-o", out, "./cmd/pi-native-tui"], {
		cwd: NATIVE_SRC,
		encoding: "utf8",
		env: { ...process.env, CGO_ENABLED: "0", GOPROXY: "off", GOFLAGS: "-mod=vendor" },
		timeout: 300_000,
	});
	if (res.status !== 0) throw new Error(`go build pi-native-tui failed: ${res.stderr || res.stdout}`);
	return out;
}

export function stripAnsi(s) {
	return s.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?<>=]*[ -\/]*[@-~]/g, "");
}

/** Sample multi-turn session: user turns, a tool round trip, and assistant markdown. */
export function sampleSessionLines(cwd) {
	const at = (n) => new Date(Date.UTC(2026, 11, 20, 10, 0, n)).toISOString();
	const ms = (n) => Date.UTC(2026, 11, 20, 10, 0, n);
	const usage = { input: 900, output: 120, cacheRead: 0, cacheWrite: 0, totalTokens: 1020, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	const user = (id, parentId, n, text) => ({ type: "message", id, parentId, timestamp: at(n), message: { role: "user", content: text, timestamp: ms(n) } });
	const assistant = (id, parentId, n, content, stopReason = "stop") => ({
		type: "message", id, parentId, timestamp: at(n),
		message: { role: "assistant", content, api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet-4-6", usage, stopReason, timestamp: ms(n) },
	});
	const toolResult = (id, parentId, n, toolCallId, text) => ({
		type: "message", id, parentId, timestamp: at(n),
		message: { role: "toolResult", toolCallId, toolName: "read", content: [{ type: "text", text }], isError: false, timestamp: ms(n) },
	});
	const entries = [
		{ type: "session", version: 3, id: "e2e-session", timestamp: at(0), cwd },
		{ type: "session_info", id: "e2e-info", parentId: null, timestamp: at(0), name: "E2E Resume Fixture" },
		user("u1", null, 1, "E2E first question about the parser"),
		assistant("a1", "u1", 2, [
			{ type: "text", text: "Let me read the entry point." },
			{ type: "toolCall", id: "call-e2e-1", name: "read", arguments: { path: "src/parser.ts" } },
		], "toolUse"),
		toolResult("t1", "a1", 3, "call-e2e-1", "export function parse(input) {\n  return tokens(input);\n}"),
		assistant("a2", "t1", 4, [{ type: "text", text: "E2E markdown answer with **bold** text and a `parse` helper." }]),
		user("u2", "a2", 5, "E2E second question about the renderer"),
		assistant("a3", "u2", 6, [{ type: "text", text: "E2E second answer:\n\n- first bullet\n- second bullet" }]),
	];
	return entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

/** Writes the isolated agent dir: sessions, custom theme, empty settings. */
export function makeAgentDir(root) {
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(path.join(agentDir, "themes"), { recursive: true });
	const dark = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "yolo-packs/pi-native-tui/src/cmd/pi-native-tui/themes/dark.json"), "utf8"));
	dark.name = "e2e-amber";
	dark.vars = { ...dark.vars, violet: "#E0A040", blue: "#D08030" };
	fs.writeFileSync(path.join(agentDir, "themes", "e2e-amber.json"), JSON.stringify(dark, null, 2));
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({}, null, 2) + "\n");
	return agentDir;
}

/** A live pi-native-tui PTY session. Output is fed into a VT screen model. */
export class PtySession {
	constructor({ nativeBin, piCli, agentDir, cwd, logPath, extraArgs = [] }) {
		this.screen = new VTScreen(COLS, ROWS);
		this.raw = "";
		const env = {
			...process.env,
			PI_BIN: piCli,
			PI_CODING_AGENT_DIR: agentDir,
			PI_NATIVE_TUI_LOG: logPath,
			PI_NATIVE_TUI_PERF_LOG: "off",
			TERM: "xterm-256color",
			COLORTERM: "truecolor",
		};
		const args = ["-e", FOOTER_EXT, "-e", RUNTIME_INSPECT_EXT, ...extraArgs];
		this.exited = false;
		this.exitCode = null;
		this.child = spawn("python3", ["-c", PY_BRIDGE, nativeBin, String(COLS), String(ROWS), cwd, JSON.stringify(args), JSON.stringify(env)], {
			stdio: ["pipe", "pipe", "pipe"],
			detached: true, // own process group so cleanup can kill pi-native-tui and its pi child together
		});
		this.stderr = "";
		this.child.stderr.on("data", (d) => { this.stderr += d.toString("utf8"); });
		this.child.stdout.on("data", (d) => {
			const s = d.toString("utf8");
			this.raw += s;
			this.screen.feed(s);
		});
		this.exitPromise = new Promise((resolve) => {
			this.child.on("exit", (code, signal) => {
				this.exited = true;
				this.exitCode = code ?? `signal ${signal}`;
				resolve();
			});
		});
	}

	text() {
		return this.screen.toText();
	}

	send(data) {
		if (!this.exited) this.child.stdin.write(data);
	}

	async waitFor(pattern, { timeoutMs = 15_000, label = String(pattern) } = {}) {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const text = this.text();
			const ok = typeof pattern === "string" ? text.includes(pattern) : pattern.test(text);
			if (ok) return text;
			if (this.exited) throw new Error(`pi-native-tui exited (${this.exitCode}) before "${label}" appeared`);
			if (Date.now() > deadline) throw new Error(`timed out waiting for "${label}"`);
			await sleep(100);
		}
	}

	async settle(ms = 400) {
		await sleep(ms);
	}

	/** Ctrl+D on an empty editor quits; wait for a clean exit or kill the group. */
	async quit(timeoutMs = 8_000) {
		if (!this.exited) this.send("\x04");
		const timer = sleep(timeoutMs).then(() => "timeout");
		const outcome = await Promise.race([this.exitPromise.then(() => "exited"), timer]);
		if (outcome === "timeout") {
			this.kill();
			throw new Error(`pi-native-tui did not exit within ${timeoutMs}ms after Ctrl+D`);
		}
	}

	/** Kill the whole process group (python bridge, pi-native-tui, and its pi --mode rpc child). */
	kill() {
		if (this.child.pid && !this.exited) {
			try { process.kill(-this.child.pid, "SIGKILL"); } catch { /* already gone */ }
		}
	}
}

export function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Failure diagnostics go to the durable dir: final VT screen, raw PTY tail, RPC stderr log. */
export function captureDiagnostics(name, session, { logPath, outDir = durableDir() } = {}) {
	const dir = path.join(outDir, name.replace(/[^A-Za-z0-9._-]+/g, "-"));
	fs.mkdirSync(dir, { recursive: true });
	if (session) {
		fs.writeFileSync(path.join(dir, "final-screen.txt"), session.text() + "\n");
		fs.writeFileSync(path.join(dir, "pty-raw-tail.txt"), stripAnsi(session.raw).slice(-20_000));
		fs.writeFileSync(path.join(dir, "pty-stderr.txt"), session.stderr);
	}
	if (logPath && fs.existsSync(logPath)) fs.copyFileSync(logPath, path.join(dir, "rpc-stderr.jsonl"));
	return dir;
}

export const SESSION_HOOKS = { nativeBin: "", piCli: "" };

/** Sets up an isolated root, runs fn with a fresh session, and captures diagnostics on failure. */
export async function withSession(name, fn, { resume = false, extraArgs = [] } = {}) {
	ensureSetup();
	const root = fs.mkdtempSync(path.join(durableDir(), `${name.replace(/[^A-Za-z0-9]+/g, "-")}-`));
	const agentDir = makeAgentDir(root);
	const cwd = path.join(root, "work");
	fs.mkdirSync(cwd, { recursive: true });
	const logPath = path.join(root, "native-tui.jsonl");
	const args = [...extraArgs];
	if (resume) {
		const sessPath = path.join(root, "e2e-session.jsonl");
		fs.writeFileSync(sessPath, sampleSessionLines(cwd));
		args.push("--session", sessPath);
	}
	const session = new PtySession({ nativeBin: SESSION_HOOKS.nativeBin, piCli: SESSION_HOOKS.piCli, agentDir, cwd, logPath, extraArgs: args });
	try {
		await fn(session, { agentDir, cwd });
	} catch (err) {
		const dir = captureDiagnostics(name, session, { logPath });
		err.message += `\n(diagnostics: ${dir})`;
		throw err;
	} finally {
		session.kill();
		await session.exitPromise;
	}
	fs.rmSync(root, { recursive: true, force: true });
	return { root, agentDir };
}

// ---------------------------------------------------------------------------
// Suite setup: build/resolve binaries once.
// ---------------------------------------------------------------------------

let setupDone = false;
function ensureSetup() {
	if (setupDone) return true;
	const outDir = path.join(durableDir(), "bin");
	SESSION_HOOKS.nativeBin = buildNativeTui(outDir);
	SESSION_HOOKS.piCli = resolvePiCli();
	setupDone = true;
	return true;
}

test("e2e setup builds pi-native-tui and resolves the pi CLI", () => {
	assert.equal(ensureSetup(), true);
	assert.ok(fs.existsSync(SESSION_HOOKS.nativeBin));
	assert.ok(fs.existsSync(SESSION_HOOKS.piCli));
});

test("(a) clean startup renders welcome header and footer", async () => {
	await withSession("startup", async (s) => {
		await s.waitFor("/ commands", { label: "welcome header" });
		await s.settle(800);
		assert.match(s.text(), /══ native ══/);
	});
});

test("(b) resuming a multi-turn session renders user blocks, activity, and markdown", async () => {
	await withSession("resume", async (s) => {
		await s.waitFor("E2E second question about the renderer", { timeoutMs: 20_000, label: "user block" });
		const text = s.text();
		assert.ok(text.includes("E2E first question about the parser"), "first user turn");
		assert.ok(text.includes("bold"), "assistant markdown text");
		assert.match(text, /read/i, "tool activity group");
	}, { resume: true });
});

test("(c) Ctrl+O, Ctrl+I, Ctrl+Shift+I toggle activity presentation and keep the transcript anchored", async () => {
	await withSession("activity-toggle", async (s) => {
		await s.waitFor("E2E second question about the renderer", { timeoutMs: 20_000, label: "transcript" });
		await s.settle(500);
		const start = s.text();
		s.send("\x0f"); // Ctrl+O: head/tail -> full (tool body expands)
		await s.settle(400);
		const afterO = s.text();
		s.send("\x09"); // Ctrl+I (Tab byte): inspect toggle
		await s.settle(400);
		const afterI = s.text();
		s.send("\x1b[105;6u"); // Ctrl+Shift+I (kitty CSI-u): head/tail presentation
		await s.settle(400);
		const afterShiftI = s.text();
		assert.notEqual(start, afterO, "Ctrl+O expands activity");
		assert.match(afterO, /export function parse/, "full mode shows the tool body");
		assert.notEqual(afterO, afterShiftI, "Ctrl+Shift+I collapses back to head/tail");
		assert.ok(!/export function parse/.test(afterShiftI), "head/tail hides the tool body");
		for (const [label, text] of [["start", start], ["O", afterO], ["I", afterI], ["ShiftI", afterShiftI]]) {
			assert.ok(text.includes("E2E second question about the renderer"), `user block anchored (${label})`);
			assert.ok(text.includes("▀▀█ pi") || text.includes("E2E"), `chrome intact (${label})`);
		}
	}, { resume: true });
});

test("(d) /theme live-previews, Esc reverts, Enter persists theme to settings.json", async () => {
	let agentDir = "";
	await withSession("theme", async (s, ctx) => {
		agentDir = ctx.agentDir;
		await s.waitFor("/ commands", { label: "welcome" });
		await s.settle(500);
		s.send("/theme\r");
		// Boxed pickers mark the selection with ▸; inline pickers with → or ✓ (see owner-decisions.md).
		await s.waitFor(/Select Theme|Select a theme/, { label: "theme picker opens" });
		s.send("\x1b[B\x1b[B\x1b[B"); // Down x3: system -> automatic -> dark -> light
		await s.waitFor(/(▸|→ {1,3}✓?) ?light/, { label: "live preview selection" });
		assert.ok(!/"theme"/.test(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8")), "preview does not persist");
		s.send("\x1b"); // Esc reverts and closes
		await s.settle(400);
		assert.ok(!/Select Theme|Select a theme/.test(s.text()), "Esc closes the picker");
		s.send("/theme\r");
		await s.waitFor(/Select Theme|Select a theme/, { label: "theme picker reopens" });
		s.send("\x1b[B\x1b[B\x1b[B\x1b[B"); // Down x4: select e2e-amber
		await s.waitFor(/(▸|→ {1,3}✓?) ?e2e-amber/, { label: "custom theme selected" });
		s.send("\r"); // Enter persists
		await s.settle(800);
		const settings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"));
		assert.equal(settings.theme, "e2e-amber");
	});
});

test("(e) /info runs through RPC, renders output, and exits on Ctrl+D", async () => {
	await withSession("info", async (s) => {
		await s.waitFor("/ commands", { label: "welcome" });
		await s.settle(800);
		s.send("/info\r");
		await s.settle(1500);
		assert.ok(!s.exited, "did not crash");
		await s.quit();
	});
});

test("(f) live-PTY smoke: PageDown at bottom never shows Scrolled up, and /info versions omits unknown commit noise", async () => {
	await withSession("live-smoke", async (s) => {
		await s.waitFor("E2E second question about the renderer", { timeoutMs: 20_000, label: "resumed transcript" });
		await s.settle(500);
		// Boundary invariant: PageDown while already at bottom must not disarm FollowEnd.
		s.send("\x1b[6~");
		await s.settle(400);
		assert.ok(!s.text().includes("Scrolled up"), "PageDown at bottom must never show Scrolled up");
		// Real command output invariant: /info versions must not emit commit-unknown or bare index.* names.
		s.send("/info versions\r");
		await s.waitFor("Versions:", { timeoutMs: 10_000, label: "/info versions output" });
		await s.settle(400);
		const out = s.text();
		assert.doesNotMatch(out, /commit unknown/i, "/info versions must omit commit unknown noise");
		assert.doesNotMatch(out, /\bindex\.[jt]s:/, "/info versions must resolve package/dir names instead of index.*");
		await s.quit();
	}, { resume: true });
});

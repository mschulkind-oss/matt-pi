import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, test } from "node:test";
import { runInNewContext } from "node:vm";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createOrcaProgressTab, resolveOrcaCommand } from "../../src/runs/shared/orca-progress-tabs.ts";
import { resolvePiSessionId } from "../../src/shared/session-identity.ts";
import { TEMP_ROOT_DIR } from "../../src/shared/types.ts";
import { writeNodeCommand } from "../support/node-command.ts";

const tempDirs: string[] = [];

/** Per-run observer manifests under the runtime root, never inside the worktree. */
function observerManifestDir(): string {
	return path.join(TEMP_ROOT_DIR, "orca-progress", "views");
}

/**
 * The manifest this test's own tab wrote. The directory is shared, and a watchdog left by an
 * earlier test can rewrite its own (already removed) manifest late, so never take the first entry.
 */
function ownManifestName(worktree: string): string {
	const manifestDir = observerManifestDir();
	const names = fs.readdirSync(manifestDir).filter((name) => {
		if (!name.endsWith(".json")) return false;
		try { return JSON.parse(fs.readFileSync(path.join(manifestDir, name), "utf-8")).worktree === path.resolve(worktree); } catch { return false; }
	});
	assert.equal(names.length, 1, "exactly one observer manifest belongs to this worktree");
	return names[0]!;
}

function removeProgressFiles(prefix: string): void {
	const root = path.join(TEMP_ROOT_DIR, "orca-progress");
	if (!fs.existsSync(root)) return;
	for (const name of fs.readdirSync(root)) {
		if (name.startsWith(prefix)) fs.rmSync(path.join(root, name), { force: true });
	}
}

afterEach(() => {
	const progressRoot = path.join(TEMP_ROOT_DIR, "orca-progress");
	for (const dir of tempDirs.splice(0)) {
		let scope = path.resolve(dir);
		try { scope = fs.realpathSync(dir); } catch { /* use the lexical path */ }
		const key = createHash("sha256").update(scope).digest("hex").slice(0, 20);
		fs.rmSync(path.join(progressRoot, `counter-${key}`), { force: true });
		fs.rmSync(path.join(progressRoot, `counter-${key}.lock`), { recursive: true, force: true });
		if (fs.existsSync(progressRoot)) {
			for (const name of fs.readdirSync(progressRoot)) {
				if (name.startsWith(`create-${key}-`) && (name.endsWith(".ready") || name.endsWith(".pending"))) fs.rmSync(path.join(progressRoot, name), { force: true });
			}
		}
		fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	}
	removeProgressFiles("progress-");
	removeProgressFiles("disabled-run-");
	removeProgressFiles("standalone-pi-");
	const manifestDir = observerManifestDir();
	if (fs.existsSync(manifestDir)) for (const name of fs.readdirSync(manifestDir)) if (name.endsWith(".json")) fs.rmSync(path.join(manifestDir, name), { force: true });
});

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-orca-tabs-test-"));
	// Own the observer scope even when durable test scratch lives under a Git checkout.
	// Orca only needs this directory marker, not a working Git repository.
	fs.mkdirSync(path.join(dir, ".git"));
	tempDirs.push(dir);
	return dir;
}

async function waitForFile(file: string, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!fs.existsSync(file)) {
		if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${file}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

function progressFile(prefix: string, suffix: ".log" | ".done"): string {
	const root = path.join(TEMP_ROOT_DIR, "orca-progress");
	const name = fs.readdirSync(root).find((candidate) => candidate.startsWith(prefix) && candidate.endsWith(suffix));
	assert.ok(name, `Expected ${suffix} file for ${prefix}`);
	return path.join(root, name);
}

function captureCommand(command: string, cwd: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, { cwd, shell: true, stdio: ["ignore", "pipe", "pipe"] });
		let output = "";
		child.stdout.setEncoding("utf-8");
		child.stdout.on("data", (chunk: string) => { output += chunk; });
		child.once("error", reject);
		child.once("close", (code) => code === 0 ? resolve(output) : reject(new Error(`Viewer exited ${code}: ${output}`)));
	});
}

function writeCaptureOrca(dir: string): string {
	// Write then rename: waitForFile sees the name appear, so a plain write could be read while still empty.
	return writeNodeCommand(dir, "orca",
		"const fs=require('fs');const capture=process.env.ORCA_TEST_CAPTURE;fs.writeFileSync(capture+'.tmp',JSON.stringify(process.argv.slice(2)));fs.renameSync(capture+'.tmp',capture)");
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'"'"'`)}'`;
}

test("Orca progress tabs are disabled on Windows", { skip: process.platform === "win32" ? undefined : "Windows-only platform boundary" }, () => {
	const dir = tempDir();
	assert.equal(createOrcaProgressTab({
		cwd: dir,
		runId: "windows-disabled",
		agent: "worker",
		index: 0,
		config: { enabled: true },
		command: process.execPath,
	}), undefined);
});

test("resolveOrcaCommand only returns executable commands", () => {
	const dir = tempDir();
	const executable = writeNodeCommand(dir, "orca", "process.exit(0)");
	assert.equal(resolveOrcaCommand({ PATH: dir, PATHEXT: ".CMD" }), executable);
	assert.equal(resolveOrcaCommand({ PATH: "", PI_SUBAGENT_ORCA_BINARY: path.join(dir, "missing") }), undefined);
});

test("an unavailable Orca command leaves native execution untouched", () => {
	const dir = tempDir();
	assert.equal(createOrcaProgressTab({
		cwd: dir,
		runId: "missing-orca",
		agent: "worker",
		index: 0,
		config: { enabled: true },
		env: { PATH: "", PI_SUBAGENT_ORCA_BINARY: path.join(dir, "missing") },
	}), undefined);
});

test("standalone Pi executables use PATH Node for the watchdog and viewer", { skip: process.platform === "win32" ? "Orca progress tabs are not supported on Windows" : undefined }, async () => {
	const dir = tempDir();
	const capture = path.join(dir, "capture.json");
	const fakeOrca = writeCaptureOrca(dir);
	const fakePi = path.join(dir, "pi");
	const originalExecPath = process.execPath;
	try {
		process.execPath = fakePi;
		const tab = createOrcaProgressTab({
			cwd: dir,
			runId: "standalone-pi",
			agent: "worker",
			index: 0,
			config: { enabled: true },
			command: fakeOrca,
			env: { ...process.env, ORCA_TEST_CAPTURE: capture },
		});
		assert.ok(tab);
		tab.finish("failed");
		await waitForFile(capture);
		const args = JSON.parse(fs.readFileSync(capture, "utf-8")) as string[];
		const viewer = args[args.indexOf("--command") + 1]!;
		assert.match(viewer, /^'node' '-e' /);
		assert.equal(viewer.includes(fakePi), false);
		assert.match(await captureCommand(viewer, dir), /failed/);
	} finally {
		process.execPath = originalExecPath;
	}
});

test("hung Orca terminal creation does not delay the owning process", { skip: process.platform === "win32" ? "Orca progress tabs are not supported on Windows" : undefined }, async () => {
	const dir = tempDir();
	const fakeOrca = writeNodeCommand(dir, "orca", "require('fs').writeFileSync(process.env.ORCA_TEST_PID, String(process.pid));setInterval(()=>{},1000)");
	const pidFile = path.join(dir, "orca.pid");
	const moduleUrl = new URL("../../src/runs/shared/orca-progress-tabs.ts", import.meta.url).href;
	const ownerScript = `import {createOrcaProgressTab} from ${JSON.stringify(moduleUrl)};const tab=createOrcaProgressTab({cwd:${JSON.stringify(dir)},runId:'progress-hung-owner',agent:'worker',index:0,config:{enabled:true},command:${JSON.stringify(fakeOrca)},env:{...process.env,ORCA_TEST_PID:${JSON.stringify(pidFile)}}});if(!tab)throw new Error('tab unavailable');`;
	const startedAt = Date.now();
	const owner = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", ownerScript], { cwd: dir, stdio: "ignore" });
	const ownerClosed = new Promise<number | null>((resolve, reject) => {
		owner.once("error", reject);
		owner.once("close", resolve);
	});
	let fakePid: number | undefined;
	try {
		assert.equal(await ownerClosed, 0);
		assert.ok(Date.now() - startedAt < 2_000, "the Orca observer delayed runner completion");
		await waitForFile(pidFile);
		fakePid = Number.parseInt(fs.readFileSync(pidFile, "utf-8"), 10);
		process.kill(fakePid, 0);
	} finally {
		if (fakePid !== undefined) {
			try { process.kill(fakePid, "SIGKILL"); } catch { /* already stopped */ }
		}
		if (owner.exitCode === null) owner.kill("SIGKILL");
	}
});

test("malformed optional observer metadata cannot break child execution", { skip: process.platform === "win32" ? "Orca progress tabs are not supported on Windows" : undefined }, async () => {
	const dir = tempDir();
	const capture = path.join(dir, "capture.json");
	const fakeOrca = writeCaptureOrca(dir);
	const tab = createOrcaProgressTab({
		cwd: dir,
		runId: undefined,
		agent: undefined,
		index: undefined,
		config: { enabled: true },
		command: fakeOrca,
		env: { ...process.env, ORCA_TEST_CAPTURE: capture },
	} as never);
	assert.ok(tab);
	await tab.finish("completed");
	// Capture precedes the watchdog's final manifest/queue writes; wait for its close.
	await tab.creationSettled;
	const args = JSON.parse(fs.readFileSync(capture, "utf-8")) as string[];
	assert.equal(args[args.indexOf("--title") + 1], "subagents · subagent · 1");
	const manifestDir = observerManifestDir();
	const manifestName = ownManifestName(dir);
	const manifest = JSON.parse(fs.readFileSync(path.join(manifestDir, manifestName), "utf-8"));
	assert.equal(manifest.state, "open");
	assert.equal(fs.existsSync(path.join(dir, ".pi")), false, "the observer manifest never lands in the worktree");
	const viewer = args[args.indexOf("--command") + 1]!;
	assert.match(await captureCommand(viewer, dir), /completed/);
	assert.equal(fs.existsSync(manifest.logPath), false);
	assert.equal(fs.existsSync(manifest.logPath.replace(/\.log$/, ".done")), false);
});

test("disabled Orca progress tabs do not invoke Orca", async () => {
	const dir = tempDir();
	const capture = path.join(dir, "capture.json");
	const fakeOrca = writeCaptureOrca(dir);
	const tab = createOrcaProgressTab({
		cwd: dir,
		runId: "disabled-run",
		agent: "worker",
		index: 0,
		config: { enabled: false },
		command: fakeOrca,
		env: { ...process.env, ORCA_TEST_CAPTURE: capture },
	});
	assert.equal(tab, undefined);
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(fs.existsSync(capture), false);
});

test("creationSettled publishes the final manifest after capture and finish", { skip: process.platform === "win32" ? "Orca progress tabs are not supported on Windows" : undefined }, async () => {
	const dir = tempDir();
	const capture = path.join(dir, "capture.json");
	const release = path.join(dir, "release");
	const fakeOrca = writeNodeCommand(dir, "orca", [
		"const fs=require('fs');",
		"fs.writeFileSync(process.env.ORCA_TEST_CAPTURE, JSON.stringify(process.argv.slice(2)));",
		"const gate=setInterval(()=>{if(fs.existsSync(process.env.ORCA_TEST_RELEASE))clearInterval(gate)},20);",
	].join(""));
	const tab = createOrcaProgressTab({
		cwd: dir,
		runId: "progress-settlement",
		agent: "worker",
		index: 0,
		config: { enabled: true },
		command: fakeOrca,
		env: { ...process.env, ORCA_TEST_CAPTURE: capture, ORCA_TEST_RELEASE: release },
	});
	assert.ok(tab);
	let settled = false;
	void tab.creationSettled.then(() => { settled = true; });
	const manifestDir = observerManifestDir();
	const manifestPath = path.join(manifestDir, ownManifestName(dir));
	try {
		await waitForFile(capture);
		await tab.finish("completed");
		assert.equal(settled, false, "capture and log completion do not settle terminal creation");
		assert.equal(JSON.parse(fs.readFileSync(manifestPath, "utf-8")).state, "opening");
	} finally {
		fs.writeFileSync(release, "");
		await tab.creationSettled;
		await tab.finish("completed");
	}
	assert.equal(settled, true);
	assert.equal(JSON.parse(fs.readFileSync(manifestPath, "utf-8")).state, "open");
});

test("enabled tabs use a worktree sequence and successful Pi sessions get cleanup guidance", { skip: process.platform === "win32" ? "Orca progress tabs are not supported on Windows" : undefined }, async () => {
	const dir = tempDir();
	const capture = path.join(dir, "capture.json");
	const secondCapture = path.join(dir, "capture-2.json");
	const fakeOrca = writeCaptureOrca(dir);
	const runId = `progress-${Date.now()}`;
	const tab = createOrcaProgressTab({
		cwd: dir,
		runId,
		agent: "worker",
		index: 2,
		config: { enabled: true },
		command: fakeOrca,
		env: { ...process.env, ORCA_TEST_CAPTURE: capture },
	});
	assert.ok(tab);
	tab.append("starting\n");
	tab.event({ type: "tool_execution_start", toolName: "read", args: { path: "README.md" } });
	tab.event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done output" }] } as never });
	const sessionId = "019ffd40-4859-7015-94e4-7d15c31885ef";
	const sessionFile = path.join(dir, `session file's ${sessionId}.jsonl`);
	fs.writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: sessionId })}\n`);
	assert.equal(resolvePiSessionId(sessionFile), sessionId);
	assert.equal(resolvePiSessionId(path.join(dir, `missing_${sessionId}.jsonl`)), undefined);
	await tab.finish("completed", sessionFile);
	// Capture precedes the watchdog's final manifest/queue writes; wait for its close.
	await tab.creationSettled;
	const args = JSON.parse(fs.readFileSync(capture, "utf-8")) as string[];
	assert.deepEqual(args.slice(0, 2), ["terminal", "create"]);
	assert.equal(args[args.indexOf("--worktree") + 1], `path:${path.resolve(dir)}`);
	assert.equal(args[args.indexOf("--title") + 1], "subagents · worker · 1");
	const viewer = args[args.indexOf("--command") + 1];
	assert.ok(viewer.includes(process.execPath));
	assert.doesNotMatch(viewer, /(?:^|;)\s*exec\s/);
	assert.doesNotMatch(viewer, /(?:&|;)\s*exit(?:\s|$)/);

	const progressDir = path.join(TEMP_ROOT_DIR, "orca-progress");
	const manifestDir = observerManifestDir();
	const manifestName = fs.readdirSync(manifestDir).find((name) => name.startsWith(`${runId}-2-`) && name.endsWith(".json"));
	assert.ok(manifestName);
	const manifest = JSON.parse(fs.readFileSync(path.join(manifestDir, manifestName), "utf-8")) as Record<string, unknown>;
	assert.equal(manifest.kind, "orca-observer-view");
	assert.equal(manifest.role, "run");
	assert.equal(manifest.title, "subagents · worker · 1");
	assert.equal(manifest.state, "open");
	const log = fs.readdirSync(progressDir).find((name) => name.startsWith(`${runId}-2-`) && name.endsWith(".log"));
	assert.ok(log);
	const text = fs.readFileSync(path.join(progressDir, log), "utf-8");
	assert.match(text, /starting/);
	assert.match(text, /› read: README\.md/);
	assert.match(text, /done output/);
	const quotedSessionFile = `'${fs.realpathSync(sessionFile).replace(/'/g, `'"'"'`)}'`;
	assert.ok(text.includes(`completed. To remove the Pi session for this run, run rm -- ${quotedSessionFile}`));
	assert.doesNotMatch(text, /find ~\/\.pi\/agent\/sessions/);

	const nestedCwd = path.join(dir, "packages", "app");
	fs.mkdirSync(nestedCwd, { recursive: true });
	const secondTab = createOrcaProgressTab({
		cwd: nestedCwd,
		runId: `${runId}-second`,
		agent: "worker",
		index: 0,
		config: { enabled: true },
		command: fakeOrca,
		env: { ...process.env, ORCA_TEST_CAPTURE: secondCapture },
	});
	assert.ok(secondTab);
	await secondTab.finish("failed", sessionFile);
	await secondTab.creationSettled;
	const secondArgs = JSON.parse(fs.readFileSync(secondCapture, "utf-8")) as string[];
	assert.equal(secondArgs[secondArgs.indexOf("--title") + 1], "subagents · worker · 2");
	const secondLog = fs.readdirSync(progressDir).find((name) => name.startsWith(`${runId}-second-0-`) && name.endsWith(".log"));
	assert.ok(secondLog);
	const secondText = fs.readFileSync(path.join(progressDir, secondLog), "utf-8");
	assert.match(secondText, /failed/);
	assert.doesNotMatch(secondText, /To remove the Pi session/);
});

test("viewer strips split terminal control sequences across poll ticks", { skip: process.platform === "win32" ? "Orca progress tabs are not supported on Windows" : undefined }, async () => {
	const dir = tempDir();
	const capture = path.join(dir, "capture.json");
	const fakeOrca = writeCaptureOrca(dir);
	const runId = `progress-sanitize-${Date.now()}`;
	const tab = createOrcaProgressTab({
		cwd: dir,
		runId,
		agent: "worker",
		index: 0,
		config: { enabled: true },
		command: fakeOrca,
		env: { ...process.env, ORCA_TEST_CAPTURE: capture },
	});
	assert.ok(tab);
	await waitForFile(capture);
	const args = JSON.parse(fs.readFileSync(capture, "utf-8")) as string[];
	const viewer = args[args.indexOf("--command") + 1]!;
	const outputPromise = captureCommand(viewer, dir);
	await new Promise((resolve) => setTimeout(resolve, 200));
	tab.append("safe CSI \u001b[");
	await new Promise((resolve) => setTimeout(resolve, 200));
	tab.append("31mred OSC \u001b]0;secret");
	await new Promise((resolve) => setTimeout(resolve, 200));
	tab.append(" title\u0007visible OSC-ST \u001b]0;hidden\u001b\\after-osc DCS-ST \u001bPpayload\u001b\\after-dcs\u0000\u0001\r\t\u007f\n");
	tab.finish("failed");
	const output = await outputPromise;
	assert.match(output, /safe CSI red OSC visible OSC-ST after-osc DCS-ST after-dcs\n/);
	assert.doesNotMatch(output, /\u001b|31m|secret|title|hidden|payload|\u0000|\u0001|\r|\t|\u007f/);
});

test("viewer one-liner survives shells that collapse backslashes inside single quotes", { skip: process.platform === "win32" ? "Orca progress tabs are not supported on Windows" : undefined }, async () => {
	const dir = tempDir();
	const capture = path.join(dir, "capture.json");
	const fakeOrca = writeCaptureOrca(dir);
	const tab = createOrcaProgressTab({
		cwd: dir,
		runId: "progress-fish-quoting",
		agent: "worker",
		index: 0,
		config: { enabled: true },
		command: fakeOrca,
		env: { ...process.env, ORCA_TEST_CAPTURE: capture },
	});
	assert.ok(tab);
	await waitForFile(capture);
	const args = JSON.parse(fs.readFileSync(capture, "utf-8")) as string[];
	const viewer = args[args.indexOf("--command") + 1]!;
	// Orca runs --command through the user's login shell. fish collapses `\\`
	// inside single quotes to `\`, so a backslash in the viewer one-liner reaches
	// `node -e` as different source (unterminated string literal) and every progress
	// tab opens on a SyntaxError instead of the mirror.
	assert.equal(viewer.includes("\\"), false);
	await tab.finish("failed");
});

test("mirror output keeps small writes that hit stream backpressure before the byte limit", { skip: process.platform === "win32" ? "Orca progress tabs are not supported on Windows" : undefined }, async () => {
	const dir = tempDir();
	const capture = path.join(dir, "capture.json");
	const fakeOrca = writeCaptureOrca(dir);
	const runId = `progress-backpressure-${Date.now()}`;
	const tab = createOrcaProgressTab({
		cwd: dir,
		runId,
		agent: "worker",
		index: 0,
		config: { enabled: true },
		command: fakeOrca,
		env: { ...process.env, ORCA_TEST_CAPTURE: capture },
	});
	assert.ok(tab);
	for (let index = 0; index < 2_000; index++) tab.append(`line-${index.toString().padStart(4, "0")} ${"x".repeat(80)}\n`);
	tab.finish("completed");
	const log = progressFile(`${runId}-0-`, ".log");
	await waitForFile(log.replace(/\.log$/, ".done"));
	const text = fs.readFileSync(log, "utf-8");
	assert.match(text, /line-1999/);
	assert.doesNotMatch(text, /progress mirror truncated/);
});

test("same-worktree Orca creates wait for the previous numbered tab", { skip: process.platform === "win32" ? "Orca progress tabs are not supported on Windows" : undefined }, async () => {
	const dir = tempDir();
	const order = path.join(dir, "order.txt");
	const firstCapture = path.join(dir, "first.json");
	const secondCapture = path.join(dir, "second.json");
	const fakeOrca = writeNodeCommand(dir, "orca", [
		"const fs=require('fs');",
		"const args=process.argv.slice(2);",
		"const title=args[args.indexOf('--title')+1];",
		"if(title.endsWith(' · 1')){const until=Date.now()+400;while(Date.now()<until){};fs.writeFileSync(process.env.ORCA_TEST_FIRST,JSON.stringify(args));}",
		"else fs.writeFileSync(process.env.ORCA_TEST_SECOND,JSON.stringify(args));",
		"fs.appendFileSync(process.env.ORCA_TEST_ORDER,title+'\\n');",
	].join(""));
	const first = createOrcaProgressTab({
		cwd: dir,
		runId: "ordered-first",
		agent: "worker",
		index: 0,
		config: { enabled: true },
		command: fakeOrca,
		env: { ...process.env, ORCA_TEST_FIRST: firstCapture, ORCA_TEST_SECOND: secondCapture, ORCA_TEST_ORDER: order },
	});
	const second = createOrcaProgressTab({
		cwd: dir,
		runId: "ordered-second",
		agent: "reviewer",
		index: 0,
		config: { enabled: true },
		command: fakeOrca,
		env: { ...process.env, ORCA_TEST_FIRST: firstCapture, ORCA_TEST_SECOND: secondCapture, ORCA_TEST_ORDER: order },
	});
	assert.ok(first);
	assert.ok(second);
	await waitForFile(secondCapture);
	await Promise.all([first.creationSettled, second.creationSettled]);
	const titles = fs.readFileSync(order, "utf-8").trim().split("\n");
	assert.deepEqual(titles, ["subagents · worker · 1", "subagents · reviewer · 2"]);
	first.finish("failed");
	second.finish("failed");
});

test("a missing predecessor marker does not delay the next tab", { skip: process.platform === "win32" ? "Orca progress tabs are not supported on Windows" : undefined }, async () => {
	const dir = tempDir();
	const key = createHash("sha256").update(fs.realpathSync(dir)).digest("hex").slice(0, 20);
	const progressRoot = path.join(TEMP_ROOT_DIR, "orca-progress");
	fs.mkdirSync(progressRoot, { recursive: true, mode: 0o700 });
	const stalePending = path.join(progressRoot, `create-${key}-stale.pending`);
	fs.writeFileSync(path.join(progressRoot, `counter-${key}`), `4\n${stalePending}\n`, { encoding: "utf-8", mode: 0o600 });
	const capture = path.join(dir, "capture.json");
	const fakeOrca = writeCaptureOrca(dir);
	const startedAt = Date.now();
	const tab = createOrcaProgressTab({
		cwd: dir,
		runId: "stale-predecessor",
		agent: "worker",
		index: 0,
		config: { enabled: true },
		command: fakeOrca,
		env: { ...process.env, ORCA_TEST_CAPTURE: capture },
	});
	assert.ok(tab);
	await waitForFile(capture);
	assert.ok(Date.now() - startedAt < 2_000, "a missing predecessor delayed tab creation");
	const args = JSON.parse(fs.readFileSync(capture, "utf-8")) as string[];
	assert.equal(args[args.indexOf("--title") + 1], "subagents · worker · 5");
	tab.finish("failed");
});

test("queued same-worktree creates start their timeout when the predecessor becomes active", { skip: process.platform === "win32" ? "Orca progress tabs are not supported on Windows" : undefined }, async (t) => {
	const dir = tempDir();
	const now = Date.now();
	const invocations: { argv: string[]; watchdog: EventEmitter }[] = [];
	const events: string[] = [];
	const complete = new Map<string, () => void>();
	const mockSpawn = t.mock.method(childProcess, "spawn", (_command: string, argv: string[]) => {
		const watchdog = Object.assign(new EventEmitter(), { unref() {} });
		invocations.push({ argv, watchdog });
		return watchdog;
	});
	syncBuiltinESMExports();
	const tabs = [];
	try {
		for (const agent of ["worker", "reviewer", "scout"]) {
			const tab = createOrcaProgressTab({ cwd: dir, runId: `progress-queued-${agent}`, agent, index: 0, config: { enabled: true }, command: "fake-orca" });
			assert.ok(tab);
			tabs.push(tab);
		}
		assert.equal(invocations.length, 3);
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
		// Run the exact subprocess program against real worktree queue markers, but
		// give all watchdogs the same controllable clock and release Orca ourselves.
		for (const { argv, watchdog } of invocations) {
			const title = argv[argv.indexOf("--title") + 1]!;
			const subprocess = { argv: [process.execPath, ...argv.slice(2)], exitCode: 0 };
			const terminal = new EventEmitter();
			runInNewContext(argv[1]!, {
				process: subprocess, Date, clearTimeout,
				setTimeout(callback: () => void, delay: number) {
					if (delay === Number(subprocess.argv[1])) events.push(`arm timeout ${title}`);
					return setTimeout(callback, delay);
				},
				require(id: string) {
					if (id === "node:fs") return fs;
					assert.equal(id, "node:child_process");
					return { spawn() {
						events.push(`start ${title}`);
						complete.set(title, () => {
							events.push(`end ${title}`);
							terminal.emit("close", 0);
							watchdog.emit("close", subprocess.exitCode);
						});
						return Object.assign(terminal, { kill(signal: string) { events.push(`${signal} ${title}`); } });
					} };
				},
			});
		}
		const titles = ["subagents · worker · 1", "subagents · reviewer · 2", "subagents · scout · 3"];
		const expected: string[] = [];
		for (const [index, title] of titles.entries()) {
			expected.push(`start ${title}`, `arm timeout ${title}`);
			// Each of the first two creates takes less than its own timeout, but
			// the third has already queued for longer than a full create timeout.
			if (index < 2) t.mock.timers.tick(15_000);
			assert.deepEqual(events, expected);
			const close = complete.get(title);
			assert.ok(close);
			close();
			expected.push(`end ${title}`);
			t.mock.timers.tick(20); // The next watchdog observes its predecessor's ready marker.
		}
		t.mock.timers.tick(20_000);
		assert.deepEqual(events, expected);
		await Promise.all(tabs.map((tab) => tab.creationSettled));
	} finally {
		t.mock.timers.reset();
		try {
			await Promise.all(tabs.map((tab) => tab.finish("failed")));
		} finally {
			mockSpawn.mock.restore();
			syncBuiltinESMExports();
		}
	}
});

test("queued tabs defer cleanup until their terminal create settles", { skip: process.platform === "win32" ? "Orca progress tabs are not supported on Windows" : undefined }, async () => {
	const dir = tempDir();
	const firstCapture = path.join(dir, "first.json");
	const secondCapture = path.join(dir, "second.json");
	const cleanupLog = path.join(dir, "cleanup.log");
	const fakeOrca = writeNodeCommand(dir, "orca", [
		"const fs=require('fs');",
		"const args=process.argv.slice(2);",
		"const title=args[args.indexOf('--title')+1];",
		"const capture=title.endsWith(' · 1')?process.env.ORCA_TEST_FIRST:process.env.ORCA_TEST_SECOND;",
		"const delay=title.endsWith(' · 1')?800:0;",
		"setTimeout(()=>{fs.writeFileSync(capture+'.tmp',JSON.stringify(args));fs.renameSync(capture+'.tmp',capture)},delay);",
	].join(""));
	const fakePi = path.join(dir, "pi");
	fs.writeFileSync(fakePi, "#!/bin/sh\nexit 0\n", { encoding: "utf-8", mode: 0o755 });
	const fakeNode = path.join(dir, "node");
	fs.writeFileSync(fakeNode, [
		"#!/bin/sh",
		"case \"$2\" in",
		`*"deadline=Date.now()+Number(process.argv[1])"*) printf 'cleanup\\n' >> "\${ORCA_TEST_CLEANUP_LOG}" ;;`,
		"esac",
		`exec ${shellQuote(process.execPath)} "$@"`,
		"",
	].join("\n"), { encoding: "utf-8", mode: 0o755 });
	const originalExecPath = process.execPath;
	const originalCleanupLog = process.env.ORCA_TEST_CLEANUP_LOG;
	const originalPath = process.env.PATH;
	try {
		process.execPath = fakePi;
		process.env.PATH = `${dir}${path.delimiter}${originalPath ?? ""}`;
		process.env.ORCA_TEST_CLEANUP_LOG = cleanupLog;
		const env = { ...process.env, ORCA_TEST_FIRST: firstCapture, ORCA_TEST_SECOND: secondCapture, ORCA_TEST_CLEANUP_LOG: cleanupLog };
		const first = createOrcaProgressTab({ cwd: dir, runId: "cleanup-first", agent: "worker", index: 0, config: { enabled: true }, command: fakeOrca, env });
		const second = createOrcaProgressTab({ cwd: dir, runId: "cleanup-second", agent: "reviewer", index: 0, config: { enabled: true }, command: fakeOrca, env });
		assert.ok(first);
		assert.ok(second);
		second.finish("completed");
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.equal(fs.existsSync(cleanupLog), false, "cleanup started before queued terminal creation settled");
		await waitForFile(secondCapture);
		await waitForFile(cleanupLog);
		first.finish("failed");
	} finally {
		process.execPath = originalExecPath;
		process.env.PATH = originalPath;
		if (originalCleanupLog === undefined) delete process.env.ORCA_TEST_CLEANUP_LOG;
		else process.env.ORCA_TEST_CLEANUP_LOG = originalCleanupLog;
	}
});

test("create stdout preserves pretty-printed JSON in the observer manifest", { skip: process.platform === "win32" ? "Orca progress tabs are not supported on Windows" : undefined }, async () => {
	const dir = tempDir();
	const fakeOrca = writeNodeCommand(dir, "orca", "process.stdout.write(JSON.stringify({terminal:{handle:'term-pretty'}},null,2)+'\\n');");
	const runId = `progress-pretty-json-${Date.now()}`;
	const tab = createOrcaProgressTab({ cwd: dir, runId, agent: "worker", index: 0, config: { enabled: true }, command: fakeOrca });
	assert.ok(tab);
	await tab.creationSettled;
	const manifestDir = observerManifestDir();
	const manifestName = fs.readdirSync(manifestDir).find((name) => name.startsWith(`${runId}-0-`) && name.endsWith(".json"));
	assert.ok(manifestName);
	const manifest = JSON.parse(fs.readFileSync(path.join(manifestDir, manifestName), "utf-8")) as Record<string, unknown>;
	assert.deepEqual(manifest.orca, { terminal: { handle: "term-pretty" } });
	assert.equal(manifest.orcaRaw, undefined);
	tab.finish("failed");
});

test("mirror output truncates at a finite byte bound", { skip: process.platform === "win32" ? "Orca progress tabs are not supported on Windows" : undefined }, async () => {
	const dir = tempDir();
	const capture = path.join(dir, "capture.json");
	const fakeOrca = writeCaptureOrca(dir);
	const runId = `progress-bounded-${Date.now()}`;
	const tab = createOrcaProgressTab({
		cwd: dir,
		runId,
		agent: "worker",
		index: 0,
		config: { enabled: true },
		command: fakeOrca,
		env: { ...process.env, ORCA_TEST_CAPTURE: capture },
	});
	assert.ok(tab);
	tab.append("x".repeat(2 * 1024 * 1024));
	tab.append("must be dropped");
	tab.finish("completed");
	const log = progressFile(`${runId}-0-`, ".log");
	await waitForFile(log.replace(/\.log$/, ".done"));
	assert.ok(fs.statSync(log).size <= 1024 * 1024);
	const text = fs.readFileSync(log, "utf-8");
	assert.match(text, /progress mirror truncated at 1048576 bytes/);
	assert.doesNotMatch(text, /must be dropped/);
});

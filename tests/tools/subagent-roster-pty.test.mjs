// Real end-to-end live PTY visual test for the fixed-column `Background work`
// subagent footer roster below the editor.
//
// Drives BOTH real Original Pi Core AND real `pi-native-tui` (<-> real `pi --mode rpc`)
// in real 120x36 PTYs with real `forks/pi-subagents/index.ts` against a deterministic
// scripted SSE server (`tools/storybook/lockstep/sse-server.mjs`) and a tiny harness
// extension that seeds a live workflow + worker async run through the real
// `subagent:async-started` event and on-disk `status.json` watcher.
//
// Assertions run directly against the real rendered VT screen cells on both Core and
// Native (zero fake ctx.ui, zero whitespace-stripping, zero mocked RPC payloads).
//
// Run: node --test tests/tools/subagent-roster-pty.test.mjs

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { message, startSseServer, textBlock, toolUseBlock } from "../../tools/storybook/lockstep/sse-server.mjs";
import { trustLockstepWorkspace } from "../../tools/storybook/menu-parity.mjs";
import { resolveOriginalPiCli } from "../../tools/storybook/pi-pty-runner.mjs";
import { spawnPty } from "../../tools/storybook/pty-bridge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const NATIVE_SRC = path.join(REPO_ROOT, "yolo-packs/pi-native-tui/src");
const SUBAGENTS_EXT = path.join(REPO_ROOT, "forks/pi-subagents/index.ts");
const COLS = 120;
const ROWS = 36;

function durableDir(env = process.env) {
	const base = env.YOLO_DURABLE_DIR || path.join(REPO_ROOT, ".yolo/durable");
	const dir = path.join(path.resolve(base), "subagent-roster-pty");
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

function buildNativeTui(outDir) {
	if (process.env.PI_NATIVE_TUI_BIN && fs.existsSync(process.env.PI_NATIVE_TUI_BIN)) {
		return path.resolve(process.env.PI_NATIVE_TUI_BIN);
	}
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

function writeHarnessExtension(filePath) {
	const source = `import fs from "node:fs";
import path from "node:path";

export default function subagentRosterHarness(pi) {
	const baseUrl = process.env.LOCKSTEP_BASE_URL;
	if (baseUrl) {
		pi.registerProvider("anthropic", { baseUrl, apiKey: "lockstep-scripted" });
	}
	let currentSessionId = null;
	const resolveSessionId = (ctx) => ctx?.sessionManager?.getSessionFile?.() ?? ctx?.sessionManager?.getSessionId?.() ?? currentSessionId;
	pi.on("session_start", (_event, ctx) => {
		currentSessionId = resolveSessionId(ctx);
	});
	pi.registerTool({
		name: "seed_subagent_roster",
		label: "Seed subagent roster",
		description: "Seeds a live workflow and worker subagent run in PI_SUBAGENTS_TEMP_ROOT for PTY testing.",
		parameters: { type: "object", properties: {}, additionalProperties: false },
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const sessionId = resolveSessionId(ctx);
			if (!sessionId) throw new Error("missing sessionId");
			const tempRoot = process.env.PI_SUBAGENTS_TEMP_ROOT;
			if (!tempRoot) throw new Error("missing PI_SUBAGENTS_TEMP_ROOT");
			const asyncRoot = path.join(tempRoot, "async-subagent-runs");
			const now = Date.now();
			const wfId = "wf-auth";
			const wfDir = path.join(asyncRoot, wfId);
			const childId = "child-worker";
			const childDir = path.join(asyncRoot, childId);
			fs.mkdirSync(wfDir, { recursive: true });
			fs.mkdirSync(childDir, { recursive: true });

			fs.writeFileSync(
				path.join(wfDir, "status.json"),
				JSON.stringify({
					runId: wfId,
					sessionId,
					mode: "workflow",
					state: "running",
					pid: process.pid,
					startedAt: now - 125_000,
					lastUpdate: now,
				}, null, 2),
			);

			fs.writeFileSync(
				path.join(childDir, "status.json"),
				JSON.stringify({
					runId: childId,
					sessionId,
					parentWorkflowRunId: wfId,
					mode: "single",
					state: "running",
					pid: process.pid,
					startedAt: now - 65_000,
					lastUpdate: now,
					currentStep: 0,
					chainStepCount: 1,
					steps: [
						{
							index: 0,
							agent: "worker",
							label: "auth-patch",
							status: "running",
							startedAt: now - 65_000,
							model: "anthropic/claude-sonnet-4-5",
							thinking: "high",
							tokens: { input: 10_000, output: 2_400, total: 12_400, window: 8_200 },
							toolCount: 6,
							currentTool: "edit",
							lastActivityAt: now - 3_000,
							description: "Patch token refresh race",
						},
					],
				}, null, 2),
			);

			pi.events.emit("subagent:async-started", {
				id: wfId,
				pid: process.pid,
				sessionId,
				mode: "workflow",
				goal: "Ship auth fix",
				asyncDir: wfDir,
			});

			pi.events.emit("subagent:async-started", {
				id: childId,
				pid: process.pid,
				sessionId,
				parentWorkflowRunId: wfId,
				mode: "single",
				agent: "worker",
				agents: ["worker"],
				task: "Patch token refresh race",
				asyncDir: childDir,
			});

			return {
				content: [{ type: "text", text: "Seeded active workflow and worker subagent runs." }],
				details: { wfId, childId },
			};
		},
	});
}
`;
	fs.writeFileSync(filePath, source, "utf8");
}

/**
 * Extract the exact VT screen lines strictly below the editor's bottom border.
 * Preserves every space and column cell (no whitespace stripping).
 */
function linesBelowEditor(rawScreenText) {
	const lines = rawScreenText.split("\n");
	// The editor is framed by two wide horizontal rules (`─` or `═`). Find the bottom one.
	const ruleIndices = [];
	for (let i = 0; i < lines.length; i++) {
		if (/[─═]{40,}/.test(lines[i])) ruleIndices.push(i);
	}
	assert.ok(ruleIndices.length >= 2, `expected at least 2 editor rules on VT screen:\n${rawScreenText}`);
	const bottomRuleIdx = ruleIndices[ruleIndices.length - 1];
	return lines.slice(bottomRuleIdx + 1);
}

function resolveSubagentsNodePath() {
	const homes = new Set([os.homedir()]);
	try {
		const pwHome = os.userInfo().homedir;
		if (pwHome) homes.add(pwHome);
	} catch {}
	const candidates = [
		path.join(REPO_ROOT, "forks/pi-subagents/node_modules"),
		path.join(REPO_ROOT, "node_modules"),
		...[...homes].flatMap((home) => [
			path.join(home, ".pi/agent/yolo-patched/pi-subagents/node_modules"),
			path.join(home, ".local/share/pi-fork/node_modules"),
		]),
	];
	if (process.env.NODE_PATH) candidates.push(...process.env.NODE_PATH.split(path.delimiter));
	return [...new Set(candidates.filter((dir) => dir && fs.existsSync(dir)))].join(path.delimiter);
}

let cachedNativeBin = null;
function getNativeBin() {
	return (cachedNativeBin ??= buildNativeTui(path.join(durableDir(), "bin")));
}
const piCli = resolveOriginalPiCli();
const subagentsNodePath = resolveSubagentsNodePath();

function setupSideFixture(root, sideName, harnessExtPath) {
	const sideRoot = path.join(root, sideName);
	const homeDir = path.join(sideRoot, "home");
	const agentDir = path.join(sideRoot, "agent");
	const subagentConfigDir = path.join(agentDir, "extensions", "subagent");
	const subagentsTempRoot = path.join(sideRoot, "subagents-temp");
	const cwd = path.join(sideRoot, "workspace");
	const rpcLogPath = path.join(sideRoot, "native-tui.jsonl");

	fs.mkdirSync(homeDir, { recursive: true });
	fs.mkdirSync(subagentConfigDir, { recursive: true });
	fs.mkdirSync(subagentsTempRoot, { recursive: true });
	fs.mkdirSync(cwd, { recursive: true });
	trustLockstepWorkspace({ agentDir, cwd });

	fs.writeFileSync(
		path.join(agentDir, "settings.json"),
		JSON.stringify({
			defaultProvider: "anthropic",
			defaultModel: "claude-sonnet-4-6",
			defaultThinkingLevel: "medium",
		}, null, 2) + "\n",
	);
	fs.writeFileSync(
		path.join(agentDir, "auth.json"),
		JSON.stringify({ anthropic: { type: "api_key", key: "lockstep-scripted" } }, null, 2) + "\n",
	);
	fs.writeFileSync(
		path.join(subagentConfigDir, "config.json"),
		JSON.stringify({
			fleetView: true,
			fleetViewPlacement: "belowEditor",
			asyncWidget: false,
		}, null, 2) + "\n",
	);

	return {
		sideRoot,
		homeDir,
		agentDir,
		subagentsTempRoot,
		cwd,
		rpcLogPath,
		extArgs: [
			"--no-extensions",
			"--no-skills",
			"--no-prompt-templates",
			"-e",
			harnessExtPath,
			"-e",
			SUBAGENTS_EXT,
		],
	};
}

function assertSubagentRosterScreen(sideLabel, fullScreen) {
	const fullLines = fullScreen.split("\n");
	assert.equal(fullLines.length, ROWS, `${sideLabel}: expected ${ROWS} VT rows`);
	for (const line of fullLines) {
		assert.ok(line.length <= COLS, `${sideLabel}: VT row exceeded ${COLS} cols (${line.length}): ${JSON.stringify(line)}`);
	}

	// Negative regressions on the entire VT screen.
	assert.equal(
		fullScreen.includes("PI_SUBAGENT_ASYNC_JSON:"),
		false,
		`${sideLabel}: must NOT render raw PI_SUBAGENT_ASYNC_JSON payload:\n${fullScreen}`,
	);
	assert.doesNotMatch(
		fullScreen,
		/▾ workflow running|• worker running|unsupported surface|\[object Object\]|\[(enter|r)\s+(Inspect|Refresh)\]/i,
		`${sideLabel}: must NOT regress to barren semantic tree or passive shortcut chrome:\n${fullScreen}`,
	);

	// Verify the below-editor fixed-column roster on the exact VT lines below the editor.
	const belowLines = linesBelowEditor(fullScreen);
	const belowText = belowLines.join("\n");

	const headerLine = belowLines.find((line) => line.includes("Background work"));
	assert.ok(headerLine, `${sideLabel}: missing "Background work" header below editor:\n${belowText}`);
	assert.match(headerLine, /^Background work/, `${sideLabel}: expected Background work at column 0:\n${headerLine}`);
	assert.ok(
		headerLine.includes("↓/← to inspect"),
		`${sideLabel}: expected "↓/← to inspect" on Background work header line:\n${headerLine}`,
	);

	const workflowLine = belowLines.find((line) => line.includes("workflow") && line.includes("Ship auth fix"));
	assert.ok(workflowLine, `${sideLabel}: missing workflow fixed-column row below editor:\n${belowText}`);
	assert.match(workflowLine, /\bworkflow\b/, `${sideLabel}: workflow role missing:\n${workflowLine}`);
	assert.match(workflowLine, /[~✓!]/, `${sideLabel}: workflow state glyph missing:\n${workflowLine}`);
	const wfElapsed = workflowLine.match(/\b\d{2}:\d{2}\b/);
	assert.ok(wfElapsed, `${sideLabel}: workflow elapsed MM:SS missing:\n${workflowLine}`);
	assert.match(workflowLine, /│ Ship auth fix/, `${sideLabel}: workflow │ assignment separator missing:\n${workflowLine}`);

	const workerLine = belowLines.find((line) => line.includes("auth-patch") && line.includes("Patch token refresh race"));
	assert.ok(workerLine, `${sideLabel}: missing worker fixed-column row below editor:\n${belowText}`);
	assert.match(workerLine, /└ auth-patch/, `${sideLabel}: worker child label missing:\n${workerLine}`);
	assert.match(workerLine, /[~✓!]/, `${sideLabel}: worker state glyph missing:\n${workerLine}`);
	const workerElapsed = workerLine.match(/\b\d{2}:\d{2}\b/);
	assert.ok(workerElapsed, `${sideLabel}: worker elapsed MM:SS missing:\n${workerLine}`);
	assert.match(workerLine, /Sonnet 4 5/, `${sideLabel}: worker model column missing:\n${workerLine}`);
	assert.match(workerLine, /\bhigh\b/, `${sideLabel}: worker thinking level missing:\n${workerLine}`);
	assert.match(workerLine, /↓12\.4k/, `${sideLabel}: worker token counter missing:\n${workerLine}`);
	assert.match(workerLine, /8\.2k/, `${sideLabel}: worker context-window counter missing:\n${workerLine}`);
	assert.match(workerLine, /│ Patch token refresh race/, `${sideLabel}: worker │ assignment separator missing:\n${workerLine}`);

	// Fixed-column invariants on raw VT cells (zero whitespace stripping):
	// state glyph, elapsed MM:SS, and │ assignment separator align at exact columns across rows.
	assert.equal(
		workflowLine.indexOf("~"),
		workerLine.indexOf("~"),
		`${sideLabel}: expected fixed-column state glyph alignment across roster rows:\n${workflowLine}\n${workerLine}`,
	);
	assert.equal(
		wfElapsed.index,
		workerElapsed.index,
		`${sideLabel}: expected fixed-column elapsed MM:SS alignment across roster rows:\n${workflowLine}\n${workerLine}`,
	);
	assert.equal(
		workflowLine.indexOf("│"),
		workerLine.indexOf("│"),
		`${sideLabel}: expected fixed-column │ alignment across roster rows:\n${workflowLine}\n${workerLine}`,
	);

	return {
		headerLine,
		workflowLine,
		workerLine,
		stateCol: workflowLine.indexOf("~"),
		elapsedCol: wfElapsed.index,
		sepCol: workflowLine.indexOf("│"),
	};
}

function normalizeElapsed(line) {
	return line
		.replace(/\b\d{2}:\d{2}\b/g, "<MM:SS>")
		.replace(/~\s+\d+[smh]\b/g, "~ <AGE>");
}

test("live 120x36 PTYs render identical fixed-column Background work subagent roster below editor on Pi Core and pi-native-tui", async () => {
	const root = fs.mkdtempSync(path.join(durableDir(), "run-"));
	const harnessExtPath = path.join(root, "roster-harness-ext.mjs");
	const piWrapper = path.join(root, "pi-wrapper.sh");

	writeHarnessExtension(harnessExtPath);
	fs.writeFileSync(
		piWrapper,
		[
			"#!/bin/sh",
			"unset PI_SUBAGENT_CHILD PI_SUBAGENT_PARENT_SESSION PI_SUBAGENT_RUNNER_PID PI_ASYNC_NATIVE_RUNNER HERDR_PI_MODE",
			...(subagentsNodePath ? [`export NODE_PATH="${subagentsNodePath}"`] : []),
			`exec "${process.execPath}" "${piCli}" "$@"`,
			"",
		].join("\n"),
		{ mode: 0o755 },
	);

	const piSide = setupSideFixture(root, "pi", harnessExtPath);
	const nativeSide = setupSideFixture(root, "native", harnessExtPath);

	const makeScript = () => [
		message([
			textBlock("Launching background workflow."),
			toolUseBlock("seed_subagent_roster", {}),
		]),
		message([textBlock("Background worker is live.")]),
	];

	const server = await startSseServer({
		scripts: {
			pi: makeScript(),
			native: makeScript(),
		},
	});

	const handles = { pi: null, native: null };
	let passed = false;
	try {
		handles.pi = spawnPty({
			binary: piWrapper,
			args: piSide.extArgs,
			cwd: piSide.cwd,
			env: {
				HOME: piSide.homeDir,
				PI_CODING_AGENT_DIR: piSide.agentDir,
				PI_SUBAGENTS_TEMP_ROOT: piSide.subagentsTempRoot,
				LOCKSTEP_BASE_URL: server.baseUrl("pi"),
				PI_OFFLINE: "1",
				TERM: "xterm-256color",
				COLORTERM: "truecolor",
				FORCE_COLOR: "1",
			},
			cols: COLS,
			rows: ROWS,
		});

		handles.native = spawnPty({
			binary: getNativeBin(),
			args: nativeSide.extArgs,
			cwd: nativeSide.cwd,
			env: {
				HOME: nativeSide.homeDir,
				PI_CODING_AGENT_DIR: nativeSide.agentDir,
				PI_SUBAGENTS_TEMP_ROOT: nativeSide.subagentsTempRoot,
				PI_BIN: piWrapper,
				LOCKSTEP_BASE_URL: server.baseUrl("native"),
				PI_OFFLINE: "1",
				PI_NATIVE_TUI_LOG: nativeSide.rpcLogPath,
				PI_NATIVE_TUI_PERF_LOG: "off",
				TERM: "xterm-256color",
				COLORTERM: "truecolor",
				FORCE_COLOR: "1",
			},
			cols: COLS,
			rows: ROWS,
		});

		const drive = async (side) => {
			const handle = handles[side];
			// Wait until the TUI has booted and hydrated the footer/editor.
			await handle.waitFor(/\(auto\)/, { timeoutMs: 60_000, label: `${side} footer ready` });
			await handle.settle(300);

			// Drive a real turn through the scripted SSE server to trigger the harness tool.
			handle.send("Check background work\r");
			await handle.waitFor("Background worker is live.", { timeoutMs: 30_000, label: `${side} scripted turn completion` });
			// Wait until both async runs have reconciled their on-disk status.json from `queued` -> `running`.
			await handle.waitFor(/workflow\s+~.*│ Ship auth fix/, { timeoutMs: 15_000, label: `${side} workflow running roster row` });
			await handle.waitFor(/└ auth-patch.*~.*│ Patch token refresh race/, { timeoutMs: 15_000, label: `${side} worker running roster row` });
			await handle.settle(200);
			return handle.screen.toText();
		};

		const [piScreen, nativeScreen] = await Promise.all([drive("pi"), drive("native")]);

		for (const side of ["pi", "native"]) {
			const sideRequests = server.requests().filter((entry) => entry.side === side);
			assert.equal(sideRequests.length, 2, `${side}: expected scripted SSE server to handle both turns, got ${sideRequests.length}`);
		}

		// Assert exact rendered VT screen cells on BOTH Pi Core and pi-native-tui (zero whitespace stripping).
		const piRoster = assertSubagentRosterScreen("pi-core", piScreen);
		const nativeRoster = assertSubagentRosterScreen("pi-native-tui", nativeScreen);

		// Cross-side parity: exact rendered cells (modulo live MM:SS elapsed tick) match between Core and Native.
		assert.equal(
			nativeRoster.headerLine,
			piRoster.headerLine,
			`Background work header diverged between Pi Core and pi-native-tui:\ncore:   ${JSON.stringify(piRoster.headerLine)}\nnative: ${JSON.stringify(nativeRoster.headerLine)}`,
		);
		assert.equal(
			normalizeElapsed(nativeRoster.workflowLine),
			normalizeElapsed(piRoster.workflowLine),
			`Workflow roster row diverged between Pi Core and pi-native-tui:\ncore:   ${JSON.stringify(piRoster.workflowLine)}\nnative: ${JSON.stringify(nativeRoster.workflowLine)}`,
		);
		assert.equal(
			normalizeElapsed(nativeRoster.workerLine),
			normalizeElapsed(piRoster.workerLine),
			`Worker roster row diverged between Pi Core and pi-native-tui:\ncore:   ${JSON.stringify(piRoster.workerLine)}\nnative: ${JSON.stringify(nativeRoster.workerLine)}`,
		);

		passed = true;
	} finally {
		if (!passed) {
			const diagDir = path.join(durableDir(), "last-failure");
			fs.mkdirSync(diagDir, { recursive: true });
			if (handles.pi) {
				fs.writeFileSync(path.join(diagDir, "pi-final-screen.txt"), handles.pi.screen.toText() + "\n");
				fs.writeFileSync(path.join(diagDir, "pi-pty-stderr.txt"), handles.pi.stderr);
			}
			if (handles.native) {
				fs.writeFileSync(path.join(diagDir, "native-final-screen.txt"), handles.native.screen.toText() + "\n");
				fs.writeFileSync(path.join(diagDir, "native-pty-stderr.txt"), handles.native.stderr);
			}
			if (fs.existsSync(nativeSide.rpcLogPath)) {
				fs.copyFileSync(nativeSide.rpcLogPath, path.join(diagDir, "rpc-stderr.jsonl"));
			}
		}
		handles.pi?.kill();
		handles.native?.kill();
		if (handles.pi) await handles.pi.exitPromise;
		if (handles.native) await handles.native.exitPromise;
		await server.close();
		if (passed) fs.rmSync(root, { recursive: true, force: true });
	}
});

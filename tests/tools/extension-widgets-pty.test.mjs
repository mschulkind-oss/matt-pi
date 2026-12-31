// Real end-to-end live PTY visual verification for extension widgets across BOTH
// Original Pi Core and `pi-native-tui` (<-> real `pi --mode rpc`).
//
// Loads real workspace extensions in real 120x36 PTYs against an isolated temp
// HOME / PI_CODING_AGENT_DIR and deterministic scripted SSE server:
//   - extensions/footer.ts (real status bar footer)
//   - forks/pi-manage-todo-list/src/index.ts (real `manage_todo_list` tool -> aboveEditor widget)
//   - forks/pi-background-tasks/index.ts (real `background_task` tool -> belowEditor widget)
//
// Assertions run directly against exact rendered VT screen cells on BOTH Pi Core
// and `pi-native-tui` (zero fake ctx.ui, zero IDENTITY_THEME, zero whitespace-stripping).
//
// Run: node --test tests/tools/extension-widgets-pty.test.mjs

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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
const HARNESS_EXT = path.join(REPO_ROOT, "tools/storybook/lockstep/harness-ext.mjs");
const FOOTER_EXT = path.join(REPO_ROOT, "extensions/footer.ts");
const TODO_EXT = path.join(REPO_ROOT, "forks/pi-manage-todo-list/src/index.ts");
const BG_TASKS_EXT = path.join(REPO_ROOT, "forks/pi-background-tasks/index.ts");
const COLS = 120;
const ROWS = 36;

function durableDir(env = process.env) {
	const base = env.YOLO_DURABLE_DIR || path.join(REPO_ROOT, ".yolo/durable");
	const dir = path.join(path.resolve(base), "extension-widgets-pty");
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

function resolveExtensionsNodePath() {
	const homes = new Set([os.homedir()]);
	try {
		const pwHome = os.userInfo().homedir;
		if (pwHome) homes.add(pwHome);
	} catch {}
	const candidates = [
		path.join(REPO_ROOT, "node_modules"),
		path.join(REPO_ROOT, "forks/pi-manage-todo-list/node_modules"),
		path.join(REPO_ROOT, "forks/pi-background-tasks/node_modules"),
		...[...homes].flatMap((home) => [
			path.join(home, ".local/share/pi-fork/node_modules"),
		]),
	];
	if (process.env.NODE_PATH) candidates.push(...process.env.NODE_PATH.split(path.delimiter));
	return [...new Set(candidates.filter((dir) => dir && fs.existsSync(dir)))].join(path.delimiter);
}

function initGitWorkspace(cwd) {
	fs.mkdirSync(cwd, { recursive: true });
	const git = (args) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			stdio: ["pipe", "pipe", "pipe"],
			env: {
				...process.env,
				GIT_AUTHOR_NAME: "Test User",
				GIT_AUTHOR_EMAIL: "test@example.com",
				GIT_COMMITTER_NAME: "Test User",
				GIT_COMMITTER_EMAIL: "test@example.com",
			},
		});
	git(["init", "-b", "main"]);
	fs.writeFileSync(path.join(cwd, "README.md"), "# widget workspace\n", "utf8");
	git(["add", "README.md"]);
	git(["commit", "-m", "init"]);
}

function setupSideFixture(root, sideName) {
	const sideRoot = path.join(root, sideName);
	const homeDir = path.join(sideRoot, "home");
	const agentDir = path.join(sideRoot, "agent");
	const cwd = path.join(sideRoot, "widget-workspace");
	const rpcLogPath = path.join(sideRoot, "native-tui.jsonl");
	const taskPidFile = path.join(sideRoot, "bg-task.pid");
	const watcherPidFile = path.join(sideRoot, "bg-watcher.pid");

	fs.mkdirSync(homeDir, { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });
	initGitWorkspace(cwd);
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

	return {
		sideRoot,
		homeDir,
		agentDir,
		cwd,
		rpcLogPath,
		pidFiles: [taskPidFile, watcherPidFile],
		taskPidFile,
		watcherPidFile,
		extArgs: [
			"--no-extensions",
			"--no-skills",
			"--no-prompt-templates",
			"-e",
			HARNESS_EXT,
			"-e",
			FOOTER_EXT,
			"-e",
			TODO_EXT,
			"-e",
			BG_TASKS_EXT,
		],
	};
}

function cleanupPidFiles(pidFiles) {
	for (const pidFile of pidFiles) {
		if (!fs.existsSync(pidFile)) continue;
		const raw = fs.readFileSync(pidFile, "utf8").trim();
		const pid = Number.parseInt(raw, 10);
		if (!Number.isFinite(pid) || pid <= 1) continue;
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// already exited
			}
		}
	}
}

/**
 * Segment the exact VT screen around the editor's top and bottom horizontal rules.
 * Preserves every space and column cell (zero whitespace stripping).
 */
function segmentAroundEditor(rawScreenText) {
	const lines = rawScreenText.split("\n");
	const ruleIndices = [];
	for (let i = 0; i < lines.length; i++) {
		if (/[─═]{40,}/.test(lines[i])) ruleIndices.push(i);
	}
	assert.ok(ruleIndices.length >= 2, `expected at least 2 editor rules on VT screen:\n${rawScreenText}`);
	const topRuleIdx = ruleIndices[ruleIndices.length - 2];
	const bottomRuleIdx = ruleIndices[ruleIndices.length - 1];
	return {
		lines,
		aboveEditor: lines.slice(0, topRuleIdx),
		belowEditor: lines.slice(bottomRuleIdx + 1),
	};
}

function assertWidgetsScreen(sideLabel, fullScreen) {
	const { lines, aboveEditor, belowEditor } = segmentAroundEditor(fullScreen);
	assert.equal(lines.length, ROWS, `${sideLabel}: expected ${ROWS} VT rows`);
	for (const line of lines) {
		assert.ok(line.length <= COLS, `${sideLabel}: VT row exceeded ${COLS} cols (${line.length}): ${JSON.stringify(line)}`);
	}

	// Negative regressions across the full rendered VT screen.
	assert.doesNotMatch(
		fullScreen,
		/unsupported surface|\[object Object\]|\[(enter|r)\s+(Inspect|Refresh)\]/i,
		`${sideLabel}: leaked unsupported surface, object coercion, or passive shortcut chrome:\n${fullScreen}`,
	);

	// 1. Todo List widget rendered above the editor (exact cells, zero whitespace stripping).
	const aboveText = aboveEditor.join("\n");
	const todoHeaderIdx = aboveEditor.findIndex((line) => line.includes("Todo List — 2 remaining"));
	assert.ok(todoHeaderIdx >= 0, `${sideLabel}: missing "Todo List — 2 remaining" above editor:\n${aboveText}`);
	const todoHeaderLine = aboveEditor[todoHeaderIdx];
	const todoItem1Line = aboveEditor[todoHeaderIdx + 1] ?? "";
	const todoItem2Line = aboveEditor[todoHeaderIdx + 2] ?? "";

	assert.equal(
		todoHeaderLine,
		"Todo List — 2 remaining",
		`${sideLabel}: unexpected exact Todo List header cells:\n${JSON.stringify(todoHeaderLine)}`,
	);
	assert.equal(
		todoItem1Line,
		"  ◉ 1. Fix fleet fallback",
		`${sideLabel}: unexpected exact Todo List item 1 cells:\n${JSON.stringify(todoItem1Line)}`,
	);
	assert.equal(
		todoItem2Line,
		"  ○ 2. Verify real PTY widgets",
		`${sideLabel}: unexpected exact Todo List item 2 cells:\n${JSON.stringify(todoItem2Line)}`,
	);
	assert.equal(
		aboveText.includes("Pause tillr-drain"),
		false,
		`${sideLabel}: completed todo item must not appear in remaining Todo List widget:\n${aboveText}`,
	);

	// 2. Background tasks widget rendered below the editor (exact cells, zero whitespace stripping).
	const belowText = belowEditor.join("\n");
	const bgSummaryIdx = belowEditor.findIndex((line) => line.includes("Background tasks ·"));
	assert.ok(bgSummaryIdx >= 0, `${sideLabel}: missing Background tasks summary below editor:\n${belowText}`);
	const bgSummaryLine = belowEditor[bgSummaryIdx];
	const bgWatchersLine = belowEditor[bgSummaryIdx + 1] ?? "";

	assert.equal(
		bgSummaryLine,
		"• Background tasks · 2 running · 0 stopping · 1 watch",
		`${sideLabel}: unexpected exact Background tasks summary cells:\n${JSON.stringify(bgSummaryLine)}`,
	);
	assert.equal(
		bgWatchersLine,
		"• watchers: ● watch-demo",
		`${sideLabel}: unexpected exact Background tasks watchers cells:\n${JSON.stringify(bgWatchersLine)}`,
	);

	// 3. Status bar footer (extensions/footer.ts) rendered below the editor in 2-row <140-col layout.
	const footerRow1Idx = belowEditor.findIndex((line) => line.includes("widget-workspace") && line.includes("⎇ main"));
	assert.ok(footerRow1Idx >= 0, `${sideLabel}: missing footer workspace + git row below editor:\n${belowText}`);
	const footerRow1 = belowEditor[footerRow1Idx];
	const footerRow2 = belowEditor[footerRow1Idx + 1] ?? "";

	assert.equal(
		footerRow1,
		"widget-workspace  ⎇ main",
		`${sideLabel}: unexpected exact footer row 1 cells:\n${JSON.stringify(footerRow1)}`,
	);
	assert.equal(
		footerRow2,
		"claude-sonnet-4-6  ◑ medium  ━━━━━━━━━━ 1.5k/1.0m (0%)  ↑2.6k ↓240  $0.01",
		`${sideLabel}: unexpected exact footer row 2 cells:\n${JSON.stringify(footerRow2)}`,
	);
	assert.ok(
		footerRow1Idx > bgSummaryIdx,
		`${sideLabel}: expected footer below Background tasks widget (footer=${footerRow1Idx}, bg=${bgSummaryIdx}):\n${belowText}`,
	);

	return {
		todoLines: [todoHeaderLine, todoItem1Line, todoItem2Line],
		bgLines: [bgSummaryLine, bgWatchersLine],
		footerLines: [footerRow1, footerRow2],
	};
}

let cachedNativeBin = null;
function getNativeBin() {
	return (cachedNativeBin ??= buildNativeTui(path.join(durableDir(), "bin")));
}
const piCli = resolveOriginalPiCli();
const extNodePath = resolveExtensionsNodePath();

test("live 120x36 PTYs render identical footer, Todo List, and Background tasks widgets on Pi Core and pi-native-tui", async () => {
	const root = fs.mkdtempSync(path.join(durableDir(), "run-"));
	const piWrapper = path.join(root, "pi-wrapper.sh");

	fs.writeFileSync(
		piWrapper,
		[
			"#!/bin/sh",
			"unset PI_SUBAGENT_CHILD PI_SUBAGENT_PARENT_SESSION PI_SUBAGENT_RUNNER_PID PI_ASYNC_NATIVE_RUNNER HERDR_PI_MODE",
			...(extNodePath ? [`export NODE_PATH="${extNodePath}"`] : []),
			`exec "${process.execPath}" "${piCli}" "$@"`,
			"",
		].join("\n"),
		{ mode: 0o755 },
	);

	const piSide = setupSideFixture(root, "pi");
	const nativeSide = setupSideFixture(root, "native");

	const makeScript = (sideFixture) => [
		message(
			[
				textBlock("Setting up todo list and background tasks."),
				toolUseBlock(
					"manage_todo_list",
					{
						operation: "write",
						todoList: [
							{ id: 1, title: "Pause tillr-drain", description: "Already finished", status: "completed" },
							{ id: 2, title: "Fix fleet fallback", description: "Active work item", status: "in-progress" },
							{ id: 3, title: "Verify real PTY widgets", description: "Pending work item", status: "not-started" },
						],
					},
					{ id: "toolu_lockstep_todo" },
				),
				toolUseBlock(
					"background_task",
					{
						action: "start",
						watcherId: "watch-demo",
						name: "watch-demo",
						command: `echo $$ > "${sideFixture.watcherPidFile}"; exec sleep 30`,
						completionPolicy: "silent",
						restartPolicy: "always",
					},
					{ id: "toolu_lockstep_bg_watcher" },
				),
				toolUseBlock(
					"background_task",
					{
						action: "start",
						name: "dev-build",
						command: `echo $$ > "${sideFixture.taskPidFile}"; exec sleep 30`,
						completionPolicy: "silent",
						watch: { condition: "exit", wake: false },
					},
					{ id: "toolu_lockstep_bg_task" },
				),
			],
			{ inputTokens: 1200, outputTokens: 180 },
		),
		message(
			[textBlock("All extension widgets are live.")],
			{ inputTokens: 1400, outputTokens: 60 },
		),
	];

	const server = await startSseServer({
		scripts: {
			pi: makeScript(piSide),
			native: makeScript(nativeSide),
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
			// Wait for extensions/footer.ts to hydrate including async git branch detection.
			await handle.waitFor("widget-workspace  ⎇ main", { timeoutMs: 45_000, label: `${side} footer git row ready` });
			await handle.waitFor(/claude-sonnet-4-6\s+◑ medium/, { timeoutMs: 30_000, label: `${side} footer metrics row ready` });
			await handle.settle(300);

			// Drive a real turn through the scripted SSE server to trigger real tool calls.
			handle.send("Start todos and background tasks\r");
			await handle.waitFor("All extension widgets are live.", { timeoutMs: 30_000, label: `${side} scripted turn completion` });
			await handle.waitFor("Todo List — 2 remaining", { timeoutMs: 10_000, label: `${side} Todo List widget` });
			await handle.waitFor("• Background tasks · 2 running · 0 stopping · 1 watch", {
				timeoutMs: 10_000,
				label: `${side} Background tasks summary`,
			});
			await handle.waitFor("• watchers: ● watch-demo", { timeoutMs: 10_000, label: `${side} Background tasks watcher row` });
			await handle.waitFor("↑2.6k ↓240", { timeoutMs: 10_000, label: `${side} footer turn totals` });
			await handle.settle(300);
			return handle.screen.toText();
		};

		const [piScreen, nativeScreen] = await Promise.all([drive("pi"), drive("native")]);

		for (const side of ["pi", "native"]) {
			const sideRequests = server.requests().filter((entry) => entry.side === side);
			assert.equal(sideRequests.length, 2, `${side}: expected scripted SSE server to handle both turns, got ${sideRequests.length}`);
		}

		// Assert exact rendered VT screen cells on BOTH Pi Core and pi-native-tui (zero whitespace stripping).
		const piWidgets = assertWidgetsScreen("pi-core", piScreen);
		const nativeWidgets = assertWidgetsScreen("pi-native-tui", nativeScreen);

		// Cross-side parity: exact cell-for-cell identity between Pi Core and pi-native-tui.
		assert.deepEqual(
			nativeWidgets.todoLines,
			piWidgets.todoLines,
			`Todo List widget diverged between Pi Core and pi-native-tui:\ncore:   ${JSON.stringify(piWidgets.todoLines)}\nnative: ${JSON.stringify(nativeWidgets.todoLines)}`,
		);
		assert.deepEqual(
			nativeWidgets.bgLines,
			piWidgets.bgLines,
			`Background tasks widget diverged between Pi Core and pi-native-tui:\ncore:   ${JSON.stringify(piWidgets.bgLines)}\nnative: ${JSON.stringify(nativeWidgets.bgLines)}`,
		);
		assert.deepEqual(
			nativeWidgets.footerLines,
			piWidgets.footerLines,
			`Status bar footer diverged between Pi Core and pi-native-tui:\ncore:   ${JSON.stringify(piWidgets.footerLines)}\nnative: ${JSON.stringify(nativeWidgets.footerLines)}`,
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
		cleanupPidFiles(piSide.pidFiles);
		cleanupPidFiles(nativeSide.pidFiles);
		await server.close();
		if (passed) fs.rmSync(root, { recursive: true, force: true });
	}
});

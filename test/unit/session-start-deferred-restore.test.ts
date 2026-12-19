import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

// session_start must return without running the async-run restore scan: the
// restore (orphan sweep + indexed listing + poller start) is deferred to a
// task scheduled after bind, and still runs. The liveness poller is the
// observable: createAsyncJobTracker only starts it from restoreActiveJobs
// when restored runs exist, so its creation time marks when the restore ran.
const script = String.raw`
	delete process.env.PI_SUBAGENT_CHILD;
	delete process.env.PI_SUBAGENT_PARENT_SESSION;
	const pollerIntervals = [];
	const originalSetInterval = globalThis.setInterval;
	globalThis.setInterval = ((handler, delay, ...args) => {
		const timer = originalSetInterval(handler, delay, ...args);
		const stack = (new Error().stack ?? "").replaceAll("\\", "/");
		if (delay === 1000 && stack.includes("/src/runs/background/async-job-tracker.ts")) pollerIntervals.push(timer);
		return timer;
	});
	const fs = await import("node:fs");
	const path = await import("node:path");
	const { DIRS } = await import("./src/shared/types.ts");
	const { updateActiveRunIndex } = await import("./src/runs/background/active-run-index.ts");
	const sessionId = "deferred-restore-session";
	const runId = "deferred-restore-run";
	const asyncDir = path.join(DIRS.async, runId);
	fs.mkdirSync(asyncDir, { recursive: true });
	const now = Date.now();
	fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({
		lifecycleArtifactVersion: 3, runId, sessionId, mode: "single",
		state: "queued", startedAt: now, lastUpdate: now,
		steps: [{ agent: "worker", status: "queued" }],
	}));
	updateActiveRunIndex(asyncDir, "queued");
	const handlers = new Map();
	const pi = new Proxy({
		events: { on() { return () => {}; }, emit() {} },
		on(name, handler) { const list = handlers.get(name) ?? []; list.push(handler); handlers.set(name, list); },
		registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {}, sendMessage() {}, getSessionName() {},
	}, { get(target, property) { return property in target ? target[property] : () => undefined; } });
	const { default: registerSubagentExtension } = await import("./src/extension/index.ts");
	registerSubagentExtension(pi);
	const ctx = {
		cwd: process.cwd(), isIdle() { return false; }, hasUI: false, model: undefined,
		ui: { setWidget() {}, setStatus() {}, theme: { fg(_name, text) { return text; }, bg(_name, text) { return text; }, bold(text) { return text; } } },
		sessionManager: { getSessionId() { return sessionId; }, getSessionFile() { return null; }, getEntries() { return []; } },
		modelRegistry: { getAvailable() { return []; } },
	};
	for (const handler of handlers.get("session_start") ?? []) await handler({ reason: "startup" }, ctx);
	const pollerDuringHandler = pollerIntervals.length;
	await new Promise((resolve) => setTimeout(resolve, 500));
	const pollerAfterFlush = pollerIntervals.length;
	process.stdout.write(JSON.stringify({ pollerDuringHandler, pollerAfterFlush }));
	process.exit(0);
`;

describe("session_start defers the async-run restore scan", () => {
	it("returns before the restore runs and still restores after bind", () => {
		const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", script], {
			cwd: process.cwd(), encoding: "utf-8",
			env: { ...process.env, PI_SUBAGENT_CHILD: undefined, PI_SUBAGENT_PARENT_SESSION: undefined },
		});
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(JSON.parse(result.stdout), { pollerDuringHandler: 0, pollerAfterFlush: 1 });
	});
});

const holdScript = String.raw`
	import assert from "node:assert/strict";
	import fs from "node:fs";
	import path from "node:path";
	import { setTimeout as delay } from "node:timers/promises";
	import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
	import { DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, createAgentSession } from "@earendil-works/pi-coding-agent";
	import registerSubagentExtension from "./src/extension/index.ts";
	import { DIRS } from "./src/shared/types.ts";
	import { currentCompletionOwnerId } from "./src/shared/completion-owner.ts";
	import { updateActiveRunIndex } from "./src/runs/background/active-run-index.ts";
	import { writeAsyncResultFile } from "./src/runs/background/result-files.ts";

	delete process.env.PI_SUBAGENT_CHILD;
	delete process.env.PI_SUBAGENT_PARENT_SESSION;
	const scenario = process.argv[1];
	const agentDir = process.env.PI_CODING_AGENT_DIR;
	const configDir = path.join(agentDir, "extensions", "subagent");
	fs.mkdirSync(configDir, { recursive: true });
	fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ completionBatch: { enabled: false } }));
	const savedSession = SessionManager.create(process.cwd(), path.join(agentDir, "sessions"));
	// The resumed conversation ends in ordinary assistant text, not pending tool work.
	savedSession.appendMessage({ role: "user", content: "Wait for the child.", timestamp: Date.now() });
	savedSession.appendMessage(fauxAssistantMessage("Waiting for the child."));
	const sessionId = savedSession.getSessionFile();
	assert.ok(sessionId);
	const sessionManager = SessionManager.open(sessionId);
	const runId = "deferred-restore-child";
	const asyncDir = path.join(DIRS.async, runId);
	const completionOwnerId = scenario === "unowned" ? "another-live-runtime" : currentCompletionOwnerId();
	const summary = "the delayed child report contains forty-two";
	const writeStatus = (state) => {
		fs.mkdirSync(asyncDir, { recursive: true });
		const now = Date.now();
		fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({
			lifecycleArtifactVersion: 3, runId, sessionId, completionOwnerId, mode: "single",
			state, startedAt: now, lastUpdate: now, pid: process.pid,
			steps: [{ agent: "worker", status: state }],
		}));
		updateActiveRunIndex(asyncDir, state);
	};
	const publishReport = () => {
		writeAsyncResultFile(path.join(DIRS.results, runId + ".json"), {
			id: runId, runId, sessionId, completionOwnerId, mode: "single", state: "complete", success: true, summary,
		});
		writeStatus("complete");
	};
	if (["delayed", "failed", "unowned"].includes(scenario)) writeStatus("running");
	const hasStoredReport = ["stored", "retry", "legacy"].includes(scenario);
	if (hasStoredReport) publishReport();
	let finishRestore;
	const restored = new Promise((resolve) => { finishRestore = resolve; });
	let restoreRan = false;
	let starts = 0;
	let releases = 0;
	let accepted = false;
	let sendAttempts = 0;
	const activeHolds = new Set();
	let nextStartup;
	const startupHandlers = [];
	let resumeSweep;
	let sweepStarted;
	const sweeping = new Promise((resolve) => { sweepStarted = resolve; });
	if (scenario === "replaced" || scenario === "legacy") {
		const readdir = fs.promises.readdir;
		fs.promises.readdir = async (dir, ...args) => {
			if (dir === DIRS.async && (new Error().stack ?? "").includes("orphanSweepEntries")) {
				fs.promises.readdir = readdir;
				await new Promise((resolve) => { resumeSweep = resolve; sweepStarted(); });
			}
			return readdir(dir, ...args);
		};
	}
	let recordLegacyNotice;
	const legacyNotice = new Promise((resolve) => { recordLegacyNotice = resolve; });
	let legacyNotices = 0;
	let shutdown;
	let startupContext;
	let modelCalls = 0;
	const faux = fauxProvider({ provider: "startup-restore", models: [{ id: "local" }], tokensPerSecond: 100_000 });
	faux.setResponses([fauxAssistantMessage("Waiting for the child.")]);
	const settingsManager = SettingsManager.inMemory({});
	let session;
	const resourceLoader = new DefaultResourceLoader({
		cwd: process.cwd(), agentDir, settingsManager,
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		extensionFactories: [(pi) => {
			pi.registerProvider(faux.provider);
			// Exercise the real model and extension runner. The installed SDK predates
			// startup holds, so the fixture host supplies Pi's hold/exit contract.
			const api = Object.create(pi);
			if (scenario !== "legacy") api.holdSessionOpen = (reason) => {
				assert.ok(reason);
				starts++;
				let done;
				const hold = new Promise((resolve) => { done = resolve; });
				activeHolds.add(hold);
				return () => { assert.ok(activeHolds.delete(hold), "release exactly once"); releases++; done(); };
			};
			else api.holdSessionOpen = undefined;
			api.on = (event, handler) => {
				if (event === "session_start") startupHandlers.push(handler);
				if (event === "session_shutdown") shutdown = handler;
				return pi.on(event, handler);
			};
			api.sendMessage = (message, options) => {
				if (message.customType === "subagent-notify" && scenario === "legacy") {
					assert.equal(options.triggerTurn, false, "an already-published report must not start a turn on legacy resume");
					assert.match(message.content, /the delayed child report contains forty-two/);
					legacyNotices++;
					recordLegacyNotice();
				} else if (message.customType === "subagent-notify") {
					assert.equal(options.triggerTurn, true);
					assert.equal(activeHolds.size, 1, "hold stays active until Pi accepts the report");
					if (++sendAttempts === 1 && scenario === "retry") throw new Error("synthetic send rejection");
					accepted = true;
				}
				return pi.sendMessage(message, options);
			};
			registerSubagentExtension(api);
			if (scenario === "delayed" || scenario === "failed") {
				// Poller creation means the tracker found the live run in deferred restore.
				const original = globalThis.setInterval;
				globalThis.setInterval = (handler, ms, ...args) => {
					if (ms === 1000 && (new Error().stack ?? "").includes("async-job-tracker.ts")) {
						globalThis.setInterval = original;
						if (scenario === "failed") throw new Error("synthetic restore failure");
						restoreRan = true;
						finishRestore();
					}
					return original(handler, ms, ...args);
				};
			}
			pi.on("session_start", (event, ctx) => { nextStartup = event; startupContext = ctx; });
		}],
	});
	await resourceLoader.reload();
	const model = faux.getModel("local");
	const modelRuntime = await ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"), modelsPath: path.join(agentDir, "models.json"), allowModelNetwork: false });
	({ session } = await createAgentSession({ cwd: process.cwd(), agentDir, settingsManager, resourceLoader, modelRuntime, model, sessionManager, noTools: "builtin" }));
	const stream = session.agent.streamFunction;
	session.agent.streamFunction = (model, context, options) => {
		modelCalls++;
		assert.ok(context.messages.some(message => JSON.stringify(message.content).includes(summary)), "report reaches the model");
		return stream(model, context, options);
	};
	try {
		await session.bindExtensions({ mode: scenario === "stored" ? "json" : "print" });
		assert.equal(starts, scenario === "legacy" ? 0 : 1, "session_start has already announced startup work");
		assert.equal(restoreRan, false, "the active-job poller was not started during bind");
		assert.equal(releases, 0, "recovery has not finished yet");
		// No initial prompt or trailing tool work: the fixture host waits only
		// for work the extension announced before bind returned.
		const expectsReport = scenario !== "legacy" && (hasStoredReport || scenario === "delayed");
		if (expectsReport) {
			assert.ok(activeHolds.size, "No unanswered tool call or trailing tool result to continue");
			const modelSettled = new Promise((resolve) => {
				const unsubscribe = session.subscribe((event) => { if (event.type === "agent_settled") { unsubscribe(); resolve(); } });
			});
			if (scenario === "delayed") {
				await restored;
				assert.equal(releases, 0, "restoring a live run does not hand over its report");
				await delay(40);
				publishReport();
			}
			await Promise.all(activeHolds);
			assert.equal(accepted, true, "the hold was released before Pi accepted the report");
			await modelSettled;
			assert.equal(modelCalls, 1);
			if (scenario === "retry") assert.equal(sendAttempts, 2);
		} else if (scenario === "replaced") {
			await sweeping;
			for (const handler of startupHandlers) await handler({ ...nextStartup, reason: "resume" }, startupContext);
			assert.equal(starts, 2);
			assert.equal(releases, 1, "replacement immediately releases the previous hold");
			await delay(40);
			assert.equal(releases, 1, "the replacement still waits on the in-flight sweep");
			resumeSweep();
		} else if (scenario === "legacy") {
			await sweeping;
			try {
				// The spawn timeout is the only bound; no clock races the notice.
				await legacyNotice;
				assert.equal(legacyNotices, 1);
			} finally {
				resumeSweep();
			}
		} else if (scenario === "shutdown") {
			await shutdown({ reason: "quit" }, startupContext);
			assert.equal(releases, 1, "shutdown immediately releases the hold");
		}
		await Promise.all(activeHolds);
		assert.equal(activeHolds.size, 0);
		assert.equal(releases, starts);
		if (!expectsReport) assert.equal(modelCalls, 0);
	} finally {
		if (scenario !== "shutdown") await shutdown?.({ reason: "quit" }, startupContext);
		session.dispose();
	}
	// Node can exit 0 while waiting on an unresolved promise with no live handles.
	process.stdout.write("startup recovery completed\n");
`;

describe("session_start holds the session across deferred restore", () => {
	for (const [scenario, title] of [
		["delayed", "resumes without a prompt and takes a delayed recovered report to the model"],
		["stored", "wakes the model for an already published report on a promptless resume"],
		["retry", "keeps the session open when the first wake is rejected"],
		["empty", "releases the hold when there is no owed report"],
		["unowned", "does not hold for a recovered run whose completion belongs elsewhere"],
		["replaced", "releases the old hold when a later start replaces the restore"],
		["shutdown", "releases the hold when shutdown cancels restore"],
		["failed", "releases the hold when the restore fails"],
		["legacy", "delivers a stored report while the sweep is paused on a host without the hold API"],
	]) it(title, () => {
		const root = mkdtempSync(path.join(tmpdir(), "startup-hold-"));
		try {
			const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", holdScript, scenario], {
				cwd: process.cwd(), encoding: "utf-8", timeout: 120_000,
				env: { ...process.env, PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_SUBAGENTS_TEMP_ROOT: root },
			});
			assert.equal(result.status, 0, result.error?.message ?? result.stderr);
			assert.match(result.stdout, /startup recovery completed/, result.stderr);
			if (scenario === "failed") assert.match(result.stderr, /synthetic restore failure/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

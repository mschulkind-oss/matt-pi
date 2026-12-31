// Focused unit tests covering extensions/footer.ts R3 + R7 regression fixes:
// 1. Preserving early session_start pills from footerData.getExtensionStatuses() without wiping on session_start.
// 2. Non-error styling for pi-automode (accent when active, dim when manual) while keeping high collapse priority.
// 3. Displaying and expiring footerData.getTransientHint() (e.g. Ctrl+O activity hint).
// 4. Subscribing to footerData.onBranchChange() and re-polling git immediately on session_switch.
// 5. Displaying sanitized session name from getSessionName() when set and omitting it when unset.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const scratchBase = process.env.YOLO_DURABLE_DIR || tmpdir();
const workDir = mkdtempSync(join(scratchBase, "footer-lifecycle-pills-"));
const agentDir = join(workDir, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;

await import("../helpers/pi-sdk-resolver.mjs");
const { SessionManager } = await import("@earendil-works/pi-coding-agent");
const { FooterDataProvider } = await import(
	"../../forks/pi/packages/coding-agent/src/core/footer-data-provider.ts"
);
const { DEFAULT_STATUS_BAR_CONFIG, formatSessionLabel, planStatusBar, registerFooter } = await import(
	"../../extensions/footer.ts"
);
const { renderSemanticNode } = await import(
	"../../forks/pi/packages/coding-agent/src/modes/interactive/components/semantic-surface.ts"
);

const theme = { fg: (_token, text) => text, bold: (text) => text };

after(() => {
	rmSync(workDir, { recursive: true, force: true });
});

function git(cwd, args) {
	return execFileSync("git", args, {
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
}

function initRepo(dir, branch) {
	execFileSync("mkdir", ["-p", dir]);
	git(dir, ["init", "-b", branch]);
	writeFileSync(join(dir, "README.md"), `# ${branch}\n`, "utf8");
	git(dir, ["add", "README.md"]);
	git(dir, ["commit", "-m", `init ${branch}`]);
}

async function waitUntil(predicate, timeoutMs = 10_000, label = "condition") {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 15));
	}
	throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function createBaseCtx(cwd, overrides = {}) {
	return {
		cwd,
		hasUI: true,
		model: { provider: "anthropic", id: "claude-sonnet-4-6", contextWindow: 200_000 },
		sessionManager: SessionManager.inMemory(cwd),
		getContextUsage: () => ({ tokens: 20_000, contextWindow: 200_000, percent: 10 }),
		...overrides,
	};
}

test("1. preserves early session_start pills from footerData in both eager (Core) and deferred (RPC) hosts", () => {
	// 1a. Eager host (Pi Core interactive mode): setFooter factory runs immediately during session_start.
	{
		const handlers = new Map();
		const hostStatuses = new Map([
			["pi-automode", "\x1b[38;2;122;162;247mAM ● a:2 d:0\x1b[39m"],
			["quota", "quota: 12m"],
		]);
		const footerData = {
			getGitBranch: () => "main",
			getExtensionStatuses: () => hostStatuses,
			getTransientHint: () => undefined,
			onBranchChange: () => () => {},
		};
		const emitted = [];
		let footerCleared = false;
		const ctx = createBaseCtx("/workspace/matt-pi", {
			ui: {
				setStatus(key, text) {
					if (text === undefined) hostStatuses.delete(key);
					else hostStatuses.set(key, text);
				},
				setFooter(factory) {
					if (!factory) {
						footerCleared = true;
						return;
					}
					const component = factory({}, theme, footerData);
					assert.deepEqual(component.render(120), []);
				},
				setSemanticSurface(key, slot, node) {
					emitted.push({ key, slot, node });
				},
			},
		});

		registerFooter({ on: (e, h) => handlers.set(e, h), getThinkingLevel: () => "medium" });
		handlers.get("session_start")?.({}, ctx);

		const initialNode = emitted.at(-1)?.node;
		assert.ok(initialNode, "session_start should emit semantic footer");
		const automodeItem = initialNode.items.find((i) => i.id === "status-pi-automode");
		const quotaItem = initialNode.items.find((i) => i.id === "status-quota");
		assert.ok(automodeItem, "early pi-automode pill must survive session_start");
		assert.equal(automodeItem.value, "AM ● a:2 d:0");
		assert.ok(quotaItem, "early quota pill must survive session_start");
		assert.equal(quotaItem.value, "quota: 12m");

		// Clearing an early pill via wrapped ctx.ui.setStatus removes it cleanly.
		ctx.ui.setStatus("quota", undefined);
		assert.equal(
			emitted.at(-1)?.node.items.some((i) => i.id === "status-quota"),
			false,
			"clearing early pill via setStatus removes it",
		);
		assert.ok(
			emitted.at(-1)?.node.items.some((i) => i.id === "status-pi-automode"),
			"other early pills remain intact",
		);

		handlers.get("session_shutdown")?.({}, ctx);
		assert.equal(footerCleared, true, "session_shutdown clears probe setFooter");
		assert.equal(emitted.at(-1)?.node, undefined);
	}

	// 1b. Deferred host (RPC mode before ui_attach): setFooter factory is invoked after session_start.
	{
		const handlers = new Map();
		const hostStatuses = new Map([["pi-automode", "AM ● a:0 d:0"]]);
		let pendingFactory;
		const emitted = [];
		const footerData = {
			getGitBranch: () => "main",
			getExtensionStatuses: () => hostStatuses,
			getTransientHint: () => undefined,
			onBranchChange: () => () => {},
		};
		const ctx = createBaseCtx("/workspace/matt-pi", {
			ui: {
				setStatus(key, text) {
					if (text === undefined) hostStatuses.delete(key);
					else hostStatuses.set(key, text);
				},
				setFooter(factory) {
					pendingFactory = factory;
				},
				setSemanticSurface(key, slot, node) {
					emitted.push({ key, slot, node });
				},
			},
		});

		registerFooter({ on: (e, h) => handlers.set(e, h), getThinkingLevel: () => "medium" });
		handlers.get("session_start")?.({}, ctx);
		assert.equal(typeof pendingFactory, "function");

		// Simulate RPC ui_attach instantiating the footer factory after session_start.
		pendingFactory({}, theme, footerData);
		const afterAttach = emitted.at(-1)?.node;
		assert.ok(
			afterAttach.items.some((i) => i.id === "status-pi-automode" && i.value === "AM ● a:0 d:0"),
			"deferred footer attachment republishes early session_start pills immediately",
		);

		handlers.get("session_shutdown")?.({}, ctx);
	}

	// 1c. Re-entering session_start without setFooter does not wipe already-observed pills.
	{
		const handlers = new Map();
		const emitted = [];
		const ctx = createBaseCtx("/workspace/matt-pi", {
			ui: {
				setStatus() {},
				setSemanticSurface(key, slot, node) {
					emitted.push({ key, slot, node });
				},
			},
		});

		registerFooter({ on: (e, h) => handlers.set(e, h), getThinkingLevel: () => "medium" });
		handlers.get("session_start")?.({}, ctx);
		ctx.ui.setStatus("pi-automode", "AM ● a:1 d:0");
		handlers.get("session_start")?.({}, ctx);
		assert.ok(
			emitted.at(-1)?.node.items.some((i) => i.id === "status-pi-automode" && i.value === "AM ● a:1 d:0"),
			"subsequent session_start preserves previously registered pills",
		);
		handlers.get("session_shutdown")?.({}, ctx);
	}
});

test("2. pi-automode pill uses non-error accent/dim tone with high survival priority while real alerts stay red", () => {
	const handlers = new Map();
	const emitted = [];
	const ctx = createBaseCtx("/workspace/matt-pi", {
		ui: {
			setStatus() {},
			setSemanticSurface(key, slot, node) {
				emitted.push({ key, slot, node });
			},
		},
	});

	registerFooter({ on: (e, h) => handlers.set(e, h), getThinkingLevel: () => "high" });
	handlers.get("session_start")?.({}, ctx);

	ctx.ui.setStatus("todos", "todos: 2/4");
	ctx.ui.setStatus("pi-automode", "\x1b[38;2;122;162;247mAM ● a:5 d:1\x1b[39m");
	ctx.ui.setStatus("coordinator", "coord: active");
	ctx.ui.setStatus("quota", "⚠ rate-limit 12s");

	const node = emitted.at(-1)?.node;
	const statusItems = node.items.filter((i) => i.id.startsWith("status-"));
	assert.deepEqual(
		statusItems.map((i) => i.id),
		["status-quota", "status-coordinator", "status-pi-automode", "status-todos"],
		"alerts sort first, then pinned coordinator/pi-automode in ef81832e28 order, then normal pills",
	);

	const quota = statusItems.find((i) => i.id === "status-quota");
	const coordinator = statusItems.find((i) => i.id === "status-coordinator");
	const automode = statusItems.find((i) => i.id === "status-pi-automode");
	const todos = statusItems.find((i) => i.id === "status-todos");

	assert.equal(quota.tone, "error");
	assert.equal(quota.priority, 1);

	assert.equal(coordinator.tone, "accent");
	assert.equal(coordinator.priority, 1);

	assert.equal(automode.tone, "accent", "active pi-automode must use accent tone, never alarming error/red");
	assert.notEqual(automode.tone, "error");
	assert.equal(automode.spans[0]?.tone, "accent");
	assert.equal(automode.priority, 1, "pi-automode stays priority 1 so it survives narrow collapse");

	assert.equal(todos.tone, "muted");
	assert.equal(todos.priority, 3);

	// Switching pi-automode to manual uses dim tone (never error/red).
	ctx.ui.setStatus("pi-automode", "AM ○ manual a:5 d:1");
	const manualAutomode = emitted.at(-1)?.node.items.find((i) => i.id === "status-pi-automode");
	assert.equal(manualAutomode.tone, "dim");
	assert.notEqual(manualAutomode.tone, "error");
	assert.equal(manualAutomode.priority, 1);

	handlers.get("session_shutdown")?.({}, ctx);
});

test("3. displays footerData.getTransientHint() on setTransientHint and clears it on expiry", async () => {
	// 3a. Pure planner rendering of transientHint.
	const hintPlan = planStatusBar(
		{
			cwd: "/workspace/matt-pi",
			git: { branch: "main", linkedWorktree: false, staged: 0, unstaged: 0, untracked: 0, ahead: 0, behind: 0 },
			model: "claude-sonnet-4-6",
			thinkingLevel: "medium",
			context: { tokens: 24_000, windowSize: 200_000, percent: 12 },
			totals: { input: 1000, output: 500, cost: 0.01, compactions: 0 },
			statuses: [{ key: "pi-automode", text: "AM ● a:0 d:0", priority: "high", tone: "accent" }],
			transientHint: "ctrl+i inspect · Activity: list; plugin details: collapsed",
		},
		120,
		DEFAULT_STATUS_BAR_CONFIG,
	);
	const hintItem = hintPlan.semanticNodes[0].items.find((i) => i.id === "transient-hint");
	assert.ok(hintItem, "planStatusBar emits transient-hint item when present");
	assert.equal(hintItem.value, "ctrl+i inspect · Activity: list; plugin details: collapsed");
	assert.equal(hintItem.priority, 1);
	assert.ok(hintPlan.semanticNodes[0].items.some((i) => i.id === "status-pi-automode"), "status pills stay visible alongside hint");
	const renderedHint = renderSemanticNode(hintPlan.semanticNodes[0], 120, theme).lines.join("\n");
	assert.match(renderedHint, /ctrl\+i inspect · Activity: list; plugin details: collapsed/);
	assert.match(renderedHint, /claude-sonnet-4-6/);

	// 3b. Live FooterDataProvider integration: setTransientHint shows immediately and auto-clears on timeout.
	const provider = new FooterDataProvider(workDir);
	const handlers = new Map();
	const emitted = [];
	const ctx = createBaseCtx(workDir, {
		ui: {
			setStatus(key, text) {
				provider.setExtensionStatus(key, text);
			},
			setFooter(factory) {
				if (factory) factory({}, theme, provider);
			},
			setSemanticSurface(key, slot, node) {
				emitted.push({ key, slot, node });
			},
		},
	});

	try {
		registerFooter({ on: (e, h) => handlers.set(e, h), getThinkingLevel: () => "medium" });
		handlers.get("session_start")?.({}, ctx);

		assert.equal(
			emitted.at(-1)?.node.items.some((i) => i.id === "transient-hint"),
			false,
			"no transient hint initially",
		);

		provider.setTransientHint("ctrl+i inspect · Activity: list; plugin details: expanded", 60);
		const duringHint = emitted.at(-1)?.node;
		assert.ok(
			duringHint.items.some(
				(i) => i.id === "transient-hint" && i.value === "ctrl+i inspect · Activity: list; plugin details: expanded",
			),
			"setTransientHint immediately emits the hint in the footer",
		);

		await waitUntil(
			() => !emitted.at(-1)?.node.items.some((i) => i.id === "transient-hint"),
			2_000,
			"transient hint expiry to clear footer hint",
		);
		assert.ok(
			emitted.at(-1)?.node.items.some((i) => i.id === "dir"),
			"workspace dir returns once transient hint expires",
		);
	} finally {
		handlers.get("session_shutdown")?.({}, ctx);
		provider.dispose();
	}
});

test("4. subscribes to footerData.onBranchChange() and immediately re-polls git on branch change and session_switch", async () => {
	const repoA = join(workDir, "repo-a");
	const repoB = join(workDir, "repo-b");
	initRepo(repoA, "main");
	initRepo(repoB, "other-session");
	writeFileSync(join(repoB, "README.md"), "# modified in repo-b\n", "utf8");

	let branchCallback;
	let unsubscribed = false;
	let currentProviderBranch = "main";
	const footerData = {
		getGitBranch: () => currentProviderBranch,
		getExtensionStatuses: () => new Map(),
		getTransientHint: () => undefined,
		onBranchChange(cb) {
			branchCallback = cb;
			return () => {
				unsubscribed = true;
				branchCallback = undefined;
			};
		},
	};

	const handlers = new Map();
	const emitted = [];
	const ui = {
		setStatus() {},
		setFooter(factory) {
			if (factory) factory({}, theme, footerData);
		},
		setSemanticSurface(key, slot, node) {
			if (node) emitted.push(node);
		},
	};

	const ctxA = createBaseCtx(repoA, { ui });
	registerFooter({ on: (e, h) => handlers.set(e, h), getThinkingLevel: () => "medium" });
	handlers.get("session_start")?.({}, ctxA);

	try {
		assert.equal(typeof branchCallback, "function", "registerFooter must subscribe to footerData.onBranchChange()");

		// Wait for initial cold async git poll on repoA ("main").
		await waitUntil(
			() => emitted.at(-1)?.items.some((i) => i.id === "branch" && i.value.includes("⎇ main")),
			10_000,
			"initial cold git poll on main",
		);

		// Switch git branch in repoA and add an unstaged change, then trigger onBranchChange().
		git(repoA, ["checkout", "-b", "feat/branch-watch"]);
		writeFileSync(join(repoA, "README.md"), "# dirty on feat/branch-watch\n", "utf8");
		currentProviderBranch = "feat/branch-watch";
		const beforeBranchChange = Date.now();
		branchCallback();

		// Immediate branch update appears without waiting for the 1500ms debounce timer.
		assert.ok(
			emitted.at(-1)?.items.some((i) => i.id === "branch" && i.value.includes("⎇ feat/branch-watch")),
			"onBranchChange immediately reflects new branch name",
		);
		await waitUntil(
			() => emitted.at(-1)?.items.some((i) => i.id === "git-dirty" && i.value.includes("~1")),
			10_000,
			"onBranchChange immediate git status re-poll",
		);
		assert.ok(
			Date.now() - beforeBranchChange < 10_000,
			"branch change re-poll must complete within poll budget",
		);

		// Now switch sessions to repoB on branch "other-session" (dirty ~1).
		const ctxB = createBaseCtx(repoB, { ui });
		const beforeSwitch = Date.now();
		handlers.get("session_start")?.({}, ctxB);

		await waitUntil(
			() =>
				emitted.at(-1)?.items.some((i) => i.id === "branch" && i.value.includes("⎇ other-session")) &&
				emitted.at(-1)?.items.some((i) => i.id === "git-dirty" && i.value.includes("~1")),
			10_000,
			"session_start immediate git re-poll for new repo cwd",
		);
		assert.ok(
			Date.now() - beforeSwitch < 10_000,
			"session_start git re-poll must run immediately without waiting for a stale debounce",
		);
	} finally {
		handlers.get("session_shutdown")?.({}, ctxA);
	}

	assert.equal(unsubscribed, true, "session_shutdown must unsubscribe from footerData.onBranchChange()");
});

test("5. displays sanitized session name when getSessionName() is set and omits it when unset", () => {
	assert.equal(formatSessionLabel(undefined), undefined);
	assert.equal(formatSessionLabel("   \n\t  "), undefined);
	assert.equal(formatSessionLabel("\x1b[32mFix\tR7\nfooter\x1b[0m"), "Fix R7 footer");

	// Pure planner: omitted when unset, rendered with low collapse priority (4) when set.
	const baseSnap = {
		cwd: "/workspace/matt-pi",
		git: { branch: "feat/r7-session-name", linkedWorktree: false, staged: 0, unstaged: 0, untracked: 0, ahead: 0, behind: 0 },
		model: "claude-sonnet-4-6",
		thinkingLevel: "medium",
		context: { tokens: 24_000, windowSize: 200_000, percent: 12 },
		totals: { input: 1000, output: 500, cost: 0.01, compactions: 0 },
		statuses: [{ key: "pi-automode", text: "AM ● a:0 d:0", priority: "high", tone: "accent" }],
	};

	const unsetPlan = planStatusBar(baseSnap, 120, DEFAULT_STATUS_BAR_CONFIG);
	assert.equal(
		unsetPlan.semanticNodes[0].items.some((i) => i.id === "session"),
		false,
		"session segment must be omitted when sessionName is unset",
	);

	const namedPlan = planStatusBar(
		{ ...baseSnap, sessionName: "\x1b[36mInvestigate   footer\nregression\x1b[0m" },
		120,
		DEFAULT_STATUS_BAR_CONFIG,
	);
	const sessionItem = namedPlan.semanticNodes[0].items.find((i) => i.id === "session");
	assert.ok(sessionItem, "session segment renders when sessionName is set");
	assert.equal(sessionItem.value, "Investigate footer regression");
	assert.equal(sessionItem.tone, "muted");
	assert.equal(sessionItem.priority, 4, "session name collapses before branch/pills on narrow widths");

	const wideText = renderSemanticNode(namedPlan.semanticNodes[0], 160, theme).lines.join("\n");
	assert.match(wideText, /Investigate footer regression/);

	// Narrow collapse preserves branch and pi-automode ahead of the session name.
	const narrowText = renderSemanticNode(namedPlan.semanticNodes[0], 44, theme).lines.join("\n");
	assert.match(narrowText, /feat\/r7-session-name/);
	assert.match(narrowText, /AM ● a:0 d:0/);

	// Live SessionManager integration: unset initially, appears after appendSessionInfo().
	const manager = SessionManager.inMemory("/workspace/matt-pi");
	const handlers = new Map();
	const emitted = [];
	const ctx = createBaseCtx("/workspace/matt-pi", {
		sessionManager: manager,
		ui: {
			setStatus() {},
			setSemanticSurface(key, slot, node) {
				if (node) emitted.push(node);
			},
		},
	});

	registerFooter({ on: (e, h) => handlers.set(e, h), getThinkingLevel: () => "medium" });
	handlers.get("session_start")?.({}, ctx);
	assert.equal(
		emitted.at(-1)?.items.some((i) => i.id === "session"),
		false,
		"unnamed SessionManager emits no session segment",
	);

	manager.appendSessionInfo("Daily driver polish");
	handlers.get("turn_end")?.({}, ctx);
	assert.ok(
		emitted.at(-1)?.items.some((i) => i.id === "session" && i.value === "Daily driver polish"),
		"named SessionManager renders getSessionName() cleanly in the footer",
	);

	handlers.get("session_shutdown")?.({}, ctx);
});

test("6. updates on thinking_level_select and session_info_changed, and cleanup drops stale state", () => {
	let thinkingLevel = "medium";
	const manager = SessionManager.inMemory("/workspace/matt-pi");
	const handlers = new Map();
	const emitted = [];
	const ctx = createBaseCtx("/workspace/matt-pi", {
		sessionManager: manager,
		ui: {
			setStatus() {},
			setSemanticSurface(_key, _slot, node) {
				if (node) emitted.push(node);
			},
		},
	});

	registerFooter({ on: (e, h) => handlers.set(e, h), getThinkingLevel: () => thinkingLevel });
	handlers.get("session_start")?.({}, ctx);

	thinkingLevel = "xhigh";
	handlers.get("thinking_level_select")?.({}, ctx);
	assert.ok(
		emitted.at(-1)?.right.some((m) => m.id === "thinking" && m.value.includes("xhigh")),
		"thinking_level_select updates model/thinking display",
	);

	manager.appendSessionInfo("Renamed via info event");
	handlers.get("session_info_changed")?.({}, ctx);
	assert.ok(
		emitted.at(-1)?.items.some((i) => i.id === "session" && i.value === "Renamed via info event"),
		"session_info_changed updates session label",
	);

	handlers.get("session_shutdown")?.({}, ctx);
	// After shutdown, a fresh session_start with an unnamed manager should not retain the old sessionName.
	const manager2 = SessionManager.inMemory("/workspace/matt-pi");
	const ctx2 = createBaseCtx("/workspace/matt-pi", {
		sessionManager: manager2,
		ui: ctx.ui,
	});
	handlers.get("session_start")?.({}, ctx2);
	assert.equal(
		emitted.at(-1)?.items.some((i) => i.id === "session"),
		false,
		"cleanup resets accountCache so new session does not see old sessionName",
	);
	handlers.get("session_shutdown")?.({}, ctx2);
});

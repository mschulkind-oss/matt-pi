import "../helpers/pi-sdk-resolver.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const GOLDEN_PATH = path.join(REPO_ROOT, "tools/storybook/semantic-goldens.json");

const { stripTerminalSequences } = await import("@earendil-works/pi-tui");
const { renderSemanticNode } = await import(
	path.join(REPO_ROOT, "forks/pi/packages/coding-agent/src/modes/interactive/components/semantic-surface.ts")
);
const { buildTaskStatusSemanticNode } = await import(
	path.join(REPO_ROOT, "forks/pi-background-tasks/tui.ts")
);
const {
	FLEET_FALLBACK_WIDGET_KEY,
	FLEET_STATUS_WIDGET_KEY,
	SubagentFleetStatus,
} = await import(
	path.join(REPO_ROOT, "forks/pi-subagents/src/tui/fleet-status.ts")
);
const { STATUS_BAR_STORY_FIXTURES, planStatusBar } = await import(
	path.join(REPO_ROOT, "extensions/footer.ts")
);
const { updateWidget: updateTodoWidget } = await import(
	path.join(REPO_ROOT, "forks/pi-manage-todo-list/src/ui/todo-widget.ts")
);

const IDENTITY_THEME = {
	fg: (_name, text) => text,
	bg: (_name, text) => text,
	bold: (text) => text,
	italic: (text) => text,
	underline: (text) => text,
	strikethrough: (text) => text,
};

function renderPlain(node, width) {
	return renderSemanticNode(node, width, IDENTITY_THEME).lines.map((line) => stripTerminalSequences(line).trimEnd());
}

function captureFleetNode(widgetEnabled) {
	const state = {
		baseCwd: REPO_ROOT,
		currentSessionId: "golden-session",
		asyncJobs: new Map([
			[
				"job-1",
				{
					asyncId: "job-1",
					asyncDir: "/tmp/job-1",
					mode: "single",
					status: "running",
					startedAt: Date.now() - 12_000,
					agents: ["worker"],
					task: "Verify semantic UI goldens",
				},
			],
		]),
		fleetJobs: new Map(),
		foregroundRuns: new Map(),
		foregroundControls: new Map(),
		lastForegroundControlId: null,
		cleanupTimers: new Map(),
		lastUiContext: null,
		poller: null,
		completionSeen: new Map(),
		watcher: null,
		watcherRestartTimer: null,
		resultFileCoalescer: { schedule: () => false, clear: () => {} },
	};
	const surfaces = new Map();
	const ctx = {
		hasUI: true,
		ui: {
			theme: IDENTITY_THEME,
			getToolsExpanded: () => false,
			getEditorText: () => "",
			onTerminalInput: () => () => {},
			notify: () => {},
			requestRender: () => {},
			setWidget: () => {},
			setSemanticSurface: (key, slot, node, options) => {
				if (node) surfaces.set(key, { slot, node, options });
				else surfaces.delete(key);
			},
		},
	};
	const fleet = new SubagentFleetStatus(state, () => {}, {
		refreshMs: 60_000,
		widgetEnabled,
	});
	try {
		fleet.setContext(ctx);
		fleet.refresh();
		return new Map(surfaces);
	} finally {
		fleet.dispose();
	}
}

function captureTodoNode() {
	let captured;
	const todos = [
		{ id: 1, title: "Pause tillr-drain", status: "completed" },
		{ id: 2, title: "Fix fleet fallback", status: "in-progress" },
		{ id: 3, title: "Add golden gate", status: "not-started" },
	];
	const state = {
		isEmpty: () => false,
		read: () => todos,
		getTodos: () => todos,
		getStats: () => ({ completed: 1, inProgress: 1, notStarted: 1, total: 3 }),
	};
	const ctx = {
		hasUI: true,
		ui: {
			setSemanticSurface: (_key, _slot, node) => {
				captured = node;
			},
		},
	};
	updateTodoWidget(state, ctx);
	return captured;
}

function normalizeElapsed(lines) {
	return lines.map((line) => line.replace(/\b\d{2}:\d{2}\b/g, "<MM:SS>").replace(/\b\d+s\b/g, "<Xs>"));
}

function buildLiveSnapshots() {
	const bgNode = buildTaskStatusSemanticNode(
		[
			{
				id: "t1",
				name: "Build",
				command: "sleep 30",
				cwd: REPO_ROOT,
				status: "running",
				completionPolicy: "silent",
				startedAt: 1000,
				bytesWritten: 0,
				watches: [{ id: "w1", taskId: "t1", condition: "exit", status: "active", createdAt: 1000, wake: true }],
			},
		],
		[{ id: "flapboard-matt-pi", state: "running" }],
	);

	const footerFixture = Object.values(STATUS_BAR_STORY_FIXTURES)[0];
	const footerPlan = planStatusBar(footerFixture.snapshot, 120);

	const todoNode = captureTodoNode();
	const fleetPrimarySurfaces = captureFleetNode(true);
	const fleetFallbackSurfaces = captureFleetNode(false);

	const primarySurface = fleetPrimarySurfaces.get(FLEET_STATUS_WIDGET_KEY);
	const fallbackSurface = fleetFallbackSurfaces.get(FLEET_FALLBACK_WIDGET_KEY);

	assert.ok(bgNode, "background-tasks semantic node must be produced");
	assert.ok(todoNode, "todo semantic node must be produced");
	assert.ok(primarySurface?.node, "fleet primary surface must mount when widgetEnabled:true");
	assert.ok(fallbackSurface?.node, "fleet fallback surface must mount on FLEET_FALLBACK_WIDGET_KEY when widgetEnabled:false");
	assert.equal(fallbackSurface.slot, "belowEditor", "fleet fallback surface must mount in belowEditor");

	const widths = [80, 120];
	const snapshots = {};
	const footerNode =
		footerPlan.semanticNodes.length === 1
			? footerPlan.semanticNodes[0]
			: { kind: "stack", direction: "vertical", children: footerPlan.semanticNodes };

	const cases = [
		["background-tasks", bgNode, false],
		["footer", footerNode, false],
		["todo-widget", todoNode, false],
		["fleet-primary", primarySurface.node, true],
		["fleet-fallback", fallbackSurface.node, true],
	];

	for (const [name, node, maskElapsed] of cases) {
		snapshots[name] = {};
		for (const width of widths) {
			const rendered = renderPlain(node, width);
			snapshots[name][String(width)] = maskElapsed ? normalizeElapsed(rendered) : rendered;
		}
	}
	return snapshots;
}

describe("semantic UI visual golden regression gate", () => {
	it("matches checked-in rendered golden lines and forbids passive action chrome", () => {
		const live = buildLiveSnapshots();

		for (const [name, byWidth] of Object.entries(live)) {
			for (const [width, lines] of Object.entries(byWidth)) {
				const joined = lines.join("\n");
				assert.ok(lines.length > 0, `${name}@${width} rendered zero lines`);
				assert.doesNotMatch(
					joined,
					/unsupported surface|\[object Object\]|\[(enter|r)\s+(Inspect|Refresh)\]/i,
					`${name}@${width} leaked unsupported surface, object coercion, or passive shortcut chrome: ${joined}`,
				);
			}
		}

		if (process.env.UPDATE_SEMANTIC_GOLDENS === "1") {
			fs.writeFileSync(GOLDEN_PATH, `${JSON.stringify(live, null, 2)}\n`, "utf8");
		}

		assert.ok(
			fs.existsSync(GOLDEN_PATH),
			`Missing golden file ${GOLDEN_PATH}. Run UPDATE_SEMANTIC_GOLDENS=1 npm run test:extensions`,
		);
		const expected = JSON.parse(fs.readFileSync(GOLDEN_PATH, "utf8"));
		assert.deepEqual(
			live,
			expected,
			"Rendered semantic UI lines drifted from tools/storybook/semantic-goldens.json. Review the diff carefully before running UPDATE_SEMANTIC_GOLDENS=1.",
		);
	});
});

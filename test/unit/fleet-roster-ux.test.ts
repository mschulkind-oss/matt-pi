import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AsyncJobState, SubagentState } from "../../src/shared/types.ts";
import { SubagentFleetStatus, collectFleetStatusEntries } from "../../src/tui/fleet-status.ts";
import { fleetRosterElapsed, fleetRosterLine } from "../../src/tui/fleet-roster.ts";
import { sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";
import { withAgentModelFiles, withAgentModelsJson } from "../support/helpers.ts";

const theme = { fg: (_name: string, text: string) => text, bg: (_name: string, text: string) => text, bold: (text: string) => text };

function stateForTest(): SubagentState {
	return { baseCwd: process.cwd(), currentSessionId: "ux-session", asyncJobs: new Map(), fleetJobs: new Map(), foregroundRuns: new Map(), foregroundControls: new Map(),
		lastForegroundControlId: null, cleanupTimers: new Map(), lastUiContext: null, poller: null, completionSeen: new Map(), watcher: null, watcherRestartTimer: null,
		resultFileCoalescer: { schedule: () => false, clear: () => {} } } as unknown as SubagentState;
}

function job(id: string, startedAt: number, facts: Partial<AsyncJobState> = {}): AsyncJobState {
	return { asyncId: id, asyncDir: `/tmp/${id}`, mode: "single", status: "running", startedAt, steps: [{ index: 0, agent: `${id}-worker`, status: facts.status ?? "running", startedAt }], ...facts } as AsyncJobState;
}

function harness(state: SubagentState, rows = 80, options: ConstructorParameters<typeof SubagentFleetStatus>[2] = {}) {
	let factory: ((tui: unknown, theme: unknown) => { render(width: number): string[] }) | undefined;
	const ctx = { hasUI: true, ui: { theme, getToolsExpanded: () => false, getEditorText: () => "", notify() {}, onTerminalInput: () => () => {},
		setWidget(_key: string, content: typeof factory) { factory = content; } } } as unknown as ExtensionContext;
	const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000, ...options });
	fleet.setContext(ctx);
	const widget = factory!({ terminal: { rows }, requestRender() {} }, theme);
	return { fleet, render: (width = 120) => widget.render(width) };
}

function withNow<T>(now: number, run: () => T): T {
	const originalNow = Date.now;
	Date.now = () => now;
	try { return run(); } finally { Date.now = originalNow; }
}

describe("Fleet roster order", () => {
	it("lists running work before needs-attention and finished rows, keeping the overflow count", () => withNow(100_000, () => {
		const state = stateForTest();
		// Attention rows are the newest, so newest-first order alone would bury the running ones.
		for (let index = 0; index < 6; index++) state.asyncJobs.set(`attn-${index}`, job(`attn-${index}`, 50_000 + index, { status: "failed", activityState: "needs_attention",
			steps: [{ index: 0, agent: `attn-${index}-worker`, status: "failed", activityState: "needs_attention" }] }));
		for (let index = 0; index < 3; index++) state.asyncJobs.set(`run-${index}`, job(`run-${index}`, 10_000 + index));
		const h = harness(state, 80, { maxRows: 6 });
		try {
			const lines = h.render();
			const body = lines.slice(1, -1);
			assert.deepEqual(body.slice(0, 3).map((line) => /run-(\d)-worker/.exec(line)?.[1]), ["2", "1", "0"], `running rows lead, newest first:\n${lines.join("\n")}`);
			assert.ok(body.slice(3).every((line) => /attn-\d-worker/.test(line)), lines.join("\n"));
			assert.match(lines.at(-1)!, /↓ 4 more/, "9 rows, 5 shown");
		} finally { h.fleet.dispose(); }
	}));

	it("ranks a terminal owner with running nested work as running", () => withNow(100_000, () => {
		const state = stateForTest();
		state.asyncJobs.set("attn", job("attn", 90_000, { status: "failed", activityState: "needs_attention", steps: [{ index: 0, agent: "attn-worker", status: "failed", activityState: "needs_attention" }] }));
		state.asyncJobs.set("owner", job("owner", 1_000, { status: "complete", steps: [{ index: 0, agent: "owner-worker", status: "complete" }],
			nestedChildren: [{ id: "leaf", parentRunId: "owner", parentStepIndex: 0, depth: 1, path: [], state: "running", agent: "leaf-worker", startedAt: 2_000 }] }));
		const h = harness(state);
		try {
			const lines = h.render();
			const owner = lines.findIndex((line) => line.includes("owner-worker"));
			const attn = lines.findIndex((line) => line.includes("attn-worker"));
			assert.ok(owner > 0 && attn > owner, lines.join("\n"));
		} finally { h.fleet.dispose(); }
	}));
});

describe("Fleet attention reasons", () => {
	it("says why rows need attention instead of a bare attention count", () => withNow(100_000, () => {
		const state = stateForTest();
		for (let index = 0; index < 3; index++) state.asyncJobs.set(`attn-${index}`, job(`attn-${index}`, 50_000 + index, { status: "failed", activityState: "needs_attention",
			steps: [{ index: 0, agent: `attn-${index}-worker`, status: "failed", activityState: "needs_attention" }] }));
		state.asyncJobs.set("asking", job("asking", 60_000, { activityState: "needs_attention", steps: [{ index: 0, agent: "asking-worker", status: "running", activityState: "needs_attention",
			currentTool: "contact_supervisor", currentToolStartedAt: 90_000, startedAt: 60_000 }] }));
		state.asyncJobs.set("idle", job("idle", 70_000, { activityState: "needs_attention", steps: [{ index: 0, agent: "idle-worker", status: "running", activityState: "needs_attention", startedAt: 70_000 }] }));
		const h = harness(state);
		try {
			const lines = h.render();
			const frame = lines.join("\n");
			assert.doesNotMatch(frame, /attention/, frame);
			assert.match(lines[0]!, /⚠ 3 failed · 1 needs reply · 1 needs review/, frame);
			// The glyph stays in the narrow state cell; the word that explains it leads the detail column.
			assert.match(lines.find((line) => line.includes("asking-worker"))!, /\? .*reply/);
			assert.match(lines.find((line) => line.includes("idle-worker"))!, /\? .*review/);
			assert.match(lines.find((line) => line.includes("attn-0-worker"))!, /! .*failed/);
			assert.doesNotMatch(lines.find((line) => line.includes("attn-0-worker"))!, /\? !/, "one glyph per state");
		} finally { h.fleet.dispose(); }
	}));

	it("names attention reasons in the compact overview too", () => withNow(100_000, () => {
		const state = stateForTest();
		state.asyncJobs.set("idle", job("idle", 70_000, { activityState: "needs_attention", steps: [{ index: 0, agent: "idle-worker", status: "running", activityState: "needs_attention", startedAt: 70_000 }] }));
		const h = harness(state, 80, { detailMode: "compact" });
		try {
			const frame = h.render().join("\n");
			assert.match(frame, /⚠ 1 review · 1 active agent/, frame);
			assert.doesNotMatch(frame, /attention/, frame);
		} finally { h.fleet.dispose(); }
	}));
});

describe("Fleet roster fixed cells", () => {
	it("formats elapsed time at one fixed width", () => {
		assert.equal(fleetRosterElapsed(9_000), "00:09");
		assert.equal(fleetRosterElapsed(380_000), "06:20");
		assert.equal(fleetRosterElapsed(2_496_000), "41:36");
		assert.equal(fleetRosterElapsed(3_900_000), "1h05m");
		assert.equal(fleetRosterElapsed(50 * 3_600_000), "  50h");
		assert.equal(fleetRosterElapsed(200 * 3_600_000), "   8d");
		for (const ms of [0, 999, 59_999, 3_599_999, 3_600_000, 36_000_000]) assert.equal(fleetRosterElapsed(ms).length, 5, String(ms));
	});

	it("fills empty slots with a placeholder at the same column as a full row", () => {
		for (const width of [70, 100, 120]) {
			const full = fleetRosterLine({ role: "worker", state: "running", elapsed: "9s", model: "provider/model", counters: "↓1k", live: { ageMs: 7_000, name: "reading" }, assignment: "Task" }, width);
			const blank = fleetRosterLine({ role: "worker", state: "running" }, width);
			assert.equal(visibleWidth(full), width);
			assert.equal(visibleWidth(blank), width);
			const columns = width >= 100
				? { glyph: 16, age: 18, name: 24, elapsed: 33, model: 39, counters: 59 }
				: { glyph: 14, age: 16, name: 22, elapsed: 31, model: 37, counters: 0 };
			for (const start of [columns.glyph, columns.elapsed, columns.model].concat(columns.counters ? [columns.counters] : [])) {
				assert.notEqual(sliceByColumn(full, start, 1, true), " ", `${width}: full cell at ${start}`);
				assert.notEqual(sliceByColumn(blank, start, 1, true), " ", `${width}: blank cell at ${start} needs a placeholder:\n${blank}`);
			}
			assert.equal(sliceByColumn(full, columns.age, 5, true), "   7s", `${width}: age slot`);
			assert.equal(sliceByColumn(full, columns.name, 9, true), "reading  ", `${width}: name slot`);
			assert.equal(sliceByColumn(blank, columns.age, 15, true).trim(), "", `${width}: an empty liveness cell is blank`);
			assert.match(blank, /--:--/);
			assert.match(blank, /│ ·/);
		}
	});
});

describe("Fleet roster liveness cell", () => {
	it("keeps the age and the name in fixed slots as the age grows", () => {
		const slots = { 70: [16, 22, 31, 37], 100: [18, 24, 33, 39, 59] } as const;
		for (const width of [70, 100] as const) {
			const [age, name, elapsed, model, counters] = slots[width];
			for (const [ageMs, expected] of [[7_000, "   7s"], [74_000, "1m14s"], [900_000, "  15m"]] as const) {
				const line = fleetRosterLine({ role: "worker", state: "running", elapsed: "9s", model: "provider/model", counters: "↓1k", live: { ageMs, name: "streaming" }, assignment: "Task" }, width);
				assert.equal(visibleWidth(line), width);
				assert.equal(sliceByColumn(line, age, 5, true), expected, `age slot at ${width}`);
				assert.equal(sliceByColumn(line, name, 9, true), "streaming", `name slot at ${width}`);
				// The columns after the cell never move, whichever age it holds.
				assert.equal(sliceByColumn(line, elapsed, 5, true), "00:09", `elapsed follows the cell at ${width}`);
				assert.notEqual(sliceByColumn(line, model, 1, true), " ", `model follows the elapsed at ${width}`);
				if (counters !== undefined) assert.match(sliceByColumn(line, counters, 17, true), /↓1k/, `counters close the fixed cells at ${width}`);
			}
		}
	});

	it("spells the activity and drops the request, progress and observed ages", () => {
		const line = fleetRosterLine({ role: "worker", state: "running", elapsed: "9s", live: { ageMs: 61_000, name: "reading" }, assignment: "Task" }, 120);
		const plain = line.replace(/\x1b\[[0-9;]*m/g, "");
		assert.match(plain, /1m01s reading/);
		assert.doesNotMatch(plain, /request|progress|observed|\bag(?:o|e)\b|waiting 00:00|tool /);
		// The state glyph keeps its own cell before the liveness cell.
		assert.equal(sliceByColumn(plain, 16, 2, true), "~ ");
	});

	it("shows an unknown age as unknown and an empty cell as blank", () => {
		const unknown = fleetRosterLine({ role: "worker", state: "running", elapsed: "9s", live: { name: "quiet" }, assignment: "Task" }, 120).replace(/\x1b\[[0-9;]*m/g, "");
		assert.match(unknown, / quiet /);
		assert.equal(sliceByColumn(unknown, 18, 5, true), "     ", "no age is invented");
		assert.equal(sliceByColumn(unknown, 24, 9, true), "quiet    ");
		const blank = fleetRosterLine({ role: "worker", state: "running", live: undefined, assignment: "Task" }, 120).replace(/\x1b\[[0-9;]*m/g, "");
		assert.equal(sliceByColumn(blank, 18, 15, true), " ".repeat(15), "an absent cell is blank, not a placeholder");
	});

	it("truncates a tool with no alias to eight columns plus an ellipsis", () => {
		const line = fleetRosterLine({ role: "worker", state: "running", live: { name: "mcp__chrome_devtools__navigate" }, assignment: "Task" }, 120);
		assert.equal(sliceByColumn(line, 24, 9, true), "mcp__chr…");
	});

	it("tones the cell from the one staleness verdict", () => {
		const toned: Array<[string, string]> = [];
		const tone = { record: (text: string, color: string) => { toned.push([text, color]); return text; } };
		const facts = { role: "worker", state: "running", elapsed: "9s", assignment: "Task" } as const;
		fleetRosterLine({ ...facts, live: { ageMs: 61_000, name: "waiting", stale: true } }, 120, (text) => text, tone.record);
		assert.equal(toned.find(([text]) => text.includes("waiting"))?.[1], "warning", JSON.stringify(toned));
		const live: Array<[string, string]> = [];
		fleetRosterLine({ ...facts, live: { ageMs: 61_000, name: "waiting" } }, 120, (text) => text, (text, color) => { live.push([text, color]); return text; });
		assert.equal(live.find(([text]) => text.includes("waiting"))?.[1], "muted", JSON.stringify(live));
	});

	it("drops counters, then model, then elapsed when the row cannot spare their columns", () => {
		const facts = { role: "worker", state: "running", elapsed: "06:20", live: { ageMs: 3_000, name: "streaming" }, model: "provider/model", counters: "↓33.6k \uee9c29.7k", assignment: "Task" };
		const wide = fleetRosterLine(facts, 120).replace(/\x1b\[[0-9;]*m/g, "");
		assert.match(wide, /↓33\.6k/);
		assert.match(wide, /Model/);
		assert.match(wide, /06:20/);
		const narrow = fleetRosterLine(facts, 70).replace(/\x1b\[[0-9;]*m/g, "");
		assert.doesNotMatch(narrow, /↓33\.6k/, "the counters go first");
		assert.match(narrow, /Model/);
		assert.match(narrow, /06:20/);
		assert.match(narrow, /3s streaming/, "the liveness cell outlives every dropped column");
		const thin = fleetRosterLine(facts, 40).replace(/\x1b\[[0-9;]*m/g, "");
		assert.doesNotMatch(thin, /06:20/, "the total elapsed goes last");
		assert.match(thin, /streaming/);
	});

	it("shows the model's own words instead of the raw id in the model cell", () => {
		const line = fleetRosterLine({ role: "worker", state: "running", elapsed: "9s", model: "meta/muse-wonder-1.0-contributor", counters: "↓1k", live: { ageMs: 7_000, name: "reading" }, assignment: "Task" }, 120).replace(/\x1b\[[0-9;]*m/g, "");
		assert.match(line, /Muse Wonder 1\.0/);
		assert.doesNotMatch(line, /contributor/);
		assert.doesNotMatch(line, /meta\//);
		assert.doesNotMatch(line, /muse-wonder-1\.0/);
	});

	it("shows the registry display name in the model cell when the registry names the model", () => {
		withAgentModelsJson({ providers: { meta: { models: [{ id: "muse-wonder-1.0-contributor", name: "Wonder 1.0" }] } } }, () => {
			const line = fleetRosterLine({ role: "worker", state: "running", elapsed: "9s", model: "meta/muse-wonder-1.0-contributor", counters: "↓1k", live: { ageMs: 7_000, name: "reading" }, assignment: "Task" }, 120).replace(/\x1b\[[0-9;]*m/g, "");
			assert.match(line, /Wonder 1\.0/);
			assert.doesNotMatch(line, /muse-wonder-1\.0/);
		});
	});

	it("shows the owner's route name in the model cell, never the provider-prefixed id", () => {
		// The `openrouter` rows as this machine's `yolo-model-lists.json` renders them (read 2026-10-16),
		// the surface a provider pi ships is named on; the twin names the same wire ids at 200k.
		const lists = { providers: { openrouter: { models: [
			{ id: "deepseek/deepseek-v4.1-flash:floor", name: "DeepSeek Floor" },
			{ id: "deepseek/deepseek-v4.1-flash:nitro", name: "DeepSeek Nitro" },
		] } } };
		const models = { providers: { "openrouter-200k": { models: [
			{ id: "deepseek/deepseek-v4.1-flash:floor", name: "DeepSeek Floor (200k)" },
		] } } };
		withAgentModelFiles({ models, lists }, () => {
			const line = fleetRosterLine({ role: "worker", state: "running", elapsed: "9s", model: "openrouter/deepseek/deepseek-v4.1-flash:floor", counters: "↓1k", live: { ageMs: 7_000, name: "reading" }, assignment: "Task" }, 120).replace(/\x1b\[[0-9;]*m/g, "");
			assert.match(line, /DeepSeek Floor/);
			// The cell's own left-clip keeps the tail of a name it cannot fit; the id must not survive it.
			const thinking = fleetRosterLine({ role: "worker", state: "running", elapsed: "9s", model: "openrouter/deepseek/deepseek-v4.1-flash:floor · thinking medium", thinking: "medium", counters: "↓1k", live: { ageMs: 7_000, name: "reading" }, assignment: "Task" }, 120).replace(/\x1b\[[0-9;]*m/g, "");
			assert.match(thinking, /Seek Floor/);
			assert.doesNotMatch(thinking + line, /openrouter|deepseek-v4\.1-flash|200k/);
		});
	});
});

describe("Fleet rows restored from a previous process", () => {
	it("freezes the recorded clock and says liveness unknown until a fresh status write", () => {
		const state = stateForTest();
		const restored = job("restored", 10_000, { restoredAt: 50_000, updatedAt: 40_000,
			steps: [{ index: 0, agent: "old-worker", status: "running", startedAt: 10_000, currentTool: "bash", currentToolStartedAt: 30_000 }] });
		state.asyncJobs.set("restored", restored);
		const h = harness(state);
		try {
			const first = withNow(100_000, () => h.render());
			const later = withNow(105_000, () => h.render());
			assert.deepEqual(later, first, "nothing ticks on a restored row");
			const row = first.find((line) => line.includes("old-worker")) ?? assert.fail(first.join("\n"));
			assert.match(first[0]!, /⚠ 1 liveness unknown/, first.join("\n"));
			assert.match(row, /\? .*unknown/);
			assert.match(row, /00:30/, "recorded elapsed: last status write minus start");
			assert.doesNotMatch(row, /waiting/);
			restored.updatedAt = 104_000; // the runner wrote status after the restore: live proof
			const live = withNow(106_000, () => h.render());
			const liveRow = live.find((line) => line.includes("old-worker"))!;
			assert.doesNotMatch(live.join("\n"), /liveness unknown/);
			assert.match(liveRow, /01:36/);
		} finally { h.fleet.dispose(); }
	});
});

describe("Fleet liveness heartbeats", () => {
	it("makes a quiet restored row live again once a heartbeat newer than the restore arrives", () => {
		const state = stateForTest();
		const restored = job("quiet", 10_000, { restoredAt: 50_000, updatedAt: 40_000, heartbeatAt: 45_000,
			steps: [{ index: 0, agent: "quiet-worker", status: "running", startedAt: 10_000 }] });
		state.asyncJobs.set("quiet", restored);
		const h = harness(state);
		try {
			const before = withNow(100_000, () => h.render()).join("\n");
			assert.match(before, /liveness unknown/, "a heartbeat from before the restore proves nothing");
			restored.heartbeatAt = 99_000; // the runner is alive but has had no event to write
			const live = withNow(100_000, () => h.render());
			const row = live.find((line) => line.includes("quiet-worker")) ?? assert.fail(live.join("\n"));
			assert.doesNotMatch(live.join("\n"), /liveness unknown|stale/, live.join("\n"));
			assert.match(row, /01:30/, "the live clock ticks from the start time");
			const later = withNow(101_000, () => h.render()).find((line) => line.includes("quiet-worker"))!;
			assert.match(later, /01:31/);
		} finally { h.fleet.dispose(); }
	});

	it("stops ticking and says stale when heartbeats stop arriving", () => {
		const state = stateForTest();
		state.asyncJobs.set("gone", job("gone", 10_000, { updatedAt: 20_000, heartbeatAt: 190_000,
			steps: [{ index: 0, agent: "gone-worker", status: "running", startedAt: 10_000, currentTool: "bash", currentToolStartedAt: 30_000,
				nativeProgress: { lastRequestAt: 30_000, currentRequestAt: 30_000, phase: "waiting", lastProgressAt: 120_000 } }] }));
		const h = harness(state);
		try {
			const first = withNow(200_000, () => h.render());
			const row = first.find((line) => line.includes("gone-worker")) ?? assert.fail(first.join("\n"));
			assert.match(first[0]!, /⚠ 1 stale/, first.join("\n"));
			assert.match(row, /\? .*stale/);
			// Stale is one progress verdict, not a heartbeat guess: this runner wrote 10s ago and still reads stale.
			assert.match(row, /1m20s bash/, "the running tool names the cell");
			assert.match(row, /03:00/, "elapsed frozen at the last recorded write");
			// The verdict is one fact: it is the row's attention reason and the cell's tone.
			const entry = collectFleetStatusEntries(state).find((candidate) => candidate.key === "async:gone:0");
			assert.equal(entry?.stale, true);
			assert.equal(entry?.live?.stale, true);
			const later = withNow(205_000, () => h.render()).find((line) => line.includes("gone-worker"))!;
			assert.match(later, /1m25s bash/, "the one age keeps growing while nothing progresses");
		} finally { h.fleet.dispose(); }
	});

	it("does not judge a runner that records no real progress, however its heartbeats read", () => {
		const state = stateForTest();
		state.asyncJobs.set("legacy", job("legacy", 10_000, { updatedAt: 20_000, heartbeatAt: 40_000, steps: [{ index: 0, agent: "legacy-worker", status: "running", startedAt: 10_000 }] }));
		const h = harness(state);
		try {
			const frame = withNow(200_000, () => h.render()).join("\n");
			assert.doesNotMatch(frame, /stale/, frame);
		} finally { h.fleet.dispose(); }
	});

	it("keeps a recent heartbeat live and does not judge runners that never send one", () => {
		const state = stateForTest();
		state.asyncJobs.set("fresh", job("fresh", 10_000, { updatedAt: 20_000, heartbeatAt: 190_000, steps: [{ index: 0, agent: "fresh-worker", status: "running", startedAt: 10_000 }] }));
		state.asyncJobs.set("legacy", job("legacy", 10_000, { updatedAt: 20_000, steps: [{ index: 0, agent: "legacy-worker", status: "running", startedAt: 10_000 }] }));
		const h = harness(state);
		try {
			const frame = withNow(200_000, () => h.render()).join("\n");
			assert.doesNotMatch(frame, /stale|unknown/, frame);
		} finally { h.fleet.dispose(); }
	});
});

describe("Fleet specific attention causes", () => {
	const flagged = (id: string, startedAt: number, cause?: AsyncJobState["attentionCause"]) => job(id, startedAt, { activityState: "needs_attention", ...(cause ? { attentionCause: cause } : {}),
		steps: [{ index: 0, agent: `${id}-worker`, status: "running", activityState: "needs_attention", startedAt, ...(cause ? { attentionCause: cause } : {}) }] });

	it("names the watchdog, tool-failure and steering cause instead of needs review", () => withNow(100_000, () => {
		const state = stateForTest();
		state.asyncJobs.set("idle", flagged("idle", 60_000, "no_progress"));
		state.asyncJobs.set("open", flagged("open", 61_000, "tool_open"));
		state.asyncJobs.set("broken", flagged("broken", 62_000, "tool_failures"));
		state.asyncJobs.set("steer", flagged("steer", 63_000, "steer_failed"));
		state.asyncJobs.set("old", flagged("old", 64_000));
		const h = harness(state);
		try {
			const lines = h.render();
			const frame = lines.join("\n");
			assert.match(lines[0]!, /⚠ 1 watchdog: no progress · 1 watchdog: tool open · 1 tool failed · 1 steer failed · 1 needs review/, frame);
			const row = (id: string) => lines.find((line) => line.includes(`${id}-worker`)) ?? assert.fail(frame);
			// Cells use short words, as the roster does for review, reply and unknown.
			assert.match(row("idle"), /\? .*stalled/);
			assert.match(row("open"), /\? .*tool open/);
			assert.match(row("broken"), /\? .*tool err/);
			assert.match(row("steer"), /\? .*steer err/);
			assert.match(row("old"), /\? .*review/, "an old status with no recorded cause stays generic");
			const columns = ["idle", "open", "broken", "steer", "old"].map((id) => row(id).indexOf("--:--") >= 0 ? row(id).indexOf("--:--") : row(id).search(/\d\d:\d\d/));
			assert.ok(columns.every((column) => column === columns[0]), `cells stay aligned:\n${frame}`);
			for (const width of [70, 100]) {
				const narrow = h.render(width);
				const plain = narrow.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
				for (const id of ["idle", "open", "broken", "steer"]) assert.doesNotMatch(plain.find((line) => line.includes(`${id}-`)) ?? assert.fail(plain.join("\n")), /…\s*\d\d:/, `${width}: the cell word fits`);
			}
		} finally { h.fleet.dispose(); }
	}));

	it("uses the run-level cause when a step has none", () => withNow(100_000, () => {
		const state = stateForTest();
		state.asyncJobs.set("run", job("run", 60_000, { activityState: "needs_attention", attentionCause: "tool_failures",
			steps: [{ index: 0, agent: "run-worker", status: "running", activityState: "needs_attention", startedAt: 60_000 }] }));
		const h = harness(state, 80, { detailMode: "compact" });
		try {
			const frame = h.render().join("\n");
			assert.match(frame, /⚠ 1 tool err · 1 active agent/, frame);
			assert.doesNotMatch(frame, /review/, frame);
		} finally { h.fleet.dispose(); }
	}));
});

import assert from "node:assert/strict";
import test from "node:test";
import { GROUPS, SCENARIOS, scenariosByGroup, validateScenarios } from "../../tools/storybook/lockstep/scenarios.mjs";
import {
	BANDS,
	applyAllowList,
	diffLockstepFrames,
	gateScenario,
	maskFrame,
	segmentBands,
	validateAllowList,
	checkThemeInvariants,
} from "../../tools/storybook/lockstep/normalize-diff.mjs";
import {
	combineVerdicts,
	createCaptureBarrier,
	renderHtmlReport,
	runByGroup,
	summarizeReport,
	trustLockstepWorkspace,
} from "../../tools/storybook/lockstep-parity.mjs";
import { writeMenuParityFixture } from "../../tools/storybook/menu-parity.mjs";
import { prepareScenarioFiles, sessionArgs, sessionModeFor } from "../../tools/storybook/lockstep/session-fixtures.mjs";
import { registerTaskOwner, LOCKSTEP_TASK_ID } from "../../tools/storybook/lockstep/task-owner.mjs";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const COLS = 40;
const ROWS = 14;
const RULE = "─".repeat(COLS);

// Builds a Frame in the shape VTScreen.toFrame() emits. Lines are padded to COLS.
// `styles` maps "row:col" to a partial cell (fg, bg, bold, inverse, w).
function makeFrame(lines, { styles = {}, cols = COLS, rows = ROWS } = {}) {
	const grid = Array.from({ length: rows }, (_, r) => {
		const text = (lines[r] ?? "").padEnd(cols, " ");
		return {
			cells: [...text].slice(0, cols).map((ch, c) => {
				const extra = styles[`${r}:${c}`] ?? {};
				return { ch, ...extra };
			}),
		};
	});
	return { id: "frame", title: "frame", surface: "native-tui", width: cols, height: rows, rows: grid };
}

// A standard lockstep layout: transcript text, a pre-editor gap, a rule-bounded editor, and a footer.
function standardLines() {
	const lines = Array.from({ length: ROWS }, () => "");
	lines[0] = "user: hello";
	lines[1] = "assistant: hi there";
	lines[ROWS - 6] = RULE; // top editor rule
	lines[ROWS - 5] = "> type here";
	lines[ROWS - 4] = RULE; // bottom editor rule
	lines[ROWS - 3] = "footer line one";
	lines[ROWS - 2] = "footer line two";
	return lines;
}

test("scenario table has 28 lockstep states in Groups A/B/C of 10/8/10", () => {
	assert.equal(SCENARIOS.length, 28);
	assert.deepEqual(GROUPS, ["A", "B", "C"]);
	assert.equal(scenariosByGroup("A").length, 10);
	assert.equal(scenariosByGroup("B").length, 8);
	assert.equal(scenariosByGroup("C").length, 10);
	assert.doesNotThrow(() => validateScenarios(SCENARIOS));
});

test("lockstep fixtures pre-trust their workspace so the project-trust prompt never blocks a scenario", () => {
	const root = mkdtempSync(join(tmpdir(), "lockstep-trust-"));
	try {
		const cwd = join(root, "workspace");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		trustLockstepWorkspace({ agentDir, cwd });
		const trust = JSON.parse(readFileSync(join(agentDir, "trust.json"), "utf8"));
		assert.deepEqual(trust, { [realpathSync(cwd)]: true });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("every lockstep scenario is driven live: none declares a needs marker", () => {
	const notDriven = SCENARIOS.filter((s) => s.needs).map((s) => s.id);
	assert.deepEqual(notDriven, []);
	for (const s of SCENARIOS) assert.ok(s.steps.length > 0, `${s.id} has no steps`);
});

test("scenario validation rejects duplicate ids and unknown groups", () => {
	const dup = [SCENARIOS[0], { ...SCENARIOS[1], id: SCENARIOS[0].id }];
	assert.throws(() => validateScenarios(dup), /duplicate scenario id/);
	assert.throws(() => validateScenarios([{ ...SCENARIOS[0], group: "Z" }]), /unknown group/);
});

test("identical frames pass the gate with no diffs", () => {
	const frame = makeFrame(standardLines());
	const result = gateScenario({ id: "s", pi: frame, native: frame, rules: [] });
	assert.equal(result.pass, true);
	assert.equal(result.diffCount, 0);
});

test("segmentBands splits a frame into transcript, pre-editor, editor and footer", () => {
	const seg = segmentBands(makeFrame(standardLines()));
	assert.equal(seg.ok, true);
	assert.deepEqual(BANDS, ["transcript", "pre-editor", "editor", "footer"]);
	assert.deepEqual(seg.bands.editor, { start: ROWS - 6, end: ROWS - 4 });
	assert.deepEqual(seg.bands.footer, { start: ROWS - 3, end: ROWS - 1 });
	assert.equal(seg.bands.transcript.start, 0);
});

test("a frame without two editor rules fails segmentation instead of passing silently", () => {
	const frame = makeFrame(["just text"]);
	const seg = segmentBands(frame);
	assert.equal(seg.ok, false);
	const result = gateScenario({ id: "s", pi: frame, native: frame, rules: [] });
	assert.equal(result.pass, false);
	assert.match(result.failures.join("\n"), /segmentation/);
});

// ---- Perturb negative tests: each regression class must fail the gate ----

test("perturb: a column shift (one inserted space) fails the gate", () => {
	const pi = makeFrame(standardLines());
	const shifted = standardLines();
	shifted[0] = " user: hello";
	const result = gateScenario({ id: "s", pi, native: makeFrame(shifted), rules: [] });
	assert.equal(result.pass, false);
	assert.ok(result.byKind.glyph > 0, "column shift must surface as glyph diffs");
});

test("perturb: a single glyph change in the editor band fails the gate", () => {
	const pi = makeFrame(standardLines());
	const changed = standardLines();
	changed[ROWS - 5] = "> type hero";
	const result = gateScenario({ id: "s", pi, native: makeFrame(changed), rules: [] });
	assert.equal(result.pass, false);
	assert.equal(result.byKind.glyph, 1);
	assert.equal(result.unaccepted[0].band, "editor");
});

test("perturb: a one-cell foreground RGB change fails the gate as a fg diff", () => {
	const pi = makeFrame(standardLines());
	const native = makeFrame(standardLines(), { styles: { [`${ROWS - 3}:0`]: { fg: "#ff0000" } } });
	const result = gateScenario({ id: "s", pi, native, rules: [] });
	assert.equal(result.pass, false);
	assert.equal(result.byKind.fg, 1);
	assert.equal(result.unaccepted[0].band, "footer");
});

test("perturb: a background RGB change fails the gate as a bg diff", () => {
	const pi = makeFrame(standardLines());
	const native = makeFrame(standardLines(), { styles: { "0:0": { bg: "#101010" } } });
	const result = gateScenario({ id: "s", pi, native, rules: [] });
	assert.equal(result.pass, false);
	assert.equal(result.byKind.bg, 1);
});

test("perturb: an attribute change (inverse) fails the gate as an attr diff", () => {
	const pi = makeFrame(standardLines());
	const native = makeFrame(standardLines(), { styles: { "1:0": { inverse: true } } });
	const result = gateScenario({ id: "s", pi, native, rules: [] });
	assert.equal(result.pass, false);
	assert.equal(result.byKind.attr, 1);
});

test("perturb: a wide-glyph width change fails the gate as a column diff", () => {
	const pi = makeFrame(standardLines());
	const native = makeFrame(standardLines(), { styles: { "0:3": { w: 2 } } });
	const result = gateScenario({ id: "s", pi, native, rules: [] });
	assert.equal(result.pass, false);
	assert.equal(result.byKind.column, 1);
});

test("a non-hex color value violates the #rrggbb theme invariant", () => {
	const frame = makeFrame(standardLines(), { styles: { "2:2": { fg: "ansi:31" } } });
	const violations = checkThemeInvariants(frame);
	assert.equal(violations.length, 1);
	assert.equal(violations[0].row, 2);
	const result = gateScenario({ id: "s", pi: frame, native: frame, rules: [] });
	assert.equal(result.pass, false);
});

// ---- Scoped allow-list: no global wildcard, every accepted diff names its band and kind ----

test("allow-list rejects a global wildcard band", () => {
	assert.throws(
		() => validateAllowList([{ id: "x", band: "*", kind: "fg", reason: "r", owner: "o" }]),
		/band must be one of/,
	);
});

test("allow-list rejects a rule without scenarios or a decision link", () => {
	const rule = { id: "x", band: "footer", kind: "fg", reason: "r", owner: "o" };
	assert.throws(() => validateAllowList([rule]), /needs scenarios/);
	assert.throws(() => validateAllowList([{ ...rule, scenarios: ["*"] }]), /needs scenarios/);
	assert.throws(() => validateAllowList([{ ...rule, scenarios: [] }]), /needs scenarios/);
	assert.throws(() => validateAllowList([{ ...rule, scenarios: ["A01-welcome"] }]), /needs a decision/);
	assert.throws(() => validateAllowList([{ ...rule, scenarios: ["A01-welcome"], decision: "later" }]), /needs a decision/);
	assert.doesNotThrow(() =>
		validateAllowList([{ ...rule, scenarios: ["A01-welcome"], decision: "docs/design/native-tui-lockstep-parity-audit.md#2" }]),
	);
});

test("allow-list rejects a rule without a reason or owner", () => {
	assert.throws(() => validateAllowList([{ id: "x", band: "footer", kind: "fg" }]), /needs a reason/);
	assert.throws(
		() => validateAllowList([{ id: "x", band: "footer", kind: "fg", reason: "r" }]),
		/needs an owner/,
	);
});

test("a scoped allow-list accepts only the named band and kind", () => {
	const pi = makeFrame(standardLines());
	const native = makeFrame(standardLines(), { styles: { [`${ROWS - 3}:0`]: { fg: "#ff0000" } } });
	const decision = "docs/design/native-tui-lockstep-parity-audit.md";
	const rules = validateAllowList([
		{ id: "footer-accent", band: "footer", kind: "fg", reason: "accepted accent", owner: "design", scenarios: ["s"], decision },
	]);
	assert.equal(gateScenario({ id: "s", pi, native, rules }).pass, true);
	assert.equal(gateScenario({ id: "other", pi, native, rules }).pass, false, "a rule names its scenarios");

	const wrongBand = validateAllowList([
		{ id: "editor-only", band: "editor", kind: "fg", reason: "r", owner: "o", scenarios: ["s"], decision },
	]);
	assert.equal(gateScenario({ id: "s", pi, native, rules: wrongBand }).pass, false);
});

test("applyAllowList marks matching diffs accepted and leaves others unaccepted", () => {
	const diffs = [
		{ band: "footer", kind: "fg", row: 11, col: 0 },
		{ band: "editor", kind: "glyph", row: 9, col: 2 },
	];
	const rules = validateAllowList([
		{ id: "a", band: "footer", kind: "fg", reason: "r", owner: "o", scenarios: ["s"], decision: "docs/x.md" },
	]);
	const out = applyAllowList(diffs, rules, "s");
	assert.equal(out.accepted.length, 1);
	assert.equal(out.unaccepted.length, 1);
	assert.equal(out.unaccepted[0].kind, "glyph");
});

// ---- Clock masking: run-to-run noise is ignored, changed words beside it are not ----

test("perturb: a changed clock time is masked, but a changed word beside it still fails", () => {
	const pi = makeFrame(standardLines());
	const clock = standardLines();
	clock[0] = "user: hello 10:01";
	const piClock = standardLines();
	piClock[0] = "user: hello 10:00";
	assert.equal(gateScenario({ id: "s", pi: makeFrame(piClock), native: makeFrame(clock), rules: [] }).pass, true);
	const word = standardLines();
	word[0] = "user: bye 10:01";
	const result = gateScenario({ id: "s", pi: makeFrame(piClock), native: makeFrame(word), rules: [] });
	assert.equal(result.pass, false);
	assert.ok(result.byKind.glyph > 0);
	assert.equal(pi.rows.length, ROWS);
});

test("masking keeps colors: a foreground change under a masked spinner still fails as fg", () => {
	const spinner = standardLines();
	spinner[1] = "assistant: ⠋ working";
	const pi = makeFrame(spinner);
	const native = makeFrame(spinner.map((l, i) => (i === 1 ? "assistant: ⠙ working" : l)), { styles: { "1:12": { fg: "#ff0000" } } });
	const result = gateScenario({ id: "s", pi, native, rules: [] });
	assert.equal(result.pass, false);
	assert.equal(result.byKind.fg, 1);
	assert.equal(result.byKind.glyph, 0);
});

test("masking hides elapsed seconds, countdown seconds and the Resumed at date", () => {
	const lines = standardLines();
	lines[0] = "Retrying (1/3) in 3s... Resumed at Dec 25, 2026 10:00   ok";
	const masked = maskFrame(makeFrame(lines, { cols: 80 })).rows[0].cells.map((c) => c.ch).join("");
	assert.doesNotMatch(masked, /in 3s|2026|10:00|Dec/);
	assert.match(masked, /Retrying \(1\/3\) in/);
	assert.match(masked, /Resumed at \x01+ {3}ok/);
});

// ---- Captures: one verdict per state; the scenario passes only if every state passes ----

test("combineVerdicts fails the scenario when any captured state fails", () => {
	const pi = makeFrame(standardLines());
	const bad = standardLines();
	bad[ROWS - 5] = "> typed here";
	const good = gateScenario({ id: "s", group: "A", pi, native: pi, rules: [] });
	const failing = gateScenario({ id: "s", group: "A", pi, native: makeFrame(bad), rules: [] });
	assert.equal(combineVerdicts("s", "A", [{ state: "held", verdict: failing }, { state: "final", verdict: good }]).pass, false);
	const combined = combineVerdicts("s", "A", [{ state: "held", verdict: good }, { state: "final", verdict: good }]);
	assert.equal(combined.pass, true);
	assert.deepEqual(combined.states.map((st) => st.state), ["held", "final"]);
});

test("the capture barrier holds each side until the other side reaches the same state", async () => {
	const barrier = createCaptureBarrier({ timeoutMs: 1000 });
	let piDone = false;
	const pi = barrier.arrive("held", "pi").then(() => {
		piDone = true;
	});
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(piDone, false, "pi waits for native");
	await barrier.arrive("held", "native");
	await pi;
	assert.equal(piDone, true);
});

test("scenario captures use unique names and never the reserved final name", () => {
	const dup = { id: "X", group: "A", steps: [{ capture: "a" }, { capture: "a" }] };
	assert.throws(() => validateScenarios([dup]), /duplicate or reserved capture name/);
	const reserved = { id: "Y", group: "A", steps: [{ capture: "final" }] };
	assert.throws(() => validateScenarios([reserved]), /reserved capture name/);
});

test("the named scenarios capture the states they are named for", () => {
	const captures = (id) => SCENARIOS.find((s) => s.id === id).steps.filter((st) => "capture" in st).map((st) => st.capture);
	assert.deepEqual(captures("A03-live-thinking"), ["thinking-held", "text-held"]);
	assert.deepEqual(captures("A05-bash-steer"), ["command-running"]);
	assert.deepEqual(captures("A07-mid-compaction-steer"), ["compaction-held"]);
	assert.deepEqual(captures("A09-retry-429"), ["countdown"]);
	assert.deepEqual(captures("B03-scrolled-up"), ["scrolled-up"]);
});

// ---- Overlays and rule rows ----

test("an overlay that hides the editor on one side compares the whole screen as transcript", () => {
	const pi = makeFrame(standardLines());
	const overlay = standardLines();
	overlay[ROWS - 6] = "";
	overlay[ROWS - 4] = "";
	const result = gateScenario({ id: "s", pi, native: makeFrame(overlay), rules: [] });
	assert.equal(result.comparedAs, "transcript");
	assert.equal(result.overlay, "native");
	assert.equal(result.pass, false);
	assert.ok(result.unaccepted.every((d) => d.band === "transcript"));
});

test("a picker divider that does not start in column 0 is not an editor rule", () => {
	const lines = standardLines();
	lines[2] = " " + "─".repeat(COLS - 1);
	assert.equal(segmentBands(makeFrame(lines)).ok, true);
	const plain = standardLines();
	plain[ROWS - 6] = " ".repeat(COLS);
	const seg = segmentBands(makeFrame(plain));
	assert.equal(seg.ok, false);
	assert.match(seg.reason, /found 1/);
});

// ---- Report output ----

test("diffLockstepFrames reports band boundary mismatches as layout diffs", () => {
	const pi = makeFrame(standardLines());
	const moved = standardLines();
	moved[ROWS - 3] = "";
	moved[ROWS - 1] = "footer line two";
	const diffs = diffLockstepFrames(pi, makeFrame(moved));
	assert.ok(diffs.some((d) => d.kind === "glyph" || d.kind === "layout"));
});

test("report summary and HTML name failing scenarios and show the side-by-side view", () => {
	const pi = makeFrame(standardLines());
	const bad = standardLines();
	bad[ROWS - 5] = "> typed here";
	const failing = gateScenario({ id: "perturbed", group: "B", pi, native: makeFrame(bad), rules: [] });
	const report = summarizeReport([failing], { perturb: "glyph" });
	assert.equal(report.pass, false);
	assert.deepEqual(report.failed, ["perturbed"]);
	const html = renderHtmlReport(report, { frames: { perturbed: { pi, native: makeFrame(bad) } } });
	assert.match(html, /perturbed/);
	assert.match(html, /FAIL/);
	assert.match(html, /<svg/);
});

test("a wait may not match text the scenario typed itself", () => {
	const bad = { id: "X", group: "C", steps: [{ send: "/resume\r" }, { wait: "resume" }] };
	assert.throws(() => validateScenarios([bad]), /wait .* matches typed text/);
	assert.doesNotThrow(() => validateScenarios(SCENARIOS));
});

test("a passing subset of scenarios never sets the overall pass flag", () => {
	const subset = SCENARIOS.slice(0, 1).map((s) => ({ id: s.id, group: s.group, pass: true, failures: [] }));
	const report = summarizeReport(subset);
	assert.equal(report.failed.length, 0);
	assert.equal(report.pass, false);
	const all = SCENARIOS.map((s) => ({ id: s.id, group: s.group, pass: true, failures: [] }));
	assert.equal(summarizeReport(all).pass, true);
});

function scenarioById(id) {
	const found = SCENARIOS.find((s) => s.id === id);
	assert.ok(found, `missing scenario ${id}`);
	return found;
}

function freshFixture(name) {
	const root = mkdtempSync(join(tmpdir(), `lockstep-${name}-`));
	return { root, fixture: writeMenuParityFixture(join(root, "side")) };
}

test("A07 and A08 write a keepRecentTokens:1 compaction setting into the side's settings.json", () => {
	for (const id of ["A07-mid-compaction-steer", "A08-post-compaction-footer"]) {
		const { root, fixture } = freshFixture(id);
		try {
			prepareScenarioFiles(scenarioById(id), fixture);
			const settings = JSON.parse(readFileSync(join(fixture.agentDir, "settings.json"), "utf8"));
			assert.deepEqual(settings.compaction, { keepRecentTokens: 1 }, id);
			assert.equal(settings.theme, "parity-dark-readable", `${id} keeps the shared settings`);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}
});

test("B01 rewrites the saved session model so Core cannot restore it and prints the warning", () => {
	const { root, fixture } = freshFixture("B01");
	try {
		const before = readFileSync(fixture.activePath, "utf8");
		assert.match(before, /claude-sonnet-4-6/);
		prepareScenarioFiles(scenarioById("B01-resume-warnings"), fixture);
		const after = readFileSync(fixture.activePath, "utf8");
		assert.doesNotMatch(after, /claude-sonnet-4-6/);
		assert.match(after, /claude-gone-0-0/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("Group A opens a fresh session except A07 and A08, which keep the saved history", () => {
	for (const s of scenariosByGroup("A")) {
		const expected = s.id === "A07-mid-compaction-steer" || s.id === "A08-post-compaction-footer" ? "active" : "fresh";
		assert.equal(sessionModeFor(s), expected, s.id);
	}
	const { root, fixture } = freshFixture("args");
	try {
		assert.deepEqual(sessionArgs(scenarioById("A01-welcome"), fixture), []);
		assert.deepEqual(sessionArgs(scenarioById("A07-mid-compaction-steer"), fixture), ["--session", fixture.activePath]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("A05 and A06 use the bash-tool-call fixture and A04 gets the file its read call names", () => {
	assert.equal(scenarioById("A05-bash-steer").fixture, "bash-tool-call");
	assert.equal(scenarioById("A06-ctrl-b-background").fixture, "bash-tool-call");
	assert.ok(scenarioById("A06-ctrl-b-background").steps.some((step) => step.wait === "Moved bash command to background task"));
	const { root, fixture } = freshFixture("A04");
	try {
		prepareScenarioFiles(scenarioById("A04-markdown-read-tool"), fixture);
		assert.match(readFileSync(join(fixture.cwd, "notes.txt"), "utf8"), /hello/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the lockstep task owner adopts a running bash child under the fixed task id", () => {
	let adopter;
	const children = registerTaskOwner((fn) => {
		adopter = fn;
	});
	const child = { pid: 1, exitCode: null, signalCode: null };
	assert.deepEqual(adopter({ command: "sleep 1", cwd: "/", child, pid: 1, partialOutput: "" }), { taskId: LOCKSTEP_TASK_ID });
	assert.ok(children.has(child));
});

test("groups run at the same time, with at most one scenario in flight per group", async () => {
	const items = [
		{ id: "A1", group: "A" }, { id: "A2", group: "A" },
		{ id: "B1", group: "B" }, { id: "B2", group: "B" },
		{ id: "C1", group: "C" },
	];
	const inFlight = { A: 0, B: 0, C: 0 };
	const peak = { A: 0, B: 0, C: 0 };
	const order = [];
	const started = Date.now();
	await runByGroup(items, ["A", "B", "C"], async (item) => {
		inFlight[item.group]++;
		peak[item.group] = Math.max(peak[item.group], inFlight[item.group]);
		order.push(`start ${item.id}`);
		await new Promise((resolve) => setTimeout(resolve, 80));
		order.push(`end ${item.id}`);
		inFlight[item.group]--;
	});
	const elapsed = Date.now() - started;
	assert.deepEqual(peak, { A: 1, B: 1, C: 1 });
	assert.ok(order.indexOf("start B1") < order.indexOf("end A1"), "B starts before A finishes");
	assert.ok(order.indexOf("start A2") > order.indexOf("end A1"), "A2 waits for A1");
	assert.ok(elapsed < 2 * 80 * 2, `three groups took ${elapsed} ms, which is serial time`);
});

test("the summary carries wall time without making it a pass or fail condition", () => {
	const report = summarizeReport([], { wallMs: 123456 });
	assert.equal(report.wallMs, 123456);
	assert.equal(summarizeReport([], {}).wallMs, null);
});

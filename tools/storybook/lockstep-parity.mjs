#!/usr/bin/env node
/**
 * Lockstep parity gate: drives real Pi Core and real pi-native-tui (backed by real `pi --mode rpc`)
 * through the states in lockstep/scenarios.mjs, then compares every screen with the layered
 * diff in lockstep/normalize-diff.mjs.
 *
 * Each scenario gets one scripted SSE server with a per-side prefix, so both products see the
 * same model turns. Writes to --out (default: $YOLO_DURABLE_DIR/lockstep-parity):
 *   report.json          verdict per scenario, with counts by band and diff kind
 *   index.html           side-by-side SVG view of every scenario, with failing diffs listed
 *   svg/<id>-pi.svg      Pi Core screen after the last step
 *   svg/<id>-native.svg  pi-native-tui screen after the last step
 *
 * Usage:
 *   npm run storybook:lockstep -- [--out <dir>] [--pi-bin <cli.js>] [--native-bin <binary>] [--only <id-prefix>]
 *
 * Exit status is 0 only when every scenario passes. A scenario that cannot be driven fails.
 * Requires python3 (PTY driver), go (to build pi-native-tui unless --native-bin is given), and a
 * built Pi CLI (see resolveOriginalPiCli in pi-pty-runner.mjs).
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnPty } from "./pty-bridge.mjs";
import { resolveOriginalPiCli } from "./pi-pty-runner.mjs";
import { trustLockstepWorkspace, writeMenuParityFixture } from "./menu-parity.mjs";

export { trustLockstepWorkspace };
import { dualFixtureScripts } from "./lockstep/fixtures.mjs";
import { harnessExtension } from "./lockstep/harness-ext.mjs";
import { prepareScenarioFiles, sessionArgs, sessionModeFor } from "./lockstep/session-fixtures.mjs";
import { startSseServer } from "./lockstep/sse-server.mjs";
import { GROUPS, SCENARIOS, validateScenarios } from "./lockstep/scenarios.mjs";
import { gateScenario, validateAllowList } from "./lockstep/normalize-diff.mjs";
import { frameToSvg, escapeXml } from "./frame-to-svg.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const HARNESS_EXT_PATH = path.join(__dirname, "lockstep/harness-ext.mjs");
const TASK_OWNER_EXT_PATH = path.join(__dirname, "lockstep/task-owner-ext.mjs");
// Draws "Resumed at ..." in Core. Native draws that line itself, and the product loads this extension.
const SESSION_LIFECYCLE_EXT_PATH = path.join(REPO_ROOT, "extensions/session-lifecycle.ts");
const ACCEPTED_PATH = path.join(__dirname, "lockstep/accepted-diffs.json");
const COLS = 120;
const ROWS = 36;
const SETTLE_MS = 400;
const CAPTURE_SETTLE_MS = 300;
const CAPTURE_TIMEOUT_MS = 20_000;

/** Matches a screen with no busy status, which either side draws as a braille spinner and a label. */
export const IDLE_SCREEN = /^(?![\s\S]*[\u2800-\u28ff] (?:Working|Running|Compacting|Auto-compacting|Context overflow|Retrying|Summarizing))/;

/**
 * Pairs the two sides of each { capture } step. A side that arrives waits until the other side
 * arrives at the same state, so a held state is compared with the same held state.
 */
export function createCaptureBarrier({ timeoutMs = CAPTURE_TIMEOUT_MS } = {}) {
	const pending = new Map();
	let abortedError = null;
	return {
		arrive(state, side) {
			if (abortedError) return Promise.reject(abortedError);
			let entry = pending.get(state);
			if (!entry) {
				entry = { sides: new Set(), waiters: [] };
				pending.set(state, entry);
			}
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => {
					pending.delete(state);
					reject(new Error(`capture "${state}": ${side} side waited ${timeoutMs}ms for the other side`));
				}, timeoutMs);
				entry.sides.add(side);
				entry.waiters.push({ resolve, reject, timer });
				if (entry.sides.size === 2) {
					pending.delete(state);
					for (const w of entry.waiters) {
						clearTimeout(w.timer);
						w.resolve();
					}
				}
			});
		},
		abort(err) {
			if (abortedError) return;
			abortedError = err instanceof Error ? err : new Error(String(err));
			for (const entry of pending.values()) {
				for (const w of entry.waiters) {
					clearTimeout(w.timer);
					w.reject(abortedError);
				}
			}
			pending.clear();
		},
	};
}

/** Merges per-state verdicts into one scenario verdict. The scenario passes only if every state passes. */
export function combineVerdicts(id, group, states) {
	const sum = (pick) => states.reduce((total, { verdict }) => total + pick(verdict), 0);
	const byKind = {};
	const byBand = {};
	for (const { verdict } of states) {
		for (const [k, v] of Object.entries(verdict.byKind)) byKind[k] = (byKind[k] ?? 0) + v;
		for (const [b, v] of Object.entries(verdict.byBand)) byBand[b] = (byBand[b] ?? 0) + v;
	}
	const final = states.find((s) => s.state === "final").verdict;
	return {
		id,
		group,
		pass: states.every(({ verdict }) => verdict.pass),
		failures: states.flatMap(({ state, verdict }) => verdict.failures.map((f) => `${state}: ${f}`)),
		diffCount: sum((v) => v.diffCount),
		acceptedCount: sum((v) => v.acceptedCount),
		unacceptedCount: sum((v) => v.unacceptedCount),
		byKind,
		byBand,
		invariantViolations: states.flatMap(({ verdict }) => verdict.invariantViolations),
		unaccepted: states.flatMap(({ verdict }) => verdict.unaccepted).slice(0, 50),
		segmentation: final.segmentation,
		states: states.map(({ state, verdict }) => ({
			state,
			pass: verdict.pass,
			comparedAs: verdict.comparedAs,
			overlay: verdict.overlay,
			diffCount: verdict.diffCount,
			unacceptedCount: verdict.unacceptedCount,
			failures: verdict.failures,
		})),
	};
}

/** Summarizes scenario verdicts into the report.json shape. */
export function summarizeReport(results, { perturb = null, wallMs = null } = {}) {
	const failed = results.filter((r) => !r.pass).map((r) => r.id);
	const ran = new Set(results.map((r) => r.id));
	const allRan = SCENARIOS.every((s) => ran.has(s.id));
	return {
		format: 1,
		perturb,
		wallMs,
		pass: failed.length === 0 && allRan,
		total: results.length,
		passed: results.length - failed.length,
		failed,
		scenarios: results,
	};
}

/** Renders the side-by-side HTML view. `frames` maps scenario id to { pi, native } frames. */
export function renderHtmlReport(report, { frames = {} } = {}) {
	const rows = report.scenarios.map((s) => {
		const pair = frames[s.id];
		const pairScreens = (label, p) =>
			`<h3>${escapeXml(label)}</h3><div class="pair"><figure><figcaption>Pi Core</figcaption>${frameToSvg(p.pi)}</figure>` +
			`<figure><figcaption>pi-native-tui</figcaption>${frameToSvg(p.native)}</figure></div>`;
		const captured = Object.entries(pair?.captures ?? {}).map(([state, p]) => pairScreens(state, p));
		const screens = pair ? [...captured, pairScreens("final", pair)].join("\n") : "<p>No screens captured.</p>";
		const failures = s.failures.map((f) => `<li>${escapeXml(f)}</li>`).join("");
		const diffs = s.unaccepted
			.slice(0, 20)
			.map((d) => `<li>${escapeXml(`${d.band} ${d.kind} row ${d.row} col ${d.col}`)}</li>`)
			.join("");
		return [
			`<section class="${s.pass ? "pass" : "fail"}" id="${escapeXml(s.id)}">`,
			`<h2>${escapeXml(s.id)} <span class="badge">${s.pass ? "PASS" : "FAIL"}</span></h2>`,
			`<p>group ${escapeXml(String(s.group ?? "?"))}; diffs ${s.diffCount}; unaccepted ${s.unacceptedCount}; accepted ${s.acceptedCount}; states ${(s.states ?? []).map((st) => `${st.state}:${st.pass ? "pass" : "fail"}`).join(", ")}</p>`,
			failures ? `<ul class="failures">${failures}</ul>` : "",
			diffs ? `<ul class="diffs">${diffs}</ul>` : "",
			screens,
			"</section>",
		].join("\n");
	});
	const verdict = report.pass ? "PASS" : "FAIL";
	return [
		"<!doctype html>",
		'<html lang="en"><head><meta charset="utf-8"><title>Lockstep parity report</title>',
		"<style>body{font-family:system-ui,sans-serif;margin:24px}section{border:1px solid #ccc;margin:16px 0;padding:12px}",
		"section.fail{border-color:#c00}.badge{font-size:14px;padding:2px 6px;border-radius:4px;background:#eee}",
		".fail .badge{background:#c00;color:#fff}.pass .badge{background:#2a7}.pair{display:flex;gap:12px;flex-wrap:wrap}",
		"figure{margin:0}figcaption{font-weight:600}</style></head><body>",
		`<h1>Lockstep parity: ${verdict}</h1>`,
		`<p>${report.passed} of ${report.total} scenarios passed.</p>`,
		...rows,
		"</body></html>",
	].join("\n");
}

function scenarioSteps(scenario) {
	return scenario.steps ?? [];
}

/** Before the first step, each side must show the footer's (auto) and then settle, so keys are not lost. */
function readiness(steps) {
	return [{ wait: "\\(auto\\)" }, { settle: 300 }, ...steps];
}

/** Waits until the text is no longer on the screen. */
function waitGone(handle, text) {
	const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return handle.waitFor(new RegExp(`^(?![\\s\\S]*${escaped})`), { timeoutMs: 20_000, label: `no "${text}"` });
}

async function runSide(side, { handle, server, steps, cwd, barrier }) {
	const captured = {};
	for (const [index, step] of steps.entries()) {
		try {
			if ("send" in step) handle.send(step.send);
			else if ("capture" in step) {
				await handle.settle(CAPTURE_SETTLE_MS);
				await barrier.arrive(step.capture, side);
				captured[step.capture] = handle.screen.toFrame(`${side}-${step.capture}`, side);
			}
			else if ("wait" in step) await handle.waitFor(new RegExp(step.wait), { timeoutMs: 20_000, label: step.wait });
			else if ("gone" in step) await waitGone(handle, step.gone);
			else if ("hold" in step) await server.awaitHold(side, step.hold);
			else if ("release" in step) server.release(side, step.release);
			else if ("settle" in step) await handle.settle(step.settle);
			else if ("touch" in step) fs.writeFileSync(path.join(cwd, step.touch), "");
		} catch (err) {
			throw new Error(`${side} side, step ${index + 1} (${JSON.stringify(step)}): ${err.message}`);
		}
	}
	// A reply can be on screen before its turn ends, so wait for the turn to end as well.
	await handle.waitFor(IDLE_SCREEN, { timeoutMs: 20_000, label: `${side} side idle before the final screen` });
	await handle.settle(SETTLE_MS);
	return { final: handle.screen.toFrame(`${side}-final`, side), captured };
}

/** Runs one scenario on both sides and returns { pi, native, error }. */
async function driveScenario(scenario, ctx) {
	const fixture = scenario.fixture ? dualFixtureScripts(scenario.fixture) : { pi: [], native: [] };
	const server = await startSseServer({ scripts: { pi: fixture.pi, native: fixture.native } });
	// Each side gets its own HOME; its workspace is ~/workspace (writeMenuParityFixture makes it under the root).
	const sideFixture = (name) => {
		const home = path.join(ctx.workDir, `${scenario.id}-${name}`, "home");
		const fixture = writeMenuParityFixture(home);
		prepareScenarioFiles(scenario, fixture);
		return { ...fixture, home };
	};
	const piFixture = sideFixture("s1");
	const natFixture = sideFixture("s2");
	const handles = {};
	const extraExtArgs = (scenario.extensions ?? []).flatMap((ext) => ["-e", path.resolve(REPO_ROOT, ext)]);
	const lifecycleArgs = sessionModeFor(scenario) === "active" ? ["-e", SESSION_LIFECYCLE_EXT_PATH] : [];
	try {
		handles.pi = spawnPty({
			binary: process.execPath,
			args: [
				ctx.piCli, "--no-extensions", "--no-skills", "--no-prompt-templates",
				"-e", HARNESS_EXT_PATH, "-e", TASK_OWNER_EXT_PATH, ...lifecycleArgs, ...extraExtArgs, ...sessionArgs(scenario, piFixture),
			],
			cwd: piFixture.cwd,
			env: {
				LOCKSTEP_BASE_URL: server.baseUrl("pi"), PI_OFFLINE: "1", HOME: piFixture.home,
				PI_CODING_AGENT_DIR: piFixture.agentDir, FORCE_COLOR: "1",
			},
			cols: COLS,
			rows: ROWS,
		});
		handles.native = spawnPty({
			binary: ctx.natBin,
			args: ["--no-extensions", "--no-skills", "--no-prompt-templates", ...lifecycleArgs, ...extraExtArgs, ...sessionArgs(scenario, natFixture)],
			cwd: natFixture.cwd,
			env: {
				LOCKSTEP_BASE_URL: server.baseUrl("native"),
				PI_OFFLINE: "1",
				HOME: natFixture.home,
				PI_CODING_AGENT_DIR: natFixture.agentDir,
				PI_BIN: ctx.piWrapper,
				FORCE_COLOR: "1",
			},
			cols: COLS,
			rows: ROWS,
		});
		const steps = scenarioSteps(scenario);
		const barrier = createCaptureBarrier();
		const outcomes = await Promise.allSettled([
			runSide("pi", { handle: handles.pi, server, steps: readiness(steps), cwd: piFixture.cwd, barrier })
				.catch((err) => { barrier.abort(err); throw err; }),
			runSide("native", { handle: handles.native, server, steps: readiness(steps), cwd: natFixture.cwd, barrier })
				.catch((err) => { barrier.abort(err); throw err; }),
		]);
		const [piOut, natOut] = outcomes;
		if (piOut.status === "fulfilled" && natOut.status === "fulfilled") {
			const captures = {};
			for (const state of Object.keys(piOut.value.captured)) {
				captures[state] = { pi: piOut.value.captured[state], native: natOut.value.captured[state] };
			}
			return { pi: piOut.value.final, native: natOut.value.final, captures, error: null };
		}
		const failure = piOut.status === "rejected" ? piOut.reason : natOut.reason;
		return {
			pi: handles.pi.screen.toFrame("pi-error", "pi"),
			native: handles.native.screen.toFrame("native-error", "native"),
			captures: {},
			error: failure.message,
		};
	} catch (err) {
		return { pi: null, native: null, captures: {}, error: err.message };
	} finally {
		for (const h of Object.values(handles)) h.kill();
		await server.close();
	}
}

function buildNative(outDir) {
	const binPath = path.join(outDir, "bin", "pi-native-tui");
	fs.mkdirSync(path.dirname(binPath), { recursive: true });
	execFileSync("go", ["build", "-mod=vendor", "-o", binPath, "./cmd/pi-native-tui"], {
		cwd: path.join(REPO_ROOT, "yolo-packs/pi-native-tui/src"),
		stdio: "inherit",
	});
	return binPath;
}

/** Verdict for a scenario that cannot be driven, with the same shape as a gated verdict. */
function undrivenVerdict(scenario, failure) {
	return {
		id: scenario.id,
		group: scenario.group,
		pass: false,
		failures: [failure],
		diffCount: 0,
		acceptedCount: 0,
		unacceptedCount: 0,
		byKind: {},
		byBand: {},
		invariantViolations: [],
		unaccepted: [],
		segmentation: null,
	};
}

/**
 * Runs each group in order, one item at a time within a group, and all groups at the same time.
 * Resolves when every group has drained its queue.
 */
export async function runByGroup(items, groups, runItem) {
	await Promise.all(
		groups.map(async (group) => {
			for (const item of items.filter((i) => i.group === group)) await runItem(item);
		}),
	);
}

/** Drives one scenario and gates every captured state plus the final screen. Writes nothing. */
async function runOne(scenario, ctx, allow) {
	if (scenario.needs) {
		return { result: undrivenVerdict(scenario, `not driven: needs ${scenario.needs}`), frames: null, pairs: [] };
	}
	const run = await driveScenario(scenario, ctx);
	if (run.error) {
		return {
			result: undrivenVerdict(scenario, `drive error: ${run.error}`),
			frames: { pi: run.pi, native: run.native },
			pairs: [],
		};
	}
	const pairs = [...Object.entries(run.captures), ["final", { pi: run.pi, native: run.native }]];
	const states = pairs.map(([state, p]) => ({
		state,
		verdict: gateScenario({ id: scenario.id, group: scenario.group, state, pi: p.pi, native: p.native, rules: allow }),
	}));
	return {
		result: combineVerdicts(scenario.id, scenario.group, states),
		frames: { pi: run.pi, native: run.native, captures: run.captures },
		pairs,
	};
}

/**
 * Runs every scenario (optionally filtered by id prefix) and writes the report files. Groups A, B
 * and C run at the same time, one scenario at a time within each group. Wall time is reported,
 * never used as a pass/fail threshold.
 */
export async function runLockstepParity({ outDir, piBin = "", nativeBin = "", only = "" } = {}) {
	const startedAt = Date.now();
	validateScenarios(SCENARIOS);
	const allow = validateAllowList(JSON.parse(fs.readFileSync(ACCEPTED_PATH, "utf8")).rules);
	fs.mkdirSync(path.join(outDir, "svg"), { recursive: true });
	// Scratch lives under the output directory, not /tmp, so anything a run leaves behind stays in the durable area.
	// Its name is fixed because /session prints paths under it, and a random name would differ between runs.
	const workDir = path.join(outDir, ".work");
	fs.rmSync(workDir, { recursive: true, force: true });
	fs.mkdirSync(workDir);
	const piCli = resolveOriginalPiCli({ bin: piBin });
	const natBin = nativeBin || buildNative(outDir);
	const piWrapper = path.join(workDir, "pi-wrapper.sh");
	fs.writeFileSync(
		piWrapper,
		`#!/bin/sh\nexec "${process.execPath}" "${piCli}" -e "${HARNESS_EXT_PATH}" -e "${TASK_OWNER_EXT_PATH}" "$@"\n`,
		{ mode: 0o755 },
	);
	const order = (id) => SCENARIOS.findIndex((s) => s.id === id);
	const results = [];
	const frames = {};
	const writeReport = () => {
		const ordered = [...results].sort((a, b) => order(a.id) - order(b.id));
		const report = summarizeReport(ordered, { wallMs: Date.now() - startedAt });
		fs.writeFileSync(path.join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
		return report;
	};
	const record = (scenario, { result, frames: pair, pairs }) => {
		if (pair) frames[scenario.id] = pair;
		results.push(result);
		writeReport();
		for (const [state, p] of pairs) {
			const stem = path.join(outDir, "svg", `${scenario.id}--${state}`);
			fs.writeFileSync(`${stem}-pi.svg`, frameToSvg(p.pi));
			fs.writeFileSync(`${stem}-native.svg`, frameToSvg(p.native));
		}
	};
	try {
		await runByGroup(
			SCENARIOS.filter((s) => !only || s.id.startsWith(only)),
			GROUPS,
			async (scenario) => record(scenario, await runOne(scenario, { workDir, piCli, natBin, piWrapper }, allow)),
		);
	} finally {
		fs.rmSync(workDir, { recursive: true, force: true });
	}
	const report = writeReport();
	fs.writeFileSync(path.join(outDir, "index.html"), renderHtmlReport(report, { frames }));
	return report;
}

export function formatFailureSummary(report, { maxDiffs = 3 } = {}) {
	const lines = [];
	for (const s of report.scenarios ?? []) {
		if (s.pass) continue;
		lines.push(`  ${s.id}: ${(s.failures ?? []).join("; ")} byKind=${JSON.stringify(s.byKind ?? {})}`);
		for (const d of (s.unaccepted ?? []).slice(0, maxDiffs)) {
			lines.push(`    r${d.row}c${d.col} ${d.band}/${d.kind} pi=${JSON.stringify(d.pi)} native=${JSON.stringify(d.native)}`);
		}
	}
	return lines;
}

async function main() {
	const args = process.argv.slice(2);
	const opt = (name) => {
		const i = args.indexOf(name);
		return i >= 0 ? args[i + 1] : "";
	};
	const outDir = opt("--out") || (process.env.YOLO_DURABLE_DIR ? path.join(process.env.YOLO_DURABLE_DIR, "lockstep-parity") : "");
	if (!outDir) {
		console.error("lockstep-parity: pass --out <dir> or set YOLO_DURABLE_DIR");
		process.exit(2);
	}
	const report = await runLockstepParity({
		outDir,
		piBin: opt("--pi-bin"),
		nativeBin: opt("--native-bin"),
		only: opt("--only"),
	});
	console.log(`lockstep-parity: ${report.passed}/${report.total} passed -> ${outDir}`);
	console.log(`wall time: ${(report.wallMs / 1000).toFixed(1)} s (informational; the design estimate is 15-25 s)`);
	if (report.failed.length > 0) {
		console.log(`failed: ${report.failed.join(", ")}`);
		for (const line of formatFailureSummary(report)) console.log(line);
	}
	process.exit(report.pass ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main().catch((err) => {
		console.error(err);
		process.exit(1);
	});
}

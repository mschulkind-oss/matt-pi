#!/usr/bin/env node
/**
 * Cell-level Pi (TS) vs pi-native-tui (Go) frame diff engine.
 *
 * Each frame pair is classified as:
 *   - identical: every cell matches (char, colors, attributes)
 *   - accepted:  differences exist, and every differing cell is matched by an
 *                explicit rule in tools/storybook/accepted-diffs.json
 *   - unexpected: at least one differing cell is not covered by a rule
 *
 * Usage:
 *   node tools/storybook/diff.mjs [--check] [--perturb column|glyph] [--out report.json]
 *
 * --check exits non-zero when any frame pair is unexpected.
 * --perturb applies a synthetic drift to every native frame (used to prove the
 *   gate fails on column or glyph drift).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ansiLinesToRows } from "./ts-runner.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
export const DEFAULT_ACCEPTED_PATH = path.join(__dirname, "accepted-diffs.json");

const BLANK = { ch: " " };
const CLASSES = new Set(["palette-only", "component-chrome"]);

function cellAt(row, col) {
	const cell = row?.cells?.[col];
	return cell ?? BLANK;
}

function attrSignature(cell) {
	return [
		cell.bold ? "b" : "",
		cell.dim ? "d" : "",
		cell.italic ? "i" : "",
		cell.underline ? "u" : "",
		cell.inverse ? "v" : "",
	].join("");
}

/** Returns the difference kind for two cells at the same coordinate, or null when identical. */
export function cellDiffKind(pi, native) {
	if (pi.ch !== native.ch) return "text";
	const piFg = pi.fg ?? "";
	const natFg = native.fg ?? "";
	const piBg = pi.bg ?? "";
	const natBg = native.bg ?? "";
	if (piFg !== natFg || piBg !== natBg) return "palette";
	if (attrSignature(pi) !== attrSignature(native)) return "attr";
	return null;
}

/** Validates the accepted-diffs contract and returns its rules. */
export function validateAcceptedDiffs(contract) {
	if (!contract || typeof contract !== "object" || !Array.isArray(contract.rules)) {
		throw new Error("accepted-diffs: expected an object with a rules array");
	}
	const ids = new Set();
	for (const rule of contract.rules) {
		if (!rule || typeof rule.id !== "string" || rule.id === "") throw new Error("accepted-diffs: rule missing id");
		if (ids.has(rule.id)) throw new Error(`accepted-diffs: duplicate rule id ${rule.id}`);
		ids.add(rule.id);
		if (!CLASSES.has(rule.class)) throw new Error(`accepted-diffs: rule ${rule.id} has unknown class ${rule.class}`);
		if (typeof rule.reason !== "string" || rule.reason.trim() === "") {
			throw new Error(`accepted-diffs: rule ${rule.id} needs a reason`);
		}
		if (rule.class === "component-chrome") {
			if (typeof rule.owner !== "string" || rule.owner.trim() === "") {
				throw new Error(`accepted-diffs: component-chrome rule ${rule.id} needs an owner`);
			}
			if (!Array.isArray(rule.match?.chars) || rule.match.chars.length === 0) {
				throw new Error(`accepted-diffs: component-chrome rule ${rule.id} needs match.chars`);
			}
		}
	}
	return contract.rules;
}

function globMatch(pattern, value) {
	if (pattern === undefined || pattern === "*") return true;
	if (pattern.endsWith("*")) return value.startsWith(pattern.slice(0, -1));
	return pattern === value;
}

function ruleMatches(rule, frameId, width) {
	const m = rule.match ?? {};
	if (!globMatch(m.frames, frameId)) return false;
	if (Array.isArray(m.widths) && !m.widths.includes(width)) return false;
	return true;
}

/** Returns the first rule that accepts a single cell difference, or null. */
function matchRule(rules, diff, frameId, width) {
	for (const rule of rules) {
		if (!ruleMatches(rule, frameId, width)) continue;
		if (rule.class === "palette-only" && diff.kind === "palette" && diff.attrMatch) return rule;
		if (
			rule.class === "component-chrome" &&
			diff.kind === "text" &&
			rule.match.chars.includes(diff.pi) &&
			rule.match.chars.includes(diff.native)
		) {
			return rule;
		}
	}
	return null;
}

function rowsText(rows, width) {
	return rows.map((row) => {
		let line = "";
		for (let c = 0; c < width; c++) line += cellAt(row, c).ch;
		return line;
	});
}

/**
 * Diffs one Pi frame against one native frame cell by cell.
 * Coordinates are 0-based row/col. Each diff records the accepting rule, or null when unexpected.
 */
export function diffFrames(piFrame, nativeFrame, { rules = [], frameId, width } = {}) {
	const id = frameId ?? piFrame.id ?? nativeFrame.id;
	const cols = Math.max(width ?? 0, piFrame.width ?? 0, nativeFrame.width ?? 0);
	const rowCount = Math.max(piFrame.rows.length, nativeFrame.rows.length);
	const diffs = [];

	for (let row = 0; row < rowCount; row++) {
		const piRow = piFrame.rows[row];
		const natRow = nativeFrame.rows[row];
		for (let col = 0; col < cols; col++) {
			const pi = cellAt(piRow, col);
			const native = cellAt(natRow, col);
			const kind = cellDiffKind(pi, native);
			if (!kind) continue;
			const rule = matchRule(
				rules,
				{ kind, pi: pi.ch, native: native.ch, attrMatch: attrSignature(pi) === attrSignature(native) },
				id,
				cols,
			);
			diffs.push({
				row,
				col,
				kind,
				pi: { ch: pi.ch, fg: pi.fg ?? null, bg: pi.bg ?? null },
				native: { ch: native.ch, fg: native.fg ?? null, bg: native.bg ?? null },
				ruleId: rule ? rule.id : null,
			});
		}
	}

	const diffRows = [...new Set(diffs.map((d) => d.row))];
	const piText = rowsText(piFrame.rows, cols);
	const natText = rowsText(nativeFrame.rows, cols);
	const plain = diffRows.map((row) => ({
		row,
		pi: (piText[row] ?? "").replace(/\s+$/u, ""),
		native: (natText[row] ?? "").replace(/\s+$/u, ""),
	}));

	const unexpected = diffs.filter((d) => d.ruleId === null).length;
	let status = "identical";
	if (diffs.length > 0) status = unexpected > 0 ? "unexpected" : "accepted";

	const reasons = [];
	const seen = new Set();
	for (const d of diffs) {
		if (!d.ruleId || seen.has(d.ruleId)) continue;
		seen.add(d.ruleId);
		const rule = rules.find((r) => r.id === d.ruleId);
		reasons.push({ ruleId: rule.id, class: rule.class, reason: rule.reason });
	}

	return {
		id,
		width: cols,
		status,
		diffCount: diffs.length,
		unexpectedCount: unexpected,
		reasons,
		diffs,
		plain,
	};
}

/** Applies a synthetic drift to a native frame. Used to prove the check fails on drift. */
export function perturbFrame(frame, kind) {
	const rows = frame.rows.map((row) => ({ ...row, cells: [...row.cells] }));
	const target = rows.findIndex((row) => row.cells.some((c) => c.ch && c.ch !== " "));
	if (target === -1) return { ...frame, rows };
	const row = rows[target];
	if (kind === "column") {
		// Insert a blank column before the first visible cell: shifts the rest of the row right.
		const at = row.cells.findIndex((c) => c.ch && c.ch !== " ");
		row.cells.splice(at, 0, { ch: " " });
	} else if (kind === "glyph") {
		const at = row.cells.findIndex((c) => c.ch && c.ch !== " ");
		row.cells[at] = { ...row.cells[at], ch: row.cells[at].ch === "X" ? "Y" : "X" };
	} else {
		throw new Error(`unknown perturb kind: ${kind}`);
	}
	return { ...frame, rows };
}

/** Builds Frame objects from formatter results, keyed by width and id. */
export function buildFramePairs(tsResults, goResults) {
	const goByKey = new Map(goResults.map((r) => [`${r.width}:${r.id}`, r]));
	const pairs = [];
	for (const ts of tsResults) {
		const go = goByKey.get(`${ts.width}:${ts.id}`);
		const toFrame = (entry, label) => ({
			id: `${label}:${entry.id}@${entry.width}`,
			width: entry.width,
			rows: ansiLinesToRows(String(entry.ansi ?? "").split("\n"), entry.width),
		});
		pairs.push({
			id: ts.id,
			width: ts.width,
			pi: toFrame(ts, "pi"),
			native: go ? toFrame(go, "native") : { id: `native:${ts.id}@${ts.width}`, width: ts.width, rows: [] },
		});
	}
	return pairs;
}

/** Diffs every pair and returns a summary. */
export function classifyPairs(pairs, rules, { perturb } = {}) {
	const frames = pairs.map((pair) => {
		const native = perturb ? perturbFrame(pair.native, perturb) : pair.native;
		return diffFrames(pair.pi, native, { rules, frameId: pair.id, width: pair.width });
	});
	const counts = { identical: 0, accepted: 0, unexpected: 0 };
	for (const f of frames) counts[f.status] += 1;
	return { total: frames.length, counts, frames };
}

export function readAcceptedDiffs(file = DEFAULT_ACCEPTED_PATH) {
	return validateAcceptedDiffs(JSON.parse(fs.readFileSync(file, "utf8")));
}

/** Runs the full check: all fixtures from the compare corpus at each width. */
export async function runStorybookDiff({ fixturesPath, acceptedPath = DEFAULT_ACCEPTED_PATH, perturb } = {}) {
	const { collectFormatterResults } = await import(
		pathToFileURL(path.join(REPO_ROOT, "tools/native-tui-compare.mjs")).href
	);
	const { corpus, tsResults, goResults } = await collectFormatterResults(
		fixturesPath ?? path.join(REPO_ROOT, "tools/native-tui-compare-fixtures.json"),
	);
	const rules = readAcceptedDiffs(acceptedPath);
	const pairs = buildFramePairs(tsResults, goResults);
	const summary = classifyPairs(pairs, rules, { perturb });
	return { ...summary, fixtureCount: corpus.fixtures.length, widths: corpus.widths, rules };
}

function parseArgs(argv) {
	const opts = { check: false, perturb: undefined, out: undefined };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--check") opts.check = true;
		else if (arg === "--perturb" && argv[i + 1]) opts.perturb = argv[++i];
		else if (arg === "--out" && argv[i + 1]) opts.out = argv[++i];
	}
	return opts;
}

const isCli = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isCli) {
	const opts = parseArgs(process.argv.slice(2));
	const res = await runStorybookDiff({ perturb: opts.perturb });
	for (const f of res.frames) {
		if (f.status !== "unexpected") continue;
		console.error(`UNEXPECTED ${f.id} @${f.width} (${f.diffCount} cell diffs, ${f.unexpectedCount} unexpected)`);
		for (const d of f.diffs.filter((x) => x.ruleId === null).slice(0, 10)) {
			console.error(`  row ${d.row} col ${d.col} ${d.kind}: pi=${JSON.stringify(d.pi.ch)} native=${JSON.stringify(d.native.ch)}`);
		}
	}
	const { identical, accepted, unexpected } = res.counts;
	console.log(
		`storybook diff: ${res.total} frame pairs (${res.fixtureCount} fixtures x ${res.widths.join("/")} cols): ` +
			`${identical} identical, ${accepted} accepted, ${unexpected} unexpected`,
	);
	if (opts.out) {
		fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
		fs.writeFileSync(opts.out, JSON.stringify(res, null, 2) + "\n", "utf8");
	}
	if (opts.check && unexpected > 0) {
		console.error(`storybook:check FAILED: ${unexpected} unexpected frame pair(s)`);
		process.exit(1);
	}
	if (opts.check) console.log("storybook:check PASSED");
}

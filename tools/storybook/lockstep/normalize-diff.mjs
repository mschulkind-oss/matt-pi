// Layered comparison of one Pi Core frame against one pi-native-tui frame for the lockstep gate.
//
// Three layers, applied in order:
// 1. Band segmentation: each frame is cut into four bands by its editor rules (the two rows of
//    "─" or "═" that bound the input editor). Transcript, pre-editor, editor and footer are
//    compared band by band, so a diff names where on screen it happened.
// 2. Cell diff: every cell in both frames is compared for glyph (ch), column (wide-glyph width),
//    foreground and background RGB, and text attributes. A column shift shows up as glyph diffs.
//    The foreground of a plain space is ignored, because it cannot be seen.
// 3. Theme invariant: every color that is set must be canonical lowercase "#rrggbb".
//
// Before layer 2, both frames are masked (see MASKS): clock times, elapsed and countdown seconds,
// spinner glyphs and the date after "Resumed at" are replaced by a placeholder on both sides. Only
// the glyph changes; colors and attributes are still compared.
//
// When an overlay hides the editor on one side, that side has fewer than two editor rules. The
// whole screen is then compared as "transcript" and the verdict records it (comparedAs/overlay).
//
// Accepted differences come only from a scoped allow-list. Each rule names one band and one diff
// kind, its scenarios (no wildcard), a reason, an owner and a decision link. An optional `match`
// narrows it to capture states, rows, columns, characters or row text; every glyph rule and every
// transcript cell rule must have one. A global wildcard band is rejected.
//
// Glossary:
// - Frame: the styled cell grid VTScreen.toFrame() builds from raw terminal output.
// - Band: a named horizontal strip of rows (see BANDS).
// - Rule row: a full-width row of box-drawing "─" or "═" marking an editor edge.

export const BANDS = Object.freeze(["transcript", "pre-editor", "editor", "footer"]);
export const DIFF_KINDS = Object.freeze(["glyph", "column", "fg", "bg", "attr", "layout"]);

// Rows of status and queued-message strip kept above the editor's top rule.
const PRE_EDITOR_ROWS = 2;
const RULE_CHARS = new Set(["─", "═"]);
const HEX_COLOR = /^#[0-9a-f]{6}$/;
const ATTRS = ["bold", "dim", "italic", "underline", "inverse"];

function cellAt(row, col) {
	const cell = row?.cells?.[col];
	return cell ?? { ch: " " };
}

/** Placeholder written over masked cells on both frames. */
export const MASK_CHAR = "\u0001";

/**
 * Run-to-run noise. Each pattern is applied to the row text; matched cells are replaced by MASK_CHAR.
 * Words beside a masked value are not masked, so a changed word next to a clock still fails.
 */
const MASKS = [
	/(?<=\brunning )\d[\d.]*(?:ms|s|m(?: \d+s)?) */g, // a running row's elapsed time and its padding
	/\b\d{1,2}:\d{2}(?::\d{2})?(?:\s?[AaPp][Mm])?\b/g, // clock times
	/\b\d+m \d+s\b/g, // elapsed minutes and seconds
	/\b\d+(?:\.\d+)?\s?m?s\b/g, // elapsed seconds or milliseconds, including a retry countdown
	/[\u2800-\u28ff\u25d0-\u25d3]/g, // spinner glyphs (braille and circle quarters)
	/(?<=Resumed at )[^│┃|]*?(?=\s+───|\s{2,}|[│┃|]|$)/g, // the date after "Resumed at"
	/(?<=[A-Z]\d{2}-[a-z0-9-]+-s)[12](?=[/-])/g, // the harness's own equal-length per-side scratch dir digit (s1 vs s2)
];

// A running row right-aligns "running 78ms", so a longer time moves the word left.
const RUNNING_TIME = / {2,}running (\d+m \d+s|\d[\d.]*(?:ms|s|m))(?= )/;
const RUNNING_TIME_WIDTH = 8;

/** Builds a row's concatenated text and a parallel map from UTF-16 code unit offset to cell index. */
function buildCellTextAndMap(cells) {
	let text = "";
	const offsetToCell = [];
	for (let idx = 0; idx < cells.length; idx++) {
		const ch = cells[idx]?.ch ?? " ";
		text += ch;
		for (let k = 0; k < ch.length; k++) offsetToCell.push(idx);
	}
	return { text, offsetToCell };
}

/** Pads a right-aligned running time to a fixed width, using the blank cells before it. */
function fixRunningTimeWidth(cells) {
	const { text, offsetToCell } = buildCellTextAndMap(cells);
	const match = RUNNING_TIME.exec(text);
	if (!match) return cells;
	const matchStartCell = offsetToCell[match.index];
	const matchEndCell = offsetToCell[match.index + match[0].length - 1] + 1;
	const runningCell = offsetToCell[match.index + match[0].indexOf("running")];
	if (matchStartCell === undefined || matchEndCell === undefined || runningCell === undefined) return cells;
	const extra = RUNNING_TIME_WIDTH - match[1].length;
	const blanks = runningCell - matchStartCell;
	if (extra <= 0 || extra >= blanks) return cells;
	const pad = Array.from({ length: extra }, () => ({ ...cells[matchEndCell - 1], ch: " " }));
	return [...cells.slice(0, matchStartCell), ...cells.slice(matchStartCell + extra, matchEndCell), ...pad, ...cells.slice(matchEndCell)];
}

// After a live run completes, the summary row's latched "state" column width reflects the
// longest "running <elapsed>" string rendered while running (9..15 cols), shifting "completed"
// left or right relative to the right-aligned end clock.
const COMPLETED_STATE = /^(?:\d{1,2}:\d{2}(?::\d{2})?(?:\s?[AaPp][Mm])? )?· activity · .*?( {4,})(completed)( {9,16})(\d{1,2}:\d{2}(?::\d{2})?(?:\s?[AaPp][Mm])?\s*)$/;
const COMPLETED_STATE_GAP = 16;

/** Aligns a completed activity summary row's latched "state" slot to a fixed gap before its end clock. */
function fixCompletedStateWidth(cells) {
	const { text, offsetToCell } = buildCellTextAndMap(cells);
	const match = COMPLETED_STATE.exec(text);
	if (!match) return cells;
	const blanksLen = match[1].length;
	const stateLen = match[2].length;
	const gapLen = match[3].length;
	const extra = COMPLETED_STATE_GAP - gapLen;
	if (extra <= 0 || extra >= blanksLen) return cells;
	const clockStart = offsetToCell[text.length - match[4].length];
	const gapStart = clockStart - gapLen;
	const stateStart = gapStart - stateLen;
	const blanksStart = stateStart - blanksLen;
	const pad = Array.from({ length: extra }, () => ({ ...cells[gapStart], ch: " " }));
	return [
		...cells.slice(0, blanksStart),
		...cells.slice(blanksStart + extra, gapStart),
		...pad,
		...cells.slice(gapStart),
	];
}

// A live activity row left-aligns its elapsed value inside a fixed 7- or 10-col cell after the spinner.
// Normalize the elapsed value + its trailing cell padding to a fixed 7-col masked run using the elapsed cell's style.
const LIVE_ACTIVITY_ELAPSED = /^(\d{2}:\d{2}:\d{2} [AP]M [\u2800-\u28ff\u25d0-\u25d3] )(\d+(?:\.\d+)?(?:ms|s|m\d+s))( +)/;
const LIVE_ACTIVITY_ELAPSED_WIDTH = 7;

/** Masks a live activity row's elapsed cell to a fixed width while preserving its fg/bg/attrs. */
function fixLiveActivityElapsedWidth(cells) {
	const { text, offsetToCell } = buildCellTextAndMap(cells);
	const match = LIVE_ACTIVITY_ELAPSED.exec(text);
	if (!match) return cells;
	const start = offsetToCell[match[1].length];
	if (start === undefined) return cells;
	const valLen = match[2].length;
	const padLen = match[3].length;
	const total = valLen + padLen;
	const width = Math.min(LIVE_ACTIVITY_ELAPSED_WIDTH, total);
	const style = cells[start];
	const next = cells.slice();
	for (let i = start; i < start + width; i++) next[i] = { ...style, ch: MASK_CHAR };
	for (let i = start + width; i < start + valLen; i++) next[i] = { ...style, ch: " " };
	return next;
}

/** Returns a copy of the frame with run-to-run noise masked. Colors and attributes are unchanged. */
export function maskFrame(frame) {
	return {
		...frame,
		rows: frame.rows.map((row) => {
			const cells = fixLiveActivityElapsedWidth(
				fixCompletedStateWidth(
					fixRunningTimeWidth((row?.cells ?? []).map((cell) => ({ ...(cell ?? { ch: " " }) }))),
				),
			);
			const { text, offsetToCell } = buildCellTextAndMap(cells);
			for (const pattern of MASKS) {
				for (const match of text.matchAll(pattern)) {
					if (match[0].length === 0) continue;
					for (let i = match.index; i < match.index + match[0].length; i++) {
						const cellIdx = offsetToCell[i];
						if (cellIdx !== undefined && cells[cellIdx]) cells[cellIdx].ch = MASK_CHAR;
					}
				}
			}
			return { ...row, cells };
		}),
	};
}

/**
 * An editor border: a full-width rule, or one that carries a status label or badge and still starts
 * and ends in rule characters. A border mostly covered by an overlay does not count.
 */
function isRuleRow(row, cols) {
	if (!RULE_CHARS.has(cellAt(row, 0).ch)) return false;
	let count = 0;
	for (let c = 0; c < cols; c++) {
		if (RULE_CHARS.has(cellAt(row, c).ch)) count++;
	}
	const framed = [1, cols - 2, cols - 1].every((c) => RULE_CHARS.has(cellAt(row, c).ch));
	return count >= Math.max(10, Math.floor(cols * (framed ? 0.4 : 0.8)));
}

/**
 * Cuts a frame into bands. Returns { ok, bands, reason }. ok=false when the frame does not have
 * two editor rules, so the caller fails the gate instead of comparing an unsegmented frame.
 */
export function segmentBands(frame) {
	const rows = frame.rows.length;
	const cols = frame.width ?? (frame.rows[0]?.cells.length ?? 0);
	const rules = [];
	for (let r = 0; r < rows; r++) {
		if (isRuleRow(frame.rows[r], cols)) rules.push(r);
	}
	if (rules.length < 2) {
		return { ok: false, bands: null, reason: `expected two editor rules, found ${rules.length}` };
	}
	const top = rules[rules.length - 2];
	const bottom = rules[rules.length - 1];
	if (top < PRE_EDITOR_ROWS) {
		return { ok: false, bands: null, reason: "editor top rule too close to the frame top" };
	}
	const bands = {
		transcript: { start: 0, end: top - PRE_EDITOR_ROWS - 1 },
		"pre-editor": { start: top - PRE_EDITOR_ROWS, end: top - 1 },
		editor: { start: top, end: bottom },
		footer: { start: bottom + 1, end: rows - 1 },
	};
	return { ok: true, bands, reason: null };
}

/** Returns the band name that contains a row, or null when the row is outside every band. */
export function bandOfRow(bands, row) {
	for (const name of BANDS) {
		const b = bands[name];
		if (b && row >= b.start && row <= b.end) return name;
	}
	return null;
}

function normalizeCell(cell) {
	const ch = cell.ch ?? " ";
	// Nothing on screen shows the text color of a space, unless it is underlined or inverted.
	const fgShows = ch !== " " || cell.underline || cell.inverse;
	return {
		ch,
		w: cell.w ?? 1,
		fg: fgShows ? (cell.fg ?? "") : "",
		bg: cell.bg ?? "",
		attrs: ATTRS.filter((a) => cell[a]).join(","),
	};
}

/**
 * Compares two frames cell by cell. Returns a list of differences, each with band, row, col,
 * kind and both sides' values. A band boundary mismatch is reported as one "layout" diff.
 */
export function diffLockstepFrames(rawPi, rawNative) {
	const pi = maskFrame(rawPi);
	const native = maskFrame(rawNative);
	const cols = Math.max(pi.width ?? 0, native.width ?? 0, pi.rows[0]?.cells.length ?? 0, native.rows[0]?.cells.length ?? 0);
	const rows = Math.max(pi.rows.length, native.rows.length);
	const piSeg = segmentBands(pi);
	const natSeg = segmentBands(native);
	const diffs = [];

	if (!piSeg.ok || !natSeg.ok) {
		if (!piSeg.ok && !natSeg.ok) return diffs;
		// An overlay hides the editor on one side: compare the whole screen as transcript.
		return diffCells(pi, native, rows, cols, () => "transcript");
	}

	for (const name of BANDS) {
		const a = piSeg.bands[name];
		const b = natSeg.bands[name];
		if (a.start !== b.start || a.end !== b.end) {
			diffs.push({
				band: name,
				kind: "layout",
				row: b.start,
				col: 0,
				pi: { start: a.start, end: a.end },
				native: { start: b.start, end: b.end },
			});
		}
	}

	return diffs.concat(diffCells(pi, native, rows, cols, (row) => bandOfRow(piSeg.bands, row) ?? bandOfRow(natSeg.bands, row) ?? "transcript"));
}

/** Cell-by-cell comparison; bandFor(row) names the band each row's diffs are reported under. */
function diffCells(pi, native, rows, cols, bandFor) {
	const diffs = [];
	for (let row = 0; row < rows; row++) {
		const band = bandFor(row);
		for (let col = 0; col < cols; col++) {
			const p = normalizeCell(cellAt(pi.rows[row], col));
			const n = normalizeCell(cellAt(native.rows[row], col));
			let kind = null;
			if (p.ch !== n.ch) kind = "glyph";
			else if (p.w !== n.w) kind = "column";
			else if (p.fg !== n.fg) kind = "fg";
			else if (p.bg !== n.bg) kind = "bg";
			else if (p.attrs !== n.attrs) kind = "attr";
			if (!kind) continue;
			diffs.push({
				band,
				kind,
				row,
				col,
				pi: { ch: p.ch, w: p.w, fg: p.fg, bg: p.bg, attrs: p.attrs },
				native: { ch: n.ch, w: n.w, fg: n.fg, bg: n.bg, attrs: n.attrs },
			});
		}
	}
	return diffs;
}

/** Returns one violation per cell whose color is not canonical "#rrggbb" (empty means unset). */
export function checkThemeInvariants(frame) {
	const violations = [];
	frame.rows.forEach((row, r) => {
		row.cells.forEach((cell, c) => {
			for (const prop of ["fg", "bg"]) {
				const value = cell[prop];
				if (value === undefined || value === "") continue;
				if (!HEX_COLOR.test(value)) violations.push({ row: r, col: c, prop, value });
			}
		});
	});
	return violations;
}

const MATCH_KEYS = ["states", "rows", "cols", "piChars", "nativeChars", "piRow", "nativeRow"];
const CELL_ONLY_KEYS = ["cols", "piChars", "nativeChars", "piRow", "nativeRow"];
// A row pattern that matches one of the sentinels and a blank row would match any row.
const SENTINEL_ROW = "\u0002lockstep sentinel row\u0002";
const BLANK_ROWS = ["", " ".repeat(120)];

function isStringList(value) {
	return Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string" && v !== "");
}

/** Checks a rule's optional `match` object and that broad rules have one. Throws when invalid. */
function validateMatch(rule) {
	const fail = (why) => {
		throw new Error(`allow-list: rule ${rule.id} ${why}`);
	};
	const { match } = rule;
	if (match !== undefined) {
		if (match === null || typeof match !== "object" || Array.isArray(match) || Object.keys(match).length === 0) {
			fail("match must be a non-empty object");
		}
		for (const key of Object.keys(match)) {
			if (!MATCH_KEYS.includes(key)) fail(`match has unknown key ${key}`);
			if (rule.kind === "layout" && CELL_ONLY_KEYS.includes(key)) fail(`match.${key} cannot be used on a layout rule`);
		}
		if ("states" in match && (!isStringList(match.states) || match.states.some((s) => s.trim() === "" || s.includes("*")))) {
			fail("match.states must be a non-empty list of state names, no wildcard");
		}
		for (const key of ["rows", "cols"]) {
			if (!(key in match)) continue;
			const range = match[key];
			if (!Array.isArray(range) || range.length !== 2 || !range.every((n) => Number.isInteger(n) && n >= 0) || range[0] > range[1]) {
				fail(`match.${key} must be [min, max] with 0 <= min <= max`);
			}
		}
		for (const key of ["piChars", "nativeChars"]) {
			if (key in match && !isStringList(match[key])) fail(`match.${key} must be a non-empty list of characters`);
		}
		for (const key of ["piRow", "nativeRow"]) {
			if (!(key in match)) continue;
			if (typeof match[key] !== "string" || match[key] === "") fail(`match.${key} must be a non-empty pattern`);
			let pattern;
			try {
				pattern = new RegExp(match[key]);
			} catch (err) {
				fail(`match.${key} does not compile: ${err.message}`);
			}
			if (pattern.test(SENTINEL_ROW) && BLANK_ROWS.some((row) => pattern.test(row))) fail(`match.${key} is a catch-all pattern`);
		}
	}
	const needsMatch = rule.kind === "glyph" || (rule.band === "transcript" && rule.kind !== "layout");
	if (needsMatch && !["rows", ...CELL_ONLY_KEYS].some((key) => match && key in match)) {
		fail(`needs match with one of rows, ${CELL_ONLY_KEYS.join(", ")} (band ${rule.band}, kind ${rule.kind})`);
	}
}

/**
 * Validates the scoped allow-list. Each rule needs a unique id, one concrete band, one diff kind,
 * a reason and an owner. Glyph rules and transcript cell rules also need a `match` that narrows
 * them (see validateMatch). Returns the rules unchanged when valid, and throws otherwise.
 */
export function validateAllowList(rules) {
	const ids = new Set();
	for (const rule of rules) {
		if (!rule || typeof rule.id !== "string" || rule.id === "") throw new Error("allow-list: rule missing id");
		if (ids.has(rule.id)) throw new Error(`allow-list: duplicate rule id ${rule.id}`);
		ids.add(rule.id);
		if (!BANDS.includes(rule.band)) {
			throw new Error(`allow-list: rule ${rule.id} band must be one of ${BANDS.join(", ")} (got ${rule.band})`);
		}
		if (!DIFF_KINDS.includes(rule.kind)) {
			throw new Error(`allow-list: rule ${rule.id} kind must be one of ${DIFF_KINDS.join(", ")}`);
		}
		if (typeof rule.reason !== "string" || rule.reason.trim() === "") {
			throw new Error(`allow-list: rule ${rule.id} needs a reason`);
		}
		if (typeof rule.owner !== "string" || rule.owner.trim() === "") {
			throw new Error(`allow-list: rule ${rule.id} needs an owner`);
		}
		const scenarios = rule.scenarios;
		if (
			!Array.isArray(scenarios) ||
			scenarios.length === 0 ||
			scenarios.some((s) => typeof s !== "string" || s.trim() === "" || s.includes("*"))
		) {
			throw new Error(`allow-list: rule ${rule.id} needs scenarios (a non-empty list of scenario ids, no wildcard)`);
		}
		if (typeof rule.decision !== "string" || !/^(docs\/|https?:\/\/)\S+/.test(rule.decision.trim())) {
			throw new Error(`allow-list: rule ${rule.id} needs a decision link (docs/... or https://...)`);
		}
		validateMatch(rule);
	}
	return rules;
}

/** Masked plain text of every row, as `match.piRow` and `match.nativeRow` see it. */
function maskedRows(frame) {
	return maskFrame(frame).rows.map((row) => row.cells.map((cell) => cell.ch ?? " ").join(""));
}

/** True when every predicate in a rule's `match` holds for the diff. No `match` means no limit. */
function matchesDiff(match, diff, { state, piRows, nativeRows }) {
	if (!match) return true;
	const within = ([min, max], n) => n >= min && n <= max;
	return (
		(!match.states || match.states.includes(state)) &&
		(!match.rows || within(match.rows, diff.row)) &&
		(!match.cols || within(match.cols, diff.col)) &&
		(!match.piChars || match.piChars.includes(diff.pi.ch)) &&
		(!match.nativeChars || match.nativeChars.includes(diff.native.ch)) &&
		(!match.piRow || new RegExp(match.piRow).test(piRows[diff.row] ?? "")) &&
		(!match.nativeRow || new RegExp(match.nativeRow).test(nativeRows[diff.row] ?? ""))
	);
}

/** Splits diffs into accepted (a rule matches scenario, band, kind and `match`) and unaccepted. */
export function applyAllowList(diffs, rules, scenarioId, { state = "final", piRows = [], nativeRows = [] } = {}) {
	const accepted = [];
	const unaccepted = [];
	for (const diff of diffs) {
		const rule = rules.find(
			(r) =>
				r.scenarios.includes(scenarioId) &&
				r.band === diff.band &&
				r.kind === diff.kind &&
				matchesDiff(r.match, diff, { state, piRows, nativeRows }),
		);
		if (rule) accepted.push({ ...diff, ruleId: rule.id });
		else unaccepted.push(diff);
	}
	return { accepted, unaccepted };
}

const MAX_LISTED_DIFFS = 50;

/**
 * Runs all layers for one scenario. Returns the gate verdict with counts by kind and band.
 * A scenario fails when segmentation fails, a theme invariant is violated, or any diff is not
 * accepted by the scoped allow-list.
 */
export function gateScenario({ id, group = null, state = "final", pi, native, rules = [] }) {
	const failures = [];
	const piSeg = segmentBands(pi);
	const natSeg = segmentBands(native);
	if (!piSeg.ok && !natSeg.ok) {
		failures.push(`segmentation failed for Pi Core frame: ${piSeg.reason}`);
		failures.push(`segmentation failed for native frame: ${natSeg.reason}`);
	}

	const invariantViolations = [...checkThemeInvariants(pi).map((v) => ({ side: "pi", ...v })),
		...checkThemeInvariants(native).map((v) => ({ side: "native", ...v }))];
	if (invariantViolations.length > 0) failures.push(`${invariantViolations.length} theme invariant violation(s)`);

	const diffs = diffLockstepFrames(pi, native);
	const { accepted, unaccepted } = applyAllowList(diffs, rules, id, {
		state,
		piRows: maskedRows(pi),
		nativeRows: maskedRows(native),
	});
	const overlay = piSeg.ok === natSeg.ok ? null : piSeg.ok ? "native" : "pi";
	const byKind = Object.fromEntries(DIFF_KINDS.map((k) => [k, 0]));
	const byBand = Object.fromEntries(BANDS.map((b) => [b, 0]));
	for (const d of unaccepted) {
		byKind[d.kind]++;
		byBand[d.band]++;
	}
	if (unaccepted.length > 0) failures.push(`${unaccepted.length} unaccepted diff(s)`);

	return {
		id,
		group,
		pass: failures.length === 0,
		failures,
		comparedAs: overlay ? "transcript" : "bands",
		overlay,
		diffCount: diffs.length,
		acceptedCount: accepted.length,
		unacceptedCount: unaccepted.length,
		byKind,
		byBand,
		invariantViolations,
		unaccepted: unaccepted.slice(0, MAX_LISTED_DIFFS),
		segmentation: { pi: piSeg.ok ? piSeg.bands : piSeg.reason, native: natSeg.ok ? natSeg.bands : natSeg.reason },
	};
}

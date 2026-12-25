// Layered comparison of one Pi Core frame against one pi-native-tui frame for the lockstep gate.
//
// Three layers, applied in order:
// 1. Band segmentation: each frame is cut into four bands by its editor rules (the two rows of
//    "─" or "═" that bound the input editor). Transcript, pre-editor, editor and footer are
//    compared band by band, so a diff names where on screen it happened.
// 2. Cell diff: every cell in both frames is compared for glyph (ch), column (wide-glyph width),
//    foreground and background RGB, and text attributes. A column shift shows up as glyph diffs.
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
// kind, its scenarios (no wildcard), a reason, an owner and a decision link. A global wildcard band
// is rejected.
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
	/\b\d{1,2}:\d{2}(?::\d{2})?(?:\s?[AaPp][Mm])?\b/g, // clock times
	/\b\d+m \d+s\b/g, // elapsed minutes and seconds
	/\b\d+(?:\.\d+)?\s?s\b/g, // elapsed seconds, including a retry countdown
	/[\u2800-\u28ff\u25d0-\u25d3]/g, // spinner glyphs (braille and circle quarters)
	/(?<=Resumed at )[^│┃|]*?(?=\s{2,}|[│┃|]|$)/g, // the date after "Resumed at"
];

/** Returns a copy of the frame with run-to-run noise masked. Colors and attributes are unchanged. */
export function maskFrame(frame) {
	return {
		...frame,
		rows: frame.rows.map((row) => {
			const cells = (row?.cells ?? []).map((cell) => ({ ...(cell ?? { ch: " " }) }));
			const text = cells.map((c) => c.ch ?? " ").join("");
			for (const pattern of MASKS) {
				for (const match of text.matchAll(pattern)) {
					if (match[0].length === 0) continue;
					for (let i = match.index; i < match.index + match[0].length; i++) cells[i].ch = MASK_CHAR;
				}
			}
			return { ...row, cells };
		}),
	};
}

function isRuleRow(row, cols) {
	if (!RULE_CHARS.has(cellAt(row, 0).ch)) return false;
	let count = 0;
	for (let c = 0; c < cols; c++) {
		if (RULE_CHARS.has(cellAt(row, c).ch)) count++;
	}
	return count >= Math.max(10, Math.floor(cols * 0.8));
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
	return {
		ch: cell.ch ?? " ",
		w: cell.w ?? 1,
		fg: cell.fg ?? "",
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

/**
 * Validates the scoped allow-list. Each rule needs a unique id, one concrete band, one diff kind,
 * a reason and an owner. Returns the rules unchanged when valid, and throws otherwise.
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
	}
	return rules;
}

/** Splits diffs into accepted (a rule matches the scenario, band and kind) and unaccepted. */
export function applyAllowList(diffs, rules, scenarioId) {
	const accepted = [];
	const unaccepted = [];
	for (const diff of diffs) {
		const rule = rules.find(
			(r) => r.scenarios.includes(scenarioId) && r.band === diff.band && r.kind === diff.kind,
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
export function gateScenario({ id, group = null, pi, native, rules = [] }) {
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
	const { accepted, unaccepted } = applyAllowList(diffs, rules, id);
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

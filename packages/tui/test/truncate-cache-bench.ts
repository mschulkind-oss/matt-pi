/**
 * Transcript-line truncation benchmark for the `truncateToWidth` memo.
 *
 * Models the heaviest call site in a live profile of a long pi session
 * (`scratch/pi-cpu-profile-2026-10-10.md`): `ZoneMarkedPart.render` maps every rendered line of
 * every assistant message through `truncateToWidth(line, width)`, once per frame, for the whole
 * transcript. The lines are real `Markdown` renders at the frame width, so they carry the SGR
 * sequences and wide graphemes the width pass actually sees.
 *
 * A "frame" is one full sweep over the transcript's lines. Run it at two revisions to compare:
 *
 *   cd packages/tui && node test/truncate-cache-bench.ts
 *
 * The memo counters are read through an optional accessor so the same script runs on a revision
 * that has no memo, and that run is the "before" number.
 */

import { performance } from "node:perf_hooks";
import { Markdown } from "../src/components/markdown.ts";
import * as utils from "../src/utils.ts";
import { defaultMarkdownTheme } from "./test-themes.ts";

interface MemoStats {
	hits: number;
	misses: number;
	entries: number;
	characters: number;
}

const readStats = (utils as { getTruncateCacheStats?: () => MemoStats }).getTruncateCacheStats;
const clearMemo = (utils as { resetTruncateCache?: () => void }).resetTruncateCache;
const stats = (): MemoStats | undefined => readStats?.();

const WIDTH = 100;
const FRAMES = 40;
const TRANSCRIPT_LINES = 3000;
const DESCRIPTION_BYTES = 8 * 1024;
const DESCRIPTIONS = 200;

/** One distinct assistant message per transcript line budget, rendered the way the TUI renders one. */
function transcriptLines(count: number): string[] {
	const lines: string[] = [];
	for (let index = 0; lines.length < count; index++) {
		const doc = [
			`Reading \`packages/coding-agent/src/modes/interactive/components/row-${index}.ts\` and two more files.`,
			"",
			`- step ${index}: the **first** thing to check is \`truncateToWidth\`, then [the brief](https://example.com/brief)`,
			`- step ${index}: 宽字符与 emoji 👍🏽 stay two cells wide`,
			"",
			"```ts",
			`const value${index} = truncateToWidth(text, width, "…");`,
			"```",
		].join("\n");
		lines.push(...new Markdown(doc, 1, 0, defaultMarkdownTheme).render(WIDTH));
	}
	return lines.slice(0, count);
}

/** Long row bodies: printable ASCII except for the separator pi puts in every description. */
function descriptions(count: number): string[] {
	return Array.from(
		{ length: count },
		(_, index) => `reading /workspace/packages/tui/src/utils.ts · ${"x".repeat(DESCRIPTION_BYTES)} · ${index}`,
	);
}

/** Time `frames` frames of one sweep each. */
function time(frames: number, sweep: () => number): { msPerFrame: number; calls: number } {
	const started = performance.now();
	let calls = 0;
	for (let frame = 0; frame < frames; frame++) calls += sweep();
	return { msPerFrame: (performance.now() - started) / frames, calls };
}

function run(name: string, lines: string[], sweep: () => number): void {
	clearMemo?.();
	// One cold frame, then the steady state a running session reaches: every frame after the first
	// sees the same texts, at the same width, in the same order.
	const cold = time(1, sweep);
	const primed = stats();
	const warm = time(FRAMES, sweep);
	const after = stats();
	const hits = (after?.hits ?? 0) - (primed?.hits ?? 0);
	const misses = (after?.misses ?? 0) - (primed?.misses ?? 0);
	const callsPerFrame = warm.calls / FRAMES;
	console.log(
		JSON.stringify({
			scenario: name,
			items: lines.length,
			frames: FRAMES,
			coldFrameMs: Number(cold.msPerFrame.toFixed(2)),
			warmFrameMs: Number(warm.msPerFrame.toFixed(2)),
			nsPerCallWarm: Number(((warm.msPerFrame * 1e6) / callsPerFrame).toFixed(0)),
			callsPerFrame,
			steadyStateHitRate: hits + misses > 0 ? Number((hits / (hits + misses)).toFixed(3)) : null,
			memoHitsPerFrame: after ? Math.round(hits / FRAMES) : null,
			memoMissesPerFrame: after ? Math.round(misses / FRAMES) : null,
			memoizedShareOfCalls: after ? Number(((hits + misses) / warm.calls).toFixed(3)) : null,
			memoEntries: after?.entries ?? null,
			memoCharacters: after?.characters ?? null,
		}),
	);
}

const rows = transcriptLines(TRANSCRIPT_LINES);
run("transcript lines", rows, () => {
	for (const line of rows) utils.truncateToWidth(line, WIDTH);
	return rows.length;
});

const bodies = descriptions(DESCRIPTIONS);
run("long row descriptions", bodies, () => {
	for (const body of bodies) utils.truncateToWidth(body, 60, "…");
	return bodies.length;
});

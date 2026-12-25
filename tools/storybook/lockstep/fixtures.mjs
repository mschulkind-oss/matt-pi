// Named scripted scenarios shared by both lockstep sides.
//
// A fixture is a function that returns a fresh list of scripted responses (see sse-server.mjs).
// dualFixtureScripts(name) gives the same list to the pi and native sides as two separate
// objects, so each side replays identical model behavior and any difference comes from the
// product under test.

import {
	compactionSummary,
	gate,
	invalidRequest,
	message,
	rateLimited,
	textBlock,
	thinkingBlock,
	toolUseBlock,
} from "./sse-server.mjs";

const FIXTURES = {
	// Live streaming: a thinking block held before it starts, then a held text block.
	"thinking-and-text": () => [
		message([
			gate("hold-thinking"),
			thinkingBlock("Considering the scripted request."),
			gate("hold-stream-text"),
			textBlock("Hello from the scripted model."),
		]),
	],
	// Streaming text followed by a read tool call, then the answer after the tool result.
	"read-tool-call": () => [
		message([textBlock("Let me read the file."), toolUseBlock("read", { path: "notes.txt" })]),
		message([textBlock("The file says hello.")]),
	],
	// First request is throttled with 429, the retry succeeds.
	"retry-429": () => [rateLimited({ retryAfterSeconds: 0 }), message([textBlock("Recovered after retry.")])],
	// A single 400 that must surface as a fatal error, not a retry.
	"fatal-400": () => [invalidRequest()],
	// A compaction request, held before its summary, then the summary text.
	"compaction-summary": () => [
		message([gate("hold-compact"), textBlock("## Goal\nScripted compaction summary.")]),
	],
};

export const FIXTURE_NAMES = Object.freeze(Object.keys(FIXTURES));

/**
 * Build the per-side scripts for one fixture.
 *
 * @param {string} name one of FIXTURE_NAMES
 * @returns {{ pi: object[], native: object[] }} independent copies for each side
 */
export function dualFixtureScripts(name) {
	const make = FIXTURES[name];
	if (!make) throw new Error(`unknown lockstep fixture: ${name}`);
	return { pi: make(), native: make() };
}

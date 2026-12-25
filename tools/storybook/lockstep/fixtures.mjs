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

/** The bash command waits for the gate file (touched by a `{ touch }` step), and gives up after 30 s. */
export const BASH_GATE_FILE = "gate";
const BASH_GATE_COMMAND =
	`i=0; while [ ! -e ${BASH_GATE_FILE} ] && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done; echo lockstep-bash-done`;

const FIXTURES = {
	// A bash tool call that blocks on the gate file, then a final answer once it returns.
	"bash-tool-call": () => [
		message([textBlock("Running the gated command."), toolUseBlock("bash", { command: BASH_GATE_COMMAND })]),
		message([textBlock("Bash finished.")]),
	],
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
	// A compaction, held before its summary. A split turn needs a second summary (the turn prefix),
	// and a steer sent during compaction is answered by the third reply.
	"compaction-summary": () => [
		message([gate("hold-compact"), textBlock("## Goal\nScripted compaction summary.")]),
		message([textBlock("Scripted turn prefix summary.")]),
		message([textBlock("Steer received.")]),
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

// Per-scenario session and settings files for the lockstep harness.
//
// Group A starts a fresh session, except the two compaction states that need saved history.
// Groups B and C keep the shared menu-parity session that writeMenuParityFixture writes.
import fs from "node:fs";
import path from "node:path";

const SAVED_HISTORY_SCENARIOS = new Set(["A07-mid-compaction-steer", "A08-post-compaction-footer"]);
const GONE_MODEL = "claude-gone-0-0";
const SCRIPTED_MODEL = "claude-sonnet-4-6";

/** "fresh" opens no session file; "active" opens the saved session in the side's fixture. */
export function sessionModeFor(scenario) {
	if (scenario.group === "A") return SAVED_HISTORY_SCENARIOS.has(scenario.id) ? "active" : "fresh";
	return "active";
}

/** CLI args that select the scenario's session. */
export function sessionArgs(scenario, fixture) {
	return sessionModeFor(scenario) === "fresh" ? [] : ["--session", fixture.activePath];
}

/**
 * Writes the per-scenario files on one side's fixture, before Pi starts.
 * - A07/A08 keep recent tokens to 1, so the saved history compacts on the next request.
 * - B01 points the saved session at a model Pi cannot restore, so the startup warning appears.
 * - A04 gets the notes.txt its read tool call names, and A02 gets one to complete with "@".
 */
export function prepareScenarioFiles(scenario, fixture) {
	const settingsFile = path.join(fixture.agentDir, "settings.json");
	const extra = {};
	// A fresh session has no saved model, so the default is pinned to the scripted model the banner names.
	if (sessionModeFor(scenario) === "fresh") Object.assign(extra, { defaultProvider: "anthropic", defaultModel: SCRIPTED_MODEL });
	if (SAVED_HISTORY_SCENARIOS.has(scenario.id)) Object.assign(extra, { compaction: { keepRecentTokens: 1 } });
	if (Object.keys(extra).length > 0) {
		const settings = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
		fs.writeFileSync(settingsFile, `${JSON.stringify({ ...settings, ...extra }, null, 2)}\n`);
	}
	if (scenario.id === "B01-resume-warnings") {
		const text = fs.readFileSync(fixture.activePath, "utf8");
		fs.writeFileSync(fixture.activePath, text.replaceAll("claude-sonnet-4-6", GONE_MODEL));
	}
	if (scenario.id === "A04-markdown-read-tool" || scenario.id === "A02-autocomplete") {
		fs.writeFileSync(path.join(fixture.cwd, "notes.txt"), "hello\n");
	}
	if (scenario.id === "A02-autocomplete") {
		// Isolate the fixture workspace from any ancestor .gitignore (e.g. .yolo/ in-jail)
		// so Pi Core's `fd` walker lists notes.txt deterministically in every environment.
		fs.mkdirSync(path.join(fixture.cwd, ".git"), { recursive: true });
	}
}

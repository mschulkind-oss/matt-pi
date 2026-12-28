// Per-scenario session and settings files for the lockstep harness.
//
// Group A starts a fresh session, except the two compaction states that need saved history.
// Groups B and C keep the shared menu-parity session that writeMenuParityFixture writes.
import fs from "node:fs";
import path from "node:path";

const LIVE_COMPACTION_SCENARIOS = new Set(["A07-mid-compaction-steer", "A08-post-compaction-footer"]);
const SAVED_HISTORY_SCENARIOS = new Set([...LIVE_COMPACTION_SCENARIOS, "A11-resumed-compacted-scrollback"]);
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
	if (LIVE_COMPACTION_SCENARIOS.has(scenario.id)) Object.assign(extra, { compaction: { keepRecentTokens: 1 } });
	if (Object.keys(extra).length > 0) {
		const settings = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
		fs.writeFileSync(settingsFile, `${JSON.stringify({ ...settings, ...extra }, null, 2)}\n`);
	}
	if (scenario.id === "A11-resumed-compacted-scrollback") {
		writeCompactedScrollbackSession(fixture.activePath, fixture.cwd);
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

/**
 * Seeds a deterministic multi-turn session with pre-compaction turns, a persisted
 * compaction entry, and enough post-compaction turns to overflow a 36-row screen.
 */
function writeCompactedScrollbackSession(activePath, cwd) {
	const t0 = Date.UTC(2026, 11, 20, 10, 0, 0);
	const ts = (sec) => new Date(t0 + sec * 1000).toISOString();
	const usage = {
		input: 1200,
		output: 180,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 1380,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const assistant = (text, sec) => ({
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: SCRIPTED_MODEL,
		usage,
		stopReason: "stop",
		timestamp: t0 + sec * 1000,
	});
	const user = (text, sec) => ({
		role: "user",
		content: text,
		timestamp: t0 + sec * 1000,
	});
	const entries = [
		{ type: "session", version: 3, id: "compacted-scrollback", timestamp: ts(0), cwd },
		{ type: "session_info", id: "si-compacted", parentId: null, timestamp: ts(0), name: "Compacted Scrollback Session" },
		{ type: "message", id: "u1", parentId: "si-compacted", timestamp: ts(1), message: user("Pre-compaction turn one: inspect archive layout.", 1) },
		{ type: "message", id: "a1", parentId: "u1", timestamp: ts(2), message: assistant("Archive layout verified across alpha, beta, and gamma.", 2) },
		{ type: "message", id: "u2", parentId: "a1", timestamp: ts(3), message: user("Pre-compaction turn two: confirm cache invariants.", 3) },
		{ type: "message", id: "a2", parentId: "u2", timestamp: ts(4), message: assistant("Cache invariants hold for cold start and warm replay.", 4) },
		{
			type: "compaction",
			id: "c1",
			parentId: "a2",
			timestamp: ts(10),
			summary: "Earlier turns verified archive layout and cache invariants.",
			firstKeptEntryId: "u3",
			tokensBefore: 48000,
			startedAt: t0 + 7000,
			durationMs: 3000,
			contextTokenFacts: {
				version: 1,
				before: { tokens: 48000, estimated: false, basis: "provider-usage" },
				after: { tokens: 6000, estimated: true, basis: "sdk-message-estimator" },
			},
		},
		{ type: "message", id: "u3", parentId: "c1", timestamp: ts(11), message: user("Post-compaction turn three: check build stage one.", 11) },
		{
			type: "message",
			id: "a3",
			parentId: "u3",
			timestamp: ts(12),
			message: assistant("Stage one checklist complete.\n\nTokenizer built cleanly.\n\nParser tests passed.\n\nFormatter diff empty.\n\nBundle size within budget.", 12),
		},
		{ type: "message", id: "u4", parentId: "a3", timestamp: ts(13), message: user("Post-compaction turn four: check build stage two.", 13) },
		{
			type: "message",
			id: "a4",
			parentId: "u4",
			timestamp: ts(14),
			message: assistant("Stage two checklist complete.\n\nRPC schema validated.\n\nLockstep harness ready.\n\nScrollback fixtures aligned.\n\nRegression checks clean.", 14),
		},
		{ type: "message", id: "u5", parentId: "a4", timestamp: ts(15), message: user("Post-compaction turn five: report final status.", 15) },
		{ type: "message", id: "a5", parentId: "u5", timestamp: ts(16), message: assistant("Post-compaction final status is green.", 16) },
	];
	fs.writeFileSync(activePath, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
}

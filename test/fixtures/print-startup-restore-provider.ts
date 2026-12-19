import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type Context, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerSubagentExtension from "../../src/extension/index.ts";
import { updateActiveRunIndex } from "../../src/runs/background/active-run-index.ts";
import { writeAsyncResultFile } from "../../src/runs/background/result-files.ts";
import { currentCompletionOwnerId } from "../../src/shared/completion-owner.ts";
import { DIRS } from "../../src/shared/types.ts";

export default function register(pi: ExtensionAPI): void {
	const root = process.env.PI_SUBAGENTS_TEMP_ROOT;
	if (!root) throw new Error("The print startup test requires an isolated result directory");
	const phase = process.env.STARTUP_RESTORE_TEST_PHASE;
	const resume = phase !== "seed";
	const faux = fauxProvider({ provider: "startup-restore", models: [{ id: "local" }], tokensPerSecond: 100_000 });
	const respond = (context: Context) => {
		appendFileSync(path.join(root, "model-input.jsonl"), `${JSON.stringify(context.messages)}\n`);
		return fauxAssistantMessage(resume ? "I received the child report." : "Waiting for the child.");
	};
	faux.setResponses([respond, respond]);
	pi.registerProvider(faux.provider);
	if (!resume) return;
	if (phase === "empty") {
		registerSubagentExtension(pi);
		return;
	}

	// Load the actual extension against the CLI's API. Only the child and the
	// model are simulated; the test neither takes its own hold nor sends a wake.
	registerSubagentExtension(pi);
	pi.on("session_start", (_event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionFile();
		if (!sessionId) throw new Error("Expected to reopen a saved session");
		const runId = "print-startup-child";
		const asyncDir = path.join(DIRS.async, runId);
		const completionOwnerId = currentCompletionOwnerId();
		const startedAt = Date.now();
		const writeStatus = (state: "running" | "complete") => {
			mkdirSync(asyncDir, { recursive: true });
			writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({
				lifecycleArtifactVersion: 3, runId, sessionId, completionOwnerId, mode: "single",
				state, startedAt, lastUpdate: Date.now(), pid: process.pid,
				steps: [{ agent: "worker", status: state }],
			}));
			updateActiveRunIndex(asyncDir, state);
		};
		const publish = () => {
			writeAsyncResultFile(path.join(DIRS.results, `${runId}.json`), {
				id: runId, runId, sessionId, completionOwnerId, mode: "single", state: "complete", success: true,
				summary: "The delayed print child found forty-two.",
			});
			writeStatus("complete");
		};
		writeStatus("running");
		setTimeout(publish, 80);
	});
}

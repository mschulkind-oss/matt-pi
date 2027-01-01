// A real signal-driven print/JSON process, using only the local faux provider.
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { AgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { runPrintMode } from "../../src/modes/print-mode.ts";
import { createHarness } from "../suite/harness.ts";

const [mode, directory] = process.argv.slice(2);
let release = () => {};
const gate = new Promise<void>((resolve) => {
	release = resolve;
});
process.on("message", () => release());
process.once("SIGUSR1", () => process.send?.("requested"));
const parameters = Type.Object({ number: Type.Number() });
const tool: AgentTool<typeof parameters> = {
	name: "step",
	label: "Step",
	description: "Record a step",
	parameters,
	executionMode: "sequential",
	execute: async (_id, args) => {
		if (args.number === 2) {
			process.send?.("second");
			await gate;
		}
		return { content: [{ type: "text", text: `finished ${args.number}` }], details: {} };
	},
};
const manager = SessionManager.create(directory, directory);
const harness = await createHarness({
	tools: [tool],
	initialActiveToolNames: ["step"],
	sessionManager: manager,
	settings: { compaction: { enabled: false } },
	extensionFactories:
		mode === "idle"
			? [
					(pi) => {
						pi.on("session_start", () => {
							pi.holdSessionOpen("idle hold");
						});
					},
				]
			: undefined,
});
harness.setResponses(
	mode === "idle"
		? [fauxAssistantMessage("idle")]
		: [
				fauxAssistantMessage(
					[1, 2, 3].map((number) => fauxToolCall("step", { number }, { id: `step-${number}` })),
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("unwanted third turn"),
			],
);
if (mode === "idle")
	harness.session.subscribe((event) => {
		if (event.type === "agent_settled") process.send?.("idle");
	});
const host = {
	session: harness.session,
	setRebindSession: () => {},
	dispose: async () => {
		harness.session.dispose();
	},
} as unknown as AgentSessionRuntime;
process.exitCode = await runPrintMode(host, { mode: "json", initialMessage: "run" });
process.send?.({ sessionFile: manager.getSessionFile() });
harness.cleanup();
process.disconnect?.();

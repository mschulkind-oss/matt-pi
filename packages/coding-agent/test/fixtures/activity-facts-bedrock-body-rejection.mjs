import { normalizeContext } from "@earendil-works/pi-ai";
import * as sdk from "../../dist/index.js";

const runtime = await sdk.ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
const model = runtime.getModels("amazon-bedrock").find((candidate) => candidate.api === "bedrock-converse-stream");
if (!model) throw new Error("Built-in Bedrock Converse model is unavailable");
const mode = process.argv[2];
if (mode === "runtime") {
	const stream = runtime.streamSimple(
		model,
		normalizeContext({ messages: [{ role: "user", content: "offline body ownership regression", timestamp: 1 }] }),
	);
	process.stdout.write("MODEL_RUNTIME_STREAM_STARTED\n");
	void stream.result().then(
		() => process.exit(42),
		(error) => {
			process.stderr.write(`RESULT_REJECTED:${error instanceof Error ? error.message : String(error)}\n`);
			process.exit(43);
		},
	);
} else {
	const manager = sdk.SessionManager.inMemory(process.cwd());
	const { session } = await sdk.createAgentSession({
		cwd: process.cwd(),
		model,
		modelRuntime: runtime,
		sessionManager: manager,
		settingsManager: sdk.SettingsManager.inMemory({
			retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 },
			compaction: { enabled: false },
			cacheWarming: "off",
		}),
		noTools: "all",
	});
	const facts = sdk.getActivityFacts(session, 1);
	facts?.onInvocation(() => process.stdout.write("CORE_INVOCATION_ACCEPTED=true\n"));
	process.stdout.write("SDK_PROMPT_STARTED\n");
	void session.prompt("offline body ownership regression").then(
		() => process.exit(42),
		(error) => {
			process.stderr.write(`PROMPT_REJECTED:${error instanceof Error ? error.message : String(error)}\n`);
			process.exit(43);
		},
	);
	setTimeout(() => process.exit(44), 2500);
}

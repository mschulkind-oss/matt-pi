import { existsSync } from "node:fs";
import {
	createAssistantMessageEventStream,
	createProvider,
	fauxAssistantMessage,
	registerStreamBodyCompletion,
} from "@earendil-works/pi-ai";
import * as sdk from "../../dist/index.js";

const cwd = process.argv[2];
const overrideMode = process.argv[3] ?? "callthrough";
if (!cwd) throw new Error("fixture requires a temporary cwd");
const model = {
	id: "activity-staged-persistence",
	name: "Offline staged persistence",
	provider: "activity-staged-persistence",
	api: "openai-completions",
	baseUrl: "https://example.test",
	input: ["text"],
	reasoning: false,
	contextWindow: 10000,
	maxTokens: 512,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
let manager;
const responseMessage = {
	...fauxAssistantMessage("staged fact response"),
	api: model.api,
	provider: model.provider,
	model: model.id,
};
const streamSimple = () => {
	const events = createAssistantMessageEventStream();
	registerStreamBodyCompletion(events, Promise.resolve(), Promise.resolve());
	const publish = () => events.push({ type: "done", reason: "stop", message: responseMessage });
	if (overrideMode === "unrelated") {
		setImmediate(() => {
			manager.appendThinkingLevelChange("unrelated checkpoint");
			publish();
		});
	} else queueMicrotask(publish);
	return events;
};
const runtime = await sdk.ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
runtime.registerNativeProvider(
	createProvider({
		id: model.provider,
		models: [model],
		auth: { apiKey: { name: "Offline", resolve: async () => ({ auth: { apiKey: "offline" } }) } },
		api: { stream: streamSimple, streamSimple },
	}),
);
manager =
	overrideMode === "memory" ? sdk.SessionManager.inMemory(cwd) : sdk.SessionManager.create(cwd, `${cwd}/sessions`);
const originalPersist = manager._persist.bind(manager);
let standaloneActivityWrite = false;
let stagedActivityPrefix = false;
let unrelatedActivityPrefix = false;
manager._persist = function (entry, prefix = "") {
	const hasActivityPrefix = prefix.includes('"customType":"pi.activity-facts.v1"');
	if (hasActivityPrefix) stagedActivityPrefix = true;
	if (entry.type === "thinking_level_change" && hasActivityPrefix) unrelatedActivityPrefix = true;
	if (overrideMode === "ignored") return;
	if (entry.type === "custom" && entry.customType === "pi.activity-facts.v1") {
		standaloneActivityWrite = true;
		originalPersist(entry, prefix);
		throw new Error("activity metadata call-through failure");
	}
	originalPersist(entry, prefix);
	if (overrideMode === "throw-after-io" && hasActivityPrefix)
		throw new Error("canonical append override failed after IO");
};
const { session } = await sdk.createAgentSession({
	cwd,
	agentDir: `${cwd}/agent`,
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
let publicationState = null;
sdk.getActivityFacts(session, 1)?.onPublication((_content, state) => {
	publicationState = state;
});
let promptError;
if (overrideMode !== "setup-no-io") {
	try {
		await session.prompt("offline staged persistence");
	} catch (error) {
		promptError = error instanceof Error ? error.message : String(error);
	}
}
const branch = manager.getBranch();
const assistantIndex = branch.findIndex((entry) => entry.type === "message" && entry.message.role === "assistant");
const assistantPublished = assistantIndex >= 0;
const facts = branch.filter((entry) => entry.type === "custom" && entry.customType === "pi.activity-facts.v1");
const factKinds = facts.map((entry) => entry.data?.payload?.kind ?? "unknown");
const associationProofs = facts.map((entry) => entry.data?.association?.proof ?? "missing");
const origin = facts.find((entry) => entry.data?.payload?.kind === "origin")?.data;
const binding = facts.find((entry) => entry.data?.payload?.kind === "binding")?.data;
const assistantEntry = branch.find((entry) => entry.type === "message" && entry.message.role === "assistant");
const mappingMatchesCanonical =
	assistantEntry?.type === "message" &&
	binding?.payload?.kind === "binding" &&
	binding.payload.entryId === assistantEntry.id &&
	binding.payload.parts.length === assistantEntry.message.content.length &&
	binding.payload.parts.every(
		(part, partIndex) =>
			part.partIndex === partIndex &&
			assistantEntry.message.content[partIndex]?.type === part.partType,
	);
const sameInvocationAssociation =
	typeof origin?.association?.invocation === "string" &&
	origin.association.invocation === binding?.association?.invocation &&
	origin?.association?.request === binding?.association?.request &&
	origin?.scope?.session === binding?.scope?.session &&
	origin?.scope?.managerGeneration === binding?.scope?.managerGeneration &&
	origin?.scope?.branch === binding?.scope?.branch;
const relevantOrder =
	factKinds.includes("origin") &&
	factKinds.includes("binding") &&
	branch.findIndex((entry) => entry.type === "custom" && entry.data?.payload?.kind === "origin") <
		branch.findIndex((entry) => entry.type === "custom" && entry.data?.payload?.kind === "binding") &&
	branch.findIndex((entry) => entry.type === "custom" && entry.data?.payload?.kind === "binding") < assistantIndex;
const sessionFile = manager.getSessionFile();
const fileExists = sessionFile ? existsSync(sessionFile) : false;
process.stdout.write(
	JSON.stringify({
		assistantPublished,
		factCount: facts.length,
		factKinds,
		associationProofs,
		mappingMatchesCanonical,
		sameInvocationAssociation,
		relevantOrder,
		promptError: promptError ?? null,
		publicationState,
		stagedActivityPrefix,
		unrelatedActivityPrefix,
		standaloneActivityWrite,
		fileExists,
	}) + "\n",
);
session.dispose();

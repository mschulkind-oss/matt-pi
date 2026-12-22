import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	createAgentSessionServices,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { registerSubagentExtension } from "../../index.ts";
import { SESSION_MODEL_SETTINGS_FLAG } from "../../src/matt-pi/model-settings/api.ts";

const EXTENSION_ENTRY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../index.ts");

const VALID_SETTINGS_JSON = JSON.stringify({
	version: 1,
	defaultProvider: "github-copilot",
	defaultModel: "github-copilot/gpt-6.2-sol",
	roles: { worker: "github-copilot/gpt-6.2-sol" },
	modelScope: {
		enforce: true,
		strict: true,
		allow: ["github-copilot/gpt-6.2-sol"],
		agents: {
			worker: {
				enforce: true,
				strict: true,
				allow: ["github-copilot/gpt-6.2-sol"],
			},
		},
	},
});

function withArgv<T>(argv: string[], fn: () => Promise<T>): Promise<T> {
	const original = process.argv;
	process.argv = argv;
	return fn().finally(() => {
		process.argv = original;
	});
}

describe("MATT-PI-14: deferred --subagents-model-settings CLI flag resolution", () => {
	for (const form of ["space", "equals"] as const) {
		it(`loads the real pi-subagents extension through Pi with --subagents-model-settings (${form} form) before any API call`, async () => {
			const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-flag-"));
			const agentDir = path.join(tmpDir, "agent");
			fs.mkdirSync(agentDir, { recursive: true });
			const cliArgs = form === "space"
				? ["node", "pi", `--${SESSION_MODEL_SETTINGS_FLAG}`, VALID_SETTINGS_JSON]
				: ["node", "pi", `--${SESSION_MODEL_SETTINGS_FLAG}=${VALID_SETTINGS_JSON}`];

			try {
				await withArgv(cliArgs, async () => {
					const settingsManager = SettingsManager.create(tmpDir, agentDir);
					const services = await createAgentSessionServices({
						cwd: tmpDir,
						agentDir,
						settingsManager,
						extensionFlagValues: new Map([[SESSION_MODEL_SETTINGS_FLAG, VALID_SETTINGS_JSON]]),
						resourceLoaderOptions: {
							noExtensions: true,
							additionalExtensionPaths: [EXTENSION_ENTRY],
							noSkills: true,
							noPromptTemplates: true,
							noThemes: true,
						},
					});

					const extResult = services.resourceLoader.getExtensions();
					assert.deepEqual(extResult.errors, [], `extension load failed: ${JSON.stringify(extResult.errors)}`);
					assert.equal(extResult.runtime.flagValues.get(SESSION_MODEL_SETTINGS_FLAG), VALID_SETTINGS_JSON);

					const sessionStartHandlers = extResult.extensions
						.flatMap((ext) => ext.handlers.get("session_start") ?? []);
					assert.ok(sessionStartHandlers.length > 0, "expected session_start handler to be registered");

					// Invoking the model-settings session_start handler after Pi installs flagValues must succeed.
					await sessionStartHandlers[0]!({ type: "session_start" }, {
						cwd: tmpDir,
						hasUI: false,
						sessionManager: {
							getSessionId: () => "test-session-id",
							getSessionFile: () => undefined,
							getEntries: () => [],
						},
					});
				});
			} finally {
				fs.rmSync(tmpDir, { recursive: true, force: true });
			}
		});
	}

	it("still enforces strict validation and duplicate-flag rejection on session_start", async () => {
		const flagValues = new Map<string, string | boolean>();
		const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
		const fakePi = {
			registerFlag: () => {},
			getFlag: (name: string) => flagValues.get(name),
			getThinkingLevel: () => "medium",
			on: (event: string, fn: (event: unknown, ctx: unknown) => unknown) => {
				const list = handlers.get(event) ?? [];
				list.push(fn);
				handlers.set(event, list);
			},
			registerTool: () => {},
			registerCommand: () => {},
			registerShortcut: () => {},
			registerMessageRenderer: () => {},
			registerMessageHints: () => {},
			registerToolHints: () => {},
			registerActivity: () => {},
			events: { on: () => () => {}, emit: () => {} },
			appendEntry: () => {},
			sendMessage: () => {},
			getActiveTools: () => [],
			setActiveTools: () => {},
		} as unknown as Parameters<typeof registerSubagentExtension>[0];

		// 1. Duplicate CLI flag must throw on session_start (not silently pass).
		await withArgv(
			["node", "pi", `--${SESSION_MODEL_SETTINGS_FLAG}`, VALID_SETTINGS_JSON, `--${SESSION_MODEL_SETTINGS_FLAG}`, VALID_SETTINGS_JSON],
			async () => {
				// Registration itself must succeed so Pi does not report "Unknown option".
				registerSubagentExtension(fakePi);
				flagValues.set(SESSION_MODEL_SETTINGS_FLAG, VALID_SETTINGS_JSON);
				const sessionStart = handlers.get("session_start")?.[0];
				assert.ok(sessionStart, "expected session_start handler");
				assert.throws(
					() => sessionStart({ type: "session_start" }, {}),
					/may be provided only once before --/,
				);
			},
		);

		// 2. Missing value (flag present on CLI, undefined in runtime flagValues) must throw on session_start.
		handlers.clear();
		flagValues.clear();
		await withArgv(
			["node", "pi", `--${SESSION_MODEL_SETTINGS_FLAG}`],
			async () => {
				registerSubagentExtension(fakePi);
				const sessionStart = handlers.get("session_start")?.[0];
				assert.ok(sessionStart);
				assert.throws(
					() => sessionStart({ type: "session_start" }, {}),
					/is missing its JSON string value/,
				);
			},
		);

		// 3. Invalid JSON must throw on session_start.
		handlers.clear();
		flagValues.clear();
		await withArgv(
			["node", "pi", `--${SESSION_MODEL_SETTINGS_FLAG}`, "{not-json"],
			async () => {
				registerSubagentExtension(fakePi);
				flagValues.set(SESSION_MODEL_SETTINGS_FLAG, "{not-json");
				const sessionStart = handlers.get("session_start")?.[0];
				assert.ok(sessionStart);
				assert.throws(
					() => sessionStart({ type: "session_start" }, {}),
					/Invalid session model settings|JSON/i,
				);
			},
		);
	});
});

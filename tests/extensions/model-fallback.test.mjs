import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const src = readFileSync(new URL("../../extensions/model-fallback.ts", import.meta.url), "utf8");
const mod = await import(
	`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(src, { mode: "strip" })).toString("base64")}`
);

test("maps model_error to ordered fallbackModels from settings and returns undefined when unconfigured", async () => {
	const handlers = new Map();
	mod.registerModelFallback(
		{ on: (name, fn) => handlers.set(name, fn) },
		{
			readFallbacks: () => ({ "anthropic/claude-opus-4": ["openrouter/claude-sonnet-4", "openai/gpt-5"] }),
		},
	);
	assert.ok(handlers.has("model_error"));
	const res = await handlers.get("model_error")(
		{
			type: "model_error",
			model: { provider: "anthropic", id: "claude-opus-4" },
			error: new Error("HTTP 451"),
			reason: "content-policy-refusal",
			visited: new Set(["anthropic/claude-opus-4"]),
		},
		{ cwd: process.cwd() },
	);
	assert.deepEqual(res, { fallbackModels: ["openrouter/claude-sonnet-4", "openai/gpt-5"] });

	const none = await handlers.get("model_error")(
		{
			type: "model_error",
			model: { provider: "openai", id: "gpt-5" },
			error: new Error("HTTP 451"),
			reason: "content-policy-refusal",
			visited: new Set(["openai/gpt-5"]),
		},
		{ cwd: process.cwd() },
	);
	assert.equal(none, undefined);
});

test("skips candidates already present in visited and trims whitespace", async () => {
	const handlers = new Map();
	mod.registerModelFallback(
		{ on: (name, fn) => handlers.set(name, fn) },
		{
			readFallbacks: () => ({
				"anthropic/claude-opus-4": ["  openrouter/claude-sonnet-4  ", "openai/gpt-5", ""],
			}),
		},
	);
	const res = await handlers.get("model_error")(
		{
			type: "model_error",
			model: { provider: "anthropic", id: "claude-opus-4" },
			error: new Error("HTTP 451"),
			reason: "content-policy-refusal",
			visited: new Set(["anthropic/claude-opus-4", "openrouter/claude-sonnet-4"]),
		},
		{ cwd: process.cwd() },
	);
	assert.deepEqual(res, { fallbackModels: ["openai/gpt-5"] });

	const allVisited = await handlers.get("model_error")(
		{
			type: "model_error",
			model: { provider: "anthropic", id: "claude-opus-4" },
			error: new Error("HTTP 451"),
			reason: "content-policy-refusal",
			visited: new Set(["anthropic/claude-opus-4", "openrouter/claude-sonnet-4", "openai/gpt-5"]),
		},
		{ cwd: process.cwd() },
	);
	assert.equal(allVisited, undefined);
});

test("reads global and project settings.json modelFallbacks asynchronously without schema migration", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-model-fallback-ext-"));
	try {
		const agentDir = join(root, "agent");
		const projectDir = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(projectDir, ".pi"), { recursive: true });
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				modelFallbacks: {
					"anthropic/claude-opus-4": ["openrouter/claude-sonnet-4"],
					"openai/gpt-5": ["anthropic/claude-sonnet-4"],
				},
			}),
		);
		writeFileSync(
			join(projectDir, ".pi", "settings.json"),
			JSON.stringify({
				modelFallbacks: {
					"anthropic/claude-opus-4": ["google/gemini-2.5-pro"],
				},
			}),
		);
		const handlers = new Map();
		mod.registerModelFallback(
			{ on: (name, fn) => handlers.set(name, fn) },
			{ agentDir },
		);
		const projectOverride = await handlers.get("model_error")(
			{
				type: "model_error",
				model: { provider: "anthropic", id: "claude-opus-4" },
				error: new Error("HTTP 451"),
				reason: "content-policy-refusal",
				visited: new Set(["anthropic/claude-opus-4"]),
			},
			{ cwd: projectDir },
		);
		assert.deepEqual(projectOverride, { fallbackModels: ["google/gemini-2.5-pro"] });

		const globalKept = await handlers.get("model_error")(
			{
				type: "model_error",
				model: { provider: "openai", id: "gpt-5" },
				error: new Error("HTTP 503"),
				reason: "retries-exhausted",
				visited: new Set(["openai/gpt-5"]),
			},
			{ cwd: projectDir },
		);
		assert.deepEqual(globalKept, { fallbackModels: ["anthropic/claude-sonnet-4"] });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

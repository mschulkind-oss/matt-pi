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
			{ cwd: projectDir, isProjectTrusted: () => true },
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
			{ cwd: projectDir, isProjectTrusted: () => true },
		);
		assert.deepEqual(globalKept, { fallbackModels: ["anthropic/claude-sonnet-4"] });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("default export registers a model_error handler on pi", () => {
	const handlers = new Map();
	mod.default({ on: (name, fn) => handlers.set(name, fn) });
	assert.ok(handlers.has("model_error"));
});

test("missing settings, malformed JSON, and non-object modelFallbacks return undefined", async () => {
	const dir = mkdtempSync(join(tmpdir(), "model-fallback-"));
	try {
		const event = {
			type: "model_error",
			model: { provider: "anthropic", id: "claude-opus-4" },
			error: new Error("HTTP 451"),
			reason: "content-policy-refusal",
			visited: new Set(),
		};
		const run = async (agentDir, cwd) => {
			const handlers = new Map();
			mod.registerModelFallback({ on: (name, fn) => handlers.set(name, fn) }, { agentDir });
			return handlers.get("model_error")(event, { cwd });
		};
		assert.equal(await run(join(dir, "missing"), join(dir, "missing")), undefined);

		const malformed = join(dir, "malformed");
		mkdirSync(malformed);
		writeFileSync(join(malformed, "settings.json"), "{not json");
		assert.equal(await run(malformed, malformed), undefined);

		const nonObject = join(dir, "nonobject");
		mkdirSync(nonObject);
		writeFileSync(join(nonObject, "settings.json"), JSON.stringify({ modelFallbacks: ["x"] }));
		assert.equal(await run(nonObject, nonObject), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("non-array or empty modelFallbacks entries return undefined", async () => {
	const handlers = new Map();
	mod.registerModelFallback(
		{ on: (name, fn) => handlers.set(name, fn) },
		{
			readFallbacks: () => ({ "anthropic/a": "openai/gpt-5", "anthropic/b": [] }),
		},
	);
	const base = { type: "model_error", error: new Error("x"), reason: "retries-exhausted", visited: new Set() };
	assert.equal(
		await handlers.get("model_error")({ ...base, model: { provider: "anthropic", id: "a" } }, { cwd: process.cwd() }),
		undefined,
	);
	assert.equal(
		await handlers.get("model_error")({ ...base, model: { provider: "anthropic", id: "b" } }, { cwd: process.cwd() }),
		undefined,
	);
});

test("non-string entries inside a fallback list are filtered out", async () => {
	const handlers = new Map();
	mod.registerModelFallback(
		{ on: (name, fn) => handlers.set(name, fn) },
		{
			readFallbacks: () => ({ "anthropic/a": [42, null, "openai/gpt-5", { id: "x" }] }),
		},
	);
	const res = await handlers.get("model_error")(
		{
			type: "model_error",
			model: { provider: "anthropic", id: "a" },
			error: new Error("x"),
			reason: "retries-exhausted",
			visited: new Set(),
		},
		{ cwd: process.cwd() },
	);
	assert.deepEqual(res, { fallbackModels: ["openai/gpt-5"] });
});

test("project .pi/settings.json modelFallbacks are ignored unless ctx.isProjectTrusted() returns true", async () => {
	const dir = mkdtempSync(join(tmpdir(), "model-fallback-trust-"));
	try {
		const agentDir = join(dir, "agent");
		const cwd = join(dir, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ modelFallbacks: { "anthropic/a": ["openai/global"] } }));
		writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ modelFallbacks: { "anthropic/a": ["openai/project"] } }));

		const handlers = new Map();
		mod.registerModelFallback({ on: (name, fn) => handlers.set(name, fn) }, { agentDir });
		const event = {
			type: "model_error",
			model: { provider: "anthropic", id: "a" },
			error: new Error("x"),
			reason: "retries-exhausted",
			visited: new Set(),
		};

		// Untrusted (no method or returns false) uses global only
		assert.deepEqual(await handlers.get("model_error")(event, { cwd }), { fallbackModels: ["openai/global"] });
		assert.deepEqual(
			await handlers.get("model_error")(event, { cwd, isProjectTrusted: () => false }),
			{ fallbackModels: ["openai/global"] },
		);
		// Trusted uses project override
		assert.deepEqual(
			await handlers.get("model_error")(event, { cwd, isProjectTrusted: () => true }),
			{ fallbackModels: ["openai/project"] },
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

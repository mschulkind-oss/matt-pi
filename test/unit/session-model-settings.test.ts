import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { applyRuntimeAgentSettings, discoverAgentSnapshot, discoverAgents } from "../../src/agents/agents.ts";
import { clearRuntimeAgentsForPi, mergeRuntimeAgents } from "../../src/agents/runtime-agent-registry.ts";
import { checkModelScope, resolveModelScopesForAgent } from "../../src/runs/shared/model-scope.ts";
import { registerAgent } from "../../src/api/agents.ts";
import { decodeSessionModelSettingsJSON, SESSION_MODEL_SETTINGS_MAX_BYTES, validateSessionModelSettings } from "../../src/shared/session-model-settings.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

let tempRoot = "";
let home = "";
let cwd = "";
const previousEnv = new Map<string, string | undefined>();
const managedEnv = ["HOME", "USERPROFILE", "PI_CODING_AGENT_DIR", "PI_SUBAGENT_EXTRA_AGENT_DIRS", "PI_OFFLINE"];

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Fixture inputs intentionally preserve malformed shapes for decoder tests.
function writeJson(filePath: string, value: unknown): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf8");
}

function writeWorker(filePath: string, name = "fixture-worker"): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, `---\nname: ${name}\ndescription: offline fixture\n---\nReturn evidence.\n`, "utf8");
}

const fixtureSettings = {
	subagents: {
		defaultProvider: "openrouter",
		defaultModel: "openrouter/old",
		agentOverrides: {
			"fixture-worker": { model: "openrouter/old-role", defaultProvider: "openrouter", tools: ["read"] },
		},
		agentOverridesByProvider: {
			"openrouter": { "fixture-worker": { model: "openrouter/old-provider-role", defaultProvider: "openrouter" } },
		},
		modelScope: { enforce: true, strict: true, allow: ["openrouter/*"], agents: { "fixture-worker": { enforce: true, strict: true, allow: ["openrouter/*"] } } },
	},
};

const sessionSettings = {
	version: 1 as const,
	defaultProvider: "openai-codex",
	defaultModel: "openai-codex/new",
	roles: { "fixture-worker": "openai-codex/role" },
	modelScope: {
		enforce: true,
		strict: true,
		allow: ["openai-codex/*"],
		agents: { "fixture-worker": { enforce: true, strict: true, allow: ["openai-codex/role"] } },
	},
};

describe("session-local model settings discovery", () => {
	beforeEach(() => {
		tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "session-model-settings-"));
		home = path.join(tempRoot, "home");
		cwd = path.join(tempRoot, "workspace");
		for (const name of managedEnv) previousEnv.set(name, process.env[name]);
		process.env.HOME = home;
		process.env.USERPROFILE = home;
		process.env.PI_CODING_AGENT_DIR = path.join(home, ".pi", "agent");
		process.env.PI_OFFLINE = "true";
		delete process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS;
		fs.mkdirSync(cwd, { recursive: true });
		writeWorker(path.join(home, ".pi", "agent", "agents", "fixture-worker.md"));
		writeWorker(path.join(home, ".pi", "agent", "agents", "fixture-default.md"), "fixture-default");
		writeJson(path.join(home, ".pi", "agent", "settings.json"), fixtureSettings);
		writeJson(path.join(cwd, ".pi", "settings.json"), { subagents: { defaultModel: "openrouter/project-stale", agentOverrides: { "fixture-default": { disabled: true } } } });
	});

	afterEach(() => {
		for (const [name, value] of previousEnv) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		previousEnv.clear();
		fs.rmSync(tempRoot, { recursive: true, force: true });
	});

	it("discoverAgents replaces saved model policy fields without writing settings", () => {
		const settingsPath = path.join(home, ".pi", "agent", "settings.json");
		const projectSettingsPath = path.join(cwd, ".pi", "settings.json");
		const before = fs.readFileSync(settingsPath, "utf8");
		const projectBefore = fs.readFileSync(projectSettingsPath, "utf8");
		const result = discoverAgents(cwd, "user", "openai-codex", {
			globalNpmRoot: null,
			projectTrusted: false,
			modelSettings: sessionSettings,
		});
		const worker = result.agents.find((agent) => agent.name === "fixture-worker");
		assert.equal(worker?.model, "openai-codex/role");
		assert.equal(worker?.modelSource?.type, "session.modelSettings");
		assert.equal(worker?.modelSource?.role, "fixture-worker");
		assert.deepEqual(worker?.tools, ["read"]);
		const defaulted = result.agents.find((agent) => agent.name === "fixture-default");
		assert.equal(defaulted?.model, "openai-codex/new");
		assert.equal(defaulted?.modelSource?.type, "session.modelSettings");
		assert.deepEqual(JSON.parse(JSON.stringify(result.modelScope)), sessionSettings.modelScope);
		const scopes = resolveModelScopesForAgent(result.modelScope, "fixture-worker", undefined);
		assert.equal(scopes.length, 2);
		assert.equal(checkModelScope("openai-codex/role", scopes[0], "inherited"), undefined);
		assert.equal(checkModelScope("openai-codex/role", scopes[1], "inherited"), undefined);
		assert.equal(checkModelScope("openai-codex/not-role", scopes[0], "inherited"), undefined);
		assert.equal(checkModelScope("openai-codex/not-role", scopes[1], "inherited")?.severity, "error");
		assert.equal(fs.readFileSync(settingsPath, "utf8"), before);
		assert.equal(fs.readFileSync(projectSettingsPath, "utf8"), projectBefore);
		const untrusted = discoverAgentSnapshot(cwd, "both", "openai-codex", { includeChains: false, globalNpmRoot: null, projectTrusted: false, modelSettings: sessionSettings });
		assert.equal(untrusted.effective.agents.find((agent) => agent.name === "fixture-default")?.model, "openai-codex/new");
		assert.equal(untrusted.effective.agents.find((agent) => agent.name === "fixture-default")?.disabled, undefined);
		assert.equal(fs.readFileSync(projectSettingsPath, "utf8"), projectBefore);
		const absent = discoverAgents(cwd, "user", "openrouter", { globalNpmRoot: null });
		assert.equal(absent.agents.find((agent) => agent.name === "fixture-worker")?.model, "openrouter/old-provider-role");
	});

	it("applies one immutable policy in cached, uncached, all-source and runtime discovery", async () => {
		const mutableInput = {
			version: 1 as const,
			defaultProvider: "openai-codex",
			defaultModel: "openai-codex/new",
			roles: { "fixture-worker": "openai-codex/role" },
			modelScope: { enforce: true as const, strict: true as const, allow: ["openai-codex/*"], agents: { "fixture-worker": { enforce: true as const, strict: true as const, allow: ["openai-codex/role"] } } },
		};
		const immutable = validateSessionModelSettings(mutableInput);
		mutableInput.roles["fixture-worker"] = "openai-codex/mutated";
		mutableInput.modelScope.allow[0] = "openai-codex/mutated";
		assert.equal(immutable.roles["fixture-worker"], "openai-codex/role");
		assert.deepEqual(immutable.modelScope.allow, ["openai-codex/*"]);
		assert.equal(Object.isFrozen(immutable), true);
		assert.equal(Object.isFrozen(immutable.roles), true);
		const first = immutable;
		const second = validateSessionModelSettings({
			...sessionSettings,
			roles: { "fixture-worker": "openai-codex/other-role" },
			modelScope: { ...sessionSettings.modelScope, allow: ["openai-codex/other-role"], agents: { "fixture-worker": { enforce: true, strict: true, allow: ["openai-codex/other-role"] } } },
		});
		const [cachedFirst, cachedSecond] = await Promise.all([
			Promise.resolve().then(() => discoverAgents(cwd, "both", "openai-codex", { globalNpmRoot: null, modelSettings: first })),
			Promise.resolve().then(() => discoverAgents(cwd, "both", "openai-codex", { globalNpmRoot: null, modelSettings: second })),
		]);
		assert.equal(cachedFirst.agents.find((agent) => agent.name === "fixture-worker")?.model, "openai-codex/role");
		assert.equal(cachedSecond.agents.find((agent) => agent.name === "fixture-worker")?.model, "openai-codex/other-role");
		assert.deepEqual(cachedFirst.modelScope?.allow, ["openai-codex/*"]);
		assert.deepEqual(cachedSecond.modelScope?.allow, ["openai-codex/other-role"]);
		const snapshot = discoverAgentSnapshot(cwd, "both", "openai-codex", { includeChains: false, globalNpmRoot: null, modelSettings: first });
		assert.equal(snapshot.all.user.find((agent) => agent.name === "fixture-worker")?.model, "openai-codex/role");

		const runtimeSettings = validateSessionModelSettings({
			...sessionSettings,
			roles: { ...sessionSettings.roles, "fixture-runtime": "openai-codex/runtime-role" },
			modelScope: { ...sessionSettings.modelScope, allow: ["openai-codex/*"], agents: {
				...sessionSettings.modelScope.agents,
				"fixture-runtime": { enforce: true, strict: true, allow: ["openai-codex/runtime-role"] },
			} },
		});
		/* oxlint-disable anti-slop/no-chained-type-assertions -- This test deliberately supplies the smallest fake API to registerAgent. */
		/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- The fake API implements the two registration calls exercised below. */
		const pi = { on() {}, registerTool() {} } as unknown as ExtensionAPI;
		/* oxlint-enable anti-slop/no-chained-type-assertions */
		/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */
		const registration = registerAgent({ pi, name: "fixture-runtime", definition: { description: "Runtime fixture", systemPrompt: "Runtime.", model: "openrouter/runtime-old" } });
		try {
			const discovered = discoverAgents(cwd, "user", "openai-codex", { globalNpmRoot: null, modelSettings: runtimeSettings });
			const merged = mergeRuntimeAgents(pi, discovered, discovered.agents, {
				cwd, scope: "user", preferredModelProvider: "openai-codex", modelSettings: runtimeSettings,
			});
			const runtime = merged.agents.find((agent) => agent.name === "fixture-runtime");
			assert.equal(runtime?.model, "openai-codex/runtime-role");
		} finally {
			registration.dispose();
			clearRuntimeAgentsForPi(pi);
		}
	});

	it("clears saved defaults and role pins while preserving unrelated override fields", () => {
		const settingsPath = path.join(home, ".pi", "agent", "settings.json");
		const before = fs.readFileSync(settingsPath, "utf8");
		const clear = validateSessionModelSettings({
			version: 1, defaultProvider: null, defaultModel: null, roles: {},
			modelScope: { enforce: true, strict: true, allow: ["openai-codex/*"], agents: {} },
		});
		const result = discoverAgents(cwd, "user", "openrouter", { globalNpmRoot: null, modelSettings: clear });
		const worker = result.agents.find((agent) => agent.name === "fixture-worker");
		assert.equal(worker?.model, undefined);
		assert.equal(worker?.modelProvider, undefined);
		assert.equal(result.agents.find((agent) => agent.name === "fixture-default")?.model, undefined);
		assert.deepEqual(worker?.tools, ["read"]);
		assert.deepEqual(result.modelScope?.allow, ["openai-codex/*"]);
		assert.equal(fs.readFileSync(settingsPath, "utf8"), before);
		const absent = discoverAgents(cwd, "user", "openrouter", { globalNpmRoot: null });
		assert.equal(absent.agents.find((agent) => agent.name === "fixture-worker")?.model, "openrouter/old-provider-role");
		assert.equal(absent.agents.find((agent) => agent.name === "fixture-default")?.model, "openrouter/old");
	});

	it("does not treat inherited role names as session pins", () => {
		for (const name of ["toString", "constructor", "hasOwnProperty"]) writeWorker(path.join(home, ".pi", "agent", "agents", `${name}.md`), name);
		const settings = validateSessionModelSettings(sessionSettings);
		assert.equal(Object.getPrototypeOf(settings.roles), null);
		const result = discoverAgents(cwd, "user", "openai-codex", { globalNpmRoot: null, modelSettings: settings });
		for (const name of ["toString", "constructor", "hasOwnProperty"]) {
			const agent = result.agents.find((candidate) => candidate.name === name);
			assert.equal(agent?.model, "openai-codex/new", name);
			assert.equal(agent?.modelSource?.type, "session.modelSettings", name);
			assert.equal(resolveModelScopesForAgent(result.modelScope, name, undefined).length, 1, name);
		}
		const runtime = applyRuntimeAgentSettings(result.agents, {
			cwd,
			scope: "user",
			preferredModelProvider: "openai-codex",
			modelSettings: settings,
		});
		assert.equal(runtime.find((agent) => agent.name === "toString")?.model, "openai-codex/new");
	});

	it("rejects accessors and proxies without executing input code", () => {
		/* oxlint-disable anti-slop/no-unknown-returns -- Each case intentionally constructs arbitrary hostile input for the public validator. */
		/* oxlint-disable anti-slop/no-reflect-get -- Trap counters preserve ordinary proxy property-read semantics. */
		const withTraps = <T extends object>(target: T, calls: { value: number }): T => new Proxy(target, {
			get(inner, key, receiver) { calls.value++; return Reflect.get(inner, key, receiver); },
			getPrototypeOf(inner) { calls.value++; return Reflect.getPrototypeOf(inner); },
			ownKeys(inner) { calls.value++; return Reflect.ownKeys(inner); },
			getOwnPropertyDescriptor(inner, key) { calls.value++; return Reflect.getOwnPropertyDescriptor(inner, key); },
		});
		const cases: Array<[string, (calls: { value: number }) => unknown]> = [
			["top-level accessor", (calls) => {
				const value = { ...sessionSettings };
				Object.defineProperty(value, "defaultProvider", { enumerable: true, get() { calls.value++; return "openai-codex"; } });
				return value;
			}],
			["role accessor", (calls) => ({ ...sessionSettings, roles: Object.defineProperty({}, "fixture-worker", { enumerable: true, get() { calls.value++; return "openai-codex/role"; } }) })],
			["role rule accessor", (calls) => ({ ...sessionSettings, modelScope: { ...sessionSettings.modelScope, agents: Object.defineProperty({}, "fixture-worker", { enumerable: true, get() { calls.value++; return { enforce: true, strict: true, allow: ["openai-codex/role"] }; } }) } })],
			["role rule proxy", (calls) => ({ ...sessionSettings, modelScope: { ...sessionSettings.modelScope, agents: { "fixture-worker": withTraps(sessionSettings.modelScope.agents["fixture-worker"], calls) } } })],
			["allow accessor", (calls) => {
				const allow = ["openai-codex/*"];
				Object.defineProperty(allow, "0", { enumerable: true, configurable: true, get() { calls.value++; return "openai-codex/*"; } });
				return { ...sessionSettings, modelScope: { ...sessionSettings.modelScope, allow } };
			}],
			["top-level proxy", (calls) => withTraps(sessionSettings, calls)],
			["nested role proxy", (calls) => ({ ...sessionSettings, roles: withTraps(sessionSettings.roles, calls) })],
			["allow proxy", (calls) => ({ ...sessionSettings, modelScope: { ...sessionSettings.modelScope, allow: withTraps(sessionSettings.modelScope.allow, calls) } })],
		];
		for (const [name, makeInput] of cases) {
			const calls = { value: 0 };
			assert.throws(() => validateSessionModelSettings(makeInput(calls)), /Invalid session model settings/u, name);
			assert.equal(calls.value, 0, name);
		}
		/* oxlint-enable anti-slop/no-unknown-returns */
		/* oxlint-enable anti-slop/no-reflect-get */
	});

	it("applies the same UTF-8 byte bound to typed and JSON input", () => {
		const oversized = {
			...sessionSettings,
			roles: {},
			modelScope: { ...sessionSettings.modelScope, agents: {}, allow: Array.from({ length: 256 }, (_, index) => `openai-codex/model-${index}-${"x".repeat(400)}`) },
		};
		assert.ok(Buffer.byteLength(JSON.stringify(oversized), "utf8") > SESSION_MODEL_SETTINGS_MAX_BYTES);
		assert.throws(() => validateSessionModelSettings(oversized), /payload exceeds/u);
		assert.throws(() => decodeSessionModelSettingsJSON(JSON.stringify(oversized)), /payload exceeds/u);

		const boundary = {
			...sessionSettings,
			roles: {},
			modelScope: { ...sessionSettings.modelScope, agents: {}, allow: ["openai-codex/é"] },
		};
		let index = 1;
		while (true) {
			const prefix = `openai-codex/model-${index}-`;
			boundary.modelScope.allow.push(`${prefix}${"x".repeat(512 - prefix.length)}`);
			if (Buffer.byteLength(JSON.stringify(boundary), "utf8") > SESSION_MODEL_SETTINGS_MAX_BYTES) break;
			index++;
		}
		for (let item = boundary.modelScope.allow.length - 1; item >= 1; item--) {
			while (Buffer.byteLength(JSON.stringify(boundary), "utf8") > SESSION_MODEL_SETTINGS_MAX_BYTES && boundary.modelScope.allow[item]!.length > `openai-codex/model-${item}-`.length + 1) {
				boundary.modelScope.allow[item] = boundary.modelScope.allow[item]!.slice(0, -1);
			}
		}
		assert.equal(Buffer.byteLength(JSON.stringify(boundary), "utf8"), SESSION_MODEL_SETTINGS_MAX_BYTES);
		assert.equal(validateSessionModelSettings(boundary).modelScope.allow.length, boundary.modelScope.allow.length);
		assert.equal(decodeSessionModelSettingsJSON(JSON.stringify(boundary)).modelScope.allow.length, boundary.modelScope.allow.length);
	});

	it("rejects malformed, duplicate, unsafe and oversized policy payloads", () => {
		const encoded = JSON.stringify(sessionSettings);
		/* oxlint-disable anti-slop/no-unknown-returns -- This test intentionally feeds malformed values into the public decoder. */
		const invalidInputs: Array<[string, () => unknown]> = [
			["unknown field", () => validateSessionModelSettings({ ...sessionSettings, extra: true })],
			["version", () => validateSessionModelSettings({ ...sessionSettings, version: 2 })],
			["required global enforcement", () => validateSessionModelSettings({ ...sessionSettings, modelScope: { ...sessionSettings.modelScope, enforce: false } })],
			["empty global allow", () => validateSessionModelSettings({ ...sessionSettings, modelScope: { ...sessionSettings.modelScope, allow: [] } })],
			["empty input object", () => validateSessionModelSettings(null)],
			["empty JSON input", () => decodeSessionModelSettingsJSON("")],
			["role allow", () => validateSessionModelSettings({ ...sessionSettings, modelScope: { ...sessionSettings.modelScope, agents: {} } })],
			["unsafe typed accessor", () => {
				const value = { ...sessionSettings };
				Object.defineProperty(value, "defaultProvider", { get: () => "openai-codex", enumerable: true });
				return validateSessionModelSettings(value);
			}],
			["prototype key", () => {
				const roles = Object.create(null);
				Object.defineProperty(roles, "__proto__", { value: "openai-codex/unsafe", enumerable: true });
				return validateSessionModelSettings({ ...sessionSettings, roles });
			}],
			["payload bytes", () => decodeSessionModelSettingsJSON(`${encoded}${" ".repeat(16 * 1024)}`)],
			["JSON depth", () => decodeSessionModelSettingsJSON(JSON.stringify({ ...sessionSettings, nested: [[[[[[[0]]]]]]] }))],
			["string length", () => validateSessionModelSettings({ ...sessionSettings, defaultModel: `openai-codex/${"x".repeat(513)}` })],
			["duplicate JSON key", () => decodeSessionModelSettingsJSON(encoded.replace('"version":1', '"version":1,"version":1'))],
			["duplicate role key", () => decodeSessionModelSettingsJSON(encoded.replace('"roles":{"fixture-worker":"openai-codex/role"}', '"roles":{"fixture-worker":"openai-codex/role","fixture-worker":"openai-codex/other"}'))],
			["duplicate allow entry", () => validateSessionModelSettings({ ...sessionSettings, modelScope: { ...sessionSettings.modelScope, allow: ["openai-codex/*", "openai-codex/*"] } })],
			["prototype JSON key", () => decodeSessionModelSettingsJSON(encoded.replace('"roles":{"fixture-worker"', '"roles":{"__proto__":"openai-codex/unsafe","fixture-worker"'))],
			["too many roles", () => validateSessionModelSettings({
				...sessionSettings,
				roles: Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`role${index}`, `openai-codex/model-${index}`])),
			})],
			["too many allow entries", () => validateSessionModelSettings({
				...sessionSettings,
				modelScope: { ...sessionSettings.modelScope, allow: Array.from({ length: 257 }, (_, index) => `openai-codex/model-${index}`), agents: {} },
			})],
		];
		for (const [name, run] of invalidInputs) assert.throws(run, /Invalid session model settings/u, name);
		/* oxlint-enable anti-slop/no-unknown-returns */
	});

	it("accepts the yolo-derived raw subagents launch shape", () => {
		// Modelled on the derived `subagents` object yolo's launch_computed feeds to
		// --subagents-model-settings: no version/roles, provider model pins nested
		// under agentOverridesByProvider, thinking levels with no V1 counterpart.
		const raw = {
			agentOverrides: {
				delegate: { inheritSkills: true },
				oracle: { inheritSkills: true },
				reviewer: { inheritSkills: true, thinking: "medium" },
				scout: { inheritSkills: true, thinking: "minimal" },
				worker: { inheritSkills: true, thinking: "medium" },
			},
			agentOverridesByProvider: {
				meta: {
					delegate: { model: "meta/muse-spark-1.3-contributor" },
					"evidence-auditor": { model: "meta/muse-spark-1.3-contributor" },
					oracle: { model: "meta/muse-spark-1.3-contributor" },
					researcher: { model: "meta/muse-spark-1.3-contributor" },
					reviewer: { model: "meta/muse-spark-1.3-contributor" },
					scout: { model: "meta/muse-spark-1.3-contributor" },
					worker: { model: "meta/muse-spark-1.3-contributor" },
				},
			},
			defaultModel: "meta/muse-wonder-1.0-contributor",
			defaultProvider: "meta",
			defaultThinking: "low",
			maxThinking: "high",
			modelScope: { allow: ["meta/*"], enforce: true, strict: true },
		};
		for (const settings of [validateSessionModelSettings(raw), decodeSessionModelSettingsJSON(JSON.stringify(raw))]) {
			assert.equal(settings.version, 1);
			assert.equal(settings.defaultProvider, "meta");
			assert.equal(settings.defaultModel, "meta/muse-wonder-1.0-contributor");
			assert.deepEqual({ ...settings.roles }, {
				delegate: "meta/muse-spark-1.3-contributor",
				oracle: "meta/muse-spark-1.3-contributor",
				reviewer: "meta/muse-spark-1.3-contributor",
				scout: "meta/muse-spark-1.3-contributor",
				worker: "meta/muse-spark-1.3-contributor",
				"evidence-auditor": "meta/muse-spark-1.3-contributor",
				researcher: "meta/muse-spark-1.3-contributor",
			});
			assert.deepEqual(settings.modelScope.allow, ["meta/*"]);
			for (const role of Object.keys(settings.roles)) {
			assert.deepEqual(settings.modelScope.agents[role], { enforce: true, strict: true, allow: ["meta/*"] }, role);
			}
			assert.equal(Object.hasOwn(settings, "defaultThinking"), false);
			assert.equal(Object.hasOwn(settings, "maxThinking"), false);
		}
	});

	it("accepts the minimal host-launch shape with no marker keys", () => {
		// What `yolo host -p <profile> -- pi` puts on --subagents-model-settings:
		// the derived defaults plus modelScope only — no version, no agentOverrides,
		// none of the marker keys. It is still the raw shape and must translate.
		const raw = {
			defaultModel: "openrouter/deepseek/deepseek-v4.1-flash-1017:floor",
			defaultProvider: "openrouter",
			modelScope: { allow: ["openrouter/*"], enforce: true, strict: true },
		};
		for (const settings of [validateSessionModelSettings(raw), decodeSessionModelSettingsJSON(JSON.stringify(raw))]) {
			assert.equal(settings.version, 1);
			assert.equal(settings.defaultProvider, "openrouter");
			assert.equal(settings.defaultModel, "openrouter/deepseek/deepseek-v4.1-flash-1017:floor");
			assert.deepEqual({ ...settings.roles }, {});
			assert.deepEqual(settings.modelScope.allow, ["openrouter/*"]);
		}
	});

	it("merges raw role pins like the runtime provider selection", () => {
		const raw = {
			defaultProvider: "aaa",
			defaultModel: "aaa/default",
			agentOverrides: {
				kept: { model: "aaa/base", thinking: "high" },
				unpinned: { model: "aaa/base-unpinned" },
				skillsonly: { inheritSkills: true },
			},
			agentOverridesByProvider: {
				aaa: {
					kept: { model: "aaa/provider" },
					unpinned: { model: false },
				},
				bbb: {
					other: { model: "bbb/other" },
				},
			},
			modelScope: { enforce: true, strict: true, allow: ["aaa/*"] },
		};
		const settings = validateSessionModelSettings(raw);
		// Provider section wins per agent; provider `model: false` unpins even when
		// the base names a model; other providers and model-less entries pin nothing.
		assert.deepEqual({ ...settings.roles }, { kept: "aaa/provider" });
		assert.deepEqual(Object.keys(settings.modelScope.agents), ["kept"]);
	});

	it("still rejects a wrong version and a missing defaultModel", () => {
		assert.throws(() => validateSessionModelSettings({ ...sessionSettings, version: 2 }), /Invalid session model settings/u);
		const { defaultModel: _dropped, ...withoutDefault } = sessionSettings;
		assert.throws(() => validateSessionModelSettings(withoutDefault), /'defaultModel': field is required/u);
	});
});

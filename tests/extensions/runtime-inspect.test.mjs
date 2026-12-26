import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import * as inspector from "node:inspector";
import { stripTypeScriptTypes } from "node:module";
import { basename, join } from "node:path";
import test from "node:test";

const src = readFileSync(new URL("../../extensions/runtime-inspect.ts", import.meta.url), "utf8");
const mod = await import(
	`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(src, { mode: "strip" })).toString("base64")}`
);

function buildModel(overrides = {}) {
	return {
		id: "claude-sonnet-4-5@200k",
		name: "Claude Sonnet 4.5 (200k)",
		wireId: "claude-sonnet-4-5-20250929",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		input: ["text", "image"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		reasoning: true,
		thinkingLevelMap: { minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null },
		contextWindow: 200_000,
		workingContextWindow: 160_000,
		maxTokens: 64_000,
		...overrides,
	};
}

function fieldValue(text, label) {
	const line = text.split("\n").find((candidate) => candidate.trimStart().startsWith(`${label}:`));
	return line
		?.trimStart()
		.slice(label.length + 1)
		.trim();
}

test("getModelInfo reports the registry facts behind the selected model", () => {
	const info = mod.getModelInfo(buildModel());

	assert.deepEqual(info, {
		id: "claude-sonnet-4-5@200k",
		name: "Claude Sonnet 4.5 (200k)",
		wireId: "claude-sonnet-4-5-20250929",
		provider: "anthropic",
		api: "anthropic-messages",
		baseUrl: "https://api.anthropic.com",
		contextWindow: 200_000,
		workingContextWindow: 160_000,
		maxTokens: 64_000,
		reasoning: true,
		thinkingLevels: ["off", "low", "medium", "high"],
		input: ["text", "image"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		promptCache: undefined,
	});
});

test("formatModelInfo formats the raw id beside the alias and names the wire model", () => {
	const text = mod.formatModelInfo(mod.getModelInfo(buildModel()));

	assert.equal(fieldValue(text, "Alias"), "Claude Sonnet 4.5 (200k)");
	assert.equal(fieldValue(text, "Model id"), "claude-sonnet-4-5@200k");
	assert.equal(fieldValue(text, "Wire id"), "claude-sonnet-4-5-20250929");
	assert.equal(fieldValue(text, "Provider"), "anthropic");
	assert.equal(fieldValue(text, "API"), "anthropic-messages");
	assert.equal(fieldValue(text, "Context window"), "200,000 tokens");
	assert.equal(fieldValue(text, "Working window"), "160,000 tokens");
	assert.equal(fieldValue(text, "Max output"), "64,000 tokens");
	assert.equal(fieldValue(text, "Reasoning"), "yes");
	assert.equal(fieldValue(text, "Thinking levels"), "off, low, medium, high");
	assert.equal(fieldValue(text, "Input"), "text, image");
	assert.equal(fieldValue(text, "Cost (USD/1M tok)"), "input 3 · output 15 · cache read 0.3 · cache write 3.75");
	assert.equal(fieldValue(text, "Base URL"), "https://api.anthropic.com");
});

test("formatModelInfo produces byte-identical aligned output including promptCache", () => {
	const text = mod.formatModelInfo(
		mod.getModelInfo(buildModel({ promptCache: { short: 300, long: 1800 } })),
	);
	const expected = [
		"Alias:             Claude Sonnet 4.5 (200k)",
		"Model id:          claude-sonnet-4-5@200k",
		"Wire id:           claude-sonnet-4-5-20250929",
		"Provider:          anthropic",
		"API:               anthropic-messages",
		"Context window:    200,000 tokens",
		"Working window:    160,000 tokens",
		"Max output:        64,000 tokens",
		"Reasoning:         yes",
		"Thinking levels:   off, low, medium, high",
		"Input:             text, image",
		"Cost (USD/1M tok): input 3 · output 15 · cache read 0.3 · cache write 3.75",
		"Prompt cache TTL:  short 300s, long 1800s",
		"Base URL:          https://api.anthropic.com",
	].join("\n");
	assert.equal(text, expected);
});

test("formatModelInfo omits the wire id and working window a model does not carry", () => {
	const text = mod.formatModelInfo(
		mod.getModelInfo(buildModel({ wireId: undefined, workingContextWindow: undefined, reasoning: false })),
	);

	assert.ok(!text.includes("Wire id:"));
	assert.ok(!text.includes("Working window:"));
	assert.equal(fieldValue(text, "Reasoning"), "no");
	assert.equal(fieldValue(text, "Thinking levels"), "off");
});

test("registers single consolidated /info command and /info model formats wireId, workingContextWindow, and cost", async () => {
	const commands = new Map();
	const notices = [];
	mod.default({ registerCommand: (name, def) => commands.set(name, def) });
	assert.deepEqual([...commands.keys()], ["info"]);
	await commands.get("info").handler("model", {
		model: {
			id: "claude-sonnet-4",
			name: "Sonnet 4",
			wireId: "anthropic/claude-sonnet-4",
			provider: "openrouter",
			api: "openai-completions",
			baseUrl: "https://openrouter.ai/api/v1",
			contextWindow: 200000,
			workingContextWindow: 160000,
			maxTokens: 16384,
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		},
		ui: { notify: (msg, level) => notices.push({ msg, level }) },
	});
	assert.match(notices[0].msg, /Wire id:\s+anthropic\/claude-sonnet-4/);
	assert.match(notices[0].msg, /Working window:\s+160,000 tokens/);
	assert.equal(notices[0].level, "info");
});

test("reports when no model is selected on /info model", async () => {
	const commands = new Map();
	const notices = [];
	mod.default({ registerCommand: (name, def) => commands.set(name, def) });
	await commands.get("info").handler("model", {
		model: undefined,
		ui: { notify: (msg, level) => notices.push({ msg, level }) },
	});
	assert.deepEqual(notices, [{ msg: "No model is selected", level: "error" }]);
});

test("/info versions shows Pi core and pi-native-tui commits with local-time timestamps", async () => {
	const commands = new Map();
	const notices = [];
	const prevCommit = process.env.PI_NATIVE_TUI_COMMIT;
	const prevTime = process.env.PI_NATIVE_TUI_COMMIT_TIME;
	const prevDirty = process.env.PI_NATIVE_TUI_DIRTY;
	process.env.PI_NATIVE_TUI_COMMIT = "1234567890abcdef1234567890abcdef12345678";
	process.env.PI_NATIVE_TUI_COMMIT_TIME = "2026-12-22T12:34:56Z";
	process.env.PI_NATIVE_TUI_DIRTY = "false";
	try {
		mod.default({ registerCommand: (name, def) => commands.set(name, def) });
		await commands.get("info").handler("versions", {
			getRuntimeProvenance: () => ({
				schemaVersion: 1,
				build: {
					schemaVersion: 1,
					version: "1.11.0",
					forkCommit: "fedcba0987654321fedcba0987654321fedcba09",
					forkCommitTime: "2026-12-22T10:00:00Z",
					dirty: false,
					buildDigest: "digest123",
					digestScope: "compiled_workspace_inputs",
					origin: "build",
				},
				extensions: [],
			}),
			ui: { notify: (msg, level) => notices.push({ msg, level }) },
		});
		assert.equal(notices[0].level, "info");
		assert.match(notices[0].msg, /Pi core:\s+v1\.11\.0 \(build\)/);
		assert.match(notices[0].msg, /commit fedcba098765 \(clean\)/);
		assert.match(notices[0].msg, /pi-native-tui: commit 1234567890ab \(clean\)/);
		assert.equal(mod.formatLocalCommitTime("2026-12-22T12:34:56Z", "UTC"), "2026-12-22 12:34:56 UTC");
	} finally {
		if (prevCommit === undefined) delete process.env.PI_NATIVE_TUI_COMMIT;
		else process.env.PI_NATIVE_TUI_COMMIT = prevCommit;
		if (prevTime === undefined) delete process.env.PI_NATIVE_TUI_COMMIT_TIME;
		else process.env.PI_NATIVE_TUI_COMMIT_TIME = prevTime;
		if (prevDirty === undefined) delete process.env.PI_NATIVE_TUI_DIRTY;
		else process.env.PI_NATIVE_TUI_DIRTY = prevDirty;
	}
});

test("/info health reports provenance, unavailable health, and inspector status without sensitive URLs", async () => {
	const commands = new Map();
	const notices = [];
	const emitted = [];
	mod.default({
		registerCommand: (name, def) => commands.set(name, def),
		events: { emit: (ch, payload) => emitted.push({ ch, payload }), on: () => () => {} },
	});
	assert.ok(commands.has("info"));
	await commands.get("info").handler("health", {
		getRuntimeProvenance: () => ({
			schemaVersion: 1,
			build: {
				schemaVersion: 1,
				version: "unknown",
				forkCommit: null,
				dirty: null,
				buildDigest: null,
				digestScope: "compiled_workspace_inputs",
				origin: "source_unstamped",
			},
			extensions: [
				{
					name: "runtime-inspect.ts",
					path: "/ext/runtime-inspect.ts",
					version: "1.0.0",
					commit: "abc123",
					dirty: false,
					entryDigest: "deadbeef",
					origin: "entry_load_snapshot",
					uncertainty: "dependency_graph_not_attested",
				},
			],
		}),
		ui: { notify: (msg, level) => notices.push({ msg, level }) },
	});
	assert.equal(emitted.length, 1);
	assert.equal(emitted[0].ch, "runtime_inspect:health_query");
	assert.equal(notices.length, 1);
	assert.equal(notices[0].level, "info");
	const text = notices[0].msg;
	assert.match(text, /Running Pi: unknown \(source_unstamped\)/);
	assert.match(text, /runtime-inspect\.ts: version=1\.0\.0 commit=abc123 clean origin=entry_load_snapshot entryDigest=deadbeef uncertainty=dependency_graph_not_attested/);
	assert.match(text, /Transport: unavailable/);
	assert.match(text, /Observed recorder health: unavailable/);
	assert.match(text, /Core responsiveness: unavailable/);
	assert.match(text, /Observed responsiveness health: unavailable/);
	assert.match(text, /disabled_missing_authoritative_yolo_contract/);
	assert.doesNotMatch(text, /(?:ws|http):\/\//);
});

test("formatRuntimeInfo renders transport and responsiveness health when providers respond", async () => {
	const commands = new Map();
	const notices = [];
	mod.default({
		registerCommand: (name, def) => commands.set(name, def),
		events: {
			emit: (ch, query) => {
				if (ch === "runtime_inspect:health_query") {
					query.transport = {
						capabilityVersion: 1,
						enabled: true,
						coverage: "full",
						observedHealth: { dropped: 0 },
					};
					query.responsiveness = {
						capabilityVersion: 2,
						configured: true,
						live: true,
						reason: "enabled",
						persistence: "history",
						coverage: "full",
						health: { inputDispatches: 2, frames: 10 },
					};
				}
			},
			on: () => () => {},
		},
	});
	await commands.get("info").handler("health", {
		getRuntimeProvenance: () => ({
			schemaVersion: 1,
			build: {
				schemaVersion: 1,
				version: "1.10.0",
				forkCommit: "abcdef1234",
				dirty: false,
				buildDigest: "digest123",
				digestScope: "compiled_workspace_inputs",
				origin: "build",
			},
			extensions: [],
		}),
		ui: { notify: (msg, level) => notices.push({ msg, level }) },
	});
	const text = notices[0].msg;
	assert.match(text, /Running Pi: 1\.10\.0 \(build\)/);
	assert.match(text, /Transport: capability=1 enabled=true coverage=full/);
	assert.match(text, /Observed recorder health: \{"dropped":0\}/);
	assert.match(text, /Core responsiveness: capability=2 configured=true live=true reason=enabled persistence=history coverage=full/);
	assert.match(text, /Observed responsiveness health: \{"inputDispatches":2,"frames":10\}/);
});

function provenanceFixture(overrides = {}) {
	return {
		schemaVersion: 1,
		build: {
			version: "1.10.0",
			origin: "source_unstamped",
			forkCommit: null,
			dirty: null,
			buildDigest: null,
			digestScope: "none",
		},
		extensions: [],
		...overrides,
	};
}

test("getRuntimeInfo builds a snapshot with inspector facts matching the live inspector state", () => {
	const provenance = provenanceFixture();
	const before = inspector.url();
	const info = mod.getRuntimeInfo(provenance);
	assert.equal(inspector.url(), before);
	assert.equal(info.schemaVersion, 1);
	assert.equal(info.build, provenance.build);
	assert.equal(info.extensions, provenance.extensions);
	assert.equal(info.transport, undefined);
	assert.equal(info.responsiveness, undefined);
	assert.equal(info.inspector.automaticEnablement, "disabled_missing_authoritative_yolo_contract");
	if (before) {
		assert.equal(info.inspector.status, "active");
		assert.equal(info.inspector.origin, "existing_origin_unknown");
	} else {
		assert.equal(info.inspector.status, "disabled");
		assert.equal(info.inspector.origin, "not_started");
	}
});

test("formatRuntimeInfo is deterministic across repeated calls", () => {
	const info = mod.getRuntimeInfo(provenanceFixture());
	assert.equal(mod.formatRuntimeInfo(info), mod.formatRuntimeInfo(info));
});

test("formatRuntimeInfo renders dirty true, false, and null as dirty, clean, and unknown", () => {
	const render = (dirty) =>
		mod.formatRuntimeInfo(
			mod.getRuntimeInfo(
				provenanceFixture({
					build: { ...provenanceFixture().build, dirty },
					extensions: [],
				}),
			),
		);
	assert.match(render(true), /Fork commit at build: unknown; dirty/);
	assert.match(render(false), /Fork commit at build: unknown; clean/);
	assert.match(render(null), /Fork commit at build: unknown; unknown/);
});

test("formatRuntimeInfo renders null identity fields as unknown and null uncertainty as none", () => {
	const text = mod.formatRuntimeInfo(
		mod.getRuntimeInfo(
			provenanceFixture({
				extensions: [
					{
						name: "ext",
						path: "/tmp/ext.ts",
						version: null,
						commit: null,
						dirty: null,
						origin: "inline_unknown",
						entryDigest: null,
						uncertainty: null,
					},
				],
			}),
		),
	);
	assert.match(
		text,
		/ext: version=unknown commit=unknown unknown origin=inline_unknown entryDigest=unknown uncertainty=none/,
	);
	assert.match(text, /Build digest \(none\): unknown/);
	assert.match(text, /Fork commit at build: unknown/);
});

test("formatRuntimeInfo reports unavailable observed-health lines for partial health objects", () => {
	const text = mod.formatRuntimeInfo(
		mod.getRuntimeInfo(provenanceFixture(), {
			transport: { capabilityVersion: 2, enabled: true, coverage: "full" },
			responsiveness: { capabilityVersion: 1, configured: true, live: false, reason: "idle" },
		}),
	);
	assert.match(text, /Transport: capability=2 enabled=true coverage=full/);
	assert.match(text, /Observed recorder health: unavailable/);
	assert.match(text, /Core responsiveness: capability=1 configured=true live=false reason=idle persistence=unknown coverage=unknown/);
	assert.match(text, /Observed responsiveness health: unavailable/);
});

test("formatVersionsInfo resolves package/dir names for index.* extensions and omits unknown commit noise", () => {
	const text = mod.formatVersionsInfo(
		provenanceFixture({
			build: { version: "1.12.0", origin: "build", forkCommit: null, dirty: null, buildDigest: "abcdef1234567890", digestScope: "compiled" },
			extensions: [
				{ name: "index.js", path: "/home/agent/.pi/agent/yolo-patched/pi-subagents/dist/index.js", version: "0.91.0", commit: null, dirty: null },
				{ name: "memory.ts", path: "/home/agent/.pi/npm/node_modules/@pify/memory/src/memory.ts", version: "0.13.0", commit: null, dirty: null },
				{ name: "builtin:mcp", path: "builtin:mcp", version: "1.12.0", commit: null, dirty: null },
				{ name: "footer.ts", path: "/home/agent/.pi/agent/extensions/footer.ts", version: null, commit: null, dirty: null },
			],
		}),
		{ active: false, commit: null, commitTime: null, dirty: null },
		{ includeExtensions: true },
	);
	assert.doesNotMatch(text, /commit unknown/);
	assert.match(text, /Pi core:\s+v1\.12\.0 \(build\) · build abcdef123456/);
	assert.match(text, /pi-subagents: v0\.91\.0/);
	assert.match(text, /@pify\/memory: v0\.13\.0/);
	assert.match(text, /Built-ins \(1\): mcp/);
	assert.match(text, /Local scripts \(1\): footer\.ts/);
});

test("formatVersionsInfo against real repo extensions produces zero bare index.* names and zero commit-unknown noise", () => {
	const extRoot = new URL("../../extensions", import.meta.url).pathname;
	const realExts = [];
	for (const entry of readdirSync(extRoot, { withFileTypes: true })) {
		if (entry.isFile() && /\.[cm]?[jt]s$/.test(entry.name)) {
			realExts.push({ name: entry.name, path: join(extRoot, entry.name), version: null, commit: null, dirty: null });
		} else if (entry.isDirectory()) {
			const p = join(extRoot, entry.name, "index.ts");
			realExts.push({ name: basename(p), path: p, version: "1.0.0", commit: null, dirty: null });
		}
	}
	const text = mod.formatVersionsInfo(
		provenanceFixture({
			build: { version: "1.12.0", origin: "build", forkCommit: null, dirty: null, buildDigest: "feedface1234", digestScope: "compiled" },
			extensions: realExts,
		}),
		{ active: false, commit: null, commitTime: null, dirty: null },
		{ includeExtensions: true },
	);
	assert.doesNotMatch(text, /commit unknown/i);
	assert.doesNotMatch(text, /\bindex\.[jt]s:/);
	assert.doesNotMatch(text, /: unversioned ·/);
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	createIdleCompactionExtension,
	DEFAULT_IDLE_COMPACTION_CONFIG,
	parseIdleCompactionConfig,
	planIdleCompaction,
	resolveEmpiricalCacheTtlSeconds,
} from "../../extensions/idle-compaction.ts";

test("resolveEmpiricalCacheTtlSeconds matches TokenBadger empirical catalog (TOKENBADGER-22)", () => {
	// Crisp ~60m Copilot Claude
	assert.equal(resolveEmpiricalCacheTtlSeconds({ provider: "github-copilot", id: "claude-haiku-5.5" }), 3600);
	assert.equal(resolveEmpiricalCacheTtlSeconds({ provider: "github-copilot", id: "claude-sonnet-5.5" }), 3600);

	// Crisp ~30m Copilot OpenAI & Bedrock gpt-6.2-sol
	assert.equal(resolveEmpiricalCacheTtlSeconds({ provider: "github-copilot", id: "gpt-6.2-sol" }), 1800);
	assert.equal(resolveEmpiricalCacheTtlSeconds({ provider: "github-copilot", id: "gpt-6.3-astra" }), 1800);
	assert.equal(resolveEmpiricalCacheTtlSeconds({ provider: "amazon-bedrock", id: "global.openai.gpt-6.2-sol" }), 1800);

	// Probabilistic / noisy routes excluded by default
	assert.equal(resolveEmpiricalCacheTtlSeconds({ provider: "github-copilot", id: "gemini-4-neon" }), null);
	assert.equal(resolveEmpiricalCacheTtlSeconds({ provider: "github-copilot", id: "mai-code-2" }), null);
	assert.equal(resolveEmpiricalCacheTtlSeconds({ provider: "amazon-bedrock", id: "global.openai.gpt-6.1-sol" }), null);

	// Anthropic & Bedrock Claude depend on retention tier (5m default vs 1h long)
	assert.equal(resolveEmpiricalCacheTtlSeconds({ provider: "anthropic", id: "claude-opus-5-5" }, { retention: "short" }), 300);
	assert.equal(resolveEmpiricalCacheTtlSeconds({ provider: "anthropic", id: "claude-opus-5-5" }, { retention: "long" }), 3600);
	assert.equal(resolveEmpiricalCacheTtlSeconds({ provider: "amazon-bedrock", id: "global.anthropic.claude-sonnet-5-5" }, { retention: "short" }), 300);
	assert.equal(resolveEmpiricalCacheTtlSeconds({ provider: "amazon-bedrock", id: "global.anthropic.claude-sonnet-5-5" }, { observedLongCacheWrite: true }), 3600);

	// Fallback to model.promptCache (e.g. openai-codex stamped by codex-cache-lifetime)
	assert.equal(
		resolveEmpiricalCacheTtlSeconds({ provider: "openai-codex", id: "gpt-6.2", promptCache: { short: 300, long: 1800 } }, { retention: "long" }),
		1800,
	);

	// Explicit routeTtls override can opt in or opt out
	assert.equal(
		resolveEmpiricalCacheTtlSeconds(
			{ provider: "github-copilot", id: "claude-haiku-5.5" },
			{ routeTtls: { "github-copilot/claude-haiku-5.5": null } },
		),
		null,
	);
	assert.equal(
		resolveEmpiricalCacheTtlSeconds(
			{ provider: "github-copilot", id: "gemini-4-neon" },
			{ routeTtls: { "github-copilot/gemini-4-neon": 2400 } },
		),
		2400,
	);
});

test("planIdleCompaction enforces foreground, % context floor, 15m min TTL floor, and 150s safety margin", () => {
	// Crisp 30m cache at 60% context -> arms for 1800 - 150 = 1650s (27.5m)
	const armed = planIdleCompaction({
		config: DEFAULT_IDLE_COMPACTION_CONFIG,
		foreground: true,
		model: { provider: "github-copilot", id: "gpt-6.2-sol" },
		contextPercent: 60,
		retention: "short",
	});
	assert.equal(armed.shouldArm, true);
	assert.equal(armed.ttlSeconds, 1800);
	assert.equal(armed.delayMs, 1_650_000);

	// 5m Bedrock Claude cache is skipped by minCacheTtlSeconds (900s) -> no 4m churn
	const fiveMin = planIdleCompaction({
		config: DEFAULT_IDLE_COMPACTION_CONFIG,
		foreground: true,
		model: { provider: "amazon-bedrock", id: "global.anthropic.claude-opus-5-5" },
		contextPercent: 75,
		retention: "short",
	});
	assert.equal(fiveMin.shouldArm, false);
	assert.equal(fiveMin.reason, "ttl_below_minimum_floor");

	// Below context % floor -> does not arm
	const lowCtx = planIdleCompaction({
		config: DEFAULT_IDLE_COMPACTION_CONFIG,
		foreground: true,
		model: { provider: "github-copilot", id: "claude-haiku-5.5" },
		contextPercent: 35,
		retention: "short",
	});
	assert.equal(lowCtx.shouldArm, false);
	assert.equal(lowCtx.reason, "below_context_floor");

	// Non-foreground (headless / subagent) -> does not arm
	const nonFg = planIdleCompaction({
		config: DEFAULT_IDLE_COMPACTION_CONFIG,
		foreground: false,
		model: { provider: "github-copilot", id: "claude-haiku-5.5" },
		contextPercent: 80,
		retention: "short",
	});
	assert.equal(nonFg.shouldArm, false);
	assert.equal(nonFg.reason, "not_foreground");
});

test("extension arms on agent_end, compacts when idle, cancels on agent_start/shutdown, and never loops", async () => {
	const dir = mkdtempSync(join(tmpdir(), "idle-compact-test-"));
	const settingsPath = join(dir, "settings.json");
	writeFileSync(
		settingsPath,
		JSON.stringify({
			idleCompaction: {
				enabled: true,
				minContextPercent: 45,
				minCacheTtlSeconds: 900,
				safetyMarginSeconds: 150,
			},
		}),
	);

	try {
		const handlers = new Map();
		const timers = [];
		const cleared = [];
		const ext = createIdleCompactionExtension({
			settingsPath,
			env: {},
			setTimer: (fn, ms) => {
				const handle = { id: timers.length + 1, fn, ms };
				timers.push(handle);
				return handle;
			},
			clearTimer: (handle) => cleared.push(handle),
		});
		ext({
			on: (event, fn) => handlers.set(event, fn),
		});

		let compactCalls = 0;
		const notices = [];
		let idle = true;
		let pending = false;
		const ctx = {
			hasUI: true,
			model: { provider: "github-copilot", id: "gpt-6.2-sol" },
			getContextUsage: () => ({ tokens: 120_000, contextWindow: 200_000, percent: 60 }),
			isIdle: () => idle,
			hasPendingMessages: () => pending,
			compact: () => {
				compactCalls++;
			},
			ui: { notify: (msg, level) => notices.push({ msg, level }) },
		};

		await handlers.get("session_start")({}, ctx);
		await handlers.get("agent_end")({}, ctx);
		assert.equal(timers.length, 1);
		assert.equal(timers[0].ms, 1_650_000);

		// Starting a new turn cancels the pending timer
		handlers.get("agent_start")({}, ctx);
		assert.equal(cleared.length, 1);
		// Stale timer firing does nothing
		timers[0].fn();
		assert.equal(compactCalls, 0);

		// Next turn ends -> arms fresh timer -> fires while idle -> compacts once
		await handlers.get("agent_end")({}, ctx);
		assert.equal(timers.length, 2);
		timers[1].fn();
		assert.equal(compactCalls, 1);
		assert.equal(notices.length, 1);
		assert.match(notices[0].msg, /Idle compaction: context at 60%, compacting before 30m cache expires/);

		// Another agent_end without a new agent_start (e.g. post-compaction) must NOT re-arm
		await handlers.get("agent_end")({}, ctx);
		assert.equal(timers.length, 2);

		// Subagent child env must never arm
		const childTimers = [];
		const childHandlers = new Map();
		createIdleCompactionExtension({
			settingsPath,
			env: { PI_SUBAGENT_CHILD: "1" },
			setTimer: (fn, ms) => {
				const h = { fn, ms };
				childTimers.push(h);
				return h;
			},
			clearTimer: () => {},
		})({ on: (e, fn) => childHandlers.set(e, fn) });
		await childHandlers.get("agent_end")({}, ctx);
		assert.equal(childTimers.length, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("parseIdleCompactionConfig safely falls back on invalid values", () => {
	const parsed = parseIdleCompactionConfig({
		enabled: "yes",
		minContextPercent: 150,
		minCacheTtlSeconds: -10,
		safetyMarginSeconds: NaN,
		routeTtls: { "a/b": 1200, "c/d": 0, "e/f": null },
	});
	assert.equal(parsed.enabled, true);
	assert.equal(parsed.minContextPercent, 50);
	assert.equal(parsed.minCacheTtlSeconds, 900);
	assert.equal(parsed.safetyMarginSeconds, 150);
	assert.deepEqual(parsed.routeTtls, { "a/b": 1200, "c/d": null, "e/f": null });
});

test("subscribes to session_tree and model_select, unlatches observedLongCacheWrite, and handles empty PI_CODING_AGENT_DIR", async () => {
	const handlers = new Map();
	const timers = [];
	const ext = createIdleCompactionExtension({
		env: { PI_CODING_AGENT_DIR: "" },
		setTimer: (fn, ms) => {
			const h = { fn, ms };
			timers.push(h);
			return h;
		},
		clearTimer: () => {},
	});
	ext({ on: (e, fn) => handlers.set(e, fn) });
	assert.equal(handlers.has("session_switch"), false, "must not subscribe to nonexistent session_switch");
	assert.equal(handlers.has("session_tree"), true, "must subscribe to session_tree");
	assert.equal(handlers.has("model_select"), true, "must subscribe to model_select");

	// Empty PI_CODING_AGENT_DIR must not resolve to ./settings.json (would throw ENOENT or read cwd settings)
	// Verify observedLongCacheWrite unlatches when a non-1h cacheWrite occurs or model_select/session_tree fires
	const dir = mkdtempSync(join(tmpdir(), "pi-idle-unlatch-"));
	try {
		const { writeFileSync } = await import("node:fs");
		const settingsPath = join(dir, "settings.json");
		writeFileSync(settingsPath, JSON.stringify({ idleCompaction: { enabled: true, minContextPercent: 50, minCacheTtlSeconds: 900, safetyMarginSeconds: 150 } }));
		const h2 = new Map();
		const t2 = [];
		createIdleCompactionExtension({
			settingsPath,
			env: {},
			setTimer: (fn, ms) => {
				const h = { fn, ms };
				t2.push(h);
				return h;
			},
			clearTimer: () => {},
		})({ on: (e, fn) => h2.set(e, fn) });

		const ctx = {
			hasUI: true,
			isIdle: () => true,
			model: { provider: "anthropic", id: "claude-opus-4-6" },
			getContextUsage: () => ({ percent: 60 }),
			compact: () => {},
			ui: { notify: () => {} },
		};
		await h2.get("session_start")({}, ctx);
		// Observe 1h write -> observedLongCacheWrite = true
		h2.get("message_end")({ message: { role: "assistant", usage: { cacheWrite1h: 100 } } });
		// Observe non-1h cacheWrite -> unlatches to false
		h2.get("message_end")({ message: { role: "assistant", usage: { cacheWrite: 50 } } });
		await h2.get("agent_end")({}, ctx);
		assert.equal(t2.length, 0, "unlatched observedLongCacheWrite prevents 1h-only idle compaction on standard 5m model");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

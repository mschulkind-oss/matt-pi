/**
 * The hook watchdog: a settlement-critical hook that holds its event is named, not silent.
 *
 * `agent_end`, `turn_end` and `agent_settled` decide whether a turn can settle, so a slow handler
 * there holds the queue and the UI. Until now the only measurement was the handler's own
 * `perfSpan`, which reaches no user. The runner times every handler and reports the ones that hold a
 * settlement-critical event past the threshold: a notice naming the extension and the duration, and
 * a session record that survives the UI.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensions } from "../src/core/extensions/loader.ts";
import { ExtensionRunner, type HookStall } from "../src/core/extensions/runner.ts";
import type { Extension } from "../src/core/extensions/types.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { createInMemoryModelRegistry } from "./model-runtime-test-utils.ts";

const THRESHOLD_MS = 20;
const SLOW_MS = 80;

describe("extension hook watchdog", () => {
	let tempDir: string;
	let sessionManager: SessionManager;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hook-watchdog-"));
		sessionManager = SessionManager.inMemory();
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	/** A runner over `extensions`, with the watchdog reporting into `stalls`. */
	async function createRunner(extensions: Extension[], stalls: HookStall[]): Promise<ExtensionRunner> {
		const modelRegistry = await createInMemoryModelRegistry(AuthStorage.inMemory());
		const runner = new ExtensionRunner(extensions, createExtensionRuntime(), tempDir, sessionManager, modelRegistry);
		runner.setHookSettleWarnMs(THRESHOLD_MS);
		runner.onHookStall((stall) => stalls.push(stall));
		return runner;
	}

	/** A real extension file, so the report names a source path the user can find. */
	async function loadHook(
		name: string,
		event: "agent_end" | "turn_end" | "agent_settled" | "turn_start",
		holdMs: number,
	): Promise<Extension> {
		const file = path.join(tempDir, `${name}.ts`);
		fs.writeFileSync(
			file,
			`export default function (pi) {
				pi.on("${event}", async () => {
					await new Promise((resolve) => setTimeout(resolve, ${holdMs}));
				});
			}
			`,
		);
		const loaded = await loadExtensions([file], tempDir, createEventBus(), createExtensionRuntime());
		const extension = loaded.extensions[0];
		if (!extension) throw new Error(`the fixture extension ${name} did not load`);
		return extension;
	}

	it("names a slow hook that holds a settlement-critical event", async () => {
		const stalls: HookStall[] = [];
		const slow = await loadHook("slow-hook", "agent_end", SLOW_MS);
		const runner = await createRunner([slow], stalls);

		await runner.emit({ type: "agent_end", messages: [] });

		expect(stalls, "a hook that held agent_end past the threshold was not reported").toHaveLength(1);
		const [stall] = stalls;
		expect(stall?.event).toBe("agent_end");
		expect(stall?.extensionPath).toContain("slow-hook");
		expect(stall?.durationMs ?? 0).toBeGreaterThanOrEqual(THRESHOLD_MS);
		// The notice names the source and the duration, so the user knows which extension to look at.
		expect(stall?.notice).toContain(stall?.extensionPath ?? "<missing>");
		expect(stall?.notice).toContain("agent_end");
		expect(stall?.notice).toMatch(/held agent_end for \d+\.\ds/);

		// The record is in the session, not only in the UI that showed the notice.
		const records = sessionManager.getEntries().filter((entry) => entry.type === "custom");
		const record = records.find((entry) => entry.type === "custom" && entry.customType === "hook_stall");
		expect(record, "the slow hook left no session record").toBeDefined();
		expect(record?.type === "custom" ? record.data : undefined).toMatchObject({
			extensionPath: stall?.extensionPath,
			event: "agent_end",
		});
	});

	it("says nothing about a fast hook", async () => {
		const stalls: HookStall[] = [];
		const fast = await loadHook("fast-hook", "agent_end", 1);
		const runner = await createRunner([fast], stalls);

		await runner.emit({ type: "agent_end", messages: [] });

		expect(stalls, "a fast hook was reported as a stall").toHaveLength(0);
		expect(sessionManager.getEntries().filter((entry) => entry.type === "custom")).toHaveLength(0);
	});

	it("says nothing about a slow hook on an event that does not gate settlement", async () => {
		const stalls: HookStall[] = [];
		const slow = await loadHook("turn-start-hook", "turn_start", SLOW_MS);
		const runner = await createRunner([slow], stalls);

		await runner.emit({ type: "turn_start", turnIndex: 0, timestamp: Date.now() });

		expect(stalls, "a slow turn_start hook was reported as a stall").toHaveLength(0);
		expect(sessionManager.getEntries().filter((entry) => entry.type === "custom")).toHaveLength(0);
	});

	it("reports nothing when the watchdog is disabled", async () => {
		const stalls: HookStall[] = [];
		const slow = await loadHook("settled-hook", "agent_settled", SLOW_MS);
		const runner = await createRunner([slow], stalls);
		runner.setHookSettleWarnMs(0);

		await runner.emit({ type: "agent_settled", aborted: false });

		expect(stalls).toHaveLength(0);
		expect(sessionManager.getEntries().filter((entry) => entry.type === "custom")).toHaveLength(0);
	});
});

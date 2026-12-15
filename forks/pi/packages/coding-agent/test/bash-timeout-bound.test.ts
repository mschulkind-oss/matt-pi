/**
 * The bash tool's wall-clock bound.
 *
 * A shell command used to be unbounded unless the model remembered to pass `timeout`, and a model
 * that forgot stalled the turn for as long as the command ran — one observed stall lasted fifty
 * minutes. The bound is now the tool's own default, so a call that names no timeout is still killed
 * and reported at the bound.
 *
 * The tests run the real local shell backend with a sub-second default, because the production
 * default is ten minutes and the point is the behavior, not the number. The number itself is pinned
 * here too, and in the schema text the model reads.
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { executeBashWithOperations } from "../src/core/bash-executor.ts";
import {
	createBashTool,
	createBashToolDefinition,
	createLocalBashOperations,
	DEFAULT_TIMEOUT_SECONDS,
} from "../src/core/tools/bash.ts";

/** A command long enough that anything short of a kill is visible as a slow test. */
const HANG = "sleep 30";
/** Below the bound, so the default — not the test's patience — is what ends the command. */
const TIGHT_BOUND_SECONDS = 0.2;

describe("bash timeout bound", () => {
	let cwd: string | undefined;

	afterEach(() => {
		if (cwd) rmSync(cwd, { recursive: true, force: true });
		cwd = undefined;
	});

	function workDir(): string {
		cwd = mkdtempSync(join(tmpdir(), "pi-bash-bound-"));
		return cwd;
	}

	it("documents a ten-minute default bound", () => {
		expect(DEFAULT_TIMEOUT_SECONDS).toBe(600);
		const definition = createBashToolDefinition(workDir());
		expect(definition.description).toContain(`defaults to ${DEFAULT_TIMEOUT_SECONDS} seconds`);
		const timeoutProperty = (definition.parameters as { properties?: Record<string, { description?: string }> })
			.properties?.timeout;
		expect(timeoutProperty?.description).toContain(`Defaults to ${DEFAULT_TIMEOUT_SECONDS}`);
	});

	it("kills a command that names no timeout at the default bound and reports the timeout", async () => {
		const operations = createLocalBashOperations({ defaultTimeoutSeconds: TIGHT_BOUND_SECONDS });
		const startedAt = Date.now();

		await expect(operations.exec(HANG, workDir(), { onData: () => {} })).rejects.toThrow(
			`timeout:${TIGHT_BOUND_SECONDS}`,
		);

		// The bound, not the command, ended it.
		expect(Date.now() - startedAt).toBeLessThan(5_000);
	});

	it("leaves nothing running behind the killed command", async () => {
		const dir = workDir();
		const marker = join(dir, "survived");
		const operations = createLocalBashOperations({ defaultTimeoutSeconds: 0.15 });

		// A command that would leave proof of survival: the shell writes the marker after sleeping.
		await expect(
			operations.exec(`sleep 1; : > ${JSON.stringify(marker)}`, dir, { onData: () => {} }),
		).rejects.toThrow(/^timeout:/);

		// Longer than the command needed to reach its write, so an unsignalled survivor would show.
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		expect(existsSync(marker), "the timed-out command kept running and wrote its marker").toBe(false);
	});

	it("keeps an explicit timeout authoritative over the default", async () => {
		const operations = createLocalBashOperations({ defaultTimeoutSeconds: 30 });
		const startedAt = Date.now();

		await expect(operations.exec(HANG, workDir(), { onData: () => {}, timeout: 0.2 })).rejects.toThrow("timeout:0.2");
		expect(Date.now() - startedAt).toBeLessThan(5_000);
	});

	it("tells the model the bound was the default, and how to ask for longer", async () => {
		const tool = createBashTool(workDir(), { defaultTimeoutSeconds: TIGHT_BOUND_SECONDS });

		await expect(tool.execute("call-1", { command: HANG })).rejects.toThrow(
			`Command timed out after ${TIGHT_BOUND_SECONDS} seconds (the default bound; pass an explicit timeout for a longer one)`,
		);
	});

	it("says nothing about a default when the model chose the bound itself", async () => {
		const tool = createBashTool(workDir(), { defaultTimeoutSeconds: 30 });

		const failure = await tool.execute("call-2", { command: HANG, timeout: 0.2 }).then(
			() => undefined,
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);

		expect(failure).toContain("Command timed out after 0.2 seconds");
		expect(failure).not.toContain("the default bound");
	});

	it("names the bound in words on the interactive path, not the backend's marker", async () => {
		// `!command` runs through the executor rather than through a tool, so nothing rewrites the
		// backend's `timeout:<seconds>` marker for it and the marker would reach the owner verbatim.
		const operations = createLocalBashOperations({ defaultTimeoutSeconds: 0.15 });

		await expect(executeBashWithOperations(HANG, workDir(), operations)).rejects.toThrow(
			"Command timed out after 0.15 seconds",
		);
	});

	it("reports an invalid timeout instead of silently bounding it", async () => {
		const tool = createBashTool(workDir());

		await expect(tool.execute("call-3", { command: "true", timeout: 0 })).rejects.toThrow(
			"Invalid timeout: must be a finite number of seconds",
		);
	});
});

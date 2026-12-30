/**
 * Yielding a running foreground bash command to a background task.
 *
 * The foreground call must resolve at once with the task id and the output read so far, while the
 * child keeps running under the adopter. Nothing may signal it: the adopter takes ownership of the
 * same live process.
 */

import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	createBashToolDefinition,
	type ForegroundBashProcess,
	isForegroundBashBackgroundable,
	setForegroundBashAdopter,
	yieldForegroundBash,
} from "../src/core/tools/bash.ts";

describe("yield a running foreground bash command", () => {
	let cwd: string | undefined;

	afterEach(() => {
		setForegroundBashAdopter(undefined);
		if (cwd) rmSync(cwd, { recursive: true, force: true });
		cwd = undefined;
	});

	function workDir(): string {
		cwd = mkdtempSync(join(tmpdir(), "pi-bash-yield-"));
		return cwd;
	}

	it("resolves the foreground call with the task id and partial output, and keeps the child running", async () => {
		const adopted: ForegroundBashProcess[] = [];
		const received: string[] = [];
		setForegroundBashAdopter((process) => {
			adopted.push(process);
			// Like the background manager: attach our own listeners synchronously, then let the child run on.
			process.child.stdout?.on("data", (data: Buffer) => received.push(data.toString("utf-8")));
			return { taskId: "task-yield-1" };
		});

		const definition = createBashToolDefinition(workDir());
		const updates: string[] = [];
		const running = definition.execute(
			"call-1",
			{ command: "printf 'first-line\\n'; sleep 0.6; printf 'second-line\\n'; exit 5" },
			undefined,
			(update) => {
				const text = update.content?.[0];
				if (text?.type === "text") updates.push(text.text);
			},
		);

		// Wait until the first output has reached the foreground call, then yield it.
		await waitFor(() => updates.some((text) => text.includes("first-line")));
		const yielded = yieldForegroundBash();
		expect(yielded).toMatchObject({ backgrounded: true, taskId: "task-yield-1" });

		const started = Date.now();
		const result = await running;
		expect(Date.now() - started).toBeLessThan(500);

		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain("Moved to background task task-yield-1");
		expect(text).toContain("first-line");
		expect(result.isError).toBeFalsy();

		// The child was not killed: it is still the adopted process and keeps writing and exiting.
		expect(adopted).toHaveLength(1);
		const child = adopted[0]?.child as ChildProcess;
		expect(child.signalCode).toBeNull();
		await waitForExit(child);
		expect(child.exitCode).toBe(5);
		expect(received.join("")).toContain("second-line");
	});

	it("survives an immediate synchronous abort right after yield (Ctrl+Enter steering)", async () => {
		const adopted: ForegroundBashProcess[] = [];
		const received: string[] = [];
		setForegroundBashAdopter((proc) => {
			adopted.push(proc);
			proc.child.stdout?.on("data", (chunk: Buffer) => received.push(chunk.toString("utf-8")));
			return { taskId: "task-yield-ctrl-enter" };
		});

		const controller = new AbortController();
		const definition = createBashToolDefinition(workDir());
		const execution = definition.execute(
			"call-ctrl-enter-1",
			{ command: "printf 'before\\n'; sleep 0.25; printf 'after\\n'; exit 0" },
			controller.signal,
			undefined,
			undefined as never,
		);

		await waitFor(() => isForegroundBashBackgroundable());
		await new Promise((resolve) => setTimeout(resolve, 60));

		// Simulate Ctrl+Enter: yield, then abort synchronously before any microtask runs.
		const yielded = yieldForegroundBash();
		controller.abort();

		expect(yielded.backgrounded).toBe(true);
		const result = await execution;
		expect(result.isError).toBeFalsy();
		expect(adopted).toHaveLength(1);
		const child = adopted[0]?.child as ChildProcess;
		await waitForExit(child);
		expect(child.signalCode).toBeNull();
		expect(child.exitCode).toBe(0);
		expect(received.join("")).toContain("after");
	});

	it("reports nothing to yield when no foreground command is running", () => {
		setForegroundBashAdopter(() => ({ taskId: "unused" }));
		expect(yieldForegroundBash()).toEqual({
			backgrounded: false,
			reason: "no foreground bash command is running",
		});
	});

	it("returns backgrounded: false and keeps the foreground command running when adopter throws synchronously", async () => {
		setForegroundBashAdopter(() => {
			throw new Error("adopter exploded");
		});

		const definition = createBashToolDefinition(workDir());
		const running = definition.execute("call-adopter-throw", {
			command: "sleep 0.1; printf 'still-foreground\\n'",
		});

		await waitFor(() => isForegroundBashBackgroundable());
		const yielded = yieldForegroundBash();
		expect(yielded).toEqual({
			backgrounded: false,
			reason: "background task adopter failed: adopter exploded",
		});

		const result = await running;
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain("still-foreground");
		expect(result.isError).toBeFalsy();
	});
});

async function waitFor(predicate: () => boolean): Promise<void> {
	const deadline = Date.now() + 5000;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("condition not reached");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

async function waitForExit(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	await new Promise<void>((resolve) => child.once("exit", () => resolve()));
}

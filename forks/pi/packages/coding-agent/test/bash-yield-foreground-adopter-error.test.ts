import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
	createBashToolDefinition,
	isForegroundBashBackgroundable,
	setForegroundBashAdopter,
	yieldForegroundBash,
} from "../src/core/tools/bash.ts";

describe("yieldForegroundBash adopter error handling", () => {
	let cwd: string | undefined;

	afterEach(() => {
		setForegroundBashAdopter(undefined);
		if (cwd) rmSync(cwd, { recursive: true, force: true });
		cwd = undefined;
	});

	it("catches synchronous hook.adopter throws and lets the foreground command finish", async () => {
		cwd = mkdtempSync(join(tmpdir(), "pi-bash-yield-err-"));
		setForegroundBashAdopter(() => {
			throw new Error("adopter exploded");
		});

		const definition = createBashToolDefinition(cwd);
		const running = definition.execute("call-1", {
			command: "sleep 0.1; printf 'still-foreground\\n'",
		});

		const deadline = Date.now() + 5000;
		while (!isForegroundBashBackgroundable()) {
			if (Date.now() > deadline) throw new Error("foreground bash did not become backgroundable");
			await new Promise((r) => setTimeout(r, 10));
		}

		const yielded = yieldForegroundBash();
		assert.deepEqual(yielded, {
			backgrounded: false,
			reason: "background task adopter failed: adopter exploded",
		});

		const result = await running;
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		assert.match(text, /still-foreground/);
		assert.ok(!result.isError);
	});
});

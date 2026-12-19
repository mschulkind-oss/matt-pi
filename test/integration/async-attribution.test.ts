/**
 * Attribution join keys on async single-run records.
 *
 * Single-agent dispatches stamp seat and launch-resolved model on status.json
 * and agent on _meta.json so post-hoc analysis can join token records with
 * external price data.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { makeAgent } from "../support/helpers.ts";
import type { AsyncStatusPayload } from "../support/async-execution-fixture.ts";
import {
	available, isAsyncAvailable,
	executeAsyncSingle, ASYNC_DIR,
	tempDir, mockPi, readAsyncPayload,
	installAsyncExecutionHooks,
} from "../support/async-execution-fixture.ts";

type AttributionStatus = AsyncStatusPayload & { seat?: string; model?: string };
type AttributionMeta = { agent?: string; runId?: string; usage?: unknown };

async function launchSingle(id: string): Promise<{ status: AttributionStatus; meta: AttributionMeta }> {
	mockPi.onCall({ output: `attributed output ${id}` });
	const launch = executeAsyncSingle(id, {
		agent: "worker",
		task: "Stamp attribution fields",
		agentConfig: makeAgent("worker", { model: "mock/test-model" }),
		availableModels: [{ provider: "mock", id: "test-model", fullId: "mock/test-model" }],
		ctx: { pi: { events: { emit() {} } }, cwd: tempDir, currentSessionId: `session-attribution-${id}` },
		artifactConfig: { enabled: true, includeInput: false, includeOutput: true, includeJsonl: false, includeMetadata: true, cleanupDays: 7 },
		artifactsDir: path.join(tempDir, ".pi", "subagents", "artifacts"),
		shareEnabled: false,
		maxSubagentDepth: 2,
		acceptance: false,
	});
	assert.equal(launch.isError, undefined, launch.content[0]?.text ?? "launch failed");

	const payload = await readAsyncPayload(id);
	const metadataPath = payload.results[0]?.artifactPaths?.metadataPath;
	assert.ok(metadataPath, "expected a metadata artifact path");
	const meta = JSON.parse(fs.readFileSync(metadataPath, "utf-8")) as AttributionMeta;
	const status = JSON.parse(fs.readFileSync(path.join(ASYNC_DIR, id, "status.json"), "utf-8")) as AttributionStatus;
	return { status, meta };
}

describe("async run attribution", { skip: !available ? "pi packages not available" : undefined }, () => {
	installAsyncExecutionHooks();

	it("stamps seat and model on status.json and agent on run metadata", { skip: !isAsyncAvailable() ? "jiti not available" : undefined }, async () => {
		const id = `async-attribution-${Date.now().toString(36)}`;
		const { status, meta } = await launchSingle(id);
		assert.equal(status.seat, "worker");
		assert.equal(status.model, "mock/test-model");
		assert.equal(meta.agent, "worker");
	});
});

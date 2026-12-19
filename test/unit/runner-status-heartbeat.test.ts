import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { runSubagent, type SubagentRunConfig } from "../../src/runs/background/subagent-runner.ts";
import { createFakeChildSessions } from "../support/fake-child-session.ts";

function readStatus(asyncDir: string): { state?: string; heartbeatAt?: number; lastUpdate?: number } | undefined {
	try { return JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")); } catch { return undefined; }
}

describe("runner liveness heartbeat", () => {
	it("stamps heartbeatAt into status.json while a quiet run is active and stops when it ends", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-runner-heartbeat-"));
		try {
			const queue = path.join(root, "queue");
			fs.mkdirSync(queue, { recursive: true });
			fs.writeFileSync(path.join(queue, "default-response.json"), JSON.stringify({ delay: 400, output: "done" }));
			const asyncDir = path.join(root, "run");
			fs.mkdirSync(asyncDir, { recursive: true });
			const config: SubagentRunConfig = {
				id: "heartbeat-run", steps: [{ agent: "worker", task: "be quiet" }], resultPath: path.join(asyncDir, "result.json"), cwd: root,
				placeholder: "{previous}", asyncDir, sessionId: "session-heartbeat", artifactConfig: { enabled: false }, share: false, statusHeartbeatMs: 40,
			};
			const seen = new Set<number>();
			const sampler = setInterval(() => {
				const status = readStatus(asyncDir);
				if (status?.state === "running" && status.heartbeatAt !== undefined) seen.add(status.heartbeatAt);
			}, 10);
			try {
				await runSubagent(config, createFakeChildSessions(() => queue).factory);
			} finally { clearInterval(sampler); }
			assert.ok(seen.size >= 2, `expected repeated heartbeats while running, saw ${[...seen].join(", ")}`);
			const final = readStatus(asyncDir) ?? assert.fail("missing final status");
			assert.notEqual(final.state, "running");
			const settled = fs.statSync(path.join(asyncDir, "status.json")).mtimeMs;
			await new Promise((resolve) => setTimeout(resolve, 150));
			assert.equal(fs.statSync(path.join(asyncDir, "status.json")).mtimeMs, settled, "no heartbeat write after the run ends");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

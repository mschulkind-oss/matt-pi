import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";

test("historical session JSONL entries with legacy responseMetrics and thinkingTimings load without error", () => {
	const dir = mkdtempSync(join(tmpdir(), "legacy-metrics-jsonl-"));
	try {
		const sessionFile = join(dir, "legacy.jsonl");
		const header = {
			type: "session",
			version: 3,
			id: "legacy-session-1",
			timestamp: "2026-10-16T10:00:00.000Z",
			cwd: "/tmp",
		};
		const assistantEntry = {
			type: "message",
			id: "msg-1",
			parentId: null,
			timestamp: "2026-10-16T10:00:01.000Z",
			message: fauxAssistantMessage([{ type: "text", text: "Visible legacy answer" }]),
			responseMetrics: {
				version: 1,
				startedAt: 1000,
				endedAt: 3000,
				elapsedMs: 2000,
				outputTokens: 120,
				basis: "sdk-reported",
				phase: "finished",
			},
			thinkingTimings: {
				v: 1,
				parts: [{ index: 0, startedAt: 1000, endedAt: 2000 }],
			},
		};
		writeFileSync(sessionFile, `${JSON.stringify(header)}\n${JSON.stringify(assistantEntry)}\n`, "utf8");
		const manager = SessionManager.open(sessionFile);
		const branch = manager.getBranch();
		expect(branch).toHaveLength(1);
		expect(branch[0]?.type).toBe("message");
		const context = manager.buildSessionContext();
		expect(context.messages).toHaveLength(1);
		expect(context.messages[0]?.role).toBe("assistant");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

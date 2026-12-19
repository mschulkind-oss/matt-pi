import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, appendAssistantMessageDiagnostic, type JsonObject } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";

test.each(["stop", "length", "error", "aborted"] as const)(
	"Bedrock %s diagnostics survive JSONL reopening without rewriting the transcript",
	(stopReason) => {
		const dir = mkdtempSync(join(tmpdir(), "session-bedrock-diagnostics-"));
		try {
			const manager = SessionManager.create(dir, join(dir, "sessions"));
			const assistant: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: "retained Bedrock response" }],
				api: "bedrock-converse-stream",
				provider: "amazon-bedrock",
				model: "test-bedrock-model",
				usage: {
					input: 11,
					output: 7,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 18,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason,
				rawStopReason: stopReason === "length" ? "max_tokens" : "end_turn",
				timestamp: 1_791_987_654_321,
			};
			const details: JsonObject = {
				terminalReason: stopReason,
				status: 200,
				requestId: "offline-bedrock-request",
				requestedMaxTokens: 128000,
				responseCount: 1,
				eventCount: 5,
				lastEventType: "metadata",
				sawStop: true,
				sawUsage: true,
			};
			if (stopReason === "error") {
				details.bodyError = true;
				details.bodyResetCode = 2;
			} else if (stopReason === "aborted") {
				details.bodyAborted = true;
			} else {
				details.bodyEnded = true;
			}
			appendAssistantMessageDiagnostic(assistant, {
				type: stopReason === "error" ? "bedrock_stream_termination" : "bedrock_stream_observation",
				timestamp: 1_791_987_654_322,
				details,
			});

			const entryId = manager.appendMessage(assistant);
			const sessionFile = manager.getSessionFile();
			expect(sessionFile).toBeDefined();
			if (!sessionFile) throw new Error("SessionManager did not create a session file");
			const persistedJsonl = readFileSync(sessionFile, "utf8");
			const reopened = SessionManager.open(sessionFile);
			const entry = reopened.getEntries().find((candidate) => candidate.id === entryId);

			expect(entry?.type).toBe("message");
			if (!entry || entry.type !== "message" || entry.message.role !== "assistant") {
				throw new Error("Reopened session is missing the Bedrock assistant message");
			}
			expect(entry.message).toEqual({
				...assistant,
				billing: { responseId: null, attempt: null, awsRequestId: null },
			});
			expect(readFileSync(sessionFile, "utf8")).toBe(persistedJsonl);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

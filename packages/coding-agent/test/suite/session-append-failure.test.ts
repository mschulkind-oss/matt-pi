import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import * as fs from "fs";
import { Type } from "typebox";
import { expect, test, vi } from "vitest";
import { serializeConversation } from "../../src/core/compaction/utils.ts";
import { convertToLlm } from "../../src/core/messages.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { permissionError } from "../fixtures/permission-error.ts";
import { createHarness } from "./harness.ts";

vi.mock("fs", { spy: true });

test.each(["healthy", "EACCES", "unknown"] as const)(
	"actual AgentSession faux tool/delivery/persistence boundary preserves authority (%s)",
	async (phase) => {
		const dir = mkdtempSync(join(tmpdir(), "pi-agent-append-"));
		const manager = SessionManager.create(dir, dir);
		manager.appendMessage({ role: "user", content: "ORIGINAL", timestamp: 1 });
		let delivered = 0,
			primary: unknown,
			beforeFailure: string | undefined;
		const entries: string[] = [];
		const h = await createHarness({
			sessionManager: manager,
			settings: { compaction: { enabled: false }, retry: { enabled: false } },
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "journal",
						label: "journal",
						description: "Offline actual delivered reply then journal",
						parameters: Type.Object({}),
						execute: async () => {
							delivered++;
							beforeFailure = JSON.stringify(manager.getBranch());
							const file = manager.getSessionFile()!;
							const denied = permissionError(file, "open");
							const open =
								phase === "EACCES"
									? vi.spyOn(fs, "openSync").mockImplementationOnce((path, flags) => {
											expect(path).toBe(file);
											expect(flags).toBe(fs.constants.O_WRONLY | fs.constants.O_APPEND);
											throw denied;
										})
									: undefined;
							if (phase === "unknown")
								vi.spyOn(fs, "appendFileSync").mockImplementationOnce((path, data) => {
									const fd = typeof path === "number" ? path : fs.openSync(path, "a");
									try {
										fs.writeSync(fd, String(data).slice(0, 17));
									} finally {
										if (typeof path !== "number") fs.closeSync(fd);
									}
									throw new Error("original unknown write");
								});
							try {
								pi.appendEntry("delivered-journal", { private: "ALREADY DELIVERED ANSWER" });
							} catch (error) {
								primary = error;
							} finally {
								if (open) {
									expect(open).toHaveBeenCalledTimes(1);
									open.mockRestore();
								}
							}
							if (phase === "EACCES") expect(primary).toBe(denied);
							if (phase !== "healthy") expect.soft(JSON.stringify(manager.getBranch())).toBe(beforeFailure);
							return {
								content: [{ type: "text", text: "ALREADY DELIVERED ANSWER" }],
								details: { journal: primary ? "failed" : "recorded" },
							};
						},
					});
				},
			],
		});
		h.session.subscribe((event) => {
			if (event.type === "entry_appended") entries.push(event.entry.id);
		});
		try {
			h.setResponses([
				{
					...fauxAssistantMessage(""),
					content: [{ type: "toolCall", id: "real-call", name: "journal", arguments: {} }],
					stopReason: "toolUse",
				},
				fauxAssistantMessage("SECOND PROVIDER RESPONSE"),
			]);
			if (phase === "unknown") {
				await expect(h.session.prompt("ACTUAL OFFLINE REQUEST")).rejects.toThrow(/unknown persistence outcome/i);
				expect(h.getPendingResponseCount()).toBe(1);
				expect(delivered).toBe(1);
				expect(entries).toHaveLength(0);
				await expect(h.session.prompt("UNSAFE FOLLOWUP")).rejects.toThrow(/unknown persistence outcome/i);
				expect(h.getPendingResponseCount()).toBe(1);
				expect(h.session.isStreaming).toBe(false);
				await h.session.abort();
				expect(String(primary)).toContain("original unknown write");
				const beforeDispose = JSON.stringify({
						entries: manager.getEntries(),
						leaf: manager.getLeafId(),
						tree: manager.getTree(),
						context: manager.buildSessionContext(),
					}),
					bytes = readFileSync(manager.getSessionFile()!);
				const io = [
					vi.spyOn(fs, "openSync"),
					vi.spyOn(fs, "writeFileSync"),
					vi.spyOn(fs, "appendFileSync"),
					vi.spyOn(fs, "closeSync"),
				];
				for (const spy of io) spy.mockClear();
				expect(() => h.session.dispose()).not.toThrow();
				for (const spy of io) expect(spy).not.toHaveBeenCalled();
				expect(
					JSON.stringify({
						entries: manager.getEntries(),
						leaf: manager.getLeafId(),
						tree: manager.getTree(),
						context: manager.buildSessionContext(),
					}),
				).toBe(beforeDispose);
				expect(readFileSync(manager.getSessionFile()!)).toEqual(bytes);
			} else {
				await h.session.prompt("ACTUAL OFFLINE REQUEST");
				expect(delivered).toBe(1);
				expect(h.getPendingResponseCount()).toBe(0);
				expect(entries).toHaveLength(phase === "healthy" ? 1 : 0);
				if (phase === "EACCES") expect(primary).toMatchObject({ code: "EACCES" });
				else expect(primary).toBeUndefined();
				const reopened = SessionManager.open(manager.getSessionFile()!);
				expect(reopened.getBranch()).toEqual(manager.getBranch());
				expect(convertToLlm(reopened.buildSessionContext().messages)).toEqual(
					convertToLlm(manager.buildSessionContext().messages),
				);
				expect(serializeConversation(convertToLlm(reopened.buildSessionContext().messages))).toBe(
					serializeConversation(convertToLlm(manager.buildSessionContext().messages)),
				);
			}
			expect(h.eventsOfType("message_end").some((e) => e.message.role === "toolResult")).toBe(true);
		} finally {
			h.cleanup();
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

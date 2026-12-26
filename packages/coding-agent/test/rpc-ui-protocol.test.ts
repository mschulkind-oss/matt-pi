import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, getModel } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../src/core/agent-session.ts";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import type { AgentSessionRuntimeDiagnostic } from "../src/core/agent-session-services.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { SemanticNode } from "../src/core/extensions/types.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { runRpcMode } from "../src/modes/rpc/rpc-mode.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader } from "./utilities.ts";

const rpcIo = vi.hoisted(() => ({
	outputLines: [] as string[],
	lineHandler: undefined as ((line: string) => void) | undefined,
}));

vi.mock("../src/core/output-guard.js", () => ({
	flushRawStdout: vi.fn(async () => {}),
	takeOverStdout: vi.fn(),
	waitForRawStdoutBackpressure: vi.fn(async () => {}),
	writeRawStdout: (line: string) => {
		rpcIo.outputLines.push(line);
	},
}));

vi.mock("../src/modes/interactive/theme/theme.js", () => ({ theme: {} }));

vi.mock("../src/modes/rpc/jsonl.js", () => ({
	attachJsonlLineReader: vi.fn((_stream: NodeJS.ReadableStream, onLine: (line: string) => void) => {
		rpcIo.lineHandler = onLine;
		return () => {};
	}),
	serializeJsonLine: (value: unknown) => `${JSON.stringify(value)}\n`,
}));

type Parsed = Record<string, unknown>;

function parsedOutput(): Parsed[] {
	return rpcIo.outputLines
		.flatMap((line) => line.split("\n"))
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as Parsed);
}

function responseFor(id: string): Parsed | undefined {
	return parsedOutput().find((record) => record.type === "response" && record.id === id);
}

async function waitForResponse(id: string): Promise<Parsed> {
	await vi.waitFor(() => expect(responseFor(id)).toBeDefined());
	return responseFor(id)!;
}

const NODE = { kind: "text", text: "hello" } as unknown as SemanticNode;

async function startRpc(options?: { startupDiagnostics?: AgentSessionRuntimeDiagnostic[] }): Promise<{
	send: (command: Record<string, unknown>) => void;
	getUiContext: () => any;
	rebind: () => Promise<void>;
	cleanup: () => Promise<void>;
}> {
	rpcIo.outputLines = [];
	rpcIo.lineHandler = undefined;
	const tempDir = join(tmpdir(), `pi-rpc-ui-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(tempDir, { recursive: true });
	const model = getModel("anthropic", "claude-sonnet-4-6");
	if (!model) throw new Error("Test model not found");
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: "Test", tools: [] },
		streamFn: () => createAssistantMessageEventStream(),
	});
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settingsManager: SettingsManager.create(tempDir, tempDir),
		cwd: tempDir,
		modelRuntime: getModelRuntime(await createInMemoryModelRegistry(AuthStorage.create(join(tempDir, "auth.json")))),
		resourceLoader: createTestResourceLoader({}),
	});
	let uiContext: any;
	let rebind: (() => Promise<void>) | undefined;
	const bind = session.bindExtensions.bind(session);
	session.bindExtensions = async (bindOptions) => {
		uiContext = bindOptions.uiContext;
		return bind(bindOptions);
	};
	const runtimeHost = {
		session,
		newSession: vi.fn(async () => ({ cancelled: true })),
		switchSession: vi.fn(async () => ({ cancelled: true })),
		fork: vi.fn(async () => ({ cancelled: true, selectedText: "" })),
		dispose: vi.fn(async () => {}),
		takeUnreportedDiagnostics: vi.fn(() => []),
		setRebindSession: vi.fn((fn: () => Promise<void>) => {
			rebind = fn;
		}),
	} as unknown as AgentSessionRuntime;
	void runRpcMode(runtimeHost, { startupDiagnostics: options?.startupDiagnostics ?? [] });
	await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());
	return {
		send: (command) => rpcIo.lineHandler!(JSON.stringify(command)),
		getUiContext: () => uiContext,
		rebind: async () => rebind?.(),
		cleanup: async () => {
			session.dispose();
			if (existsSync(tempDir)) rmSync(tempDir, { recursive: true });
		},
	};
}

const ATTACH = {
	id: "a1",
	type: "ui_attach",
	protocolVersion: 1,
	columns: 100,
	rows: 40,
	capabilities: { components: true, overlays: true, semantic: true },
};

describe("RPC UI attach protocol", () => {
	afterEach(() => {
		rpcIo.outputLines = [];
		rpcIo.lineHandler = undefined;
	});

	it("returns buffered startup diagnostics from ui_attach", async () => {
		const rpc = await startRpc({
			startupDiagnostics: [{ type: "warning", message: "bad setting" }],
		});
		try {
			rpc.send(ATTACH);
			const response = await waitForResponse("a1");
			expect(response).toMatchObject({
				success: true,
				command: "ui_attach",
				data: {
					protocolVersion: 1,
					capabilities: { components: true, overlays: true, semantic: true },
					preAttachDiagnostics: [{ level: "warning", source: "startup", message: "bad setting" }],
					droppedDiagnostics: 0,
				},
			});
		} finally {
			await rpc.cleanup();
		}
	});

	it("caps the pre-attach ring buffer at 200 and counts dropped entries", async () => {
		const diagnostics: AgentSessionRuntimeDiagnostic[] = Array.from({ length: 205 }, (_, i) => ({
			type: "info",
			message: `d${i}`,
		}));
		const rpc = await startRpc({ startupDiagnostics: diagnostics });
		try {
			rpc.send(ATTACH);
			const data = (await waitForResponse("a1")).data as {
				preAttachDiagnostics: { message: string }[];
				droppedDiagnostics: number;
			};
			expect(data.preAttachDiagnostics).toHaveLength(200);
			expect(data.droppedDiagnostics).toBe(5);
			expect(data.preAttachDiagnostics[0]?.message).toBe("d5");
			expect(data.preAttachDiagnostics[199]?.message).toBe("d204");
		} finally {
			await rpc.cleanup();
		}
	});

	it("frames UI emissions in ui_flush batches with monotonic seq only after attach", async () => {
		const rpc = await startRpc();
		try {
			rpc.getUiContext().setSemanticSurface("s", "footer", NODE);
			await new Promise((r) => setTimeout(r, 5));
			expect(parsedOutput().some((r) => r.type === "ui_flush")).toBe(false);

			rpc.send(ATTACH);
			await waitForResponse("a1");
			rpc.getUiContext().setSemanticSurface("s", "footer", NODE);
			rpc.getUiContext().setSemanticSurface("t", "footer", NODE);
			await vi.waitFor(() => expect(parsedOutput().filter((r) => r.type === "ui_flush").length).toBeGreaterThan(0));
			const seqs = parsedOutput()
				.filter((r) => r.type === "ui_flush")
				.map((r) => r.seq as number);
			for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBeGreaterThan(seqs[i - 1]!);
		} finally {
			await rpc.cleanup();
		}
	});

	it("replays semantic surfaces on ui_resync", async () => {
		const rpc = await startRpc();
		try {
			rpc.send(ATTACH);
			await waitForResponse("a1");
			rpc.getUiContext().setSemanticSurface("s", "header", NODE);
			rpc.send({ id: "r1", type: "ui_resync" });
			await waitForResponse("r1");
			const replays = parsedOutput().filter(
				(r) => r.type === "extension_ui_request" && r.method === "setSemanticSurface" && r.surfaceKey === "s",
			);
			expect(replays.length).toBeGreaterThanOrEqual(2);
		} finally {
			await rpc.cleanup();
		}
	});

	it("rejects ui_resync before attach", async () => {
		const rpc = await startRpc();
		try {
			rpc.send({ id: "r0", type: "ui_resync" });
			expect(await waitForResponse("r0")).toMatchObject({ success: false, command: "ui_resync" });
		} finally {
			await rpc.cleanup();
		}
	});

	it("resolves a blocking semantic dialog with the frontend result", async () => {
		const rpc = await startRpc();
		try {
			rpc.send(ATTACH);
			await waitForResponse("a1");
			const pending = rpc.getUiContext().requestSemanticDialog("dlg", NODE, { title: "T" });
			const open = await vi.waitFor(() => {
				const found = parsedOutput().find((r) => r.type === "semantic_dialog_open");
				expect(found).toBeDefined();
				return found!;
			});
			rpc.send({ type: "semantic_dialog_result", id: open.id, key: "dlg", cancelled: false, value: { ok: 1 } });
			await expect(pending).resolves.toEqual({ ok: 1 });
		} finally {
			await rpc.cleanup();
		}
	});

	it("forwards stayOpen in the semantic_dialog_open options", async () => {
		const rpc = await startRpc();
		try {
			rpc.send(ATTACH);
			await waitForResponse("a1");
			const pending = rpc.getUiContext().requestSemanticDialog("dlg", NODE, { stayOpen: true });
			const open = await vi.waitFor(() => {
				const found = parsedOutput().find((r) => r.type === "semantic_dialog_open");
				expect(found).toBeDefined();
				return found!;
			});
			expect(open.options).toEqual({ stayOpen: true });
			rpc.send({ type: "semantic_dialog_result", id: open.id, key: "dlg", cancelled: true });
			await expect(pending).resolves.toBeUndefined();
		} finally {
			await rpc.cleanup();
		}
	});

	it("closeSemanticDialog emits semantic_dialog_close and resolves the pending dialog as undefined", async () => {
		const rpc = await startRpc();
		try {
			rpc.send(ATTACH);
			await waitForResponse("a1");
			const ui = rpc.getUiContext();
			const pending = ui.requestSemanticDialog("dlg", NODE, { stayOpen: true });
			const open = await vi.waitFor(() => {
				const found = parsedOutput().find((r) => r.type === "semantic_dialog_open");
				expect(found).toBeDefined();
				return found!;
			});
			ui.closeSemanticDialog?.("dlg");
			await expect(pending).resolves.toBeUndefined();
			expect(parsedOutput()).toContainEqual({ type: "semantic_dialog_close", id: open.id, key: "dlg" });
		} finally {
			await rpc.cleanup();
		}
	});

	it("resolves a semantic dialog as cancelled when the frontend sends cancelled: true", async () => {
		const rpc = await startRpc();
		try {
			rpc.send(ATTACH);
			await waitForResponse("a1");
			const pending = rpc.getUiContext().requestSemanticDialog("dlg", NODE);
			const open = await vi.waitFor(() => {
				const found = parsedOutput().find((r) => r.type === "semantic_dialog_open");
				expect(found).toBeDefined();
				return found!;
			});
			rpc.send({ type: "semantic_dialog_result", id: open.id, key: "dlg", cancelled: true, value: { ok: 1 } });
			await expect(pending).resolves.toBeUndefined();
		} finally {
			await rpc.cleanup();
		}
	});

	it("resolves a semantic dialog as undefined when the frontend detaches", async () => {
		const rpc = await startRpc();
		try {
			rpc.send(ATTACH);
			await waitForResponse("a1");
			const pending = rpc.getUiContext().requestSemanticDialog("dlg", NODE);
			await vi.waitFor(() => expect(parsedOutput().some((r) => r.type === "semantic_dialog_open")).toBe(true));
			rpc.send({ id: "d1", type: "ui_detach" });
			await waitForResponse("d1");
			await expect(pending).resolves.toBeUndefined();
		} finally {
			await rpc.cleanup();
		}
	});

	it("keeps legacy viewport_resize-only clients working without ui_flush", async () => {
		const rpc = await startRpc();
		try {
			rpc.send({ type: "viewport_resize", columns: 80, rows: 24, capabilities: { semantic: true } });
			rpc.getUiContext().setSemanticSurface("s", "footer", NODE);
			await new Promise((r) => setTimeout(r, 5));
			expect(
				parsedOutput().some((r) => r.type === "extension_ui_request" && r.method === "setSemanticSurface"),
			).toBe(true);
			expect(parsedOutput().some((r) => r.type === "ui_flush")).toBe(false);
		} finally {
			await rpc.cleanup();
		}
	});
});

describe("RPC UI protocol hardening", () => {
	afterEach(() => {
		rpcIo.outputLines = [];
		rpcIo.lineHandler = undefined;
	});

	it("coalesces two surface mutations into exactly one new ui_flush after the mutations", async () => {
		const rpc = await startRpc();
		try {
			rpc.send(ATTACH);
			await waitForResponse("a1");
			await new Promise((r) => setTimeout(r, 5));
			const before = parsedOutput().filter((r) => r.type === "ui_flush").length;
			const start = parsedOutput().length;

			rpc.getUiContext().setSemanticSurface("s", "footer", NODE);
			rpc.getUiContext().setSemanticSurface("t", "footer", NODE);
			await new Promise((r) => setTimeout(r, 5));

			const after = parsedOutput();
			const flushes = after.filter((r) => r.type === "ui_flush");
			expect(flushes.length).toBe(before + 1);
			const flushIndex = after.findIndex((r, i) => i >= start && r.type === "ui_flush");
			const mutationIndexes = after
				.map((r, i) => (r.method === "setSemanticSurface" && i >= start ? i : -1))
				.filter((i) => i >= 0);
			expect(mutationIndexes).toHaveLength(2);
			expect(mutationIndexes.every((i) => i < flushIndex)).toBe(true);
		} finally {
			await rpc.cleanup();
		}
	});

	it("replays status entries and re-opens existing overlays on ui_resync", async () => {
		const rpc = await startRpc();
		try {
			rpc.send(ATTACH);
			await waitForResponse("a1");
			rpc.getUiContext().setStatus("k", "busy");
			rpc.getUiContext().setSemanticSurface("s", "header", NODE);
			rpc.send({ id: "r1", type: "ui_resync" });
			await waitForResponse("r1");
			const records = parsedOutput();
			expect(records.some((r) => r.method === "setStatus" && r.statusKey === "k" && r.statusText === "busy")).toBe(
				true,
			);
			expect(records.some((r) => r.method === "setStatus" && r.statusKey === "k")).toBe(true);
			expect(records.filter((r) => r.method === "setStatus" && r.statusKey === "k").length).toBe(2);
		} finally {
			await rpc.cleanup();
		}
	});

	it("replays working visibility and message on ui_resync before the closing ui_flush", async () => {
		const rpc = await startRpc();
		try {
			rpc.send(ATTACH);
			await waitForResponse("a1");
			rpc.getUiContext().setWorkingMessage("indexing");
			rpc.getUiContext().setWorkingVisible(false);
			rpc.send({ id: "r1", type: "ui_resync" });
			await waitForResponse("r1");
			const records = parsedOutput();
			const resyncIndex = records.findIndex((r) => r.type === "response" && r.id === "r1");
			const working = records
				.map((r, index) => ({ r, index }))
				.filter(({ r, index }) => index > resyncIndex && r.method === "setWorkingState");
			expect(working.length).toBeGreaterThanOrEqual(1);
			expect(working[0].r).toMatchObject({ visible: false, message: "indexing" });
			const flushIndex = records.findIndex((r, index) => index > resyncIndex && r.type === "ui_flush");
			expect(flushIndex).toBeGreaterThan(working[0].index);
		} finally {
			await rpc.cleanup();
		}
	});

	it("aborts a pending semantic dialog: resolves undefined and emits semantic_dialog_close", async () => {
		const rpc = await startRpc();
		try {
			rpc.send(ATTACH);
			await waitForResponse("a1");
			const pending = rpc.getUiContext().requestSemanticDialog("dlg", NODE);
			const open = await vi.waitFor(() => {
				const found = parsedOutput().find((r) => r.type === "semantic_dialog_open");
				expect(found).toBeDefined();
				return found!;
			});
			rpc.send({ id: "ab1", type: "abort" });
			await waitForResponse("ab1");
			await expect(pending).resolves.toBeUndefined();
			expect(parsedOutput()).toContainEqual({ type: "semantic_dialog_close", id: open.id, key: "dlg" });
		} finally {
			await rpc.cleanup();
		}
	});

	it("pauses UI emissions after explicit ui_detach and replays state on re-attach", async () => {
		const rpc = await startRpc();
		try {
			rpc.send(ATTACH);
			await waitForResponse("a1");
			rpc.send({ id: "d1", type: "ui_detach" });
			await waitForResponse("d1");
			const countBefore = parsedOutput().length;
			rpc.getUiContext().setSemanticSurface("s", "footer", NODE);
			await new Promise((r) => setTimeout(r, 5));
			expect(
				parsedOutput()
					.slice(countBefore)
					.some((r) => r.method === "setSemanticSurface"),
			).toBe(false);

			rpc.send({ ...ATTACH, id: "a2" });
			await waitForResponse("a2");
			expect(parsedOutput().some((r) => r.method === "setSemanticSurface" && r.surfaceKey === "s")).toBe(true);
		} finally {
			await rpc.cleanup();
		}
	});

	it("writes the attach response before replayed surfaces and the closing ui_flush", async () => {
		const rpc = await startRpc();
		try {
			rpc.getUiContext().setSemanticSurface("s", "footer", NODE);
			rpc.send(ATTACH);
			await waitForResponse("a1");
			await new Promise((r) => setTimeout(r, 5));
			const lines = parsedOutput();
			const responseIndex = lines.findIndex((r) => r.type === "response" && r.id === "a1");
			const surfaceIndex = lines.findIndex((r) => r.method === "setSemanticSurface" && r.surfaceKey === "s");
			const flushIndex = lines.findIndex((r) => r.type === "ui_flush");
			expect(responseIndex).toBeGreaterThanOrEqual(0);
			expect(surfaceIndex).toBeGreaterThan(responseIndex);
			expect(flushIndex).toBeGreaterThan(surfaceIndex);
		} finally {
			await rpc.cleanup();
		}
	});

	it("ignores capability-bearing viewport_resize after ui_detach so no dialog opens", async () => {
		const rpc = await startRpc();
		try {
			rpc.send(ATTACH);
			await waitForResponse("a1");
			rpc.send({ id: "d1", type: "ui_detach" });
			await waitForResponse("d1");
			rpc.send({
				type: "viewport_resize",
				columns: 80,
				rows: 24,
				capabilities: { components: true, overlays: true, semantic: true },
			});
			const result = await rpc.getUiContext().requestSemanticDialog("k", NODE);
			expect(result).toBeUndefined();
			expect(parsedOutput().some((r) => r.type === "semantic_dialog_open")).toBe(false);
		} finally {
			await rpc.cleanup();
		}
	});

	it("never opens a blocking dialog for a legacy viewport_resize semantic client that did not ui_attach", async () => {
		const rpc = await startRpc();
		try {
			rpc.send({ type: "viewport_resize", columns: 80, rows: 24, capabilities: { semantic: true } });
			const result = await rpc.getUiContext().requestSemanticDialog("k", NODE);
			expect(result).toBeUndefined();
			expect(parsedOutput().some((r) => r.type === "semantic_dialog_open")).toBe(false);
		} finally {
			await rpc.cleanup();
		}
	});

	it("replays state only after the ui_attach response, even with a pipelined command", async () => {
		const rpc = await startRpc();
		try {
			rpc.getUiContext().setSemanticSurface("s", "header", NODE);
			rpc.send(ATTACH);
			rpc.send({ id: "g1", type: "get_state" });
			await waitForResponse("g1");
			await waitForResponse("a1");
			const lines = parsedOutput();
			const attachIndex = lines.findIndex((r) => r.type === "response" && r.id === "a1");
			const replayIndex = lines.findIndex(
				(r, i) => i > attachIndex && r.type === "extension_ui_request" && r.method === "setSemanticSurface",
			);
			expect(attachIndex).toBeGreaterThanOrEqual(0);
			expect(replayIndex).toBeGreaterThan(attachIndex);
		} finally {
			await rpc.cleanup();
		}
	});

	it("keeps the attach snapshot and closing ui_flush when ui_detach is pipelined in the same chunk", async () => {
		const rpc = await startRpc();
		try {
			rpc.getUiContext().setSemanticSurface("s", "header", NODE);
			rpc.send(ATTACH);
			rpc.send({ id: "d2", type: "ui_detach" });
			await waitForResponse("d2");
			await new Promise((r) => setTimeout(r, 5));
			const lines = parsedOutput();
			const attachIndex = lines.findIndex((r) => r.type === "response" && r.id === "a1");
			const surfaceIndex = lines.findIndex((r) => r.method === "setSemanticSurface" && r.surfaceKey === "s");
			const detachIndex = lines.findIndex((r) => r.type === "response" && r.id === "d2");
			const flushIndex = lines.findIndex((r) => r.type === "ui_flush");
			expect(attachIndex).toBeGreaterThanOrEqual(0);
			expect(surfaceIndex).toBeGreaterThan(attachIndex);
			expect(detachIndex).toBeGreaterThan(surfaceIndex);
			expect(flushIndex).toBeGreaterThan(attachIndex);
		} finally {
			await rpc.cleanup();
		}
	});

	it("resolves a pending dialog as undefined when re-attaching without semantic support, and does not replay it", async () => {
		const rpc = await startRpc();
		try {
			rpc.send(ATTACH);
			await waitForResponse("a1");
			const pending = rpc.getUiContext().requestSemanticDialog("dlg", NODE);
			await vi.waitFor(() => expect(parsedOutput().some((r) => r.type === "semantic_dialog_open")).toBe(true));
			rpc.send({ ...ATTACH, id: "a2", capabilities: { components: true, overlays: true, semantic: false } });
			await waitForResponse("a2");
			await expect(pending).resolves.toBeUndefined();
			const opensAfter = parsedOutput().filter((r) => r.type === "semantic_dialog_open");
			expect(opensAfter).toHaveLength(1);
			const reopened = await rpc.getUiContext().requestSemanticDialog("dlg2", NODE);
			expect(reopened).toBeUndefined();
			expect(parsedOutput().filter((r) => r.type === "semantic_dialog_open")).toHaveLength(1);
		} finally {
			await rpc.cleanup();
		}
	});
});

describe("RPC UI pipelined snapshots and rebind", () => {
	afterEach(() => {
		rpcIo.outputLines = [];
		rpcIo.lineHandler = undefined;
	});

	it("gives each of two pipelined ui_attach snapshots its own ui_flush seq", async () => {
		const rpc = await startRpc();
		try {
			rpc.getUiContext().setSemanticSurface("s", "header", NODE);
			rpc.send(ATTACH);
			rpc.send({ ...ATTACH, id: "a2" });
			await waitForResponse("a2");
			const flushes = parsedOutput().filter((r) => r.type === "ui_flush");
			expect(flushes.map((r) => r.seq)).toEqual([1, 2]);
		} finally {
			await rpc.cleanup();
		}
	});

	it("ends the open dialog and clears surfaces and status on session rebind", async () => {
		const rpc = await startRpc();
		try {
			rpc.send(ATTACH);
			await waitForResponse("a1");
			const ui = rpc.getUiContext();
			ui.setSemanticSurface("s", "header", NODE);
			ui.setStatus("k", "busy");
			const dialog = ui.requestSemanticDialog("dlg", NODE);
			await rpc.rebind();
			await expect(dialog).resolves.toBeUndefined();
			const records = parsedOutput();
			expect(records.some((r) => r.type === "semantic_dialog_close")).toBe(true);
			expect(
				records.some((r) => r.method === "setSemanticSurface" && r.surfaceKey === "s" && r.node === undefined),
			).toBe(true);
			expect(
				records.some((r) => r.method === "setStatus" && r.statusKey === "k" && r.statusText === undefined),
			).toBe(true);
		} finally {
			await rpc.cleanup();
		}
	});

	it("replays static setWidget lines on ui_attach and ui_resync and drops them when cleared", async () => {
		const rpc = await startRpc();
		try {
			const ui = rpc.getUiContext();
			ui.setWidget("banner", ["line one", "line two"], { placement: "aboveEditor" });
			rpcIo.outputLines = [];
			rpc.send(ATTACH);
			await waitForResponse("a1");
			const attachWidgets = parsedOutput().filter(
				(r) => r.type === "extension_ui_request" && r.method === "setWidget" && r.widgetKey === "banner",
			);
			expect(attachWidgets).toHaveLength(1);
			expect(attachWidgets[0].widgetLines).toEqual(["line one", "line two"]);
			expect(attachWidgets[0].widgetPlacement).toBe("aboveEditor");

			ui.setWidget("banner", undefined);
			rpcIo.outputLines = [];
			rpc.send({ id: "r1", type: "ui_resync" });
			await waitForResponse("r1");
			const resyncWidgets = parsedOutput().filter(
				(r) => r.type === "extension_ui_request" && r.method === "setWidget" && r.widgetKey === "banner",
			);
			expect(resyncWidgets).toHaveLength(0);
		} finally {
			await rpc.cleanup();
		}
	});

	it("isolates throwing widget render during ui_attach/ui_resync so one response and ui_flush emit", async () => {
		const rpc = await startRpc();
		try {
			const ui = rpc.getUiContext();
			ui.setWidget("broken", () => ({
				render: () => {
					throw new Error("boom");
				},
				invalidate: () => {},
			}));
			ui.setWidget("healthy", ["still here"]);
			rpcIo.outputLines = [];
			rpc.send({ ...ATTACH, id: "a-throw", capabilities: { components: true, overlays: true, semantic: true } });
			await waitForResponse("a-throw");
			const records = parsedOutput();
			const responses = records.filter((r) => r.type === "response" && r.id === "a-throw");
			expect(responses).toHaveLength(1);
			expect(responses[0].success).toBe(true);
			expect(records.some((r) => r.type === "ui_flush")).toBe(true);
			expect(
				records.some(
					(r) => r.type === "extension_ui_request" && r.method === "setWidget" && r.widgetKey === "healthy",
				),
			).toBe(true);
		} finally {
			await rpc.cleanup();
		}
	});
});

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createExtensionRuntime } from "../src/core/extensions/loader.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import type { ExtensionUIContext } from "../src/core/extensions/types.ts";

const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, "../../../../..");
const cliPath = resolve(testDir, "../src/cli.ts");
const sourceResolverUrl = pathToFileURL(resolve(testDir, "../src/experimental/source-resolver.ts")).href;
const sdkResolverUrl = pathToFileURL(resolve(repoRoot, "tests/helpers/pi-sdk-resolver.mjs")).href;
const tempDirs: string[] = [];

after(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

interface RpcFrame {
	type: string;
	id?: string;
	command?: string;
	success?: boolean;
	data?: Record<string, unknown>;
	method?: string;
	[key: string]: unknown;
}

class RpcTestClient {
	private child;
	private buffer = "";
	private frames: RpcFrame[] = [];
	private waiters: Array<() => void> = [];
	private stderr = "";
	private closed = false;

	constructor(agentDir: string, projectDir: string, extensionPath: string) {
		this.child = spawn(
			process.execPath,
			[
				"--experimental-strip-types",
				"--import",
				sourceResolverUrl,
				cliPath,
				"--mode",
				"rpc",
				"--no-session",
				"--no-extensions",
				"-e",
				extensionPath,
			],
			{
				cwd: projectDir,
				env: {
					...process.env,
					NODE_OPTIONS: `--import ${sdkResolverUrl}`,
					PI_CODING_AGENT_DIR: agentDir,
					PI_OFFLINE: "1",
				},
				stdio: ["pipe", "pipe", "pipe"],
			},
		);

		this.child.stdout.on("data", (chunk: Buffer) => {
			this.buffer += chunk.toString("utf8");
			const lines = this.buffer.split("\n");
			this.buffer = lines.pop() ?? "";
			for (const line of lines) {
				const trimmed = line.trim();
				if (!trimmed) continue;
				this.frames.push(JSON.parse(trimmed) as RpcFrame);
			}
			for (const wake of this.waiters.splice(0)) wake();
		});

		this.child.stderr.on("data", (chunk: Buffer) => {
			this.stderr += chunk.toString("utf8");
		});

		this.child.on("close", () => {
			this.closed = true;
			for (const wake of this.waiters.splice(0)) wake();
		});
	}

	send(obj: Record<string, unknown>): void {
		this.child.stdin.write(`${JSON.stringify(obj)}\n`);
	}

	async waitForFrame(predicate: (frame: RpcFrame) => boolean, timeoutMs = 60_000): Promise<RpcFrame> {
		const deadline = Date.now() + timeoutMs;
		while (true) {
			const idx = this.frames.findIndex(predicate);
			if (idx !== -1) {
				return this.frames.splice(idx, 1)[0]!;
			}
			if (this.closed) {
				throw new Error(`RPC process exited before matching frame. stderr:\n${this.stderr}`);
			}
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				throw new Error(
					`Timed out waiting for RPC frame. Buffered frames: ${JSON.stringify(this.frames)}\nstderr:\n${this.stderr}`,
				);
			}
			await new Promise<void>((resolvePromise) => {
				const timer = setTimeout(() => {
					const wIdx = this.waiters.indexOf(wake);
					if (wIdx !== -1) this.waiters.splice(wIdx, 1);
					resolvePromise();
				}, remaining);
				const wake = () => {
					clearTimeout(timer);
					resolvePromise();
				};
				this.waiters.push(wake);
			});
		}
	}

	async command(id: string, type: string, extra: Record<string, unknown> = {}): Promise<RpcFrame> {
		this.send({ id, type, ...extra });
		return this.waitForFrame((f) => f.type === "response" && f.id === id && f.command === type);
	}

	async close(): Promise<void> {
		if (!this.closed) {
			this.child.stdin.end();
			await new Promise<void>((resolvePromise) => {
				if (this.closed) {
					resolvePromise();
					return;
				}
				this.child.once("close", () => resolvePromise());
				setTimeout(() => {
					this.child.kill("SIGKILL");
					resolvePromise();
				}, 3000);
			});
		}
	}
}

function setupFixture(): { agentDir: string; projectDir: string; extPath: string } {
	const baseTemp = process.env.YOLO_DURABLE_DIR || tmpdir();
	const root = mkdtempSync(join(baseTemp, "pi-rpc-ui-bridge-"));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	const projectDir = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(projectDir, { recursive: true });

	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				fake: {
					baseUrl: "http://127.0.0.1:9/v1",
					api: "openai-completions",
					apiKey: "test",
					models: [{ id: "fake-model" }],
				},
			},
		}),
	);
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ defaultProvider: "fake", defaultModel: "fake-model", enabledModels: ["fake/fake-model"] }),
	);

	const extPath = join(root, "bridge-test-ext.ts");
	writeFileSync(
		extPath,
		`
export default function (pi: any) {
	let footerTui: any = null;
	let footerSeq = 0;
	let headerSeq = 0;
	let widget1Disposed = 0;
	let lastUi: any = null;
	let lastTerminalData: string[] = [];

	pi.on("session_start", (_event: any, ctx: any) => {
		lastUi = ctx.ui;
		ctx.ui.notify(JSON.stringify({ tag: "init_caps", caps: ctx.ui.uiCapabilities }), "info");

		ctx.ui.setFooter((tui: any, _theme: any, footerData: any) => {
			footerTui = tui;
			return {
				render(width: number) {
					return [\`footer:\${width}:\${tui.terminal.rows}:seq=\${footerSeq}:branch=\${footerData.getGitBranch() ?? "none"}\`];
				},
				invalidate() {},
				dispose() {},
			};
		});

		ctx.ui.setHeader((tui: any) => ({
			render(width: number) {
				return [\`header:\${width}:seq=\${headerSeq}\`];
			},
			invalidate() {},
			dispose() {},
		}));

		ctx.ui.setWidget(
			"w1",
			() => ({
				render(width: number) {
					return [\`widget1:\${width}\`];
				},
				invalidate() {},
				dispose() {
					widget1Disposed++;
				},
			}),
			{ placement: "belowEditor" },
		);

		ctx.ui.onTerminalInput((data: string) => {
			lastTerminalData.push(data);
			ctx.ui.notify(JSON.stringify({ tag: "term_input", data }), "info");
			return undefined;
		});
	});

	pi.registerCommand("probe-caps", {
		description: "Report current uiCapabilities and editor text",
		handler: async (_args: string, ctx: any) => {
			ctx.ui.notify(
				JSON.stringify({
					tag: "probe",
					caps: ctx.ui.uiCapabilities,
					editorText: ctx.ui.getEditorText(),
					widget1Disposed,
					lastTerminalData,
				}),
				"info",
			);
		},
	});

	pi.registerCommand("rerender-footer", {
		description: "Bump footer seq and requestRender",
		handler: async () => {
			footerSeq++;
			footerTui?.requestRender();
		},
	});

	pi.registerCommand("overwrite-widget", {
		description: "Overwrite widget w1 with a new factory",
		handler: async (_args: string, ctx: any) => {
			ctx.ui.setWidget(
				"w1",
				() => ({
					render(width: number) {
						return [\`widget1-v2:\${width}\`];
					},
					invalidate() {},
					dispose() {},
				}),
				{ placement: "aboveEditor" },
			);
		},
	});

	pi.registerCommand("clear-widget", {
		description: "Clear widget w1",
		handler: async (_args: string, ctx: any) => {
			ctx.ui.setWidget("w1", undefined);
		},
	});

	pi.registerCommand("clear-footer-header", {
		description: "Clear footer and header",
		handler: async (_args: string, ctx: any) => {
			ctx.ui.setFooter(undefined);
			ctx.ui.setHeader(undefined);
		},
	});

	pi.registerCommand("open-overlay", {
		description: "Open a custom overlay",
		handler: async (_args: string, ctx: any) => {
			const result = await ctx.ui.custom(
				(tui: any, _theme: any, _kb: any, done: (val: any) => void) => {
					let value = "init";
					return {
						render(width: number) {
							return [\`overlay:\${width}:\${value}\`];
						},
						invalidate() {},
						handleInput(data: string) {
							if (data === "x") {
								done({ accepted: value });
								return;
							}
							value = \`got:\${data}\`;
							tui.requestRender();
						},
						dispose() {},
					};
				},
				{ overlay: true, overlayOptions: { width: 42 } },
			);
			ctx.ui.notify(JSON.stringify({ tag: "overlay_result", result: result ?? null }), "info");
		},
	});

	pi.registerCommand("working-state", {
		description: "Update working state",
		handler: async (_args: string, ctx: any) => {
			ctx.ui.setWorkingMessage("Thinking hard...");
			ctx.ui.setWorkingVisible(false);
		},
	});

	let semanticActions: any[] = [];
	let unsubSemantic: (() => void) | undefined;
	pi.on("session_start", (_event: any, ctx: any) => {
		unsubSemantic = ctx.ui.onSemanticAction?.((event: any) => {
			semanticActions.push(event);
			ctx.ui.notify(JSON.stringify({ tag: "semantic_action", event }), "info");
		});
	});

	pi.registerCommand("emit-semantic", {
		description: "Emit semantic surface",
		handler: async (_args: string, ctx: any) => {
			ctx.ui.setSemanticSurface?.("fleet", "aboveEditor", {
				kind: "tree",
				nodes: [{ id: "lane-1", label: "Lane 1", expanded: true }],
				actions: [{ id: "toggle", label: "Toggle" }],
			});
			ctx.ui.notify(JSON.stringify({ tag: "semantic_caps", semantic: ctx.ui.uiCapabilities?.semantic ?? null }), "info");
		},
	});

	pi.registerCommand("clear-semantic", {
		description: "Clear semantic surface and unsubscribe action listener",
		handler: async (_args: string, ctx: any) => {
			ctx.ui.setSemanticSurface?.("fleet", "aboveEditor", undefined);
			unsubSemantic?.();
		},
	});
}
`,
	);

	return { agentDir, projectDir, extPath };
}

describe("RPC declarative UI and remote overlay bridge", () => {
	it("exposes uiCapabilities handshake, defers initial factory render until viewport_resize, and updates get_state", async () => {
		const { agentDir, projectDir, extPath } = setupFixture();
		const client = new RpcTestClient(agentDir, projectDir, extPath);
		try {
			const initNotify = await client.waitForFrame(
				(f) => f.type === "extension_ui_request" && f.method === "notify" && String(f.message).includes("init_caps"),
			);
			const initPayload = JSON.parse(String(initNotify.message));
			assert.deepEqual(initPayload.caps, { components: false, overlays: false });

			const stateBefore = await client.command("s1", "get_state");
			assert.equal(stateBefore.success, true);
			assert.deepEqual(stateBefore.data?.uiCapabilities, { components: false, overlays: false });

			// custom() when overlays === false returns undefined
			await client.command("p-ov-off", "prompt", { message: "/open-overlay" });
			const ovOffNotify = await client.waitForFrame(
				(f) => f.type === "extension_ui_request" && f.method === "notify" && String(f.message).includes("overlay_result"),
			);
			assert.equal(JSON.parse(String(ovOffNotify.message)).result, null);

			// Send viewport_resize handshake enabling components & overlays
			client.send({
				type: "viewport_resize",
				columns: 100,
				rows: 30,
				capabilities: { components: true, overlays: true },
			});

			const footerFrame = await client.waitForFrame(
				(f) => f.type === "extension_ui_request" && f.method === "setFooter",
			);
			assert.ok(Array.isArray(footerFrame.lines));
			assert.match(String((footerFrame.lines as string[])[0]), /^footer:100:30:seq=0:/);

			const headerFrame = await client.waitForFrame(
				(f) => f.type === "extension_ui_request" && f.method === "setHeader",
			);
			assert.deepEqual(headerFrame.lines, ["header:100:seq=0"]);

			const widgetFrame = await client.waitForFrame(
				(f) => f.type === "extension_ui_request" && f.method === "setWidget" && f.widgetKey === "w1",
			);
			assert.deepEqual(widgetFrame.widgetLines, ["widget1:100"]);
			assert.equal(widgetFrame.widgetPlacement, "belowEditor");

			const stateAfter = await client.command("s2", "get_state");
			assert.deepEqual(stateAfter.data?.uiCapabilities, { components: true, overlays: true });
		} finally {
			await client.close();
		}
	});

	it("re-renders footer/header/widgets on requestRender and viewport_resize, disposes overwritten widgets, and supports working state + editor_state + terminal_input", async () => {
		const { agentDir, projectDir, extPath } = setupFixture();
		const client = new RpcTestClient(agentDir, projectDir, extPath);
		try {
			client.send({
				type: "viewport_resize",
				columns: 90,
				rows: 25,
				capabilities: { components: true, overlays: true },
			});
			await client.waitForFrame((f) => f.type === "extension_ui_request" && f.method === "setFooter");
			await client.waitForFrame((f) => f.type === "extension_ui_request" && f.method === "setHeader");
			await client.waitForFrame((f) => f.type === "extension_ui_request" && f.method === "setWidget");

			// requestRender() re-emits footer
			await client.command("p1", "prompt", { message: "/rerender-footer" });
			const rerendered = await client.waitForFrame(
				(f) =>
					f.type === "extension_ui_request" &&
					f.method === "setFooter" &&
					Array.isArray(f.lines) &&
					String(f.lines[0]).includes("seq=1"),
			);
			assert.match(String((rerendered.lines as string[])[0]), /^footer:90:25:seq=1:/);

			// viewport_resize updates width/height and re-emits
			client.send({ type: "viewport_resize", columns: 120, rows: 40 });
			const resizedFooter = await client.waitForFrame(
				(f) =>
					f.type === "extension_ui_request" &&
					f.method === "setFooter" &&
					Array.isArray(f.lines) &&
					String(f.lines[0]).startsWith("footer:120:40:"),
			);
			assert.ok(resizedFooter);

			// Overwrite widget w1 -> disposes old, emits new
			await client.command("p2", "prompt", { message: "/overwrite-widget" });
			const w2 = await client.waitForFrame(
				(f) =>
					f.type === "extension_ui_request" &&
					f.method === "setWidget" &&
					f.widgetKey === "w1" &&
					Array.isArray(f.widgetLines) &&
					f.widgetLines[0] === "widget1-v2:120",
			);
			assert.equal(w2.widgetPlacement, "aboveEditor");

			// editor_state + terminal_input
			client.send({ type: "editor_state", text: "draft prompt text" });
			client.send({ type: "terminal_input", data: "ctrl+g" });
			await client.waitForFrame(
				(f) => f.type === "extension_ui_request" && f.method === "notify" && String(f.message).includes("term_input"),
			);

			await client.command("p3", "prompt", { message: "/probe-caps" });
			const probe = await client.waitForFrame(
				(f) => f.type === "extension_ui_request" && f.method === "notify" && String(f.message).includes('"tag":"probe"'),
			);
			const probeData = JSON.parse(String(probe.message));
			assert.equal(probeData.editorText, "draft prompt text");
			assert.equal(probeData.widget1Disposed, 1);
			assert.deepEqual(probeData.lastTerminalData, ["ctrl+g"]);

			// setWorkingMessage + setWorkingVisible
			await client.command("p4", "prompt", { message: "/working-state" });
			const work1 = await client.waitForFrame(
				(f) => f.type === "extension_ui_request" && f.method === "setWorkingState" && f.message === "Thinking hard...",
			);
			assert.equal(work1.visible, true);
			const work2 = await client.waitForFrame(
				(f) => f.type === "extension_ui_request" && f.method === "setWorkingState" && f.visible === false,
			);
			assert.equal(work2.message, "Thinking hard...");

			// Clear widget, footer, header
			await client.command("p5", "prompt", { message: "/clear-widget" });
			const clearedWidget = await client.waitForFrame(
				(f) => f.type === "extension_ui_request" && f.method === "setWidget" && f.widgetKey === "w1" && f.widgetLines === undefined,
			);
			assert.ok(clearedWidget);

			await client.command("p6", "prompt", { message: "/clear-footer-header" });
			const clearedFooter = await client.waitForFrame(
				(f) => f.type === "extension_ui_request" && f.method === "setFooter" && f.lines === undefined,
			);
			const clearedHeader = await client.waitForFrame(
				(f) => f.type === "extension_ui_request" && f.method === "setHeader" && f.lines === undefined,
			);
			assert.ok(clearedFooter);
			assert.ok(clearedHeader);
		} finally {
			await client.close();
		}
	});

	it("hosts custom() remote overlay lifecycle and ignores unknown/malformed overlay_input safely", async () => {
		const { agentDir, projectDir, extPath } = setupFixture();
		const client = new RpcTestClient(agentDir, projectDir, extPath);
		try {
			client.send({
				type: "viewport_resize",
				columns: 80,
				rows: 24,
				capabilities: { components: true, overlays: true },
			});
			await client.waitForFrame((f) => f.type === "extension_ui_request" && f.method === "setFooter");

			// Malformed/unknown overlay_input before any overlay exists must not crash
			client.send({ type: "overlay_input", id: "nonexistent-id", data: "a" });
			client.send({ type: "overlay_input", id: 123, data: null });

			client.send({ id: "p-ov", type: "prompt", message: "/open-overlay" });
			const openFrame = await client.waitForFrame(
				(f) => f.type === "extension_ui_request" && f.method === "custom_overlay_open",
			);
			const overlayId = String(openFrame.id);
			assert.deepEqual(openFrame.lines, ["overlay:42:init"]);

			// Send overlay_input to update
			client.send({ type: "overlay_input", id: overlayId, data: "hello" });
			const updateFrame = await client.waitForFrame(
				(f) => f.type === "extension_ui_request" && f.method === "custom_overlay_update" && f.id === overlayId,
			);
			assert.deepEqual(updateFrame.lines, ["overlay:42:got:hello"]);

			// Send overlay_input 'x' to trigger done({ accepted: "got:hello" })
			client.send({ type: "overlay_input", id: overlayId, data: "x" });
			const closeFrame = await client.waitForFrame(
				(f) => f.type === "extension_ui_request" && f.method === "custom_overlay_close" && f.id === overlayId,
			);
			assert.ok(closeFrame);

			const resultNotify = await client.waitForFrame(
				(f) => f.type === "extension_ui_request" && f.method === "notify" && String(f.message).includes("overlay_result"),
			);
			assert.deepEqual(JSON.parse(String(resultNotify.message)).result, { accepted: "got:hello" });

			// Verify process is still alive after unknown overlay_input
			const state = await client.command("s-final", "get_state");
			assert.equal(state.success, true);
		} finally {
			await client.close();
		}
	});

	it("preserves live uiCapabilities getter through ExtensionRunner.setUIContext", () => {
		const runner = new ExtensionRunner([], createExtensionRuntime(), process.cwd(), {} as never, {} as never);
		let components = false;
		let overlays = false;
		const ui: ExtensionUIContext = {
			...runner.getUIContext(),
			get uiCapabilities() {
				return { components, overlays };
			},
		};

		runner.setUIContext(ui, "rpc");
		const ctx = runner.createContext();
		assert.deepEqual(ctx.ui.uiCapabilities, { components: false, overlays: false });

		components = true;
		overlays = true;
		assert.deepEqual(ctx.ui.uiCapabilities, { components: true, overlays: true });
	});

	it("supports semantic uiCapabilities negotiation, setSemanticSurface, and semantic_action dispatch", async () => {
		const { agentDir, projectDir, extPath } = setupFixture();
		const client = new RpcTestClient(agentDir, projectDir, extPath);
		try {
			await client.waitForFrame(
				(f) => f.type === "extension_ui_request" && f.method === "notify" && String(f.message).includes("init_caps"),
			);

			// Before semantic capability is advertised, setSemanticSurface is a no-op
			await client.command("p-sem-off", "prompt", { message: "/emit-semantic" });
			const offCaps = await client.waitForFrame(
				(f) => f.type === "extension_ui_request" && f.method === "notify" && String(f.message).includes("semantic_caps"),
			);
			assert.equal(JSON.parse(String(offCaps.message)).semantic, null);

			// Advertise semantic: true via viewport_resize
			client.send({
				type: "viewport_resize",
				columns: 100,
				rows: 30,
				capabilities: { components: true, overlays: true, semantic: true },
			});
			await client.waitForFrame((f) => f.type === "extension_ui_request" && f.method === "setFooter");

			const state = await client.command("s-sem", "get_state");
			assert.deepEqual(state.data?.uiCapabilities, { components: true, overlays: true, semantic: true });

			// Emit semantic surface
			await client.command("p-sem-on", "prompt", { message: "/emit-semantic" });
			const surfaceFrame = await client.waitForFrame(
				(f) => f.type === "extension_ui_request" && f.method === "setSemanticSurface" && f.surfaceKey === "fleet",
			);
			assert.equal(surfaceFrame.slot, "aboveEditor");
			assert.deepEqual(surfaceFrame.node, {
				kind: "tree",
				nodes: [{ id: "lane-1", label: "Lane 1", expanded: true }],
				actions: [{ id: "toggle", label: "Toggle" }],
			});

			// Malformed semantic_action is ignored safely; valid semantic_action is dispatched
			client.send({ type: "semantic_action", surfaceKey: 123, actionId: null });
			client.send({
				type: "semantic_action",
				id: "act-1",
				surfaceKey: "fleet",
				actionId: "toggle",
				targetId: "lane-1",
				payload: { expanded: false },
			});
			const actionNotify = await client.waitForFrame(
				(f) => f.type === "extension_ui_request" && f.method === "notify" && String(f.message).includes("semantic_action"),
			);
			assert.deepEqual(JSON.parse(String(actionNotify.message)).event, {
				id: "act-1",
				surfaceKey: "fleet",
				actionId: "toggle",
				targetId: "lane-1",
				payload: { expanded: false },
			});

			// Clear semantic surface
			await client.command("p-sem-clear", "prompt", { message: "/clear-semantic" });
			const clearFrame = await client.waitForFrame(
				(f) =>
					f.type === "extension_ui_request" &&
					f.method === "setSemanticSurface" &&
					f.surfaceKey === "fleet" &&
					f.node === undefined,
			);
			assert.equal(clearFrame.slot, "aboveEditor");
		} finally {
			await client.close();
		}
	});
});

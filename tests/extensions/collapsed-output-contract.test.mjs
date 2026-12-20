import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ANSI_BG_ESCAPE_RE = /\x1b\[(?:4[0-7]|10[0-7]|48;(?:5;\d+|2;\d+;\d+;\d+))m/;

const fakeTheme = {
	fg: (_token, text) => String(text),
	bg: (token, text) => `\x1b[48;5;236m[${token}]${String(text)}\x1b[49m`,
	bold: (text) => String(text),
	italic: (text) => String(text),
	dim: (text) => String(text),
};

describe("collapsed extension output contract", () => {
	it("Pi core enforces opt-out activity folding and 1-line collapsed clamping without background fills", () => {
		const customMessageSrc = fs.readFileSync(
			path.join(REPO_ROOT, "forks/pi/packages/coding-agent/src/modes/interactive/components/custom-message.ts"),
			"utf8",
		);
		const customEntrySrc = fs.readFileSync(
			path.join(REPO_ROOT, "forks/pi/packages/coding-agent/src/modes/interactive/components/custom-entry.ts"),
			"utf8",
		);
		assert.match(customMessageSrc, /export function clampCollapsedExtensionLines/);
		assert.match(customMessageSrc, /!this\._expanded && !communication \? clampCollapsedExtensionLines/);
		assert.match(customEntrySrc, /clampCollapsedExtensionLines/);
		assert.match(customEntrySrc, /!this\._expanded && !communication \? clampCollapsedExtensionLines/);
	});

	it("first-party extensions register compact <=1-line entry renderers with zero background fills", async () => {
		const extDir = path.join(REPO_ROOT, "extensions");
		const files = fs
			.readdirSync(extDir)
			.filter((name) => name.endsWith(".ts") && !name.endsWith(".d.ts"));

		const samplePayloads = {
			"working-stopwatch.ts": {
				customType: "foreground-run-v1",
				data: {
					version: 1,
					basis: "monotonic-foreground-settlement",
					outcome: "interrupted",
					startedAt: 1000,
					endedAt: 13_345,
					durationMs: 12_345,
				},
			},
			"queued-message-watch.ts": {
				customType: "queued-message-watch",
				data: { message: "check build", queuedAt: Date.now() },
			},
			"session-lifecycle.ts": {
				customType: "session-lifecycle",
				data: { event: "resumed", at: Date.now() },
			},
		};

		let checkedRenderers = 0;
		for (const file of files) {
			const fullPath = path.join(extDir, file);
			const src = fs.readFileSync(fullPath, "utf8");
			if (!src.includes("registerEntryRenderer") && !src.includes("registerMessageRenderer")) continue;

			const mod = await import(fullPath);
			const init = mod.default;
			if (typeof init !== "function") continue;

			const entryRenderers = new Map();
			const messageRenderers = new Map();
			const stubPi = {
				on() {},
				registerCommand() {},
				registerTool() {},
				registerShortcut() {},
				registerFlag() {},
				getFlag() {},
				appendEntry() {},
				sendMessage() {},
				registerEntryRenderer(type, fn) {
					entryRenderers.set(type, fn);
				},
				registerMessageRenderer(type, fn) {
					messageRenderers.set(type, fn);
				},
				events: { on() { return () => {}; }, emit() {} },
			};

			try {
				init(stubPi);
			} catch {
				// Extensions requiring runtime-only dependencies are still protected by Pi core's structural clamp.
				continue;
			}

			const sample = samplePayloads[file];
			for (const [type, renderer] of entryRenderers) {
				const comp = renderer(sample ?? { customType: type, data: {} }, { expanded: false }, fakeTheme);
				if (!comp) continue;
				const lines = comp.render(80);
				checkedRenderers++;
				assert.ok(
					lines.length <= 1,
					`extensions/${file} entryRenderer("${type}") emitted ${lines.length} lines when collapsed (max 1)`,
				);
				for (const line of lines) {
					assert.ok(
						!ANSI_BG_ESCAPE_RE.test(line),
						`extensions/${file} entryRenderer("${type}") emitted an ANSI background fill when collapsed`,
					);
				}
			}

			for (const [type, renderer] of messageRenderers) {
				const comp = renderer(
					{ customType: type, content: "sample", details: {}, display: true, timestamp: Date.now() },
					{ expanded: false, outputPad: 1 },
					fakeTheme,
				);
				if (!comp) continue;
				const lines = comp.render(80);
				checkedRenderers++;
				assert.ok(
					lines.length <= 1,
					`extensions/${file} messageRenderer("${type}") emitted ${lines.length} lines when collapsed (max 1)`,
				);
				for (const line of lines) {
					assert.ok(
						!ANSI_BG_ESCAPE_RE.test(line),
						`extensions/${file} messageRenderer("${type}") emitted an ANSI background fill when collapsed`,
					);
				}
			}
		}

		assert.ok(checkedRenderers >= 1, "expected at least one first-party extension renderer to be exercised");
	});

	it("forked pi-background-tasks and pi-subagents avoid multi-line collapsed cards and customMessageBg fills", () => {
		const bgTuiSrc = fs.readFileSync(path.join(REPO_ROOT, "forks/pi-background-tasks/tui.ts"), "utf8");
		assert.match(
			bgTuiSrc,
			/if \(!options\.expanded\) \{[\s\S]*?return new TruncatedText\(/,
			"pi-background-tasks renderCompletionMessage must return a 1-line TruncatedText when collapsed",
		);

		const subagentMsgSrc = fs.readFileSync(
			path.join(REPO_ROOT, "forks/pi-subagents/src/tui/subagent-messages.ts"),
			"utf8",
		);
		assert.ok(
			!subagentMsgSrc.includes('theme.bg("customMessageBg"'),
			"pi-subagents subagent-messages.ts must not paint customMessageBg fill stripes",
		);
	});
});

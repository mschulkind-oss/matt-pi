#!/usr/bin/env node
/**
 * Real-PTY headless visual QA harness for pi-native-tui.
 *
 * Exercises EVERY displayable pi-native-tui surface across 10 scenarios
 * (120x36 standard + 80x24 narrow):
 *   01-startup-empty              - Animated banner, wrapped warning, semantic footer
 *   02-slash-autocomplete         - '/' command autocomplete popup
 *   03-model-picker-search        - /model overlay + live type-to-search
 *   04-resume-picker              - /resume session picker
 *   05-rich-transcript-all        - Headings, bold/italic/inline code, GFM table,
 *                                   blockquote, OSC-8 link, fenced code, mermaid,
 *                                   collapsed read/multiline-bash/edit/error tool cards,
 *                                   semantic todo-list + subagents-fleet widgets,
 *                                   high-context warning footer (184k/200k (92%) ↻2),
 *                                   plus typed editor text
 *   06-expanded-tools-and-diff    - Ctrl+O expanded tool cards + green/red unified diff
 *   07-live-streaming-and-working - Live streaming thinking + unclosed code fence + running tool
 *   08-scrolled-up-and-scrollbar  - PgUp scrolled-up transcript + scrollbar + stationary chrome
 *   09-settings-picker            - /settings interactive overlay
 *   10-narrow-80x24-stress        - Full rich transcript + widgets + footer + typing at 80x24
 *
 * Outputs .txt, .svg, and .png (via headless Chromium on a warm #1f201a canvas)
 * under $YOLO_DURABLE_DIR/native-tui-qa/ and enforces hard structural/color assertions.
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { frameToSvg } from "./storybook/frame-to-svg.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const ANSI16 = [
	"#1f2335", "#f7768e", "#9ece6a", "#e0af68",
	"#7aa2f7", "#bb9af7", "#7dcfff", "#c0caf5",
	"#414868", "#f7768e", "#9ece6a", "#e0af68",
	"#7aa2f7", "#bb9af7", "#7dcfff", "#ffffff",
];

function ansi256ToHex(n) {
	if (n < 16) return ANSI16[n] || "#c0caf5";
	if (n >= 232) {
		const v = 8 + (n - 232) * 10;
		const h = v.toString(16).padStart(2, "0");
		return `#${h}${h}${h}`;
	}
	const idx = n - 16;
	const r = Math.floor(idx / 36);
	const g = Math.floor((idx % 36) / 6);
	const b = idx % 6;
	const vals = [0, 95, 135, 175, 215, 255];
	return `#${vals[r].toString(16).padStart(2, "0")}${vals[g].toString(16).padStart(2, "0")}${vals[b].toString(16).padStart(2, "0")}`;
}

class VTScreen {
	constructor(cols, rows) {
		this.cols = cols;
		this.rows = rows;
		this.reset();
	}

	reset() {
		this.cx = 0;
		this.cy = 0;
		this.savedCx = 0;
		this.savedCy = 0;
		this.scrollTop = 0;
		this.scrollBottom = this.rows - 1;
		this.autowrap = true;
		this.style = { fg: "", bg: "", bold: false, dim: false, italic: false, underline: false };
		this.grid = Array.from({ length: this.rows }, () => this._blankRow());
	}

	_blankCell(useBg = false) {
		return { ch: " ", fg: "", bg: useBg ? this.style.bg : "", bold: false, dim: false, italic: false, underline: false };
	}

	_blankRow() {
		return Array.from({ length: this.cols }, () => this._blankCell());
	}

	_scrollUp(n = 1, top = this.scrollTop, bottom = this.scrollBottom) {
		for (let i = 0; i < n; i++) {
			this.grid.splice(top, 1);
			this.grid.splice(bottom, 0, this._blankRow());
		}
	}

	_scrollDown(n = 1, top = this.scrollTop, bottom = this.scrollBottom) {
		for (let i = 0; i < n; i++) {
			this.grid.splice(bottom, 1);
			this.grid.splice(top, 0, this._blankRow());
		}
	}

	_putChar(ch) {
		if (this.cx >= this.cols) {
			if (!this.autowrap) {
				this.cx = this.cols - 1;
			} else {
				this.cx = 0;
				if (this.cy === this.scrollBottom) {
					this._scrollUp(1, this.scrollTop, this.scrollBottom);
				} else if (this.cy < this.rows - 1) {
					this.cy++;
				} else {
					this._scrollUp(1);
					this.cy = this.rows - 1;
				}
			}
		}
		if (this.cy >= 0 && this.cy < this.rows && this.cx >= 0 && this.cx < this.cols) {
			this.grid[this.cy][this.cx] = {
				ch,
				fg: this.style.fg,
				bg: this.style.bg,
				bold: this.style.bold,
				dim: this.style.dim,
				italic: this.style.italic,
				underline: this.style.underline,
			};
		}
		this.cx++;
	}

	_applySGR(params) {
		const nums = params === "" ? [0] : params.split(/[;:]/).map((x) => (x === "" ? 0 : Number.parseInt(x, 10)));
		for (let i = 0; i < nums.length; i++) {
			const n = nums[i];
			if (n === 0) {
				this.style = { fg: "", bg: "", bold: false, dim: false, italic: false, underline: false };
			} else if (n === 1) this.style.bold = true;
			else if (n === 2) this.style.dim = true;
			else if (n === 3) this.style.italic = true;
			else if (n === 4) this.style.underline = true;
			else if (n === 22) {
				this.style.bold = false;
				this.style.dim = false;
			} else if (n === 23) this.style.italic = false;
			else if (n === 24) this.style.underline = false;
			else if (n === 39) this.style.fg = "";
			else if (n === 49) this.style.bg = "";
			else if (n === 38 && nums[i + 1] === 2 && i + 4 < nums.length) {
				this.style.fg = `rgb(${nums[i + 2]},${nums[i + 3]},${nums[i + 4]})`;
				i += 4;
			} else if (n === 48 && nums[i + 1] === 2 && i + 4 < nums.length) {
				this.style.bg = `rgb(${nums[i + 2]},${nums[i + 3]},${nums[i + 4]})`;
				i += 4;
			} else if (n === 38 && nums[i + 1] === 5 && i + 2 < nums.length) {
				this.style.fg = ansi256ToHex(nums[i + 2]);
				i += 2;
			} else if (n === 48 && nums[i + 1] === 5 && i + 2 < nums.length) {
				this.style.bg = ansi256ToHex(nums[i + 2]);
				i += 2;
			} else if (n >= 30 && n <= 37) {
				this.style.fg = ANSI16[n - 30];
			} else if (n >= 90 && n <= 97) {
				this.style.fg = ANSI16[n - 90 + 8];
			} else if (n >= 40 && n <= 47) {
				this.style.bg = ANSI16[n - 40];
			} else if (n >= 100 && n <= 107) {
				this.style.bg = ANSI16[n - 100 + 8];
			}
		}
	}

	_applyCSI(params, cmd) {
		const prefix = params[0];
		const isPrivate = prefix === "?" || prefix === "=" || prefix === ">" || prefix === "<";
		const clean = isPrivate ? params.slice(1) : params;
		const p = clean === "" ? [] : clean.split(";").map((x) => (x === "" ? 0 : Number.parseInt(x, 10)));
		const p0 = p[0] || 0;

		if (isPrivate) {
			if (prefix === "?" && (cmd === "h" || cmd === "l")) {
				if (p0 === 1049 || p0 === 1047 || p0 === 47) {
					this.reset();
				} else if (p0 === 7) {
					this.autowrap = cmd === "h";
				}
			}
			return;
		}

		switch (cmd) {
			case "m":
				this._applySGR(clean);
				break;
			case "H":
			case "f": {
				const r = (p[0] || 1) - 1;
				const c = (p[1] || 1) - 1;
				this.cy = Math.max(0, Math.min(this.rows - 1, r));
				this.cx = Math.max(0, Math.min(this.cols - 1, c));
				break;
			}
			case "A":
				this.cy = Math.max(0, this.cy - (p0 || 1));
				break;
			case "B":
				this.cy = Math.min(this.rows - 1, this.cy + (p0 || 1));
				break;
			case "C":
				this.cx = Math.min(this.cols - 1, this.cx + (p0 || 1));
				break;
			case "D":
				this.cx = Math.max(0, this.cx - (p0 || 1));
				break;
			case "G":
			case "`":
				this.cx = Math.max(0, Math.min(this.cols - 1, (p0 || 1) - 1));
				break;
			case "d":
				this.cy = Math.max(0, Math.min(this.rows - 1, (p0 || 1) - 1));
				break;
			case "E":
				this.cy = Math.min(this.rows - 1, this.cy + (p0 || 1));
				this.cx = 0;
				break;
			case "F":
				this.cy = Math.max(0, this.cy - (p0 || 1));
				this.cx = 0;
				break;
			case "J": {
				if (p0 === 2 || p0 === 3) {
					this.grid = Array.from({ length: this.rows }, () => this._blankRow());
				} else if (p0 === 0) {
					for (let c = this.cx; c < this.cols; c++) this.grid[this.cy][c] = this._blankCell(true);
					for (let r = this.cy + 1; r < this.rows; r++) this.grid[r] = this._blankRow();
				} else if (p0 === 1) {
					for (let r = 0; r < this.cy; r++) this.grid[r] = this._blankRow();
					for (let c = 0; c <= this.cx && c < this.cols; c++) this.grid[this.cy][c] = this._blankCell(true);
				}
				break;
			}
			case "K": {
				if (p0 === 0) {
					for (let c = this.cx; c < this.cols; c++) this.grid[this.cy][c] = this._blankCell(true);
				} else if (p0 === 1) {
					for (let c = 0; c <= this.cx && c < this.cols; c++) this.grid[this.cy][c] = this._blankCell(true);
				} else if (p0 === 2) {
					for (let c = 0; c < this.cols; c++) this.grid[this.cy][c] = this._blankCell(true);
				}
				break;
			}
			case "X": {
				const n = p0 || 1;
				for (let c = this.cx; c < Math.min(this.cols, this.cx + n); c++) {
					this.grid[this.cy][c] = this._blankCell(true);
				}
				break;
			}
			case "L": {
				const n = p0 || 1;
				if (this.cy >= this.scrollTop && this.cy <= this.scrollBottom) {
					this._scrollDown(n, this.cy, this.scrollBottom);
				}
				break;
			}
			case "M": {
				const n = p0 || 1;
				if (this.cy >= this.scrollTop && this.cy <= this.scrollBottom) {
					this._scrollUp(n, this.cy, this.scrollBottom);
				}
				break;
			}
			case "S":
				this._scrollUp(p0 || 1);
				break;
			case "T":
				this._scrollDown(p0 || 1);
				break;
			case "r": {
				const top = (p[0] || 1) - 1;
				const bot = (p[1] || this.rows) - 1;
				this.scrollTop = Math.max(0, Math.min(this.rows - 1, top));
				this.scrollBottom = Math.max(this.scrollTop, Math.min(this.rows - 1, bot));
				this.cx = 0;
				this.cy = 0;
				break;
			}
			case "P": {
				const n = p0 || 1;
				const row = this.grid[this.cy];
				row.splice(this.cx, n);
				while (row.length < this.cols) row.push(this._blankCell());
				break;
			}
			case "@": {
				const n = p0 || 1;
				const row = this.grid[this.cy];
				for (let k = 0; k < n; k++) row.splice(this.cx, 0, this._blankCell());
				row.length = this.cols;
				break;
			}
			case "I": {
				const n = p0 || 1;
				for (let k = 0; k < n; k++) this.cx = Math.min(this.cols - 1, (Math.floor(this.cx / 8) + 1) * 8);
				break;
			}
			case "Z": {
				const n = p0 || 1;
				for (let k = 0; k < n; k++) this.cx = Math.max(0, (Math.ceil(this.cx / 8) - 1) * 8);
				break;
			}
			case "b": {
				const n = p0 || 1;
				const prev = this.cx > 0 ? this.grid[this.cy][this.cx - 1]?.ch || " " : " ";
				for (let k = 0; k < n; k++) this._putChar(prev);
				break;
			}
			case "s":
				this.savedCx = this.cx;
				this.savedCy = this.cy;
				break;
			case "u":
				this.cx = this.savedCx;
				this.cy = this.savedCy;
				break;
		}
	}

	feed(str) {
		for (let i = 0; i < str.length; ) {
			const code = str.codePointAt(i);
			const ch = String.fromCodePoint(code);
			const step = ch.length;

			if (ch === "\x1b") {
				const next = str[i + 1];
				if (next === "[") {
					let j = i + 2;
					while (j < str.length && !/[a-zA-Z@`]/.test(str[j])) j++;
					if (j < str.length) {
						this._applyCSI(str.slice(i + 2, j), str[j]);
						i = j + 1;
						continue;
					}
				} else if (next === "]") {
					let j = i + 2;
					while (j < str.length) {
						if (str[j] === "\x07") {
							j++;
							break;
						}
						if (str[j] === "\x1b" && str[j + 1] === "\\") {
							j += 2;
							break;
						}
						j++;
					}
					i = j;
					continue;
				} else if (next === "M") {
					if (this.cy === this.scrollTop) {
						this._scrollDown(1, this.scrollTop, this.scrollBottom);
					} else if (this.cy > 0) {
						this.cy--;
					}
					i += 2;
					continue;
				} else if (next) {
					i += 2;
					continue;
				}
			}

			if (ch === "\r") {
				this.cx = 0;
			} else if (ch === "\n") {
				if (this.cy === this.scrollBottom) {
					this._scrollUp(1, this.scrollTop, this.scrollBottom);
				} else if (this.cy < this.rows - 1) {
					this.cy++;
				} else {
					this._scrollUp(1);
					this.cy = this.rows - 1;
				}
			} else if (ch === "\b") {
				this.cx = Math.max(0, this.cx - 1);
			} else if (ch === "\t") {
				this.cx = Math.min(this.cols - 1, (Math.floor(this.cx / 8) + 1) * 8);
			} else if (code >= 0x20) {
				this._putChar(ch);
			}
			i += step;
		}
	}

	toText() {
		return this.grid.map((row) => row.map((c) => c.ch).join("").replace(/\s+$/, "")).join("\n");
	}

	toFrame(id, title) {
		return {
			id,
			title,
			surface: "native-tui",
			width: this.cols,
			height: this.rows,
			rows: this.grid.map((row) => ({
				cells: row.map((c) => ({
					ch: c.ch,
					fg: c.fg || undefined,
					bg: c.bg || undefined,
					bold: c.bold || undefined,
					dim: c.dim || undefined,
					italic: c.italic || undefined,
					underline: c.underline || undefined,
				})),
			})),
		};
	}
}

/** Every captured full-screen frame, in capture order, for --emit-json. */
const emittedFrames = [];

/** Serializable Frame with trailing blank cells trimmed (they render as background). */
function compactFrame(frame, extra) {
	const isBlank = (c) => c.ch === " " && !c.bg && !c.underline;
	return {
		id: frame.id,
		title: frame.title,
		surface: frame.surface,
		width: frame.width,
		height: frame.height,
		...extra,
		rows: frame.rows.map((row) => {
			const cells = [...row.cells];
			while (cells.length > 0 && isBlank(cells[cells.length - 1])) cells.pop();
			return { cells };
		}),
	};
}

function parseArgs(argv) {
	const opts = {
		cols: 120,
		rows: 36,
		outDir: path.join(process.env.YOLO_DURABLE_DIR || path.join(REPO_ROOT, ".yolo/durable"), "native-tui-qa"),
		bin: "",
		emitJson: "",
	};
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--cols" && argv[i + 1]) opts.cols = Number(argv[++i]);
		else if (argv[i] === "--rows" && argv[i + 1]) opts.rows = Number(argv[++i]);
		else if (argv[i] === "--out-dir" && argv[i + 1]) opts.outDir = path.resolve(argv[++i]);
		else if (argv[i] === "--bin" && argv[i + 1]) opts.bin = path.resolve(argv[++i]);
		else if (argv[i] === "--emit-json" && argv[i + 1]) opts.emitJson = path.resolve(argv[++i]);
	}
	return opts;
}

function writeMockRPCScript(dir, sessionFiles) {
	const scriptPath = path.join(dir, "mock-pi-rpc.mjs");
	const script = `#!/usr/bin/env node
import readline from "node:readline";

const models = [
	{ provider: "anthropic", id: "claude-opus-4-6", name: "Claude Opus 4.6", contextWindow: 200000, reasoning: true },
	{ provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", contextWindow: 200000, reasoning: true },
	{ provider: "github-copilot", id: "gemini-4-neon", name: "Neon 4", contextWindow: 1000000, reasoning: true },
	{ provider: "github-copilot", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6 (Copilot)", contextWindow: 200000, reasoning: true },
	{ provider: "openai", id: "gpt-5.4", name: "GPT-5.4", contextWindow: 256000, reasoning: true },
];

let currentModel = models[2];
let resumed = false;

function send(obj) {
	process.stdout.write(JSON.stringify(obj) + "\\n");
}

function emitFooter(pct, tokens, windowSize, tone, compactions) {
	const comp = compactions > 0 ? \` ↻\${compactions}\` : "";
	const filled = Math.round((pct / 100) * 10);
	const bar = "━".repeat(filled) + "━".repeat(10 - filled);
	send({
		type: "extension_ui_request",
		method: "setSemanticSurface",
		surfaceKey: "status-bar",
		slot: "footer",
		node: {
			kind: "metricsBar",
			items: [
				{ id: "dir", value: "matt-pi", tone: "cyan" },
				{ id: "branch", value: "⎇ feat/visual-qa [wt]", tone: "accent" },
				{ id: "git-dirty", value: "●2 ~1 U3 ↑1", tone: "warning" },
				{ id: "auto", value: "AUTO", tone: "error" },
				{ id: "mcp", value: "MCP 3", tone: "muted" },
			],
			right: [
				{ id: "model", value: \`\${currentModel.id} · ◕ med\`, tone: "default" },
				{ id: "context", value: \`\${bar} \${tokens}/\${windowSize} (\${pct}%)\${comp}\`, tone },
				{ id: "totals", value: "↑75k ↓5.1k · $0.65", tone: "muted" },
			],
		},
	});
}

function emitWidgets() {
	send({
		type: "extension_ui_request",
		method: "setSemanticSurface",
		surfaceKey: "todo-list",
		slot: "aboveEditor",
		node: {
			kind: "list",
			title: "Todo List — 2 remaining",
			items: [
				{ id: "1", label: "Build full-screen PTY visual QA matrix", checked: true, badge: "done" },
				{ id: "2", label: "Inspect all 10 rendered PNGs for layout & color regressions", checked: false, detail: "in-progress" },
				{ id: "3", label: "Upgrade live pi-native-tui binary", checked: false },
			],
		},
	});
	send({
		type: "extension_ui_request",
		method: "setSemanticSurface",
		surfaceKey: "subagents-fleet",
		slot: "aboveEditor",
		node: {
			kind: "tree",
			nodes: [
				{
					id: "fleet-root",
					label: "subagents (2 active)",
					status: "running",
					expanded: true,
					children: [
						{ id: "w1", label: "visual-qa-worker", detail: "12s · 4.2k tok", status: "running" },
						{ id: "w2", label: "perf-guard", detail: "3s · 1.1k tok", status: "done" },
					],
				},
			],
		},
	});
}

// Initial startup: emit semantic footer + wrapped warning notification.
setTimeout(() => {
	emitFooter(21, "42k", "200k", "success", 0);
	send({
		type: "extension_ui_request",
		method: "notify",
		notifyType: "warning",
		message: "yolo: the profile enforces yolo's model list for github-copilot, but pi cannot refuse a model outside it there (the list's models do not share one pi api, or pi's own stream for it was not found), so pi --model can still run an unlisted one.",
	});
}, 100);

const richMessages = [
	{ role: "user", content: "Run a comprehensive visual QA pass across markdown, tables, diffs, multiline bash tools, and widgets." },
	{
		role: "assistant",
		content: [
			{
				type: "text",
				text: [
					"## Visual QA Coverage",
					"",
					"Checking **bold**, *italic*, ~~strikethrough~~, inline \`SwitchSession()\`, and [app.go](file:///workspace/app.go).",
					"",
					"> Blockquote: every surface must inherit the terminal's own background cleanly.",
					"",
					"### Surface Matrix",
					"",
					"| Surface | Background | Status |",
					"| --- | --- | --- |",
					"| Inline code | Native terminal | OK |",
					"| Tool cards | Native terminal | OK |",
					"| Unified diffs | Green/red tint | OK |",
					"",
					"1. First numbered item with \`inline_var\`",
					"2. Second numbered item",
					"",
					"\`\`\`toml",
					"packs = [",
					"  { git = \\"https://github.com/mschulkind-oss/matt-pi\\", ref = \\"main\\", local = \\"~/code/matt-pi\\" },",
					"]",
					"\`\`\`",
					"",
					"\`\`\`mermaid",
					"graph LR",
					"  main --> patch_pi",
					"\`\`\`",
				].join("\\n"),
			},
			{ type: "toolCall", id: "tc-read", name: "read", arguments: { path: "yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go" } },
			{ type: "toolCall", id: "tc-read-2", name: "read", arguments: { path: "yolo-packs/pi-native-tui/src/internal/markdown/render.go" } },
			{ type: "toolCall", id: "tc-read-3", name: "read", arguments: { path: "yolo-packs/pi-native-tui/src/cmd/pi-native-tui/picker.go" } },
			{ type: "toolCall", id: "tc-bash", name: "bash", arguments: { command: "echo \\"=== 1. Live pi checks ===\\"\\nrg -l \\"requestImmediateViewRender|detectScrollDrift\\" /home/agent/.local/share/pi-fork/\\necho \\"=== 2. Live footer.ts ===\\"" } },
			{ type: "toolCall", id: "tc-edit", name: "edit", arguments: { path: "yolo-packs/pi-native-tui/src/internal/markdown/toolcard.go" } },
			{ type: "toolCall", id: "tc-err", name: "bash", arguments: { command: "exit 1" } },
		],
	},
	{ role: "toolResult", toolCallId: "tc-read", toolName: "read", content: [{ type: "text", text: "Read 120 lines of app.go" }], isError: false },
	{ role: "toolResult", toolCallId: "tc-read-2", toolName: "read", content: [{ type: "text", text: "Read 461 lines of render.go" }], isError: false },
	{ role: "toolResult", toolCallId: "tc-read-3", toolName: "read", content: [{ type: "text", text: "Read 474 lines of picker.go" }], isError: false },
	{ role: "toolResult", toolCallId: "tc-bash", toolName: "bash", content: [{ type: "text", text: "=== 1. Live pi checks ===\\n/home/agent/.local/share/pi-fork/dist/layout.js\\n=== 2. Live footer.ts ===\\n253: const hasCounts =" }], isError: false },
	{ role: "toolResult", toolCallId: "tc-edit", toolName: "edit", content: [{ type: "text", text: "--- a/toolcard.go\\n+++ b/toolcard.go\\n@@ -20,3 +20,3 @@\\n-header := padSurfaceLine(title, bgToolCard, width)\\n+header := title + strings.Repeat(\\" \\", gap) + statusStr" }], isError: false },
	{ role: "toolResult", toolCallId: "tc-err", toolName: "bash", content: [{ type: "text", text: "Command exited with code 1" }], isError: true },
];

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
	let msg;
	try { msg = JSON.parse(line); } catch { return; }
	const id = msg.id;
	switch (msg.type) {
		case "get_state":
			send({
				id, type: "response", command: "get_state", success: true,
				data: {
					model: currentModel,
					thinkingLevel: "medium",
					sessionId: resumed ? "qa-session-1" : "new-session",
					sessionName: resumed ? "Native TUI Visual QA Session" : "",
					steeringMode: "one-at-a-time",
					followUpMode: "one-at-a-time",
					autoCompactionEnabled: true,
					autoRetryEnabled: true,
					messageCount: resumed ? richMessages.length : 0,
				},
			});
			break;
		case "get_available_models":
			send({ id, type: "response", command: "get_available_models", success: true, data: { models } });
			break;
		case "get_commands":
			send({
				id, type: "response", command: "get_commands", success: true,
				data: {
					commands: [
						{ name: "model", description: "Switch active model" },
						{ name: "resume", description: "Resume a saved session" },
						{ name: "settings", description: "Configure thinking & compaction" },
						{ name: "compact", description: "Compact session context" },
						{ name: "new", description: "Start a fresh session" },
					],
				},
			});
			break;
		case "set_model":
			currentModel = models.find((m) => m.provider === msg.provider && m.id === msg.modelId) || currentModel;
			send({ id, type: "response", command: "set_model", success: true, data: currentModel });
			break;
		case "switch_session":
			resumed = true;
			send({ id, type: "response", command: "switch_session", success: true, data: { cancelled: false } });
			setTimeout(() => {
				emitWidgets();
				emitFooter(92, "184k", "200k", "error", 2);
			}, 40);
			break;
		case "get_messages":
			send({
				id, type: "response", command: "get_messages", success: true,
				data: { messages: resumed ? richMessages : [] },
			});
			break;
		case "prompt":
			send({ id, type: "response", command: "prompt", success: true, data: {} });
			if (msg.message === "qa:confirm") {
				send({ id: "dlg-confirm", type: "extension_ui_request", method: "confirm", title: "Confirm Deployment", message: "Deploy pi-native-tui to production?" });
				break;
			}
			if (msg.message === "qa:input") {
				send({ id: "dlg-input", type: "extension_ui_request", method: "input", title: "Branch Name", message: "Enter target branch:" });
				break;
			}
			if (msg.message === "qa:select") {
				send({ id: "dlg-select", type: "extension_ui_request", method: "select", title: "Select Target", options: ["staging", "production", "canary"] });
				break;
			}
			if (msg.message === "qa:editor") {
				send({ id: "dlg-editor", type: "extension_ui_request", method: "editor", title: "Commit Message", message: "Edit commit message:" });
				break;
			}
			if (msg.message === "qa:custom-overlay") {
				send({
					type: "extension_ui_request",
					method: "custom_overlay_open",
					id: "qa-custom-ov",
					lines: [
						"Custom Overlay Title",
						"Status: All PTY checks active",
						"Press Esc to close overlay",
					],
				});
				break;
			}
			if (msg.message === "qa:semantic-overlay") {
				send({
					type: "extension_ui_request",
					method: "setSemanticSurface",
					surfaceKey: "qa-sem-overlay",
					slot: "overlay",
					node: {
						kind: "panel",
						title: "Semantic Table & Diff Overlay",
						children: [
							{
								kind: "table",
								columns: ["Surface", "Viewport", "State"],
								rows: [
									{ id: "r1", cells: ["GFM Table", "120x36", "aligned"] },
									{ id: "r2", cells: ["Picker", "120x36", "continuous"] },
								],
							},
							{
								kind: "diff",
								title: "toolcard.go",
								hunks: [
									"@@ -20,2 +20,2 @@\\n-oldLine := true\\n+newLine := false",
								],
							},
						],
						actions: [{ id: "dismiss", label: "Close", shortcut: "esc" }],
					},
				});
				break;
			}
			if (msg.message === "qa:semantic-widgets") {
				send({
					type: "extension_ui_request",
					method: "setSemanticSurface",
					surfaceKey: "qa-table-widget",
					slot: "aboveEditor",
					node: {
						kind: "table",
						columns: ["Widget", "Slot", "Check"],
						rows: [
							{ id: "w1", cells: ["table", "aboveEditor", "pass"] },
							{ id: "w2", cells: ["diff", "aboveEditor", "pass"] },
						],
					},
				});
				send({
					type: "extension_ui_request",
					method: "setSemanticSurface",
					surfaceKey: "qa-diff-widget",
					slot: "aboveEditor",
					node: {
						kind: "diff",
						title: "diff.go",
						hunks: ["@@ -44,2 +44,2 @@\\n-bgCodeSurface\\n+terminalNativeBg"],
					},
				});
				break;
			}
			// Simulate live streaming: thinking + unclosed code fence + running tool + Working spinner.
			send({ type: "agent_start" });
			send({ type: "extension_ui_request", method: "setWorkingMessage", message: "Streaming live response…" });
			send({ type: "message_start", message: { role: "assistant", content: [] } });
			send({
				type: "message_update",
				assistantMessageEvent: { type: "thinking_delta", delta: "Checking streaming fence and running tool card..." },
			});
			send({
				type: "message_update",
				assistantMessageEvent: { type: "text_delta", delta: "Streaming a live Go snippet:\\n\\n\`\`\`go\\nfunc liveCheck() bool {\\n\\treturn true\\n" },
			});
			send({
				type: "tool_execution_start",
				toolCallId: "tc-live-1",
				toolName: "bash",
				args: { command: "go test -race ./..." },
			});
			break;
		case "overlay_input":
			if (msg.data === "\\x1b") {
				send({ type: "extension_ui_request", method: "custom_overlay_close", id: msg.id });
			}
			break;
		case "semantic_action":
			if (msg.actionId === "dismiss") {
				send({ type: "extension_ui_request", method: "setSemanticSurface", surfaceKey: msg.surfaceKey, node: null });
			}
			break;
		default:
			if (id) send({ id, type: "response", command: msg.type, success: true, data: {} });
	}
});
`;
	fs.writeFileSync(scriptPath, script, { mode: 0o755 });
	return scriptPath;
}

function runPTYScenario(binPath, mockRpcPath, agentDir, workDir, debugLogPath, cols, rows, stepsSpec, lightTheme = false) {
	const pyDriver = `
import fcntl, json, os, pty, select, struct, subprocess, sys, termios, time

bin_path, mock_rpc, agent_dir, work_dir, debug_log, cols, rows, spec_json, light_flag = sys.argv[1:]
cols, rows = int(cols), int(rows)
spec = json.loads(spec_json)
light_theme = light_flag == "1"

master, slave = pty.openpty()
winsize = struct.pack("HHHH", rows, cols, 0, 0)
fcntl.ioctl(slave, termios.TIOCSWINSZ, winsize)

env = os.environ.copy()
env["PI_BIN"] = mock_rpc
env["PI_CODING_AGENT_DIR"] = agent_dir
env["PI_NATIVE_TUI_LOG"] = debug_log
env["TERM"] = "xterm-256color"
env["COLORTERM"] = "truecolor"

proc = subprocess.Popen(
    [bin_path],
    stdin=slave, stdout=slave, stderr=slave,
    cwd=work_dir, env=env, close_fds=True,
)
os.close(slave)

osc11_replied = False

def drain(wait_s):
    global osc11_replied
    end = time.monotonic() + wait_s
    chunks = []
    while time.monotonic() < end:
        rem = max(0.01, end - time.monotonic())
        r, _, _ = select.select([master], [], [], min(0.04, rem))
        if r:
            try:
                data = os.read(master, 65536)
                if not data:
                    break
                if light_theme and not osc11_replied and b"\\x1b]11;?" in data:
                    osc11_replied = True
                    os.write(master, b"\\x1b]11;rgb:ffff/ffff/ffff\\x1b\\\\")
                chunks.append(data)
            except OSError:
                break
    return b"".join(chunks).decode("utf-8", errors="replace")

results = []
for item in spec:
    if item.get("send"):
        os.write(master, item["send"].encode("utf-8"))
    out = drain(item.get("wait", 0.45))
    if item.get("capture", True):
        results.append({"name": item["name"], "output": out})
    else:
        results.append({"name": None, "output": out})

os.write(master, b"\\x03\\x03")
time.sleep(0.12)
proc.terminate()
try:
    proc.wait(timeout=2)
except subprocess.TimeoutExpired:
    proc.kill()
os.close(master)
print(json.dumps(results))
`;
	const res = spawnSync(
		"python3",
		["-c", pyDriver, binPath, mockRpcPath, agentDir, workDir, debugLogPath, String(cols), String(rows), JSON.stringify(stepsSpec), lightTheme ? "1" : "0"],
		{ encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 60_000 }
	);
	if (res.status !== 0) {
		throw new Error(`PTY driver failed (exit ${res.status}): ${res.stderr}`);
	}
	return JSON.parse(res.stdout);
}

function rasterizeSvgToPng(svgPath, pngPath, widthPx, heightPx, bgHex = "#1f201a") {
	const chromium = fs.existsSync("/bin/chromium") ? "/bin/chromium" : fs.existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : null;
	if (!chromium) return false;
	const htmlPath = svgPath.replace(/\.svg$/, ".html");
	const svgContent = fs.readFileSync(svgPath, "utf8");
	fs.writeFileSync(
		htmlPath,
		`<!doctype html><html><head><style>svg.term, text, tspan { font-family: "JetBrains Mono", "Fira Code", "Cascadia Mono", ui-monospace, SFMono-Regular, Menlo, monospace; }</style></head><body style="margin:0;padding:0;background:${bgHex};overflow:hidden;">${svgContent}</body></html>`
	);
	const res = spawnSync(
		chromium,
		[
			"--headless=new",
			"--no-sandbox",
			"--disable-gpu",
			"--disable-dev-shm-usage",
			`--window-size=${widthPx},${heightPx}`,
			`--screenshot=${pngPath}`,
			`file://${htmlPath}`,
		],
		{ stdio: "pipe", timeout: 20_000 }
	);
	return res.status === 0 && fs.existsSync(pngPath);
}

function assertGfmTableAligned(plainText, failures, name) {
	const lines = plainText.split("\n");
	const topIdx = lines.findIndex((l) => l.includes("┌") && l.includes("┬") && l.includes("┐"));
	if (topIdx === -1) return;
	const botIdx = lines.findIndex((l, i) => i > topIdx && l.includes("└") && l.includes("┴") && l.includes("┘"));
	if (botIdx === -1) {
		failures.push(`${name}: GFM table missing bottom border`);
		return;
	}
	const topCols = [];
	for (let i = 0; i < lines[topIdx].length; i++) {
		if ("┌┬┐".includes(lines[topIdx][i])) topCols.push(i);
	}
	const maxTableCol = topCols[topCols.length - 1];
	for (let r = topIdx + 1; r <= botIdx; r++) {
		const line = lines[r];
		const cols = [];
		for (let i = 0; i < line.length && i <= maxTableCol; i++) {
			if ("│├┼┤└┴┘".includes(line[i])) cols.push(i);
		}
		if (JSON.stringify(cols) !== JSON.stringify(topCols)) {
			failures.push(`${name}: GFM table border misaligned at row ${r} (expected cols ${topCols.join(",")}, got ${cols.join(",")})`);
			break;
		}
	}
}

function assertPickerSelectionContinuous(frame, failures, name) {
	for (let r = 0; r < frame.rows.length; r++) {
		const cells = frame.rows[r].cells ?? [];
		const arrowIdx = cells.findIndex((c) => c.ch === "▸");
		if (arrowIdx === -1) continue;
		const rightBorderIdx = cells.findIndex((c, idx) => idx > arrowIdx && c.ch === "│");
		if (rightBorderIdx === -1) continue;
		const selBg = cells[arrowIdx].bg;
		if (!selBg) {
			failures.push(`${name}: picker selected row ${r} has no background color on ▸`);
			return;
		}
		// Every cell from ▸ up to the 1-space padding before right border │ must share selBg.
		for (let c = arrowIdx; c < rightBorderIdx - 1; c++) {
			if (cells[c].bg !== selBg) {
				failures.push(`${name}: picker selection-bar discontinuity at row ${r} col ${c} (got ${cells[c].bg || "none"}, expected ${selBg})`);
				return;
			}
		}
		return;
	}
	failures.push(`${name}: picker selected row (▸) not found`);
}

function runSuite({ binPath, mockRpcPath, agentDir, workDir, debugLogPath, outDir, cols, rows, spec, assertions, failures, lightTheme = false }) {
	const rawSteps = runPTYScenario(binPath, mockRpcPath, agentDir, workDir, debugLogPath, cols, rows, spec, lightTheme);
	const vt = new VTScreen(cols, rows);
	const summary = [];

	const forbiddenNavyBgs = new Set([
		"rgb(22,27,34)",
		"rgb(30,37,48)",
		"rgb(20,25,34)",
		"rgb(30,41,59)",
	]);

	for (const step of rawSteps) {
		vt.feed(step.output);
		if (!step.name) continue;
		const frame = vt.toFrame(step.name, `${step.name} (${cols}x${rows}${lightTheme ? " light" : ""})`);
		emittedFrames.push(compactFrame(frame, { theme: lightTheme ? "light" : "dark" }));
		const txtPath = path.join(outDir, `${step.name}.txt`);
		const svgPath = path.join(outDir, `${step.name}.svg`);
		const pngPath = path.join(outDir, `${step.name}.png`);

		const plainText = vt.toText();
		fs.writeFileSync(txtPath, plainText + "\n");
		let svg = frameToSvg(frame);
		if (lightTheme) {
			svg = svg.replace(/#11131a/gi, "#f6f8fa").replace(/#d8dee9/gi, "#1f2328").replace(/#0[dD]1117/g, "#f6f8fa");
		} else {
			svg = svg.replace(/#0[dD]1117/g, "#1f201a");
		}
		fs.writeFileSync(svgPath, svg);

		const vbMatch = svg.match(/viewBox="0 0 (\d+) (\d+)"/);
		const wPx = vbMatch ? Number(vbMatch[1]) : 1024;
		const hPx = vbMatch ? Number(vbMatch[2]) : 720;
		const hasPng = rasterizeSvgToPng(svgPath, pngPath, wPx, hPx, lightTheme ? "#f6f8fa" : "#1f201a");

		// Global color hygiene check across EVERY frame.
		for (let r = 0; r < frame.rows.length; r++) {
			for (const cell of frame.rows[r].cells ?? []) {
				if (cell.bg && forbiddenNavyBgs.has(cell.bg)) {
					failures.push(`${step.name}: clashing hardcoded navy background ${cell.bg} at row ${r}`);
					break;
				}
			}
		}

		// Global GFM table border alignment check when a table is visible on non-overlay frames.
		const isOverlay = step.name.includes("picker") || step.name.includes("dialog") || step.name.includes("overlay");
		if (!isOverlay) {
			assertGfmTableAligned(plainText, failures, step.name);
		}

		// Per-step structural assertions.
		if (assertions[step.name]) {
			assertions[step.name]({ plainText, frame, failures, name: step.name });
		}

		summary.push({ step: step.name, cols, rows, lightTheme, txtPath, svgPath, pngPath: hasPng ? pngPath : null });
	}
	return summary;
}

function main() {
	const opts = parseArgs(process.argv.slice(2));
	fs.mkdirSync(opts.outDir, { recursive: true });

	const binPath = opts.bin || path.join(opts.outDir, "pi-native-tui");
	if (!opts.bin) {
		execFileSync("go", ["build", "-mod=vendor", "-o", binPath, "./cmd/pi-native-tui"], {
			cwd: path.join(REPO_ROOT, "yolo-packs/pi-native-tui/src"),
			stdio: "inherit",
		});
	}

	const workDir = path.join(opts.outDir, "workspace");
	const agentDir = path.join(opts.outDir, "agent");
	fs.mkdirSync(workDir, { recursive: true });
	const slug = `--${workDir.replace(/^\/+|\/+$/g, "").replace(/[\\/]/g, "-")}--`;
	const sessDir = path.join(agentDir, "sessions", slug);
	fs.mkdirSync(sessDir, { recursive: true });
	const sessFile1 = path.join(sessDir, "2026-12-17T10-00-00Z_qa-session-1.jsonl");
	const sessFile2 = path.join(sessDir, "2026-12-16T09-00-00Z_qa-session-2.jsonl");
	fs.writeFileSync(
		sessFile1,
		[
			JSON.stringify({ type: "session", id: "qa-session-1", timestamp: "2026-12-17T10:00:00Z" }),
			JSON.stringify({ type: "session_info", name: "Native TUI Visual QA Session" }),
		].join("\n") + "\n"
	);
	fs.writeFileSync(
		sessFile2,
		[
			JSON.stringify({ type: "session", id: "qa-session-2", timestamp: "2026-12-16T09:00:00Z" }),
			JSON.stringify({ type: "session_info", name: "Scroll Stability & Perf Investigation" }),
		].join("\n") + "\n"
	);

	const mockRpcPath = writeMockRPCScript(opts.outDir, [sessFile1, sessFile2]);
	const debugLogPath = path.join(opts.outDir, "debug.jsonl");
	if (fs.existsSync(debugLogPath)) fs.unlinkSync(debugLogPath);

	const failures = [];

	const standardSpec = [
		{ name: "01-startup-empty", send: "", wait: 0.75 },
		{ name: "02-slash-autocomplete", send: "/", wait: 0.45 },
		{ name: null, send: "\x1b\x7f", wait: 0.20, capture: false },
		{ name: "03-model-picker-search", send: "/model\r", wait: 0.45, capture: false },
		{ name: "03-model-picker-search", send: "cop son", wait: 0.45 },
		{ name: null, send: "\x1b", wait: 0.15, capture: false },
		{ name: null, send: "\x1b", wait: 0.25, capture: false },
		{ name: "04-resume-picker", send: "/resume\r", wait: 0.45 },
		{ name: null, send: "\r", wait: 0.55, capture: false },
		{ name: "05-rich-transcript-all", send: "typing check ok", wait: 0.45 },
		{ name: "06-expanded-tools-and-diff", send: "\x0f", wait: 0.45 },
		{ name: "08-scrolled-up-and-scrollbar", send: "\x1b[5~\x1b[5~", wait: 0.40 },
		{ name: null, send: "\x1b[6~\x1b[6~", wait: 0.25, capture: false },
		{ name: null, send: "\x15", wait: 0.15, capture: false },
		{ name: "07-live-streaming-and-working", send: "run live stream\r", wait: 0.55 },
		{ name: "09-settings-picker", send: "/settings\r", wait: 0.45 },
		{ name: null, send: "\x1b", wait: 0.20, capture: false },
		{ name: "10-dialog-confirm", send: "qa:confirm\r", wait: 0.45 },
		{ name: null, send: "\x1b", wait: 0.20, capture: false },
		{ name: "11-dialog-input", send: "qa:input\r", wait: 0.45 },
		{ name: null, send: "\x1b", wait: 0.20, capture: false },
		{ name: "12-dialog-select", send: "qa:select\r", wait: 0.45 },
		{ name: null, send: "\x1b", wait: 0.20, capture: false },
		{ name: "13-dialog-editor", send: "qa:editor\r", wait: 0.45 },
		{ name: null, send: "\x1b", wait: 0.20, capture: false },
		{ name: "14-custom-overlay", send: "qa:custom-overlay\r", wait: 0.45 },
		{ name: null, send: "\x1b", wait: 0.20, capture: false },
		{ name: "15-semantic-overlay-table-diff", send: "qa:semantic-overlay\r", wait: 0.45 },
		{ name: null, send: "\x1b", wait: 0.25, capture: false },
		{ name: null, send: "qa:semantic-widgets\r", wait: 0.40, capture: false },
		{ name: "16-semantic-widgets-and-multiline-editor", send: "Line 1: multi-line editor stress\x1b\rLine 2: second line\x1b\rLine 3: third line\x1b\rLine 4: fourth line\x1b\rLine 5: fifth line", wait: 0.45 },
	];

	const standardAssertions = {
		"01-startup-empty": ({ plainText, failures, name }) => {
			if (!plainText.includes("42k/200k (21%)")) failures.push(`${name}: missing semantic footer raw context counts`);
			if (!plainText.includes("feat/visual-qa")) failures.push(`${name}: missing git branch in semantic footer`);
		},
		"03-model-picker-search": ({ frame, failures, name }) => {
			assertPickerSelectionContinuous(frame, failures, name);
		},
		"04-resume-picker": ({ frame, failures, name }) => {
			assertPickerSelectionContinuous(frame, failures, name);
		},
		"05-rich-transcript-all": ({ plainText, failures, name }) => {
			const bottom = plainText.split("\n").slice(-10).join("\n");
			if (!bottom.includes("typing check ok")) failures.push(`${name}: typed editor text pushed off-screen`);
			if (!bottom.includes("184k/200k (92%)")) failures.push(`${name}: semantic high-context footer pushed off-screen`);
			if (!plainText.includes("Todo List")) failures.push(`${name}: semantic todo-list widget missing`);
			if (!plainText.includes("subagents")) failures.push(`${name}: semantic subagents-fleet tree widget missing`);
		},
		"06-expanded-tools-and-diff": ({ plainText, failures, name }) => {
			if (!plainText.includes("+header :=")) failures.push(`${name}: expanded unified diff missing`);
			const bottom = plainText.split("\n").slice(-6).join("\n");
			if (!bottom.includes("184k/200k (92%)")) failures.push(`${name}: footer pushed off-screen when tools expanded`);
		},
		"07-live-streaming-and-working": ({ plainText, failures, name }) => {
			if (!plainText.includes("func liveCheck() bool")) failures.push(`${name}: missing live streamed Go code`);
			if (!plainText.includes("go test -race ./...")) failures.push(`${name}: missing running bash tool card`);
			const bottom = plainText.split("\n").slice(-6).join("\n");
			if (!bottom.includes("184k/200k (92%)")) failures.push(`${name}: footer missing during live streaming`);
		},
		"08-scrolled-up-and-scrollbar": ({ plainText, failures, name }) => {
			const bottom = plainText.split("\n").slice(-6).join("\n");
			if (!bottom.includes("184k/200k (92%)")) failures.push(`${name}: footer missing while scrolled up`);
		},
		"09-settings-picker": ({ frame, failures, name }) => {
			assertPickerSelectionContinuous(frame, failures, name);
		},
		"10-dialog-confirm": ({ plainText, failures, name }) => {
			if (!plainText.includes("Confirm Deployment") || !plainText.includes("[y] Yes")) {
				failures.push(`${name}: confirm dialog missing expected content`);
			}
		},
		"11-dialog-input": ({ plainText, failures, name }) => {
			if (!plainText.includes("Branch Name")) failures.push(`${name}: input dialog missing title`);
		},
		"12-dialog-select": ({ plainText, failures, name }) => {
			if (!plainText.includes("Select Target") || !plainText.includes("staging")) {
				failures.push(`${name}: select dialog missing options`);
			}
		},
		"13-dialog-editor": ({ plainText, failures, name }) => {
			if (!plainText.includes("Commit Message")) failures.push(`${name}: editor dialog missing title`);
		},
		"14-custom-overlay": ({ plainText, failures, name }) => {
			if (!plainText.includes("Custom Overlay Title")) failures.push(`${name}: custom overlay missing content`);
		},
		"15-semantic-overlay-table-diff": ({ plainText, failures, name }) => {
			if (!plainText.includes("Semantic Table & Diff Overlay") || !plainText.includes("GFM Table") || !plainText.includes("+newLine := false")) {
				failures.push(`${name}: semantic overlay table/diff missing expected content`);
			}
		},
		"16-semantic-widgets-and-multiline-editor": ({ plainText, failures, name }) => {
			if (!plainText.includes("aboveEditor") || !plainText.includes("+terminalNativeBg")) {
				failures.push(`${name}: semantic table/diff widgets missing`);
			}
			const bottom = plainText.split("\n").slice(-10).join("\n");
			if (!bottom.includes("Line 5: fifth line")) failures.push(`${name}: 5-line editor input pushed off-screen`);
			if (!bottom.includes("184k/200k (92%)")) failures.push(`${name}: footer pushed off-screen with multiline editor + widgets`);
		},
	};

	const summary = runSuite({
		binPath,
		mockRpcPath,
		agentDir,
		workDir,
		debugLogPath,
		outDir: opts.outDir,
		cols: opts.cols,
		rows: opts.rows,
		spec: standardSpec,
		assertions: standardAssertions,
		failures,
	});

	// Narrow 80x24 stress test!
	const narrowSpec = [
		{ name: null, send: "", wait: 0.45, capture: false },
		{ name: null, send: "/resume\r", wait: 0.40, capture: false },
		{ name: null, send: "\r", wait: 0.55, capture: false },
		{ name: "17-narrow-80x24-stress", send: "narrow editor check", wait: 0.45 },
	];
	const narrowAssertions = {
		"17-narrow-80x24-stress": ({ plainText, failures, name }) => {
			const bottom = plainText.split("\n").slice(-6).join("\n");
			if (!bottom.includes("narrow editor check")) failures.push(`${name}: editor text pushed off-screen at 80x24`);
			if (!bottom.includes("184k/200k") && !bottom.includes("92%")) failures.push(`${name}: footer pushed off-screen at 80x24`);
		},
	};

	summary.push(
		...runSuite({
			binPath,
			mockRpcPath,
			agentDir,
			workDir,
			debugLogPath,
			outDir: opts.outDir,
			cols: 80,
			rows: 24,
			spec: narrowSpec,
			assertions: narrowAssertions,
			failures,
		})
	);

	// Wide 160x42 viewport test!
	const wideSpec = [
		{ name: null, send: "", wait: 0.45, capture: false },
		{ name: null, send: "/resume\r", wait: 0.40, capture: false },
		{ name: null, send: "\r", wait: 0.55, capture: false },
		{ name: null, send: "\x0f", wait: 0.35, capture: false },
		{ name: "18-wide-160x42-stress", send: "wide 160x42 editor check", wait: 0.45 },
	];
	const wideAssertions = {
		"18-wide-160x42-stress": ({ plainText, failures, name }) => {
			if (!plainText.includes("+header :=")) failures.push(`${name}: expanded diff missing at 160x42`);
			const bottom = plainText.split("\n").slice(-6).join("\n");
			if (!bottom.includes("wide 160x42 editor check")) failures.push(`${name}: editor text missing at 160x42`);
			if (!bottom.includes("184k/200k (92%)")) failures.push(`${name}: footer missing at 160x42`);
		},
	};

	summary.push(
		...runSuite({
			binPath,
			mockRpcPath,
			agentDir,
			workDir,
			debugLogPath,
			outDir: opts.outDir,
			cols: 160,
			rows: 42,
			spec: wideSpec,
			assertions: wideAssertions,
			failures,
		})
	);

	// Light-terminal theme (IsDark=false) at 120x36!
	const lightSpec = [
		{ name: null, send: "", wait: 0.55, capture: false },
		{ name: null, send: "/resume\r", wait: 0.40, capture: false },
		{ name: null, send: "\r", wait: 0.55, capture: false },
		{ name: "19-light-theme-transcript", send: "light theme ok", wait: 0.45 },
		{ name: null, send: "\x15", wait: 0.15, capture: false },
		{ name: "20-light-theme-picker", send: "/model\r", wait: 0.45 },
	];
	const lightAssertions = {
		"19-light-theme-transcript": ({ plainText, failures, name }) => {
			const bottom = plainText.split("\n").slice(-6).join("\n");
			if (!bottom.includes("light theme ok")) failures.push(`${name}: editor text missing in light theme`);
			if (!bottom.includes("184k/200k (92%)")) failures.push(`${name}: footer missing in light theme`);
		},
		"20-light-theme-picker": ({ frame, failures, name }) => {
			assertPickerSelectionContinuous(frame, failures, name);
		},
	};

	summary.push(
		...runSuite({
			binPath,
			mockRpcPath,
			agentDir,
			workDir,
			debugLogPath,
			outDir: opts.outDir,
			cols: 120,
			rows: 36,
			spec: lightSpec,
			assertions: lightAssertions,
			failures,
			lightTheme: true,
		})
	);

	if (opts.emitJson) {
		fs.mkdirSync(path.dirname(opts.emitJson), { recursive: true });
		fs.writeFileSync(opts.emitJson, JSON.stringify(emittedFrames) + "\n");
	}
	console.log(JSON.stringify({ outDir: opts.outDir, debugLogPath, failures, steps: summary }, null, 2));
	if (failures.length > 0) {
		console.error("Visual QA assertions FAILED:\n - " + failures.join("\n - "));
		process.exit(1);
	}
}

main();

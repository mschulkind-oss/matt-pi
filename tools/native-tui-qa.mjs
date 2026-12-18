#!/usr/bin/env node
/**
 * Real-PTY headless visual QA harness for pi-native-tui.
 *
 * Spawns the compiled pi-native-tui binary inside a real Linux PTY (via Python
 * pty + TIOCSWINSZ), sends real keystrokes, parses the live ANSI/24-bit VT
 * output into a cell grid, and emits for every scenario step:
 *   - <step>.txt  (exact cols x rows plain-text screen dump)
 *   - <step>.svg  (24-bit color terminal frame via tools/storybook/frame-to-svg.mjs)
 *   - <step>.png  (rasterized PNG via headless chromium, when available)
 *   - debug.jsonl (structured PI_NATIVE_TUI_LOG trace)
 *
 * Usage:
 *   node tools/native-tui-qa.mjs [--out <dir>] [--cols 120] [--rows 36]
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { frameToSvg, graphemeWidth } from "./storybook/frame-to-svg.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function parseArgs(argv) {
	const opts = {
		cols: 120,
		rows: 36,
		outDir: path.join(
			process.env.YOLO_DURABLE_DIR || path.join(REPO_ROOT, ".yolo/durable"),
			"native-tui-qa"
		),
	};
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--cols" && argv[i + 1]) opts.cols = Number(argv[++i]);
		else if (argv[i] === "--rows" && argv[i + 1]) opts.rows = Number(argv[++i]);
		else if (argv[i] === "--out" && argv[i + 1]) opts.outDir = path.resolve(argv[++i]);
	}
	return opts;
}

// Minimal 24-bit truecolor + 256-color + 16-color VT100/ANSI screen emulator.
class VTScreen {
	constructor(cols, rows) {
		this.cols = cols;
		this.rows = rows;
		this.cx = 0;
		this.cy = 0;
		this.lastChar = " ";
		this.style = { fg: "", bg: "", bold: false, dim: false, italic: false, underline: false };
		this.grid = this._blankGrid();
	}

	_blankCell() {
		return { ch: " ", fg: "", bg: "", bold: false, dim: false, italic: false, underline: false };
	}

	_blankRow() {
		return Array.from({ length: this.cols }, () => this._blankCell());
	}

	_blankGrid() {
		return Array.from({ length: this.rows }, () => this._blankRow());
	}

	_scrollUp() {
		this.grid.shift();
		this.grid.push(this._blankRow());
	}

	_putChar(ch) {
		if (ch === "\r") {
			this.cx = 0;
			return;
		}
		if (ch === "\n") {
			this.cy++;
			if (this.cy >= this.rows) {
				this.cy = this.rows - 1;
				this._scrollUp();
			}
			return;
		}
		if (ch === "\b") {
			this.cx = Math.max(0, this.cx - 1);
			return;
		}
		if (ch === "\t") {
			this.cx = Math.min(this.cols - 1, ((this.cx >> 3) + 1) << 3);
			return;
		}
		this.lastChar = ch;
		const w = Math.max(1, graphemeWidth(ch));
		if (this.cx >= this.cols) {
			this.cx = 0;
			this.cy++;
			if (this.cy >= this.rows) {
				this.cy = this.rows - 1;
				this._scrollUp();
			}
		}
		if (this.cy >= 0 && this.cy < this.rows && this.cx >= 0 && this.cx < this.cols) {
			this.grid[this.cy][this.cx] = { ch, ...this.style };
			if (w === 2 && this.cx + 1 < this.cols) {
				this.grid[this.cy][this.cx + 1] = { ch: "", ...this.style, continuation: true };
			}
		}
		this.cx += w;
	}

	_applySGR(params) {
		const nums = params.length ? params.split(";").map((x) => (x === "" ? 0 : Number(x))) : [0];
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

	_applyCSI(rawParams, finalByte) {
		const isPrivate = rawParams.startsWith("?");
		const clean = isPrivate ? rawParams.slice(1) : rawParams;
		const parts = clean ? clean.split(";").map((x) => (x === "" ? 0 : Number(x))) : [];
		const p0 = parts[0] || 0;
		const p1 = parts[1] || 0;

		if (isPrivate) {
			if ((finalByte === "h" || finalByte === "l") && (p0 === 1049 || p0 === 1047 || p0 === 47)) {
				this.grid = this._blankGrid();
				this.cx = 0;
				this.cy = 0;
			}
			return;
		}
		switch (finalByte) {
			case "m":
				this._applySGR(clean);
				break;
			case "H":
			case "f":
				this.cy = Math.max(0, Math.min(this.rows - 1, (p0 || 1) - 1));
				this.cx = Math.max(0, Math.min(this.cols - 1, (p1 || 1) - 1));
				break;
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
				this.cx = Math.max(0, Math.min(this.cols - 1, (p0 || 1) - 1));
				break;
			case "d":
				this.cy = Math.max(0, Math.min(this.rows - 1, (p0 || 1) - 1));
				break;
			case "J":
				if (p0 === 2 || p0 === 3) {
					this.grid = this._blankGrid();
				} else if (p0 === 0) {
					for (let c = this.cx; c < this.cols; c++) this.grid[this.cy][c] = this._blankCell();
					for (let r = this.cy + 1; r < this.rows; r++) this.grid[r] = this._blankRow();
				}
				break;
			case "K":
				if (p0 === 0) {
					for (let c = this.cx; c < this.cols; c++) this.grid[this.cy][c] = this._blankCell();
				} else if (p0 === 1) {
					for (let c = 0; c <= this.cx && c < this.cols; c++) this.grid[this.cy][c] = this._blankCell();
				} else if (p0 === 2) {
					this.grid[this.cy] = this._blankRow();
				}
				break;
			case "X": {
				const count = p0 || 1;
				for (let c = this.cx; c < Math.min(this.cols, this.cx + count); c++) {
					this.grid[this.cy][c] = this._blankCell();
				}
				break;
			}
			case "b": {
				// REP: repeat preceding graphic character p0 times.
				const count = p0 || 1;
				for (let k = 0; k < count; k++) this._putChar(this.lastChar);
				break;
			}
		}
	}

	feed(str) {
		const chars = [...str];
		for (let i = 0; i < chars.length; i++) {
			const ch = chars[i];
			if (ch === "\x1b") {
				const next = chars[i + 1];
				if (next === "[") {
					i += 2;
					let params = "";
					while (i < chars.length) {
						const code = chars[i].charCodeAt(0);
						if (code >= 0x40 && code <= 0x7e) {
							this._applyCSI(params, chars[i]);
							break;
						}
						params += chars[i];
						i++;
					}
				} else if (next === "]") {
					// OSC sequence terminated by BEL or ST (ESC \)
					i += 2;
					while (i < chars.length) {
						if (chars[i] === "\x07") break;
						if (chars[i] === "\x1b" && chars[i + 1] === "\\") {
							i++;
							break;
						}
						i++;
					}
				} else if (next === "(" || next === ")") {
					i += 2;
				} else {
					i++;
				}
				continue;
			}
			if (ch.charCodeAt(0) < 0x20 && ch !== "\r" && ch !== "\n" && ch !== "\b" && ch !== "\t") {
				continue;
			}
			this._putChar(ch);
		}
	}

	toFrame(id, title) {
		return {
			id,
			title,
			width: this.cols,
			rows: this.grid.map((row) => ({
				cells: row
					.filter((c) => !c.continuation)
					.map((c) => ({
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

	toText() {
		return this.grid
			.map((row, idx) => `${String(idx + 1).padStart(2, "0")}|${row.map((c) => c.ch).join("").replace(/\s+$/, "")}`)
			.join("\n");
	}
}

const ANSI16 = [
	"#0d1117", "#ff7b72", "#3fb950", "#d29922", "#58a6ff", "#bc8cff", "#39c5cf", "#c9d1d9",
	"#6e7681", "#ffa198", "#56d364", "#e3b341", "#79c0ff", "#d2a8ff", "#56d4dd", "#f0f6fc",
];

function ansi256ToHex(n) {
	if (n < 16) return ANSI16[n] || "#c9d1d9";
	if (n >= 232) {
		const v = 8 + (n - 232) * 10;
		return `rgb(${v},${v},${v})`;
	}
	const c = n - 16;
	const r = Math.floor(c / 36);
	const g = Math.floor((c % 36) / 6);
	const b = c % 6;
	const scale = [0, 95, 135, 175, 215, 255];
	return `rgb(${scale[r]},${scale[g]},${scale[b]})`;
}

function writeMockRPCScript(dir, sessionFile) {
	const scriptPath = path.join(dir, "mock-pi-rpc.mjs");
	const script = `#!/usr/bin/env node
import readline from "node:readline";

const models = [
	{ provider: "github-copilot", id: "claude-sonnet-4", name: "Claude Sonnet 4", contextWindow: 128000, reasoning: true },
	{ provider: "github-copilot", id: "claude-opus-4", name: "Claude Opus 4", contextWindow: 128000, reasoning: true },
	{ provider: "github-copilot", id: "gemini-4-neon", name: "Neon 4", contextWindow: 200000, reasoning: true },
	{ provider: "github-copilot", id: "gpt-4.1", name: "GPT-4.1", contextWindow: 128000, reasoning: false },
	{ provider: "github-copilot", id: "o3-mini", name: "o3-mini", contextWindow: 200000, reasoning: true },
	{ provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", contextWindow: 200000, reasoning: true },
	{ provider: "anthropic", id: "claude-opus-4-6", name: "Claude Opus 4.6", contextWindow: 200000, reasoning: true },
	{ provider: "openai", id: "gpt-5", name: "GPT-5", contextWindow: 400000, reasoning: true },
	{ provider: "openai", id: "o3", name: "OpenAI o3", contextWindow: 200000, reasoning: true },
	{ provider: "google", id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", contextWindow: 1000000, reasoning: true },
	{ provider: "google", id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", contextWindow: 1000000, reasoning: true },
	{ provider: "bedrock", id: "claude-3-7-sonnet", name: "Bedrock Claude 3.7", contextWindow: 200000, reasoning: true },
	{ provider: "openrouter", id: "deepseek/r1", name: "DeepSeek R1", contextWindow: 164000, reasoning: true },
	{ provider: "openrouter", id: "qwen/qwen3-coder", name: "Qwen3 Coder", contextWindow: 262000, reasoning: false },
];

let currentModel = models[2];
let resumed = false;

function send(obj) {
	process.stdout.write(JSON.stringify(obj) + "\\n");
}

// Emit a realistic long warning notification + extension status shortly after start.
setTimeout(() => {
	send({
		type: "extension_ui_request",
		method: "setStatus",
		statusKey: "yolo",
		statusText: "yolo: bedrock-key · podman-self",
	});
	send({
		type: "extension_ui_request",
		method: "notify",
		notifyType: "warning",
		message: "yolo: the profile enforces yolo's model list for github-copilot, but pi cannot refuse a model outside it there (the list's models do not share one pi api, or pi's own stream for it was not found), so pi --model can still run an unlisted one.",
	});
}, 120);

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
					messageCount: resumed ? 4 : 0,
				},
			});
			break;
		case "get_available_models":
			send({ id, type: "response", command: "get_available_models", success: true, data: { models } });
			break;
		case "get_commands":
			send({ id, type: "response", command: "get_commands", success: true, data: { commands: [] } });
			break;
		case "set_model":
			currentModel = models.find((m) => m.provider === msg.provider && m.id === msg.modelId) || currentModel;
			send({ id, type: "response", command: "set_model", success: true, data: currentModel });
			break;
		case "switch_session":
			resumed = true;
			send({ id, type: "response", command: "switch_session", success: true, data: { cancelled: false } });
			break;
		case "get_messages":
			send({
				id, type: "response", command: "get_messages", success: true,
				data: {
					messages: resumed ? [
						{ role: "user", content: "Can you check why /resume showed a blank screen in pi-native-tui?" },
						{
							role: "assistant",
							content: [
								{ type: "text", text: "Found it! \`SwitchSession\` was called without hydrating the viewport via \`get_messages\`." },
								{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go" } },
								{ type: "toolCall", id: "tc-2", name: "bash", arguments: { command: "echo \\"=== 1. Live pi checks ===\\"\\nrg -l \\"requestImmediateViewRender|detectScrollDrift\\" /home/agent/.local/share/pi-fork/\\necho \\"=== 2. Live footer.ts ===\\"" } },
							],
						},
						{ role: "toolResult", toolCallId: "tc-1", toolName: "read", content: [{ type: "text", text: "Read 120 lines of app.go" }], isError: false },
						{ role: "toolResult", toolCallId: "tc-2", toolName: "bash", content: [{ type: "text", text: "all checks passed" }], isError: false },
						{ role: "assistant", content: [{ type: "text", text: "### Fixed\\n- Hydrated transcript via \`get_messages\` on startup and \`/resume\`\\n- Sanitized multi-line \`bash\` tool summaries so they never push the editor off-screen\\n- Dropped clashing navy fills on inline \`code\` and fenced blocks:\\n\\n\`\`\`toml\\npacks = [\\n  { git = \\"https://github.com/mschulkind-oss/matt-pi\\", ref = \\"main\\", local = \\"~/code/matt-pi\\" },\\n]\\n\`\`\`" }] },
					] : [],
				},
			});
			break;
		default:
			if (id) send({ id, type: "response", command: msg.type, success: true, data: {} });
	}
});
`;
	fs.writeFileSync(scriptPath, script, { mode: 0o755 });
	return scriptPath;
}

function runPTYScenario(binPath, mockRpcPath, agentDir, workDir, debugLogPath, cols, rows) {
	const pyDriver = `
import fcntl, json, os, pty, select, struct, subprocess, sys, termios, time

bin_path, mock_rpc, agent_dir, work_dir, debug_log, cols, rows = sys.argv[1:]
cols, rows = int(cols), int(rows)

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

def drain(wait_s):
    end = time.monotonic() + wait_s
    chunks = []
    while time.monotonic() < end:
        rem = max(0.01, end - time.monotonic())
        r, _, _ = select.select([master], [], [], min(0.05, rem))
        if r:
            try:
                data = os.read(master, 65536)
                if not data:
                    break
                chunks.append(data)
            except OSError:
                break
    return b"".join(chunks).decode("utf-8", errors="replace")

steps = []
def capture(name, send_bytes=b"", wait_s=0.45):
    if send_bytes:
        os.write(master, send_bytes)
    out = drain(wait_s)
    steps.append({"name": name, "output": out})

capture("01-startup", b"", 0.65)
capture("02-model-picker", b"/model\\r", 0.55)
capture("03-model-search", b"cop son", 0.45)
os.write(master, b"\\x1b")
drain(0.20)
os.write(master, b"\\x1b")
drain(0.20)
capture("04-resume-picker", b"/resume\\r", 0.55)
capture("05-after-resume-select", b"\\r", 0.65)
capture("06-typing-after-resume", b"hello from editor", 0.45)

os.write(master, b"\\x03\\x03")
time.sleep(0.15)
proc.terminate()
try:
    proc.wait(timeout=2)
except subprocess.TimeoutExpired:
    proc.kill()
os.close(master)
print(json.dumps(steps))
`;
	const res = spawnSync("python3", ["-c", pyDriver, binPath, mockRpcPath, agentDir, workDir, debugLogPath, String(cols), String(rows)], {
		encoding: "utf8",
		maxBuffer: 32 * 1024 * 1024,
		timeout: 30_000,
	});
	if (res.status !== 0) {
		throw new Error(`PTY driver failed (exit ${res.status}): ${res.stderr}`);
	}
	return JSON.parse(res.stdout);
}

function rasterizeSvgToPng(svgPath, pngPath, widthPx, heightPx) {
	const chromium = fs.existsSync("/bin/chromium") ? "/bin/chromium" : fs.existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : null;
	if (!chromium) return false;
	const htmlPath = svgPath.replace(/\.svg$/, ".html");
	const svgContent = fs.readFileSync(svgPath, "utf8");
	fs.writeFileSync(
		htmlPath,
		`<!doctype html><html><body style="margin:0;padding:0;background:#1f201a;overflow:hidden;">${svgContent}</body></html>`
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

function main() {
	const opts = parseArgs(process.argv.slice(2));
	fs.mkdirSync(opts.outDir, { recursive: true });

	// 1. Build real pi-native-tui binary.
	const binPath = path.join(opts.outDir, "pi-native-tui");
	execFileSync("go", ["build", "-mod=vendor", "-o", binPath, "./cmd/pi-native-tui"], {
		cwd: path.join(REPO_ROOT, "yolo-packs/pi-native-tui/src"),
		stdio: "inherit",
	});

	// 2. Seed a fake workspace + saved session for /resume.
	const workDir = path.join(opts.outDir, "workspace");
	const agentDir = path.join(opts.outDir, "agent");
	fs.mkdirSync(workDir, { recursive: true });
	const slug = `--${workDir.replace(/^\/+|\/+$/g, "").replace(/[\\/]/g, "-")}--`;
	const sessDir = path.join(agentDir, "sessions", slug);
	fs.mkdirSync(sessDir, { recursive: true });
	const sessFile = path.join(sessDir, "2026-12-17T10-00-00Z_qa-session-1.jsonl");
	fs.writeFileSync(
		sessFile,
		[
			JSON.stringify({ type: "session", id: "qa-session-1", timestamp: "2026-12-17T10:00:00Z" }),
			JSON.stringify({ type: "session_info", name: "Native TUI Visual QA Session" }),
		].join("\n") + "\n"
	);

	const mockRpcPath = writeMockRPCScript(opts.outDir, sessFile);
	const debugLogPath = path.join(opts.outDir, "debug.jsonl");
	if (fs.existsSync(debugLogPath)) fs.unlinkSync(debugLogPath);

	// 3. Drive real binary inside a real Linux PTY.
	const steps = runPTYScenario(binPath, mockRpcPath, agentDir, workDir, debugLogPath, opts.cols, opts.rows);
	const vt = new VTScreen(opts.cols, opts.rows);

	const forbiddenNavyBgs = new Set([
		"rgb(22,27,34)",
		"rgb(30,37,48)",
		"rgb(20,25,34)",
		"rgb(30,41,59)",
	]);
	const failures = [];

	const summary = [];
	for (const step of steps) {
		vt.feed(step.output);
		const frame = vt.toFrame(step.name, step.name);
		const txtPath = path.join(opts.outDir, `${step.name}.txt`);
		const svgPath = path.join(opts.outDir, `${step.name}.svg`);
		const pngPath = path.join(opts.outDir, `${step.name}.png`);

		const plainText = vt.toText();
		fs.writeFileSync(txtPath, plainText + "\n");
		const svg = frameToSvg(frame).replace(/#0[dD]1117/g, "#1f201a");
		fs.writeFileSync(svgPath, svg);

		const vbMatch = svg.match(/viewBox="0 0 (\d+) (\d+)"/);
		const wPx = vbMatch ? Number(vbMatch[1]) : 1024;
		const hPx = vbMatch ? Number(vbMatch[2]) : 720;
		const hasPng = rasterizeSvgToPng(svgPath, pngPath, wPx, hPx);

		// Structural + visual regression assertions on the real PTY grid.
		if (step.name === "06-typing-after-resume") {
			const bottomRows = plainText.split("\n").slice(-6).join("\n");
			if (!bottomRows.includes("hello from editor")) {
				failures.push(`${step.name}: typed editor text not visible in bottom 6 rows (editor pushed off-screen?)`);
			}
			if (!bottomRows.includes("github-copilot/gemini-4-neon")) {
				failures.push(`${step.name}: status bar not visible in bottom 6 rows (footer pushed off-screen?)`);
			}
			for (let r = 0; r < frame.rows.length; r++) {
				for (const cell of frame.rows[r].cells ?? []) {
					if (cell.bg && forbiddenNavyBgs.has(cell.bg)) {
						failures.push(`${step.name}: found clashing hardcoded navy background ${cell.bg} at row ${r}`);
						break;
					}
				}
			}
		}

		summary.push({ step: step.name, txtPath, svgPath, pngPath: hasPng ? pngPath : null });
	}

	if (failures.length > 0) {
		console.error("Visual QA assertions FAILED:\n - " + failures.join("\n - "));
		process.exit(1);
	}

	console.log(JSON.stringify({ outDir: opts.outDir, debugLogPath, steps: summary }, null, 2));
}

main();

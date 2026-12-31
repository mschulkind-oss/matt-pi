// Layer 3 — Real-RPC End-to-End Chaos Suite for pi-native-tui.
//
// Spawns real `pi-native-tui` (in a real 120x36 PTY) <-> real `pi --mode rpc`
// <-> scripted Anthropic Messages SSE server (tools/storybook/lockstep/sse-server.mjs).
//
// Covers end-to-end adversarial scenarios that cannot be proven by unit mocks alone:
//   (a) Mid-turn steering right after resume (hydration racing agent_start) + real
//       session .jsonl persistence verification (zero dropped messages).
//   (b) Live `waiting on model` / `thinking` visibility after tool_execution_end
//       (Working never appears on the real VT screen with zero active indicator).
//   (c) Live raw `\r`-delimited bracketed paste (`\x1b[200~...\x1b[201~`) over the
//       real PTY, verifying the rendered editor expands between the `══` borders.
//
// Run: node --test tests/tools/native-tui-rpc-chaos.test.mjs

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { spawnPty } from "../../tools/storybook/pty-bridge.mjs";
import { resolveOriginalPiCli } from "../../tools/storybook/pi-pty-runner.mjs";
import { writeMenuParityFixture } from "../../tools/storybook/menu-parity.mjs";
import {
	gate,
	message,
	startSseServer,
	textBlock,
	thinkingBlock,
	toolUseBlock,
} from "../../tools/storybook/lockstep/sse-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const NATIVE_SRC = path.join(REPO_ROOT, "yolo-packs/pi-native-tui/src");
const HARNESS_EXT_PATH = path.join(REPO_ROOT, "tools/storybook/lockstep/harness-ext.mjs");
const COLS = 120;
const ROWS = 36;
const ENTER = "\r";
const SCRIPTED_MODEL = "claude-sonnet-4-6";

/** Screen with no active busy spinner label (same contract as lockstep-parity.mjs). */
const IDLE_SCREEN = /^(?![\s\S]*[\u2800-\u28ff] (?:Working|Running|Compacting|Auto-compacting|Context overflow|Retrying|Summarizing))/;
const BRAILLE_SPINNER_RE = /[\u2800-\u28ff]/;

function durableBaseDir() {
	const base = process.env.YOLO_DURABLE_DIR || path.join(REPO_ROOT, ".yolo/durable");
	const dir = path.join(path.resolve(base), "native-tui-rpc-chaos");
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

function buildNativeTui(outDir) {
	fs.mkdirSync(outDir, { recursive: true });
	const out = path.join(outDir, "pi-native-tui-go");
	const res = spawnSync("go", ["build", "-mod=vendor", "-trimpath", "-o", out, "./cmd/pi-native-tui"], {
		cwd: NATIVE_SRC,
		encoding: "utf8",
		env: { ...process.env, CGO_ENABLED: "0", GOPROXY: "off", GOFLAGS: "-mod=vendor" },
		timeout: 300_000,
	});
	if (res.status !== 0) {
		throw new Error(`go build pi-native-tui failed: ${res.stderr || res.stdout}`);
	}
	return out;
}

/** Extract rendered text rows strictly between the top and bottom `══` editor borders. */
function extractEditorBorderRows(screenText) {
	const lines = screenText.split("\n");
	const borderIdx = [];
	for (let i = 0; i < lines.length; i++) {
		if (lines[i].includes("══")) borderIdx.push(i);
	}
	assert.ok(
		borderIdx.length >= 2,
		`expected at least 2 editor border rows containing "══", got ${borderIdx.length}:\n${screenText}`,
	);
	const top = borderIdx[borderIdx.length - 2];
	const bottom = borderIdx[borderIdx.length - 1];
	return lines.slice(top + 1, bottom);
}

/** Parse user message text entries persisted in a Pi v3 session .jsonl file. */
function readPersistedUserMessages(jsonlPath) {
	const raw = fs.readFileSync(jsonlPath, "utf8");
	const texts = [];
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		const entry = JSON.parse(line);
		if (entry.type !== "message" || entry.message?.role !== "user") continue;
		const content = entry.message.content;
		if (typeof content === "string") {
			texts.push(content);
		} else if (Array.isArray(content)) {
			texts.push(
				content
					.filter((b) => b && b.type === "text" && typeof b.text === "string")
					.map((b) => b.text)
					.join(""),
			);
		}
	}
	return texts;
}

function assertWorkingHasActiveIndicator(screenText, label) {
	if (!screenText.includes("Working")) return;
	const hasSpinner = BRAILLE_SPINNER_RE.test(screenText);
	const hasWaiting = screenText.includes("waiting on model");
	const hasThinking = /thinking/i.test(screenText);
	const hasTimer = /Working\s*·\s*\d+/.test(screenText);
	assert.ok(
		hasSpinner || hasWaiting || hasThinking || hasTimer,
		`[${label}] "Working" appeared on VT screen with zero active indicator:\n${screenText}`,
	);
}

describe("Layer 3 — Real-RPC End-to-End Chaos Suite", { concurrency: true }, () => {
	let nativeBin = "";
	let piWrapper = "";
	let suiteRoot = "";

	before(() => {
		const base = durableBaseDir();
		nativeBin = buildNativeTui(path.join(base, "bin"));
		const piCli = resolveOriginalPiCli();
		suiteRoot = fs.mkdtempSync(path.join(base, "run-"));
		piWrapper = path.join(suiteRoot, "pi-wrapper.sh");
		fs.writeFileSync(
			piWrapper,
			`#!/bin/sh\nexec "${process.execPath}" "${piCli}" -e "${HARNESS_EXT_PATH}" "$@"\n`,
			{ mode: 0o755 },
		);
	});

	after(() => {
		if (suiteRoot && fs.existsSync(suiteRoot)) {
			fs.rmSync(suiteRoot, { recursive: true, force: true });
		}
	});

	/**
	 * Starts an isolated pi-native-tui <-> real `pi --mode rpc` <-> scripted SSE server harness.
	 */
	async function withChaosSession(name, { scripts = [], resume = false, setupFiles } = {}, fn) {
		const root = fs.mkdtempSync(path.join(suiteRoot, `${name}-`));
		const home = path.join(root, "home");
		const fixture = writeMenuParityFixture(home);
		const settingsPath = path.join(fixture.agentDir, "settings.json");
		const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
		fs.writeFileSync(
			settingsPath,
			`${JSON.stringify({ ...settings, defaultProvider: "anthropic", defaultModel: SCRIPTED_MODEL }, null, 2)}\n`,
		);
		if (setupFiles) setupFiles(fixture);

		const server = await startSseServer({ scripts: { native: scripts } });
		const logPath = path.join(root, "native-tui.jsonl");
		const args = [
			"--no-extensions",
			"--no-skills",
			"--no-prompt-templates",
			...(resume ? ["--session", fixture.activePath] : []),
		];
		const handle = spawnPty({
			binary: nativeBin,
			args,
			cwd: fixture.cwd,
			env: {
				LOCKSTEP_BASE_URL: server.baseUrl("native"),
				PI_OFFLINE: "1",
				HOME: home,
				PI_CODING_AGENT_DIR: fixture.agentDir,
				PI_BIN: piWrapper,
				PI_NATIVE_TUI_LOG: logPath,
				PI_NATIVE_TUI_PERF_LOG: "off",
				FORCE_COLOR: "1",
				TERM: "xterm-256color",
				COLORTERM: "truecolor",
			},
			cols: COLS,
			rows: ROWS,
		});

		try {
			await fn({ handle, server, fixture, logPath });
		} catch (err) {
			const diagDir = path.join(durableBaseDir(), `fail-${name}-${Date.now()}`);
			fs.mkdirSync(diagDir, { recursive: true });
			fs.writeFileSync(path.join(diagDir, "final-screen.txt"), `${handle.text()}\n`);
			fs.writeFileSync(path.join(diagDir, "pty-stderr.txt"), handle.stderr);
			if (fs.existsSync(logPath)) {
				fs.copyFileSync(logPath, path.join(diagDir, "native-tui.jsonl"));
			}
			err.message += `\n(chaos diagnostics: ${diagDir})`;
			throw err;
		} finally {
			handle.kill();
			await handle.exitPromise;
			await server.close();
		}
	}

	test("(a) mid-turn steering right after resume persists both messages in VT screen and real .jsonl", async () => {
		const gateFile = "chaos-bash-gate";
		const gatedCmd = `i=0; while [ ! -e ${gateFile} ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done; echo chaos-bash-complete`;
		const promptOne = "CHAOS_PROMPT_ONE_AFTER_RESUME";
		const steerTwo = "CHAOS_STEER_TWO_MID_TOOL";

		await withChaosSession(
			"resume-steer",
			{
				resume: true,
				scripts: [
					message([textBlock("Running gated bash tool."), toolUseBlock("bash", { command: gatedCmd })]),
					message([textBlock("Steer received and answered cleanly.")]),
					message([textBlock("Extra safety reply.")]),
				],
			},
			async ({ handle, fixture }) => {
				// Submit immediately as soon as the editor border renders (racing/right after resume hydration).
				await handle.waitFor("══", { timeoutMs: 30_000, label: "editor border on resumed session" });
				await handle.waitFor(/\(auto\)/, { timeoutMs: 30_000, label: "footer ready on resumed session" });
				handle.send(`${promptOne}${ENTER}`);

				// Wait until the gated bash tool call is actively running.
				await handle.waitFor("Running gated bash tool.", { timeoutMs: 10_000, label: "first turn started" });
				await handle.settle(150);

				// Immediately send mid-turn steer while the bash tool is still executing.
				handle.send(`${steerTwo}${ENTER}`);
				await handle.waitFor(steerTwo, { timeoutMs: 8_000, label: "mid-turn steer visible on VT screen" });

				// Release the bash gate so the tool finishes and Pi delivers the steer to the model.
				fs.writeFileSync(path.join(fixture.cwd, gateFile), "go\n");

				await handle.waitFor("Steer received and answered cleanly.", {
					timeoutMs: 12_000,
					label: "post-steer assistant reply",
				});
				await handle.waitFor(IDLE_SCREEN, { timeoutMs: 10_000, label: "idle screen after steer" });
				await handle.settle(200);

				const finalScreen = handle.text();
				assert.ok(finalScreen.includes(promptOne), `expected "${promptOne}" on final VT screen:\n${finalScreen}`);
				assert.ok(finalScreen.includes(steerTwo), `expected "${steerTwo}" on final VT screen:\n${finalScreen}`);

				// Hard durability check: BOTH user messages must be persisted in the real session .jsonl file!
				const persistedUsers = readPersistedUserMessages(fixture.activePath);
				assert.ok(
					persistedUsers.some((t) => t.includes(promptOne)),
					`first prompt "${promptOne}" missing from session .jsonl (${fixture.activePath}): ${JSON.stringify(persistedUsers)}`,
				);
				assert.ok(
					persistedUsers.some((t) => t.includes(steerTwo)),
					`mid-turn steer "${steerTwo}" missing from session .jsonl (${fixture.activePath}): ${JSON.stringify(persistedUsers)}`,
				);
			},
		);
	});

	test("(b) live waiting-on-model and thinking visibility after tool_execution_end never shows mystery Working", async () => {
		await withChaosSession(
			"waiting-and-thinking",
			{
				resume: false,
				setupFiles: (fixture) => {
					fs.writeFileSync(path.join(fixture.cwd, "chaos-notes.txt"), "hello chaos\n");
				},
				scripts: [
					message([textBlock("Reading chaos notes."), toolUseBlock("read", { path: "chaos-notes.txt" })]),
					message([
						gate("hold-post-tool-wait"),
						thinkingBlock("Scripted live reasoning block."),
						gate("hold-live-thinking"),
						textBlock("Final answer after waiting and thinking."),
					]),
				],
			},
			async ({ handle, server }) => {
				await handle.waitFor(/\(auto\)/, { timeoutMs: 30_000, label: "fresh session ready" });
				await handle.settle(150);

				// Sample the VT screen continuously while the turn runs to catch any transient mystery Working frame.
				const sampleFailures = [];
				const sampler = setInterval(() => {
					const snap = handle.text();
					if (!snap.includes("Working")) return;
					const ok =
						BRAILLE_SPINNER_RE.test(snap) ||
						snap.includes("waiting on model") ||
						/thinking/i.test(snap) ||
						/Working\s*·\s*\d+/.test(snap);
					if (!ok) sampleFailures.push(snap);
				}, 50);

				try {
					handle.send(`read chaos-notes.txt and explain${ENTER}`);

					// Hold stream right after read tool_execution_end (before thinking/text deltas arrive).
					await server.awaitHold("native", "hold-post-tool-wait", { timeoutMs: 12_000 });
					await handle.waitFor("waiting on model", {
						timeoutMs: 5_000,
						label: "waiting on model indicator after tool_execution_end",
					});
					const waitScreen = handle.text();
					assertWorkingHasActiveIndicator(waitScreen, "post-tool waiting-on-model hold");
					assert.ok(
						waitScreen.includes("waiting on model"),
						`expected "waiting on model" row during post-tool hold:\n${waitScreen}`,
					);

					// Release waiting gate and hold after the thinking block before final text arrives.
					server.release("native", "hold-post-tool-wait");
					await server.awaitHold("native", "hold-live-thinking", { timeoutMs: 10_000 });
					await handle.waitFor(/1 thought|Scripted live reasoning block\.|Thinking/, {
						timeoutMs: 5_000,
						label: "thinking recorded in activity/transcript",
					});
					const thinkScreen = handle.text();
					assertWorkingHasActiveIndicator(thinkScreen, "post-thinking hold before text");
					// Expand activity (Ctrl+O) to confirm the real thinking text arrived over RPC.
					handle.send("\x0f");
					await handle.waitFor("Scripted live reasoning block.", {
						timeoutMs: 5_000,
						label: "expanded thinking block text",
					});
					assertWorkingHasActiveIndicator(handle.text(), "expanded thinking hold");

					// Release thinking gate and wait for clean completion.
					server.release("native", "hold-live-thinking");
					await handle.waitFor("Final answer after waiting and thinking.", {
						timeoutMs: 10_000,
						label: "final assistant text",
					});
					await handle.waitFor(IDLE_SCREEN, { timeoutMs: 10_000, label: "idle screen after turn" });
				} finally {
					clearInterval(sampler);
					server.release("native", "hold-post-tool-wait");
					server.release("native", "hold-live-thinking");
				}

				assert.equal(
					sampleFailures.length,
					0,
					`captured ${sampleFailures.length} mystery-Working frame(s); first:\n${sampleFailures[0] ?? ""}`,
				);
			},
		);
	});

	test("(c) live raw CR-delimited bracketed paste over real PTY expands editor between ══ borders", async () => {
		await withChaosSession("live-bracketed-paste", { resume: false, scripts: [] }, async ({ handle }) => {
			await handle.waitFor(/\(auto\)/, { timeoutMs: 30_000, label: "fresh session ready" });
			await handle.settle(150);

			// Raw \r-delimited bracketed paste (as sent by tmux / Ghostty / macOS terminals).
			handle.send("\x1b[200~line1\rline2\rline3\x1b[201~");
			await handle.waitFor("line3", { timeoutMs: 6_000, label: "pasted line3 in editor" });
			await handle.settle(200);

			const screen3 = handle.text();
			const rows3 = extractEditorBorderRows(screen3);
			assert.equal(
				rows3.length,
				3,
				`expected 3 expanded editor rows between ══ borders after 3-line \\r paste, got ${rows3.length}:\n${rows3.join("\n")}`,
			);
			assert.ok(rows3[0].includes("line1"), `row 0 missing line1: ${JSON.stringify(rows3)}`);
			assert.ok(rows3[1].includes("line2"), `row 1 missing line2: ${JSON.stringify(rows3)}`);
			assert.ok(rows3[2].includes("line3"), `row 2 missing line3: ${JSON.stringify(rows3)}`);

			// Append 4 more \r-delimited lines (7 lines total > old 5-line cap!) and verify full expansion.
			handle.send("\x1b[200~\rline4\rline5\rline6\rline7\x1b[201~");
			await handle.waitFor("line7", { timeoutMs: 6_000, label: "pasted line7 in editor" });
			await handle.settle(200);

			const screen7 = handle.text();
			const rows7 = extractEditorBorderRows(screen7);
			assert.equal(
				rows7.length,
				7,
				`expected 7 expanded editor rows between ══ borders after >5-line paste, got ${rows7.length}:\n${rows7.join("\n")}`,
			);
			for (let i = 1; i <= 7; i++) {
				assert.ok(
					rows7[i - 1].includes(`line${i}`),
					`row ${i - 1} missing line${i}: ${JSON.stringify(rows7)}`,
				);
			}
		});
	});
});

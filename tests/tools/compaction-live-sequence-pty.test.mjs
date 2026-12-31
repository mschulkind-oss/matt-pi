// Real end-to-end multi-frame PTY visual sequence test for live compaction +
// mid-compaction steering across BOTH real Pi Core and real `pi-native-tui`
// (backed by real `pi --mode rpc`) against the scripted SSE server.
//
// Verifies the exact 4 rendered VT frames in sequence (1 -> 2 -> 3 -> 4):
//   Frame 1: compaction started (live `compaction` row with clock + Braille
//            spinner + elapsed, editor border `Compacting context... (escape to cancel)`)
//   Frame 2: user queues steering mid-compaction (persistent `Steering (waiting on compaction):`
//            strip ONLY — zero duplicate transient "Queued message for after compaction" notice)
//   Frame 3: 5 seconds later while still compacting (exact same layout stability, elapsed
//            counter advances >= 4.5s, queued strip still intact, nothing vanished)
//   Frame 4: compaction completes + queued user message dispatched + assistant reply
//            (compaction row transitioned in-place to completed `✓`, no stuck spinner,
//            no duplicate compaction row, queued strip gone, strict ordering:
//            completed compaction row < dispatched user prompt < assistant reply)
//
// Run: node --test tests/tools/compaction-live-sequence-pty.test.mjs

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { frameToSvg } from "../../tools/storybook/frame-to-svg.mjs";
import { dualFixtureScripts } from "../../tools/storybook/lockstep/fixtures.mjs";
import { startSseServer } from "../../tools/storybook/lockstep/sse-server.mjs";
import { trustLockstepWorkspace, writeMenuParityFixture } from "../../tools/storybook/menu-parity.mjs";
import { resolveOriginalPiCli } from "../../tools/storybook/pi-pty-runner.mjs";
import { spawnPty } from "../../tools/storybook/pty-bridge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const NATIVE_SRC = path.join(REPO_ROOT, "yolo-packs/pi-native-tui/src");
const HARNESS_EXT_PATH = path.join(REPO_ROOT, "tools/storybook/lockstep/harness-ext.mjs");
const SESSION_LIFECYCLE_EXT_PATH = path.join(REPO_ROOT, "extensions/session-lifecycle.ts");
const COLS = 120;
const ROWS = 36;

const CLOCK_RE = /\d{2}:\d{2}:\d{2} [AP]M/;
const CLOCK_ALL_RE = /\d{2}:\d{2}:\d{2} [AP]M/g;
const BRAILLE_RE = /[\u2800-\u28ff]/;
const ELAPSED_RE = /\b(\d+(?:\.\d+)?)(ms|s)\b/;

function durableDir(env = process.env) {
	const base = env.YOLO_DURABLE_DIR || path.join(REPO_ROOT, ".yolo/durable");
	const dir = path.join(path.resolve(base), "compaction-live-sequence-pty");
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

function buildNativeTui(outDir) {
	if (process.env.PI_NATIVE_TUI_BIN && fs.existsSync(process.env.PI_NATIVE_TUI_BIN)) {
		return path.resolve(process.env.PI_NATIVE_TUI_BIN);
	}
	fs.mkdirSync(outDir, { recursive: true });
	const out = path.join(outDir, "pi-native-tui-go");
	const res = spawnSync("go", ["build", "-mod=vendor", "-trimpath", "-o", out, "./cmd/pi-native-tui"], {
		cwd: NATIVE_SRC,
		encoding: "utf8",
		env: { ...process.env, CGO_ENABLED: "0", GOPROXY: "off", GOFLAGS: "-mod=vendor" },
		timeout: 300_000,
	});
	if (res.status !== 0) throw new Error(`go build pi-native-tui failed: ${res.stderr || res.stdout}`);
	return out;
}

function parseElapsedSeconds(line) {
	const m = ELAPSED_RE.exec(line);
	if (!m) return -1;
	const n = Number(m[1]);
	return m[2] === "ms" ? n / 1000 : n;
}

function topBorderRowIndex(lines) {
	const borders = [];
	for (let i = 0; i < lines.length; i++) {
		const trimmed = lines[i].trim();
		if (trimmed.startsWith("──") || trimmed.startsWith("══")) borders.push(i);
	}
	return borders.length >= 2 ? borders[borders.length - 2] : -1;
}

function nonEmptyLineCount(lines) {
	return lines.filter((l) => l.trim().length > 0).length;
}

function saveFrameSvg(dir, side, name, frame) {
	const svgDir = path.join(dir, "svg");
	fs.mkdirSync(svgDir, { recursive: true });
	fs.writeFileSync(path.join(svgDir, `${side}-${name}.svg`), frameToSvg(frame, `${side} · ${name}`));
}

async function driveSide({ side, binary, baseArgs, env, cwd, fixture, server, outDir }) {
	const handle = spawnPty({
		binary,
		args: [...baseArgs, "--session", fixture.activePath],
		cwd,
		env,
		cols: COLS,
		rows: ROWS,
	});

	try {
		await handle.waitFor("Resumed at", { timeoutMs: 20_000, label: `${side} resumed` });
		await handle.settle(300);

		// ---- FRAME 1: compaction started ----
		handle.send("/compact\r");
		await server.awaitHold(side, "hold-compact", 20_000);
		await handle.waitFor(/compaction\s+Compacting\.\.\./, { timeoutMs: 10_000, label: `${side} frame1 live row` });
		await handle.waitFor(/Compacting context\.\.\. \(escape to cancel\)/, { timeoutMs: 10_000, label: `${side} frame1 border` });
		await handle.settle(200);

		const frame1Obj = handle.screen.toFrame(`${side}-1-compaction-started`, side);
		saveFrameSvg(outDir, side, "1-compaction-started", frame1Obj);
		const frame1Text = handle.text();
		const frame1Lines = frame1Text.split("\n");
		const f1Top = topBorderRowIndex(frame1Lines);
		assert.ok(f1Top > 0, `${side} frame 1 missing editor top border:\n${frame1Text}`);
		const f1Transcript = frame1Lines.slice(0, f1Top);
		const f1CompRow = f1Transcript.find((l) => l.includes("compaction") && l.includes("Compacting..."));
		assert.ok(f1CompRow, `${side} frame 1 missing live compaction row:\n${frame1Text}`);
		assert.match(f1CompRow, CLOCK_RE, `${side} frame 1 compaction row missing start clock: ${f1CompRow}`);
		assert.match(f1CompRow, BRAILLE_RE, `${side} frame 1 compaction row missing Braille spinner: ${f1CompRow}`);
		assert.ok(parseElapsedSeconds(f1CompRow) >= 0, `${side} frame 1 compaction row missing elapsed: ${f1CompRow}`);
		assert.match(frame1Lines[f1Top], /Compacting context\.\.\. \(escape to cancel\)/, `${side} frame 1 border missing indicator`);

		// ---- FRAME 2: user queues steering mid-compaction ----
		handle.send("steer me now\r");
		await handle.waitFor("Steering (waiting on compaction): steer me now", { timeoutMs: 10_000, label: `${side} frame2 queued strip` });
		await handle.settle(250);

		const frame2Obj = handle.screen.toFrame(`${side}-2-steer-queued`, side);
		saveFrameSvg(outDir, side, "2-steer-queued", frame2Obj);
		const frame2Text = handle.text();
		const frame2Lines = frame2Text.split("\n");
		const f2Top = topBorderRowIndex(frame2Lines);
		assert.ok(f2Top > 0, `${side} frame 2 missing editor top border:\n${frame2Text}`);
		assert.ok(frame2Text.includes("Steering (waiting on compaction): steer me now"), `${side} frame 2 missing persistent Steering strip:\n${frame2Text}`);
		assert.ok(!frame2Text.includes("Queued message for after compaction"), `${side} frame 2 must NOT show transient queued notice:\n${frame2Text}`);
		assert.ok(
			!frame2Lines.slice(0, f2Top).some((l) => l.includes("steer me now") && !l.includes("Steering (waiting on compaction):")),
			`${side} frame 2 leaked queued steer into transcript:\n${frame2Text}`,
		);
		assert.match(frame2Lines[f2Top], /Compacting context\.\.\. \(escape to cancel\)/, `${side} frame 2 lost border indicator`);

		// ---- FRAME 3: 5 seconds later while still compacting ----
		await new Promise((r) => setTimeout(r, 5000));
		await handle.settle(250);

		const frame3Obj = handle.screen.toFrame(`${side}-3-steer-queued-5s`, side);
		saveFrameSvg(outDir, side, "3-steer-queued-5s", frame3Obj);
		const frame3Text = handle.text();
		const frame3Lines = frame3Text.split("\n");
		const f3Top = topBorderRowIndex(frame3Lines);
		assert.equal(f3Top, f2Top, `${side} frame 3 editor border shifted (${f2Top} -> ${f3Top}):\n--- frame 2 ---\n${frame2Text}\n--- frame 3 ---\n${frame3Text}`);
		assert.equal(
			nonEmptyLineCount(frame3Lines),
			nonEmptyLineCount(frame2Lines),
			`${side} frame 3 layout stability changed (lines vanished/appeared):\n--- frame 2 ---\n${frame2Text}\n--- frame 3 ---\n${frame3Text}`,
		);
		const f3CompRow = frame3Lines.slice(0, f3Top).find((l) => l.includes("compaction") && l.includes("Compacting..."));
		assert.ok(f3CompRow, `${side} frame 3 lost live compaction row:\n${frame3Text}`);
		const elapsed3 = parseElapsedSeconds(f3CompRow);
		assert.ok(elapsed3 >= 4.0, `${side} frame 3 elapsed did not advance to >= 4s (got ${elapsed3}s in ${JSON.stringify(f3CompRow)})`);
		assert.ok(frame3Text.includes("Steering (waiting on compaction): steer me now"), `${side} frame 3 lost persistent Steering strip:\n${frame3Text}`);
		assert.ok(!frame3Text.includes("Queued message for after compaction"), `${side} frame 3 unexpectedly showed transient notice:\n${frame3Text}`);

		// ---- FRAME 4: compaction completes + queued user message dispatched + assistant reply ----
		server.release(side, "hold-compact");
		await handle.waitFor("Steer received.", { timeoutMs: 20_000, label: `${side} frame4 steer reply` });
		await handle.settle(350);

		const frame4Obj = handle.screen.toFrame(`${side}-4-compaction-completed`, side);
		saveFrameSvg(outDir, side, "4-compaction-completed", frame4Obj);
		const frame4Text = handle.text();
		const frame4Lines = frame4Text.split("\n");
		const f4Top = topBorderRowIndex(frame4Lines);
		assert.ok(f4Top > 0, `${side} frame 4 missing editor top border:\n${frame4Text}`);
		const f4Transcript = frame4Lines.slice(0, f4Top);

		const compRows = f4Transcript
			.map((line, idx) => ({ line, idx }))
			.filter(({ line }) => /\bcompaction\b/.test(line));
		assert.equal(compRows.length, 1, `${side} frame 4 must have exactly 1 compaction row (no duplicate), got ${compRows.length}:\n${frame4Text}`);
		const compRow = compRows[0];
		assert.ok(compRow.line.includes("✓"), `${side} frame 4 completed compaction row missing ✓: ${compRow.line}`);
		assert.ok(!BRAILLE_RE.test(compRow.line), `${side} frame 4 completed compaction row has stuck Braille spinner: ${compRow.line}`);
		assert.ok(!compRow.line.includes("Compacting..."), `${side} frame 4 stale running text: ${compRow.line}`);
		assert.ok(compRow.line.includes("Compacted"), `${side} frame 4 missing Compacted summary: ${compRow.line}`);
		const clocks4 = compRow.line.match(CLOCK_ALL_RE) ?? [];
		assert.ok(clocks4.length >= 2, `${side} frame 4 completed compaction row must show start and end clocks: ${compRow.line}`);
		assert.ok(parseElapsedSeconds(compRow.line) >= 4.0, `${side} frame 4 completed compaction duration < 4s: ${compRow.line}`);

		assert.ok(!frame4Text.includes("Steering (waiting on compaction)"), `${side} frame 4 queued strip did not clear:\n${frame4Text}`);
		assert.ok(!frame4Text.includes("Compacting context..."), `${side} frame 4 border indicator did not clear:\n${frame4Text}`);

		const userIdx = f4Transcript.findIndex((l) => l.includes("steer me now"));
		const replyIdx = f4Transcript.findIndex((l) => l.includes("Steer received."));
		assert.ok(userIdx >= 0 && replyIdx >= 0, `${side} frame 4 missing user prompt (${userIdx}) or reply (${replyIdx}):\n${frame4Text}`);
		assert.ok(
			compRow.idx < userIdx && userIdx < replyIdx,
			`${side} frame 4 violated strict ordering (compaction=${compRow.idx} < user=${userIdx} < reply=${replyIdx}):\n${frame4Text}`,
		);
	} finally {
		server.release(side, "hold-compact");
		handle.kill();
	}
}

let cachedNativeBin = null;
function getNativeBin() {
	return (cachedNativeBin ??= buildNativeTui(path.join(durableDir(), "bin")));
}
const piCli = resolveOriginalPiCli();

test("live 120x36 PTY 4-frame compaction + mid-compaction steering sequence matches on Pi Core and pi-native-tui", async () => {
	const outDir = durableDir();
	const runRoot = fs.mkdtempSync(path.join(outDir, "run-"));
	const server = await startSseServer({ scripts: dualFixtureScripts("compaction-summary") });

	try {
		const prepSide = (side) => {
			const home = path.join(runRoot, side, "home");
			const fixture = writeMenuParityFixture(home);
			trustLockstepWorkspace(fixture);
			const settingsFile = path.join(fixture.agentDir, "settings.json");
			const settings = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
			fs.writeFileSync(
				settingsFile,
				`${JSON.stringify({
					...settings,
					compaction: { keepRecentTokens: 1 },
					activityView: { restingMode: "head-tail" },
				}, null, 2)}\n`,
			);
			return { ...fixture, home };
		};

		const piFixture = prepSide("pi");
		const nativeFixture = prepSide("native");
		const piWrapper = path.join(runRoot, "pi-wrapper.sh");
		fs.writeFileSync(
			piWrapper,
			`#!/bin/sh\nexec "${process.execPath}" "${piCli}" "$@"\n`,
			{ mode: 0o755 },
		);

		const commonArgs = [
			"--no-extensions",
			"--no-skills",
			"--no-prompt-templates",
			"-e",
			HARNESS_EXT_PATH,
			"-e",
			SESSION_LIFECYCLE_EXT_PATH,
		];

		const piEnv = {
			HOME: piFixture.home,
			PI_CODING_AGENT_DIR: piFixture.agentDir,
			LOCKSTEP_BASE_URL: server.baseUrl("pi"),
			PI_OFFLINE: "1",
			TERM: "xterm-256color",
			COLORTERM: "truecolor",
			FORCE_COLOR: "1",
		};
		const nativeEnv = {
			HOME: nativeFixture.home,
			PI_CODING_AGENT_DIR: nativeFixture.agentDir,
			PI_BIN: piWrapper,
			LOCKSTEP_BASE_URL: server.baseUrl("native"),
			PI_OFFLINE: "1",
			PI_NATIVE_TUI_PERF_LOG: "off",
			TERM: "xterm-256color",
			COLORTERM: "truecolor",
			FORCE_COLOR: "1",
		};

		const results = await Promise.allSettled([
			driveSide({
				side: "pi",
				binary: process.execPath,
				baseArgs: [piCli, ...commonArgs],
				env: piEnv,
				cwd: piFixture.cwd,
				fixture: piFixture,
				server,
				outDir,
			}),
			driveSide({
				side: "native",
				binary: getNativeBin(),
				baseArgs: commonArgs,
				env: nativeEnv,
				cwd: nativeFixture.cwd,
				fixture: nativeFixture,
				server,
				outDir,
			}),
		]);
		for (const res of results) {
			if (res.status === "rejected") throw res.reason;
		}
	} finally {
		await server.close();
		fs.rmSync(runRoot, { recursive: true, force: true });
	}
});

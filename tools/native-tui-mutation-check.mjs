#!/usr/bin/env node
/**
 * Layer 4 Mutation / Fault-Injection Verification for pi-native-tui.
 *
 * Copies yolo-packs/pi-native-tui/src/ into a scratch directory under
 * $YOLO_DURABLE_DIR (never /tmp), applies each targeted real-regression mutant
 * one at a time, runs its targeted fast Go test suite, and asserts every single
 * mutant is KILLED (non-zero test exit without build failure).
 *
 * Usage:
 *   node tools/native-tui-mutation-check.mjs            # run all mutants
 *   node tools/native-tui-mutation-check.mjs --list     # list configured mutants
 *   node tools/native-tui-mutation-check.mjs --dry-run  # verify patterns & print commands
 *   node tools/native-tui-mutation-check.mjs --json     # machine-readable JSON output
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, "..");
export const NATIVE_TUI_SRC_DIR = path.join(REPO_ROOT, "yolo-packs", "pi-native-tui", "src");

export const GO_TEST_PACKAGES = ["./cmd/pi-native-tui/", "./internal/markdown/"];

export const MUTANTS = Object.freeze([
	{
		id: "hydration-clobbers-streaming",
		file: "cmd/pi-native-tui/app.go",
		description: "Re-introduce a.isStreaming = false clobber in startup hydration (app.go)",
		find: "\t\ta.hydrateMessagesLocked(m.messages)\n\t\ta.isStreaming = prevStreaming || m.state.IsStreaming",
		replace: "\t\ta.hydrateMessagesLocked(m.messages)\n\t\ta.isStreaming = false",
		testPattern: "^(TestHydrationPreservesLiveStreamingState)$",
		timeout: "30s",
	},
	{
		id: "swallow-prompt-rpc-error",
		file: "cmd/pi-native-tui/app.go",
		description: "Ignore resp.Success == false in dispatchPromptRPC (app.go)",
		find: [
			"\tresp, err := client.Call(ctx, method, params)",
			"\treason := rpcCallFailureReason(method, resp, err)",
			'\tif reason == "" {',
			"\t\treturn",
			"\t}",
		].join("\n"),
		replace: [
			"\t_, err := client.Call(ctx, method, params)",
			"\tif err == nil {",
			"\t\treturn",
			"\t}",
			"\treason := err.Error()",
		].join("\n"),
		testPattern: "^(TestPromptRPCAlreadyProcessingRetriesViaSteer|TestPromptAndSteerRPCFailureRestoresEditorAndShowsNotice)$",
		timeout: "30s",
	},
	{
		id: "mystery-working-no-live-row",
		file: "cmd/pi-native-tui/app.go",
		description: "Return nil from liveWaitingActivityLinesLocked (app.go)",
		find: [
			"func (a *App) liveWaitingActivityLinesLocked(cols int) []string {",
			"\tif !a.showWaitingModelRowLocked() {",
			"\t\treturn nil",
			"\t}",
		].join("\n"),
		replace: [
			"func (a *App) liveWaitingActivityLinesLocked(cols int) []string {",
			"\tif a != nil || !a.showWaitingModelRowLocked() {",
			"\t\treturn nil",
			"\t}",
		].join("\n"),
		testPattern: "^(TestWaitingOnModelActivityRowAppearsAfterToolEndAndClearsCleanly)$",
		timeout: "30s",
	},
	{
		id: "bare-cr-paste-ignored",
		file: "cmd/pi-native-tui/editor.go",
		description: "Ignore bare \\r line breaks in normalizePasteLineEndings (editor.go)",
		find: [
			'\ts = strings.ReplaceAll(s, "\\r\\n", "\\n")',
			'\treturn strings.ReplaceAll(s, "\\r", "\\n")',
		].join("\n"),
		replace: [
			'\ts = strings.ReplaceAll(s, "\\r\\n", "\\n")',
			'\treturn strings.ReplaceAll(s, "\\r", "")',
		].join("\n"),
		testPattern: "^(TestEditorPasteNormalizesLineEndings|TestAppDialogEditorPasteNormalizesLineEndings)$",
		timeout: "30s",
	},
	{
		id: "missing-left-margin",
		file: "internal/markdown/render.go",
		description: "Drop PaddingX left padding in internal/markdown/render.go",
		find: [
			"\tpadX := opts.PaddingX",
			"\tif padX < 0 || width < 2*padX+1 {",
			"\t\tpadX = 0",
			"\t}",
		].join("\n"),
		replace: [
			"\tpadX := 0",
			"\tif padX < 0 || width < 2*padX+1 {",
			"\t\tpadX = 0",
			"\t}",
		].join("\n"),
		testPattern: "^(TestRenderPaddingXNonCodeBlocksAndCodeFlush|TestTranscriptMarginStreamingAssistantMarkdownStartsAtCol1|TestTranscriptMarginHydratedAssistantMarkdownAndCodeBlock)$",
		timeout: "30s",
	},
	{
		id: "search-empty-backspace-lock",
		file: "cmd/pi-native-tui/transcript_search.go",
		description: "Drop a.mu.Unlock() on empty Backspace in transcript_search.go",
		find: [
			'\tcase keyStr == "backspace":',
			"\t\trs := []rune(a.search.query)",
			"\t\tif len(rs) == 0 {",
			"\t\t\ta.mu.Unlock()",
			"\t\t\treturn true",
			"\t\t}",
		].join("\n"),
		replace: [
			'\tcase keyStr == "backspace":',
			"\t\trs := []rune(a.search.query)",
			"\t\tif len(rs) == 0 {",
			"\t\t\treturn true",
			"\t\t}",
		].join("\n"),
		testPattern: "^(TestDSTRegressionTranscriptSearchRepeatCtrlFAndEmptyBackspace)$",
		timeout: "5s",
	},
]);

export function resolveMutationWorkRoot(env = process.env, repoRoot = REPO_ROOT) {
	const durableBase = env.YOLO_DURABLE_DIR || path.join(repoRoot, ".yolo", "durable");
	return path.join(durableBase, "native-tui-mutation");
}

export function parseArgs(argv) {
	let list = false;
	let dryRun = false;
	let json = false;
	let help = false;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--list") {
			list = true;
		} else if (arg === "--dry-run") {
			dryRun = true;
		} else if (arg === "--json") {
			json = true;
		} else if (arg === "-h" || arg === "--help") {
			help = true;
		} else {
			throw new Error(`Unknown argument: ${arg}`);
		}
	}

	return { list, dryRun, json, help };
}

export function countOccurrences(haystack, needle) {
	if (!needle) return 0;
	let count = 0;
	let idx = 0;
	while (true) {
		const found = haystack.indexOf(needle, idx);
		if (found === -1) break;
		count += 1;
		idx = found + needle.length;
	}
	return count;
}

export function applyMutantSource(source, mutant) {
	const occurrences = countOccurrences(source, mutant.find);
	if (occurrences === 0) {
		throw new Error(`Mutant "${mutant.id}" search pattern not found in ${mutant.file}`);
	}
	if (occurrences > 1) {
		throw new Error(
			`Mutant "${mutant.id}" search pattern matched ${occurrences} times (expected exactly 1) in ${mutant.file}`,
		);
	}
	const idx = source.indexOf(mutant.find);
	return source.slice(0, idx) + mutant.replace + source.slice(idx + mutant.find.length);
}

export function buildGoTestArgs(mutant) {
	return [
		"test",
		"-mod=vendor",
		"-count=1",
		`-timeout=${mutant.timeout}`,
		"-run",
		mutant.testPattern,
		...GO_TEST_PACKAGES,
	];
}

export function verifyMutantPatterns(srcDir = NATIVE_TUI_SRC_DIR, mutants = MUTANTS) {
	const results = [];
	let ok = true;

	for (const mutant of mutants) {
		const absPath = path.join(srcDir, mutant.file);
		if (!fs.existsSync(absPath)) {
			ok = false;
			results.push({
				id: mutant.id,
				file: mutant.file,
				ok: false,
				occurrences: 0,
				error: `Source file does not exist: ${mutant.file}`,
			});
			continue;
		}
		const source = fs.readFileSync(absPath, "utf8");
		const occurrences = countOccurrences(source, mutant.find);
		const matched = occurrences === 1;
		if (!matched) ok = false;
		results.push({
			id: mutant.id,
			file: mutant.file,
			ok: matched,
			occurrences,
			...(matched
				? {}
				: {
						error:
							occurrences === 0
								? `Search pattern not found in ${mutant.file}`
								: `Search pattern matched ${occurrences} times (expected 1) in ${mutant.file}`,
					}),
		});
	}

	return { ok, results };
}

function resolveGoCache(env, fallbackDir) {
	if (env.GOCACHE) return env.GOCACHE;
	const probe = spawnSync("go", ["env", "GOCACHE"], { env, encoding: "utf8" });
	if (probe.status === 0 && probe.stdout.trim()) {
		return probe.stdout.trim();
	}
	return fallbackDir;
}

function summarizeTestFailure(output) {
	const lines = output
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	for (const line of lines) {
		if (
			line.startsWith("--- FAIL:") ||
			line.startsWith("FAIL\t") ||
			line.startsWith("panic:") ||
			line.includes("timed out")
		) {
			return line;
		}
	}
	return lines[0] || "non-zero exit";
}

export function runMutationSuite({
	srcDir = NATIVE_TUI_SRC_DIR,
	env = process.env,
	dryRun = false,
	workRoot = resolveMutationWorkRoot(env),
	mutants = MUTANTS,
} = {}) {
	const patternCheck = verifyMutantPatterns(srcDir, mutants);
	if (!patternCheck.ok) {
		const failures = patternCheck.results.filter((r) => !r.ok);
		return {
			ok: false,
			dryRun,
			workRoot,
			total: mutants.length,
			killed: 0,
			survived: 0,
			errored: failures.length,
			patternCheck,
			results: failures.map((f) => ({
				id: f.id,
				file: f.file,
				outcome: "pattern_error",
				error: f.error,
			})),
		};
	}

	if (dryRun) {
		return {
			ok: true,
			dryRun: true,
			workRoot,
			total: mutants.length,
			results: mutants.map((m) => ({
				id: m.id,
				file: m.file,
				description: m.description,
				patternMatched: true,
				timeout: m.timeout,
				command: ["go", ...buildGoTestArgs(m)].join(" "),
			})),
		};
	}

	fs.mkdirSync(workRoot, { recursive: true });
	const runDir = fs.mkdtempSync(path.join(workRoot, "run-"));
	const copySrcDir = path.join(runDir, "src");
	const homeDir = path.join(runDir, "home");
	const agentDir = path.join(runDir, "agent");
	const fallbackGoCache = path.join(runDir, "gocache");

	try {
		fs.mkdirSync(homeDir, { recursive: true });
		fs.mkdirSync(agentDir, { recursive: true });
		fs.cpSync(srcDir, copySrcDir, {
			recursive: true,
			filter: (srcPath) => path.basename(srcPath) !== "pi-native-tui-go",
		});

		const goCache = resolveGoCache(env, fallbackGoCache);
		const testEnv = {
			...env,
			HOME: homeDir,
			PI_CODING_AGENT_DIR: agentDir,
			GOCACHE: goCache,
		};

		const results = [];
		let killed = 0;
		let survived = 0;
		let errored = 0;

		for (const mutant of mutants) {
			const targetFile = path.join(copySrcDir, mutant.file);
			const original = fs.readFileSync(targetFile, "utf8");
			const mutated = applyMutantSource(original, mutant);
			const args = buildGoTestArgs(mutant);
			const startedAt = Date.now();

			let res;
			try {
				fs.writeFileSync(targetFile, mutated, "utf8");
				res = spawnSync("go", args, {
					cwd: copySrcDir,
					env: testEnv,
					encoding: "utf8",
				});
			} finally {
				fs.writeFileSync(targetFile, original, "utf8");
			}

			const durationMs = Date.now() - startedAt;
			const combinedOutput = `${res.stdout || ""}\n${res.stderr || ""}`;

			let outcome;
			let detail;
			if (res.error) {
				outcome = "error";
				detail = res.error.message;
				errored += 1;
			} else if (res.signal) {
				outcome = "error";
				detail = `go test terminated by signal ${res.signal}`;
				errored += 1;
			} else if (res.status === 0) {
				outcome = "survived";
				detail = "Go test exited 0 — mutant was NOT killed!";
				survived += 1;
			} else if (/\[(build|setup) failed\]/.test(combinedOutput)) {
				outcome = "build_failed";
				detail = summarizeTestFailure(combinedOutput);
				errored += 1;
			} else {
				outcome = "killed";
				detail = summarizeTestFailure(combinedOutput);
				killed += 1;
			}

			results.push({
				id: mutant.id,
				file: mutant.file,
				description: mutant.description,
				outcome,
				exitCode: res.status,
				durationMs,
				detail,
				command: ["go", ...args].join(" "),
			});
		}

		return {
			ok: killed === mutants.length && survived === 0 && errored === 0,
			dryRun: false,
			workRoot,
			total: mutants.length,
			killed,
			survived,
			errored,
			results,
		};
	} finally {
		fs.rmSync(runDir, { recursive: true, force: true });
	}
}

function printHelp() {
	console.log(`Usage: node tools/native-tui-mutation-check.mjs [options]

Layer 4 mutation / fault-injection verification for pi-native-tui.
Copies yolo-packs/pi-native-tui/src/ into $YOLO_DURABLE_DIR/native-tui-mutation
(never /tmp), injects 6 targeted real-regression mutants one at a time, and
verifies every mutant is KILLED by its targeted Go test suite.

Options:
  --list      List the configured mutants and exit.
  --dry-run   Verify mutant patterns against live source and print commands.
  --json      Emit machine-readable JSON output.
  -h, --help  Show this help text.
`);
}

function main(argv = process.argv.slice(2)) {
	let opts;
	try {
		opts = parseArgs(argv);
	} catch (err) {
		console.error(`native-tui-mutation-check: ${err.message}`);
		process.exitCode = 2;
		return;
	}

	if (opts.help) {
		printHelp();
		return;
	}

	if (opts.list) {
		const items = MUTANTS.map((m) => ({
			id: m.id,
			file: m.file,
			description: m.description,
			testPattern: m.testPattern,
			timeout: m.timeout,
		}));
		if (opts.json) {
			console.log(JSON.stringify({ total: items.length, mutants: items }, null, 2));
		} else {
			for (const item of items) {
				console.log(`${item.id}\t${item.file}\t${item.description}`);
			}
		}
		return;
	}

	const summary = runMutationSuite({ dryRun: opts.dryRun });
	if (opts.json) {
		console.log(JSON.stringify(summary, null, 2));
	} else if (opts.dryRun) {
		console.log(`native-tui-mutation-check (dry-run): ${summary.total} mutants verified`);
		console.log(`workRoot: ${summary.workRoot}`);
		for (const r of summary.results) {
			if (r.outcome === "pattern_error") {
				console.error(`  [ERROR] ${r.id} (${r.file}): ${r.error}`);
			} else {
				console.log(`  [READY] ${r.id} (${r.file})`);
				console.log(`          ${r.command}`);
			}
		}
	} else {
		console.log(
			`native-tui-mutation-check: ${summary.killed}/${summary.total} mutants killed (survived=${summary.survived}, errored=${summary.errored})`,
		);
		for (const r of summary.results) {
			const tag = r.outcome === "killed" ? "KILLED" : r.outcome.toUpperCase();
			const timing = typeof r.durationMs === "number" ? ` (${r.durationMs}ms)` : "";
			console.log(`  [${tag}] ${r.id}${timing}: ${r.detail || r.error || ""}`);
		}
	}

	if (!summary.ok) {
		process.exitCode = 1;
	}
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
	main();
}

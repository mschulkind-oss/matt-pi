import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
	MUTANTS,
	NATIVE_TUI_SRC_DIR,
	REPO_ROOT,
	applyMutantSource,
	buildGoTestArgs,
	resolveMutationWorkRoot,
	verifyMutantPatterns,
} from "../../tools/native-tui-mutation-check.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TOOL_PATH = path.resolve(__dirname, "../../tools/native-tui-mutation-check.mjs");

const EXPECTED_MUTANT_IDS = [
	"hydration-clobbers-streaming",
	"swallow-prompt-rpc-error",
	"mystery-working-no-live-row",
	"bare-cr-paste-ignored",
	"missing-left-margin",
	"search-empty-backspace-lock",
];

function stripJsComments(source) {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
		.replace(/(^|[^:\\])\/\/[^\n]*/g, (match, prefix) => prefix + " ".repeat(match.length - prefix.length));
}

test("resolveMutationWorkRoot uses YOLO_DURABLE_DIR or .yolo/durable (never /tmp)", () => {
	const fromEnv = resolveMutationWorkRoot({ YOLO_DURABLE_DIR: "/var/durable/run1" });
	assert.equal(fromEnv, "/var/durable/run1/native-tui-mutation");
	assert.ok(!fromEnv.startsWith("/tmp"));

	const fallback = resolveMutationWorkRoot({}, REPO_ROOT);
	assert.equal(fallback, path.join(REPO_ROOT, ".yolo", "durable", "native-tui-mutation"));

	const toolCode = stripJsComments(fs.readFileSync(TOOL_PATH, "utf8"));
	assert.doesNotMatch(toolCode, /\btmpdir\b/, "mutation script must never import or call os.tmpdir()");
	assert.doesNotMatch(toolCode, /["'`]\/tmp\b/, "mutation script must never reference /tmp");
});

test("every mutant exact search pattern matches uniquely in the live pi-native-tui source tree", () => {
	assert.equal(MUTANTS.length, 6);
	assert.deepEqual(
		MUTANTS.map((m) => m.id),
		EXPECTED_MUTANT_IDS,
	);

	const verification = verifyMutantPatterns(NATIVE_TUI_SRC_DIR);
	assert.equal(
		verification.ok,
		true,
		`Mutant pattern rot detected: ${JSON.stringify(verification.results.filter((r) => !r.ok), null, 2)}`,
	);
	for (const entry of verification.results) {
		assert.equal(entry.ok, true, `Mutant ${entry.id} failed pattern match`);
		assert.equal(entry.occurrences, 1, `Mutant ${entry.id} expected 1 match, got ${entry.occurrences}`);
	}

	for (const mutant of MUTANTS) {
		const original = fs.readFileSync(path.join(NATIVE_TUI_SRC_DIR, mutant.file), "utf8");
		const mutated = applyMutantSource(original, mutant);
		assert.notEqual(mutated, original, `Mutant ${mutant.id} must actually modify ${mutant.file}`);
	}
});

test("applyMutantSource fails loudly on missing or ambiguous patterns", () => {
	const sample = { id: "demo", file: "demo.go", find: "alpha", replace: "beta" };
	assert.throws(() => applyMutantSource("gamma", sample), /not found/);
	assert.throws(() => applyMutantSource("alpha and alpha", sample), /matched 2 times/);
	assert.equal(applyMutantSource("before alpha after", sample), "before beta after");
});

test("search-empty-backspace-lock uses -timeout=5s so deadlock is killed cleanly", () => {
	const lockMutant = MUTANTS.find((m) => m.id === "search-empty-backspace-lock");
	assert.ok(lockMutant);
	const args = buildGoTestArgs(lockMutant);
	assert.ok(args.includes("-timeout=5s"), `expected -timeout=5s in ${JSON.stringify(args)}`);
	assert.ok(args.includes("-mod=vendor"));
});

test("CLI --list and --list --json output all 6 configured mutants", () => {
	const textRun = spawnSync(process.execPath, [TOOL_PATH, "--list"], {
		cwd: REPO_ROOT,
		encoding: "utf8",
	});
	assert.equal(textRun.status, 0, textRun.stderr);
	for (const id of EXPECTED_MUTANT_IDS) {
		assert.ok(textRun.stdout.includes(id), `--list output missing mutant ${id}`);
	}

	const jsonRun = spawnSync(process.execPath, [TOOL_PATH, "--list", "--json"], {
		cwd: REPO_ROOT,
		encoding: "utf8",
	});
	assert.equal(jsonRun.status, 0, jsonRun.stderr);
	const parsed = JSON.parse(jsonRun.stdout);
	assert.equal(parsed.total, 6);
	assert.deepEqual(
		parsed.mutants.map((m) => m.id),
		EXPECTED_MUTANT_IDS,
	);
});

test("CLI --dry-run and --dry-run --json verify patterns and use durable workRoot", () => {
	const durableDir = "/var/durable/test-mutation-dry-run";
	const env = { ...process.env, YOLO_DURABLE_DIR: durableDir };

	const textRun = spawnSync(process.execPath, [TOOL_PATH, "--dry-run"], {
		cwd: REPO_ROOT,
		env,
		encoding: "utf8",
	});
	assert.equal(textRun.status, 0, textRun.stderr);
	assert.ok(textRun.stdout.includes("6 mutants verified"));
	assert.ok(textRun.stdout.includes(path.join(durableDir, "native-tui-mutation")));

	const jsonRun = spawnSync(process.execPath, [TOOL_PATH, "--dry-run", "--json"], {
		cwd: REPO_ROOT,
		env,
		encoding: "utf8",
	});
	assert.equal(jsonRun.status, 0, jsonRun.stderr);
	const parsed = JSON.parse(jsonRun.stdout);
	assert.equal(parsed.ok, true);
	assert.equal(parsed.dryRun, true);
	assert.equal(parsed.total, 6);
	assert.equal(parsed.workRoot, path.join(durableDir, "native-tui-mutation"));
	assert.ok(!parsed.workRoot.startsWith("/tmp"));
	assert.equal(parsed.results.length, 6);
	for (const r of parsed.results) {
		assert.equal(r.patternMatched, true, `dry-run patternMatched false for ${r.id}`);
		assert.match(r.command, /^go test -mod=vendor /);
	}
});

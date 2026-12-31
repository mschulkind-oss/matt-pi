import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
	buildExtensionArgs,
	parseDevArgs,
	readRepoExtensions,
	resolveMergedExtensions,
} from "../../tools/dev-pi.mjs";

test("readRepoExtensions lists only .pi/agent/extensions/* entries from extensions/pack.json", () => {
	const exts = readRepoExtensions();
	const names = exts.map((e) => e.name);
	assert.ok(names.includes("runtime-inspect.ts"));
	assert.ok(names.includes("idle-compaction.ts"));
	assert.ok(names.includes("session-recap"));
	assert.ok(!names.includes("subagent-worktree-setup.mjs"));
});

test("resolveMergedExtensions replaces matt-pi extensions with live workspace files and keeps host extensions", () => {
	const fakeAgentExtDir = mkdtempSync(join(tmpdir(), "dev-pi-ext-"));
	try {
		writeFileSync(join(fakeAgentExtDir, "yolo-copilot-auth.js"), "// host");
		const symlinkTarget = join(fakeAgentExtDir, ".linked-host.js");
		writeFileSync(symlinkTarget, "// linked host");
		symlinkSync(symlinkTarget, join(fakeAgentExtDir, "yolo-provider-policy.js"));
		writeFileSync(join(fakeAgentExtDir, "runtime-inspect.ts"), "// stale ro pack copy");
		mkdirSync(join(fakeAgentExtDir, "session-recap"));
		writeFileSync(join(fakeAgentExtDir, "session-recap/index.ts"), "// stale ro pack copy");

		const merged = resolveMergedExtensions({ agentExtDir: fakeAgentExtDir });
		const byName = new Map(merged.map((e) => [e.name, e.path]));

		assert.equal(byName.get("yolo-copilot-auth.js"), join(fakeAgentExtDir, "yolo-copilot-auth.js"));
		assert.equal(byName.get("yolo-provider-policy.js"), join(fakeAgentExtDir, "yolo-provider-policy.js"));
		assert.match(byName.get("runtime-inspect.ts"), /\/extensions\/runtime-inspect\.ts$/);
		assert.match(byName.get("idle-compaction.ts"), /\/extensions\/idle-compaction\.ts$/);
		assert.match(byName.get("session-recap"), /\/extensions\/session-recap$/);

		const args = buildExtensionArgs(merged);
		assert.equal(args[0], "--no-extensions");
		assert.equal(args.filter((a) => a === "-e").length, merged.length);
	} finally {
		rmSync(fakeAgentExtDir, { recursive: true, force: true });
	}
});

test("parseDevArgs separates --core, --local-core, --dry-run from passthrough Pi args", () => {
	const parsed = parseDevArgs(["--core", "--local-core", "--dry-run", "--resume", "-m", "foo"]);
	assert.equal(parsed.core, true);
	assert.equal(parsed.localCore, true);
	assert.equal(parsed.dryRun, true);
	assert.deepEqual(parsed.passthrough, ["--resume", "-m", "foo"]);
});

test("bin/pi-dev and bin/pi-core-dev shims pass through arbitrary CLI args from any cwd", () => {
	const repoRoot = resolve(import.meta.dirname, "../..");
	const tmpCwd = mkdtempSync(join(tmpdir(), "pi-dev-shim-cwd-"));
	try {
		const outNative = JSON.parse(
			execFileSync(join(repoRoot, "bin/pi-dev"), ["--dry-run", "--resume", "-m", "claude-sonnet"], {
				cwd: tmpCwd,
				encoding: "utf8",
			}),
		);
		assert.match(outNative.binary, /pi-native-tui-go$/);
		assert.deepEqual(outNative.args.slice(-3), ["--resume", "-m", "claude-sonnet"]);

		const outCore = JSON.parse(
			execFileSync(join(repoRoot, "bin/pi-core-dev"), ["--dry-run", "-c", "hello"], {
				cwd: tmpCwd,
				encoding: "utf8",
			}),
		);
		assert.equal(outCore.binary, "pi");
		assert.deepEqual(outCore.args.slice(-2), ["-c", "hello"]);

		// --dry-run --local-core must not create or mutate pi-local-core on disk
		const shimPath = join(repoRoot, ".yolo/durable/dev-bin/pi-local-core");
		if (existsSync(shimPath)) rmSync(shimPath);
		const cliDist = join(repoRoot, "forks/pi/packages/coding-agent/dist/cli.js");
		if (existsSync(cliDist)) {
			const outLocal = JSON.parse(
				execFileSync(process.execPath, [join(repoRoot, "tools/dev-pi.mjs"), "--dry-run", "--local-core"], {
					cwd: tmpCwd,
					encoding: "utf8",
				}),
			);
			assert.match(outLocal.piBin, /pi-local-core$/);
			assert.equal(existsSync(shimPath), false);
		}
	} finally {
		rmSync(tmpCwd, { recursive: true, force: true });
	}
});

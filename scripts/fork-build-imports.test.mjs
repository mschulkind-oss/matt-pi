import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { installConsumer } from "./fork-build.mjs";

const forkBuild = new URL("./fork-build.mjs", import.meta.url);
const source = readFileSync(forkBuild, "utf8");

test("fork-build imports helpers that exist in this Pi release source", async () => {
	const imports = [...source.matchAll(/import\s*\{([^}]+)\}\s*from\s*["'](\.{1,2}\/[^"']+)["']/gs)];
	assert.ok(imports.length > 0, "expected local helper imports in fork-build.mjs");

	for (const [, bindings, specifier] of imports) {
		const helper = await import(new URL(specifier, forkBuild));
		for (const binding of bindings.split(",").map((part) => part.trim()).filter(Boolean)) {
			const importedName = binding.split(/\s+as\s+/)[0];
			assert.ok(Object.hasOwn(helper, importedName), `${specifier} does not export ${importedName}`);
		}
	}
});

test("fork-build keeps the declared consumer and launcher paths", () => {
	assert.match(source, /join\(home, "\.local\/share\/pi-fork"\)/);
	assert.match(source, /assemble\(\{/);
	assert.match(source, /smokeTest\(stagingDir\)/);
	assert.match(source, /\.\.\/share\/pi-fork\/node_modules\/\.bin\/pi/);
	assert.match(source, /process\.env\.HOME \|\| homedir\(\)/);
});

test("fork-build installs dependencies with the pruned installer when requested", () => {
	assert.match(source, /installForkBuildDeps\(\{/);
	assert.match(source, /process\.argv\.includes\("--install"\)/);
});

test("installConsumer preserves existing install when smoke test fails and swaps atomically on success", () => {
	const home = mkdtempSync(join(process.env.YOLO_DURABLE_DIR || tmpdir(), "fork-build-home-"));
	try {
		const liveDir = join(home, ".local/share/pi-fork");
		mkdirSync(liveDir, { recursive: true });
		writeFileSync(join(liveDir, "marker.txt"), "previous-good-install");

		assert.throws(
			() =>
				installConsumer({
					home,
					assemble: ({ directory }) => {
						mkdirSync(directory, { recursive: true });
						writeFileSync(join(directory, "marker.txt"), "new-untested-install");
						return { packageCount: 1, fileCount: 1 };
					},
					smokeTest: () => {
						throw new Error("synthetic smoke failure");
					},
				}),
			/synthetic smoke failure/,
		);
		assert.equal(readFileSync(join(liveDir, "marker.txt"), "utf8"), "previous-good-install");

		installConsumer({
			home,
			assemble: ({ directory }) => {
				mkdirSync(join(directory, "node_modules/.bin"), { recursive: true });
				writeFileSync(join(directory, "marker.txt"), "new-verified-install");
				return { packageCount: 1, fileCount: 1 };
			},
			smokeTest: (dir) => {
				assert.notEqual(dir, liveDir);
				assert.equal(readFileSync(join(dir, "marker.txt"), "utf8"), "new-verified-install");
			},
		});
		assert.equal(readFileSync(join(liveDir, "marker.txt"), "utf8"), "new-verified-install");
		assert.equal(existsSync(join(home, ".local/bin/pi")), false); // broken symlink target doesn't exist, lstat/readlink is enough
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("installConsumer falls back to os.homedir() when HOME is unset", () => {
	const prevHome = process.env.HOME;
	delete process.env.HOME;
	try {
		// Verify default parameter resolves without throwing on undefined HOME.
		assert.throws(
			() =>
				installConsumer({
					assemble: ({ directory }) => {
						assert.equal(directory.startsWith(join(homedir(), ".local/share/")), true);
						throw new Error("stop-before-swap");
					},
				}),
			/stop-before-swap/,
		);
	} finally {
		if (prevHome !== undefined) process.env.HOME = prevHome;
	}
});

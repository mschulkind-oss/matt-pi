import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assembleConsumerInstall } from "./consumer-assemble.mjs";

test("assembleConsumerInstall copies runtime closure, preserves nested overrides, filters pruned files, and links bin", () => {
	const scratch = mkdtempSync(join(process.env.YOLO_DURABLE_DIR || tmpdir(), "consumer-assemble-test-"));
	try {
		const repoRoot = join(scratch, "repo");
		const outDir = join(scratch, "out");

		// Workspace package: @scope/cli
		const cliDir = join(repoRoot, "packages/cli");
		mkdirSync(join(cliDir, "dist"), { recursive: true });
		mkdirSync(join(cliDir, "docs"), { recursive: true });
		writeFileSync(
			join(cliDir, "package.json"),
			JSON.stringify({
				name: "@scope/cli",
				version: "1.2.3",
				type: "module",
				bin: { mycli: "dist/cli.js" },
				files: ["dist", "docs", "README.md"],
				dependencies: { "@scope/lib": "1.2.3", "dep-a": "1.0.0" },
				devDependencies: { "dev-only": "1.0.0" },
			}),
		);
		writeFileSync(join(cliDir, "dist/cli.js"), "#!/usr/bin/env node\nconsole.log('ok');\n");
		writeFileSync(join(cliDir, "dist/cli.js.map"), "{}");
		writeFileSync(join(cliDir, "dist/cli.d.ts"), "export {};");
		writeFileSync(join(cliDir, "docs/guide.md"), "# guide");
		writeFileSync(join(cliDir, "README.md"), "# cli");

		// Workspace package: @scope/lib
		const libDir = join(repoRoot, "packages/lib");
		mkdirSync(join(libDir, "dist"), { recursive: true });
		writeFileSync(
			join(libDir, "package.json"),
			JSON.stringify({
				name: "@scope/lib",
				version: "1.2.3",
				files: ["dist"],
				dependencies: { "dep-a": "2.0.0" },
			}),
		);
		writeFileSync(join(libDir, "dist/index.js"), "export const x = 1;\n");

		// Root node_modules links for workspace packages
		mkdirSync(join(repoRoot, "node_modules/@scope"), { recursive: true });
		symlinkSync("../../packages/cli", join(repoRoot, "node_modules/@scope/cli"));
		symlinkSync("../../packages/lib", join(repoRoot, "node_modules/@scope/lib"));

		// Third-party dep-a v1.0.0 at root
		const depARoot = join(repoRoot, "node_modules/dep-a");
		mkdirSync(join(depARoot, "styles"), { recursive: true });
		mkdirSync(join(depARoot, "test"), { recursive: true });
		writeFileSync(join(depARoot, "package.json"), JSON.stringify({ name: "dep-a", version: "1.0.0", main: "index.js" }));
		writeFileSync(join(depARoot, "index.js"), "export const v = '1.0.0';\n");
		writeFileSync(join(depARoot, "styles/theme.css"), "body {}");
		writeFileSync(join(depARoot, "styles/theme.scss"), "$c: red;");
		writeFileSync(join(depARoot, "tsconfig.tsbuildinfo"), "{}");
		writeFileSync(join(depARoot, "test/spec.js"), "test");

		// Nested override dep-a v2.0.0 inside packages/lib
		const depANested = join(libDir, "node_modules/dep-a");
		mkdirSync(depANested, { recursive: true });
		writeFileSync(join(depANested, "package.json"), JSON.stringify({ name: "dep-a", version: "2.0.0", main: "index.js" }));
		writeFileSync(join(depANested, "index.js"), "export const v = '2.0.0';\n");

		// Dev-only package that must NOT be copied
		const devOnly = join(repoRoot, "node_modules/dev-only");
		mkdirSync(devOnly, { recursive: true });
		writeFileSync(join(devOnly, "package.json"), JSON.stringify({ name: "dev-only", version: "1.0.0" }));
		writeFileSync(join(devOnly, "index.js"), "export {};\n");

		const stats = assembleConsumerInstall({ repoRoot, directory: outDir, rootPackageNames: ["@scope/cli"] });
		assert.equal(stats.packageCount, 4); // cli, lib, dep-a@1, dep-a@2

		// Consumer manifest & bin symlink
		const consumerManifest = JSON.parse(readFileSync(join(outDir, "package.json"), "utf8"));
		assert.deepEqual(consumerManifest.dependencies, { "@scope/cli": "1.2.3" });
		const binLink = join(outDir, "node_modules/.bin/mycli");
		assert.equal(lstatSync(binLink).isSymbolicLink(), true);
		assert.equal(existsSync(binLink), true);

		// Runtime files present, pruned/dev files absent
		assert.equal(existsSync(join(outDir, "node_modules/@scope/cli/dist/cli.js")), true);
		assert.equal(existsSync(join(outDir, "node_modules/@scope/cli/dist/cli.js.map")), false);
		assert.equal(existsSync(join(outDir, "node_modules/@scope/cli/dist/cli.d.ts")), false);
		assert.equal(existsSync(join(outDir, "node_modules/@scope/cli/docs")), false);
		assert.equal(existsSync(join(outDir, "node_modules/@scope/cli/README.md")), false);

		assert.equal(existsSync(join(outDir, "node_modules/dep-a/index.js")), true);
		assert.equal(existsSync(join(outDir, "node_modules/dep-a/styles/theme.css")), false);
		assert.equal(existsSync(join(outDir, "node_modules/dep-a/styles/theme.scss")), false);
		assert.equal(existsSync(join(outDir, "node_modules/dep-a/tsconfig.tsbuildinfo")), false);
		assert.equal(existsSync(join(outDir, "node_modules/dep-a/test")), false);

		// Nested override preserved
		assert.equal(existsSync(join(outDir, "node_modules/@scope/lib/node_modules/dep-a/index.js")), true);
		const nestedPkg = JSON.parse(
			readFileSync(join(outDir, "node_modules/@scope/lib/node_modules/dep-a/package.json"), "utf8"),
		);
		assert.equal(nestedPkg.version, "2.0.0");

		// Dev dependency excluded
		assert.equal(existsSync(join(outDir, "node_modules/dev-only")), false);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});

test("assembleConsumerInstall handles root/prefix globs, files negations, peerDependencies, missing required deps, and atomic swap", () => {
	const scratch = mkdtempSync(join(process.env.YOLO_DURABLE_DIR || tmpdir(), "consumer-assemble-audit-"));
	try {
		const repoRoot = join(scratch, "repo");
		const outDir = join(scratch, "out");
		const cliDir = join(repoRoot, "packages/cli");
		mkdirSync(join(cliDir, "dist/internal"), { recursive: true });
		writeFileSync(
			join(cliDir, "package.json"),
			JSON.stringify({
				name: "@scope/cli",
				version: "1.0.0",
				files: ["*.js", "bin-*.mjs", "dist/**/*", "!dist/internal/**", "!dist/secret.js"],
				peerDependencies: { "peer-req": "1.0.0", "peer-opt": "1.0.0" },
				peerDependenciesMeta: { "peer-opt": { optional: true } },
			}),
		);
		writeFileSync(join(cliDir, "root-entry.js"), "export const a = 1;");
		writeFileSync(join(cliDir, "bin-helper.mjs"), "export const b = 2;");
		writeFileSync(join(cliDir, "ignored.txt"), "nope");
		writeFileSync(join(cliDir, "dist/main.js"), "export const c = 3;");
		writeFileSync(join(cliDir, "dist/secret.js"), "secret");
		writeFileSync(join(cliDir, "dist/internal/private.js"), "private");

		const peerReqDir = join(repoRoot, "node_modules/peer-req");
		mkdirSync(peerReqDir, { recursive: true });
		writeFileSync(join(peerReqDir, "package.json"), JSON.stringify({ name: "peer-req", version: "1.0.0" }));
		writeFileSync(join(peerReqDir, "index.js"), "export {};");

		const stats = assembleConsumerInstall({ repoRoot, directory: outDir, rootPackageNames: ["@scope/cli"] });
		assert.equal(stats.packageCount, 2); // @scope/cli + peer-req (peer-opt is optional & absent)
		assert.equal(existsSync(join(outDir, "node_modules/@scope/cli/root-entry.js")), true);
		assert.equal(existsSync(join(outDir, "node_modules/@scope/cli/bin-helper.mjs")), true);
		assert.equal(existsSync(join(outDir, "node_modules/@scope/cli/ignored.txt")), false);
		assert.equal(existsSync(join(outDir, "node_modules/@scope/cli/dist/main.js")), true);
		assert.equal(existsSync(join(outDir, "node_modules/@scope/cli/dist/secret.js")), false);
		assert.equal(existsSync(join(outDir, "node_modules/@scope/cli/dist/internal/private.js")), false);
		assert.equal(existsSync(join(outDir, "node_modules/peer-req/index.js")), true);

		// Missing required dependency must throw AND preserve existing outDir.
		writeFileSync(join(cliDir, "package.json"), JSON.stringify({
			name: "@scope/cli",
			version: "1.0.0",
			files: ["dist"],
			dependencies: { "missing-req": "1.0.0" },
		}));
		assert.throws(
			() => assembleConsumerInstall({ repoRoot, directory: outDir, rootPackageNames: ["@scope/cli"] }),
			/Missing required dependency "missing-req"/,
		);
		assert.equal(existsSync(join(outDir, "node_modules/@scope/cli/dist/main.js")), true);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});

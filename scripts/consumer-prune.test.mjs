import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pruneConsumerInstall } from "./consumer-prune.mjs";

test("pruneConsumerInstall removes artifacts, maps, types, docs, and unused src while keeping runtime files", () => {
	const root = mkdtempSync(join(process.env.YOLO_DURABLE_DIR || tmpdir(), "consumer-prune-test-"));
	try {
		mkdirSync(join(root, "artifacts"), { recursive: true });
		writeFileSync(join(root, "artifacts/pkg.tgz"), "tar");
		writeFileSync(join(root, "package-lock.json"), "{}");
		writeFileSync(join(root, "package.json"), "{}");

		const pkgA = join(root, "node_modules/pkg-a");
		mkdirSync(join(pkgA, "dist/doc"), { recursive: true });
		mkdirSync(join(pkgA, "src"), { recursive: true });
		mkdirSync(join(pkgA, "docs"), { recursive: true });
		mkdirSync(join(pkgA, "tests"), { recursive: true });
		writeFileSync(join(pkgA, "package.json"), JSON.stringify({ main: "./dist/index.js", types: "./src/index.d.ts" }));
		writeFileSync(join(pkgA, "dist/index.js"), "export {};");
		writeFileSync(join(pkgA, "dist/doc/directives.js"), "export {};");
		writeFileSync(join(pkgA, "dist/index.d.ts"), "export {};");
		writeFileSync(join(pkgA, "dist/index.js.map"), "{}");
		writeFileSync(join(pkgA, "dist/index.d.ts.map"), "{}");
		writeFileSync(join(pkgA, "dist/extra.mts"), "export {};");
		writeFileSync(join(pkgA, "dist/theme.css"), "body {}");
		writeFileSync(join(pkgA, "dist/theme.scss"), "$c: red;");
		writeFileSync(join(pkgA, "tsconfig.tsbuildinfo"), "{}");
		writeFileSync(join(pkgA, "src/index.ts"), "export {};");
		writeFileSync(join(pkgA, "docs/guide.md"), "# guide");
		writeFileSync(join(pkgA, "tests/unit.test.js"), "test");
		writeFileSync(join(pkgA, "README.md"), "# pkg-a");
		writeFileSync(join(pkgA, "LICENSE"), "MIT");

		const pkgB = join(root, "node_modules/@scope/pkg-b");
		mkdirSync(join(pkgB, "src"), { recursive: true });
		mkdirSync(join(pkgB, "dist/@internal/docs"), { recursive: true });
		writeFileSync(join(pkgB, "package.json"), JSON.stringify({ exports: { ".": "./src/index.js" } }));
		writeFileSync(join(pkgB, "src/index.js"), "export {};");
		writeFileSync(join(pkgB, "dist/@internal/docs/keep.js"), "export {};");

		mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
		symlinkSync("../pkg-a/dist/index.js", join(root, "node_modules/.bin/pkg-a"));

		const stats = pruneConsumerInstall(root);
		assert.ok(stats.removedFiles >= 10, `expected >= 10 removed files, got ${stats.removedFiles}`);
		assert.equal(existsSync(join(root, "artifacts")), false);
		assert.equal(existsSync(join(root, "package-lock.json")), false);
		assert.equal(existsSync(join(pkgA, "dist/index.js")), true);
		assert.equal(existsSync(join(pkgA, "dist/doc/directives.js")), true);
		assert.equal(existsSync(join(pkgA, "LICENSE")), true);
		assert.equal(existsSync(join(pkgA, "dist/index.d.ts")), false);
		assert.equal(existsSync(join(pkgA, "dist/index.js.map")), false);
		assert.equal(existsSync(join(pkgA, "dist/extra.mts")), false);
		assert.equal(existsSync(join(pkgA, "dist/theme.css")), false);
		assert.equal(existsSync(join(pkgA, "dist/theme.scss")), false);
		assert.equal(existsSync(join(pkgA, "tsconfig.tsbuildinfo")), false);
		assert.equal(existsSync(join(pkgA, "src")), false);
		assert.equal(existsSync(join(pkgA, "docs")), false);
		assert.equal(existsSync(join(pkgA, "tests")), false);
		assert.equal(existsSync(join(pkgA, "README.md")), false);
		assert.equal(existsSync(join(pkgB, "src/index.js")), true);
		assert.equal(existsSync(join(pkgB, "dist/@internal/docs/keep.js")), true);
		assert.equal(existsSync(join(root, "node_modules/.bin/pkg-a")), true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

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
	assert.match(source, /installLocalConsumer\(\{ artifactSet, directory, packageNames:/);
	assert.match(source, /smokeTestNpmConsumer\(\{ artifactSet, directory, packageName:/);
	assert.match(source, /\.\.\/share\/pi-fork\/node_modules\/\.bin\/pi/);
});

test("fork-build installs chord as a consumer dependency", () => {
	// pi-subagents' background-child gate needs a real @earendil-works/chord in the install,
	// and upstream v1.2.0 no longer pulls it in, so the consumer must demand it directly.
	assert.match(source, /installLocalConsumer\(\{ artifactSet, directory, packageNames: \[[^\]]*"@earendil-works\/chord"/);
});

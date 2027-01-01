import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import {
	clearExtensionCache,
	createExtensionRuntime,
	loadExtensionFromFactory,
	loadExtensionsCached,
} from "../src/core/extensions/loader.ts";
import {
	captureExtensionEntryIdentity,
	getLoadedExtensionIdentity,
	type LoadedExtensionIdentity,
	rememberLoadedFactory,
} from "../src/core/runtime-provenance.ts";

it("does not relabel a reused native factory with a newer disk snapshot", async () => {
	const factory = () => {};
	const first: LoadedExtensionIdentity = {
		version: "1",
		commit: "old",
		dirty: false,
		entryDigest: "old",
		origin: "entry_load_snapshot",
		uncertainty: "dependency_graph_not_attested",
	};
	rememberLoadedFactory(factory, Object.freeze(first));
	rememberLoadedFactory(factory, { ...first, version: "2", commit: "new", entryDigest: "new" });
	const extension = await loadExtensionFromFactory(factory, process.cwd(), createEventBus(), createExtensionRuntime());
	expect(getLoadedExtensionIdentity(extension)).toEqual(first);
});

it("preserves loaded identity across changed disk HEAD and cached reload, then captures a fresh entry", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-loaded-"));
	const git = (...args: string[]) =>
		execFileSync("git", ["-C", dir, ...args], {
			env: {
				...process.env,
				GIT_AUTHOR_NAME: "fixture",
				GIT_AUTHOR_EMAIL: "fixture@example.test",
				GIT_COMMITTER_NAME: "fixture",
				GIT_COMMITTER_EMAIL: "fixture@example.test",
			},
			stdio: "pipe",
		});
	try {
		git("init");
		writeFileSync(join(dir, "package.json"), '{"version":"1.2.3","type":"module"}');
		const entry = join(dir, "extension.ts");
		writeFileSync(entry, "export default function () {}\n");
		git("add", ".");
		git("commit", "-m", "fixture");
		const first = await loadExtensionsCached([entry], dir);
		expect(first.errors).toEqual([]);
		const identity = getLoadedExtensionIdentity(first.extensions[0]);
		expect(identity).toMatchObject({
			version: "1.2.3",
			dirty: false,
			origin: "entry_load_snapshot",
			uncertainty: "dependency_graph_not_attested",
		});
		if (process.platform !== "win32") {
			const deployed = mkdtempSync(join(tmpdir(), "pi-entry-link-"));
			try {
				writeFileSync(join(deployed, "package.json"), '{"version":"9.9.9"}');
				const alias = join(deployed, "extension.ts");
				symlinkSync(entry, alias);
				expect(captureExtensionEntryIdentity(alias)).toEqual(identity);
			} finally {
				rmSync(deployed, { recursive: true, force: true });
			}
		}
		writeFileSync(entry, "export default function () { const changed = true; }\n");
		writeFileSync(join(dir, "package.json"), '{"version":"2.0.0","type":"module"}');
		git("add", ".");
		git("commit", "-m", "changed");
		const cached = await loadExtensionsCached([entry], dir);
		expect(getLoadedExtensionIdentity(cached.extensions[0])).toEqual(identity);
		expect(getLoadedExtensionIdentity(first.extensions[0])).toEqual(identity);
		clearExtensionCache();
		writeFileSync(entry, "export default function () { const dirty = true; }\n");
		const fresh = await loadExtensionsCached([entry], dir);
		expect(fresh.errors).toEqual([]);
		const next = getLoadedExtensionIdentity(fresh.extensions[0]);
		expect(next).toMatchObject({ version: "2.0.0", dirty: true });
		expect(next.commit).not.toBe(identity.commit);
		expect(next.entryDigest).not.toBe(identity.entryDigest);
	} finally {
		clearExtensionCache();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("asks git for the entry's commit and status without taking the index lock", () => {
	// A read must not write: `git status` refreshes the index unless it is told not to, and
	// that takes `.git/index.lock` in a repository this only reads. The helper runs
	// subcommands it did not choose, so the promise belongs to the helper -- a shim on PATH
	// records the argv of every call it makes, and each one must carry the git-level option
	// before the subcommand.
	const dir = mkdtempSync(join(tmpdir(), "pi-provenance-argv-"));
	const log = join(dir, "argv.log");
	const shim = join(dir, "git");
	writeFileSync(shim, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexit 0\n`, { mode: 0o755 });
	const entry = join(dir, "extension.ts");
	writeFileSync(entry, "export default function () {}\n");
	const savedPath = process.env.PATH;
	process.env.PATH = `${dir}:${savedPath ?? ""}`;
	try {
		captureExtensionEntryIdentity(entry);
	} finally {
		if (savedPath === undefined) delete process.env.PATH;
		else process.env.PATH = savedPath;
	}
	try {
		const calls = readFileSync(log, "utf8").trim().split("\n");
		expect(calls.length).toBeGreaterThan(0);
		for (const call of calls) {
			const words = call.split(" ");
			expect(words[0]).toBe("-C");
			expect(words[2]).toBe("--no-optional-locks");
		}
		expect(calls.some((call) => call.includes(" status "))).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

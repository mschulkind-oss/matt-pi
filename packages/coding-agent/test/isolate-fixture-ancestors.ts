// Hide ambient instructions and skills without hiding any fixture or package assets.
import type * as FS from "node:fs";
import { resolve } from "node:path";
import { vi } from "vitest";
import { getAmbientFixtureResources } from "./fixture-ancestor-resources.ts";

vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof FS>();
	const ambientResources = getAmbientFixtureResources();
	return {
		...fs,
		existsSync: (path: FS.PathLike) => {
			if (typeof path === "string" && ambientResources.has(resolve(path))) return false;
			return fs.existsSync(path);
		},
	};
});

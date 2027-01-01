// Apply the same fixture isolation in a native Node child as in its Vitest parent.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { resolve } from "node:path";
import { getAmbientFixtureResources } from "../fixture-ancestor-resources.ts";

const ambientResources = getAmbientFixtureResources();
const existsSync = fs.existsSync;
fs.existsSync = (path) => {
	if (typeof path === "string" && ambientResources.has(resolve(path))) return false;
	return existsSync(path);
};
syncBuiltinESMExports();

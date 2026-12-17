// Resolve @earendil-works/* SDK packages and fork extension dependencies
// (yaml, typebox, get-east-asian-width, unbash) without requiring root node_modules.
import "../helpers/pi-sdk-resolver.mjs";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const REPO_PACKAGE_ENTRIES = Object.freeze({
  "@earendil-works/pi-tui": join(REPO_ROOT, "forks/pi/packages/tui/src/index.ts"),
  "@earendil-works/pi-coding-agent": join(REPO_ROOT, "forks/pi/packages/coding-agent/src/index.ts"),
});

const EXTRA_PACKAGE_ROOTS = (() => {
  const roots = [
    process.env.PI_CODING_AGENT_PACKAGE_ROOT,
    process.env.WORKFLOW_TEST_SDK_ROOT,
    join(homedir(), ".local/share/pi-fork/node_modules"),
  ].filter((value) => typeof value === "string" && value.length > 0);

  const patchedBase = join(homedir(), ".pi/agent/yolo-patched");
  if (existsSync(patchedBase)) {
    try {
      for (const entry of readdirSync(patchedBase)) {
        const nm = join(patchedBase, entry, "node_modules");
        if (existsSync(nm)) roots.push(nm);
      }
    } catch {
      // Ignore unreadable patched extension directories.
    }
  }
  return roots;
})();

function findPackageDir(name) {
  for (const root of EXTRA_PACKAGE_ROOTS) {
    const direct = join(root, name, "package.json");
    if (existsSync(direct)) return realpathSync(join(root, name));
    const nested = join(root, "node_modules", name, "package.json");
    if (existsSync(nested)) return realpathSync(join(root, "node_modules", name));
  }
  return undefined;
}

function selectTarget(value) {
  let selected = value;
  while (selected && typeof selected === "object") {
    selected = selected.import ?? selected.node ?? selected.default ?? selected.require;
  }
  return typeof selected === "string" ? selected : undefined;
}

function entryFor(packageDir, subpath) {
  const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  const exportsField = manifest.exports;
  if (exportsField && typeof exportsField === "object") {
    let selected = exportsField[subpath];
    if (selected === undefined) {
      for (const [key, value] of Object.entries(exportsField)) {
        const star = key.indexOf("*");
        if (star < 0 || !subpath.startsWith(key.slice(0, star)) || !subpath.endsWith(key.slice(star + 1))) continue;
        const middle = subpath.slice(star, subpath.length - key.slice(star + 1).length);
        selected = typeof value === "string"
          ? value.replace("*", middle)
          : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, typeof v === "string" ? v.replace("*", middle) : v]));
        break;
      }
    }
    const target = selectTarget(selected);
    if (target) return target;
  }
  if (subpath === ".") {
    return selectTarget(exportsField) ?? manifest.module ?? manifest.main ?? "index.js";
  }
  return undefined;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const repoEntry = REPO_PACKAGE_ENTRIES[specifier];
    if (repoEntry && existsSync(repoEntry)) {
      return { url: pathToFileURL(repoEntry).href, shortCircuit: true };
    }
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("node:") || specifier.startsWith("file:")) {
        throw error;
      }
      const match = /^(@[^/]+\/[^/]+|[^/@][^/]*)(\/.*)?$/.exec(specifier);
      if (!match) throw error;
      const packageDir = findPackageDir(match[1]);
      if (!packageDir) {
        if (specifier === "unbash") {
          return {
            url: "data:text/javascript,export function parse(){return{ast:{type:'Script',commands:[]},errors:[]};}",
            shortCircuit: true,
          };
        }
        throw error;
      }
      const subpath = match[2] ? `.${match[2]}` : ".";
      const target = entryFor(packageDir, subpath);
      if (!target) throw error;
      return { url: pathToFileURL(join(packageDir, target)).href, shortCircuit: true };
    }
  },
});

// Resolve @earendil-works packages for tests without requiring node_modules in this repo.
// Uses an explicit SDK root when supplied, otherwise the local Pi fork install in a YOLO
// jail, then the global npm install.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

function globalNpmRoot() {
  try { return execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(); } catch { return ""; }
}

function candidateRoots() {
  return [
    process.env.PI_CODING_AGENT_PACKAGE_ROOT,
    process.env.WORKFLOW_TEST_SDK_ROOT,
    join(homedir(), ".local/share/pi-fork/node_modules"),
  ].filter((value) => typeof value === "string" && value.length > 0);
}

function findInRoots(name, roots) {
  for (const candidate of roots) {
    const direct = join(candidate, name, "package.json");
    if (existsSync(direct)) return realpathSync(join(candidate, name));
    const scoped = join(candidate, "node_modules", name, "package.json");
    if (existsSync(scoped)) return realpathSync(join(candidate, "node_modules", name));
  }
  return undefined;
}

let cachedNpmRoot;
export function resolveSdkPackage(name) {
  const local = findInRoots(name, candidateRoots());
  if (local) return local;
  if (cachedNpmRoot === undefined) cachedNpmRoot = globalNpmRoot();
  if (!cachedNpmRoot) return undefined;
  const global = join(cachedNpmRoot, "@earendil-works/pi-coding-agent", "..");
  return findInRoots(name, [global]);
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
  const exports = manifest.exports;
  if (exports && typeof exports === "object") {
    let selected = exports[subpath];
    if (selected === undefined) {
      for (const [key, value] of Object.entries(exports)) {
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
    return selectTarget(exports) ?? manifest.module ?? manifest.main ?? "dist/index.js";
  }
  return undefined;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const match = /^(@earendil-works\/[^/]+)(\/.*)?$/.exec(specifier);
    if (!match) return nextResolve(specifier, context);
    const packageDir = resolveSdkPackage(match[1]);
    if (!packageDir) return nextResolve(specifier, context);
    const subpath = match[2] ? `.${match[2]}` : ".";
    const target = entryFor(packageDir, subpath);
    if (!target) return nextResolve(specifier, context);
    return { url: pathToFileURL(join(packageDir, target)).href, shortCircuit: true };
  },
});

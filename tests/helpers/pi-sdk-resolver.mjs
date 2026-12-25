// Resolve @earendil-works packages for tests without requiring node_modules in this repo.
// Uses an explicit SDK root when supplied, otherwise the local Pi fork install in a YOLO
// jail, then the global npm install.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { homedir, userInfo } from "node:os";
import { dirname, delimiter, join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const WORKSPACE_PACKAGE_DIRS = {
  "@earendil-works/pi-tui": "forks/pi/packages/tui",
  "@earendil-works/pi-ai": "forks/pi/packages/ai",
  "@earendil-works/pi-agent-core": "forks/pi/packages/agent",
  "@earendil-works/pi-coding-agent": "forks/pi/packages/coding-agent",
};

function resolveWorkspacePackage(name, subpath) {
  const relDir = WORKSPACE_PACKAGE_DIRS[name];
  if (!relDir) return null;
  const pkgDir = join(REPO_ROOT, relDir);
  if (!existsSync(pkgDir)) return null;
  const target = subpath === "."
    ? [join(pkgDir, "dist/index.js"), join(pkgDir, "src/index.ts")]
    : [
        join(pkgDir, "dist", `${subpath.slice(2)}.js`),
        join(pkgDir, "src", `${subpath.slice(2)}.ts`),
        join(pkgDir, subpath.slice(2)),
      ];
  for (const candidate of target) {
    if (existsSync(candidate)) {
      return { url: pathToFileURL(candidate).href, shortCircuit: true };
    }
  }
  return null;
}

function globalNpmRoot() {
  try { return execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(); } catch { return ""; }
}

function realHomes() {
  const homes = new Set();
  const envHome = homedir();
  if (envHome) homes.add(envHome);
  try {
    const pwHome = userInfo().homedir;
    if (pwHome) homes.add(pwHome);
  } catch {}
  return [...homes];
}

function yoloPatchedNodeModules(home) {
  const base = join(home, ".pi/agent/yolo-patched");
  if (!existsSync(base)) return [];
  try {
    return readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(base, entry.name, "node_modules"))
      .filter((dir) => existsSync(dir));
  } catch {
    return [];
  }
}

function candidateRoots() {
  const envExtra = (process.env.PI_SDK_RESOLVER_NODE_MODULES ?? "")
    .split(delimiter)
    .filter((value) => value.length > 0);
  const homeRoots = realHomes().flatMap((home) => [
    join(home, ".local/share/pi-fork/node_modules"),
    ...yoloPatchedNodeModules(home),
  ]);
  return [
    process.env.PI_CODING_AGENT_PACKAGE_ROOT,
    process.env.WORKFLOW_TEST_SDK_ROOT,
    ...envExtra,
    ...homeRoots,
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
  return findInRoots(name, [global, cachedNpmRoot]);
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
    const explicit = selectTarget(exports) ?? manifest.module ?? manifest.main;
    if (explicit) return explicit;
    return existsSync(join(packageDir, "index.js")) ? "index.js" : "dist/index.js";
  }
  const raw = subpath.slice(2);
  if (existsSync(join(packageDir, raw))) return raw;
  if (existsSync(join(packageDir, `${raw}.js`))) return `${raw}.js`;
  return undefined;
}

function parseBarePackage(specifier) {
  if (
    !specifier ||
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(specifier)
  ) {
    return undefined;
  }
  const match = /^((?:@[^/]+\/)?[^/]+)(\/.*)?$/.exec(specifier);
  if (!match) return undefined;
  return { name: match[1], subpath: match[2] ? `.${match[2]}` : "." };
}

function resolveFromRoots(name, subpath) {
  const packageDir = resolveSdkPackage(name);
  if (!packageDir) return undefined;
  const target = entryFor(packageDir, subpath);
  if (!target) return undefined;
  const resolved = join(packageDir, target);
  if (!existsSync(resolved)) return undefined;
  return { url: pathToFileURL(resolved).href, shortCircuit: true };
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const parsed = parseBarePackage(specifier);
    if (!parsed) {
      if (
        specifier.startsWith("./data/") &&
        specifier.endsWith(".json") &&
        context.parentURL?.includes("/packages/ai/src/providers/")
      ) {
        try {
          return nextResolve(specifier, context);
        } catch (error) {
          if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
          const aiPkg = resolveSdkPackage("@earendil-works/pi-ai");
          const candidate = aiPkg && join(aiPkg, "dist/providers", specifier.slice(2));
          if (candidate && existsSync(candidate)) {
            return { url: pathToFileURL(candidate).href, shortCircuit: true };
          }
          throw error;
        }
      }
      return nextResolve(specifier, context);
    }

    if (parsed.name.startsWith("@earendil-works/")) {
      if (context.parentURL?.includes("/forks/pi/")) {
        try {
          return nextResolve(specifier, context);
        } catch (error) {
          if (error?.code !== "ERR_MODULE_NOT_FOUND" && error?.code !== "MODULE_NOT_FOUND") throw error;
        }
      }
      return resolveFromRoots(parsed.name, parsed.subpath)
        ?? resolveWorkspacePackage(parsed.name, parsed.subpath)
        ?? nextResolve(specifier, context);
    }

    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (error?.code !== "ERR_MODULE_NOT_FOUND" && error?.code !== "MODULE_NOT_FOUND") throw error;
      const fallback = resolveFromRoots(parsed.name, parsed.subpath);
      if (fallback) return fallback;
      throw error;
    }
  },
});

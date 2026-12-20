import { mock } from "bun:test";
import { existsSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";

function findPiForkNodeModules() {
  const homes = new Set();
  if (homedir()) homes.add(homedir());
  try {
    const pwHome = userInfo().homedir;
    if (pwHome) homes.add(pwHome);
  } catch {}
  for (const home of homes) {
    const candidate = join(home, ".local/share/pi-fork/node_modules");
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

const piForkModules = process.env.PI_FORK_NODE_MODULES || findPiForkNodeModules();

if (piForkModules) {
  const resolveRoot = dirname(piForkModules);
  for (const pkg of [
    "@earendil-works/pi-tui",
    "@earendil-works/pi-coding-agent",
    "@earendil-works/pi-ai",
    "@earendil-works/pi-agent-core",
    "typebox",
    "typebox/compile",
    "typebox/value",
    "@sinclair/typebox",
  ]) {
    try {
      const resolved = Bun.resolveSync(pkg, resolveRoot);
      const mod = await import(resolved);
      mock.module(pkg, () => mod);
    } catch {
      // Package not present in shared pi-fork node_modules; fall through to default resolution.
    }
  }
}

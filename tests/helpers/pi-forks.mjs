import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

export function forksEnv(repoRoot) {
  if (process.env.PI_FORKS_ROOT) return process.env;
  const dotGit = join(repoRoot, ".git");
  try {
    if (existsSync(dotGit) && statSync(dotGit).isFile()) {
      const common = execFileSync(
        "git",
        ["-C", repoRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      ).trim();
      if (common.endsWith("/.git")) {
        return { ...process.env, PI_FORKS_ROOT: dirname(common) };
      }
    }
  } catch {
    // Fall back to default environment when git common-dir cannot be resolved.
  }
  return process.env;
}

export function resolveForkCandidate(repoRoot, fork, { deps = false, build = false, prepared = false } = {}) {
  const args = ["candidate", "--print-path"];
  if (prepared) args.push("--prepared");
  if (deps) args.push("--deps");
  if (build) args.push("--build");
  args.push("--fork", fork);
  return execFileSync(join(repoRoot, "bin", "pi-forks"), args, {
    cwd: repoRoot,
    env: forksEnv(repoRoot),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function tryResolveForkCandidate(repoRoot, fork, opts = {}) {
  try {
    return resolveForkCandidate(repoRoot, fork, opts);
  } catch {
    return undefined;
  }
}

import * as fs from "node:fs";
import * as path from "node:path";

function normalizeDir(dir: string): string {
	const resolved = path.resolve(dir);
	try {
		return fs.realpathSync(resolved);
	} catch {
		return resolved;
	}
}

function isStrictChild(parent: string, child: string): boolean {
	const relative = path.relative(parent, child);
	return Boolean(relative) && relative !== "." && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * Allow worktrees explicitly configured under a YOLO jail's gitignored durable
 * directory (`<repo>/.yolo/durable` or `$YOLO_DURABLE_DIR`), while keeping all
 * ordinary in-checkout paths rejected.
 */
export function isAllowedInRepoWorktreePath(
	resolvedRepoRoot: string,
	resolvedLeaf: string,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	const yoloDurable = normalizeDir(path.join(resolvedRepoRoot, ".yolo", "durable"));
	if (isStrictChild(yoloDurable, resolvedLeaf)) {
		return true;
	}
	const envDurable = env.YOLO_DURABLE_DIR?.trim();
	if (envDurable) {
		const resolvedEnvDurable = normalizeDir(envDurable);
		if (isStrictChild(resolvedRepoRoot, resolvedEnvDurable) && isStrictChild(resolvedEnvDurable, resolvedLeaf)) {
			return true;
		}
	}
	return false;
}

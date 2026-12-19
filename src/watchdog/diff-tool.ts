import { gitReadEnv } from "../shared/git-read-env.ts";
import { execFile, spawnSync } from "node:child_process";
import * as path from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type, type Static } from "typebox";

export const WATCHDOG_DIFF_TOOL_NAME = "watchdog_diff";
export const WATCHDOG_DIFF_MAX_CHARS = 24_000;
export const WATCHDOG_DIFF_UNAVAILABLE_BASELINE = "watchdog_diff unavailable: this cwd has no valid Git HEAD baseline. No diff can be shown; inspect files with independent read-only tools instead.";
const MAX_UNTRACKED_FILES = 50;

export interface WatchdogDiffBaseline {
	root: string;
	ref: string;
}

const WatchdogDiffParams = Type.Object({
	path: Type.Optional(Type.String({ description: "Restrict the diff to one file or directory, relative to the repo root." })),
	stat: Type.Optional(Type.Boolean({ description: "Return per-file change counts instead of the full diff." })),
	from: Type.Optional(Type.String({ description: "Start revision of a committed range, such as a commit SHA or HEAD~2. When given, diffs from..to instead of the review baseline." })),
	to: Type.Optional(Type.String({ description: "End revision of the committed range. Defaults to HEAD. Requires from." })),
}, { additionalProperties: false });

type WatchdogDiffParams = Static<typeof WatchdogDiffParams>;

function runGit(root: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
	const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf-8", maxBuffer: 16 * 1024 * 1024, windowsHide: true, env: gitReadEnv() });
	return { ok: result.status === 0, stdout: result.stdout ?? "", stderr: (result.stderr ?? "").trim() };
}

const BASELINE_ARGS = ["rev-parse", "--show-toplevel", "HEAD"];

function parseBaseline(stdout: string): WatchdogDiffBaseline | undefined {
	// HEAD is the last line; the repository path itself may contain newlines.
	const lines = stdout.trim().split(/\r?\n/);
	const ref = lines.pop();
	const root = lines.join("\n");
	return root && ref ? { root, ref } : undefined;
}

/** HEAD at reviewer launch, for tools that must be registered synchronously. */
export function captureWatchdogDiffBaseline(cwd: string): WatchdogDiffBaseline | undefined {
	const result = runGit(cwd, BASELINE_ARGS);
	return result.ok ? parseBaseline(result.stdout) : undefined;
}

/** HEAD at session start, so later child commits still show in the diff. Does not block the event loop. */
export function startWatchdogDiffBaselineCapture(cwd: string): Promise<WatchdogDiffBaseline | undefined> {
	return new Promise((resolve) => {
		// Node throws spawn errors such as EPERM synchronously instead of passing them to the callback.
		try {
			execFile("git", ["-C", cwd, ...BASELINE_ARGS], { encoding: "utf-8", windowsHide: true }, (error, stdout) => {
				resolve(error ? undefined : parseBaseline(stdout));
			});
		} catch {
			resolve(undefined);
		}
	});
}

function validatePath(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	if (!trimmed) return undefined;
	if (trimmed.startsWith("-")) throw new Error("watchdog_diff path must not start with '-'.");
	if (path.isAbsolute(trimmed)) throw new Error("watchdog_diff path must be relative to the repo root.");
	if (trimmed.split(/[\\/]/).includes("..")) throw new Error("watchdog_diff path must not contain '..'.");
	return trimmed;
}

const REVISION_PATTERN = /^[A-Za-z0-9._\/~^@{}-]+$/;

/** Accepts one revision only, refusing option-like values and range syntax. */
function validateRevision(value: string, name: string): string {
	const trimmed = value.trim();
	if (!trimmed) throw new Error(`watchdog_diff ${name} must not be empty.`);
	if (trimmed.startsWith("-")) throw new Error(`watchdog_diff ${name} must not start with '-'.`);
	if (trimmed.includes("..") || !REVISION_PATTERN.test(trimmed)) throw new Error(`watchdog_diff ${name} must be a single revision`);
	return trimmed;
}

/** Resolves a revision to a full commit SHA, so later git calls never see the raw text. */
function resolveCommit(root: string, rev: string, name: string): string {
	const result = runGit(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`]);
	const sha = result.stdout.trim();
	if (!result.ok || !sha) throw new Error(`watchdog_diff ${name} '${rev}' is not a commit in this repository.`);
	return sha;
}

function committedRange(root: string, params: WatchdogDiffParams, pathFilter: string | undefined): string {
	const from = resolveCommit(root, validateRevision(params.from ?? "", "from"), "from");
	const to = resolveCommit(root, validateRevision(params.to ?? "HEAD", "to"), "to");
	const log = runGit(root, ["log", "--no-color", "--format=%h %s", `${from}..${to}`]);
	if (!log.ok) throw new Error(`git log failed: ${log.stderr || "unknown error"}`);
	const commits = log.stdout.trim() ? log.stdout.trimEnd().split("\n") : [];
	const diff = runGit(root, ["diff", "--no-color", "--no-ext-diff", ...(params.stat === true ? ["--stat"] : []), from, to, "--", ...(pathFilter ? [pathFilter] : [])]);
	if (!diff.ok) throw new Error(`git diff failed: ${diff.stderr || "unknown error"}`);
	if (!diff.stdout.trim()) return `No changes between ${from.slice(0, 12)} and ${to.slice(0, 12)}.`;
	const header = `Committed range ${from.slice(0, 12)}..${to.slice(0, 12)} (${commits.length} commit${commits.length === 1 ? "" : "s"}):`;
	return bound([header, ...commits, "", diff.stdout.trimEnd()].join("\n"));
}

function bound(text: string): string {
	if (text.length <= WATCHDOG_DIFF_MAX_CHARS) return text;
	const marker = `\n\n[... ${text.length - WATCHDOG_DIFF_MAX_CHARS} characters omitted; call again with a narrower path ...]`;
	return `${text.slice(0, WATCHDOG_DIFF_MAX_CHARS - marker.length)}${marker}`;
}

/** In a shared cwd, changes already pending when the session started also appear. */
export function createWatchdogDiffTool(
	baseline: WatchdogDiffBaseline | undefined,
	options: { workingTreeAtLaunch?: boolean } = {},
): AgentTool<typeof WatchdogDiffParams, { chars: number }> {
	const workingTreeAtLaunch = options.workingTreeAtLaunch === true;
	return {
		name: WATCHDOG_DIFF_TOOL_NAME,
		label: "Watchdog diff",
		description: !baseline
			? "Report that a Git HEAD diff baseline is unavailable in this cwd. No diff is generated."
			: workingTreeAtLaunch
			? "Show the current staged and unstaged working-tree delta against reviewer-launch HEAD, plus untracked file paths, including edits by other sessions in this checkout. Committed ranges are not included unless from/to are given. Optional path narrows it; stat:true returns per-file counts only. Pass from (and optionally to, default HEAD) to diff a committed range instead."
			: "Show the repository diff since the review baseline, plus untracked file paths, including edits by other sessions in this checkout. Optional path narrows it; stat:true returns per-file counts only. Pass from (and optionally to, default HEAD) to diff a committed range instead.",
		parameters: WatchdogDiffParams,
		executionMode: "sequential",
		async execute(_toolCallId, params: WatchdogDiffParams) {
			if (!baseline) {
				return { content: [{ type: "text", text: WATCHDOG_DIFF_UNAVAILABLE_BASELINE }], details: { chars: WATCHDOG_DIFF_UNAVAILABLE_BASELINE.length } };
			}
			const pathFilter = validatePath(params.path);
			if (params.from === undefined && params.to !== undefined) throw new Error("watchdog_diff to requires from.");
			if (params.from !== undefined) {
				const text = committedRange(baseline.root, params, pathFilter);
				return { content: [{ type: "text", text }], details: { chars: text.length } };
			}
			const diff = runGit(baseline.root, ["diff", "--no-color", "--no-ext-diff", ...(params.stat === true ? ["--stat"] : []), baseline.ref, "--", ...(pathFilter ? [pathFilter] : [])]);
			if (!diff.ok) throw new Error(`git diff failed: ${diff.stderr || "unknown error"}`);
			const untrackedResult = runGit(baseline.root, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...(pathFilter ? [pathFilter] : [])]);
			if (workingTreeAtLaunch) {
				const currentHead = runGit(baseline.root, ["rev-parse", "HEAD"]);
				if (!currentHead.ok || currentHead.stdout.trim() !== baseline.ref) {
					const text = "Reviewer-launch HEAD changed or is unavailable. Committed changes are unsupported; relaunch the reviewer or supply a diff artifact. Or call watchdog_diff with from/to to view a committed range.";
					return { content: [{ type: "text", text }], details: { chars: text.length } };
				}
			}
			const untracked = untrackedResult.ok ? untrackedResult.stdout.split("\0").filter(Boolean) : [];
			const sections = [diff.stdout.trimEnd()];
			if (untracked.length) {
				const shown = untracked.slice(0, MAX_UNTRACKED_FILES);
				sections.push(["Untracked files (use read to inspect):", ...shown.map((file) => ` ${file}`)].join("\n"));
				if (untracked.length > shown.length) sections.push(`... ${untracked.length - shown.length} more untracked files`);
			}
			const text = bound(sections.filter(Boolean).join("\n\n")) || (workingTreeAtLaunch
				? `No working-tree changes against reviewer-launch HEAD ${baseline.ref.slice(0, 12)}. Committed changes are not included.`
				: `No changes since baseline ${baseline.ref.slice(0, 12)}.`);
			return { content: [{ type: "text", text }], details: { chars: text.length } };
		},
	};
}

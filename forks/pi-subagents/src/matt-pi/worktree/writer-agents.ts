// Writer-type agents: the roles a lane's commits come from.
//
// One identity, one spelling. `worker` and `delegate` are the only built-in roles that land
// commits; every other roster role (scout, researcher, reviewer, oracle, evidence-auditor,
// advisor) produces no commit. Two rules read this set and must agree about it: the landing
// receipt gate (a writer serving a pile item closes with a landing line) and the writer-only
// manage-worktree default (a writer run gets its own worktree unless the caller says otherwise).
// A read-only role is never isolated by default because a worktree per read-only run is waste.

/** Writer-type agents: the only runs that can land commits. A name absent here writes nothing. */
export const WRITER_AGENT_NAMES: ReadonlySet<string> = new Set(["worker", "delegate"]);

/** True when `agent` is a writer-type role. */
export function isWriterAgent(agent: string | undefined): boolean {
	return typeof agent === "string" && WRITER_AGENT_NAMES.has(agent);
}

/**
 * Whether the writer-only worktree default (`worktreeWriters`) applies to a run:
 * enabled when `worktreeWriters: true` and every target agent is a writer agent.
 */
export function writerWorktreeDefaultApplies(
	writerDefault: boolean | undefined,
	targetAgents: readonly (string | undefined)[],
): boolean {
	return writerDefault === true && targetAgents.length > 0 && targetAgents.every(isWriterAgent);
}

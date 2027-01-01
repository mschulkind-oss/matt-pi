import { isTerminalAsyncState } from "../runs/background/active-run-index.ts";
import { readStatus } from "../shared/utils.ts";

/**
 * matt-pi runtime policies isolated from upstream core:
 * - No implicit default wall-clock tool timeout (only explicit timeouts apply).
 * - `bg_wait` is exempt from tool timeouts alongside supervisor/intercom/subagent tools.
 * - Narrow re-read-before-write guard for stale-run reconciliation so a runner that
 *   settled on disk mid-sweep is never clobbered with a synthetic failure.
 */
export const EXTRA_TIMEOUT_EXEMPT_TOOLS = ["bg_wait"] as const;

export function hasRunSettledOnDisk(asyncDir: string): boolean {
	const current = readStatus(asyncDir);
	return Boolean(current && isTerminalAsyncState(current.state));
}

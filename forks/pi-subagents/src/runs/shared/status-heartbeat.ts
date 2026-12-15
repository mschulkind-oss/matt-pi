/**
 * Liveness heartbeat for async status files. The runner writes status only on events, so a quiet
 * but alive run looks the same as a dead one. While a run is active the runner stamps
 * `heartbeatAt` into its status file on this interval; readers treat a heartbeat older than
 * STATUS_HEARTBEAT_STALE_MS (several missed beats) as stale. Older runners never write the
 * field, and readers must not judge them by it.
 */
export const STATUS_HEARTBEAT_MS = 15_000;
export const STATUS_HEARTBEAT_STALE_MS = 4 * STATUS_HEARTBEAT_MS;

type IntervalHandle = { unref?: () => unknown };

export interface StatusHeartbeatOptions {
	/** False once the run is no longer queued or running; the heartbeat then stops for good. */
	isActive: () => boolean;
	/** Writes the heartbeat. A failed write is skipped; the next beat tries again. */
	beat: (now: number) => void;
	intervalMs?: number;
	now?: () => number;
	timers?: { setInterval: (run: () => void, ms: number) => IntervalHandle; clearInterval: (handle: IntervalHandle) => void };
}

/** Starts an unref'd heartbeat; the returned function stops it. */
export function startStatusHeartbeat(options: StatusHeartbeatOptions): () => void {
	const timers = options.timers ?? { setInterval: (run: () => void, ms: number) => setInterval(run, ms), clearInterval: (handle: IntervalHandle) => clearInterval(handle as NodeJS.Timeout) };
	const now = options.now ?? Date.now;
	let handle: IntervalHandle | undefined;
	const stop = (): void => {
		if (handle === undefined) return;
		timers.clearInterval(handle);
		handle = undefined;
	};
	handle = timers.setInterval(() => {
		if (!options.isActive()) { stop(); return; }
		try { options.beat(now()); } catch { /* Liveness is best effort; a missed beat reads as stale only after several. */ }
	}, options.intervalMs ?? STATUS_HEARTBEAT_MS);
	handle.unref?.();
	return stop;
}

/**
 * One display clock for Fleet surfaces. Clock-only repaints happen on a shared pulse, and every
 * frame reads time snapped to the whole second, so all elapsed values in a frame change together
 * no matter how many event-driven renders land between pulses.
 */
export const FLEET_CLOCK_MS = 1000;

/** The display time for one frame: wall time snapped down to the clock period. */
export function fleetFrameNow(now = Date.now()): number {
	return Math.floor(now / FLEET_CLOCK_MS) * FLEET_CLOCK_MS;
}

type Pulse = { timer: ReturnType<typeof setInterval>; listeners: Set<() => void> };
const pulses = new Map<number, Pulse>();

/** Subscribes to the shared pulse for this period; subscribers of one period share one timer. */
export function subscribeFleetPulse(listener: () => void, periodMs = FLEET_CLOCK_MS): () => void {
	const period = Number.isFinite(periodMs) && periodMs > 0 ? periodMs : FLEET_CLOCK_MS;
	let pulse = pulses.get(period);
	if (!pulse) {
		const listeners = new Set<() => void>();
		const timer = setInterval(() => {
			for (const notify of [...listeners]) {
				try {
					notify();
				} catch (error) {
					console.error("[pi-subagents] Fleet clock subscriber failed:", error);
				}
			}
		}, period);
		timer.unref?.();
		pulse = { timer, listeners };
		pulses.set(period, pulse);
	}
	const owned = pulse;
	const subscription = () => listener();
	owned.listeners.add(subscription);
	return () => {
		owned.listeners.delete(subscription);
		if (owned.listeners.size === 0 && pulses.get(period) === owned) {
			clearInterval(owned.timer);
			pulses.delete(period);
		}
	};
}

/** Test seam: the number of live pulse timers. */
export function fleetPulseTimerCount(): number {
	return pulses.size;
}

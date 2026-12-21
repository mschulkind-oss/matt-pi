/** Elapsed time in five columns: "06:20" under an hour, "1h05m" under ten, "  50h" under 100, then "   4d". Floors to the second. */
export function formatFixedElapsed(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "";
	const seconds = Math.floor(ms / 1000), two = (n: number) => String(n).padStart(2, "0");
	if (seconds < 3600) return `${two(Math.floor(seconds / 60))}:${two(seconds % 60)}`;
	const hours = Math.floor(seconds / 3600);
	if (hours < 10) return `${hours}h${two(Math.floor(seconds / 60) % 60)}m`;
	if (hours < 100) return `${String(hours).padStart(4)}h`;
	const days = Math.floor(hours / 24);
	return days < 1000 ? `${String(days).padStart(4)}d` : ">999d";
}

/** The same five-column clock, rounded to the whole second (durations, not live ticks). */
export function formatFixedElapsedRounded(ms: number): string {
	return formatFixedElapsed(Math.max(0, Math.round(ms / 1000)) * 1000);
}

/**
 * A relative age in three columns of readable words ("now", " 2s", "12s", " 6m", " 2h", " 3d",
 * "14w"), for "X ago" text. Ages are not ticking clocks, so they keep the largest whole unit; the
 * fixed width keeps the text after them from shifting as they grow.
 */
export function formatRelativeAge(ms: number): string {
	if (!Number.isFinite(ms)) return "  ?";
	const seconds = Math.floor(Math.max(0, ms) / 1000);
	const unit = (value: number, suffix: string) => `${String(value).padStart(2)}${suffix}`;
	if (seconds < 1) return "now";
	if (seconds < 60) return unit(seconds, "s");
	if (seconds < 3600) return unit(Math.floor(seconds / 60), "m");
	if (seconds < 86_400) return unit(Math.floor(seconds / 3600), "h");
	const days = Math.floor(seconds / 86_400);
	return days < 100 ? unit(days, "d") : unit(Math.min(99, Math.floor(days / 7)), "w");
}

/**
 * An age since real progress in five columns at most: "9s", "45s", "1m30s", "12m", "10h", "50d".
 * Two units at most, and the trailing unit drops once the leading one reaches two digits, so a
 * growing age cannot exceed the roster's age slot. Not padded: the caller owns the slot's alignment.
 */
export function formatProgressAge(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "";
	const seconds = Math.floor(ms / 1000), two = (n: number) => String(n).padStart(2, "0");
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3600) {
		const minutes = Math.floor(seconds / 60);
		return minutes < 10 ? `${minutes}m${two(seconds % 60)}s` : `${minutes}m`;
	}
	if (seconds < 86_400) {
		const hours = Math.floor(seconds / 3600);
		return hours < 10 ? `${hours}h${two(Math.floor(seconds / 60) % 60)}m` : `${hours}h`;
	}
	const days = Math.floor(seconds / 86_400);
	return days < 1000 ? `${days}d` : ">999d";
}

/**
 * The "ago" form of the same age, fixed at seven columns: "10s ago", " 2m ago", "    now". The
 * fresh "now" would otherwise be three columns shorter than the aged form, shifting the clock after
 * it every time a row crosses the one-second mark.
 */
export function formatAgeAgo(ms: number): string {
	const age = formatRelativeAge(ms);
	return age === "now" ? "    now" : `${age} ago`;
}

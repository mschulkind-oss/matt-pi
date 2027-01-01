/**
 * Provider-quota failure classification for async runs.
 *
 * A quota/rate-limit failure is transient by definition: the child's work and
 * session are intact, only the provider window is closed. The runner therefore
 * pauses such a run (resumable from its persisted child session) instead of
 * failing it. Classification reads only the child's terminal error text, never
 * its task output — a lane whose *subject* is quotas must not pause itself.
 *
 * A pause is only worth taking when the reset is near: waiting is cheap (the
 * same tier keeps the same price) while switching provider or model is the
 * expensive event, so a bounded wait beats a failover and an unbounded one does
 * not. `quotaWaitDecision` applies that bound.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "../../shared/utils.ts";

const QUOTA_TEXT = /\b(429|too many requests|rate[ _-]?limit(?:ed|ing)?|quota|usage limit|insufficient[ _-]?(?:quota|credit|balance)|billing (?:limit|hard limit)|overloaded)\b/i;

/**
 * How long a quota-paused run may wait for its reset before it fails over instead,
 * when the user config names no `quotaMaxWaitMs`. Ten minutes: long enough to ride out
 * a pacing window, short enough that a day-long cap becomes a failover rather than a
 * parked lane.
 */
export const DEFAULT_QUOTA_MAX_WAIT_MS = 600_000;

/** Milliseconds-shaped relative fields: the wait is `now + N`. */
const RELATIVE_MS = /"?(?:retry_after_ms|retryAfterMs|retry-after-ms)"?\s*[:=]\s*"?(\d+(?:\.\d+)?)\b/i;

/**
 * Second-shaped relative fields: `now + N * 1000`. `retry_after` alone covers
 * OpenRouter's and OpenAI's `retry_after` (seconds) and the `Retry-After` response
 * header, whose HTTP-date form this does not read — a date is not a relative wait,
 * and the absolute shapes below already cover a named instant.
 */
const RELATIVE_SECONDS = /"?(?:retry_after_seconds|retryAfterSeconds|retry_after|retryAfter|retry-after)"?\s*[:=]\s*"?(\d+(?:\.\d+)?)\b/i;

/** True when a terminal child error reads as a provider quota/rate-limit block. */
export function isQuotaFailureText(text: string | undefined): boolean {
	if (!text) return false;
	return QUOTA_TEXT.test(text);
}

/**
 * The reset instant named in a quota error, when one is machine-readable:
 * a `resets_at`-style epoch (seconds or milliseconds), a relative
 * `retry_after_seconds` / `Retry-After` / `retry_after_ms` wait measured from `now`,
 * or an RFC 3339 instant near the word "reset". Returns epoch milliseconds, or
 * undefined when the error names no reset (an action-required block: credit,
 * pacing, a human).
 */
export function quotaResetAtMs(text: string | undefined, now: number = Date.now()): number | undefined {
	if (!text) return undefined;
	const epoch = text.match(/"?(?:resets_at|resetsAt|reset_at|resetAt|x-ratelimit-reset)"?\s*[:=]\s*"?(\d{10,13})\b/i);
	if (epoch) {
		const raw = Number(epoch[1]);
		const ms = raw < 1e12 ? raw * 1000 : raw;
		if (Number.isFinite(ms) && ms > 0) return ms;
	}
	const relativeMs = text.match(RELATIVE_MS);
	if (relativeMs) {
		const wait = Number(relativeMs[1]);
		if (Number.isFinite(wait) && wait > 0) return now + wait;
	}
	const relativeSeconds = text.match(RELATIVE_SECONDS);
	if (relativeSeconds) {
		const wait = Number(relativeSeconds[1]);
		if (Number.isFinite(wait) && wait > 0) return now + wait * 1000;
	}
	const resetRe = /reset/gi;
	let resetMatch: RegExpExecArray | null;
	while ((resetMatch = resetRe.exec(text)) !== null) {
		const near = text.slice(resetMatch.index, resetMatch.index + 120).match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/);
		if (near) {
			const ms = Date.parse(near[0]);
			if (Number.isFinite(ms) && ms > 0) return ms;
		}
	}
	return undefined;
}

/**
 * What to do with a quota failure, given how long the named reset is away.
 * `pause` carries the reset when the error names one and omits it for a genuinely
 * action-required block; `decline` means the reset is beyond the configured wait,
 * so the run takes the ordinary failure path and the caller can fail over.
 */
export type QuotaWaitDecision =
	| { action: "pause"; resetAt?: number }
	| { action: "decline"; resetAt: number; waitMs: number; maxWaitMs: number; reason: string };

export function quotaWaitDecision(text: string | undefined, maxWaitMs: number, now: number = Date.now()): QuotaWaitDecision {
	const resetAt = quotaResetAtMs(text, now);
	if (resetAt === undefined) return { action: "pause" };
	const waitMs = resetAt - now;
	if (waitMs <= maxWaitMs) return { action: "pause", resetAt };
	return {
		action: "decline",
		resetAt,
		waitMs,
		maxWaitMs,
		reason: `Provider quota is blocked until ${new Date(resetAt).toISOString()} (${Math.round(waitMs / 1000)} s away), beyond quotaMaxWaitMs (${Math.round(maxWaitMs / 1000)} s): this run did not wait; fail over to another route or model.`,
	};
}

/**
 * The configured quota wait bound, read from this extension's own
 * `<agent dir>/extensions/subagent/config.json`.
 *
 * The runner is a separate process that never loads the extension's validated
 * config object, so it reads its one key from the file directly — the same way the
 * neighbour `orca-progress-tabs.ts` reads `orcaProgressTabs`. A missing, unreadable,
 * or nonsensical value falls back to `DEFAULT_QUOTA_MAX_WAIT_MS`: one bad config
 * entry must not turn every quota failure into a failover. `configPath` is the test
 * seam.
 */
export function loadQuotaMaxWaitMs(configPath: string = path.join(getAgentDir(), "extensions", "subagent", "config.json")): number {
	try {
		const parsed = JSON.parse(fs.readFileSync(configPath, "utf-8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return DEFAULT_QUOTA_MAX_WAIT_MS;
		const value = (parsed as Record<string, unknown>).quotaMaxWaitMs;
		if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) return DEFAULT_QUOTA_MAX_WAIT_MS;
		return value;
	} catch {
		return DEFAULT_QUOTA_MAX_WAIT_MS;
	}
}

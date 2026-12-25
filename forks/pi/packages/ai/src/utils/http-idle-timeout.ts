/**
 * How long a transport may move no bytes before a request is abandoned, in milliseconds.
 *
 * This is an **idle** bound, not a request deadline: a connection that keeps delivering is left
 * alone however long the whole response takes, and only silence is terminated. It is the default
 * for every pi transport that can be bounded -- the undici dispatcher behind the fetch-based
 * providers (`bodyTimeout`/`headersTimeout`) and the AWS Bedrock handlers -- so one number
 * describes both. `0` disables the bound. Model responses also have two separate limits in
 * coding-agent (`streamFirstByteTimeoutMs` and `streamIdleTimeoutMs`), which end a stalled response
 * sooner than this bound does.
 */
export const DEFAULT_HTTP_IDLE_TIMEOUT_MS = 300_000;

/**
 * The largest delay a Node timer accepts. A larger value overflows and fires almost immediately
 * instead of never, so a bound is clamped here rather than silently becoming an instant timeout.
 */
export const MAX_HTTP_IDLE_TIMEOUT_MS = 2_147_483_647;

/**
 * The idle bound to apply, from a caller's `timeoutMs` -- pi's coding agent passes the session's
 * `httpIdleTimeoutMs` setting.
 *
 * `undefined` (no caller choice) takes {@link DEFAULT_HTTP_IDLE_TIMEOUT_MS}; `0` disables the
 * bound; a positive finite value is floored and clamped to {@link MAX_HTTP_IDLE_TIMEOUT_MS}. A
 * negative or non-finite value is not a bound anyone can mean, so it takes the default rather than
 * leaving the transport unbounded.
 */
export function resolveHttpIdleTimeoutMs(timeoutMs?: number): number {
	if (timeoutMs === 0) return 0;
	if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
		return DEFAULT_HTTP_IDLE_TIMEOUT_MS;
	}
	return Math.min(Math.floor(timeoutMs), MAX_HTTP_IDLE_TIMEOUT_MS);
}

import type { AssistantMessage } from "@earendil-works/pi-ai";

/** Allowlisted wire response metadata persisted alongside usage records for reconciliation. */
export interface CapturedProviderResponse {
	captured: boolean;
	status?: number;
	headers: Record<string, string>;
}

/**
 * Headers worth persisting in session logs: request correlation IDs across
 * providers, retry signalling, and quota/rate-limit windows.
 */
export const DEFAULT_CAPTURED_RESPONSE_HEADERS = [
	"retry-after",
	"x-ratelimit-limit-requests",
	"x-ratelimit-remaining-requests",
	"x-ratelimit-reset-requests",
	"x-ratelimit-limit-tokens",
	"x-ratelimit-remaining-tokens",
	"x-ratelimit-reset-tokens",
	"x-request-id",
	"request-id",
	"x-amzn-requestid",
	"x-goog-request-id",
	"x-openrouter-request-id",
	"x-session-id",
] as const;

const DEFAULT_ALLOWLIST_SET = new Set<string>(DEFAULT_CAPTURED_RESPONSE_HEADERS);
const RATE_LIMIT_COUNTER = /^x-ratelimit-/;
const SECRET_HEADER_NAME = /(authorization|cookie|api[-_]?key|secret|credential|token|bearer)/i;

/** Whether a response header name is safe and allowlisted to persist. */
export function isCapturedResponseHeader(
	name: string,
	allowlist: ReadonlySet<string> = DEFAULT_ALLOWLIST_SET,
): boolean {
	const lower = name.toLowerCase();
	if (!allowlist.has(lower)) return false;
	if (RATE_LIMIT_COUNTER.test(lower)) return true;
	return !SECRET_HEADER_NAME.test(lower);
}

/** Extract the allowlisted, redacted response metadata from a provider HTTP response. */
export function pickCapturedProviderResponse(
	response: { status?: number; headers?: Record<string, string> },
	allowlist: ReadonlySet<string> = DEFAULT_ALLOWLIST_SET,
): CapturedProviderResponse {
	const headers: Record<string, string> = {};
	for (const [name, value] of Object.entries(response.headers ?? {})) {
		if (isCapturedResponseHeader(name, allowlist)) {
			headers[name.toLowerCase()] = value;
		}
	}
	return {
		captured: true,
		...(response.status === undefined ? {} : { status: response.status }),
		headers,
	};
}

export type AssistantMessageWithProviderResponse = AssistantMessage & {
	providerResponse?: CapturedProviderResponse;
};

/**
 * Attach core-captured `providerResponse` to an assistant message before persistence.
 * Preserves any `captured: true` object already attached by an extension (e.g. with a
 * custom `usageCapture.headerAllowlist`), while filling in missing metadata or replacing
 * a `{ captured: false }` placeholder when core observed a real wire response.
 */
export function attachCapturedProviderResponse(
	message: AssistantMessageWithProviderResponse,
	pending: CapturedProviderResponse | null,
): void {
	const existing = message.providerResponse;
	if (existing?.captured) return;
	if (pending) {
		message.providerResponse = pending;
	} else if (!existing) {
		message.providerResponse = { captured: false, headers: {} };
	}
}

/** Request-correlation headers, in precedence order, that identify a provider request. */
const REQUEST_ID_HEADERS = [
	"x-request-id",
	"request-id",
	"x-amzn-requestid",
	"x-goog-request-id",
	"x-openrouter-request-id",
] as const;

/** The provider request id carried by a captured response, if any allowlisted header names one. */
export function capturedRequestId(response: CapturedProviderResponse): string | undefined {
	for (const name of REQUEST_ID_HEADERS) {
		const value = response.headers[name];
		if (value) return value;
	}
	return undefined;
}

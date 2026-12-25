// Shared Pi extension for the lockstep harness.
//
// Pi loads this as an extension. It points the anthropic provider at the scripted SSE
// server (sse-server.mjs), so a Pi process started with LOCKSTEP_BASE_URL sends its model
// traffic to that side's /side/<side> prefix instead of the real API.
//
// Glossary:
// - Extension: a module Pi loads at startup; it receives a `pi` object with registerProvider.

export const LOCKSTEP_BASE_URL_ENV = "LOCKSTEP_BASE_URL";

// The scripted server does not check credentials. The key only has to be non-empty.
export const SCRIPTED_API_KEY = "lockstep-scripted";

/**
 * Build an extension that routes the provider to a scripted base URL.
 *
 * @param {{ baseUrl: string, providerName?: string }} options
 * @returns {(pi: { registerProvider: Function }) => void}
 */
export function harnessExtension({ baseUrl, providerName = "anthropic" } = {}) {
	if (!baseUrl) throw new Error("harnessExtension needs a baseUrl");
	return function lockstepHarnessExtension(pi) {
		pi.registerProvider(providerName, { baseUrl, apiKey: SCRIPTED_API_KEY });
	};
}

/** Default export for Pi: reads the base URL from the environment and does nothing if unset. */
export default function lockstepHarnessExtension(pi) {
	const baseUrl = process.env[LOCKSTEP_BASE_URL_ENV];
	if (!baseUrl) return;
	harnessExtension({ baseUrl })(pi);
}

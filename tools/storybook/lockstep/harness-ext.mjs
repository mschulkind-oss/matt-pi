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

/**
 * Slash commands that open each extension dialog kind, so the Group B scenarios can reach them
 * by typing. Both sides run the same commands: Pi Core draws the dialog itself, and native
 * draws the dialog from the extension_ui_request that Pi sends over RPC.
 *
 * Glossary:
 * - Slash trigger: a `/name` command the user types; here it calls one extension UI method.
 */
export const DIALOG_COMMANDS = Object.freeze([
	{ name: "lockstep-select", title: "Lockstep select", open: (ui, title) => ui.select(title, ["Alpha option", "Beta option"]) },
	{ name: "lockstep-confirm", title: "Lockstep confirm", open: (ui, title) => ui.confirm(title, "Proceed with the scripted change?") },
	{ name: "lockstep-input", title: "Lockstep input", open: (ui, title) => ui.input(title, "type here") },
	{ name: "lockstep-editor", title: "Lockstep editor", open: (ui, title) => ui.editor(title, "prefilled line") },
]);

/**
 * Register the four dialog slash commands on a Pi extension API.
 *
 * @param {{ registerCommand: Function }} pi
 */
export function dialogCommands(pi) {
	for (const dialog of DIALOG_COMMANDS) {
		pi.registerCommand(dialog.name, {
			description: `Open the lockstep ${dialog.name.slice("lockstep-".length)} dialog`,
			handler: async (_args, ctx) => {
				await dialog.open(ctx.ui, dialog.title);
			},
		});
	}
}

/** Default export for Pi: reads the base URL from the environment and does nothing if unset. */
export default function lockstepHarnessExtension(pi) {
	const baseUrl = process.env[LOCKSTEP_BASE_URL_ENV];
	if (!baseUrl) return;
	harnessExtension({ baseUrl })(pi);
	dialogCommands(pi);
}

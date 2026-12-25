// Fixture extension for tools/storybook/lifecycle-parity.mjs. It raises one warning from
// session_start (startup) and one warning after the first completed agent turn, so both frontends
// show the same extension `notify` output. It is loaded with `-e` on Original Pi and pi-native-tui.
// The turn-end notice avoids slash commands on purpose: native does not dispatch extension commands
// typed in the editor.

export const STARTUP_WARNING = "Lifecycle parity startup warning: fixture model restore skipped";
export const NOTICE_TEXT = "Lifecycle parity transcript notice";

export default function lifecycleNotifyFixture(pi: any): void {
	let noticeRaised = false;
	pi.on("session_start", (event: any, ctx: any) => {
		if (event.reason === "startup") ctx.ui.notify(STARTUP_WARNING, "warning");
	});
	pi.on("agent_end", (_event: any, ctx: any) => {
		if (noticeRaised) return;
		noticeRaised = true;
		ctx.ui.notify(NOTICE_TEXT, "warning");
	});
}

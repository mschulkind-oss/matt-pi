// Pi extension entry that installs the lockstep task owner (task-owner.mjs) on the bash hook.
// Loaded with `-e` beside harness-ext.mjs on both sides, so Ctrl+B has an owner to hand off to.
// On shutdown it ends every child the owner adopted, so no scenario leaves a loop running.
import { setForegroundBashAdopter } from "@earendil-works/pi-coding-agent";
import { registerTaskOwner } from "./task-owner.mjs";

export default function lockstepTaskOwner(pi) {
	const children = registerTaskOwner(setForegroundBashAdopter);
	pi.on("session_shutdown", () => {
		for (const child of children) child.kill();
		children.clear();
	});
}

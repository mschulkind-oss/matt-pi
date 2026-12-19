import install from "./producer-activity.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
export default function (api: ExtensionAPI) {
	const ordinary = Object.create(api);
	ordinary.registerMessageActivity = undefined;
	ordinary.registerToolActivity = undefined;
	ordinary.registerMessageHints = undefined;
	ordinary.registerEntryHints = undefined;
	install(ordinary);
}

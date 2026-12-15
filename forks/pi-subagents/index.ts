import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SessionModelSettingsV1 } from "./src/shared/session-model-settings.ts";
import type {} from "./src/types/pi-runtime-compat.d.ts";
import { HERDR_PI_MODE_ENV } from "./src/runs/shared/herdr-pi-protocol.ts";
import { loadedPackageVersion, readInstalledPackageVersion } from "./src/shared/package-version.ts";

const registerExtension = process.env[HERDR_PI_MODE_ENV] === "1"
	? (await import("./src/extension/herdr-pi-bridge.ts")).default
	: process.env.PI_SUBAGENT_CHILD === "1"
	? undefined
	: (await import("./src/extension/index.ts")).default;

export function registerSubagentExtension(
	pi: ExtensionAPI,
	modelSettings?: SessionModelSettingsV1,
	options: { validateCliArguments?: boolean } = { validateCliArguments: true },
): void {
	const installedVersion = readInstalledPackageVersion();
	if (installedVersion !== loadedPackageVersion) {
		throw new Error(`pi-subagents ${installedVersion} is installed, but this Pi process still has ${loadedPackageVersion} loaded. Restart Pi to load the update; /reload cannot replace extension modules that Node has already loaded.`);
	}
	if (process.env[HERDR_PI_MODE_ENV] === "1") {
		registerExtension?.(pi);
		return;
	}
	if (process.env.PI_SUBAGENT_CHILD === "1") return;
	registerExtension?.(pi, modelSettings, options);
}

export default function registerSubagentExtensionEntry(pi: ExtensionAPI): void {
	registerSubagentExtension(pi);
}

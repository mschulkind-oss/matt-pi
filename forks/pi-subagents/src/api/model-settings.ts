// Public contract and invariants: docs/extension-api.md#session-local-model-settings.
import { types } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	decodeSessionModelSettingsJSON,
	validateSessionModelSettings,
	type SessionModelSettingsV1,
} from "../shared/session-model-settings.ts";

export type { SessionModelSettingsV1 } from "../shared/session-model-settings.ts";

export const SESSION_MODEL_SETTINGS_FLAG = "subagents-model-settings";

export function registerSessionModelSettingsFlag(pi: Pick<ExtensionAPI, "registerFlag">): void {
	pi.registerFlag(SESSION_MODEL_SETTINGS_FLAG, {
		type: "string",
		description: "Session-local JSON model defaults and strict subagent model scopes",
	});
}

function cliFlagOccurrences(args: readonly string[]): number {
	const flag = `--${SESSION_MODEL_SETTINGS_FLAG}`;
	let count = 0;
	for (const arg of args) {
		if (arg === "--") break;
		if (arg === flag || arg.startsWith(`${flag}=`)) count++;
	}
	return count;
}

function stableSettingsJson(settings: SessionModelSettingsV1): string {
	const roles = Object.fromEntries(Object.entries(settings.roles).sort(([left], [right]) => left.localeCompare(right)));
	const agents = Object.fromEntries(Object.entries(settings.modelScope.agents)
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([name, rule]) => [name, { enforce: rule.enforce, strict: rule.strict, allow: [...rule.allow].sort() }]));
	return JSON.stringify({
		version: settings.version,
		defaultProvider: settings.defaultProvider,
		defaultModel: settings.defaultModel,
		roles,
		thinking: settings.thinking === undefined
			? undefined
			: Object.fromEntries(Object.entries(settings.thinking).sort(([left], [right]) => left.localeCompare(right))),
		modelScope: { enforce: true, strict: true, allow: [...settings.modelScope.allow].sort(), agents },
	});
}

/** Resolve and freeze the process flag and the optional SDK input at one ingress. */
export function resolveSessionModelSettings(
	pi: Pick<ExtensionAPI, "getFlag">,
	typedInput?: SessionModelSettingsV1,
	args?: readonly string[],
): SessionModelSettingsV1 | undefined {
	const occurrences = args === undefined ? 0 : cliFlagOccurrences(args);
	if (occurrences > 1) {
		throw new Error(`--${SESSION_MODEL_SETTINGS_FLAG} may be provided only once before --. Remove the duplicate flag and supply one valid model-settings JSON value.`);
	}
	const rawFlag = pi.getFlag(SESSION_MODEL_SETTINGS_FLAG);
	// The SDK flag API has a string-or-boolean union; this public boundary must reject a wrong registered type.
	/* oxlint-disable-next-line anti-slop/no-runtime-typeof -- Refuse the SDK's boolean flag value rather than treating it as absence. */
	if (rawFlag !== undefined && typeof rawFlag !== "string") {
		throw new Error(`--${SESSION_MODEL_SETTINGS_FLAG} requires one JSON string value. Correct or remove the flag, or provide a valid typed modelSettings input.`);
	}
	if (occurrences === 1 && rawFlag === undefined) {
		throw new Error(`--${SESSION_MODEL_SETTINGS_FLAG} is missing its JSON string value. Supply one valid JSON value or remove the flag.`);
	}
	const typed = typedInput === undefined ? undefined : validateSessionModelSettings(typedInput);
	const flagged = rawFlag === undefined ? undefined : decodeSessionModelSettingsJSON(rawFlag);
	if (typed && flagged && stableSettingsJson(typed) !== stableSettingsJson(flagged)) {
		throw new Error(`Typed modelSettings and --${SESSION_MODEL_SETTINGS_FLAG} disagree. Supply the same normalized policy through both inputs or use only one.`);
	}
	return typed ?? flagged;
}

export function createSubagentExtension(options: { modelSettings?: SessionModelSettingsV1 } = {}): (pi: ExtensionAPI) => void {
	if (types.isProxy(options)) throw new Error("createSubagentExtension options must be a plain object with data properties.");
	if (Object(options) !== options) throw new Error("createSubagentExtension options must be a plain object with data properties.");
	const prototype = Object.getPrototypeOf(options);
	if (prototype !== Object.prototype && prototype !== null) throw new Error("createSubagentExtension options must be a plain object with data properties.");
	const keys = Reflect.ownKeys(options);
	if (keys.some((key) => key !== "modelSettings")) throw new Error("createSubagentExtension accepts only the modelSettings option.");
	const descriptor = Object.getOwnPropertyDescriptor(options, "modelSettings");
	if (descriptor && (!descriptor.enumerable || !("value" in descriptor))) throw new Error("createSubagentExtension modelSettings must be a data property.");
	const modelSettings = descriptor?.value === undefined ? undefined : validateSessionModelSettings(descriptor.value);
	return async (pi) => {
		const { registerSubagentExtension } = await import("../../index.ts");
		registerSubagentExtension(pi, modelSettings, { validateCliArguments: false });
	};
}

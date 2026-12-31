import { types } from "node:util";
import { matchesScopePattern } from "../../runs/shared/model-scope.ts";
import { THINKING_LEVELS } from "../../shared/model-info.ts";

export const SESSION_MODEL_SETTINGS_MAX_BYTES = 16 * 1024;
const MAX_DEPTH = 6;
const MAX_STRING_LENGTH = 512;
const MAX_ROLES = 64;
const MAX_ALLOW_ENTRIES = 256;
const ROLE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PROVIDER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);
// eslint-disable-next-line no-control-regex -- These ranges intentionally reject forbidden control and directional characters.
const FORBIDDEN_TEXT = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

type FrozenRecord<T> = { readonly [key: string]: T };

export interface SessionModelSettingsV1 {
	readonly version: 1;
	readonly defaultProvider: string | null;
	readonly defaultModel: string | null;
	readonly roles: FrozenRecord<string>;
	/**
	 * Optional per-role thinking level. A settings source that states no thinking leaves each
	 * agent's own level alone.
	 */
	readonly thinking?: FrozenRecord<string>;
	readonly modelScope: {
		readonly enforce: true;
		readonly strict: true;
		readonly allow: readonly string[];
		readonly agents: FrozenRecord<{
			readonly enforce: true;
			readonly strict: true;
			readonly allow: readonly string[];
		}>;
	};
}

function invalid(field: string, reason: string): never {
	const safeField = field.length > 160 ? `${field.slice(0, 157)}...` : field;
	throw new Error(`Invalid session model settings '${safeField}': ${reason}. Correct or remove --subagents-model-settings, or provide a valid typed modelSettings input.`);
}

/* oxlint-disable anti-slop/no-unknown-parameters -- This block validates deliberately untyped typed/JSON boundaries before exposing a domain snapshot. */
/* oxlint-disable anti-slop/no-unsafe-dictionary-type -- Null-prototype records are built only from validated own data descriptors. */
/* oxlint-disable anti-slop/no-runtime-typeof -- Runtime checks are the untrusted-input schema boundary. */
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- Assertions follow proxy rejection and own data-descriptor validation. */
/* oxlint-disable anti-slop/no-object-parameters -- The proxy predicate operates only after the value is narrowed to a non-null object. */
/* oxlint-disable anti-slop/no-unknown-returns -- The strict JSON reader returns unknown until validateSessionModelSettings checks its schema. */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectProxy(value: object, field: string): void {
	if (types.isProxy(value)) invalid(field, "proxy objects are not supported");
}

function readRecord(value: unknown, field: string, allowed?: readonly string[], maxKeys?: number): Record<string, unknown> {
	if (!isRecord(value)) invalid(field, "expected an object");
	rejectProxy(value, field);
	let prototype: object | null;
	try {
		prototype = Object.getPrototypeOf(value);
	} catch {
		return invalid(field, "object could not be inspected safely");
	}
	if (prototype !== Object.prototype && prototype !== null) invalid(field, "object must have a plain or null prototype");
	let keys: PropertyKey[];
	try {
		keys = Reflect.ownKeys(value);
	} catch {
		return invalid(field, "object could not be inspected safely");
	}
	if (maxKeys !== undefined && keys.length > maxKeys) invalid(field, `at most ${maxKeys} entries are supported`);
	const snapshot: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
	for (const key of keys) {
		if (typeof key !== "string") invalid(field, "symbol keys are not supported");
		if (FORBIDDEN_KEYS.has(key)) invalid(`${field}.${key}`, "prototype keys are not supported");
		if (allowed && !allowed.includes(key)) invalid(`${field}.${key}`, "unknown field");
		let descriptor: PropertyDescriptor | undefined;
		try {
			descriptor = Object.getOwnPropertyDescriptor(value, key);
		} catch {
			return invalid(`${field}.${key}`, "property could not be inspected safely");
		}
		if (!descriptor || !("value" in descriptor) || descriptor.get || descriptor.set) invalid(`${field}.${key}`, "accessor properties are not supported");
		Object.defineProperty(snapshot, key, { value: descriptor.value, enumerable: true });
	}
	return snapshot;
}

function readArray(value: unknown, field: string): unknown[] {
	if (!Array.isArray(value)) invalid(field, "expected an array");
	rejectProxy(value, field);
	if (Object.getPrototypeOf(value) !== Array.prototype) invalid(field, "array must have the standard array prototype");
	let keys: PropertyKey[];
	try {
		keys = Reflect.ownKeys(value);
	} catch {
		return invalid(field, "array could not be inspected safely");
	}
	const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
	if (!lengthDescriptor || !("value" in lengthDescriptor) || !Number.isSafeInteger(lengthDescriptor.value) || lengthDescriptor.value < 0) invalid(field, "array length could not be inspected safely");
	const length = lengthDescriptor.value as number;
	if (length > MAX_ALLOW_ENTRIES) invalid(field, `at most ${MAX_ALLOW_ENTRIES} total allow entries are supported`);
	if (keys.length !== length + 1) invalid(field, "array must contain only dense indexed values");
	const result: unknown[] = [];
	for (let index = 0; index < length; index++) {
		let descriptor: PropertyDescriptor | undefined;
		try {
			descriptor = Object.getOwnPropertyDescriptor(value, String(index));
		} catch {
			return invalid(`${field}[${index}]`, "array item could not be inspected safely");
		}
		if (!descriptor || !("value" in descriptor) || descriptor.get || descriptor.set) invalid(`${field}[${index}]`, "accessor properties and sparse arrays are not supported");
		result.push(descriptor.value);
	}
	for (const key of keys) {
		if (key !== "length" && (typeof key !== "string" || !/^(?:0|[1-9]\d*)$/u.test(key) || Number(key) >= length)) invalid(field, "array must contain only dense indexed values");
	}
	return result;
}

function readString(value: unknown, field: string): string {
	if (typeof value !== "string" || value.length === 0 || value.length > MAX_STRING_LENGTH || value.trim() !== value || FORBIDDEN_TEXT.test(value)) {
		invalid(field, `expected a safe non-empty string of at most ${MAX_STRING_LENGTH} UTF-16 code units`);
	}
	return value;
}

function readOptionalNullableString(value: unknown, field: string): string | null {
	if (value === null) return null;
	return readString(value, field);
}

function qualifiedModel(value: unknown, field: string, allowPattern = false): string {
	const text = readString(value, field);
	const slash = text.indexOf("/");
	if (slash < 1 || slash === text.length - 1) invalid(field, "expected a qualified provider/model value");
	const provider = text.slice(0, slash);
	const model = text.slice(slash + 1);
	if (!PROVIDER_NAME.test(provider) || (!allowPattern && model.includes("*")) || (allowPattern && model.split("/").some((part) => part.length === 0))) {
		invalid(field, "expected a qualified provider/model value");
	}
	if (allowPattern && THINKING_LEVELS.some((level) => model.endsWith(`:${level}`))) invalid(field, "scope patterns must not include a thinking suffix");
	// A colon in a pinned model is part of the id unless the suffix is a known
	// thinking level (runtime selection splits those); OpenRouter ids carry
	// variant colons of their own (`deepseek-v4.1-flash-1017:floor`), so an
	// unrecognized suffix stays a literal id, exactly as at runtime.
	return text;
}

function readAllow(value: unknown, field: string, state: { count: number }): string[] {
	const items = readArray(value, field);
	if (items.length === 0) invalid(field, "expected a non-empty array of qualified model patterns");
	const result: string[] = [];
	const seen = new Set<string>();
	for (let index = 0; index < items.length; index++) {
		const pattern = qualifiedModel(items[index], `${field}[${index}]`, true);
		const normalized = pattern.toLocaleLowerCase("en-US");
		if (seen.has(normalized)) invalid(field, "duplicate allow entries are not supported");
		seen.add(normalized);
		result.push(pattern);
		state.count++;
		if (state.count > MAX_ALLOW_ENTRIES) invalid(field, `at most ${MAX_ALLOW_ENTRIES} total allow entries are supported`);
	}
	return result;
}

/** Per-role thinking levels, each one of pi's own levels. Optional; absent means "unstated". */
function validateThinking(value: unknown, roleNames: readonly string[]): Record<string, string> {
	const result: Record<string, string> = Object.create(null) as Record<string, string>;
	if (value === undefined) return result;
	const record = readRecord(value, "thinking", undefined, MAX_ROLES);
	for (const [rawName, rawLevel] of Object.entries(record)) {
		const name = readRoleName(rawName, `thinking.${rawName}`);
		if (!roleNames.includes(name)) invalid(`thinking.${name}`, "names a role with no pinned model");
		const level = readString(rawLevel, `thinking.${name}`);
		if (!THINKING_LEVELS.some((candidate) => candidate === level)) {
			invalid(`thinking.${name}`, `expected one of ${THINKING_LEVELS.join(", ")}`);
		}
		result[name] = level;
	}
	return result;
}

function validateScope(value: unknown): SessionModelSettingsV1["modelScope"] {
	const scope = readRecord(value, "modelScope", ["enforce", "strict", "allow", "agents"]);
	if (scope.enforce !== true) invalid("modelScope.enforce", "must be true so session policy cannot disable enforcement");
	if (scope.strict !== true) invalid("modelScope.strict", "must be true so inherited models are enforced");
	const state = { count: 0 };
	const allow = readAllow(scope.allow, "modelScope.allow", state);
	const agentsValue = scope.agents === undefined ? Object.create(null) as Record<string, unknown> : scope.agents;
	const agents = readRecord(agentsValue, "modelScope.agents", undefined, MAX_ALLOW_ENTRIES);
	const entries: Record<string, { enforce: true; strict: true; allow: readonly string[] }> = Object.create(null) as Record<string, { enforce: true; strict: true; allow: readonly string[] }>;
	for (const [rawName, rawRule] of Object.entries(agents)) {
		const name = readRoleName(rawName, `modelScope.agents.${rawName}`);
		const rule = readRecord(rawRule, `modelScope.agents.${name}`, ["enforce", "strict", "allow"]);
		if (rule.enforce !== true) invalid(`modelScope.agents.${name}.enforce`, "must be true");
		if (rule.strict !== true) invalid(`modelScope.agents.${name}.strict`, "must be true");
		entries[name] = Object.freeze({ enforce: true, strict: true, allow: Object.freeze(readAllow(rule.allow, `modelScope.agents.${name}.allow`, state)) });
	}
	return Object.freeze({ enforce: true, strict: true, allow: Object.freeze(allow), agents: Object.freeze(entries) });
}



function readRoleName(value: string, field: string): string {
	if (value.length > 128 || !ROLE_NAME.test(value)) invalid(field, "role names must match [A-Za-z0-9][A-Za-z0-9._-]* and be at most 128 characters");
	return value;
}

const SESSION_MODEL_SETTINGS_KEYS = ["version", "defaultProvider", "defaultModel", "roles", "thinking", "modelScope"] as const;

/**
 * Every top-level key the subagents settings file parser accepts. yolo's
 * `launch_computed` feeds --subagents-model-settings the derived `subagents`
 * settings object, which carries these keys and no `version`; the strict V1 shape
 * carries `version` and never the override/thinking keys. Translation assumes
 * version 1 and drops keys with no V1 counterpart (thinking levels, skill/tool
 * routing, scan dirs); the runtime settings path still enforces those.
 */
const RAW_SUBAGENTS_SETTINGS_KEYS = [
	"agentOverrides",
	"agentOverridesByProvider",
	"defaultModel",
	"defaultProvider",
	"defaultThinking",
	"maxThinking",
	"modelScope",
	"disableBuiltins",
	"disableThinking",
	"defaultExtensions",
	"defaultSubagentOnlyExtensions",
	"agentScanDirs",
	"agentExcludeDirs",
] as const;

const MAX_OVERRIDE_ENTRY_KEYS = 64;

/**
 * The strict V1 shape always carries `version`; the yolo-derived launch shape
 * never does. Absence of `version` is therefore the whole discriminator, and
 * it must be: yolo's host-notch launch emits only defaultModel, defaultProvider
 * and modelScope on --subagents-model-settings, with none of the settings-file
 * keys (agentOverrides, thinking levels) a marker heuristic could look for.
 */
function isRawSubagentsSettings(snapshot: Record<string, unknown>): boolean {
	return !Object.hasOwn(snapshot, "version");
}

function qualifyRawModel(value: string, field: string, defaultProvider: unknown): string {
	if (value.includes("/")) return value;
	if (typeof defaultProvider !== "string" || defaultProvider.length === 0) invalid(field, "expected a qualified provider/model value");
	return `${defaultProvider as string}/${value}`;
}

function normalizeRawModelValue(model: unknown, field: string, defaultProvider: unknown): string | undefined {
	if (model === undefined || model === null || model === false) return undefined;
	if (typeof model !== "string") invalid(field, "expected a string model or false");
	if (model.length === 0) invalid(field, "expected a qualified provider/model value");
	return qualifyRawModel(model, field, defaultProvider);
}

function readRawOverrideEntry(entry: unknown, field: string): Record<string, unknown> | undefined {
	if (entry === undefined || entry === null) return undefined;
	return readRecord(entry, field, undefined, MAX_OVERRIDE_ENTRY_KEYS);
}

/**
 * Role pins from the raw shape, mirroring the runtime merge in
 * selectProviderOverrides: the default provider's section wins per agent, the
 * base agentOverrides supply the rest, and a provider `model: false` unpins.
 * Sections for other providers are ignored, as at runtime. Agents without a
 * string model (inheritSkills/thinking-only entries) contribute no pin.
 */
function translateRawRoles(raw: Record<string, unknown>, defaultProvider: unknown): Record<string, unknown> {
	const base = raw.agentOverrides === undefined
		? (Object.create(null) as Record<string, unknown>)
		: readRecord(raw.agentOverrides, "agentOverrides", undefined, MAX_ROLES);
	let byProvider: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
	if (raw.agentOverridesByProvider !== undefined) {
		byProvider = readRecord(raw.agentOverridesByProvider, "agentOverridesByProvider", undefined, MAX_ROLES);
	}
	let selected: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
	if (typeof defaultProvider === "string" && defaultProvider.length > 0 && Object.hasOwn(byProvider, defaultProvider)) {
		const section = byProvider[defaultProvider];
		if (section !== undefined && section !== null) {
			selected = readRecord(section, `agentOverridesByProvider.${defaultProvider}`, undefined, MAX_ROLES);
		}
	}
	const roles: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
	for (const name of new Set([...Object.keys(base), ...Object.keys(selected)])) {
		const baseEntry = Object.hasOwn(base, name) ? readRawOverrideEntry(base[name], `agentOverrides.${name}`) : undefined;
		const selectedEntry = Object.hasOwn(selected, name)
			? readRawOverrideEntry(selected[name], `agentOverridesByProvider.${defaultProvider as string}.${name}`)
			: undefined;
		let model: string | undefined;
		if (selectedEntry !== undefined) {
			model = Object.hasOwn(selectedEntry, "model")
				? normalizeRawModelValue(selectedEntry.model, `agentOverridesByProvider.${defaultProvider as string}.${name}.model`, defaultProvider)
				: (baseEntry !== undefined && Object.hasOwn(baseEntry, "model")
					? normalizeRawModelValue(baseEntry.model, `agentOverrides.${name}.model`, defaultProvider)
					: undefined);
		} else if (baseEntry !== undefined && Object.hasOwn(baseEntry, "model")) {
			model = normalizeRawModelValue(baseEntry.model, `agentOverrides.${name}.model`, defaultProvider);
		}
		if (model !== undefined) roles[name] = model;
	}
	return roles;
}

/**
 * Role thinking levels from the raw shape, using the same per-provider precedence as the
 * model pins: the default provider's section wins, the base `agentOverrides` supplies the
 * rest, and `thinking: false` unpins. A word that is not one of pi's levels is not a
 * level to enforce, so it is skipped rather than guessed at.
 */
function translateRawThinking(raw: Record<string, unknown>, roleNames: readonly string[]): Record<string, unknown> {
	const base = raw.agentOverrides === undefined
		? (Object.create(null) as Record<string, unknown>)
		: readRecord(raw.agentOverrides, "agentOverrides", undefined, MAX_ROLES);
	let byProvider: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
	if (raw.agentOverridesByProvider !== undefined) {
		byProvider = readRecord(raw.agentOverridesByProvider, "agentOverridesByProvider", undefined, MAX_ROLES);
	}
	let selected: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
	if (typeof raw.defaultProvider === "string" && raw.defaultProvider.length > 0 && Object.hasOwn(byProvider, raw.defaultProvider)) {
		const section = byProvider[raw.defaultProvider];
		if (section !== undefined && section !== null) {
			selected = readRecord(section, `agentOverridesByProvider.${raw.defaultProvider}`, undefined, MAX_ROLES);
		}
	}
	const thinking: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
	const levelOf = (entry: Record<string, unknown> | undefined): unknown => {
		if (entry === undefined || !Object.hasOwn(entry, "thinking")) return undefined;
		return entry.thinking;
	};
	for (const name of roleNames) {
		const baseEntry = Object.hasOwn(base, name) ? readRawOverrideEntry(base[name], `agentOverrides.${name}`) : undefined;
		const selectedEntry = Object.hasOwn(selected, name) ? readRawOverrideEntry(selected[name], `agentOverridesByProvider.${raw.defaultProvider as string}.${name}`) : undefined;
		const value = levelOf(selectedEntry) ?? levelOf(baseEntry);
		if (typeof value === "string" && THINKING_LEVELS.some((level) => level === value)) thinking[name] = value;
	}
	return thinking;
}

function requireRawScopeFlag(value: unknown, field: string, kind: "enforce" | "strict"): true {
	if (value === undefined) return true;
	if (value !== true) {
		invalid(field, kind === "enforce"
			? "must be true so session policy cannot disable enforcement"
			: "must be true so inherited models are enforced");
	}
	return true;
}

/**
 * Raw modelScope to the V1 scope. Explicit `enforce: false`/`strict: false` are
 * rejected: V1 is enforcement-only and cannot represent an unenforced session
 * policy. Every pinned role without a raw per-agent rule inherits the global
 * allow list, preserving the raw "no per-agent restriction" semantics instead
 * of narrowing the agent to its single pinned model.
 */
function translateRawModelScope(value: unknown, roleNames: readonly string[]) {
	if (value === undefined) invalid("modelScope", "field is required");
	const scope = readRecord(value, "modelScope", ["enforce", "strict", "allow", "agents"]);
	const agents: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
	if (scope.agents !== undefined) {
		const entries = readRecord(scope.agents, "modelScope.agents", undefined, MAX_ALLOW_ENTRIES);
		for (const [rawName, rawRule] of Object.entries(entries)) {
		const rule = readRecord(rawRule, `modelScope.agents.${rawName}`, ["enforce", "strict", "allow"]);
		agents[rawName] = {
			enforce: requireRawScopeFlag(rule.enforce, `modelScope.agents.${rawName}.enforce`, "enforce"),
			strict: requireRawScopeFlag(rule.strict, `modelScope.agents.${rawName}.strict`, "strict"),
			allow: rule.allow,
		};
	}
	}
	for (const role of roleNames) {
		if (!Object.hasOwn(agents, role)) agents[role] = { enforce: true, strict: true, allow: scope.allow };
	}
	return {
		enforce: requireRawScopeFlag(scope.enforce, "modelScope.enforce", "enforce"),
		strict: requireRawScopeFlag(scope.strict, "modelScope.strict", "strict"),
		allow: scope.allow,
		agents,
	};
}

function translateRawSubagentsSettings(raw: Record<string, unknown>): Record<string, unknown> {
	const defaultProvider = raw.defaultProvider === undefined ? null : raw.defaultProvider;
	const defaultModel = normalizeRawModelValue(
		raw.defaultModel,
		"defaultModel",
		typeof defaultProvider === "string" ? defaultProvider : undefined,
	) ?? null;
	const roles = translateRawRoles(raw, defaultProvider);
	const translated: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
	translated.version = 1;
	translated.defaultProvider = defaultProvider;
	translated.defaultModel = defaultModel;
	translated.roles = roles;
	const thinking = translateRawThinking(raw, Object.keys(roles));
	if (Object.keys(thinking).length > 0) translated.thinking = thinking;
	translated.modelScope = translateRawModelScope(raw.modelScope, Object.keys(roles));
	return translated;
}

export function validateSessionModelSettings(value: unknown): SessionModelSettingsV1 {
	try {
		const peek = readRecord(value, "settings", [...SESSION_MODEL_SETTINGS_KEYS, ...RAW_SUBAGENTS_SETTINGS_KEYS]);
		const input = isRawSubagentsSettings(peek) ? translateRawSubagentsSettings(peek) : readRecord(value, "settings", [...SESSION_MODEL_SETTINGS_KEYS]);
		for (const required of ["version", "defaultProvider", "defaultModel", "roles", "modelScope"]) {
			if (!Object.hasOwn(input, required)) invalid(required, "field is required");
		}
		if (input.version !== 1) invalid("version", "only version 1 is supported");
		const defaultProvider = readOptionalNullableString(input.defaultProvider, "defaultProvider");
		if (defaultProvider !== null && !PROVIDER_NAME.test(defaultProvider)) invalid("defaultProvider", "expected a provider identifier");
		const defaultModel = input.defaultModel === null ? null : qualifiedModel(input.defaultModel, "defaultModel");
		const rawRoles = readRecord(input.roles, "roles", undefined, MAX_ROLES);
		const roleEntries = Object.entries(rawRoles);
		if (roleEntries.length > MAX_ROLES) invalid("roles", `at most ${MAX_ROLES} roles are supported`);
		const roles: Record<string, string> = Object.create(null) as Record<string, string>;
		for (const [rawName, model] of roleEntries) roles[readRoleName(rawName, `roles.${rawName}`)] = qualifiedModel(model, `roles.${rawName}`);
		const thinking = validateThinking(input.thinking, Object.keys(roles));
		const modelScope = validateScope(input.modelScope);
		for (const [role, model] of Object.entries(roles)) {
			const rule = Object.hasOwn(modelScope.agents, role) ? modelScope.agents[role] : undefined;
			if (!rule || !rule.allow.some((pattern) => matchesScopePattern(model, pattern))) {
				invalid(`modelScope.agents.${role}`, "must allow the model pinned by the matching role");
			}
		}
		const result = Object.freeze({
			version: 1 as const,
			defaultProvider,
			defaultModel,
			roles: Object.freeze(roles),
			...(Object.keys(thinking).length === 0 ? {} : { thinking: Object.freeze(thinking) }),
			modelScope,
		});
		if (new TextEncoder().encode(JSON.stringify(result)).byteLength > SESSION_MODEL_SETTINGS_MAX_BYTES) invalid("settings", `payload exceeds ${SESSION_MODEL_SETTINGS_MAX_BYTES} bytes`);
		return result;
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("Invalid session model settings")) throw error;
		throw new Error("Invalid session model settings: value could not be inspected safely. Correct or remove --subagents-model-settings, or provide a valid typed modelSettings input.");
	}
}

class StrictJsonReader {
	private index = 0;
	private readonly source: string;

	constructor(source: string) {
		this.source = source;
	}

	parse(): unknown {
		this.space();
		const value = this.value(0, "$");
		this.space();
		if (this.index !== this.source.length) invalid("JSON", "contains trailing data");
		return value;
	}

	private space(): void {
		while (this.source[this.index] === " " || this.source[this.index] === "\n" || this.source[this.index] === "\r" || this.source[this.index] === "\t") this.index++;
	}

	private value(depth: number, field: string): unknown {
		this.space();
		const char = this.source[this.index];
		if (char === "{") return this.object(depth + 1, field);
		if (char === "[") return this.array(depth + 1, field);
		if (char === '"') return this.string(field);
		const rest = this.source.slice(this.index);
		for (const literal of ["true", "false", "null"]) {
			if (rest.startsWith(literal)) {
				this.index += literal.length;
				return literal === "true" ? true : literal === "false" ? false : null;
			}
		}
		const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(rest);
		if (number) {
			this.index += number[0].length;
			return Number(number[0]);
		}
		return invalid(field, "contains malformed JSON");
	}

	private object(depth: number, field: string): Record<string, unknown> {
		if (depth > MAX_DEPTH) invalid(field, `JSON nesting exceeds ${MAX_DEPTH}`);
		this.index++;
		this.space();
		const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
		if (this.source[this.index] === "}") { this.index++; return result; }
		while (true) {
			this.space();
			if (this.source[this.index] !== '"') invalid(field, "contains malformed JSON");
			const key = this.string(field);
			if (FORBIDDEN_KEYS.has(key)) invalid(`${field}.${key}`, "prototype keys are not supported");
			if (Object.hasOwn(result, key)) invalid(`${field}.${key}`, "duplicate JSON keys are not supported");
			this.space();
			if (this.source[this.index++] !== ":") invalid(field, "contains malformed JSON");
			result[key] = this.value(depth, `${field}.${key}`);
			this.space();
			const delimiter = this.source[this.index++];
			if (delimiter === "}") return result;
			if (delimiter !== ",") invalid(field, "contains malformed JSON");
		}
	}

	private array(depth: number, field: string): unknown[] {
		if (depth > MAX_DEPTH) invalid(field, `JSON nesting exceeds ${MAX_DEPTH}`);
		this.index++;
		this.space();
		const result: unknown[] = [];
		if (this.source[this.index] === "]") { this.index++; return result; }
		while (true) {
			result.push(this.value(depth, `${field}[${result.length}]`));
			this.space();
			const delimiter = this.source[this.index++];
			if (delimiter === "]") return result;
			if (delimiter !== ",") invalid(field, "contains malformed JSON");
		}
	}

	private string(field: string): string {
		const start = this.index++;
		while (this.index < this.source.length) {
			const char = this.source[this.index++];
			if (char === '"') {
				try { return JSON.parse(this.source.slice(start, this.index)) as string; }
				catch { return invalid(field, "contains malformed JSON"); }
			}
			if (char === "\\") this.index++;
		}
		return invalid(field, "contains malformed JSON");
	}
}

export function decodeSessionModelSettingsJSON(source: unknown): SessionModelSettingsV1 {
	if (typeof source !== "string") invalid("JSON", "expected one JSON string");
	if (new TextEncoder().encode(source).byteLength > SESSION_MODEL_SETTINGS_MAX_BYTES) invalid("JSON", `payload exceeds ${SESSION_MODEL_SETTINGS_MAX_BYTES} bytes`);
	return validateSessionModelSettings(new StrictJsonReader(source).parse());
}
/* oxlint-enable anti-slop/no-unknown-parameters */
/* oxlint-enable anti-slop/no-unsafe-dictionary-type */
/* oxlint-enable anti-slop/no-runtime-typeof */
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */
/* oxlint-enable anti-slop/no-object-parameters */
/* oxlint-enable anti-slop/no-unknown-returns */

/* oxlint-disable anti-slop/no-unsafe-dictionary-type -- Cleanup operates on parsed SubagentSettings whose override leaves are owner-typed object values. */
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- Existing normalized override records are narrowed at the settings-reader boundary. */
function stripOverrideModelFields<T extends Record<string, unknown>>(override: T): T {
	const { model: _model, defaultProvider: _defaultProvider, ...unrelated } = override;
	return unrelated as T;
}

/** Clone a saved settings layer while dropping only profile-owned model fields. */
export function clearSavedModelSettings<T extends { overrides: Record<string, object>; providerOverrides: Record<string, Record<string, object>> }>(settings: T): T {
	const overrides: Record<string, object> = Object.create(null) as Record<string, object>;
	for (const [name, override] of Object.entries(settings.overrides)) {
		const clean = stripOverrideModelFields(override as Record<string, unknown>);
		if (Object.keys(clean).length > 0) overrides[name] = clean;
	}
	const providerOverrides: Record<string, Record<string, object>> = Object.create(null) as Record<string, Record<string, object>>;
	for (const [provider, entries] of Object.entries(settings.providerOverrides)) {
		const clean: Record<string, object> = Object.create(null) as Record<string, object>;
		for (const [name, override] of Object.entries(entries)) {
			const stripped = stripOverrideModelFields(override as Record<string, unknown>);
			if (Object.keys(stripped).length > 0) clean[name] = stripped;
		}
		if (Object.keys(clean).length > 0) providerOverrides[provider] = clean;
	}
	const { defaultModel: _defaultModel, defaultProvider: _defaultProvider, modelScope: _modelScope, ...unrelated } = settings as T & Record<string, unknown>;
	return { ...unrelated, overrides, providerOverrides } as T;
}
/* oxlint-enable anti-slop/no-unsafe-dictionary-type */
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */

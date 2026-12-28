import { performance } from "node:perf_hooks";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { CapturedProviderResponse } from "./provider-response-capture.ts";
import {
	type AssistantMessage,
	getCurrentSystemMessage,
	type ImageContent,
	type Message,
	type SystemMessage,
	type TextContent,
	type ToolResultMessage,
	type Usage,
	type UserMessage,
	uuidv7,
} from "@earendil-works/pi-ai";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { randomUUID } from "crypto";
import {
	appendFileSync,
	closeSync,
	constants,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readSync,
	type Stats,
	statSync,
	writeFileSync,
} from "fs";
import { type FileHandle, open, readdir, stat } from "fs/promises";
import { basename, dirname, join } from "path";
import { StringDecoder } from "string_decoder";
import { APP_NAME, getAgentDir as getDefaultAgentDir, getSessionsDir } from "../config.ts";
import { normalizePath, pathsEqual, resolvePath } from "../utils/paths.ts";
import {
	calculateContextTokens,
	estimateProjectedContextTokens,
	estimateTokens,
	getAssistantUsage,
} from "./compaction/compaction.ts";
const MAX_TELEMETRY_HISTORY_RECORDS = 256;
import {
	type BashExecutionMessage,
	type CompactionTokenFacts,
	type CustomMessage,
	convertToLlm,
	createBranchSummaryMessage,
	createCompactionSummaryMessage,
	createCustomMessage,
	validCompactionTokenFacts,
} from "./messages.ts";
import { type ResponseMetrics, validResponseMetrics } from "./response-metrics.ts";
import { perfMark } from "./startup-perf.ts";
import type { RecordedThinkingTimings } from "./thinking-timings.ts";
import { SessionUsageTotals, type UsageCostBreakdown, type UsageTotals } from "./usage-totals.ts";
import { findLatestResponse, isSuccessfulResponse } from "./virtual-models.ts";

export const CURRENT_SESSION_VERSION = 3;

/** Optional launcher-supplied identifiers and requested settings; never inferred on resume. */
export interface SessionLaunchFacts {
	parentSessionId?: string;
	parentRunId?: string;
	agentType?: string;
	depth?: number;
	requestedModel?: string;
	requestedEffort?: string;
	/** RFC 3339 UTC timestamp supplied by the launcher. */
	launchedAt?: string;
}

export interface SessionHeader extends SessionLaunchFacts {
	type: "session";
	version?: number; // v1 sessions don't have this
	id: string;
	timestamp: string;
	cwd: string;
	parentSession?: string;
}

export interface NewSessionOptions {
	id?: string;
	parentSession?: string;
	launch?: SessionLaunchFacts;
}

/** Copy the ordered per-stage summary facts from an attribution, omitting absent lists. */
function stageFields(
	attribution?: UsageEntryAttribution,
): Pick<UsageEntryAttribution, "providerResponses" | "requestIds" | "responseIds"> {
	return {
		...(attribution?.providerResponses ? { providerResponses: attribution.providerResponses } : {}),
		...(attribution?.requestIds ? { requestIds: attribution.requestIds } : {}),
		...(attribution?.responseIds ? { responseIds: attribution.responseIds } : {}),
	};
}

function sessionLaunchFacts(launch?: SessionLaunchFacts): SessionLaunchFacts {
	const facts: SessionLaunchFacts = {};
	for (const field of [
		"parentSessionId",
		"parentRunId",
		"agentType",
		"requestedModel",
		"requestedEffort",
		"launchedAt",
	] as const) {
		const value = launch?.[field];
		if (value !== undefined) facts[field] = value;
	}
	if (launch?.depth !== undefined) facts.depth = launch.depth;
	return facts;
}

export interface SessionEntryBase {
	type: string;
	id: string;
	parentId: string | null;
	timestamp: string;
}

export interface SessionMessageEntry extends SessionEntryBase {
	type: "message";
	message: AgentMessage;
	responseMetrics?: ResponseMetrics;
	/** Thinking clocks recorded while this message streamed; absent on older and non-thinking messages. */
	thinkingTimings?: RecordedThinkingTimings;
}

export interface ThinkingLevelChangeEntry extends SessionEntryBase {
	type: "thinking_level_change";
	thinkingLevel: string;
}

export interface ModelChangeEntry extends SessionEntryBase {
	type: "model_change";
	provider: string;
	modelId: string;
}

/**
 * The working-context ceiling chosen for this session, as a change of launch state.
 *
 * It is a history policy, not a model fact: request fitting still uses the model's physical
 * `contextWindow`, while compaction thresholds and context reporting use this value. `null`
 * returns the session to the model's own working window, and the latest entry on the branch
 * wins, so a resume restores the ceiling the session recorded.
 */
export interface ContextLimitChangeEntry extends SessionEntryBase {
	type: "context_limit_change";
	context_limit: number | null;
}

export interface UsageEntry extends SessionEntryBase {
	type: "usage";
	/** Arbitrary usage category, such as "cache_warm". */
	kind: string;
	provider: string;
	model: string;
	api?: string;
	usage: Usage;
	/** Optional provider response id for wire reconciliation. */
	responseId?: string;
	/** Optional allowlisted wire response headers/status for request-id reconciliation. */
	providerResponse?: CapturedProviderResponse;
	/** Optional human-readable qualifier for usage notices. */
	note?: string;
}

export interface CompactionEntry<T = unknown> extends SessionEntryBase {
	type: "compaction";
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	/** Captured numeric context provenance, tied to this entry (not summary-model usage). */
	contextTokenFacts?: CompactionTokenFacts;
	/** Extension-specific data (e.g., ArtifactIndex, version markers for structured compaction) */
	details?: T;
	/** Provider id that generated this summary, if available */
	provider?: string;
	/** Model id that generated this summary, if available */
	model?: string;
	/** API adapter that generated this summary, if available */
	api?: string;
	/** Provider response id from the summary LLM call, if available */
	responseId?: string;
	/** Allowlisted wire response headers/status from the summary LLM call, if available */
	providerResponse?: CapturedProviderResponse;
	/** Ordered wire metadata for every summary stage request summed into usage, if available */
	providerResponses?: CapturedProviderResponse[];
	/** Ordered provider request ids for every summary stage request summed into usage, if available */
	requestIds?: string[];
	/** Ordered provider response ids for every summary stage request summed into usage, if available */
	responseIds?: string[];
	/** Usage from the LLM call(s) that generated this summary, if available */
	usage?: Usage;
	/** True if generated by an extension, undefined/false if pi-generated (backward compatible) */
	fromHook?: boolean;
	/** Wall-clock Unix ms when compaction started, if recorded. */
	startedAt?: number;
	/** Wall-clock compaction duration in ms, if recorded. */
	durationMs?: number;
	/** Complete prompt and tool state at this compaction boundary. */
	systemMessage?: SystemMessage;
}

export interface BranchSummaryEntry<T = unknown> extends SessionEntryBase {
	type: "branch_summary";
	fromId: string;
	summary: string;
	/** Extension-specific data (not sent to LLM) */
	details?: T;
	/** Provider id that generated this summary, if available */
	provider?: string;
	/** Model id that generated this summary, if available */
	model?: string;
	/** API adapter that generated this summary, if available */
	api?: string;
	/** Provider response id from the summary LLM call, if available */
	responseId?: string;
	/** Allowlisted wire response headers/status from the summary LLM call, if available */
	providerResponse?: CapturedProviderResponse;
	/** Ordered wire metadata for every summary stage request summed into usage, if available */
	providerResponses?: CapturedProviderResponse[];
	/** Ordered provider request ids for every summary stage request summed into usage, if available */
	requestIds?: string[];
	/** Ordered provider response ids for every summary stage request summed into usage, if available */
	responseIds?: string[];
	/** Usage from the LLM call that generated this summary, if available */
	usage?: Usage;
	/** True if generated by an extension, false if pi-generated */
	fromHook?: boolean;
}

export interface UsageEntryAttribution {
	provider?: string;
	model?: string;
	api?: string;
	responseId?: string;
	providerResponse?: CapturedProviderResponse;
	/** Ordered wire metadata for every summary stage request summed into usage, if available */
	providerResponses?: CapturedProviderResponse[];
	/** Ordered provider request ids for every summary stage request summed into usage, if available */
	requestIds?: string[];
	/** Ordered provider response ids for every summary stage request summed into usage, if available */
	responseIds?: string[];
}

/**
 * Custom entry for extensions to store extension-specific data in the session.
 * Use customType to identify your extension's entries.
 *
 * Purpose: Persist extension state across session reloads. On reload, extensions can
 * scan entries for their customType and reconstruct internal state.
 *
 * Does NOT participate in LLM context (ignored by buildSessionContext).
 * For injecting content into context, see CustomMessageEntry.
 */
export interface CustomEntry<T = unknown> extends SessionEntryBase {
	type: "custom";
	customType: string;
	data?: T;
}

/** Label entry for user-defined bookmarks/markers on entries. */
export interface LabelEntry extends SessionEntryBase {
	type: "label";
	targetId: string;
	label: string | undefined;
}

/** Session metadata entry (e.g., user-defined display name). */
export interface SessionInfoEntry extends SessionEntryBase {
	type: "session_info";
	name?: string;
}

/**
 * Custom message entry for extensions to inject messages into LLM context.
 * Use customType to identify your extension's entries.
 *
 * Unlike CustomEntry, this DOES participate in LLM context.
 * The content is converted to a user message in buildSessionContext().
 * Use details for extension-specific metadata (not sent to LLM).
 *
 * display controls TUI rendering:
 * - false: hidden entirely
 * - true: rendered with distinct styling (different from user messages)
 */
export interface CustomMessageEntry<T = unknown> extends SessionEntryBase {
	type: "custom_message";
	customType: string;
	content: string | (TextContent | ImageContent)[];
	details?: T;
	display: boolean;
}

/** Content that an append-only context edit may replace without changing message metadata. */
export type ContextEditableContent =
	| UserMessage["content"]
	| AssistantMessage["content"]
	| ToolResultMessage["content"]
	| CustomMessage["content"];

/** Append-only change to one earlier entry's contribution to model context. */
export interface ContextEditEntry extends SessionEntryBase {
	type: "context_edit";
	targetId: string;
	/** Null omits the target from model context. A value replaces only its content. */
	replacement: { content: ContextEditableContent } | null;
}

/** Session entry - has id/parentId for tree structure (returned by "read" methods in SessionManager) */
export type SessionEntry =
	| SessionMessageEntry
	| ThinkingLevelChangeEntry
	| ModelChangeEntry
	| ContextLimitChangeEntry
	| UsageEntry
	| CompactionEntry
	| BranchSummaryEntry
	| CustomEntry
	| CustomMessageEntry
	| ContextEditEntry
	| LabelEntry
	| SessionInfoEntry;

/** Raw file entry (includes header) */
export type FileEntry = SessionHeader | SessionEntry;

interface BranchIndexEntry {
	parent: BranchIndexEntry | undefined;
	jump: BranchIndexEntry | undefined;
	depth: number;
	compaction: { latest: CompactionEntry; count: number; firstKeptId: string } | undefined;
	codemodeCount: number;
	latestAssistant: { entry: SessionMessageEntry; ordinalBefore: number } | undefined;
}

function countValidCodemodeCalls(entry: SessionMessageEntry): number {
	if (entry.message.role !== "assistant" || !Array.isArray(entry.message.content)) return 0;
	let hasCodemode = false;
	for (const block of entry.message.content) {
		if (block.type === "toolCall" && block.name === "codemode") {
			hasCodemode = true;
			break;
		}
	}
	if (!hasCodemode) return 0;
	const calls = entry.message.content.filter((block) => block.type === "toolCall");
	const counts = new Map<string, number>();
	for (const call of calls) counts.set(call.id, (counts.get(call.id) ?? 0) + 1);
	let count = 0;
	for (const call of calls) {
		if (call.name === "codemode" && call.id && counts.get(call.id) === 1) count++;
	}
	return count;
}

/** Freeze a parsed journal row, which has no accessors, custom prototypes or cycles. */
function freezeSessionJson(value: unknown): void {
	if (value === null || typeof value !== "object") return;
	for (const child of Object.values(value)) freezeSessionJson(child);
	Object.freeze(value);
}

/**
 * Strip heavy message/tool payloads from a pre-compaction entry while preserving its tree
 * linkage (`id`, `parentId`, `type`, `timestamp`), context settings (`provider`, `model`),
 * and `custom` extension state entries.
 */
function dehydrateSessionEntry(entry: SessionEntry): SessionEntry | null {
	if (entry.type === "message") {
		const message = entry.message;
		if (message.role === "assistant") {
			if (message.content.length === 0) return null;
			return { ...entry, message: { ...message, content: [] } };
		}
		if (message.role === "user") {
			if (Array.isArray(message.content) ? message.content.length === 0 : message.content === "") return null;
			return {
				...entry,
				message: { ...message, content: Array.isArray(message.content) ? [] : "" },
			};
		}
		if (message.role === "toolResult") {
			if (message.content.length === 0 && message.details === undefined) return null;
			const { details: _details, ...rest } = message;
			return { ...entry, message: { ...rest, content: [] } };
		}
		if (message.role === "bashExecution") {
			if (message.output === "") return null;
			return { ...entry, message: { ...message, output: "" } };
		}
		return null;
	}
	if (entry.type === "custom_message") {
		const emptyContent = Array.isArray(entry.content) ? entry.content.length === 0 : entry.content === "";
		if (emptyContent && entry.details === undefined) return null;
		const { details: _details, ...rest } = entry;
		return { ...rest, content: Array.isArray(entry.content) ? [] : "" };
	}
	if (entry.type === "compaction") {
		if (entry.summary === "" && entry.details === undefined && entry.systemMessage === undefined) return null;
		const { details: _details, systemMessage: _systemMessage, ...rest } = entry;
		return { ...rest, summary: "" };
	}
	return null;
}

function invalidSessionEntry(): never {
	throw new TypeError("Serialized session entry has invalid context or usage data");
}

function validateSavedUsage(usage: Usage | undefined): void {
	if (usage == null) return;
	if (
		![usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.cost?.total].every(Number.isFinite) ||
		(usage.totalTokens !== undefined && !Number.isFinite(usage.totalTokens))
	) {
		invalidSessionEntry();
	}
}

function validateSavedContent(content: unknown, role: string, allowText: boolean): void {
	if (allowText && typeof content === "string") return;
	if (!Array.isArray(content)) invalidSessionEntry();
	for (const part of content) {
		switch (part?.type) {
			case "text":
				if (typeof part.text !== "string") invalidSessionEntry();
				break;
			case "image":
				if (role === "assistant" || role === "system") invalidSessionEntry();
				break;
			case "thinking":
				if (role !== "assistant" || typeof part.thinking !== "string") invalidSessionEntry();
				break;
			case "toolCall":
				if (
					role !== "assistant" ||
					typeof part.name !== "string" ||
					!part.arguments ||
					typeof part.arguments !== "object"
				) {
					invalidSessionEntry();
				}
				break;
			default:
				invalidSessionEntry();
		}
	}
}

function validateSavedToolList(tools: unknown): void {
	if (tools === undefined) return;
	if (
		!Array.isArray(tools) ||
		tools.some(
			(tool) =>
				!tool ||
				typeof tool !== "object" ||
				Array.isArray(tool) ||
				typeof (tool as { name?: unknown }).name !== "string",
		)
	) {
		invalidSessionEntry();
	}
}

function validateSavedSystemMessage(message: SystemMessage): void {
	validateSavedContent(message.content, "system", true);
	const { sections, toolsAdded, toolsRemoved } = message;
	if (
		sections !== undefined &&
		(!sections ||
			typeof sections !== "object" ||
			Array.isArray(sections) ||
			Object.values(sections).some((section) => section !== null && typeof section !== "string"))
	) {
		invalidSessionEntry();
	}
	validateSavedToolList(toolsAdded);
	validateSavedToolList(toolsRemoved);
}

/** Capture and validate the journal representation before accounting can see it. */
function snapshotSessionEntry(entry: SessionEntry, contextEditTargetRole?: string): SessionEntry {
	const role = entry.type === "message" ? entry.message.role : undefined;
	const saved = JSON.parse(JSON.stringify(entry)) as SessionEntry;
	if (saved?.type !== entry.type || saved.id !== entry.id || saved.parentId !== entry.parentId) invalidSessionEntry();
	if ("usage" in saved) validateSavedUsage(saved.usage);
	if (saved.type === "message") {
		const message = saved.message;
		if (!message || message.role !== role) invalidSessionEntry();
		if (message.role === "assistant" || message.role === "toolResult") {
			if (message.role === "assistant") {
				if (
					typeof message.provider !== "string" ||
					typeof message.model !== "string" ||
					(message.responseModel !== undefined && typeof message.responseModel !== "string")
				) {
					invalidSessionEntry();
				}
				// Normalize the journal copy; the source may itself be a frozen saved message.
				message.billing ??= {};
				const billing = message.billing;
				if (typeof billing !== "object" || Array.isArray(billing)) invalidSessionEntry();
				billing.responseId ??= null;
				billing.attempt ??= null;
				billing.awsRequestId ??= null;
			}
			validateSavedUsage(message.usage);
			validateSavedContent(message.content, message.role, false);
		} else if (message.role === "bashExecution") {
			if (
				typeof message.command !== "string" ||
				typeof message.output !== "string" ||
				(message.exitCode !== undefined && !Number.isFinite(message.exitCode)) ||
				(message.fullOutputPath !== undefined && typeof message.fullOutputPath !== "string")
			) {
				invalidSessionEntry();
			}
		} else if (message.role === "system") {
			validateSavedSystemMessage(message);
		} else if (message.role === "branchSummary" || message.role === "compactionSummary") {
			if (typeof message.summary !== "string") invalidSessionEntry();
		} else if (message.role === "user" || message.role === "custom") {
			validateSavedContent(message.content, message.role, true);
		} else {
			invalidSessionEntry();
		}
	} else if (saved.type === "usage") {
		if (typeof saved.provider !== "string" || typeof saved.model !== "string") invalidSessionEntry();
	} else if (saved.type === "context_edit") {
		if (entry.type !== "context_edit" || saved.targetId !== entry.targetId || !contextEditTargetRole) {
			invalidSessionEntry();
		}
		// Replacement content is estimated as part of the target message, using its role.
		if (saved.replacement !== null) validateSavedContent(saved.replacement?.content, contextEditTargetRole, true);
	} else if (saved.type === "session_info") {
		if (typeof saved.name !== "string") invalidSessionEntry();
	} else if (saved.type === "custom_message") {
		validateSavedContent(saved.content, "custom", true);
	} else if (saved.type === "compaction" || saved.type === "branch_summary") {
		if (typeof saved.summary !== "string") invalidSessionEntry();
		if (saved.type === "compaction" && saved.systemMessage !== undefined) {
			if (saved.systemMessage?.role !== "system") invalidSessionEntry();
			validateSavedSystemMessage(saved.systemMessage);
		}
	}
	return saved;
}

export type CoreActivityAppendResult = "persisted" | "memory" | "unverified" | "dropped" | "error";

export interface CoreActivityAppendDraft {
	customType: string;
	data: unknown;
	complete: (result: CoreActivityAppendResult, entry: CustomEntry | undefined, error?: unknown) => void;
}

export interface CoreActivityAppendSource {
	stage(entry: SessionEntry, source: SessionEntry): readonly CoreActivityAppendDraft[];
}

const coreActivityAppendSources = new WeakMap<SessionManager, CoreActivityAppendSource>();

export function registerCoreActivityAppendSource(
	manager: SessionManager,
	source: CoreActivityAppendSource,
): () => void {
	coreActivityAppendSources.set(manager, source);
	let registered = true;
	return () => {
		if (!registered) return;
		registered = false;
		if (coreActivityAppendSources.get(manager) === source) coreActivityAppendSources.delete(manager);
	};
}

/** Tree node for getTree() - defensive copy of session structure */
export interface SessionTreeNode {
	entry: SessionEntry;
	children: SessionTreeNode[];
	/** Resolved label for this entry, if any */
	label?: string;
	/** Timestamp of the latest label change for this entry, if any */
	labelTimestamp?: string;
}

export interface ProjectedSessionEntry {
	/** Raw append-only entry that owns this projected contribution. */
	sourceEntry: SessionEntry;
	/** Model-visible messages after context edits. Empty for state-only entries and omissions. */
	messages: AgentMessage[];
}

export interface SessionProjection {
	entries: ProjectedSessionEntry[];
	messages: AgentMessage[];
	thinkingLevel: string;
	model: { provider: string; modelId: string } | null;
	/** The session's working-context ceiling, or null to use the model's own (see {@link ContextLimitChangeEntry}). */
	contextLimit: number | null;
}

export interface SessionContext {
	messages: AgentMessage[];
	thinkingLevel: string;
	model: { provider: string; modelId: string } | null;
	/** The session's working-context ceiling, or null to use the model's own (see {@link ContextLimitChangeEntry}). */
	contextLimit: number | null;
}

export interface SessionInfo {
	path: string;
	id: string;
	/** Working directory where the session was started. Empty string for old sessions. */
	cwd: string;
	/** User-defined display name from session_info entries. */
	name?: string;
	/** Path to the parent session (if this session was forked). */
	parentSessionPath?: string;
	created: Date;
	modified: Date;
	messageCount: number;
	firstMessage: string;
	allMessagesText: string;
	/**
	 * Set when enumeration could not parse this file. The picker lists the
	 * session by file name with this reason instead of silently omitting it,
	 * and counts such rows in the header. Only aborts still yield no entry.
	 */
	unreadable?: string;
}

export type ReadonlySessionManager = Pick<
	SessionManager,
	| "getCwd"
	| "getSessionDir"
	| "getSessionId"
	| "getSessionFile"
	| "getLeafId"
	| "getLeafEntry"
	| "getEntry"
	| "getLabel"
	| "getBranch"
	| "buildContextEntries"
	| "buildSessionProjection"
	| "getHeader"
	| "getEntries"
	| "getTree"
	| "getSessionName"
	| "getRevision"
	| "getEntryCount"
	| "getUsageTotals"
	| "getUsageCostBreakdown"
	| "getLatestCacheHitRate"
	| "getCompactionCount"
>;

function createSessionId(): string {
	return uuidv7();
}

export function assertValidSessionId(id: string): void {
	if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(id)) {
		throw new Error(
			"Session id must be non-empty, contain only alphanumeric characters, '-', '_', and '.', and start and end with an alphanumeric character",
		);
	}
}

/** Generate a unique short ID (8 hex chars, collision-checked) */
function generateId(byId: { has(id: string): boolean }): string {
	for (let i = 0; i < 100; i++) {
		const id = randomUUID().slice(0, 8);
		if (!byId.has(id)) return id;
	}
	// Fallback to full UUID if somehow we have collisions
	return randomUUID();
}

/** Migrate v1 → v2: add id/parentId tree structure. Mutates in place. */
function migrateV1ToV2(entries: FileEntry[]): void {
	const ids = new Set<string>();
	let prevId: string | null = null;

	for (const entry of entries) {
		if (entry.type === "session") {
			entry.version = 2;
			continue;
		}

		entry.id = generateId(ids);
		entry.parentId = prevId;
		prevId = entry.id;

		// Convert firstKeptEntryIndex to firstKeptEntryId for compaction
		if (entry.type === "compaction") {
			const comp = entry as CompactionEntry & { firstKeptEntryIndex?: number };
			if (typeof comp.firstKeptEntryIndex === "number") {
				const targetEntry = entries[comp.firstKeptEntryIndex];
				if (targetEntry && targetEntry.type !== "session") {
					comp.firstKeptEntryId = targetEntry.id;
				}
				delete comp.firstKeptEntryIndex;
			}
		}
	}
}

/** Migrate v2 → v3: rename hookMessage role to custom. Mutates in place. */
function migrateV2ToV3(entries: FileEntry[]): void {
	for (const entry of entries) {
		if (entry.type === "session") {
			entry.version = 3;
			continue;
		}

		// Update message entries with hookMessage role
		if (entry.type === "message") {
			const msgEntry = entry as SessionMessageEntry;
			if (msgEntry.message && (msgEntry.message as { role: string }).role === "hookMessage") {
				(msgEntry.message as { role: string }).role = "custom";
			}
		}
	}
}

/**
 * Run all necessary migrations to bring entries to current version.
 * Mutates entries in place. Returns true if any migration was applied.
 */
function migrateToCurrentVersion(entries: FileEntry[]): boolean {
	const header = entries.find((e) => e.type === "session") as SessionHeader | undefined;
	const version = header?.version ?? 1;

	if (version >= CURRENT_SESSION_VERSION) return false;

	if (version < 2) migrateV1ToV2(entries);
	if (version < 3) migrateV2ToV3(entries);

	return true;
}

/** Exported for testing */
export function migrateSessionEntries(entries: FileEntry[]): void {
	migrateToCurrentVersion(entries);
}

/** Exported for compaction.test.ts */
export function parseSessionEntries(content: string): FileEntry[] {
	const entries: FileEntry[] = [];
	const lines = content.trim().split("\n");

	for (const line of lines) {
		if (!line.trim()) continue;
		try {
			const entry = JSON.parse(line) as FileEntry;
			entries.push(entry);
		} catch {
			// Skip malformed lines
		}
	}

	return entries;
}

export function getLatestCompactionEntry(entries: SessionEntry[]): CompactionEntry | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i].type === "compaction") {
			return entries[i] as CompactionEntry;
		}
	}
	return null;
}

function buildEntryIndex(entries: SessionEntry[], byId?: Map<string, SessionEntry>): Map<string, SessionEntry> {
	if (byId) return byId;
	const index = new Map<string, SessionEntry>();
	for (const entry of entries) {
		index.set(entry.id, entry);
	}
	return index;
}

function buildSessionPath(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionEntry[] {
	const index = buildEntryIndex(entries, byId);
	let leaf: SessionEntry | undefined;
	if (leafId === null) {
		return [];
	}
	if (leafId) {
		leaf = index.get(leafId);
	}
	leaf ??= entries[entries.length - 1];
	if (!leaf) {
		return [];
	}

	const path: SessionEntry[] = [];
	let current: SessionEntry | undefined = leaf;
	while (current) {
		path.push(current);
		current = current.parentId ? index.get(current.parentId) : undefined;
	}
	path.reverse();
	return path;
}

function getSessionContextSettings(
	path: SessionEntry[],
): Pick<SessionContext, "thinkingLevel" | "model" | "contextLimit"> {
	let thinkingLevel = "off";
	let model: { provider: string; modelId: string } | null = null;
	let contextLimit: number | null = null;

	for (const entry of path) {
		if (entry.type === "thinking_level_change") {
			thinkingLevel = entry.thinkingLevel;
		} else if (entry.type === "model_change") {
			model = { provider: entry.provider, modelId: entry.modelId };
		} else if (entry.type === "context_limit_change") {
			contextLimit = entry.context_limit;
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			model = { provider: entry.message.provider, modelId: entry.message.model };
		}
	}

	return { thinkingLevel, model, contextLimit };
}

/**
 * Project one selected session entry into LLM/runtime messages.
 * Plain custom entries are display/state entries and do not participate in context.
 */
export function sessionEntryToContextMessages(entry: SessionEntry): AgentMessage[] {
	if (entry.type === "message") {
		const message = entry.message;
		// Session files are parsed without validation; old versions, forks, or
		// hand-edited files can contain messages with null/missing content.
		if (message.role === "system" && message.content == null) return [{ ...message, content: "" }];
		if (
			(message.role === "user" || message.role === "assistant" || message.role === "toolResult") &&
			message.content == null
		) {
			return [{ ...message, content: [] }];
		}
		return [message];
	}
	if (entry.type === "custom_message") {
		return [
			createCustomMessage(entry.customType, entry.content ?? [], entry.display, entry.details, entry.timestamp),
		];
	}
	if (entry.type === "branch_summary" && entry.summary) {
		return [createBranchSummaryMessage(entry.summary, entry.fromId, entry.timestamp)];
	}
	if (entry.type === "compaction") {
		const summary = createCompactionSummaryMessage(
			entry.summary,
			entry.tokensBefore,
			entry.timestamp,
			entry.contextTokenFacts,
			{ startedAt: entry.startedAt, durationMs: entry.durationMs },
		);
		return entry.systemMessage ? [entry.systemMessage, summary] : [summary];
	}
	return [];
}

/**
 * Build the active, compaction-aware session entry list.
 *
 * This follows the current leaf path. If the path contains compaction entries,
 * the latest compaction is represented by the compaction entry itself, followed
 * by the kept entries starting at firstKeptEntryId and all entries after the
 * compaction entry. Older summarized entries are omitted.
 */
export function buildContextEntries(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionEntry[] {
	const path = buildSessionPath(entries, leafId, byId);
	return contextEntriesFromPath(path, getLatestCompactionEntry(path));
}

function contextEntriesFromPath(path: SessionEntry[], compaction: CompactionEntry | null): SessionEntry[] {
	if (!compaction) {
		return path;
	}

	const compactionIdx = path.findIndex((entry) => entry.id === compaction.id);
	if (compactionIdx < 0) {
		return path;
	}

	const contextEntries: SessionEntry[] = [compaction];
	let foundFirstKept = false;
	for (let i = 0; i < compactionIdx; i++) {
		const entry = path[i];
		if (entry.id === compaction.firstKeptEntryId) {
			foundFirstKept = true;
		}
		if (foundFirstKept && !(entry.type === "message" && entry.message.role === "system")) {
			contextEntries.push(entry);
		}
	}
	for (let i = compactionIdx + 1; i < path.length; i++) {
		contextEntries.push(path[i]);
	}
	return contextEntries;
}

/**
 * Build the session context from entries using tree traversal.
 * If leafId is provided, walks from that entry to root.
 * Handles compaction and branch summaries along the path.
 */
/** Project one entry into model-visible messages, applying its latest context edit if any. */
export function projectContextEntry(entry: SessionEntry, edit: ContextEditEntry | undefined): AgentMessage[] {
	const messages = sessionEntryToContextMessages(entry);
	if (!edit) return messages;
	const replacement = edit.replacement;
	if (replacement === null) return [];

	return messages.map((message) => {
		if (
			message.role !== "user" &&
			message.role !== "assistant" &&
			message.role !== "toolResult" &&
			message.role !== "custom"
		) {
			return message;
		}
		const content =
			(message.role === "assistant" || message.role === "toolResult") && typeof replacement.content === "string"
				? [{ type: "text" as const, text: replacement.content }]
				: replacement.content;
		return { ...message, content } as AgentMessage;
	});
}

/** Build provenance-preserving, compaction-aware model context. */
export function buildSessionProjection(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionProjection {
	const path = buildSessionPath(entries, leafId, byId);
	const { thinkingLevel, model, contextLimit } = getSessionContextSettings(path);
	const projected = projectSessionEntries(contextEntriesFromPath(path, getLatestCompactionEntry(path)));
	return { ...projected, thinkingLevel, model, contextLimit };
}

function projectSessionEntries(contextEntries: SessionEntry[]): Pick<SessionProjection, "entries" | "messages"> {
	const edits = new Map<string, ContextEditEntry>();
	for (const entry of contextEntries) {
		if (entry.type === "context_edit") edits.set(entry.targetId, entry);
	}
	const projectedEntries = contextEntries.map(
		(sourceEntry, index): ProjectedSessionEntry => ({
			sourceEntry,
			// buildContextEntries() may retain an older compaction entry because its
			// raw ID lies inside the newest retained range. Only the newest compaction
			// at index zero contributes a checkpoint and summary.
			messages:
				sourceEntry.type === "compaction" && index > 0
					? []
					: projectContextEntry(sourceEntry, edits.get(sourceEntry.id)),
		}),
	);
	return {
		entries: projectedEntries,
		messages: projectedEntries.flatMap((entry) => entry.messages),
	};
}

/** Build the finalized model context from the canonical session projection. */
export function buildSessionContext(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionContext {
	const { messages, thinkingLevel, model, contextLimit } = buildSessionProjection(entries, leafId, byId);
	return { messages, thinkingLevel, model, contextLimit };
}

/**
 * Compute the default session directory for a cwd.
 * Encodes cwd into a safe directory name under ~/.pi/agent/sessions/.
 */
function getDefaultSessionDirPath(cwd: string, agentDir: string = getDefaultAgentDir()): string {
	const resolvedCwd = resolvePath(cwd);
	const resolvedAgentDir = resolvePath(agentDir);
	const safePath = `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	return join(resolvedAgentDir, "sessions", safePath);
}

export function getDefaultSessionDir(cwd: string, agentDir: string = getDefaultAgentDir()): string {
	const sessionDir = getDefaultSessionDirPath(cwd, agentDir);
	if (!existsSync(sessionDir)) {
		mkdirSync(sessionDir, { recursive: true });
	}
	return sessionDir;
}

// A failed metadata-tail separator leaves an unknown inode unsafe for any manager,
// including preloaded writers and hardlink aliases. Keep constant-memory recovery
// enabled for the rest of this process; blank JSONL lines are ignored on replay.
let separateJournalAppends = false;

const SESSION_READ_BUFFER_SIZE = 1024 * 1024;
const SESSION_HEADER_READ_BUFFER_SIZE = 4096;
/** Bound synchronous header discovery while allowing large cwd and custom metadata fields. */
const MAX_SESSION_HEADER_SCAN_BYTES = 1024 * 1024;

class SessionHeaderScanLimitError extends Error {
	constructor(filePath: string) {
		super(`Session header exceeds ${MAX_SESSION_HEADER_SCAN_BYTES}-byte scan limit: ${filePath}`);
		this.name = "SessionHeaderScanLimitError";
	}
}

function parseSessionEntryLine(line: string): FileEntry | null {
	if (!line.trim()) return null;
	try {
		return JSON.parse(line) as FileEntry;
	} catch {
		// Skip malformed lines
		return null;
	}
}

/** Exported for testing */
export function loadEntriesFromFile(filePath: string): FileEntry[] {
	const resolvedFilePath = normalizePath(filePath);
	if (!existsSync(resolvedFilePath)) return [];

	const entries: FileEntry[] = [];
	let pending = "";
	const fd = openSync(resolvedFilePath, "r");
	try {
		const decoder = new StringDecoder("utf8");
		const buffer = Buffer.allocUnsafe(SESSION_READ_BUFFER_SIZE);

		while (true) {
			const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
			if (bytesRead === 0) break;

			const text = decoder.write(buffer.subarray(0, bytesRead));
			// Only the new text is scanned, so a line longer than the read buffer is not rescanned per read.
			let lineStart = 0;
			let newlineIndex = text.indexOf("\n", lineStart);
			while (newlineIndex !== -1) {
				const entry = parseSessionEntryLine(pending + text.slice(lineStart, newlineIndex));
				if (entry) entries.push(entry);
				pending = "";
				lineStart = newlineIndex + 1;
				newlineIndex = text.indexOf("\n", lineStart);
			}
			pending += text.slice(lineStart);
		}

		pending += decoder.end();
		const finalEntry = parseSessionEntryLine(pending);
		if (finalEntry) entries.push(finalEntry);
	} finally {
		closeSync(fd);
	}

	// Validate session header before repairing the file.
	if (entries.length === 0) return entries;
	const header = entries[0];
	if (header.type !== "session" || typeof (header as { id?: unknown }).id !== "string") {
		return [];
	}

	if (pending) appendFileSync(resolvedFilePath, "\n");
	return entries;
}

/**
 * Inspect a physical line while searching for the first parsed session entry.
 * Blank and malformed lines are skipped to match loadEntriesFromFile().
 * Returns undefined to keep scanning, null for a parsed non-header entry, or the header.
 */
function parseSessionHeaderCandidate(line: string): SessionHeader | null | undefined {
	if (!line.trim()) return undefined;
	const entry = parseSessionEntryLine(line);
	if (!entry) return undefined;
	if (entry.type !== "session" || typeof (entry as { id?: unknown }).id !== "string") return null;
	return entry;
}

function readSessionHeader(filePath: string): SessionHeader | null {
	const fd = openSync(filePath, "r");
	try {
		const decoder = new StringDecoder("utf8");
		const buffer = Buffer.allocUnsafe(SESSION_HEADER_READ_BUFFER_SIZE);
		const lineChunks: string[] = [];
		let scannedBytes = 0;

		while (scannedBytes < MAX_SESSION_HEADER_SCAN_BYTES) {
			const readLength = Math.min(buffer.length, MAX_SESSION_HEADER_SCAN_BYTES - scannedBytes);
			const bytesRead = readSync(fd, buffer, 0, readLength, null);
			if (bytesRead === 0) {
				lineChunks.push(decoder.end());
				return parseSessionHeaderCandidate(lineChunks.join("")) ?? null;
			}
			scannedBytes += bytesRead;

			const chunk = decoder.write(buffer.subarray(0, bytesRead));
			let lineStart = 0;
			let newlineIndex = chunk.indexOf("\n", lineStart);
			while (newlineIndex !== -1) {
				lineChunks.push(chunk.slice(lineStart, newlineIndex));
				const header = parseSessionHeaderCandidate(lineChunks.join(""));
				if (header !== undefined) return header;
				lineChunks.length = 0;
				lineStart = newlineIndex + 1;
				newlineIndex = chunk.indexOf("\n", lineStart);
			}
			lineChunks.push(chunk.slice(lineStart));
		}

		// Probe for EOF so a final header without a newline is allowed when it ends
		// exactly at the scan limit. Any additional byte exceeds the bounded scan.
		const probe = Buffer.allocUnsafe(1);
		if (readSync(fd, probe, 0, probe.length, null) === 0) {
			lineChunks.push(decoder.end());
			return parseSessionHeaderCandidate(lineChunks.join("")) ?? null;
		}
		throw new SessionHeaderScanLimitError(filePath);
	} finally {
		closeSync(fd);
	}
}

function readSessionHeaderForDiscovery(filePath: string): SessionHeader | null {
	try {
		return readSessionHeader(filePath);
	} catch {
		// Discovery is best-effort: unreadable or oversized files are not sessions,
		// and one corrupt file must not prevent other sessions from being found.
		return null;
	}
}

function getSessionHeaderCwd(header: SessionHeader): string | undefined {
	const cwd = (header as { cwd?: unknown }).cwd;
	return typeof cwd === "string" ? cwd : undefined;
}

function sessionCwdMatches(cwd: string | undefined, resolvedCwd: string): boolean {
	return cwd !== undefined && cwd !== "" && pathsEqual(resolvePath(cwd), resolvedCwd);
}

/**
 * Sidecars written beside a session carry the `.jsonl` suffix too, so a bare
 * suffix test lists them as sessions: the recap extension appends
 * `<session>.recap-usage.jsonl`, whose rows are usage receipts, not entries.
 * Discovery skips those by their literal token rather than by a canonical
 * session-file pattern, so any other name stays listable. A new sidecar suffix
 * must be added to this list, or it is enumerated as a session.
 */
const SESSION_SIDECAR_NAME_TOKENS = [".recap-usage"];

/** Whether a directory entry is a session file that discovery may enumerate. */
function isDiscoverableSessionFileName(fileName: string): boolean {
	if (!fileName.endsWith(".jsonl")) return false;
	return !SESSION_SIDECAR_NAME_TOKENS.some((token) => fileName.includes(token));
}

/** Exported for testing */
export function findMostRecentSession(sessionDir: string, cwd?: string): string | null {
	const resolvedSessionDir = normalizePath(sessionDir);
	const resolvedCwd = cwd ? resolvePath(cwd) : undefined;
	try {
		const files = readdirSync(resolvedSessionDir)
			.filter(isDiscoverableSessionFileName)
			.map((file) => join(resolvedSessionDir, file))
			.map((path) => ({ path, mtime: statSync(path).mtimeMs }))
			.sort((a, b) => b.mtime - a.mtime);

		for (const { path } of files) {
			const header = readSessionHeaderForDiscovery(path);
			if (header && (!resolvedCwd || sessionCwdMatches(getSessionHeaderCwd(header), resolvedCwd))) return path;
		}
		return null;
	} catch {
		// Directory access and stat races make recent-session discovery unavailable.
		return null;
	}
}

function isMessageWithContent(message: AgentMessage): message is Message {
	return typeof (message as Message).role === "string" && "content" in message;
}

function extractTextContent(message: Message): string {
	const content = message.content;
	if (typeof content === "string") {
		return content;
	}
	return content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join(" ");
}

function getMessageActivityTime(entry: SessionMessageEntry): number | undefined {
	const message = entry.message;
	if (!isMessageWithContent(message)) return undefined;
	if (message.role !== "user" && message.role !== "assistant") return undefined;

	const msgTimestamp = (message as { timestamp?: number }).timestamp;
	if (typeof msgTimestamp === "number") {
		return msgTimestamp;
	}

	const t = new Date(entry.timestamp).getTime();
	return Number.isNaN(t) ? undefined : t;
}

/**
 * Bounded prefix scan for session enumeration (the /resume picker).
 *
 * The picker renders only id, name (or first user message), cwd,
 * messageCount, and modified age, and searches id/name/cwd plus a text
 * snippet. A full streaming parse per file hangs the picker on multi-MB
 * transcripts, so enumeration reads at most this many leading bytes.
 * Small files (the common case) fit entirely and parse exactly as before.
 */
export const SESSION_LIST_PREFIX_SCAN_BYTES = 64 * 1024;
/**
 * The first user message names a /resume row, and the prefix window alone is
 * not enough to decide it: a session that opens with one huge message has its
 * first user message past the prefix. Enumeration therefore reads forward in
 * prefix-sized windows until a user message appears, at most this many bytes
 * past the prefix and never into the tail window. The bound is what keeps the
 * picker from parsing a multi-MB transcript; a first message (or one line)
 * larger than it leaves the row saying the preview is unavailable rather than
 * claiming the session holds no messages.
 */
export const SESSION_LIST_FIRST_MESSAGE_SCAN_BYTES = 1024 * 1024;
/** Row label for a session whose first user message sits beyond the bounded scan. */
export const SESSION_FIRST_MESSAGE_UNAVAILABLE = "(message preview unavailable)";
/**
 * Bounded tail scan companion to the prefix scan. Renames append
 * session_info entries at the end of the file, so the latest display name
 * (and the freshest activity timestamps) are recovered from up to this many
 * trailing bytes. Fields with entries in the unscanned middle of a huge file
 * degrade: messageCount is a floor and the search snippet covers the prefix.
 */
export const SESSION_LIST_TAIL_SCAN_BYTES = 64 * 1024;

interface SessionInfoScan {
	header: SessionHeader | null;
	invalidHeader: boolean;
	messageCount: number;
	firstMessage: string;
	/** True when the bounded scan ran out of budget before finding a user message. */
	firstMessageUnresolved: boolean;
	texts: string[];
	name: string | undefined;
	/** True once any session_info entry is seen; distinguishes a clear from absence. */
	sawName: boolean;
	lastActivityTime: number | undefined;
}

function newSessionInfoScan(): SessionInfoScan {
	return {
		header: null,
		invalidHeader: false,
		messageCount: 0,
		firstMessage: "",
		firstMessageUnresolved: false,
		texts: [],
		name: undefined,
		sawName: false,
		lastActivityTime: undefined,
	};
}

/** What a scanned region contributes to the row beyond its header and count. */
interface SessionScanCollect {
	/** Collect searchable text; only the prefix feeds the picker's snippet. */
	texts: boolean;
	/** Capture the first user message, which names the row. */
	firstMessage: boolean;
}

function accumulateScannedEntry(scan: SessionInfoScan, entry: FileEntry, collect: SessionScanCollect): void {
	if (!scan.header) {
		if (entry.type !== "session") {
			scan.invalidHeader = true;
			return;
		}
		scan.header = entry;
		return;
	}

	// Extract session name (use latest, including explicit clears)
	if (entry.type === "session_info") {
		scan.sawName = true;
		scan.name = entry.name?.trim() || undefined;
	}

	if (entry.type !== "message") return;
	scan.messageCount++;

	const activityTime = getMessageActivityTime(entry);
	if (typeof activityTime === "number") {
		scan.lastActivityTime = Math.max(scan.lastActivityTime ?? 0, activityTime);
	}

	if (!collect.texts && !collect.firstMessage) return;
	const message = entry.message;
	if (!isMessageWithContent(message)) return;
	if (message.role !== "user" && message.role !== "assistant") return;

	const textContent = extractTextContent(message);
	if (!textContent) return;

	if (collect.texts) scan.texts.push(textContent);
	if (collect.firstMessage && !scan.firstMessage && message.role === "user") {
		scan.firstMessage = textContent;
	}
}

function scanSessionLines(lines: string[], scan: SessionInfoScan, collect: SessionScanCollect): void {
	for (const line of lines) {
		if (scan.invalidHeader) return;
		const entry = parseSessionEntryLine(line);
		if (!entry) continue;
		accumulateScannedEntry(scan, entry, collect);
	}
}

const SESSION_INFO_MARKER = Buffer.from('"session_info"');
const SESSION_LIST_GAP_NAME_SCAN_BYTES = 2 * 1024 * 1024;
const SESSION_INFO_CACHE_MAX_ENTRIES = 2000;
const sessionInfoCache = new Map<string, { mtimeMs: number; size: number; info: SessionInfo }>();

/** Read exactly [start, start + length) asynchronously so libuv parallelizes I/O and the UI event loop stays responsive. */
async function readSessionByteBufferAsync(fh: FileHandle, start: number, length: number): Promise<Buffer> {
	if (length <= 0) return Buffer.alloc(0);
	const buffer = Buffer.allocUnsafe(length);
	let offset = 0;
	while (offset < length) {
		const { bytesRead } = await fh.read(buffer, offset, length - offset, start + offset);
		if (bytesRead === 0) break;
		offset += bytesRead;
	}
	return buffer.subarray(0, offset);
}

async function readSessionByteRangeAsync(fh: FileHandle, start: number, length: number): Promise<string> {
	const buf = await readSessionByteBufferAsync(fh, start, length);
	return buf.length === 0 ? "" : buf.toString("utf8");
}

/**
 * Read the gap between the prefix and the tail window while the row still has
 * no first user message: a session that opens with one message larger than the
 * prefix has its first user message past it, and the row must not call that
 * session empty. The gap starts where the prefix's last complete line ended,
 * never at the scan cap, which sits inside a line the prefix dropped; it ends
 * after the first newline at or past the tail's start, so the line the tail
 * drops as partial is read here instead of by neither scan. Windows are
 * prefix-sized, the scan stops at the first user message, and
 * SESSION_LIST_FIRST_MESSAGE_SCAN_BYTES bounds the bytes read; a partial line
 * is carried into the next window. Budget spent with the gap still unread
 * marks the scan inconclusive, which the row reports instead of asserting
 * there are no messages.
 */
async function scanFirstUserMessage(
	fh: FileHandle,
	scan: SessionInfoScan,
	start: number,
	end: number,
	signal?: AbortSignal,
): Promise<void> {
	let offset = start;
	let carry = "";
	while (offset < end) {
		signal?.throwIfAborted();
		const budget = SESSION_LIST_FIRST_MESSAGE_SCAN_BYTES - (offset - start);
		if (budget <= 0) {
			scan.firstMessageUnresolved = true;
			return;
		}
		const length = Math.min(end - offset, SESSION_LIST_PREFIX_SCAN_BYTES, budget);
		const chunk = carry + (await readSessionByteRangeAsync(fh, offset, length));
		offset += length;
		const lastNewline = chunk.lastIndexOf("\n");
		const complete = lastNewline === -1 ? "" : chunk.slice(0, lastNewline + 1);
		carry = chunk.slice(lastNewline + 1);
		scanSessionLines(complete.split("\n"), scan, { texts: false, firstMessage: true });
		if (scan.firstMessage) return;
	}
}

/**
 * Recover the latest session name from a bounded window of the gap between
 * prefix and tail. Uses async reads and raw Buffer marker checks so large
 * transcripts without renames never stall the event loop or allocate strings.
 */
async function scanGapLatestName(
	fh: FileHandle,
	scan: SessionInfoScan,
	start: number,
	end: number,
	signal?: AbortSignal,
): Promise<void> {
	if (end <= start) return;
	// Scan backward from the tail up to half the budget (latest renames), then
	// if the gap is larger than the budget, scan forward from just past the
	// prefix for early auto-names.
	const totalGap = end - start;
	const backBudget = totalGap <= SESSION_LIST_GAP_NAME_SCAN_BYTES ? totalGap : SESSION_LIST_GAP_NAME_SCAN_BYTES >> 1;
	const backStop = Math.max(start, end - backBudget);

	let windowEnd = end;
	let carry = "";
	while (windowEnd > backStop) {
		signal?.throwIfAborted();
		const windowStart = Math.max(backStop, windowEnd - SESSION_LIST_PREFIX_SCAN_BYTES);
		const buf = await readSessionByteBufferAsync(fh, windowStart, windowEnd - windowStart);
		if (carry.length === 0 && !buf.includes(SESSION_INFO_MARKER)) {
			// Preserve only the partial leading line if we need to join with an earlier window;
			// if the buffer has no marker and no carry, no session_info starts inside this chunk.
			const firstNl = buf.indexOf(0x0a);
			carry =
				windowStart > backStop && firstNl > 0 && firstNl < 4096 ? buf.subarray(0, firstNl).toString("utf8") : "";
			windowEnd = windowStart;
			continue;
		}
		const text = buf.toString("utf8") + carry;
		const lines = text.split("\n");
		carry = windowStart > backStop ? (lines.shift() ?? "") : "";
		for (let i = lines.length - 1; i >= 0; i--) {
			const line = lines[i];
			if (!line.includes('"session_info"')) continue;
			try {
				const entry = JSON.parse(line) as FileEntry;
				if (entry.type !== "session_info") continue;
				scan.sawName = true;
				scan.name = entry.name?.trim() || undefined;
				return;
			} catch {}
		}
		windowEnd = windowStart;
	}

	// If the gap exceeded the budget and we didn't find a name near the tail,
	// check the first half-budget immediately after the prefix (early auto-name).
	if (backStop > start) {
		const forwardEnd = Math.min(backStop, start + (SESSION_LIST_GAP_NAME_SCAN_BYTES - backBudget));
		let offset = start;
		let fwdCarry = "";
		let latestName: string | undefined;
		let sawName = false;
		while (offset < forwardEnd) {
			signal?.throwIfAborted();
			const length = Math.min(forwardEnd - offset, SESSION_LIST_PREFIX_SCAN_BYTES);
			const buf = await readSessionByteBufferAsync(fh, offset, length);
			offset += length;
			if (fwdCarry.length === 0 && !buf.includes(SESSION_INFO_MARKER)) {
				const lastNl = buf.lastIndexOf(0x0a);
				fwdCarry = lastNl !== -1 && buf.length - lastNl - 1 < 4096 ? buf.subarray(lastNl + 1).toString("utf8") : "";
				continue;
			}
			const chunk = fwdCarry + buf.toString("utf8");
			const lastNl = chunk.lastIndexOf("\n");
			const complete = lastNl === -1 ? "" : chunk.slice(0, lastNl + 1);
			fwdCarry = chunk.slice(lastNl + 1);
			for (const line of complete.split("\n")) {
				if (!line.includes('"session_info"')) continue;
				try {
					const entry = JSON.parse(line) as FileEntry;
					if (entry.type !== "session_info") continue;
					sawName = true;
					latestName = entry.name?.trim() || undefined;
				} catch {}
			}
		}
		if (sawName) {
			scan.sawName = true;
			scan.name = latestName;
		}
	}
}

/**
 * A session file enumeration could not parse stays visible: the picker lists
 * it by file name with the failure reason instead of silently omitting it.
 * Unknown cwd degrades to "" so cwd-scoped listing keeps the row (the filter
 * below exempts unreadable entries); the header counts such rows.
 */
function unreadableSessionInfo(filePath: string, reason: string, stats?: Stats): SessionInfo {
	const name = basename(filePath, ".jsonl");
	const now = new Date();
	return {
		path: filePath,
		id: name,
		cwd: "",
		name,
		created: stats?.birthtime ?? stats?.mtime ?? now,
		modified: stats?.mtime ?? now,
		messageCount: 0,
		firstMessage: "(unreadable session file)",
		allMessagesText: `${name} ${reason}`,
		unreadable: reason,
	};
}

async function buildSessionInfo(
	filePath: string,
	signal?: AbortSignal,
	fileStats?: Stats,
): Promise<SessionInfo | null> {
	try {
		signal?.throwIfAborted();
		const stats = fileStats ?? (await stat(filePath));
		const cached = sessionInfoCache.get(filePath);
		if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
			return cached.info;
		}
		const scan = newSessionInfoScan();

		const fh = await open(filePath, "r");
		try {
			const prefixLength = Math.min(stats.size, SESSION_LIST_PREFIX_SCAN_BYTES);
			let prefix = await readSessionByteRangeAsync(fh, 0, prefixLength);
			if (stats.size > prefixLength) {
				// Drop the trailing partial line; it continues past the scan cap.
				const lastNewline = prefix.lastIndexOf("\n");
				if (lastNewline === -1) prefix = "";
				else prefix = prefix.slice(0, lastNewline + 1);
			}
			// Where the kept prefix ends, in bytes: the slice above ends on a newline,
			// so the boundary replacement character is dropped and this is byte-exact.
			// The gap scan resumes here, not at the cap, which lies inside the dropped
			// line -- reading from there would start mid-line and lose that line.
			const keptBytes = Buffer.byteLength(prefix, "utf8");
			scanSessionLines(prefix.split("\n"), scan, { texts: true, firstMessage: true });
			if (scan.invalidHeader) return unreadableSessionInfo(filePath, "does not start with a session header", stats);

			if (stats.size > prefixLength) {
				// Renames land at the end of the file: recover the latest display
				// name and freshest activity from a bounded tail. The tail starts
				// after the prefix so the middle gap is never double-counted.
				const tailLength = Math.min(stats.size - prefixLength, SESSION_LIST_TAIL_SCAN_BYTES);
				const tailStart = stats.size - tailLength;
				let tail = await readSessionByteRangeAsync(fh, tailStart, tailLength);
				const firstNewline = tail.indexOf("\n");
				// The gap ends after the line that crosses tailStart: the tail drops it as
				// a partial line, so a gap ending at tailStart would leave that line read by
				// neither scan. Ending on its newline keeps the prefix's, the gap's and the
				// tail's entries disjoint.
				const gapEnd = firstNewline === -1 ? tailStart : tailStart + firstNewline + 1;
				if (!scan.firstMessage) await scanFirstUserMessage(fh, scan, keptBytes, gapEnd, signal);
				if (firstNewline !== -1) tail = tail.slice(firstNewline + 1);
				const tailScan = newSessionInfoScan();
				// Tail entries belong to the prefix's session; adopting its header
				// keeps the header check in the accumulator from rejecting them.
				tailScan.header = scan.header;
				scanSessionLines(tail.split("\n"), tailScan, { texts: false, firstMessage: true });
				// A tail rename (or explicit clear) wins; no tail entry keeps
				// the prefix name.
				if (tailScan.sawName) scan.name = tailScan.name;
				// A rename in the middle gap is later than any prefix name and
				// earlier than any tail name; recover it only when the tail saw
				// no rename of its own.
				else await scanGapLatestName(fh, scan, keptBytes, gapEnd, signal);
				// The first user message may live only in the tail window (a file
				// barely larger than the prefix keeps its body there).
				if (!scan.firstMessage && tailScan.firstMessage) scan.firstMessage = tailScan.firstMessage;
				scan.messageCount += tailScan.messageCount;
				if (typeof tailScan.lastActivityTime === "number") {
					scan.lastActivityTime = Math.max(scan.lastActivityTime ?? 0, tailScan.lastActivityTime);
				}
			}
		} finally {
			await fh.close();
		}
		signal?.throwIfAborted();

		const header = scan.header;
		if (!header)
			return unreadableSessionInfo(
				filePath,
				stats.size === 0 ? "empty session file" : "no session header found",
				stats,
			);

		const cwd = typeof header.cwd === "string" ? header.cwd : "";
		const parentSessionPath = header.parentSession;
		const headerTime = typeof header.timestamp === "string" ? new Date(header.timestamp).getTime() : NaN;
		const modified =
			typeof scan.lastActivityTime === "number" && scan.lastActivityTime > 0
				? new Date(scan.lastActivityTime)
				: !Number.isNaN(headerTime)
					? new Date(headerTime)
					: stats.mtime;

		const info: SessionInfo = {
			path: filePath,
			id: header.id,
			cwd,
			name: scan.name,
			parentSessionPath,
			created: new Date(header.timestamp),
			modified,
			messageCount: scan.messageCount,
			// Emptiness follows the count, not the missing preview text: a session whose
			// user message carries no text, or that holds only assistant replies, has
			// messages and no preview to show.
			firstMessage: scan.firstMessage
				? scan.firstMessage
				: scan.firstMessageUnresolved || scan.messageCount > 0
					? SESSION_FIRST_MESSAGE_UNAVAILABLE
					: "(no messages)",
			allMessagesText: scan.texts.join(" "),
		};
		if (sessionInfoCache.size >= SESSION_INFO_CACHE_MAX_ENTRIES) {
			const oldestKey = sessionInfoCache.keys().next().value;
			if (oldestKey !== undefined) sessionInfoCache.delete(oldestKey);
		}
		sessionInfoCache.set(filePath, { mtimeMs: stats.mtimeMs, size: stats.size, info });
		return info;
	} catch (err) {
		signal?.throwIfAborted();
		const detail = err instanceof Error ? err.message : String(err);
		return unreadableSessionInfo(filePath, `cannot enumerate session file: ${detail}`);
	}
}

export type SessionListProgress = (
	loaded: number,
	total: number,
	/** Sessions loaded so far, sorted by activity. Present on periodic updates. */
	partialSessions?: readonly SessionInfo[],
) => void;

const MAX_CONCURRENT_SESSION_INFO_LOADS = 10;
const MAX_CONCURRENT_SESSION_DISCOVERY_LOADS = 64;
const CURRENT_SESSION_LIST_PUBLISH_INTERVAL = 10;
const ALL_SESSION_LIST_PUBLISH_INTERVAL = 100;

interface SessionFileCandidate {
	path: string;
	stats?: Stats;
}

async function mapWithConcurrency<T, R>(
	items: T[],
	limit: number,
	map: (item: T, index: number) => Promise<R>,
	signal?: AbortSignal,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let nextIndex = 0;
	const worker = async (): Promise<void> => {
		while (nextIndex < items.length) {
			signal?.throwIfAborted();
			const index = nextIndex++;
			results[index] = await map(items[index]!, index);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
	return results;
}

function sortSessionInfos(sessions: SessionInfo[]): SessionInfo[] {
	return sessions.sort((a, b) => b.modified.getTime() - a.modified.getTime());
}

function buildSessionInfosWithConcurrency(
	files: SessionFileCandidate[],
	onLoaded: (info: SessionInfo | null, index: number) => void,
	signal?: AbortSignal,
): Promise<(SessionInfo | null)[]> {
	return mapWithConcurrency(
		files,
		MAX_CONCURRENT_SESSION_INFO_LOADS,
		async (file, index) => {
			const info = await buildSessionInfo(file.path, signal, file.stats);
			onLoaded(info, index);
			return info;
		},
		signal,
	);
}

async function listSessionsFromDir(
	dir: string,
	onProgress?: SessionListProgress,
	signal?: AbortSignal,
): Promise<SessionInfo[]> {
	signal?.throwIfAborted();
	if (!existsSync(dir)) return [];

	try {
		const dirEntries = await readdir(dir);
		const files = dirEntries
			.filter(isDiscoverableSessionFileName)
			.sort((a, b) => b.localeCompare(a))
			.map((file) => ({ path: join(dir, file) }));
		const total = files.length;
		const partialSessions: SessionInfo[] = [];
		let loaded = 0;
		const results = await buildSessionInfosWithConcurrency(
			files,
			(info) => {
				loaded++;
				if (info) partialSessions.push(info);
				const publishPartial =
					loaded === 1 || loaded % CURRENT_SESSION_LIST_PUBLISH_INTERVAL === 0 || loaded === files.length;
				onProgress?.(loaded, total, publishPartial ? sortSessionInfos([...partialSessions]) : undefined);
			},
			signal,
		);
		return results.filter((info): info is SessionInfo => info !== null);
	} catch {
		signal?.throwIfAborted();
		return [];
	}
}

interface UnknownSessionWrite {
	path: string;
	device?: number;
	inode?: number;
	cause: unknown;
}
interface PreparedSessionPersist {
	entry: SessionEntry;
	prefix: string;
	lines?: string[];
	append?: string;
	defaultEntered: boolean;
	ioCompleted?: boolean;
	identity?: Pick<Stats, "dev" | "ino">;
}

/**
 * Manages conversation sessions as append-only trees stored in JSONL files.
 *
 * Each session entry has an id and parentId forming a tree structure. The "leaf"
 * pointer tracks the current position. Appending creates a child of the current leaf.
 * Branching moves the leaf to an earlier entry, allowing new branches without
 * modifying history.
 *
 * Use buildSessionContext() to get the resolved message list for the LLM, which
 * handles compaction summaries and follows the path from root to current leaf.
 */
export class SessionManager {
	private staging = false;
	private preparedPersist: PreparedSessionPersist | undefined;
	private activitySettlements: Array<{
		draft: CoreActivityAppendDraft;
		result: CoreActivityAppendResult;
		entry: CustomEntry | undefined;
	}> = [];
	private firstUnknownWrite: UnknownSessionWrite | undefined;
	private secondUnknownWrite: UnknownSessionWrite | undefined;
	private coreTelemetryGeneration = 0;
	/** Telemetry rows this session has written to history; bounded by MAX_TELEMETRY_HISTORY_RECORDS. */
	private telemetryRecordsWritten = 0;
	private sessionId: string = "";
	private sessionFile: string | undefined;
	private sessionDir: string;
	private customSessionDir: string | undefined;
	private cwd: string;
	private persist: boolean;
	private flushed: boolean = false;
	private dehydrateOnCompaction: boolean = false;
	private hasDehydratedEntries: boolean = false;
	private fileEntries: FileEntry[] = [];
	private byId: Map<string, SessionEntry> = new Map();
	private labelsById: Map<string, string> = new Map();
	private labelTimestampsById: Map<string, string> = new Map();
	private leafId: string | null = null;
	private revision = -1;
	private usage = new SessionUsageTotals();
	private sessionName: string | undefined;
	private contextTokens = 0;
	private contextUsesAssistantUsage = false;
	private latestProjectedUsageTimestamp: number | undefined;
	private latestContextResponse: AssistantMessage | undefined;
	private hasPostCompactionUsage = false;
	private readonly branchIndex = new Map<string, BranchIndexEntry>();
	private contextSystemMessages: SystemMessage[] = [];

	/**
	 * @param customSessionDir Custom session directory, or undefined for the cwd's default directory.
	 *   The directory is created when the first session file is written.
	 */
	private constructor(
		cwd: string,
		customSessionDir: string | undefined,
		sessionFile: string | undefined,
		persist: boolean,
		newSessionOptions?: NewSessionOptions,
		preloadedFileEntries?: FileEntry[],
	) {
		this.cwd = resolvePath(cwd);
		const defaultSessionDir = getDefaultSessionDirPath(this.cwd);
		// The cwd's own default directory counts as default storage, as in list() and continueRecent().
		this.customSessionDir =
			customSessionDir && !pathsEqual(customSessionDir, defaultSessionDir)
				? normalizePath(customSessionDir)
				: undefined;
		this.sessionDir = persist ? (this.customSessionDir ?? defaultSessionDir) : "";
		this.persist = persist;

		if (sessionFile) {
			this._setSessionFile(sessionFile, preloadedFileEntries);
		} else if (preloadedFileEntries?.length) {
			this._loadEntries(preloadedFileEntries, newSessionOptions);
		} else {
			this.newSession(newSessionOptions);
		}
	}

	/**
	 * Enable or disable releasing pre-compaction entry payloads from memory after compaction.
	 * Intended for non-interactive/headless runs that do not need full in-memory transcript history.
	 */
	setDehydrateOnCompaction(enabled: boolean): void {
		this.dehydrateOnCompaction = enabled;
	}

	getDehydrateOnCompaction(): boolean {
		return this.dehydrateOnCompaction;
	}

	/** Switch to a different session file (used for resume and branching) */
	setSessionFile(sessionFile: string): void {
		this._setSessionFile(sessionFile);
	}

	private _setSessionFile(sessionFile: string, preloadedFileEntries?: FileEntry[]): void {
		this.runStaged(() => this.loadSessionFile(sessionFile, preloadedFileEntries));
	}

	private loadSessionFile(sessionFile: string, preloadedFileEntries?: FileEntry[]): void {
		this.assertWritable(resolvePath(sessionFile));
		this.discardCoreTelemetry();
		this.sessionFile = resolvePath(sessionFile);
		if (existsSync(this.sessionFile)) {
			const loadStart = performance.now();
			perfMark("session_load_start");
			const entries = preloadedFileEntries ?? loadEntriesFromFile(this.sessionFile);
			let bytes = 0;
			try {
				bytes = statSync(this.sessionFile).size;
			} catch {}
			perfMark(
				"session_load_end",
				{
					bytes,
					entries: entries.length,
					hasCompaction: entries.some((entry) => entry.type === "compaction"),
					resumed: true,
				},
				performance.now() - loadStart,
			);

			// If file was empty, initialize it with a valid session header. If it was
			// non-empty but did not parse as a pi session, fail without modifying it.
			if (entries.length === 0) {
				const explicitPath = this.sessionFile;
				if (statSync(explicitPath).size > 0) {
					throw new Error(`Session file is not a valid ${APP_NAME} session: ${explicitPath}`);
				}
				this.startNewSession();
				this.sessionFile = explicitPath;
				this._rewriteFile();
				this.flushed = true;
				return;
			}

			this._loadEntries(entries);
			this.flushed = true;
		} else {
			const explicitPath = this.sessionFile;
			this.startNewSession();
			this.sessionFile = explicitPath; // preserve explicit path from --session flag
		}
	}

	newSession(options?: NewSessionOptions): string | undefined {
		return this.runStaged(() => this.startNewSession(options));
	}

	private startNewSession(options?: NewSessionOptions): string | undefined {
		this.assertPersistentDestinationAvailable();
		this.discardCoreTelemetry();
		if (options?.id !== undefined) {
			assertValidSessionId(options.id);
		}
		const sessionId = options?.id ?? createSessionId();
		const timestamp = new Date().toISOString();
		const sessionFile = this.persist
			? join(this.getSessionDir(), `${timestamp.replace(/[:.]/g, "-")}_${sessionId}.jsonl`)
			: this.sessionFile;
		this.assertWritable(sessionFile);
		this.sessionId = sessionId;
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: this.sessionId,
			timestamp,
			cwd: this.cwd,
			parentSession: options?.parentSession,
			...sessionLaunchFacts(options?.launch),
		};
		this.fileEntries = [header];
		this.hasDehydratedEntries = false;
		this._buildIndex();
		this.flushed = false;

		if (this.persist) this.sessionFile = sessionFile;
		return this.sessionFile;
	}

	private _loadEntries(entries: FileEntry[], options?: NewSessionOptions): void {
		this.hasDehydratedEntries = false;
		const header = entries.find((e) => e.type === "session") as SessionHeader | undefined;

		if (header) {
			this.fileEntries = entries;
			this.sessionId = header.id;

			if (migrateToCurrentVersion(this.fileEntries)) {
				this._rewriteFile();
			}
		} else {
			this.newSession(options);
			this.fileEntries = this.fileEntries.concat(entries);
		}

		this._buildIndex();
	}

	private _buildIndex(): void {
		this.hasDehydratedEntries = false;
		this.byId.clear();
		this.labelsById.clear();
		this.labelTimestampsById.clear();
		this.leafId = null;
		this.usage = new SessionUsageTotals();
		this.sessionName = undefined;
		for (const entry of this.fileEntries) {
			if (entry.type === "session") continue;
			freezeSessionJson(entry);
			this.indexEntry(entry);
			this.leafId = entry.id;
		}
		this.buildBranchIndex();
		this.rebuildContextAccounting();
		this.revision++;
	}

	private indexEntry(entry: SessionEntry): void {
		this.byId.set(entry.id, entry);
		this.usage.append(entry);
		if (entry.type === "session_info") {
			// A legacy row with an invalid name must not prevent opening the transcript.
			this.sessionName = typeof entry.name === "string" ? entry.name.trim() || undefined : undefined;
		}
		if (entry.type === "label") {
			if (entry.label) {
				this.labelsById.set(entry.targetId, entry.label);
				this.labelTimestampsById.set(entry.targetId, entry.timestamp);
			} else {
				this.labelsById.delete(entry.targetId);
				this.labelTimestampsById.delete(entry.targetId);
			}
		}
	}

	private indexBranchEntry(entry: SessionEntry): void {
		const parent = entry.parentId ? this.branchIndex.get(entry.parentId) : undefined;
		// Merge two equal jumps into one longer jump. One pointer per entry is enough
		// to look up an ancestor by depth without traversing the discarded prefix.
		const first = parent?.jump;
		const second = first?.jump;
		const jump =
			parent && first && second && parent.depth - first.depth === first.depth - second.depth ? second : parent;
		const inherited = parent?.compaction;
		const compaction =
			entry.type === "compaction"
				? {
						latest: entry,
						count: (inherited?.count ?? 0) + 1,
						firstKeptId: this.isBranchAncestor(entry.firstKeptEntryId, entry.parentId)
							? entry.firstKeptEntryId
							: entry.id,
					}
				: inherited;
		const parentCodemodeCount = parent?.codemodeCount ?? 0;
		const isAssistant = entry.type === "message" && entry.message.role === "assistant";
		const codemodeCount = isAssistant ? parentCodemodeCount + countValidCodemodeCalls(entry) : parentCodemodeCount;
		const latestAssistant = isAssistant ? { entry, ordinalBefore: parentCodemodeCount } : parent?.latestAssistant;
		this.branchIndex.set(entry.id, {
			parent,
			jump,
			depth: (parent?.depth ?? -1) + 1,
			compaction,
			codemodeCount,
			latestAssistant,
		});
	}

	private isBranchAncestor(ancestorId: string, leafId: string | null): boolean {
		const ancestor = this.branchIndex.get(ancestorId);
		if (!ancestor || !leafId) return false;
		let current = this.branchIndex.get(leafId);
		while (current && current.depth > ancestor.depth) {
			current = current.jump && current.jump.depth >= ancestor.depth ? current.jump : current.parent;
		}
		return current === ancestor;
	}

	private buildBranchIndex(): void {
		this.branchIndex.clear();
		for (const entry of this.byId.values()) {
			if (this.branchIndex.has(entry.id)) continue;
			if (!entry.parentId || this.branchIndex.has(entry.parentId)) {
				this.indexBranchEntry(entry);
				continue;
			}
			// Imported files can put parents after children. Resolve only unindexed ancestors.
			const path = new Set<SessionEntry>();
			let current: SessionEntry | undefined = entry;
			while (current && !path.has(current) && !this.branchIndex.has(current.id)) {
				path.add(current);
				current = current.parentId ? this.byId.get(current.parentId) : undefined;
			}
			for (const ancestor of [...path].reverse()) this.indexBranchEntry(ancestor);
		}
	}

	private rebuildContextAccounting(): void {
		const checkpoint = this.getBranchCompaction();
		const boundary = checkpoint?.latest ?? null;
		const firstKeptId = checkpoint?.firstKeptId;
		const branch: SessionEntry[] = [];
		let passedBoundary = false;
		let current = this.getLeafEntry();
		while (current) {
			branch.push(current);
			if (current === boundary) passedBoundary = true;
			if (passedBoundary && current.id === firstKeptId) break;
			current = current.parentId ? this.byId.get(current.parentId) : undefined;
		}
		branch.reverse();
		const projection = projectSessionEntries(contextEntriesFromPath(branch, boundary));
		const estimate = estimateProjectedContextTokens(projection, branch);
		this.contextTokens = estimate.tokens;
		this.contextUsesAssistantUsage = estimate.lastUsageIndex !== null;
		this.latestProjectedUsageTimestamp = projection.messages.findLast(getAssistantUsage)?.timestamp;
		this.latestContextResponse = findLatestResponse(projection.messages);
		this.contextSystemMessages = projection.messages.filter((message) => message.role === "system");
		// An edit can invalidate the token baseline without removing the post-compaction response.
		const afterCompaction = boundary && new Set(branch.slice(branch.indexOf(boundary) + 1));
		this.hasPostCompactionUsage =
			!!afterCompaction &&
			projection.entries.some(
				(entry) => afterCompaction.has(entry.sourceEntry) && entry.messages.some(getAssistantUsage),
			);
	}

	private appendContextAccounting(entry: SessionEntry): void {
		if (entry.type === "compaction" || entry.type === "context_edit") {
			this.rebuildContextAccounting();
			return;
		}
		for (const message of sessionEntryToContextMessages(entry)) {
			if (message.role === "system") this.contextSystemMessages.push(message);
			if (isSuccessfulResponse(message)) this.latestContextResponse = message;
			const usage = getAssistantUsage(message);
			if (usage) {
				this.contextTokens = calculateContextTokens(usage);
				this.contextUsesAssistantUsage = true;
				this.latestProjectedUsageTimestamp = message.timestamp;
				this.hasPostCompactionUsage = true;
			} else if (this.contextUsesAssistantUsage) {
				this.contextTokens += estimateTokens(message);
			} else {
				for (const converted of convertToLlm([message])) this.contextTokens += estimateMessageTokens(converted);
			}
		}
	}

	private _rewriteFile(): void {
		this.assertWritable();
		if (!this.persist || !this.sessionFile) return;
		mkdirSync(dirname(this.sessionFile), { recursive: true });
		const fd = openSync(this.sessionFile, "w");
		try {
			for (const entry of this.fileEntries) {
				writeFileSync(fd, `${JSON.stringify(entry)}\n`);
			}
		} finally {
			closeSync(fd);
		}
	}

	isPersisted(): boolean {
		return this.persist;
	}

	getCwd(): string {
		return this.cwd;
	}

	/** Directory where /new, /fork and /clone create session files: the custom directory or the cwd's default. */
	getSessionDir(): string {
		return this.sessionDir;
	}

	/** The custom session directory (--session-dir, env or setting), or undefined when using the cwd's default. */
	getCustomSessionDir(): string | undefined {
		return this.customSessionDir;
	}

	/** True when sessions use the cwd's default directory rather than a custom session directory. */
	usesDefaultSessionDir(): boolean {
		return this.customSessionDir === undefined;
	}

	getSessionId(): string {
		return this.sessionId;
	}

	getSessionFile(): string | undefined {
		return this.sessionFile;
	}

	/**
	 * A new session file is created only once the session contains a user or assistant message.
	 * Setup entries alone (model, thinking level, system prompt) stay in memory so opening and
	 * closing pi without chatting leaves no file behind. Starting at the user message (not the
	 * first assistant reply) keeps the prompt on disk if the first turn never completes (#10000).
	 */
	private _hasConversation(): boolean {
		const { userMessages, assistantMessages } = this.usage.getMessageCounts();
		return userMessages > 0 || assistantMessages > 0;
	}

	private assertNotStaging(): void {
		if (this.staging) throw new Error("Session mutation is unavailable during append staging");
	}

	private runStaged<T>(operation: () => T): T {
		this.assertNotStaging();
		this.staging = true;
		try {
			return operation();
		} finally {
			this.preparedPersist = undefined;
			this.staging = false;
			const activitySettlements = this.activitySettlements.splice(0);
			for (const settlement of activitySettlements) this.completeCoreActivity(settlement);
		}
	}

	private assertPersistentDestinationAvailable(): void {
		if (this.persist && this.secondUnknownWrite) {
			throw new Error(
				"Session has unknown persistence outcomes; use an independent manager for a healthy destination",
				{
					cause: this.secondUnknownWrite.cause,
				},
			);
		}
	}

	private assertWritable(path = this.sessionFile): void {
		this.assertPersistentDestinationAvailable();
		const failed = this.firstUnknownWrite;
		if (!this.persist || !path || !failed) return;
		let matches = resolvePath(path) === failed.path;
		if (!matches && failed.device !== undefined && failed.inode !== undefined) {
			try {
				const stats = statSync(path);
				matches = stats.dev === failed.device && stats.ino === failed.inode;
			} catch (error) {
				// A new path is a deliberate escape. An unreadable identity is not proven different.
				matches = (error as NodeJS.ErrnoException).code !== "ENOENT";
			}
		}
		if (matches) {
			throw new Error("Session has an unknown persistence outcome; choose a different healthy session", {
				cause: failed.cause,
			});
		}
	}

	private recordUnknownWrite(cause: unknown, identity?: Pick<Stats, "dev" | "ino">): void {
		if (!this.persist || !this.sessionFile) return;
		const failed: UnknownSessionWrite = {
			path: resolvePath(this.sessionFile),
			cause,
			device: identity?.dev,
			inode: identity?.ino,
		};
		if (!this.firstUnknownWrite) this.firstUnknownWrite = failed;
		else if (!this.secondUnknownWrite) this.secondUnknownWrite = failed;
		// Isolate an unknown tail for another preloaded writer, not success or recovery here.
		separateJournalAppends = true;
	}

	private preparePersist(entry: SessionEntry, prefix: string, prospective: FileEntry[]): PreparedSessionPersist {
		const prepared: PreparedSessionPersist = { entry, prefix, defaultEntered: false };
		if (!this.persist || !this.sessionFile) return prepared;
		if (!this.flushed) {
			if (prospective !== this.fileEntries || this._hasConversation()) {
				// Encode before opening; keep individual lines to avoid a whole-history string limit.
				prepared.lines = prospective.map((e) => `${JSON.stringify(e)}\n`);
			}
		} else {
			prepared.append = `${separateJournalAppends ? "\n" : ""}${prefix}${JSON.stringify(entry)}\n`;
		}
		return prepared;
	}

	_persist(entry: SessionEntry, prefix = ""): void {
		if (this.staging) {
			const prepared = this.preparedPersist;
			if (!prepared || prepared.entry !== entry || prepared.prefix !== prefix || prepared.defaultEntered) {
				throw new Error("Session mutation is unavailable during append staging");
			}
			// Default dispatch entered is not proof of writing, close, or publication.
			prepared.defaultEntered = true;
			this.assertWritable();
			this.persistPrepared(prepared);
			return;
		}
		this.assertWritable();
		// Raw public dispatch retains its persistence-only behavior, without graph publication.
		this.runStaged(() => {
			const prepared = this.preparePersist(entry, prefix, this.fileEntries);
			this.persistPrepared(prepared);
			if (prepared.lines && prepared.ioCompleted) this.flushed = true;
		});
	}

	private verifyPersistDescriptor(fd: number): Pick<Stats, "dev" | "ino"> | undefined {
		const first = this.firstUnknownWrite;
		let identity: Pick<Stats, "dev" | "ino">;
		try {
			identity = fstatSync(fd);
		} catch (error) {
			if (first?.device !== undefined && first.inode !== undefined) throw error;
			// Without a captured original inode, only the failed path can be protected.
			return undefined;
		}
		if (first?.device === identity.dev && first.inode === identity.ino) {
			throw new Error("Session has an unknown persistence outcome; choose a different healthy session", {
				cause: first.cause,
			});
		}
		return identity;
	}

	private persistPrepared(prepared: PreparedSessionPersist): void {
		if (!this.sessionFile || (prepared.lines === undefined && prepared.append === undefined)) return;
		// The session directory is created with the first file, not when the manager is constructed.
		if (prepared.lines) mkdirSync(dirname(this.sessionFile), { recursive: true });
		const fd = openSync(this.sessionFile, prepared.lines ? "wx" : constants.O_WRONLY | constants.O_APPEND);
		try {
			prepared.identity = this.verifyPersistDescriptor(fd);
		} catch (error) {
			try {
				closeSync(fd);
			} catch {
				// Verification refusal is primary; no write or close retry.
			}
			throw error;
		}
		let failed = false;
		let primary: unknown;
		try {
			if (prepared.lines) {
				for (const line of prepared.lines) writeFileSync(fd, line);
			} else {
				appendFileSync(fd, prepared.append!);
			}
		} catch (error) {
			failed = true;
			primary = error;
			this.recordUnknownWrite(error, prepared.identity);
		}
		try {
			closeSync(fd);
		} catch (error) {
			if (!failed) {
				failed = true;
				primary = error;
				// A throwing close may already have closed the fd; never close it again.
				this.recordUnknownWrite(error, prepared.identity);
			}
		}
		if (failed) throw primary;
		prepared.ioCompleted = true;
	}

	private generateEntryId(): string {
		return generateId(this.byId);
	}

	private completeCoreActivity(settlement: {
		draft: CoreActivityAppendDraft;
		result: CoreActivityAppendResult;
		entry: CustomEntry | undefined;
		error?: unknown;
	}): void {
		if (this.staging) {
			this.activitySettlements.push(settlement);
			return;
		}
		try {
			settlement.draft.complete(settlement.result, settlement.entry, settlement.error);
		} catch {
			try {
				process.stderr.write("Core activity completion failed\n");
			} catch {
				// Diagnostics must not change the settled journal outcome.
			}
		}
	}

	getCoreTelemetryGeneration(): number {
		return this.coreTelemetryGeneration;
	}

	private discardCoreTelemetry(): void {
		this.coreTelemetryGeneration++;
	}

	private publishEntries(entries: SessionEntry[], advanceLeaf = true): void {
		for (const entry of entries) {
			this.indexEntry(entry);
			this.indexBranchEntry(entry);
			this.fileEntries.push(entry);
			if (advanceLeaf) {
				const switchedBranch = entry.parentId !== this.leafId;
				this.leafId = entry.id;
				if (switchedBranch) this.rebuildContextAccounting();
				else this.appendContextAccounting(entry);
			}
		}
		this.revision++;
	}

	private _appendEntry(entry: SessionEntry, advanceLeaf = true): SessionEntry {
		return this.runStaged(() => this.appendStagedEntry(entry, advanceLeaf));
	}

	private appendStagedEntry(source: SessionEntry, advanceLeaf = true, contextEditTargetRole?: string): SessionEntry {
		this.assertWritable();
		// Persistent setup entries remain accepted memory; telemetry waits for conversation IO.
		const willCommit =
			!this.persist ||
			this.flushed ||
			this._hasConversation() ||
			(source.type === "message" && (source.message.role === "user" || source.message.role === "assistant"));
		// Detached entries leave queued activity rows for the next normal append.
		const entry = snapshotSessionEntry(source, contextEditTargetRole);
		let activityDrafts: readonly CoreActivityAppendDraft[] = [];
		if (willCommit && advanceLeaf) {
			try {
				const staged = coreActivityAppendSources.get(this)?.stage(entry, source);
				if (Array.isArray(staged)) activityDrafts = staged;
			} catch {
				// Optional activity staging must not change canonical entry handling.
			}
		}
		let parentId = entry.parentId;
		const activityRows: Array<{ draft: CoreActivityAppendDraft; entry: CustomEntry; serialized: string }> = [];
		const seenIds = new Set<string>();
		// Activity drafts take what is left of the telemetry budget and the rest are dropped,
		// so the transcript's diagnostic share stays bounded however long the session runs.
		let activityBudget = Math.max(0, MAX_TELEMETRY_HISTORY_RECORDS - this.telemetryRecordsWritten);
		for (const draft of activityDrafts) {
			if (activityBudget <= 0) {
				this.completeCoreActivity({ draft, result: "dropped", entry: undefined });
				continue;
			}
			activityBudget--;
			try {
				const activityEntry: CustomEntry = {
					type: "custom",
					customType: draft.customType,
					data: draft.data,
					id: this.generateEntryId(),
					parentId,
					timestamp: new Date().toISOString(),
				};
				let serialized = `${JSON.stringify(activityEntry)}\n`;
				let id = activityEntry.id;
				while (seenIds.has(id)) {
					id = this.generateEntryId();
					activityEntry.id = id;
					serialized = `${JSON.stringify(activityEntry)}\n`;
				}
				if (Buffer.byteLength(serialized) > 64 * 1024) {
					this.completeCoreActivity({ draft, result: "error", entry: undefined });
					continue;
				}
				// Activity payloads are produced by core and use their envelope identity for publication proof.
				freezeSessionJson(activityEntry);
				seenIds.add(id);
				activityRows.push({ draft, entry: activityEntry, serialized });
				parentId = activityEntry.id;
			} catch {
				this.completeCoreActivity({ draft, result: "error", entry: undefined });
			}
		}
		if (activityRows.length) entry.parentId = activityRows.at(-1)!.entry.id;
		const activityEntries = activityRows.map((row) => row.entry);
		const prefix = activityRows.map((row) => row.serialized).join("");
		try {
			// Only the parent link can change after capturing the journal snapshot.
			freezeSessionJson(entry);
			const prepared = this.preparePersist(
				entry,
				prefix,
				this.persist && !this.flushed && willCommit
					? [...this.fileEntries, ...activityEntries, entry]
					: this.fileEntries,
			);
			this.preparedPersist = prepared;
			// Retain the public override/spy seam: all supported appends still dispatch here.
			this._persist(entry, prefix);
		} catch (error) {
			const prepared = this.preparedPersist;
			if (
				prepared &&
				(!prepared.defaultEntered || prepared.ioCompleted) &&
				(prepared.lines || prepared.append !== undefined)
			) {
				// Override faults outside the observed default IO outcome cannot prove zero bytes.
				this.recordUnknownWrite(error, prepared.identity);
			}
			for (const row of activityRows)
				this.completeCoreActivity({ draft: row.draft, result: "error", entry: row.entry, error });
			throw error;
		}
		if (this.preparedPersist.lines && this.preparedPersist.ioCompleted) this.flushed = true;
		this.telemetryRecordsWritten += activityEntries.length;
		this.publishEntries([...activityEntries, entry], advanceLeaf);
		const activityResult: CoreActivityAppendResult = !this.persist
			? "memory"
			: this.preparedPersist.ioCompleted
				? "persisted"
				: "unverified";
		for (const row of activityRows)
			this.completeCoreActivity({ draft: row.draft, result: activityResult, entry: row.entry });
		return entry;
	}

	/** Append a message as child of current leaf, then advance leaf. Returns entry id.
	 * Does not allow writing CompactionSummaryMessage and BranchSummaryMessage directly.
	 * Reason: we want these to be top-level entries in the session, not message session entries,
	 * so it is easier to find them.
	 * These need to be appended via appendCompaction() and appendBranchSummary() methods.
	 */
	appendMessage(
		message: Message | CustomMessage | BashExecutionMessage,
		responseMetrics?: ResponseMetrics,
		thinkingTimings?: RecordedThinkingTimings,
	): string {
		const entry: SessionMessageEntry = {
			type: "message",
			id: this.generateEntryId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			message,
		};
		if (message.role === "assistant" && validResponseMetrics(responseMetrics)) {
			entry.responseMetrics = { ...responseMetrics };
		}
		if (message.role === "assistant" && thinkingTimings) {
			entry.thinkingTimings = thinkingTimings;
		}
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append a thinking level change as child of current leaf, then advance leaf. Returns entry id. */
	appendThinkingLevelChange(thinkingLevel: string): string {
		const entry: ThinkingLevelChangeEntry = {
			type: "thinking_level_change",
			id: this.generateEntryId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			thinkingLevel,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append a model change as child of current leaf, then advance leaf. Returns entry id. */
	appendModelChange(provider: string, modelId: string): string {
		const entry: ModelChangeEntry = {
			type: "model_change",
			id: this.generateEntryId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			provider,
			modelId,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/**
	 * Append this session's working-context ceiling as child of current leaf, then advance leaf.
	 * `null` returns it to the model's own working window. Returns entry id.
	 */
	appendContextLimitChange(contextLimit: number | null): string {
		const entry: ContextLimitChangeEntry = {
			type: "context_limit_change",
			id: this.generateEntryId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			context_limit: contextLimit,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/**
	 * Append model-attributed usage that does not participate in LLM context. Returns the appended entry.
	 * By default the entry becomes the leaf. With `advanceLeaf: false` it is a child of the current leaf
	 * and the leaf does not move, so failure records cannot change the session's position.
	 */
	appendUsage(
		kind: string,
		provider: string,
		model: string,
		usage: Usage,
		note?: string,
		options?: {
			advanceLeaf?: boolean;
			api?: string;
			responseId?: string;
			providerResponse?: CapturedProviderResponse;
		},
	): UsageEntry {
		const entry: UsageEntry = {
			type: "usage",
			id: this.generateEntryId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			kind,
			provider,
			model,
			...(options?.api ? { api: options.api } : {}),
			usage,
			...(options?.responseId ? { responseId: options.responseId } : {}),
			...(options?.providerResponse ? { providerResponse: options.providerResponse } : {}),
			...(note ? { note } : {}),
		};
		// Snapshot validation preserves the entry type. Return the saved copy, not the draft.
		return this._appendEntry(entry, options?.advanceLeaf ?? true) as UsageEntry;
	}

	/** Append a compaction summary as child of current leaf, then advance leaf. Returns entry id. */
	appendCompaction<T = unknown>(
		summary: string,
		firstKeptEntryId: string | null,
		tokensBefore: number,
		details?: T,
		fromHook?: boolean,
		usage?: Usage,
		contextTokenFacts?: CompactionTokenFacts,
		attribution?: UsageEntryAttribution,
		timing?: { startedAt?: number; durationMs?: number },
	): string {
		const nowMs = Date.now();
		const timestamp = new Date(nowMs).toISOString();
		const startedAt =
			timing?.startedAt !== undefined && Number.isFinite(timing.startedAt) && timing.startedAt > 0
				? timing.startedAt
				: undefined;
		const durationMs =
			timing?.durationMs !== undefined && Number.isFinite(timing.durationMs) && timing.durationMs >= 0
				? timing.durationMs
				: startedAt !== undefined && nowMs >= startedAt
					? nowMs - startedAt
					: undefined;
		const systemMessage = getCurrentSystemMessage(this.contextSystemMessages);
		const id = this.generateEntryId();
		const entry: CompactionEntry<T> = {
			type: "compaction",
			id,
			parentId: this.leafId,
			timestamp,
			summary,
			firstKeptEntryId: firstKeptEntryId ?? id,
			tokensBefore,
			...(startedAt !== undefined ? { startedAt } : {}),
			...(durationMs !== undefined ? { durationMs } : {}),
			...(validCompactionTokenFacts(contextTokenFacts)
				? {
						contextTokenFacts: {
							version: 1 as const,
							before: {
								tokens: contextTokenFacts.before.tokens,
								estimated: contextTokenFacts.before.estimated,
								basis: contextTokenFacts.before.basis,
							},
							after: {
								tokens: contextTokenFacts.after.tokens,
								estimated: true as const,
								basis: contextTokenFacts.after.basis,
							},
						},
					}
				: {}),
			details,
			...(attribution?.provider ? { provider: attribution.provider } : {}),
			...(attribution?.model ? { model: attribution.model } : {}),
			...(attribution?.api ? { api: attribution.api } : {}),
			...(attribution?.responseId ? { responseId: attribution.responseId } : {}),
			...(attribution?.providerResponse ? { providerResponse: attribution.providerResponse } : {}),
			...stageFields(attribution),
			usage,
			fromHook,
			...(systemMessage ? { systemMessage: { ...systemMessage, timestamp: new Date(timestamp).getTime() } } : {}),
		};
		this._appendEntry(entry);
		if (this.dehydrateOnCompaction && (!this.persist || this.flushed)) {
			this.dehydratePreCompactionEntries(entry);
		}
		return entry.id;
	}

	private dehydratePreCompactionEntries(compactionEntry: CompactionEntry): void {
		const childCounts = new Map<string, number>();
		for (const entry of this.byId.values()) {
			if (entry.parentId) {
				childCounts.set(entry.parentId, (childCounts.get(entry.parentId) ?? 0) + 1);
			}
		}

		const replacements = new Map<SessionEntry, SessionEntry>();
		let pastFirstKept = compactionEntry.firstKeptEntryId === compactionEntry.id;
		let cursorId = compactionEntry.parentId;
		while (cursorId) {
			const current = this.byId.get(cursorId);
			if (!current) break;
			if (!pastFirstKept) {
				if (current.id === compactionEntry.firstKeptEntryId) {
					pastFirstKept = true;
				}
				cursorId = current.parentId;
				continue;
			}
			// Stop at any branch point so sibling branches keep their full shared prefix.
			if ((childCounts.get(current.id) ?? 0) > 1) {
				break;
			}
			const dehydrated = dehydrateSessionEntry(current);
			if (dehydrated) {
				freezeSessionJson(dehydrated);
				this.byId.set(current.id, dehydrated);
				replacements.set(current, dehydrated);
			}
			cursorId = current.parentId;
		}

		if (replacements.size === 0) return;
		this.hasDehydratedEntries = true;
		for (let i = 0; i < this.fileEntries.length; i++) {
			const fileEntry = this.fileEntries[i];
			if (fileEntry.type === "session") continue;
			const replacement = replacements.get(fileEntry);
			if (replacement) this.fileEntries[i] = replacement;
		}
		for (const indexEntry of this.branchIndex.values()) {
			if (indexEntry.latestAssistant) {
				const replacement = replacements.get(indexEntry.latestAssistant.entry);
				if (replacement && replacement.type === "message") {
					indexEntry.latestAssistant = { ...indexEntry.latestAssistant, entry: replacement };
				}
			}
			if (indexEntry.compaction) {
				const replacement = replacements.get(indexEntry.compaction.latest);
				if (replacement && replacement.type === "compaction") {
					indexEntry.compaction = { ...indexEntry.compaction, latest: replacement };
				}
			}
		}
	}

	/**
	 * Append a custom entry (for extensions) as child of current leaf, then advance leaf.
	 * Pass `advanceLeaf: false` for a diagnostic record that must not move the session's
	 * leaf or displace a request's live metrics. Returns entry id.
	 */
	appendCustomEntry(customType: string, data?: unknown, options?: { advanceLeaf?: boolean }): string {
		const entry: CustomEntry = {
			type: "custom",
			customType,
			data,
			id: this.generateEntryId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
		};
		this._appendEntry(entry, options?.advanceLeaf ?? true);
		return entry.id;
	}

	/** Append a session info entry (e.g., display name). Returns entry id. */
	appendSessionInfo(name: string): string {
		const sanitizedName = name.replace(/[\r\n]+/g, " ").trim();
		const entry: SessionInfoEntry = {
			type: "session_info",
			id: this.generateEntryId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			name: sanitizedName,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Get the current session name from the latest session_info entry, if any. */
	getSessionName(): string | undefined {
		return this.sessionName;
	}

	/**
	 * Append a custom message entry (for extensions) that participates in LLM context.
	 * @param customType Extension identifier for filtering on reload
	 * @param content Message content (string or TextContent/ImageContent array)
	 * @param display Whether to show in TUI (true = styled display, false = hidden)
	 * @param details Optional extension-specific metadata (not sent to LLM)
	 * @returns Entry id
	 */
	appendCustomMessageEntry<T = unknown>(
		customType: string,
		content: string | (TextContent | ImageContent)[],
		display: boolean,
		details?: T,
	): string {
		const entry: CustomMessageEntry<T> = {
			type: "custom_message",
			customType,
			content,
			display,
			details,
			id: this.generateEntryId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** Append a branch-local edit to an earlier model-visible entry. */
	appendContextEdit(targetId: string, replacement: ContextEditEntry["replacement"]): string {
		if (
			replacement !== null &&
			(typeof replacement !== "object" ||
				!("content" in replacement) ||
				(typeof replacement.content !== "string" && !Array.isArray(replacement.content)))
		) {
			throw new Error("Context edit replacement must be null or contain string/array content");
		}
		const target = this.byId.get(targetId);
		if (!target) throw new Error(`Entry ${targetId} not found`);
		if (!this.isBranchAncestor(targetId, this.leafId)) {
			throw new Error(`Entry ${targetId} is not on the active branch`);
		}
		const editable =
			target.type === "custom_message" ||
			(target.type === "message" &&
				(target.message.role === "user" ||
					target.message.role === "assistant" ||
					target.message.role === "toolResult"));
		if (!editable) throw new Error(`Entry ${targetId} does not contribute editable model content`);
		const targetRole = target.type === "message" ? target.message.role : "custom";
		const normalizedReplacement =
			replacement !== null &&
			(targetRole === "assistant" || targetRole === "toolResult") &&
			typeof replacement.content === "string"
				? { content: [{ type: "text" as const, text: replacement.content }] }
				: replacement;
		const entry: ContextEditEntry = {
			type: "context_edit",
			id: this.generateEntryId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			targetId,
			replacement: normalizedReplacement,
		};
		this.runStaged(() => this.appendStagedEntry(entry, true, targetRole));
		return entry.id;
	}

	// =========================================================================
	// Tree Traversal
	// =========================================================================

	getLeafId(): string | null {
		return this.leafId;
	}

	getLeafEntry(): SessionEntry | undefined {
		return this.leafId ? this.byId.get(this.leafId) : undefined;
	}

	getActiveCodemodeAssistant(): { entry: SessionMessageEntry; ordinalBefore: number } | undefined {
		return this.leafId === null ? undefined : this.branchIndex.get(this.leafId)?.latestAssistant;
	}

	getEntry(id: string): SessionEntry | undefined {
		return this.byId.get(id);
	}

	/**
	 * Get all direct children of an entry.
	 */
	getChildren(parentId: string): SessionEntry[] {
		const children: SessionEntry[] = [];
		for (const entry of this.byId.values()) {
			if (entry.parentId === parentId) {
				children.push(entry);
			}
		}
		return children;
	}

	/**
	 * Get the label for an entry, if any.
	 */
	getLabel(id: string): string | undefined {
		return this.labelsById.get(id);
	}

	/**
	 * Set or clear a label on an entry.
	 * Labels are user-defined markers for bookmarking/navigation.
	 * Pass undefined or empty string to clear the label.
	 */
	appendLabelChange(targetId: string, label: string | undefined): string {
		if (!this.byId.has(targetId)) {
			throw new Error(`Entry ${targetId} not found`);
		}
		const entry: LabelEntry = {
			type: "label",
			id: this.generateEntryId(),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			targetId,
			label,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/**
	 * Walk from entry to root, returning all entries in path order.
	 * Includes all entry types (messages, compaction, model changes, etc.).
	 * Use buildSessionContext() to get the resolved messages for the LLM.
	 */
	getBranch(fromId?: string): SessionEntry[] {
		const path: SessionEntry[] = [];
		const startId = fromId ?? this.leafId;
		let current = startId ? this.byId.get(startId) : undefined;
		while (current) {
			path.push(current);
			current = current.parentId ? this.byId.get(current.parentId) : undefined;
		}
		path.reverse();
		return path;
	}

	/**
	 * Build the active, compaction-aware entry list for context/rendering.
	 * Uses tree traversal from current leaf.
	 */
	buildContextEntries(): SessionEntry[] {
		return buildContextEntries(this.getEntries(), this.leafId, this.byId);
	}

	private projectionCache?: { revision: number; leafId: string | null; projection: SessionProjection };

	/**
	 * Build the session context (what gets sent to the LLM).
	 * Uses tree traversal from current leaf, memoized by `(revision, leafId)`.
	 */
	buildSessionProjection(): SessionProjection {
		const cached = this.projectionCache;
		if (cached && cached.revision === this.revision && cached.leafId === this.leafId) {
			return {
				...cached.projection,
				entries: cached.projection.entries.slice(),
				messages: cached.projection.messages.slice(),
			};
		}
		const projection = buildSessionProjection(this.getEntries(), this.leafId, this.byId);
		this.projectionCache = { revision: this.revision, leafId: this.leafId, projection };
		return {
			...projection,
			entries: projection.entries.slice(),
			messages: projection.messages.slice(),
		};
	}

	buildSessionContext(): SessionContext {
		const { messages, thinkingLevel, model, contextLimit } = this.buildSessionProjection();
		return { messages, thinkingLevel, model, contextLimit };
	}

	/**
	 * Get session header.
	 */
	getHeader(): SessionHeader | null {
		const h = this.fileEntries.find((e) => e.type === "session");
		return h ? (h as SessionHeader) : null;
	}

	/** Pair with getSessionId() to detect publication, reloads and active branch changes. */
	getRevision(): number {
		return this.revision;
	}

	/** Cumulative usage across the session, including compacted and inactive branches. */
	getUsageTotals(): Readonly<UsageTotals> {
		return this.usage.getTotals();
	}

	/** Live usage by billed model, with a separate bucket for tools and summaries. Reacquire after a session reload. */
	getUsageCostBreakdown(): UsageCostBreakdown {
		return this.usage.breakdown;
	}

	getSessionMessageCounts() {
		return this.usage.getMessageCounts();
	}

	getLatestCacheHitRate(): number | undefined {
		return this.usage.latestCacheHitRate;
	}

	getCompactionCount(): number {
		return this.getBranchCompaction()?.count ?? 0;
	}

	getLatestCompaction(): CompactionEntry | null {
		return this.getBranchCompaction()?.latest ?? null;
	}

	private getBranchCompaction() {
		return this.leafId === null ? undefined : this.branchIndex.get(this.leafId)?.compaction;
	}

	/** Estimated tokens in the active projection, also used for auto-compaction thresholds. */
	getContextTokens(): number {
		return this.contextTokens;
	}

	/** Latest successful response in the saved active context, maintained alongside the token estimate. */
	getLatestContextResponse(): AssistantMessage | undefined {
		return this.latestContextResponse;
	}

	/** Timestamp of the latest usable response, for the error/zero-usage threshold guard. */
	getContextFallbackUsageTimestamp(): number | undefined {
		return this.latestProjectedUsageTimestamp;
	}

	/** After compaction, the displayed count is unknown until a usable response arrives. */
	getContextTokensForDisplay(): number | null {
		return this.getLatestCompaction() && !this.hasPostCompactionUsage ? null : this.getContextTokens();
	}

	/** Number of session entries (excludes header), without copying them like `getEntries()`. */
	getEntryCount(): number {
		return this.byId.size;
	}

	/**
	 * Get all session entries (excludes header). Returns a shallow copy.
	 * The session is append-only: use appendXXX() to add entries, branch() to
	 * change the leaf pointer. Entries cannot be modified or deleted.
	 */
	getEntries(): SessionEntry[] {
		return this.fileEntries.filter((e): e is SessionEntry => e.type !== "session");
	}

	/**
	 * Get the session as a tree structure. Returns a shallow defensive copy of all entries.
	 * A well-formed session has exactly one root (first entry with parentId === null).
	 * Orphaned entries (broken parent chain) are also returned as roots.
	 */
	getTree(): SessionTreeNode[] {
		const entries = this.getEntries();
		const nodeMap = new Map<string, SessionTreeNode>();
		const roots: SessionTreeNode[] = [];

		// Create nodes with resolved labels
		for (const entry of entries) {
			const label = this.labelsById.get(entry.id);
			const labelTimestamp = this.labelTimestampsById.get(entry.id);
			nodeMap.set(entry.id, { entry, children: [], label, labelTimestamp });
		}

		// Build tree
		for (const entry of entries) {
			const node = nodeMap.get(entry.id)!;
			if (entry.parentId === null || entry.parentId === entry.id) {
				roots.push(node);
			} else {
				const parent = nodeMap.get(entry.parentId);
				if (parent) {
					parent.children.push(node);
				} else {
					// Orphan - treat as root
					roots.push(node);
				}
			}
		}

		// Sort children by timestamp (oldest first, newest at bottom)
		// Use iterative approach to avoid stack overflow on deep trees
		const stack: SessionTreeNode[] = [...roots];
		while (stack.length > 0) {
			const node = stack.pop()!;
			node.children.sort((a, b) => new Date(a.entry.timestamp).getTime() - new Date(b.entry.timestamp).getTime());
			stack.push(...node.children);
		}

		return roots;
	}

	// =========================================================================
	// Branching
	// =========================================================================

	/**
	 * Start a new branch from an earlier entry.
	 * Moves the leaf pointer to the specified entry. The next appendXXX() call
	 * will create a child of that entry, forming a new branch. Existing entries
	 * are not modified or deleted.
	 */
	branch(branchFromId: string): void {
		this.runStaged(() => {
			this.assertWritable();
			if (!this.byId.has(branchFromId)) throw new Error(`Entry ${branchFromId} not found`);
			this.discardCoreTelemetry();
			this.leafId = branchFromId;
			this.rebuildContextAccounting();
			this.revision++;
		});
	}

	/**
	 * Reset the leaf pointer to null (before any entries).
	 * The next appendXXX() call will create a new root entry (parentId = null).
	 * Use this when navigating to re-edit the first user message.
	 */
	resetLeaf(): void {
		this.runStaged(() => {
			this.assertWritable();
			this.discardCoreTelemetry();
			this.leafId = null;
			this.rebuildContextAccounting();
			this.revision++;
		});
	}

	/**
	 * Start a new branch with a summary of the abandoned path.
	 * Same as branch(), but also appends a branch_summary entry that captures
	 * context from the abandoned conversation path.
	 */
	branchWithSummary(
		branchFromId: string | null,
		summary: string,
		details?: unknown,
		fromHook?: boolean,
		usage?: Usage,
		attribution?: UsageEntryAttribution,
	): string {
		return this.runStaged(() => {
			this.assertWritable();
			if (branchFromId !== null && !this.byId.has(branchFromId)) {
				throw new Error(`Entry ${branchFromId} not found`);
			}
			this.discardCoreTelemetry();
			const fromId = this.leafId ?? "root";
			const entry: BranchSummaryEntry = {
				type: "branch_summary",
				id: this.generateEntryId(),
				parentId: branchFromId,
				timestamp: new Date().toISOString(),
				fromId,
				summary,
				details,
				...(attribution?.provider ? { provider: attribution.provider } : {}),
				...(attribution?.model ? { model: attribution.model } : {}),
				...(attribution?.api ? { api: attribution.api } : {}),
				...(attribution?.responseId ? { responseId: attribution.responseId } : {}),
				...(attribution?.providerResponse ? { providerResponse: attribution.providerResponse } : {}),
				...stageFields(attribution),
				usage,
				fromHook,
			};
			this.appendStagedEntry(entry);
			return entry.id;
		});
	}

	/**
	 * Create a new session file containing only the path from root to the specified leaf.
	 * Useful for extracting a single conversation path from a branched session.
	 * Returns the new session file path, or undefined if not persisting.
	 */
	createBranchedSession(leafId: string): string | undefined {
		return this.runStaged(() => this.createBranchedSessionStaged(leafId));
	}

	private createBranchedSessionStaged(leafId: string): string | undefined {
		this.assertWritable();
		this.discardCoreTelemetry();
		const previousSessionFile = this.sessionFile;
		let path = this.getBranch(leafId);
		if (path.length === 0) {
			throw new Error(`Entry ${leafId} not found`);
		}
		if (this.hasDehydratedEntries && this.persist && this.flushed && previousSessionFile) {
			const diskById = new Map<string, SessionEntry>();
			for (const entry of loadEntriesFromFile(previousSessionFile)) {
				if (entry.type !== "session") diskById.set(entry.id, entry);
			}
			const diskPath: SessionEntry[] = [];
			let current = diskById.get(leafId);
			while (current) {
				diskPath.push(current);
				current = current.parentId ? diskById.get(current.parentId) : undefined;
			}
			diskPath.reverse();
			if (diskPath.length > 0) path = diskPath;
		}

		// Filter out LabelEntry from path - we'll recreate them from the resolved map.
		// Because labels are real tree entries, later entries can be children of labels;
		// removing labels requires re-chaining the retained path to avoid orphaned subtrees.
		const pathWithoutLabels: SessionEntry[] = [];
		const replacementByLabelId = new Map<string, string>();
		const pendingLabelIds: string[] = [];
		let pathParentId: string | null = null;
		for (const entry of path) {
			if (entry.type === "label") {
				pendingLabelIds.push(entry.id);
				continue;
			}
			for (const labelId of pendingLabelIds) {
				replacementByLabelId.set(labelId, entry.id);
			}
			pendingLabelIds.length = 0;
			pathWithoutLabels.push(
				entry.type === "compaction"
					? {
							...entry,
							parentId: pathParentId,
							firstKeptEntryId:
								entry.firstKeptEntryId === entry.id
									? entry.id
									: (replacementByLabelId.get(entry.firstKeptEntryId) ?? entry.firstKeptEntryId),
						}
					: { ...entry, parentId: pathParentId },
			);
			pathParentId = entry.id;
		}

		const newSessionId = createSessionId();
		const timestamp = new Date().toISOString();
		const fileTimestamp = timestamp.replace(/[:.]/g, "-");
		const newSessionFile = join(this.getSessionDir(), `${fileTimestamp}_${newSessionId}.jsonl`);

		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: newSessionId,
			timestamp,
			cwd: this.cwd,
			parentSession: this.persist ? previousSessionFile : undefined,
		};

		// Collect labels for entries in the path
		const pathEntryIds = new Set(pathWithoutLabels.map((e) => e.id));
		const labelsToWrite: Array<{ targetId: string; label: string; timestamp: string }> = [];
		for (const [targetId, label] of this.labelsById) {
			if (pathEntryIds.has(targetId)) {
				labelsToWrite.push({ targetId, label, timestamp: this.labelTimestampsById.get(targetId)! });
			}
		}

		if (this.persist) {
			// Build label entries
			const lastEntryId = pathWithoutLabels[pathWithoutLabels.length - 1]?.id || null;
			let parentId = lastEntryId;
			const labelEntries: LabelEntry[] = [];
			for (const { targetId, label, timestamp: labelTimestamp } of labelsToWrite) {
				const labelEntry: LabelEntry = {
					type: "label",
					id: generateId(new Set(pathEntryIds)),
					parentId,
					timestamp: labelTimestamp,
					targetId,
					label,
				};
				pathEntryIds.add(labelEntry.id);
				labelEntries.push(labelEntry);
				parentId = labelEntry.id;
			}

			this.fileEntries = [header, ...pathWithoutLabels, ...labelEntries];
			this.sessionId = newSessionId;
			this.sessionFile = newSessionFile;
			this._buildIndex();

			// Use the same rule as _persist(): write now if the branched path already
			// has a conversation, otherwise let _persist() create the file later.
			if (this._hasConversation()) {
				this._rewriteFile();
				this.flushed = true;
			} else {
				this.flushed = false;
			}

			return newSessionFile;
		}

		// In-memory mode: replace current session with the path + labels
		const labelEntries: LabelEntry[] = [];
		let parentId = pathWithoutLabels[pathWithoutLabels.length - 1]?.id || null;
		for (const { targetId, label, timestamp: labelTimestamp } of labelsToWrite) {
			const labelEntry: LabelEntry = {
				type: "label",
				id: generateId(new Set([...pathEntryIds, ...labelEntries.map((e) => e.id)])),
				parentId,
				timestamp: labelTimestamp,
				targetId,
				label,
			};
			labelEntries.push(labelEntry);
			parentId = labelEntry.id;
		}
		this.fileEntries = [header, ...pathWithoutLabels, ...labelEntries];
		this.sessionId = newSessionId;
		this._buildIndex();
		return undefined;
	}

	/**
	 * Create a new session.
	 * @param cwd Working directory (stored in session header)
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.pi/agent/sessions/<encoded-cwd>/).
	 */
	static create(cwd: string, sessionDir?: string, options?: NewSessionOptions): SessionManager {
		return new SessionManager(cwd, sessionDir, undefined, true, options);
	}

	/**
	 * Open a specific session file.
	 * @param path Path to session file
	 * @param sessionDir Optional session directory for /new, /fork and /clone. If omitted, uses the default of the
	 *   session's cwd (~/.pi/agent/sessions/<encoded-cwd>/), wherever the file itself is.
	 * @param cwdOverride Optional cwd override instead of the session header cwd.
	 */
	static open(path: string, sessionDir?: string, cwdOverride?: string): SessionManager {
		const resolvedPath = resolvePath(path);
		let header: SessionHeader | null = null;
		let preloadedFileEntries: FileEntry[] | undefined;
		if (cwdOverride === undefined && existsSync(resolvedPath)) {
			try {
				header = readSessionHeader(resolvedPath);
			} catch (error) {
				if (!(error instanceof SessionHeaderScanLimitError)) throw error;
				// The bounded scan is only a discovery optimization. A full load remains
				// authoritative for legacy files with very large headers or prefixes.
				preloadedFileEntries = loadEntriesFromFile(resolvedPath);
				const firstEntry = preloadedFileEntries[0];
				header = firstEntry?.type === "session" ? firstEntry : null;
			}
		}
		const cwd = cwdOverride ?? (header ? getSessionHeaderCwd(header) : undefined) ?? process.cwd();
		return new SessionManager(cwd, sessionDir, resolvedPath, true, undefined, preloadedFileEntries);
	}

	/**
	 * Continue the most recent session, or create new if none.
	 * @param cwd Working directory
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.pi/agent/sessions/<encoded-cwd>/).
	 */
	static continueRecent(cwd: string, sessionDir?: string): SessionManager {
		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
		const filterCwd = sessionDir !== undefined && !pathsEqual(dir, getDefaultSessionDirPath(cwd));
		const mostRecent = findMostRecentSession(dir, filterCwd ? cwd : undefined);
		if (mostRecent) {
			return new SessionManager(cwd, sessionDir, mostRecent, true);
		}
		return new SessionManager(cwd, sessionDir, undefined, true);
	}

	/** Create an in-memory session (no file persistence), optionally from entries held outside the filesystem. */
	static inMemory(cwd: string = process.cwd(), options?: NewSessionOptions, entries?: FileEntry[]): SessionManager {
		// Treat caller-supplied rows like journal input. Capture getters and opaque data
		// as JSON before migration or freezing, without applying new-append validation to legacy rows.
		const snapshots = entries?.map((entry) => JSON.parse(JSON.stringify(entry)) as FileEntry);
		return new SessionManager(cwd, undefined, undefined, false, options, snapshots);
	}

	/**
	 * Fork a session from another project directory into the current project.
	 * Creates a new session in the target cwd with the full history from the source session.
	 * @param sourcePath Path to the source session file
	 * @param targetCwd Target working directory (where the new session will be stored)
	 * @param sessionDir Optional session directory. If omitted, uses default for targetCwd.
	 */
	static forkFrom(
		sourcePath: string,
		targetCwd: string,
		sessionDir?: string,
		options?: NewSessionOptions,
	): SessionManager {
		const resolvedSourcePath = resolvePath(sourcePath);
		const resolvedTargetCwd = resolvePath(targetCwd);
		const sourceEntries = loadEntriesFromFile(resolvedSourcePath);
		if (sourceEntries.length === 0) {
			throw new Error(`Cannot fork: source session file is empty or invalid: ${resolvedSourcePath}`);
		}

		const sourceHeader = sourceEntries.find((e) => e.type === "session") as SessionHeader | undefined;
		if (!sourceHeader) {
			throw new Error(`Cannot fork: source session has no header: ${resolvedSourcePath}`);
		}

		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(resolvedTargetCwd);
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}

		// Create new session file with new ID but forked content
		if (options?.id !== undefined) {
			assertValidSessionId(options.id);
		}
		const newSessionId = options?.id ?? createSessionId();
		const timestamp = new Date().toISOString();
		const fileTimestamp = timestamp.replace(/[:.]/g, "-");
		const newSessionFile = join(dir, `${fileTimestamp}_${newSessionId}.jsonl`);

		// Write new header pointing to source as parent, with updated cwd
		const newHeader: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: newSessionId,
			timestamp,
			cwd: resolvedTargetCwd,
			parentSession: resolvedSourcePath,
			...sessionLaunchFacts(options?.launch),
		};
		// Write the header and all non-header entries through one fd. Reopening the file per entry
		// is slow where open/close is expensive (e.g. filesystem security monitors).
		const fd = openSync(newSessionFile, "wx");
		try {
			writeFileSync(fd, `${JSON.stringify(newHeader)}\n`);
			for (const entry of sourceEntries) {
				if (entry.type !== "session") {
					writeFileSync(fd, `${JSON.stringify(entry)}\n`);
				}
			}
		} finally {
			closeSync(fd);
		}

		return new SessionManager(resolvedTargetCwd, sessionDir, newSessionFile, true);
	}

	/**
	 * Find an exact session ID without loading transcript bodies.
	 * @param cwd Working directory (used to compute default session directory)
	 * @param id Exact session ID
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.pi/agent/sessions/<encoded-cwd>/).
	 */
	static findById(cwd: string, id: string, sessionDir?: string): string | undefined {
		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
		const filterCwd = sessionDir !== undefined && !pathsEqual(dir, getDefaultSessionDirPath(cwd));
		const resolvedCwd = resolvePath(cwd);

		try {
			for (const file of readdirSync(dir)) {
				if (!isDiscoverableSessionFileName(file)) continue;
				const path = join(dir, file);
				const header = readSessionHeaderForDiscovery(path);
				if (header?.id !== id) continue;
				if (filterCwd && !sessionCwdMatches(getSessionHeaderCwd(header), resolvedCwd)) continue;
				return path;
			}
		} catch {
			// Exact session discovery is best-effort, matching list().
		}
		return undefined;
	}

	/**
	 * List all sessions for a directory.
	 * @param cwd Working directory (used to compute default session directory)
	 * @param sessionDir Optional session directory. If omitted, uses default (~/.pi/agent/sessions/<encoded-cwd>/).
	 * @param onProgress Optional callback for progress updates (loaded, total)
	 */
	static async list(
		cwd: string,
		sessionDir?: string,
		onProgress?: SessionListProgress,
		signal?: AbortSignal,
	): Promise<SessionInfo[]> {
		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
		const filterCwd = sessionDir !== undefined && !pathsEqual(dir, getDefaultSessionDirPath(cwd));
		const resolvedCwd = resolvePath(cwd);
		const includeSession = (session: SessionInfo) =>
			session.unreadable !== undefined || !filterCwd || sessionCwdMatches(session.cwd, resolvedCwd);
		const progress: SessionListProgress | undefined = onProgress
			? (loaded, total, partialSessions) => onProgress(loaded, total, partialSessions?.filter(includeSession))
			: undefined;
		const sessions = (await listSessionsFromDir(dir, progress, signal)).filter(includeSession);
		return sortSessionInfos(sessions);
	}

	/**
	 * List all sessions across all project directories.
	 * @param onProgress Optional callback for progress updates (loaded, total)
	 */
	static async listAll(onProgress?: SessionListProgress, signal?: AbortSignal): Promise<SessionInfo[]>;
	static async listAll(
		sessionDir?: string,
		onProgress?: SessionListProgress,
		signal?: AbortSignal,
	): Promise<SessionInfo[]>;
	static async listAll(
		sessionDirOrOnProgress?: string | SessionListProgress,
		onProgressOrSignal?: SessionListProgress | AbortSignal,
		signal?: AbortSignal,
	): Promise<SessionInfo[]> {
		const customSessionDir =
			typeof sessionDirOrOnProgress === "string" ? normalizePath(sessionDirOrOnProgress) : undefined;
		const progress =
			typeof sessionDirOrOnProgress === "function"
				? sessionDirOrOnProgress
				: typeof onProgressOrSignal === "function"
					? onProgressOrSignal
					: undefined;
		const abortSignal =
			typeof sessionDirOrOnProgress === "string" || typeof onProgressOrSignal === "function"
				? signal
				: (onProgressOrSignal ?? signal);
		abortSignal?.throwIfAborted();
		if (customSessionDir) {
			return sortSessionInfos(await listSessionsFromDir(customSessionDir, progress, abortSignal));
		}

		const sessionsDir = getSessionsDir();

		try {
			if (!existsSync(sessionsDir)) return [];
			const entries = await readdir(sessionsDir, { withFileTypes: true });
			const dirs = entries
				.filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
				.map((entry) => join(sessionsDir, entry.name));

			const dirFiles = await mapWithConcurrency(
				dirs,
				MAX_CONCURRENT_SESSION_DISCOVERY_LOADS,
				async (dir) => {
					try {
						return (await readdir(dir)).filter(isDiscoverableSessionFileName).map((file) => join(dir, file));
					} catch {
						return [];
					}
				},
				abortSignal,
			);
			const allFiles = dirFiles.flat();
			const candidates = await mapWithConcurrency(
				allFiles,
				MAX_CONCURRENT_SESSION_DISCOVERY_LOADS,
				async (path): Promise<SessionFileCandidate> => {
					try {
						return { path, stats: await stat(path) };
					} catch {
						return { path };
					}
				},
				abortSignal,
			);
			candidates.sort(
				(a, b) =>
					(b.stats?.mtimeMs ?? Number.NEGATIVE_INFINITY) - (a.stats?.mtimeMs ?? Number.NEGATIVE_INFINITY) ||
					basename(b.path).localeCompare(basename(a.path)),
			);

			const totalFiles = candidates.length;
			let loaded = 0;
			let firstCandidateLoaded = false;
			const partialSessions: SessionInfo[] = [];
			const results = await buildSessionInfosWithConcurrency(
				candidates,
				(info, index) => {
					loaded++;
					if (index === 0) firstCandidateLoaded = true;
					if (info) partialSessions.push(info);
					const publishPartial =
						firstCandidateLoaded &&
						(index === 0 || loaded % ALL_SESSION_LIST_PUBLISH_INTERVAL === 0 || loaded === totalFiles);
					progress?.(loaded, totalFiles, publishPartial ? sortSessionInfos([...partialSessions]) : undefined);
				},
				abortSignal,
			);

			return sortSessionInfos(results.filter((info): info is SessionInfo => info !== null));
		} catch {
			abortSignal?.throwIfAborted();
			return [];
		}
	}
}

/**
 * AgentSession - Core abstraction for agent lifecycle and session management.
 *
 * This class is shared between all run modes (interactive, print, rpc).
 * It encapsulates:
 * - Agent state access
 * - Event subscription with automatic session persistence
 * - Model and thinking level management
 * - Compaction (manual and auto)
 * - Bash execution
 * - Session switching and branching
 *
 * Modes use this class and add their own I/O layer on top.
 */

import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import {
	type AfterToolCallContext,
	type AfterToolCallResult,
	type Agent,
	type AgentContext,
	type AgentEvent,
	type AgentMessage,
	type AgentState,
	type AgentTool,
	type AgentToolCallOutcome,
	type BeforeToolCallContext,
	type BeforeToolCallResult,
	type PrepareNextTurnContext,
	runToolCall,
	type StreamFn,
	type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import {
	contentText,
	DEFAULT_MAX_AGENT_RETRY_DELAY_MS,
	getCurrentSystemMessage,
	getCurrentTools,
	getPromptCacheTtlMs,
	retryDelayMs,
} from "@earendil-works/pi-ai";
import type {
	AssistantMessage,
	AudioContent,
	AuthResult,
	ImageContent,
	Model,
	ProviderHeaders,
	SystemMessage,
	TextContent,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "@earendil-works/pi-ai/compat";
import {
	clampThinkingLevel,
	cleanupSessionResources,
	getSupportedThinkingLevels,
	isContentPolicyRefusalMessage,
	isContextOverflow,
	isProviderContentPolicyRefusal,
	isRecoverableLength,
	isRetryableAssistantError,
	modelsAreEqual,
	type RetryCallbacks,
	resetApiProviders,
	streamSimple,
} from "@earendil-works/pi-ai/compat";
import type { PasteRange } from "@earendil-works/pi-tui";
import { getThemeByName, theme } from "../modes/interactive/theme/theme.ts";
import { stripFrontmatter } from "../utils/frontmatter.ts";
import { processImage } from "../utils/image-process.ts";
import { sleep } from "../utils/sleep.ts";
import { normalizeToolResultImages } from "../utils/tool-result-images.ts";

export const UNSENT_QUEUE_CUSTOM_ENTRY = "unsent_queue";
import {
	attachActivityFacts,
	getActivityFacts,
	invalidateActivityFacts,
	prepareActivityBinding,
} from "./activity-facts.ts";
import { validClock } from "./activity-timeline.ts";
import { formatNoApiKeyFoundMessage, formatNoModelSelectedMessage } from "./auth-guidance.ts";
import { type BashResult, executeBashWithOperations } from "./bash-executor.ts";
import { generateBugReportSummary } from "./bug-report.ts";
import type { CacheWarmer, CacheWarmingStatus } from "./cache-warmer.ts";
import {
	attemptCachedCompaction,
	buildCachedSummaryInstructionText,
	CACHED_COMPACTION_SERIALIZER_VERSION,
	CACHED_COMPACTION_STRATEGY_VERSION,
	CachedCompactionTelemetryRecorder,
	type CachedSummaryCheckpointDetails,
	type CompactionDetails,
	type CompactionPreparation,
	type CompactionResult,
	calculateContextTokens,
	collectEntriesForBranchSummary,
	compact,
	computeRouteFingerprint,
	DEFAULT_COMPACTION_SETTINGS,
	estimateProjectedContextTokens,
	estimateTokens,
	extractBoundaryAnchor,
	generateBranchSummary,
	LastRequestCapture,
	loadRouteApprovals,
	matchRouteApproval,
	planCachedCompaction,
	prepareCompaction,
	resolveCachedCompactionTelemetryDirectory,
	resolveRuntimeBuildId,
	RuntimeRouteSuspension,
	shouldCompact,
	usageToTelemetryUsage,
} from "./compaction/index.ts";
import {
	getSummaryUsage,
	pickSummaryStageAttribution,
	type SummaryStageAttribution,
	SummaryRequestBudget,
} from "./compaction/summary-recovery.ts";
import { DEFAULT_THINKING_LEVEL, THINKING_LEVEL_OPTIONS } from "./defaults.ts";
import { exportSessionToHtml, type ToolHtmlRenderer } from "./export-html/index.ts";
import { createToolHtmlRenderer } from "./export-html/tool-renderer.ts";
import {
	type AgentActivityOutcome,
	type BoundaryContextPreview,
	type ContextUsage,
	type ExecuteToolOptions,
	type ExtensionCommandContextActions,
	type ExtensionErrorListener,
	type ExtensionMode,
	ExtensionRunner,
	type ExtensionUIContext,
	type InputSource,
	type MessageEndEvent,
	type MessageStartEvent,
	type MessageUpdateEvent,
	type ModelErrorReason,
	type ReplacedSessionContext,
	type SessionBeforeCompactResult,
	type SessionBeforeTreeResult,
	type SessionBoundaryDraft,
	type SessionCompactFailedEvent,
	type SessionStartEvent,
	type ShutdownHandler,
	type ToolDefinition,
	type ToolExecutionEndEvent,
	type ToolExecutionStartEvent,
	type ToolExecutionUpdateEvent,
	type ToolExposure,
	type ToolInfo,
	type ToolLoadout,
	type TreePreparation,
	type TurnStartEvent,
	wrapRegisteredTools,
} from "./extensions/index.ts";
import { type BeforeAgentStartTrigger, emitSessionShutdownEvent } from "./extensions/runner.ts";
import {
	attachCapturedProviderResponse,
	type CapturedProviderResponse,
} from "./provider-response-capture.ts";
import { createToolNameMatcher, isMcpToolName } from "./mcp-servers.ts";
import { type BashExecutionMessage, type CompactionTokenFacts, type CustomMessage, convertToLlm } from "./messages.ts";
import { ModelRegistry } from "./model-registry.ts";
import { findExactModelReferenceMatch } from "./model-resolver.ts";
import type { ModelRuntime } from "./model-runtime.ts";
import { NestedToolCallRunner } from "./nested-tool-calls.ts";
import { expandPromptTemplate, type PromptTemplate } from "./prompt-templates.ts";
import { describeRepeatedCall, type LoopCallRecord, type LoopShape, RepeatedToolCalls } from "./repeated-tool-calls.ts";
import type { ResourceExtensionPaths, ResourceLoader } from "./resource-loader.ts";
import { type ResponseMetrics, ResponseMetricsTracker, responseMetricsView } from "./response-metrics.ts";
import { exportSessionToJsonl } from "./session-export.ts";
import {
	type BranchSummaryEntry,
	type CompactionEntry,
	type ContextEditEntry,
	type SessionEntry,
	SessionManager,
	type SessionProjection,
} from "./session-manager.ts";
import {
	applyToolModifiers,
	type CacheWarmingMode,
	DEFAULT_TOOL_NAMES,
	type SettingsManager,
} from "./settings-manager.ts";
import type { SlashCommandInfo } from "./slash-commands.ts";
import { BUILTIN_PATH_PREFIX, createSyntheticSourceInfo, isSyntheticPath, type SourceInfo } from "./source-info.ts";
import {
	buildSystemPrompt,
	buildSystemPromptSections,
	diffSystemPromptSections,
	type NormalizedBuildSystemPromptOptions,
	normalizeBuildSystemPromptOptions,
	type SystemPromptModel,
} from "./system-prompt.ts";
import { type RecordedThinkingTimings, THINKING_TIMINGS_VERSION, type ThinkingPartTiming } from "./thinking-timings.ts";
import { type BashOperations, createLocalBashOperations } from "./tools/bash.ts";
import { createAllToolDefinitions } from "./tools/index.ts";
import { createToolDefinitionFromAgentTool } from "./tools/tool-definition-wrapper.ts";
import {
	abortedUsageNote,
	combineUsage,
	discardedUsageNote,
	errorUsageNote,
	hasReportedUsage,
} from "./usage-totals.ts";
import {
	getBranchSelection,
	getVirtualModelState,
	isVirtualModel,
	VIRTUAL_MODEL_STATE_ENTRY,
	type VirtualModelStateData,
} from "./virtual-models.ts";

/** Validate a session working-context ceiling; `undefined` and `null` mean the model's own. */
function validateContextLimit(value: number | null | undefined): number | null {
	if (value === undefined || value === null) return null;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
		throw new Error(`Invalid context limit ${String(value)}; expected a positive integer number of tokens.`);
	}
	return value;
}

/**
 * Stream functions that resolve auth through a given ModelRuntime themselves, such as the one
 * createAgentSession installs. Summaries sent through them must not pass pre-resolved credentials:
 * the runtime would take them as an explicit API key instead of the stored OAuth login (#11520).
 */
const runtimeStreamFunctions = new WeakMap<StreamFn, ModelRuntime>();

/** Mark `streamFn` as resolving auth through `modelRuntime` on its own. */
export function markRuntimeStreamFunction(streamFn: StreamFn, modelRuntime: ModelRuntime): void {
	runtimeStreamFunctions.set(streamFn, modelRuntime);
}

/**
 * How long a send-now gives a compaction-only interrupt to stop before it keeps the queue.
 *
 * A compaction is aborted synchronously and a healthy one stops at its next await, so this is long
 * enough for the abort to land and short enough that a compaction which ignores it does not hold a
 * user's Ctrl+Enter.
 */
const COMPACTION_ABORT_GRACE_MS = 1_000;

// ============================================================================
// Skill Block Parsing
// ============================================================================

/** Parsed skill block from a user message */
export interface ParsedSkillBlock {
	name: string;
	location: string;
	content: string;
	userMessage: string | undefined;
}

/**
 * Parse a skill block from message text.
 * Returns null if the text doesn't contain a skill block.
 */
export function parseSkillBlock(text: string): ParsedSkillBlock | null {
	const match = text.match(/^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/);
	if (!match) return null;
	return {
		name: match[1],
		location: match[2],
		content: match[3],
		userMessage: match[4]?.trim() || undefined,
	};
}

export type ImmediatePromptDelivery = "undelivered" | "delivered" | "handled";

/**
 * One immediate send as its caller sees it.
 *
 * `delivery` settles when the send's messages reach the transcript (or an extension handles the
 * input, or the send ends without either); the promise itself settles when the turn it started
 * settles. A caller that shows progress needs both: delivery is the news, the turn is the wait.
 */
export interface ImmediatePromptSend extends Promise<void> {
	readonly delivery: Promise<ImmediatePromptDelivery>;
}

export class ImmediatePromptError extends Error {
	readonly delivery: ImmediatePromptDelivery;
	readonly cancelled: boolean;

	constructor(message: string, delivery: ImmediatePromptDelivery, cancelled = false) {
		super(message);
		this.delivery = delivery;
		this.cancelled = cancelled;
		this.name = "ImmediatePromptError";
	}
}

export class ImmediatePromptCancelledError extends ImmediatePromptError {
	constructor(delivery: ImmediatePromptDelivery = "undelivered") {
		super("Immediate prompt was cancelled", delivery, true);
		this.name = "ImmediatePromptCancelledError";
	}
}

/**
 * A prompt found no free run: another run acquired the session between the caller's streaming check
 * and the run acquisition. Nothing was delivered, so the caller may retry at the next turn boundary.
 */
export class AgentBusyError extends Error {
	constructor() {
		super("Agent is already processing.");
		this.name = "AgentBusyError";
	}
}

/** A graceful stop refused a new run; the current operation was not aborted. */
export class SessionStoppedError extends Error {
	constructor() {
		super("Session has been stopped; resume in a new session runtime.");
		this.name = "SessionStoppedError";
	}
}

/** Tool execution events of calls a tool made through `ctx.executeTool()` carry `parentToolCallId`. */
type WithParentToolCallId<E> = E extends {
	type: "tool_execution_start" | "tool_execution_update" | "tool_execution_end";
}
	? E & { parentToolCallId?: string }
	: E;

/** Session-specific events that extend the core AgentEvent */
export type AgentSessionEvent =
	| WithParentToolCallId<Exclude<AgentEvent, { type: "agent_end" }>>
	| {
			type: "agent_end";
			messages: AgentMessage[];
			willRetry: boolean;
	  }
	| { type: "agent_settled"; aborted: boolean }
	| {
			type: "queue_update";
			steering: readonly string[];
			followUp: readonly string[];
			/** One line saying why restored queue entries are held and what sends them. */
			notice?: string;
	  }
	| { type: "compaction_start"; reason: "manual" | "threshold" | "overflow" }
	| { type: "entry_appended"; entry: SessionEntry }
	| { type: "session_info_changed"; name: string | undefined }
	| { type: "thinking_level_changed"; level: ThinkingLevel }
	| { type: "context_limit_changed"; contextLimit: number | null }
	| {
			type: "model_fallback";
			fromModel: Model<any>;
			toModel: Model<any>;
			reason: ModelErrorReason;
	  }
	| {
			type: "model_context_shrink_warning";
			warning: string;
			estimatedTokens: number;
			windowTokens: number;
	  }
	| {
			type: "compaction_end";
			reason: "manual" | "threshold" | "overflow";
			result: CompactionResult | undefined;
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
	  }
	| {
			type: "hook_stall";
			/** The extension whose handler held the event. */
			extensionPath: string;
			/** The settlement-critical event it held (`agent_end`, `turn_end`, `agent_settled`). */
			event: string;
			durationMs: number;
			notice: string;
	  }
	| {
			type: "tool_call_stall";
			/** The tool call that is still open. */
			toolCallId: string;
			/** Its tool name, as the transcript shows it. */
			toolName: string;
			/** How long it had been open when the notice was written. */
			durationMs: number;
			/** The bound it passed, from `liveness.toolCallWarnMs`. */
			thresholdMs: number;
			/** One line naming the tool, its duration and the owner's way out. */
			notice: string;
	  }
	| {
			/** The run was ended or recovered because the model entered a detected loop (`repeatedToolCalls`). */
			type: "loop_detected";
			shape: LoopShape;
			action: "recovered" | "ended";
			toolName: string;
			args: unknown;
			/** How many calls or turns in the loop, the ending one included. */
			streak: number;
			/** Entry id backed up to when `action === "recovered"`. */
			backedUpToEntryId?: string;
			/** Context tokens before recovery compaction when `action === "recovered"`. */
			tokensBefore?: number;
			/** Context tokens after recovery compaction when `action === "recovered"`. */
			tokensAfter?: number;
	  }
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	| {
			type: "summarization_retry_scheduled";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| { type: "summarization_retry_attempt_start"; source: "branchSummary" }
	| {
			type: "summarization_retry_attempt_start";
			source: "compaction";
			reason: "manual" | "threshold" | "overflow";
	  }
	| { type: "summarization_retry_finished" }
	| { type: "bash_execution_update"; id?: string; delta: string };

/** Listener function for agent session events */
export type AgentSessionEventListener = (event: AgentSessionEvent) => void;

// ============================================================================
// Types
// ============================================================================

function withoutDeletedHeaders(headers: ProviderHeaders | undefined): Record<string, string> | undefined {
	return headers
		? Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== null))
		: undefined;
}

export interface AgentSessionConfig {
	agent: Agent;
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	cwd: string;
	/** Models to cycle through with Ctrl+P (from --models flag) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	/** Resource loader for extensions, skills, prompts, themes, context files, and system prompt */
	resourceLoader: ResourceLoader;
	/** SDK custom tools registered outside extensions */
	customTools?: ToolDefinition[];
	/** Canonical model/auth runtime used by coding-agent internals. */
	modelRuntime: ModelRuntime;
	/** Keeps the prompt cache entry of the last session request warm. */
	cacheWarmer?: Pick<CacheWarmer, "cancel" | "status" | "onAgentSettled" | "onModeChanged" | "onWarmed">;
	/** In-memory capture of the last successful live request for cache-preserving compaction. */
	lastRequestCapture?: LastRequestCapture;
	/** Initial active built-in tool names. Default: [read, bash, edit, write] */
	initialActiveToolNames?: string[];
	/**
	 * Whether the initial tools come from the `defaultTools` setting. When true, a resumed session
	 * replaces them with the loadout its transcript records, with `defaultToolModifiers` applied, and
	 * reload activates tools newly added to the setting. Tools removed from it stay active.
	 */
	usesDefaultTools?: boolean;
	/**
	 * `+name`/`-name` entries applied on top of the `defaultTools` setting, from `--tools`. Reload
	 * applies them to the reloaded setting too, so a removed tool stays removed.
	 */
	defaultToolModifiers?: string[];
	/**
	 * Optional allowlist of tool names or patterns (`*` matches any characters). When provided, only
	 * matching tools are exposed. A non-empty list without `mcp__` entries also keeps MCP tools
	 * registered for codemode and tool_search; only tool_search can declare them. An empty list
	 * exposes no tools.
	 */
	allowedToolNames?: string[];
	/** Optional denylist of tool names or patterns. When provided, matching tools are not exposed. */
	excludedToolNames?: string[];
	/**
	 * Override base tools (useful for custom runtimes).
	 *
	 * These are synthesized into minimal ToolDefinitions internally so AgentSession can keep
	 * a definition-first registry even when callers provide plain AgentTool instances.
	 */
	baseToolsOverride?: Record<string, AgentTool>;
	/** Mutable ref used by Agent to access the current ExtensionRunner */
	extensionRunnerRef?: { current?: ExtensionRunner };
	/** Mutable ref populated by core `onResponse` so every assistant message records wire headers even with `--no-extensions`. */
	pendingProviderResponseRef?: { current: CapturedProviderResponse | null };
	/** Session start event metadata emitted when extensions bind to this runtime. */
	sessionStartEvent?: SessionStartEvent;
	/**
	 * Working-context ceiling for this session, restored from the session when the launch names
	 * none. `null` uses the model's own working window. It changes compaction and context
	 * reporting only; the model's physical `contextWindow` still fits provider requests.
	 */
	contextLimit?: number | null;
}

export interface ExtensionBindings {
	uiContext?: ExtensionUIContext;
	mode?: ExtensionMode;
	commandContextActions?: ExtensionCommandContextActions;
	abortHandler?: () => void;
	shutdownHandler?: ShutdownHandler;
	onError?: ExtensionErrorListener;
}

export type QueuedInputDisposition = "handled" | "queued";
export type PromptDisposition = QueuedInputDisposition | "started";

/** Options for AgentSession.prompt() */
export interface PromptOptions {
	/** Whether to dispatch extension commands and expand skill commands and prompt templates (default: true) */
	expandPromptTemplates?: boolean;
	/** Hide an extension-generated prompt in the transcript without changing its model content. */
	display?: boolean;
	/** Image attachments */
	images?: ImageContent[];
	/** Audio attachments */
	audios?: AudioContent[];
	/** When streaming, how to queue the message: "steer" (interrupt) or "followUp" (wait). Required if streaming. */
	streamingBehavior?: "steer" | "followUp";
	/** Source of input for extension input event handlers. Defaults to "interactive". */
	source?: InputSource;
	/**
	 * UTF-16 ranges of the text that the editor showed as large-paste markers. Display-only; dropped if
	 * input handlers, skill commands or prompt templates change the text.
	 */
	pasteRanges?: PasteRange[];
	/** Internal hook used by RPC mode to observe how an accepted prompt was dispatched. Not called if the prompt is rejected. */
	preflightResult?: (disposition: PromptDisposition) => void;
}

type ImmediatePromptAction =
	| { type: "prompt"; text: string; options?: PromptOptions }
	| { type: "custom"; message: CustomMessage }
	| { type: "customPreparation"; preparation: CustomPromptPreparation };

type AgentQueueSnapshot = { steering: AgentMessage[]; followUp: AgentMessage[] };
/** A queued user prompt chosen for immediate promotion, with its original queue kind. */
export type ImmediatePromptSelection = {
	message: Extract<AgentMessage, { role: "user" }>;
	mode: "steer" | "followUp";
};
type ImmediatePromptFailure = { error: unknown };

interface PromotedPromptInputs {
	deferredQueues?: AgentQueueSnapshot;
	nextTurnMessages?: CustomMessage[];
}

interface PreparedPromptTurn {
	additionalMessages: AgentMessage[];
	systemPromptOptions: NormalizedBuildSystemPromptOptions;
	handlerEditedTools: boolean;
}

interface CustomPromptPreparation {
	message: CustomMessage;
	messages: CustomMessage[];
	abortRequested: boolean;
	immediateTransition?: ImmediatePromptTransition;
	handoffMessages?: AgentMessage[];
	turnStart?: PreparedPromptTurn;
	failure?: ImmediatePromptFailure;
	resumePreflight: Promise<void>;
	resolveResumePreflight: () => void;
	handoffReady: Promise<void>;
	resolveHandoffReady: () => void;
}

interface ImmediatePromptTransition {
	generation: number;
	queueEpoch: number;
	delivery: ImmediatePromptDelivery;
	/** Told once, when delivery is decided; the caller's send-now stops guarding at that point. */
	onDeliveryDecided?: (delivery: ImmediatePromptDelivery) => void;
	deliveryMessage?: AgentMessage;
	primaryMessageStarted?: boolean;
	selectedMessage?: AgentMessage;
	selectedQueueMode?: "steer" | "followUp";
	/** The batch promotion's delivery evidence, in promotion order. */
	deliveryBatch?: AgentMessage[];
	/** Receipts for {@link deliveryBatch}: the first start of each promoted prompt is its primary. */
	startedDeliveryBatch?: Set<AgentMessage>;
	/** Batch-promoted prompts by identity, so a start retires the right projection with the right mode. */
	selectedQueueModes?: Map<AgentMessage, "steer" | "followUp">;
	acceptingOwnedQueueActions?: boolean;
	ownedQueues?: AgentQueueSnapshot;
	liveOwnedQueues?: AgentQueueSnapshot;
	messageCountsBeforeQueueSnapshot?: Map<AgentMessage, number>;
	restoreQueues?: AgentQueueSnapshot;
	/** The transition is inside an interrupt that has no agent run to stop, only a compaction. */
	interruptingCompactionOnly?: boolean;
	isolationRequired?: boolean;
	actionFailure?: ImmediatePromptFailure;
	actions: ImmediatePromptAction[];
}

/** Options for model/thinking mutations. */
export interface ModelMutationOptions {
	/** Persist the new value to global defaults. Defaults to session-only. */
	persist?: boolean;
}

/** Result from cycleModel() */
export interface ModelCycleResult {
	model: Model<any>;
	thinkingLevel: ThinkingLevel;
	/** Whether cycling through scoped models (--models flag) or all available */
	isScoped: boolean;
}

/** Session statistics for /session command */
export interface SessionStats {
	sessionFile: string | undefined;
	sessionId: string;
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	contextUsage?: ContextUsage;
}

interface ToolDefinitionEntry {
	definition: ToolDefinition;
	sourceInfo: SourceInfo;
}

function estimateMessagesTokens(messages: AgentMessage[]): number {
	let tokens = 0;
	for (const message of messages) {
		tokens += estimateTokens(message);
	}
	return tokens;
}

/** Where the leaf moves when the tree is navigated to an entry. */
export interface TreeNavigationTarget {
	/** New leaf, or null for the root */
	newLeafId: string | null;
	/** Text of a selected user or custom message, put back in the editor */
	editorText?: string;
}

/**
 * Resolve where the leaf moves when navigating the tree to an entry. A user or custom message
 * moves the leaf to its parent and returns its text for the editor; any other entry becomes the leaf.
 */
export function resolveTreeNavigationTarget(entry: SessionEntry): TreeNavigationTarget {
	if (entry.type === "message" && entry.message.role === "user") {
		return { newLeafId: entry.parentId, editorText: contentText(entry.message.content, "") };
	}
	if (entry.type === "custom_message") {
		return { newLeafId: entry.parentId, editorText: contentText(entry.content, "") };
	}
	return { newLeafId: entry.id };
}

// ============================================================================
// AgentSession Class
// ============================================================================

/**
 * Index of the model to cycle to, or undefined when there is nothing to switch to.
 * When the current model is not in the list (currentIndex -1), forward picks the first
 * entry and backward the last, so a one-entry list still selects its only model.
 */
function getNextCycleIndex(
	currentIndex: number,
	length: number,
	direction: "forward" | "backward",
): number | undefined {
	if (length === 0) return undefined;
	if (currentIndex === -1) return direction === "forward" ? 0 : length - 1;
	if (length === 1) return undefined;
	return direction === "forward" ? (currentIndex + 1) % length : (currentIndex - 1 + length) % length;
}

const MAX_EMPTY_TURN_RETRIES = 1;
const EMPTY_ASSISTANT_TURN_ERROR = "Empty assistant turn (no text or tool calls)";

/**
 * Detect a provider glitch where an assistant turn finishes cleanly without an error
 * or tool call but emits zero visible text (e.g. empty content, whitespace-only text,
 * or thinking-only blocks).
 */
export function isEmptyAssistantTurn(message: AssistantMessage): boolean {
	if (message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "toolUse") {
		return false;
	}
	if (!Array.isArray(message.content) || message.content.length === 0) {
		return true;
	}
	for (const block of message.content) {
		if (block.type === "toolCall") return false;
		if (block.type === "text" && block.text.trim().length > 0) return false;
	}
	return true;
}

export class AgentSession {
	private readonly responseMetricsTracker = new ResponseMetricsTracker();
	private responseMetricsGeneration = 0;
	private readonly responseMetricsByMessage = new WeakMap<AssistantMessage, ResponseMetrics>();
	private responseMetricsSession?: string;
	private responseMetricsEntry?: string;
	/** `thinking_end` clocks of the response now streaming, by content index. */
	private readonly currentThinkingEnds = new Map<number, number>();
	getResponseMetrics(message?: AssistantMessage) {
		if (message) {
			const facts = this.responseMetricsByMessage.get(message);
			return facts ? responseMetricsView(facts) : undefined;
		}
		if (this.responseMetricsSession !== this.sessionManager.getSessionId()) return undefined;
		const facts = this.responseMetricsTracker.snapshot();
		if (facts?.endedAt && this.responseMetricsEntry && this.sessionManager.getLeafId() !== this.responseMetricsEntry) {
			return undefined;
		}
		return facts ? responseMetricsView(facts) : undefined;
	}
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	readonly settingsManager: SettingsManager;

	private _scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;

	// Event subscription state
	private _unsubscribeAgent?: () => void;
	private _eventListeners: AgentSessionEventListener[] = [];
	private _isAgentRunActive = false;
	private _parked = false;

	/** Whether a tool left its call unanswered in this process. */
	get parked(): boolean {
		return this._parked;
	}
	private _promptPreflightCount = 0;
	private _agentRunAbortRequested = false;
	/** A custom-triggered start awaiting hooks; it is busy, but does not own an Agent run yet. */
	private _customPromptPreparation: CustomPromptPreparation | undefined;
	/**
	 * An abandonment has been requested: a run, compaction or branch summary was told to stop.
	 *
	 * Distinct from `_agentRunAbortRequested`, which names the agent run only: a compaction-only
	 * abort must bound its wait too, or `waitForIdle` awaits a promise nothing will resolve.
	 */
	private _abandonmentRequested = false;
	/**
	 * An abandonment timed out, so what it gave up on must not hold a later wait.
	 *
	 * The operation stays registered (its own completion clears it; clearing it here would make the
	 * session claim to be idle while it still runs), but it is no longer waited for.
	 */
	private _abandonedOperation = false;
	private _isInterruptingForImmediatePrompt = false;
	private _idleWaitPromise: Promise<void> | undefined;
	private _resolveIdleWait: (() => void) | undefined;
	private _interruptedOperationWait: ReturnType<typeof Promise.withResolvers<void>> | undefined;
	private _immediatePromptPromise: ImmediatePromptSend | undefined;
	private _immediatePromptTransition: ImmediatePromptTransition | undefined;
	private _immediatePromptGeneration = 0;
	private _immediatePromptQueueEpoch = 0;
	private _activeAgentRunToken: object | undefined;

	/** Tracks pending steering messages for UI display. Removed when delivered. */
	private _steeringMessages: string[] = [];
	/** Tracks pending follow-up messages for UI display. Removed when delivered. */
	private _followUpMessages: string[] = [];
	/** Queued user messages whose images are normalized when they are delivered. */
	private _queuedMessagesWithImages = new WeakSet<AgentMessage>();
	private _queuedUserMessageModes: WeakMap<object, "steer" | "followUp"> | undefined;
	/** Messages queued to be included with the next user prompt as context ("asides"). */
	private _pendingNextTurnMessages: CustomMessage[] = [];
	/** Context-only custom messages queued during a run, flushed once the current turn's tool results are in. */
	private _pendingCustomMessages: CustomMessage[] = [];
	private readonly _printExtensionDeliveries = new Set<Promise<void>>();
	private _printResumeWakes: CustomMessage[] | undefined;

	// Compaction state
	private _compactionAbortController: AbortController | undefined = undefined;
	private _autoCompactionAbortController: AbortController | undefined = undefined;
	private _compactedRequestCheckpoint: { id: string; modelKey: string } | undefined;
	/** Underlying reason from the most recent failed auto-compaction, surfaced by `_compactForNextRequest()`. */
	private _lastAutoCompactionFailure: string | undefined;
	private _overflowRecoveryAttempted = false;

	// Branch summarization state
	private _branchSummaryAbortController: AbortController | undefined = undefined;

	// Retry state
	private _retryAbortController: AbortController | undefined = undefined;
	private _retryAttempt = 0;
	private _emptyTurnRetryAttempt = 0;
	/**
	 * Failed response that the next request repeats, set by auto-retry and overflow recovery. The
	 * retry is routed with it as `failed`, since the context no longer contains it.
	 */
	private _failedResponse: AssistantMessage | undefined;
	private _billingAttempt = 1;
	/** Models already visited by a content-policy fallback during this agent run. */
	private readonly _modelFallbackVisited = new Set<string>();

	// Bash execution state
	private readonly _bashAbortControllers = new Set<AbortController>();
	private _pendingBashMessages: BashExecutionMessage[] = [];

	// Extension system
	private _extensionRunner!: ExtensionRunner;
	private _turnIndex = 0;
	private readonly _entryIdsByMessage = new WeakMap<object, string>();
	private readonly _boundaryDispatchedMessages = new WeakSet<object>();
	private _lastAssistantMessage: AssistantMessage | undefined;
	private _lastActivityOutcome: AgentActivityOutcome = "completed";
	private _isBeforeSettle = false;
	private _abortDuringBeforeSettle = false;
	private _isEmittingAgentSettled = false;
	private readonly _deferredSettledActions: Array<() => Promise<void>> = [];
	/**
	 * Tool calls open past `liveness.toolCallWarnMs`, keyed by tool call id, so each is named once.
	 *
	 * A tool call is the one part of a turn the session does not bound itself: a provider stream has
	 * its own idle timeout, and a tool owns whatever bound it enforces. So the session watches the
	 * call and reports it, and never aborts it.
	 */
	/** The current run of identical tool calls, for `repeatedToolCalls`. */
	private readonly _repeatedToolCalls = new RepeatedToolCalls();
	/** Whether loop recovery (back up, compact, resume) has already run in the current agent run. */
	private _loopRecoveryAttempted = false;
	/** Pending loop recovery to execute after the current agent loop unwinds. */
	private _pendingLoopRecovery:
		| {
				shape: LoopShape;
				toolName: string;
				args: unknown;
				streak: number;
				firstToolCallId?: string;
				firstTurnMessage?: AgentMessage;
				loopCalls: LoopCallRecord[];
		  }
		| undefined;
	/** First assistant message of the current consecutive tool-less turn streak. */
	private _toollessFirstTurnMessage: AgentMessage | undefined;
	private readonly _toolCallWatchdogs = new Map<
		string,
		{ toolName: string; startedAt: number; timer: ReturnType<typeof setTimeout> }
	>();

	private _resourceLoader: ResourceLoader;
	private _customTools: ToolDefinition[];
	private _baseToolDefinitions: Map<string, ToolDefinition> = new Map();
	private _cwd: string;
	private _extensionRunnerRef?: { current?: ExtensionRunner };
	private _pendingProviderResponseRef?: { current: CapturedProviderResponse | null };
	private _initialActiveToolNames?: string[];
	/**
	 * Tools of the restored or reloaded loadout that are not registered yet, such as tools of MCP
	 * servers that are still connecting. They are activated when they are registered, and dropped when
	 * `setActiveToolsByName()` deactivates a tool of that loadout or the next agent run starts.
	 */
	private _pendingToolNames = new Set<string>();
	/** The restored or reloaded loadout that `_pendingToolNames` belongs to. */
	private _restoredToolNames = new Set<string>();
	private _usesDefaultTools: boolean;
	private _defaultToolModifiers: string[];
	/** Matches the `--tools` entries: tool names or patterns. */
	private _allowedTools?: (name: string) => boolean;
	/**
	 * Whether the allowlist filters MCP tools: it is empty (`--no-tools`) or names an MCP tool
	 * (`mcp__*`). Otherwise it keeps MCP tools registered for codemode and tool_search.
	 */
	private _allowlistFiltersMcp = false;
	private _excludedTools?: (name: string) => boolean;
	private _baseToolsOverride?: Record<string, AgentTool>;
	private _sessionStartEvent: SessionStartEvent;
	/** This session's working-context ceiling; see {@link AgentSession.changeContextLimit}. */
	private _contextLimit: number | null;
	private _extensionUIContext?: ExtensionUIContext;
	private _extensionMode: ExtensionMode = "print";
	private _extensionCommandContextActions?: ExtensionCommandContextActions;
	private _extensionAbortHandler?: () => void;
	private _extensionShutdownHandler?: ShutdownHandler;
	private _extensionErrorListener?: ExtensionErrorListener;
	private _extensionErrorUnsubscriber?: () => void;
	// Set by bindExtensions(): reload() restarts extensions only if the host started them.
	private _extensionsBound = false;

	private _modelRuntime: ModelRuntime;
	private _routedModelCache?: {
		revision: number;
		catalog: readonly Model<any>[];
		value: AgentSession["routedModel"];
	};
	private _cacheWarmer?: Pick<CacheWarmer, "cancel" | "status" | "onAgentSettled" | "onModeChanged" | "onWarmed">;
	private readonly _lastRequestCapture: LastRequestCapture;
	private readonly _routeSuspension = new RuntimeRouteSuspension();
	private _cachedTelemetry: CachedCompactionTelemetryRecorder | undefined;

	// Tool registry for extension getTools/setTools
	private _toolRegistry: Map<string, AgentTool> = new Map();
	/** Created on the first `ctx.executeTool()` call. */
	private _nestedToolCalls: NestedToolCallRunner | undefined;
	/** Declared tools whose declarations requests leave out, from `prepareLoadout` hooks. */
	private _hiddenDeclarations: ReadonlySet<string> = new Set();
	private _toolDefinitions: Map<string, ToolDefinitionEntry> = new Map();
	private _toolPromptSnippets: Map<string, string> = new Map();
	private _toolPromptGuidelines: Map<string, string[]> = new Map();

	private _baseSystemPromptOptions!: NormalizedBuildSystemPromptOptions;
	/** Prompt options after before_agent_start mutations for the active run. */
	private _runSystemPromptOptions?: NormalizedBuildSystemPromptOptions;

	constructor(config: AgentSessionConfig) {
		this.agent = config.agent;
		this.sessionManager = config.sessionManager;
		attachActivityFacts(this);
		this.settingsManager = config.settingsManager;
		this._scopedModels = config.scopedModels ?? [];
		this._resourceLoader = config.resourceLoader;
		this._customTools = config.customTools ?? [];
		this._cwd = config.cwd;
		this._modelRuntime = config.modelRuntime;
		this._cacheWarmer = config.cacheWarmer;
		this._lastRequestCapture = config.lastRequestCapture ?? new LastRequestCapture();
		if (this._cacheWarmer) {
			this._cacheWarmer.onWarmed = (entry) => {
				this._emit({ type: "entry_appended", entry });
				this._recordCacheWarmRefresh(entry);
			};
		}
		this._extensionRunnerRef = config.extensionRunnerRef;
		this._pendingProviderResponseRef = config.pendingProviderResponseRef;
		this._initialActiveToolNames = config.initialActiveToolNames;
		this._usesDefaultTools = config.usesDefaultTools ?? false;
		this._defaultToolModifiers = config.defaultToolModifiers ?? [];
		if (config.allowedToolNames) {
			this._allowedTools = createToolNameMatcher(config.allowedToolNames);
			this._allowlistFiltersMcp =
				config.allowedToolNames.length === 0 || config.allowedToolNames.some((entry) => entry.startsWith("mcp__"));
		}
		this._excludedTools = config.excludedToolNames ? createToolNameMatcher(config.excludedToolNames) : undefined;
		this._baseToolsOverride = config.baseToolsOverride;
		this._sessionStartEvent = config.sessionStartEvent ?? { type: "session_start", reason: "startup" };
		this._contextLimit = validateContextLimit(config.contextLimit);

		// Always subscribe to agent events for internal handling
		// (session persistence, extensions, auto-compaction, retry logic)
		this._unsubscribeAgent = this.agent.subscribe(this._handleAgentEvent);
		this._installAgentToolHooks();
		this._installAgentNextTurnRefresh();
		this._installAgentRequestProjection();
		this._installAgentBoundaryHooks();
		this._installHiddenDeclarationsProjection();
		this._installAgentForcedPromptProjection();

		this._buildRuntime({
			activeToolNames: this._initialActiveToolNames,
			includeAllExtensionTools: true,
		});
		if (this._usesDefaultTools) this._restoreToolsFromTranscript(this._defaultToolModifiers);
	}

	get modelRuntime(): ModelRuntime {
		return this._modelRuntime;
	}

	private async _getRequiredRequestAuth(
		model: Model<any>,
		signal?: AbortSignal,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		let result: AuthResult | undefined;
		try {
			result = await this._modelRuntime.getAuth(model, { signal });
		} catch (error) {
			const cause = error instanceof Error ? error.cause : undefined;
			if (cause instanceof Error && cause.message === "authHeader requires a resolved API key") {
				throw new Error(formatNoApiKeyFoundMessage(model.provider));
			}
			throw error;
		}
		if (result && (result.auth.apiKey || result.auth.headers)) {
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
			};
		}

		const isOAuth = this._modelRuntime.isUsingOAuth(model.provider);
		if (isOAuth) {
			throw new Error(
				`Authentication failed for "${model.provider}". ` +
					`Credentials may have expired or network is unavailable. ` +
					`Run '/login ${model.provider}' to re-authenticate.`,
			);
		}
		throw new Error(formatNoApiKeyFoundMessage(model.provider));
	}

	/** Fence every summary request, including retries and later chunks, without aborting a started stream. */
	private _summarizationStream: StreamFn = (model, context, options) => {
		if (this.agent.stopRequested) throw new SessionStoppedError();
		return this.agent.streamFunction(model, context, options);
	};

	private async _getSummarizationRequestAuth(
		selectedModel: Model<any>,
		signal?: AbortSignal,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
		thinkingLevel: ThinkingLevel;
	}> {
		// Route a virtual model first: summaries size their input and output from the model they get.
		const { model, thinkingLevel } = isVirtualModel(selectedModel)
			? await this._modelRuntime.resolveModel(selectedModel, convertToLlm(this.messages), {
					reason: "direct",
					thinkingLevel: this.thinkingLevel,
					signal,
				})
			: { model: selectedModel, thinkingLevel: this.thinkingLevel };
		if (this.agent.streamFunction === streamSimple) {
			return { ...(await this._getRequiredRequestAuth(model, signal)), thinkingLevel };
		}
		if (runtimeStreamFunctions.get(this.agent.streamFunction) === this._modelRuntime) {
			return { model, thinkingLevel };
		}

		try {
			const result = await this._modelRuntime.getAuth(model, { signal });
			if (!result) return { model, thinkingLevel };
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
				thinkingLevel,
			};
		} catch (error) {
			if (signal?.aborted) throw error;
			return { model, thinkingLevel };
		}
	}

	/**
	 * The model whose limits apply to `message`, or undefined when the message came from another
	 * model. Under a virtual selection, that is the physical model that produced it.
	 */
	private _modelForMessage(message: AssistantMessage): Model<any> | undefined {
		const model = this.model;
		if (model && isVirtualModel(model)) return this._modelRuntime.getPhysicalModel(message.provider, message.model);
		return model?.provider === message.provider && (model.wireId ?? model.id) === message.model ? model : undefined;
	}

	/** Record the live model and thinking level on the current branch, so a resume restores them. */
	private _recordSelection(): void {
		const branch = this.sessionManager.getBranch();
		this._recordModelSelection(branch);
		this._recordThinkingLevel(branch);
	}

	/**
	 * Record the model on the current branch when the branch implies another one. Tree navigation
	 * can leave the latest `model_change` on another branch; responses cannot record a virtual
	 * selection because they name physical models. Responses do record a physical selection unless
	 * the branch holds a virtual one; checking a physical selection against responses would record
	 * it on every prompt while `prepareRequest` redirects to another model.
	 */
	private _recordModelSelection(branch: SessionEntry[]): void {
		const model = this.model;
		if (!model) return;
		const getModel = (provider: string, modelId: string) => this._modelRuntime.getModel(provider, modelId);
		const recorded = getBranchSelection(branch, getModel);
		if (!recorded || (recorded.provider === model.provider && recorded.modelId === model.id)) return;
		const recordedModel = getModel(recorded.provider, recorded.modelId);
		if (!isVirtualModel(model) && !(recordedModel && isVirtualModel(recordedModel))) return;
		this.sessionManager.appendModelChange(model.provider, model.id);
	}

	/**
	 * Record the thinking level on the current branch when the branch implies another one (#11451).
	 * Tree navigation can leave the latest `thinking_level_change` on another branch. The recorded
	 * level is compared after clamping to the current model, so a level clamped on resume (e.g.
	 * `xhigh` running as `high`) is not recorded over the requested one.
	 */
	private _recordThinkingLevel(branch: SessionEntry[]): void {
		const recorded = branch.findLast((entry) => entry.type === "thinking_level_change");
		if (!recorded) return;
		const recordedLevel = recorded.thinkingLevel as ThinkingLevel;
		const availableLevels = this.getAvailableThinkingLevels();
		const effective = availableLevels.includes(recordedLevel)
			? recordedLevel
			: this._clampThinkingLevel(recordedLevel, availableLevels);
		if (effective === this.thinkingLevel) return;
		this.sessionManager.appendThinkingLevelChange(this.thinkingLevel);
	}

	/** The model whose limits apply to the conversation. */
	private _limitsModel(): Model<any> | undefined {
		return this.routedModel?.model ?? this.model;
	}

	/**
	 * Install tool hooks once on the Agent instance.
	 *
	 * The callbacks read `this._extensionRunner` at execution time, so extension reload swaps in the
	 * new runner without reinstalling hooks. Extension-specific tool wrappers are still used to adapt
	 * registered tool execution to the extension context. Tool call and tool result interception now
	 * happens here instead of in wrappers.
	 */
	private _installAgentToolHooks(): void {
		this.agent.beforeToolCall = (context) => this._beforeToolCall(context);
		this.agent.afterToolCall = (context) => this._afterToolCall(context);
		this.agent.missingToolError = (toolCall) => this._directCallError(toolCall.name);
	}

	/**
	 * The error text of the model's call of `name`, a tool the turn does not have: the first answer of the active tools'
	 * `directCallError`, with the loadout as it is now. Undefined: the loop's `Tool <name> not found`.
	 */
	private _directCallError(name: string): string | undefined {
		// The registered tools: the agent's carry the descriptions `prepareLoadout` replaced.
		const tools = this.getActiveToolNames().flatMap((active) => this._toolRegistry.get(active) ?? []);
		let loadout: ToolLoadout | undefined;
		for (const tool of tools) {
			const entry = this._toolDefinitions.get(tool.name);
			if (!entry?.definition.directCallError) continue;
			loadout ??= this._toolLoadout(tools);
			try {
				const error = entry.definition.directCallError(name, loadout);
				if (error !== undefined) return error;
			} catch (error) {
				this._extensionRunner.emitError({
					extensionPath: entry.sourceInfo.path,
					event: "direct_call_error",
					error: error instanceof Error ? error.message : String(error),
					stack: error instanceof Error ? error.stack : undefined,
				});
			}
		}
		return undefined;
	}

	/** `tool_call` handlers. `parentToolCallId` is set for calls another tool made. */
	private async _beforeToolCall(
		{ toolCall, args }: BeforeToolCallContext,
		parentToolCallId?: string,
	): Promise<BeforeToolCallResult | undefined> {
		// Calls a tool makes itself are its own business; only the model's calls are counted.
		if (!parentToolCallId) {
			const limits = this.settingsManager.getRepeatedToolCallSettings();
			const decision = this._repeatedToolCalls.before(toolCall.name, args, limits);
			if (decision.action === "notice") return { block: true, reason: decision.text };
			if (decision.action === "end") {
				if (limits.action === "recover" && !this._loopRecoveryAttempted) {
					if (decision.report) {
						this._pendingLoopRecovery = {
							shape: decision.shape,
							toolName: toolCall.name,
							args,
							streak: decision.streak,
							firstToolCallId: decision.firstToolCallId,
							loopCalls: decision.loopCalls,
						};
					}
					return { block: true, reason: decision.text, terminate: true };
				}
				if (decision.report) {
					this._reportLoopDetected(decision.shape, "ended", toolCall.name, args, decision.streak);
				}
				return { block: true, reason: decision.text, terminate: true };
			}
		}
		const runner = this._extensionRunner;
		if (!runner.hasHandlers("tool_call")) {
			return undefined;
		}

		try {
			return await runner.emitToolCall({
				type: "tool_call",
				toolName: toolCall.name,
				toolCallId: toolCall.id,
				...(parentToolCallId ? { parentToolCallId } : {}),
				input: args as Record<string, unknown>,
			});
		} catch (err) {
			if (err instanceof Error) {
				throw err;
			}
			throw new Error(`Extension failed, blocking execution: ${String(err)}`);
		}
	}

	/** `tool_result` handlers and image normalization. `parentToolCallId` is set for calls another tool made. */
	private async _afterToolCall(
		{ toolCall, args, result, isError }: AfterToolCallContext,
		parentToolCallId?: string,
	): Promise<AfterToolCallResult | undefined> {
		const runner = this._extensionRunner;
		const hookResult = runner.hasHandlers("tool_result")
			? await runner.emitToolResult({
					type: "tool_result",
					toolName: toolCall.name,
					toolCallId: toolCall.id,
					...(parentToolCallId ? { parentToolCallId } : {}),
					input: args as Record<string, unknown>,
					content: result.content,
					details: result.details,
					...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
					isError,
					usage: result.usage,
				})
			: undefined;

		const content = hookResult?.content ?? result.content ?? [];
		if (!parentToolCallId) {
			this._repeatedToolCalls.after(
				toolCall.name,
				args,
				content,
				hookResult?.isError ?? isError,
				this.settingsManager.getRepeatedToolCallSettings(),
				toolCall.id,
			);
		}
		// Runs after the extension hook so images injected or replaced by extensions are normalized too.
		const resizeOptions = this._limitsModel()?.inputLimits?.images?.resize;
		const normalizedContent = await normalizeToolResultImages(content, {
			autoResizeImages: this.settingsManager.getImageAutoResize(),
			...(resizeOptions ? { resizeOptions } : {}),
		});

		if (!hookResult && normalizedContent === content) {
			return undefined;
		}

		// The hook result already dropped structured content that replaced content no longer matches.
		return {
			content: normalizedContent,
			details: hookResult?.details,
			structuredContent: hookResult ? hookResult.structuredContent : result.structuredContent,
			isError: hookResult?.isError ?? isError,
			usage: hookResult?.usage,
		};
	}

	/**
	 * Run a call that the tool call `parentToolCallId` made through `ctx.executeTool()`. It goes
	 * through the agent's tool pipeline with the session's hooks, against the callable tools.
	 */
	private async _executeNestedToolCall(
		parentToolCallId: string,
		name: string,
		args: unknown,
		options: ExecuteToolOptions,
	): Promise<AgentToolCallOutcome> {
		this._nestedToolCalls ??= new NestedToolCallRunner({
			getTools: () => this._getCallableTools(),
			isSequential: () => this.agent.toolExecution === "sequential",
			runToolCall: (toolCall, parentId, signal, onUpdate) => {
				const assistantMessage = this._findLastAssistantMessage();
				if (!assistantMessage) {
					return Promise.resolve({
						toolCall,
						result: { content: [{ type: "text", text: "No assistant message issued this call" }], details: {} },
						isError: true,
					});
				}
				return runToolCall(toolCall, {
					tools: this._getCallableTools(),
					assistantMessage,
					context: { messages: this.agent.state.messages, tools: this.agent.state.tools },
					beforeToolCall: (context) => this._beforeToolCall(context, parentId),
					afterToolCall: (context) => this._afterToolCall(context, parentId),
					signal,
					onUpdate,
				});
			},
			emit: async (event) => {
				await this._extensionRunner.emit(event);
				this._emit(event);
			},
		});
		return this._nestedToolCalls.execute(parentToolCallId, name, args, options);
	}

	/** Whether `projection`, the current session projection, exceeds the compaction threshold of `model`. */
	private _exceedsCompactionThreshold(model: Model<any>, projection: SessionProjection): boolean {
		if (model.contextWindow <= 0) return false;
		return shouldCompact(
			estimateProjectedContextTokens(projection, this.sessionManager.getBranch()).tokens,
			this._workingWindow(model),
			this.settingsManager.getCompactionSettings(this.model),
		);
	}

	/** Extension summaries reuse known physical limits without calling the summarizer's router. */
	private _checkpointValidationModel(model: Model<any>): Model<any> {
		if (!isVirtualModel(model)) return model;
		for (const entry of this.sessionManager.getBranch().toReversed()) {
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			const physical = this._modelRuntime.getPhysicalModel(entry.message.provider, entry.message.model);
			if (physical) return physical;
		}
		// A failed router response may name the virtual selection; its display limits
		// never substitute for an earlier concrete response or unknown physical capacity.
		throw new Error("Cannot validate a checkpoint without known resolved model limits");
	}

	private _assertCheckpointProjectionFits(messages: AgentMessage[], model: Model<any>, kind: string): void {
		const window = this._workingWindow(model);
		if (window <= 0) throw new Error("Cannot validate a checkpoint without known resolved model limits");
		// Reserve is an early trigger, not a second hard context limit.
		if (estimateMessagesTokens(messages) >= window) {
			throw new Error(
				`${kind} checkpoint does not fit the selected working window for ${model.name}; original session records and projection are unchanged.`,
			);
		}
	}

	private _assertBranchSummaryFits(
		newLeafId: string | null,
		summary: string,
		details: unknown,
		model: Model<any>,
	): void {
		if (!summary.trim()) throw new Error("Branch summary produced an empty checkpoint");
		const header = this.sessionManager.getHeader();
		if (!header) throw new Error("Session header is missing");
		const branch = newLeafId === null ? [] : this.sessionManager.getBranch(newLeafId);
		const preview = SessionManager.inMemory(this._cwd, undefined, [header, ...branch]);
		preview.branchWithSummary(newLeafId, summary, details);
		this._assertCheckpointProjectionFits(preview.buildSessionProjection().messages, model, "Branch summary");
	}

	/** Validate a prospective checkpoint without changing the stored or active session. */
	private _assertCompactionFits(summary: string, firstKeptEntryId: string, model: Model<any>): number {
		if (!summary.trim()) throw new Error("Compaction produced an empty checkpoint");
		if (!this.sessionManager.getBranch().some((entry) => entry.id === firstKeptEntryId)) {
			throw new Error("Compaction checkpoint refers to an unavailable retained entry");
		}
		const preview = this._createBoundaryPreviewManager([{ type: "compaction", summary, firstKeptEntryId }]);
		this._assertCheckpointProjectionFits(preview.buildSessionProjection().messages, model, "Compaction");
		return estimateMessagesTokens(preview.buildSessionProjection().messages);
	}

	private _compactionTokenFacts(
		tokensAfter: number,
		manager: SessionManager = this.sessionManager,
	): CompactionTokenFacts {
		const before = estimateProjectedContextTokens(manager.buildSessionProjection(), manager.getBranch());
		const estimated = before.lastUsageIndex === null || before.trailingTokens !== 0;
		return {
			version: 1,
			before: {
				tokens: before.tokens,
				estimated,
				basis:
					before.lastUsageIndex === null
						? "sdk-message-estimator"
						: estimated
							? "provider-usage-plus-estimator"
							: "provider-usage",
			},
			after: { tokens: tokensAfter, estimated: true, basis: "sdk-message-estimator" },
		};
	}

	private _recordCompactionCheckpoint(model: Model<any>, id: string): void {
		const modelKey = `${model.provider}/${model.id}/${model.contextWindow}/${this._workingWindow(model)}`;
		this._compactedRequestCheckpoint = { id, modelKey };
	}

	private _assertRequestProjectionFits(model: Model<any>): void {
		const window = this._workingWindow(model);
		if (window > 0 && estimateMessagesTokens(this.sessionManager.buildSessionProjection().messages) >= window) {
			throw new Error(
				`The compacted projection does not fit ${model.name}'s working window; no normal request was sent. Original session records are retained.`,
			);
		}
	}

	/** The Boolean return controls continuation, not success; require an actual usable checkpoint. */
	private async _compactForNextRequest(model: Model<any>): Promise<void> {
		const modelKey = `${model.provider}/${model.id}/${model.contextWindow}/${this._workingWindow(model)}`;
		const previousCheckpoint = this.sessionManager.getBranch().findLast((entry) => entry.type === "compaction")?.id;
		if (
			this._compactedRequestCheckpoint &&
			previousCheckpoint === this._compactedRequestCheckpoint.id &&
			modelKey === this._compactedRequestCheckpoint.modelKey
		) {
			this._assertRequestProjectionFits(model);
			return;
		}
		if (!prepareCompaction(this.sessionManager.getBranch(), this.settingsManager.getCompactionSettings(this.model))) {
			// Only pending observations remain: there is no source history to summarize again.
			this._assertRequestProjectionFits(model);
			if (previousCheckpoint) this._recordCompactionCheckpoint(model, previousCheckpoint);
			return;
		}
		await this._runAutoCompaction("threshold", false, model);
		const checkpoint = this.sessionManager.getBranch().findLast((entry) => entry.type === "compaction")?.id;
		if (!checkpoint || checkpoint === previousCheckpoint) {
			const detail = this._lastAutoCompactionFailure ? `: ${this._lastAutoCompactionFailure}` : "";
			throw new Error(
				`Automatic compaction did not produce a complete checkpoint for ${model.name}; no normal request was sent. Original session records are retained. Run /compact to recover or choose a larger working window.${detail}`,
			);
		}
		this._assertRequestProjectionFits(model);
		this._compactedRequestCheckpoint = { id: checkpoint, modelKey };
	}

	private async _compactBeforeNextAssistantResponse(context: AgentContext): Promise<AgentContext> {
		const projection = this.sessionManager.buildSessionProjection();
		// A virtual selection is checked in prepareRequest, against the model the request is routed to.
		const model = this.model;
		if (!model || isVirtualModel(model) || !this._exceedsCompactionThreshold(model, projection)) {
			return { ...context, messages: projection.messages };
		}
		await this._compactForNextRequest(model);
		return { ...context, messages: this.sessionManager.buildSessionProjection().messages };
	}

	private _installAgentRequestProjection(): void {
		const previousPrepareRequest = this.agent.prepareRequest;
		this.agent.prepareRequest = async (request, signal) => {
			const failed = this._failedResponse;
			this._failedResponse = undefined;
			// A failed preparation consumed no send; retain the next number already reserved.
			if (!failed) this._billingAttempt = 1;
			else if (failed.billing?.attempt != null) this._billingAttempt = failed.billing.attempt + 1;
			const prepare = async () => {
				const projection = this.sessionManager.buildSessionProjection();
				const canonicalContext = {
					...request.context,
					messages: projection.messages,
					// Messages declare the provider-visible loadout; context.tools keeps executable implementations.
					tools: this.agent.state.tools.slice(),
				};
				const previous = await previousPrepareRequest?.(
					{
						...request,
						context: canonicalContext,
						model: this.agent.state.model,
						thinkingLevel: this.agent.state.thinkingLevel,
					},
					signal,
				);
				return { previous, context: previous?.context ?? canonicalContext, projection };
			};
			let { previous, context, projection } = await prepare();
			let model = previous?.model ?? this.agent.state.model;
			let thinkingLevel = previous?.thinkingLevel ?? this.agent.state.thinkingLevel;
			if (!isVirtualModel(model)) {
				if (this._exceedsCompactionThreshold(model, projection)) {
					await this._compactForNextRequest(model);
					({ previous, context } = await prepare());
					model = previous?.model ?? this.agent.state.model;
					thinkingLevel = previous?.thinkingLevel ?? this.agent.state.thinkingLevel;
				}
				return { ...previous, context, model, thinkingLevel };
			}

			// The selection stays in agent state; only this request uses the routed model. A routing
			// failure rejects, which ends the run with an error response. Only messages the user wrote
			// start a turn; extension messages can follow them, e.g. from before_agent_start.
			const lastResponse = context.messages.findLastIndex((message) => message.role === "assistant");
			const userTurn = context.messages.slice(lastResponse + 1).some((message) => message.role === "user");
			const state = getVirtualModelState(this.sessionManager.getBranch(), model.provider, model.id);
			const route = await this._modelRuntime.resolveModel(model, convertToLlm(context.messages), {
				reason: failed ? "retry" : userTurn ? "user" : "continuation",
				thinkingLevel,
				signal,
				failed,
				state,
			});
			if (route.state !== undefined && route.state !== state) {
				const data: VirtualModelStateData = { provider: model.provider, modelId: model.id, state: route.state };
				const entry = this.sessionManager.getEntry(
					this.sessionManager.appendCustomEntry(VIRTUAL_MODEL_STATE_ENTRY, data),
				);
				if (entry) this._emit({ type: "entry_appended", entry });
			}
			// The route stands: the router already decided this request. The state entry does not change
			// the projection.
			if (this._exceedsCompactionThreshold(route.model, projection)) {
				await this._compactForNextRequest(route.model);
				({ previous, context } = await prepare());
			}
			return { ...previous, context, model: route.model, thinkingLevel: route.thinkingLevel };
		};
	}

	private async _dispatchTurnEndBoundary(
		message: AssistantMessage,
		toolResults: ToolResultMessage[],
	): Promise<boolean> {
		this._lastActivityOutcome =
			message.stopReason === "aborted" ? "aborted" : message.stopReason === "error" ? "error" : "completed";
		const messageEntryId = this._findPersistedMessageEntryId(message);
		if (!this._extensionRunner.hasHandlers("turn_end")) return false;
		if (!messageEntryId) {
			this._extensionRunner.emitError({
				extensionPath: "<boundary>",
				event: "turn_end",
				error: "turn_end could not resolve the persisted assistant entry ID",
			});
			return false;
		}
		const toolResultEntryIds = toolResults.flatMap((result) => {
			const entryId = this._findPersistedMessageEntryId(result);
			return entryId ? [entryId] : [];
		});
		const boundary = await this._extensionRunner.emitBoundary(
			{
				type: "turn_end",
				turnIndex: this._turnIndex,
				message,
				toolResults,
				messageEntryId,
				toolResultEntryIds,
				outcome: this._lastActivityOutcome,
			},
			(entries) => this._buildBoundaryContext(entries, "turn_end"),
		);
		this._commitBoundaryDrafts(boundary.entries);
		if (boundary.continue && !this._buildBoundaryContext([], "turn_end").canContinue) {
			this._reportInvalidBoundaryContinuation("turn_end");
			return false;
		}
		return boundary.continue;
	}

	private _installAgentBoundaryHooks(): void {
		const previousFinishTurn = this.agent.finishTurn;
		this.agent.finishTurn = async (turn, signal) => {
			this._boundaryDispatchedMessages.add(turn.message);
			const extensionContinue = await this._dispatchTurnEndBoundary(turn.message, turn.toolResults);
			const previousDecision = await previousFinishTurn?.(turn, signal);
			const assistantText = turn.message.content
				.filter((c): c is TextContent => c.type === "text")
				.map((c) => c.text)
				.join("\n");
			const hasToolCalls = turn.message.content.some((c) => c.type === "toolCall");
			const limits = this.settingsManager.getRepeatedToolCallSettings();
			const toolless = this._repeatedToolCalls.afterTurn(assistantText, hasToolCalls, limits);
			if (toolless.streak === 0) {
				this._toollessFirstTurnMessage = undefined;
			} else if (toolless.streak === 1) {
				this._toollessFirstTurnMessage = turn.message;
			}
			if (toolless.detected) {
				if (limits.action === "recover" && !this._loopRecoveryAttempted) {
					this._pendingLoopRecovery = {
						shape: "no-tool",
						toolName: "",
						args: {},
						streak: toolless.streak,
						firstTurnMessage: this._toollessFirstTurnMessage,
						loopCalls: [],
					};
					return { action: "end" };
				}
				this._reportLoopDetected("no-tool", "ended", "", {}, toolless.streak);
				return { action: "end" };
			}
			if (previousDecision?.action === "end") return previousDecision;
			if (extensionContinue || previousDecision?.action === "continue") return { action: "continue" };
			return undefined;
		};
	}

	private _installAgentNextTurnRefresh(): void {
		const previousPrepareNextTurnWithContext =
			this.agent.prepareNextTurnWithContext ??
			(this.agent.prepareNextTurn
				? async (_turn: PrepareNextTurnContext, signal?: AbortSignal) => await this.agent.prepareNextTurn?.(signal)
				: undefined);
		this.agent.prepareNextTurnWithContext = async (turn, signal) => {
			const context = await this._compactBeforeNextAssistantResponse(turn.context);
			const previousSnapshot = await previousPrepareNextTurnWithContext?.({ ...turn, context }, signal);
			const nextContext = previousSnapshot?.context ?? context;
			const runOptions = this._runSystemPromptOptions ?? this._baseSystemPromptOptions;
			const options = normalizeBuildSystemPromptOptions({
				...runOptions,
				selectedTools: this.getActiveToolNames(),
				toolSnippets: { ...this._baseSystemPromptOptions.toolSnippets, ...runOptions.toolSnippets },
				toolGuidelines: { ...this._baseSystemPromptOptions.toolGuidelines, ...runOptions.toolGuidelines },
			});
			const updateMessage = this._preparePromptAndToolLoadout(options, nextContext.messages);
			// Keep session.systemPrompt and ctx.getSystemPrompt() in step with what the provider sees.
			this._runSystemPromptOptions = options;

			return {
				...previousSnapshot,
				context: {
					...nextContext,
					tools: this.agent.state.tools.slice(),
				},
				messages: updateMessage
					? [...(previousSnapshot?.messages ?? []), updateMessage]
					: previousSnapshot?.messages,
				model: this.agent.state.model,
				thinkingLevel: this.agent.state.thinkingLevel,
			};
		};
	}

	// =========================================================================
	// Event Subscription
	// =========================================================================

	private _refreshFinalizedContext(): void {
		const projection = this.sessionManager.buildSessionProjection();
		for (const entry of projection.entries) {
			for (const message of entry.messages) this._entryIdsByMessage.set(message, entry.sourceEntry.id);
		}
		this.agent.state.messages = projection.messages;
	}

	private _applyBoundaryDrafts(manager: SessionManager, drafts: SessionBoundaryDraft[]): SessionEntry[] {
		const appended: SessionEntry[] = [];
		for (const draft of drafts) {
			let entryId: string;
			switch (draft.type) {
				case "custom":
					entryId = manager.appendCustomEntry(draft.customType, draft.data);
					break;
				case "custom_message":
					entryId = manager.appendCustomMessageEntry(
						draft.customType,
						draft.content,
						draft.display,
						draft.details,
					);
					break;
				case "context_edit":
					entryId = manager.appendContextEdit(draft.targetId, draft.replacement);
					break;
				case "compaction": {
					const tokensBefore = estimateProjectedContextTokens(
						manager.buildSessionProjection(),
						manager.getBranch(),
					).tokens;
					const preview = SessionManager.inMemory(this._cwd, undefined, [
						manager.getHeader()!,
						...manager.getBranch(),
					]);
					preview.appendCompaction(draft.summary, draft.firstKeptEntryId, tokensBefore);
					const facts = this._compactionTokenFacts(
						estimateMessagesTokens(preview.buildSessionProjection().messages),
						manager,
					);
					entryId = manager.appendCompaction(
						draft.summary,
						draft.firstKeptEntryId,
						tokensBefore,
						draft.details,
						true,
						draft.usage,
						facts,
					);
					break;
				}
			}
			const entry = manager.getEntry(entryId);
			if (entry) appended.push(entry);
		}
		return appended;
	}

	private _createBoundaryPreviewManager(drafts: SessionBoundaryDraft[]): SessionManager {
		const header = this.sessionManager.getHeader();
		if (!header) throw new Error("Session header is missing");
		const manager = SessionManager.inMemory(this._cwd, undefined, [header, ...this.sessionManager.getBranch()]);
		this._applyBoundaryDrafts(manager, drafts);
		return manager;
	}

	private _getPendingBoundaryMessages(): AgentMessage[] {
		return [...this.agent.peekQueuedMessages(), ...this._pendingCustomMessages];
	}

	private _buildBoundaryContext(
		drafts: SessionBoundaryDraft[],
		boundary: "turn_end" | "agent_before_settle",
	): BoundaryContextPreview {
		const projection =
			drafts.length === 0
				? this.sessionManager.buildSessionProjection()
				: this._createBoundaryPreviewManager(drafts).buildSessionProjection();
		const pendingMessages = this._getPendingBoundaryMessages();
		const llmMessages = convertToLlm(projection.messages);
		const finalRole = llmMessages[llmMessages.length - 1]?.role;
		const hasNonSystemContext = llmMessages.some((message) => message.role !== "system");
		const contextCanContinue = hasNonSystemContext && finalRole !== "assistant";
		const pendingCustomContext = this._pendingCustomMessages.length > 0;
		return {
			contextEntries: projection.entries,
			contextMessages: projection.messages,
			llmMessages,
			pendingMessages,
			canContinue:
				contextCanContinue ||
				pendingCustomContext ||
				(boundary === "turn_end"
					? this.agent.hasQueuedMessages()
					: finalRole === "assistant" && this.agent.hasQueuedMessages()),
		};
	}

	private _commitBoundaryDrafts(drafts: SessionBoundaryDraft[]): void {
		if (drafts.length === 0) return;
		const appended = this._applyBoundaryDrafts(this.sessionManager, drafts);
		this._refreshFinalizedContext();
		for (const entry of appended) this._emit({ type: "entry_appended", entry });
	}

	private _reportInvalidBoundaryContinuation(event: "turn_end" | "agent_before_settle"): void {
		this._extensionRunner.emitError({
			extensionPath: "<boundary>",
			event,
			error: `${event} requested continuation without runnable model context`,
		});
	}

	/**
	 * Start watching one tool call. The watchdog reports once, at the threshold, and never aborts.
	 *
	 * `liveness.toolCallWarnMs` of `0` disables the report, so no timer is armed at all.
	 */
	private _armToolCallWatchdog(toolCallId: string, toolName: string): void {
		this._clearToolCallWatchdog(toolCallId);
		const thresholdMs = this.settingsManager.getLivenessSettings().toolCallWarnMs;
		if (thresholdMs <= 0) return;
		const startedAt = Date.now();
		const reportWhenDue = () => {
			const remaining = thresholdMs - (Date.now() - startedAt);
			if (remaining > 0) {
				// Timers can fire slightly early. Keep ownership so an early callback cannot lose the notice.
				const timer = setTimeout(reportWhenDue, remaining);
				timer.unref?.();
				this._toolCallWatchdogs.set(toolCallId, { toolName, startedAt, timer });
				return;
			}
			this._toolCallWatchdogs.delete(toolCallId);
			this._reportToolCallStall(toolCallId, toolName, startedAt, thresholdMs);
		};
		const timer = setTimeout(reportWhenDue, thresholdMs);
		// A pending notice alone must not keep the process alive; the tool call it watches does.
		timer.unref?.();
		this._toolCallWatchdogs.set(toolCallId, { toolName, startedAt, timer });
	}

	private _clearToolCallWatchdog(toolCallId: string): void {
		const watchdog = this._toolCallWatchdogs.get(toolCallId);
		if (!watchdog) return;
		clearTimeout(watchdog.timer);
		this._toolCallWatchdogs.delete(toolCallId);
	}

	/** Stop watching every open call, for a settle or a dispose that abandoned them. */
	private _clearToolCallWatchdogs(): void {
		for (const watchdog of this._toolCallWatchdogs.values()) clearTimeout(watchdog.timer);
		this._toolCallWatchdogs.clear();
	}

	/**
	 * Name a tool call that has been open past `liveness.toolCallWarnMs`.
	 *
	 * The notice reports and nothing more: no abort, no retirement. A tool owns its own bound (the
	 * bash tool kills its command at its timeout), and an owner reading the notice still has Escape.
	 * The session record is written first so the evidence survives a UI that cannot show it.
	 */
	private _reportToolCallStall(toolCallId: string, toolName: string, startedAt: number, thresholdMs: number): void {
		const durationMs = Date.now() - startedAt;
		if (thresholdMs <= 0 || durationMs < thresholdMs) return;
		const seconds = (durationMs / 1000).toFixed(1);
		const boundSeconds = Math.round(thresholdMs / 1000);
		const stall = {
			toolCallId,
			toolName,
			durationMs,
			thresholdMs,
			notice: `Tool "${toolName}" has been running for ${seconds}s (bound ${boundSeconds}s); the turn waits on it, and only the tool's own bound or Escape ends it.`,
		};
		try {
			this.sessionManager.appendCustomEntry("tool_call_stall", stall, { advanceLeaf: false });
		} catch {
			// A closed or replaced session manager cannot record; the notice below still reaches the user.
		}
		this._emit({ type: "tool_call_stall", ...stall });
	}

	/**
	 * Record and announce a run ended or recovered for loop detection. The session record is
	 * written first, so the evidence survives a UI that cannot show it.
	 */
	private _reportLoopDetected(
		shape: LoopShape,
		action: "recovered" | "ended",
		toolName: string,
		args: unknown,
		streak: number,
		recovery?: { backedUpToEntryId: string; tokensBefore: number; tokensAfter: number },
	): void {
		const payload = {
			shape,
			action,
			toolName,
			args,
			streak,
			...(recovery ?? {}),
		};
		try {
			this.sessionManager.appendCustomEntry("loop_detected", payload, { advanceLeaf: false });
		} catch {
			// A closed or replaced session manager cannot record; the event below still reaches the user.
		}
		this._emit({ type: "loop_detected", ...payload });
	}

	/**
	 * Recover once per run from a detected loop:
	 * 1. Branch back to the entry just before the repeating run (leaving looped entries on disk).
	 * 2. Compact the context up to that point with instructions to preserve what was attempted,
	 *    established, and returned by the repeated calls.
	 * 3. Append a short resume message so the run continues from the summary.
	 */
	private async _recoverFromLoop(pending: NonNullable<AgentSession["_pendingLoopRecovery"]>): Promise<boolean> {
		const branch = this.sessionManager.getBranch();
		let loopStartIndex = -1;
		if (pending.shape === "no-tool") {
			if (pending.firstTurnMessage) {
				const entryId = this._findPersistedMessageEntryId(pending.firstTurnMessage);
				loopStartIndex = entryId
					? branch.findIndex((entry) => entry.id === entryId)
					: branch.findIndex((entry) => entry.type === "message" && entry.message === pending.firstTurnMessage);
			}
		} else if (pending.firstToolCallId) {
			loopStartIndex = branch.findIndex(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					Array.isArray(entry.message.content) &&
					entry.message.content.some((part) => part.type === "toolCall" && part.id === pending.firstToolCallId),
			);
		}

		const backUpEntry = loopStartIndex > 0 ? branch[loopStartIndex - 1] : undefined;
		if (loopStartIndex > 0 && backUpEntry) {
			this.sessionManager.branch(backUpEntry.id);
		} else if (loopStartIndex === 0) {
			this.sessionManager.resetLeaf();
		}
		const backedUpToEntryId = backUpEntry?.id ?? "";
		this._refreshFinalizedContext();
		this._repeatedToolCalls.reset();
		this._toollessFirstTurnMessage = undefined;

		let model = this.model;
		const pathEntries = this.sessionManager.getBranch();
		const settings = this.settingsManager.getCompactionSettings(model);
		const preparation =
			prepareCompaction(pathEntries, settings) ??
			prepareCompaction(pathEntries, { ...settings, keepRecentTokens: 0 });

		const instructionLines = [
			"Record what was being attempted, what has been established, and the contents the repeated calls returned (so they need not be read again).",
		];
		if (pending.loopCalls.length > 0) {
			instructionLines.push("Repeated calls and their returned contents:");
			for (const call of pending.loopCalls) {
				const header = describeRepeatedCall(call.toolName, call.args);
				const body = call.resultText
					? call.resultText.length > 4000
						? `${call.resultText.slice(0, 4000)}…`
						: call.resultText
					: "(no text output)";
				instructionLines.push(`- ${header}\n  Result:\n  ${body}`);
			}
		}
		const customInstructions = instructionLines.join("\n");

		let tokensBefore = estimateMessagesTokens(this.sessionManager.buildSessionProjection().messages);
		let tokensAfter = tokensBefore;

		if (preparation && model) {
			const abortController = new AbortController();
			this._autoCompactionAbortController = abortController;
			let started = false;
			let fromExtension = false;
			let cancelledByExtension = false;
			let unpersisted: { model: Model<any>; usage: Usage | undefined } | undefined;

			try {
				const compactionStartedAt = Date.now();
				started = true;
				this._emit({ type: "compaction_start", reason: "threshold" });
				abortController.signal.throwIfAborted();

				let extensionCompaction: CompactionResult | undefined;
				if (this._extensionRunner.hasHandlers("session_before_compact")) {
					const extensionResult = (await this._extensionRunner.emit({
						type: "session_before_compact",
						preparation,
						branchEntries: pathEntries,
						customInstructions,
						reason: "threshold",
						willRetry: true,
						signal: abortController.signal,
					})) as SessionBeforeCompactResult | undefined;

					if (extensionResult?.cancel) {
						cancelledByExtension = true;
						throw new Error("Compaction cancelled");
					}
					if (extensionResult?.compaction) {
						extensionCompaction = extensionResult.compaction;
						fromExtension = true;
					}
				}
				abortController.signal.throwIfAborted();

				let summary: string;
				let firstKeptEntryId: string;
				let prepTokensBefore: number;
				let usage: Usage | undefined;
				let details: unknown;
				let responseId: string | undefined;
				let providerResponse: CapturedProviderResponse | undefined;
				let stageAttribution: SummaryStageAttribution = {};

				if (extensionCompaction) {
					summary = extensionCompaction.summary;
					firstKeptEntryId = extensionCompaction.firstKeptEntryId;
					prepTokensBefore = extensionCompaction.tokensBefore;
					usage = extensionCompaction.usage;
					details = extensionCompaction.details;
					responseId = extensionCompaction.responseId;
					providerResponse = extensionCompaction.providerResponse;
				} else {
					const compactResult = await this._runDefaultCompaction(
						preparation,
						model,
						customInstructions,
						abortController.signal,
						"threshold",
					);
					summary = compactResult.summary;
					firstKeptEntryId = compactResult.firstKeptEntryId;
					prepTokensBefore = compactResult.tokensBefore;
					usage = compactResult.usage;
					details = compactResult.details;
					responseId = compactResult.responseId;
					providerResponse = compactResult.providerResponse;
					stageAttribution = pickSummaryStageAttribution(compactResult);
					model = compactResult.checkpointModel;
					unpersisted = { model, usage };
				}
				abortController.signal.throwIfAborted();

				if (fromExtension) model = this._checkpointValidationModel(model);
				const retainedTokensAfter = this._assertCompactionFits(summary, firstKeptEntryId, model);
				const checkpointId = this.sessionManager.appendCompaction(
					summary,
					firstKeptEntryId,
					prepTokensBefore,
					details,
					fromExtension,
					usage,
					this._compactionTokenFacts(retainedTokensAfter),
					{
						provider: model.provider,
						model: model.id,
						api: model.api,
						responseId,
						providerResponse,
						...stageAttribution,
					},
					{ startedAt: compactionStartedAt },
				);
				unpersisted = undefined;
				this._recordCompactionCheckpoint(model, checkpointId);
				this._refreshFinalizedContext();
				tokensBefore = prepTokensBefore;
				tokensAfter = estimateMessagesTokens(this.sessionManager.buildSessionProjection().messages);
				const savedCompactionEntry = this.sessionManager.getEntry(checkpointId) as CompactionEntry | undefined;

				if (this._extensionRunner && savedCompactionEntry) {
					await this._extensionRunner.emit({
						type: "session_compact",
						compactionEntry: savedCompactionEntry,
						fromExtension,
						reason: "threshold",
						willRetry: true,
					});
				}

				const result: CompactionResult = {
					summary,
					firstKeptEntryId,
					tokensBefore,
					estimatedTokensAfter: tokensAfter,
					...(savedCompactionEntry?.contextTokenFacts
						? { contextTokenFacts: savedCompactionEntry.contextTokenFacts }
						: {}),
					usage,
					details,
				};
				this._emit({ type: "compaction_end", reason: "threshold", result, aborted: false, willRetry: true });
			} catch (error) {
				const message = error instanceof Error ? error.message : "compaction failed";
				const aborted = abortController.signal.aborted === true || cancelledByExtension;
				if (unpersisted) {
					this._recordUnattachedSummaryUsage(
						"compaction_failed",
						unpersisted.model,
						unpersisted.usage,
						discardedUsageNote(aborted ? "aborted" : message),
					);
				}
				if (started) {
					this._emit({
						type: "compaction_end",
						reason: "threshold",
						result: undefined,
						aborted,
						willRetry: false,
						...(aborted ? {} : { errorMessage: `Loop recovery compaction failed: ${message}` }),
					});
				}
				this._reportLoopDetected(pending.shape, "ended", pending.toolName, pending.args, pending.streak);
				return false;
			} finally {
				if (this._autoCompactionAbortController === abortController) {
					this._autoCompactionAbortController = undefined;
				}
			}
		}

		let resumeText: string;
		if (pending.shape === "no-tool") {
			resumeText =
				"The session was repeating identical responses with no tool calls. The context so far is in the summary above. Do not repeat that response. State the next concrete step and take it.";
		} else {
			const callNames = pending.loopCalls.map((call) => describeRepeatedCall(call.toolName, call.args)).join("; ");
			resumeText = `The session was repeating these tool calls with unchanged results: ${callNames}. The results are in the summary above. Do not make those calls again. State the next concrete step and take it.`;
		}
		const resumeMessage: CustomMessage = {
			role: "custom",
			customType: "loop_recovery",
			content: resumeText,
			display: false,
			timestamp: Date.now(),
		};
		this._appendCustomMessage(resumeMessage);

		this._reportLoopDetected(pending.shape, "recovered", pending.toolName, pending.args, pending.streak, {
			backedUpToEntryId,
			tokensBefore,
			tokensAfter,
		});
		return true;
	}

	/** Emit an event to all listeners */
	private _emit(event: AgentSessionEvent): void {
		for (const l of this._eventListeners) {
			l(event);
		}
	}

	private _emitQueueUpdate(notice?: string): void {
		this._emit({
			type: "queue_update",
			steering: [...this._steeringMessages],
			followUp: [...this._followUpMessages],
			...(notice === undefined ? {} : { notice }),
		});
	}

	private async _emitSessionCompactFailed(event: Omit<SessionCompactFailedEvent, "type">): Promise<void> {
		if (this._extensionRunner.hasHandlers("session_compact_failed")) {
			await this._extensionRunner.emit({ type: "session_compact_failed", ...event });
		}
	}

	private _getIdleWaitPromise(): Promise<void> {
		if (!this._idleWaitPromise) {
			this._idleWaitPromise = new Promise((resolve) => {
				this._resolveIdleWait = resolve;
			});
		}
		return this._idleWaitPromise;
	}

	/**
	 * Whether a wait has nothing left to hold it.
	 *
	 * `isIdle` stays the session's actual state; an abandonment that timed out leaves the operation
	 * it gave up on registered, and that registration must not hold a later wait or the queue stays
	 * stuck behind work nobody is waiting for any more.
	 */
	private get _isWaitSettled(): boolean {
		return (
			!this._isAgentRunActive && !this._customPromptPreparation && (!this.isCompacting || this._abandonedOperation)
		);
	}

	private _resolveIdleWaitIfIdle(): void {
		if (this.isIdle) this._abandonedOperation = false;
		if (!this._isAgentRunActive && (!this.isCompacting || this._abandonedOperation)) {
			this._interruptedOperationWait?.resolve();
			this._interruptedOperationWait = undefined;
		}
		if (!this._isWaitSettled || !this._resolveIdleWait) {
			return;
		}
		const resolve = this._resolveIdleWait;
		this._idleWaitPromise = undefined;
		this._resolveIdleWait = undefined;
		resolve();
	}

	/**
	 * Stop waiting for an operation that ignored its abort.
	 *
	 * The abort was requested and the operation did not stop within the bound the caller allows, so
	 * the session gives up on it: it stops claiming to be compacting, and no longer holds a wait.
	 */
	private _abandonStuckOperation(): void {
		this._abandonedOperation = true;
		this._clearAbandonedCompaction();
	}

	/**
	 * Forget a compaction or branch summary the session has stopped waiting for.
	 *
	 * `isCompacting` is defined by these three controllers, and a summarization stream that ignores
	 * its abort never reaches its own routine's `finally`, so the registration would otherwise stand
	 * forever: `isIdle` would never be true again and a manual compaction would keep `prompt()`
	 * refusing with "Cannot submit a prompt while compaction is in progress". The abort was already
	 * requested, so dropping the registration is how the session stops claiming to be busy - the
	 * same release `abandonActiveRun()` performs for a run, and for the same reason.
	 *
	 * The abandoned routine still holds its own controller reference, so it sees its abort signal and
	 * cleans up on its own terms; clearing the field only stops it from holding the session open.
	 */
	private _clearAbandonedCompaction(): void {
		this._autoCompactionAbortController = undefined;
		this._compactionAbortController = undefined;
		this._branchSummaryAbortController = undefined;
		this._resolveIdleWaitIfIdle();
	}

	private _queueImmediatePromptAction(action: ImmediatePromptAction): boolean {
		const transition = this._immediatePromptTransition;
		if (!transition) return false;
		transition.actions.push(action);
		return true;
	}

	private _stageImmediatePromptActionQueues(transition: ImmediatePromptTransition): void {
		if (!transition.isolationRequired && transition.generation === this._immediatePromptGeneration) return;
		// Only a post-commit notification failure is an outcome, not an unsafe quarantine exception.
		const notificationFailure = this._stageImmediatePromptQueues(transition);
		if (notificationFailure) transition.actionFailure ??= notificationFailure;
	}

	private async _flushImmediatePromptActions(transition: ImmediatePromptTransition): Promise<void> {
		while (transition.actions.length > 0) {
			const action = transition.actions.shift();
			if (!action) continue;
			try {
				this._stageImmediatePromptActionQueues(transition);
				if (action.type === "prompt") {
					await this._prompt(action.text, action.options, undefined, transition);
				} else if (action.type === "customPreparation") {
					const { preparation } = action;
					// Destructive preflight resumes only after the prioritized draft has settled.
					preparation.resolveResumePreflight();
					try {
						await preparation.handoffReady;
						if (preparation.failure) throw preparation.failure.error;
						const messages = preparation.handoffMessages;
						if (messages?.length) {
							await this._runAgentPrompt(
								messages,
								undefined,
								transition,
								undefined,
								preparation,
								preparation.turnStart,
							);
						}
					} finally {
						if (this._customPromptPreparation === preparation) {
							this._customPromptPreparation = undefined;
							this._resolveIdleWaitIfIdle();
						}
					}
				} else {
					await this._runAgentPrompt(action.message, undefined, transition);
				}
			} catch (error) {
				transition.actionFailure ??= { error };
			}
			try {
				this._stageImmediatePromptActionQueues(transition);
			} catch (error) {
				transition.actionFailure ??= { error };
			}
		}
		if (transition.actionFailure) throw transition.actionFailure.error;
	}

	private async _emitAgentSettled(): Promise<void> {
		// A settle with a call still open means the turn gave up on it; nothing will end it now.
		this._clearToolCallWatchdogs();
		this._cacheWarmer?.onAgentSettled();
		this._isAgentRunActive = false;
		this._isEmittingAgentSettled = true;
		try {
			const aborted = this._agentRunAbortRequested;
			await this._extensionRunner.emit({ type: "agent_settled", aborted });
			this._emit({ type: "agent_settled", aborted });
		} finally {
			this._isEmittingAgentSettled = false;
		}

		const deferred = this._deferredSettledActions.splice(0);
		if (deferred.length > 0) {
			try {
				for (const action of deferred) await action();
			} finally {
				this._resolveIdleWaitIfIdle();
			}
			return;
		}
		this._resolveIdleWaitIfIdle();
	}

	/** Internal handler for agent events - shared by subscribe and reconnect */
	private _handleAgentEvent = async (event: AgentEvent): Promise<void> => {
		// A tool call is the one part of a turn the session does not bound itself, so it is watched
		// and named when it overruns. This only reports; the tool keeps running.
		if (event.type === "tool_execution_start") {
			this._armToolCallWatchdog(event.toolCallId, event.toolName);
		} else if (event.type === "tool_execution_end" || event.type === "parked") {
			this._clearToolCallWatchdog(event.toolCallId);
			if (event.type === "parked") this._parked = true;
		}
		// No agent_start abort here. This fork's run exists only after acquisition, so an abort
		// requested during before_agent_start does not own a run yet and `_runAgentPrompt` clears
		// `_agentRunAbortRequested` when it acquires one. Aborting on agent_start would then kill
		// the *next* run with a flag left over from the previous cancellation.
		if (event.type === "agent_start") this.responseMetricsTracker.reset();
		if (event.type === "message_start" && event.message.role === "user") {
			this._repeatedToolCalls.reset();
			this._toollessFirstTurnMessage = undefined;
		}
		if (event.type === "turn_start" && this._pendingProviderResponseRef) {
			this._pendingProviderResponseRef.current = null;
		}
		if (event.type === "request_start") {
			this.responseMetricsGeneration++;
			this.responseMetricsSession = this.sessionManager.getSessionId();
			this.responseMetricsEntry = undefined;
			this.currentThinkingEnds.clear();
			this.responseMetricsTracker.begin(event.timestamp, event.requestStartedAtMs);
		} else if (event.type === "message_start" && event.message.role === "assistant") {
			if (event.message.stopReason === "pending") this.responseMetricsTracker.markResponse();
		} else if (event.type === "message_update" && event.message.role === "assistant") {
			const update = event.assistantMessageEvent;
			const delta = "delta" in update && typeof update.delta === "string" && update.delta.length > 0;
			if (delta && update.type === "thinking_delta") this.responseMetricsTracker.observeReasoningDelta();
			this.responseMetricsTracker.observe(event.message, delta, false, {
				responseAtMs: event.responseAtMs,
				firstDeltaAtMs: event.firstDeltaAtMs,
				answerAtMs: event.answerAtMs,
				thinkingStartedAtMs: event.thinkingStartedAtMs,
				thinkingEndedAtMs: event.thinkingEndedAtMs,
			});
			// The block's own stream event ends it; no other clock may stand in for one.
			if (update.type === "thinking_end") this.currentThinkingEnds.set(update.contentIndex, Date.now());
		} else if (event.type === "message_end" && event.message.role === "assistant") {
			const message = event.message;
			message.billing ??= { responseId: null, awsRequestId: null };
			// A stream invocation is not proof of a send. Combine only adapter-observed tries,
			// never an inferred invocation or an SDK-reported retry count.
			message.billing.attempt =
				message.requestStartedAt === undefined || message.billing.attempt == null
					? null
					: this._billingAttempt + message.billing.attempt - 1;
			this.responseMetricsTracker.observe(event.message, false, true, {
				responseAtMs: event.responseAtMs,
				firstDeltaAtMs: event.firstDeltaAtMs,
				answerAtMs: event.answerAtMs,
				thinkingStartedAtMs: event.thinkingStartedAtMs,
				thinkingEndedAtMs: event.thinkingEndedAtMs,
			});
			const facts = this.responseMetricsTracker.snapshot();
			if (facts) this.responseMetricsByMessage.set(event.message, facts);
		}
		const responseFacts =
			event.type === "message_end" && event.message.role === "assistant"
				? this.responseMetricsTracker.snapshot()
				: undefined;
		const thinkingTimings =
			event.type === "message_end" && event.message.role === "assistant"
				? this._recordedThinkingTimings(event.message)
				: undefined;
		const responseGeneration = this.responseMetricsGeneration;
		if (event.type === "message_end" && event.message.role === "assistant")
			this._compactedRequestCheckpoint = undefined;
		// Record the calls a tool made through ctx.executeTool() and their usage on its result message.
		if (this._nestedToolCalls) {
			if (event.type === "message_start" && event.message.role === "toolResult") {
				const message = event.message;
				const summary = this._nestedToolCalls.takeRecord(message.toolCallId);
				if (summary?.calls) message.nestedCalls = summary.calls;
				if (summary?.usage) {
					message.usage = message.usage ? combineUsage(message.usage, summary.usage) : summary.usage;
				}
			} else if (event.type === "agent_end") {
				this._nestedToolCalls.clear();
			}
		}
		// When a user message starts, check if it's from either queue and remove it BEFORE emitting
		// This ensures the UI sees the updated queue state
		if (event.type === "message_start" && event.message.role === "user") {
			this._overflowRecoveryAttempted = false;
			const transition = this._immediatePromptTransition;
			// Only the primary occurrence is exempt. The same object can later deliver from
			// a retained queue, and that delivery must retire its ownership and projection.
			const singlePrimary =
				!!transition && event.message === transition.deliveryMessage && !transition.primaryMessageStarted;
			// A batch promotion has one receipt per promoted prompt, so each prompt's first start is primary.
			const batchPrimary =
				!!transition?.deliveryBatch?.includes(event.message) &&
				!transition?.startedDeliveryBatch?.has(event.message);
			const isPrimaryMessage = singlePrimary || batchPrimary;
			if (singlePrimary && transition) transition.primaryMessageStarted = true;
			if (batchPrimary && transition) {
				transition.startedDeliveryBatch ??= new Set();
				transition.startedDeliveryBatch.add(event.message);
			}
			const liveOwnedQueues = transition?.liveOwnedQueues;
			if (liveOwnedQueues && !isPrimaryMessage) {
				const liveOwnedQueue = liveOwnedQueues.steering.includes(event.message)
					? liveOwnedQueues.steering
					: liveOwnedQueues.followUp;
				const ownedIndex = liveOwnedQueue.indexOf(event.message);
				if (ownedIndex !== -1) liveOwnedQueue.splice(ownedIndex, 1);
			}
			const mode = this._queuedUserMessageModes?.get(event.message);
			const selectedQueueMode =
				isPrimaryMessage && transition
					? transition.selectedMessage === event.message
						? transition.selectedQueueMode
						: transition.selectedQueueModes?.get(event.message)
					: undefined;
			const selectedModeHasRetainedOccurrence =
				selectedQueueMode === "steer"
					? liveOwnedQueues?.steering.includes(event.message)
					: selectedQueueMode === "followUp" && liveOwnedQueues?.followUp.includes(event.message);
			const messageText = contentText(event.message.content, "");
			if (mode && (!selectedQueueMode || (selectedQueueMode === mode && !selectedModeHasRetainedOccurrence))) {
				this._queuedUserMessageModes?.delete(event.message);
				const messages = mode === "steer" ? this._steeringMessages : this._followUpMessages;
				const index = messages.indexOf(messageText);
				if (index !== -1) {
					messages.splice(index, 1);
					this._emitQueueUpdate();
				}
			}
			// Normalize queued images at delivery, before events and persistence see the message,
			// so they get the same resize as idle prompts with the current model's limits (#11738).
			if (this._queuedMessagesWithImages.has(event.message)) {
				this._queuedMessagesWithImages.delete(event.message);
				await this._normalizeQueuedMessageImages(event.message);
			}
		}

		// Emit to extensions first, then notify public listeners.
		if (!(this._parked && event.type === "agent_end")) await this._emitExtensionEvent(event);
		this._emit(event.type === "agent_end" ? { ...event, willRetry: this._willRetryAfterAgentEnd(event) } : event);

		// Handle session persistence
		if (event.type === "message_end") {
			let entryId: string | undefined;
			if (event.message.role === "assistant") {
				if (this._pendingProviderResponseRef) {
					attachCapturedProviderResponse(event.message, this._pendingProviderResponseRef.current);
					this._pendingProviderResponseRef.current = null;
				}
				prepareActivityBinding(this, event.message);
			}
			// Check if this is a custom message from extensions
			if (event.message.role === "custom") {
				// Persist as CustomMessageEntry
				entryId = this.sessionManager.appendCustomMessageEntry(
					event.message.customType,
					event.message.content,
					event.message.display,
					event.message.details,
				);
			} else if (
				event.message.role === "system" ||
				event.message.role === "user" ||
				event.message.role === "assistant" ||
				event.message.role === "toolResult"
			) {
				// Regular LLM message - persist as SessionMessageEntry
				entryId = this.sessionManager.appendMessage(
					event.message,
					event.message.role === "assistant" ? responseFacts : undefined,
					event.message.role === "assistant" ? thinkingTimings : undefined,
				);
			}
			if (entryId) this._entryIdsByMessage.set(event.message, entryId);
			if (entryId && event.message.role === "assistant" && responseGeneration === this.responseMetricsGeneration) {
				this.responseMetricsEntry = entryId;
			}
			const deliveredTransition = this._immediatePromptTransition;
			if (event.message.role === "user" && deliveredTransition) {
				const isSingleDelivery = event.message === deliveredTransition.deliveryMessage;
				const isBatchDelivery = deliveredTransition.deliveryBatch?.includes(event.message) ?? false;
				if (isSingleDelivery || isBatchDelivery)
					this._decideImmediatePromptDelivery(deliveredTransition, "delivered");
			}
			// Other message types (bashExecution, compactionSummary, branchSummary) are persisted elsewhere

			if (event.message.role === "assistant") {
				const assistantMsg = event.message as AssistantMessage;
				this._lastAssistantMessage = assistantMsg;
				if (assistantMsg.stopReason !== "error" && assistantMsg.stopReason !== "length") {
					this._overflowRecoveryAttempted = false;
				}
				if (assistantMsg.stopReason !== "error" && assistantMsg.stopReason !== "aborted") {
					const selectorModel = this.model;
					const leafId = this.sessionManager.getLeafId();
					if (selectorModel && leafId) {
						const physicalModel = isVirtualModel(selectorModel)
							? (this._modelRuntime.getPhysicalModel(assistantMsg.provider, assistantMsg.model) ?? selectorModel)
							: selectorModel;
						const route = computeRouteFingerprint(selectorModel, physicalModel);
						this._lastRequestCapture.commitPendingLiveSuccess({
							branchLeafId: leafId,
							routeFingerprint: route.fingerprint,
							thinkingLevel: this.thinkingLevel,
							usage: assistantMsg.usage,
							capturedAtMs: Date.now(),
						});
					}
				}

				// Reset retry counter immediately on successful non-empty assistant response.
				// This prevents accumulation across multiple LLM calls within a turn.
				if (assistantMsg.stopReason !== "error" && !isEmptyAssistantTurn(assistantMsg)) {
					if (this._retryAttempt > 0) {
						this._emit({
							type: "auto_retry_end",
							success: true,
							attempt: this._retryAttempt,
						});
						this._retryAttempt = 0;
					}
					if (this._emptyTurnRetryAttempt > 0) {
						this._emit({
							type: "auto_retry_end",
							success: true,
							attempt: this._emptyTurnRetryAttempt,
						});
						this._emptyTurnRetryAttempt = 0;
					}
				}
			}
		}

		// A turn ends after its assistant message and every tool result has been appended,
		// so this is the first point in the run where a context-only custom message can be
		// inserted without landing between a tool call and its result. Flushing after the
		// extension and listener dispatch above also picks up messages that turn_end
		// handlers queued.
		if (event.type === "turn_end") {
			this._flushPendingCustomMessages();
		}
	};

	private _willRetryAfterAgentEnd(event: Extract<AgentEvent, { type: "agent_end" }>): boolean {
		if (this._agentRunAbortRequested) return false;
		if (this._pendingLoopRecovery) return true;
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled) {
			return false;
		}

		for (let i = event.messages.length - 1; i >= 0; i--) {
			const message = event.messages[i];
			if (message.role === "assistant") {
				const assistantMsg = message as AssistantMessage;
				const hasBudget = settings.maxRetries <= 0 || this._retryAttempt < settings.maxRetries;
				if (hasBudget && this._isRetryableError(assistantMsg)) {
					return true;
				}
				return this._isRetryableEmptyTurn(assistantMsg);
			}
		}
		return false;
	}

	private _findPersistedMessageEntryId(message: AgentMessage): string | undefined {
		const mapped = this._entryIdsByMessage.get(message);
		if (mapped) return mapped;
		for (const entry of [...this.sessionManager.getBranch()].reverse()) {
			if (entry.type === "message" && entry.message === message) return entry.id;
		}

		const messageIndex = this.agent.state.messages.indexOf(message);
		if (messageIndex < 0) return undefined;
		const projection = this.sessionManager.buildSessionProjection();
		let projectedIndex = 0;
		for (const entry of projection.entries) {
			for (let i = 0; i < entry.messages.length; i++) {
				if (projectedIndex === messageIndex) {
					this._entryIdsByMessage.set(message, entry.sourceEntry.id);
					return entry.sourceEntry.id;
				}
				projectedIndex++;
			}
		}
		return undefined;
	}

	/**
	 * Persistently omit a failed attempt and its tool results from model context. Results are
	 * found in the projected context, so the pair stays together whether the attempt comes from
	 * the current run or a resumed session. An unpaired result fails the next request (#11227).
	 */
	private _recordedThinkingTimings(message: AssistantMessage): RecordedThinkingTimings | undefined {
		if (this.currentThinkingEnds.size === 0) return undefined;
		const startedAt = validClock(message.requestStartedAt ?? message.timestamp);
		const parts: ThinkingPartTiming[] = [];
		for (const [index, endedAt] of this.currentThinkingEnds) {
			parts.push({ index, ...(startedAt !== undefined ? { startedAt } : {}), endedAt });
		}
		parts.sort((a, b) => a.index - b.index);
		return { v: THINKING_TIMINGS_VERSION, parts };
	}

	private _omitRecoveryAttempt(message: AssistantMessage, suppliedToolResults?: AgentMessage[]): void {
		let toolResults = suppliedToolResults;
		if (!toolResults) {
			const toolCallIds = new Set(message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : [])));
			// A context edit replaces the projected copy, so match it by source entry as well.
			const entryId = this._findPersistedMessageEntryId(message);
			const messages = this.agent.state.messages;
			const index = messages.findIndex(
				(m) => m === message || (entryId !== undefined && this._entryIdsByMessage.get(m) === entryId),
			);
			toolResults = [];
			for (const candidate of index < 0 ? [] : messages.slice(index + 1)) {
				if (candidate.role === "assistant") break;
				if (candidate.role === "toolResult" && toolCallIds.has(candidate.toolCallId)) toolResults.push(candidate);
			}
		}
		const targets = [message, ...toolResults];
		const targetIds = targets.map((target) => this._findPersistedMessageEntryId(target));
		const unresolvedProjectedTarget = targets.some(
			(target, index) => targetIds[index] === undefined && this.agent.state.messages.includes(target),
		);
		if (unresolvedProjectedTarget) {
			throw new Error("Cannot persist recovery omission because a projected message has no source entry");
		}
		for (const targetId of targetIds) {
			if (!targetId) continue;
			const editId = this.sessionManager.appendContextEdit(targetId, null);
			const entry = this.sessionManager.getEntry(editId);
			if (entry) this._emit({ type: "entry_appended", entry });
		}
		this._refreshFinalizedContext();
	}

	/** Find the last assistant message in agent state (including aborted ones) */
	private _findLastAssistantMessage(): AssistantMessage | undefined {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg.role === "assistant") {
				return msg as AssistantMessage;
			}
		}
		return undefined;
	}

	private _replaceMessageInPlace(target: AgentMessage, replacement: AgentMessage): void {
		// Agent-core stores the finalized message object in its state before emitting message_end.
		// SessionManager persistence happens later in _handleAgentEvent() with event.message.
		// Mutating this object in place keeps agent state, later turn/agent events, listeners,
		// and the eventual SessionManager.appendMessage(event.message) persistence in sync.
		if (target === replacement) {
			return;
		}

		const targetRecord = target as unknown as Record<string, unknown>;
		for (const key of Object.keys(targetRecord)) {
			delete targetRecord[key];
		}
		Object.assign(targetRecord, replacement);
	}

	/** Emit extension events based on agent events */
	private async _emitExtensionEvent(event: AgentEvent): Promise<void> {
		if (event.type === "agent_start") {
			this._turnIndex = 0;
			await this._extensionRunner.emit({ type: "agent_start" });
		} else if (event.type === "agent_end") {
			await this._extensionRunner.emit({ type: "agent_end", messages: event.messages });
		} else if (event.type === "request_start") {
			await this._extensionRunner.emit({
				type: "request_start",
				timestamp: event.timestamp,
				...(event.requestStartedAtMs !== undefined ? { requestStartedAtMs: event.requestStartedAtMs } : {}),
			});
		} else if (event.type === "turn_start") {
			const extensionEvent: TurnStartEvent = {
				type: "turn_start",
				turnIndex: this._turnIndex,
				timestamp: Date.now(),
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "turn_end") {
			if (event.message.role === "assistant" && !this._boundaryDispatchedMessages.delete(event.message)) {
				await this._dispatchTurnEndBoundary(event.message, event.toolResults);
			}
			this._turnIndex++;
		} else if (event.type === "message_start") {
			const extensionEvent: MessageStartEvent = {
				type: "message_start",
				message: event.message,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_update") {
			const extensionEvent: MessageUpdateEvent = {
				type: "message_update",
				message: event.message,
				assistantMessageEvent: event.assistantMessageEvent,
				...(event.requestStartedAtMs !== undefined ? { requestStartedAtMs: event.requestStartedAtMs } : {}),
				...(event.responseAtMs !== undefined ? { responseAtMs: event.responseAtMs } : {}),
				...(event.firstDeltaAtMs !== undefined ? { firstDeltaAtMs: event.firstDeltaAtMs } : {}),
				...(event.answerAtMs !== undefined ? { answerAtMs: event.answerAtMs } : {}),
				...(event.thinkingStartedAtMs !== undefined ? { thinkingStartedAtMs: event.thinkingStartedAtMs } : {}),
				...(event.thinkingEndedAtMs !== undefined ? { thinkingEndedAtMs: event.thinkingEndedAtMs } : {}),
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_end") {
			const extensionEvent: MessageEndEvent = {
				type: "message_end",
				message: event.message,
				...(event.requestStartedAtMs !== undefined ? { requestStartedAtMs: event.requestStartedAtMs } : {}),
				...(event.responseAtMs !== undefined ? { responseAtMs: event.responseAtMs } : {}),
				...(event.firstDeltaAtMs !== undefined ? { firstDeltaAtMs: event.firstDeltaAtMs } : {}),
				...(event.answerAtMs !== undefined ? { answerAtMs: event.answerAtMs } : {}),
				...(event.thinkingStartedAtMs !== undefined ? { thinkingStartedAtMs: event.thinkingStartedAtMs } : {}),
				...(event.thinkingEndedAtMs !== undefined ? { thinkingEndedAtMs: event.thinkingEndedAtMs } : {}),
			};
			const replacement = await this._extensionRunner.emitMessageEnd(extensionEvent);
			if (replacement) {
				// Untyped extension handlers can return messages with null/missing content;
				// normalize so it never enters agent state or session history.
				const normalized =
					(replacement.role === "user" ||
						replacement.role === "assistant" ||
						replacement.role === "toolResult" ||
						replacement.role === "custom") &&
					replacement.content == null
						? ({ ...replacement, content: [] } as AgentMessage)
						: replacement;
				this._replaceMessageInPlace(event.message, normalized);
			}
		} else if (event.type === "tool_execution_start") {
			const extensionEvent: ToolExecutionStartEvent = {
				type: "tool_execution_start",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_update") {
			const extensionEvent: ToolExecutionUpdateEvent = {
				type: "tool_execution_update",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
				partialResult: event.partialResult,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_end") {
			const extensionEvent: ToolExecutionEndEvent = {
				type: "tool_execution_end",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				result: event.result,
				isError: event.isError,
				...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
			};
			await this._extensionRunner.emit(extensionEvent);
		}
	}

	/**
	 * Subscribe to agent events.
	 * Session persistence is handled internally (saves messages on message_end).
	 * Multiple listeners can be added. Returns unsubscribe function for this listener.
	 */
	subscribe(listener: AgentSessionEventListener): () => void {
		this._eventListeners.push(listener);

		// Return unsubscribe function for this specific listener
		return () => {
			const index = this._eventListeners.indexOf(listener);
			if (index !== -1) {
				this._eventListeners.splice(index, 1);
			}
		};
	}

	/** Disconnect from agent events during disposal. */
	private _disconnectFromAgent(): void {
		if (this._unsubscribeAgent) {
			this._unsubscribeAgent();
			this._unsubscribeAgent = undefined;
		}
	}

	/**
	 * Remove all listeners and disconnect from agent.
	 * Call this when completely done with the session.
	 */
	dispose(): void {
		try {
			this.persistUnsentQueue();
		} catch {
			// Dispose must succeed even if persisting the unsent queue fails.
		}
		this._clearToolCallWatchdogs();
		invalidateActivityFacts(this);
		this._cachedTelemetry?.close();
		try {
			this.abortRetry();
			this.abortCompaction();
			this.abortBranchSummary();
			this.abortBash();
			this.agent.abort();
		} catch {
			// Dispose must succeed even if an abort hook throws.
		}

		this._extensionRunner.invalidate(
			"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().",
		);
		this._disconnectFromAgent();
		this._eventListeners = [];
		if (this._cacheWarmer) {
			this._cacheWarmer.onWarmed = undefined;
			this._cacheWarmer.cancel();
		}
		cleanupSessionResources(this.sessionId);
	}

	// =========================================================================
	// Read-only State Access
	// =========================================================================

	/** Refresh the public finalized transcript from the canonical session projection. */
	refreshContext(): void {
		this._refreshFinalizedContext();
	}

	/** Full agent state */
	get state(): AgentState {
		return this.agent.state;
	}

	/** Current cache-warming state and the policy inputs that produced it. */
	get cacheWarmingStatus(): CacheWarmingStatus | undefined {
		return this._cacheWarmer?.status;
	}

	/** Persist the cache-warming mode and immediately reconcile active warming. */
	setCacheWarmingMode(mode: CacheWarmingMode): void {
		this.settingsManager.setCacheWarmingMode(mode);
		this._cacheWarmer?.onModeChanged();
	}

	/** Current model (may be undefined if not yet selected) */
	get model(): Model<any> | undefined {
		return this.agent.state.model;
	}

	/** Current thinking level */
	get thinkingLevel(): ThinkingLevel {
		return this.agent.state.thinkingLevel;
	}

	/** This session's working-context ceiling, or null when it uses the model's own. */
	get contextLimit(): number | null {
		return this._contextLimit;
	}

	/**
	 * The working window for history policy: the session's ceiling when it set one, else the
	 * model's own working window. The model's physical contextWindow remains the request limit,
	 * and a ceiling above it cannot widen the provider's capacity.
	 */
	private _workingWindow(model: Model<any> | undefined): number {
		const physical = model?.contextWindow ?? 0;
		if (this._contextLimit === null) return model?.workingContextWindow ?? physical;
		return physical > 0 ? Math.min(this._contextLimit, physical) : this._contextLimit;
	}

	/** Under a virtual selection, the physical model and thinking level of the latest successful response. */
	get routedModel(): { model: Model<any>; thinkingLevel?: ThinkingLevel } | undefined {
		if (!this.model || !isVirtualModel(this.model)) return undefined;
		// The manager revision also advances on reloads and branch changes. The catalog
		// can change independently, for example when a refresh updates a model window.
		const revision = this.sessionManager.getRevision();
		const catalog = this._modelRuntime.getModelCatalogSnapshot();
		const cached = this._routedModelCache;
		if (cached?.revision === revision && cached.catalog === catalog) {
			return cached.value ? { ...cached.value } : undefined;
		}

		const latest = this.sessionManager.getLatestContextResponse();
		const model = latest && this._modelRuntime.getPhysicalModel(latest.provider, latest.model);
		const value = model && { model, thinkingLevel: latest?.thinkingLevel };
		this._routedModelCache = { revision, catalog, value };
		return value ? { ...value } : undefined;
	}

	/** Whether the session is currently processing an agent run or post-run continuation. */
	get isStreaming(): boolean {
		return this._isAgentRunActive;
	}

	/** Whether an immediate prompt transition is pending, including preflight before model activity. */
	get isImmediatePromptPending(): boolean {
		return this._immediatePromptPromise !== undefined;
	}

	/**
	 * Whether an immediate prompt is still delivering, so a new send would race it.
	 *
	 * A compaction-only interrupt is excluded: nothing of the user's is running, so the next send
	 * supersedes it instead of waiting for it.
	 */
	get isImmediatePromptDelivering(): boolean {
		const transition = this._immediatePromptTransition;
		if (!transition || transition.delivery !== "undelivered") return false;
		return transition.interruptingCompactionOnly !== true;
	}

	/** Whether the session has no active agent run, compaction, branch summary, retry, or queued continuation. */
	get isIdle(): boolean {
		return !this._isAgentRunActive && !this._customPromptPreparation && !this.isCompacting;
	}

	/** Current effective system prompt, including changes not yet sent to the model. */
	get systemPrompt(): string {
		return buildSystemPrompt({
			...(this._runSystemPromptOptions ?? this._baseSystemPromptOptions),
			model: this._promptModel(),
		});
	}

	/** The model section's identity: always the model the next request goes to. */
	private _promptModel(): SystemPromptModel {
		const { id, name, provider } = this.agent.state.model;
		return { id, name, provider };
	}

	/**
	 * The live base prompt options, set to name the model the next request goes to. A model switch does not rebuild
	 * them, so `before_agent_start` and `getSystemPromptOptions()` would otherwise show the model of the last rebuild,
	 * and a prompt an extension builds from them would send it.
	 */
	private _currentBaseSystemPromptOptions(): NormalizedBuildSystemPromptOptions {
		this._baseSystemPromptOptions.model = this._promptModel();
		return this._baseSystemPromptOptions;
	}

	/** Current retry attempt (0 if not retrying) */
	get retryAttempt(): number {
		return this._retryAttempt;
	}

	/**
	 * Get the names of currently active tools, which are the tools declared to the model.
	 * Tools with `codemode` or `deferred` exposure are callable from other tools without being active.
	 */
	getActiveToolNames(): string[] {
		return this.agent.state.tools.map((t) => t.name);
	}

	/** Get the names of the tools that tools can call through `ctx.executeTool()`. */
	getCallableToolNames(): string[] {
		return this._getCallableTools().map((t) => t.name);
	}

	/**
	 * Get all configured tools with name, description, parameter and output schemas, prompt guidelines, and source metadata.
	 */
	getAllTools(): ToolInfo[] {
		return Array.from(this._toolDefinitions.values()).map(({ definition, sourceInfo }) => ({
			name: definition.name,
			description: definition.description,
			parameters: definition.parameters,
			outputSchema: definition.outputSchema,
			promptGuidelines: definition.promptGuidelines,
			exposure: this._getToolExposure(definition.name),
			...(definition.namespace ? { namespace: definition.namespace } : {}),
			...(definition.annotations ? { annotations: { ...definition.annotations } } : {}),
			...(definition.reachesTools ? { reachesTools: definition.reachesTools } : {}),
			sourceInfo,
		}));
	}

	getToolDefinition(name: string): ToolDefinition | undefined {
		return this._toolDefinitions.get(name)?.definition;
	}

	/**
	 * Set active tools by name.
	 * Only tools in the registry can be enabled. Unknown and hidden tool names are ignored.
	 * Also rebuilds the system prompt to reflect the new tool set.
	 * Changes take effect on the next agent turn.
	 */
	setActiveToolsByName(toolNames: string[]): void {
		const previous = this.getActiveToolNames();
		this._setActiveTools(toolNames);
		this._lastRequestCapture.invalidate();
		// A loadout that deactivates a tool of the restored one replaces it, and its pending tools are
		// dropped. One that only adds tools, like activating tool_search, keeps them, and so does one
		// that only deactivates tools outside the restored loadout, such as an extension's own tool that
		// the restore or reload activated as newly registered.
		const active = new Set(this.getActiveToolNames());
		if (previous.some((name) => !active.has(name) && this._restoredToolNames.has(name))) {
			this._pendingToolNames.clear();
		}
	}

	private _setActiveTools(toolNames: string[]): void {
		const tools = this._applyToolLoadout(toolNames);
		for (const tool of tools) this._pendingToolNames.delete(tool.name);
		this._rebuildSystemPrompt(tools.map((tool) => tool.name));
	}

	/**
	 * Whether `--tools` and `--exclude-tools` keep the tool registered. MCP tools stay registered
	 * unless the allowlist filters them (see `_allowlistFiltersMcp`).
	 */
	private _isAllowedTool(name: string): boolean {
		if (this._excludedTools?.(name)) return false;
		if (!this._allowedTools || this._allowedTools(name)) return true;
		return !this._allowlistFiltersMcp && isMcpToolName(name);
	}

	/**
	 * Whether the tool may be active, which declares it to the model. MCP tools the allowlist keeps
	 * without matching them are only for codemode and tool_search: they may be declared only when
	 * tool_search can load them (non-`direct` exposure and tool_search registered). This also applies
	 * to tools restored from the transcript or set by extensions.
	 */
	private _isActivatable(name: string): boolean {
		if (!this._allowedTools || this._allowedTools(name) || !isMcpToolName(name)) return true;
		return this._getToolExposure(name) !== "direct" && this._toolRegistry.has("tool_search");
	}

	private _getToolExposure(name: string): ToolExposure {
		return this._toolDefinitions.get(name)?.definition.exposure ?? "direct";
	}

	/**
	 * Tools callable through `ctx.executeTool()`: the active `direct` tools and every registered
	 * `codemode` or `deferred` tool.
	 */
	private _getCallableTools(active: ReadonlySet<string> = new Set(this.getActiveToolNames())): AgentTool[] {
		return [...this._toolRegistry.values()].filter((tool) => {
			const exposure = this._getToolExposure(tool.name);
			return exposure === "codemode" || exposure === "deferred" || (exposure === "direct" && active.has(tool.name));
		});
	}

	/** The session's tools as `prepareLoadout` and `directCallError` see them, with `declared` the active tools. */
	private _toolLoadout(declared: AgentTool[]): ToolLoadout {
		return {
			declared,
			callable: this._getCallableTools(new Set(declared.map((tool) => tool.name))),
			registered: [...this._toolRegistry.values()],
			getExposure: (name) => this._getToolExposure(name),
			getNamespace: (name) => this._toolDefinitions.get(name)?.definition.namespace,
			getPromptGuidelines: (name) => this._toolPromptGuidelines.get(name) ?? [],
		};
	}

	/**
	 * Set the agent's tools for the given active tool names and return them. The active tools are
	 * the registered, non-hidden ones; they are declared to the model. Active tools with a
	 * `prepareLoadout` hook can change the declared descriptions and hide declarations from
	 * requests (see {@link _installHiddenDeclarationsProjection}).
	 *
	 * The active tools are a set: tools that stay active keep their current order and newly active
	 * ones are appended, so reordering the same names does not change the prompt (#11495).
	 */
	private _resolveToolLoadout(toolNames: string[]): { declared: AgentTool[]; hidden: Set<string> } {
		const requested = new Set(toolNames);
		const kept = this.getActiveToolNames().filter((name) => requested.has(name));
		const tools = [...new Set([...kept, ...requested])].flatMap((name) => {
			const tool = this._toolRegistry.get(name);
			return tool && this._getToolExposure(name) !== "hidden" && this._isActivatable(name) ? [tool] : [];
		});
		const hooks = tools.flatMap((tool) => {
			const entry = this._toolDefinitions.get(tool.name);
			return entry?.definition.prepareLoadout ? [entry] : [];
		});
		const hidden = new Set<string>();
		let declared = tools;
		if (hooks.length > 0) {
			const loadout = this._toolLoadout(tools);
			const descriptions = new Map<string, string>();
			for (const { definition, sourceInfo } of hooks) {
				try {
					const changes = definition.prepareLoadout?.(loadout);
					for (const [name, description] of Object.entries(changes?.descriptions ?? {})) {
						descriptions.set(name, description);
					}
					for (const name of changes?.hiddenDeclarations ?? []) hidden.add(name);
				} catch (error) {
					this._extensionRunner.emitError({
						extensionPath: sourceInfo.path,
						event: "prepare_loadout",
						error: error instanceof Error ? error.message : String(error),
						stack: error instanceof Error ? error.stack : undefined,
					});
				}
			}
			declared = tools.map((tool) => {
				const description = descriptions.get(tool.name);
				return description === undefined ? tool : { ...tool, description };
			});
		}
		return { declared, hidden };
	}

	private _applyToolLoadout(toolNames: string[]): AgentTool[] {
		const { declared, hidden } = this._resolveToolLoadout(toolNames);
		this._hiddenDeclarations = hidden;
		this.agent.state.tools = declared;
		return declared;
	}

	/** Whether compaction or branch summarization is currently running */
	get isCompacting(): boolean {
		return (
			this._autoCompactionAbortController !== undefined ||
			this._compactionAbortController !== undefined ||
			this._branchSummaryAbortController !== undefined
		);
	}

	/** All messages including custom types like BashExecutionMessage */
	get messages(): AgentMessage[] {
		return this.agent.state.messages;
	}

	/** Current steering mode */
	get steeringMode(): "all" | "one-at-a-time" {
		return this.agent.steeringMode;
	}

	/** Current follow-up mode */
	get followUpMode(): "all" | "one-at-a-time" {
		return this.agent.followUpMode;
	}

	/** Current session file path, or undefined if sessions are disabled */
	get sessionFile(): string | undefined {
		return this.sessionManager.getSessionFile();
	}

	/** Current session ID */
	get sessionId(): string {
		return this.sessionManager.getSessionId();
	}

	/** Current session display name, if set */
	get sessionName(): string | undefined {
		return this.sessionManager.getSessionName();
	}

	/** Scoped models for cycling (from --models flag) */
	get scopedModels(): ReadonlyArray<{ model: Model<any>; thinkingLevel?: ThinkingLevel }> {
		return this._scopedModels;
	}

	/** Update scoped models for cycling */
	setScopedModels(scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>): void {
		this._scopedModels = scopedModels;
	}

	/** File-based prompt templates */
	get promptTemplates(): ReadonlyArray<PromptTemplate> {
		return this._resourceLoader.getPrompts().prompts;
	}

	private _normalizePromptSnippet(text: string | undefined): string | undefined {
		if (!text) return undefined;
		const oneLine = text
			.replace(/[\r\n]+/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		return oneLine.length > 0 ? oneLine : undefined;
	}

	private _normalizePromptGuidelines(guidelines: string[] | undefined): string[] {
		if (!guidelines || guidelines.length === 0) {
			return [];
		}

		const unique = new Set<string>();
		for (const guideline of guidelines) {
			const normalized = guideline.trim();
			if (normalized.length > 0) {
				unique.add(normalized);
			}
		}
		return Array.from(unique);
	}

	private _rebuildSystemPrompt(toolNames: string[]): void {
		const validToolNames = toolNames.filter((name) => this._toolRegistry.has(name));
		const toolSnippets: Record<string, string> = {};
		for (const name of this._toolRegistry.keys()) {
			const snippet = this._toolPromptSnippets.get(name);
			// Tools without a snippet are not listed.
			if (snippet) toolSnippets[name] = snippet;
		}

		const loaderSystemPrompt = this._resourceLoader.getSystemPrompt();
		const loaderAppendSystemPrompt = this._resourceLoader.getAppendSystemPrompt();
		const appendSystemPrompt = loaderAppendSystemPrompt.length > 0 ? loaderAppendSystemPrompt.join("\n\n") : "";
		const loadedSkills = this._resourceLoader.getSkills().skills;
		const loadedContextFiles = this._resourceLoader.getAgentsFiles().agentsFiles;

		this._baseSystemPromptOptions = normalizeBuildSystemPromptOptions({
			cwd: this._cwd,
			skills: loadedSkills,
			contextFiles: loadedContextFiles,
			customPrompt: loaderSystemPrompt,
			appendSystemPrompt,
			selectedTools: validToolNames,
			hiddenTools: [...this._hiddenDeclarations],
			model: this._promptModel(),
			toolSnippets,
			toolGuidelines: Object.fromEntries(this._toolPromptGuidelines),
		});
	}

	/**
	 * Apply a prompt and tool loadout for the next request. Sets the executable tools and
	 * returns a system message patching the prompt sections the model currently has (replayed
	 * from `messages`), or undefined when the prompt is unchanged. Tool changes are declared by
	 * the agent loop before the request.
	 *
	 * A forced prompt does not affect the transcript: the structured sections are still diffed
	 * and persisted, and the forced text is projected onto the request by
	 * {@link _installAgentForcedPromptProjection}.
	 */
	private _preparePromptAndToolLoadout(
		options: NormalizedBuildSystemPromptOptions,
		messages: AgentMessage[] = this.agent.state.messages,
	): SystemMessage | undefined {
		options.selectedTools = this._applyToolLoadout(options.selectedTools).map((tool) => tool.name);
		// The tool list and rules must match the declarations the request carries.
		options.hiddenTools = [...this._hiddenDeclarations];
		// The model may have changed since the options were built (setModel, cycleModel, extensions).
		options.model = this._promptModel();
		const sections = diffSystemPromptSections(
			getCurrentSystemMessage(messages)?.sections ?? {},
			buildSystemPromptSections(options),
		);
		return sections ? { role: "system", content: "", sections, timestamp: Date.now() } : undefined;
	}

	/**
	 * Send a forced prompt as the provider's leading system prompt without recording it.
	 *
	 * A `before_agent_start` handler that returns `systemPrompt` needs that exact text at the
	 * head of the request; a mid-conversation system message would leave the original prompt
	 * in place. The forced text is a rendering of the current prompt, so the transcript keeps
	 * its structured sections and the request is projected instead: the system messages
	 * collapse into one head holding the forced text and the current tools. Runs after the
	 * `context` extension handlers.
	 */
	/**
	 * Remove the declarations that `prepareLoadout` hooks hide from every request. The whole
	 * transcript is filtered with the current set, so the projected declarations stay consistent
	 * across requests and only change when the loadout does.
	 */
	private _installHiddenDeclarationsProjection(): void {
		const previousTransformContext = this.agent.transformContext;
		this.agent.transformContext = async (messages, signal) => {
			const transformed = previousTransformContext ? await previousTransformContext(messages, signal) : messages;
			const hidden = this._hiddenDeclarations;
			if (hidden.size === 0) return transformed;
			return transformed.map((message) => {
				if (message.role !== "system" || (!message.toolsAdded && !message.toolsRemoved)) return message;
				const { toolsAdded, toolsRemoved, ...rest } = message;
				const added = toolsAdded?.filter((tool) => !hidden.has(tool.name)) ?? [];
				const removed = toolsRemoved?.filter((tool) => !hidden.has(tool.name)) ?? [];
				return {
					...rest,
					...(added.length > 0 ? { toolsAdded: added } : {}),
					...(removed.length > 0 ? { toolsRemoved: removed } : {}),
				};
			});
		};
	}

	private _installAgentForcedPromptProjection(): void {
		const previousTransformContext = this.agent.transformContext;
		this.agent.transformContext = async (messages, signal) => {
			const transformed = previousTransformContext ? await previousTransformContext(messages, signal) : messages;
			const forced = this._runSystemPromptOptions?.forceSystemPrompt;
			if (forced === undefined) return transformed;
			const current = getCurrentSystemMessage(transformed);
			const head: SystemMessage = {
				role: "system",
				content: forced,
				...(current?.toolsAdded ? { toolsAdded: current.toolsAdded } : {}),
				timestamp: current?.timestamp ?? Date.now(),
			};
			return [head, ...transformed.filter((message) => message.role !== "system")];
		};
	}

	/**
	 * Restore the active tool loadout declared by the session transcript, if it declares one.
	 * Tools reachable only from other tools are never declared, but they do not depend on the active
	 * set, so the transcript's declarations are the whole loadout.
	 * @param modifiers `+name`/`-name` entries applied to the restored loadout.
	 */
	private _restoreToolsFromTranscript(modifiers: readonly string[] = []): void {
		this._pendingToolNames.clear();
		this._restoredToolNames.clear();
		// All system messages on the branch, including those before a compaction. Compaction snapshots
		// are derived from these, so replaying them gives the current loadout.
		const systemMessages = this.sessionManager
			.getBranch()
			.flatMap((entry) => (entry.type === "message" && entry.message.role === "system" ? [entry.message] : []));
		// No recorded loadout: keep the current tools.
		if (systemMessages.length === 0) return;
		// Tools the branch ever added or removed. Removed tools stay inactive.
		const mentioned = new Set(
			systemMessages
				.flatMap((message) => [...(message.toolsAdded ?? []), ...(message.toolsRemoved ?? [])])
				.map((tool) => tool.name),
		);
		// Extension tools the branch never mentioned were registered after it recorded its loadout, so
		// they are activated like newly registered tools. Built-in tools follow `defaultTools` instead.
		const newTools = [...this._toolRegistry.keys()].filter(
			(name) =>
				!mentioned.has(name) && !this._baseToolDefinitions.has(name) && this._isActivatedOnRegistration(name),
		);
		// The recorded loadout plus the new tools, with `--tools +name`/`-name` applied.
		const names = applyToolModifiers(
			[...getCurrentTools(systemMessages).map((tool) => tool.name), ...newTools],
			modifiers,
		);
		// Recorded tools that are not registered yet, such as MCP tools of servers still connecting, are
		// activated when they register. Excluded tools never register, so they are not kept pending.
		this._pendingToolNames = new Set(names.filter((name) => this._isAllowedTool(name)));
		this._restoredToolNames = new Set(
			applyToolModifiers(
				getCurrentTools(systemMessages).map((tool) => tool.name),
				modifiers,
			),
		);
		// Ignores names that are not registered.
		this._setActiveTools(names);
	}

	// =========================================================================
	// Prompting
	// =========================================================================

	private _assertPromptAdmission(
		immediateGeneration?: number,
		immediateTransition?: ImmediatePromptTransition,
		customPreparation?: CustomPromptPreparation,
	): void {
		if (this.agent.stopRequested) throw new SessionStoppedError();
		if (immediateGeneration !== undefined && immediateGeneration !== this._immediatePromptGeneration) {
			throw new ImmediatePromptCancelledError();
		}
		if (
			immediateTransition !== this._immediatePromptTransition &&
			(immediateTransition || this._immediatePromptTransition)
		) {
			throw new Error("An immediate prompt transition is pending.");
		}
		if (this._activeAgentRunToken || this._isAgentRunActive || this.agent.state.isStreaming) {
			throw new AgentBusyError();
		}
		const handedOffPreparation =
			immediateTransition !== undefined &&
			immediateTransition === this._immediatePromptTransition &&
			customPreparation?.immediateTransition !== undefined &&
			customPreparation.immediateTransition === immediateTransition;
		if (
			this._customPromptPreparation &&
			this._customPromptPreparation !== customPreparation &&
			!(
				immediateTransition !== undefined &&
				immediateTransition === this._immediatePromptTransition &&
				this._customPromptPreparation.immediateTransition === immediateTransition
			)
		) {
			throw new AgentBusyError();
		}
		if (customPreparation && this._customPromptPreparation !== customPreparation && !handedOffPreparation) {
			throw new AgentBusyError();
		}
	}

	/**
	 * Drive a prepared run to settlement: start the agent, then continue through queued messages and
	 * the pre-settle boundary until the run ends. The starting messages are prepared by the caller
	 * (`_preparePromptTurn` plus its starting message), so immediate steering can interrupt, promote
	 * a queued message, or start a custom-message run without rebuilding them.
	 */
	private async _runAgentPrompt(
		messages: AgentMessage | AgentMessage[],
		immediateGeneration?: number,
		immediateTransition?: ImmediatePromptTransition,
		deliveryMessage?: AgentMessage,
		customPreparation?: CustomPromptPreparation,
		turnStart?: PreparedPromptTurn,
		onStarted?: () => void,
		includeSteeringUsers = false,
		promotedInputs?: PromotedPromptInputs,
		runKind: "prompt" | "pendingTools" | "continue" = "prompt",
	): Promise<void> {
		this._assertPromptAdmission(immediateGeneration, immediateTransition, customPreparation);
		this._parked = false;
		if (immediateTransition && immediateGeneration === undefined) {
			// Public preflight may have awaited since the drain check. Unsafe staging still rejects
			// acquisition; a committed quarantine's observer error is reported after safe intentions run.
			this._stageImmediatePromptActionQueues(immediateTransition);
		}

		// Loadout callbacks may reenter the session. Resolve locally, then recheck before
		// committing state and acquiring Agent in one callback-free synchronous boundary.
		const options = turnStart ? normalizeBuildSystemPromptOptions(turnStart.systemPromptOptions) : undefined;
		const loadout = options
			? this._resolveToolLoadout(turnStart?.handlerEditedTools ? options.selectedTools : this.getActiveToolNames())
			: undefined;
		if (options && loadout) {
			options.selectedTools = loadout.declared.map((tool) => tool.name);
			options.hiddenTools = [...loadout.hidden];
		}
		const sections = options
			? diffSystemPromptSections(
					getCurrentSystemMessage(this.agent.state.messages)?.sections ?? {},
					buildSystemPromptSections(options),
				)
			: undefined;
		if (
			customPreparation &&
			this._customPromptPreparation === customPreparation &&
			!immediateTransition &&
			this._immediatePromptTransition
		) {
			// The interrupt is scheduled asynchronously; enroll now so the ready batch keeps
			// its owner even when the loadout callback registered the transition just above.
			if (!customPreparation.immediateTransition) {
				customPreparation.immediateTransition = this._immediatePromptTransition;
				customPreparation.handoffMessages = [customPreparation.message, ...customPreparation.messages];
				this._immediatePromptTransition.actions.push({ type: "customPreparation", preparation: customPreparation });
			}
			if (customPreparation.immediateTransition === this._immediatePromptTransition) return;
		}
		this._assertPromptAdmission(immediateGeneration, immediateTransition, customPreparation);
		const startingMessages = customPreparation
			? [...(customPreparation.handoffMessages ?? [customPreparation.message, ...customPreparation.messages])]
			: Array.isArray(messages)
				? [...messages]
				: [messages];
		if (promotedInputs) promotedInputs.deferredQueues = this.agent.takeAllQueuedMessages();
		if (includeSteeringUsers) {
			const queues = this.agent.takeAllQueuedMessages();
			startingMessages.unshift(...queues.steering.filter((message) => message.role === "user"));
			this.agent.restoreQueuedMessages({
				steering: queues.steering.filter((message) => message.role !== "user"),
				followUp: queues.followUp,
			});
		}
		if (turnStart) {
			if (promotedInputs) promotedInputs.nextTurnMessages = this._pendingNextTurnMessages;
			startingMessages.push(...this._pendingNextTurnMessages, ...turnStart.additionalMessages);
			this._pendingNextTurnMessages = [];
		}
		if (options && loadout) {
			if (sections) startingMessages.unshift({ role: "system", content: "", sections, timestamp: Date.now() });
			this.agent.state.tools = loadout.declared;
			this._hiddenDeclarations = loadout.hidden;
			this._runSystemPromptOptions = options;
		}

		const runToken = {};
		if (
			immediateGeneration !== undefined &&
			immediateTransition &&
			deliveryMessage &&
			immediateTransition === this._immediatePromptTransition
		) {
			immediateTransition.deliveryMessage = deliveryMessage;
		}
		const agentRun =
			runKind === "pendingTools"
				? this.agent.completePendingToolCalls()
				: runKind === "continue"
					? this.agent.continue()
					: this.agent.prompt(startingMessages);
		if (!this.agent.state.isStreaming) {
			await agentRun;
			throw new Error("Agent prompt did not acquire a run.");
		}
		this._activeAgentRunToken = runToken;
		this._isAgentRunActive = true;
		this._loopRecoveryAttempted = false;
		this._modelFallbackVisited.clear();
		this._pendingLoopRecovery = undefined;
		this._toollessFirstTurnMessage = undefined;
		this._agentRunAbortRequested = customPreparation?.abortRequested ?? false;
		if (!customPreparation?.abortRequested) this._abandonmentRequested = false;
		if (runKind === "prompt" && customPreparation && this._customPromptPreparation === customPreparation) {
			this._customPromptPreparation = undefined;
		}
		if (customPreparation?.abortRequested) this.agent.abort();
		let notificationFailure: ImmediatePromptFailure | undefined;
		try {
			try {
				onStarted?.();
			} catch (error) {
				notificationFailure = { error };
			}
			// Compaction before the prompt may have scheduled a retry; the new prompt replaces it.
			this._failedResponse = undefined;
			this._recordSelection();
			// The run records the loadout in the transcript; restored tools that did not register by now
			// are dropped, so a tool that never registers does not stay pending.
			this._pendingToolNames.clear();
			await agentRun;
			while (runKind !== "pendingTools" && !this._parked && this._shouldContinueAfterTurn()) {
				if (await this._handlePostAgentRun()) {
					if (this.agent.stopRequested) break;
					const abortRequested = this._agentRunAbortRequested;
					const continuePromise = this.agent.continue();
					if (abortRequested) {
						this.agent.abort();
					}
					await continuePromise;
					continue;
				}
				if (this.agent.stopRequested || this._agentRunAbortRequested || !(await this._runBeforeSettleBoundary()))
					break;
				if (this.agent.stopRequested || this._agentRunAbortRequested) break;
				await this.agent.continue();
			}
			if (notificationFailure) throw notificationFailure.error;
		} finally {
			if (this._activeAgentRunToken === runToken) {
				this._activeAgentRunToken = undefined;
				this._pendingLoopRecovery = undefined;
				this._toollessFirstTurnMessage = undefined;
				if (this._agentRunAbortRequested) this._finishCancelledRetry();
				this._failedResponse = undefined;
				this._runSystemPromptOptions = undefined;
				if (this._parked) {
					this._clearToolCallWatchdogs();
					this._isAgentRunActive = false;
					this._resolveIdleWaitIfIdle();
				} else {
					this._flushPendingBashMessages();
					this._flushPendingCustomMessages();
					await this._emitAgentSettled();
				}
			}
		}
	}

	/**
	 * Whether a finished turn continues into another one.
	 *
	 * The invariant: turn termination always drains the queued messages. A run that ends here either
	 * continues to deliver them, or hands the queue to the immediate-prompt transition, which owns it
	 * and delivers it in the order the interrupt chose. The interrupt decides only whether the new
	 * immediate message precedes the queued ones; it never suppresses the drain, so no queued message
	 * is left without an owner.
	 */
	private _shouldContinueAfterTurn(): boolean {
		if (this.agent.stopRequested) return false;
		if (!this._agentRunAbortRequested) return true;
		// The interrupt owns the queue's order, so this run hands it over rather than draining it.
		if (this._isInterruptingForImmediatePrompt) return false;
		return this._immediatePromptTransition || this._immediatePromptPromise
			? this._hasQueuedSteeringMessages()
			: this.agent.hasQueuedMessages();
	}

	private _hasQueuedSteeringMessages(): boolean {
		return this.agent.hasQueuedSteeringMessages();
	}
	/**
	 * Start a run from an idle custom message. It goes through the same setup as a user prompt, so
	 * before_agent_start handlers see it, the run's tool loadout is applied, and the next turn's
	 * system-prompt refresh does not patch away the sections those handlers added.
	 */
	private async _sendCustomRun(message: CustomMessage, onStarted?: () => void): Promise<void> {
		if (this._customPromptPreparation) throw new AgentBusyError();
		let resolveHandoffReady!: () => void;
		const handoffReady = new Promise<void>((resolve) => {
			resolveHandoffReady = resolve;
		});
		const resume = Promise.withResolvers<void>();
		const preparation: CustomPromptPreparation = {
			message,
			messages: [],
			abortRequested: false,
			handoffReady,
			resolveHandoffReady,
			resumePreflight: resume.promise,
			resolveResumePreflight: resume.resolve,
		};
		this._assertPromptAdmission();
		this._customPromptPreparation = preparation;
		try {
			this._flushPendingBashMessages();
			this._flushPendingCustomMessages();
			const turnStart = await this._preparePromptTurn(
				{ messageType: "custom", message },
				undefined,
				undefined,
				preparation,
			);
			preparation.turnStart = turnStart;
			if (preparation.immediateTransition) return;
			await this._runAgentPrompt(
				[message, ...preparation.messages],
				undefined,
				undefined,
				undefined,
				preparation,
				turnStart,
				onStarted,
			);
		} catch (error) {
			preparation.failure = { error };
			throw error;
		} finally {
			if (!preparation.immediateTransition && this._customPromptPreparation === preparation) {
				this._customPromptPreparation = undefined;
				this._resolveIdleWaitIfIdle();
			}
			preparation.resolveHandoffReady();
		}
	}

	private async _handlePostAgentRun(): Promise<boolean> {
		const message = this._lastAssistantMessage;
		this._lastAssistantMessage = undefined;
		if (this._agentRunAbortRequested) {
			this._pendingLoopRecovery = undefined;
			this._finishCancelledRetry();
			return this._shouldContinueAfterTurn();
		}
		if (this._pendingLoopRecovery) {
			const pending = this._pendingLoopRecovery;
			this._pendingLoopRecovery = undefined;
			this._loopRecoveryAttempted = true;
			if (await this._recoverFromLoop(pending)) {
				return !this._agentRunAbortRequested;
			}
			return false;
		}
		if (!message) return this.agent.hasQueuedMessages();

		if (this._isRetryableError(message) && (await this._prepareRetry(message))) {
			if (this._agentRunAbortRequested) this._finishCancelledRetry();
			this._failedResponse = message;
			return !this._agentRunAbortRequested;
		}
		if (this._agentRunAbortRequested) {
			this._finishCancelledRetry();
			return false;
		}

		if (this._isRetryableEmptyTurn(message) && (await this._prepareEmptyTurnRetry(message))) {
			if (this._agentRunAbortRequested) this._finishCancelledRetry();
			this._failedResponse = message;
			return !this._agentRunAbortRequested;
		}
		if (this._agentRunAbortRequested) {
			this._finishCancelledRetry();
			return false;
		}

		if (message.stopReason === "error" && this._retryAttempt > 0) {
			this._emit({
				type: "auto_retry_end",
				success: false,
				attempt: this._retryAttempt,
				finalError: message.errorMessage,
			});
			this._retryAttempt = 0;
		}

		if (isEmptyAssistantTurn(message) && this._emptyTurnRetryAttempt > 0) {
			this._emit({
				type: "auto_retry_end",
				success: false,
				attempt: this._emptyTurnRetryAttempt,
				finalError: EMPTY_ASSISTANT_TURN_ERROR,
			});
			this._emptyTurnRetryAttempt = 0;
		}

		if (
			this.model &&
			!this._agentRunAbortRequested &&
			message.stopReason === "error" &&
			!isContextOverflow(message, (this._modelForMessage(message) ?? this.model)?.contextWindow ?? 0)
		) {
			const reason: ModelErrorReason = isProviderContentPolicyRefusal(message)
				? "content-policy-refusal"
				: this._isRetryableError(message)
					? "retries-exhausted"
					: "non-retryable-error";
			const fallback = await this._switchToModelFallback(
				this.model,
				this._modelFallbackVisited,
				reason,
				new Error(message.errorMessage || "Model error"),
			);
			if (fallback) {
				try {
					this._omitRecoveryAttempt(message);
				} catch {
					// The failed assistant message may already be absent from the projection.
				}
				this._failedResponse = message;
				return true;
			}
		}

		if (await this._checkCompaction(message)) {
			return !this._agentRunAbortRequested;
		}

		// The low-level loop drains both queues before agent_end. Messages queued by
		// agent_end handlers require a fresh run before pre-settlement handlers fire.
		return !this._agentRunAbortRequested && this.agent.hasQueuedMessages();
	}

	private async _runBeforeSettleBoundary(): Promise<boolean> {
		if (!this._extensionRunner.hasHandlers("agent_before_settle")) return this.agent.hasQueuedMessages();
		this._isBeforeSettle = true;
		this._abortDuringBeforeSettle = false;
		try {
			const result = await this._extensionRunner.emitBoundary(
				{ type: "agent_before_settle", outcome: this._lastActivityOutcome },
				(entries) => this._buildBoundaryContext(entries, "agent_before_settle"),
			);
			this._commitBoundaryDrafts(result.entries);
			this._flushPendingCustomMessages();
			const finalContext = this._buildBoundaryContext([], "agent_before_settle");
			if (this._abortDuringBeforeSettle) return false;
			const shouldContinue = result.continue || this.agent.hasQueuedMessages();
			if (shouldContinue && !finalContext.canContinue) {
				if (result.continue) this._reportInvalidBoundaryContinuation("agent_before_settle");
				return false;
			}
			return shouldContinue;
		} finally {
			this._isBeforeSettle = false;
		}
	}

	private async _runInputHandlers(
		text: string,
		images: ImageContent[] | undefined,
		source: InputSource,
		streamingBehavior?: "steer" | "followUp",
	): Promise<{ text: string; images: ImageContent[] | undefined } | undefined> {
		if (!this._extensionRunner.hasHandlers("input")) {
			return { text, images };
		}

		const inputResult = await this._extensionRunner.emitInput(text, images, source, streamingBehavior);
		if (inputResult.action === "handled") {
			return undefined;
		}
		if (inputResult.action === "transform") {
			return { text: inputResult.text, images: inputResult.images ?? images };
		}
		return { text, images };
	}

	/** Finish restored calls before a continuation can change their tools or compact their context. */
	private async _completePendingToolCalls(
		immediateGeneration?: number,
		immediateTransition?: ImmediatePromptTransition,
		customPreparation?: CustomPromptPreparation,
		recheckAdmission = true,
	): Promise<void> {
		if (!this.agent.hasPendingToolCalls()) return;
		this._assertPromptAdmission(immediateGeneration, immediateTransition, customPreparation);
		await this._runAgentPrompt(
			[],
			immediateGeneration,
			immediateTransition,
			undefined,
			customPreparation,
			undefined,
			undefined,
			false,
			undefined,
			"pendingTools",
		);
		if (recheckAdmission && !this._parked) {
			this._assertPromptAdmission(immediateGeneration, immediateTransition, customPreparation);
		}
	}

	/** Replay only; print mode decides who continues after settlement has admitted any wakes. */
	async replayPendingToolCallsForPrintResume(): Promise<void> {
		await this._completePendingToolCalls(undefined, undefined, undefined, false);
	}

	/** Whether a print extension send still owns delivery, including its settlement hooks. */
	get hasPrintExtensionDeliveries(): boolean {
		return this._printExtensionDeliveries.size > 0;
	}

	/** Join the currently admitted sends; callers recheck for new deliveries and holds. */
	async waitForPrintExtensionDeliveries(): Promise<void> {
		await Promise.all(this._printExtensionDeliveries);
	}

	private _trackPrintExtensionDelivery(delivery: Promise<void>): Promise<void> {
		if (this._extensionMode !== "print" && this._extensionMode !== "json") return delivery;
		this._printExtensionDeliveries.add(delivery);
		return delivery.finally(() => this._printExtensionDeliveries.delete(delivery));
	}

	/** Admit the resumed prompt before wakes that arrive during its asynchronous preflight. */
	async promptForPrintResume(text: string, options?: PromptOptions): Promise<void> {
		const wakes: CustomMessage[] = [];
		let started = 0;
		try {
			await this._prompt(text, options, undefined, undefined, wakes);
			for (const wake of wakes) {
				if (this._parked || this.agent.stopRequested) break;
				await this._sendCustomRun(wake, () => started++);
			}
		} finally {
			if (this._printResumeWakes === wakes) this._printResumeWakes = undefined;
			// If the session parks again, do not lose reports it already accepted.
			for (const wake of wakes.slice(started)) this._appendCustomMessage(wake);
		}
	}

	/** Resume unanswered calls or a saved trailing result without adding a user message. */
	async resumeWithoutPrompt(
		savedTrailingResult = this.agent.state.messages.at(-1)?.role === "toolResult",
	): Promise<void> {
		const pending = this.agent.hasPendingToolCalls();
		if (pending) await this._completePendingToolCalls();
		if (pending && this._parked) return;
		if (!pending && !savedTrailingResult) {
			throw new Error("No unanswered tool call or trailing tool result to continue");
		}
		await this._runAgentPrompt(
			[],
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			undefined,
			"continue",
		);
	}

	/**
	 * Validate the model and authentication, compact when the last turn left an oversized context,
	 * then produce detached before_agent_start options/messages. Application belongs to acquisition. The starting
	 * message is built by the caller, so immediate steering can preflight a draft, a promoted queue
	 * entry, or a custom-message run the same way.
	 */
	private async _preparePromptTurn(
		trigger: BeforeAgentStartTrigger,
		immediateGeneration?: number,
		immediateTransition?: ImmediatePromptTransition,
		customPreparation?: CustomPromptPreparation,
	): Promise<PreparedPromptTurn> {
		this._assertPromptAdmission(immediateGeneration, immediateTransition, customPreparation);
		await this._completePendingToolCalls(immediateGeneration, immediateTransition, customPreparation);
		const model = this.model;
		if (!model) {
			throw new Error(formatNoModelSelectedMessage());
		}

		const hasConfiguredAuth =
			this._modelRuntime.hasConfiguredAuth(model.provider) ||
			(await this._modelRuntime.checkAuth(model.provider)) !== undefined;
		if (!hasConfiguredAuth) {
			const isOAuth = this._modelRuntime.isUsingOAuth(model.provider);
			if (isOAuth) {
				throw new Error(
					`Authentication failed for "${model.provider}". ` +
						`Credentials may have expired or network is unavailable. ` +
						`Run '/login ${model.provider}' to re-authenticate.`,
				);
			}
			throw new Error(formatNoApiKeyFoundMessage(model.provider));
		}

		if (customPreparation?.immediateTransition) await customPreparation.resumePreflight;
		const currentTransition = customPreparation?.immediateTransition ?? immediateTransition;
		this._assertPromptAdmission(immediateGeneration, currentTransition, customPreparation);
		const lastAssistant = this._findLastAssistantMessage();
		if (lastAssistant) {
			await this._checkCompaction(lastAssistant, false);
		}

		if (customPreparation?.immediateTransition) await customPreparation.resumePreflight;
		this._assertPromptAdmission(
			immediateGeneration,
			customPreparation?.immediateTransition ?? immediateTransition,
			customPreparation,
		);
		const selectedToolsBefore = [...this._baseSystemPromptOptions.selectedTools];
		const result = await this._extensionRunner.emitBeforeAgentStart(trigger, this._currentBaseSystemPromptOptions());
		const handlerEditedTools =
			result.systemPromptOptions.selectedTools.length !== selectedToolsBefore.length ||
			result.systemPromptOptions.selectedTools.some((name, index) => name !== selectedToolsBefore[index]);

		const additionalMessages = result.messages.map(
			(message) =>
				({
					role: "custom",
					customType: message.customType,
					// Untyped extensions can pass null/missing content; normalize at ingestion.
					content:
						typeof message.content === "string"
							? message.content
							: (message.content ?? []).map((part) => ({ ...part })),
					display: message.display,
					details: message.details,
					timestamp: Date.now(),
				}) satisfies AgentMessage,
		);
		return {
			additionalMessages,
			handlerEditedTools,
			systemPromptOptions: normalizeBuildSystemPromptOptions(result.systemPromptOptions),
		};
	}

	private async _normalizePromptImages(
		images: ImageContent[] | undefined,
	): Promise<{ images: ImageContent[]; hints: string[] }> {
		if (!images) return { images: [], hints: [] };

		const normalizedImages: ImageContent[] = [];
		const hints: string[] = [];
		for (const image of images) {
			const processed = await processImage(Buffer.from(image.data, "base64"), image.mimeType, {
				autoResizeImages: this.settingsManager.getImageAutoResize(),
				resizeOptions: this._limitsModel()?.inputLimits?.images?.resize,
			});
			if (!processed.ok) {
				hints.push(processed.message);
				continue;
			}
			normalizedImages.push({ type: "image", data: processed.data, mimeType: processed.mimeType });
			hints.push(...processed.hints);
		}
		return { images: normalizedImages, hints };
	}

	/**
	 * Send a prompt to the agent.
	 * - Handles extension commands (registered via pi.registerCommand) immediately, even during streaming
	 * - Expands file-based prompt templates by default
	 * - During streaming, queues via steer() or followUp() based on streamingBehavior option,
	 *   also when another prompt starts a run while this one is being prepared
	 * - Validates model and API key before sending (when not streaming)
	 * @throws Error if streaming and no streamingBehavior specified
	 * @throws Error if no model selected or no API key available (when not streaming)
	 */
	async prompt(text: string, options?: PromptOptions): Promise<void> {
		if (this._isEmittingAgentSettled) {
			if (this._queueImmediatePromptAction({ type: "prompt", text, options })) return;
			this._deferredSettledActions.push(async () => await this.prompt(text, options));
			return;
		}
		const immediate = this._immediatePromptPromise;
		if (immediate && !this.isStreaming) {
			if (
				this._immediatePromptTransition?.acceptingOwnedQueueActions &&
				this._queueImmediatePromptAction({ type: "prompt", text, options })
			) {
				return;
			}
			await immediate.catch(() => {});
			return await this.prompt(text, options);
		}
		return await this._prompt(text, options);
	}

	private async _prompt(
		text: string,
		options?: PromptOptions,
		immediateGeneration?: number,
		immediateTransition?: ImmediatePromptTransition,
		printResumeWakes?: CustomMessage[],
	): Promise<void> {
		if (this._isEmittingAgentSettled) {
			if (this._queueImmediatePromptAction({ type: "prompt", text, options })) return;
			this._deferredSettledActions.push(async () => await this.prompt(text, options));
			return;
		}
		const expandPromptTemplates = options?.expandPromptTemplates ?? true;
		const preflightResult = options?.preflightResult;
		// Handle extension commands first (execute immediately, even during streaming)
		// Extension commands manage their own LLM interaction via pi.sendMessage()
		if (expandPromptTemplates && text.startsWith("/")) {
			const command = this._tryExecuteExtensionCommand(text);
			if (command) {
				await command;
				// Extension command executed, no prompt to send
				if (immediateGeneration !== undefined && immediateTransition) {
					this._decideImmediatePromptDelivery(immediateTransition, "handled");
				}
				preflightResult?.("handled");
				return;
			}
		}

		// The print caller owns this reservation until it has delivered the queued reports.
		// Commands above manage their own sends and must not be covered by the reservation.
		if (printResumeWakes) this._printResumeWakes = printResumeWakes;

		// Reserve the context through the awaited input hooks and before_agent_start so tree
		// navigation cannot start meanwhile (#9154). The run itself marks the session streaming
		// synchronously, so the reservation ends where the run begins.
		this._promptPreflightCount++;
		let preflightDone = false;
		const endPreflight = () => {
			if (preflightDone) return;
			preflightDone = true;
			this._promptPreflightCount--;
		};
		try {
			if (this._compactionAbortController !== undefined || this._branchSummaryAbortController !== undefined) {
				throw new Error(
					"Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.",
				);
			}

			// Idle continuation input hooks may change active tools, so replay belongs before them.
			if (!this.isStreaming) {
				await this._completePendingToolCalls(immediateGeneration, immediateTransition);
				if (this._parked) return;
			}

			// Emit input event for extension interception (before skill/template expansion)
			const processedInput = await this._runInputHandlers(
				text,
				options?.images,
				options?.source ?? "interactive",
				this.isStreaming ? options?.streamingBehavior : undefined,
			);
			if (immediateGeneration !== undefined) this._assertImmediatePromptCurrent(immediateGeneration);
			if (!processedInput) {
				if (immediateGeneration !== undefined && immediateTransition) {
					this._decideImmediatePromptDelivery(immediateTransition, "handled");
				}
				preflightResult?.("handled");
				return undefined;
			}
			const { text: currentText, images: currentImages } = processedInput;

			// Expand skill commands (/skill:name args) and prompt templates (/template args)
			let expandedText = currentText;
			if (expandPromptTemplates) {
				expandedText = this._expandSkillCommand(expandedText);
				expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);
			}

			// Paste ranges describe the original text; any transformation above invalidates all of them.
			const pasteRanges = expandedText === text ? options?.pasteRanges : undefined;

			// If streaming, queue via steer() or followUp() based on option
			if (this.isStreaming) {
				await this._queueIntoActiveRun(expandedText, currentImages, options, pasteRanges);
				return undefined;
			}

			this._assertPromptAdmission(immediateGeneration, immediateTransition);
			// Flush any pending bash and custom messages before the new prompt
			this._flushPendingBashMessages();
			this._flushPendingCustomMessages();

			// Validate the model and authentication, compact if needed, then run the prompt hooks and
			// apply the tool loadout. The starting message is built here, after image normalization.
			const turnStart = await this._preparePromptTurn(
				{
					messageType: "user",
					prompt: expandedText,
					images: currentImages,
				},
				immediateGeneration,
				immediateTransition,
			);
			if (immediateGeneration !== undefined) this._assertImmediatePromptCurrent(immediateGeneration);
			const normalized = await this._normalizePromptImages(currentImages);
			if (immediateGeneration !== undefined) this._assertImmediatePromptCurrent(immediateGeneration);
			const userText =
				normalized.hints.length > 0 ? `${expandedText}\n\n${normalized.hints.join("\n")}` : expandedText;

			// Build messages only after hooks and image normalization have completed.
			const messages: AgentMessage[] = [];
			const userContent: (TextContent | ImageContent | AudioContent)[] = [{ type: "text", text: userText }];
			userContent.push(...normalized.images);
			if (options?.audios?.length) {
				userContent.push(...options.audios);
			}
			const userMessage: AgentMessage = {
				role: "user",
				content: userContent,
				timestamp: Date.now(),
				...(options?.display === false ? { display: false } : {}),
				...(pasteRanges?.length ? { pasteRanges } : {}),
			};
			messages.push(userMessage);

			// Check again: preparing the turn yielded, so a prompt sent in the same tick may have started
			// a run meanwhile (#12186). Queue behind it instead of failing at admission.
			if (immediateGeneration === undefined && !immediateTransition && this.isStreaming) {
				await this._queueIntoActiveRun(expandedText, currentImages, options, pasteRanges);
				return undefined;
			}
			endPreflight();
			await this._runAgentPrompt(
				messages,
				immediateGeneration,
				immediateTransition,
				userMessage,
				undefined,
				turnStart,
				() => preflightResult?.("started"),
				immediateGeneration === undefined && !this._immediatePromptTransition && !this._immediatePromptPromise,
			);
		} finally {
			endPreflight();
		}
	}

	/** Queue an expanded prompt into the active run by its streamingBehavior; throws without one. */
	private async _queueIntoActiveRun(
		text: string,
		images: ImageContent[] | undefined,
		options: PromptOptions | undefined,
		pasteRanges: PromptOptions["pasteRanges"],
	): Promise<void> {
		if (!options?.streamingBehavior) {
			throw new Error(
				"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
			);
		}
		if (options.streamingBehavior === "followUp") {
			await this._queueFollowUp(text, images, options.display, pasteRanges);
		} else {
			await this._queueSteer(text, images, options.display, pasteRanges);
		}
		options.preflightResult?.("queued");
	}

	/**
	 * Start a registered command, or return synchronously if the text is an ordinary prompt.
	 */
	private _tryExecuteExtensionCommand(text: string): Promise<void> | undefined {
		// Parse command name and args
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

		const command = this._extensionRunner.getCommand(commandName);
		if (!command) return;

		const ctx = this._extensionRunner.createCommandContext();
		return (async () => {
			try {
				await command.handler(args, ctx);
			} catch (err) {
				this._extensionRunner.emitError({
					extensionPath: `command:${commandName}`,
					event: "command",
					error: err instanceof Error ? err.message : String(err),
				});
			}
		})();
	}

	/**
	 * Expand skill commands (/skill:name args) to their full content.
	 * Returns the expanded text, or the original text if not a skill command or skill not found.
	 * Emits errors via extension runner if file read fails.
	 */
	private _expandSkillCommand(text: string): string {
		if (!text.startsWith("/skill:")) return text;

		const spaceIndex = text.indexOf(" ");
		const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();

		const skill = this.resourceLoader.getSkills().skills.find((s) => s.name === skillName);
		if (!skill) return text; // Unknown skill, pass through

		try {
			const content = readFileSync(skill.filePath, "utf-8");
			const body = stripFrontmatter(content).trim();
			const skillBlock = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
			return args ? `${skillBlock}\n\n${args}` : skillBlock;
		} catch (err) {
			// Emit error like extension commands do
			this._extensionRunner.emitError({
				extensionPath: skill.filePath,
				event: "skill_expansion",
				error: err instanceof Error ? err.message : String(err),
			});
			return text; // Return original on error
		}
	}

	private async _queueUserInput(
		text: string,
		images: ImageContent[] | undefined,
		behavior: "steer" | "followUp",
		source: InputSource,
		pasteRanges?: PasteRange[],
	): Promise<QueuedInputDisposition> {
		if (text.startsWith("/")) {
			this._throwIfExtensionCommand(text);
		}

		const processedInput = await this._runInputHandlers(
			text,
			images,
			source,
			this.isStreaming ? behavior : undefined,
		);
		if (!processedInput) return "handled";

		let expandedText = this._expandSkillCommand(processedInput.text);
		expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);
		const effectivePasteRanges = expandedText === text ? pasteRanges : undefined;

		if (behavior === "steer") {
			await this._queueSteer(expandedText, processedInput.images, undefined, effectivePasteRanges);
		} else {
			await this._queueFollowUp(expandedText, processedInput.images, undefined, effectivePasteRanges);
		}
		return "queued";
	}

	/**
	 * Queue a steering message while the agent is running.
	 * Delivered after the current assistant turn finishes executing its tool calls,
	 * before the next LLM call.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @param options Input source; defaults to interactive
	 * @throws Error if text is an extension command
	 */
	async steer(
		text: string,
		images?: ImageContent[],
		options?: { source?: InputSource; pasteRanges?: PasteRange[] },
	): Promise<QueuedInputDisposition> {
		return this._queueUserInput(text, images, "steer", options?.source ?? "interactive", options?.pasteRanges);
	}

	/**
	 * Queue a follow-up message to be processed after the agent finishes.
	 * Delivered only when agent has no more tool calls or steering messages.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @param options Input source; defaults to interactive
	 * @throws Error if text is an extension command
	 */
	async followUp(
		text: string,
		images?: ImageContent[],
		options?: { source?: InputSource; pasteRanges?: PasteRange[] },
	): Promise<QueuedInputDisposition> {
		return this._queueUserInput(text, images, "followUp", options?.source ?? "interactive", options?.pasteRanges);
	}

	/**
	 * Internal: Queue a steering message (already expanded, no extension command check).
	 */
	private async _queueSteer(
		text: string,
		images?: ImageContent[],
		display?: boolean,
		pasteRanges?: PasteRange[],
	): Promise<void> {
		this._steeringMessages.push(text);
		this._emitQueueUpdate();
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		const message = {
			role: "user" as const,
			content,
			timestamp: Date.now(),
			...(display === false ? { display: false } : {}),
			...(pasteRanges?.length ? { pasteRanges } : {}),
		};
		this._queuedUserMessageModes ??= new WeakMap();
		this._queuedUserMessageModes.set(message, "steer");
		if (images?.length) this._queuedMessagesWithImages.add(message);
		this.agent.steer(message);
	}

	/**
	 * Internal: Queue a follow-up message (already expanded, no extension command check).
	 */
	private async _queueFollowUp(
		text: string,
		images?: ImageContent[],
		display?: boolean,
		pasteRanges?: PasteRange[],
	): Promise<void> {
		this._followUpMessages.push(text);
		this._emitQueueUpdate();
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		const message = {
			role: "user" as const,
			content,
			timestamp: Date.now(),
			...(display === false ? { display: false } : {}),
			...(pasteRanges?.length ? { pasteRanges } : {}),
		};
		this._queuedUserMessageModes ??= new WeakMap();
		this._queuedUserMessageModes.set(message, "followUp");
		if (images?.length) this._queuedMessagesWithImages.add(message);
		this.agent.followUp(message);
	}

	/** Replace a queued user message's images in place with normalized ones, appending hints to its text. */
	private async _normalizeQueuedMessageImages(message: UserMessage): Promise<void> {
		if (typeof message.content === "string") return;
		const [first, ...rest] = message.content;
		if (first?.type !== "text") return;
		const images = rest.filter((block): block is ImageContent => block.type === "image");
		const normalized = await this._normalizePromptImages(images);
		const text = normalized.hints.length > 0 ? `${first.text}\n\n${normalized.hints.join("\n")}` : first.text;
		message.content = [
			{ type: "text", text },
			...rest.filter((block) => block.type !== "image"),
			...normalized.images,
		];
	}

	/**
	 * Throw an error if the text is an extension command.
	 */
	private _throwIfExtensionCommand(text: string): void {
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const command = this._extensionRunner.getCommand(commandName);

		if (command) {
			throw new Error(
				`Extension command "/${commandName}" cannot be queued. Use prompt() or execute the command when not streaming.`,
			);
		}
	}

	/**
	 * Send a custom message to the session. Creates a CustomMessageEntry.
	 *
	 * Handles four cases:
	 * - Streaming: queues message, processed when loop pulls from queue
	 * - Streaming + triggerTurn false: appended to state/session once the current turn ends
	 * - Not streaming + triggerTurn: appends to state/session, starts new turn
	 * - Not streaming + no trigger: appends to state/session, no turn
	 *
	 * @param message Custom message with customType, content, display, details
	 * @param options.triggerTurn If true and not streaming, triggers a new LLM turn
	 * @param options.deliverAs Delivery mode: "steer", "followUp", or "nextTurn"
	 */
	async sendCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void> {
		const appMessage = {
			role: "custom" as const,
			customType: message.customType,
			// Untyped extensions can pass null/missing content; normalize at ingestion.
			content: message.content ?? [],
			display: message.display,
			details: message.details,
			timestamp: Date.now(),
		} satisfies CustomMessage<T>;
		if (options?.deliverAs === "nextTurn") {
			this._pendingNextTurnMessages.push(appMessage);
		} else if (options?.triggerTurn && this._printResumeWakes && (!this.isStreaming || this.agent.stopRequested)) {
			// Accept without waiting for the next turn: a preflight hook may await this send.
			// Slash commands run before preflight and keep the usual send semantics.
			this._printResumeWakes.push(appMessage);
		} else if (this.isStreaming && options?.triggerTurn !== false) {
			if (options?.deliverAs === "followUp") {
				this.agent.followUp(appMessage);
			} else {
				this.agent.steer(appMessage);
			}
		} else if (options?.triggerTurn && this._customPromptPreparation) {
			const preparation = this._customPromptPreparation;
			if (preparation.handoffMessages) preparation.handoffMessages.push(appMessage);
			else preparation.messages.push(appMessage);
		} else if (options?.triggerTurn && this._immediatePromptTransition && !this.isStreaming) {
			this._queueImmediatePromptAction({ type: "custom", message: appMessage });
		} else if (options?.triggerTurn) {
			if (this._isEmittingAgentSettled) {
				this._deferredSettledActions.push(async () => await this.sendCustomMessage(message, options));
				return;
			}
			await this._sendCustomRun(appMessage);
		} else if (this.isStreaming) {
			// Appending now would put the message between an assistant tool call and its
			// result, which providers that validate message order reject on replay. Defer
			// to the end of the turn. Nothing is emitted yet: message events must not
			// describe messages the session tree does not contain.
			this._pendingCustomMessages.push(appMessage);
		} else {
			this._appendCustomMessage(appMessage);
		}
	}

	private _appendCustomMessage(appMessage: CustomMessage): void {
		this.sessionManager.appendCustomMessageEntry(
			appMessage.customType,
			appMessage.content,
			appMessage.display,
			appMessage.details,
		);
		this._refreshFinalizedContext();
		this._emit({ type: "message_start", message: appMessage });
		this._emit({ type: "message_end", message: appMessage });
	}

	/**
	 * Append custom messages queued while the agent was running.
	 * Called once the current turn's tool results are in agent state and session history.
	 */
	private _flushPendingCustomMessages(): void {
		if (this._pendingCustomMessages.length === 0) return;

		const pending = this._pendingCustomMessages;
		this._pendingCustomMessages = [];
		for (const appMessage of pending) {
			this._appendCustomMessage(appMessage);
		}
	}

	/**
	 * Send a user message to the agent. Always triggers a turn.
	 * When the agent is streaming, use deliverAs to specify how to queue the message.
	 *
	 * @param content User message content (string or content array)
	 * @param options.deliverAs Delivery mode when streaming: "steer" or "followUp"
	 * @param options.expandPromptTemplates Whether to dispatch extension commands and expand skill commands and prompt templates. Default: false.
	 */
	async sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean; display?: boolean },
	): Promise<void> {
		// Normalize content to text string + optional images
		let text: string;
		let images: ImageContent[] | undefined;

		if (typeof content === "string") {
			text = content;
		} else {
			const textParts: string[] = [];
			images = [];
			for (const part of content) {
				if (part.type === "text") {
					textParts.push(part.text);
				} else {
					images.push(part);
				}
			}
			text = textParts.join("\n");
			if (images.length === 0) images = undefined;
		}

		await this.prompt(text, {
			expandPromptTemplates: options?.expandPromptTemplates ?? false,
			streamingBehavior: options?.deliverAs,
			images,
			source: "extension",
			display: options?.display,
		});
	}

	/**
	 * Clear all queued messages and return them.
	 * Useful for restoring to editor when user aborts.
	 * @returns Object with steering and followUp arrays
	 */
	clearQueue(): { steering: string[]; followUp: string[] } {
		this._cancelImmediatePrompt(true);
		const steering = [...this._steeringMessages];
		const followUp = [...this._followUpMessages];
		this._steeringMessages = [];
		this._followUpMessages = [];
		this.agent.clearAllQueues();
		this._emitQueueUpdate();
		return { steering, followUp };
	}

	/** Number of pending messages (includes both steering and follow-up) */
	get pendingMessageCount(): number {
		return this._steeringMessages.length + this._followUpMessages.length;
	}

	/** Get pending steering messages (read-only) */
	getSteeringMessages(): readonly string[] {
		return this._steeringMessages;
	}

	/** Get pending follow-up messages (read-only) */
	getFollowUpMessages(): readonly string[] {
		return this._followUpMessages;
	}

	/**
	 * Persist any unsent queued steering/follow-up messages as a non-branching custom entry
	 * so they can be restored to the editor on resume instead of being silently lost on exit.
	 */
	persistUnsentQueue(): boolean {
		const steering = [...this._steeringMessages];
		const followUp = [...this._followUpMessages];
		if (steering.length === 0 && followUp.length === 0) {
			return false;
		}
		this.sessionManager.appendCustomEntry(
			UNSENT_QUEUE_CUSTOM_ENTRY,
			{ steering, followUp },
			{ advanceLeaf: false },
		);
		return true;
	}

	/**
	 * Consume any unsent queued steering/follow-up messages persisted before the previous exit.
	 * Writes an empty tombstone entry so the same queued messages are never restored twice,
	 * and ignores stale entries if newer conversation messages were appended afterward.
	 */
	consumeRestoredUnsentQueue(): { steering: string[]; followUp: string[] } | undefined {
		const entries = this.sessionManager.getEntries();
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (entry.type === "message") {
				return undefined;
			}
			if (entry.type === "custom" && entry.customType === UNSENT_QUEUE_CUSTOM_ENTRY) {
				const raw = entry.data as { steering?: unknown; followUp?: unknown } | undefined;
				const steering = Array.isArray(raw?.steering)
					? raw.steering.filter((s): s is string => typeof s === "string" && s.length > 0)
					: [];
				const followUp = Array.isArray(raw?.followUp)
					? raw.followUp.filter((s): s is string => typeof s === "string" && s.length > 0)
					: [];
				if (steering.length === 0 && followUp.length === 0) {
					return undefined;
				}
				this.sessionManager.appendCustomEntry(
					UNSENT_QUEUE_CUSTOM_ENTRY,
					{ steering: [], followUp: [] },
					{ advanceLeaf: false },
				);
				return { steering, followUp };
			}
		}
		return undefined;
	}

	/** Whether a pending user prompt can be promoted without consuming internal messages. */
	hasQueuedUserMessage(): boolean {
		return this.agent.hasQueuedUserMessage();
	}

	/**
	 * Remove every queued user prompt at once, steering FIFO first and then follow-up FIFO.
	 * Message objects are returned intact so images, display metadata and paste ranges survive.
	 */
	takeAllQueuedUserMessages(): ImmediatePromptSelection[] {
		return this.agent.takeAllUserMessages();
	}

	/**
	 * Interrupt current parent work and submit a draft, or promote the next queued user prompt.
	 * Internal custom messages remain in their original queues. Queue message objects are passed
	 * through intact so images and display metadata are preserved.
	 */
	sendImmediately(text?: string, options?: { pasteRanges?: PasteRange[] }): ImmediatePromptSend {
		if (this._immediatePromptPromise && this._storedSendOwnsNewSend()) return this._immediatePromptPromise;
		return this._startImmediatePrompt((transition) => this._sendImmediately(text, transition, options?.pasteRanges));
	}

	/**
	 * Interrupt current parent work and submit every queued user prompt as one batch.
	 *
	 * Steering prompts come first in FIFO order, then follow-up prompts. A message queued more than
	 * once is delivered once. The empty-editor send-now action uses this; `sendImmediately` keeps its
	 * single-prompt promotion for every other caller.
	 */
	sendAllQueuedNow(): ImmediatePromptSend {
		if (this._immediatePromptPromise && this._storedSendOwnsNewSend()) return this._immediatePromptPromise;
		return this._startImmediatePrompt((transition) => this._sendAllQueuedNow(transition));
	}

	/**
	 * Whether the stored operation is still the send this caller is asking for.
	 *
	 * It is while its delivery is undecided: it is the same send, and returning it makes the second
	 * request wait for the first instead of starting a competing one. Once delivery is decided the
	 * turn it started is no longer a send, so a new one interrupts that turn like any other turn -
	 * that is what a user pressing send-now again after a successful send is asking for.
	 */
	private _storedSendOwnsNewSend(): boolean {
		const transition = this._immediatePromptTransition;
		if (transition && transition.delivery !== "undelivered") return false;
		return !this._supersedeUndeliveredImmediatePrompt();
	}

	/**
	 * Take a stored operation that has delivered nothing out of the way.
	 *
	 * Returning the stored promise is right while it is delivering: it is the same send. It is wrong
	 * while it is still interrupting, because nothing has been delivered and a send that cannot get
	 * past its interrupt would swallow every later Ctrl+Enter. The generation is bumped, so the
	 * superseded operation cancels at its next check and restores its own queue snapshot.
	 */
	private _supersedeUndeliveredImmediatePrompt(): boolean {
		const transition = this._immediatePromptTransition;
		if (!transition || transition.delivery !== "undelivered" || transition.interruptingCompactionOnly !== true) {
			return false;
		}
		this._immediatePromptGeneration++;
		this._immediatePromptPromise = undefined;
		this._immediatePromptTransition = undefined;
		transition.acceptingOwnedQueueActions = false;
		return true;
	}

	/**
	 * Run one immediate operation under the shared transition lifecycle. The operation, its action
	 * drain and queue restoration, and the settlement of its delivery failure follow the same boundary
	 * whether one prompt or a whole batch was promoted.
	 */
	private _startImmediatePrompt(run: (transition: ImmediatePromptTransition) => Promise<void>): ImmediatePromptSend {
		const transition: ImmediatePromptTransition = {
			generation: this._immediatePromptGeneration,
			queueEpoch: this._immediatePromptQueueEpoch,
			delivery: "undelivered",
			actions: [],
		};
		// Delivery is decided once; the caller hears it as soon as it is, which is usually long
		// before the turn it started settles.
		let deliveryDecided = false;
		let resolveDelivery!: (delivery: ImmediatePromptDelivery) => void;
		const delivery = new Promise<ImmediatePromptDelivery>((resolve) => {
			resolveDelivery = resolve;
		});
		const decideDelivery = (decided: ImmediatePromptDelivery) => {
			if (deliveryDecided) return;
			deliveryDecided = true;
			resolveDelivery(decided);
		};
		transition.onDeliveryDecided = decideDelivery;
		this._immediatePromptTransition = transition;
		let operation!: ImmediatePromptSend;
		operation = Object.assign(
			Promise.resolve()
				.then(async () => {
					let failure: unknown;
					let failed = false;
					const recordFailure = (error: unknown) => {
						if (failed) return;
						failed = true;
						failure = error;
					};
					try {
						await run(transition);
					} catch (error) {
						recordFailure(error);
					}
					if (!failed && transition.generation !== this._immediatePromptGeneration) {
						recordFailure(new ImmediatePromptCancelledError(transition.delivery));
					}
					if (failed) {
						try {
							const notificationFailure = this._stageImmediatePromptQueues(transition);
							if (notificationFailure) recordFailure(notificationFailure.error);
						} catch (error) {
							recordFailure(error);
						}
					}
					// Drain actions before restoration; a restoration subscriber can enqueue more actions,
					// so re-isolate the restored owned occurrences before the next model handoff.
					while (true) {
						if (transition.actions.length > 0) {
							try {
								await this._flushImmediatePromptActions(transition);
							} catch (error) {
								recordFailure(error);
							}
							continue;
						}
						if (transition.restoreQueues) {
							const actionsBeforeRestore = transition.actions.length;
							try {
								this._restoreImmediatePromptQueues(transition);
							} catch (error) {
								recordFailure(error);
							}
							if (transition.actions.length > actionsBeforeRestore) {
								try {
									const notificationFailure = this._stageImmediatePromptQueues(transition);
									if (notificationFailure) recordFailure(notificationFailure.error);
								} catch (error) {
									recordFailure(error);
								}
							}
							continue;
						}
						transition.acceptingOwnedQueueActions = false;
						// This synchronous quiescence boundary closes handoff acceptance before ordinary prompts resume.
						if (this._immediatePromptTransition === transition) this._immediatePromptTransition = undefined;
						break;
					}
					if (!failed && transition.generation !== this._immediatePromptGeneration) {
						recordFailure(new ImmediatePromptCancelledError(transition.delivery));
					}
					if (failure instanceof ImmediatePromptCancelledError) {
						throw new ImmediatePromptCancelledError(transition.delivery);
					}
					if (failed) {
						if (transition.delivery !== "undelivered") {
							throw new ImmediatePromptError(
								failure instanceof Error ? failure.message : String(failure),
								transition.delivery,
							);
						}
						throw failure;
					}
				})
				.finally(() => {
					// A send that ends without a decision never delivered, and its caller must hear that
					// rather than wait for news that will not come.
					decideDelivery("undelivered");
					transition.acceptingOwnedQueueActions = false;
					if (this._immediatePromptPromise === operation) this._immediatePromptPromise = undefined;
					if (this._immediatePromptTransition === transition) this._immediatePromptTransition = undefined;
				}),
			{ delivery },
		);
		this._immediatePromptPromise = operation;
		return operation;
	}

	/**
	 * Record what became of an immediate prompt and tell its caller.
	 *
	 * The first decision stands: a delivered send cannot later become undelivered, however its turn
	 * ends.
	 */
	private _decideImmediatePromptDelivery(
		transition: ImmediatePromptTransition,
		delivery: ImmediatePromptDelivery,
	): void {
		if (transition.delivery === delivery) return;
		transition.delivery = delivery;
		transition.onDeliveryDecided?.(delivery);
	}

	private _restoreImmediatePromptQueues(transition: ImmediatePromptTransition): void {
		const queues = transition.restoreQueues;
		if (!queues) return;
		transition.restoreQueues = undefined;
		const notificationFailure = this._restoreOwnedImmediatePromptQueues(transition, queues, queues);
		if (notificationFailure) throw notificationFailure.error;
	}

	/**
	 * Every owned restoration (including quarantine) publishes through the same callback boundary.
	 * Ownership is recorded before subscribers; their prompts join this transition, not a later run.
	 * Callers stage canceled occurrences before draining actions; only synchronous notification
	 * re-entry is accepted here, so ordinary streaming arrivals and competing prompts keep their policy.
	 */
	private _restoreOwnedImmediatePromptQueues(
		transition: ImmediatePromptTransition,
		queues: AgentQueueSnapshot | undefined,
		liveOwnedQueues: AgentQueueSnapshot,
		notice?: string,
	): ImmediatePromptFailure | undefined {
		if (transition.queueEpoch !== this._immediatePromptQueueEpoch) {
			transition.liveOwnedQueues = { steering: [], followUp: [] };
			transition.restoreQueues = undefined;
			return;
		}
		transition.liveOwnedQueues = {
			steering: [...liveOwnedQueues.steering],
			followUp: [...liveOwnedQueues.followUp],
		};
		if (queues) this.agent.restoreQueuedMessages(queues);
		const wasAccepting = transition.acceptingOwnedQueueActions;
		transition.acceptingOwnedQueueActions = true;
		try {
			this._emitQueueUpdate(notice);
		} catch (error) {
			// Actual queue restoration and ownership/receipt commit precede this observer-only boundary.
			// Return the original cause; callers distinguish primary failure from safe action continuation.
			return { error };
		} finally {
			transition.acceptingOwnedQueueActions = wasAccepting;
			if (transition.queueEpoch !== this._immediatePromptQueueEpoch) {
				transition.liveOwnedQueues = { steering: [], followUp: [] };
				transition.restoreQueues = undefined;
			}
		}
	}

	private _stageImmediatePromptQueues(transition: ImmediatePromptTransition): ImmediatePromptFailure | undefined {
		transition.isolationRequired = true;
		const ownedQueues = transition.ownedQueues;
		if (!ownedQueues) return;
		if (transition.queueEpoch !== this._immediatePromptQueueEpoch) {
			transition.restoreQueues = undefined;
			transition.liveOwnedQueues = { steering: [], followUp: [] };
			return;
		}

		const liveOwnedQueues = transition.liveOwnedQueues ?? { steering: [], followUp: [] };
		const liveQueues = this.agent.takeAllQueuedMessages();
		const removeOwnedOccurrences = (messages: AgentMessage[], ownedMessages: AgentMessage[]) => {
			const counts = new Map<AgentMessage, number>();
			for (const message of ownedMessages) counts.set(message, (counts.get(message) ?? 0) + 1);
			return messages.filter((message) => {
				const count = counts.get(message) ?? 0;
				if (count === 0) return true;
				if (count === 1) counts.delete(message);
				else counts.set(message, count - 1);
				return false;
			});
		};
		const remainingQueues = {
			steering: removeOwnedOccurrences(liveQueues.steering, liveOwnedQueues.steering),
			followUp: removeOwnedOccurrences(liveQueues.followUp, liveOwnedQueues.followUp),
		};

		const currentMessageCounts = new Map<AgentMessage, number>();
		for (const message of this.agent.state.messages) {
			currentMessageCounts.set(message, (currentMessageCounts.get(message) ?? 0) + 1);
		}
		for (const [message, count] of transition.messageCountsBeforeQueueSnapshot ?? []) {
			currentMessageCounts.set(message, Math.max(0, (currentMessageCounts.get(message) ?? 0) - count));
		}
		const restorePending = (messages: AgentMessage[]) =>
			messages.filter((message) => {
				const deliveredCount = currentMessageCounts.get(message) ?? 0;
				if (deliveredCount === 0) return true;
				currentMessageCounts.set(message, deliveredCount - 1);
				return false;
			});
		transition.restoreQueues = {
			steering: restorePending(ownedQueues.steering),
			followUp: restorePending(ownedQueues.followUp),
		};
		return this._restoreOwnedImmediatePromptQueues(transition, remainingQueues, { steering: [], followUp: [] });
	}

	private _enrollImmediatePromptSelection(
		transition: ImmediatePromptTransition,
		promotionQueue: AgentQueueSnapshot,
		queued: { message: Extract<AgentMessage, { role: "user" }>; mode: "steer" | "followUp" },
	): void {
		const queueName = queued.mode === "steer" ? "steering" : "followUp";
		transition.selectedMessage = queued.message;
		transition.selectedQueueMode = queued.mode;
		const selectedIndex = promotionQueue[queueName].indexOf(queued.message);
		if (selectedIndex === -1) throw new Error("Promoted prompt was not in the queued snapshot.");

		let liveOwnedQueues = transition.liveOwnedQueues;
		if (!liveOwnedQueues) {
			liveOwnedQueues = { steering: [], followUp: [] };
			transition.liveOwnedQueues = liveOwnedQueues;
		}
		const liveOwnedQueue = liveOwnedQueues[queueName];
		const ownedCounts = new Map<AgentMessage, number>();
		for (const message of liveOwnedQueue) ownedCounts.set(message, (ownedCounts.get(message) ?? 0) + 1);
		let ownedIndex = 0;
		let selectedWasOwned = false;
		for (let index = 0; index <= selectedIndex; index++) {
			const message = promotionQueue[queueName][index];
			if (!message) continue;
			const count = ownedCounts.get(message) ?? 0;
			if (count === 0) continue;
			if (count === 1) ownedCounts.delete(message);
			else ownedCounts.set(message, count - 1);
			ownedIndex++;
			if (index === selectedIndex) selectedWasOwned = true;
		}

		if (selectedWasOwned) {
			liveOwnedQueue.splice(ownedIndex - 1, 1);
			return;
		}
		let ownedQueues = transition.ownedQueues;
		if (!ownedQueues) {
			ownedQueues = { steering: [], followUp: [] };
			transition.ownedQueues = ownedQueues;
		}
		ownedQueues[queueName].splice(ownedIndex, 0, queued.message);
	}

	/**
	 * Record a whole promoted batch as owned input, once per queue and in one pass.
	 *
	 * Every promoted occurrence joins `ownedQueues` at its original position, so an undelivered batch
	 * restores exactly where it was, in order; every promoted occurrence also leaves `liveOwnedQueues`,
	 * because it is being delivered now. Working from the promotion snapshot keeps positions correct for
	 * a whole batch, where the single-selection insertion order would not.
	 */
	private _enrollImmediatePromptSelections(
		transition: ImmediatePromptTransition,
		promotionQueue: AgentQueueSnapshot,
		selections: readonly ImmediatePromptSelection[],
	): void {
		const selectedQueueModes = transition.selectedQueueModes ?? new Map<AgentMessage, "steer" | "followUp">();
		transition.selectedQueueModes = selectedQueueModes;
		for (const selection of selections) {
			const queueName = selection.mode === "steer" ? "steering" : "followUp";
			if (!promotionQueue[queueName].includes(selection.message)) {
				throw new Error("Promoted prompt was not in the queued snapshot.");
			}
			// Steering keeps precedence for a message queued in both kinds, as the single selection does.
			if (!selectedQueueModes.has(selection.message)) selectedQueueModes.set(selection.message, selection.mode);
		}
		if (selections.length === 0) return;

		const ownedQueues = transition.ownedQueues ?? { steering: [], followUp: [] };
		transition.ownedQueues = ownedQueues;
		const liveOwnedQueues = transition.liveOwnedQueues ?? { steering: [], followUp: [] };
		transition.liveOwnedQueues = liveOwnedQueues;
		const countOccurrences = (messages: readonly AgentMessage[]) => {
			const counts = new Map<AgentMessage, number>();
			for (const message of messages) counts.set(message, (counts.get(message) ?? 0) + 1);
			return counts;
		};
		const consumeOccurrence = (counts: Map<AgentMessage, number>, message: AgentMessage): boolean => {
			const count = counts.get(message) ?? 0;
			if (count === 0) return false;
			if (count === 1) counts.delete(message);
			else counts.set(message, count - 1);
			return true;
		};

		for (const queueName of ["steering", "followUp"] as const) {
			const mode = queueName === "steering" ? "steer" : "followUp";
			const selectedCounts = countOccurrences(
				selections.filter((selection) => selection.mode === mode).map((selection) => selection.message),
			);
			const ownedCounts = countOccurrences(ownedQueues[queueName]);
			const liveCounts = countOccurrences(liveOwnedQueues[queueName]);
			const nextOwned: AgentMessage[] = [];
			const nextLive: AgentMessage[] = [];
			for (const message of promotionQueue[queueName]) {
				const selected = consumeOccurrence(selectedCounts, message);
				const owned = consumeOccurrence(ownedCounts, message);
				const live = consumeOccurrence(liveCounts, message);
				if (selected) {
					// A promoted occurrence is owned now, and no longer live in the queue.
					nextOwned.push(message);
					continue;
				}
				if (owned) {
					nextOwned.push(message);
					if (live) nextLive.push(message);
					continue;
				}
				if (live) nextLive.push(message);
			}
			// Owned occurrences absent from the snapshot keep their ownership, after the snapshot's.
			for (const [message, count] of ownedCounts) {
				for (let index = 0; index < count; index += 1) nextOwned.push(message);
			}
			for (const [message, count] of liveCounts) {
				for (let index = 0; index < count; index += 1) nextLive.push(message);
			}
			ownedQueues[queueName] = nextOwned;
			liveOwnedQueues[queueName] = nextLive;
		}
	}

	private _cancelImmediatePrompt(clearQueues: boolean): void {
		if (!this._immediatePromptPromise) return;
		this._immediatePromptGeneration++;
		if (clearQueues) this._immediatePromptQueueEpoch++;
	}

	private _assertImmediatePromptCurrent(generation: number): void {
		if (generation !== this._immediatePromptGeneration) {
			throw new ImmediatePromptCancelledError(this._immediatePromptTransition?.delivery);
		}
	}

	/**
	 * Interrupt the current parent operation for an immediate prompt and stage the queue snapshot on
	 * the transition. The single-prompt and batch paths share it, so their cancellation, epoch and
	 * restoration guarantees cannot drift apart.
	 */
	private async _interruptForImmediatePrompt(
		transition: ImmediatePromptTransition,
		generation: number,
		queueEpoch: number,
	): Promise<boolean> {
		const messageCountsBeforeAbort = new Map<AgentMessage, number>();
		for (const message of this.agent.state.messages) {
			messageCountsBeforeAbort.set(message, (messageCountsBeforeAbort.get(message) ?? 0) + 1);
		}
		transition.messageCountsBeforeQueueSnapshot = messageCountsBeforeAbort;
		const queuedMessages = this.agent.takeAllQueuedMessages();
		const customPreparation = this._customPromptPreparation;
		if (customPreparation && !customPreparation.immediateTransition) {
			customPreparation.immediateTransition = transition;
			customPreparation.handoffMessages = [customPreparation.message, ...customPreparation.messages];
			transition.actions.push({ type: "customPreparation", preparation: customPreparation });
		}
		let cleanupFailure: unknown;
		let cleanupFailed = false;
		let interrupted = true;
		try {
			if (this._isAgentRunActive || this.isCompacting) {
				transition.interruptingCompactionOnly = !this._isAgentRunActive;
				this._isInterruptingForImmediatePrompt = true;
				try {
					interrupted = await this._abortForImmediatePrompt();
				} finally {
					this._isInterruptingForImmediatePrompt = false;
				}
			}
		} catch (error) {
			cleanupFailed = true;
			cleanupFailure = error;
		} finally {
			transition.interruptingCompactionOnly = false;
		}
		if (queueEpoch === this._immediatePromptQueueEpoch) {
			const deliveredSinceAbort = new Map<AgentMessage, number>();
			for (const message of this.agent.state.messages) {
				const count = (deliveredSinceAbort.get(message) ?? 0) + 1;
				deliveredSinceAbort.set(message, count);
			}
			for (const [message, count] of messageCountsBeforeAbort) {
				deliveredSinceAbort.set(message, Math.max(0, (deliveredSinceAbort.get(message) ?? 0) - count));
			}
			const restorePending = (messages: AgentMessage[]) =>
				messages.filter((message) => {
					const deliveredCount = deliveredSinceAbort.get(message) ?? 0;
					if (deliveredCount === 0) return true;
					deliveredSinceAbort.set(message, deliveredCount - 1);
					return false;
				});
			const pendingQueues = {
				steering: restorePending(queuedMessages.steering),
				followUp: restorePending(queuedMessages.followUp),
			};
			transition.ownedQueues = pendingQueues;
			let notificationFailure: ImmediatePromptFailure | undefined;
			if (generation !== this._immediatePromptGeneration || cleanupFailed) {
				if (pendingQueues.steering.length > 0 || pendingQueues.followUp.length > 0) {
					transition.restoreQueues = pendingQueues;
				}
				notificationFailure = this._restoreOwnedImmediatePromptQueues(transition, undefined, {
					steering: [],
					followUp: [],
				});
			} else {
				notificationFailure = this._restoreOwnedImmediatePromptQueues(transition, pendingQueues, pendingQueues);
			}
			if (notificationFailure) throw notificationFailure.error;
		}
		if (cleanupFailed) throw cleanupFailure;
		return interrupted;
	}

	/**
	 * Stop what the session is running for an immediate prompt, and say whether it stopped.
	 *
	 * A turn gets the turn watchdog's bound. A compaction-only interrupt gets the shorter grace,
	 * because nothing of the user's is running: if the compaction has not stopped by then it ignored
	 * its abort, so the session abandons it. `false` means the caller must keep its messages queued
	 * instead of promoting a run inside an operation that will never end.
	 */
	private async _abortForImmediatePrompt(): Promise<boolean> {
		const compactionOnly = !this._isAgentRunActive;
		// A compaction an earlier interrupt already asked to stop has had its grace. Waiting for a
		// second one would swallow every later send, so this one stops waiting and promotes now.
		const alreadyAborted =
			compactionOnly &&
			(this._compactionAbortController?.signal.aborted === true ||
				this._autoCompactionAbortController?.signal.aborted === true);
		const aborting = this._abortCurrentOperation(true);
		if (!compactionOnly) {
			await aborting;
			return true;
		}
		if (alreadyAborted) {
			this._abandonStuckOperation();
			await aborting;
			return true;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const expired = new Promise<boolean>((resolve) => {
			timer = setTimeout(() => resolve(true), COMPACTION_ABORT_GRACE_MS);
		});
		const timedOut = await Promise.race([aborting.then(() => false), expired]);
		if (timer) clearTimeout(timer);
		if (!timedOut) return true;
		this._abandonStuckOperation();
		// The wait it was in settles as soon as the abandonment releases it.
		await aborting;
		return false;
	}

	private async _sendImmediately(
		text: string | undefined,
		transition: ImmediatePromptTransition,
		pasteRanges?: PasteRange[],
	): Promise<void> {
		const generation = transition.generation;
		this._assertImmediatePromptCurrent(generation);
		const queueEpoch = transition.queueEpoch;
		const promptText = text?.trim();
		// Trimming shifts offsets, so ranges survive only when the text is unchanged.
		const ranges = promptText === text ? pasteRanges : undefined;
		if (!promptText && !this.agent.hasQueuedUserMessage()) return;

		const interrupted = await this._interruptForImmediatePrompt(transition, generation, queueEpoch);
		this._assertImmediatePromptCurrent(generation);
		if (!interrupted) {
			// A draft is not in any queue, so give it back; a queued promotion was already restored.
			if (promptText) throw new ImmediatePromptCancelledError(transition.delivery);
			return;
		}

		if (promptText) {
			await this._prompt(promptText, ranges?.length ? { pasteRanges: ranges } : undefined, generation, transition);
			this._assertImmediatePromptCurrent(generation);
			return;
		}

		const promotionQueue = this.agent.takeAllQueuedMessages();
		this.agent.restoreQueuedMessages(promotionQueue);
		const queued = this.agent.takeNextQueuedUserMessage();
		if (!queued) return;
		this._enrollImmediatePromptSelection(transition, promotionQueue, queued);
		const promotedInputs: PromotedPromptInputs = {};
		try {
			this._assertPromptAdmission(generation, transition);
			this._flushPendingBashMessages();
			this._flushPendingCustomMessages();
			const queuedContent = queued.message.content;
			const text = typeof queuedContent === "string" ? queuedContent : contentText(queuedContent, "");
			const images =
				typeof queuedContent === "string"
					? undefined
					: queuedContent.filter((part): part is ImageContent => part.type === "image");
			const turnStart = await this._preparePromptTurn(
				{
					messageType: "user",
					prompt: text,
					images,
				},
				generation,
				transition,
			);
			this._assertImmediatePromptCurrent(generation);
			const messages: AgentMessage[] = [queued.message];

			let promotedRunFailure: ImmediatePromptFailure | undefined;
			try {
				await this._runAgentPrompt(
					messages,
					generation,
					transition,
					queued.message,
					undefined,
					turnStart,
					undefined,
					false,
					promotedInputs,
				);
				this._assertImmediatePromptCurrent(generation);
			} catch (error) {
				promotedRunFailure = { error };
			} finally {
				const deferredQueues = promotedInputs.deferredQueues;
				if (deferredQueues && queueEpoch === this._immediatePromptQueueEpoch) {
					const notificationFailure = this._restoreOwnedImmediatePromptQueues(
						transition,
						deferredQueues,
						transition.liveOwnedQueues ?? { steering: [], followUp: [] },
						this._heldQueueNotice(deferredQueues),
					);
					promotedRunFailure ??= notificationFailure;
				}
			}
			if (promotedRunFailure) throw promotedRunFailure.error;
		} catch (error) {
			const cancelled = generation !== this._immediatePromptGeneration;
			if (
				queueEpoch === this._immediatePromptQueueEpoch &&
				transition.delivery === "undelivered" &&
				!this.agent.state.messages.includes(queued.message)
			) {
				if (promotedInputs.nextTurnMessages) {
					this._pendingNextTurnMessages = [...promotedInputs.nextTurnMessages, ...this._pendingNextTurnMessages];
				}
			}
			if (cancelled) throw new ImmediatePromptCancelledError(transition.delivery);
			throw error;
		}
	}

	/**
	 * Say why a no-text promotion leaves queue entries behind: the promoted prompt was one of several,
	 * so the rest are restored after its run and wait for the next turn instead of a run of their own.
	 */
	private _heldQueueNotice(deferredQueues: AgentQueueSnapshot): string | undefined {
		const held = deferredQueues.steering.length + deferredQueues.followUp.length;
		if (held === 0) return undefined;
		const messages = held === 1 ? "1 queued message" : `${held} queued messages`;
		const delivered = held === 1 ? "it" : "them";
		return `Held ${messages} after the immediate send: the next turn delivers ${delivered}, or send the queue now.`;
	}

	/**
	 * Interrupt current parent work and submit every queued user prompt as one batch.
	 *
	 * The batch keeps the promotion order of the queues and forwards the queued message objects
	 * unchanged, so images, display metadata, paste ranges and timestamps survive. The same object
	 * queued more than once is delivered once. Cancellation follows the single-prompt path: an
	 * undelivered batch returns to its original positions in original order, and a clear or dequeue of
	 * the queues invalidates the batch through the same queue epoch.
	 */
	private async _sendAllQueuedNow(transition: ImmediatePromptTransition): Promise<void> {
		const generation = transition.generation;
		this._assertImmediatePromptCurrent(generation);
		const queueEpoch = transition.queueEpoch;
		if (!this.agent.hasQueuedUserMessage()) return;

		const interrupted = await this._interruptForImmediatePrompt(transition, generation, queueEpoch);
		this._assertImmediatePromptCurrent(generation);
		// The interrupted operation never stopped: the queues are restored, and a run started now
		// would sit inside it forever. The next send starts fresh once it is gone.
		if (!interrupted) return;

		const promotionQueue = this.agent.takeAllQueuedMessages();
		this.agent.restoreQueuedMessages(promotionQueue);
		const promoted = this.takeAllQueuedUserMessages();
		if (promoted.length === 0) return;
		this._enrollImmediatePromptSelections(transition, promotionQueue, promoted);
		const batchMessages: AgentMessage[] = [];
		const delivered = new Set<AgentMessage>();
		for (const selection of promoted) {
			if (delivered.has(selection.message)) continue;
			delivered.add(selection.message);
			batchMessages.push(selection.message);
		}
		const promotedInputs: PromotedPromptInputs = {};
		try {
			this._assertPromptAdmission(generation, transition);
			this._flushPendingBashMessages();
			this._flushPendingCustomMessages();
			// The first queued prompt is the before_agent_start primary, so a handler sees the prompt a
			// single promotion would have shown it. The batch itself is forwarded intact.
			const primary = promoted[0];
			if (!primary) return;
			const primaryContent = primary.message.content;
			const text = typeof primaryContent === "string" ? primaryContent : contentText(primaryContent, "");
			const images =
				typeof primaryContent === "string"
					? undefined
					: primaryContent.filter((part): part is ImageContent => part.type === "image");
			const turnStart = await this._preparePromptTurn(
				{
					messageType: "user",
					prompt: text,
					images,
				},
				generation,
				transition,
			);
			this._assertImmediatePromptCurrent(generation);
			const messages: AgentMessage[] = [...batchMessages];

			transition.deliveryBatch = batchMessages;
			let promotedRunFailure: ImmediatePromptFailure | undefined;
			try {
				await this._runAgentPrompt(
					messages,
					generation,
					transition,
					undefined,
					undefined,
					turnStart,
					undefined,
					false,
					promotedInputs,
				);
				this._assertImmediatePromptCurrent(generation);
			} catch (error) {
				promotedRunFailure = { error };
			} finally {
				const deferredQueues = promotedInputs.deferredQueues;
				if (deferredQueues && queueEpoch === this._immediatePromptQueueEpoch) {
					const notificationFailure = this._restoreOwnedImmediatePromptQueues(
						transition,
						deferredQueues,
						transition.liveOwnedQueues ?? { steering: [], followUp: [] },
					);
					promotedRunFailure ??= notificationFailure;
				}
			}
			if (promotedRunFailure) throw promotedRunFailure.error;
		} catch (error) {
			const cancelled = generation !== this._immediatePromptGeneration;
			const batchDelivered = batchMessages.some((message) => this.agent.state.messages.includes(message));
			if (
				queueEpoch === this._immediatePromptQueueEpoch &&
				transition.delivery === "undelivered" &&
				!batchDelivered
			) {
				if (promotedInputs.nextTurnMessages) {
					this._pendingNextTurnMessages = [...promotedInputs.nextTurnMessages, ...this._pendingNextTurnMessages];
				}
			}
			if (cancelled) throw new ImmediatePromptCancelledError(transition.delivery);
			throw error;
		}
	}

	get resourceLoader(): ResourceLoader {
		return this._resourceLoader;
	}

	/**
	 * Abort current operation and wait for agent to become idle.
	 */
	async abort(): Promise<void> {
		this._cancelImmediatePrompt(false);
		const immediate = this._immediatePromptPromise;
		if (this._customPromptPreparation) this._customPromptPreparation.abortRequested = true;
		await this._abortCurrentOperation();
		if (immediate) {
			try {
				await immediate;
			} catch (error) {
				if (!(error instanceof ImmediatePromptCancelledError)) throw error;
			}
		}
	}

	private async _abortCurrentOperation(interrupt = false): Promise<void> {
		// Preparation owns only its local abort intent; never signal a run it has not acquired.
		const abortActiveRun = this._isAgentRunActive;
		if (abortActiveRun) {
			this._agentRunAbortRequested = true;
		}
		// Set even with no agent run: a compaction-only abort must bound its wait as well.
		this._abandonmentRequested = true;
		this.abortRetry();
		this.abortCompaction();
		this.abortBranchSummary();
		if (this._isBeforeSettle) this._abortDuringBeforeSettle = true;
		if (abortActiveRun) this.agent.abort();
		if (
			interrupt &&
			this._customPromptPreparation?.immediateTransition !== undefined &&
			this._customPromptPreparation.immediateTransition === this._immediatePromptTransition
		) {
			await this._waitForInterruptedOperation();
		} else await this.waitForIdle();
	}

	/** Private interruption waits for the run/compaction, never its handed-off preparation. */
	private async _waitForInterruptedOperation(): Promise<void> {
		if (!this._isAgentRunActive && (!this.isCompacting || this._abandonedOperation)) return;
		this._interruptedOperationWait ??= Promise.withResolvers<void>();
		const wait = this._interruptedOperationWait;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const expired = new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(true), this.turnSettleBoundMs);
			});
			if (await Promise.race([wait.promise.then(() => false), expired])) await this._releaseTimedOutTurn();
		} finally {
			if (timer) clearTimeout(timer);
			if (this._interruptedOperationWait === wait) this._interruptedOperationWait = undefined;
		}
	}

	/**
	 * How long a cancelled turn may take to settle before the session stops waiting for it.
	 *
	 * The abort signal has already asked the provider stream, the running tools and the settle
	 * listeners to return, and a healthy turn does all three promptly. `settings.retry.maxAgentDelayMs`
	 * (60s by default) is the longest wait the session schedules on its own, so a cancellation that
	 * has not landed by then is not making progress. The bound applies only once an abort has been
	 * requested, so a turn that is still working - however long - never trips it.
	 */
	get turnSettleBoundMs(): number {
		const configured = this.settingsManager.getRetrySettings().maxAgentDelayMs;
		return configured > 0 ? configured : DEFAULT_MAX_AGENT_RETRY_DELAY_MS;
	}

	/**
	 * Stop waiting for a cancelled turn and record why.
	 *
	 * The run token is retired first, so a turn that returns later is ignored rather than settling
	 * twice, and the agent's run is released so the next prompt can acquire it. The terminal error a
	 * failed run emits is then appended through the same session path a real one uses - that is the
	 * line that names the cause in the transcript and the UI - and settlement resolves the idle wait
	 * so the queue is delivered by the next run instead of being held.
	 */
	private async _releaseTimedOutTurn(): Promise<void> {
		if (!this._activeAgentRunToken && !this._isAgentRunActive) {
			// Nothing to release: what held the wait was a compaction (or branch summary) that ignored
			// its abort. Settle the waiters anyway, and stop claiming to be compacting, or the next
			// plain wait inherits the unresolved promise this one leaves behind.
			this._abandonStuckOperation();
			return;
		}
		this._activeAgentRunToken = undefined;
		this.agent.abandonActiveRun();
		const failure = this._createTurnWatchdogFailure();
		await this._handleAgentEvent({ type: "message_start", message: failure });
		await this._handleAgentEvent({ type: "message_end", message: failure });
		this._refreshFinalizedContext();
		await this._handleAgentEvent({ type: "turn_end", message: failure, toolResults: [] });
		await this._handleAgentEvent({ type: "agent_end", messages: [failure] });
		// The abort that armed this bound also asked any compaction or branch summary to stop, so a
		// registration still standing here belongs to a summarization that ignored it. Drop it before
		// settlement resolves the wait, or the waiters resume into a session that still refuses the
		// prompt they were released for.
		this._clearAbandonedCompaction();
		await this._emitAgentSettled();
	}

	private _createTurnWatchdogFailure(): AssistantMessage {
		const bound = this.turnSettleBoundMs;
		const boundLabel = bound >= 1000 ? `${Math.round(bound / 1000)}s` : `${bound}ms`;
		const model = this.agent.state.model;
		return {
			role: "assistant",
			content: [{ type: "text", text: "" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage: `The cancelled turn did not settle within ${boundLabel}; stopped waiting so the queue can be delivered.`,
			timestamp: Date.now(),
		};
	}

	/**
	 * Wait for the current turn to settle.
	 *
	 * A cancelled turn is bounded: a provider stream or tool that ignores its abort signal would
	 * otherwise leave this pending forever, which is what holds the queued messages and the
	 * send-now status line in place indefinitely. A turn that was not cancelled keeps waiting.
	 */
	async waitForIdle(): Promise<void> {
		if (this._isWaitSettled) {
			return;
		}
		const idle = this._getIdleWaitPromise();
		if (!this._abandonmentRequested) {
			await idle;
			return;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const expired = new Promise<boolean>((resolve) => {
			timer = setTimeout(() => resolve(true), this.turnSettleBoundMs);
		});
		const timedOut = await Promise.race([idle.then(() => false), expired]);
		if (timer) clearTimeout(timer);
		if (timedOut) await this._releaseTimedOutTurn();
	}

	// =========================================================================
	// Model Management
	// =========================================================================

	private async _emitModelSelect(
		nextModel: Model<any>,
		previousModel: Model<any> | undefined,
		source: "set" | "cycle" | "restore" | "fallback",
	): Promise<void> {
		if (modelsAreEqual(previousModel, nextModel)) return;
		await this._extensionRunner.emit({
			type: "model_select",
			model: nextModel,
			previousModel,
			source,
		});
		this._warnOnContextShrink(nextModel);
	}

	/**
	 * Warn when switching to a model whose working window is already smaller than the
	 * current estimated context. With auto-compaction enabled the next request compacts at
	 * the threshold before it is sent, so a window below the estimate is the designed
	 * outcome rather than a problem to report; the warning is kept for a session that
	 * cannot compact, where the next request really can fail. Non-blocking either way.
	 */
	private _warnOnContextShrink(nextModel: Model<any>): void {
		if (this.settingsManager.getCompactionEnabled()) return;
		const window = this._workingWindow(nextModel);
		if (!(window > 0)) return;
		const estimatedTokens = estimateMessagesTokens(this.sessionManager.buildSessionProjection().messages);
		if (estimatedTokens < window) return;
		this._emit({
			type: "model_context_shrink_warning",
			warning: `Switched to ${nextModel.name} with a ${window.toLocaleString("en-US")}-token working window, below the current ~${estimatedTokens.toLocaleString("en-US")} estimated context tokens. The next request may fail or force compaction; switch back to a larger-context model or run /compact.`,
			estimatedTokens,
			windowTokens: window,
		});
	}

	/**
	 * Set model directly.
	 * Validates that auth is configured and saves to the session transcript.
	 * Persists to global defaults only when options.persist is true.
	 * @throws Error if no auth is configured for the model
	 */
	async setModel(model: Model<any>, options: ModelMutationOptions = {}): Promise<void> {
		await this._applyModel(model, "set", options.persist === true);
	}

	private async _applyModel(model: Model<any>, source: "set" | "fallback", persist: boolean): Promise<void> {
		if (!(await this._modelRuntime.checkAuth(model.provider))) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}

		const previousModel = this.model;
		const thinkingLevel = this._getThinkingLevelForModelSwitch(model);
		this.agent.state.model = model;
		this._lastRequestCapture.invalidate();
		this.sessionManager.appendModelChange(model.provider, model.id);
		if (persist) {
			this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
			this._addPersistedDefaultToNonEmptyScope(model);
		}

		// Apply thinking level for the new model.
		// Per-model thinking level overrides take priority over the global default.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(model, previousModel, source);
	}

	/** Switch to the first valid fallback returned by `model_error` handlers for `current`. */
	private async _switchToModelFallback(
		current: Model<any>,
		visited: Set<string>,
		reason: ModelErrorReason,
		error: Error,
	): Promise<Model<any> | undefined> {
		const maxFallbackHops = 3;
		visited.add(`${current.provider}/${current.id}`);
		if (visited.size > maxFallbackHops) return undefined;
		if (!this._extensionRunner.hasHandlers("model_error")) return undefined;

		return this._extensionRunner.emitModelError(
			{
				type: "model_error",
				model: current,
				error,
				reason,
				visited: new Set(visited),
			},
			async (candidates) => {
				const availableModels = this._modelRuntime.getModels();
				for (const candidate of candidates) {
					const reference =
						typeof candidate === "string" ? candidate.trim() : `${candidate.provider}/${candidate.id}`;
					if (!reference) continue;
					const match = findExactModelReferenceMatch(reference, availableModels);
					if (!match || isVirtualModel(match) || modelsAreEqual(match, current)) continue;
					const key = `${match.provider}/${match.id}`;
					if (visited.has(key)) continue;
					try {
						await this._applyModel(match, "fallback", false);
					} catch {
						continue;
					}
					visited.add(key);
					this._emit({
						type: "model_fallback",
						fromModel: current,
						toModel: match,
						reason,
					});
					return match;
				}
				return undefined;
			},
		);
	}

	private _addPersistedDefaultToNonEmptyScope(model: Model<any>): void {
		if (this._scopedModels.length === 0) return;
		if (this._scopedModels.some((scoped) => modelsAreEqual(scoped.model, model))) return;

		this._scopedModels = [...this._scopedModels, { model }];

		const enabledModels = this.settingsManager.getEnabledModels();
		if (!enabledModels?.length) return;

		const modelReference = `${model.provider}/${model.id}`;
		if (enabledModels.some((pattern) => pattern.toLowerCase() === modelReference.toLowerCase())) return;
		this.settingsManager.setEnabledModels([...enabledModels, modelReference]);
	}

	/**
	 * Cycle to next/previous model.
	 * Uses scoped models (from --models flag) if available, otherwise all available models.
	 * @param direction - "forward" (default) or "backward"
	 * @returns The new model info, or undefined if only one model available
	 */
	async cycleModel(
		direction: "forward" | "backward" = "forward",
		options: ModelMutationOptions = {},
	): Promise<ModelCycleResult | undefined> {
		if (this._scopedModels.length > 0) {
			return this._cycleScopedModel(direction, options);
		}
		return this._cycleAvailableModel(direction, options);
	}

	private async _cycleScopedModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableIds = new Set(
			this._modelRuntime.getAvailableSnapshot().map((model) => `${model.provider}\0${model.id}`),
		);
		const scopedModels = this._scopedModels.filter((scoped) =>
			availableIds.has(`${scoped.model.provider}\0${scoped.model.id}`),
		);
		const currentModel = this.model;
		const currentIndex = scopedModels.findIndex((sm) => modelsAreEqual(sm.model, currentModel));
		const nextIndex = getNextCycleIndex(currentIndex, scopedModels.length, direction);
		if (nextIndex === undefined) return undefined;
		const next = scopedModels[nextIndex];
		const thinkingLevel = this._getThinkingLevelForModelSwitch(next.model, next.thinkingLevel);

		// Apply model
		this.agent.state.model = next.model;
		this.sessionManager.appendModelChange(next.model.provider, next.model.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(next.model.provider, next.model.id);
			this._addPersistedDefaultToNonEmptyScope(next.model);
		}

		// Apply thinking level for the new model.
		// - Explicit scoped model thinking level overrides defaults
		// - Per-model thinking level overrides take priority over the global default
		// setThinkingLevel clamps to model capabilities.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(next.model, currentModel, "cycle");

		return { model: next.model, thinkingLevel: this.thinkingLevel, isScoped: true };
	}

	private async _cycleAvailableModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableModels = this._modelRuntime.getAvailableSnapshot();
		const currentModel = this.model;
		const currentIndex = availableModels.findIndex((m) => modelsAreEqual(m, currentModel));
		const nextIndex = getNextCycleIndex(currentIndex, availableModels.length, direction);
		if (nextIndex === undefined) return undefined;
		const nextModel = availableModels[nextIndex];

		const thinkingLevel = this._getThinkingLevelForModelSwitch(nextModel);
		this.agent.state.model = nextModel;
		this.sessionManager.appendModelChange(nextModel.provider, nextModel.id);
		if (options.persist) {
			this.settingsManager.setDefaultModelAndProvider(nextModel.provider, nextModel.id);
			this._addPersistedDefaultToNonEmptyScope(nextModel);
		}

		// Apply thinking level for the new model.
		// Model persistence does not implicitly rewrite the global thinking default.
		this.setThinkingLevel(thinkingLevel);

		await this._emitModelSelect(nextModel, currentModel, "cycle");

		return { model: nextModel, thinkingLevel: this.thinkingLevel, isScoped: false };
	}

	// =========================================================================
	// Thinking Level Management
	// =========================================================================

	/**
	 * Set thinking level.
	 * Clamps to model capabilities based on available thinking levels.
	 * Saves the clamped level to the session transcript only if the level actually changes.
	 * Persists the requested level to global defaults only when options.persist is true.
	 */
	setThinkingLevel(level: ThinkingLevel, options: ModelMutationOptions = {}): void {
		const availableLevels = this.getAvailableThinkingLevels();
		const effectiveLevel = availableLevels.includes(level) ? level : this._clampThinkingLevel(level, availableLevels);

		// Only persist if actually changing
		const previousLevel = this.agent.state.thinkingLevel;
		const isChanging = effectiveLevel !== previousLevel;

		this.agent.state.thinkingLevel = effectiveLevel;

		if (options.persist) {
			this.settingsManager.setDefaultThinkingLevel(level);
		}

		if (isChanging) {
			this._lastRequestCapture.invalidate();
			this.sessionManager.appendThinkingLevelChange(effectiveLevel);
			this._emit({ type: "thinking_level_changed", level: effectiveLevel });
			void this._extensionRunner.emit({
				type: "thinking_level_select",
				level: effectiveLevel,
				previousLevel,
			});
		}
	}

	// =========================================================================
	// Seat Set Management
	// =========================================================================

	// =========================================================================
	// Context Ceiling
	// =========================================================================

	/**
	 * Set this session's working-context ceiling, or `null` to use the model's own window.
	 *
	 * The value is history policy, not a model fact: it drives auto-compaction and the footer's
	 * context percentage, while provider requests still fit against the model's physical
	 * `contextWindow`. It is saved with the session, so a resume restores it and no global
	 * setting or model row changes. An unchanged value appends nothing.
	 * @returns whether the session recorded a change
	 */
	changeContextLimit(contextLimit: number | null): boolean {
		const next = validateContextLimit(contextLimit);
		if (this._contextLimit === next) return false;
		this._contextLimit = next;
		this.sessionManager.appendContextLimitChange(next);
		this._emit({ type: "context_limit_changed", contextLimit: next });
		return true;
	}

	/**
	 * Cycle to next thinking level.
	 * @returns New level, or undefined if model doesn't support thinking
	 */
	cycleThinkingLevel(options: ModelMutationOptions = {}): ThinkingLevel | undefined {
		if (!this.supportsThinking()) return undefined;

		const levels = this.getAvailableThinkingLevels();
		const currentIndex = levels.indexOf(this.thinkingLevel);
		const nextIndex = (currentIndex + 1) % levels.length;
		const nextLevel = levels[nextIndex];

		this.setThinkingLevel(nextLevel, options);
		return nextLevel;
	}

	/**
	 * Get available thinking levels for current model.
	 * The provider will clamp to what the specific model supports internally.
	 */
	getAvailableThinkingLevels(): ThinkingLevel[] {
		if (!this.model) return [...THINKING_LEVEL_OPTIONS];
		return getSupportedThinkingLevels(this.model) as ThinkingLevel[];
	}

	/**
	 * Check if current model supports thinking/reasoning.
	 */
	supportsThinking(): boolean {
		return !!this.model?.reasoning;
	}

	private _getThinkingLevelForModelSwitch(targetModel?: Model<any>, explicitLevel?: ThinkingLevel): ThinkingLevel {
		if (explicitLevel !== undefined) {
			return explicitLevel;
		}
		// Per-model default takes priority when switching to a model that has one
		if (targetModel) {
			const perModel = this.settingsManager.getModelThinkingLevel(targetModel.provider, targetModel.id);
			if (perModel !== undefined) {
				return perModel;
			}
		}
		return this.settingsManager.getDefaultThinkingLevel() ?? this.thinkingLevel ?? DEFAULT_THINKING_LEVEL;
	}

	private _clampThinkingLevel(level: ThinkingLevel, _availableLevels: ThinkingLevel[]): ThinkingLevel {
		return this.model ? (clampThinkingLevel(this.model, level) as ThinkingLevel) : "off";
	}

	// =========================================================================
	// Queue Mode Management
	// =========================================================================

	private syncQueueModesFromSettings(): void {
		this.agent.steeringMode = this.settingsManager.getSteeringMode();
		this.agent.followUpMode = this.settingsManager.getFollowUpMode();
	}

	/**
	 * Set steering message mode.
	 * Saves to settings.
	 */
	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.agent.steeringMode = mode;
		this.settingsManager.setSteeringMode(mode);
	}

	/**
	 * Set follow-up message mode.
	 * Saves to settings.
	 */
	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.agent.followUpMode = mode;
		this.settingsManager.setFollowUpMode(mode);
	}

	// =========================================================================
	// Compaction
	// =========================================================================

	/** Persist paid summary usage that no checkpoint will carry. Telemetry must never mask the original outcome. */
	private _recordUnattachedSummaryUsage(
		kind: "compaction_failed" | "branch_summary_failed",
		model: Model<any> | undefined,
		usage: Usage | undefined,
		note: string,
		attribution?: { responseId?: string; providerResponse?: CapturedProviderResponse },
	): void {
		if (!model || !hasReportedUsage(usage)) return;
		try {
			this.sessionManager.appendUsage(kind, model.provider, model.id, usage, note.slice(0, 200), {
				advanceLeaf: false,
				api: model.api,
				responseId: attribution?.responseId,
				providerResponse: attribution?.providerResponse,
			});
		} catch {
			// best effort
		}
	}

	private _recordCacheWarmRefresh(entry: { provider: string; model: string }): void {
		const physicalModel = this._modelRuntime.getPhysicalModel(entry.provider, entry.model) ?? this.model;
		if (!physicalModel) return;
		const selectorModel = this.model && isVirtualModel(this.model) ? this.model : physicalModel;
		const route = computeRouteFingerprint(selectorModel, physicalModel);
		this._lastRequestCapture.recordWarmRefresh(route.fingerprint, Date.now());
	}

	private _getCachedTelemetry(telemetryDirSetting?: string): CachedCompactionTelemetryRecorder | undefined {
		if (this._cachedTelemetry) return this._cachedTelemetry;
		const dir = resolveCachedCompactionTelemetryDirectory(telemetryDirSetting, process.env, {
			workspaceSlug: this._cwd,
		});
		if (!dir) return undefined;
		this._cachedTelemetry = new CachedCompactionTelemetryRecorder(dir);
		return this._cachedTelemetry;
	}

	/** Generate Pi's built-in compaction summary for manual and automatic compaction. */
	private async _runDefaultCompaction(
		preparation: CompactionPreparation,
		model: Model<any>,
		customInstructions: string | undefined,
		signal: AbortSignal,
		reason: "manual" | "threshold" | "overflow",
	): Promise<CompactionResult & { checkpointModel: Model<any> }> {
		// Resolve the request only when Pi summarizes itself: routing may call models or fail.
		if (this.agent.stopRequested) throw new SessionStoppedError();
		const cachedSettings = this.settingsManager.getCachedCompactionSettings();
		const visited = new Set<string>([`${model.provider}/${model.id}`]);
		let currentModel = model;
		for (;;) {
			const request = await this._getSummarizationRequestAuth(currentModel, signal);
			const correlationOperationId = cachedSettings.enabled ? globalThis.crypto.randomUUID() : undefined;
			const sharedBudget = cachedSettings.enabled ? new SummaryRequestBudget(16, correlationOperationId) : undefined;
			let cachedOutcomeMeta:
				| {
						routeId: string;
						routeFingerprint: string;
						approvalId?: string;
						approvalVersion?: number;
						outcome: "committed_standalone" | "skipped";
						fallbackReason?: string;
				  }
				| undefined;
			const telemetry = cachedSettings.enabled ? this._getCachedTelemetry(cachedSettings.telemetryDir) : undefined;

			let result: CompactionResult;
			try {
				if (cachedSettings.enabled) {
					const route = computeRouteFingerprint(currentModel, request.model);
					const { approvals } = loadRouteApprovals(cachedSettings.routesPath);
					const approvalMatch = matchRouteApproval(approvals, route, {
						buildId: resolveRuntimeBuildId(),
						strategyVersion: CACHED_COMPACTION_STRATEGY_VERSION,
						serializerVersion: CACHED_COMPACTION_SERIALIZER_VERSION,
					});
					const captured = this._lastRequestCapture.getCaptured();
					const branch = this.sessionManager.getBranch();
					const firstKeptEntry = branch.find((entry) => entry.id === preparation.firstKeptEntryId);
					const earlierMessages =
						preparation.turnPrefixMessages.length > 0
							? [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages]
							: preparation.messagesToSummarize;
					const boundaryAnchor = extractBoundaryAnchor(firstKeptEntry, earlierMessages);
					const trailingInstructionTokens = boundaryAnchor
						? Math.ceil(
								buildCachedSummaryInstructionText({
									boundaryAnchor,
									customInstructions,
									previousSummary: preparation.previousSummary,
								}).length / 4,
							)
						: 0;
					const prefixTokens = captured
						? (captured.usage
								? captured.usage.input + captured.usage.cacheRead + captured.usage.cacheWrite
								: 0) || estimateMessagesTokens(captured.contextSnapshot.messages)
						: undefined;
					const summarySettings = this.settingsManager.getCompactionSummarySettings(currentModel);
					const summaryMaxTokens = Math.min(
						summarySettings.maxTokens ??
							Math.floor(0.8 * (preparation.settings.reserveTokens ?? DEFAULT_COMPACTION_SETTINGS.reserveTokens)),
						request.model.maxTokens > 0 ? request.model.maxTokens : Number.POSITIVE_INFINITY,
					);
					const workingWindow = this._workingWindow(request.model);
					const lastMsg = this.agent.state.messages[this.agent.state.messages.length - 1];
					const hasUnfinishedToolTurn =
						lastMsg?.role === "assistant" &&
						Array.isArray(lastMsg.content) &&
						lastMsg.content.some((block) => block.type === "toolCall");
					const pricing = request.model.cost
						? {
								inputPerMillion: request.model.cost.input,
								outputPerMillion: request.model.cost.output,
								cacheReadPerMillion: request.model.cost.cacheRead,
								cacheWritePerMillion: request.model.cost.cacheWrite,
							}
						: undefined;
					const standaloneSummaryPromptTokens = estimateMessagesTokens(earlierMessages) + 500;
					const declaredTtlMs = getPromptCacheTtlMs(
						request.model,
						captured ? { cacheRetention: captured.cacheRetention, env: request.env } : undefined,
					);

					const plan =
						!approvalMatch.matched && approvalMatch.reason === "stale_build_or_serializer"
							? { eligible: false as const, skipReason: "stale_build_or_serializer" as const }
							: planCachedCompaction({
									enabled: cachedSettings.enabled,
									trigger: reason,
									nowMs: Date.now(),
									buildId: resolveRuntimeBuildId(),
									route,
									approval: approvalMatch.matched ? approvalMatch.approval : undefined,
									suspended: this._routeSuspension.isSuspended(route.fingerprint),
									lastRequest: this._lastRequestCapture.getSummary(),
									warmRefresh: this._lastRequestCapture.getWarmRefresh(),
									declaredTtlMs,
									currentBranchLeafId: this.sessionManager.getLeafId() ?? undefined,
									currentThinkingLevel: request.thinkingLevel,
									tailInvalidated: this._lastRequestCapture.isInvalidated(),
									hasUnfinishedToolTurn,
									prefixTokens,
									trailingInstructionTokens,
									summaryMaxTokens,
									workingWindow,
									boundaryAnchor,
									pricing,
									standaloneSummaryPromptTokens,
								});

					telemetry?.recordPlan({
						correlationOperationId,
						sessionId: this.sessionId,
						routeId: route.routeId,
						trigger: reason,
						approvalId: approvalMatch.matched ? approvalMatch.approval.approvalId : undefined,
						approvalVersion: approvalMatch.matched ? approvalMatch.approval.strategyVersion : undefined,
						eligible: plan.eligible,
						skipReason: plan.skipReason,
						prefixTokensEstimate: prefixTokens,
						trailingTokensEstimate: trailingInstructionTokens,
						ttlMs: plan.ttlMs,
						ttlSource: plan.ttlSource,
						priorResponseAgeMs: plan.ageMs,
						predictedCachedMicroDollars: plan.estimatedCachedPromptMicroDollars,
						predictedStandaloneMicroDollars: plan.estimatedStandalonePromptMicroDollars,
						boundaryAnchorPresent: Boolean(boundaryAnchor),
						roomCheckPassed: plan.skipReason !== "insufficient_room",
					});

					if (plan.eligible && approvalMatch.matched) {
						const attempt = await attemptCachedCompaction({
							capture: this._lastRequestCapture,
							streamFn: this._summarizationStream,
							preparation,
							model: request.model,
							apiKey: request.apiKey,
							headers: request.headers,
							env: request.env,
							signal,
							maxTokens: summaryMaxTokens,
							boundaryAnchor,
							customInstructions,
							route,
							approval: approvalMatch.approval,
							plan,
							budget: sharedBudget,
							correlationOperationId,
							telemetry,
							routeSuspension: this._routeSuspension,
							validateFits: (summary) =>
								this._assertCompactionFits(summary, preparation.firstKeptEntryId, request.model),
							currentContextOverrides: {
								model: request.model.wireId ?? request.model.id,
								systemPrompt: this.agent.state.systemPrompt,
								tools: this.agent.state.tools.map(({ name, description, parameters }) => ({
									name,
									description,
									parameters,
								})),
								...(request.thinkingLevel !== "off" ? { reasoning: request.thinkingLevel } : {}),
							},
							onPayload: async (payload) => {
								const runner = this._extensionRunner;
								return runner?.hasHandlers("before_provider_request")
									? runner.emitBeforeProviderRequest(payload)
									: payload;
							},
						});
						if (attempt.outcome === "committed_cached") {
							return { ...attempt.result, checkpointModel: request.model };
						}
						cachedOutcomeMeta = {
							routeId: route.routeId,
							routeFingerprint: route.fingerprint,
							approvalId: approvalMatch.approval.approvalId,
							approvalVersion: approvalMatch.approval.strategyVersion,
							outcome: attempt.outcome === "fallback" ? "committed_standalone" : "skipped",
							fallbackReason: attempt.reason,
						};
					} else {
						cachedOutcomeMeta = {
							routeId: route.routeId,
							routeFingerprint: route.fingerprint,
							approvalId: approvalMatch.matched ? approvalMatch.approval.approvalId : undefined,
							approvalVersion: approvalMatch.matched ? approvalMatch.approval.strategyVersion : undefined,
							outcome: "skipped",
							fallbackReason: plan.skipReason,
						};
					}
				}

				result = await compact(
					preparation,
					request.model,
					request.apiKey,
					request.headers,
					customInstructions,
					signal,
					request.thinkingLevel,
					this._summarizationStream,
					request.env,
					this.settingsManager.getRetrySettings(),
					this._summarizationRetryCallbacks({ source: "compaction", reason }),
					undefined, // sessionId
					this.settingsManager.getCompactionSummarySettings(currentModel),
					sharedBudget,
				);
				if (cachedOutcomeMeta) {
					const cachedSummary: CachedSummaryCheckpointDetails = {
						strategy: "standalone",
						routeId: cachedOutcomeMeta.routeId,
						approvalId: cachedOutcomeMeta.approvalId,
						approvalVersion: cachedOutcomeMeta.approvalVersion,
						outcome: cachedOutcomeMeta.outcome,
						fallbackReason: cachedOutcomeMeta.fallbackReason,
						correlationOperationId,
						usage: usageToTelemetryUsage(result.usage),
					};
					result.details = {
						...(result.details as CompactionDetails),
						cachedSummary,
					};
					telemetry?.recordOutcome({
						correlationOperationId,
						sessionId: this.sessionId,
						routeId: cachedOutcomeMeta.routeId,
						outcome: cachedOutcomeMeta.outcome,
						reason: cachedOutcomeMeta.fallbackReason,
						tokensBefore: result.tokensBefore,
						combinedUsage: usageToTelemetryUsage(result.usage),
						committedSummaryChars: result.summary.length,
						routeSuspended: this._routeSuspension.isSuspended(cachedOutcomeMeta.routeFingerprint),
					});
				}
				return { ...result, checkpointModel: request.model };
			} catch (error) {
				const facts = getSummaryUsage(error);
				if (facts) {
					const note = signal.aborted
						? abortedUsageNote(facts.requests)
						: errorUsageNote(facts.requests, error instanceof Error ? error.message : String(error));
					this._recordUnattachedSummaryUsage("compaction_failed", request.model, facts.usage, note, {
						responseId: facts.responseId,
						providerResponse: facts.providerResponse,
					});
				}
				const errorMessage = error instanceof Error ? error.message : String(error);
				if (signal.aborted) throw error;
				const reason: ModelErrorReason = isContentPolicyRefusalMessage(errorMessage)
					? "content-policy-refusal"
					: "non-retryable-error";
				const fallback = await this._switchToModelFallback(
					currentModel,
					visited,
					reason,
					error instanceof Error ? error : new Error(errorMessage),
				);
				if (!fallback) throw error;
				currentModel = fallback;
			}
		}
	}

	/**
	 * Clear this compaction's registration, if it is still the session's.
	 *
	 * `abortController` is the routine's own controller. A compaction the session abandoned keeps
	 * running on its own terms, so its cleanup must not clear a compaction that started after it.
	 */
	private _clearManualCompactionState(abortController: AbortController): void {
		if (this._compactionAbortController === abortController) this._compactionAbortController = undefined;
		this._resolveIdleWaitIfIdle();
	}

	/**
	 * Manually compact the session context.
	 *
	 * This is the manual entry point used by `/compact`, RPC, and extensions. It is
	 * separate from automatic threshold/overflow compaction, which enters through
	 * `_checkCompaction()` and `_runAutoCompaction()`. After preparation and the
	 * `session_before_compact` hook, both paths call the lower-level `compact()`
	 * function imported from `./compaction/index.ts`, unless the hook cancels or
	 * supplies a custom result.
	 *
	 * Aborts the current agent operation first. Manual compaction never retries or
	 * continues the interrupted agent turn.
	 *
	 * @param customInstructions Optional instructions for the compaction summary
	 */
	async compact(customInstructions?: string): Promise<CompactionResult> {
		await this.abort();
		// The routine holds its own reference: the field is only its registration with the session, and
		// the session drops that when it stops waiting for the compaction (see
		// `_clearAbandonedCompaction`).
		const abortController = new AbortController();
		this._compactionAbortController = abortController;
		const compactionStartedAt = Date.now();
		this._emit({ type: "compaction_start", reason: "manual" });
		let fromExtension = false;
		let cancelledByExtension = false;
		let unpersisted: { model: Model<any>; usage: Usage | undefined } | undefined;

		try {
			let model = this.model;
			if (!model) {
				throw new Error(formatNoModelSelectedMessage());
			}

			const settings = this.settingsManager.getCompactionSettings(model);
			const pathEntries = this.sessionManager.getBranch();

			const preparation = prepareCompaction(pathEntries, settings);
			if (!preparation) {
				// Check why we can't compact
				const lastEntry = pathEntries[pathEntries.length - 1];
				if (lastEntry?.type === "compaction") {
					throw new Error("Already compacted");
				}
				throw new Error("Nothing to compact (session too small)");
			}

			let extensionCompaction: CompactionResult | undefined;

			if (this._extensionRunner.hasHandlers("session_before_compact")) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntries,
					customInstructions,
					reason: "manual",
					willRetry: false,
					signal: abortController.signal,
				})) as SessionBeforeCompactResult | undefined;

				if (result?.cancel) {
					cancelledByExtension = true;
					throw new Error("Compaction cancelled");
				}

				if (result?.compaction) {
					extensionCompaction = result.compaction;
					fromExtension = true;
				}
			}

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let usage: Usage | undefined;
			let details: unknown;
			let responseId: string | undefined;
			let providerResponse: CapturedProviderResponse | undefined;
			let stageAttribution: SummaryStageAttribution = {};

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				usage = extensionCompaction.usage;
				details = extensionCompaction.details;
				responseId = extensionCompaction.responseId;
				providerResponse = extensionCompaction.providerResponse;
			} else {
				// Shared default summary generator, also used by automatic compaction.
				const result = await this._runDefaultCompaction(
					preparation,
					model,
					customInstructions,
					abortController.signal,
					"manual",
				);
				summary = result.summary;
				firstKeptEntryId = result.firstKeptEntryId;
				tokensBefore = result.tokensBefore;
				usage = result.usage;
				details = result.details;
				responseId = result.responseId;
				providerResponse = result.providerResponse;
				stageAttribution = pickSummaryStageAttribution(result);
				model = result.checkpointModel;
				unpersisted = { model, usage };
			}

			if (abortController.signal.aborted) {
				throw new Error("Compaction cancelled");
			}

			if (fromExtension) model = this._checkpointValidationModel(model);
			const retainedTokensAfter = this._assertCompactionFits(summary, firstKeptEntryId, model);
			const checkpointId = this.sessionManager.appendCompaction(
				summary,
				firstKeptEntryId,
				tokensBefore,
				details,
				fromExtension,
				usage,
				this._compactionTokenFacts(retainedTokensAfter),
				{
					provider: model.provider,
					model: model.id,
					api: model.api,
					responseId,
					providerResponse,
					...stageAttribution,
				},
				{ startedAt: compactionStartedAt },
			);
			unpersisted = undefined;
			this._recordCompactionCheckpoint(model, checkpointId);
			this._refreshFinalizedContext();
			const estimatedTokensAfter = estimateMessagesTokens(this.sessionManager.buildSessionProjection().messages);
			const savedCompactionEntry = this.sessionManager.getEntry(checkpointId) as CompactionEntry | undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				await this._extensionRunner.emit({
					type: "session_compact",
					compactionEntry: savedCompactionEntry,
					fromExtension,
					reason: "manual",
					willRetry: false,
				});
			}

			const compactionResult: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				...(savedCompactionEntry?.contextTokenFacts
					? { contextTokenFacts: savedCompactionEntry.contextTokenFacts }
					: {}),
				usage,
				details,
			};
			// compaction_end listeners may submit queued prompts, so expose idle state before notifying them.
			this._clearManualCompactionState(abortController);
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: compactionResult,
				aborted: false,
				willRetry: false,
			});
			return compactionResult;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const aborted = abortController.signal.aborted || cancelledByExtension;
			if (unpersisted) {
				this._recordUnattachedSummaryUsage(
					"compaction_failed",
					unpersisted.model,
					unpersisted.usage,
					discardedUsageNote(aborted ? "aborted" : message),
				);
			}
			const errorMessage = aborted ? undefined : `Compaction failed: ${message}`;
			this._clearManualCompactionState(abortController);
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: undefined,
				aborted,
				willRetry: false,
				errorMessage,
			});
			await this._emitSessionCompactFailed({
				reason: "manual",
				errorMessage,
				aborted,
				willRetry: false,
				fromExtension,
			});
			throw error;
		} finally {
			this._clearManualCompactionState(abortController);
		}
	}

	/**
	 * Cancel in-progress compaction (manual or auto).
	 */
	abortCompaction(): void {
		this._compactionAbortController?.abort();
		this._autoCompactionAbortController?.abort();
	}

	/**
	 * Cancel in-progress branch summarization.
	 */
	abortBranchSummary(): void {
		this._branchSummaryAbortController?.abort();
	}

	/**
	 * Dispatch automatic compaction after `agent_end` or before prompt submission.
	 * Manual compaction does not call this method; it enters through `compact()`.
	 *
	 * Automatic cases:
	 * 1. Overflow with retry: a context-overflow error or recoverable length stop;
	 *    remove the failed assistant message, compact, and retry the turn once.
	 * 2. Overflow without retry: a successful response exceeded the configured
	 *    context window; compact but preserve the completed response.
	 * 3. Threshold without retry: valid or estimated context usage crossed the
	 *    configured threshold; compact without retrying the completed response.
	 *
	 * Each case calls `_runAutoCompaction()`. After preparation and the
	 * `session_before_compact` hook, that method calls the lower-level `compact()`
	 * function imported from `./compaction/index.ts`, unless the hook cancels or
	 * supplies a custom result.
	 *
	 * @param assistantMessage The assistant message to check
	 * @param skipAbortedCheck If false, include aborted messages (for pre-prompt check). Default: true
	 * @returns Whether the post-run loop should call `agent.continue()` for overflow recovery or queued messages
	 */
	private async _checkCompaction(assistantMessage: AssistantMessage, skipAbortedCheck = true): Promise<boolean> {
		const settings = this.settingsManager.getCompactionSettings(this.model);
		if (!settings.enabled) return false;

		// Skip if message was aborted (user cancelled) - unless skipAbortedCheck is false
		if (skipAbortedCheck && assistantMessage.stopReason === "aborted") return false;

		// Skip overflow check if the message came from a different model.
		// This handles the case where user switched from a smaller-context model (e.g. opus)
		// to a larger-context model (e.g. codex) - the overflow error from the old model
		// shouldn't trigger compaction for the new model. Under a virtual selection, the
		// physical model that produced the message supplies the limits.
		const messageModel = this._modelForMessage(assistantMessage);
		const sameModel = messageModel !== undefined;
		const contextWindow = (messageModel ?? this.model)?.contextWindow ?? 0;

		// Skip compaction checks if this assistant message is older than the latest
		// compaction boundary. This prevents a stale pre-compaction usage/error
		// from retriggering compaction on the first prompt after compaction.
		const compactionEntry = this.sessionManager.getLatestCompaction();
		const compactionTimestamp = compactionEntry ? Date.parse(compactionEntry.timestamp) : undefined;
		const assistantIsFromBeforeCompaction =
			compactionTimestamp !== undefined && assistantMessage.timestamp <= compactionTimestamp;
		if (assistantIsFromBeforeCompaction) {
			return false;
		}

		// Automatic cases 1 and 2: context overflow.
		// A length stop is recoverable when output ended below the model's original desired limit,
		// independent of the configured context size or any context-clamped provider request limit.
		const explicitOverflow =
			sameModel && assistantMessage.stopReason === "error" && isContextOverflow(assistantMessage);
		let contextOverflow = sameModel && isContextOverflow(assistantMessage, contextWindow);
		// A length stop at the model's own output cap is only recoverable for models that
		// treat that stop as a signal that the response got stuck in a loop.
		let recoverableLength =
			sameModel &&
			isRecoverableLength(assistantMessage, messageModel.maxTokens, {
				atCapIsRecoverable: this.settingsManager.getCompactionOutputCapRecovery(messageModel).enabled,
			});
		if (contextOverflow || recoverableLength) {
			// Only overflow recovery needs provenance for the particular response. A normal
			// threshold check below uses the running estimate, without projecting history.
			const assistantEntryId = this._findPersistedMessageEntryId(assistantMessage);
			if (assistantEntryId !== undefined) {
				const assistantIsProjected = this.sessionManager
					.buildSessionProjection()
					.entries.some(
						(entry) =>
							entry.sourceEntry.id === assistantEntryId &&
							entry.messages.some((message) => message.role === "assistant"),
					);
				const branch = this.sessionManager.getBranch();
				const assistantIndex = branch.findIndex((entry) => entry.id === assistantEntryId);
				const later = assistantIndex >= 0 ? branch.slice(assistantIndex + 1) : [];
				const latestEdit = later.findLast(
					(entry): entry is ContextEditEntry =>
						entry.type === "context_edit" && entry.targetId === assistantEntryId,
				);
				contextOverflow =
					(explicitOverflow &&
						!later.some((entry) => entry.type === "compaction") &&
						latestEdit?.replacement !== null) ||
					(contextOverflow && assistantIsProjected && !later.some((entry) => entry.type === "context_edit"));
				recoverableLength &&= assistantIsProjected;
			}
		}
		if (contextOverflow || recoverableLength) {
			const willRetry = assistantMessage.stopReason !== "stop";

			// Case 2: the response completed successfully. Compact, but do not retry because
			// agent.continue() cannot continue from a completed assistant response.
			if (!willRetry) {
				return await this._runAutoCompaction("overflow", false);
			}

			// One attempt is the whole budget: a second compaction of the same shape has nothing
			// left to remove, so it would fail the same way. The flag clears on the next assistant
			// message that is not a length stop, so a later loop gets its own attempt.
			if (this._overflowRecoveryAttempted) {
				const errorMessage = contextOverflow
					? "Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model."
					: "Truncated response recovery failed after one compact-and-retry attempt.";
				this._emit({
					type: "compaction_end",
					reason: "overflow",
					result: undefined,
					aborted: false,
					willRetry: false,
					errorMessage,
				});
				await this._emitSessionCompactFailed({
					reason: "overflow",
					errorMessage,
					aborted: false,
					willRetry: false,
					fromExtension: false,
				});
				return false;
			}

			// Persistently omit the selected final attempt before post-run recovery compaction.
			this._overflowRecoveryAttempted = true;
			this._omitRecoveryAttempt(assistantMessage);
			const retry = await this._runAutoCompaction("overflow", willRetry);
			if (retry) this._failedResponse = assistantMessage;
			return retry;
		}

		// Case 3: threshold compaction from the saved projection, including trailing messages.
		// In the error/zero-usage fallback a kept response may still carry usage from
		// before compaction. Do not let it immediately trigger another compaction.
		if (
			compactionTimestamp !== undefined &&
			(assistantMessage.stopReason === "error" ||
				!assistantMessage.usage ||
				calculateContextTokens(assistantMessage.usage) === 0)
		) {
			const usageTimestamp = this.sessionManager.getContextFallbackUsageTimestamp();
			if (usageTimestamp !== undefined && usageTimestamp <= compactionTimestamp) return false;
		}
		if (
			shouldCompact(
				this.sessionManager.getContextTokens(),
				this._workingWindow(messageModel ?? this.model),
				settings,
			)
		) {
			return await this._runAutoCompaction("threshold", false);
		}
		return false;
	}

	/**
	 * Execute threshold or overflow compaction. Manual compaction uses
	 * `AgentSession.compact()` instead. Both paths call the lower-level `compact()`
	 * function imported from `./compaction/index.ts` after preparation and extension
	 * interception.
	 *
	 * @param reason Automatic trigger selected by `_checkCompaction()`
	 * @param willRetry Whether to continue the interrupted turn after overflow compaction
	 * @returns Whether the post-run loop should call `agent.continue()`
	 */
	private async _runAutoCompaction(
		reason: "overflow" | "threshold",
		willRetry: boolean,
		requestModel?: Model<any>,
	): Promise<boolean> {
		let model = requestModel ?? this.model;
		const settings = this.settingsManager.getCompactionSettings(model);
		this._lastAutoCompactionFailure = undefined;
		let abortController: AbortController | undefined;
		let started = false;
		let fromExtension = false;
		let cancelledByExtension = false;
		let unpersisted: { model: Model<any>; usage: Usage | undefined } | undefined;

		try {
			if (!model) {
				return false;
			}

			const pathEntries = this.sessionManager.getBranch();
			const preparation = prepareCompaction(pathEntries, settings);
			if (!preparation) {
				return false;
			}

			abortController = new AbortController();
			this._autoCompactionAbortController = abortController;
			const compactionStartedAt = Date.now();
			started = true;
			this._emit({ type: "compaction_start", reason });
			abortController.signal.throwIfAborted();

			let extensionCompaction: CompactionResult | undefined;

			if (this._extensionRunner.hasHandlers("session_before_compact")) {
				const extensionResult = (await this._extensionRunner.emit({
					type: "session_before_compact",
					preparation,
					branchEntries: pathEntries,
					customInstructions: undefined,
					reason,
					willRetry,
					signal: abortController.signal,
				})) as SessionBeforeCompactResult | undefined;

				if (extensionResult?.cancel) {
					cancelledByExtension = true;
					throw new Error("Compaction cancelled");
				}

				if (extensionResult?.compaction) {
					extensionCompaction = extensionResult.compaction;
					fromExtension = true;
				}
			}
			abortController.signal.throwIfAborted();

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let usage: Usage | undefined;
			let details: unknown;
			let responseId: string | undefined;
			let providerResponse: CapturedProviderResponse | undefined;
			let stageAttribution: SummaryStageAttribution = {};

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				usage = extensionCompaction.usage;
				details = extensionCompaction.details;
				responseId = extensionCompaction.responseId;
				providerResponse = extensionCompaction.providerResponse;
			} else {
				// Shared default summary generator, also used by manual compaction.
				const compactResult = await this._runDefaultCompaction(
					preparation,
					model,
					undefined,
					abortController.signal,
					reason,
				);
				summary = compactResult.summary;
				firstKeptEntryId = compactResult.firstKeptEntryId;
				tokensBefore = compactResult.tokensBefore;
				usage = compactResult.usage;
				details = compactResult.details;
				responseId = compactResult.responseId;
				providerResponse = compactResult.providerResponse;
				stageAttribution = pickSummaryStageAttribution(compactResult);
				model = compactResult.checkpointModel;
				unpersisted = { model, usage };
			}
			abortController.signal.throwIfAborted();

			if (fromExtension && !requestModel) model = this._checkpointValidationModel(model);
			const retainedTokensAfter = this._assertCompactionFits(summary, firstKeptEntryId, model);
			const checkpointId = this.sessionManager.appendCompaction(
				summary,
				firstKeptEntryId,
				tokensBefore,
				details,
				fromExtension,
				usage,
				this._compactionTokenFacts(retainedTokensAfter),
				{
					provider: model.provider,
					model: model.id,
					api: model.api,
					responseId,
					providerResponse,
					...stageAttribution,
				},
				{ startedAt: compactionStartedAt },
			);
			unpersisted = undefined;
			this._recordCompactionCheckpoint(model, checkpointId);
			this._refreshFinalizedContext();
			const estimatedTokensAfter = estimateMessagesTokens(this.sessionManager.buildSessionProjection().messages);
			const savedCompactionEntry = this.sessionManager.getEntry(checkpointId) as CompactionEntry | undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				await this._extensionRunner.emit({
					type: "session_compact",
					compactionEntry: savedCompactionEntry,
					fromExtension,
					reason,
					willRetry,
				});
			}

			const result: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				...(savedCompactionEntry?.contextTokenFacts
					? { contextTokenFacts: savedCompactionEntry.contextTokenFacts }
					: {}),
				usage,
				details,
			};
			this._emit({ type: "compaction_end", reason, result, aborted: false, willRetry });

			if (willRetry) return true;

			// Auto-compaction can complete while follow-up/steering/custom messages are waiting.
			// Continue once so queued messages are delivered.
			return this.agent.hasQueuedMessages();
		} catch (error) {
			const message = error instanceof Error ? error.message : "compaction failed";
			const aborted = abortController?.signal.aborted === true || cancelledByExtension;
			if (started && !aborted) {
				this._lastAutoCompactionFailure = message;
			}
			if (unpersisted) {
				this._recordUnattachedSummaryUsage(
					"compaction_failed",
					unpersisted.model,
					unpersisted.usage,
					discardedUsageNote(aborted ? "aborted" : message),
				);
			}
			if (started) {
				const errorMessage = aborted
					? undefined
					: reason === "overflow"
						? `Context overflow recovery failed: ${message}`
						: `Auto-compaction failed: ${message}`;
				this._emit({
					type: "compaction_end",
					reason,
					result: undefined,
					aborted,
					willRetry: false,
					errorMessage,
				});
				await this._emitSessionCompactFailed({
					reason,
					errorMessage,
					aborted,
					willRetry: false,
					fromExtension,
				});
			}
			return false;
		} finally {
			if (this._autoCompactionAbortController === abortController) {
				this._autoCompactionAbortController = undefined;
			}
			this._resolveIdleWaitIfIdle();
		}
	}

	/**
	 * Toggle auto-compaction setting.
	 */
	setAutoCompactionEnabled(enabled: boolean): void {
		this.settingsManager.setCompactionEnabled(enabled);
	}

	/** Whether auto-compaction is enabled */
	get autoCompactionEnabled(): boolean {
		return this.settingsManager.getCompactionEnabled();
	}

	async bindExtensions(bindings: ExtensionBindings): Promise<void> {
		if (bindings.uiContext !== undefined) {
			this._extensionUIContext = bindings.uiContext;
		}
		if (bindings.mode !== undefined) {
			this._extensionMode = bindings.mode;
		}
		if (bindings.commandContextActions !== undefined) {
			this._extensionCommandContextActions = bindings.commandContextActions;
		}
		if (bindings.abortHandler !== undefined) {
			this._extensionAbortHandler = bindings.abortHandler;
		}
		if (bindings.shutdownHandler !== undefined) {
			this._extensionShutdownHandler = bindings.shutdownHandler;
		}
		if (bindings.onError !== undefined) {
			this._extensionErrorListener = bindings.onError;
		}

		this._extensionsBound = true;
		this._applyExtensionBindings(this._extensionRunner);
		await this._extensionRunner.emit(this._sessionStartEvent);
		this._extensionRunner.reportUnhandledMcpServers();
		await this.extendResourcesFromExtensions(this._sessionStartEvent.reason === "reload" ? "reload" : "startup");
	}

	private async extendResourcesFromExtensions(reason: "startup" | "reload"): Promise<void> {
		if (!this._extensionRunner.hasHandlers("resources_discover")) {
			return;
		}

		const { skillPaths, promptPaths, themePaths } = await this._extensionRunner.emitResourcesDiscover(
			this._cwd,
			reason,
		);

		if (skillPaths.length === 0 && promptPaths.length === 0 && themePaths.length === 0) {
			return;
		}

		const extensionPaths: ResourceExtensionPaths = {
			skillPaths: this.buildExtensionResourcePaths(skillPaths),
			promptPaths: this.buildExtensionResourcePaths(promptPaths),
			themePaths: this.buildExtensionResourcePaths(themePaths),
		};

		this._resourceLoader.extendResources(extensionPaths);
		this._rebuildSystemPrompt(this.getActiveToolNames());
	}

	private buildExtensionResourcePaths(entries: Array<{ path: string; extensionPath: string }>): Array<{
		path: string;
		metadata: { source: string; scope: "temporary"; origin: "top-level"; baseDir?: string };
	}> {
		return entries.map((entry) => {
			const source = this.getExtensionSourceLabel(entry.extensionPath);
			const baseDir = isSyntheticPath(entry.extensionPath) ? undefined : dirname(entry.extensionPath);
			return {
				path: entry.path,
				metadata: {
					source,
					scope: "temporary",
					origin: "top-level",
					baseDir,
				},
			};
		});
	}

	private getExtensionSourceLabel(extensionPath: string): string {
		if (isSyntheticPath(extensionPath)) {
			return `extension:${extensionPath.replace(/[<>]/g, "")}`;
		}
		const base = basename(extensionPath);
		const name = base.replace(/\.(ts|js)$/, "");
		return `extension:${name}`;
	}

	private _applyExtensionBindings(runner: ExtensionRunner): void {
		runner.setUIContext(this._extensionUIContext, this._extensionMode);
		runner.bindCommandContext(this._extensionCommandContextActions);

		this._extensionErrorUnsubscriber?.();
		this._extensionErrorUnsubscriber = this._extensionErrorListener
			? runner.onError(this._extensionErrorListener)
			: undefined;
	}

	private _refreshCurrentModelFromRegistry(): void {
		const currentModel = this.model;
		if (!currentModel) {
			return;
		}

		const refreshedModel = this._modelRuntime.getModel(currentModel.provider, currentModel.id);
		if (!refreshedModel || refreshedModel === currentModel) {
			return;
		}

		this.agent.state.model = refreshedModel;
	}

	private _bindExtensionCore(runner: ExtensionRunner): void {
		const getCommands = (): SlashCommandInfo[] => {
			const extensionCommands: SlashCommandInfo[] = runner.getRegisteredCommands().map((command) => ({
				name: command.invocationName,
				description: command.description,
				source: "extension",
				sourceInfo: command.sourceInfo,
			}));

			const templates: SlashCommandInfo[] = this.promptTemplates.map((template) => ({
				name: template.name,
				description: template.description,
				source: "prompt",
				sourceInfo: template.sourceInfo,
			}));

			const skills: SlashCommandInfo[] = this._resourceLoader.getSkills().skills.map((skill) => ({
				name: `skill:${skill.name}`,
				description: skill.description,
				source: "skill",
				sourceInfo: skill.sourceInfo,
			}));

			return [...extensionCommands, ...templates, ...skills];
		};

		runner.bindCore(
			{
				sendMessage: (message, options) => {
					// The promise is the delivery: an extension that must act after the turn this
					// message starts (a wake-policy background task releasing its session hold) awaits
					// it. The error is still reported here, and the returned promise resolves rather
					// than rejecting so a caller that ignores it cannot raise an unhandled rejection.
					return this._trackPrintExtensionDelivery(
						this.sendCustomMessage(message, options).catch((err) => {
							runner.emitError({
								extensionPath: "<runtime>",
								event: "send_message",
								error: err instanceof Error ? err.message : String(err),
							});
						}),
					);
				},
				holdSessionOpen: (reason) => runner.holdSessionOpen(reason),
				sendUserMessage: (content, options) => {
					void this._trackPrintExtensionDelivery(
						this.sendUserMessage(content, options).catch((err) => {
							runner.emitError({
								extensionPath: "<runtime>",
								event: "send_user_message",
								error: err instanceof Error ? err.message : String(err),
							});
						}),
					);
				},
				appendEntry: (customType, data) => {
					const entryId = this.sessionManager.appendCustomEntry(customType, data);
					const entry = this.sessionManager.getEntry(entryId);
					if (entry) {
						this._emit({ type: "entry_appended", entry });
					}
				},
				appendUsage: ({ kind, provider, model, api, usage, responseId, providerResponse, note, advanceLeaf }) => {
					const entry = this.sessionManager.appendUsage(kind, provider, model, usage, note, {
						advanceLeaf,
						api,
						responseId,
						providerResponse,
					});
					this._emit({ type: "entry_appended", entry });
				},
				setSessionName: (name) => {
					this.setSessionName(name);
				},
				getSessionName: () => {
					return this.sessionManager.getSessionName();
				},
				setLabel: (entryId, label) => {
					this.sessionManager.appendLabelChange(entryId, label);
				},
				getActiveTools: () => this.getActiveToolNames(),
				getAllTools: () => this.getAllTools(),
				getSettings: () => this.settingsManager.getSettings(),
				setActiveTools: (toolNames) => this.setActiveToolsByName(toolNames),
				refreshTools: () => this._refreshToolRegistry(),
				getCommands,
				setModel: async (model) => {
					if (!this._modelRuntime.hasConfiguredAuth(model.provider)) return false;
					await this.setModel(model);
					return true;
				},
				getThinkingLevel: () => this.thinkingLevel,
				setThinkingLevel: (level) => this.setThinkingLevel(level),
			},
			{
				getModel: () => this.model,
				getScopedModels: () => this._scopedModels,
				isIdle: () => this.isIdle,
				isProjectTrusted: () => this.settingsManager.isProjectTrusted(),
				getSignal: () => this.agent.signal,
				abort: () => {
					if (this._extensionAbortHandler) {
						this._extensionAbortHandler();
						return;
					}
					void this.abort();
				},
				hasPendingMessages: () => this.pendingMessageCount > 0,
				shutdown: () => {
					this._extensionShutdownHandler?.();
				},
				getContextUsage: () => this.getContextUsage(),
				compact: (options) => {
					void (async () => {
						try {
							const result = await this.compact(options?.customInstructions);
							options?.onComplete?.(result);
						} catch (error) {
							const err = error instanceof Error ? error : new Error(String(error));
							options?.onError?.(err);
						}
					})();
				},
				getSystemPrompt: () => this.systemPrompt,
				getSystemPromptOptions: () => this._currentBaseSystemPromptOptions(),
				executeTool: (callerId, name, args, options) => this._executeNestedToolCall(callerId, name, args, options),
				getCallableTools: () => this._getCallableTools(),
			},
			{
				registerProvider: (name, config) => {
					this._modelRuntime.registerProvider(name, config);
					this._refreshCurrentModelFromRegistry();
				},
				registerNativeProvider: (provider) => {
					this._modelRuntime.registerNativeProvider(provider);
					this._refreshCurrentModelFromRegistry();
				},
				unregisterProvider: (name) => {
					this._modelRuntime.unregisterProvider(name);
					this._refreshCurrentModelFromRegistry();
				},
				registerVirtualModel: (definition) => {
					this._modelRuntime.registerVirtualModel(definition);
					this._refreshCurrentModelFromRegistry();
				},
				unregisterVirtualModel: (provider, id) => {
					this._modelRuntime.unregisterVirtualModel(provider, id);
					this._refreshCurrentModelFromRegistry();
				},
			},
		);
	}

	private _refreshToolRegistry(options?: { activeToolNames?: string[]; includeAllExtensionTools?: boolean }): void {
		// Tools that were already activated on registration. A tool whose exposure changes to
		// `direct` or `model-only` (for example from `hidden`) is activated like a new tool.
		const previousActivatedOnRegistration = new Set(
			[...this._toolRegistry.keys()].filter((name) => this._isActivatedOnRegistration(name)),
		);
		const previousActiveToolNames = this.getActiveToolNames();
		const allowedTools = this._allowedTools;

		const registeredTools = this._extensionRunner.getAllRegisteredTools();
		const allCustomTools = [
			...registeredTools,
			...this._customTools.map((definition) => ({
				definition,
				sourceInfo: createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }),
			})),
		].filter((tool) => this._isAllowedTool(tool.definition.name));
		const definitionRegistry = new Map<string, ToolDefinitionEntry>(
			Array.from(this._baseToolDefinitions.entries())
				.filter(([name]) => this._isAllowedTool(name))
				.map(([name, definition]) => [
					name,
					{
						definition,
						sourceInfo: createSyntheticSourceInfo(`${BUILTIN_PATH_PREFIX}${name}`, { source: "builtin" }),
					},
				]),
		);
		for (const tool of allCustomTools) {
			definitionRegistry.set(tool.definition.name, {
				definition: tool.definition,
				sourceInfo: tool.sourceInfo,
			});
		}
		this._toolDefinitions = definitionRegistry;
		this._toolPromptSnippets = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const snippet = this._normalizePromptSnippet(definition.promptSnippet);
					return snippet ? ([definition.name, snippet] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string] => entry !== undefined),
		);
		this._toolPromptGuidelines = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const guidelines = this._normalizePromptGuidelines(definition.promptGuidelines);
					return guidelines.length > 0 ? ([definition.name, guidelines] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string[]] => entry !== undefined),
		);
		const runner = this._extensionRunner;
		const wrappedExtensionTools = wrapRegisteredTools(allCustomTools, runner);
		const wrappedBuiltInTools = wrapRegisteredTools(
			Array.from(this._baseToolDefinitions.values())
				.filter((definition) => this._isAllowedTool(definition.name))
				.map((definition) => ({
					definition,
					sourceInfo: createSyntheticSourceInfo(`${BUILTIN_PATH_PREFIX}${definition.name}`, {
						source: "builtin",
					}),
				})),
			runner,
		);

		const toolRegistry = new Map(wrappedBuiltInTools.map((tool) => [tool.name, tool]));
		for (const tool of wrappedExtensionTools as AgentTool[]) {
			toolRegistry.set(tool.name, tool);
		}
		this._toolRegistry = toolRegistry;

		const nextActiveToolNames = (
			options?.activeToolNames ? [...options.activeToolNames] : [...previousActiveToolNames]
		).filter((name) => this._isAllowedTool(name));

		if (allowedTools) {
			for (const toolName of this._toolRegistry.keys()) {
				// Naming or matching a tool activates it even when it is not active by default. MCP tools
				// kept registered without being named stay inactive.
				if (allowedTools(toolName) && this._isDeclarable(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		} else if (options?.includeAllExtensionTools) {
			for (const tool of wrappedExtensionTools) {
				if (this._isActivatedOnRegistration(tool.name)) nextActiveToolNames.push(tool.name);
			}
		} else if (!options?.activeToolNames) {
			for (const toolName of this._toolRegistry.keys()) {
				if (!previousActivatedOnRegistration.has(toolName) && this._isActivatedOnRegistration(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		}
		// Pending tools that are registered now become active.
		nextActiveToolNames.push(...this._pendingToolNames);

		this._setActiveTools([...new Set(nextActiveToolNames)]);
	}

	/** Whether activating the tool declares it to the model. */
	private _isDeclarable(name: string): boolean {
		const exposure = this._getToolExposure(name);
		return exposure === "direct" || exposure === "model-only";
	}

	/** Whether registering the tool activates it, which declares it to the model. */
	private _isActivatedOnRegistration(name: string): boolean {
		return this._isDeclarable(name) && this._toolDefinitions.get(name)?.definition.defaultActive !== false;
	}

	private _buildRuntime(options: {
		activeToolNames?: string[];
		flagValues?: Map<string, boolean | string>;
		includeAllExtensionTools?: boolean;
	}): void {
		const autoResizeImages = this.settingsManager.getImageAutoResize();
		const shellCommandPrefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const baseToolDefinitions = this._baseToolsOverride
			? Object.fromEntries(
					Object.entries(this._baseToolsOverride).map(([name, tool]) => [
						name,
						createToolDefinitionFromAgentTool(tool),
					]),
				)
			: createAllToolDefinitions(this._cwd, {
					read: { autoResizeImages },
					bash: { commandPrefix: shellCommandPrefix, shellPath },
				});

		this._baseToolDefinitions = new Map(
			Object.entries(baseToolDefinitions).map(([name, tool]) => [name, tool as ToolDefinition]),
		);

		const extensionsResult = this._resourceLoader.getExtensions();
		if (options.flagValues) {
			for (const [name, value] of options.flagValues) {
				extensionsResult.runtime.flagValues.set(name, value);
			}
		}

		this._extensionRunner = new ExtensionRunner(
			extensionsResult.extensions,
			extensionsResult.runtime,
			this._cwd,
			this.sessionManager,
			new ModelRegistry(this._modelRuntime),
			() => getActivityFacts(this, 1),
		);
		if (this._extensionRunnerRef) {
			this._extensionRunnerRef.current = this._extensionRunner;
		}
		this._bindExtensionCore(this._extensionRunner);
		this._applyExtensionBindings(this._extensionRunner);
		// A hook that holds a settlement-critical event is named in the UI and recorded in the session.
		this._extensionRunner.setHookSettleWarnMs(this.settingsManager.getLivenessSettings().hookSettleWarnMs);
		this._extensionRunner.onHookStall((stall) => {
			this._emit({
				type: "hook_stall",
				extensionPath: stall.extensionPath,
				event: stall.event,
				durationMs: stall.durationMs,
				notice: stall.notice,
			});
		});

		const defaultActiveToolNames = this._baseToolsOverride
			? Object.keys(this._baseToolsOverride)
			: ["read", "bash", "edit", "write"];
		const baseActiveToolNames = options.activeToolNames ?? defaultActiveToolNames;
		this._refreshToolRegistry({
			activeToolNames: baseActiveToolNames,
			includeAllExtensionTools: options.includeAllExtensionTools,
		});
	}

	async reload(options?: { beforeSessionStart?: () => void | Promise<void> }): Promise<void> {
		if (this.isStreaming) {
			throw new Error("Wait for the current response to finish before reloading.");
		}
		if (this.isCompacting) {
			throw new Error("Wait for compaction to finish before reloading.");
		}

		const oldRunner = this._extensionRunner;
		const previousFlagValues = oldRunner.getFlagValues();
		await emitSessionShutdownEvent(oldRunner, { type: "session_shutdown", reason: "reload" });
		oldRunner.invalidate();
		const getDefaultTools = () =>
			this._usesDefaultTools
				? applyToolModifiers(
						this.settingsManager.getDefaultTools() ?? DEFAULT_TOOL_NAMES,
						this._defaultToolModifiers,
					)
				: [];
		const previousDefaultTools = new Set(getDefaultTools());
		await this.settingsManager.reload();
		this.syncQueueModesFromSettings();
		resetApiProviders();
		await this._resourceLoader.reload();
		// Activate tools newly added to defaultTools. Removed ones stay active, and tools disabled
		// during the session stay disabled unless the setting newly adds them.
		const addedDefaultTools = getDefaultTools().filter((name) => !previousDefaultTools.has(name));
		// Tools the new extensions register later, such as MCP tools, are pending until then.
		for (const name of this.getActiveToolNames()) this._pendingToolNames.add(name);
		this._restoredToolNames = new Set(this.getActiveToolNames());
		this._buildRuntime({
			activeToolNames: [...this.getActiveToolNames(), ...addedDefaultTools],
			flagValues: previousFlagValues,
			includeAllExtensionTools: true,
		});

		if (this._extensionsBound) {
			await options?.beforeSessionStart?.();
			await this._extensionRunner.emit({ type: "session_start", reason: "reload" });
			this._extensionRunner.reportUnhandledMcpServers();
			await this.extendResourcesFromExtensions("reload");
		}
	}

	// =========================================================================
	// Auto-Retry
	// =========================================================================

	/**
	 * Check if an error is retryable (overloaded, rate limit, server errors).
	 * Context overflow errors are NOT retryable (handled by compaction instead).
	 */
	private _isRetryableError(message: AssistantMessage): boolean {
		// Context overflow is handled by compaction, not retry.
		if (isContextOverflow(message, (this._modelForMessage(message) ?? this.model)?.contextWindow ?? 0)) return false;
		return isRetryableAssistantError(message);
	}

	private _isRetryableEmptyTurn(message: AssistantMessage): boolean {
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled) return false;
		if (this._emptyTurnRetryAttempt >= MAX_EMPTY_TURN_RETRIES) return false;
		return isEmptyAssistantTurn(message);
	}

	/**
	 * Retry policy + callbacks shared by compaction and branch-summary summarization calls.
	 * Uses the same `settings.retry` budget/backoff as agent-turn retries so a single transient
	 * stream drop no longer fails the whole operation. `source` carries the context
	 * the TUI needs to render the retry and recreate the underlying indicator.
	 */
	private _summarizationRetryCallbacks(
		source: { source: "branchSummary" } | { source: "compaction"; reason: "manual" | "threshold" | "overflow" },
	): RetryCallbacks {
		return {
			onRetryScheduled: (attempt, maxAttempts, delayMs, errorMessage) => {
				this._emit({
					type: "summarization_retry_scheduled",
					attempt,
					maxAttempts,
					delayMs,
					errorMessage,
				});
			},
			onRetryAttemptStart: () => {
				this._emit({
					type: "summarization_retry_attempt_start",
					...source,
				});
			},
			onRetryFinished: () => {
				this._emit({ type: "summarization_retry_finished" });
			},
		};
	}

	private _finishCancelledRetry(): void {
		const attempt = this._retryAttempt || this._emptyTurnRetryAttempt;
		if (attempt === 0) return;
		this._retryAttempt = 0;
		this._emptyTurnRetryAttempt = 0;
		this._emit({
			type: "auto_retry_end",
			success: false,
			attempt,
			finalError: "Retry cancelled",
		});
	}

	private async _prepareEmptyTurnRetry(message: AssistantMessage): Promise<boolean> {
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled) {
			return false;
		}
		if (this._emptyTurnRetryAttempt >= MAX_EMPTY_TURN_RETRIES) {
			return false;
		}

		this._emptyTurnRetryAttempt++;
		const delayMs = retryDelayMs(settings, this._emptyTurnRetryAttempt);

		this._emit({
			type: "auto_retry_start",
			attempt: this._emptyTurnRetryAttempt,
			maxAttempts: MAX_EMPTY_TURN_RETRIES,
			delayMs,
			errorMessage: EMPTY_ASSISTANT_TURN_ERROR,
		});

		this._omitRecoveryAttempt(message);

		this._retryAbortController = new AbortController();
		try {
			await sleep(delayMs, this._retryAbortController.signal);
		} catch {
			this._finishCancelledRetry();
			return false;
		} finally {
			this._retryAbortController = undefined;
		}

		return true;
	}

	/**
	 * Prepare a retryable error for continuation with exponential backoff.
	 * @returns true if the caller should continue the agent, false otherwise
	 */
	private async _prepareRetry(message: AssistantMessage): Promise<boolean> {
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled) {
			return false;
		}

		this._retryAttempt++;

		if (settings.maxRetries > 0 && this._retryAttempt > settings.maxRetries) {
			// Preserve the completed attempt count so post-run handling can emit the final failure.
			this._retryAttempt--;
			return false;
		}

		const delayMs = retryDelayMs(settings, this._retryAttempt);

		this._emit({
			type: "auto_retry_start",
			attempt: this._retryAttempt,
			maxAttempts: settings.maxRetries > 0 ? settings.maxRetries : 0,
			delayMs,
			errorMessage: message.errorMessage || "Unknown error",
		});

		// Keep the failed attempt in raw history while durably omitting it from model projection.
		this._omitRecoveryAttempt(message);

		// Wait with exponential backoff (abortable)
		this._retryAbortController = new AbortController();
		try {
			await sleep(delayMs, this._retryAbortController.signal);
		} catch {
			// Aborted during sleep - emit end event so UI can clean up
			this._finishCancelledRetry();
			return false;
		} finally {
			this._retryAbortController = undefined;
		}

		return true;
	}

	/**
	 * Cancel in-progress retry.
	 */
	abortRetry(): void {
		this._retryAbortController?.abort();
	}

	/** Whether auto-retry is currently in progress */
	get isRetrying(): boolean {
		return this._retryAbortController !== undefined;
	}

	/** Whether auto-retry is enabled */
	get autoRetryEnabled(): boolean {
		return this.settingsManager.getRetryEnabled();
	}

	/**
	 * Toggle auto-retry setting.
	 */
	setAutoRetryEnabled(enabled: boolean): void {
		this.settingsManager.setRetryEnabled(enabled);
	}

	// =========================================================================
	// Bash Execution
	// =========================================================================

	/**
	 * Execute a bash command.
	 * Adds result to agent context and session.
	 * @param command The bash command to execute
	 * @param onChunk Optional streaming callback for output
	 * @param options.excludeFromContext If true, command output won't be sent to LLM (!! prefix)
	 * @param options.id Optional identifier included in bash execution update events
	 * @param options.operations Custom BashOperations for remote execution
	 */
	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: { excludeFromContext?: boolean; id?: string; operations?: BashOperations },
	): Promise<BashResult> {
		const abortController = new AbortController();
		this._bashAbortControllers.add(abortController);

		// Apply command prefix if configured (e.g., "shopt -s expand_aliases" for alias support)
		const prefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const resolvedCommand = prefix ? `${prefix}\n${command}` : command;

		try {
			const result = await executeBashWithOperations(
				resolvedCommand,
				this.sessionManager.getCwd(),
				options?.operations ?? createLocalBashOperations({ shellPath }),
				{
					onChunk: (delta) => {
						onChunk?.(delta);
						this._emit({ type: "bash_execution_update", id: options?.id, delta });
					},
					signal: abortController.signal,
				},
			);

			this.recordBashResult(command, result, options);
			return result;
		} finally {
			this._bashAbortControllers.delete(abortController);
		}
	}

	/**
	 * Record a bash execution result in session history.
	 * Used by executeBash and by extensions that handle bash execution themselves.
	 */
	recordBashResult(command: string, result: BashResult, options?: { excludeFromContext?: boolean }): void {
		const bashMessage: BashExecutionMessage = {
			role: "bashExecution",
			command,
			output: result.output,
			exitCode: result.exitCode,
			cancelled: result.cancelled,
			truncated: result.truncated,
			fullOutputPath: result.fullOutputPath,
			...(result.fullOutputError === undefined ? {} : { fullOutputError: result.fullOutputError }),
			timestamp: Date.now(),
			excludeFromContext: options?.excludeFromContext,
		};

		// If agent is streaming, defer adding to avoid breaking tool_use/tool_result ordering
		if (this.isStreaming) {
			// Queue for later - will be flushed on agent_end
			this._pendingBashMessages.push(bashMessage);
		} else {
			this.sessionManager.appendMessage(bashMessage);
			this._refreshFinalizedContext();
		}
	}

	/**
	 * Cancel running bash command.
	 */
	abortBash(): void {
		for (const abortController of [...this._bashAbortControllers]) {
			abortController.abort();
		}
	}

	/** Whether a bash command is currently running */
	get isBashRunning(): boolean {
		return this._bashAbortControllers.size > 0;
	}

	/** Whether there are pending bash messages waiting to be flushed */
	get hasPendingBashMessages(): boolean {
		return this._pendingBashMessages.length > 0;
	}

	/**
	 * Flush pending bash messages to agent state and session.
	 * Called after agent turn completes to maintain proper message ordering.
	 */
	private _flushPendingBashMessages(): void {
		if (this._pendingBashMessages.length === 0) return;

		for (const bashMessage of this._pendingBashMessages) {
			this.sessionManager.appendMessage(bashMessage);
		}
		this._pendingBashMessages = [];
		this._refreshFinalizedContext();
	}

	// =========================================================================
	// Session Management
	// =========================================================================

	/**
	 * Set a display name for the current session.
	 */
	setSessionName(name: string): void {
		this.sessionManager.appendSessionInfo(name);
		const event = { type: "session_info_changed", name: this.sessionManager.getSessionName() } as const;
		this._emit(event);
		void this._extensionRunner.emit(event);
	}

	// =========================================================================
	// Tree Navigation
	// =========================================================================

	/**
	 * Navigate to a different node in the session tree.
	 * Unlike fork() which creates a new session file, this stays in the same file.
	 *
	 * @param targetId The entry ID to navigate to
	 * @param options.summarize Whether user wants to summarize abandoned branch
	 * @param options.customInstructions Custom instructions for summarizer
	 * @param options.replaceInstructions If true, customInstructions replaces the default prompt
	 * @param options.label Label to attach to the branch summary entry
	 * @returns Result with editorText (if user message) and cancelled status
	 */
	async navigateTree(
		targetId: string,
		options: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string } = {},
	): Promise<{ editorText?: string; cancelled: boolean; aborted?: boolean; summaryEntry?: BranchSummaryEntry }> {
		if (this.isStreaming || this._promptPreflightCount > 0) {
			throw new Error("Wait for the current response to finish before navigating the session tree.");
		}
		if (this.isCompacting) {
			throw new Error(
				"Wait for the current compaction or tree navigation to finish before navigating the session tree.",
			);
		}

		const oldLeafId = this.sessionManager.getLeafId();
		const targetEntry = this.sessionManager.getEntry(targetId);
		if (!targetEntry) {
			throw new Error(`Entry ${targetId} not found`);
		}
		const { newLeafId, editorText } = resolveTreeNavigationTarget(targetEntry);

		// No-op only when the selected entry is the leaf and stays the leaf. A user or custom message at the
		// leaf moves it to the parent; one whose parent is the leaf still returns its text for the editor.
		if (targetId === oldLeafId && newLeafId === targetId) {
			return { cancelled: false };
		}

		// Model required for summarization
		if (options.summarize && !this.model) {
			throw new Error("No model available for summarization");
		}

		// Collect entries to summarize (from old leaf to the common ancestor with the new leaf). A selected
		// user or custom message leaves the context too, so it is summarized with the rest of the branch.
		const { entries: entriesToSummarize, commonAncestorId } = collectEntriesForBranchSummary(
			this.sessionManager,
			oldLeafId,
			newLeafId,
		);

		// Prepare event data - mutable so extensions can override
		let customInstructions = options.customInstructions;
		let replaceInstructions = options.replaceInstructions;
		let label = options.label;

		const preparation: TreePreparation = {
			targetId,
			oldLeafId,
			commonAncestorId,
			entriesToSummarize,
			userWantsSummary: options.summarize ?? false,
			customInstructions,
			replaceInstructions,
			label,
		};

		// Set up abort controller for summarization. The routine holds its own reference: the field is
		// only its registration with the session, which the session drops when it stops waiting for the
		// summary (see `_clearAbandonedCompaction`).
		const abortController = new AbortController();
		this._branchSummaryAbortController = abortController;

		try {
			let extensionSummary: { summary: string; details?: unknown; usage?: Usage } | undefined;
			let fromExtension = false;

			// Emit session_before_tree event
			if (this._extensionRunner.hasHandlers("session_before_tree")) {
				const result = (await this._extensionRunner.emit({
					type: "session_before_tree",
					preparation,
					signal: abortController.signal,
				})) as SessionBeforeTreeResult | undefined;

				if (result?.cancel) {
					return { cancelled: true };
				}

				if (result?.summary && options.summarize) {
					extensionSummary = result.summary;
					fromExtension = true;
				}

				// Allow extensions to override instructions and label
				if (result?.customInstructions !== undefined) {
					customInstructions = result.customInstructions;
				}
				if (result?.replaceInstructions !== undefined) {
					replaceInstructions = result.replaceInstructions;
				}
				if (result?.label !== undefined) {
					label = result.label;
				}
			}

			// Run default summarizer if needed
			let summaryText: string | undefined;
			let summaryDetails: unknown;
			let summaryUsage: Usage | undefined;
			let summaryResponseId: string | undefined;
			let summaryProviderResponse: CapturedProviderResponse | undefined;
			let summaryStageAttribution: SummaryStageAttribution = {};
			let checkpointModel: Model<any> | undefined;
			if (options.summarize && entriesToSummarize.length > 0 && !extensionSummary) {
				const signal = abortController.signal;
				const branchSummarySettings = this.settingsManager.getBranchSummarySettings();
				const request = await this._getSummarizationRequestAuth(this.model!, signal);
				checkpointModel = request.model;
				const result = await generateBranchSummary(entriesToSummarize, {
					...request,
					signal,
					sessionId: this.sessionId,
					customInstructions,
					replaceInstructions,
					reserveTokens: branchSummarySettings.reserveTokens,
					summaryOptions: this.settingsManager.getCompactionSummarySettings(this.model),
					streamFn: this._summarizationStream,
					retry: this.settingsManager.getRetrySettings(),
					callbacks: this._summarizationRetryCallbacks({ source: "branchSummary" }),
				});
				if (result.aborted) {
					this._recordUnattachedSummaryUsage(
						"branch_summary_failed",
						checkpointModel,
						result.usage,
						abortedUsageNote(result.summaryRequests ?? 0),
						{ responseId: result.responseId, providerResponse: result.providerResponse },
					);
					return { cancelled: true, aborted: true };
				}
				if (result.error) {
					this._recordUnattachedSummaryUsage(
						"branch_summary_failed",
						checkpointModel,
						result.usage,
						errorUsageNote(result.summaryRequests ?? 0, result.error),
						{ responseId: result.responseId, providerResponse: result.providerResponse },
					);
					throw new Error(result.error);
				}
				summaryText = result.summary;
				summaryUsage = result.usage;
				summaryResponseId = result.responseId;
				summaryProviderResponse = result.providerResponse;
				summaryStageAttribution = pickSummaryStageAttribution(result);
				summaryDetails = {
					readFiles: result.readFiles || [],
					modifiedFiles: result.modifiedFiles || [],
					summaryRecovery: result.summaryRecovery,
				};
			} else if (extensionSummary) {
				summaryText = extensionSummary.summary;
				summaryDetails = extensionSummary.details;
				summaryUsage = extensionSummary.usage;
			}

			// Switch leaf (with or without summary)
			// Summary is attached at the navigation target position (newLeafId), not the old branch
			let summaryEntry: BranchSummaryEntry | undefined;
			const branchModel = checkpointModel ?? this._checkpointValidationModel(this.model!);
			if (summaryText !== undefined) {
				abortController.signal.throwIfAborted();
				this._assertBranchSummaryFits(
					newLeafId,
					summaryText,
					summaryDetails,
					branchModel,
				);
			}
			if (summaryText) {
				// Create summary at target position (can be null for root)
				const summaryId = this.sessionManager.branchWithSummary(
					newLeafId,
					summaryText,
					summaryDetails,
					fromExtension,
					summaryUsage,
					{
						provider: branchModel.provider,
						model: branchModel.id,
						api: branchModel.api,
						responseId: summaryResponseId,
						providerResponse: summaryProviderResponse,
						...summaryStageAttribution,
					},
				);
				summaryEntry = this.sessionManager.getEntry(summaryId) as BranchSummaryEntry;

				// Attach label to the summary entry
				if (label) {
					this.sessionManager.appendLabelChange(summaryId, label);
				}
			} else if (newLeafId === null) {
				// No summary, navigating to root - reset leaf
				this.sessionManager.resetLeaf();
			} else {
				// No summary, navigating to non-root
				this.sessionManager.branch(newLeafId);
			}
			this._lastRequestCapture.invalidate();

			// Attach label to target entry when not summarizing (no summary entry to label)
			if (label && !summaryText) {
				this.sessionManager.appendLabelChange(targetId, label);
			}

			// Update finalized context from the canonical session projection.
			this._refreshFinalizedContext();
			this._restoreToolsFromTranscript();

			// The selected context is installed; session_tree handlers may now prompt or navigate again.
			this._branchSummaryAbortController = undefined;
			await this._extensionRunner.emit({
				type: "session_tree",
				newLeafId: this.sessionManager.getLeafId(),
				oldLeafId,
				summaryEntry,
				fromExtension: summaryText ? fromExtension : undefined,
			});

			// Emit to custom tools

			return { editorText, cancelled: false, summaryEntry };
		} finally {
			// A navigation started from session_tree owns the controller now; do not clear it.
			if (this._branchSummaryAbortController === abortController) {
				this._branchSummaryAbortController = undefined;
			}
			this._resolveIdleWaitIfIdle();
		}
	}

	/**
	 * Get all user messages from session for fork selector.
	 */
	getUserMessagesForForking(): Array<{ entryId: string; text: string }> {
		const entries = this.sessionManager.getEntries();
		const result: Array<{ entryId: string; text: string }> = [];

		for (const entry of entries) {
			if (entry.type !== "message") continue;
			if (entry.message.role !== "user") continue;

			const text = contentText(entry.message.content, "");
			if (text) {
				result.push({ entryId: entry.id, text });
			}
		}

		return result;
	}

	/**
	 * Get session statistics. Aggregates over ALL session entries (including
	 * history that was compacted away), so token/cost totals reflect what was
	 * actually billed across the session.
	 */
	getSessionStats(): SessionStats {
		const usageTotals = this.sessionManager.getUsageTotals();
		return {
			sessionFile: this.sessionFile,
			sessionId: this.sessionId,
			...this.sessionManager.getSessionMessageCounts(),
			tokens: {
				input: usageTotals.input,
				output: usageTotals.output,
				cacheRead: usageTotals.cacheRead,
				cacheWrite: usageTotals.cacheWrite,
				total: usageTotals.input + usageTotals.output + usageTotals.cacheRead + usageTotals.cacheWrite,
			},
			cost: usageTotals.cost,
			contextUsage: this.getContextUsage(),
		};
	}

	getContextUsage(): ContextUsage | undefined {
		const model = this._limitsModel();
		if (!model) return undefined;

		const contextWindow = this._workingWindow(model);
		if (contextWindow <= 0) return undefined;

		const tokens = this.sessionManager.getContextTokensForDisplay();
		return { tokens, contextWindow, percent: tokens === null ? null : (tokens / contextWindow) * 100 };
	}

	/**
	 * Export session to HTML.
	 * @param outputPath Optional output path (defaults to session directory)
	 * @param options Optional export presentation settings
	 * @returns Path to exported file
	 */
	async exportToHtml(outputPath?: string, options: { themeName?: string } = {}): Promise<string> {
		const themeName = [options.themeName, this.settingsManager.getTheme()].find(
			(candidate) => candidate !== undefined && getThemeByName(candidate) !== undefined,
		);

		// Create tool renderer if we have an extension runner (for custom tool HTML rendering)
		const toolRenderer: ToolHtmlRenderer = createToolHtmlRenderer({
			getToolRenderers: (name) =>
				this._extensionRunner.resolveToolRenderers(name, () => this.getToolDefinition(name)),
			theme,
			cwd: this.sessionManager.getCwd(),
		});

		return await exportSessionToHtml(this.sessionManager, this.state, {
			outputPath,
			themeName,
			toolRenderer,
		});
	}

	/**
	 * Export the current session branch to a JSONL file.
	 * Writes the session header followed by all entries on the current branch path.
	 * @param outputPath Target file path. If omitted, generates a timestamped file in cwd.
	 * @returns The resolved output file path.
	 */
	exportToJsonl(outputPath?: string): string {
		return exportSessionToJsonl(this.sessionManager, outputPath);
	}

	/**
	 * Ask the current model to describe what went wrong in this session for a bug report.
	 * Used when the user declines to share the transcript itself.
	 */
	async summarizeForBugReport(options: { hint?: string; signal: AbortSignal }): Promise<string> {
		const model = this.model;
		if (!model) {
			throw new Error("No model selected");
		}
		return generateBugReportSummary({
			...(await this._getSummarizationRequestAuth(model, options.signal)),
			messages: this.messages,
			hint: options.hint,
			signal: options.signal,
			streamFn: this._summarizationStream,
			retry: this.settingsManager.getRetrySettings(),
			sessionId: this.sessionId,
		});
	}

	// =========================================================================
	// Utilities
	// =========================================================================

	/**
	 * Get text content of the last assistant reply.
	 * Useful for /copy command.
	 * @returns Text content, or undefined if no assistant message exists or the last reply has no text
	 */
	getLastAssistantText(): string | undefined {
		const lastAssistant = this.messages
			.slice()
			.reverse()
			.find((m) => {
				if (m.role !== "assistant") return false;
				const msg = m as AssistantMessage;
				// Skip messages without text from a turn that did not end normally: aborted, failed or only
				// calling tools (#12119). A reply that ended normally stays the last reply even without text.
				if (msg.stopReason !== "stop" && !msg.content.some((c) => c.type === "text" && c.text.trim())) return false;
				return true;
			});

		if (!lastAssistant) return undefined;

		let text = "";
		for (const content of (lastAssistant as AssistantMessage).content) {
			if (content.type === "text") {
				text += content.text;
			}
		}

		return text.trim() || undefined;
	}

	// =========================================================================
	// Extension System
	// =========================================================================

	createReplacedSessionContext(): ReplacedSessionContext {
		const context = Object.defineProperties(
			{},
			Object.getOwnPropertyDescriptors(this._extensionRunner.createCommandContext()),
		) as ReplacedSessionContext;
		context.sendMessage = (message, options) => this.sendCustomMessage(message, options);
		context.sendUserMessage = (content, options) => this.sendUserMessage(content, options);
		return context;
	}

	/**
	 * Check if extensions have handlers for a specific event type.
	 */
	hasExtensionHandlers(eventType: string): boolean {
		return this._extensionRunner.hasHandlers(eventType);
	}

	/**
	 * Get the extension runner (for setting UI context and error handlers).
	 */
	get extensionRunner(): ExtensionRunner {
		return this._extensionRunner;
	}
}

import { randomUUID } from "node:crypto";
import {
	type AssistantMessage,
	getStreamBodyCompletion,
	type ResolvedStreamBodyAssociation,
} from "@earendil-works/pi-ai";
import type { AgentSession } from "./agent-session.ts";
import type { CoreProviderInvocationObserver } from "./model-runtime.ts";
import {
	type CoreActivityAppendDraft,
	type CoreActivityAppendResult,
	registerCoreActivityAppendSource,
	type SessionEntry,
	type SessionManager,
} from "./session-manager.ts";

export type ActivityIdV1 = string;
export interface ActivityHandleV1 {
	readonly id: ActivityIdV1;
}
export interface ActivityInvocationHandleV1 extends ActivityHandleV1 {}
export interface ActivityAggregateHandleV1 extends ActivityHandleV1 {}
export interface ActivityContentHandleV1 extends ActivityHandleV1 {}
export interface ActivityInsertionHandleV1 extends ActivityHandleV1 {}
export interface ActivityScopeV1 {
	session: ActivityIdV1;
	managerGeneration: ActivityIdV1;
	branch: ActivityIdV1;
}
export interface ActivityOriginV1 {
	kind: "origin";
	originKind:
		| "operation"
		| "request"
		| "invocation"
		| "response"
		| "content"
		| "insertion"
		| "native-leaf"
		| "aggregate";
	id: ActivityIdV1;
	parent: ActivityIdV1 | null;
	purpose: ActivityPurposeV1;
	relation: "primary" | "awaited-nonadditive" | "independent" | "unknown";
}
export type ActivityPurposeV1 =
	| "main"
	| "evaluator"
	| "warm"
	| "compaction"
	| "branch-summary"
	| "bug-summary"
	| "image"
	| "classify"
	| "child"
	| "tool-auxiliary"
	| "preparation"
	| "unknown";
export interface ActivityBindingV1 {
	readonly kind: "binding";
	readonly occurrence: ActivityIdV1;
	readonly entryId: string;
	readonly parts: readonly {
		content: ActivityIdV1;
		partIndex: number;
		partType: "text" | "thinking" | "toolCall" | "image";
	}[];
}
export interface ActivityRangeV1 {
	content: ActivityIdV1;
	partIndex: number;
	unit: "utf16";
	start: number;
	end: number;
}
export interface ActivityRegionsV1 {
	kind: "input-regions";
	insertion: ActivityIdV1;
	regions: readonly ActivityRangeV1[];
	mapping: "validated" | "invalidated";
	invalidReason: "unknown-transform" | "removed" | "ambiguous" | null;
}
export interface ActivityWorkflowV1 {
	kind: "workflow";
	assistant: ActivityIdV1;
	toolOccurrence: ActivityIdV1 | null;
	grammar: "js-workflow" | "javascript-workflow" | "plain-js-fallback";
	parse: "draft" | "complete" | "empty" | "error" | "ambiguous";
	ranges: readonly ActivityRangeV1[];
	publication: "bound" | "pending" | "unavailable";
}
export interface ActivityBoundaryV1 {
	id: ActivityIdV1;
	domain: ActivityIdV1;
	monoNs: string;
	ordinal: string;
	unixMs: number | null;
	strength:
		| "api-invoked"
		| "streamfn-invoked"
		| "adapter-observed"
		| "pipeline-observed"
		| "segment-observed"
		| "core-transition";
}
export interface ActivityClockV1 {
	kind: "clock";
	phase:
		| "invoke"
		| "parsed-event"
		| "readable-start"
		| "arguments-start"
		| "pipeline-start"
		| "pipeline-terminal"
		| "thinking-terminal"
		| "adapter-terminal"
		| "suspend"
		| "resume"
		| "operation-terminal";
	subject: ActivityIdV1;
	boundary: ActivityBoundaryV1;
	outcome: "running" | "completed" | "cancelled" | "denied" | "error";
}
export interface ActivityAttributionV1 {
	kind: "attribution";
	contribution: ActivityIdV1;
	owner: ActivityIdV1;
	requestWork: ActivityIdV1;
	terminal: ActivityBoundaryV1;
	allocationOrdinal: string;
	previousContribution: ActivityIdV1 | null;
	ranges: readonly { start: ActivityBoundaryV1; end: ActivityBoundaryV1 }[];
	activePrefixStartNs: string;
	activePrefixEndNs: string;
	ticks100ms: string;
	frontierAfter: ActivityBoundaryV1;
	role: "producer" | "request-remainder";
	timingDegraded: boolean;
}
export type ActivityLossReasonV1 =
	| "absent"
	| "null-report"
	| "invalid"
	| "unsafe"
	| "serialization"
	| "raw-limit"
	| "record-limit"
	| "count-pressure"
	| "byte-pressure"
	| "unknown-association"
	| "unknown-transform"
	| "no-io"
	| "scope-lost"
	| "unsupported"
	| "write-error"
	| "poisoned";
export interface ActivityCounterV1 {
	value: number | null;
	presence: "reported" | "normalized-default" | "absent" | "invalid";
	source: "provider" | "adapter" | "runtime" | "producer-claim";
}
export type ActivityJsonV1 =
	| null
	| boolean
	| number
	| string
	| readonly ActivityJsonV1[]
	| { readonly [key: string]: ActivityJsonV1 };
export interface ActivityTierObservationV1 {
	profileId: string | null;
	provider: string | null;
	api: string | null;
	adapterVersion: string | null;
	field: string | null;
	source: "initiating-configuration" | "returned-field";
	presence: "present" | "absent" | "unknown" | "invalid" | "unsupported";
	value: string | null;
	reason: ActivityLossReasonV1 | null;
}
export interface ActivityTierProfileV1 {
	id: string;
	provider: string;
	api: string;
	adapterVersion: string;
	requestedField: string | null;
	returnedField: string | null;
	requestedValues: readonly string[];
	returnedValues: readonly string[];
}
export interface ActivityCoverageV1 {
	kind: "coverage";
	previousRecord: ActivityIdV1 | null;
	scope: { kind: "one"; scope: ActivityScopeV1; request: ActivityIdV1 | null } | { kind: "mixed" | "unknown" };
	recordsLost: number;
	recordsLostSaturated: boolean;
	rawOmitted: number;
	rawOmittedSaturated: boolean;
	associationLost: number;
	associationLostSaturated: boolean;
	terminalRejected: number;
	terminalRejectedSaturated: boolean;
	reasonBits: number;
}
export interface ActivityUsageV1 {
	kind: "usage";
	response: ActivityIdV1;
	revision: number;
	previousRecord: ActivityIdV1 | null;
	observation: "partial" | "terminal" | "late" | "retrieved";
	outcome: "running" | "completed" | "cancelled" | "error" | "stale" | "unknown";
	report: "absent" | "null" | "present" | "invalid";
	counters: {
		input: ActivityCounterV1;
		output: ActivityCounterV1;
		cacheRead: ActivityCounterV1;
		cacheWrite: ActivityCounterV1;
		cacheWrite1h: ActivityCounterV1;
		reasoning: ActivityCounterV1;
		totalTokens: ActivityCounterV1;
	};
	raw: {
		presence: "absent" | "present" | "omitted";
		permission: "adapter-approved" | "unknown" | "denied";
		permissionId: string | null;
		freshness: "current" | "stale" | "unknown";
		value: ActivityJsonV1 | null;
		reason: ActivityLossReasonV1 | null;
	};
	cost: {
		kind: "provided" | "catalog-estimate" | "unknown";
		usd: string | null;
		rate: {
			source: string;
			version: string;
			inputPerMillionUsd: string | null;
			outputPerMillionUsd: string | null;
			cacheReadPerMillionUsd: string | null;
			cacheWritePerMillionUsd: string | null;
		} | null;
	};
	route: {
		requestedModel: string | null;
		responseModel: string | null;
		api: string | null;
		provider: string | null;
		requestedTier: ActivityTierObservationV1 & { source: "initiating-configuration" };
		returnedTier: ActivityTierObservationV1 & { source: "returned-field" };
		tierClassification: {
			value: "flex" | "standard" | "priority" | "unknown";
			basis: "returned-tier";
			profileId: string;
			mappingVersion: string;
		} | null;
		payer: "unknown";
	};
	attempts: {
		assistantAttempt: number | null;
		transportAttempt: number | null;
		sdkAttempts: number | null;
		sdkRetryDelayMs: number | null;
	};
	coverage: "complete-for-observation" | "partial" | "unavailable";
	reasons: readonly ActivityLossReasonV1[];
}
export interface ActivityProjectionV1 {
	kind: "usage-projection";
	projection: "parent" | "batch" | "wait" | "nested" | "replay";
	aggregateOccurrence: ActivityIdV1;
	revision: number;
	previousRecord: ActivityIdV1 | null;
	observation: "partial" | "terminal" | "late" | "retrieved";
	leaves: readonly { invocation: ActivityIdV1; response: ActivityIdV1 }[];
	additive: false;
	aggregate?: {
		report: ActivityUsageV1["report"];
		counters?: ActivityUsageV1["counters"];
		cost?: ActivityUsageV1["cost"];
		raw?: ActivityUsageV1["raw"];
		provenance: "returned-runtime" | "returned-producer" | "known-leaf-sum" | "mixed" | "unknown";
		source: {
			kind: "runtime" | "producer-claim" | "core-derived" | "unknown";
			provider: string | null;
			api: string | null;
			adapterVersion: string | null;
			field: string | null;
			permissionId: string | null;
		};
		coverage: ActivityUsageV1["coverage"];
		reasons: readonly ActivityLossReasonV1[];
	};
	leafCoverage: "complete" | "partial" | "unknown";
	overlapCoverage: "known-disjoint" | "partial" | "unknown";
	billingCoverage: "unknown";
	coverage: "complete-for-projection" | "partial" | "unavailable";
}
export interface ActivityTerminalClaimV1 {
	kind: "terminal-claim";
	invocation: ActivityIdV1;
	content: ActivityIdV1 | null;
	elapsedMs: number | null;
}
export type ActivityPayloadV1 =
	| ActivityOriginV1
	| ActivityBindingV1
	| ActivityRegionsV1
	| ActivityWorkflowV1
	| ActivityClockV1
	| ActivityAttributionV1
	| ActivityUsageV1
	| ActivityProjectionV1
	| ActivityCoverageV1
	| ActivityTerminalClaimV1;
export interface ActivityAssociationV1 {
	operation: ActivityIdV1 | null;
	request: ActivityIdV1 | null;
	invocation: ActivityIdV1 | null;
	response: ActivityIdV1 | null;
	content: ActivityIdV1 | null;
	insertion: ActivityIdV1 | null;
	nativeLeaf: ActivityIdV1 | null;
	canonical: { entryId: string; partIndex: number | null } | null;
	proof: "validated" | "pending" | "unavailable";
}
export interface ActivityEnvelopeV1 {
	schema: "pi.activity-facts";
	version: 1;
	record: ActivityIdV1;
	scope: ActivityScopeV1;
	observedOrdinal: string;
	observedUnixMs: number | null;
	authority: "core-observed" | "core-validated" | "producer-claim";
	association: ActivityAssociationV1;
	payload: ActivityPayloadV1;
}
export interface ActivityCapabilitiesV1 {
	schema: "pi.activity-facts";
	versions: readonly [1];
	nonModel: true;
	publicationBinding: true;

	essentialAttribution: boolean;
	usageRevisions: boolean;
	aggregateEvidenceRevisions: boolean;
	tierObservations: boolean;
	tierProfiles: readonly ActivityTierProfileV1[];
	originalScopeSettlement: boolean;
	inputEnvelope: boolean;
	rawPermissions: readonly string[];
}
export type ActivityBindingStateV1 =
	| {
			readonly kind: "published";
			readonly entryId: string;
			readonly storage: "persisted" | "explicit-memory" | "setup-no-io";
			readonly parts: ActivityBindingV1["parts"];
	  }
	| { readonly kind: "unavailable"; readonly reason: ActivityLossReasonV1 }
	| { readonly kind: "failed"; readonly error: unknown };
export type ActivitySettlementV1 =
	| { readonly kind: "persisted"; readonly entryId: string }
	| { readonly kind: "memory"; readonly reason: "explicit-memory" }
	| { readonly kind: "dropped"; readonly reason: ActivityLossReasonV1 }
	| {
			readonly kind: "error";
			readonly reason: "write-error" | "poisoned" | "scope-lost";
			readonly writeState: "not-started" | "unknown";
			readonly error: unknown;
	  };
export interface ActivitySubmissionReceiptV1 {
	readonly record: ActivityIdV1 | null;
	readonly state: "pending" | "settled";
	readonly whenSettled: Promise<ActivitySettlementV1>;
	readonly binding: "pending" | ActivityBindingStateV1;
}
export interface ActivityFactPageV1 {
	readonly records: readonly ActivityEnvelopeV1[];
	readonly cursor: string | null;
	readonly coverage: "known-for-page" | "partial" | "unavailable";
}
export type ActivitySubmissionV1 =
	| { kind: "usage"; invocation: ActivityInvocationHandleV1; observation: ActivityUsageV1 }
	| { kind: "usage-projection"; aggregate: ActivityAggregateHandleV1; observation: ActivityProjectionV1 }
	| { kind: "input-regions"; insertion: ActivityInsertionHandleV1; observation: ActivityRegionsV1 }
	| { kind: "workflow"; content: ActivityContentHandleV1; observation: ActivityWorkflowV1 }
	| {
			kind: "terminal-claim";
			invocation: ActivityInvocationHandleV1;
			content: ActivityContentHandleV1 | null;
			elapsedMs: number | null;
	  };
export interface ActivityFactsV1 {
	readonly capabilities: ActivityCapabilitiesV1;
	submit(input: ActivitySubmissionV1): ActivitySubmissionReceiptV1;
	onInvocation(listener: (handle: ActivityInvocationHandleV1, origin: ActivityOriginV1) => void): () => void;
	onAggregate(
		listener: (handle: ActivityAggregateHandleV1, origin: ActivityOriginV1 & { originKind: "aggregate" }) => void,
	): () => void;
	onPublication(listener: (content: ActivityContentHandleV1, state: ActivityBindingStateV1) => void): () => void;
	readPage(options: { cursor?: string; limit?: number }): ActivityFactPageV1;
	lookupContent(entryId: string, partIndex: number): ActivityContentHandleV1 | undefined;
}

const CUSTOM_TYPE = "pi.activity-facts.v1";
const MAX_LISTENERS = 128;
const MAX_PAGE_RECORDS = 128;
const MAX_PAGE_BYTES = 1024 * 1024;
const MAX_PAGE_CURSOR_BYTES = 256;
const MAX_ESSENTIAL_RECORD_BYTES = 64 * 1024;
const MAX_COVERAGE_BYTES = 4 * 1024;
const MAX_PENDING_CANDIDATES = 128;
const MAX_PENDING_CANDIDATE_BYTES = 1024 * 1024;
// reasonBits index ActivityLossReasonV1 in declaration order.
const LOSS_BIT_COUNT_PRESSURE = 7;
const LOSS_BIT_BYTE_PRESSURE = 8;
const services = new WeakMap<AgentSession, ActivityFactsService>();
const servicesByManager = new WeakMap<SessionManager, ActivityFactsService>();
const noSubscription = () => {};

interface ActivityInvocationSnapshot {
	manager: WeakRef<SessionManager>;
	service: WeakRef<ActivityFactsService>;
	generation: number;
	sessionId: string;
	sessionFile: string | undefined;
	branchTailId: string | null;
	scope: ActivityScopeV1;
}
interface ActivityRetainedResult {
	readonly scope: ActivityScopeV1;
	readonly request: string;
	readonly invocation: string;
	readonly canonicalEntryId: string;
	readonly activityEntryIds: readonly string[];
}
interface ActivityInvocationAttempt {
	snapshot: ActivityInvocationSnapshot;
	operation: string;
	request: string;
	invocation: string;
	response: string;
	observedUnixMs: number | null;
	authorized: boolean;
	candidateState: "pending" | "staging" | "retained" | "unavailable";
	originReady: boolean;
	originRecord: string | undefined;
	originOrdinal: string | undefined;
	originObservedUnixMs: number | null | undefined;
	retainedResult: ActivityRetainedResult | undefined;
}
interface ActivityCheckpointCandidate {
	readonly attempt: ActivityInvocationAttempt;
	readonly origin: ActivityEnvelopeV1;
	readonly binding: ActivityEnvelopeV1;
	readonly sourceMessage: AssistantMessage;
	readonly message: AssistantMessage;
	readonly canonicalEntryId: string;
	settled: boolean;
}
interface OutstandingActivityLease {
	attempt: ActivityInvocationAttempt;
	manager: SessionManager;
}
type ActivityListener =
	| ((handle: ActivityInvocationHandleV1, origin: ActivityOriginV1) => void)
	| ((handle: ActivityAggregateHandleV1, origin: ActivityOriginV1 & { originKind: "aggregate" }) => void)
	| ((content: ActivityContentHandleV1, state: ActivityBindingStateV1) => void);
interface ListenerRegistration {
	active: boolean;
	generation: number;
	kind: "invocation" | "aggregate" | "publication";
	listener: ActivityListener;
}
interface PendingPublication {
	snapshot: ActivityInvocationSnapshot;
}

function deepFreeze<T>(value: T): T {
	if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
	Object.freeze(value);
	for (const child of Object.values(value)) deepFreeze(child);
	return value;
}
function ownDataProperty(value: unknown, key: string): unknown {
	if (typeof value !== "object" || value === null) return undefined;
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	return descriptor && "value" in descriptor ? descriptor.value : undefined;
}
function ownObjectDataProperty(value: unknown, key: string): object | undefined {
	const property = ownDataProperty(value, key);
	return typeof property === "object" && property !== null ? property : undefined;
}
function isUuid(value: unknown): value is string {
	return (
		typeof value === "string" &&
		/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
	);
}
function partType(
	part: AssistantMessage["content"][number],
): ActivityBindingV1["parts"][number]["partType"] | undefined {
	if (typeof part !== "object" || part === null || !("type" in part)) return undefined;
	switch (part.type) {
		case "text":
		case "thinking":
			return part.type;
		case "toolCall":
			return "toolCall";
		default:
			return undefined;
	}
}
function parseEnvelope(entry: SessionEntry): ActivityEnvelopeV1 | undefined {
	if (
		entry.type !== "custom" ||
		entry.customType !== CUSTOM_TYPE ||
		typeof entry.data !== "object" ||
		entry.data === null
	)
		return undefined;
	const value = entry.data as Partial<ActivityEnvelopeV1>;
	if (
		value.schema !== "pi.activity-facts" ||
		value.version !== 1 ||
		!isUuid(value.record) ||
		!isUuid(value.scope?.session) ||
		!isUuid(value.scope?.managerGeneration) ||
		!isUuid(value.scope?.branch) ||
		typeof value.payload?.kind !== "string"
	)
		return undefined;
	return value as ActivityEnvelopeV1;
}
function createCapabilities(): ActivityCapabilitiesV1 {
	return Object.freeze({
		schema: "pi.activity-facts",
		versions: Object.freeze([1] as const),
		nonModel: true,
		publicationBinding: true,
		essentialAttribution: false,
		usageRevisions: false,
		aggregateEvidenceRevisions: false,
		tierObservations: false,
		tierProfiles: Object.freeze([] as ActivityTierProfileV1[]),
		originalScopeSettlement: false,
		inputEnvelope: false,
		rawPermissions: Object.freeze([] as string[]),
	});
}
function droppedReceipt(reason: ActivityLossReasonV1): ActivitySubmissionReceiptV1 {
	const settlement: ActivitySettlementV1 = Object.freeze({ kind: "dropped", reason });
	const whenSettled = Promise.resolve(settlement);
	return Object.freeze({
		record: null,
		state: "settled",
		whenSettled,
		binding: Object.freeze({ kind: "unavailable", reason }),
	});
}

/**
 * A memoized view of the active session branch. The activity service reaches for the branch on
 * every render (`readPage`, `lookupContent`) and every appended event, and
 * `SessionManager.getBranch()` walks leaf→root and allocates a fresh array each call, so on a
 * long session that walk dominated the profile. The index answers those reads without walking.
 */
interface ActivityBranchIndex {
	/** The active branch (root-first) exactly as `getBranch()` returns it. Read-only. */
	readonly branch: SessionEntry[];
	/** Every branch entry keyed by id, so id lookups stop scanning the branch. */
	readonly byId: Map<string, SessionEntry>;
	/** Branch entries whose `data` this service owns and parses as activity envelopes, in order. */
	readonly ownedEnvelopes: Extract<SessionEntry, { type: "custom" }>[];
	/** True when a `CUSTOM_TYPE` branch entry does not parse as an owned envelope. */
	readonly hasUnrecognizedFacts: boolean;
	/** Owned binding payloads keyed by the canonical entry id they bind, in branch order. */
	readonly bindingsByEntryId: Map<string, ActivityBindingV1[]>;
}

class ActivityFactsService {
	readonly capabilities = createCapabilities();
	readonly facade: ActivityFactsV1;
	private active = true;
	private generationNumber: number;
	private managerGeneration = randomUUID();
	private branchGeneration = randomUUID();
	private ordinal = 0n;
	private ownedEnvelopes = new WeakSet<object>();
	private snapshots = new WeakSet<object>();
	private attempts = new WeakSet<object>();
	private acceptedAttempts = new WeakSet<object>();
	private observedStreams = new WeakSet<object>();
	private invocationHandles = new WeakMap<object, string>();
	private aggregateHandles = new WeakMap<object, string>();
	private insertionHandles = new WeakMap<object, string>();
	private contentHandles = new WeakMap<object, string>();
	private registrations = new Set<ListenerRegistration>();
	private outstandingLeases = new Set<OutstandingActivityLease>();
	private invocationByMessage = new WeakMap<AssistantMessage, ActivityInvocationAttempt>();
	private pendingPublications = new WeakMap<AssistantMessage, PendingPublication>();
	private coveragePreviousRecord: string | null = null;
	private coverageDirty = false;
	private coverageScope: ActivityCoverageV1["scope"] = { kind: "unknown" };
	private coverageRecordsLost = 0;
	private coverageAssociationLost = 0;
	private coverageRawOmitted = 0;
	private coverageTerminalRejected = 0;
	private coverageReasonBits = 0;
	private pendingCandidates = new Map<ActivityInvocationAttempt, number>();
	private pendingCandidateBytes = 0;
	private candidateLimits = { count: MAX_PENDING_CANDIDATES, bytes: MAX_PENDING_CANDIDATE_BYTES };
	private lossVersion = 0;
	private unregisterAppendSource: (() => void) | undefined;
	private readonly manager: SessionManager;
	/**
	 * Branch index memo. The key is (leafId, entryCount, sessionId, managerGeneration): the session
	 * is append-only and published entries are immutable, so the branch can only change through one
	 * of these, and each moves a key component. A matching key serves the cached view with no walk;
	 * any mismatch rebuilds the index once.
	 *
	 * Invalidation points:
	 *  - append: `publishEntries` grows `getEntryCount()` (the append source registered in the
	 *    constructor below stages drafts, but the branch only changes once the entry publishes);
	 *    the append completion can also mark an envelope owned, which drops the memo directly.
	 *  - leaf move: `branch()` / `resetLeaf()` / `branchWithSummary` change `getLeafId()`;
	 *  - telemetry generation: `refreshGeneration()` rotates `this.managerGeneration`;
	 *  - session swap: `branchToNewSession()` rebuilds the index under a new `getSessionId()`.
	 */
	private branchIndexMemo:
		| {
				leafId: string | null;
				entryCount: number;
				sessionId: string;
				managerGeneration: string;
				index: ActivityBranchIndex;
		  }
		| undefined;

	constructor(manager: SessionManager) {
		this.manager = manager;
		this.generationNumber = manager.getCoreTelemetryGeneration();
		// Append source: every published activity draft lands alongside the appended entry, growing
		// `getEntryCount()` and so invalidating the branch index memo (see `branchIndexMemo`).
		this.unregisterAppendSource = registerCoreActivityAppendSource(manager, {
			stage: (entry, source) => this.stage(entry, source),
		});
		const capabilities = this.capabilities;
		const facade: ActivityFactsV1 = {
			capabilities,
			submit: (input: ActivitySubmissionV1) => this.submit(input),
			onInvocation: (listener: (handle: ActivityInvocationHandleV1, origin: ActivityOriginV1) => void) =>
				this.onInvocation(listener),
			onAggregate: (
				listener: (
					handle: ActivityAggregateHandleV1,
					origin: ActivityOriginV1 & { originKind: "aggregate" },
				) => void,
			) => this.onAggregate(listener),
			onPublication: (listener: (content: ActivityContentHandleV1, state: ActivityBindingStateV1) => void) =>
				this.onPublication(listener),
			readPage: (options: { cursor?: string; limit?: number }) => this.readPage(options),
			lookupContent: (entryId: string, partIndex: number) => this.lookupContent(entryId, partIndex),
		};
		this.facade = Object.freeze(facade);
	}

	/**
	 * Read the branch index, rebuilding it only when the (leafId, entryCount, sessionId,
	 * managerGeneration) key moves. See `branchIndexMemo` for the invalidation points.
	 */
	private branchIndex(): ActivityBranchIndex {
		const leafId = this.manager.getLeafId();
		const entryCount = this.manager.getEntryCount();
		const sessionId = this.manager.getSessionId();
		const cached = this.branchIndexMemo;
		if (
			cached &&
			cached.leafId === leafId &&
			cached.entryCount === entryCount &&
			cached.sessionId === sessionId &&
			cached.managerGeneration === this.managerGeneration
		)
			return cached.index;

		const branch = this.manager.getBranch();
		const byId = new Map<string, SessionEntry>();
		const ownedEnvelopes: Extract<SessionEntry, { type: "custom" }>[] = [];
		const bindingsByEntryId = new Map<string, ActivityBindingV1[]>();
		let hasUnrecognizedFacts = false;
		for (const entry of branch) {
			byId.set(entry.id, entry);
			if (entry.type !== "custom" || entry.customType !== CUSTOM_TYPE) continue;
			const envelope = this.parseOwnedEnvelope(entry);
			if (!envelope) {
				hasUnrecognizedFacts = true;
				continue;
			}
			ownedEnvelopes.push(entry);
			if (envelope.payload.kind !== "binding") continue;
			const binding = envelope.payload;
			const bound = bindingsByEntryId.get(binding.entryId);
			if (bound) bound.push(binding);
			else bindingsByEntryId.set(binding.entryId, [binding]);
		}
		const index: ActivityBranchIndex = { branch, byId, ownedEnvelopes, hasUnrecognizedFacts, bindingsByEntryId };
		this.branchIndexMemo = { leafId, entryCount, sessionId, managerGeneration: this.managerGeneration, index };
		return index;
	}

	captureInvocationSnapshot(): ActivityInvocationSnapshot | undefined {
		if (!this.active) return undefined;
		const branch = this.branchIndex().branch;
		const snapshot: ActivityInvocationSnapshot = Object.freeze({
			manager: new WeakRef(this.manager),
			service: new WeakRef(this),
			generation: this.manager.getCoreTelemetryGeneration(),
			sessionId: this.manager.getSessionId(),
			sessionFile: this.manager.getSessionFile(),
			branchTailId: branch.at(-1)?.id ?? null,
			scope: this.currentScope(),
		});
		this.snapshots.add(snapshot);
		return snapshot;
	}

	beginInvocation(snapshot: unknown): ActivityInvocationAttempt | undefined {
		if (!this.isSnapshotOwned(snapshot)) return undefined;
		const authorized = this.isOriginalDestinationValid(snapshot);
		const observedUnixMs = authorized ? Date.now() : Number.NaN;
		const attempt: ActivityInvocationAttempt = Object.seal({
			snapshot,
			operation: randomUUID(),
			request: randomUUID(),
			invocation: randomUUID(),
			response: randomUUID(),
			observedUnixMs: Number.isSafeInteger(observedUnixMs) ? observedUnixMs : null,
			authorized,
			candidateState: "pending",
			originReady: false,
			originRecord: randomUUID(),
			originOrdinal: String(++this.ordinal),
			originObservedUnixMs: Number.isSafeInteger(observedUnixMs) ? observedUnixMs : null,
			retainedResult: undefined,
		});
		this.attempts.add(attempt);
		return attempt;
	}

	attachInvocationStream(snapshot: unknown, invocation: unknown, stream: object): void {
		if (
			!this.isSnapshot(snapshot) ||
			!this.isAttempt(invocation, snapshot) ||
			!invocation.authorized ||
			this.observedStreams.has(stream)
		)
			return;
		this.observedStreams.add(stream);
		const completion = getStreamBodyCompletion(stream);
		if (completion.state === "pending") {
			const serviceRef = new WeakRef(this);
			void completion.ready.then((ready) => {
				try {
					serviceRef.deref()?.acceptInvocationCompletion(snapshot, invocation, ready);
				} catch {
					/* observation is non-authoritative */
				}
			});
		} else this.acceptInvocationCompletion(snapshot, invocation, completion);
	}

	completeInvocation(snapshot: unknown, invocation: unknown, message: AssistantMessage): void {
		if (!this.isSnapshotOwned(snapshot) || !this.isAttempt(invocation, snapshot)) return;
		this.invocationByMessage.set(message, invocation);
		if (!this.isOriginalDestinationValid(snapshot)) {
			this.rejectCandidate(invocation, 12, false);
			return;
		}
	}

	failInvocation(snapshot: unknown, invocation: unknown): void {
		if (!this.isSnapshotOwned(snapshot) || !this.isAttempt(invocation, snapshot)) return;
		this.rejectCandidate(invocation, 12);
	}

	private isSnapshotOwned(value: unknown): value is ActivityInvocationSnapshot {
		return typeof value === "object" && value !== null && this.snapshots.has(value);
	}
	private isSnapshot(value: unknown): value is ActivityInvocationSnapshot {
		return this.isSnapshotOwned(value) && this.isOriginalDestinationValid(value);
	}
	private isAttempt(value: unknown, snapshot: ActivityInvocationSnapshot): value is ActivityInvocationAttempt {
		return (
			typeof value === "object" &&
			value !== null &&
			this.attempts.has(value) &&
			(value as ActivityInvocationAttempt).snapshot === snapshot
		);
	}
	private isOriginalDestinationValid(snapshot: ActivityInvocationSnapshot): boolean {
		if (!this.active || snapshot.manager.deref() !== this.manager) return false;
		if (
			snapshot.generation !== this.manager.getCoreTelemetryGeneration() ||
			snapshot.sessionId !== this.manager.getSessionId() ||
			snapshot.sessionFile !== this.manager.getSessionFile()
		)
			return false;
		const index = this.branchIndex();
		return snapshot.branchTailId === null ? index.branch.length === 0 : index.byId.has(snapshot.branchTailId);
	}

	private acceptInvocationCompletion(
		snapshot: ActivityInvocationSnapshot,
		attempt: ActivityInvocationAttempt,
		completion: ResolvedStreamBodyAssociation,
	): void {
		if (completion.state !== "registered" || !this.isOriginalDestinationValid(snapshot)) return;
		const lease: OutstandingActivityLease = { attempt, manager: this.manager };
		this.outstandingLeases.add(lease);
		this.acceptedAttempts.add(attempt);
		this.captureInvocationOrigin(attempt);
		const handle: ActivityInvocationHandleV1 = Object.freeze({ id: attempt.invocation });
		this.invocationHandles.set(handle, attempt.invocation);
		const origin: ActivityOriginV1 = Object.freeze({
			kind: "origin",
			originKind: "invocation",
			id: attempt.invocation,
			parent: attempt.operation,
			purpose: "main",
			relation: "primary",
		});
		const generation = this.generationNumber;
		queueMicrotask(() => {
			if (!this.isOriginalDestinationValid(snapshot) || generation !== this.generationNumber) return;
			for (const registration of this.registrations) {
				if (!registration.active || registration.kind !== "invocation" || registration.generation !== generation)
					continue;
				try {
					(registration.listener as (handle: ActivityInvocationHandleV1, origin: ActivityOriginV1) => void)(
						handle,
						origin,
					);
				} catch {
					this.writeObserverDiagnostic("Activity facts invocation listener failed");
				}
			}
		});
		void completion.settled.then(
			() => {
				this.outstandingLeases.delete(lease);
			},
			() => {},
		);
	}

	private captureInvocationOrigin(attempt: ActivityInvocationAttempt): void {
		if (!this.isOriginalDestinationValid(attempt.snapshot) || attempt.candidateState !== "pending") return;
		attempt.originReady = true;
		const envelope = this.invocationOriginEnvelope(attempt);
		const size = envelope === undefined ? 0 : Buffer.byteLength(JSON.stringify(envelope));
		if (this.pendingCandidates.size + 1 > this.candidateLimits.count) {
			this.rejectCandidate(attempt, LOSS_BIT_COUNT_PRESSURE);
			return;
		}
		if (this.pendingCandidateBytes + size > this.candidateLimits.bytes) {
			this.rejectCandidate(attempt, LOSS_BIT_BYTE_PRESSURE);
			return;
		}
		this.pendingCandidates.set(attempt, size);
		this.pendingCandidateBytes += size;
	}

	private releasePendingCandidate(attempt: ActivityInvocationAttempt): void {
		const size = this.pendingCandidates.get(attempt);
		if (size === undefined) return;
		this.pendingCandidates.delete(attempt);
		this.pendingCandidateBytes -= size;
	}

	private clearPendingCandidates(): void {
		this.pendingCandidates.clear();
		this.pendingCandidateBytes = 0;
	}

	setCandidateLimits(limits: { count?: number; bytes?: number }): void {
		this.candidateLimits = {
			count: limits.count ?? this.candidateLimits.count,
			bytes: limits.bytes ?? this.candidateLimits.bytes,
		};
	}

	inspect() {
		return Object.freeze({
			pendingCandidates: this.pendingCandidates.size,
			pendingCandidateBytes: this.pendingCandidateBytes,
			outstandingLeases: this.outstandingLeases.size,
			recordsLost: this.coverageRecordsLost,
			reasonBits: this.coverageReasonBits,
		});
	}

	private invocationOriginEnvelope(attempt: ActivityInvocationAttempt): ActivityEnvelopeV1 | undefined {
		if (
			!attempt.originReady ||
			attempt.originRecord === undefined ||
			attempt.originOrdinal === undefined ||
			attempt.originObservedUnixMs === undefined
		)
			return undefined;
		return deepFreeze({
			schema: "pi.activity-facts",
			version: 1,
			record: attempt.originRecord,
			scope: attempt.snapshot.scope,
			observedOrdinal: attempt.originOrdinal,
			observedUnixMs: attempt.originObservedUnixMs,
			authority: "core-observed",
			association: {
				operation: attempt.operation,
				request: attempt.request,
				invocation: attempt.invocation,
				response: attempt.response,
				content: null,
				insertion: null,
				nativeLeaf: null,
				canonical: null,
				proof: "pending",
			},
			payload: {
				kind: "origin",
				originKind: "invocation",
				id: attempt.invocation,
				parent: attempt.operation,
				purpose: "main",
				relation: "primary",
			},
		});
	}

	private createEnvelope(
		scope: ActivityScopeV1,
		association: ActivityEnvelopeV1["association"],
		payload: ActivityPayloadV1,
	): ActivityEnvelopeV1 {
		return deepFreeze({
			schema: "pi.activity-facts",
			version: 1,
			record: randomUUID(),
			scope,
			observedOrdinal: String(++this.ordinal),
			observedUnixMs: Number.isSafeInteger(Date.now()) ? Date.now() : null,
			authority: "core-observed",
			association,
			payload,
		});
	}

	private rejectCandidate(attempt: ActivityInvocationAttempt, reasonBit: number, recordLoss = true): void {
		this.releasePendingCandidate(attempt);
		if (attempt.candidateState !== "pending" && attempt.candidateState !== "staging") return;
		attempt.candidateState = "unavailable";
		attempt.originReady = false;
		attempt.originRecord = undefined;
		attempt.originOrdinal = undefined;
		attempt.originObservedUnixMs = undefined;
		attempt.retainedResult = undefined;
		if (recordLoss) this.noteCoverageLoss(attempt.snapshot.scope, attempt.request, reasonBit);
	}

	private noteCoverageLoss(scope: ActivityScopeV1, request: string, reasonBit: number): void {
		this.coverageRecordsLost = Math.min(Number.MAX_SAFE_INTEGER, this.coverageRecordsLost + 1);
		this.coverageReasonBits |= 1 << reasonBit;
		if (this.coverageScope.kind === "unknown") this.coverageScope = { kind: "one", scope, request };
		else if (
			this.coverageScope.kind === "one" &&
			(this.coverageScope.scope.session !== scope.session ||
				this.coverageScope.scope.managerGeneration !== scope.managerGeneration ||
				this.coverageScope.scope.branch !== scope.branch ||
				this.coverageScope.request !== request)
		)
			this.coverageScope = { kind: "mixed" };
		this.coverageDirty = true;
		this.lossVersion++;
	}

	private coverageSnapshot(): ActivityEnvelopeV1 | undefined {
		if (!this.coverageDirty) return undefined;
		const envelope = this.createEnvelope(
			this.currentScope(),
			{
				operation: null,
				request: null,
				invocation: null,
				response: null,
				content: null,
				insertion: null,
				nativeLeaf: null,
				canonical: null,
				proof: "unavailable",
			},
			{
				kind: "coverage",
				previousRecord: this.coveragePreviousRecord,
				scope: this.coverageScope,
				recordsLost: this.coverageRecordsLost,
				recordsLostSaturated: this.coverageRecordsLost === Number.MAX_SAFE_INTEGER,
				rawOmitted: this.coverageRawOmitted,
				rawOmittedSaturated: this.coverageRawOmitted === Number.MAX_SAFE_INTEGER,
				associationLost: this.coverageAssociationLost,
				associationLostSaturated: this.coverageAssociationLost === Number.MAX_SAFE_INTEGER,
				terminalRejected: this.coverageTerminalRejected,
				terminalRejectedSaturated: this.coverageTerminalRejected === Number.MAX_SAFE_INTEGER,
				reasonBits: this.coverageReasonBits,
			},
		);
		if (Buffer.byteLength(JSON.stringify(envelope)) + 512 > MAX_COVERAGE_BYTES) return undefined;
		return envelope;
	}

	private stage(entry: SessionEntry, source: SessionEntry): readonly CoreActivityAppendDraft[] {
		this.refreshGeneration();
		if (
			entry.type !== "message" ||
			entry.message.role !== "assistant" ||
			source.type !== "message" ||
			source.message.role !== "assistant"
		)
			return [];

		// Invocation state belongs to the live response; publication proof belongs to the saved copy.
		const publication = this.pendingPublications.get(source.message);
		this.pendingPublications.delete(source.message);
		const capturedInvocation = this.invocationByMessage.get(source.message);
		if (!publication || !this.active || !this.isOriginalDestinationValid(publication.snapshot)) {
			if (capturedInvocation) this.rejectCandidate(capturedInvocation, 12);
			return [];
		}

		if (capturedInvocation && !this.isOriginalDestinationValid(capturedInvocation.snapshot)) {
			this.rejectCandidate(capturedInvocation, 12, false);
			return [];
		}

		const parts = entry.message.content.flatMap((part, partIndex) => {
			const type = partType(part);
			return type ? [{ content: randomUUID(), partIndex, partType: type }] : [];
		});
		if (parts.length === 0 || parts.length !== entry.message.content.length || parts.length > 256) {
			if (capturedInvocation) this.rejectCandidate(capturedInvocation, 12);
			return this.stageCoverage();
		}

		const invocation =
			capturedInvocation && this.acceptedAttempts.has(capturedInvocation) ? capturedInvocation : undefined;
		const associationScope = invocation?.snapshot.scope ?? publication.snapshot.scope;
		const binding = this.createEnvelope(
			associationScope,
			{
				operation: invocation?.operation ?? null,
				request: invocation?.request ?? null,
				invocation: invocation?.invocation ?? null,
				response: invocation?.response ?? null,
				content: null,
				insertion: null,
				nativeLeaf: null,
				canonical: { entryId: entry.id, partIndex: null },
				proof: "pending",
			},
			{ kind: "binding", occurrence: randomUUID(), entryId: entry.id, parts },
		);
		if (Buffer.byteLength(JSON.stringify(binding)) + 512 > MAX_ESSENTIAL_RECORD_BYTES) {
			if (capturedInvocation) this.rejectCandidate(capturedInvocation, 5);
			return this.stageCoverage();
		}

		const drafts: CoreActivityAppendDraft[] = [];
		let origin = invocation?.candidateState === "pending" ? this.invocationOriginEnvelope(invocation) : undefined;
		if (origin && invocation && Buffer.byteLength(JSON.stringify(origin)) + 512 > MAX_ESSENTIAL_RECORD_BYTES) {
			this.rejectCandidate(invocation, 5);
			origin = undefined;
		}
		if (origin && invocation) {
			invocation.candidateState = "staging";
			this.releasePendingCandidate(invocation);
			const candidate: ActivityCheckpointCandidate = {
				attempt: invocation,
				origin,
				binding,
				sourceMessage: source.message,
				message: entry.message,
				canonicalEntryId: entry.id,
				settled: false,
			};
			drafts.push(this.makeCheckpointDraft(origin, candidate, false));
			drafts.push(this.makeCheckpointDraft(binding, candidate, true, publication.snapshot));
		} else drafts.push(this.makeBindingDraft(binding, publication.snapshot, entry.message));

		drafts.push(...this.stageCoverage());
		return drafts;
	}

	private stageCoverage(): readonly CoreActivityAppendDraft[] {
		const coverage = this.coverageSnapshot();
		if (!coverage) return [];
		const lossVersion = this.lossVersion;
		return [
			{
				customType: CUSTOM_TYPE,
				data: coverage,
				complete: (result, storedEntry) => {
					const owned = this.completeOwnedEnvelope(coverage, storedEntry);
					if (owned && (result === "persisted" || result === "memory")) {
						this.coveragePreviousRecord = coverage.record;
						if (this.lossVersion === lossVersion) this.coverageDirty = false;
					} else this.coverageDirty = true;
				},
			},
		];
	}

	private makeCheckpointDraft(
		envelope: ActivityEnvelopeV1,
		candidate: ActivityCheckpointCandidate,
		isBinding: boolean,
		publicationSnapshot?: ActivityInvocationSnapshot,
	): CoreActivityAppendDraft {
		return {
			customType: CUSTOM_TYPE,
			data: envelope,
			complete: (result, entry, error) => {
				this.completeOwnedEnvelope(envelope, entry);
				this.completeCheckpointCandidate(candidate, envelope, result, entry);
				if (isBinding && envelope.payload.kind === "binding" && publicationSnapshot)
					this.notifyPublication(
						envelope.payload,
						publicationSnapshot,
						candidate.message,
						envelope,
						result,
						entry,
						error,
					);
			},
		};
	}

	private makeBindingDraft(
		envelope: ActivityEnvelopeV1,
		snapshot: ActivityInvocationSnapshot,
		message: AssistantMessage,
	): CoreActivityAppendDraft {
		return {
			customType: CUSTOM_TYPE,
			data: envelope,
			complete: (result, entry, error) => {
				this.completeOwnedEnvelope(envelope, entry);
				if (envelope.payload.kind === "binding")
					this.notifyPublication(envelope.payload, snapshot, message, envelope, result, entry, error);
			},
		};
	}

	private completeCheckpointCandidate(
		candidate: ActivityCheckpointCandidate,
		envelope: ActivityEnvelopeV1,
		result: CoreActivityAppendResult,
		storedEntry: SessionEntry | undefined,
	): void {
		const attempt = candidate.attempt;
		if (candidate.settled || attempt.candidateState !== "staging") return;
		if (result !== "persisted" || !this.verifyRetainedCheckpoint(candidate, envelope, storedEntry)) {
			candidate.settled = true;
			this.rejectCandidate(attempt, result === "error" ? 13 : 12);
			return;
		}
		const originEntry = this.findPublishedEnvelopeEntry(candidate.origin);
		const bindingEntry = this.findPublishedEnvelopeEntry(candidate.binding);
		if (!originEntry || !bindingEntry) {
			candidate.settled = true;
			this.rejectCandidate(attempt, 12);
			return;
		}
		candidate.settled = true;
		attempt.candidateState = "retained";
		attempt.originReady = false;
		attempt.originRecord = undefined;
		attempt.originOrdinal = undefined;
		attempt.originObservedUnixMs = undefined;
		attempt.retainedResult = deepFreeze({
			scope: attempt.snapshot.scope,
			request: attempt.request,
			invocation: attempt.invocation,
			canonicalEntryId: candidate.canonicalEntryId,
			activityEntryIds: [originEntry.id, bindingEntry.id],
		});
	}

	private verifyRetainedCheckpoint(
		candidate: ActivityCheckpointCandidate,
		completedEnvelope: ActivityEnvelopeV1,
		storedEntry: SessionEntry | undefined,
	): boolean {
		const { attempt, origin, binding, sourceMessage, message, canonicalEntryId } = candidate;
		if (
			(completedEnvelope !== origin && completedEnvelope !== binding) ||
			storedEntry?.type !== "custom" ||
			storedEntry.data !== completedEnvelope ||
			!this.manager.isPersisted() ||
			attempt.candidateState !== "staging" ||
			this.invocationByMessage.get(sourceMessage) !== attempt ||
			!this.isOriginalDestinationValid(attempt.snapshot)
		)
			return false;
		const branch = this.branchIndex().branch;
		const originEntry = branch.find((entry) => entry.type === "custom" && entry.data === origin);
		const bindingEntry = branch.find((entry) => entry.type === "custom" && entry.data === binding);
		const canonicalIndex = branch.findIndex(
			(entry) => entry.type === "message" && entry.id === canonicalEntryId && entry.message === message,
		);
		const originIndex = originEntry ? branch.indexOf(originEntry) : -1;
		const bindingIndex = bindingEntry ? branch.indexOf(bindingEntry) : -1;
		if (
			!originEntry ||
			!bindingEntry ||
			canonicalIndex < 0 ||
			originIndex < 0 ||
			bindingIndex < 0 ||
			!(originIndex < bindingIndex && bindingIndex < canonicalIndex) ||
			originEntry.id === bindingEntry.id ||
			origin.scope.session !== attempt.snapshot.scope.session ||
			origin.scope.managerGeneration !== attempt.snapshot.scope.managerGeneration ||
			origin.scope.branch !== attempt.snapshot.scope.branch ||
			binding.scope.session !== attempt.snapshot.scope.session ||
			binding.scope.managerGeneration !== attempt.snapshot.scope.managerGeneration ||
			binding.scope.branch !== attempt.snapshot.scope.branch ||
			origin.association.invocation !== attempt.invocation ||
			binding.association.invocation !== attempt.invocation ||
			binding.association.canonical?.entryId !== canonicalEntryId ||
			binding.payload.kind !== "binding" ||
			binding.payload.entryId !== canonicalEntryId
		)
			return false;
		const canonical = branch[canonicalIndex];
		if (canonical?.type !== "message" || canonical.message.role !== "assistant") return false;
		const canonicalMessage = canonical.message as AssistantMessage;
		return (
			binding.payload.parts.length === canonicalMessage.content.length &&
			binding.payload.parts.every(
				(part, partIndex) =>
					part.partIndex === partIndex && partType(canonicalMessage.content[partIndex]!) === part.partType,
			)
		);
	}

	private findPublishedEnvelopeEntry(
		envelope: ActivityEnvelopeV1,
	): Extract<SessionEntry, { type: "custom" }> | undefined {
		return this.branchIndex().branch.find(
			(entry): entry is Extract<SessionEntry, { type: "custom" }> =>
				entry.type === "custom" && entry.data === envelope,
		);
	}

	private verifyPublishedBinding(
		payload: ActivityBindingV1,
		snapshot: ActivityInvocationSnapshot,
		message: AssistantMessage,
		envelope: ActivityEnvelopeV1,
		storedEntry: SessionEntry | undefined,
	): boolean {
		if (
			!this.active ||
			!this.isOriginalDestinationValid(snapshot) ||
			storedEntry?.type !== "custom" ||
			storedEntry.data !== envelope ||
			envelope.payload !== payload ||
			payload.entryId !== envelope.association.canonical?.entryId
		)
			return false;
		const branch = this.branchIndex().branch;
		const activityIndex = branch.findIndex((entry) => entry.type === "custom" && entry.data === envelope);
		const canonicalIndex = branch.findIndex(
			(entry) => entry.type === "message" && entry.id === payload.entryId && entry.message === message,
		);
		if (activityIndex < 0 || canonicalIndex <= activityIndex) return false;
		const canonical = branch[canonicalIndex];
		if (canonical?.type !== "message" || canonical.message.role !== "assistant") return false;
		const canonicalMessage = canonical.message as AssistantMessage;
		return (
			payload.parts.length === canonicalMessage.content.length &&
			payload.parts.every(
				(part, partIndex) =>
					part.partIndex === partIndex && partType(canonicalMessage.content[partIndex]!) === part.partType,
			)
		);
	}

	private completeOwnedEnvelope(envelope: ActivityEnvelopeV1, entry: SessionEntry | undefined): boolean {
		if (
			!entry ||
			entry.type !== "custom" ||
			entry.data !== envelope ||
			this.branchIndex().byId.get(entry.id) !== entry
		)
			return false;
		this.ownedEnvelopes.add(envelope);
		// Ownership changes how the branch parses without moving the (leafId, entryCount) key, and
		// this runs from the append completion after the entry published. Drop the memo so the next
		// read rebuilds the owned list with this envelope included.
		this.branchIndexMemo = undefined;
		return true;
	}

	private notifyPublication(
		payload: ActivityBindingV1,
		snapshot: ActivityInvocationSnapshot,
		message: AssistantMessage,
		envelope: ActivityEnvelopeV1,
		result: CoreActivityAppendResult,
		envelopeEntry: SessionEntry | undefined,
		error?: unknown,
	): void {
		let state: ActivityBindingStateV1;
		if (result === "error") state = Object.freeze({ kind: "failed", error });
		else if (
			(result === "persisted" || result === "memory") &&
			this.verifyPublishedBinding(payload, snapshot, message, envelope, envelopeEntry)
		) {
			state = deepFreeze({
				kind: "published",
				entryId: payload.entryId,
				storage: result === "persisted" ? "persisted" : "explicit-memory",
				parts: payload.parts,
			});
		} else
			state = Object.freeze({ kind: "unavailable", reason: result === "unverified" ? "unsupported" : "scope-lost" });
		for (const part of payload.parts) {
			const handle: ActivityContentHandleV1 = Object.freeze({ id: part.content });
			this.contentHandles.set(handle, part.content);
			this.notifyListeners("publication", handle, state);
		}
	}

	private notifyListeners(kind: ListenerRegistration["kind"], ...args: unknown[]): void {
		for (const registration of this.registrations) {
			if (!registration.active || registration.kind !== kind || registration.generation !== this.generationNumber)
				continue;
			try {
				if (kind === "invocation")
					(registration.listener as (handle: ActivityInvocationHandleV1, origin: ActivityOriginV1) => void)(
						args[0] as ActivityInvocationHandleV1,
						args[1] as ActivityOriginV1,
					);
				else if (kind === "publication")
					(registration.listener as (content: ActivityContentHandleV1, state: ActivityBindingStateV1) => void)(
						args[0] as ActivityContentHandleV1,
						args[1] as ActivityBindingStateV1,
					);
			} catch {
				this.writeObserverDiagnostic("Activity facts listener failed");
			}
		}
	}

	private writeObserverDiagnostic(message: string): void {
		try {
			process.stderr.write(`${message}\n`);
		} catch {
			/* preserve request outcomes */
		}
	}

	isActive(): boolean {
		return this.active;
	}
	invalidate(): void {
		this.active = false;
		for (const registration of this.registrations) registration.active = false;
		this.registrations.clear();
		for (const lease of this.outstandingLeases) {
			lease.attempt.candidateState = "unavailable";
			lease.attempt.originReady = false;
			lease.attempt.originRecord = undefined;
			lease.attempt.originOrdinal = undefined;
			lease.attempt.originObservedUnixMs = undefined;
			lease.attempt.retainedResult = undefined;
		}
		this.clearPendingCandidates();
		this.unregisterAppendSource?.();
		this.unregisterAppendSource = undefined;
	}

	submit(input: ActivitySubmissionV1): ActivitySubmissionReceiptV1 {
		let authentic = false;
		try {
			switch (ownDataProperty(input, "kind")) {
				case "usage": {
					const invocation = ownObjectDataProperty(input, "invocation");
					authentic = invocation !== undefined && this.invocationHandles.has(invocation);
					break;
				}
				case "usage-projection": {
					const aggregate = ownObjectDataProperty(input, "aggregate");
					authentic = aggregate !== undefined && this.aggregateHandles.has(aggregate);
					break;
				}
				case "input-regions": {
					const insertion = ownObjectDataProperty(input, "insertion");
					authentic = insertion !== undefined && this.insertionHandles.has(insertion);
					break;
				}
				case "workflow": {
					const content = ownObjectDataProperty(input, "content");
					authentic = content !== undefined && this.contentHandles.has(content);
					break;
				}
				case "terminal-claim": {
					const invocation = ownObjectDataProperty(input, "invocation");
					const content = ownDataProperty(input, "content");
					authentic =
						invocation !== undefined &&
						this.invocationHandles.has(invocation) &&
						(content === null ||
							(typeof content === "object" && content !== null && this.contentHandles.has(content)));
					break;
				}
			}
		} catch {
			return droppedReceipt("invalid");
		}
		if (!this.active) return droppedReceipt("scope-lost");
		if (!authentic) return droppedReceipt("unsupported");
		return droppedReceipt("unsupported");
	}

	onInvocation(listener: (handle: ActivityInvocationHandleV1, origin: ActivityOriginV1) => void): () => void {
		return this.addListener("invocation", listener);
	}
	onAggregate(
		listener: (handle: ActivityAggregateHandleV1, origin: ActivityOriginV1 & { originKind: "aggregate" }) => void,
	): () => void {
		return this.addListener("aggregate", listener);
	}
	onPublication(listener: (content: ActivityContentHandleV1, state: ActivityBindingStateV1) => void): () => void {
		return this.addListener("publication", listener);
	}
	private addListener(kind: ListenerRegistration["kind"], listener: ActivityListener): () => void {
		this.refreshGeneration();
		if (!this.active) return noSubscription;
		if (this.registrations.size >= MAX_LISTENERS) throw new Error("Activity facts listener limit reached");
		const registration: ListenerRegistration = { active: true, generation: this.generationNumber, kind, listener };
		this.registrations.add(registration);
		return () => {
			if (!registration.active) return;
			registration.active = false;
			this.registrations.delete(registration);
		};
	}

	private refreshGeneration(): void {
		const generation = this.manager.getCoreTelemetryGeneration();
		if (generation === this.generationNumber) return;
		this.generationNumber = generation;
		for (const lease of this.outstandingLeases) {
			lease.attempt.candidateState = "unavailable";
			lease.attempt.originReady = false;
			lease.attempt.originRecord = undefined;
			lease.attempt.originOrdinal = undefined;
			lease.attempt.originObservedUnixMs = undefined;
			lease.attempt.retainedResult = undefined;
		}
		this.clearPendingCandidates();
		this.coverageDirty = false;
		this.coverageScope = { kind: "unknown" };
		this.coverageRecordsLost = 0;
		this.coverageReasonBits = 0;
		this.managerGeneration = randomUUID();
		this.branchGeneration = randomUUID();
		for (const registration of this.registrations) registration.active = false;
		this.registrations.clear();
	}
	private currentScope(): ActivityScopeV1 {
		this.refreshGeneration();
		const session = this.manager.getSessionId();
		return {
			session: isUuid(session) ? session : randomUUID(),
			managerGeneration: this.managerGeneration,
			branch: this.branchGeneration,
		};
	}

	preparePublication(message: AssistantMessage): void {
		if (!this.active) return;
		this.pendingPublications.set(message, { snapshot: this.captureInvocationSnapshot()! });
	}
	private readPage(options: { cursor?: string; limit?: number }): ActivityFactPageV1 {
		this.refreshGeneration();
		if (!this.active) return deepFreeze({ records: [], cursor: null, coverage: "unavailable" });
		const rawLimit = options?.limit;
		const limit =
			rawLimit === undefined || !Number.isFinite(rawLimit)
				? MAX_PAGE_RECORDS
				: Math.max(1, Math.min(MAX_PAGE_RECORDS, Math.trunc(rawLimit)));
		let offset = 0;
		if (options?.cursor) {
			if (Buffer.byteLength(options.cursor) > MAX_PAGE_CURSOR_BYTES)
				return deepFreeze({ records: [], cursor: null, coverage: "unavailable" });
			try {
				const parsed = JSON.parse(Buffer.from(options.cursor, "base64url").toString("utf8")) as {
					session: string;
					generation: number;
					offset: number;
				};
				if (
					parsed.session !== this.manager.getSessionId() ||
					parsed.generation !== this.manager.getCoreTelemetryGeneration() ||
					!Number.isSafeInteger(parsed.offset) ||
					parsed.offset < 0
				)
					return deepFreeze({ records: [], cursor: null, coverage: "unavailable" });
				offset = parsed.offset;
			} catch {
				return deepFreeze({ records: [], cursor: null, coverage: "unavailable" });
			}
		}
		const index = this.branchIndex();
		const hasUnrecognizedFacts = index.hasUnrecognizedFacts;
		const entries = index.ownedEnvelopes;
		if (offset > entries.length) return deepFreeze({ records: [], cursor: null, coverage: "unavailable" });
		const records: ActivityEnvelopeV1[] = [];
		let bytes = 0;
		for (const entry of entries.slice(offset, offset + limit)) {
			const envelope = this.parseOwnedEnvelope(entry);
			if (!envelope) continue;
			const size = Buffer.byteLength(JSON.stringify(envelope));
			if (records.length > 0 && bytes + size > MAX_PAGE_BYTES) break;
			if (size > MAX_PAGE_BYTES) return deepFreeze({ records: [], cursor: null, coverage: "partial" });
			records.push(deepFreeze(JSON.parse(JSON.stringify(envelope)) as ActivityEnvelopeV1));
			bytes += size;
		}
		const nextOffset = offset + records.length;
		const cursor =
			nextOffset < entries.length
				? Buffer.from(
						JSON.stringify({
							session: this.manager.getSessionId(),
							generation: this.manager.getCoreTelemetryGeneration(),
							offset: nextOffset,
						}),
					).toString("base64url")
				: null;
		if (cursor && Buffer.byteLength(cursor) > MAX_PAGE_CURSOR_BYTES)
			return deepFreeze({ records, cursor: null, coverage: "partial" });
		return deepFreeze({ records, cursor, coverage: hasUnrecognizedFacts ? "partial" : "known-for-page" });
	}

	private lookupContent(entryId: string, partIndex: number): ActivityContentHandleV1 | undefined {
		this.refreshGeneration();
		if (!this.active || !Number.isSafeInteger(partIndex) || partIndex < 0) return undefined;
		const index = this.branchIndex();
		const entry = index.byId.get(entryId);
		if (
			entry?.type !== "message" ||
			entry.message.role !== "assistant" ||
			!Array.isArray(entry.message.content) ||
			partIndex >= entry.message.content.length
		)
			return undefined;
		const expected = partType(entry.message.content[partIndex]!);
		if (!expected) return undefined;
		for (const binding of index.bindingsByEntryId.get(entryId) ?? []) {
			const bound = binding.parts.find((item) => item.partIndex === partIndex && item.partType === expected);
			if (!bound) continue;
			const handle: ActivityContentHandleV1 = Object.freeze({ id: bound.content });
			this.contentHandles.set(handle, bound.content);
			return handle;
		}
		return undefined;
	}

	private parseOwnedEnvelope(entry: SessionEntry): ActivityEnvelopeV1 | undefined {
		if (
			entry.type !== "custom" ||
			typeof entry.data !== "object" ||
			entry.data === null ||
			!this.ownedEnvelopes.has(entry.data)
		)
			return undefined;
		return parseEnvelope(entry);
	}
}

function activityFactsServiceFor(manager: SessionManager): ActivityFactsService {
	const existing = servicesByManager.get(manager);
	if (existing?.isActive()) return existing;
	const service = new ActivityFactsService(manager);
	servicesByManager.set(manager, service);
	return service;
}

export function createActivityInvocationObserver(manager: SessionManager): CoreProviderInvocationObserver {
	const service = activityFactsServiceFor(manager);
	const serviceRef = new WeakRef(service);
	return {
		capture: () => serviceRef.deref()?.captureInvocationSnapshot(),
		begin: (snapshot) => serviceRef.deref()?.beginInvocation(snapshot),
		returned: (snapshot, invocation, _model, stream) =>
			serviceRef.deref()?.attachInvocationStream(snapshot, invocation, stream),
		completed: (snapshot, invocation, message) =>
			serviceRef.deref()?.completeInvocation(snapshot, invocation, message),
		failed: (snapshot, invocation) => serviceRef.deref()?.failInvocation(snapshot, invocation),
	};
}

/** Test-only view of Core activity bookkeeping. Not part of the public SDK. */
export function inspectActivityFactsForTest(manager: SessionManager): ReturnType<ActivityFactsService["inspect"]> {
	return activityFactsServiceFor(manager).inspect();
}

/** Test-only override of the pending-candidate bounds. Not part of the public SDK. */
export function setActivityCandidateLimitsForTest(
	manager: SessionManager,
	limits: { count?: number; bytes?: number },
): void {
	activityFactsServiceFor(manager).setCandidateLimits(limits);
}

export function attachActivityFacts(session: AgentSession): void {
	services.set(session, activityFactsServiceFor(session.sessionManager));
}
export function invalidateActivityFacts(session: AgentSession): void {
	services.get(session)?.invalidate();
	services.delete(session);
}
export function prepareActivityBinding(session: AgentSession, message: AssistantMessage): void {
	try {
		services.get(session)?.preparePublication(message);
	} catch {
		/* canonical publication remains authoritative */
	}
}
export function getActivityFacts(session: AgentSession, version: 1): ActivityFactsV1 | undefined {
	if (version !== 1) return undefined;
	const service = services.get(session);
	return service?.capabilities.versions.includes(1) ? service.facade : undefined;
}

export function createExtensionActivityFactsFacade(
	base: ActivityFactsV1 | undefined,
	isActive: () => boolean,
	onSubscribe: (unsubscribe: () => void) => void,
	onUnsubscribe: (unsubscribe: () => void) => void,
): ActivityFactsV1 | undefined {
	if (!base) return undefined;
	const scoped = <T extends unknown[]>(
		subscribe: (listener: (...args: T) => void) => () => void,
		listener: (...args: T) => void,
	): (() => void) => {
		if (!isActive()) return noSubscription;
		const unsubscribe = subscribe((...args) => {
			if (isActive()) listener(...args);
		});
		onSubscribe(unsubscribe);
		let active = true;
		return () => {
			if (!active) return;
			active = false;
			unsubscribe();
			onUnsubscribe(unsubscribe);
		};
	};
	const facade: ActivityFactsV1 = {
		capabilities: base.capabilities,
		submit: (input: ActivitySubmissionV1) => (isActive() ? base.submit(input) : droppedReceipt("scope-lost")),
		onInvocation: (listener: (handle: ActivityInvocationHandleV1, origin: ActivityOriginV1) => void) =>
			scoped(base.onInvocation.bind(base), listener),
		onAggregate: (
			listener: (handle: ActivityAggregateHandleV1, origin: ActivityOriginV1 & { originKind: "aggregate" }) => void,
		) => scoped(base.onAggregate.bind(base), listener),
		onPublication: (listener: (content: ActivityContentHandleV1, state: ActivityBindingStateV1) => void) =>
			scoped(base.onPublication.bind(base), listener),
		readPage: (options: { cursor?: string; limit?: number }) =>
			isActive()
				? base.readPage(options)
				: deepFreeze<ActivityFactPageV1>({ records: [], cursor: null, coverage: "unavailable" }),
		lookupContent: (entryId: string, partIndex: number) =>
			isActive() ? base.lookupContent(entryId, partIndex) : undefined,
	};
	return Object.freeze(facade);
}

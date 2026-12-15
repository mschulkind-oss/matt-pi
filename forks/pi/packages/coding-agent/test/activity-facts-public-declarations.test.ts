import { expect, expectTypeOf, it } from "vitest";
import type * as sdk from "../dist/index.d.ts";

const invocation = { id: "00000000-0000-4000-8000-000000000001" } as sdk.ActivityInvocationHandleV1;
const aggregate = { id: "00000000-0000-4000-8000-000000000002" } as sdk.ActivityAggregateHandleV1;
const insertion = { id: "00000000-0000-4000-8000-000000000003" } as sdk.ActivityInsertionHandleV1;
const content = { id: "00000000-0000-4000-8000-000000000004" } as sdk.ActivityContentHandleV1;
const requestedTier: sdk.ActivityTierObservationV1 & { source: "initiating-configuration" } = {
	profileId: null,
	provider: null,
	api: null,
	adapterVersion: null,
	field: null,
	source: "initiating-configuration",
	presence: "unsupported",
	value: null,
	reason: "unsupported",
};
const returnedTier: sdk.ActivityTierObservationV1 & { source: "returned-field" } = {
	...requestedTier,
	source: "returned-field",
};
const usage: sdk.ActivityUsageV1 = {
	kind: "usage",
	response: "00000000-0000-4000-8000-000000000005",
	revision: 0,
	previousRecord: null,
	observation: "terminal",
	outcome: "unknown",
	report: "absent",
	counters: {
		input: { value: null, presence: "absent", source: "runtime" },
		output: { value: null, presence: "absent", source: "runtime" },
		cacheRead: { value: null, presence: "absent", source: "runtime" },
		cacheWrite: { value: null, presence: "absent", source: "runtime" },
		cacheWrite1h: { value: null, presence: "absent", source: "runtime" },
		reasoning: { value: null, presence: "absent", source: "runtime" },
		totalTokens: { value: null, presence: "absent", source: "runtime" },
	},
	raw: {
		presence: "absent",
		permission: "unknown",
		permissionId: null,
		freshness: "unknown",
		value: null,
		reason: null,
	},
	cost: { kind: "unknown", usd: null, rate: null },
	route: {
		requestedModel: null,
		responseModel: null,
		api: null,
		provider: null,
		requestedTier,
		returnedTier,
		tierClassification: null,
		payer: "unknown",
	},
	attempts: { assistantAttempt: null, transportAttempt: null, sdkAttempts: null, sdkRetryDelayMs: null },
	coverage: "unavailable",
	reasons: ["unsupported"],
};
const projection: sdk.ActivityProjectionV1 = {
	kind: "usage-projection",
	projection: "parent",
	aggregateOccurrence: aggregate.id,
	revision: 0,
	previousRecord: null,
	observation: "terminal",
	leaves: [],
	additive: false,
	leafCoverage: "unknown",
	overlapCoverage: "unknown",
	billingCoverage: "unknown",
	coverage: "unavailable",
};
const regions: sdk.ActivityRegionsV1 = {
	kind: "input-regions",
	insertion: insertion.id,
	regions: [{ content: content.id, partIndex: 0, unit: "utf16", start: 0, end: 0 }],
	mapping: "invalidated",
	invalidReason: "removed",
};
const workflow: sdk.ActivityWorkflowV1 = {
	kind: "workflow",
	assistant: content.id,
	toolOccurrence: null,
	grammar: "plain-js-fallback",
	parse: "empty",
	ranges: [],
	publication: "unavailable",
};
const submissions: sdk.ActivitySubmissionV1[] = [
	{ kind: "usage", invocation, observation: usage },
	{ kind: "usage-projection", aggregate, observation: projection },
	{ kind: "input-regions", insertion, observation: regions },
	{ kind: "workflow", content, observation: workflow },
	{ kind: "terminal-claim", invocation, content, elapsedMs: null },
];
const association: sdk.ActivityAssociationV1 = {
	operation: null,
	request: null,
	invocation: null,
	response: null,
	content: null,
	insertion: null,
	nativeLeaf: null,
	canonical: null,
	proof: "unavailable",
};
const envelope: sdk.ActivityEnvelopeV1 = {
	schema: "pi.activity-facts",
	version: 1,
	record: "00000000-0000-4000-8000-000000000006",
	scope: {
		session: "00000000-0000-4000-8000-000000000007",
		managerGeneration: "00000000-0000-4000-8000-000000000008",
		branch: "00000000-0000-4000-8000-000000000009",
	},
	observedOrdinal: "0",
	observedUnixMs: null,
	authority: "producer-claim",
	association,
	payload: usage,
};

it("declares the complete unsupported Source v1 branches from the public root", () => {
	expectTypeOf<sdk.ActivityEnvelopeV1["association"]>().toEqualTypeOf<sdk.ActivityAssociationV1>();
	expectTypeOf<sdk.ActivityPayloadV1["kind"]>().toEqualTypeOf<
		| "origin"
		| "binding"
		| "input-regions"
		| "workflow"
		| "clock"
		| "attribution"
		| "usage"
		| "usage-projection"
		| "coverage"
		| "terminal-claim"
	>();
	expectTypeOf<sdk.ActivityLossReasonV1>().toEqualTypeOf<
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
		| "poisoned"
	>();
	expectTypeOf<sdk.ActivityCapabilitiesV1["essentialAttribution"]>().toEqualTypeOf<boolean>();
	expectTypeOf<sdk.ActivityCapabilitiesV1["usageRevisions"]>().toEqualTypeOf<boolean>();
	expectTypeOf<sdk.ActivityCapabilitiesV1["aggregateEvidenceRevisions"]>().toEqualTypeOf<boolean>();
	expectTypeOf<sdk.ActivityCapabilitiesV1["tierObservations"]>().toEqualTypeOf<boolean>();
	for (const submission of submissions) expect(submission.kind).toBeTruthy();
	expect(envelope.payload.kind).toBe("usage");
});

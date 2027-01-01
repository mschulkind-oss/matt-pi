import { afterEach, describe, expect, it } from "vitest";
import {
	hasExceededStrictToolLimits,
	hasRejectedStrictToolMixing,
	isGenericStrictToolRejectionMessage,
	isOpenRouterStrictTool404Message,
	isStrictToolLimitErrorMessage,
	isStrictToolMixingErrorMessage,
	markStrictToolLimitsExceeded,
	markStrictToolMixingRejected,
} from "../src/api/strict-tool-limits.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";

describe("strict tool limit sessions", () => {
	afterEach(() => cleanupSessionResources());

	it("remembers marked sessions until their cleanup", () => {
		markStrictToolLimitsExceeded("a");
		markStrictToolLimitsExceeded("b");
		markStrictToolLimitsExceeded(undefined);
		expect(hasExceededStrictToolLimits("a")).toBe(true);
		expect(hasExceededStrictToolLimits("c")).toBe(false);
		expect(hasExceededStrictToolLimits(undefined)).toBe(false);

		cleanupSessionResources("a");
		expect(hasExceededStrictToolLimits("a")).toBe(false);
		expect(hasExceededStrictToolLimits("b")).toBe(true);

		cleanupSessionResources();
		expect(hasExceededStrictToolLimits("b")).toBe(false);
	});

	it("drops the oldest session beyond 10,000", () => {
		for (let index = 0; index <= 10_000; index++) markStrictToolLimitsExceeded(`session-${index}`);
		expect(hasExceededStrictToolLimits("session-0")).toBe(false);
		expect(hasExceededStrictToolLimits("session-1")).toBe(true);
		expect(hasExceededStrictToolLimits("session-10000")).toBe(true);
	});
});

/** The body OpenRouter returns when StepFun refuses a request; `providerName` undefined drops the provider key. */
function stepfunRejectionBody(providerName: string | undefined): string {
	return JSON.stringify({
		message: "Provider returned error",
		code: 400,
		metadata: {
			raw: JSON.stringify({ error: { message: "The input you provided is invalid", type: "input_invalid" } }),
			...(providerName === undefined ? {} : { provider_name: providerName }),
		},
	});
}

describe("strict tool mixing rejections", () => {
	afterEach(() => cleanupSessionResources());

	it("matches the gateway's mixing text and no Claude strict-tool message", () => {
		expect(isStrictToolMixingErrorMessage("Cannot use strict tool with non-strict tool in the same request")).toBe(
			true,
		);
		expect(
			isStrictToolMixingErrorMessage(
				"400 litellm.BadRequestError: OpenAIException - Cannot use strict tool with non-strict tool in the same request",
			),
		).toBe(true);
		expect(
			isStrictToolMixingErrorMessage("The compiled grammar is too large, which would cause performance issues."),
		).toBe(false);
		expect(isStrictToolMixingErrorMessage("Too many strict tools (32).")).toBe(false);
		expect(isStrictToolMixingErrorMessage("Schemas contains too many parameters with union types (480)")).toBe(false);
	});

	it("does not read a mixing rejection as a Claude strict-tool limit", () => {
		expect(isStrictToolLimitErrorMessage("Cannot use strict tool with non-strict tool in the same request")).toBe(
			false,
		);
	});

	it("remembers rejected sessions until their cleanup, separately from the limit sessions", () => {
		markStrictToolMixingRejected("a");
		markStrictToolMixingRejected("b");
		markStrictToolMixingRejected(undefined);
		expect(hasRejectedStrictToolMixing("a")).toBe(true);
		expect(hasRejectedStrictToolMixing("c")).toBe(false);
		expect(hasRejectedStrictToolMixing(undefined)).toBe(false);
		expect(hasExceededStrictToolLimits("a")).toBe(false);

		cleanupSessionResources("a");
		expect(hasRejectedStrictToolMixing("a")).toBe(false);
		expect(hasRejectedStrictToolMixing("b")).toBe(true);

		cleanupSessionResources();
		expect(hasRejectedStrictToolMixing("b")).toBe(false);
	});

	it("drops the oldest rejected session beyond 10,000", () => {
		for (let index = 0; index <= 10_000; index++) markStrictToolMixingRejected(`session-${index}`);
		expect(hasRejectedStrictToolMixing("session-0")).toBe(false);
		expect(hasRejectedStrictToolMixing("session-1")).toBe(true);
		expect(hasRejectedStrictToolMixing("session-10000")).toBe(true);
	});
});

describe("generic strict tool rejections", () => {
	it("matches StepFun's generic input_invalid, which names no strict tool at all", () => {
		// Measured 2026-11-13 through OpenRouter: StepFun answers this exact body 400 `input_invalid` when the tools
		// carry `strict` and 200 when they do not, so the body never says what it is objecting to.
		expect(isGenericStrictToolRejectionMessage(stepfunRejectionBody("StepFun"))).toBe(true);
		expect(isGenericStrictToolRejectionMessage(`400: ${stepfunRejectionBody("StepFun")}`)).toBe(true);
	});

	it("does not read an input_invalid from an unmeasured provider as a strict rejection", () => {
		expect(isGenericStrictToolRejectionMessage(stepfunRejectionBody("DeepInfra"))).toBe(false);
		expect(isGenericStrictToolRejectionMessage(stepfunRejectionBody(undefined))).toBe(false);
	});

	it("requires the input_invalid type, not just a measured provider and a 400", () => {
		expect(
			isGenericStrictToolRejectionMessage(
				JSON.stringify({
					metadata: { provider_name: "StepFun", raw: '{"error":{"type":"invalid_request_error"}}' },
				}),
			),
		).toBe(false);
		expect(isGenericStrictToolRejectionMessage('{"metadata":{"provider_name":"StepFun"}}')).toBe(false);
	});

	it("reads a provider name a re-throw kept without the provider_name key", () => {
		const rethrown = '400: StepFun: {"error":{"message":"The input you provided is invalid","type":"input_invalid"}}';
		expect(isGenericStrictToolRejectionMessage(rethrown)).toBe(true);
	});

	it("does not read the mixing sentence as a generic strict rejection", () => {
		expect(
			isGenericStrictToolRejectionMessage("Cannot use strict tool with non-strict tool in the same request"),
		).toBe(false);
	});
});

describe("OpenRouter strict tool 404 rejections", () => {
	it("matches OpenRouter's strict tool compatibility filter text case-insensitively", () => {
		expect(
			isOpenRouterStrictTool404Message("No endpoints found. Filter by Strict Tool Compatibility: 6 -> 0"),
		).toBe(true);
		expect(isOpenRouterStrictTool404Message("filter by strict tool compatibility")).toBe(true);
		expect(isOpenRouterStrictTool404Message("Model not found")).toBe(false);
	});
});

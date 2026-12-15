import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	DEFAULT_QUOTA_MAX_WAIT_MS,
	isQuotaFailureText,
	loadQuotaMaxWaitMs,
	quotaResetAtMs,
	quotaWaitDecision,
} from "../../src/runs/shared/quota-failure.ts";

const NOW = 1_893_456_000_000;

/** The body this bug was measured on: OpenRouter's 429 carries a relative wait, not an epoch. */
const OPENROUTER_429 = '429 Too Many Requests: {"error":{"message":"Rate limit exceeded: free-models-per-day","code":429,"metadata":{"retry_after_seconds":2}}}';

describe("quota failure classification", () => {
	it("classifies provider quota and rate-limit errors", () => {
		assert.equal(isQuotaFailureText("429 Too Many Requests"), true);
		assert.equal(isQuotaFailureText("rate limit exceeded for provider"), true);
		assert.equal(isQuotaFailureText("You have exceeded your usage limit"), true);
		assert.equal(isQuotaFailureText("insufficient quota for this model"), true);
		assert.equal(isQuotaFailureText(OPENROUTER_429), true);
	});

	it("does not classify ordinary failures or task output about quotas", () => {
		assert.equal(isQuotaFailureText("TypeError: cannot read properties of undefined"), false);
		assert.equal(isQuotaFailureText("git commit failed: nothing to commit"), false);
		assert.equal(isQuotaFailureText(undefined), false);
	});

	it("reads a named reset instant and invents none when absent", () => {
		assert.equal(quotaResetAtMs('{"resets_at": 1893456000}'), 1893456000000);
		assert.equal(quotaResetAtMs("quota exceeded; resets at 2030-01-01T00:00:00Z"), Date.parse("2030-01-01T00:00:00Z"));
		assert.equal(quotaResetAtMs("429 Too Many Requests"), undefined);
	});

	it("reads a relative retry_after_seconds wait against a pinned now", () => {
		assert.equal(quotaResetAtMs(OPENROUTER_429, NOW), NOW + 2_000);
		assert.equal(quotaResetAtMs('{"retry_after_seconds": 45}', NOW), NOW + 45_000);
		assert.equal(quotaResetAtMs('{"retryAfterSeconds": 7}', NOW), NOW + 7_000);
	});

	it("reads a Retry-After header and a retry_after wait in seconds", () => {
		assert.equal(quotaResetAtMs("429 Too Many Requests\r\nRetry-After: 120", NOW), NOW + 120_000);
		assert.equal(quotaResetAtMs('{"error":{"retry_after": 90}}', NOW), NOW + 90_000);
	});

	it("reads a millisecond-shaped relative wait in milliseconds", () => {
		assert.equal(quotaResetAtMs('{"retry_after_ms": 1500}', NOW), NOW + 1_500);
		assert.equal(quotaResetAtMs('{"retryAfterMs": 250}', NOW), NOW + 250);
		// A millisecond field must not be re-read as the second-shaped one.
		assert.notEqual(quotaResetAtMs('{"retry_after_ms": 1500}', NOW), NOW + 1_500_000);
	});

	it("keeps the no-reset answer for a genuinely action-required block", () => {
		assert.equal(quotaResetAtMs("insufficient credit: add a payment method to continue", NOW), undefined);
		assert.equal(quotaResetAtMs("Your billing hard limit has been reached", NOW), undefined);
	});

	it("pauses with the reset instant when the wait is inside the bound", () => {
		assert.deepEqual(quotaWaitDecision(OPENROUTER_429, DEFAULT_QUOTA_MAX_WAIT_MS, NOW), { action: "pause", resetAt: NOW + 2_000 });
		assert.deepEqual(quotaWaitDecision("429 Too Many Requests", DEFAULT_QUOTA_MAX_WAIT_MS, NOW), { action: "pause" });
	});

	it("declines the wait, naming the bound, when the reset is beyond it", () => {
		const decision = quotaWaitDecision('{"error":{"retry_after_seconds": 3600}}', DEFAULT_QUOTA_MAX_WAIT_MS, NOW);
		assert.equal(decision.action, "decline");
		assert.equal(decision.action === "decline" ? decision.resetAt : undefined, NOW + 3_600_000);
		assert.equal(decision.action === "decline" ? decision.waitMs : undefined, 3_600_000);
		assert.match(decision.action === "decline" ? decision.reason : "", /beyond quotaMaxWaitMs/);
		assert.match(decision.action === "decline" ? decision.reason : "", /600 s/);
	});

	it("defaults the bound to ten minutes and reads an override from the config file", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-quota-bound-"));
		try {
			const configPath = path.join(root, "config.json");
			assert.equal(loadQuotaMaxWaitMs(configPath), DEFAULT_QUOTA_MAX_WAIT_MS, "a missing config file takes the default");
			assert.equal(DEFAULT_QUOTA_MAX_WAIT_MS, 600_000);
			fs.writeFileSync(configPath, JSON.stringify({ quotaMaxWaitMs: 90_000 }), "utf-8");
			assert.equal(loadQuotaMaxWaitMs(configPath), 90_000);
			fs.writeFileSync(configPath, JSON.stringify({ quotaMaxWaitMs: -1 }), "utf-8");
			assert.equal(loadQuotaMaxWaitMs(configPath), DEFAULT_QUOTA_MAX_WAIT_MS, "a nonsensical value takes the default");
			fs.writeFileSync(configPath, "{ not json", "utf-8");
			assert.equal(loadQuotaMaxWaitMs(configPath), DEFAULT_QUOTA_MAX_WAIT_MS, "an unreadable file takes the default");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { withCodexProgressIdleTimeout } from "../src/api/openai-codex-responses.ts";

describe("withCodexProgressIdleTimeout", () => {
	it("closes the underlying iterator on non-timeout early break", async () => {
		let returned = false;
		const source: AsyncIterable<Record<string, unknown>> = {
			[Symbol.asyncIterator]() {
				let i = 0;
				return {
					async next() {
						i += 1;
						return { value: { type: "response.output_text.delta", delta: `chunk-${i}` }, done: false };
					},
					async return() {
						returned = true;
						return { value: undefined, done: true };
					},
				};
			},
		};

		const seen: unknown[] = [];
		for await (const event of withCodexProgressIdleTimeout(source, 5000, { timeoutMessage: "timed out" })) {
			seen.push(event);
			break;
		}

		assert.equal(seen.length, 1);
		assert.equal(returned, true);
	});

	it("closes the underlying iterator when aborted via signal", async () => {
		let returned = false;
		const controller = new AbortController();
		const source: AsyncIterable<Record<string, unknown>> = {
			[Symbol.asyncIterator]() {
				let count = 0;
				return {
					async next() {
						count += 1;
						if (count === 1) {
							return { value: { type: "response.output_text.delta", delta: "first" }, done: false };
						}
						controller.abort();
						return { value: { type: "response.output_text.delta", delta: "second" }, done: false };
					},
					async return() {
						returned = true;
						return { value: undefined, done: true };
					},
				};
			},
		};

		await assert.rejects(async () => {
			for await (const _event of withCodexProgressIdleTimeout(source, 5000, {
				signal: controller.signal,
				timeoutMessage: "timed out",
			})) {
				// consume
			}
		}, /Request was aborted/);

		assert.equal(returned, true);
	});

	it("closes the underlying iterator on idle timeout and invokes onTimeout", async () => {
		let returned = false;
		let timedOutCalled = false;
		const source: AsyncIterable<Record<string, unknown>> = {
			[Symbol.asyncIterator]() {
				return {
					async next() {
						return await new Promise(() => {});
					},
					async return() {
						returned = true;
						return { value: undefined, done: true };
					},
				};
			},
		};

		await assert.rejects(async () => {
			for await (const _event of withCodexProgressIdleTimeout(source, 25, {
				timeoutMessage: "codex idle timeout",
				onTimeout: () => {
					timedOutCalled = true;
				},
			})) {
				// consume
			}
		}, /codex idle timeout/);

		assert.equal(timedOutCalled, true);
		assert.equal(returned, true);
	});

	it("completes normally without calling return() when stream finishes", async () => {
		let returned = false;
		const source: AsyncIterable<Record<string, unknown>> = {
			[Symbol.asyncIterator]() {
				let sent = false;
				return {
					async next() {
						if (!sent) {
							sent = true;
							return { value: { type: "response.completed" }, done: false };
						}
						return { value: undefined, done: true };
					},
					async return() {
						returned = true;
						return { value: undefined, done: true };
					},
				};
			},
		};

		const events: unknown[] = [];
		for await (const event of withCodexProgressIdleTimeout(source, 5000, { timeoutMessage: "timed out" })) {
			events.push(event);
		}
		assert.equal(events.length, 1);
		assert.equal(returned, false);
	});
});

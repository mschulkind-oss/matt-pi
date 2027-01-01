/** Native clone semantics required at the extension context boundary. */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import type { ExtensionFactory } from "../src/core/extensions/types.ts";
import type { CustomMessage } from "../src/core/messages.ts";
import type { ModelRegistry } from "../src/core/model-registry.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { createInMemoryModelRegistry } from "./model-runtime-test-utils.ts";

function transcript(details: unknown): CustomMessage[] {
	return [{ role: "custom", customType: "clone-test", content: "fixture", display: false, details, timestamp: 0 }];
}

function detailsOf(messages: AgentMessage[]): unknown {
	const message = messages[0];
	if (message.role !== "custom") throw new Error("Expected custom message");
	return message.details;
}

describe("ExtensionRunner context clone", () => {
	let registry: ModelRegistry;

	beforeEach(async () => {
		registry = await createInMemoryModelRegistry(AuthStorage.inMemory());
	});

	async function runnerFor(factory?: ExtensionFactory): Promise<ExtensionRunner> {
		const runtime = createExtensionRuntime();
		const extensions = factory
			? [await loadExtensionFromFactory(factory, process.cwd(), createEventBus(), runtime)]
			: [];
		return new ExtensionRunner(extensions, runtime, process.cwd(), SessionManager.inMemory(), registry);
	}

	it("isolates returned nested data even without context handlers", async () => {
		const runner = await runnerFor();
		const details = { nested: { values: ["original"] } };
		const messages = transcript(details);
		const result = await runner.emitContext(messages);
		expect(result).toEqual(structuredClone(messages));
		expect(result).not.toBe(messages);
		const copied = detailsOf(result) as typeof details;
		copied.nested.values.push("request-only");
		expect(details.nested.values).toEqual(["original"]);
		details.nested.values.push("history-only");
		expect(copied.nested.values).toEqual(["original", "request-only"]);
	});

	it("shares the private clone between phases while isolating history, including mutations before errors", async () => {
		const details = { nested: { value: "original" } };
		const seen: string[] = [];
		const runner = await runnerFor((pi) => {
			pi.on("context_with_system", (event) => {
				const copied = detailsOf(event.messages) as typeof details;
				seen.push(copied.nested.value);
				copied.nested.value = "full-context";
			});
			pi.on("context", (event) => {
				const copied = detailsOf(event.messages) as typeof details;
				copied.nested.value = "conversation";
				throw new Error("after mutation");
			});
		});
		const errors: string[] = [];
		runner.onError((error) => errors.push(error.error));
		const result = await runner.emitContext(transcript(details));
		expect(seen).toEqual(["conversation"]);
		expect(detailsOf(result)).toEqual({ nested: { value: "full-context" } });
		expect(details.nested.value).toBe("original");
		expect(errors).toEqual(["after mutation"]);
	});

	it("preserves cycles and aliases across messages, collections and sparse arrays", async () => {
		const runner = await runnerFor();
		const shared = { value: "shared" };
		const sparse = new Array<{ value: string }>(4);
		sparse[2] = shared;
		const details = { shared, sparse, map: new Map([[shared, shared]]), set: new Set([shared]), self: {} };
		details.self = details;
		const messages = [...transcript(details), ...transcript(shared)];
		const result = await runner.emitContext(messages);
		expect(result).toEqual(structuredClone(messages));
		const copied = detailsOf(result) as typeof details;
		expect(copied.self).toBe(copied);
		expect(copied.shared).not.toBe(shared);
		expect(copied.sparse[2]).toBe(copied.shared);
		expect(copied.map.get(copied.shared)).toBe(copied.shared);
		expect(copied.set.has(copied.shared)).toBe(true);
		expect(detailsOf(result.slice(1))).toBe(copied.shared);
		expect(Object.keys(copied.sparse)).toEqual(["2"]);
		expect(copied.sparse.length).toBe(4);
	});

	it("normalizes prototypes and descriptors without losing dangerous keys or primitive values", async () => {
		class CustomDetails {
			value = 7n;
		}
		const nullPrototype = Object.create(null) as Record<PropertyKey, unknown>;
		Object.defineProperty(nullPrototype, "__proto__", { value: { safe: true }, enumerable: true });
		Object.defineProperty(nullPrototype, "constructor", { value: "data", enumerable: true });
		Object.defineProperty(nullPrototype, "hidden", { value: () => {}, enumerable: false });
		nullPrototype[Symbol("ignored")] = () => {};
		nullPrototype.undefined = undefined;
		const details = { nullPrototype, custom: new CustomDetails(), nan: NaN, negativeZero: -0, infinity: Infinity };
		const runner = await runnerFor();
		const result = await runner.emitContext(transcript(details));
		expect(result).toEqual(structuredClone(transcript(details)));
		const copied = detailsOf(result) as typeof details;
		expect(Object.getPrototypeOf(copied.nullPrototype)).toBe(Object.prototype);
		expect(Object.getPrototypeOf(copied.custom)).toBe(Object.prototype);
		expect(Object.getOwnPropertyDescriptor(copied.nullPrototype, "__proto__")).toEqual({
			value: { safe: true },
			enumerable: true,
			configurable: true,
			writable: true,
		});
		expect(Object.hasOwn(copied.nullPrototype, "undefined")).toBe(true);
		expect(Object.getOwnPropertySymbols(copied.nullPrototype)).toEqual([]);
		expect(Object.is(copied.negativeZero, -0)).toBe(true);
	});

	it("preserves native binary data, dates, regular expressions and errors", async () => {
		const buffer = new ArrayBuffer(8);
		const details = {
			buffer,
			bytes: new Uint8Array(buffer),
			view: new DataView(buffer),
			nodeBuffer: Buffer.from([1, 2]),
			date: new Date(1234),
			regexp: /context/gi,
			error: new Error("fixture", { cause: { code: 3 } }),
		};
		details.bytes[0] = 17;
		details.regexp.lastIndex = 3;
		const runner = await runnerFor();
		const copied = detailsOf(await runner.emitContext(transcript(details))) as typeof details;
		expect(copied).toEqual(structuredClone(details));
		expect(copied.bytes.buffer).toBe(copied.buffer);
		expect(copied.view.buffer).toBe(copied.buffer);
		expect(copied.buffer).not.toBe(buffer);
		copied.bytes[0] = 99;
		expect(details.bytes[0]).toBe(17);
		expect(copied.regexp.lastIndex).toBe(0);
		expect(copied.nodeBuffer).toBeInstanceOf(Uint8Array);
		expect(Buffer.isBuffer(copied.nodeBuffer)).toBe(false);
	});

	it("retains native shared-memory semantics rather than copying shared buffer bytes", async () => {
		const buffer = new SharedArrayBuffer(4);
		const details = { buffer, view: new Uint8Array(buffer) };
		const runner = await runnerFor();
		const copied = detailsOf(await runner.emitContext(transcript(details))) as typeof details;
		expect(copied.buffer).not.toBe(buffer);
		expect(copied.view.buffer).toBe(copied.buffer);
		copied.view[0] = 42;
		expect(details.view[0]).toBe(42);
	});

	it("preserves hidden native slots even when the source has a plain object prototype", async () => {
		const date = new Date(1234);
		Object.setPrototypeOf(date, Object.prototype);
		// A prototype-only fast path would silently turn this into an empty ordinary object.
		const runner = await runnerFor();
		const copied = detailsOf(await runner.emitContext(transcript(date)));
		expect(Object.getPrototypeOf(date)).toBe(Object.prototype);
		expect(copied).toBeInstanceOf(Date);
		expect(Date.prototype.getTime.call(copied)).toBe(1234);

		// util.types detects Date, but has no corresponding WebAssembly.Module brand predicate.
		const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
		Object.setPrototypeOf(module, Object.prototype);
		const copiedModule = detailsOf(await runner.emitContext(transcript(module)));
		expect(copiedModule).toBeInstanceOf(WebAssembly.Module);
		expect(WebAssembly.Module.exports(copiedModule as WebAssembly.Module)).toEqual([]);
	});

	it("invokes getters exactly once in native order, including mutations to later fields", async () => {
		const reads: string[] = [];
		const details = {
			get first() {
				reads.push("first");
				this.later = "changed";
				return { value: "getter-result" };
			},
			later: "original",
			get last() {
				reads.push("last");
				return this.later;
			},
		};
		const runner = await runnerFor();
		const copied = detailsOf(await runner.emitContext(transcript(details)));
		expect(reads).toEqual(["first", "last"]);
		expect(copied).toEqual({ first: { value: "getter-result" }, later: "changed", last: "changed" });
	});

	it("propagates getter errors before invoking either handler phase", async () => {
		let calls = 0;
		const failure = new Error("getter failed");
		const runner = await runnerFor((pi) => {
			pi.on("context", () => {
				calls++;
			});
			pi.on("context_with_system", () => {
				calls++;
			});
		});
		await expect(
			runner.emitContext(
				transcript({
					get value() {
						throw failure;
					},
				}),
			),
		).rejects.toBe(failure);
		expect(calls).toBe(0);
	});

	it.each([() => {}, Symbol("unsupported"), new WeakMap(), Promise.resolve(1)])(
		"rejects unsupported values with the native error before handlers: %s",
		async (value) => {
			let calls = 0;
			const runner = await runnerFor((pi) => {
				pi.on("context", () => {
					calls++;
				});
				pi.on("context_with_system", () => {
					calls++;
				});
			});
			await expect(runner.emitContext(transcript(value))).rejects.toMatchObject({ name: "DataCloneError" });
			expect(calls).toBe(0);
		},
	);

	it("rejects proxies without invoking eligibility traps", async () => {
		let traps = 0;
		const proxy = new Proxy(
			{},
			{
				getPrototypeOf() {
					traps++;
					return Object.prototype;
				},
				ownKeys() {
					traps++;
					return [];
				},
				getOwnPropertyDescriptor() {
					traps++;
					return undefined;
				},
				get() {
					traps++;
					return undefined;
				},
			},
		);
		const runner = await runnerFor();
		await expect(runner.emitContext(transcript({ proxy }))).rejects.toMatchObject({ name: "DataCloneError" });
		expect(traps).toBe(0);
	});
});

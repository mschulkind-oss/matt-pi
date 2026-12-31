import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	APPROVE_ONCE,
	approvalText,
	requestActionApproval,
	requestManualApproval,
} from "../../extensions/auto-mode/matt-pi/manual.ts";

function makeSignalSpy() {
	const controller = new AbortController();
	let addCalls = 0;
	let removeCalls = 0;
	const signal = new Proxy(controller.signal, {
		get(target, prop, receiver) {
			if (prop === "addEventListener") {
				return (...args: Parameters<AbortSignal["addEventListener"]>) => {
					addCalls += 1;
					return target.addEventListener(...args);
				};
			}
			if (prop === "removeEventListener") {
				return (...args: Parameters<AbortSignal["removeEventListener"]>) => {
					removeCalls += 1;
					return target.removeEventListener(...args);
				};
			}
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return {
		signal,
		get addCalls() {
			return addCalls;
		},
		get removeCalls() {
			return removeCalls;
		},
	};
}

describe("manual approval RPC overlay capability routing", () => {
	it("requestActionApproval routes overlay-capable RPC (pi-native-tui) to requestDonorApproval instead of raw JSON ui.select", async () => {
		const spy = makeSignalSpy();
		let selectCalls = 0;
		await requestActionApproval(
			{
				hasUI: true,
				mode: "rpc",
				ui: {
					uiCapabilities: { components: true, overlays: true, semantic: true },
					custom: async () => ({ approved: false, state: "denied" }),
					select: async () => {
						selectCalls += 1;
						return APPROVE_ONCE;
					},
					getToolsExpanded: () => false,
					setToolsExpanded: () => {},
				},
			} as never,
			{ toolName: "bash", input: { command: "echo hi" } },
			"/tmp",
			spy.signal,
			false,
		);
		assert.equal(selectCalls, 0, "overlay-capable RPC must not fall back to raw JSON ui.select");
		assert.equal(spy.addCalls, 1, "expected requestDonorApproval to register abort listener");
		assert.equal(spy.removeCalls, 1, "expected requestDonorApproval to clean up abort listener");
	});

	it("requestManualApproval routes overlay-capable RPC (pi-native-tui) to requestDonorApproval instead of raw JSON ui.select", async () => {
		const spy = makeSignalSpy();
		let selectCalls = 0;
		const text = approvalText("bash", "/tmp", { command: "echo hi" });
		await requestManualApproval(
			{
				hasUI: true,
				mode: "rpc",
				ui: {
					uiCapabilities: { components: true, overlays: true, semantic: true },
					custom: async () => ({ approved: false, state: "denied" }),
					select: async () => {
						selectCalls += 1;
						return APPROVE_ONCE;
					},
					getToolsExpanded: () => false,
					setToolsExpanded: () => {},
				},
			} as never,
			text,
			spy.signal,
		);
		assert.equal(selectCalls, 0, "overlay-capable RPC must not fall back to raw JSON ui.select");
		assert.equal(spy.addCalls, 1, "expected requestDonorApproval to register abort listener");
		assert.equal(spy.removeCalls, 1, "expected requestDonorApproval to clean up abort listener");
	});

	it("keeps paginated ui.select on bare headless RPC even when requestSemanticDialog stub exists", async () => {
		const spy = makeSignalSpy();
		let selectCalls = 0;
		const decision = await requestActionApproval(
			{
				hasUI: true,
				mode: "rpc",
				ui: {
					uiCapabilities: { components: false, overlays: false, semantic: false },
					requestSemanticDialog: async () => undefined,
					custom: async () => undefined,
					select: async () => {
						selectCalls += 1;
						return APPROVE_ONCE;
					},
				},
			} as never,
			{ toolName: "bash", input: { command: "echo hi" } },
			"/tmp",
			spy.signal,
			false,
		);
		assert.equal(decision, "once");
		assert.equal(selectCalls, 1, "bare headless RPC must continue using paginated ui.select");
	});

	it("falls back to ui.select on semantic-only RPC when overlays is true but components is false", async () => {
		const spy = makeSignalSpy();
		let selectCalls = 0;
		const decision = await requestActionApproval(
			{
				hasUI: true,
				mode: "rpc",
				ui: {
					uiCapabilities: { components: false, overlays: true, semantic: true },
					custom: async () => ({ approved: false, state: "denied" }),
					select: async () => {
						selectCalls += 1;
						return APPROVE_ONCE;
					},
				},
			} as never,
			{ toolName: "bash", input: { command: "echo hi" } },
			"/tmp",
			spy.signal,
			false,
		);
		assert.equal(decision, "once");
		assert.equal(selectCalls, 1, "semantic-only RPC without components must fall back to ui.select");
		assert.equal(spy.addCalls, 1);
		assert.equal(spy.removeCalls, 1);
	});
});

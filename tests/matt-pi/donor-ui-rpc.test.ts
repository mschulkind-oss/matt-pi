import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { approvalPayload, requestDonorApproval } from "../../extensions/auto-mode/matt-pi/donor-ui.ts";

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

describe("requestDonorApproval RPC overlay capability gating", () => {
	const payload = approvalPayload("bash", "/tmp", { command: "echo hi" });

	it("denies on bare headless RPC without uiCapabilities", async () => {
		const spy = makeSignalSpy();
		const decision = await requestDonorApproval(
			{
				hasUI: true,
				mode: "rpc",
				ui: { custom: async () => ({ approved: true, state: "approved" }) },
			} as never,
			payload,
			spy.signal,
			false,
			50,
		);
		assert.equal(decision, "deny");
		assert.equal(spy.addCalls, 0);
	});

	it("denies on RPC when uiCapabilities.overlays is false", async () => {
		const spy = makeSignalSpy();
		const decision = await requestDonorApproval(
			{
				hasUI: true,
				mode: "rpc",
				ui: {
					uiCapabilities: { components: true, overlays: false },
					custom: async () => ({ approved: true, state: "approved" }),
				},
			} as never,
			payload,
			spy.signal,
			false,
			50,
		);
		assert.equal(decision, "deny");
		assert.equal(spy.addCalls, 0);
	});

	it("denies on RPC when uiCapabilities.overlays is true but components is false", async () => {
		const spy = makeSignalSpy();
		const decision = await requestDonorApproval(
			{
				hasUI: true,
				mode: "rpc",
				ui: {
					uiCapabilities: { components: false, overlays: true },
					custom: async () => ({ approved: true, state: "approved" }),
				},
			} as never,
			payload,
			spy.signal,
			false,
			50,
		);
		assert.equal(decision, "deny");
		assert.equal(spy.addCalls, 0);
	});

	it("denies on RPC when hasUI is false even if uiCapabilities.overlays is true", async () => {
		const spy = makeSignalSpy();
		const decision = await requestDonorApproval(
			{
				hasUI: false,
				mode: "rpc",
				ui: {
					uiCapabilities: { components: true, overlays: true },
					custom: async () => ({ approved: true, state: "approved" }),
				},
			} as never,
			payload,
			spy.signal,
			false,
			50,
		);
		assert.equal(decision, "deny");
		assert.equal(spy.addCalls, 0);
	});

	it("proceeds past the mode guard on RPC when hasUI is true and uiCapabilities.overlays is true", async () => {
		const spy = makeSignalSpy();
		await requestDonorApproval(
			{
				hasUI: true,
				mode: "rpc",
				ui: {
					uiCapabilities: { components: true, overlays: true },
					custom: async () => ({ approved: false, state: "denied" }),
					getToolsExpanded: () => false,
					setToolsExpanded: () => {},
				},
			} as never,
			payload,
			spy.signal,
			false,
			50,
		);
		assert.equal(spy.addCalls, 1);
		assert.equal(spy.removeCalls, 1);
	});

	it("continues to proceed past the mode guard on tui mode without uiCapabilities", async () => {
		const spy = makeSignalSpy();
		await requestDonorApproval(
			{
				hasUI: true,
				mode: "tui",
				ui: {
					custom: async () => ({ approved: false, state: "denied" }),
					getToolsExpanded: () => false,
					setToolsExpanded: () => {},
				},
			} as never,
			payload,
			spy.signal,
			false,
			50,
		);
		assert.equal(spy.addCalls, 1);
		assert.equal(spy.removeCalls, 1);
	});
});

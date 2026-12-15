import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import registerSubagentNotify, {
	createCompletionSendRegistry,
	type CompletionNotifier,
} from "../../src/runs/background/notify.ts";

const COMPLETION_OWNER_ID = "completion-owner-level";

function createEventBus() {
	const emitter = new EventEmitter();
	return {
		on(event: string, listener: (...args: unknown[]) => void) {
			emitter.on(event, listener);
			return () => emitter.off(event, listener);
		},
		emit(event: string, ...args: unknown[]) {
			return emitter.emit(event, ...args);
		},
		listenerCount(event: string) {
			return emitter.listenerCount(event);
		},
	};
}

interface Harness {
	sent: Array<{ message: unknown; options: unknown }>;
	warnings: string[];
	notifier: CompletionNotifier;
	emitSettled: (event: string, payload?: unknown) => boolean;
	setIdle: (idle: boolean) => void;
	dispose: () => void;
}

function createHarness(sessionId: string, sendMessage: (message: unknown, options: unknown) => unknown): Harness {
	const events = createEventBus();
	let idle = true;
	const sent: Harness["sent"] = [];
	const warnings: string[] = [];
	const pi = {
		events,
		isHeld: () => false,
		on: (event: string, listener: (...args: unknown[]) => void) => events.on(event, listener),
		sendMessage: (message: unknown, options: unknown) => {
			const result = sendMessage(message, options);
			sent.push({ message, options });
			return result;
		},
	} as unknown as Parameters<typeof registerSubagentNotify>[0];
	const notifier = registerSubagentNotify(
		pi,
		{ currentSessionId: sessionId, completionOwnerId: COMPLETION_OWNER_ID },
		{
			batchConfig: { enabled: false },
			sendRegistry: createCompletionSendRegistry(),
			heartbeatIntervalMs: 0,
			isIdle: () => idle,
			warn: (message: string) => { warnings.push(message); },
		},
	);
	return {
		sent,
		warnings,
		notifier,
		emitSettled: (event: string, payload?: unknown) => events.emit(event, payload),
		setIdle: (value: boolean) => { idle = value; },
		dispose: () => notifier.dispose(),
	};
}

const completionFor = (sessionId: string, runId: string) => ({
	id: runId,
	runId,
	sessionId,
	completionOwnerId: COMPLETION_OWNER_ID,
	agent: "echo",
	success: true,
	summary: "done",
});

describe("level-triggered completion delivery (item 119)", () => {
	it("redelivers a lost first delivery on the idle re-scan, exactly once", async () => {
		const sessionId = "level-a";
		let calls = 0;
		const harness = createHarness(sessionId, () => {
			calls += 1;
			if (calls === 1) throw new Error("wake socket closed");
			return undefined;
		});
		try {
			const accepted = await harness.notifier.deliver(completionFor(sessionId, "run-lost"));
			assert.equal(accepted, false);
			assert.equal(harness.sent.length, 0);
			await harness.notifier.rescanPending("heartbeat");
			assert.equal(harness.sent.length, 1);
			await harness.notifier.rescanPending("heartbeat");
			await harness.notifier.rescanPending("turn-boundary");
			assert.equal(harness.sent.length, 1, "the re-scan must not duplicate a delivered wake");
		} finally {
			harness.dispose();
		}
	});

	it("leaves a visible warning with the run id and reason instead of silence", async () => {
		const sessionId = "level-b";
		const harness = createHarness(sessionId, () => { throw new Error("wake socket closed"); });
		try {
			await harness.notifier.deliver(completionFor(sessionId, "run-warned"));
			assert.ok(harness.warnings.length >= 1, "a failed delivery must warn visibly");
			assert.match(harness.warnings[0]!, /run-warned/);
			// The reason names the send outcome, never the raw error text (stderr stays private).
			assert.match(harness.warnings[0]!, /send threw Error/);
		} finally {
			harness.dispose();
		}
	});

	it("delivers a completion recorded while the parent was down on restore", async () => {
		const sessionId = "level-c";
		const failing = createHarness(sessionId, () => { throw new Error("parent down"); });
		try {
			await failing.notifier.deliver(completionFor(sessionId, "run-restore"));
			assert.equal(failing.sent.length, 0);
		} finally {
			failing.dispose();
		}
		const restored = createHarness(sessionId, () => undefined);
		try {
			restored.notifier.bindSession({ getSessionId: () => sessionId } as never);
			// The extension drives the restore trigger after the session id is bound.
			assert.equal(await restored.notifier.rescanPending("restore"), 1);
			assert.equal(restored.sent.length, 1, "restore must deliver the pending completion");
		} finally {
			restored.dispose();
		}
	});

	it("does not duplicate a wake when the original delivery succeeded", async () => {
		const sessionId = "level-d";
		const harness = createHarness(sessionId, () => undefined);
		try {
			const accepted = await harness.notifier.deliver(completionFor(sessionId, "run-ok"));
			assert.equal(accepted, true);
			assert.equal(harness.sent.length, 1);
			await harness.notifier.rescanPending("heartbeat");
			await harness.notifier.rescanPending("turn-boundary");
			harness.notifier.bindSession({ getSessionId: () => sessionId } as never);
			await new Promise((resolve) => setTimeout(resolve, 0));
			assert.equal(harness.sent.length, 1);
			assert.equal(harness.warnings.length, 0, "a successful delivery must not warn");
		} finally {
			harness.dispose();
		}
	});

	it("does not re-deliver early while the parent is mid-turn", async () => {
		const sessionId = "level-e";
		let calls = 0;
		const harness = createHarness(sessionId, () => {
			calls += 1;
			if (calls === 1) throw new Error("mid-turn race");
			return undefined;
		});
		try {
			await harness.notifier.deliver(completionFor(sessionId, "run-midturn"));
			harness.setIdle(false);
			await harness.notifier.rescanPending("heartbeat");
			assert.equal(harness.sent.length, 0, "a heartbeat re-scan must not fire mid-turn");
			harness.emitSettled("agent_settled");
			await new Promise((resolve) => setTimeout(resolve, 0));
			assert.equal(harness.sent.length, 1, "the turn boundary delivers the pending completion");
		} finally {
			harness.dispose();
		}
	});
});

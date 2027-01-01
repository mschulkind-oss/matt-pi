import { expect, it } from "vitest";
import { lazyStream } from "../src/api/lazy.ts";
import { streamSimple as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import { fauxAssistantMessage, type Model } from "../src/index.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";
import { getStreamBodyCompletion, registerStreamBodyCompletion } from "../src/utils/stream-body-completion.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-completions"> = {
	id: "body-completion",
	name: "Body completion",
	provider: "offline",
	api: "openai-completions",
	baseUrl: "https://example.test",
	input: ["text"],
	reasoning: false,
	contextWindow: 1000,
	maxTokens: 32,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function registerBody(stream: AssistantMessageEventStream, body: Promise<unknown>): () => void {
	let settle!: () => void;
	const settled = new Promise<void>((resolve) => {
		settle = resolve;
	});
	expect(registerStreamBodyCompletion(stream, body, settled)).toBe(true);
	return settle;
}

it("registers the real OpenAI Responses execution body independently of the result promise", async () => {
	const responseModel: Model<"openai-responses"> = {
		...model,
		api: "openai-responses",
		provider: "offline-responses",
		contextWindow: 10000,
	};
	const stream = streamOpenAIResponses(
		responseModel,
		normalizeContext({ messages: [{ role: "user", content: "offline", timestamp: Date.now() }] }),
		{
			apiKey: "offline-test-key",
			maxRetries: 0,
			fetch: async () => new Response(JSON.stringify({ error: { message: "offline fixture" } }), { status: 500 }),
		},
	);
	const completion = getStreamBodyCompletion(stream);
	expect(completion.state).toBe("registered");
	let resultDone = false;
	let resultDoneAtSettle: boolean | undefined;
	void stream.result().then(() => {
		resultDone = true;
	});
	if (completion.state === "registered") {
		void completion.settled.then(() => {
			resultDoneAtSettle = resultDone;
		});
	}
	const result = await stream.result();
	expect(result.stopReason).toBe("error");
	if (completion.state === "registered") {
		await completion.body;
		await expect(completion.settled).resolves.toBeUndefined();
		await expect(completion.settled).resolves.toBeUndefined();
		expect(resultDoneAtSettle).toBe(true);
	}
});

it("reports lazy setup failure separately from an unsupported producer", async () => {
	const failed = lazyStream(model, async () => {
		throw new Error("setup failed");
	});
	const pendingFailure = getStreamBodyCompletion(failed);
	expect(pendingFailure.state).toBe("pending");
	expect(Object.isFrozen(pendingFailure)).toBe(true);
	if (pendingFailure.state === "pending")
		await expect(pendingFailure.ready).resolves.toEqual({ state: "setup-failed" });
	expect((await failed.result()).stopReason).toBe("error");
	expect(getStreamBodyCompletion(failed).state).toBe("setup-failed");
	const unsupported = lazyStream(model, async () => new AssistantMessageEventStream());
	const pendingUnsupported = getStreamBodyCompletion(unsupported);
	expect(pendingUnsupported.state).toBe("pending");
	if (pendingUnsupported.state === "pending")
		await expect(pendingUnsupported.ready).resolves.toEqual({ state: "unsupported" });
	expect(getStreamBodyCompletion(unsupported).state).toBe("unsupported");
});

it("keeps exact body and settlement promises through lazy forwarding", async () => {
	let releaseBody!: () => void;
	const body = new Promise<void>((resolve) => {
		releaseBody = resolve;
	});
	const inner = new AssistantMessageEventStream();
	const settle = registerBody(inner, body);
	const middle = lazyStream(model, async () => inner);
	const lazy = lazyStream(model, async () => middle);
	const completion = getStreamBodyCompletion(lazy);
	expect(completion.state).toBe("pending");
	expect(Object.isFrozen(completion)).toBe(true);
	const ready = completion.state === "pending" ? await completion.ready : completion;
	expect(ready.state).toBe("registered");
	const bodyCompletion = ready.state === "registered" ? ready.body : Promise.resolve();
	const settledCompletion = ready.state === "registered" ? ready.settled : Promise.resolve();
	const innerCompletion = getStreamBodyCompletion(inner);
	if (ready.state === "registered" && innerCompletion.state === "registered") {
		expect(ready.body).toBe(body);
		expect(ready.settled).toBe(innerCompletion.settled);
	}
	const result = lazy.result();
	inner.push({ type: "done", reason: "stop", message: fauxAssistantMessage("done") });
	await expect(result).resolves.toMatchObject({ stopReason: "stop" });
	const events = [];
	for await (const event of lazy) events.push(event);
	expect(events).toHaveLength(1);
	let settled = false;
	settledCompletion.then(() => {
		settled = true;
	});
	await Promise.resolve();
	expect(settled).toBe(false);
	releaseBody();
	settle();
	await bodyCompletion;
	await settledCompletion;
	expect(settled).toBe(true);
});

it("keeps an inner body association through lazy forwarding failure", async () => {
	let releaseBody!: () => void;
	const body = new Promise<void>((resolve) => {
		releaseBody = resolve;
	});
	const inner = new AssistantMessageEventStream();
	const settle = registerBody(inner, body);
	inner[Symbol.asyncIterator] = () => ({
		next: async () => {
			throw new Error("forwarding failed");
		},
	});
	const outer = lazyStream(model, async () => inner);
	const pending = getStreamBodyCompletion(outer);
	expect(pending.state).toBe("pending");
	if (pending.state === "pending")
		await expect(pending.ready).resolves.toMatchObject({ state: "registered", version: 1 });
	await expect(outer.result()).resolves.toMatchObject({ stopReason: "error", errorMessage: "forwarding failed" });
	let bodySettled = false;
	const resolved = pending.state === "pending" ? await pending.ready : pending;
	if (resolved.state === "registered")
		resolved.settled.then(() => {
			bodySettled = true;
		});
	await Promise.resolve();
	expect(bodySettled).toBe(false);
	releaseBody();
	settle();
	await body;
});

it("keeps a rejected associated body promise observable without changing the stream result", async () => {
	const stream = new AssistantMessageEventStream();
	const failure = new Error("body cleanup failed");
	let rejectBody!: (error: Error) => void;
	const body = new Promise<void>((_resolve, reject) => {
		rejectBody = reject;
	});
	const settle = registerBody(stream, body);
	stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("canonical result") });
	await expect(stream.result()).resolves.toMatchObject({ stopReason: "stop" });
	const completion = getStreamBodyCompletion(stream);
	expect(completion.state).toBe("registered");
	if (completion.state === "registered") {
		rejectBody(failure);
		settle();
		await expect(completion.body).rejects.toBe(failure);
		await completion.settled;
	}
});

it("does not disrupt a producer's explicit handling of its original body rejection", async () => {
	const stream = new AssistantMessageEventStream();
	const failure = new Error("handled producer failure");
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	try {
		const body = Promise.reject(failure);
		const handled = body.catch((error: unknown) => error);
		const settle = registerBody(stream, body);
		const completion = getStreamBodyCompletion(stream);
		expect(completion.state).toBe("registered");
		if (completion.state === "registered") {
			expect(completion.body).toBe(body);
			expect(completion.settled).toBeDefined();
		}
		settle();
		await expect(handled).resolves.toBe(failure);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(unhandled).toEqual([]);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
});

it("refuses to certify a returned stream object reused for another invocation", () => {
	const stream = new AssistantMessageEventStream();
	const first = Promise.resolve();
	const second = Promise.resolve();
	expect(registerStreamBodyCompletion(stream, first, Promise.resolve())).toBe(true);
	const firstAssociation = getStreamBodyCompletion(stream);
	expect(firstAssociation.state).toBe("registered");
	expect(registerStreamBodyCompletion(stream, second, Promise.resolve())).toBe(false);
	expect(getStreamBodyCompletion(stream)).toEqual({ state: "unsupported" });
	if (firstAssociation.state === "registered") expect(firstAssociation.body).toBe(first);
});

it("fails closed when a legacy two-argument registration omits producer settlement", () => {
	const stream = new AssistantMessageEventStream();
	const body = Promise.resolve();
	expect(
		(registerStreamBodyCompletion as (stream: AssistantMessageEventStream, body: Promise<unknown>) => boolean)(
			stream,
			body,
		),
	).toBe(false);
	expect(getStreamBodyCompletion(stream)).toEqual({ state: "unsupported" });
});

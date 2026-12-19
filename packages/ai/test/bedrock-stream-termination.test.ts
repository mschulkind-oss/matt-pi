import { EventEmitter } from "node:events";
import { constants, createServer, type Http2Server, type ServerHttp2Session, type ServerHttp2Stream } from "node:http2";
import { EventStreamCodec } from "@smithy/core/event-streams";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stream as streamBedrock } from "../src/api/bedrock-converse-stream.ts";
import { getModel, normalizeContext } from "../src/compat.ts";
import type { AssistantMessage, Model } from "../src/types.ts";
import type { AssistantMessageDiagnostic } from "../src/utils/diagnostics.ts";

const MODEL_ID = "us.anthropic.claude-haiku-4-5-20251001-v1:0";
const REQUEST_ID = "offline-bedrock-request";
const codec = new EventStreamCodec(
	(value: Uint8Array) => new TextDecoder().decode(value),
	(value: string) => new TextEncoder().encode(value),
);

let server: Http2Server | undefined;
const sessions = new Set<ServerHttp2Session>();

afterEach(async () => {
	for (const session of sessions) session.destroy();
	sessions.clear();
	if (!server) return;
	await new Promise<void>((resolve, reject) => {
		server?.close((error) => (error ? reject(error) : resolve()));
	});
	server = undefined;
});

function encodeEvent(eventType: string, payload: object): Uint8Array {
	return codec.encode({
		headers: {
			":message-type": { type: "string", value: "event" },
			":event-type": { type: "string", value: eventType },
			":content-type": { type: "string", value: "application/json" },
		},
		body: new TextEncoder().encode(JSON.stringify(payload)),
	});
}

async function startEventServer(
	respond: (stream: ServerHttp2Stream) => void,
	nextStatus?: () => number,
): Promise<string> {
	server = createServer();
	server.on("session", (session) => sessions.add(session));
	server.on("stream", (stream) => {
		stream.respond({
			":status": nextStatus?.() ?? 200,
			"content-type": "application/vnd.amazon.eventstream",
			"x-amzn-requestid": REQUEST_ID,
		});
		respond(stream);
	});
	await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Expected TCP test server address");
	return `http://127.0.0.1:${address.port}`;
}

function makeModel(baseUrl: string): Model<"bedrock-converse-stream"> {
	return { ...(getModel("amazon-bedrock", MODEL_ID) as Model<"bedrock-converse-stream">), baseUrl };
}

function findTerminationDiagnostic(message: AssistantMessage): AssistantMessageDiagnostic | undefined {
	return message.diagnostics?.find((diagnostic) => diagnostic.type === "bedrock_stream_termination");
}

function findObservationDiagnostic(message: AssistantMessage): AssistantMessageDiagnostic | undefined {
	return message.diagnostics?.find((diagnostic) => diagnostic.type === "bedrock_stream_observation");
}

async function runStream(
	baseUrl: string,
	options: Parameters<typeof streamBedrock>[2] = {},
): Promise<AssistantMessage> {
	return streamBedrock(
		makeModel(baseUrl),
		normalizeContext({ messages: [{ role: "user", content: "offline fixture", timestamp: Date.now() }] }),
		{
			cacheRetention: "none",
			env: { AWS_BEDROCK_SKIP_AUTH: "1" },
			...options,
		},
	).result();
}

describe("Bedrock premature stream diagnostics", () => {
	it("records diagnostics for complete frames ending under HTTP/2 CANCEL and retains partial content", async () => {
		const baseUrl = await startEventServer((stream) => {
			setTimeout(() => {
				stream.write(encodeEvent("messageStart", { role: "assistant" }));
				stream.write(
					encodeEvent("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "partial answer" } }),
					() => stream.close(constants.NGHTTP2_CANCEL),
				);
			}, 20);
		});

		const message = await runStream(baseUrl, {
			maxTokens: 77,
			onPayload: (payload) => {
				const command = payload as { inferenceConfig?: Record<string, unknown> } & Record<string, unknown>;
				return {
					...command,
					inferenceConfig: { ...command.inferenceConfig, maxTokens: 83 },
				};
			},
		});

		expect(message.stopReason).toBe("error");
		expect(message.content).toContainEqual({ type: "text", text: "partial answer" });
		expect(findTerminationDiagnostic(message)?.details).toMatchObject({
			requestId: REQUEST_ID,
			status: 200,
			requestedMaxTokens: 83,
			eventCount: 2,
			lastEventType: "contentBlockDelta",
			sawStop: false,
			sawUsage: false,
			bodyEnded: true,
		});
	});

	it("distinguishes a clean premature end from a transport reset", async () => {
		const baseUrl = await startEventServer((stream) => {
			stream.write(encodeEvent("messageStart", { role: "assistant" }));
			stream.end();
		});

		const message = await runStream(baseUrl);

		expect(message.stopReason).toBe("error");
		expect(findTerminationDiagnostic(message)?.details).toMatchObject({
			requestId: REQUEST_ID,
			status: 200,
			eventCount: 1,
			lastEventType: "messageStart",
			sawStop: false,
			sawUsage: false,
			bodyEnded: true,
		});
		expect(findTerminationDiagnostic(message)?.details).not.toHaveProperty("bodyResetCode");
	});

	it("does not succeed when the HTTP/2 body errors after messageStop but before usage", async () => {
		const baseUrl = await startEventServer((stream) => {
			setTimeout(() => {
				stream.on("error", () => {});
				stream.write(encodeEvent("messageStart", { role: "assistant" }));
				stream.write(encodeEvent("messageStop", { stopReason: "end_turn" }), () =>
					stream.destroy(new Error("offline HTTP/2 interruption")),
				);
			}, 20);
		});

		const message = await runStream(baseUrl);

		expect(message.stopReason).toBe("error");
		expect(findTerminationDiagnostic(message)?.details).toMatchObject({
			sawStop: true,
			sawUsage: false,
			bodyError: true,
			bodyResetCode: 2,
		});
	});

	it("observes interruption while an asynchronous response hook is still running", async () => {
		let responseStream: ServerHttp2Stream | undefined;
		const baseUrl = await startEventServer((stream) => {
			responseStream = stream;
			stream.on("error", () => {});
			stream.write(encodeEvent("messageStart", { role: "assistant" }));
		});
		const message = await runStream(baseUrl, {
			onResponse: async () => {
				if (!responseStream) throw new Error("Expected fixture response stream");
				responseStream.destroy(new Error("offline interruption during response hook"));
				await new Promise<void>((resolve) => setTimeout(resolve, 30));
			},
		});

		expect(message.stopReason).toBe("error");
		expect(findTerminationDiagnostic(message)?.details).toMatchObject({
			status: 200,
			requestId: REQUEST_ID,
			bodyError: true,
			bodyResetCode: 2,
		});
	});

	it.each(["closed", "retry-closed", "retry-complete"])(
		"settles and cleans response-body listeners (%s)",
		async (mode) => {
			const retry = mode !== "closed";
			const completed = mode === "retry-complete";
			const listeners: Array<{
				body: EventEmitter & { readableEnded?: boolean };
				event: string | symbol;
				listener: (...args: unknown[]) => void;
			}> = [];
			const prependListener = EventEmitter.prototype.prependListener;
			const spy = vi.spyOn(EventEmitter.prototype, "prependListener").mockImplementation(function (
				this: EventEmitter,
				event,
				listener,
			) {
				const body = this as EventEmitter & { rstCode?: unknown; respond?: unknown; readableEnded?: boolean };
				if (
					typeof body.rstCode === "number" &&
					typeof body.respond !== "function" &&
					(typeof event === "string" || typeof event === "symbol")
				) {
					listeners.push({ body, event, listener });
				}
				return prependListener.call(this, event, listener);
			});
			try {
				let attempts = 0;
				const baseUrl = await startEventServer(
					(stream) => {
						if (retry && attempts === 1) {
							stream.end(JSON.stringify({ __type: "ServiceUnavailableException", message: "offline retry" }));
							return;
						}
						stream.on("error", () => {});
						stream.write(encodeEvent("messageStart", { role: "assistant" }), () => {
							if (completed) {
								stream.end(encodeEvent("messageStop", { stopReason: "end_turn" }));
							} else {
								stream.destroy(new Error("offline close without end"));
							}
						});
					},
					() => {
						attempts++;
						return retry && attempts === 1 ? 503 : 200;
					},
				);
				const message = await runStream(baseUrl);
				expect(attempts).toBe(retry ? 2 : 1);
				expect(message.stopReason).toBe(completed ? "stop" : "error");
				const diagnostic = completed ? findObservationDiagnostic(message) : findTerminationDiagnostic(message);
				if (completed) {
					expect(diagnostic?.details).toHaveProperty("bodyEnded", true);
				} else {
					expect(diagnostic?.details).not.toHaveProperty("bodyEnded");
				}
				expect(diagnostic?.details).toHaveProperty("responseCount", retry ? 2 : 1);
				expect(listeners).toHaveLength(retry ? 8 : 4);
				expect(listeners.map(({ event }) => event)).toEqual(
					Array.from({ length: retry ? 2 : 1 }, () => ["end", "aborted", "error", "close"]).flat(),
				);
				expect(listeners.at(-1)?.body.readableEnded).toBe(completed);
				for (const { body, event, listener } of listeners) {
					expect(body.listeners(event)).not.toContain(listener);
				}
			} finally {
				spy.mockRestore();
			}
		},
	);

	it("retains received usage when the body fails after metadata", async () => {
		let responseStream: ServerHttp2Stream | undefined;
		const baseUrl = await startEventServer((stream) => {
			responseStream = stream;
			stream.on("error", () => {});
			stream.write(encodeEvent("messageStart", { role: "assistant" }));
			stream.write(encodeEvent("messageStop", { stopReason: "end_turn" }));
			stream.write(
				encodeEvent("metadata", {
					usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
					metrics: { latencyMs: 1 },
				}),
			);
		});
		const message = await runStream(baseUrl, {
			onProviderStreamEvent: (event) => {
				if (event && typeof event === "object" && "metadata" in event) {
					if (!responseStream) throw new Error("Expected fixture response stream");
					responseStream.destroy(new Error("offline interruption after usage"));
				}
			},
		});

		expect(message.stopReason).toBe("error");
		expect(message.usage).toMatchObject({ input: 4, output: 2, totalTokens: 6 });
		expect(findTerminationDiagnostic(message)?.details).toMatchObject({
			sawStop: true,
			sawUsage: true,
			bodyError: true,
			bodyResetCode: 2,
		});
	});

	it("records bounded output-limit evidence for reasoning-only results", async () => {
		const encryptedBytes = Buffer.from("offline opaque reasoning").toString("base64");
		const baseUrl = await startEventServer((stream) => {
			stream.write(encodeEvent("messageStart", { role: "assistant" }));
			stream.write(
				encodeEvent("contentBlockDelta", {
					contentBlockIndex: 0,
					delta: { reasoningContent: { redactedContent: encryptedBytes } },
				}),
			);
			stream.write(encodeEvent("contentBlockStop", { contentBlockIndex: 0 }));
			stream.write(encodeEvent("messageStop", { stopReason: "max_tokens" }));
			stream.write(
				encodeEvent("metadata", {
					usage: { inputTokens: 4, outputTokens: 0, totalTokens: 4 },
					metrics: { latencyMs: 1 },
				}),
			);
			stream.end();
		});
		const message = await runStream(baseUrl, { maxTokens: 87 });

		expect(message.stopReason).toBe("length");
		expect(message.rawStopReason).toBe("max_tokens");
		expect(message.content).toHaveLength(1);
		expect(message.content[0].type).toBe("thinking");
		expect(findTerminationDiagnostic(message)).toBeUndefined();
		expect(findObservationDiagnostic(message)?.details).toEqual({
			responseCount: 1,
			eventCount: 5,
			lastEventType: "metadata",
			terminalReason: "length",
			status: 200,
			requestId: REQUEST_ID,
			requestedMaxTokens: 87,
			sawStop: true,
			sawUsage: true,
			bodyEnded: true,
		});
		expect(JSON.stringify(message.diagnostics)).not.toContain(encryptedBytes);
		expect(JSON.stringify(message.diagnostics)).not.toContain("offline opaque reasoning");
	});

	it("keeps a complete stop and usage response successful when onResponse is absent", async () => {
		const baseUrl = await startEventServer((stream) => {
			stream.write(encodeEvent("messageStart", { role: "assistant" }));
			stream.write(encodeEvent("messageStop", { stopReason: "end_turn" }));
			stream.write(
				encodeEvent("metadata", {
					usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
					metrics: { latencyMs: 1 },
				}),
			);
			stream.end();
		});

		const message = await runStream(baseUrl, { maxTokens: 88 });

		expect(message.stopReason).toBe("stop");
		expect(message.usage).toMatchObject({ input: 4, output: 2, totalTokens: 6 });
		expect(findTerminationDiagnostic(message)).toBeUndefined();
		expect(findObservationDiagnostic(message)?.details).toMatchObject({
			terminalReason: "stop",
			requestId: REQUEST_ID,
			status: 200,
			requestedMaxTokens: 88,
			eventCount: 3,
			lastEventType: "metadata",
			sawStop: true,
			sawUsage: true,
			bodyEnded: true,
		});
	});

	it("treats caller cancellation as aborted rather than an error", async () => {
		const baseUrl = await startEventServer((stream) => {
			stream.write(encodeEvent("messageStart", { role: "assistant" }));
		});
		const controller = new AbortController();

		const message = await runStream(baseUrl, {
			signal: controller.signal,
			onProviderStreamEvent: (event) => {
				if (event && typeof event === "object" && "messageStart" in event) controller.abort();
			},
		});

		expect(message.stopReason).toBe("aborted");
		expect(findTerminationDiagnostic(message)).toBeUndefined();
		expect(findObservationDiagnostic(message)?.details).toMatchObject({
			terminalReason: "aborted",
			sawStop: false,
			sawUsage: false,
			eventCount: 1,
			lastEventType: "messageStart",
		});
	});
});

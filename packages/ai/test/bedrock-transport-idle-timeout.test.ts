import { createServer as createHttp1Server, type Server as Http1Server } from "node:http";
import { createServer as createHttp2Server, type Http2Server, type ServerHttp2Session } from "node:http2";
import { afterEach, describe, expect, it } from "vitest";
import { stream as streamBedrock } from "../src/api/bedrock-converse-stream.ts";
import { getModel, normalizeContext } from "../src/compat.ts";
import type { Model } from "../src/types.ts";
import {
	DEFAULT_HTTP_IDLE_TIMEOUT_MS,
	MAX_HTTP_IDLE_TIMEOUT_MS,
	resolveHttpIdleTimeoutMs,
} from "../src/utils/http-idle-timeout.ts";

const MODEL_ID = "us.anthropic.claude-haiku-4-5-20251001-v1:0";

/**
 * The two transports the adapter can be on. HTTP/2 is the SDK's default; HTTP/1.1 is what a proxy or
 * `AWS_BEDROCK_FORCE_HTTP1=1` selects, and it carries the bound on a different knob (`socketTimeout`
 * rather than `requestTimeout`), so both are driven here.
 */
type Transport = "http2" | "http1";
const TRANSPORTS: Transport[] = ["http2", "http1"];

let server: Http2Server | Http1Server | undefined;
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

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A Bedrock endpoint that answers nothing. The request opens, the server takes it and never
 * responds: exactly the stalled connection the bound exists for, and the shape that used to hold
 * the request open forever.
 */
async function startSilentServer(transport: Transport): Promise<string> {
	if (transport === "http2") {
		const http2 = createHttp2Server();
		http2.on("session", (session) => {
			sessions.add(session);
		});
		http2.on("stream", () => {});
		server = http2;
	} else {
		// No write, no end: the socket stays open with nothing on it.
		server = createHttp1Server(() => {});
	}
	await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Expected TCP test server address");
	return `http://127.0.0.1:${address.port}`;
}

/**
 * A Bedrock endpoint that responds and then keeps dribbling bytes: live, but never complete. A total
 * deadline kills this; an idle bound must not.
 */
async function startDribblingServer(transport: Transport, dribbleMs: number, everyMs: number): Promise<string> {
	const headers = { "content-type": "application/vnd.amazon.eventstream" };
	const startDribble = (write: (bytes: Buffer) => void) => {
		// A prelude that promises a 4096-byte message: the event-stream reader allocates it and waits
		// for the rest instead of failing, so the response stays open exactly like a slow-but-live
		// stream. Far fewer bytes than that arrive before the assertion, so nothing completes.
		write(Buffer.from([0, 0, 0x10, 0]));
		const timer = setInterval(() => write(Buffer.from([0])), everyMs);
		setTimeout(() => clearInterval(timer), dribbleMs).unref();
	};
	if (transport === "http2") {
		const http2 = createHttp2Server();
		http2.on("session", (session) => {
			sessions.add(session);
		});
		http2.on("stream", (stream) => {
			stream.respond({ ":status": 200, ...headers });
			startDribble((bytes) => stream.write(bytes));
		});
		server = http2;
	} else {
		server = createHttp1Server((_request, response) => {
			response.writeHead(200, headers);
			startDribble((bytes) => response.write(bytes));
		});
	}
	await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Expected TCP test server address");
	return `http://127.0.0.1:${address.port}`;
}

function bedrockModel(baseUrl: string): Model<"bedrock-converse-stream"> {
	const baseModel = getModel("amazon-bedrock", MODEL_ID) as Model<"bedrock-converse-stream">;
	return { ...baseModel, baseUrl };
}

function requestOptions(transport: Transport, timeoutMs: number) {
	return {
		cacheRetention: "none" as const,
		env: {
			AWS_BEDROCK_SKIP_AUTH: "1",
			...(transport === "http1" ? { AWS_BEDROCK_FORCE_HTTP1: "1" } : {}),
		},
		timeoutMs,
	};
}

function context() {
	return normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: Date.now() }] });
}

describe("Bedrock transport idle bound", () => {
	/**
	 * The regression this pins: `@smithy`'s handlers were created with no requestTimeout and no
	 * socketTimeout, so a connection that stopped moving bytes held the request open forever. On a
	 * `platform: "aws-bedrock"` session that was the only ceiling left, because the fetch
	 * dispatcher's `bodyTimeout`/`headersTimeout` never applies to this transport.
	 */
	it.each(TRANSPORTS)(
		"fails a %s request that idles past the configured bound instead of hanging",
		async (transport) => {
			const baseUrl = await startSilentServer(transport);
			const startedAt = Date.now();

			const result = await streamBedrock(bedrockModel(baseUrl), context(), requestOptions(transport, 250)).result();

			const elapsed = Date.now() - startedAt;
			expect(result.stopReason).toBe("error");
			// The bound itself reports, so a green here cannot come from an unrelated failure.
			expect(String(result.errorMessage)).toMatch(/(no activity|inactivity) for \d+ ms|timed out after \d+ ms/i);
			expect(String(result.errorMessage)).toContain("250");
			// The SDK retries a transport timeout, so the floor is one bound and the ceiling is a few.
			expect(elapsed).toBeGreaterThanOrEqual(200);
			expect(elapsed).toBeLessThan(20_000);
		},
	);

	/**
	 * The other half of "idle bound, not a request deadline": a response that keeps delivering is
	 * never killed, however long the whole exchange takes. A total deadline passes the test above
	 * and fails this one.
	 */
	it.each(TRANSPORTS)("leaves a slow-but-live %s response open past the bound", async (transport) => {
		// A second of bound against a byte every 100 ms, watched for 1.5x the bound: the gap a
		// stalled scheduler would have to open before this test itself could mistake it for
		// silence is 900 ms, which is what keeps it a test of the bound and not of the machine.
		const boundMs = 1_000;
		const baseUrl = await startDribblingServer(transport, boundMs * 1.5, boundMs / 10);
		let settled = false;
		const resultPromise = streamBedrock(bedrockModel(baseUrl), context(), requestOptions(transport, boundMs))
			.result()
			.finally(() => {
				settled = true;
			});

		await sleep(boundMs * 1.5);
		expect(settled).toBe(false);

		// Ending the response is the test's own teardown, not a verdict about the bound.
		for (const session of sessions) session.destroy();
		await resultPromise;
	});

	it("resolves the bound from the caller's timeout, the shared default, and an explicit disable", () => {
		expect(resolveHttpIdleTimeoutMs(undefined)).toBe(DEFAULT_HTTP_IDLE_TIMEOUT_MS);
		expect(resolveHttpIdleTimeoutMs(0)).toBe(0);
		expect(resolveHttpIdleTimeoutMs(1_500)).toBe(1_500);
		expect(resolveHttpIdleTimeoutMs(1_500.9)).toBe(1_500);
		// A negative or non-finite value is not a bound anyone can mean; the default is still a bound.
		expect(resolveHttpIdleTimeoutMs(-1)).toBe(DEFAULT_HTTP_IDLE_TIMEOUT_MS);
		expect(resolveHttpIdleTimeoutMs(Number.NaN)).toBe(DEFAULT_HTTP_IDLE_TIMEOUT_MS);
		// Node timers overflow above this and would fire almost immediately.
		expect(resolveHttpIdleTimeoutMs(Number.MAX_SAFE_INTEGER)).toBe(MAX_HTTP_IDLE_TIMEOUT_MS);
	});
});

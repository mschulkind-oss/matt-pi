import { createServer, type Http2Server, type IncomingHttpHeaders, type ServerHttp2Session } from "node:http2";
import { afterEach, describe, expect, it } from "vitest";
import { stream as streamBedrock } from "../src/api/bedrock-converse-stream.ts";
import { getModel, normalizeContext } from "../src/compat.ts";
import type { Model } from "../src/types.ts";

const MODEL_ID = "us.anthropic.claude-haiku-4-5-20251001-v1:0";

/**
 * The `User-Agent` pi's coding agent adds to every provider request through
 * `transformHeaders`, which reaches this API as an ordinary caller header.
 */
const PI_USER_AGENT = "pi/1.4.0 (linux; node/v24.19.0; x64)";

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

async function startBedrockHttp2Server(): Promise<{ baseUrl: string; requests: IncomingHttpHeaders[] }> {
	const requests: IncomingHttpHeaders[] = [];
	server = createServer();
	server.on("session", (session) => {
		sessions.add(session);
	});
	server.on("stream", (stream, headers) => {
		requests.push(headers);
		stream.respond({ ":status": 200, "content-type": "application/vnd.amazon.eventstream" });
		stream.end();
	});

	await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Expected TCP test server address");
	return { baseUrl: `http://127.0.0.1:${address.port}`, requests };
}

describe("bedrock user-agent over HTTP/2", () => {
	/**
	 * The regression this pins: the caller header used to be written beside the SDK's own
	 * `user-agent`, and Node's HTTP/2 client refused the request before it left with
	 * `ERR_HTTP2_HEADER_SINGLE_VALUE: Header field "user-agent" must only have a single
	 * value` -- every Bedrock call failed ~50 ms in. The request reaching the server at all
	 * is the fix; one `user-agent` field carrying pi is the property that matters.
	 */
	it("sends exactly one user-agent header when the caller also supplies one", async () => {
		const baseModel = getModel("amazon-bedrock", MODEL_ID) as Model<"bedrock-converse-stream">;
		const { baseUrl, requests } = await startBedrockHttp2Server();
		const model = { ...baseModel, baseUrl };

		const result = await streamBedrock(
			model,
			normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: Date.now() }] }),
			{
				cacheRetention: "none",
				// The AWS SDK's NodeHttp2Handler is the default transport; keep it so the
				// duplicate-header refusal is the one production sees.
				env: { AWS_BEDROCK_SKIP_AUTH: "1" },
				headers: { "User-Agent": PI_USER_AGENT },
			},
		).result();

		// An empty event stream is expected to end in an error; the assertions below are
		// about the request the server received, not about the response.
		expect(result.stopReason).toBe("error");
		expect(requests).toHaveLength(1);

		const headers = requests[0];
		const userAgent = headers["user-agent"];
		expect(typeof userAgent).toBe("string");
		// The SDK's user agent stands, and it already names pi through `customUserAgent`.
		expect(String(userAgent)).toMatch(/^aws-sdk-js\/\S+/);
		expect(String(userAgent)).toMatch(/(^| )pi\/\d+\.\d+\.\d+/);
		// The SDK's user agent is also mirrored into the header it signs.
		expect(String(headers["x-amz-user-agent"])).toMatch(/(^| )pi\/\d+\.\d+\.\d+/);
	});
});

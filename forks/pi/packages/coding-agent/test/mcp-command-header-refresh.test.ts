import { McpAuthRequiredError } from "@earendil-works/pi-mcp";
import { describe, expect, it } from "vitest";
import { createInMemoryTransportPair } from "../../mcp/src/transports/in-memory.ts";
import type { McpOAuthCredentialStore } from "../src/extensions/mcp/oauth.ts";
import { McpServerConnection } from "../src/extensions/mcp/runtime.ts";

function makeEntry(authHeader: string) {
	return {
		name: "slack",
		source: "/tmp/mcp.json",
		scope: "global" as const,
		config: {
			url: "https://mcp.slack.com/mcp",
			headers: { Authorization: authHeader },
		},
	};
}

const dummyCredentials = { forServer: () => ({}) } as unknown as McpOAuthCredentialStore;

function makeTransportFactory(failAttempts: Set<number>, onConnect: (n: number) => void) {
	let connects = 0;
	return () => {
		const attempt = ++connects;
		onConnect(attempt);
		const { client, server } = createInMemoryTransportPair();
		const origSend = client.send.bind(client);
		client.send = async (msg: any) => {
			if (msg.method === "tools/call" && failAttempts.has(attempt)) {
				throw new McpAuthRequiredError(new Response("expired", { status: 401 }), "expired");
			}
			return origSend(msg);
		};
		server.onMessage(async (msg: any) => {
			if (msg.method === "initialize") {
				await server.send({
					jsonrpc: "2.0",
					id: msg.id,
					result: {
						protocolVersion: "2025-11-25",
						capabilities: { tools: {} },
						serverInfo: { name: "slack", version: "1" },
					},
				});
			} else if (msg.method === "tools/list") {
				await server.send({
					jsonrpc: "2.0",
					id: msg.id,
					result: { tools: [{ name: "search", inputSchema: { type: "object" } }] },
				});
			} else if (msg.method === "tools/call") {
				await server.send({
					jsonrpc: "2.0",
					id: msg.id,
					result: { content: [{ type: "text", text: `ok-attempt-${attempt}` }] },
				});
			}
		});
		void server.start();
		return client;
	};
}

describe("McpServerConnection command-header 401 auto-refresh", () => {
	it("reconnects once on 401 when the server uses a !command header", async () => {
		let connects = 0;
		const conn = new McpServerConnection({
			entry: makeEntry("!yolo mcp-auth header slack"),
			cwd: "/tmp",
			credentials: dummyCredentials,
			onTools: () => {},
			createTransport: makeTransportFactory(new Set([1]), (n) => {
				connects = n;
			}),
		});
		const res = await conn.callTool("search", {}, {});
		expect(connects).toBe(2);
		expect(res.content[0]).toEqual({ type: "text", text: "ok-attempt-2" });
		await conn.close();
	});

	it("does not loop if the refreshed !command header still returns 401", async () => {
		let connects = 0;
		const conn = new McpServerConnection({
			entry: makeEntry("!yolo mcp-auth header slack"),
			cwd: "/tmp",
			credentials: dummyCredentials,
			onTools: () => {},
			createTransport: makeTransportFactory(new Set([1, 2]), (n) => {
				connects = n;
			}),
		});
		await expect(conn.callTool("search", {}, {})).rejects.toBeInstanceOf(McpAuthRequiredError);
		expect(connects).toBe(2);
		await conn.close();
	});

	it("does not reconnect on 401 for static (non-command) headers", async () => {
		let connects = 0;
		const conn = new McpServerConnection({
			entry: makeEntry("Bearer static-token"),
			cwd: "/tmp",
			credentials: dummyCredentials,
			onTools: () => {},
			createTransport: makeTransportFactory(new Set([1]), (n) => {
				connects = n;
			}),
		});
		await expect(conn.callTool("search", {}, {})).rejects.toBeInstanceOf(McpAuthRequiredError);
		expect(connects).toBe(1);
		await conn.close();
	});
});

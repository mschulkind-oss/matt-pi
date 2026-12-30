import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const RESOLVER_PATH = join(REPO_ROOT, "tests/helpers/pi-sdk-resolver.mjs");
const CLI_PATH = join(REPO_ROOT, "forks/pi/packages/coding-agent/src/cli.ts");
const CODEX_API_PATH = join(REPO_ROOT, "forks/pi/packages/ai/src/api/openai-codex-responses.ts");

function mockCodexJwt(accountId = "acc_test") {
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
		"utf8",
	).toString("base64url");
	return `aaa.${payload}.bbb`;
}

function encodeWsTextFrame(text) {
	const payload = Buffer.from(text, "utf8");
	const len = payload.length;
	if (len < 126) {
		return Buffer.concat([Buffer.from([0x81, len]), payload]);
	}
	const header = Buffer.alloc(4);
	header[0] = 0x81;
	header[1] = 126;
	header.writeUInt16BE(len, 2);
	return Buffer.concat([header, payload]);
}

function parseWsFrames(buffer, onFrame) {
	let offset = 0;
	while (offset + 2 <= buffer.length) {
		const b0 = buffer[offset];
		const b1 = buffer[offset + 1];
		const opcode = b0 & 0x0f;
		const masked = (b1 & 0x80) !== 0;
		let len = b1 & 0x7f;
		let pos = offset + 2;
		if (len === 126) {
			if (pos + 2 > buffer.length) break;
			len = buffer.readUInt16BE(pos);
			pos += 2;
		} else if (len === 127) {
			if (pos + 8 > buffer.length) break;
			len = Number(buffer.readBigUInt64BE(pos));
			pos += 8;
		}
		const maskOffset = pos;
		if (masked) pos += 4;
		if (pos + len > buffer.length) break;
		const data = Buffer.from(buffer.subarray(pos, pos + len));
		if (masked) {
			const mask = buffer.subarray(maskOffset, maskOffset + 4);
			for (let i = 0; i < data.length; i++) {
				data[i] ^= mask[i % 4];
			}
		}
		onFrame(opcode, data);
		offset = pos + len;
	}
	return buffer.subarray(offset);
}

function startMockCodexWsServer({ echoClose = false, closeAfterComplete = false } = {}) {
	const sockets = new Set();
	const server = http.createServer((_req, res) => {
		res.writeHead(404);
		res.end();
	});

	server.on("upgrade", (req, socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));

		const key = req.headers["sec-websocket-key"];
		const accept = createHash("sha1")
			.update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
			.digest("base64");
		socket.write(
			`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
		);

		let pending = Buffer.alloc(0);
		socket.on("data", (chunk) => {
			pending = Buffer.concat([pending, chunk]);
			pending = parseWsFrames(pending, (opcode) => {
				if (opcode === 0x01) {
					const events = [
						{ type: "response.created", response: { id: "resp_1", status: "in_progress" } },
						{
							type: "response.output_item.added",
							item: { id: "item_1", type: "message", role: "assistant", content: [] },
						},
						{ type: "response.content_part.added", item_id: "item_1", content_index: 0, part: { type: "output_text", text: "" } },
						{ type: "response.output_text.delta", item_id: "item_1", content_index: 0, delta: "ok" },
						{ type: "response.output_text.done", item_id: "item_1", content_index: 0, text: "ok" },
						{
							type: "response.content_part.done",
							item_id: "item_1",
							content_index: 0,
							part: { type: "output_text", text: "ok" },
						},
						{
							type: "response.output_item.done",
							item: {
								id: "item_1",
								type: "message",
								role: "assistant",
								status: "completed",
								content: [{ type: "output_text", text: "ok" }],
							},
						},
						{
							type: "response.completed",
							response: {
								id: "resp_1",
								status: "completed",
								usage: {
									input_tokens: 10,
									output_tokens: 2,
									total_tokens: 12,
									input_tokens_details: { cached_tokens: 0 },
								},
							},
						},
					];
					for (const evt of events) {
						socket.write(encodeWsTextFrame(JSON.stringify(evt)));
					}
					if (closeAfterComplete) {
						setImmediate(() => {
							if (!socket.writableEnded) socket.end(Buffer.from([0x88, 0x02, 0x03, 0xe8]));
						});
					}
				} else if (opcode === 0x08 && echoClose) {
					if (!socket.writableEnded) socket.end(Buffer.from([0x88, 0x02, 0x03, 0xe8]));
				}
			});
		});
	});

	return new Promise((resolveListen) => {
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			resolveListen({
				port: addr.port,
				close: () => {
					for (const s of sockets) s.destroy();
					return new Promise((r) => server.close(() => r()));
				},
			});
		});
	});
}

test("headless pi print mode exits cleanly on Codex WebSocket completion without hanging", async () => {
	const srv = await startMockCodexWsServer({ echoClose: false });
	const tempDir = mkdtempSync(join(tmpdir(), "pi-codex-exit-"));
	try {
		const token = mockCodexJwt();
		writeFileSync(
			join(tempDir, "models.json"),
			JSON.stringify({
				providers: {
					"openai-codex": {
						baseUrl: `http://127.0.0.1:${srv.port}/backend-api`,
						api: "openai-codex-responses",
						apiKey: token,
						models: [
							{
								id: "gpt-5.3-codex",
								name: "gpt-5.3-codex",
								reasoning: true,
								input: ["text"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 200000,
								maxTokens: 16384,
							},
						],
					},
				},
			}),
		);

		const child = spawn(
			process.execPath,
			[
				"--import",
				RESOLVER_PATH,
				CLI_PATH,
				"--no-extensions",
				"--no-skills",
				"--no-prompt-templates",
				"--no-themes",
				"--no-session",
				"--provider",
				"openai-codex",
				"--model",
				"gpt-5.3-codex",
				"-p",
				"hi",
			],
			{
				cwd: REPO_ROOT,
				env: {
					...process.env,
					HOME: tempDir,
					PI_CODING_AGENT_DIR: tempDir,
					PI_OFFLINE: "1",
				},
				stdio: ["ignore", "pipe", "pipe"],
			},
		);

		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => {
			stdout += d.toString();
		});
		child.stderr.on("data", (d) => {
			stderr += d.toString();
		});

		const result = await new Promise((resolveExit) => {
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				resolveExit({ timedOut: true, code: null, signal: "SIGKILL" });
			}, 120000);
			child.once("exit", (code, signal) => {
				clearTimeout(timer);
				resolveExit({ timedOut: false, code, signal });
			});
		});

		assert.equal(result.timedOut, false, `pi hung after completion; stdout=${stdout} stderr=${stderr}`);
		assert.equal(result.code, 0, `expected exit 0, got ${result.code}; stderr=${stderr}`);
		assert.match(stdout, /ok/);
	} finally {
		await srv.close();
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test("cached Codex WebSocket idle timer is unref'd and does not hold the event loop open", async () => {
	const srv = await startMockCodexWsServer({ echoClose: true, closeAfterComplete: true });
	try {
		const token = mockCodexJwt();
		const script = `
			import { streamSimple } from ${JSON.stringify(CODEX_API_PATH)};
			const model = {
				id: "gpt-5.3-codex",
				name: "gpt-5.3-codex",
				api: "openai-codex-responses",
				provider: "openai-codex",
				baseUrl: "http://127.0.0.1:${srv.port}/backend-api",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200000,
				maxTokens: 16384,
			};
			const s = streamSimple(
				model,
				{ messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
				{ apiKey: ${JSON.stringify(token)}, sessionId: "idle-timer-test", transport: "websocket" },
			);
			for await (const _ of s) {}
		`;
		const child = spawn(
			process.execPath,
			["--import", RESOLVER_PATH, "--input-type=module", "-e", script],
			{ cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
		);
		let stderr = "";
		child.stderr.on("data", (d) => {
			stderr += d.toString();
		});
		const result = await new Promise((resolveExit) => {
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				resolveExit({ timedOut: true, code: null });
			}, 20000);
			child.once("exit", (code) => {
				clearTimeout(timer);
				resolveExit({ timedOut: false, code });
			});
		});
		assert.equal(result.timedOut, false, `idleTimer held event loop open; stderr=${stderr}`);
		assert.equal(result.code, 0, `expected exit 0, got ${result.code}; stderr=${stderr}`);
	} finally {
		await srv.close();
	}
});

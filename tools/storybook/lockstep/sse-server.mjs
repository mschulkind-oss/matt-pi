// Deterministic scripted Anthropic Messages SSE server for the lockstep harness.
//
// One in-process HTTP server on 127.0.0.1 (ephemeral port) serves two sides at once:
// real Pi Core talks to /side/pi/*, and pi-native-tui (backed by pi --mode rpc) talks to
// /side/native/*. Each side has its own FIFO queue of scripted responses, so both sides
// replay the same fixture without seeing each other's traffic.
//
// Responses are plain data (see message, rateLimited, invalidRequest, compactionSummary).
// A message response is a list of blocks (thinking, text, tool_use) plus gate markers. A
// gate marker pauses the stream at that point until the test calls release(side, name);
// awaitHold(side, name) resolves once a stream has reached that gate. Gates are keyed per
// side, so holding the pi stream never blocks the native stream.
//
// Glossary:
// - SSE: server-sent events, the "event:"/"data:" framed stream Anthropic uses for streaming.
// - Messages API: the /v1/messages endpoint that Pi's anthropic-messages client calls.

import http from "node:http";

export const SIDES = Object.freeze(["pi", "native"]);

const CHUNK_CHARS = 12;
const SCRIPTED_MODEL = "lockstep-scripted";

// ---- Response builders (pure data) ----

export function textBlock(text) {
	return { type: "text", text };
}

export function thinkingBlock(text, { signature = "lockstep-signature" } = {}) {
	return { type: "thinking", text, signature };
}

export function toolUseBlock(name, input, { id = `toolu_lockstep_${name}` } = {}) {
	return { type: "tool_use", id, name, input };
}

/** A hold point: the stream pauses here until release(side, name). */
export function gate(name) {
	return { type: "gate", name };
}

export function message(blocks, { stopReason, inputTokens = 42, outputTokens = 17 } = {}) {
	return { kind: "message", blocks, stopReason, inputTokens, outputTokens };
}

/** A summary reply for a compaction request: plain assistant text, no tool use. */
export function compactionSummary(summary, options) {
	return message([textBlock(summary)], options);
}

/** HTTP 429 with an Anthropic rate_limit_error body. Pi's agent-level retry matches 429. */
export function rateLimited({ retryAfterSeconds } = {}) {
	return {
		kind: "error",
		status: 429,
		errorType: "rate_limit_error",
		text: "scripted throttle",
		retryAfterSeconds,
	};
}

/**
 * HTTP 400 with an invalid_request_error body. The text deliberately avoids the words and
 * status codes that Pi's retry pattern matches, so Pi treats it as a fatal error.
 */
export function invalidRequest({ text = "scripted invalid request" } = {}) {
	return { kind: "error", status: 400, errorType: "invalid_request_error", text };
}

// ---- Stream planning (pure, unit-testable) ----

function chunks(text, size = CHUNK_CHARS) {
	const out = [];
	for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
	return out;
}

/**
 * Turn a message spec into an ordered list of items. An item is either { event, data }
 * (one SSE frame) or { gate } (a hold point). The list follows the Anthropic Messages
 * streaming order: message_start, then per block content_block_start, deltas, and
 * content_block_stop, then message_delta and message_stop.
 */
export function planMessage(spec, { id, model = SCRIPTED_MODEL } = {}) {
	const items = [];
	const frame = (event, data) => items.push({ event, data });
	const contentBlocks = spec.blocks.filter((block) => block.type !== "gate");
	const lastType = contentBlocks.at(-1)?.type;
	const stopReason = spec.stopReason ?? (lastType === "tool_use" ? "tool_use" : "end_turn");

	frame("message_start", {
		type: "message_start",
		message: {
			id,
			type: "message",
			role: "assistant",
			model,
			content: [],
			stop_reason: null,
			stop_sequence: null,
			usage: {
				input_tokens: spec.inputTokens,
				output_tokens: 0,
				cache_creation_input_tokens: 0,
				cache_read_input_tokens: 0,
			},
		},
	});

	let index = 0;
	for (const block of spec.blocks) {
		if (block.type === "gate") {
			items.push({ gate: block.name });
			continue;
		}
		if (block.type === "thinking") {
			frame("content_block_start", {
				type: "content_block_start",
				index,
				content_block: { type: "thinking", thinking: "", signature: "" },
			});
			for (const piece of chunks(block.text)) {
				frame("content_block_delta", {
					type: "content_block_delta",
					index,
					delta: { type: "thinking_delta", thinking: piece },
				});
			}
			frame("content_block_delta", {
				type: "content_block_delta",
				index,
				delta: { type: "signature_delta", signature: block.signature },
			});
		} else if (block.type === "text") {
			frame("content_block_start", {
				type: "content_block_start",
				index,
				content_block: { type: "text", text: "" },
			});
			for (const piece of chunks(block.text)) {
				frame("content_block_delta", {
					type: "content_block_delta",
					index,
					delta: { type: "text_delta", text: piece },
				});
			}
		} else if (block.type === "tool_use") {
			frame("content_block_start", {
				type: "content_block_start",
				index,
				content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
			});
			for (const piece of chunks(JSON.stringify(block.input))) {
				frame("content_block_delta", {
					type: "content_block_delta",
					index,
					delta: { type: "input_json_delta", partial_json: piece },
				});
			}
		} else {
			throw new Error(`unknown block type: ${block.type}`);
		}
		frame("content_block_stop", { type: "content_block_stop", index });
		index += 1;
	}

	frame("message_delta", {
		type: "message_delta",
		delta: { stop_reason: stopReason, stop_sequence: null },
		usage: { output_tokens: spec.outputTokens },
	});
	frame("message_stop", { type: "message_stop" });
	return items;
}

// ---- Server ----

function deferred() {
	let resolve;
	const promise = new Promise((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function sseFrame(event, data) {
	return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function assertSide(side) {
	if (!SIDES.includes(side)) throw new Error(`unknown lockstep side: ${side}`);
}

function readBody(req) {
	return new Promise((resolve, reject) => {
		const parts = [];
		req.on("data", (part) => parts.push(part));
		req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
		req.on("error", reject);
	});
}

/**
 * Start the scripted server.
 *
 * @param {{ scripts?: Partial<Record<"pi" | "native", object[]>> }} options
 *   FIFO response queues per side. Each POST to /side/<side>/…/messages pops one entry.
 * @returns {Promise<object>} handle with baseUrl, enqueue, requests, awaitHold, release, close.
 */
export async function startSseServer({ scripts = {} } = {}) {
	const queues = { pi: [], native: [] };
	for (const side of SIDES) queues[side].push(...(scripts[side] ?? []));
	const requests = [];
	const gates = new Map();

	const gateFor = (side, name) => {
		const key = `${side}:${name}`;
		if (!gates.has(key)) gates.set(key, { reached: deferred(), released: deferred() });
		return gates.get(key);
	};

	const sendJson = (res, status, body, headers = {}) => {
		res.writeHead(status, { "content-type": "application/json", ...headers });
		res.end(JSON.stringify(body));
	};

	const errorBody = (type, text) => ({ type: "error", error: { type, message: text } });

	async function handle(req, res) {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const route = /^\/side\/(pi|native)\/(.+)$/.exec(url.pathname);
		if (!route || !url.pathname.endsWith("/messages")) {
			return sendJson(res, 404, errorBody("not_found_error", "unknown lockstep route"));
		}
		if (req.method !== "POST") {
			return sendJson(res, 405, errorBody("invalid_request_error", "POST only"));
		}
		const side = route[1];
		const raw = await readBody(req);
		let parsed = null;
		try {
			parsed = raw ? JSON.parse(raw) : null;
		} catch {
			parsed = null;
		}
		requests.push({ side, path: url.pathname, body: parsed });

		const spec = queues[side].shift();
		if (!spec) {
			return sendJson(res, 404, errorBody("not_found_error", `lockstep script exhausted for side ${side}`));
		}
		if (spec.kind === "error") {
			const headers = spec.retryAfterSeconds === undefined
				? {}
				: { "retry-after": String(spec.retryAfterSeconds) };
			return sendJson(res, spec.status, errorBody(spec.errorType, spec.text), headers);
		}

		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
			connection: "keep-alive",
		});
		const id = `msg_lockstep_${side}_${requests.filter((r) => r.side === side).length}`;
		for (const item of planMessage(spec, { id, model: parsed?.model ?? SCRIPTED_MODEL })) {
			if ("gate" in item) {
				const hold = gateFor(side, item.gate);
				hold.reached.resolve();
				await hold.released.promise;
				continue;
			}
			res.write(sseFrame(item.event, item.data));
		}
		res.end();
	}

	const server = http.createServer((req, res) => {
		res.on("error", () => {});
		handle(req, res).catch(() => {
			if (!res.headersSent) res.writeHead(500);
			res.end();
		});
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const { port } = server.address();

	return {
		port,
		baseUrl(side) {
			assertSide(side);
			return `http://127.0.0.1:${port}/side/${side}`;
		},
		enqueue(side, ...specs) {
			assertSide(side);
			queues[side].push(...specs);
		},
		requests() {
			return requests.map((entry) => ({ ...entry }));
		},
		/** Resolves once a stream on this side has reached the named gate; rejects after timeoutMs. */
		awaitHold(side, name, { timeoutMs = 20_000 } = {}) {
			assertSide(side);
			let timer = null;
			const timeout = new Promise((_, reject) => {
				timer = setTimeout(() => {
					reject(new Error(`${side} side never reached hold "${name}" within ${timeoutMs} ms`));
				}, timeoutMs);
				timer.unref?.();
			});
			const reached = gateFor(side, name).reached.promise.then(() => {
				clearTimeout(timer);
			});
			return Promise.race([reached, timeout]);
		},
		/** Lets a held stream continue. Safe to call before the stream reaches the gate. */
		release(side, name) {
			assertSide(side);
			gateFor(side, name).released.resolve();
		},
		async close() {
			for (const hold of gates.values()) hold.released.resolve();
			await new Promise((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			});
		},
	};
}

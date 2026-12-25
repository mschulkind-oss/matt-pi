import assert from "node:assert/strict";
import test from "node:test";
import { FIXTURE_NAMES, dualFixtureScripts } from "../../tools/storybook/lockstep/fixtures.mjs";
import harnessDefault, { dialogCommands, harnessExtension, LOCKSTEP_BASE_URL_ENV } from "../../tools/storybook/lockstep/harness-ext.mjs";
import {
	compactionSummary,
	gate,
	invalidRequest,
	message,
	rateLimited,
	startSseServer,
	textBlock,
	thinkingBlock,
	toolUseBlock,
} from "../../tools/storybook/lockstep/sse-server.mjs";

const BODY = { model: "lockstep-scripted", stream: true, messages: [] };

function post(server, side, body = BODY) {
	return fetch(`${server.baseUrl(side)}/v1/messages`, {
		method: "POST",
		headers: { "content-type": "application/json", "x-api-key": "lockstep-scripted" },
		body: JSON.stringify(body),
	});
}

// Parses SSE frames the way an event-stream client does: "event:" and "data:" lines per frame.
function parseSse(text) {
	return text
		.split("\n\n")
		.filter(Boolean)
		.map((frame) => {
			const lines = frame.split("\n");
			const event = lines.find((line) => line.startsWith("event: ")).slice("event: ".length);
			const data = JSON.parse(lines.find((line) => line.startsWith("data: ")).slice("data: ".length));
			return { event, data };
		});
}

// Joins the text_delta pieces of a streamed reply, so assertions see the whole text.
async function streamedText(response) {
	return parseSse(await response.text())
		.filter((entry) => entry.event === "content_block_delta" && entry.data.delta.type === "text_delta")
		.map((entry) => entry.data.delta.text)
		.join("");
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("each side is served under its own prefix and unknown routes are 404", async () => {
	const server = await startSseServer({
		scripts: { pi: [message([textBlock("from pi")])], native: [message([textBlock("from native")])] },
	});
	try {
		assert.match(await streamedText(await post(server, "native")), /from native/);
		assert.match(await streamedText(await post(server, "pi")), /from pi/);
		const unknown = await fetch(`http://127.0.0.1:${server.port}/side/other/v1/messages`, { method: "POST" });
		assert.equal(unknown.status, 404);
		// Unknown routes are rejected before they are recorded, so only the two routed requests show up.
		assert.equal(server.requests().length, 2);
	} finally {
		await server.close();
	}
});

test("a hold on the pi side does not block the native side, and release lets the held stream finish", async () => {
	const server = await startSseServer({
		scripts: {
			pi: [message([gate("hold-thinking"), textBlock("pi finished")])],
			native: [message([textBlock("native finished")])],
		},
	});
	try {
		const piDone = post(server, "pi").then(streamedText);
		await server.awaitHold("pi", "hold-thinking");

		assert.match(await streamedText(await post(server, "native")), /native finished/);

		let piSettled = false;
		piDone.then(() => {
			piSettled = true;
		});
		await settle();
		assert.equal(piSettled, false, "pi stream must stay held until released");

		server.release("pi", "hold-thinking");
		assert.match(await piDone, /pi finished/);
	} finally {
		await server.close();
	}
});

test("a release that arrives before the stream reaches its gate does not hang the stream", async () => {
	const server = await startSseServer({
		scripts: { native: [message([gate("hold-stream-text"), textBlock("early release")])] },
	});
	try {
		server.release("native", "hold-stream-text");
		assert.match(await streamedText(await post(server, "native")), /early release/);
	} finally {
		await server.close();
	}
});

test("a streamed thinking, text, and tool_use turn has the Messages SSE shape Pi parses", async () => {
	const server = await startSseServer({
		scripts: {
			pi: [
				message([
					thinkingBlock("Plan the read."),
					textBlock("Reading now."),
					toolUseBlock("read", { path: "notes.txt" }),
				]),
			],
		},
	});
	try {
		const response = await post(server, "pi");
		assert.equal(response.headers.get("content-type"), "text/event-stream");
		const events = parseSse(await response.text());
		const names = events.map((entry) => entry.event);

		assert.equal(names[0], "message_start");
		assert.equal(names.at(-1), "message_stop");
		assert.equal(names.at(-2), "message_delta");

		// Every content block opens, streams, and closes in order before the next one starts.
		const starts = events.filter((entry) => entry.event === "content_block_start");
		assert.deepEqual(
			starts.map((entry) => [entry.data.index, entry.data.content_block.type]),
			[
				[0, "thinking"],
				[1, "text"],
				[2, "tool_use"],
			],
		);
		assert.equal(names.filter((name) => name === "content_block_stop").length, 3);

		const deltas = (index, type) =>
			events
				.filter((entry) => entry.event === "content_block_delta" && entry.data.index === index)
				.map((entry) => entry.data.delta)
				.filter((delta) => delta.type === type);

		// Text and thinking arrive in several deltas, so the stream really is incremental.
		const thinking = deltas(0, "thinking_delta");
		assert.ok(thinking.length > 1, "thinking should stream in more than one delta");
		assert.equal(thinking.map((delta) => delta.thinking).join(""), "Plan the read.");
		assert.equal(deltas(0, "signature_delta").length, 1);
		assert.equal(deltas(1, "text_delta").map((delta) => delta.text).join(""), "Reading now.");

		const toolJson = deltas(2, "input_json_delta").map((delta) => delta.partial_json).join("");
		assert.deepEqual(JSON.parse(toolJson), { path: "notes.txt" });
		assert.equal(starts[2].data.content_block.name, "read");

		const delta = events.find((entry) => entry.event === "message_delta").data;
		assert.equal(delta.delta.stop_reason, "tool_use");
	} finally {
		await server.close();
	}
});

test("a 429 is returned once with retry-after and a rate_limit_error body, then the retry succeeds", async () => {
	const server = await startSseServer({
		scripts: { pi: [rateLimited({ retryAfterSeconds: 1 }), message([textBlock("ok after retry")])] },
	});
	try {
		const first = await post(server, "pi");
		assert.equal(first.status, 429);
		assert.equal(first.headers.get("retry-after"), "1");
		const body = await first.json();
		assert.equal(body.type, "error");
		assert.equal(body.error.type, "rate_limit_error");

		const second = await post(server, "pi");
		assert.equal(second.status, 200);
		assert.match(await streamedText(second), /ok after retry/);
	} finally {
		await server.close();
	}
});

test("a 400 is a non-retryable invalid_request_error whose text avoids Pi's retry patterns", async () => {
	const server = await startSseServer({ scripts: { native: [invalidRequest()] } });
	try {
		const response = await post(server, "native");
		assert.equal(response.status, 400);
		const body = await response.json();
		assert.equal(body.error.type, "invalid_request_error");
		// Pi's retry pattern matches these words and status codes; a 400 must not carry them.
		assert.doesNotMatch(body.error.message, /overloaded|rate.?limit|429|50[0234]|52[045]/i);
	} finally {
		await server.close();
	}
});

test("a compaction request gets a held summary as plain assistant text with no tool use", async () => {
	const server = await startSseServer({
		scripts: { pi: [compactionSummary("## Goal\nSummary.")] },
	});
	try {
		const events = parseSse(await (await post(server, "pi")).text());
		const text = events
			.filter((entry) => entry.event === "content_block_delta" && entry.data.delta.type === "text_delta")
			.map((entry) => entry.data.delta.text)
			.join("");
		assert.equal(text, "## Goal\nSummary.");
		assert.equal(events.find((entry) => entry.event === "message_delta").data.delta.stop_reason, "end_turn");
		assert.ok(!events.some((entry) => entry.data.content_block?.type === "tool_use"));
	} finally {
		await server.close();
	}
});

test("a request with no scripted response left gets 404 and is still recorded", async () => {
	const server = await startSseServer({ scripts: {} });
	try {
		const response = await post(server, "pi");
		assert.equal(response.status, 404);
		assert.equal(server.requests()[0].side, "pi");
	} finally {
		await server.close();
	}
});

test("bash-tool-call asks each side for a gated bash command that gives up after 30 s", () => {
	assert.ok(FIXTURE_NAMES.includes("bash-tool-call"));
	const { pi, native } = dualFixtureScripts("bash-tool-call");
	for (const script of [pi, native]) {
		const tool = script[0].blocks.find((b) => b.type === "tool_use");
		assert.equal(tool.name, "bash");
		assert.match(tool.input.command, /-e gate/);
		assert.match(tool.input.command, /-lt 300/);
	}
	assert.deepEqual(pi, native);
});

test("dual fixtures give each side an identical, independent script", () => {
	for (const name of FIXTURE_NAMES) {
		const { pi, native } = dualFixtureScripts(name);
		assert.deepEqual(pi, native, name);
		assert.notEqual(pi, native, name);
	}
	assert.throws(() => dualFixtureScripts("no-such-fixture"), /unknown lockstep fixture/);
});

test("harness extension points the provider at the side's scripted base URL", async () => {
	const server = await startSseServer({ scripts: {} });
	try {
		const calls = [];
		harnessExtension({ baseUrl: server.baseUrl("native") })({
			registerProvider: (name, config) => calls.push([name, config]),
		});
		assert.deepEqual(calls, [
			["anthropic", { baseUrl: `http://127.0.0.1:${server.port}/side/native`, apiKey: "lockstep-scripted" }],
		]);
		assert.throws(() => harnessExtension({}), /needs a baseUrl/);
	} finally {
		await server.close();
	}
});

test("dialog commands open one extension dialog each, with the title the scenarios wait for", async () => {
	const commands = new Map();
	dialogCommands({ registerCommand: (name, options) => commands.set(name, options) });
	assert.deepEqual([...commands.keys()].sort(), [
		"lockstep-confirm",
		"lockstep-editor",
		"lockstep-input",
		"lockstep-select",
	]);
	const opened = [];
	const ui = {
		select: async (title, options) => opened.push(["select", title, options]),
		confirm: async (title, message) => opened.push(["confirm", title, message]),
		input: async (title, placeholder) => opened.push(["input", title, placeholder]),
		editor: async (title, prefill) => opened.push(["editor", title, prefill]),
	};
	for (const name of commands.keys()) await commands.get(name).handler("", { ui });
	assert.deepEqual(
		opened.map((call) => [call[0], call[1]]),
		[
			["select", "Lockstep select"],
			["confirm", "Lockstep confirm"],
			["input", "Lockstep input"],
			["editor", "Lockstep editor"],
		],
	);
});

test("default export registers the provider and dialog commands only when the base URL is set", () => {
	const saved = process.env[LOCKSTEP_BASE_URL_ENV];
	try {
		const seen = [];
		const pi = { registerProvider: (name) => seen.push(`provider:${name}`), registerCommand: (name) => seen.push(`command:${name}`) };
		delete process.env[LOCKSTEP_BASE_URL_ENV];
		harnessDefault(pi);
		assert.deepEqual(seen, []);
		process.env[LOCKSTEP_BASE_URL_ENV] = "http://127.0.0.1:9/side/pi";
		harnessDefault(pi);
		assert.deepEqual(seen, [
			"provider:anthropic",
			"command:lockstep-select",
			"command:lockstep-confirm",
			"command:lockstep-input",
			"command:lockstep-editor",
		]);
	} finally {
		if (saved === undefined) delete process.env[LOCKSTEP_BASE_URL_ENV];
		else process.env[LOCKSTEP_BASE_URL_ENV] = saved;
	}
});

test("awaitHold gives up and names the side and gate", async () => {
	const server = await startSseServer();
	try {
		const late = new Promise((resolve) => setTimeout(() => resolve("still waiting"), 500));
		const held = server.awaitHold("pi", "hold-never", { timeoutMs: 50 }).then(() => "reached", (e) => e.message);
		assert.match(await Promise.race([held, late]), /pi.*hold-never/);
	} finally {
		await server.close();
	}
});

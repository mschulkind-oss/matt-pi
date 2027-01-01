import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { StdinBuffer } from "../src/stdin-buffer.ts";

const reply = "\x1b]5522;type=read:id=one:status=DATA:mime=aW1hZ2UvcG5n;iVBORw0KGgo=\x1b\\";

describe("terminal clipboard reply framing", () => {
	it("reassembles every split position without dispatching payload characters", () => {
		for (let split = 0; split <= reply.length; split++) {
			const buffer = new StdinBuffer();
			const events: string[] = [];
			buffer.on("data", (data) => {
				if (data) events.push(data);
			});
			buffer.process(reply.slice(0, split));
			buffer.process(reply.slice(split));
			assert.deepEqual(events, [reply]);
			buffer.destroy();
		}
	});

	it("does not flush a recognized clipboard packet into the editor after a transport delay", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const buffer = new StdinBuffer();
		const events: string[] = [];
		buffer.on("data", (data) => events.push(data));
		buffer.process(reply.slice(0, 45));
		t.mock.timers.tick(500);
		assert.deepEqual(events, []);
		buffer.process(`${reply.slice(45)}hello`);
		assert.deepEqual(events, [reply, "h", "e", "l", "l", "o"]);
		buffer.destroy();
	});

	it("quarantines every delayed reply prefix while preserving ordinary Escape", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		for (let split = 1; split < "\x1b]5522;".length; split++) {
			const buffer = new StdinBuffer({ clipboardReadActive: () => true });
			const events: string[] = [];
			buffer.on("data", (data) => events.push(data));
			buffer.process(reply.slice(0, split));
			t.mock.timers.tick(500);
			buffer.process(reply.slice(split));
			assert.deepEqual(events, split === 1 ? ["\x1b", reply] : [reply]);
			buffer.destroy();
		}
	});

	it("retains fragmented late prefixes after Escape cancels the active read", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		let active = true;
		const buffer = new StdinBuffer({ clipboardReadActive: () => active });
		const events: string[] = [];
		buffer.on("data", (data) => {
			events.push(data);
			if (data === "\x1b") active = false;
		});
		for (const character of reply.slice(0, 8)) {
			buffer.process(character);
			t.mock.timers.tick(500);
		}
		buffer.process(reply.slice(8));
		assert.deepEqual(events, ["\x1b", reply]);
		buffer.destroy();
	});

	it("retires quarantine ownership after a malformed packet is discarded", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		let active = true;
		const buffer = new StdinBuffer({ clipboardReadActive: () => active });
		const events: string[] = [];
		buffer.on("data", (data) => events.push(data));
		buffer.process("\x1b]");
		t.mock.timers.tick(500);
		active = false;
		buffer.process("malformed\x1b\\");
		buffer.process("\x1b");
		t.mock.timers.tick(500);
		buffer.process("]");
		buffer.process("ordinary text");
		assert.deepEqual(events, ["\x1b", "]", ..."ordinary text"]);
		buffer.destroy();
	});

	it("does not dispatch bracketed-paste markers inside a malformed clipboard packet", () => {
		const malformed = "\x1b]5522;type=read:id=one:status=DATA;mangled\x1b[200~INJECTED\x1b[201~\x1b\\";
		for (let split = 0; split <= malformed.length; split++) {
			const buffer = new StdinBuffer();
			const data: string[] = [];
			const pasted: string[] = [];
			buffer.on("data", (value) => {
				if (value) data.push(value);
			});
			buffer.on("paste", (value) => pasted.push(value));
			buffer.process(malformed.slice(0, split));
			buffer.process(malformed.slice(split));
			assert.deepEqual(pasted, []);
			assert.deepEqual(data, [malformed]);
			buffer.destroy();
		}
	});

	it("discards an oversized incomplete clipboard packet, including split terminator", () => {
		const buffer = new StdinBuffer();
		const events: string[] = [];
		buffer.on("data", (data) => events.push(data));
		buffer.process(`\x1b]5522;${"A".repeat(20_000)}`);
		assert.ok(buffer.getBuffer().length <= 1);
		buffer.process("more-binary\x1b");
		buffer.process("\\ok");
		assert.deepEqual(events, ["o", "k"]);
		buffer.destroy();
	});

	it("discards incomplete clipboard bytes when explicitly flushed, not as printable input", () => {
		const buffer = new StdinBuffer();
		const events: string[] = [];
		buffer.on("data", (data) => events.push(data));
		buffer.process(reply.slice(0, 40));
		assert.deepEqual(buffer.flush(), []);
		buffer.process(`${reply.slice(40)}z`);
		assert.deepEqual(events, ["z"]);
		buffer.destroy();
	});
});

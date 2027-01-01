import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { KittyClipboardReader } from "../src/kitty-clipboard.ts";

const encode = (value: string) => Buffer.from(value).toString("base64");
const want =
	(...types: string[]) =>
	() =>
		types;
const packet = (id: string, status: string, payload = "", mime?: string) =>
	`\x1b]5522;type=read:id=${id}:status=${status}${mime ? `:mime=${encode(mime)}` : ""}${payload ? `;${payload}` : ""}\x1b\\`;
function harness() {
	const writes: string[] = [];
	const reader = new KittyClipboardReader((data) => writes.push(data));
	const id = () => writes.at(-1)!.match(/:id=([\w-]+)/)![1]!;
	return { reader, writes, id };
}
async function probe(h: ReturnType<typeof harness>) {
	h.reader.consume(packet(h.id(), "OK"));
	h.reader.consume(packet(h.id(), "DATA", encode("image/png text/plain\n"), "."));
	h.reader.consume(packet(h.id(), "DONE"));
	await Promise.resolve();
}

describe("Kitty OSC 5522 clipboard reads", () => {
	it("probes without requesting contents, then assembles correlated binary chunks", async () => {
		const h = harness();
		const result = h.reader.read(want("image/png", "text/plain"));
		assert.ok(h.writes[0]!.includes(`;${encode(".")}\x1b\\`));
		await probe(h);
		const id = h.id();
		assert.ok(h.writes[1]!.includes(`;${encode("image/png text/plain")}\x1b\\`));
		h.reader.consume(packet(id, "OK"));
		h.reader.consume(packet("old-request", "DATA", encode("never insert me"), "text/plain"));
		h.reader.consume(packet(id, "DATA", Buffer.from([137, 80, 78, 71]).toString("base64"), "image/png"));
		h.reader.consume(packet(id, "DATA", Buffer.from([13, 10, 26, 10]).toString("base64"), "image/png"));
		h.reader.consume(packet(id, "DONE"));
		assert.deepEqual((await result)?.get("image/png"), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
	});

	it("bounds an unanswered probe and consumes late replies", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const h = harness();
		const result = h.reader.read(want("image/png"));
		t.mock.timers.tick(1000);
		assert.equal(await result, undefined);
		assert.equal(h.reader.consume(packet(h.id(), "DATA", encode("late"), ".")), true);
		assert.equal(h.reader.consume("ordinary text"), false);
	});

	it("reports denied permission instead of using a different clipboard backend", async () => {
		const h = harness();
		const result = h.reader.read(want("image/png"));
		const failure = assert.rejects(result, /EPERM/);
		await probe(h);
		h.reader.consume(packet(h.id(), "EPERM"));
		await failure;
	});

	for (const payload of ["YQ", "Y Q==", "YR==", "!!!!", "YQ==="]) {
		it(`rejects corrupt base64 ${payload}`, async () => {
			const h = harness();
			const result = h.reader.read(want("image/png"));
			const failure = assert.rejects(result, /base64/);
			await probe(h);
			h.reader.consume(packet(h.id(), "OK"));
			h.reader.consume(packet(h.id(), "DATA", payload, "image/png"));
			await failure;
		});
	}

	it("rejects unrequested types and overlapping reads", async () => {
		const h = harness();
		const result = h.reader.read(want("image/png"));
		const failure = assert.rejects(result, /unrequested/);
		await assert.rejects(h.reader.read(want("text/plain")), /in progress/);
		await probe(h);
		h.reader.consume(packet(h.id(), "OK"));
		h.reader.consume(packet(h.id(), "DATA", encode("text"), "text/plain"));
		await failure;
	});

	it("does not start a contents read if the terminal stops immediately after probe completion", async () => {
		const h = harness();
		const result = h.reader.read(want("image/png"));
		const cancelled = assert.rejects(result, /stopped/);
		h.reader.consume(packet(h.id(), "OK"));
		h.reader.consume(packet(h.id(), "DONE"));
		h.reader.stop();
		await cancelled;
		assert.equal(h.writes.length, 1);
	});

	it("enforces the protocol's decoded chunk limit", async () => {
		const h = harness();
		const result = h.reader.read(want("image/png"));
		const failure = assert.rejects(result, /transfer limit/);
		await probe(h);
		h.reader.consume(packet(h.id(), "OK"));
		h.reader.consume(packet(h.id(), "DATA", Buffer.alloc(4097).toString("base64"), "image/png"));
		await failure;
	});

	it("bounds permission/data waiting without dispatching a late payload", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const h = harness();
		const result = h.reader.read(want("image/png"));
		const failure = assert.rejects(result, /timed out/);
		await probe(h);
		const id = h.id();
		t.mock.timers.tick(30_000);
		await failure;
		assert.equal(h.reader.consume(packet(id, "DATA", encode("late binary"), "image/png")), true);
	});

	it("does not deliver an already completed read after terminal shutdown", async () => {
		const h = harness();
		const result = h.reader.read(want("image/png"));
		const cancelled = assert.rejects(result, /stopped/);
		await probe(h);
		h.reader.consume(packet(h.id(), "OK"));
		h.reader.consume(packet(h.id(), "DATA", encode("image bytes"), "image/png"));
		h.reader.consume(packet(h.id(), "DONE"));
		h.reader.stop();
		await cancelled;
	});

	it("bounds retained empty and tiny chunk objects", async () => {
		for (const payload of ["", "YQ=="]) {
			const h = harness();
			const result = h.reader.read(want("image/png"));
			const failure = assert.rejects(result, /transfer limit/);
			await probe(h);
			h.reader.consume(packet(h.id(), "OK"));
			const chunk = packet(h.id(), "DATA", payload, "image/png");
			for (let count = 0; count < 16_385; count++) h.reader.consume(chunk);
			await failure;
		}
	});

	it("rejects DATA before OK and cancels outstanding reads on stop", async () => {
		const h = harness();
		const result = h.reader.read(want("image/png"));
		const failure = assert.rejects(result, /before OK/);
		h.reader.consume(packet(h.id(), "DATA", encode("image/png"), "."));
		await failure;
		const next = h.reader.read(want("image/png"));
		const cancelled = assert.rejects(next, /stopped/);
		h.reader.stop();
		await cancelled;
	});

	it("lists the current clipboard on every read and requests only the chosen advertised type", async () => {
		const h = harness();
		const seen: string[][] = [];
		const choose = (available: readonly string[]) => {
			seen.push([...available]);
			return available.includes("image/png") ? ["image/png"] : ["text/plain"];
		};
		const first = h.reader.read(choose);
		await probe(h);
		assert.ok(h.writes[1]!.includes(`;${encode("image/png")}\x1b\\`));
		h.reader.consume(packet(h.id(), "OK"));
		h.reader.consume(packet(h.id(), "DONE"));
		await first;

		const second = h.reader.read(choose);
		assert.ok(h.writes[2]!.includes(`;${encode(".")}\x1b\\`), "a later paste re-lists the clipboard");
		h.reader.consume(packet(h.id(), "OK"));
		h.reader.consume(packet(h.id(), "DATA", encode("text/plain UTF8_STRING"), "."));
		h.reader.consume(packet(h.id(), "DONE"));
		await Promise.resolve();
		assert.ok(h.writes[3]!.includes(`;${encode("text/plain")}\x1b\\`));
		h.reader.consume(packet(h.id(), "OK"));
		h.reader.consume(packet(h.id(), "DATA", encode("hello"), "text/plain"));
		h.reader.consume(packet(h.id(), "DONE"));
		assert.equal(Buffer.from((await second)!.get("text/plain")!).toString(), "hello");
		assert.deepEqual(seen, [
			["image/png", "text/plain"],
			["text/plain", "UTF8_STRING"],
		]);
	});

	it("returns an empty result without a contents request when nothing advertised is wanted", async () => {
		const h = harness();
		const result = h.reader.read(() => []);
		await probe(h);
		assert.deepEqual(await result, new Map());
		assert.equal(h.writes.length, 1);
	});

	it("reports a listing timeout as an error once the terminal is known to support reads", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const h = harness();
		const first = h.reader.read(want("image/png"));
		await probe(h);
		h.reader.consume(packet(h.id(), "OK"));
		h.reader.consume(packet(h.id(), "DONE"));
		await first;
		const second = h.reader.read(want("image/png"));
		const failure = assert.rejects(second, /timed out/);
		t.mock.timers.tick(30_000);
		await failure;
	});

	it("reports an id-less paste event with its type list, one-time password and location", () => {
		const h = harness();
		const events: unknown[] = [];
		h.reader.onPasteEvent = (event) => events.push(event);
		const pw = encode("otp-1");
		const unsolicited = (status: string, extra = "", payload = "") =>
			`\x1b]5522;type=read:status=${status}${extra}${payload ? `;${payload}` : ""}\x1b\\`;
		assert.equal(h.reader.consume(unsolicited("OK", `:loc=primary:pw=${pw}`)), true);
		h.reader.consume(unsolicited("DATA", `:mime=${encode(".")}:pw=${pw}`, encode("image/png text/plain\n")));
		h.reader.consume(unsolicited("DONE", `:pw=${pw}`));
		assert.deepEqual(events, [{ types: ["image/png", "text/plain"], password: pw, primary: true }]);
		assert.equal(h.writes.length, 0, "a paste event never triggers a request by itself");
	});

	it("reads a pasted type with the one-time password and paste-event name, without listing first", async () => {
		const h = harness();
		const pw = encode("otp-2");
		const result = h.reader.readPasted({ types: ["image/png", "text/plain"], password: pw, primary: false }, [
			"image/png",
		]);
		assert.equal(h.writes.length, 1);
		assert.ok(h.writes[0]!.includes(`:name=UGFzdGUgZXZlbnQ=:pw=${pw};${encode("image/png")}\x1b\\`));
		assert.ok(!h.writes[0]!.includes("loc=primary"));
		h.reader.consume(packet(h.id(), "OK"));
		h.reader.consume(packet(h.id(), "DATA", Buffer.from([137, 80, 78, 71]).toString("base64"), "image/png"));
		h.reader.consume(packet(h.id(), "DONE"));
		assert.deepEqual((await result).get("image/png"), Buffer.from([137, 80, 78, 71]));
	});

	it("reads the primary selection when the paste event came from it", async () => {
		const h = harness();
		const result = h.reader.readPasted({ types: ["text/plain"], password: encode("otp"), primary: true }, [
			"text/plain",
		]);
		assert.ok(h.writes[0]!.includes(":loc=primary"));
		h.reader.consume(packet(h.id(), "OK"));
		h.reader.consume(packet(h.id(), "DONE"));
		await result;
	});

	it("refuses to read a type the paste event did not offer", async () => {
		const h = harness();
		await assert.rejects(
			h.reader.readPasted({ types: ["text/plain"], password: encode("otp"), primary: false }, ["image/png"]),
			/Invalid terminal clipboard MIME request/,
		);
		assert.equal(h.writes.length, 0);
	});

	it("keeps a pending read intact when a paste event arrives during it", async () => {
		const h = harness();
		const events: unknown[] = [];
		h.reader.onPasteEvent = (event) => events.push(event);
		const result = h.reader.read(want("text/plain"));
		await probe(h);
		const id = h.id();
		h.reader.consume(packet(id, "OK"));
		h.reader.consume("\x1b]5522;type=read:status=OK\x1b\\");
		h.reader.consume(`\x1b]5522;type=read:status=DATA:mime=${encode(".")};${encode("text/plain")}\x1b\\`);
		h.reader.consume("\x1b]5522;type=read:status=DONE\x1b\\");
		h.reader.consume(packet(id, "DATA", encode("hi"), "text/plain"));
		h.reader.consume(packet(id, "DONE"));
		assert.equal(Buffer.from((await result)!.get("text/plain")!).toString(), "hi");
		assert.deepEqual(events, [{ types: ["text/plain"], password: undefined, primary: false }]);
	});
});

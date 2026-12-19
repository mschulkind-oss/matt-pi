import assert from "node:assert";
import { describe, it } from "node:test";
import { StrayOutputCapture } from "../src/stray-output.ts";

// A microtask flush, so the runner's own stdout writes cannot interleave.
const flush = () => Promise.resolve();

/** Replace the two streams with recorders and always put the real writers back. */
function withRecorder(body: (recorder: { stdout: string[]; stderr: string[] }) => Promise<void>): Promise<void> {
	const realStdout = process.stdout.write;
	const realStderr = process.stderr.write;
	const recorder = { stdout: [] as string[], stderr: [] as string[] };
	process.stdout.write = ((chunk: unknown) => {
		recorder.stdout.push(String(chunk));
		return true;
	}) as typeof process.stdout.write;
	process.stderr.write = ((chunk: unknown) => {
		recorder.stderr.push(String(chunk));
		return true;
	}) as typeof process.stderr.write;
	return body(recorder).finally(() => {
		process.stdout.write = realStdout;
		process.stderr.write = realStderr;
	});
}

describe("StrayOutputCapture", () => {
	it("buffers stray writes instead of forwarding them, and lets the TUI bypass", async () => {
		await withRecorder(async (recorder) => {
			const capture = new StrayOutputCapture();
			capture.activate();
			try {
				process.stdout.write("splat one\n");
				process.stderr.write("splat two\n");
				console.error("console three");
				// A TUI-owned frame still reaches the real stream.
				capture.writeOwn("rendered frame");
				assert.deepEqual(recorder.stdout, ["rendered frame"]);
				assert.deepEqual(recorder.stderr, []);
				const { entries, dropped } = capture.drain();
				assert.equal(dropped, 0);
				assert.equal(entries.length, 3);
				assert.deepEqual(
					entries.map((entry) => entry.source),
					["stdout", "stderr", "console"],
				);
				assert.equal(entries[0]?.text, "splat one\n");
			} finally {
				capture.deactivate();
			}
			// After deactivation the real stream is live again.
			process.stdout.write("after\n");
			assert.equal(recorder.stdout.at(-1), "after\n");
		});
	});

	it("bounds the buffer and counts what it drops", () => {
		const capture = new StrayOutputCapture();
		capture.activate();
		try {
			for (let i = 0; i < 300; i++) process.stdout.write(`entry ${i}\n`);
			const { entries, dropped } = capture.drain();
			assert.equal(entries.length + dropped, 300);
			assert.ok(entries.length < 300);
			assert.ok(dropped > 0);
		} finally {
			capture.deactivate();
		}
	});

	it("notifies a listener once from a microtask, and never re-enters on the listener's own writes", async () => {
		await withRecorder(async () => {
			const capture = new StrayOutputCapture();
			let notifications = 0;
			capture.setListener(() => {
				notifications++;
				// A listener that writes must not schedule itself again.
				process.stdout.write("listener echo\n");
			});
			capture.activate();
			try {
				process.stdout.write("first\n");
				assert.equal(notifications, 0);
				await flush();
				assert.equal(notifications, 1);
				// The listener's own write is buffered for the next delivery, not looped on.
				capture.drain();
				process.stdout.write("second\n");
				await flush();
				assert.equal(notifications, 2);
			} finally {
				capture.deactivate();
			}
		});
	});
});

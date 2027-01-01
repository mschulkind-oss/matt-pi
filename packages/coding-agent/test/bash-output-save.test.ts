import { Writable } from "node:stream";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type BashOperations, createBashTool } from "../src/core/tools/bash.ts";
import { OutputAccumulator } from "../src/core/tools/output-accumulator.ts";
import { DEFAULT_MAX_BYTES } from "../src/core/tools/truncate.ts";

/**
 * The bash tool saves a command's full output to a file once the output passes the truncation
 * bound. Two faults were seen on one 6.8 GB output: the write to that file failed and the
 * unhandled stream error ended pi, and pi's memory grew with the output (2.6 GB resident)
 * because output the disk had not taken yet was queued in memory.
 */

const failWrites = vi.hoisted(() => ({ error: undefined as Error | undefined }));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const failing = {
		...actual,
		// Either way the output file is written, the write fails while `failWrites.error` is set.
		createWriteStream: ((...args: Parameters<typeof actual.createWriteStream>) => {
			const error = failWrites.error;
			if (!error) return actual.createWriteStream(...args);
			return new Writable({ write: (_chunk, _encoding, callback) => callback(error) });
		}) as typeof actual.createWriteStream,
		writeSync: ((...args: Parameters<typeof actual.writeSync>) => {
			if (failWrites.error) throw failWrites.error;
			return actual.writeSync(...args);
		}) as typeof actual.writeSync,
	};
	return { ...failing, default: failing };
});

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((part) => part.text ?? "").join("");
}

describe("bash tool full-output file", () => {
	afterEach(() => {
		failWrites.error = undefined;
	});

	it("reports a failed save and still returns the truncated output", async () => {
		failWrites.error = Object.assign(new Error("writev failed"), { code: "ERR_SYSTEM_ERROR" });
		const lines = Array.from({ length: 5000 }, (_, index) => `line ${index + 1}`);
		const operations: BashOperations = {
			exec: async (_command, _cwd, { onData }) => {
				for (let start = 0; start < lines.length; start += 500) {
					onData(Buffer.from(`${lines.slice(start, start + 500).join("\n")}\n`));
					// Give a stream's asynchronous error the turn it needs to surface.
					await new Promise((resolve) => setImmediate(resolve));
				}
				return { exitCode: 0 };
			},
		};
		const bash = createBashTool(process.cwd(), { operations });

		const result = await bash.execute("save-fails", { command: "print-lines" });
		await new Promise((resolve) => setImmediate(resolve));

		const text = textOf(result);
		expect(text).toContain("line 5000");
		expect(text).not.toContain("line 1\n");
		expect(text).toContain("Could not save the full output: writev failed");
		expect(text).not.toContain("Full output: ");
		expect(result.details?.truncation?.truncated).toBe(true);
		expect(result.details?.fullOutputPath).toBeUndefined();
		expect(result.details?.fullOutputError).toBe("writev failed");
	});

	it("does not hold output in memory while the file is slower than the command", () => {
		setFlagsFromString("--expose-gc");
		const collect = runInNewContext("gc") as () => void;
		const chunkBytes = 64 * 1024;
		const totalBytes = 256 * 1024 * 1024;
		expect(totalBytes).toBeGreaterThan(DEFAULT_MAX_BYTES * 1000);

		const output = new OutputAccumulator({ tempFilePrefix: "pi-bash-test" });
		collect();
		const before = process.memoryUsage().arrayBuffers;
		// No turn of the event loop between chunks: the file never gets ahead of the command.
		for (let written = 0; written < totalBytes; written += chunkBytes) {
			output.append(Buffer.alloc(chunkBytes, 0x61));
		}
		collect();
		const held = process.memoryUsage().arrayBuffers - before;
		output.finish();
		const snapshot = output.snapshot({ persistIfTruncated: true });

		expect(held).toBeLessThan(8 * 1024 * 1024);
		expect(snapshot.truncation.totalBytes).toBe(totalBytes);
		expect(snapshot.fullOutputFile?.kind).toBe("saved");
		const savedPath = snapshot.fullOutputFile?.kind === "saved" ? snapshot.fullOutputFile.path : undefined;
		expect(savedPath).toBeDefined();
		return output.closeTempFile().then(async () => {
			const { stat, rm } = await import("node:fs/promises");
			expect((await stat(savedPath!)).size).toBe(totalBytes);
			await rm(savedPath!);
		});
	});
});

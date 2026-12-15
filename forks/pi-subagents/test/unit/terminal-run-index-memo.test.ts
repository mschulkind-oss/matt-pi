import assert from "node:assert/strict";
import fsDefault, * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { describe, it } from "node:test";
import type { AsyncStatus } from "../../src/shared/types.ts";
import {
	TERMINAL_RUN_INDEX_DIR,
	clearTerminalRunIndexMemoForTests,
	hasTerminalRunIndexMarker,
	readRecentTerminalRunIndex,
	terminalRunIndexMemoForTests,
	updateTerminalRunIndex,
} from "../../src/runs/background/terminal-run-index.ts";

function writeTerminalRun(root: string, runId: string, sessionId: string, endedAt: number): void {
	const dir = path.join(root, runId);
	const status: AsyncStatus = { runId, sessionId, state: "complete", mode: "single", startedAt: 1, endedAt };
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify(status));
	updateTerminalRunIndex(dir, status);
}

describe("terminal run index memo", () => {
	it("memoizes board reads until the index changes", (t) => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-terminal-index-memo-"));
		try {
			clearTerminalRunIndexMemoForTests();
			writeTerminalRun(root, "run-a", "session-a", 10);
			writeTerminalRun(root, "run-b", "session-b", 20);
			const first = readRecentTerminalRunIndex(root);
			assert.deepEqual(first, ["run-b", "run-a"]);
			const scansAfterFirst = terminalRunIndexMemoForTests.scans;
			// A repeat read on a quiescent index returns the identical result without re-reading.
			let reads = 0;
			const readFileSync = fsDefault.readFileSync;
			t.mock.method(fsDefault, "readFileSync", (...args: unknown[]) => {
				reads += 1;
				return Reflect.apply(readFileSync as (...args: unknown[]) => unknown, fsDefault, args) as never;
			});
			syncBuiltinESMExports();
			try {
				assert.deepEqual(readRecentTerminalRunIndex(root), first);
				assert.equal(reads, 0, "memo hit returns the identical result without re-reading marker files");
				assert.equal(terminalRunIndexMemoForTests.scans, scansAfterFirst, "memo hit performs no full scan");
			} finally {
				t.mock.restoreAll();
				syncBuiltinESMExports();
			}
			// A returned copy must not poison the memo.
			first.push("mutated");
			assert.deepEqual(readRecentTerminalRunIndex(root), ["run-b", "run-a"]);
			assert.equal(terminalRunIndexMemoForTests.scans, scansAfterFirst);
			// A local writer invalidates: the next read rescans and sees the new marker.
			writeTerminalRun(root, "run-c", "session-c", 30);
			assert.deepEqual(readRecentTerminalRunIndex(root), ["run-c", "run-b", "run-a"]);
			assert.equal(terminalRunIndexMemoForTests.scans, scansAfterFirst + 1);
			// Bumping the index mtime with identical content rescans to the same result.
			const hourLater = new Date(Date.now() + 3_600_000);
			fs.utimesSync(path.join(root, TERMINAL_RUN_INDEX_DIR), hourLater, hourLater);
			assert.deepEqual(readRecentTerminalRunIndex(root), ["run-c", "run-b", "run-a"]);
			assert.equal(terminalRunIndexMemoForTests.scans, scansAfterFirst + 2, "mtime change invalidates the memo");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("revalidates stored runs against their status rows", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-terminal-index-revalidate-"));
		try {
			clearTerminalRunIndexMemoForTests();
			writeTerminalRun(root, "run-a", "session-a", 10);
			writeTerminalRun(root, "run-b", "session-b", 20);
			assert.deepEqual(readRecentTerminalRunIndex(root), ["run-b", "run-a"]);
			const scansAfterFirst = terminalRunIndexMemoForTests.scans;
			// Delivering run-b removes its row without touching the index tree; the next read must
			// notice the missing row, rescan, and prune the orphaned marker — stale at most one scan.
			fs.rmSync(path.join(root, "run-b", "status.json"));
			assert.deepEqual(readRecentTerminalRunIndex(root), ["run-a"]);
			assert.equal(terminalRunIndexMemoForTests.scans, scansAfterFirst + 1, "row change defeats the memo");
			assert.deepEqual(readRecentTerminalRunIndex(root), ["run-a"], "the pruned result memoizes");
			assert.equal(terminalRunIndexMemoForTests.scans, scansAfterFirst + 1);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("notices a corrupt status row repaired after the memo was built", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-terminal-index-corrupt-"));
		try {
			clearTerminalRunIndexMemoForTests();
			writeTerminalRun(root, "run-a", "session-a", 10);
			writeTerminalRun(root, "run-b", "session-a", 20);
			const statusPath = path.join(root, "run-b", "status.json");
			fs.writeFileSync(statusPath, Buffer.alloc(16, 0));
			const warnings: string[] = [];
			const read = () => readRecentTerminalRunIndex(root, { onCorruptStatus: (warning) => warnings.push(warning) });
			assert.deepEqual(read(), ["run-a"], "a corrupt row is skipped, not listed");
			assert.equal(warnings.length, 1);
			const scansAfterFirst = terminalRunIndexMemoForTests.scans;
			// A hit re-reads the skipped row: unchanged bytes stay quiet and the memo still answers.
			assert.deepEqual(read(), ["run-a"]);
			assert.equal(warnings.length, 1, "an unchanged corrupt row is reported once");
			assert.equal(terminalRunIndexMemoForTests.scans, scansAfterFirst, "a skipped row does not defeat the memo by itself");
			// New bytes are a new report, so a caller watching the row is not left on the first one.
			fs.writeFileSync(statusPath, Buffer.alloc(17, 0));
			assert.deepEqual(read(), ["run-a"]);
			assert.equal(warnings.length, 2, "a changed corrupt row is reported again");
			// Repairing the row alone — no index write — puts the run back on the next read.
			fs.writeFileSync(statusPath, JSON.stringify({ runId: "run-b", sessionId: "session-a", state: "complete", mode: "single", startedAt: 1, endedAt: 20 }));
			assert.deepEqual(read(), ["run-b", "run-a"], "a repaired row is listed without an index write");
			assert.equal(terminalRunIndexMemoForTests.scans, scansAfterFirst + 1, "the repair rescans");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("memoizes marker checks without reading status rows", (t) => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-terminal-marker-memo-"));
		try {
			clearTerminalRunIndexMemoForTests();
			writeTerminalRun(root, "run-a", "session-a", 10);
			assert.equal(hasTerminalRunIndexMarker(root, "run-a"), true);
			assert.equal(hasTerminalRunIndexMarker(root, "missing"), false);
			const scansAfterFirst = terminalRunIndexMemoForTests.scans;
			let reads = 0;
			const readFileSync = fsDefault.readFileSync;
			t.mock.method(fsDefault, "readFileSync", (...args: unknown[]) => {
				reads += 1;
				return Reflect.apply(readFileSync as (...args: unknown[]) => unknown, fsDefault, args) as never;
			});
			syncBuiltinESMExports();
			try {
				assert.equal(hasTerminalRunIndexMarker(root, "run-a"), true);
				assert.equal(hasTerminalRunIndexMarker(root, "missing"), false);
				assert.equal(reads, 0, "memo hit answers without re-reading marker files");
				assert.equal(terminalRunIndexMemoForTests.scans, scansAfterFirst, "memo hit performs no full scan");
			} finally {
				t.mock.restoreAll();
				syncBuiltinESMExports();
			}
			// A local writer invalidates marker checks too.
			writeTerminalRun(root, "run-b", "session-b", 20);
			assert.equal(hasTerminalRunIndexMarker(root, "run-b"), true);
			assert.equal(terminalRunIndexMemoForTests.scans, scansAfterFirst + 1);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

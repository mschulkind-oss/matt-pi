import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	classifyBackgroundTaskCompletionActivity,
	classifyBackgroundTaskLineActivity,
	classifyBackgroundTaskToolActivity,
	classifyBackgroundTaskWatchActivity,
} from "../../tui.ts";

describe("pi-background-tasks activity classifiers", () => {
	it("classifies background_task tool calls", () => {
		const activity = classifyBackgroundTaskToolActivity({
			args: { action: "status" },
			result: { content: [{ type: "text", text: "ok" }], details: { tasks: [] } },
			isError: false,
			isPartial: false,
			executionStarted: true,
		});
		assert.equal(activity.disposition, "activity");
		assert.equal(activity.origin, "background");
		assert.equal(activity.reason, "receipt");
		assert.equal(activity.label, "BG task");
		assert.equal(activity.status, "completed");
	});

	it("classifies background-task-watch batches with per-item rows and strips trigger pattern prefix", () => {
		const activity = classifyBackgroundTaskWatchActivity({
			details: {
				watches: [
					{ taskName: "CI watcher", condition: "output", pattern: "CI_UPDATE", output: "CI_UPDATE build passed" },
					{ taskName: "Test watcher", condition: "exit", output: "done" },
				],
			},
		});
		assert.ok(activity);
		assert.equal(activity.reason, "event");
		assert.equal(activity.items?.length, 2);
		assert.deepEqual(activity.items?.[0], {
			label: "CI watcher",
			summary: "build passed",
			status: "completed",
			details: {
				watches: [
					{ taskName: "CI watcher", condition: "output", pattern: "CI_UPDATE", output: "CI_UPDATE build passed" },
				],
			},
		});
		assert.deepEqual(activity.items?.[1], {
			label: "Test watcher",
			summary: "done",
			status: "completed",
			details: {
				watches: [{ taskName: "Test watcher", condition: "exit", output: "done" }],
			},
		});
	});

	it("classifies background-task-completion batches and leaves omitted/errored payloads unclassified", () => {
		const batch = classifyBackgroundTaskCompletionActivity({
			details: {
				omitted: 0,
				tasks: [
					{ id: "1", name: "First task", status: "completed", exitCode: 0 },
					{ id: "2", name: "Second task", status: "failed", exitCode: 1 },
				],
			},
		});
		assert.ok(batch);
		assert.equal(batch.reason, "event");
		assert.equal(batch.status, "error");
		assert.equal(batch.items?.length, 2);
		assert.deepEqual(batch.items?.[0], {
			label: "First task",
			summary: "exit 0",
			status: "completed",
			details: {
				omitted: 0,
				tasks: [{ id: "1", name: "First task", status: "completed", exitCode: 0 }],
			},
		});
		assert.deepEqual(batch.items?.[1], {
			label: "Second task",
			summary: "exit 1",
			status: "error",
			details: {
				omitted: 0,
				tasks: [{ id: "2", name: "Second task", status: "failed", exitCode: 1 }],
			},
		});

		assert.equal(
			classifyBackgroundTaskCompletionActivity({
				details: {
					omitted: 1,
					tasks: [{ id: "1", name: "First task", status: "completed", exitCode: 0 }],
				},
			}),
			undefined,
		);
		assert.equal(
			classifyBackgroundTaskCompletionActivity({
				details: {
					omitted: 0,
					tasks: [{ id: "1", name: "First task", status: "completed", exitCode: 0, outputError: "enoent" }],
				},
			}),
			undefined,
		);
	});

	it("classifies background-task-line batches with per-item counts", () => {
		const activity = classifyBackgroundTaskLineActivity({
			details: {
				lines: [
					{ taskName: "tail-logs", lineCount: 3, droppedBefore: 1 },
					{ watcherId: "build-watch", lineCount: 1, droppedBefore: 0 },
				],
			},
		});
		assert.ok(activity);
		assert.equal(activity.reason, "event");
		assert.equal(activity.label, "BG lines (2)");
		assert.equal(activity.items?.length, 2);
		assert.deepEqual(activity.items?.[0], {
			label: "tail-logs",
			summary: "3 lines (1 dropped)",
			status: "completed",
			details: {
				lines: [{ taskName: "tail-logs", lineCount: 3, droppedBefore: 1 }],
			},
		});
		assert.deepEqual(activity.items?.[1], {
			label: "build-watch",
			summary: "1 line",
			status: "completed",
			details: {
				lines: [{ watcherId: "build-watch", lineCount: 1, droppedBefore: 0 }],
			},
		});
	});
});

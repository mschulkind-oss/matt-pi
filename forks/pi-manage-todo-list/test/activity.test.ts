import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyManageTodoListActivity } from "../src/activity.ts";

describe("classifyManageTodoListActivity", () => {
	it("classifies manage_todo_list calls with todo counts", () => {
		const activity = classifyManageTodoListActivity({
			args: { operation: "write", todoList: [] },
			result: {
				content: [{ type: "text", text: "ok" }],
				details: {
					operation: "write",
					todos: [
						{ id: 1, title: "A", description: "A", status: "completed" },
						{ id: 2, title: "B", description: "B", status: "in-progress" },
					],
				},
			},
			isError: false,
			isPartial: false,
			executionStarted: true,
		});
		assert.deepEqual(activity, {
			disposition: "activity",
			origin: "extension",
			reason: "receipt",
			label: "manage_todo_list",
			summary: "1/2 completed",
			status: "completed",
		});
	});
});

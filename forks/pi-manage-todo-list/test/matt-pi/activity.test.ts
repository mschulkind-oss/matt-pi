import { describe, expect, it } from "vitest";
import { classifyManageTodoListActivity } from "../../src/matt-pi/activity.ts";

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
		expect(activity).toEqual({
			disposition: "activity",
			origin: "extension",
			reason: "receipt",
			label: "manage_todo_list",
			summary: "1/2 completed",
			status: "completed",
		});
	});
});

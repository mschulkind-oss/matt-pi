import assert from "node:assert/strict";
import { it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { fleetRosterLine } from "../../src/tui/fleet-roster.ts";

it("puts fixed metadata first and assignment/activity in the remaining final column", () => {
	for (const width of [40, 80, 120, 240]) {
		const first = fleetRosterLine({ role: "worker", state: "running", elapsed: "1s", model: "model", counters: "tools9", assignment: "Task", live: { ageMs: 3_000, name: "reading" } }, width);
		const updated = fleetRosterLine({ role: "worker", state: "completed", elapsed: "10m", model: "model", counters: "tools100", assignment: "Task", live: { ageMs: 600_000, name: "writing" } }, width);
		assert.equal(first.indexOf("worker"), 2);
		assert.equal(updated.indexOf("worker"), 2);
		assert.ok(first.indexOf("~") < first.indexOf("reading"));
		assert.ok(first.indexOf("reading") < first.indexOf("Task"));
		assert.equal(visibleWidth(first.slice(0, first.indexOf("Task"))), visibleWidth(updated.slice(0, updated.indexOf("Task"))));
		assert.equal(visibleWidth(first), width);
		assert.equal(visibleWidth(updated), width);
		if (width >= 120) assert.match(first, /Task/);
	}
});

import { expect, test } from "vitest";
import { ResponseWaitingComponent, type WaitingMetricsView } from "../src/modes/interactive/components/response-waiting.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

initTheme("dark");

const EPOCH = Date.UTC(2026, 9, 16, 10, 0, 0);

function view(over: Partial<WaitingMetricsView["facts"]> = {}): WaitingMetricsView {
	const facts: WaitingMetricsView["facts"] = {
		startedAt: EPOCH,
		elapsedMs: 1100,
		basis: "unknown",
		phase: "waiting",
		...over,
	};
	return { facts, clock: "1.1s ↓ ?", rate: "? tok/s", label: "1.1s ↓ ? ? tok/s" };
}

test("ResponseWaitingComponent renders pre-stream phases from snapshot and falls back to wall-clock label when absent", () => {
	let current: WaitingMetricsView | undefined = view({ elapsedMs: 1100 });
	const row = new ResponseWaitingComponent(EPOCH, "waiting for response", () => current);
	expect(stripAnsi(row.render(120)[0])).toContain("awaiting first token");
	expect(stripAnsi(row.render(120)[0])).toContain("1.1s");

	current = view({ elapsedMs: 12000, connectMs: 1200, responseAtMs: EPOCH + 1200 });
	expect(stripAnsi(row.render(120)[0])).toContain("connecting · awaiting first token");

	current = view({ elapsedMs: 3000, connectMs: 1200, reasoningDeltas: 412 });
	expect(stripAnsi(row.render(120)[0])).toContain("thinking · 412");

	current = undefined;
	expect(stripAnsi(row.render(120)[0])).toContain("waiting for response");
});

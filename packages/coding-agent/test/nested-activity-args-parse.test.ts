import { beforeAll, expect, test, vi } from "vitest";

// Count every streaming-args parse the row performs, at the module boundary, so this same
// measurement runs on a revision whose row parses on every call ("before") and on the fixed one.
// Nothing here reaches production: the row is driven through its real activityRowData().
const parseCalls = vi.hoisted(() => ({ count: 0, bytes: 0 }));

vi.mock("@earendil-works/pi-ai", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@earendil-works/pi-ai")>();
	return {
		...actual,
		parseStreamingJson: (json: string | undefined) => {
			parseCalls.count++;
			parseCalls.bytes += json?.length ?? 0;
			return actual.parseStreamingJson(json);
		},
	};
});

import { NestedActivityItem } from "../src/modes/interactive/components/nested-activity.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

beforeAll(() => initTheme("dark"));

/** Arguments as a recorded nested call leaves them: one bounded JSON string, fixed between updates. */
function recordedArgs(index: number): string {
	return JSON.stringify({
		path: `src/generated/file-${index}.ts`,
		content: `export const row${index} = ${index};\n`.repeat(200),
	});
}

/** Arguments as a codemode preview leaves them: the same JSON truncated mid-token, so it needs repair. */
function truncatedArgs(index: number): string {
	const full = recordedArgs(index);
	return `${full.slice(0, 197)}...`;
}

function makeItems(rows: number, args: (index: number) => string): NestedActivityItem[] {
	return Array.from(
		{ length: rows },
		(_, index) =>
			new NestedActivityItem({ id: `root/${index}`, name: "write", args: args(index), status: "running" }),
	);
}

/** One frame repaints every live row, exactly as the routine transcript does. */
function renderFrames(items: NestedActivityItem[], frames: number): void {
	for (let frame = 0; frame < frames; frame++) for (const item of items) item.activityRowData();
}

test("a frame repaints every row without re-parsing args that did not change", () => {
	const items = makeItems(200, recordedArgs);
	parseCalls.count = 0;
	parseCalls.bytes = 0;
	renderFrames(items, 1);
	const primed = parseCalls.count;
	expect(primed).toBe(items.length);

	// The next 200 frames carry a new clock value and no new argument bytes: nothing to parse.
	parseCalls.count = 0;
	parseCalls.bytes = 0;
	renderFrames(items, 200);
	expect(parseCalls.count).toBe(0);
	expect(parseCalls.bytes).toBe(0);
});

test("parse work grows linearly with rows, not with the frames that repaint them", () => {
	// A frame count that scales with the row count is what a long run does: rows accumulate and
	// every later frame repaints all of them.
	const work = (rows: number): { calls: number; bytes: number; ms: number } => {
		const items = makeItems(rows, truncatedArgs);
		parseCalls.count = 0;
		parseCalls.bytes = 0;
		const startedAt = performance.now();
		renderFrames(items, rows);
		return { calls: parseCalls.count, bytes: parseCalls.bytes, ms: performance.now() - startedAt };
	};

	const small = work(100);
	const large = work(200);
	process.stderr.write(`STATS ${JSON.stringify({ small, large })}\n`);

	// Twice the rows is twice the parse work: one parse per row, however often each is repainted.
	expect(small.calls).toBe(100);
	expect(large.calls).toBe(200);
	expect(large.calls).toBe(small.calls * 2);
	// The same holds for the bytes handed to the parser, which is what the profile actually pays.
	expect(large.bytes).toBe(small.bytes * 2);
});

test("a new delta re-parses once and the row shows the new arguments", () => {
	const item = new NestedActivityItem({ id: "root/1", name: "read", args: '{"path":"first.ts"}', status: "running" });
	expect(item.activityRowData().description).toBe("first.ts");

	parseCalls.count = 0;
	item.update({ id: "root/1", name: "read", args: '{"path":"second.ts"}', status: "running" });
	expect(item.activityRowData().description).toBe("second.ts");
	expect(parseCalls.count).toBe(1);
	// The added frame does not re-parse the delta it already parsed.
	renderFrames([item], 50);
	expect(parseCalls.count).toBe(1);
});

test("the rendered row is byte-identical for the same arguments", () => {
	const args = recordedArgs(7);
	const settled = { id: "root/a", name: "write", args, status: "ok" as const, durationMs: 9 };
	const a = new NestedActivityItem({ ...settled, id: "root/a" });
	const b = new NestedActivityItem({ ...settled, id: "root/b" });
	const first = a.render(100).join("\n");
	expect(a.render(100).join("\n")).toBe(first);
	expect(b.render(100).join("\n")).toBe(first);
	// And an unchanged row keeps painting the same bytes across frames.
	for (let frame = 0; frame < 50; frame++) expect(a.render(100).join("\n")).toBe(first);
});

test("a malformed payload keeps the row it had, before and after it is cached", () => {
	const item = new NestedActivityItem({
		id: "root/1",
		name: "edit",
		args: '{"secret":"private',
		status: "ok",
		durationMs: 9,
	});
	const first = item.render(100).join("\n");
	const data = item.activityRowData();
	expect(data.type).toBe("edit");
	// JSON that carries no recognized field names the tool rather than flashing raw JSON, and
	// caching the parse changes no field of the row.
	expect(data.description).toBe("edit");
	expect(item.render(100).join("\n")).toBe(first);
	expect(item.activityRowData()).toMatchObject({ type: data.type, description: data.description, metadata: "ok" });
});

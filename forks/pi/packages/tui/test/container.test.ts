import assert from "node:assert";
import { describe, it } from "node:test";
import { Box } from "../src/components/box.ts";
import { Spacer } from "../src/components/spacer.ts";
import { Text } from "../src/components/text.ts";
import { Container, type TuiMouseEvent } from "../src/tui.ts";

function wheelAt(y: number, width: number, height: number): TuiMouseEvent {
	return {
		type: "wheel",
		button: "none",
		x: 0,
		y,
		screenX: 0,
		screenY: y,
		width,
		height,
		shift: false,
		alt: false,
		ctrl: false,
		wheelDelta: 1,
	};
}

// #9549: copying every transcript line on every frame made long fullscreen transcripts expensive.
describe("container output reuse", () => {
	it("returns the same lines while children are unchanged", () => {
		const text = new Text("hello", 0, 0);
		const inner = new Container();
		inner.addChild(text);
		inner.addChild(new Spacer(1));
		const outer = new Container();
		outer.addChild(inner);

		const first = outer.render(20);
		assert.strictEqual(outer.render(20), first);

		text.setText("changed");
		const changed = outer.render(20);
		assert.notStrictEqual(changed, first);
		assert.deepStrictEqual(
			changed.map((line) => line.trimEnd()),
			["changed", ""],
		);
		assert.deepStrictEqual(
			first.map((line) => line.trimEnd()),
			["hello", ""],
		);
	});

	it("re-renders when children are added or the width changes", () => {
		const container = new Container();
		container.addChild(new Text("a", 0, 0));
		const first = container.render(20);
		container.addChild(new Text("b", 0, 0));
		assert.deepStrictEqual(
			container.render(20).map((line) => line.trimEnd()),
			["a", "b"],
		);
		assert.notStrictEqual(container.render(10), first);
	});

	it("reuses box output while its children are unchanged", () => {
		const text = new Text("boxed", 0, 0);
		const box = new Box(1, 0);
		box.addChild(text);
		const first = box.render(20);
		assert.strictEqual(box.render(20), first);
		text.setText("next");
		assert.notStrictEqual(box.render(20), first);
	});

	it("dispatches mouse events by the rendered child heights", () => {
		const hits: string[] = [];
		const target = (name: string, lines: number) => ({
			render: () => Array.from({ length: lines }, () => name),
			invalidate: () => {},
			handleMouse: () => {
				hits.push(name);
				return { handled: true };
			},
		});
		const container = new Container();
		container.addChild(target("first", 2));
		container.addChild(target("second", 1));
		container.render(20);
		container.handleMouse(wheelAt(2, 20, 3));
		container.handleMouse(wheelAt(1, 20, 3));
		assert.deepStrictEqual(hits, ["second", "first"]);
	});

	it("renders virtualized line sources across nested containers and binary-searches mouse targets", () => {
		const hits: Array<{ name: string; y: number }> = [];
		const makeChild = (name: string, lines: string[]) => ({
			render: () => lines,
			invalidate: () => {},
			handleMouse: (event: { y: number }) => {
				hits.push({ name, y: event.y });
				return { handled: true };
			},
		});
		const inner = new Container();
		inner.addChild(makeChild("empty", []));
		inner.addChild(makeChild("a", ["a0", "a1"]));
		inner.addChild(makeChild("b", ["b0", "b1", "b2"]));

		const outer = new Container();
		outer.addChild(makeChild("header", ["h0"]));
		outer.addChild(inner);
		outer.addChild(makeChild("tail", ["t0", "t1"]));

		const virtual = outer.renderVirtual(20);
		const flat = outer.render(20);
		assert.strictEqual(virtual.length, flat.length);
		for (let i = 0; i < flat.length; i++) {
			assert.strictEqual(virtual.getLine(i), flat[i]);
		}
		assert.strictEqual(virtual.getLine(-1), undefined);
		assert.strictEqual(virtual.getLine(flat.length), undefined);

		// Binary-searched mouse dispatch through nested virtualized containers
		outer.handleMouse(wheelAt(0, 20, virtual.length));
		outer.handleMouse(wheelAt(2, 20, virtual.length));
		outer.handleMouse(wheelAt(5, 20, virtual.length));
		outer.handleMouse(wheelAt(7, 20, virtual.length));
		assert.deepStrictEqual(hits, [
			{ name: "header", y: 0 },
			{ name: "a", y: 1 },
			{ name: "b", y: 2 },
			{ name: "tail", y: 1 },
		]);
	});

	it("renderVirtual defers off-screen children when viewport is provided and materializes on scroll", () => {
		const container = new Container();
		const rendered = new Set<number>();
		for (let i = 0; i < 200; i++) {
			const idx = i;
			const rev = idx + 1;
			container.addChild({
				render: () => {
					rendered.add(idx);
					return [`row-${idx}-a`, `row-${idx}-b`, `row-${idx}-c`, `row-${idx}-d`, `row-${idx}-e`, `row-${idx}-f`];
				},
				renderVersion: () => rev,
				invalidate: () => {},
			});
		}

		// Initial follow-end render should materialize only the bottom viewport + overscan, leaving the top deferred.
		const initial = container.renderVirtual(40, { scrollTop: 0, viewportHeight: 20, followEnd: true });
		assert.strictEqual(initial.hasDeferred, true);
		assert.ok(rendered.has(199), "tail child should be materialized");
		assert.ok(!rendered.has(0), "top off-screen child should remain deferred");
		assert.ok(rendered.size < 60, `expected bounded initial renders, got ${rendered.size}`);

		// Scrolling to the top materializes the top children on demand.
		const top = container.renderVirtual(40, { scrollTop: 0, viewportHeight: 20, followEnd: false });
		assert.ok(rendered.has(0), "top child should materialize when scrolled into view");
		assert.strictEqual(top.getLine(0), "row-0-a");
	});

	it("renderVirtual evicts cold off-screen render caches via LRU while preserving heights", () => {
		const container = new Container();
		const evicted = new Set<number>();
		let renderCalls = 0;
		for (let i = 0; i < 600; i++) {
			const idx = i;
			const rev = idx + 1;
			container.addChild({
				render: () => {
					renderCalls++;
					return [`row-${idx}-0`, `row-${idx}-1`, `row-${idx}-2`, `row-${idx}-3`];
				},
				renderVersion: () => rev,
				invalidate: () => {},
				evictRenderCache: () => {
					evicted.add(idx);
				},
			});
		}

		// Sweep viewport from bottom to top across all 600 children (> 256 LRU cap).
		for (let scrollTop = 2360; scrollTop >= 0; scrollTop -= 80) {
			container.renderVirtual(40, { scrollTop, viewportHeight: 20, followEnd: false });
		}
		assert.ok(evicted.size > 200, `expected LRU to evict >200 cold blocks, got ${evicted.size}`);
		assert.ok(evicted.has(599), "bottom block should have been evicted after sweeping to top");

		// Scrolling back to bottom re-materializes cleanly and serves exact lines.
		const beforeBack = renderCalls;
		const back = container.renderVirtual(40, { scrollTop: 2380, viewportHeight: 20, followEnd: true });
		assert.ok(renderCalls > beforeBack, "evicted bottom blocks should re-materialize on return");
		assert.strictEqual(back.length, 600 * 4);
		assert.strictEqual(back.getLine(600 * 4 - 1), "row-599-3");
	});
});

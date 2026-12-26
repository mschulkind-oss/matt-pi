import assert from "node:assert";
import { describe, it } from "node:test";
import { Markdown, type MarkdownTheme } from "../src/components/markdown.ts";
import { Text } from "../src/components/text.ts";
import { type Component, Container } from "../src/tui.ts";

/** Counts its own renders and reports a revision only when asked to. */
class CountingChild implements Component {
	readonly name: string;
	readonly lines: string[];
	renders = 0;
	private revision = 0;

	constructor(name: string, lineCount = 2) {
		this.name = name;
		this.lines = Array.from({ length: lineCount }, (_, index) => `${name} ${index}`);
	}

	change(): void {
		this.revision += 1;
	}

	invalidate(): void {
		this.change();
	}

	renderVersion(): number {
		return this.revision;
	}

	render(_width: number): string[] {
		this.renders += 1;
		return this.lines;
	}
}

/** A component that predates the revision protocol: it cannot say whether it changed. */
class UnversionedChild implements Component {
	renders = 0;
	lines: string[] = ["unversioned"];

	invalidate(): void {}

	render(_width: number): string[] {
		this.renders += 1;
		return this.lines;
	}
}

const theme: MarkdownTheme = {
	heading: (text) => text,
	link: (text) => text,
	linkUrl: (text) => text,
	code: (text) => text,
	codeBlock: (text) => text,
	codeBlockBorder: (text) => text,
	quote: (text) => text,
	quoteBorder: (text) => text,
	hr: (text) => text,
	listBullet: (text) => text,
	bold: (text) => text,
	italic: (text) => text,
	strikethrough: (text) => text,
	underline: (text) => text,
};

describe("container render cache", () => {
	it("does not re-render an unchanged child on a second render", () => {
		const first = new CountingChild("first");
		const second = new CountingChild("second");
		const container = new Container();
		container.addChild(first);
		container.addChild(second);

		container.render(20);
		assert.strictEqual(first.renders, 1);
		assert.strictEqual(second.renders, 1);

		const cached = container.render(20);
		assert.strictEqual(first.renders, 1, "an unchanged child must not be rendered again");
		assert.strictEqual(second.renders, 1, "an unchanged child must not be rendered again");
		assert.deepStrictEqual(cached, ["first 0", "first 1", "second 0", "second 1"]);
	});

	it("re-renders exactly the child whose revision changed", () => {
		const first = new CountingChild("first");
		const second = new CountingChild("second");
		const third = new CountingChild("third");
		const container = new Container();
		for (const child of [first, second, third]) container.addChild(child);
		container.render(20);

		second.change();
		const lines = container.render(20);

		assert.strictEqual(first.renders, 1, "the sibling before the change is untouched");
		assert.strictEqual(second.renders, 2, "the changed child renders once more");
		assert.strictEqual(third.renders, 1, "the sibling after the change is untouched");
		assert.deepStrictEqual(lines, ["first 0", "first 1", "second 0", "second 1", "third 0", "third 1"]);
	});

	it("re-renders a child that cannot report a revision", () => {
		const child = new UnversionedChild();
		const container = new Container();
		container.addChild(child);

		container.render(20);
		container.render(20);
		assert.strictEqual(child.renders, 2, "a child with no revision is rendered every frame");

		child.lines = ["changed"];
		assert.deepStrictEqual(container.render(20), ["changed"]);
	});

	it("keeps the previous lines when a re-rendered child produced the same lines", () => {
		const unchangedOutput = new CountingChild("child");
		const container = new Container();
		container.addChild(unchangedOutput);
		const before = container.render(20);

		unchangedOutput.change();
		const after = container.render(20);
		assert.strictEqual(unchangedOutput.renders, 2, "a reported change still renders the child");
		assert.strictEqual(after, before, "identical lines reuse the previous result");
	});

	it("produces fresh lines when a child's output changed", () => {
		const unversioned = new UnversionedChild();
		const container = new Container();
		container.addChild(unversioned);
		const before = container.render(20);

		unversioned.lines = ["after"];
		const after = container.render(20);
		assert.notStrictEqual(after, before);
		assert.deepStrictEqual(after, ["after"]);
	});

	it("re-renders every child when the width changes", () => {
		const first = new CountingChild("first");
		const second = new CountingChild("second");
		const container = new Container();
		container.addChild(first);
		container.addChild(second);
		container.render(20);
		container.render(10);

		assert.strictEqual(first.renders, 2);
		assert.strictEqual(second.renders, 2);
	});

	it("re-renders children after invalidate and after the child list changes", () => {
		const first = new CountingChild("first");
		const container = new Container();
		container.addChild(first);
		container.render(20);

		container.invalidate();
		container.render(20);
		assert.strictEqual(first.renders, 2, "invalidate asks every child to render again");

		const second = new CountingChild("second");
		container.addChild(second);
		assert.deepStrictEqual(container.render(20), ["first 0", "first 1", "second 0", "second 1"]);
		assert.strictEqual(first.renders, 2, "adding a child does not re-render its siblings");

		container.removeChild(second);
		assert.deepStrictEqual(container.render(20), ["first 0", "first 1"]);
	});

	it("renders a fixed number of children per frame regardless of transcript size", () => {
		// The render cost of a long transcript must not grow with its length: a frame that changes
		// one child renders that child and nothing else. This is the structural form of the
		// "no cliff between 5,000 and 6,000 entries" bound, and it does not depend on wall time.
		for (const size of [5_000, 5_500, 6_000, 7_500]) {
			const children = Array.from({ length: size }, (_, index) => new CountingChild(`row-${index}`, 1));
			const container = new Container();
			for (const child of children) container.addChild(child);
			container.render(80);
			const afterFirstFrame = children.map((child) => child.renders);
			assert.ok(
				afterFirstFrame.every((count) => count === 1),
				`every child renders once on the first frame at ${size} entries`,
			);

			const changed = children[size - 1]!;
			changed.change();
			container.render(80);
			const rendered = children.filter((child) => child.renders > 1);
			assert.deepStrictEqual(
				rendered.map((child) => child.name),
				[changed.name],
				`only the changed child re-renders at ${size} entries`,
			);
		}
	});

	it("renders byte-identical lines to rendering every child in order", () => {
		const markdown = new Markdown("## Heading\n\nBody **bold** text.", 1, 0, theme);
		const text = new Text("\x1b[31mred\x1b[39m text", 1, 0);
		const child = new CountingChild("child", 3);
		const container = new Container();
		for (const component of [markdown, text, child]) container.addChild(component);

		const reference = (width: number): string[] => [
			...markdown.render(width),
			...text.render(width),
			...child.render(width),
		];

		const firstPass = container.render(40);
		assert.deepStrictEqual(firstPass, reference(40));

		child.change();
		text.setText("replacement");
		const secondPass = container.render(40);
		assert.deepStrictEqual(secondPass, reference(40));

		const thirdPass = container.render(33);
		assert.deepStrictEqual(thirdPass, reference(33));
	});
});

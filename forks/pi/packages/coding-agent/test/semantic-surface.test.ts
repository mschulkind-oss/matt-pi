import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SemanticNode, SemanticTranscriptItem } from "../src/core/extensions/types.ts";
import {
	renderSemanticNode,
	renderSemanticTranscriptItem,
	type SemanticTheme,
} from "../src/modes/interactive/components/semantic-surface.ts";
import { visibleWidth } from "@earendil-works/pi-tui";

// Plain theme: wraps tokens in markers so tests can see tone choices without ANSI noise.
const theme: SemanticTheme = {
	fg: (token, text) => `<${token}>${text}</${token}>`,
	bold: (text) => `**${text}**`,
};

const stripMarkers = (line: string) => line.replace(/<\/?[a-z]+>/g, "").replace(/\*\*/g, "");

describe("renderSemanticNode", () => {
	it("renders empty collections as zero lines", () => {
		assert.deepEqual(renderSemanticNode({ kind: "list", items: [] }, 40, theme).lines, []);
		assert.deepEqual(renderSemanticNode({ kind: "tree", nodes: [] }, 40, theme).lines, []);
		assert.deepEqual(renderSemanticNode({ kind: "log", lines: [] }, 40, theme).lines, []);
	});

	it("renders an unknown kind as an explicit unsupported marker", () => {
		const result = renderSemanticNode({ kind: "hologram" } as unknown as SemanticNode, 60, theme);
		assert.equal(stripMarkers(result.lines[0]), "[unsupported surface: hologram]");
	});

	it("clamps widths below 1 to 1 without throwing", () => {
		const node: SemanticNode = { kind: "text", lines: [{ text: "abcdef" }], wrap: false };
		for (const width of [0, -5, Number.NaN]) {
			const result = renderSemanticNode(node, width, theme);
			assert.ok(result.lines.length >= 1);
			for (const line of result.lines) assert.ok(visibleWidth(line) <= 1);
		}
	});

	it("keeps every line within the requested width", () => {
		const node: SemanticNode = {
			kind: "metricsBar",
			items: [
				{ label: "model", value: "claude-opus-long-name", tone: "cyan", priority: 2 },
				{ label: "ctx", value: "62%", tone: "warning", priority: 1 },
				{ label: "cost", value: "$1.23", tone: "dim", priority: 3 },
			],
			right: [{ label: "branch", value: "main", tone: "success" }],
		};
		for (const width of [20, 40, 80]) {
			for (const line of renderSemanticNode(node, width, theme).lines) {
				assert.ok(visibleWidth(line) <= width, `line too wide at ${width}: ${line}`);
			}
		}
	});

	it("drops low-priority metrics first when narrow", () => {
		const node: SemanticNode = {
			kind: "metricsBar",
			items: [
				{ label: "a", value: "1", priority: 1 },
				{ label: "b", value: "2", priority: 9 },
			],
		};
		const wide = stripMarkers(renderSemanticNode(node, 80, theme).lines[0]);
		const narrow = stripMarkers(renderSemanticNode(node, 6, theme).lines[0]);
		assert.match(wide, /b 2/);
		assert.doesNotMatch(narrow, /b 2/);
	});

	it("records click hit targets for tree and list actions", () => {
		const node: SemanticNode = {
			kind: "list",
			items: [{ id: "row-1", label: "Run tests", actions: [{ id: "open", label: "Open" }] }],
		};
		const result = renderSemanticNode(node, 60, theme);
		assert.equal(result.hitTargets.length, 1);
		assert.equal(result.hitTargets[0].actionId, "open");
		assert.equal(result.hitTargets[0].targetId, "row-1");
		assert.equal(result.hitTargets[0].line, 1);
	});

	it("uses the v1 tone palette: text, dim, and cyan are accepted", () => {
		const node: SemanticNode = {
			kind: "text",
			lines: [{ text: "t", tone: "text" }, { text: "d", tone: "dim" }, { text: "c", tone: "cyan" }],
		};
		const result = renderSemanticNode(node, 40, theme);
		assert.equal(result.lines.length, 3);
		assert.match(result.lines[0], /<text>t<\/text>/);
		assert.match(result.lines[1], /<dim>d<\/dim>/);
		assert.match(result.lines[2], /\x1b\[38;2;125;207;255m/);
	});

	it("renders log with a fixed window and follows the tail by default", () => {
		const lines = Array.from({ length: 10 }, (_, i) => ({ text: `line ${i}` }));
		const result = renderSemanticNode({ kind: "log", lines, maxHeight: 3 }, 40, theme);
		assert.deepEqual(result.lines.map(stripMarkers), ["line 7", "line 8", "line 9"]);
	});

	it("renders form fields with secrets masked", () => {
		const node: SemanticNode = {
			kind: "form",
			title: "Login",
			fields: [
				{ kind: "input", id: "user", label: "User", value: "matt" },
				{ kind: "input", id: "pw", label: "Password", inputType: "secret", value: "hunter2" },
			],
		};
		const text = renderSemanticNode(node, 60, theme).lines.map(stripMarkers).join("\n");
		assert.match(text, /User: matt/);
		assert.doesNotMatch(text, /hunter2/);
		assert.match(text, /Password: •{7}/);
	});
});

describe("renderSemanticTranscriptItem", () => {
	it("collapses to one summary line and expands detail below it", () => {
		const item: SemanticTranscriptItem = {
			summary: "3 tool calls",
			detail: { kind: "text", lines: [{ text: "read a.ts" }, { text: "edit b.ts" }] },
		};
		assert.equal(renderSemanticTranscriptItem(item, 40, theme, false).lines.length, 1);
		assert.equal(renderSemanticTranscriptItem(item, 40, theme, true).lines.length, 3);
	});
});

describe("renderSemanticNode remaining kinds", () => {
	it("renders table rows and keeps every line within width", () => {
		const node: SemanticNode = {
			kind: "table",
			title: "Usage",
			columns: ["Name", "Tokens"],
			rows: [{ id: "r1", cells: ["main", "1200"] }],
		} as unknown as SemanticNode;
		const result = renderSemanticNode(node, 30, theme);
		assert.ok(result.lines.length >= 2);
		for (const line of result.lines) assert.ok(visibleWidth(line) <= 30);
		assert.match(result.lines.map(stripMarkers).join("\n"), /main/);
	});

	it("renders diff hunks with add/remove tones", () => {
		const node: SemanticNode = { kind: "diff", title: "Edit", hunks: ["+added line", "-removed line", " context"] };
		const lines = renderSemanticNode(node, 40, theme).lines.map(stripMarkers);
		assert.ok(lines.some((line) => line.includes("+added line")));
		assert.ok(lines.some((line) => line.includes("-removed line")));
	});

	it("renders panel children in stack layout without dropping siblings", () => {
		const node: SemanticNode = {
			kind: "panel",
			layout: "stack",
			title: "Status",
			children: [
				{ kind: "text", lines: [{ text: "first" }] },
				{ kind: "hologram" } as unknown as SemanticNode,
				{ kind: "text", lines: [{ text: "third" }] },
			],
		};
		const text = renderSemanticNode(node, 60, theme).lines.map(stripMarkers).join("\n");
		assert.match(text, /first/);
		assert.match(text, /\[unsupported surface: hologram\]/);
		assert.match(text, /third/);
	});

	it("renders picker items and records item hit targets", () => {
		const node: SemanticNode = {
			kind: "picker",
			title: "Model",
			placeholder: "filter",
			items: [{ id: "opus", label: "opus", actions: [{ id: "pick", label: "Pick" }] }],
		};
		const result = renderSemanticNode(node, 50, theme);
		assert.match(result.lines.map(stripMarkers).join("\n"), /opus/);
		assert.ok(result.hitTargets.some((target) => target.targetId === "opus" && target.actionId === "pick"));
	});

	it("renders standalone actions as a clickable row", () => {
		const node: SemanticNode = {
			kind: "actions",
			items: [{ id: "refresh", label: "Refresh", shortcut: "r" }, { id: "close", label: "Close", destructive: true }],
		};
		const result = renderSemanticNode(node, 60, theme);
		assert.equal(result.lines.length, 1);
		assert.deepEqual(result.hitTargets.map((target) => target.actionId), ["refresh", "close"]);
	});
});

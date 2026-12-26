import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { SemanticNode, SemanticTranscriptItem } from "../src/core/extensions/types.ts";
import { CustomEntryComponent } from "../src/modes/interactive/components/custom-entry.ts";
import { CustomMessageComponent } from "../src/modes/interactive/components/custom-message.ts";
import {
	renderSemanticNode,
	renderSemanticTranscriptItem,
	SemanticSurfaceComponent,
	shortcutMatches,
	type SemanticTheme,
} from "../src/modes/interactive/components/semantic-surface.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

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

	it("renders list item icons without redundant bullet or checkbox markers", () => {
		const node: SemanticNode = {
			kind: "list",
			title: "Todo List — 2 remaining",
			items: [
				{ id: "1", icon: "◉", label: "1. Active task", tone: "warning" },
				{ id: "2", icon: "○", label: "2. Queued task" },
			],
		};
		const lines = renderSemanticNode(node, 60, theme).lines;
		assert.equal(stripMarkers(lines[0]), "Todo List — 2 remaining");
		assert.equal(stripMarkers(lines[1]), "  ◉ 1. Active task");
		assert.match(lines[1], /<warning>1\. Active task<\/warning>/);
		assert.equal(stripMarkers(lines[2]), "  ○ 2. Queued task");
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

	// Identity theme: marker tags would count toward visibleWidth and skew clamping.
	const plainTheme: SemanticTheme = { fg: (_token, text) => text, bold: (text) => text };
	const metricsFixture = (narrowMode: "collapse" | "wrap"): SemanticNode => ({
		kind: "metricsBar",
		narrowMode,
		items: [
			{ label: "dir", value: "matt-pi", priority: 1 },
			{ label: "branch", value: "main", priority: 1 },
			{ label: "model", value: "claude-sonnet-4", priority: 2 },
			{ label: "ctx", value: "62%", priority: 1 },
			{ label: "cost", value: "$1.23", priority: 3 },
			{ label: "tokens", value: "12k", priority: 4 },
		],
		right: [{ label: "total", value: "$4.56" }],
	});

	for (const narrowMode of ["collapse", "wrap"] as const) {
		for (const width of [80, 120, 160]) {
			it(`adapts metricsBar to ${width} cols in ${narrowMode} mode`, () => {
				const lines = renderSemanticNode(metricsFixture(narrowMode), width, plainTheme).lines;
				for (const line of lines) assert.ok(visibleWidth(line) <= width, `too wide at ${width}: ${line}`);
				if (width >= 140) {
					assert.equal(lines.length, 1, "wide threshold keeps a single row");
				} else {
					assert.ok(lines.length >= 2, "narrow items plus right use two or more rows");
					assert.match(lines[lines.length - 1], /total \$4\.56/);
				}
				const joined = lines.join("\n");
				if (narrowMode === "wrap") {
					for (const want of [
						"dir matt-pi",
						"branch main",
						"model claude-sonnet-4",
						"ctx 62%",
						"cost $1.23",
						"tokens 12k",
					]) {
						assert.equal(joined.split(want).length - 1, 1, `${want} must appear exactly once:\n${joined}`);
					}
				}
			});
		}
	}

	it("collapse keeps the priority-1 items on row one and drops the lowest priority", () => {
		const lines = renderSemanticNode(metricsFixture("collapse"), 60, plainTheme).lines;
		assert.equal(lines.length, 2);
		assert.match(lines[0], /dir matt-pi/);
		assert.match(lines[0], /ctx 62%/);
		assert.doesNotMatch(lines[0], /tokens|cost/);
		assert.match(lines[1], /total \$4\.56/);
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

	it("collapses overflowing wider right zone by priority on a wide metricsBar row", () => {
		const node: SemanticNode = {
			kind: "metricsBar",
			wideThresholdCols: 60,
			items: [{ label: "model", value: "claude", priority: 1 }],
			right: [
				{ label: "ctx", value: "50%", priority: 1 },
				{ label: "extra", value: "very-long-secondary-metric-that-definitely-overflows-the-row", priority: 9 },
			],
		};
		const lines = renderSemanticNode(node, 72, theme).lines;
		assert.equal(lines.length, 1);
		const plain = stripMarkers(lines[0]);
		assert.match(plain, /model claude/);
		assert.match(plain, /ctx 50%/);
		assert.doesNotMatch(plain, /extra/);
		assert.ok(visibleWidth(lines[0]) <= 72);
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
			lines: [
				{ text: "t", tone: "text" },
				{ text: "d", tone: "dim" },
				{ text: "c", tone: "cyan" },
			],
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

describe("SemanticSurfaceComponent", () => {
	it("dispatches submit with current field values", () => {
		let submitted: Record<string, string> | undefined;
		const component = new SemanticSurfaceComponent({
			surfaceKey: "login",
			theme,
			dialog: true,
			node: { kind: "form", fields: [{ kind: "input", id: "user", label: "User", value: "" }] },
			onSubmit: (values) => {
				submitted = values;
			},
		});
		component.render(40);
		component.handleInput("a");
		component.handleInput("\r");
		assert.deepEqual(submitted, { user: "a" });
	});

	it("cancels dialogs on Escape", () => {
		let cancelled = false;
		const component = new SemanticSurfaceComponent({
			surfaceKey: "d",
			theme,
			dialog: true,
			node: { kind: "text", lines: [{ text: "hi" }] },
			onCancel: () => {
				cancelled = true;
			},
		});
		component.handleInput("\x1b");
		assert.equal(cancelled, true);
	});

	it("keeps unsaved input across setNode snapshots", () => {
		const component = new SemanticSurfaceComponent({
			surfaceKey: "f",
			theme,
			node: { kind: "form", fields: [{ kind: "input", id: "q", label: "Q", value: "" }] },
		});
		component.handleInput("x");
		component.setNode({ kind: "form", fields: [{ kind: "input", id: "q", label: "Q", value: "" }] });
		assert.deepEqual(component.getValues(), { q: "x" });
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
			items: [
				{ id: "refresh", label: "Refresh", shortcut: "r" },
				{ id: "close", label: "Close", destructive: true },
			],
		};
		const result = renderSemanticNode(node, 60, theme);
		assert.equal(result.lines.length, 1);
		assert.equal(stripMarkers(result.lines[0]), "[r Refresh] [Close]");
		assert.deepEqual(
			result.hitTargets.map((target) => target.actionId),
			["refresh", "close"],
		);
	});
});

describe("SemanticSurfaceComponent dialog lifecycle", () => {
	it("resolves only once: submit then Escape does not cancel", () => {
		let calls = 0;
		const component = new SemanticSurfaceComponent({
			surfaceKey: "once",
			theme,
			dialog: true,
			node: { kind: "form", fields: [{ kind: "input", id: "a", label: "A", value: "" }] },
			onSubmit: () => {
				calls++;
			},
			onCancel: () => {
				calls++;
			},
		});
		component.handleInput("\r");
		component.handleInput("\x1b");
		assert.equal(calls, 1);
	});
});

describe("SemanticSurfaceComponent dialog settlement contract", () => {
	it("action-only dialogs settle with the action event", () => {
		const settled: unknown[] = [];
		const component = new SemanticSurfaceComponent({
			surfaceKey: "pick",
			theme,
			dialog: true,
			node: { kind: "actions", items: [{ id: "go", label: "Go" }] },
			onActionSettle: (event) => settled.push(event),
		});
		component.render(80);
		component.handleMouse({ type: "click", button: "left", x: 1, y: 0, width: 80 } as never);
		component.handleInput("\x1b");
		assert.deepEqual(settled, [{ actionId: "go", targetId: undefined, payload: undefined }]);
	});

	it("title, width cap, and maxHeight shape the rendered dialog", () => {
		const component = new SemanticSurfaceComponent({
			surfaceKey: "frame",
			theme,
			dialog: true,
			title: "Pick one",
			width: 10,
			maxHeight: 3,
			node: { kind: "text", lines: [{ text: "a" }, { text: "b" }, { text: "c" }, { text: "d" }] },
		});
		const lines = component.render(80);
		assert.equal(lines.length, 3);
		assert.equal(stripMarkers(lines[0]), "Pick one");
		for (const line of lines) assert.ok(visibleWidth(line) <= 80);
	});
});

describe("SemanticTranscriptItem through transcript components", () => {
	const item: SemanticTranscriptItem = {
		summary: "3 tool calls",
		detail: { kind: "text", lines: [{ text: "read a.ts" }, { text: "edit b.ts" }] },
	};
	const message = {
		role: "custom",
		customType: "semantic-demo",
		content: "",
		display: true,
		details: { semantic: item },
		timestamp: 0,
	} as never;

	it("CustomMessageComponent keeps the 1-line collapsed clamp and expands detail", () => {
		initTheme("dark");
		const component = new CustomMessageComponent(message);
		const collapsed = component.render(60);
		assert.equal(collapsed.length, 1);
		component.setExpanded(true);
		const expanded = component.render(60).map(stripMarkers).join("\n");
		assert.match(expanded, /read a\.ts/);
		assert.match(expanded, /edit b\.ts/);
	});
});

describe("SemanticSurfaceComponent review fixes", () => {
	it("standalone input dialog submits the typed value", () => {
		const submitted: Record<string, string>[] = [];
		const component = new SemanticSurfaceComponent({
			surfaceKey: "name",
			theme,
			dialog: true,
			node: { kind: "input", id: "name", label: "Name", value: "" },
			onSubmit: (values) => submitted.push(values),
		});
		component.handleInput("h");
		component.handleInput("i");
		component.handleInput("\r");
		assert.deepEqual(submitted, [{ name: "hi" }]);
	});

	it("log surface dispatches its root action shortcut instead of ignoring it", () => {
		const actions: string[] = [];
		const component = new SemanticSurfaceComponent({
			surfaceKey: "logs",
			theme,
			node: {
				kind: "log",
				lines: [{ text: "one" }],
				actions: [{ id: "clear", label: "Clear", shortcut: "c" }],
			},
			onAction: (event) => actions.push(event.actionId),
		});
		component.handleInput("c");
		assert.deepEqual(actions, ["clear"]);
	});

	it("nested list item shortcut activates the item action", () => {
		const actions: Array<{ actionId: string; targetId?: string }> = [];
		const component = new SemanticSurfaceComponent({
			surfaceKey: "todos",
			theme,
			node: {
				kind: "list",
				items: [{ id: "t1", label: "Task", actions: [{ id: "done", label: "Done", shortcut: "d" }] }],
			},
			onAction: (event) => actions.push({ actionId: event.actionId, targetId: event.targetId }),
		});
		component.handleInput("d");
		assert.equal(actions.length, 1);
		assert.equal(actions[0].actionId, "done");
	});
});

describe("InteractiveMode semantic dialog host boundary", () => {
	const makeHost = () => {
		const legacyHidden: boolean[] = [];
		const warnings: string[] = [];
		const legacyHandle = { setHidden: (hidden: boolean) => legacyHidden.push(hidden), hide: () => {} };
		const host: any = {
			extensionOverlays: new Map([[legacyHandle, () => {}]]),
			semanticDialogs: new Map(),
			semanticActionHandlers: new Set(),
			semanticOverlayHandles: new Map(),
			semanticOverlayClosers: new Map(),
			ui: { requestRender: () => {}, showOverlay: () => ({ setHidden: () => {}, hide: () => {} }) },
			showWarning: (message: string) => warnings.push(message),
		};
		for (const name of ["setSemanticOverlaysHidden", "emitSemanticAction", "createSemanticComponent"]) {
			host[name] = (InteractiveMode as any).prototype[name].bind(host);
		}
		host.showExtensionCustom = (factory: (...args: unknown[]) => unknown) => {
			return new Promise((resolve) => {
				host.component = factory({}, {}, {}, resolve);
			});
		};
		return { host, legacyHidden, warnings };
	};

	it("hides legacy overlays while a dialog is open and isolates throwing listeners", async () => {
		initTheme("dark");
		const { host, legacyHidden, warnings } = makeHost();
		const ui: any = (InteractiveMode as any).prototype.createExtensionUIContext.call(host);
		const seen: string[] = [];
		ui.onSemanticAction(() => {
			throw new Error("boom");
		});
		ui.onSemanticAction((event: { actionId: string }) => seen.push(event.actionId));

		const pending = ui.requestSemanticDialog("pick", {
			kind: "actions",
			items: [{ id: "go", label: "Go" }],
		});
		assert.deepEqual(legacyHidden, [true]);
		host.component.render(80);
		host.component.handleMouse({ type: "click", button: "left", x: 1, y: 0, width: 80 });
		const result = await pending;
		assert.equal(result.actionId, "go");
		assert.deepEqual(seen, ["go"]);
		assert.equal(warnings.length, 1);
		assert.deepEqual(legacyHidden, [true, false]);
	});

	it("Escape cancels a dialog and resolves undefined", async () => {
		initTheme("dark");
		const { host, legacyHidden } = makeHost();
		const ui: any = (InteractiveMode as any).prototype.createExtensionUIContext.call(host);
		const pending = ui.requestSemanticDialog("cancel-me", {
			kind: "actions",
			items: [{ id: "go", label: "Go" }],
		});
		host.component.handleInput("\x1b");
		assert.equal(await pending, undefined);
		assert.deepEqual(legacyHidden, [true, false]);
	});
});

describe("semantic transcript regression fixes", () => {
	const semanticMessage = (disposition?: "communication") =>
		({
			role: "custom",
			customType: "semantic-demo",
			content: "",
			display: true,
			details: {
				semantic: {
					summary: "3 tool calls",
					...(disposition ? { disposition } : {}),
					detail: { kind: "text", lines: [{ text: "read a.ts" }] },
				},
			},
			timestamp: 0,
		}) as never;

	it("repeated expansion replaces the semantic child instead of stacking views", () => {
		initTheme("dark");
		const component = new CustomMessageComponent(semanticMessage());
		for (let cycle = 0; cycle < 2; cycle++) {
			component.setExpanded(true);
			component.setExpanded(false);
		}
		component.setExpanded(true);
		const views = component.children.filter((child) => child.constructor.name === "SemanticTranscriptView");
		assert.equal(views.length, 1);
		assert.match(component.render(60).map(stripMarkers).join("\n"), /read a\.ts/);
	});

	it("semantic communication disposition is not folded on CustomMessageComponent", () => {
		initTheme("dark");
		const component = new CustomMessageComponent(semanticMessage("communication"));
		assert.equal(component.routineActivity(), undefined);
	});

	it("CustomMessageComponent without a disposition still folds semantic items", () => {
		initTheme("dark");
		const component = new CustomMessageComponent(semanticMessage());
		assert.ok(component.routineActivity());
	});

	it("semantic communication disposition is not folded on CustomEntryComponent", () => {
		initTheme("dark");
		const entry = (disposition?: "communication") =>
			({
				type: "custom",
				id: "e1",
				customType: "semantic-entry",
				data: {
					semantic: {
						summary: "s",
						...(disposition ? { disposition } : {}),
						detail: { kind: "text", lines: [{ text: "d" }] },
					},
				},
				timestamp: 0,
			}) as never;
		const renderer = () => ({ render: () => ["row"], invalidate: () => {} }) as never;
		assert.equal(new CustomEntryComponent(entry("communication"), renderer).routineActivity(), undefined);
		assert.ok(new CustomEntryComponent(entry(), renderer).routineActivity());
	});

	it("follow-end false log starts at the top so the first Down key moves one line", () => {
		const component = new SemanticSurfaceComponent({
			surfaceKey: "tail",
			theme,
			node: {
				kind: "log",
				followEnd: false,
				maxHeight: 2,
				lines: [{ text: "one" }, { text: "two" }, { text: "three" }, { text: "four" }],
			},
		});
		const before = component.render(40).map(stripMarkers).join("\n");
		assert.match(before, /one/);
		component.handleInput("\x1b[B");
		const after = component.render(40).map(stripMarkers).join("\n");
		assert.match(after, /two/);
		assert.doesNotMatch(after, /four/);
	});

	it("overlong dialog titles are clamped to the rendered width", () => {
		const component = new SemanticSurfaceComponent({
			surfaceKey: "long-title",
			theme,
			dialog: true,
			title: "x".repeat(200),
			node: { kind: "text", lines: [{ text: "body" }] },
		});
		for (const line of component.render(30)) assert.ok(visibleWidth(line) <= 30);
	});
});

describe("semantic header/footer precedence and overlay ordering", () => {
	const makeSlotHost = () => {
		const calls: Array<{ slot: string; factory: unknown }> = [];
		const host: any = {
			semanticHeaderKey: undefined,
			semanticFooterKey: undefined,
			legacyHeaderFactory: undefined,
			legacyFooterFactory: undefined,
			semanticOverlayClosers: new Map(),
			semanticOverlayHandles: new Map(),
			semanticActionHandlers: new Set(),
			semanticDialogs: new Map(),
			ui: { requestRender: () => {} },
			setExtensionWidget: () => {},
			setExtensionHeader: (factory: unknown) => calls.push({ slot: "header", factory }),
			setExtensionFooter: (factory: unknown) => calls.push({ slot: "footer", factory }),
		};
		for (const name of [
			"setExtensionSemanticSurface",
			"setLegacyHeader",
			"setLegacyFooter",
			"createSemanticComponent",
		]) {
			host[name] = (InteractiveMode as any).prototype[name].bind(host);
		}
		return { host, calls };
	};

	it("clearing a semantic header restores the remaining legacy header", () => {
		initTheme("dark");
		const { host, calls } = makeSlotHost();
		const legacy = () => ({ render: () => [], invalidate: () => {} });
		host.setLegacyHeader(legacy);
		host.setExtensionSemanticSurface("hdr", "header", { kind: "text", lines: [{ text: "semantic" }] });
		assert.equal(host.semanticHeaderKey, "hdr");
		host.setExtensionSemanticSurface("hdr", "header", undefined);
		assert.equal(host.semanticHeaderKey, undefined);
		assert.equal(calls[calls.length - 1].factory, legacy);
	});

	it("clearing a semantic footer restores the built-in footer when no legacy footer remains", () => {
		initTheme("dark");
		const { host, calls } = makeSlotHost();
		host.setExtensionSemanticSurface("ftr", "footer", { kind: "text", lines: [{ text: "semantic" }] });
		host.setExtensionSemanticSurface("ftr", "footer", undefined);
		assert.equal(calls[calls.length - 1].factory, undefined);
	});

	it("legacy setHeader while a semantic header owns the slot is remembered but not mounted", () => {
		initTheme("dark");
		const { host, calls } = makeSlotHost();
		host.setExtensionSemanticSurface("hdr", "header", { kind: "text", lines: [{ text: "semantic" }] });
		const before = calls.length;
		host.setLegacyHeader(() => ({ render: () => [], invalidate: () => {} }));
		assert.equal(calls.length, before);
		assert.ok(host.legacyHeaderFactory);
	});

	it("legacy overlays opened while a semantic dialog is open start hidden", async () => {
		initTheme("dark");
		const handle = {
			hidden: [] as boolean[],
			setHidden(h: boolean) {
				this.hidden.push(h);
			},
			hide() {},
		};
		const host: any = {
			editor: { getText: () => "", setText: () => {} },
			keybindings: {},
			nextBlockingOverlayId: 0,
			extensionOverlays: new Map(),
			semanticDialogs: new Map([["open", {}]]),
			ui: { showOverlay: () => handle, requestRender: () => {} },
		};
		host.showExtensionCustom = (InteractiveMode as any).prototype.showExtensionCustom;
		const pending = host.showExtensionCustom(() => ({ render: () => [], invalidate: () => {} }), { overlay: true });
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepEqual(handle.hidden, [true]);
		host.extensionOverlays.forEach((_close: unknown, key: { hide(): void }) => key.hide());
		void pending;
	});
});

describe("interactive semantic surface (unified protocol s5)", () => {
	const PICKER: SemanticNode = {
		kind: "picker",
		title: "Model",
		placeholder: "type to filter",
		items: [
			{ id: "opus", label: "Claude Opus", detail: "large" },
			{ id: "sonnet", label: "Claude Sonnet" },
			{ id: "haiku", label: "Haiku", detail: "fast" },
		],
	};

	const dialog = (
		node: SemanticNode,
		extra: Partial<ConstructorParameters<typeof SemanticSurfaceComponent>[0]> = {},
	) => {
		const settled: unknown[] = [];
		const actions: Array<{ actionId: string; targetId?: string }> = [];
		const component = new SemanticSurfaceComponent({
			surfaceKey: "d",
			node,
			theme,
			dialog: true,
			onAction: (event) => actions.push({ actionId: event.actionId, targetId: event.targetId }),
			onSelect: (id) => settled.push({ select: id }),
			onSubmit: (values) => settled.push({ submit: values }),
			onCancel: () => settled.push("cancel"),
			onActionSettle: (event) => settled.push({ action: event.actionId, targetId: event.targetId }),
			...extra,
		});
		return { component, settled, actions };
	};

	it("picker filters items by case-insensitive subsequence and keeps the placeholder hidden while typing", () => {
		const { component } = dialog(PICKER);
		component.render(60);
		component.handleInput("H");
		component.handleInput("K");
		const plain = component.render(60).map(stripMarkers).join("\n");
		assert.match(plain, /> HK▏/);
		assert.doesNotMatch(plain, /Claude Opus/);
		assert.doesNotMatch(plain, /type to filter/);
	});

	it("picker shows the placeholder when empty and (no matches) when nothing survives the filter", () => {
		const { component } = dialog(PICKER);
		assert.match(component.render(60).map(stripMarkers).join("\n"), /type to filter/);
		component.handleInput("z");
		component.handleInput("z");
		assert.match(component.render(60).map(stripMarkers).join("\n"), /\(no matches\)/);
	});

	it("picker Up/Down moves the selection and Enter settles with the selected id", () => {
		const { component, settled } = dialog(PICKER);
		component.handleInput("\x1b[B");
		component.handleInput("\x1b[B");
		assert.equal(component.getSelectedId(), "haiku");
		component.handleInput("\r");
		assert.deepEqual(settled, [{ select: "haiku" }]);
	});

	it("picker Escape cancels and resolves undefined", () => {
		const { component, settled } = dialog(PICKER);
		component.handleInput("\x1b");
		assert.deepEqual(settled, ["cancel"]);
	});

	it("picker item click settles with the clicked id", () => {
		const { component, settled } = dialog(PICKER);
		const lines = component.render(60);
		const row = lines.findIndex((line) => stripMarkers(line).includes("Claude Sonnet"));
		component.handleMouse({ type: "click", button: "left", x: 3, y: row, width: 60 } as never);
		assert.deepEqual(settled, [{ select: "sonnet" }]);
	});

	it("form submit is refused while a required field is empty and succeeds once it is filled", () => {
		const node: SemanticNode = {
			kind: "form",
			fields: [{ kind: "input", id: "name", label: "Name", required: true }],
		} as SemanticNode;
		const { component, settled } = dialog(node);
		component.handleInput("\r");
		assert.deepEqual(settled, []);
		for (const ch of "ab") component.handleInput(ch);
		component.handleInput("\r");
		assert.deepEqual(settled, [{ submit: { name: "ab" } }]);
	});

	it("nested panel children expose their input fields to the form controls", () => {
		const node: SemanticNode = {
			kind: "panel",
			layout: "stack",
			children: [{ kind: "input", id: "q", label: "Query", required: true }],
		};
		const { component, settled } = dialog(node);
		component.handleInput("x");
		component.handleInput("\r");
		assert.deepEqual(settled, [{ submit: { q: "x" } }]);
	});

	it("mixed panel reaches the log with Tab so Up/Down scroll it while a field exists", () => {
		const lines = Array.from({ length: 10 }, (_, i) => ({ text: `line ${i}` }));
		const node: SemanticNode = {
			kind: "panel",
			layout: "stack",
			children: [
				{ kind: "input", id: "q", label: "Query" },
				{ kind: "log", lines, maxHeight: 3 },
			],
		};
		const { component, settled } = dialog(node, { dialog: false });
		component.handleInput("\t");
		component.handleInput("\x1b[A");
		component.handleInput("\x1b[A");
		assert.match(component.render(40).map(stripMarkers).join("\n"), /line 6/);
		component.handleInput("\t");
		component.handleInput("x");
		assert.match(component.render(40).map(stripMarkers).join("\n"), /Query/);
		assert.deepEqual(settled, []);
	});

	it("log scrolls with Up/Down and keeps its offset across a node refresh", () => {
		const lines = Array.from({ length: 10 }, (_, i) => ({ text: `line ${i}` }));
		const node: SemanticNode = { kind: "log", lines, maxHeight: 3 };
		const { component } = dialog(node, { dialog: false });
		assert.match(component.render(40).map(stripMarkers).join("\n"), /line 9/);
		component.handleInput("\x1b[A");
		component.handleInput("\x1b[A");
		assert.match(component.render(40).map(stripMarkers).join("\n"), /line 6/);
		component.setNode({ ...node, lines: [...lines] } as SemanticNode);
		assert.match(component.render(40).map(stripMarkers).join("\n"), /line 6/);
	});

	it("panel layout split places children side by side at width >= 80", () => {
		const node: SemanticNode = {
			kind: "panel",
			layout: "split",
			children: [
				{ kind: "list", items: [{ id: "l1", label: "left-item" }] },
				{ kind: "text", lines: [{ text: "right-pane" }] } as SemanticNode,
			],
		};
		const wide = renderSemanticNode(node, 80, theme).lines.map(stripMarkers);
		assert.ok(wide.some((line) => line.includes("left-item") && line.includes("right-pane")));
		assert.ok(wide.some((line) => line.includes("│")));
		const narrow = renderSemanticNode(node, 60, theme).lines.map(stripMarkers);
		assert.ok(!narrow.some((line) => line.includes("right-pane") && line.includes("left-item")));
	});

	it("stayOpen actions dispatch without settling and close still resolves undefined", () => {
		const node: SemanticNode = {
			kind: "actions",
			items: [{ id: "refresh", label: "Refresh", shortcut: "r" }],
		};
		const { component, settled, actions } = dialog(node, { stayOpen: true });
		component.handleInput("r");
		component.handleInput("r");
		assert.equal(actions.length, 2);
		assert.deepEqual(settled, []);
		component.handleInput("\x1b");
		assert.deepEqual(settled, ["cancel"]);
	});

	it("stayOpen Escape still resolves undefined when an action is bound to escape", () => {
		const node: SemanticNode = {
			kind: "actions",
			items: [{ id: "back", label: "Back", shortcut: "escape" }],
		};
		const { component, settled, actions } = dialog(node, { stayOpen: true });
		component.handleInput("\x1b");
		assert.deepEqual(
			actions.map((a) => a.actionId),
			["back"],
		);
		assert.deepEqual(settled, ["cancel"]);
	});

	it("shortcut matching normalizes lowercase keys and carries the owning item id as targetId", () => {
		const node: SemanticNode = {
			kind: "list",
			items: [{ id: "row-9", label: "Open", actions: [{ id: "open", label: "Open", shortcut: "Ctrl+O" }] }],
		};
		const { component, actions } = dialog(node, { dialog: false });
		component.handleInput("\x0f");
		assert.deepEqual(actions, [{ actionId: "open", targetId: "row-9" }]);
	});
});

describe("interactive closeSemanticDialog (unified protocol s5)", () => {
	it("closeSemanticDialog calls the tracked dialog's close() and ignores unknown keys", () => {
		let closed = 0;
		const host: any = { semanticDialogs: new Map([["dlg", { component: {}, close: () => closed++ }]]) };
		const ui = (InteractiveMode as any).prototype.createExtensionUIContext.call(host);
		ui.closeSemanticDialog("missing");
		assert.equal(closed, 0);
		ui.closeSemanticDialog("dlg");
		assert.equal(closed, 1);
	});
});

describe("SemanticSurfaceComponent Subagent Fleet compound shortcuts and Kitty Escape", () => {
	it("matches slash-separated compound shortcuts including esc, ctrl+c, q, and case-sensitive X", () => {
		assert.equal(shortcutMatches("esc/ctrl+c/q", "\x1b"), true);
		assert.equal(shortcutMatches("esc/ctrl+c/q", "\x1b[27u"), true);
		assert.equal(shortcutMatches("esc/ctrl+c/q", "\x03"), true);
		assert.equal(shortcutMatches("esc/ctrl+c/q", "\x1b[99;5u"), true);
		assert.equal(shortcutMatches("esc/ctrl+c/q", "q"), true);
		assert.equal(shortcutMatches("esc/ctrl+c/q", "a"), false);
		assert.equal(shortcutMatches("x/X/ctrl+o", "x"), true);
		assert.equal(shortcutMatches("x/X/ctrl+o", "X"), true);
		assert.equal(shortcutMatches("x/X/ctrl+o", "\x0f"), true);
	});

	it("closes stayOpen fleet dialog on Kitty Escape, Ctrl+C, or q and does not duplicate panel title", () => {
		const fleetNode: SemanticNode = {
			kind: "panel",
			title: "Subagent Fleet · live",
			children: [{ kind: "text", lines: [{ text: "Roster · 2" }] }],
			actions: [{ id: "close", label: "Close", shortcut: "esc/ctrl+c/q" }],
		};
		for (const key of ["\x1b[27u", "\x03", "\x1b[99;5u", "q"]) {
			let cancelled = 0;
			const component = new SemanticSurfaceComponent({
				surfaceKey: "subagent-fleet",
				theme,
				dialog: true,
				stayOpen: true,
				title: "Subagent Fleet",
				node: fleetNode,
				onCancel: () => {
					cancelled++;
				},
			});
			const lines = component.render(80).map(stripMarkers);
			assert.equal(lines.filter((l) => l.includes("Subagent Fleet")).length, 1);
			component.handleInput(key);
			assert.equal(cancelled, 1, `expected key ${JSON.stringify(key)} to close stayOpen fleet dialog`);
		}
	});
});

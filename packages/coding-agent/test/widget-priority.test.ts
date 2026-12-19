import { Container, Text } from "@earendil-works/pi-tui";
import { expect, test } from "vitest";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";

test("widget priority keeps background before fleet regardless of registration order", () => {
	const container = new Container();
	const widgets = new Map([
		["fleet", new Text("Fleet", 0, 0)],
		["background", new Text("Background", 0, 0)],
	]);
	const mode = {
		extensionWidgetPriorities: new Map([
			["background", 10],
			["fleet", 20],
		]),
	};
	const render = Reflect.get(InteractiveMode.prototype, "renderWidgetContainer") as (
		this: typeof mode,
		target: Container,
		items: Map<string, Text>,
		empty: boolean,
		leading: boolean,
	) => void;
	render.call(mode, container, widgets, false, false);
	expect(container.render(80).map((line) => line.trimEnd())).toEqual(["Background", "Fleet"]);
	widgets.delete("background");
	widgets.set("background", new Text("Background 2", 0, 0));
	render.call(mode, container, widgets, false, false);
	expect(container.render(80).map((line) => line.trimEnd())).toEqual(["Background 2", "Fleet"]);
});

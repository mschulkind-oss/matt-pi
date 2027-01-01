import { bench, describe } from "vitest";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { historyFixture } from "./fixtures/tool-history.ts";

initTheme("dark");
const { container, widget } = historyFixture(1000);
container.render(100);
let tick = 0;
describe("1000 actual settled tools, 2+2 head/tail, width 100, unrelated widget", () => {
	bench(
		"unchanged history widget frame",
		() => {
			widget.setText(`widget tick ${tick++}`);
			container.render(100);
		},
		{ time: 500, warmupTime: 100 },
	);
	bench(
		"explicitly invalidated history frame",
		() => {
			container.invalidate();
			container.render(100);
		},
		{ time: 500, warmupTime: 100 },
	);
});

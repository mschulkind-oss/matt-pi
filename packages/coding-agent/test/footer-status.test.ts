import { expect, test } from "vitest";
import { FooterDataProvider } from "../src/core/footer-data-provider.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { FooterComponent } from "../src/modes/interactive/components/footer.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

initTheme("dark");

/**
 * The six footer statuses a live coordinator session can carry, with the real
 * text each extension sets. `coordinator` is the work-control badge.
 *
 * This pins the STOCK footer's behavior for the record: it joins the statuses
 * alphabetically by key and clips the joined string to half the width. The live
 * coordinator footer is pi-archimedes' fixed two-row footer, not this one, so
 * this test shows that the stock footer is NOT why the badge went missing — the
 * `coordinator` text survives here at 283 and 120 columns. It is kept as the
 * cheap check that the stock footer still behaves that way.
 */
const SESSION_STATUSES: ReadonlyArray<readonly [string, string]> = [
	["codex-cache", "codex cache: 300s/1800s"],
	["coordinator", "WHALE · READS ALLOWED"],
	["or-route", "OR 6h: Tog 815 · SL 86 · ? 2 · swaps 59 · cache 97% · cold 1"],
	["tok-stats", "42k/200k ↕0  ↑41k  ↓2.3k  R336k  W0  $0.01  CH96.8%"],
	["working-stopwatch", "Working · 1m12s"],
	["yolo", "workspace | main | Diagnose the footer status"],
];

/**
 * The footer sanitizer collapses runs of spaces, so an expected substring must
 * match what the footer actually draws.
 */
function asRendered(text: string): string {
	return text
		.replace(/[\r\n\t]/g, " ")
		.replace(/ +/g, " ")
		.trim();
}

function createProvider(): FooterDataProvider {
	const provider = new FooterDataProvider("/tmp/project");
	for (const [key, text] of SESSION_STATUSES) provider.setExtensionStatus(key, text);
	return provider;
}

function createSession(model?: { id: string; name?: string }): unknown {
	return {
		state: {
			model: {
				id: "test-model",
				provider: "test",
				contextWindow: 200_000,
				reasoning: false,
				...model,
			},
		},
		modelRuntime: { isUsingSubscription: () => false },
		getContextUsage: () => undefined,
		sessionManager: SessionManager.inMemory("/tmp/project"),
	};
}

function renderFooterLine(width: number): string {
	const provider = createProvider();
	const footer = new FooterComponent(createSession() as never, provider);
	try {
		const line = stripAnsi(footer.render(width).join("\n"));
		console.log(`[${width} columns]\n${line}`);
		return line;
	} finally {
		provider.dispose();
	}
}

test("the stock footer keeps the coordinator badge at 283 columns", () => {
	const line = renderFooterLine(283);
	for (const key of ["codex-cache", "coordinator", "or-route"]) {
		const text = asRendered(SESSION_STATUSES.find(([k]) => k === key)![1]);
		expect(line, `status "${key}" should be visible at width 283`).toContain(text);
	}
	// The joined status string is clipped to half the width, mid tok-stats.
	expect(line).toContain("…");
});

test("the stock footer keeps the coordinator badge at 120 columns", () => {
	const line = renderFooterLine(120);
	expect(line).toContain(asRendered("WHALE · READS ALLOWED"));
	// or-route is past the half-width budget at 120, so it is clipped.
	expect(line).not.toContain("swaps 59");
});

test("the footer shows the human alias instead of the raw selection id", () => {
	const provider = createProvider();
	const footer = new FooterComponent(
		createSession({
			id: "muse-wonder-full-1.0-contributor[200k]",
			name: "Muse Wonder Full 1.0 Contributor [200k]",
		}) as never,
		provider,
	);
	try {
		const line = stripAnsi(footer.render(283).join("\n"));
		expect(line).toContain("Muse Wonder Full 1.0 Contributor [200k]");
		expect(line).not.toContain("muse-wonder-full-1.0-contributor[200k]");
	} finally {
		provider.dispose();
	}
});

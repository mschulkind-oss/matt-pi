import test from "node:test";
import assert from "node:assert/strict";
import {
	checkMenuParity,
	captureMenuParity,
	FIXTURE_PROMPTS,
} from "../../tools/storybook/menu-parity.mjs";

function mkFrame(lines) {
	return { rows: lines.map((line) => ({ cells: [...line].map((ch) => ({ ch })) })) };
}

const GOOD_PI = {
	"/resume": mkFrame([
		"Resume Session",
		`  ${FIXTURE_PROMPTS.lateRenamedTitle}   2 1m`,
		`  ${FIXTURE_PROMPTS.recentTitle}        1 20m`,
	]),
	"/settings": mkFrame([
		"Settings",
		"  Thinking level   medium",
		"  Auto-compact     true",
	]),
	"/tree": mkFrame([
		"Session Tree",
		`  • user: ${FIXTURE_PROMPTS.first}`,
		`  • user: ${FIXTURE_PROMPTS.second}`,
	]),
	"/fork": mkFrame([
		"Fork from Message",
		`  ${FIXTURE_PROMPTS.first}`,
		`  ${FIXTURE_PROMPTS.second}`,
	]),
	"/model": mkFrame([
		"→ ✓ Claude Opus 5.5 [amazon-bedrock]",
		"    Nova 2 Lite [amazon-bedrock]",
	]),
	"/hotkeys": mkFrame(["Ctrl+L  Open model selector"]),
};

const GOOD_NATIVE = {
	"/resume": mkFrame([
		"Resume Session  3/3",
		`▸ ${FIXTURE_PROMPTS.lateRenamedTitle}   1m ago`,
		`  ${FIXTURE_PROMPTS.recentTitle}        20m ago`,
	]),
	"/theme": mkFrame([
		"Select Theme  4/4",
		"  dark",
		"  light",
		"▸ parity-dark-readable",
		"  parity-solarized",
	]),
	"/settings": mkFrame([
		"→ Transcript presentation           compact",
		"  Auto-resize images                true",
		"  Skill commands                    true",
		"  Editor padding                    0",
	]),
	"/tree": mkFrame([
		"Session Tree · default",
		`▸ you: ${FIXTURE_PROMPTS.first}`,
		`  you: ${FIXTURE_PROMPTS.second}`,
	]),
	"/fork": mkFrame([
		"Fork from Message",
		`▸ ${FIXTURE_PROMPTS.first}`,
		`  ${FIXTURE_PROMPTS.second}`,
	]),
	"/model": mkFrame([
		"Select Model",
		"▸ ● amazon-bedrock/us.anthropic.claude-opus-5-5",
		"    amazon-bedrock/amazon.nova-2-lite-v1:0",
	]),
	"/hotkeys": mkFrame(["Ctrl+L  Open the model picker"]),
};

test("matching Core and Native menus pass", () => {
	assert.deepEqual(checkMenuParity(GOOD_PI, GOOD_NATIVE), []);
});

test("/resume fails when native sorts by creation time instead of mtime", () => {
	const bad = {
		...GOOD_NATIVE,
		"/resume": mkFrame([
			"Resume Session  3/3",
			`▸ ${FIXTURE_PROMPTS.recentTitle}`,
			`  ${FIXTURE_PROMPTS.lateRenamedTitle}`,
		]),
	};
	const failures = checkMenuParity(GOOD_PI, bad);
	assert.ok(failures.some((f) => f.includes("mtime descending")), `expected mtime failure, got: ${failures}`);
});

test("/resume fails when native shows recap-usage sidecar or empty startup session", () => {
	const bad = {
		...GOOD_NATIVE,
		"/resume": mkFrame([
			"Resume Session  4/4",
			`▸ ${FIXTURE_PROMPTS.lateRenamedTitle}`,
			`  ${FIXTURE_PROMPTS.recentTitle}`,
			"  2026-12-16.jsonl.recap-usage",
		]),
	};
	const failures = checkMenuParity(GOOD_PI, bad);
	assert.ok(failures.some((f) => f.includes("recap-usage")), `expected sidecar failure, got: ${failures}`);
});

test("/model fails when native does not put active current model first", () => {
	const bad = {
		...GOOD_NATIVE,
		"/model": mkFrame([
			"Select Model",
			"▸ amazon-bedrock/amazon.nova-2-lite-v1:0",
			"  ● amazon-bedrock/us.anthropic.claude-opus-5-5",
		]),
	};
	const failures = checkMenuParity(GOOD_PI, bad);
	assert.ok(failures.some((f) => f.includes("/model")), `expected /model active-first failure, got: ${failures}`);
});

test("/model accepts the inline markers and still wants the current model first", () => {
	const inline = (rows) => ({ ...GOOD_NATIVE, "/model": mkFrame(rows) });
	const current = "amazon-bedrock/us.anthropic.claude-opus-5-5";
	const other = "amazon-bedrock/amazon.nova-2-lite-v1:0";
	assert.deepEqual(checkMenuParity(GOOD_PI, inline([`→ ✓ ${current}`, `    ${other}`])), []);
	const failures = checkMenuParity(GOOD_PI, inline([`→   ${other}`, `  ✓ ${current}`]));
	assert.ok(failures.some((f) => f.includes("without active marker")), `got: ${failures}`);
});

test("live gate: Original Pi and pi-native-tui agree across all core menus", async () => {
	const { piFrames, nativeFrames } = await captureMenuParity();
	const failures = checkMenuParity(piFrames, nativeFrames);
	assert.deepEqual(failures, [], `menu parity failed:\n${failures.join("\n")}`);
});

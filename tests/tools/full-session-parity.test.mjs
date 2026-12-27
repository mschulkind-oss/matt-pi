import assert from "node:assert/strict";
import test from "node:test";
import { checkFullSessionParity, rowText, runFullSessionParity } from "../../tools/storybook/full-session-parity.mjs";

/** Builds a Frame from plain rows. `bgRows` maps a row index to the bg applied to its cells. */
function frame(lines, bgRows = {}) {
	return {
		id: "full-session",
		width: 120,
		height: lines.length,
		rows: lines.map((line, i) => ({
			cells: [...line].map((ch) => (bgRows[i] ? { ch, fg: "rgb(230,237,243)", bg: bgRows[i] } : { ch, fg: "rgb(230,237,243)" })),
		})),
	};
}

const RULE = "─".repeat(120);
const GOOD_NATIVE = [
	"pi · native-tui",
	"Summarize src/index.ts for the parity gate",
	"",
	"05:00:02 AM ·          thinking   Check the entry point **first** before answering.",
	" Check the entry point first before answering.",
	"I'll look at the entry point.",
	"05:00:02 AM ✓ 1.0s     shell      $ wc -l src/index.ts",
	"05:00:02 AM ✓ 2.0s     read       read src/index.ts",
	"main forwards argv to run; see the entry point for details.",
	"thanks, one more check",
	"",
	"All checks pass. Next step: review the diff.",
	RULE,
	"> ",
	RULE,
];
const GOOD_PI = [
	"Summarize src/index.ts for the parity gate",
	"",
	"thinking   Check the entry point **first** before answering.",
	" Check the entry point first before answering.",
	"I'll look at the entry point.",
	"shell      $ wc -l src/index.ts",
	"read       read src/index.ts",
	"main forwards argv to run; see the entry point for details.",
	"thanks, one more check",
	"",
	"All checks pass. Next step: review the diff.",
	RULE,
	" ",
	RULE,
];
const USER_ROWS = { 1: "rgb(52,53,65)", 9: "rgb(52,53,65)" };
const PI_USER_ROWS = { 0: "rgb(52,53,65)", 8: "rgb(52,53,65)" };

test("rowText trims trailing blanks", () => {
	assert.equal(rowText({ cells: [..."ab  "].map((ch) => ({ ch })) }), "ab");
});

test("a matching native and Original Pi pair passes", () => {
	const res = checkFullSessionParity({
		pi: frame(GOOD_PI, PI_USER_ROWS),
		native: frame(GOOD_NATIVE, USER_ROWS),
	});
	assert.deepEqual(res.failures, []);
	assert.equal(res.details.nativeUserBg, "rgb(52,53,65)");
});

test("missing blank line below a user message fails", () => {
	const native = GOOD_NATIVE.filter((_, i) => i !== 2);
	const res = checkFullSessionParity({ pi: frame(GOOD_PI, PI_USER_ROWS), native: frame(native, { 1: "rgb(52,53,65)", 8: "rgb(52,53,65)" }) });
	assert.ok(res.failures.some((f) => f.includes("blank line below user message")), res.failures.join("\n"));
});

test("missing bottom prompt editor border rule fails", () => {
	const native = GOOD_NATIVE.slice(0, -1);
	const res = checkFullSessionParity({ pi: frame(GOOD_PI, PI_USER_ROWS), native: frame(native, USER_ROWS) });
	assert.ok(res.failures.some((f) => f.includes("top/bottom border rules")), res.failures.join("\n"));
});

test("mismatched userMessageBg RGB between Original Pi and native fails", () => {
	const res = checkFullSessionParity({
		pi: frame(GOOD_PI, PI_USER_ROWS),
		native: frame(GOOD_NATIVE, { 1: "rgb(28,36,48)", 9: "rgb(28,36,48)" }),
	});
	assert.ok(res.failures.some((f) => f.includes("userMessageBg") && f.includes("does not match Original Pi")), res.failures.join("\n"));
});

test("a `> ` user prefix on the native user row fails", () => {
	const native = GOOD_NATIVE.map((l) => (l.startsWith("Summarize") ? `> ${l}` : l));
	const res = checkFullSessionParity({ pi: frame(GOOD_PI), native: frame(native, USER_ROWS) });
	assert.ok(res.failures.some((f) => f.includes("`> ` prefix")), res.failures.join("\n"));
});

test("raw ** markers in native thinking fail", () => {
	const native = GOOD_NATIVE.map((l) => l.replace("point first", "point **first**"));
	const res = checkFullSessionParity({ pi: frame(GOOD_PI), native: frame(native, USER_ROWS) });
	assert.ok(res.failures.some((f) => f.includes("raw `**`")), res.failures.join("\n"));
});

test("a `│` gutter inside native thinking fails", () => {
	const native = GOOD_NATIVE.map((l) => (l.includes("thinking") ? l.replace("thinking   ", "thinking │ ") : l));
	const res = checkFullSessionParity({ pi: frame(GOOD_PI), native: frame(native, USER_ROWS) });
	assert.ok(res.failures.some((f) => f.includes("`│` gutter")), res.failures.join("\n"));
});

test("missing shell `$ ` formatting on native fails", () => {
	const native = GOOD_NATIVE.map((l) => l.replace("$ wc", "wc"));
	const res = checkFullSessionParity({ pi: frame(GOOD_PI), native: frame(native, USER_ROWS) });
	assert.ok(res.failures.some((f) => f.includes("`shell` row")), res.failures.join("\n"));
});

test("a native user row without userMessageBg fails even when colors otherwise match", () => {
	const res = checkFullSessionParity({ pi: frame(GOOD_PI), native: frame(GOOD_NATIVE, {}) });
	assert.ok(res.failures.some((f) => f.includes("userMessageBg")), res.failures.join("\n"));
});

test("live gate: Original Pi and pi-native-tui agree on the full session", { timeout: 300_000 }, () => {
	const res = runFullSessionParity();
	assert.deepEqual(res.failures, []);
});

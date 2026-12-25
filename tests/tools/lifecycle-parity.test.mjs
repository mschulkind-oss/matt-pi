import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
	checkLifecycleParity,
	LIFECYCLE_NOTICES,
	LIFECYCLE_PROMPTS,
	RESUMED_PROMPTS,
} from "../../tools/storybook/lifecycle-parity.mjs";

function mkFrame(lines) {
	return { rows: lines.map((line) => ({ cells: [...line].map((ch) => ({ ch })) })) };
}

const RULE = "─".repeat(40);

function goodFrames({ resumed = true, submitted = true, upRecall = true, ctrlEnterSent = true, startupWarning = true, noticeInTranscript = true } = {}) {
	const marker = resumed ? ["Resumed at Dec 24, 2026, 9:11:21 PM EST"] : ["Active Main Session"];
	const transcript = [
		...marker,
		submitted ? ` ${LIFECYCLE_PROMPTS.history}` : "",
	];
	const editor = (text) => [RULE, text, RULE, "footer"];
	return {
		resumed: mkFrame([
			...marker,
			...RESUMED_PROMPTS.flatMap((p) => [` ${p}`, ""]),
			...(startupWarning ? [` ${LIFECYCLE_NOTICES.startup}`] : []),
			...editor(""),
		]),
		"after-submit": mkFrame([...transcript, ...editor("")]),
		"history-up": mkFrame([...transcript, ...editor(upRecall ? LIFECYCLE_PROMPTS.history : "")]),
		"ctrl-enter": mkFrame([
			...transcript,
			` ${LIFECYCLE_NOTICES.ack}`,
			...(noticeInTranscript ? [` ${LIFECYCLE_NOTICES.text}`] : []),
			` ${LIFECYCLE_PROMPTS.ctrlEnter}`,
			...editor(ctrlEnterSent ? "" : LIFECYCLE_PROMPTS.ctrlEnter),
		]),
	};
}

test("matching Original Pi and native lifecycle frames pass", () => {
	assert.deepEqual(checkLifecycleParity(goodFrames(), goodFrames()), []);
});

test("a missing Resumed-at marker is reported for the frontend that lacks it", () => {
	const failures = checkLifecycleParity(goodFrames({ resumed: false }), goodFrames());
	assert.deepEqual(failures, ['resumed: Original Pi missing "Resumed at ..." marker']);
});

test("Up that does not recall the prompt into the editor is reported", () => {
	const failures = checkLifecycleParity(goodFrames(), goodFrames({ upRecall: false }));
	assert.deepEqual(failures, [`history: native Up did not recall "${LIFECYCLE_PROMPTS.history}" into the editor`]);
});

test("Ctrl+Enter that leaves the prompt in the editor is reported", () => {
	const failures = checkLifecycleParity(goodFrames({ ctrlEnterSent: false }), goodFrames());
	assert.deepEqual(failures, [
		`ctrl+enter: Original Pi left the prompt in the editor after sending`,
	]);
});

test("a submitted prompt missing from the transcript is reported", () => {
	const failures = checkLifecycleParity(goodFrames({ submitted: false }), goodFrames());
	assert.ok(failures.includes("history: Original Pi did not show submitted prompt in transcript"));
});

test("a non-blank row below a resumed prompt is reported", () => {
	const good = goodFrames();
	const prompts = RESUMED_PROMPTS.map((p) => ` ${p}`);
	const bad = {
		...good,
		resumed: mkFrame([
			"Resumed at Dec 24, 2026, 9:11:21 PM EST",
			prompts[0],
			"no blank line here",
			prompts[1],
			"",
		]),
	};
	const failures = checkLifecycleParity(good, bad);
	assert.ok(failures.includes(`spacing: native row below prompt "${RESUMED_PROMPTS[0]}" is not blank`));
});

test("a compaction frame whose top border lacks the indicator is reported", () => {
	const good = goodFrames();
	const compacting = (border) => mkFrame([border, "", RULE, "footer"]);
	const ok = { ...good, compacting: compacting("── ⠋ Compacting... (escape to cancel) ──────") };
	const bad = { ...good, compacting: compacting(RULE) };
	assert.deepEqual(checkLifecycleParity(ok, ok), []);
	assert.deepEqual(checkLifecycleParity(bad, ok), [
		"compaction: Original Pi top editor border does not show the compaction indicator",
	]);
});

test("a native compaction top border drawn with double rules still shows the indicator", () => {
	const good = goodFrames();
	const DOUBLE = "═".repeat(40);
	const compacting = (top) => mkFrame([top, "", DOUBLE, "footer"]);
	const ok = { ...good, compacting: compacting("══ ⠋ Compacting... (escape to cancel) ══════") };
	const bad = { ...good, compacting: compacting(DOUBLE) };
	assert.deepEqual(checkLifecycleParity(ok, ok), []);
	assert.deepEqual(checkLifecycleParity(bad, ok), [
		"compaction: Original Pi top editor border does not show the compaction indicator",
	]);
});

test("a missing extension startup warning is reported for the frontend that lacks it", () => {
	const failures = checkLifecycleParity(goodFrames({ startupWarning: false }), goodFrames());
	assert.deepEqual(failures, [
		"startup: Original Pi missing extension startup warning in the scrollable transcript",
	]);
});

test("a transcript notice that does not land in the scrollable transcript is reported", () => {
	const failures = checkLifecycleParity(goodFrames(), goodFrames({ noticeInTranscript: false }));
	assert.deepEqual(failures, [
		"notice: native transcript notice missing from the scrollable transcript",
	]);
});

test("Original Pi's collapsed warning row counts as the transcript notice", () => {
	const good = goodFrames();
	const collapsed = mkFrame([
		"Resumed at Dec 24, 2026, 9:11:21 PM EST",
		` ${LIFECYCLE_PROMPTS.history}`,
		` ${LIFECYCLE_NOTICES.ack}`,
		"? warning notice · (ctrl+o)",
		` ${LIFECYCLE_PROMPTS.ctrlEnter}`,
		RULE,
		"",
		RULE,
		"footer",
	]);
	assert.deepEqual(checkLifecycleParity(good, { ...good, "ctrl-enter": collapsed }), []);
});

test("a transcript notice raised after the later prompt is reported", () => {
	const good = goodFrames();
	const late = mkFrame([
		"Resumed at Dec 24, 2026, 9:11:21 PM EST",
		` ${LIFECYCLE_PROMPTS.history}`,
		` ${LIFECYCLE_NOTICES.ack}`,
		` ${LIFECYCLE_PROMPTS.ctrlEnter}`,
		` ${LIFECYCLE_NOTICES.text}`,
		RULE,
		"",
		RULE,
		"footer",
	]);
	assert.deepEqual(checkLifecycleParity(good, { ...good, "ctrl-enter": late }), [
		"notice: native transcript notice missing from the scrollable transcript",
	]);
});

test("the lifecycle fixture extension carries the notice strings the gate asserts", () => {
	const source = fs.readFileSync(new URL("../../tools/storybook/lifecycle-notify-extension.ts", import.meta.url), "utf8");
	assert.ok(source.includes(LIFECYCLE_NOTICES.startup));
	assert.ok(source.includes(LIFECYCLE_NOTICES.text));
	assert.ok(source.includes('"lifecycle-notice"') === false, "the notice must not depend on a slash command");
	assert.ok(source.includes("agent_end"));
});

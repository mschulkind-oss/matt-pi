import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const NATIVE_DIR = path.join(REPO_ROOT, "yolo-packs/pi-native-tui/src/cmd/pi-native-tui");
const EXT_DIR = path.join(REPO_ROOT, "extensions");

function readAllGoSources(dir) {
	return fs
		.readdirSync(dir)
		.filter((f) => f.endsWith(".go") && !f.endsWith("_test.go"))
		.map((f) => fs.readFileSync(path.join(dir, f), "utf8"))
		.join("\n");
}

test("all Match-disposition built-in slash commands are wired in pi-native-tui", () => {
	const src = readAllGoSources(NATIVE_DIR);
	const requiredCommands = [
		"/settings",
		"/model",
		"/tree",
		"/thinking",
		"/export",
		"/copy",
		"/name",
		"/session",
		"/hotkeys",
		"/fork",
		"/clone",
		"/new",
		"/compact",
		"/resume",
		"/history",
		"/reload",
		"/quit",
		"/theme",
		"/search",
	];
	const missing = requiredCommands.filter((cmd) => !src.includes(`"${cmd}"`));
	assert.deepEqual(missing, [], `missing Match slash commands in pi-native-tui: ${missing.join(", ")}`);
});

test("all Match-disposition keybinding actions are wired in pi-native-tui", () => {
	const src = readAllGoSources(NATIVE_DIR);
	const requiredActions = [
		"app.interrupt",
		"app.clear",
		"app.exit",
		"app.thinking.cycle",
		"app.model.cycleForward",
		"app.model.cycleBackward",
		"app.model.select",
		"app.tools.expand",
		"app.tools.expandAll",
		"app.thinking.toggle",
		"app.editor.external",
		"app.message.copy",
		"app.message.followUp",
		"app.message.sendNow",
		"app.message.dequeue",
		"app.clipboard.pasteImage",
	];
	const missing = requiredActions.filter((act) => !src.includes(`"${act}"`));
	assert.deepEqual(missing, [], `missing Match keybinding actions in pi-native-tui: ${missing.join(", ")}`);
});

test("all Match-disposition lifecycle and RPC events are handled in pi-native-tui", () => {
	const src = readAllGoSources(NATIVE_DIR);
	const requiredEvents = [
		"agent_start",
		"agent_end",
		"message_update",
		"message_end",
		"tool_execution_start",
		"tool_execution_update",
		"tool_execution_end",
		"queue_update",
		"session_info_changed",
		"thinking_level_changed",
		"compaction_start",
		"compaction_end",
		"auto_retry_start",
		"auto_retry_end",
		"model_fallback",
		"tool_call_stall",
		"loop_detected",
		"entry_appended",
	];
	const missing = requiredEvents.filter((ev) => !src.includes(`"${ev}"`));
	assert.deepEqual(missing, [], `missing Match RPC event handlers in pi-native-tui: ${missing.join(", ")}`);
});

test("interactive extensions do not silently block Native Pi (ctx.mode === 'rpc' with hasUI)", () => {
	for (const rel of ["session-lifecycle.ts", "session-recap/index.ts", "turn-bell.ts"]) {
		const content = fs.readFileSync(path.join(EXT_DIR, rel), "utf8");
		assert.ok(
			!content.includes('if (ctx.mode !== "tui") return;') &&
			!content.includes('if (ctx.mode !== "tui" || !ctx.hasUI) return;') &&
			!content.includes('if (ctx.mode !== "tui" || event.reason === "reload") return;'),
			`${rel} still gates exclusively on ctx.mode === "tui" instead of allowing ctx.hasUI (Native Pi --mode rpc)`,
		);
	}
});

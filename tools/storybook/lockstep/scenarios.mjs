// The lockstep states from docs/design/native-tui-lockstep-parity-audit.md, section 3.
//
// Each scenario drives the same keystrokes and scripted model turns into real Pi Core and real
// pi-native-tui (backed by real `pi --mode rpc`), then compares the two screens after each state.
//
// Step kinds:
// - { send: "<bytes>" }        keystrokes written to both PTYs (escape sequences are literal bytes)
// - { wait: "<regex>" }        block until the screen on that side matches the pattern
// - { gone: "<text>" }         block until that text is no longer on that side's screen
// - { hold: "<gate>" }         block until the scripted model stream on that side reaches the gate
// - { release: "<gate>" }      let a held stream continue
// - { settle: <ms> }           quiet time so spinners and timers reach a stable frame
// - { capture: "<state>" }     compares both screens at this point (after both sides arrive); each
//                              state is named in the report and its SVG files. The final screen is
//                              always compared too, and the scenario passes only if all pass.
//
// `needs` names support that is not wired into the harness yet. A scenario with `needs` is
// reported as "not-driven" and fails the gate, so an unfinished state cannot pass silently.
//
// Glossary:
// - Group A: fresh live lifecycle. Group B: resumed session and overlays. Group C: menus.
// - Gate (stream barrier): a named pause inside a scripted model response (see sse-server.mjs).

export const GROUPS = Object.freeze(["A", "B", "C"]);

const CTRL_B = "\x02";
const CTRL_O = "\x0f";
const CTRL_T = "\x14";
const CTRL_N = "\x0e";
const CTRL_U = "\x15";
const CTRL_W = "\x17";
const CTRL_Y = "\x19";
const CTRL_LEFT = "\x1b[1;5D";
const CTRL_RIGHT = "\x1b[1;5C";
const CTRL_END = "\x1b[1;5F";
const PAGE_UP = "\x1b[5~";
const ENTER = "\r";
const BACKSPACE = "\x7f";
const TAB = "\t";
const sgrMousePress = (col, row) => `\x1b[<0;${col};${row}M`;
const sgrMouseDrag = (col, row) => `\x1b[<32;${col};${row}M`;
const sgrMouseRelease = (col, row) => `\x1b[<0;${col};${row}m`;

export const SCENARIOS = Object.freeze([
	// ---- Group A: fresh live lifecycle ----
	{ id: "A01-welcome", group: "A", title: "Welcome banner on a fresh session", fixture: null, steps: [{ wait: "Claude Sonnet" }, { settle: 300 }] },
	{
		id: "A02-autocomplete",
		group: "A",
		title: "Slash and @ autocomplete",
		fixture: null,
		// Each side lists its own commands first: Core shows "Select model", native "Compact conversation".
		steps: [
			{ send: "/" },
			{ wait: "Select model|Compact conversation" },
			{ capture: "slash-list" },
			{ send: "\x1b" },
			{ settle: 300 },
			{ send: BACKSPACE },
			{ settle: 300 },
			{ send: "@" },
			{ wait: "notes\\.txt" },
			{ settle: 300 },
		],
	},
	{
		id: "A03-live-thinking",
		group: "A",
		title: "Live streaming thinking block",
		fixture: "thinking-and-text",
		steps: [
			{ send: `hi${ENTER}` },
			{ hold: "hold-thinking" },
			{ capture: "thinking-held" },
			{ release: "hold-thinking" },
			{ hold: "hold-stream-text" },
			{ capture: "text-held" },
			{ release: "hold-stream-text" },
			{ wait: "Hello from the scripted model" },
		],
	},
	{
		id: "A04-markdown-read-tool",
		group: "A",
		title: "Streaming markdown with a read tool call",
		fixture: "read-tool-call",
		steps: [{ send: `read notes${ENTER}` }, { wait: "The file says hello" }],
	},
	{
		id: "A05-bash-steer",
		group: "A",
		title: "Foreground bash with a queued steer",
		fixture: "bash-tool-call",
		steps: [
			{ send: `run the gated check${ENTER}` },
			{ wait: "Running the gated" },
			{ capture: "command-running" },
			{ send: `steer me${ENTER}` },
			{ settle: 300 },
			{ touch: "gate" },
			{ wait: "Bash finished" },
		],
	},
	{
		id: "A06-ctrl-b-background",
		group: "A",
		title: "Ctrl+B moves a running bash command to the background",
		fixture: "bash-tool-call",
		steps: [{ send: `run the gated check${ENTER}` }, { wait: "Running the gated" }, { settle: 500 }, { send: CTRL_B }, { wait: "Moved bash command to background task" }],
	},
	{
		id: "A07-mid-compaction-steer",
		group: "A",
		title: "Compaction in progress with a steer",
		fixture: "compaction-summary",
		steps: [
			{ send: `/compact${ENTER}` },
			{ hold: "hold-compact" },
			{ capture: "compaction-held" },
			{ send: `steer me${ENTER}` },
			{ settle: 300 },
			{ release: "hold-compact" },
			{ wait: "Steer received" },
			{ wait: "\\d%/1\\.0M \\(auto\\) ↻1" },
			{ gone: "Queued message for after compaction" },
		],
	},
	{
		id: "A08-post-compaction-footer",
		group: "A",
		title: "Footer context telemetry after compaction",
		fixture: "compaction-summary",
		steps: [{ send: `/compact${ENTER}` }, { hold: "hold-compact" }, { release: "hold-compact" }, { wait: "\\?/1\\.0M" }, { settle: 300 }],
	},
	{
		id: "A09-retry-429",
		group: "A",
		title: "429 rate limit with automatic retry",
		fixture: "retry-429",
		steps: [{ send: `retry${ENTER}` }, { wait: "Retrying \\(#1\\)" }, { capture: "countdown" }, { wait: "Recovered after retry" }],
	},
	{
		id: "A10-fatal-400",
		group: "A",
		title: "400 is a fatal error, not a retry",
		fixture: "fatal-400",
		steps: [{ send: `boom${ENTER}` }, { wait: "scripted invalid request" }],
	},
	{
		id: "A11-resumed-compacted-scrollback",
		group: "A",
		title: "Resumed compacted session preserves pre-compaction scrollback and compaction summary",
		fixture: null,
		steps: [
			{ wait: "Post-compaction final status is green" },
			{ send: PAGE_UP },
			{ settle: 200 },
			{ send: PAGE_UP },
			{ wait: "Pre-compaction turn one" },
			{ wait: "1 compaction" },
			{ settle: 1200 },
		],
	},

	// ---- Group B: resumed session and overlays ----
	{
		id: "B01-resume-warnings",
		group: "B",
		title: "Resumed session shows pre-hydration startup warnings",
		fixture: null,
		steps: [{ wait: "Could not restore" }, { settle: 300 }],
	},
	{
		id: "B02-ctrl-o-expanded",
		group: "B",
		title: "Ctrl+O expands tool output and diffs",
		fixture: null,
		steps: [{ send: CTRL_O }, { settle: 300 }],
	},
	{
		id: "B03-scrolled-up",
		group: "B",
		title: "Scrolled-up indicator and Ctrl+End to return",
		fixture: null,
		steps: [{ send: PAGE_UP }, { settle: 300 }, { capture: "scrolled-up" }, { send: CTRL_END }, { settle: 300 }],
	},
	{
		id: "B08-hide-thinking-collapsed",
		group: "B",
		title: "Hide Thinking keeps thoughts collapsed in activity rows with zero phantom Thinking... markers",
		fixture: null,
		steps: [{ send: CTRL_T }, { settle: 300 }],
	},
	{
		id: "B09-product-extensions-working",
		group: "B",
		title: "Product extensions (working-stopwatch + queued-message-watch) match Pi Core aboveEditor spacing",
		fixture: "thinking-and-text",
		extensions: ["extensions/working-stopwatch.ts", "extensions/queued-message-watch.ts"],
		steps: [
			{ send: `check working spacing${ENTER}` },
			{ hold: "hold-thinking" },
			{ wait: "Working" },
			{ capture: "working" },
			{ release: "hold-thinking" },
			{ hold: "hold-stream-text" },
			{ release: "hold-stream-text" },
			{ wait: "Hello from the scripted model" },
			{ settle: 300 },
		],
	},
	{
		id: "B10-selection-copy-flash",
		group: "B",
		title: "Mouse selection auto-copy renders top-right reverse-video Copied! flash and expires after 1s",
		fixture: null,
		steps: [
			{ wait: "All checks pass" },
			{ capture: "before-select" },
			{ send: sgrMousePress(2, 19) },
			{ settle: 50 },
			{ send: sgrMouseDrag(26, 19) },
			{ settle: 50 },
			{ send: sgrMouseRelease(26, 19) },
			{ wait: "Copied!" },
			{ capture: "copied-flash" },
			{ gone: "Copied!" },
			{ settle: 200 },
		],
	},
	{
		id: "B11-editor-word-nav-editing",
		group: "B",
		title: "Editor word navigation (Ctrl+Left/Right), kill-word (Ctrl+W), and yank (Ctrl+Y) match cell-for-cell",
		fixture: null,
		steps: [
			{ wait: "All checks pass" },
			{ send: "alpha beta gamma" },
			{ settle: 100 },
			{ send: CTRL_LEFT },
			{ send: CTRL_LEFT },
			{ send: "X " },
			{ send: CTRL_RIGHT },
			{ send: CTRL_W },
			{ settle: 200 },
			{ capture: "after-ctrl-w" },
			{ send: CTRL_Y },
			{ settle: 300 },
		],
	},
	{
		id: "B04-dialog-select",
		group: "B",
		title: "Extension select dialog",
		fixture: null,
		steps: [{ wait: "Claude Sonnet" }, { settle: 300 }, { send: "/lockstep-select" }, { settle: 300 }, { send: ENTER }, { wait: "Lockstep select" }, { settle: 300 }],
	},
	{
		id: "B05-dialog-confirm",
		group: "B",
		title: "Extension confirm dialog",
		fixture: null,
		steps: [{ wait: "Claude Sonnet" }, { settle: 300 }, { send: "/lockstep-confirm" }, { settle: 300 }, { send: ENTER }, { wait: "Lockstep confirm" }, { settle: 300 }],
	},
	{
		id: "B06-dialog-input",
		group: "B",
		title: "Extension input dialog",
		fixture: null,
		steps: [{ wait: "Claude Sonnet" }, { settle: 300 }, { send: "/lockstep-input" }, { settle: 300 }, { send: ENTER }, { wait: "Lockstep input" }, { settle: 300 }],
	},
	{
		id: "B07-dialog-editor",
		group: "B",
		title: "Extension editor dialog",
		fixture: null,
		steps: [{ wait: "Claude Sonnet" }, { settle: 300 }, { send: "/lockstep-editor" }, { settle: 300 }, { send: ENTER }, { wait: "Lockstep editor" }, { settle: 300 }],
	},

	// ---- Group C: all 10 menus ----
	{ id: "C01-resume-menu", group: "C", title: "/resume picker with Ctrl+N and Tab", fixture: null, steps: [{ send: `/resume${ENTER}` }, { wait: "Resume Session" }, { send: CTRL_N }, { send: TAB }, { settle: 300 }] },
	{ id: "C02-model-menu", group: "C", title: "/model picker with search", fixture: null, steps: [{ send: `/model${ENTER}` }, { wait: "Only showing models" }, { send: "son" }, { settle: 300 }] },
	{ id: "C03-settings-menu", group: "C", title: "/settings menu", fixture: null, steps: [{ send: `/settings${ENTER}` }, { wait: "Transcript presentation|Activity view" }, { settle: 300 }] },
	{ id: "C04-tree-menu", group: "C", title: "/tree with Ctrl+U", fixture: null, steps: [{ send: `/tree${ENTER}` }, { wait: "Session Tree" }, { send: CTRL_U }, { settle: 300 }] },
	{ id: "C05-fork-menu", group: "C", title: "/fork menu", fixture: null, steps: [{ send: `/fork${ENTER}` }, { wait: "Fork from Message" }, { settle: 300 }] },
	{ id: "C06-hotkeys-menu", group: "C", title: "/hotkeys menu", fixture: null, steps: [{ send: `/hotkeys${ENTER}` }, { wait: "Keyboard [Ss]hortcuts|Toggle plugin details|Open the model picker" }, { settle: 300 }] },
	{ id: "C07-scoped-models-menu", group: "C", title: "/scoped-models menu", fixture: null, steps: [{ send: `/scoped-models${ENTER}` }, { wait: "Scoped Models|Model Configuration" }, { settle: 300 }] },
	{ id: "C08-session-menu", group: "C", title: "/session menu", fixture: null, steps: [{ send: `/session${ENTER}` }, { wait: "Session Info|ID: active-main" }, { settle: 300 }] },
	{ id: "C09-history-menu", group: "C", title: "/history menu", fixture: null, steps: [{ send: `/history${ENTER}` }, { wait: "Prompt History|[Tt]ranscript history" }, { settle: 300 }] },
	{ id: "C10-theme-menu", group: "C", title: "Theme picker via /settings", fixture: null, steps: [{ send: `/settings${ENTER}` }, { wait: "Transcript presentation|Activity view" }, { send: "theme" }, { settle: 200 }, { send: ENTER }, { wait: "Select a theme|Select Theme" }, { settle: 300 }] },
]);

/** Throws on duplicate ids, unknown groups, or a wait that matches text the scenario typed earlier. */
export function validateScenarios(list) {
	const ids = new Set();
	for (const s of list) {
		if (ids.has(s.id)) throw new Error(`duplicate scenario id: ${s.id}`);
		ids.add(s.id);
		if (!GROUPS.includes(s.group)) throw new Error(`scenario ${s.id} has unknown group ${s.group}`);
		let typed = "";
		const captures = new Set();
		for (const step of s.steps ?? []) {
			if ("capture" in step) {
				if (captures.has(step.capture) || step.capture === "final") {
					throw new Error(`scenario ${s.id}: duplicate or reserved capture name ${step.capture}`);
				}
				captures.add(step.capture);
			}
			if ("send" in step) typed += step.send;
			else if ("wait" in step && new RegExp(step.wait).test(typed)) {
				throw new Error(`scenario ${s.id}: wait "${step.wait}" matches typed text`);
			}
		}
	}
	return list;
}

export function scenariosByGroup(group) {
	return SCENARIOS.filter((s) => s.group === group);
}

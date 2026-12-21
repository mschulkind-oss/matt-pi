import { DEFAULT_MAX_AGENT_RETRY_DELAY_MS } from "@earendil-works/pi-ai/utils/retry";

/** Runtime defaults shared by settings accessors and the published JSON Schema. */
export const SETTINGS_DEFAULTS = {
	transport: "auto",
	sessionShareDestination: "auto",
	steeringMode: "one-at-a-time",
	followUpMode: "one-at-a-time",
	compaction: {
		enabled: true,
		reserveTokens: 16384,
		keepRecentTokens: 20000,
		// No portable cap by default; owner-capped ~200k rows carry their own override.
		targetTokens: 0,
		// A length stop at the output cap is normally the model having used its allowance on
		// purpose, and compacting cannot help. A model that loops instead spends the whole
		// allowance on thinking and stops at the cap with nothing usable; the smaller prompt a
		// compaction leaves behind is what breaks the loop, so those models compact and retry.
		outputCapRecovery: {
			enabled: true,
			models: ["deepseek"],
		},
		cached: {
			enabled: false,
			routesPath: undefined as string | undefined,
			telemetryDir: undefined as string | undefined,
		},
	},
	branchSummary: {
		reserveTokens: 16384,
		skipPrompt: false,
	},
	liveness: {
		// A settlement-critical hook holding a turn longer than this is named in the UI and the session.
		hookSettleWarnMs: 120_000,
		// A tool call open longer than this is named in the UI and the session. It is reported, never
		// aborted: the tool owns its own bound, and a notice is not an abandonment.
		toolCallWarnMs: 120_000,
	},
	repeatedToolCalls: {
		enabled: true,
		// What to do when loop detection reaches its end point: "recover" backs up before the
		// repeating run, compacts, and resumes once per run; "end" stops the run immediately.
		action: "recover" as const,
		// Measured 2026-11-19 over 1,213 `pi --mode json` drain logs and 3,157 session files
		// (~/.pi/agent/sessions): the longest run of consecutive calls with the
		// same tool, arguments and result was 2 in every session except the two gemini-4-hydrogen
		// loops this guards against (613 and 470). The notice comes at three times the longest
		// benign run, and the end three identical calls after it.
		noticeAt: 6,
		endAt: 9,
		// Rotation rule: when the last `window` tool calls are drawn from at most `maxDistinct`
		// distinct (tool, arguments, result) triples, notice the next call inside that set, and
		// end the run if `rotationEndExtra` further calls stay inside the same set.
		// 0 disables the rotation rule (window/maxDistinct) or extra-call limit.
		window: 40,
		maxDistinct: 5,
		rotationEndExtra: 12,
		// Tool-less rule: end the run after this many consecutive agent turns with no tool call
		// and identical assistant text. 0 disables.
		toollessTurns: 15,
	},
	retry: {
		enabled: true,
		maxRetries: 3,
		baseDelayMs: 2000,
		maxAgentDelayMs: DEFAULT_MAX_AGENT_RETRY_DELAY_MS,
		provider: {
			maxRetryDelayMs: 60000,
		},
	},
	hideThinkingBlock: false,
	quietStartup: false,
	defaultProjectTrust: "ask",
	collapseChangelog: false,
	enableAnalytics: false,
	enableSkillCommands: true,
	terminal: {
		showImages: true,
		imageWidthCells: 60,
		clearOnShrink: false,
		showTerminalProgress: false,
	},
	images: {
		autoResize: true,
		blockImages: false,
	},
	doubleEscapeAction: "tree",
	treeFilterMode: "default",
	editorPaddingX: 0,
	outputPad: 1,
	autocompleteMaxVisible: 5,
	markdown: {
		codeBlockIndent: "  ",
		mermaid: "streaming",
		showLinkUrls: false,
	},
	warnings: {
		anthropicExtraUsage: true,
	},
	notices: {
		cacheMisses: false,
		cacheWarming: false,
		compactionCosts: false,
		reasoningDrops: false,
	},
	codemode: {
		mode: "on",
		inlineBudget: 0,
	},
	cacheWarming: "idle",
	tuiMode: "fullscreen",
	fullscreenExitOutput: "transcript",
	fullscreenScrollbar: "auto",
	fullscreenCopyOnSelect: true,
	fullscreenWheelScrollLines: "auto",
} as const;

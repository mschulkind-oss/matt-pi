import registerSubagents from "../../../src/extension/index.ts";
import { handleSubagentControlNotice } from "../../../src/extension/control-notices.ts";
import { createNativeSupervisorChannel } from "../../../src/intercom/native-supervisor-channel.ts";
import { createAsyncJobTracker } from "../../../src/runs/background/async-job-tracker.ts";
import type { ProducerActivity } from "../../../src/extension/activity.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SubagentState } from "../../../src/shared/types.ts";

export default function (api: ExtensionAPI) {
	const registrations = new Map<string, () => void>();
	const calls = { message: 0, tool: 0 };
	const pi = Object.create(api);
	for (const [name, count] of [["registerMessageActivity", "message"], ["registerToolActivity", "tool"]] as const) {
		const register = pi[name];
		if (register) pi[name] = (key: string, provider: (...args: unknown[]) => ProducerActivity | undefined) => {
			const unregister = register.call(api, key, (...args: unknown[]) => { calls[count]++; return provider(...args); });
			registrations.set(key, unregister); return unregister;
		};
	}
	registerSubagents(pi);
	// SAFETY: This inert fixture initializes the fields read by the native mailbox and async tracker; it never delegates a child or executes a model.
	const state = { baseCwd: process.cwd(), currentSessionId: null, supervisorOwnerSessionId: null, asyncJobs: new Map(), foregroundControls: new Map(), cleanupTimers: new Map(), lastUiContext: null, poller: null, completionSeen: new Map(), watcher: null, watcherRestartTimer: null, resultFileCoalescer: { schedule: () => false, clear() {} } } as SubagentState;
	const visibleControlNotices = new Set<string>();
	pi.events.on("producer-control", (details) => handleSubagentControlNotice({ pi, state, visibleControlNotices, details }));
	const dirs: string[] = [];
	const channel = createNativeSupervisorChannel(pi, state, { getChannelDirs: () => ({ dirs }) });
	channel.registerTools();
	const tracker = createAsyncJobTracker(pi, state, process.cwd(), { platform: "darwin", widgetEnabled: false });
	pi.events.on("producer-get", () => pi.events.emit("producer-ready", { pi, state, channel, tracker, dirs, calls, registrations, dispose: () => { tracker.dispose(); channel.dispose(); } }));
}

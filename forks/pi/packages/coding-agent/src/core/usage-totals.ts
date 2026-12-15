import type { Usage } from "@earendil-works/pi-ai/compat";
import type { SessionEntry } from "./session-manager.ts";

export interface UsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

export function createUsageTotals(): UsageTotals {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
	};
}

export function addUsageToTotals(totals: UsageTotals, usage: Usage): void {
	totals.input += usage.input;
	totals.output += usage.output;
	totals.cacheRead += usage.cacheRead;
	totals.cacheWrite += usage.cacheWrite;
	// Older journal rows can report token counts without billing data.
	totals.cost += usage.cost?.total ?? 0;
}

/** True when a provider actually reported usage: a provider usage object (absent-vs-zero, patch 0001) or any non-zero count/cost. */
export function hasReportedUsage(usage: Usage | undefined): usage is Usage {
	if (!usage) return false;
	return (
		usage.provider !== undefined ||
		usage.input > 0 ||
		usage.output > 0 ||
		usage.cacheRead > 0 ||
		usage.cacheWrite > 0 ||
		usage.totalTokens > 0 ||
		usage.cost.total > 0
	);
}

const NOTE_LIMIT = 200;
const NOTE_MESSAGE_LIMIT = 160;

function clipNoteMessage(message: string): string {
	return message.length > NOTE_MESSAGE_LIMIT ? message.slice(0, NOTE_MESSAGE_LIMIT) : message;
}

/** Note for paid usage from a request whose operation was aborted. */
export function abortedUsageNote(requests: number): string {
	return `aborted after ${requests} request(s)`.slice(0, NOTE_LIMIT);
}

/** Note for paid usage from a request whose operation failed with an error. */
export function errorUsageNote(requests: number, message: string): string {
	return `error after ${requests} request(s): ${clipNoteMessage(message)}`.slice(0, NOTE_LIMIT);
}

/** Note for paid usage from a request whose completed result was not kept. */
export function discardedUsageNote(message: string): string {
	return `discarded: ${clipNoteMessage(message)}`.slice(0, NOTE_LIMIT);
}

/** Sum of two usages, keeping the optional token splits when either side reports them. */
export function combineUsage(first: Usage, second: Usage): Usage {
	return {
		input: first.input + second.input,
		output: first.output + second.output,
		cacheRead: first.cacheRead + second.cacheRead,
		cacheWrite: first.cacheWrite + second.cacheWrite,
		...(first.cacheWrite1h !== undefined || second.cacheWrite1h !== undefined
			? { cacheWrite1h: (first.cacheWrite1h ?? 0) + (second.cacheWrite1h ?? 0) }
			: {}),
		...(first.reasoning !== undefined || second.reasoning !== undefined
			? { reasoning: (first.reasoning ?? 0) + (second.reasoning ?? 0) }
			: {}),
		...(first.imageOutput !== undefined || second.imageOutput !== undefined
			? { imageOutput: (first.imageOutput ?? 0) + (second.imageOutput ?? 0) }
			: {}),
		totalTokens: first.totalTokens + second.totalTokens,
		cost: {
			input: first.cost.input + second.cost.input,
			output: first.cost.output + second.cost.output,
			cacheRead: first.cost.cacheRead + second.cost.cacheRead,
			cacheWrite: first.cost.cacheWrite + second.cost.cacheWrite,
			total: first.cost.total + second.cost.total,
			// A sum is provider-reported only when every part is.
			totalFromProvider: first.cost.totalFromProvider === true && second.cost.totalFromProvider === true,
		},
	};
}

export interface UsageCostBreakdownEntry {
	key: string;
	cost: number;
	tokens: number;
}

/** A live, read-only view of billed model and tool buckets for one loaded session. */
export interface UsageCostBreakdown extends Iterable<Readonly<UsageCostBreakdownEntry>> {
	get(key: string): Readonly<UsageCostBreakdownEntry> | undefined;
}

function addUsageBucket(totalsByKey: Map<string, UsageTotals>, entry: SessionEntry) {
	let key: string | undefined;
	let usage: Usage | undefined;
	if (entry.type === "message" && entry.message.role === "assistant") {
		key = `${entry.message.provider}/${entry.message.responseModel ?? entry.message.model}`;
		usage = entry.message.usage;
	} else if (entry.type === "usage") {
		key = `${entry.provider}/${entry.model}`;
		usage = entry.usage;
	} else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage) {
		key = "Tools/summaries";
		usage = entry.message.usage;
	} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
		key = "Tools/summaries";
		usage = entry.usage;
	}
	if (!key || !usage) return undefined;

	let totals = totalsByKey.get(key);
	if (!totals) {
		totals = createUsageTotals();
		totalsByKey.set(key, totals);
	}
	addUsageToTotals(totals, usage);
	return { key, totals, usage };
}

function usageBucket(key: string, totals: UsageTotals): UsageCostBreakdownEntry | undefined {
	const tokens = totals.input + totals.output + totals.cacheRead + totals.cacheWrite;
	return totals.cost > 0 || tokens > 0 ? { key, cost: totals.cost, tokens } : undefined;
}

/** Group model-attributed usage by model and all other usage into a separate bucket. */
export function getUsageCostBreakdown(entries: SessionEntry[]): UsageCostBreakdownEntry[] {
	const totalsByKey = new Map<string, UsageTotals>();
	for (const entry of entries) addUsageBucket(totalsByKey, entry);
	const buckets: UsageCostBreakdownEntry[] = [];
	for (const [key, totals] of totalsByKey) {
		const bucket = usageBucket(key, totals);
		if (bucket) buckets.push(bucket);
	}
	return buckets.sort((a, b) => b.cost - a.cost);
}

/** Cumulative accounting across all published entries, including inactive branches. */
export class SessionUsageTotals {
	private readonly totals = createUsageTotals();
	private readonly totalsByKey = new Map<string, UsageTotals>();
	// Retain first-seen order even for models whose initial usage is zero.
	private readonly breakdownByKey = new Map<string, Readonly<UsageCostBreakdownEntry> | undefined>();
	readonly breakdown: UsageCostBreakdown = Object.freeze({
		get: (key: string) => this.breakdownByKey.get(key),
		[Symbol.iterator]: () => this.iterateBreakdown(),
	});
	private readonly counts = { userMessages: 0, assistantMessages: 0, toolResults: 0, totalMessages: 0, toolCalls: 0 };
	latestCacheHitRate: number | undefined;

	append(entry: SessionEntry): void {
		const billed = addUsageBucket(this.totalsByKey, entry);
		const usage = billed?.usage;
		if (billed) {
			addUsageToTotals(this.totals, billed.usage);
			const bucket = usageBucket(billed.key, billed.totals);
			this.breakdownByKey.set(billed.key, bucket && Object.freeze(bucket));
		}
		if (entry.type !== "message") return;
		this.counts.totalMessages++;
		const { message } = entry;
		if (message.role === "user") this.counts.userMessages++;
		if (message.role === "toolResult") this.counts.toolResults++;
		if (message.role === "assistant") {
			this.counts.assistantMessages++;
			// Older JSONL records can contain non-array content.
			if (Array.isArray(message.content)) {
				for (const part of message.content) if (part.type === "toolCall") this.counts.toolCalls++;
			}
			if (usage) {
				const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
				this.latestCacheHitRate = promptTokens > 0 ? (usage.cacheRead / promptTokens) * 100 : undefined;
			} else {
				this.latestCacheHitRate = undefined;
			}
		}
	}

	getTotals(): Readonly<UsageTotals> {
		return { ...this.totals };
	}

	getMessageCounts() {
		return { ...this.counts };
	}

	private *iterateBreakdown(): IterableIterator<Readonly<UsageCostBreakdownEntry>> {
		for (const bucket of this.breakdownByKey.values()) if (bucket) yield bucket;
	}
}

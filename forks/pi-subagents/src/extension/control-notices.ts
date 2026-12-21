import { Type } from "typebox";
import { Value } from "typebox/value";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { controlNotificationKey, formatControlNoticeMessage, openToolAttentionKey } from "../runs/shared/subagent-control.ts";
import { previewDisplayText } from "../shared/display-text.ts";
import type { ProducerActivity, ProducerActivityAPI, ProducerCompactHints, ProducerMessage } from "./activity.ts";
import type { ControlEvent, SubagentState } from "../shared/types.ts";

export const SUBAGENT_CONTROL_MESSAGE_TYPE = "subagent_control_notice";

export interface SubagentControlMessageDetails {
	event: ControlEvent;
	/** Recorded at publication; historical untyped notices retain their ordinary renderer. */
	activity?: { version: 1; disposition: "activity"; origin: "async"; reason: "observation" };
	source?: "foreground" | "async" | "goal";
	asyncDir?: string;
	childIntercomTarget?: string;
	noticeText?: string;
	/** Status-only copy of a supervisor request; the tracker sends the notice later if the request is still unanswered. */
	noticeDeferred?: boolean;
	/** Refresh of an already-posted open-tool card; adopts the live entry without posting. */
	attentionTick?: boolean;
}

const AsyncIdleNotice = Type.Object({
	source: Type.Literal("async"),
	event: Type.Object({
		type: Type.Literal("needs_attention"), to: Type.Literal("needs_attention"), reason: Type.Literal("idle"),
		agent: Type.String({ minLength: 1 }), runId: Type.String({ minLength: 1 }), ts: Type.Number(), message: Type.String(),
		elapsedMs: Type.Optional(Type.Number({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
		currentTool: Type.Optional(Type.Literal("")), currentPath: Type.Optional(Type.Literal("")),
		recentFailureSummary: Type.Optional(Type.Literal("")),
	}),
});

export function classifyControlNotice(message: ProducerMessage<SubagentControlMessageDetails>): ProducerActivity | undefined {
	const details = message.details;
	if (!details || !details.event) return undefined;
	if (details.activity?.version === 1 && details.activity.disposition === "activity"
		&& details.activity.origin === "async" && details.activity.reason === "observation" && Value.Check(AsyncIdleNotice, details)) {
		const activity: ProducerActivity = { disposition: "activity", origin: "async", reason: "observation", status: "info", label: previewDisplayText(`${details.event.agent} · no observed activity`, 160) };
		if (details.event.elapsedMs !== undefined) activity.elapsedMs = details.event.elapsedMs;
		return activity;
	}
	if (details.event.reason === "tool_open_threshold" || details.event.reason === "tool_open_resolved" || details.event.type === "active_long_running") {
		const agent = typeof details.event.agent === "string" && details.event.agent.trim() ? details.event.agent.trim() : "subagent";
		const action = typeof details.event.toolActionSummary === "string" && details.event.toolActionSummary.trim()
			? details.event.toolActionSummary.trim()
			: typeof details.event.currentTool === "string" && details.event.currentTool.trim()
				? `tool '${details.event.currentTool.trim()}'`
				: undefined;
		const resolved = details.event.reason === "tool_open_resolved";
		const elapsedMs = typeof details.event.currentToolDurationMs === "number"
			? details.event.currentToolDurationMs
			: typeof details.event.elapsedMs === "number"
				? details.event.elapsedMs
				: undefined;
		return {
			disposition: "activity",
			origin: "async",
			reason: "observation",
			label: previewDisplayText(action ? `${agent} · ${action}` : agent, 160),
			status: resolved ? "completed" : "warning",
			...(elapsedMs !== undefined ? { elapsedMs } : {}),
		};
	}
	return undefined;
}

const ControlNotice = Type.Object({ noticeText: Type.Optional(Type.String()), event: Type.Object({ agent: Type.String(), message: Type.String(), type: Type.Union([Type.Literal("needs_attention"), Type.Literal("active_long_running")]), reason: Type.Optional(Type.String()) }) });

export function controlNoticeHints(message: ProducerMessage<SubagentControlMessageDetails>): ProducerCompactHints | undefined {
	const details = message.details;
	if (!details || !Value.Check(ControlNotice, details)) return undefined;
	const text = details.noticeText ?? (Value.Check(Type.String(), message.content) ? String(message.content) : details.event.message);
	return { label: previewDisplayText(`${details.event.agent} · ${details.event.reason === "idle" ? "watchdog observation" : details.event.type.replaceAll("_", " ")}`, 160), summary: previewDisplayText(text, 160), status: details.event.reason === "idle" ? "info" : "warning" };
}

export function registerControlNoticeActivity(pi: ProducerActivityAPI): void {
	pi.registerMessageActivity?.(SUBAGENT_CONTROL_MESSAGE_TYPE, classifyControlNotice);
	pi.registerMessageHints?.(SUBAGENT_CONTROL_MESSAGE_TYPE, controlNoticeHints);
}

/**
 * One posted card per lane and tool call. Pi keeps posted custom messages but offers
 * no edit or withdraw, so ticks refresh this live entry instead of reposting and the
 * attention renderer prefers it over the posted snapshot. Resolution flips the card
 * to done; the transcript row itself cannot disappear.
 */
export interface OpenToolAttentionCard {
	event: ControlEvent;
	noticeText: string;
	resolved: boolean;
	/** False when a tick was adopted with no transcript row yet (e.g. after a reload). */
	posted: boolean;
}

const openToolAttentionCards = new Map<string, OpenToolAttentionCard>();
const MAX_OPEN_TOOL_ATTENTION_CARDS = 1000;

function storeOpenToolAttentionCard(key: string, card: OpenToolAttentionCard): OpenToolAttentionCard {
	openToolAttentionCards.delete(key);
	openToolAttentionCards.set(key, card);
	while (openToolAttentionCards.size > MAX_OPEN_TOOL_ATTENTION_CARDS) {
		const oldest = openToolAttentionCards.keys().next();
		if (oldest.done) break;
		openToolAttentionCards.delete(oldest.value);
	}
	return card;
}

export function getOpenToolAttention(key: string): OpenToolAttentionCard | undefined {
	return openToolAttentionCards.get(key);
}

/** Record a tick; returns whether this is the first sight of the lane and tool call. */
export function upsertOpenToolAttention(key: string, event: ControlEvent, noticeText: string, posted = true): { card: OpenToolAttentionCard; created: boolean } {
	const created = !openToolAttentionCards.has(key);
	const card = storeOpenToolAttentionCard(key, { event, noticeText, resolved: false, posted: posted || openToolAttentionCards.get(key)?.posted === true });
	return { card, created };
}

export function resolveOpenToolAttention(key: string, event: ControlEvent, noticeText: string): OpenToolAttentionCard {
	const posted = openToolAttentionCards.get(key)?.posted === true;
	return storeOpenToolAttentionCard(key, { event, noticeText, resolved: true, posted });
}

export function clearOpenToolAttentionForTests(): void {
	openToolAttentionCards.clear();
}

function deliverControlNotice(input: {
	pi: Pick<ExtensionAPI, "sendMessage">;
	visibleControlNotices: Set<string>;
	details: SubagentControlMessageDetails;
}): void {
	const childIntercomTarget = input.details.childIntercomTarget;
	const key = controlNotificationKey(input.details.event, childIntercomTarget);
	if (input.visibleControlNotices.has(key)) return;
	input.visibleControlNotices.add(key);
	const noticeText = input.details.noticeText ?? formatControlNoticeMessage(input.details.event, childIntercomTarget);
	const details: SubagentControlMessageDetails = { ...input.details, childIntercomTarget, noticeText };
	delete details.activity;
	// Validate a copy: schema narrowing must not erase the optional publication marker in consumer builds.
	if (Value.Check(AsyncIdleNotice, { ...details })) details.activity = { version: 1, disposition: "activity", origin: "async", reason: "observation" };
	input.pi.sendMessage(
		{ customType: SUBAGENT_CONTROL_MESSAGE_TYPE, content: noticeText, display: true, details },
		{ triggerTurn: input.details.source === "async" },
	);
}

export function handleSubagentControlNotice(input: {
	pi: Pick<ExtensionAPI, "sendMessage">;
	state: SubagentState;
	visibleControlNotices: Set<string>;
	details: SubagentControlMessageDetails;
}): void {
	if (!input.details?.event || (input.details.event.type === "active_long_running" && input.details.event.reason !== "check_in")) return;
	if (input.details.noticeDeferred) return;
	if (input.details.source === "foreground") {
		// A foreground tool blocks Pi from displaying this message. The run can
		// finish before Pi flushes it, and queued messages cannot be withdrawn.
		// Foreground control remains available through the live tool and fleet state.
		// Only the background runner tracks open-tool calls across ticks, so there is
		// no foreground card to update or resolve here either.
		return;
	}
	const openKey = openToolAttentionKey(input.details.event);
	if (openKey !== undefined) {
		const noticeText = input.details.noticeText
			?? formatControlNoticeMessage(input.details.event, input.details.childIntercomTarget);
		if (input.details.event.reason === "tool_open_resolved") {
			resolveOpenToolAttention(openKey, input.details.event, noticeText);
			return;
		}
		const live = getOpenToolAttention(openKey);
		if (live?.posted) {
			// A tick refreshes the posted card in place; never a new row.
			upsertOpenToolAttention(openKey, input.details.event, noticeText, true);
			return;
		}
		if (input.details.attentionTick === true && !live) {
			// A tick with no card (e.g. after a reload) adopts the live entry
			// silently so the transcript keeps its single row.
			upsertOpenToolAttention(openKey, input.details.event, noticeText, false);
			return;
		}
		deliverControlNotice(input);
		upsertOpenToolAttention(openKey, input.details.event, noticeText, true);
		return;
	}
	deliverControlNotice(input);
}

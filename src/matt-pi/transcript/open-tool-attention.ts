/**
 * Live state and formatting helpers for 1-row open-tool attention cards.
 *
 * Kept structurally compatible with upstream v0.91.0 `ControlEvent` while also
 * supporting enriched open-tool fields (`tool_open_resolved`, `laneMode`, `laneKey`,
 * `toolActionSummary`, `toolOutputGrowing`, `toolOutputStallMs`).
 */

export interface OpenToolAttentionEvent {
	type?: string;
	reason?: string;
	runId?: string;
	index?: number;
	agent?: string;
	toolCallId?: string;
	currentTool?: string;
	currentToolDurationMs?: number;
	elapsedMs?: number;
	laneMode?: string;
	laneKey?: string;
	label?: string;
	toolActionSummary?: string;
	toolCommand?: string;
	toolOutputTail?: readonly string[];
	toolOutputGrowing?: boolean;
	toolOutputStallMs?: number;
}

/**
 * One posted card per lane and tool call. Pi keeps posted custom messages but offers
 * no edit or withdraw, so ticks refresh this live entry instead of reposting and the
 * attention renderer prefers it over the posted snapshot. Resolution flips the card
 * to done; the transcript row itself cannot disappear.
 */
export interface OpenToolAttentionCard {
	event: OpenToolAttentionEvent;
	noticeText: string;
	resolved: boolean;
	/** False when a tick was adopted with no transcript row yet (e.g. after a reload). */
	posted: boolean;
}

const openToolAttentionCards = new Map<string, OpenToolAttentionCard>();
const MAX_OPEN_TOOL_ATTENTION_CARDS = 1000;

/**
 * Stable card key for one lane and tool call. Ticks refresh the posted card in place,
 * so this key must not move with elapsed time or output.
 */
export function openToolAttentionKey(event: OpenToolAttentionEvent): string | undefined {
	if (event.type !== "needs_attention") return undefined;
	if (event.reason !== "tool_open_threshold" && event.reason !== "tool_open_resolved") return undefined;
	if (!event.runId) return undefined;
	return `${event.runId}:${event.index ?? "-"}:${event.toolCallId ?? event.currentTool ?? "tool"}`;
}

export function isOpenToolResolvedEvent(event: OpenToolAttentionEvent): boolean {
	return event.reason === "tool_open_resolved";
}

/** Lane clause for the attention card: the lane role and item id when known, else the task label. */
export function formatOpenToolLane(event: { laneMode?: string; laneKey?: string; label?: string }): string | undefined {
	const parts: string[] = [];
	if (event.laneMode) parts.push(`${event.laneMode} lane`);
	if (event.laneKey) parts.push(`item ${event.laneKey}`);
	else if (event.label) parts.push(event.label);
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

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
export function upsertOpenToolAttention(
	key: string,
	event: OpenToolAttentionEvent,
	noticeText: string,
	posted = true,
): { card: OpenToolAttentionCard; created: boolean } {
	const existing = openToolAttentionCards.get(key);
	if (existing?.resolved) {
		return { card: existing, created: false };
	}
	const created = !existing;
	const card = storeOpenToolAttentionCard(key, {
		event,
		noticeText,
		resolved: false,
		posted: posted || existing?.posted === true,
	});
	return { card, created };
}

export function resolveOpenToolAttention(
	key: string,
	event: OpenToolAttentionEvent,
	noticeText: string,
): OpenToolAttentionCard {
	const posted = openToolAttentionCards.get(key)?.posted === true;
	return storeOpenToolAttentionCard(key, { event, noticeText, resolved: true, posted });
}

export function clearOpenToolAttention(): void {
	openToolAttentionCards.clear();
}

export const clearOpenToolAttentionForTests = clearOpenToolAttention;

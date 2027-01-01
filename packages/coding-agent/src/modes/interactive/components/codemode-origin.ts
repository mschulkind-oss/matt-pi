import type { SessionEntry } from "../../../core/session-manager.ts";

/** Display identity from one actual assistant entry on the selected branch, never a bare toolCallId. */
export interface RecordedCodemodeOrigin {
	readonly sessionId: string;
	readonly entryId: string;
	readonly toolCallId: string;
	readonly tag: string;
}

export function collectEntryCodemodeOrigins(
	sessionId: string,
	entry: SessionEntry,
	ordinalBefore = 0,
): { origins: Map<string, RecordedCodemodeOrigin>; count: number } {
	if (entry.type !== "message" || entry.message.role !== "assistant" || !Array.isArray(entry.message.content)) {
		return { origins: new Map(), count: 0 };
	}
	const calls = entry.message.content.filter((block) => block.type === "toolCall");
	const counts = new Map<string, number>();
	for (const call of calls) counts.set(call.id, (counts.get(call.id) ?? 0) + 1);
	const byCall = new Map<string, RecordedCodemodeOrigin>();
	let count = 0;
	for (const call of calls) {
		if (call.name !== "codemode" || !call.id || counts.get(call.id) !== 1) continue;
		byCall.set(
			call.id,
			Object.freeze({ sessionId, entryId: entry.id, toolCallId: call.id, tag: `CM${ordinalBefore + ++count}` }),
		);
	}
	return { origins: byCall, count };
}

/** Deterministic branch-order labels. Child arrivals cannot renumber parent invocations. */
export class RecordedCodemodeOrigins {
	private origins = new Map<string, Map<string, RecordedCodemodeOrigin>>();
	constructor(sessionId: string, branch: readonly SessionEntry[]) {
		let ordinal = 0;
		for (const entry of branch) {
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			const { origins, count } = collectEntryCodemodeOrigins(sessionId, entry, ordinal);
			ordinal += count;
			this.origins.set(entry.id, origins);
		}
	}
	get(entryId: string, toolCallId: string): RecordedCodemodeOrigin | undefined {
		return this.origins.get(entryId)?.get(toolCallId);
	}
}

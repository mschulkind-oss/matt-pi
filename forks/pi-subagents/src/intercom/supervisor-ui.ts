import { toolCall } from "../shared/tool-call.ts";
import type { ProducerActivity, ProducerCompactHints } from "../extension/activity.ts";
import { safeTerminalText } from "../shared/display-text.ts";

export const SUPERVISOR_REQUEST_MESSAGE_TYPE = "subagent_supervisor_request";
export const SUPERVISOR_REPLY_ENTRY_TYPE = "subagent_supervisor_reply";

export type SupervisorReason = "need_decision" | "interview_request" | "progress_update";

export interface SupervisorRequestMessageDetails {
	id?: string;
	requestId?: string;
	reason?: SupervisorReason;
	expectsReply?: boolean;
	runId?: string;
	agent?: string;
	childIndex?: number;
	childTarget?: string;
	interview?: unknown;
	requestBody?: string;
	replyHint?: string;
}

export interface SupervisorReplyEntryData {
	requestId: string;
	reason?: SupervisorReason;
	runId: string;
	agent: string;
	childIndex: number;
	childTarget?: string;
	message: string;
	createdAt: number;
}

export function supervisorReplyHint(requestId: string): string {
	return toolCall("subagent_reply", { replyTo: requestId, message: "..." });
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isSupervisorReason(value: unknown): value is SupervisorReason {
	return value === "need_decision" || value === "interview_request" || value === "progress_update";
}

function optionalString(value: unknown): boolean {
	return value === undefined || typeof value === "string";
}

export function parseSupervisorRequestDetails(value: unknown): SupervisorRequestMessageDetails | undefined {
	if (!isRecord(value)) return undefined;
	if (!optionalString(value.id) || !optionalString(value.requestId) || !optionalString(value.replyHint) || !optionalString(value.requestBody) || !optionalString(value.runId) || !optionalString(value.agent) || !optionalString(value.childTarget)) return undefined;
	if (value.reason !== undefined && !isSupervisorReason(value.reason)) return undefined;
	if (value.expectsReply !== undefined && typeof value.expectsReply !== "boolean") return undefined;
	if (value.childIndex !== undefined && (typeof value.childIndex !== "number" || !Number.isFinite(value.childIndex))) return undefined;
	return value;
}

export function parseSupervisorReplyData(value: unknown): SupervisorReplyEntryData | undefined {
	if (!isRecord(value)) return undefined;
	if (typeof value.requestId !== "string" || typeof value.runId !== "string" || typeof value.agent !== "string" || typeof value.message !== "string") return undefined;
	if (value.reason !== undefined && !isSupervisorReason(value.reason)) return undefined;
	if (value.childTarget !== undefined && typeof value.childTarget !== "string") return undefined;
	if (typeof value.childIndex !== "number" || !Number.isFinite(value.childIndex) || typeof value.createdAt !== "number" || !Number.isFinite(value.createdAt)) return undefined;
	return {
		requestId: value.requestId,
		...(value.reason === undefined ? {} : { reason: value.reason }),
		runId: value.runId,
		agent: value.agent,
		childIndex: value.childIndex,
		...(value.childTarget === undefined ? {} : { childTarget: value.childTarget }),
		message: value.message,
		createdAt: value.createdAt,
	};
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => {
			if (!part || typeof part !== "object") return "";
			const text = (part as { text?: unknown }).text;
			return typeof text === "string" ? text : "";
		})
		.filter(Boolean)
		.join("\n");
}

interface SupervisorMessageLike {
	content: unknown;
	details?: unknown;
}

interface SupervisorEntryLike {
	data?: unknown;
}

const MAX_FIELD_CHARS = 512;
const TRUNCATION_MARKER = "[truncated]";

function boundedText(value: string, maxChars: number): string {
	const safe = safeTerminalText(value);
	if (safe.length <= maxChars) return safe;
	const prefixLength = Math.max(0, maxChars - TRUNCATION_MARKER.length - 1);
	let prefix = "";
	for (const character of safe) {
		if (prefix.length + character.length > prefixLength) break;
		prefix += character;
	}
	return `${prefix} ${TRUNCATION_MARKER}`;
}

function firstUtterance(value: string): string {
	return value.split(/\r?\n/, 1)[0]?.trim() ?? "";
}

function requestReasonLabel(reason: SupervisorReason | undefined): string {
	if (reason === "progress_update") return "progress";
	if (reason === "interview_request") return "interview";
	if (reason === "need_decision") return "decision";
	return "message";
}

function requestCompactText(message: SupervisorMessageLike, details: SupervisorRequestMessageDetails): string {
	const actualText = details.requestBody ?? contentText(message.content);
	const utterance = firstUtterance(safeTerminalText(actualText));
	const actor = boundedText(details.agent ?? "unknown", MAX_FIELD_CHARS);
	return details.reason === "progress_update"
		? `ℹ ${actor} → supervisor · progress · ${utterance || "(no update text)"}`
		: `? ${actor} → supervisor · ${requestReasonLabel(details.reason)} · ${utterance || "(no request text)"}`;
}

function replyCompactText(data: SupervisorReplyEntryData): string {
	const reason = data.reason ? ` · ${requestReasonLabel(data.reason)}` : "";
	return `↩ supervisor → ${boundedText(data.agent, MAX_FIELD_CHARS)}${reason} · ${firstUtterance(data.message) || "(empty reply)"}`;
}

export function supervisorRequestActivity(message: SupervisorMessageLike): ProducerActivity | undefined {
	const details = parseSupervisorRequestDetails(message.details);
	// Typed native coordination only: actor names and prose never establish routing.
	if (!details || !details.requestId || !details.runId || !details.agent || !isSupervisorReason(details.reason) || typeof details.requestBody !== "string") return { disposition: "communication", origin: "supervisor", reason: "dialogue" };
	return { disposition: "activity", origin: "supervisor", reason: "receipt", label: boundedText(requestCompactText(message, details), 160), status: "info" };
}

export function supervisorReplyActivity(entry: SupervisorEntryLike): ProducerActivity | undefined {
	const data = parseSupervisorReplyData(entry.data);
	return data && isSupervisorReason(data.reason) ? { disposition: "activity", origin: "supervisor", reason: "receipt", label: boundedText(replyCompactText(data), 160), status: "info" } : { disposition: "communication", origin: "supervisor", reason: "dialogue" };
}

export function supervisorRequestHints(message: SupervisorMessageLike): ProducerCompactHints | undefined {
	const details = parseSupervisorRequestDetails(message.details);
	return details ? { label: boundedText(requestCompactText(message, details), 160), status: details.reason === "progress_update" ? "info" : "warning" } : undefined;
}

export function supervisorReplyHints(entry: SupervisorEntryLike): ProducerCompactHints | undefined {
	const data = parseSupervisorReplyData(entry.data);
	return data ? { label: boundedText(replyCompactText(data), 160) } : undefined;
}

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { hasParentAttention, parentPreviewReference, parentReferences, PARENT_TEXT_PREVIEW_BYTES, retainParentText, utf8Head, type ParentOutcome, type ParentContextRecord } from "../shared/parent-context.ts";

/**
 * Only registered tools call this boundary; internal workflows retain complete
 * return values and return-based logical errors. Explicit artifact opt-out keeps
 * full inline output. Management/guide reads are deliberate retrieval.
 */
export function finalizeToolResult<T extends ParentOutcome & { mode?: string }>(result: AgentToolResult<T>, preserveInline = false): AgentToolResult<T & { parentContext?: ParentContextRecord }> {
	if (result.isError !== true) {
		const details = result.details;
		if (preserveInline || !details || !["single", "parallel", "chain", "workflow"].includes(details.mode ?? "")
			|| hasParentAttention(details) || result.content.some(item => item.type !== "text")) return result;
		const fullText = result.content.map(item => item.type === "text" ? item.text : "").join("\n");
		if (Buffer.byteLength(fullText, "utf8") <= PARENT_TEXT_PREVIEW_BYTES) return result;
		const references = [details, ...(details.results ?? [])].map(parentReferences);
		let referenceText: string;
		try { referenceText = `\n\nResult references:\n${JSON.stringify(references)}`; }
		catch { return result; }
		const parentContext = retainParentText(fullText);
		if (!parentContext) return result;
		return {
			...result,
			content: [{ type: "text", text: `${utf8Head(fullText, PARENT_TEXT_PREVIEW_BYTES)}…\n\n${parentPreviewReference(parentContext)}${referenceText}` }],
			details: { ...details, parentContext },
		};
	}

	const message = result.content
		.flatMap((item) => item.type === "text" ? [item.text] : [])
		.join("\n")
		.trim();

	throw new Error(message || "pi-subagents reported a logical tool failure.");
}

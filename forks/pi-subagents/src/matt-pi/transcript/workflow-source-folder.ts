/**
 * Splits assistant text into ordinary Markdown and ```js workflow fenced blocks,
 * so the interactive renderer can fold the script via H1 (`registerAssistantBlockFolder`).
 *
 * The fence grammar mirrors `src/extension/reply-workflow-script.ts` (`workflowBlocks`).
 */

export type AssistantBlockSegment =
	| { kind: "markdown"; text: string }
	| {
			kind: "folded";
			label: string;
			body: string;
			lineCount: number;
			closed: boolean;
			language?: string;
			rawText?: string;
	  };

export const WORKFLOW_SOURCE_FOLDER_ID = "pi-subagents:workflow-source";

const WORKFLOW_FENCE = /^```(?:js|javascript) workflow[ \t]*$/;
const OPEN_FENCE = /^(`{3,}|~{3,})/;
const CLOSE_FENCE = /^(`{3,}|~{3,})[ \t]*$/;

type OpenFence = { marker: string; tagged: boolean; startLine: number };

/** Splits assistant text into ordinary Markdown and exact ```js workflow fences. */
export function splitWorkflowSource(text: string): AssistantBlockSegment[] {
	const lines = text.split("\n");
	const segments: AssistantBlockSegment[] = [];
	let markdownStart = 0;
	let fence: OpenFence | undefined;
	let sawTagged = false;

	const pushMarkdown = (endLine: number) => {
		const markdown = lines.slice(markdownStart, endLine).join("\n");
		if (markdown.trim() !== "") segments.push({ kind: "markdown", text: markdown });
	};

	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]!.replace(/\r$/, "");
		if (!fence) {
			const open = OPEN_FENCE.exec(line);
			if (open) fence = { marker: open[1]!, tagged: WORKFLOW_FENCE.test(line), startLine: index };
			continue;
		}
		const close = CLOSE_FENCE.exec(line);
		if (!close || close[1]![0] !== fence.marker[0] || close[1]!.length < fence.marker.length) continue;
		if (fence.tagged) {
			sawTagged = true;
			pushMarkdown(fence.startLine);
			const source = bodyOf(lines, fence.startLine + 1, index);
			const rawText = bodyOf(lines, fence.startLine, index + 1);
			segments.push(workflowSegment(source, true, rawText));
			markdownStart = index + 1;
		}
		fence = undefined;
	}

	if (fence?.tagged) {
		sawTagged = true;
		pushMarkdown(fence.startLine);
		const source = bodyOf(lines, fence.startLine + 1, lines.length);
		const rawText = bodyOf(lines, fence.startLine, lines.length);
		segments.push(workflowSegment(source, false, rawText));
		markdownStart = lines.length;
	}

	if (!sawTagged) return [{ kind: "markdown", text }];
	pushMarkdown(lines.length);
	return segments;
}

/** Joins the body lines of a fence, dropping the CR of CRLF line endings. */
function bodyOf(lines: string[], start: number, end: number): string {
	return lines
		.slice(start, end)
		.map((line) => line.replace(/\r$/, ""))
		.join("\n");
}

function workflowSegment(source: string, closed: boolean, rawText: string): AssistantBlockSegment {
	return {
		kind: "folded",
		label: "workflow code",
		body: source,
		lineCount: source === "" ? 0 : source.split("\n").length,
		closed,
		language: "js",
		rawText,
	};
}

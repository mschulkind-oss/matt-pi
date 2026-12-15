/**
 * Splits assistant text into ordinary Markdown and ```js workflow fenced blocks,
 * so the interactive renderer can fold the script.
 *
 * The fence grammar mirrors pi-subagents `src/extension/reply-workflow-script.ts`
 * (`workflowBlocks`). Keep the two in sync: the runner that executes a script and
 * this display must agree on which fence is the script. The packages do not share
 * code because pi-subagents depends on pi, not the other way round.
 */

export type WorkflowSourceSegment =
	| { kind: "markdown"; text: string }
	| { kind: "workflow"; source: string; lineCount: number; closed: boolean };

// Grammar copied from pi-subagents reply-workflow-script.ts.
const WORKFLOW_FENCE = /^```(?:js|javascript) workflow[ \t]*$/;
const OPEN_FENCE = /^(`{3,}|~{3,})/;
const CLOSE_FENCE = /^(`{3,}|~{3,})[ \t]*$/;

type OpenFence = { marker: string; tagged: boolean; startLine: number };

/** Splits assistant text into ordinary Markdown and exact ```js workflow fences. */
export function splitWorkflowSource(text: string): WorkflowSourceSegment[] {
	const lines = text.split("\n");
	const segments: WorkflowSourceSegment[] = [];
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
			segments.push(workflowSegment(source, true));
			markdownStart = index + 1;
		}
		fence = undefined;
	}

	if (fence?.tagged) {
		sawTagged = true;
		pushMarkdown(fence.startLine);
		const source = bodyOf(lines, fence.startLine + 1, lines.length);
		segments.push(workflowSegment(source, false));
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

function workflowSegment(source: string, closed: boolean): WorkflowSourceSegment {
	return { kind: "workflow", source, lineCount: source === "" ? 0 : source.split("\n").length, closed };
}

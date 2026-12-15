import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { DIRS, type ChildWatchdogProgress, type Details, type SingleResult } from "./types.ts";

/** Original parent-facing text, not reconstructed child output or a model summary. */
export interface ParentContextRecord {
	fullText: string;
	fullTextPath: string;
}

export type ParentReferences = Partial<Pick<SingleResult,
	"runId" | "agent" | "exitCode" | "structuredOutputPath" | "savedOutputPath">>
	& Partial<Pick<Details, "asyncId" | "asyncDir" | "workflowReceiptPath">>
	& { outputReference?: SingleResult["outputReference"] | string; artifactPaths?: Partial<NonNullable<SingleResult["artifactPaths"]>> };

/** The common, typed lifecycle evidence at registered tool boundaries. */
export interface ParentOutcome extends ParentReferences {
	success?: boolean;
	ok?: boolean;
	error?: string;
	interrupted?: boolean;
	timedOut?: boolean;
	stopped?: boolean;
	detached?: boolean;
	turnBudgetExceeded?: boolean;
	outputPartial?: boolean;
	outputSaveError?: string;
	metadataSaveError?: string;
	structuredOutputFailed?: boolean;
	stopReason?: string;
	status?: string;
	state?: string;
	watchdog?: Pick<ChildWatchdogProgress, "warnings">;
	results?: ParentOutcome[];
}

export const PARENT_TEXT_PREVIEW_BYTES = 8 * 1024;

export function utf8Head(text: string, bytes: number): string {
	const buffer = Buffer.from(text, "utf8");
	if (buffer.length <= bytes) return text;
	let end = bytes;
	while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end--;
	return buffer.subarray(0, end).toString("utf8");
}

/** Write before clipping. A failed save must leave the complete payload inline. */
export function retainParentText(fullText: string, artifactDir = DIRS.artifacts): ParentContextRecord | undefined {
	try {
		fs.mkdirSync(artifactDir, { recursive: true, mode: 0o700 });
		const fullTextPath = path.join(artifactDir, `parent-result-${randomUUID()}.txt`);
		fs.writeFileSync(fullTextPath, fullText, { encoding: "utf8", flag: "wx", mode: 0o600 });
		return { fullText, fullTextPath };
	} catch {
		return undefined;
	}
}

export function parentPreviewReference(record: ParentContextRecord): string {
	return `Preview only — do not accept completion from this excerpt. Full parent-facing text (retention-managed): ${record.fullTextPath}. Read with offset/limit.`;
}

/** Never clip known failures, incomplete execution or review concerns. */
export function hasParentAttention(value: ParentOutcome): boolean {
	if (value.success === false || value.ok === false || value.error
		|| value.interrupted || value.timedOut || value.stopped || value.detached || value.turnBudgetExceeded
		|| value.outputPartial || value.outputSaveError || value.metadataSaveError || value.structuredOutputFailed) return true;
	if (value.exitCode !== undefined && value.exitCode !== 0) return true;
	if (value.stopReason === "error" || value.stopReason === "aborted") return true;
	for (const status of [value.status, value.state]) {
		if (status !== undefined && !["completed", "complete", "success", "passed"].includes(status)) return true;
	}
	if (value.watchdog?.warnings?.length) return true;
	return (value.results ?? []).some(hasParentAttention);
}

export function parentReferences(value: ParentReferences): ParentReferences {
	return { runId: value.runId, agent: value.agent, exitCode: value.exitCode,
		asyncId: value.asyncId, asyncDir: value.asyncDir, workflowReceiptPath: value.workflowReceiptPath,
		outputReference: value.outputReference, savedOutputPath: value.savedOutputPath,
		artifactPaths: value.artifactPaths, structuredOutputPath: value.structuredOutputPath };
}

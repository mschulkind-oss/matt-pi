import { isAbsolute, join } from "node:path";
import { getAgentDir } from "../config.ts";
import type { PerformanceRecordingHealth } from "./api-performance-recorder.ts";

export interface TransportRecordingStatus {
	readonly capabilityVersion: 1;
	readonly enabled: boolean;
	/** Configuration is not proof of a write or of supported transport traffic. */
	readonly observedHealth: PerformanceRecordingHealth | null;
	readonly coverage: "allowlisted_transports_only";
}
/** A workspace slug that could escape the work-control family falls back to "default". */
export function sanitizeWorkspaceSlug(value: unknown): string | null {
	return typeof value === "string" &&
		value.length > 0 &&
		value.length <= 64 &&
		/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value)
		? value
		: null;
}
/** Explicit null and environment opt-out win; an environment directory wins over API defaults. */
export function resolvePerformanceDirectory(
	directory: string | null | undefined,
	env: Readonly<Record<string, string | undefined>> = process.env,
	options: { agentDir?: string; workspaceSlug?: string } = {},
): string | undefined {
	if (directory === null || env.PI_API_PERFORMANCE === "0") return undefined;
	if (env.PI_API_PERFORMANCE_DIR !== undefined) {
		return env.PI_API_PERFORMANCE_DIR && isAbsolute(env.PI_API_PERFORMANCE_DIR)
			? env.PI_API_PERFORMANCE_DIR
			: undefined;
	}
	if (directory !== undefined) return directory && isAbsolute(directory) ? directory : undefined;
	// Kept attempts live under the agent-home work-control family, beside the
	// judge (item-judge.jsonl) and namer (session-name.jsonl) records.
	// Retention-managed scratch (YOLO_DURABLE_DIR) is deliberately not consulted:
	// files we keep must survive retention, so the durable dir is never the default.
	const agentDir = options.agentDir && isAbsolute(options.agentDir) ? options.agentDir : getAgentDir();
	const slug = sanitizeWorkspaceSlug(options.workspaceSlug) ?? "default";
	return join(agentDir, "work-control", slug, "transport-attempts");
}

import type { AssistantBlockFolder, AssistantBlockSegment } from "../../../core/extensions/types.ts";

/**
 * Runs registered assistant block folders in registration order over remaining Markdown
 * segments only. Already-folded segments are never re-split, and throwing matchers are
 * caught, logged once per render, and bypassed.
 */
export function applyAssistantBlockFolders(
	text: string,
	folders: readonly AssistantBlockFolder[],
): AssistantBlockSegment[] {
	if (!text || folders.length === 0) return [{ kind: "markdown", text }];

	let segments: AssistantBlockSegment[] = [{ kind: "markdown", text }];
	const loggedErrors = new Set<string>();

	for (const folder of folders) {
		const next: AssistantBlockSegment[] = [];
		for (const segment of segments) {
			if (segment.kind !== "markdown") {
				next.push(segment);
				continue;
			}
			try {
				const produced = folder.split(segment.text);
				if (!Array.isArray(produced)) {
					next.push(segment);
					continue;
				}
				for (const item of produced) {
					if (item.kind === "markdown") {
						if (item.text.trim() !== "") next.push(item);
					} else if (item.kind === "folded") {
						next.push(item);
					}
				}
			} catch (err) {
				if (!loggedErrors.has(folder.id)) {
					loggedErrors.add(folder.id);
					console.warn(`[assistant-block-folder:${folder.id}] matcher threw:`, err);
				}
				next.push(segment);
			}
		}
		segments = next;
	}

	return segments.length > 0 ? segments : [{ kind: "markdown", text }];
}

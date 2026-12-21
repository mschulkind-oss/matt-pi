import { createHash } from "node:crypto";
import { join } from "node:path";
import { readIndexLines } from "../index-lines";
import { isAgySessionFile, readAgyEntries } from "../agy-source";

/** Claude Code stores main conversation files in <config dir>/projects/<slug>/. */
export function getClaudeSessionDir(): string {
  return join(process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME || "~", ".claude"), "projects");
}

export function claudeSessionId(entry: any): string | null {
  const id = entry?.sessionId ?? entry?.session_id;
  return typeof id === "string" && id ? `claude:${id}` : null;
}

/** Project raw Claude records into the Pi entry shape; Pi records pass through.
 * The source file is never changed. IDs are namespaced so two harnesses cannot
 * overwrite each other's index rows when their raw session UUIDs coincide.
 */
export function* normalizeSessionEntries(raw: Iterable<any>): Generator<any> {
  let source: "pi" | "claude" | undefined;
  let sessionId: string | null = null;
  let headerSent = false;
  let title: string | undefined;
  const tools = new Map<string, { name: string; path?: string }>();
  const seenEntries = new Set<string>();
  const seenBlocks = new Set<string>();
  const tokenSnapshots = new Map<string, number>();

  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    if (!source && entry.type === "session") source = "pi";
    if (source === "pi") { yield entry; continue; }
    sessionId ??= claudeSessionId(entry);
    if (!sessionId) continue;
    source = "claude";
    const nextTitle = entry.customTitle ?? entry.aiTitle ?? (entry.type === "summary" ? entry.summary : undefined);
    if (typeof nextTitle === "string" && nextTitle) {
      title = nextTitle;
      if (headerSent) yield { type: "session_info", name: title, timestamp: entry.timestamp };
    }
    if (!headerSent) {
      if (!["user", "assistant"].includes(entry.type) || typeof entry.timestamp !== "string") continue;
      yield { type: "session", version: 1, id: sessionId, agent: "claude",
        timestamp: entry.timestamp, cwd: typeof entry.cwd === "string" ? entry.cwd : "" };
      headerSent = true;
      if (title) yield { type: "session_info", name: title };
    }
    if (typeof entry.uuid === "string") {
      if (seenEntries.has(entry.uuid)) continue;
      seenEntries.add(entry.uuid);
    }
    const base = { id: entry.uuid, parentId: entry.parentUuid ?? null, timestamp: entry.timestamp };
    const msg = entry.message;
    if (!msg || !["user", "assistant"].includes(entry.type)) continue;
    const blocks = typeof msg.content === "string" ? [{ type: "text", text: msg.content }]
      : Array.isArray(msg.content) ? msg.content : [];

    if (entry.type === "user") {
      if (entry.isCompactSummary) {
        yield { ...base, type: "compaction", summary: blocks.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n") };
        continue;
      }
      const prompt = blocks.filter((b: any) => b.type !== "tool_result");
      if (prompt.length) yield { ...base, type: "message", message: { role: "user", content: prompt } };
      for (const block of blocks) {
        if (block.type !== "tool_result") continue;
        const tool = tools.get(block.tool_use_id);
        yield { ...base, type: "message", message: { role: "toolResult", toolName: tool?.name ?? "Claude tool",
          toolCallId: block.tool_use_id, content: block.content, isError: block.is_error,
          details: tool?.path ? { path: tool.path } : undefined } };
      }
    } else {
      const responseId = typeof msg.id === "string" ? msg.id : entry.uuid;
      const content: any[] = [];
      for (const block of blocks) {
        // Claude records one response in several chunks. Keep distinct blocks,
        // but not copies of a block already stored for that same response.
        if (responseId) {
          const digest = createHash("sha256").update(JSON.stringify(block)).digest("hex");
          const key = `${responseId}:${digest}`;
          if (seenBlocks.has(key)) continue;
          seenBlocks.add(key);
        }
        if (block.type === "tool_use") {
          tools.set(block.id, { name: block.name, path: block.input?.file_path });
          content.push({ type: "toolCall", id: block.id, name: block.name, arguments: block.input });
        } else content.push(block);
      }
      const usage = msg.usage;
      let totalTokens = 0;
      if (usage && responseId) {
        const observed = [usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens,
          usage.cache_creation_input_tokens].reduce((sum, n) => sum + (typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : 0), 0);
        const prior = tokenSnapshots.get(responseId) ?? 0;
        totalTokens = Math.max(0, observed - prior);
        tokenSnapshots.set(responseId, Math.max(prior, observed));
      }
      yield { ...base, type: "message", message: { id: responseId, role: "assistant",
        model: msg.model, content, usage: { totalTokens } } };
    }
  }
}

/** Stream image-free records for indexing; no transcript-sized allocation. */
export function* readSessionEntries(file: string): Generator<any> {
  if (isAgySessionFile(file)) { yield* readAgyEntries(file); return; }
  function* rawEntries() {
    for (const line of readIndexLines(file)) {
      const cleaned = line.replace(/^\uFEFF/, "").trim();
      if (!cleaned) continue;
      try { yield JSON.parse(cleaned); } catch { /* incomplete appends are retried on the next sync */ }
    }
  }
  yield* normalizeSessionEntries(rawEntries());
}

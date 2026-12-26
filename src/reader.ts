import { readFileSync } from "node:fs";
import { customEntryText, isCoreTelemetryCustomEntry, isInjectedContextCustomEntry } from "./parser";
import { normalizeSessionEntries } from "./matt-pi/session-source";
import { isAgySessionFile, readAgyEntries } from "./matt-pi/agy-source";

/**
 * Read a session JSONL file and format it as a readable conversation.
 * Supports offset/limit for pagination of large sessions.
 */
export interface ReadOptions {
  offset?: number;
  limit?: number;
  /**
   * The reader's escape hatch to entries a default read hides: tool results,
   * and the context pi injected (`isInjectedContextCustomEntry`). One flag for
   * both, so a caller asking to see everything has one request to make.
   */
  includeTools?: boolean;
}

export function readSessionConversation(
  file: string,
  options?: ReadOptions
): string {
  const offset = options?.offset ?? 0;
  const limit = options?.limit ?? 50;
  const includeTools = options?.includeTools ?? false;

  let raw: string;
  try {
    raw = isAgySessionFile(file) ? "" : readFileSync(file, "utf8");
  } catch (err: any) {
    return `Error reading session: ${err.message}`;
  }

  const lines = raw.trim().split("\n");
  const entries: any[] = [];
  let header: any = null;

  function* rawEntries() {
    for (const line of lines) {
      const cleaned = line.replace(/^\uFEFF/, "").trim();
      if (!cleaned) continue;
      try { yield JSON.parse(cleaned); } catch { /* incomplete append */ }
    }
  }
  for (const obj of isAgySessionFile(file) ? readAgyEntries(file) : normalizeSessionEntries(rawEntries())) {
    if (obj.type === "session") header = obj;
    else entries.push(obj);
  }

  if (isAgySessionFile(file) && !header) return "AGY source is not a main conversation.";

  // Filter to conversation-relevant entries
  const conversationEntries = entries.filter((e) => {
    if (e.type === "message") {
      const role = e.message?.role;
      if (role === "user") return true;
      if (role === "assistant") return true;
      if (role === "toolResult" && includeTools) return true;
      return false;
    }
    if (e.type === "compaction") return true;
    if (e.type === "branch_summary") return true;
    if (e.type === "session_info") return header?.agent !== "agy";
    if (e.type === "model_change") return true;
    // State entries carry the whale's goal, progress and rulings; core
    // telemetry is machine output and stays out, as it does in the index. The
    // context pi injects — the memory preamble, fetched web-search results,
    // this extension's own primer — is not state the session authored either,
    // so the index's predicate governs this read too, and only an explicit
    // verbose request shows it.
    if (e.type === "custom" || e.type === "custom_message") {
      if (isCoreTelemetryCustomEntry(e)) return false;
      if (!includeTools && isInjectedContextCustomEntry(e)) return false;
      return true;
    }
    return false;
  });

  const total = conversationEntries.length;
  const page = conversationEntries.slice(offset, offset + limit);

  const output: string[] = [];

  // Header
  if (header) {
    output.push(
      `Session: ${header.id}\n${header.dateBasis === "last-modified" ? "Updated" : "Started"}: ${header.timestamp}\nCWD: ${header.cwd}`
    );
    output.push(`Agent: ${header.agent === "agy" ? "AGY" : header.agent === "claude" ? "Claude Code" : "Pi"}`);
    if (header.coverage) output.push(`Coverage: ${header.coverage}`);
    if (header.agent === "agy" && total === 0) output.push("Metadata only: no indexed conversation text is available in AGY.");
    if (header.agent === "agy" && header.name) output.push(`Title: ${header.name}`);
    output.push(`Total entries: ${total} (showing ${offset + 1}-${Math.min(offset + limit, total)})`);
    output.push("---");
  }

  for (const entry of page) {
    const ts = entry.timestamp
      ? new Date(entry.timestamp).toLocaleString()
      : "";

    switch (entry.type) {
      case "message": {
        const msg = entry.message;
        if (msg.role === "user") {
          const text = extractText(msg.content);
          output.push(`\n**User** (${ts}):\n${text}`);
        } else if (msg.role === "assistant") {
          const text = extractAssistantText(msg.content);
          const model = msg.model ? ` [${msg.provider ? `${msg.provider}/` : ""}${msg.model}]` : "";
          output.push(`\n**Assistant**${model} (${ts}):\n${text}`);

          // Show tool calls as summaries
          if (Array.isArray(msg.content)) {
            const calls = msg.content.filter(
              (b: any) => b.type === "toolCall"
            );
            if (calls.length > 0) {
              const callList = calls
                .map(
                  (c: any) =>
                    `  → ${c.name}(${summarizeArgs(c.arguments)})`
                )
                .join("\n");
              output.push(callList);
            }
          }
        } else if (msg.role === "toolResult" && includeTools) {
          const text = extractText(msg.content);
          const truncated =
            text.length > 500 ? text.slice(0, 500) + "…" : text;
          const err = msg.isError ? " ❌" : "";
          output.push(
            `\n  **${msg.toolName}** result${err} (${ts}):\n  ${truncated}`
          );
        }
        break;
      }

      case "compaction":
        output.push(
          `\n--- Compaction (${ts}) ---\n${entry.summary?.slice(0, 1000) ?? "(no summary)"}`
        );
        break;

      case "branch_summary":
        output.push(
          `\n--- Branch Summary (${ts}) ---\n${entry.summary?.slice(0, 500) ?? "(no summary)"}`
        );
        break;

      case "model_change":
        output.push(
          `\n*Model changed to ${entry.provider}/${entry.modelId}* (${ts})`
        );
        break;

      case "session_info":
        output.push(`\n*Session renamed to: ${entry.name}* (${ts})`);
        break;

      case "custom":
      case "custom_message": {
        const kind = entry.customType ? ` ${entry.customType}` : "";
        const body = customEntryText(entry) || "(no text)";
        output.push(`\n--- Custom${kind} (${ts}) ---\n${body}`);
        break;
      }
    }
  }

  // Pagination hint
  if (offset + limit < total) {
    output.push(
      `\n--- ${total - offset - limit} more entries. Use offset=${offset + limit} to continue. ---`
    );
  }

  return output.join("\n");
}

// ─── Helpers ─────────────────────────────────────────────────────────

function extractText(content: any): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b: any) => b.type === "text")
      .map((b: any) => b.text)
      .join("\n");
  }
  return "";
}

function extractAssistantText(content: any): string {
  if (!Array.isArray(content)) return String(content ?? "");
  return content
    .filter((b: any) => b.type === "text")
    .map((b: any) => b.text)
    .join("\n");
}

function summarizeArgs(args: Record<string, any>): string {
  if (!args) return "";
  const parts: string[] = [];
  for (const [key, val] of Object.entries(args)) {
    if (typeof val === "string") {
      parts.push(`${key}="${val.length > 60 ? val.slice(0, 60) + "…" : val}"`);
    } else {
      parts.push(`${key}=${JSON.stringify(val)?.slice(0, 40)}`);
    }
  }
  return parts.join(", ");
}
